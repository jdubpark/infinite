import { createHash } from "node:crypto";
import type { CheckObservation } from "./check-observations.js";
import { canonicalJson } from "./evidence/crypto.js";
import type { GoalCycle } from "./goal-types.js";
import { definitionDigest, type ObjectiveReceipt } from "./objective-receipts.js";
import { commandDigest } from "./objective-input.js";
import { readStoredRecord } from "./objective-record.js";
import type { Criterion } from "./objective-types.js";
import { pinReason } from "./pin-result.js";
import type { TeamRegister } from "./team-register.js";
import type { TeamCommand } from "./team-types.js";

export const GOAL_METRICS = { values: 16, entries: 50, series: 8, label: 200, bounds: 8 } as const;

export type CycleValue = { command: string; name: string; value: number; at: string };
export type CycleBound = { criterion: string; digest: string; command: string; name: string; atMost?: number; atLeast?: number; unit?: string };
export type CycleMetrics = { run: string; revision: number; head: string; values: CycleValue[]; more: number; bounds?: CycleBound[] };
export type GoalMetrics = { entries: CycleMetrics[]; dropped: number };
export type PointBound = Omit<CycleBound, "command" | "name">;
export type MetricPoint = { cycle: number; run: string; revision: number; head: string; value: number; at: string; bounds?: PointBound[] };
export type MetricSeries = { command: string; label?: string; name: string; configured: boolean; points: MetricPoint[] };
export type GoalMetricsView = { series: MetricSeries[]; omittedSeries: number; omittedValues: number; dropped: number };
export type BestGap = { criterion: string; digest: string; gap: number };
export type BestCycle = BestGap & { run: string };
type Cycles = readonly Pick<GoalCycle, "teamId">[];
type MetricsHolder = { goal: { cycles: Cycles }; metrics?: unknown };
export type ReviewedRuns = { reviewedObservations?(run: string): readonly CheckObservation[] | undefined; objectiveTests?: Pick<TeamRegister, "reviewedReceipts" | "reviewedPins"> };

const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const identity = (command: string, name: string) => createHash("sha256").update(canonicalJson({ command, name })).digest("hex");
const kept = (state: GoalMetrics): GoalMetrics | undefined => state.entries.length || state.dropped ? state : undefined;
function assign(holder: MetricsHolder, next: GoalMetrics | undefined) {
  if (next) holder.metrics = next;
  else delete holder.metrics;
}

const record = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
const isValue = (value: unknown) => record(value, ["command", "name", "value", "at"]) && typeof value.command === "string"
  && typeof value.name === "string" && typeof value.value === "number" && Number.isFinite(value.value) && typeof value.at === "string";
const optionalNumber = (value: unknown) => value === undefined || (typeof value === "number" && Number.isFinite(value));
const isBound = (value: unknown) => record(value, ["criterion", "digest", "command", "name", "atMost", "atLeast", "unit"]) && typeof value.criterion === "string"
  && typeof value.digest === "string" && typeof value.command === "string" && typeof value.name === "string"
  && optionalNumber(value.atMost) && optionalNumber(value.atLeast) && (value.unit === undefined || typeof value.unit === "string");
const isBounds = (value: unknown) => value === undefined || (Array.isArray(value) && value.length <= GOAL_METRICS.bounds && value.every(isBound));
const isEntry = (value: unknown) => record(value, ["run", "revision", "head", "values", "more", "bounds"]) && isBounds(value.bounds) && typeof value.run === "string"
  && Number.isSafeInteger(value.revision) && typeof value.head === "string" && count(value.more) && Array.isArray(value.values) && value.values.every(isValue);

export function isGoalMetrics(value: unknown): value is GoalMetrics {
  return record(value, ["entries", "dropped"]) && count(value.dropped) && Array.isArray(value.entries) && value.entries.every(isEntry);
}

