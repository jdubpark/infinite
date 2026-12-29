import { closeSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import type { ClientApi } from "./client-api.js";
import { requestIdFrom, revisionFrom, sendOnce } from "./client-request.js";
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
  start: 'infinite goal start "SENTENCE" [--project ID] [--success TEXT] [--every MINUTES] [--wake KIND,...] [--file FILE] [--request-id UUID] [--json]',
  list: "infinite goal list [--json]",
  status: "infinite goal status ID [--json]",
  steer: 'infinite goal steer ID "TEXT" [--request-id UUID --revision N] [--json]',
  pause: "infinite goal pause ID [--request-id UUID --revision N] [--json]",
  resume: "infinite goal resume ID [--request-id UUID --revision N] [--json]",
  cancel: "infinite goal cancel ID [--request-id UUID --revision N] [--json]",
  extend: "infinite goal extend ID MINUTES [--request-id UUID --revision N] [--json]",
  outcome: 'infinite goal outcome ID achieved|not-achieved|inconclusive "SUMMARY" "EVIDENCE" [--request-id UUID --revision N] [--json]',
};
type Verb = keyof typeof USAGE;
export const GOAL_USAGE = `Usage: ${[...Object.values(USAGE), "infinite goal record|verdicts|relay ID"].join("\n       ")}`;
export const GOAL_HELP = `${USAGE.start}
                                          --every makes a standing goal that starts cycles until you stop it
infinite goal list [--json] | status ID [--json] | steer ID TEXT | pause|resume|cancel ID | extend ID MINUTES
infinite goal outcome ID achieved|not-achieved|inconclusive "SUMMARY" "EVIDENCE"
infinite goal relay ID [--json]             Inspect recorded optimization relay decisions (owner, direct connection)
infinite goal relay ID --evaluator PATH [--json]  Inspect observed calibration evidence`;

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
  try {
    const file = openSync(path, "r"), bytes = Buffer.alloc(FILE_BYTES + 1);
    try {
      let length = 0;
      for (let read = -1; read !== 0 && length < bytes.length; length += read) read = readSync(file, bytes, length, bytes.length - length, null);
      if (length <= FILE_BYTES) text = bytes.toString("utf8", 0, length);
    } finally { closeSync(file); }
  } catch { throw new Error(`The ${what} file cannot be read. Nothing was sent.`); }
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

const outsideFile: Record<string, string> = { standing: "Use --every and --wake.", requestId: "Use --request-id.", parallelism: "The host sets it." };

async function startGoal(words: string[], options: Options, api: GoalApi, bound: BoundProject): Promise<void> {
  const file = options["--file"] === undefined ? {} : readJsonFile(String(options["--file"]), "goal");
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new Error("The goal file needs a JSON object. Nothing was sent.");
  const fields = file as Record<string, unknown>;
  const outside = Object.keys(outsideFile).find(name => Object.hasOwn(fields, name));
  if (outside) throw new Error(`The goal file cannot set ${outside}. ${outsideFile[outside]} Nothing was sent.`);
  const objective = words.length ? words.join(" ").trim() : fields.objective;
  if (typeof objective !== "string" || !objective) throw new Error(`Usage: ${USAGE.start}`);
  const every = options["--every"], wake = options["--wake"];
  if (wake !== undefined && every === undefined) throw new Error("--wake applies to a standing goal. Add --every MINUTES.");
  const id = requestIdFrom(options), wanted = { ...fields, ...(options["--project"] === undefined ? {} : { projectId: options["--project"] }) };
  const projectId = goalProject(await api.json<ProjectGroupList>("/project-groups"), "projectId" in wanted ? String(wanted.projectId) : undefined, bound);
  const body = {
    title: objective.trim().split("\n")[0]!.slice(0, 100),
    successCriteria: objective,
    ...fields,
    requestId: id, projectId, objective,
    ...(options["--success"] === undefined ? {} : { successCriteria: options["--success"] }),
    ...(every === undefined ? {} : { standing: { shape: "objective", cadenceMinutes: Number(every), ...(wake === undefined ? {} : { wakeOn: String(wake).split(",") }) } }),
  };
  checked(() => parseGoalCreateBody(body));
  const goal = await sendOnce<ProductGoal>(api, "/goals", body, { words: ["goal", "start", ...words], options, inspect: ["goal", "status", id] });
  const ceilings = spendCeilingLines(await api.json<FuseView>("/fuse").catch(() => undefined), projectId);
  if (options["--json"]) {
    console.log(JSON.stringify(goal, null, 2));
    for (const line of ceilings) console.error(line);
    return;
  }
  console.log(clean(`Goal ${goal.id} in ${projectId} is ${goal.status}. ${goal.status !== "running" ? "This request had already created it, so nothing new started."
    : goal.standing ? `It runs a cycle every ${goal.standing.cadenceMinutes} minutes until you pause or cancel it.`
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

function answeredAssessment(goal: ProductGoal, revision: number): { verdictId?: string } {
  const recorded = goal.outcomes.find(outcome => outcome.revision === revision + 1);
  const newest = goal.stopReason === "provisional-met" ? goal.cycles.filter(cycle => cycle.assessment).at(-1)?.assessment : undefined;
  const verdictId = recorded ? recorded.verdictId : newest?.verdictId;
  return verdictId ? { verdictId } : {};
}

export async function handleGoalControlCommand(positional: string[], options: Options, api: GoalApi, bound: BoundProject): Promise<boolean> {
  const [name, ...args] = positional;
  if (name === undefined || !Object.hasOwn(USAGE, name)) throw new Error(GOAL_USAGE);
  const verb = name as Verb, usage = `Usage: ${USAGE[verb]}`;
  const accepted = ["--json", "--client-config", ...(verb === "start" ? ["--project", "--success", "--every", "--wake", "--file", "--request-id"] : verb in actionSchemas ? ["--request-id", "--revision"] : [])];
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
  const current = await api.json<ProductGoal>(path), revision = revisionFrom(options, current.revision);
  const body = checked(() => actionSchemas[verb].parse({ requestId: requestIdFrom(options), revision, ...fields, ...(verb === "outcome" ? answeredAssessment(current, revision) : {}) }));
  const goal = await sendOnce<ProductGoal>(api, `${path}/${verb}`, body, { words: ["goal", verb, id, ...args], options, inspect: ["goal", "status", id] });
  return print(goal, () => [clean(`Goal ${id} ${verb} accepted · ${goal.status}${verb === "extend" ? ` · time limit ${goal.deadlineAt}` : ""}${goal.reason ? ` · ${goal.reason}` : ""}`)]);
}
