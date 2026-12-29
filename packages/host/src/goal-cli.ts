import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { ClientApi } from "./client-api.js";
import type { FuseView } from "./fuse/service.js";
import type { FusePeriodReading } from "./fuse/types.js";
import type { GoalMetricsView } from "./goal-metrics.js";
import { foldedCycles } from "./goal-standing.js";
import { goalActionSchema, goalExtendSchema, goalOutcomeSchema, goalSteerSchema, type ProductGoal } from "./goal-types.js";
import { parseGoalCreateBody } from "./objective-input.js";
import { resolveMissionProject } from "./mission-project.js";
import type { ProjectGroupList } from "./project-group-types.js";
import { formatUsd } from "./usage.js";

type GoalApi = Pick<ClientApi, "json">;
type Options = Record<string, string | boolean>;
type Bound = { atLeast?: number; atMost?: number; unit?: string };
export type BoundProject = (directory: string) => string | undefined;

const USAGE = {
  start: 'infinite goal start "SENTENCE" [--project ID] [--success TEXT] [--every MINUTES] [--wake KIND,...] [--file FILE] [--json]',
  list: "infinite goal list [--json]",
  status: "infinite goal status ID [--json]",
  steer: 'infinite goal steer ID "TEXT" [--json]',
  pause: "infinite goal pause ID [--json]",
  resume: "infinite goal resume ID [--json]",
  cancel: "infinite goal cancel ID [--json]",
  extend: "infinite goal extend ID MINUTES [--json]",
  outcome: 'infinite goal outcome ID achieved|not-achieved|inconclusive "SUMMARY" "EVIDENCE" [--json]',
};
type Verb = keyof typeof USAGE;
export const GOAL_USAGE = `Usage: ${[...Object.values(USAGE), "infinite goal record|verdicts|relay ID"].join("\n       ")}`;

const commandOf: Record<string, string> = { "--success": "goal start", "--every": "goal start", "--wake": "goal start", "--minutes": "start" };
export const START_OPTIONS = Object.keys(commandOf);
export function assertStartOptionScope(command: string, subcommand: string | undefined, options: Options): void {
  const used = command === "goal" ? `goal ${subcommand}` : command;
  const flag = START_OPTIONS.find(name => options[name] !== undefined && commandOf[name] !== used);
  if (flag) throw new Error(`${flag} applies to infinite ${commandOf[flag]}.`);
}

export const FILE_BYTES = 64 * 1024;
export const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ");

export function readJsonFile(path: string, what: string): unknown {
  let text: string | undefined;
  try { if (statSync(path).size <= FILE_BYTES) text = readFileSync(path, "utf8"); }
  catch { throw new Error(`The ${what} file cannot be read. Nothing was sent.`); }
  if (text === undefined) throw new Error(`The ${what} file is over 64 KiB. Nothing was sent.`);
  try { return JSON.parse(text); } catch { throw new Error(`The ${what} file is not JSON. Nothing was sent.`); }
}

export function boundText({ atLeast, atMost, unit }: Bound): string {
  const range = atLeast !== undefined && atMost !== undefined ? `${atLeast} to ${atMost}` : atLeast !== undefined ? `at least ${atLeast}` : `at most ${atMost}`;
  return unit === undefined ? range : `${range} ${unit}`;
}

function checked<T>(parse: () => T): T {
  try { return parse(); }
  catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    throw new Error(`The host would refuse this goal request, so nothing was sent. ${error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")}`);
  }
}

async function send(api: GoalApi, path: string, body: unknown, id: string): Promise<ProductGoal> {
  try { return await api.json<ProductGoal>(path, body); }
  catch (error) {
    const { status, code } = error as { status?: unknown; code?: unknown };
    const uncertain = status === 408 || code === "response-too-large" || (status === 409 && code === undefined);
    if (typeof status === "number" && status < 500 && !uncertain) throw error;
    throw new Error(`The host did not confirm this request, and it may have applied it. ${(error as Error).message} Run infinite goal status ${id} before you send it again.`);
  }
}

function cycleText(goal: ProductGoal): string {
  const count = goal.cycles.length + foldedCycles(goal);
  return goal.standing ? `${count} ${count === 1 ? "cycle" : "cycles"}, one every ${goal.standing.cadenceMinutes} minutes` : `${count} of ${goal.maxRuns} cycles`;
}

export function goalListLines(goals: ProductGoal[]): string[] {
  if (goals.length === 0) return ['No goals. Start one with infinite goal start "SENTENCE".'];
  return goals.map(goal => clean(`${goal.id}  ${goal.status}  ${goal.title}  · project ${goal.projectId} · ${cycleText(goal)}${goal.reason ? ` · ${goal.reason}` : ""}`));
}

