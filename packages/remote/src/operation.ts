import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { UUID } from "./protocol.js";

export const OPERATION_TARGET_KINDS = [
  "session",
  "team",
  "goal",
  "mission",
  "project",
  "project-group",
  "feed-post",
  "feed-opportunity",
  "feed-space",
  "permission",
  "halt",
  "fuse",
  "device-push",
] as const;

export type OperationTargetKind = (typeof OPERATION_TARGET_KINDS)[number];

const TARGET_KIND_SET: ReadonlySet<string> = new Set<string>(OPERATION_TARGET_KINDS);

export interface OperationTarget {
  readonly kind: OperationTargetKind;
  readonly id: string;
  readonly subresourceId?: string;
}

export interface OperationCorrelation {
  readonly operationId: string;
  readonly action: string;
  readonly target: OperationTarget;
  readonly replayed: boolean;
}

export interface PreparedOperation {
  readonly operationId: string;
  readonly action: string;
  readonly method: "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly target: OperationTarget;
  readonly requestDigest: string;
  readonly frozenBodyJson: string;
}

export type OperationDisposition<T> =
  | { readonly status: "succeeded"; readonly data: T; readonly correlation: OperationCorrelation }
  | { readonly status: "failed"; readonly httpStatus: number; readonly code: string; readonly message: string }
  | {
      readonly status: "indeterminate";
      readonly code: "delivery-unknown" | "outcome-unknown" | "malformed-correlation";
      readonly message: string;
    };

export type OperationLookupResponse =
  | {
      readonly found: true;
      readonly operationId: string;
      readonly digestMatches: boolean;
      readonly state: "applied" | "intent-pending" | "uncertain";
      readonly action: string;
      readonly target: OperationTarget;
      readonly entityRevision?: number;
      readonly answerResult?: "closed" | "still-open" | "changed" | "refused";
      readonly recordedAt: string;
    }
  | {
      readonly found: false;
      readonly operationId: string;
      readonly target: OperationTarget;
      readonly currentEntityRevision?: number;
      readonly entityExists: boolean;
      readonly entityDeleted?: boolean;
    };

export interface PrepareOperationInput {
  readonly operationId: string;
  readonly action: string;
  readonly method: "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly target: OperationTarget;
  readonly body?: Record<string, unknown>;
  readonly nonNullableFields?: readonly string[];
}

export type ReconciliationState =
  | "Prepared"
  | "InFlight"
  | "Reconciling"
  | "Settled"
  | "FailedNoEffect"
  | "Replayable"
  | "Superseded"
  | "HeldUncertain";

export interface OperationReconciliationEvent {
  readonly operationId: string;
  readonly from: ReconciliationState;
  readonly to: ReconciliationState;
  readonly detail?: string;
}

export type OperationReconcilerObserver = (event: OperationReconciliationEvent) => void;

export function isOperationTargetKind(value: unknown): value is OperationTargetKind {
  return typeof value === "string" && TARGET_KIND_SET.has(value);
}

export function canonicalOperationId(value: string): string {
  return UUID.test(value) ? value.toLowerCase() : value;
}

function normalizeValue(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Operation JSON requires finite numbers");
    return value;
  }
  if (typeof value !== "object") throw new TypeError("Operation JSON accepts only JSON values");
  if (ancestors.has(value)) throw new TypeError("Operation JSON cannot hold a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (let index = 0; index < value.length; index++) {
        const entry = value[index];
        result.push(entry === undefined ? null : normalizeValue(entry, ancestors));
      }
      return result;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Operation JSON accepts only plain objects");
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      sorted[key] = normalizeValue(entry, ancestors);
    }
    return sorted;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalOperationJson(value: unknown): string {
  return JSON.stringify(normalizeValue(value, new Set()));
}

export function computeOperationDigest(input: {
  readonly action: string;
  readonly method: "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly target: OperationTarget;
  readonly body: unknown;
}): string {
  const normalizedPath = input.path.replace(/^\/api(?=\/)/, "");
  const payload = canonicalOperationJson({
    action: input.action,
    method: input.method,
    path: normalizedPath,
    target: input.target,
    body: input.body,
  });
  return bytesToHex(sha256(utf8ToBytes(`infinite:op:v1\0${payload}`)));
}

