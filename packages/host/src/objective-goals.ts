import type { BestCycle } from "./goal-metrics.js";
import type { ProductGoal } from "./goal-types.js";
import {
  goalRecord,
  noticeFor,
  objectiveError,
  readStoredRecord,
  recordView,
  syncDirections,
  type LiveDirection,
  type ObjectiveRecordView,
  type ObjectiveUnavailable,
} from "./objective-record.js";
import type { GoalRecordPort } from "./objective-intent.js";
import type { ObjectiveRecord } from "./objective-types.js";
import { objectivePromptsOn, objectiveRegisterOn, recordDigestFor, registerDigestFor } from "./objective-digest.js";
import { latestReviewed } from "./goal-standing.js";
import { usesRegisterPins, type CheckInput, type Correction, type CriterionInput } from "./objective-input.js";
import { REGISTER_OP_NAMES, addCreationCriteria, applyOwnerOps, type OwnerOpContext, type PinResolution } from "./objective-ops.js";
import type { PinReader } from "./pin-reader.js";
import { RECORD_DIGEST_BYTES, recordDigestBytes, recordDigestSchema, type RecordDigest } from "./team-types.js";
import type { TeamCommand } from "./team-types.js";
import type { Project } from "./types.js";
import { TeamError } from "./team-workspace.js";

export type { ObjectiveUnavailable } from "./objective-record.js";

export type GoalHolder = { goal: ProductGoal; objectiveRecord?: unknown; objectiveNotice?: ObjectiveUnavailable; best?: BestCycle };
export type GoalObjectiveResult = "built" | "synced" | "unchanged" | ObjectiveUnavailable;

export const GOAL_OBJECTIVE_EVENTS: Record<ObjectiveUnavailable, string> = {
  "source-invalid": "The objective record could not be built from this goal's fields. The goal works as before, without a record.",
  "record-invalid": "The stored objective record cannot be read. It is kept unchanged, and the goal works as before.",
  "record-newer": "A newer host wrote this goal's objective record. It is kept unchanged; upgrade the host to read it.",
};

const ownerOf = (goal: ProductGoal) => ({ kind: "goal" as const, goalId: goal.id });

function store(holder: GoalHolder, built: ObjectiveRecord | "source-invalid", result: "built"): GoalObjectiveResult {
  if (built === "source-invalid") return "source-invalid";
  holder.objectiveRecord = built;
  return result;
}

export function createGoalObjective(holder: GoalHolder, at: string, criteria?: { inputs: readonly CriterionInput[]; context: OwnerOpContext; promote?: true }): GoalObjectiveResult {
  const built = goalRecord(holder.goal, at, "created");
  if (criteria !== undefined && built === "source-invalid") throw objectiveError("objective-source-invalid");
  if (criteria === undefined || built === "source-invalid") return store(holder, built, "built");
  let record: ObjectiveRecord;
  try { record = addCreationCriteria(built, criteria.inputs, criteria.context, criteria.promote); }
  catch (error) {
    if (error instanceof TeamError) throw error;
    throw objectiveError("objective-op-refused");
  }
  return store(holder, record, "built");
}

export function loadGoalObjective(holder: GoalHolder, at: string): GoalObjectiveResult {
  const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
  if (state.kind === "unavailable") return state.reason;
  if (state.kind === "absent") return store(holder, goalRecord(holder.goal, at, "migrated"), "built");
  const next = syncDirections(state.record, holder.goal.steering, at);
  if (next === "source-invalid") return "source-invalid";
  if (next === state.record) return "unchanged";
  holder.objectiveRecord = next;
  return "synced";
}

export function steerGoalObjective(holder: GoalHolder, requestId: string, at: string): GoalObjectiveResult {
  const newest = holder.goal.steering.at(-1);
  const live: LiveDirection | undefined = newest ? { revision: newest.revision, handle: requestId } : undefined;
  const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
  if (state.kind === "unavailable") return state.reason;
  if (state.kind === "absent") return store(holder, goalRecord(holder.goal, at, "migrated", live), "built");
  const next = syncDirections(state.record, holder.goal.steering, at, live);
  if (next === "source-invalid") return "source-invalid";
  if (next === state.record) return "unchanged";
  holder.objectiveRecord = next;
  return "synced";
}

export function goalRecordPort(holderOf: (goalId: string) => GoalHolder | undefined, save: (holder: GoalHolder) => void): GoalRecordPort {
  return {
    read(goalId) {
      const holder = holderOf(goalId);
      return holder ? readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal)) : { kind: "absent" };
    },
    write(goalId, expectedVersion, next) {
      const holder = holderOf(goalId);
      if (!holder) throw objectiveError("objective-record-absent");
      const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
      if (state.kind === "absent") throw objectiveError("objective-record-absent");
      if (state.kind === "unavailable") throw objectiveError(state.reason === "record-newer" ? "objective-record-newer" : "objective-record-invalid");
      if (state.record.version !== expectedVersion) throw objectiveError("objective-version-stale");
      const previous = holder.objectiveRecord;
      holder.objectiveRecord = next;
      try { save(holder); }
      catch (error) { holder.objectiveRecord = previous; throw error; }
    },
  };
}

export function goalObjectiveNote(holder: GoalHolder, result: GoalObjectiveResult): string | undefined {
  return noticeFor(holder, result, GOAL_OBJECTIVE_EVENTS);
}