function metricLines(view: GoalMetricsView | undefined): string[] {
  if (!view) return ["The metric values could not be read."];
  if (view.series.length === 0) return ["No reviewed cycle reported a metric."];
  const lines = view.series.map(series => {
    const latest = series.points.at(-1)!;
    const bounds = (latest.bounds ?? []).map(bound => `bound ${boundText(bound)}`);
    return `  ${series.name} (${series.label ?? `command ${series.command.slice(0, 12)}`}): ${latest.value} in cycle ${latest.cycle} · ${bounds.join(" · ") || "no bound"}`;
  });
  return ["Latest metric values the project's checks reported:", ...lines, ...(view.omittedSeries ? [`  ${view.omittedSeries} more metrics are not shown.`] : [])];
}

export function goalStatusLines(goal: ProductGoal, metrics: GoalMetricsView | undefined): string[] {
  const folded = foldedCycles(goal);
  const outcome = goal.outcomes.at(-1);
  return [
    `${goal.title}  ${goal.id}`,
    `Project ${goal.projectId} · ${goal.status} · ${cycleText(goal)}${goal.standing?.wakeOn ? ` · wakes on ${goal.standing.wakeOn.join(", ")}` : ""}`,
    `Objective: ${goal.objective}`,
    ...(goal.reason ? [`Reason: ${goal.reason}`] : []),
    ...(goal.nextCycleAt ? [`Next cycle due ${goal.nextCycleAt}`] : []),
    ...(goal.activeTeamId || !goal.standing ? [`Time limit ${goal.deadlineAt}`] : []),
    ...(outcome ? [`Recorded outcome: ${outcome.result} · ${outcome.summary}`] : []),
    goal.cycles.length ? "Cycles:" : "No cycle has started.",
    ...(folded ? [`  ${folded} earlier cycles are summarized`] : []),
    ...goal.cycles.map(cycle => `  ${cycle.cycle}  ${cycle.status} · started ${cycle.startedAt} · team ${cycle.teamId}${cycle.reason ? ` · ${cycle.reason}` : ""}`),
    ...metricLines(metrics),
  ].map(clean);
}

export function spendCeilingLines(view: FuseView | undefined, projectId: string): string[] {
  if (!view) return ["The spend ceilings could not be read. Check them with infinite fuse."];
  const scopes = [["this project", view.projects.find(project => project.projectId === projectId)], ["the host", view.host]] as const;
  const limits = (reading: FusePeriodReading | undefined) => [
    ...(reading?.tokensLimit === undefined ? [] : [`${reading.tokensLimit} tokens`]),
    ...(reading?.listUsdLimit === undefined ? [] : [`$${formatUsd(reading.listUsdLimit)} at list price`]),
    ...(reading?.spentUsdLimit === undefined ? [] : [`$${formatUsd(reading.spentUsdLimit)} metered`]),
  ];
  return ([["Daily", "day"], ["Weekly", "week"]] as const).map(([label, window]) =>
    `${label} spend ceiling: ${scopes.flatMap(([name, scope]) => limits(scope?.[window]).map(limit => `${limit} for ${name}`)).join(", ") || "not set"}`);
}

function goalProject(groups: ProjectGroupList, projectId: string | undefined, bound: BoundProject): string {
  const { group, checkout } = resolveMissionProject(groups, projectId, process.cwd(), bound);
  if (checkout) return checkout;
  if (group.repos.length === 1) return group.repos[0]!.projectId;
  throw new Error(`A goal works in one repository. Choose one of ${clean(group.name)} with --project: ${group.repos.map(repo => repo.projectId).join(", ")}`);
}