function normalizeTarget(target: OperationTarget): OperationTarget {
  if (!isOperationTargetKind(target.kind)) throw new Error("Invalid operation target kind");
  if (typeof target.id !== "string" || !target.id.trim() || target.id.length > 200) {
    throw new Error("Invalid operation target ID");
  }
  const id = canonicalOperationId(target.id);
  if (target.subresourceId === undefined) return Object.freeze({ kind: target.kind, id });
  if (typeof target.subresourceId !== "string" || !target.subresourceId.trim() || target.subresourceId.length > 200) {
    throw new Error("Invalid operation subresource ID");
  }
  return Object.freeze({ kind: target.kind, id, subresourceId: canonicalOperationId(target.subresourceId) });
}

export function prepareOperation(input: PrepareOperationInput): PreparedOperation {
  if (typeof input.operationId !== "string" || !UUID.test(input.operationId)) {
    throw new Error("Operation ID must be a valid UUID");
  }
  if (typeof input.action !== "string" || !/^[a-z][a-z0-9._-]{0,79}$/.test(input.action)) {
    throw new Error("Invalid operation action");
  }
  if (!["POST", "PUT", "DELETE"].includes(input.method)) {
    throw new Error("Operation method must be POST, PUT, or DELETE");
  }
  if (typeof input.path !== "string" || !input.path.startsWith("/") || input.path.startsWith("//") || input.path.includes("\\") || input.path.includes("#")) {
    throw new Error("Invalid operation path");
  }
  const operationId = input.operationId.toLowerCase();
  const target = normalizeTarget(input.target);
  const rawBody = input.body ?? {};
  if (input.nonNullableFields) {
    for (const field of input.nonNullableFields) {
      if (rawBody[field] === null) {
        throw new Error(`Field "${field}" cannot be null`);
      }
    }
  }
  const normalizedBody = normalizeValue(
    rawBody.requestId === undefined ? rawBody : { ...rawBody, requestId: typeof rawBody.requestId === "string" ? rawBody.requestId.toLowerCase() : rawBody.requestId },
    new Set(),
  );
  if (typeof (normalizedBody as Record<string, unknown>).requestId === "string" && (normalizedBody as Record<string, unknown>).requestId !== operationId) {
    throw new Error("Body requestId must match operationId");
  }
  const frozenBodyJson = JSON.stringify(normalizedBody);
  const requestDigest = computeOperationDigest({
    action: input.action,
    method: input.method,
    path: input.path,
    target,
    body: normalizedBody,
  });
  return Object.freeze({
    operationId,
    action: input.action,
    method: input.method,
    path: input.path,
    target,
    requestDigest,
    frozenBodyJson,
  });
}

const DEFINITIVE_409_CODES: ReadonlySet<string> = new Set([
  "request-conflict",
  "request-id-conflict",
  "stale-team-revision",
  "stale-goal-revision",
  "stale-mission-revision",
  "stale-routine-revision",
  "stale-revision",
  "stale-decision",
  "stale-opportunity",
  "stale-target",
  "stale-space",
  "control-busy",
  "control-lost",
  "prompt-open",
  "prompt-changed",
  "invalid-option",
  "text-not-accepted",
  "draft-present",
  "agent-not-foreground",
  "unsupported",
  "team-cancelled",
  "team-paused",
  "team-not-running",
  "team-steering-limit",
  "team-workspace-removed",
  "team-operation-running",
  "team-reconciliation-required",
  "delivery-reconciliation-required",
  "team-session",
  "decision-answered",
  "goal-not-running",
  "goal-not-paused",
  "goal-deadline",
  "goal-control-pending",
  "goal-launch-pending",
  "goal-extension-pending",
  "goal-steering-limit",
  "goal-owned-team",
  "goal-not-extendable",
  "goal-still-active",
  "goals-not-configured",
  "standing-requires-autonomy",
  "teams-not-configured",
  "missions-not-configured",
  "mission-not-running",
  "mission-not-paused",
  "mission-cancelled",
  "mission-deadline",
  "mission-halted",
  "mission-managed",
  "mission-steering-limit",
  "mission-owned-team",
  "mission-not-extendable",
  "mission-coordinator-unsupported",
  "mission-folder-unsafe",
  "project-busy",
  "handoff-in-progress",
  "already-resolved",
  "already-answered",
  "invalid-state",
  "space-unavailable",
  "space-questions-closed",
  "conflict",
  "duplicate",
  "closed",
  "rejected",
  "halted",
]);

