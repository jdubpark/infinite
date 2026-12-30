import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { MissionProjectTarget } from "./board-cli.js";
import type { ClientApi } from "./client-api.js";
import type { FuseView } from "./fuse/service.js";
import type { FusePeriodReading } from "./fuse/types.js";
import type { GoalMetricsView } from "./goal-metrics.js";
import { foldedCycles } from "./goal-standing.js";
import { goalActionSchema, goalExtendSchema, goalOutcomeSchema, goalSteerSchema, type ProductGoal } from "./goal-types.js";
import { boundText, clean, readJsonFile } from "./objective-cli.js";
import { parseGoalCreateBody } from "./objective-input.js";
import type { ProjectGroupList } from "./project-group-types.js";
import { formatUsd } from "./usage.js";

type GoalApi = Pick<ClientApi, "json">;
type Options = Record<string, string | boolean>;
export type ProjectResolver = (groups: ProjectGroupList, projectId: string | undefined) => MissionProjectTarget;

const USAGE = {
  start: 'infinite goal start "SENTENCE" [--project ID] [--success TEXT] [--every MINUTES] [--wake KIND,...] [--base latest|best] [--file FILE] [--json]',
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
export const GOAL_HELP = `${USAGE.start}
                                          --every makes a standing goal that starts cycles until you stop it
                                          --base best starts each cycle from the best measured commit
infinite goal list [--json] | status ID [--json] | steer ID TEXT | pause|resume|cancel ID | extend ID MINUTES
infinite goal outcome ID achieved|not-achieved|inconclusive "SUMMARY" "EVIDENCE"
infinite goal relay ID [--json]             Inspect recorded optimization relay decisions (owner, direct connection)
infinite goal relay ID --evaluator PATH [--json]  Inspect observed calibration evidence`;

export const START_OPTIONS: Record<string, string[]> = { goal: ["--success", "--every", "--wake", "--base"], start: ["--minutes"] };
export function assertOnlyOptions(options: Options, accepted: string[], usage: string): void {
  const extra = Object.keys(options).find(option => option !== "--client-config" && !accepted.includes(option));
  if (extra) throw new Error(`${extra} does not apply here. ${usage}`);
}

function checked<T>(parse: () => T): T {
  try { return parse(); }
  catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    throw new Error(`The host would refuse this goal request, so nothing was sent. ${error.issues.map(issue => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")}`);
  }
}

