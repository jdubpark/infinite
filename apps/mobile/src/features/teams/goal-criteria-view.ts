import {
  CRITERIA_LIMITS, CRITERION_JUDGES, CRITERION_STATE_LABELS, draftNeedsPromotion, objectiveRefusal, pinLines,
  type CriterionDraft, type GoalRecordView, type RecordCriterion,
} from "@infinite/attention";
import type { GoalVerdictView } from "../../api/client";

export const CRITERIA_UNAVAILABLE_NOTE = "This host does not share criteria with the phone yet. Update the host to view and edit them here.";
export const VERDICTS_UNAVAILABLE_NOTE = "This host does not share per-criterion verdicts with the phone yet. The counts above come from the host.";
export const RECORD_ABSENT_NOTE = "This goal has no objective record yet.";
export const PIN_NOTE = "One repository-relative file per line, up to 8. The host records each file at the tip of the base branch. Pins need a GitHub workspace; a workspace opened from a local folder cannot pin files.";
export const PROMOTE_NOTE = "Metric criteria and pinned files need the newer record format. Older hosts cannot read an upgraded record. The upgrade cannot be undone.";

type HostError = { status?: unknown; code?: unknown };
const hostError = (error: unknown): HostError => (error !== null && typeof error === "object" ? error as HostError : {});

export type LoadProblem = { kind: "absent" } | { kind: "unavailable" } | { kind: "error"; message: string };
export function loadProblem(error: unknown): LoadProblem {
  const { status, code } = hostError(error);
  if (status === 404 && code === "objective-record-absent") return { kind: "absent" };
  if (status === 403 || status === 404) return { kind: "unavailable" };
  return { kind: "error", message: objectiveRefusal(error) };
}

export function sendProblem(error: unknown, retry = false): { message: string; refused: boolean; reload: boolean } {
  const { status, code } = hostError(error);
  const unavailable = status === 403 || (status === 404 && code !== "objective-record-absent" && code !== "objective-op-target");
  const refused = !retry && typeof status === "number" && status >= 400 && status < 500;
  return {
    message: (unavailable ? CRITERIA_UNAVAILABLE_NOTE : objectiveRefusal(error)) + (refused ? "" : ` ${retry ? "The first attempt" : "Delivery"} is unconfirmed. Retry sends the same request.`),
    refused,
    reload: code === "objective-version-stale" || code === "objective-op-target",
  };
}

export function latestVerdictText(criterion: RecordCriterion): string | undefined {
  if (!criterion.latest) return undefined;
  return `Latest: ${CRITERION_STATE_LABELS[criterion.latest.state]} · ${CRITERION_JUDGES[criterion.producer]}`;
}

const VERDICT_JUDGES: Record<GoalVerdictView["criteria"][number]["label"], string> = {
  "host receipt": "Host receipt", "agent assessment": "Agent assessment, provisional", "waiting for you": "Waiting for you", "your rating": "Your rating",
};
export function verdictRowText(item: GoalVerdictView["criteria"][number]): string {
  const parts = [item.id, CRITERION_STATE_LABELS[item.state]];
  if (item.label !== "waiting for you" || item.state !== "pending-owner") parts.push(VERDICT_JUDGES[item.label]);
  if (item.receipt) parts.push(`receipt ${item.receipt.outcome}`);
  return parts.join(" · ");
}

export function criteriaSummary(view: GoalRecordView): string {
  const active = view.record.criteria.filter(item => item.state === "active").length;
  return `${active} active · record version ${view.version}`;
}

export type AddState = "can-add" | "active-full" | "history-full";
export function addState(view: GoalRecordView): AddState {
  if (view.record.criteria.length >= CRITERIA_LIMITS.totalCriteria) return "history-full";
  return view.record.criteria.filter(item => item.state === "active").length < CRITERIA_LIMITS.activeCriteria ? "can-add" : "active-full";
}

export type EditorMode = { kind: "add" } | { kind: "edit"; criterion: RecordCriterion; version: number };
export function editorNeedsPromotion(view: GoalRecordView, mode: EditorMode, draft: CriterionDraft): boolean {
  if (view.record.schemaVersion !== 1) return false;
  if (mode.kind === "add") return draftNeedsPromotion([draft]);
  const pins = pinLines(draft.pins);
  return pins.length > 0 && (draft.repin || pins.join("\n") !== (mode.criterion.pinned ?? []).map(pin => pin.path).join("\n"));
}

export const canEditCriterion = (criterion: RecordCriterion) => criterion.id !== "c0" && criterion.state === "active";
export const criterionStatement = (criterion: RecordCriterion) => criterion.id === "c0" ? "The goal’s success criteria text" : criterion.statement;

export function criterionNumberError(draft: CriterionDraft): string | undefined {
  if (draft.kind === "artifact" && draft.artifactCount !== "") {
    if ([draft.countMin, draft.countMax].some(value => /[^0-9]/.test(value))) return "Use only digits for each count.";
  }
  if (draft.kind === "metric") {
    const values = draft.direction === "between" ? [draft.low, draft.target] : [draft.target];
    if (values.some(value => value.includes(","))) return "Use a decimal point, as in 0.5. Leave out thousands separators.";
    if (values.some(value => !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim()))) {
      return "Enter a number for each bound. Put the unit in its own field.";
    }
  }
}

export type CheckoutDraft = { projectId?: string; fixed?: boolean; criteria: CriterionDraft[]; promote: boolean; linearIssueId: string };

export function draftForCheckout(previous: CheckoutDraft, selectedId: string | undefined, pending?: { projectId: string }): CheckoutDraft {
  const projectId = pending?.projectId ?? selectedId;
  return previous.projectId === projectId ? previous : { projectId, criteria: [], promote: false, linearIssueId: "" };
}

export function polledCheckout(previous: CheckoutDraft, defaultId: string | undefined, available: ReadonlySet<string>, pending?: { projectId: string }): CheckoutDraft {
  if (pending || !previous.fixed) return draftForCheckout(previous, defaultId, pending);
  if (!previous.projectId || available.has(previous.projectId)) return previous;
  return { ...draftForCheckout(previous, undefined), fixed: true };
}