export function classifyOperationFailure(
  httpStatus: number,
  code: string | undefined,
  message: string,
): OperationDisposition<never> {
  const normalizedCode = code ?? "";
  if (httpStatus === 413 && normalizedCode === "request-too-large") {
    return { status: "failed", httpStatus, code: normalizedCode, message };
  }
  if (httpStatus === 413) {
    return { status: "indeterminate", code: "outcome-unknown", message };
  }
  if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 422) {
    return { status: "failed", httpStatus, code: normalizedCode || "request-failed", message };
  }
  if (httpStatus === 429 && normalizedCode === "busy") {
    return { status: "failed", httpStatus, code: normalizedCode, message };
  }
  if (httpStatus === 409 && normalizedCode !== "" && DEFINITIVE_409_CODES.has(normalizedCode)) {
    return { status: "failed", httpStatus, code: normalizedCode, message };
  }
  if (httpStatus === 0 || httpStatus === 502 || httpStatus === 504 || normalizedCode === "delivery-unknown" || normalizedCode === "disconnected" || normalizedCode === "timeout") {
    return { status: "indeterminate", code: "delivery-unknown", message };
  }
  return { status: "indeterminate", code: "outcome-unknown", message };
}

function parseCorrelationObject(value: unknown): OperationCorrelation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.operationId !== "string" || !UUID.test(raw.operationId)) return undefined;
  if (typeof raw.action !== "string" || !raw.action) return undefined;
  if (typeof raw.replayed !== "boolean") return undefined;
  if (!raw.target || typeof raw.target !== "object" || Array.isArray(raw.target)) return undefined;
  const target = raw.target as Record<string, unknown>;
  if (!isOperationTargetKind(target.kind) || typeof target.id !== "string" || !target.id) return undefined;
  if (target.subresourceId !== undefined && typeof target.subresourceId !== "string") return undefined;
  return {
    operationId: raw.operationId.toLowerCase(),
    action: raw.action,
    target: {
      kind: target.kind,
      id: canonicalOperationId(target.id),
      ...(target.subresourceId === undefined ? {} : { subresourceId: canonicalOperationId(target.subresourceId) }),
    },
    replayed: raw.replayed,
  };
}

const ENTITY_ID_KINDS: ReadonlySet<OperationTargetKind> = new Set(["team", "goal", "mission", "session"]);
const SESSION_INPUT_ACTIONS: ReadonlySet<string> = new Set(["input", "key", "raw", "stop", "answer"]);

function isUncertainSessionInputBody(prepared: PreparedOperation, record: Record<string, unknown> | undefined): boolean {
  if (!record || prepared.target.kind !== "session" || !SESSION_INPUT_ACTIONS.has(prepared.action)) return false;
  if (record.accepted === true || record.state === "uncertain") return true;
  const nested = record.receipt && typeof record.receipt === "object" && !Array.isArray(record.receipt)
    ? (record.receipt as Record<string, unknown>)
    : undefined;
  if (nested && (nested.accepted === true || nested.state === "uncertain")) return true;
  return false;
}

