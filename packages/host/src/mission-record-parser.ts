import { TeamError } from "./team-workspace.js";
import { isSealedReceiptsMap } from "./operation-receipt-helpers.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isRecordArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isRecord);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every(item => typeof item === "string");
}

function cleanJsonValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => cleanJsonValue(item)) as unknown as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "__proto__") continue;
    out[key] = cleanJsonValue(entry);
  }
  return out as T;
}

function invalidMissionRecord(): never {
  throw new TeamError(409, "invalid-mission-record", "A mission record cannot be authenticated.");
}

function isValidMission(mission: unknown, expectedId: string): mission is Record<string, unknown> {
  if (!isRecord(mission)) return false;
  if (
    mission.id !== expectedId
    || typeof mission.groupId !== "string"
    || typeof mission.groupName !== "string"
    || !isStringArray(mission.repoProjectIds)
    || typeof mission.title !== "string"
    || typeof mission.objective !== "string"
    || !isNonNegInt(mission.maxSubtasks)
    || !isNonNegInt(mission.maxMinutes)
    || typeof mission.deadlineAt !== "string"
    || !isNonNegInt(mission.revision)
    || typeof mission.status !== "string"
    || typeof mission.createdAt !== "string"
    || typeof mission.updatedAt !== "string"
    || !isRecord(mission.lineup)
    || !Array.isArray(mission.subtasks)
    || !mission.subtasks.every(s => isRecord(s) && typeof s.id === "string" && typeof s.repoProjectId === "string" && typeof s.status === "string")
    || !isRecordArray(mission.decisions)
    || (mission.steering !== undefined && !isRecordArray(mission.steering))
    || !isRecordArray(mission.events)
  ) {
    return false;
  }
  if (
    (mission.autonomy !== undefined && typeof mission.autonomy !== "string")
    || (mission.origin !== undefined && !isRecord(mission.origin))
    || (mission.mode !== undefined && typeof mission.mode !== "string")
    || (mission.reason !== undefined && typeof mission.reason !== "string")
    || (mission.stopReason !== undefined && typeof mission.stopReason !== "string")
    || (mission.clockStoppedAt !== undefined && typeof mission.clockStoppedAt !== "string")
    || (mission.canAnswerPaused !== undefined && typeof mission.canAnswerPaused !== "boolean")
    || (mission.coordinator !== undefined && !isRecord(mission.coordinator))
    || (mission.dispatchSummary !== undefined && typeof mission.dispatchSummary !== "string")
    || (mission.result !== undefined && !isRecord(mission.result))
    || (mission.earlierResults !== undefined && !isRecordArray(mission.earlierResults))
    || (mission.followUps !== undefined && !isRecordArray(mission.followUps))
    || (mission.usage !== undefined && !isRecord(mission.usage))
  ) {
    return false;
  }
  return true;
}

export function parseStoredMission<T>(expectedId: string): (raw: unknown) => T {
  return (raw: unknown): T => {
    if (!isRecord(raw) || !isValidMission(raw.mission, expectedId)) invalidMissionRecord();
    if (
      typeof raw.fingerprint !== "string"
      || !isSealedReceiptsMap(raw.receipts)
      || typeof raw.folder !== "string"
      || !isRecordArray(raw.repos)
      || !isRecordArray(raw.attempts)
      || !isRecordArray(raw.inbox)
      || !isRecordArray(raw.notes)
      || !isStringArray(raw.notified)
      || !isRecord(raw.launches)
      || !Object.values(raw.launches).every(isRecord)
      || !isRecordArray(raw.ops)
      || !isNonNegInt(raw.refusals)
    ) {
      invalidMissionRecord();
    }
    if (
      (raw.requestFingerprints !== undefined && !isStringArray(raw.requestFingerprints))
      || (raw.ownerHalt !== undefined && (
        !isRecord(raw.ownerHalt)
        || typeof raw.ownerHalt.haltId !== "string"
        || !isNonNegInt(raw.ownerHalt.revision)
        || typeof raw.ownerHalt.token !== "string"
        || !isStringArray(raw.ownerHalt.children)
      ))
      || (raw.haltSettlements !== undefined && (
        !Array.isArray(raw.haltSettlements)
        || !raw.haltSettlements.every(item => isRecord(item) && typeof item.teamId === "string" && typeof item.token === "string")
      ))
      || (raw.deliveredUnapplied !== undefined && !isRecordArray(raw.deliveredUnapplied))
      || (raw.controlSource !== undefined && !isRecord(raw.controlSource))
      || (raw.ownerInputs !== undefined && !isNonNegInt(raw.ownerInputs))
      || (raw.bases !== undefined && !isStringRecord(raw.bases))
      || (raw.clockStoppedAt !== undefined && typeof raw.clockStoppedAt !== "string")
      || (raw.blockedAt !== undefined && typeof raw.blockedAt !== "string")
      || (raw.coordinatorNotes !== undefined && !isRecordArray(raw.coordinatorNotes))
      || (raw.reviews !== undefined && !isRecordArray(raw.reviews))
    ) {
      invalidMissionRecord();
    }
    return cleanJsonValue(raw) as T;
  };
}
