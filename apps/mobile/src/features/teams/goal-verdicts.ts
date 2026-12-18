import type { AssessedState, ComposedState, GoalAssessment, GoalVerdictView, VerdictCounts } from "../../api/client";
import type { GoalCycle, GoalResult, ProductGoal } from "./model";

export const ASSESSMENT_LABEL = "Agent assessment, provisional";
export const ASSESSED_LABELS: Record<AssessedState, string> = { met: "Met", "not-met": "Not met", inconclusive: "Inconclusive" };
export type AssessedGoal = Omit<ProductGoal, "cycles" | "outcomes"> & {
  cycles: (GoalCycle & { assessment?: GoalAssessment })[];
  outcomes: { result: GoalResult; summary: string; evidence: string; at: string; revision: number; verdictId?: string }[];
};

export const countsText = (counts: VerdictCounts) => `${counts.met} met · ${counts.notMet} not met · ${counts.inconclusive} inconclusive · ${counts.pendingOwner} waiting for you`;
export const resultText = (assessment: Pick<GoalAssessment, "result" | "evaluatorResult">) =>
  `Result: ${ASSESSED_LABELS[assessment.result]}${assessment.evaluatorResult && assessment.evaluatorResult !== assessment.result ? ` · The evaluator’s own result: ${ASSESSED_LABELS[assessment.evaluatorResult]}` : ""}`;
export const criterionState = (state: ComposedState) => state === "pending-owner" ? "Waiting for you" : ASSESSED_LABELS[state];
export const newestVerdictId = (cycles: { assessment?: GoalAssessment }[]) => [...cycles].reverse().find(cycle => cycle.assessment)?.assessment?.verdictId;
export const ownerOutcomeLabel = (outcome: { verdictId?: string }, label: string) => outcome.verdictId ? `Your assessment: ${label}` : label;
export type OutcomePart = "reason" | "provisional-stop" | "outcome-form" | "wait-note";
export function outcomeParts(input: { provisional: boolean; stopped: boolean; role?: string; reason?: string }): OutcomePart[] {
  if (!input.role) return [];
  if (input.role === "viewer") return input.provisional && input.reason ? ["reason"] : [];
  return [...(input.provisional ? ["provisional-stop" as const] : []), input.provisional || input.stopped ? "outcome-form" : "wait-note"];
}
export const awaitsProvisionalAnswer = (goal: Pick<AssessedGoal, "stopReason" | "status" | "cycles">) =>
  goal.stopReason === "provisional-met" && goal.status !== "achieved" && newestVerdictId(goal.cycles) !== undefined;

export function cycleVerdictDetail(rows: readonly GoalVerdictView[], teamId: string, verdictId: string) {
  return rows.find(row => row.teamId === teamId && row.verdictId === verdictId);
}

export function goalReader<T>() {
  const reads = new Map<string, { version: string; promise: Promise<T> }>();
  return async function read(machine: string, goalId: string, active: () => boolean, load: () => Promise<T>, version = "") {
    const key = JSON.stringify([machine, goalId]);
    while (active()) {
      const current = reads.get(key);
      if (!current) {
        const promise = load().finally(() => reads.delete(key));
        reads.set(key, { version, promise });
        return promise;
      }
      if (current.version === version) return current.promise;
      await current.promise.catch(() => undefined);
    }
  };
}