function validateEchoedIdentities(
  prepared: PreparedOperation,
  record: Record<string, unknown> | undefined,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (!record) return { ok: true };
  if (ENTITY_ID_KINDS.has(prepared.target.kind)) {
    const nestedKey = prepared.target.kind === "mission"
      ? "mission"
      : prepared.target.kind === "session"
        ? "session"
        : prepared.target.kind === "goal"
          ? "goal"
          : "team";
    const nested = record[nestedKey];
    const entityObj = nested && typeof nested === "object" && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : record;
    if ("id" in entityObj && entityObj.id !== undefined) {
      if (typeof entityObj.id !== "string" || canonicalOperationId(entityObj.id) !== prepared.target.id) {
        return { ok: false, message: "Host response entity ID does not match the prepared operation target." };
      }
    }
  }
  if (prepared.target.kind === "feed-post" && prepared.action !== "create-post") {
    const postObj = record.post && typeof record.post === "object" && !Array.isArray(record.post)
      ? (record.post as Record<string, unknown>)
      : undefined;
    if (postObj && "id" in postObj && postObj.id !== undefined) {
      if (typeof postObj.id !== "string" || canonicalOperationId(postObj.id) !== prepared.target.id) {
        return { ok: false, message: "Host response post ID does not match the prepared operation target." };
      }
    }
    if (prepared.action === "profile-action") {
      const profileObj = record.profile && typeof record.profile === "object" && !Array.isArray(record.profile)
        ? (record.profile as Record<string, unknown>)
        : undefined;
      if (profileObj && "id" in profileObj && profileObj.id !== undefined) {
        if (typeof profileObj.id !== "string" || canonicalOperationId(profileObj.id) !== prepared.target.id) {
          return { ok: false, message: "Host response profile ID does not match the prepared operation target." };
        }
      }
    }
  }
  const receiptObj = record.receipt && typeof record.receipt === "object" && !Array.isArray(record.receipt)
    ? (record.receipt as Record<string, unknown>)
    : undefined;
  if ("requestId" in record && record.requestId !== undefined) {
    if (typeof record.requestId !== "string" || canonicalOperationId(record.requestId) !== prepared.operationId) {
      return { ok: false, message: "Host response receipt requestId does not match the prepared operation." };
    }
  }
  if (receiptObj && "requestId" in receiptObj && receiptObj.requestId !== undefined) {
    if (typeof receiptObj.requestId !== "string" || canonicalOperationId(receiptObj.requestId) !== prepared.operationId) {
      return { ok: false, message: "Host response nested receipt requestId does not match the prepared operation." };
    }
  }
  return { ok: true };
}

export function validateOperationResponse<T>(
  prepared: PreparedOperation,
  body: T,
  options: { readonly correlation?: unknown; readonly legacyHost?: boolean } = {},
): OperationDisposition<T> {
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const echoed = validateEchoedIdentities(prepared, record);
  if (!echoed.ok) {
    return { status: "indeterminate", code: "malformed-correlation", message: echoed.message };
  }
  const explicitRaw = options.correlation ?? record?.correlation;
  if (explicitRaw !== undefined) {
    const parsed = parseCorrelationObject(explicitRaw);
    if (!parsed) {
      return { status: "indeterminate", code: "malformed-correlation", message: "Host returned malformed operation correlation metadata." };
    }
    const targetMatches =
      parsed.operationId === prepared.operationId
      && parsed.action === prepared.action
      && parsed.target.kind === prepared.target.kind
      && parsed.target.id === prepared.target.id
      && parsed.target.subresourceId === prepared.target.subresourceId;
    if (!targetMatches) {
      return { status: "indeterminate", code: "malformed-correlation", message: "Host response correlation does not match the prepared operation." };
    }
    if (isUncertainSessionInputBody(prepared, record)) {
      return { status: "indeterminate", code: "outcome-unknown", message: "Session input delivery is uncertain or queued; reconcile before retrying." };
    }
    return { status: "succeeded", data: body, correlation: parsed };
  }

  if (!options.legacyHost) {
    return { status: "indeterminate", code: "malformed-correlation", message: "Host response did not contain required operation correlation metadata." };
  }
  if (!record) {
    return { status: "indeterminate", code: "malformed-correlation", message: "Host response body was not an object." };
  }
  if (isUncertainSessionInputBody(prepared, record)) {
    return { status: "indeterminate", code: "outcome-unknown", message: "Session input delivery is uncertain or queued; reconcile before retrying." };
  }

  return {
    status: "succeeded",
    data: body,
    correlation: {
      operationId: prepared.operationId,
      action: prepared.action,
      target: prepared.target,
      replayed: false,
    },
  };
}

const LOOKUP_STATES: ReadonlySet<string> = new Set(["applied", "intent-pending", "uncertain"]);
const ANSWER_RESULTS: ReadonlySet<string> = new Set(["closed", "still-open", "changed", "refused"]);