export function cycleEntry(run: string, observations: readonly CheckObservation[] | undefined, bounds?: readonly CycleBound[]): CycleMetrics | undefined {
  const values = (observations ?? []).filter(item => item.state === "value" && typeof item.value === "number")
    .sort((a, b) => byteOrder(a.command, b.command) || byteOrder(a.name, b.name));
  const first = values[0];
  if (first === undefined) return undefined;
  const held = (bounds ?? []).slice(0, GOAL_METRICS.bounds).map(item => ({ ...item }));
  return { run, revision: first.revision, head: first.head, more: Math.max(0, values.length - GOAL_METRICS.values),
    values: values.slice(0, GOAL_METRICS.values).map(item => ({ command: item.command, name: item.name, value: item.value!, at: item.at })),
    ...(held.length === 0 ? {} : { bounds: held }) };
}

export function settleCycleMetrics(state: GoalMetrics | undefined, run: string, observations: readonly CheckObservation[] | undefined, bounds?: readonly CycleBound[]): GoalMetrics | undefined {
  const entry = cycleEntry(run, observations, bounds);
  const others = (state?.entries ?? []).filter(item => item.run !== run);
  return kept({ entries: entry ? [...others, entry] : others, dropped: state?.dropped ?? 0 });
}

export function pruneGoalMetrics(state: GoalMetrics | undefined, cycles: Cycles): GoalMetrics | undefined {
  if (!state) return undefined;
  const order = new Map(cycles.map((cycle, index) => [cycle.teamId, index]));
  const held = state.entries.filter(item => order.has(item.run)).sort((a, b) => order.get(a.run)! - order.get(b.run)!);
  const entries = held.slice(-GOAL_METRICS.entries);
  return kept({ entries, dropped: state.dropped + state.entries.length - entries.length });
}

export function boundsOf(receipts: readonly ObjectiveReceipt[]): CycleBound[] {
  const bounds: CycleBound[] = [];
  for (const receipt of receipts) {
    const { detail } = receipt;
    if (receipt.subject !== "criterion" || detail.kind !== "metric" || receipt.digest === undefined) continue;
    const { atMost, atLeast, unit } = detail.bound;
    bounds.push({ criterion: receipt.id, digest: receipt.digest, command: detail.command, name: detail.name,
      ...(atMost === undefined ? {} : { atMost }), ...(atLeast === undefined ? {} : { atLeast }), ...(unit === undefined ? {} : { unit }) });
  }
  return bounds.slice(0, GOAL_METRICS.bounds);
}

export function settleMetrics(holder: MetricsHolder, run: string, observations: readonly CheckObservation[] | undefined, bounds?: readonly CycleBound[]) {
  if (holder.metrics !== undefined && !isGoalMetrics(holder.metrics)) return;
  assign(holder, settleCycleMetrics(holder.metrics, run, observations, bounds));
}

const isGap = (value: unknown): value is BestGap => record(value, ["criterion", "digest", "gap"]) && typeof value.criterion === "string"
  && typeof value.digest === "string" && typeof value.gap === "number" && Number.isFinite(value.gap);
const gapOf = (bound: Pick<CycleBound, "atMost" | "atLeast">, value: number) =>
  Math.min(Number.MAX_VALUE, Math.max(0, value - (bound.atMost ?? Infinity), (bound.atLeast ?? -Infinity) - value));

export function provenGap(criterion: Criterion, runs: ReviewedRuns, run: string, head = ""): number | undefined {
  const { id, check, threshold } = criterion;
  if (check.kind !== "metric" || threshold.kind !== "bound") return undefined;
  const receipts = runs.objectiveTests?.reviewedReceipts(run, head), pins = runs.objectiveTests?.reviewedPins(run, head);
  const digest = definitionDigest(criterion);
  const receipt = receipts === "pending" ? undefined : receipts?.find(item => item.subject === "criterion" && item.id === id && item.digest === digest && item.commit === head);
  const value = pins !== "pending" && pinReason(criterion, head, pins) === undefined ? runs.reviewedObservations?.(run)?.find(item => item.head === head && item.command === check.command && item.name === check.name)?.value : undefined;
  const measured = value === undefined ? undefined : gapOf(threshold, value);
  return receipt?.outcome === (measured === 0 ? "pass" : "fail") ? measured : undefined;
}