export function goalObjectiveView(holder: GoalHolder, version?: number): ObjectiveRecordView {
  const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
  if (state.kind === "ready") return recordView(state.record, version);
  if (state.kind === "unavailable") throw objectiveError(state.reason === "record-newer" ? "objective-record-newer" : "objective-record-invalid");
  throw objectiveError(holder.objectiveNotice === "source-invalid" ? "objective-source-invalid" : "objective-record-absent");
}

export function correctGoalObjective(holder: GoalHolder, correction: Correction, context: OwnerOpContext): ObjectiveRecord {
  const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
  if (state.kind === "unavailable") throw objectiveError(state.reason === "record-newer" ? "objective-record-newer" : "objective-record-invalid");
  if (state.kind === "absent") throw objectiveError(holder.objectiveNotice === "source-invalid" ? "objective-source-invalid" : "objective-record-absent");
  return applyOwnerOps(state.record, correction, context);
}

export function correctionGate(project: Pick<Project, "team"> | undefined, correction: Pick<Correction, "ops">): void {
  if (correction.ops.some(op => !REGISTER_OP_NAMES.has(op.op)) && !objectivePromptsOn(project)) throw objectiveError("objective-prompts-off");
  const criteria = correction.ops.flatMap((op): { check?: CheckInput; pins?: string[] }[] => (op.op === "criterion.add" ? [op.criterion] : op.op === "criterion.edit" ? [op] : []));
  const registerOp = correction.ops.some(op => REGISTER_OP_NAMES.has(op.op)) || usesRegisterPins(criteria);
  if (registerOp && !objectiveRegisterOn(project)) throw objectiveError("objective-register-off");
}

export function creationGate(project: Pick<Project, "team"> | undefined, criteria: readonly CriterionInput[], promote: boolean | undefined): void {
  if (!objectivePromptsOn(project)) throw objectiveError("objective-prompts-off");
  if (usesRegisterPins(criteria) && !objectiveRegisterOn(project)) throw objectiveError("objective-register-off");
  const metric = criteria.some(input => input.check.kind === "metric" || (input.pins?.length ?? 0) > 0);
  if (metric !== (promote === true)) throw objectiveError(metric ? "objective-promotion-required" : "objective-promotion-unneeded");
}

export function ratingStamp(goal: Pick<ProductGoal, "cycles">): { commit: string; cycle: number } | undefined {
  const reviewed = latestReviewed(goal.cycles);
  return reviewed?.headCommit === undefined ? undefined : { commit: reviewed.headCommit, cycle: reviewed.cycle };
}

export type GoalDigestResult = { digest: RecordDigest } | { skipped: "record-unavailable" | "digest-too-large" };
export const GOAL_DIGEST_EVENTS: Record<"record-unavailable" | "digest-too-large", string> = {
  "record-unavailable": "The objective record could not be read, so this cycle's members read the success text without its criteria.",
  "digest-too-large": "The active criteria exceed the prompt digest, so this cycle's members read the success text without them.",
};
export const GOAL_DIGEST_RESTORED = "The active criteria reach this cycle's members again.";

const DIGEST_TEXTS = new Set<string>([...Object.values(GOAL_DIGEST_EVENTS), GOAL_DIGEST_RESTORED]);

export function digestEvent(events: readonly { text: string }[], pinned: GoalDigestResult | undefined): string | undefined {
  if (pinned === undefined) return undefined;
  const newest = [...events].reverse().find(event => DIGEST_TEXTS.has(event.text))?.text;
  if ("skipped" in pinned) return newest === GOAL_DIGEST_EVENTS[pinned.skipped] ? undefined : GOAL_DIGEST_EVENTS[pinned.skipped];
  return newest !== undefined && Object.values(GOAL_DIGEST_EVENTS).includes(newest) ? GOAL_DIGEST_RESTORED : undefined;
}

export function goalRecordDigest(holder: GoalHolder, configured: readonly TeamCommand[], register?: boolean): GoalDigestResult {
  const state = readStoredRecord(holder.objectiveRecord, ownerOf(holder.goal));
  if (state.kind !== "ready") return { skipped: "record-unavailable" };
  try {
    const digest = recordDigestFor(state.record, configured);
    if (recordDigestBytes(digest) > RECORD_DIGEST_BYTES) return { skipped: "digest-too-large" };
    const parsed = recordDigestSchema.safeParse(register ? { ...digest, register: registerDigestFor(state.record) } : digest);
    return parsed.success ? { digest: parsed.data } : { skipped: "record-unavailable" };
  } catch {
    return { skipped: "record-unavailable" };
  }
}

export async function correctionPins(holder: GoalHolder, project: Project | undefined, body: Correction, paths: string[], replayed: boolean, read: PinReader | undefined): Promise<PinResolution | undefined> {
  if (replayed) return undefined;
  correctionGate(project, body);
  if (read === undefined) throw objectiveError("objective-pins-unavailable");
  return read(holder.goal.projectId, paths);
}

export async function creationPins(project: Project | undefined, projectId: string, criteria: readonly CriterionInput[], promote: true | undefined, paths: string[], read: PinReader | undefined): Promise<PinResolution | undefined> {
  try { creationGate(project, criteria, promote); }
  catch { return undefined; }
  if (read === undefined) throw objectiveError("objective-pins-unavailable");
  return read(projectId, paths);
}