export function validateOperationLookup(
  prepared: PreparedOperation,
  value: unknown,
): { readonly ok: true; readonly lookup: OperationLookupResponse } | { readonly ok: false; readonly reason: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "malformed-lookup" };
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.found !== "boolean") return { ok: false, reason: "malformed-lookup" };
  if (typeof raw.operationId !== "string" || canonicalOperationId(raw.operationId) !== prepared.operationId) {
    return { ok: false, reason: "mismatched-lookup-operation" };
  }
  if (!raw.target || typeof raw.target !== "object" || Array.isArray(raw.target)) {
    return { ok: false, reason: "malformed-lookup-target" };
  }
  const rawTarget = raw.target as Record<string, unknown>;
  if (
    !isOperationTargetKind(rawTarget.kind)
    || rawTarget.kind !== prepared.target.kind
    || typeof rawTarget.id !== "string"
    || canonicalOperationId(rawTarget.id) !== prepared.target.id
  ) {
    return { ok: false, reason: "mismatched-lookup-target" };
  }
  const rawSub = rawTarget.subresourceId;
  if (rawSub !== undefined && typeof rawSub !== "string") {
    return { ok: false, reason: "malformed-lookup-subresource" };
  }
  const normalizedSub = rawSub === undefined ? undefined : canonicalOperationId(rawSub);
  const target: OperationTarget = normalizedSub === undefined
    ? { kind: rawTarget.kind, id: canonicalOperationId(rawTarget.id) }
    : { kind: rawTarget.kind, id: canonicalOperationId(rawTarget.id), subresourceId: normalizedSub };

  if (raw.found) {
    if (
      typeof raw.digestMatches !== "boolean"
      || typeof raw.state !== "string"
      || !LOOKUP_STATES.has(raw.state)
      || typeof raw.action !== "string"
      || !raw.action
      || typeof raw.recordedAt !== "string"
      || !raw.recordedAt
    ) {
      return { ok: false, reason: "malformed-lookup-found" };
    }
    if (raw.entityRevision !== undefined && (typeof raw.entityRevision !== "number" || !Number.isSafeInteger(raw.entityRevision) || raw.entityRevision < 0)) {
      return { ok: false, reason: "malformed-lookup-revision" };
    }
    if (raw.answerResult !== undefined && (typeof raw.answerResult !== "string" || !ANSWER_RESULTS.has(raw.answerResult))) {
      return { ok: false, reason: "malformed-lookup-answer-result" };
    }
    if (normalizedSub !== prepared.target.subresourceId) {
      return { ok: false, reason: "mismatched-lookup-subresource" };
    }
    return {
      ok: true,
      lookup: {
        found: true,
        operationId: prepared.operationId,
        digestMatches: raw.digestMatches,
        state: raw.state as "applied" | "intent-pending" | "uncertain",
        action: raw.action,
        target,
        ...(raw.entityRevision === undefined ? {} : { entityRevision: raw.entityRevision }),
        ...(raw.answerResult === undefined ? {} : { answerResult: raw.answerResult as "closed" | "still-open" | "changed" | "refused" }),
        recordedAt: raw.recordedAt,
      },
    };
  }

  if (typeof raw.entityExists !== "boolean") return { ok: false, reason: "malformed-lookup-absent" };
  if (raw.entityDeleted !== undefined && typeof raw.entityDeleted !== "boolean") {
    return { ok: false, reason: "malformed-lookup-absent" };
  }
  if (raw.currentEntityRevision !== undefined && (typeof raw.currentEntityRevision !== "number" || !Number.isSafeInteger(raw.currentEntityRevision) || raw.currentEntityRevision < 0)) {
    return { ok: false, reason: "malformed-lookup-revision" };
  }
  return {
    ok: true,
    lookup: {
      found: false,
      operationId: prepared.operationId,
      target,
      entityExists: raw.entityExists,
      ...(raw.entityDeleted === undefined ? {} : { entityDeleted: raw.entityDeleted }),
      ...(raw.currentEntityRevision === undefined ? {} : { currentEntityRevision: raw.currentEntityRevision }),
    },
  };
}

export class OperationReconciler<T = unknown> {
  readonly prepared: PreparedOperation;
  private currentState: ReconciliationState = "Prepared";
  private readonly expectedRevision?: number;
  private readonly observer?: OperationReconcilerObserver;
  private settledData?: T;
  private failureDetail?: { readonly httpStatus: number; readonly code: string; readonly message: string };
  private dispatches = 0;