export function settleBestGaps(holder: { goal: { id: string }; objectiveRecord?: unknown; bestGaps?: unknown }, runs: ReviewedRuns, run: string, head = ""): boolean {
  const state = readStoredRecord(holder.objectiveRecord, { kind: "goal", goalId: holder.goal.id });
  if (state.kind !== "ready") return false;
  const stored = Array.isArray(holder.bestGaps) ? holder.bestGaps.filter(isGap) : [];
  const next: BestGap[] = [];
  let closer = false;
  for (const criterion of state.record.criteria) {
    const { id, check, threshold } = criterion;
    if (criterion.state !== "active" || check.kind !== "metric" || threshold.kind !== "bound") continue;
    const digest = definitionDigest(criterion);
    const best = stored.find(row => row.criterion === id && row.digest === digest)?.gap;
    const gap = provenGap(criterion, runs, run, head);
    if (gap !== undefined && best !== undefined && gap < best) closer = true;
    const known = [best, gap].filter(item => item !== undefined);
    if (known.length) next.push({ criterion: id, digest, gap: Math.min(...known) });
  }
  if (next.length) holder.bestGaps = next;
  else delete holder.bestGaps;
  return closer;
}

export function fillBounds(holder: MetricsHolder, bounds: (run: string, head: string) => readonly CycleBound[] | undefined): CycleMetrics | false {
  const state = holder.metrics;
  if (!isGoalMetrics(state)) return false;
  const newest = [...holder.goal.cycles].reverse().map(cycle => state.entries.find(item => item.run === cycle.teamId)).find(item => item !== undefined);
  if (newest === undefined || newest.bounds !== undefined) return false;
  const found = bounds(newest.run, newest.head);
  if (found === undefined || found.length === 0) return false;
  const held = found.slice(0, GOAL_METRICS.bounds).map(item => ({ ...item }));
  holder.metrics = { ...state, entries: state.entries.map(item => (item === newest ? { ...item, bounds: held } : item)) };
  return newest;
}

export function pruneMetrics(holder: MetricsHolder) {
  if (isGoalMetrics(holder.metrics)) assign(holder, pruneGoalMetrics(holder.metrics, holder.goal.cycles));
}

function label(command: TeamCommand) {
  const characters = [...[command.command, ...command.args].join(" ")];
  return characters.length <= GOAL_METRICS.label ? characters.join("") : `${characters.slice(0, GOAL_METRICS.label - 1).join("")}…`;
}

export function goalMetricsRead(stored: unknown, cycles: readonly Pick<GoalCycle, "teamId" | "cycle">[], configured: readonly TeamCommand[]): GoalMetricsView {
  const state = isGoalMetrics(stored) ? stored : undefined;
  const position = new Map(cycles.map((cycle, index) => [cycle.teamId, index]));
  const entries = (state?.entries ?? []).filter(item => position.has(item.run)).sort((a, b) => position.get(a.run)! - position.get(b.run)!);
  const labels = new Map<string, string>();
  for (const command of configured) { const digest = commandDigest(command); if (!labels.has(digest)) labels.set(digest, label(command)); }
  const series = new Map<string, { id: string; command: string; name: string; newest: string; points: MetricPoint[] }>();
  for (const entry of entries) {
    const cycle = cycles[position.get(entry.run)!]!.cycle;
    for (const value of entry.values) {
      const id = identity(value.command, value.name);
      const found = series.get(id) ?? { id, command: value.command, name: value.name, newest: value.at, points: [] };
      if (value.at > found.newest) found.newest = value.at;
      const overlay = (entry.bounds ?? []).filter(item => item.command === value.command && item.name === value.name)
        .map(({ command: _command, name: _name, ...rest }): PointBound => rest);
      found.points.push({ cycle, run: entry.run, revision: entry.revision, head: entry.head, value: value.value, at: value.at,
        ...(overlay.length === 0 ? {} : { bounds: overlay }) });
      series.set(id, found);
    }
  }
  const ranked = [...series.values()].sort((a, b) => (a.newest === b.newest ? byteOrder(a.id, b.id) : a.newest > b.newest ? -1 : 1));
  const shown = ranked.slice(0, GOAL_METRICS.series).map(({ command, name, points }): MetricSeries => {
    const text = labels.get(command);
    return { command, ...(text === undefined ? {} : { label: text }), name, configured: text !== undefined, points };
  });
  return { series: shown, omittedSeries: ranked.length - shown.length, omittedValues: entries.reduce((sum, entry) => sum + entry.more, 0), dropped: state?.dropped ?? 0 };
}
