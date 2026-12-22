import type { RunEvent } from "./evidence/types.js";
import type { Disposition } from "./outcome-rules.js";
import type { RunSummaryPayload, RunSummaryRow } from "./outcome-store.js";
import { searchAssignment, searchEvents } from "./search-events.js";
import type { TeamRun } from "./team-types.js";

type ContestantOutcome = { memberId: string; attemptIndex: number; disposition?: Disposition };
export type AssignmentTreatment = {
  searchId: string; revision: number; taskId: string; stage: "pending" | "released" | "armed";
  contestants: ContestantOutcome[];
};
type Marker = Pick<RunEvent, "kind" | "revision" | "taskId" | "memberId" | "data">;

function dispositionOf(member: Record<string, unknown>, released: boolean): Disposition | undefined {
  if (member.selected || released) return;
  if (member.left === "host" || member.left === "wait") return "host-stop";
  if (member.left) return;
  const gate = member.gate as { result?: unknown } | null;
  if (gate?.result === "fail-scope") return "out-of-scope";
  if (gate?.result === "fail-check" || gate?.result === "fail-empty") return "gate-failed";
  if (member.captured === true && !gate) return "not-chosen";
  return;
}

export function recordSearch(payload: Pick<RunSummaryPayload, "searchAssignments">, event: Marker): AssignmentTreatment | undefined {
  const { taskId, revision, data, kind, memberId } = event;
  const { searchId } = data;
  if (!taskId || data.mode !== "live" || typeof searchId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(searchId)) return;
  const armed = kind === "search.started" || typeof data.armedAt === "string";
  const released = kind === "search.abandoned" || (kind === "search.resolved" && data.state === "exhausted");
  const stage = armed ? "armed" : released ? "released" : "pending";
  const assignments: AssignmentTreatment[] = payload.searchAssignments ??= [];
  let assignment = assignments.find(item => item.taskId === taskId && item.revision === revision);
  if (!assignment) {
    if (assignments.some(item => item.searchId === searchId)) return;
    assignment = { searchId, revision, taskId, stage, contestants: [] };
    assignments.push(assignment);
  } else if (assignment.searchId !== searchId) return;
  else if (armed || (assignment.stage === "pending" && stage === "released")) assignment.stage = stage;

  if (kind === "search.widened" && memberId && typeof data.attemptIndex === "number"
      && !assignment.contestants.some(item => item.memberId === memberId)) {
    assignment.contestants.push({ memberId, attemptIndex: data.attemptIndex });
  }
  if ((kind === "search.resolved" || kind === "search.abandoned") && armed && Array.isArray(data.contestants)) {
    assignment.contestants = data.contestants.flatMap((member: unknown, index) => {
      if (!member || typeof member !== "object" || !("memberId" in member) || typeof member.memberId !== "string") return [];
      const disposition = dispositionOf(member, index === 0 && data.state !== "resolved");
      return [{ memberId: member.memberId, attemptIndex: index + 1, ...(disposition && { disposition }) }];
    });
  }
  return assignment;
}

export function recordedAssignments(run: TeamRun): AssignmentTreatment[] | undefined {
  const payload: Pick<RunSummaryPayload, "searchAssignments"> = {};
  for (const search of run.searches ?? []) {
    const assignment = searchAssignment(run, search);
    if (!assignment) continue;
    for (const { kind, ids, data } of searchEvents(search, assignment)) recordSearch(payload, { kind, ...ids, data });
  }
  return payload.searchAssignments;
}

export function attribution(summary: Pick<RunSummaryRow, "source" | "runId" | "payload">, revision: number, taskId?: string) {
  if (summary.source === "replay") return { source: "replay", experimentRef: summary.payload.trialId ?? null };
  if (summary.source === "relay") return { source: "relay", experimentRef: summary.runId };
  const assignment = summary.payload.searchAssignments?.find(item => item.revision === revision && item.taskId === taskId);
  if (assignment && assignment.stage !== "released") {
    return { source: assignment.stage === "armed" ? "search" : "search-pending", experimentRef: assignment.searchId };
  }
  return { source: "production", experimentRef: null };
}