  constructor(
    prepared: PreparedOperation,
    options: { readonly expectedRevision?: number; readonly observer?: OperationReconcilerObserver } = {},
  ) {
    this.prepared = prepared;
    this.expectedRevision = options.expectedRevision;
    this.observer = options.observer;
  }

  get state(): ReconciliationState {
    return this.currentState;
  }

  get dispatchCount(): number {
    return this.dispatches;
  }

  get data(): T | undefined {
    return this.settledData;
  }

  get failure(): { readonly httpStatus: number; readonly code: string; readonly message: string } | undefined {
    return this.failureDetail;
  }

  beginDispatch(): string {
    if (this.currentState !== "Prepared" && this.currentState !== "Replayable") {
      throw new Error(`ForbiddenTransition: cannot dispatch from state ${this.currentState}`);
    }
    this.transition("InFlight", `dispatch:${this.dispatches + 1}`);
    this.dispatches += 1;
    return this.prepared.frozenBodyJson;
  }

  recordResponse(disposition: OperationDisposition<T>): ReconciliationState {
    if (this.currentState !== "InFlight") {
      throw new Error(`ForbiddenTransition: cannot record response from state ${this.currentState}`);
    }
    if (disposition.status === "succeeded") {
      this.settledData = disposition.data;
      return this.transition("Settled", disposition.correlation.replayed ? "replayed" : "applied");
    }
    if (disposition.status === "failed") {
      this.failureDetail = { httpStatus: disposition.httpStatus, code: disposition.code, message: disposition.message };
      return this.transition("FailedNoEffect", disposition.code);
    }
    return this.transition("Reconciling", disposition.code);
  }

  beginReconcile(): ReconciliationState {
    if (this.currentState === "Reconciling") return this.currentState;
    if (this.currentState !== "HeldUncertain") {
      throw new Error(`ForbiddenTransition: cannot reconcile from state ${this.currentState}`);
    }
    return this.transition("Reconciling", "reconcile-retry");
  }

  applyReconciliation(rawLookup: OperationLookupResponse | { readonly offline: true; readonly reason?: string }): ReconciliationState {
    if (this.currentState !== "Reconciling") {
      throw new Error(`ForbiddenTransition: cannot apply reconciliation in state ${this.currentState}`);
    }
    if (rawLookup && typeof rawLookup === "object" && "offline" in rawLookup) {
      return this.transition("HeldUncertain", rawLookup.reason ?? "offline");
    }
    const validated = validateOperationLookup(this.prepared, rawLookup);
    if (!validated.ok) {
      return this.transition("HeldUncertain", validated.reason);
    }
    const lookup = validated.lookup;
    if (lookup.found) {
      if (!lookup.digestMatches) {
        return this.transition("Superseded", "digest-mismatch");
      }
      if (lookup.action !== this.prepared.action) {
        return this.transition("Superseded", "action-mismatch");
      }
      if (lookup.state === "applied") {
        return this.transition("Settled", "reconciled-applied");
      }
      return this.transition("HeldUncertain", lookup.state);
    }
    if (!lookup.entityExists) {
      if (lookup.entityDeleted) {
        return this.transition("Superseded", "entity-deleted");
      }
      if (this.prepared.action === "create" || this.prepared.action === "create-post") {
        return this.transition("Replayable", "creation-not-applied");
      }
      return this.transition("Superseded", "entity-missing");
    }
    if (this.expectedRevision !== undefined) {
      if (lookup.currentEntityRevision === undefined) {
        return this.transition("HeldUncertain", "missing-revision-evidence");
      }
      if (lookup.currentEntityRevision !== this.expectedRevision) {
        return this.transition("Superseded", `revision-advanced:${lookup.currentEntityRevision}`);
      }
    }
    return this.transition("Replayable", "receipt-absent-precondition-intact");
  }

  private transition(next: ReconciliationState, detail?: string): ReconciliationState {
    const prev = this.currentState;
    this.currentState = next;
    this.observer?.({ operationId: this.prepared.operationId, from: prev, to: next, ...(detail === undefined ? {} : { detail }) });
    return next;
  }
}
