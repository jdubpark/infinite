import { existsSync } from "node:fs";
import { provenGap, type BestCycle, type ReviewedRuns } from "./goal-metrics.js";
import { classifyCycle, isReviewed, keptCycles, latestReviewed } from "./goal-standing.js";
import type { CycleClass, GoalCycle, ProductGoal } from "./goal-types.js";
import type { GoalHolder } from "./objective-goals.js";
import { definitionDigest } from "./objective-receipts.js";
import { readStoredRecord } from "./objective-record.js";
import type { TeamView } from "./team-types.js";
import { addRollups, type StoredRollup } from "./team-usage.js";
import type { Config } from "./types.js";

export type ParentRuns = ReviewedRuns & { get(id: string): Pick<TeamView, "workspace" | "workspaceRemovedAt"> };

function onlyMetric({ goal, objectiveRecord }: GoalHolder) {
  const state = readStoredRecord(objectiveRecord, { kind: "goal", goalId: goal.id });
  const metrics = state.kind === "ready" ? state.record.criteria.filter(item => item.state === "active" && item.check.kind === "metric") : [];
  return metrics.length === 1 ? metrics[0] : undefined;
}

export function settleBest(holder: GoalHolder, runs: ReviewedRuns, run: string, head?: string) {
  const { cycles, standing } = holder.goal;
  if (standing?.base !== "best" || latestReviewed(cycles)?.teamId !== run) return;
  const metric = onlyMetric(holder), gap = metric && provenGap(metric, runs, run, head), { best } = holder;
  if (!metric || gap === undefined) return;
  const next = { criterion: metric.id, digest: definitionDigest(metric), gap, run };
  if (best?.criterion !== next.criterion || best.digest !== next.digest || gap <= best.gap) holder.best = next;
}

function lossOf(holder: GoalHolder, best: BestCycle, at: number, config: Config, runs: ParentRuns): string | undefined {
  const { cycles, projectId } = holder.goal, metric = onlyMetric(holder);
  if (at < 0) return "The goal no longer lists it.";
  if (config.projects.find(project => project.id === projectId)?.team?.delivery) return "The project now has a delivery policy.";
  const later = cycles.slice(at + 1).find(cycle => isReviewed(cycle) && cycle.startedFrom === undefined);
  if (later) return `The base branch can hold the work of cycle ${later.cycle}, which is newer.`;
  if (metric?.id !== best.criterion || definitionDigest(metric) !== best.digest) return "The goal's metric criterion changed.";
  if (provenGap(metric, runs, best.run, cycles[at]!.headCommit) !== best.gap) return "Its review or its number no longer holds.";
  const { workspace, workspaceRemovedAt } = runs.get(best.run);
  return workspaceRemovedAt || !existsSync(workspace) ? "Its workspace is gone." : undefined;
}

export function parentCycle(holder: GoalHolder, config: Config, runs: ParentRuns): { cycle?: GoalCycle; reason: string; lost?: string } {
  const { goal: { cycles }, best } = holder, latest = latestReviewed(cycles), reason = "It is the latest reviewed cycle.";
  const at = cycles.findIndex(cycle => cycle.teamId === best?.run), cycle = cycles[at];
  if (!best || cycle && cycle === latest) return { cycle: latest, reason };
  const why = lossOf(holder, best, at, config, runs), lost = `${cycle ? `Cycle ${cycle.cycle}` : "A folded cycle"} had the best trusted value and is no longer a base. ${why}`;
  return why ? { cycle: latest, reason: `${reason} ${lost}`, lost: `${lost} The goal goes on from the latest reviewed cycle.` }
    : { cycle, reason: "It has the trusted value closest to the bound." };
}

export function leftBehind({ cycles, standing }: ProductGoal, parentRunId?: string): GoalCycle[] {
  const absent: GoalCycle[] = [];
  let from = standing?.base === "best" ? cycles.find(cycle => cycle.teamId === parentRunId)?.cycle : undefined;
  for (const cycle of cycles.filter(isReviewed).reverse()) {
    if (cycle.cycle === from) from = cycle.startedFrom;
    else if (from !== undefined && cycle.cycle > from && cycle.headCommit !== cycle.baseCommit) absent.unshift(cycle);
  }
  return absent;
}

export function foldCycles(holder: GoalHolder, rollupOf: (cycle: GoalCycle) => StoredRollup) {
  const { goal, best } = holder, cutoff = goal.cycles.length - keptCycles;
  if (cutoff <= 0) return;
  const keep = new Set([latestReviewed(goal.cycles)?.teamId, best?.run, goal.activeTeamId]);
  const folded = goal.cycles.slice(0, cutoff).filter(cycle => !keep.has(cycle.teamId));
  if (!folded.length) return;
  const totals: Record<CycleClass, number> = { reviewed: 0, "no-change": 0, failed: 0, excluded: 0, ...goal.cycleTotals };
  for (const cycle of folded) totals[cycle.class ?? classifyCycle({ status: cycle.status, fuseOpen: false, ownerStop: false })]++;
  goal.cycleTotals = totals;
  goal.foldedUsage = addRollups([...(goal.foldedUsage ? [goal.foldedUsage] : []), ...folded.map(rollupOf)]);
  goal.foldedMembers = (goal.foldedMembers ?? 0) + folded.reduce((sum, cycle) => sum + cycle.memberCount, 0);
  goal.cycles = goal.cycles.filter(cycle => !folded.includes(cycle));
}