async function startGoal(words: string[], options: Options, api: GoalApi, bound: BoundProject): Promise<void> {
  const file = options["--file"] === undefined ? {} : readJsonFile(String(options["--file"]), "goal");
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new Error("The goal file needs a JSON object. Nothing was sent.");
  const fields = file as Record<string, unknown>;
  const objective = words.join(" ").trim() || fields.objective;
  if (typeof objective !== "string") throw new Error(`Usage: ${USAGE.start}`);
  const every = options["--every"], wake = options["--wake"];
  const standing = every === undefined ? fields.standing : { shape: "objective", ...fields.standing as object, cadenceMinutes: Number(every) };
  if (wake !== undefined && standing === undefined) throw new Error("--wake applies to a standing goal. Add --every MINUTES.");
  const wanted = options["--project"] ?? fields.projectId;
  const projectId = goalProject(await api.json<ProjectGroupList>("/project-groups"), wanted === undefined ? undefined : String(wanted), bound);
  const id = String(fields.requestId ?? randomUUID());
  const body = {
    title: objective.trim().split("\n")[0]!.slice(0, 100),
    successCriteria: objective,
    ...fields,
    requestId: id, projectId, objective,
    ...(options["--success"] === undefined ? {} : { successCriteria: options["--success"] }),
    ...(standing === undefined ? {} : { standing: wake === undefined ? standing : { ...standing as object, wakeOn: String(wake).split(",") } }),
  };
  checked(() => parseGoalCreateBody(body));
  const goal = await send(api, "/goals", body, id);
  const ceilings = spendCeilingLines(await api.json<FuseView>("/fuse").catch(() => undefined), projectId);
  if (options["--json"]) {
    console.log(JSON.stringify(goal, null, 2));
    for (const line of ceilings) console.error(line);
    return;
  }
  console.log(clean(`Started goal ${goal.id} in ${projectId}. ${goal.standing
    ? `A cycle starts now and then every ${goal.standing.cadenceMinutes} minutes until you pause or cancel the goal.`
    : `It runs at most ${goal.maxRuns} cycles and stops at ${goal.deadlineAt}.`}`));
  for (const line of ceilings) console.log(line);
  console.log(`Follow it with infinite goal status ${goal.id}`);
}

const actionSchemas = { steer: goalSteerSchema, pause: goalActionSchema, resume: goalActionSchema, cancel: goalActionSchema, extend: goalExtendSchema, outcome: goalOutcomeSchema };
function actionFields(verb: keyof typeof actionSchemas, args: string[]): object | undefined {
  if (verb === "steer") return args.length ? { text: args.join(" ") } : undefined;
  if (verb === "extend") return args.length === 1 ? { minutes: Number(args[0]) } : undefined;
  if (verb !== "outcome") return args.length ? undefined : {};
  const [result, summary, evidence] = args;
  return args.length === 3 && ["achieved", "not-achieved", "inconclusive"].includes(result!) ? { result, summary, evidence } : undefined;
}

export async function handleGoalControlCommand(positional: string[], options: Options, api: GoalApi, bound: BoundProject): Promise<boolean> {
  const [name, ...args] = positional;
  if (name === undefined || !Object.hasOwn(USAGE, name)) throw new Error(GOAL_USAGE);
  const verb = name as Verb, usage = `Usage: ${USAGE[verb]}`;
  const accepted = ["--json", "--client-config", ...(verb === "start" ? ["--project", "--success", "--every", "--wake", "--file"] : [])];
  if (Object.keys(options).some(option => !accepted.includes(option))) throw new Error(usage);
  const print = (value: unknown, lines: () => string[]) => {
    if (options["--json"]) console.log(JSON.stringify(value, null, 2));
    else for (const line of lines()) console.log(line);
    return true;
  };
  if (verb === "start") { await startGoal(args, options, api, bound); return true; }
  if (verb === "list") {
    if (args.length) throw new Error(usage);
    const { goals } = await api.json<{ goals: ProductGoal[] }>("/goals");
    return print(goals, () => goalListLines(goals));
  }
  const id = args.shift()?.toLowerCase();
  if (id === undefined) throw new Error(usage);
  if (!z.uuid().safeParse(id).success) throw new Error("Give the whole goal ID. infinite goal list prints it.");
  const path = `/goals/${id}`;
  if (verb === "status") {
    if (args.length) throw new Error(usage);
    const goal = await api.json<ProductGoal>(path);
    const metrics = await api.json<GoalMetricsView>(`${path}/metrics`).catch(() => undefined);
    return print({ ...goal, metrics }, () => goalStatusLines(goal, metrics));
  }
  const fields = actionFields(verb, args);
  if (fields === undefined) throw new Error(usage);
  const current = await api.json<ProductGoal>(path);
  const verdictId = verb === "outcome" && current.stopReason === "provisional-met" ? current.cycles.filter(cycle => cycle.assessment).at(-1)?.assessment?.verdictId : undefined;
  const body = checked(() => actionSchemas[verb].parse({ requestId: randomUUID(), revision: current.revision, ...fields, ...(verdictId ? { verdictId } : {}) }));
  const goal = await send(api, `${path}/${verb}`, body, id);
  return print(goal, () => [clean(`Goal ${id} ${verb} accepted · ${goal.status}${verb === "extend" ? ` · time limit ${goal.deadlineAt}` : ""}${goal.reason ? ` · ${goal.reason}` : ""}`)]);
}