export async function confirmed<T>(request: Promise<T>, check: string): Promise<T> {
  try { return await request; }
  catch (error) {
    const { status, code } = error as { status?: unknown; code?: unknown };
    const unclear = status === 408 || code === "response-too-large" || ((status === 404 || status === 409) && code === undefined);
    const unsent = status === undefined && ["device-refused", "handshake-closed", "handshake-timeout", "offline"].includes(String(code));
    if (unsent || (typeof status === "number" && status < 500 && !unclear)) throw error;
    throw new Error(`The host did not confirm this request, and it may have applied it. ${(error as Error).message}\nRun ${check} on the same host before you send it again.`);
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
  const missing = [
    ...(view.omittedSeries ? [`  ${view.omittedSeries} more ${view.omittedSeries === 1 ? "metric is" : "metrics are"} not shown.`] : []),
    ...(view.omittedValues ? [`  ${view.omittedValues} more ${view.omittedValues === 1 ? "value was" : "values were"} not kept.`] : []),
    ...(view.dropped ? [`  The values of ${view.dropped} earlier ${view.dropped === 1 ? "cycle" : "cycles"} were discarded.`] : []),
  ];
  if (view.series.length === 0) return missing.length ? ["No metric values are kept.", ...missing] : ["No reviewed cycle reported a metric."];
  const lines = view.series.map(series => {
    const latest = series.points.at(-1)!;
    const bounds = (latest.bounds ?? []).map(bound => `bound ${boundText(bound)}`);
    return `  ${series.name} (${series.label ?? `command ${series.command.slice(0, 12)}`}): ${latest.value} in cycle ${latest.cycle} · ${bounds.join(" · ") || "no bound"}`;
  });
  return ["Latest metric values the project's checks reported:", ...lines, ...missing];
}

function goalStatusLines(goal: ProductGoal, metrics: GoalMetricsView | undefined): string[] {
  const folded = foldedCycles(goal);
  const outcome = goal.outcomes.at(-1), direction = goal.steering.at(-1);
  return [
    `${goal.title}  ${goal.id}`,
    `Project ${goal.projectId} · ${goal.status} · revision ${goal.revision} · ${cycleText(goal)}${goal.standing?.wakeOn ? ` · wakes on ${goal.standing.wakeOn.join(", ")}` : ""}`,
    `Objective: ${goal.objective}`,
    ...(direction ? [`Latest of ${goal.steering.length} ${goal.steering.length === 1 ? "direction" : "directions"}: ${direction.text}`] : []),
    ...(goal.reason ? [`Reason: ${goal.reason}`] : []),
    ...(goal.nextCycleAt ? [`Next cycle due ${goal.nextCycleAt}`] : []),
    ...(goal.nextBase ? [`Next cycle starts from cycle ${goal.nextBase.cycle}. ${goal.nextBase.reason}`] : []),
    ...(goal.activeTeamId || !goal.standing ? [`Time limit ${goal.deadlineAt}`] : []),
    ...(outcome ? [`Recorded outcome: ${outcome.result} · ${outcome.summary}`] : []),
    goal.cycles.length ? "Cycles:" : "No cycle has started.",
    ...(folded ? [`  ${folded} earlier cycles are summarized`] : []),
    ...goal.cycles.map(cycle => `  ${cycle.cycle}  ${cycle.status} · started ${cycle.startedAt} · team ${cycle.teamId}${cycle.reason ? ` · ${cycle.reason}` : ""}`),
    ...metricLines(metrics),
  ].map(clean);
}

function spendCeilingLines(view: FuseView | undefined, projectId: string): string[] {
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

function goalProject({ group, checkout }: MissionProjectTarget, named: boolean): string {
  if (checkout) return checkout;
  if (named && group.repos.length === 1) return group.repos[0]!.projectId;
  throw new Error(`${named ? "A goal works in one repository." : "The checkout bound to this directory is no longer in its project."} Choose one of ${clean(group.name)} with --project: ${group.repos.map(repo => repo.projectId).join(", ")}`);
}

const outsideFile: Record<string, string> = { standing: "Use --every, --wake and --base.", requestId: "The command chooses it.", parallelism: "The host sets it." };

async function startGoal(words: string[], options: Options, api: GoalApi, resolve: ProjectResolver): Promise<void> {
  const file = options["--file"] === undefined ? {} : readJsonFile(String(options["--file"]), "goal");
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new Error("The goal file needs a JSON object. Nothing was sent.");
  const fields = file as Record<string, unknown>;
  const outside = Object.keys(outsideFile).find(name => Object.hasOwn(fields, name));
  if (outside) throw new Error(`The goal file cannot set ${outside}. ${outsideFile[outside]} Nothing was sent.`);
  const objective = words.length ? words.join(" ").trim() : fields.objective;
  if (typeof objective !== "string" || !objective) throw new Error(`Usage: ${USAGE.start}`);
  const every = options["--every"], wake = options["--wake"], base = options["--base"];
  const standingOnly = ["--wake", "--base"].find(name => options[name] !== undefined);
  if (standingOnly && every === undefined) throw new Error(`${standingOnly} applies to a standing goal. Add --every MINUTES.`);
  const wanted = options["--project"] === undefined ? fields.projectId : options["--project"];
  if (wanted !== undefined && typeof wanted !== "string") throw new Error("The goal file needs projectId as text. Nothing was sent.");
  const projectId = goalProject(resolve(await api.json<ProjectGroupList>("/project-groups"), wanted), wanted !== undefined), id = randomUUID();
  const body = {
    title: objective.trim().split("\n")[0]!.slice(0, 100),
    successCriteria: objective,
    ...fields,
    requestId: id, projectId, objective,
    ...(options["--success"] === undefined ? {} : { successCriteria: options["--success"] }),
    ...(every === undefined ? {} : { standing: { shape: "objective", cadenceMinutes: Number(every), ...(wake === undefined ? {} : { wakeOn: String(wake).split(",") }), ...(base === undefined ? {} : { base }) } }),
  };
  checked(() => parseGoalCreateBody(body));
  const goal = await confirmed(api.json<ProductGoal>("/goals", body), `infinite goal status ${id}`);
  const limit = (first: string, last?: string) => goal.extendMinutes && first !== last ? `${first}. While its team is active, the host can extend that to ${last}` : first;
  if (options["--json"]) console.log(JSON.stringify(goal, null, 2));
  else console.log(clean(`Started goal ${goal.id} in ${projectId}. ${goal.standing
    ? `It runs a cycle every ${goal.standing.cadenceMinutes} minutes until you pause or cancel it. Each cycle runs at most ${limit(`${goal.maxMinutes} minutes`, `${goal.maxTotalMinutes} minutes`)}.`
    : `It runs at most ${goal.maxRuns} cycles and stops at ${limit(goal.deadlineAt, goal.ceilingAt)}.`}`) + `\nFollow it with infinite goal status ${goal.id}`);
  (options["--json"] ? console.error : console.log)(spendCeilingLines(await api.json<FuseView>("/fuse").catch(() => undefined), projectId).join("\n"));
}

const actionSchemas = { steer: goalSteerSchema, pause: goalActionSchema, resume: goalActionSchema, cancel: goalActionSchema, extend: goalExtendSchema, outcome: goalOutcomeSchema };
function actionFields(verb: keyof typeof actionSchemas, args: string[]): object | undefined {
  if (verb === "steer") return args.length ? { text: args.join(" ") } : undefined;
  if (verb === "extend") return args.length === 1 ? { minutes: Number(args[0]) } : undefined;
  if (verb !== "outcome") return args.length ? undefined : {};
  const [result, summary, evidence] = args;
  return args.length === 3 && ["achieved", "not-achieved", "inconclusive"].includes(result!) ? { result, summary, evidence } : undefined;
}

export async function handleGoalControlCommand(positional: string[], options: Options, api: GoalApi, resolve: ProjectResolver): Promise<boolean> {
  const [name, ...args] = positional;
  if (name === undefined || !Object.hasOwn(USAGE, name)) throw new Error(GOAL_USAGE);
  const verb = name as Verb, usage = `Usage: ${USAGE[verb]}`;
  assertOnlyOptions(options, ["--json", ...(verb === "start" ? ["--project", "--success", "--every", "--wake", "--base", "--file"] : [])], usage);
  const print = (value: unknown, lines: () => string[]) => {
    if (options["--json"]) console.log(JSON.stringify(value, null, 2));
    else for (const line of lines()) console.log(line);
    return true;
  };
  if (verb === "start") { await startGoal(args, options, api, resolve); return true; }
  if (verb === "list") {
    if (args.length) throw new Error(usage);
    const { goals } = await api.json<{ goals: ProductGoal[] }>("/goals");
    return print(goals, () => goalListLines(goals));
  }
  const id = args.shift();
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
  const body = checked(() => actionSchemas[verb].parse({ requestId: randomUUID(), revision: current.revision, ...fields }));
  const goal = await confirmed(api.json<ProductGoal>(`${path}/${verb}`, body), `infinite goal status ${id}`);
  return print(goal, () => [clean(`Goal ${id} ${verb} accepted · ${goal.status}${verb === "extend" ? ` · time limit ${goal.deadlineAt}` : ""}${goal.reason ? ` · ${goal.reason}` : ""}`)]);
}
