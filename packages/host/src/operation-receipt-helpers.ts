import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { OperationLookupResponse, OperationTarget, OperationTargetKind } from "@infinite/remote";
import type { EvidenceTx } from "./evidence/types.js";
import type { OperationReceiptState, OperationReceiptStore } from "./evidence/operation-receipts.js";
import { TeamError } from "./team-workspace.js";
import { unseal } from "./vault.js";
import {
  currentOperationContext,
  OperationConflictError,
  OperationForbiddenError,
  OperationLookupIncompleteError,
  type OperationWriteContext,
} from "./operation-context.js";

export { OperationConflictError, OperationForbiddenError, OperationLookupIncompleteError } from "./operation-context.js";

export const SEALED_RECEIPT_LIMIT = 256;
export const SEALED_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type StructuredSealedReceipt = {
  readonly digest: string;
  readonly action: string;
  readonly revision?: number;
  readonly at: string;
  readonly requestDigest?: string;
  readonly subject?: string;
  readonly role?: string;
  readonly subresourceId?: string;
  readonly settled?: boolean;
  readonly pinned?: boolean;
};

export type SealedReceiptEntry = string | StructuredSealedReceipt;
export type SealedReceiptsMap = Record<string, SealedReceiptEntry>;

export type StoredOperationIdentity = {
  readonly operationId: string;
  readonly requestDigest?: string;
  readonly action: string;
  readonly target: OperationTarget;
  readonly subject?: string;
  readonly role?: string;
};

export function canonicalReceiptAction(action: string, subresourceId?: string): { action: string; subresourceId?: string } {
  const answerMatch = /^answer:([a-f0-9-]{36})$/i.exec(action);
  if (answerMatch) {
    return { action: "answer", subresourceId: subresourceId ?? answerMatch[1]!.toLowerCase() };
  }
  return subresourceId === undefined ? { action } : { action, subresourceId };
}

export function isSealedReceiptEntry(value: unknown): value is SealedReceiptEntry {
  if (typeof value === "string") return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.digest === "string"
    && typeof record.action === "string"
    && typeof record.at === "string"
    && (record.revision === undefined || (typeof record.revision === "number" && Number.isSafeInteger(record.revision) && record.revision >= 0))
    && (record.requestDigest === undefined || typeof record.requestDigest === "string")
    && (record.subject === undefined || typeof record.subject === "string")
    && (record.role === undefined || typeof record.role === "string")
    && (record.subresourceId === undefined || typeof record.subresourceId === "string")
    && (record.settled === undefined || typeof record.settled === "boolean")
    && (record.pinned === undefined || typeof record.pinned === "boolean");
}

export function isSealedReceiptsMap(value: unknown): value is Record<string, SealedReceiptEntry> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every(isSealedReceiptEntry);
}

export function sealedReceiptDigest(entry: SealedReceiptEntry | undefined): string | undefined {
  if (entry === undefined) return undefined;
  return typeof entry === "string" ? entry : entry.digest;
}

function receiptTimestampMs(entry: SealedReceiptEntry | undefined): number {
  if (!entry || typeof entry === "string") return 0;
  const parsed = Date.parse(entry.at);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isProtectedReceipt(entry: SealedReceiptEntry | undefined): boolean {
  if (!entry || typeof entry === "string") return false;
  return entry.settled === false || entry.pinned === true;
}

export function putSealedReceipt(
  receipts: Record<string, SealedReceiptEntry>,
  requestId: string,
  entry: StructuredSealedReceipt,
  nowMs = Date.now(),
): void {
  const ctx = currentOperationContext();
  const matchingCtx = ctx && ctx.operationId === requestId.toLowerCase() ? ctx : undefined;
  const normalized = canonicalReceiptAction(
    matchingCtx?.action ?? entry.action,
    entry.subresourceId ?? matchingCtx?.target.subresourceId,
  );
  const enriched: StructuredSealedReceipt = {
    ...entry,
    action: normalized.action,
    ...(normalized.subresourceId === undefined ? {} : { subresourceId: normalized.subresourceId }),
    ...(entry.requestDigest === undefined && matchingCtx?.requestDigest !== undefined ? { requestDigest: matchingCtx.requestDigest } : {}),
    ...(entry.subject === undefined && matchingCtx?.subject ? { subject: matchingCtx.subject } : {}),
    ...(entry.role === undefined && matchingCtx?.role ? { role: matchingCtx.role } : {}),
  };
  receipts[requestId] = enriched;
  const keys = Object.keys(receipts);
  if (keys.length <= SEALED_RECEIPT_LIMIT) return;

  const evictable = keys
    .filter(key => key !== requestId && !isProtectedReceipt(receipts[key]))
    .sort((a, b) => receiptTimestampMs(receipts[a]) - receiptTimestampMs(receipts[b]));

  const cutoff = nowMs - SEALED_RECEIPT_RETENTION_MS;
  for (const key of evictable) {
    if (Object.keys(receipts).length <= SEALED_RECEIPT_LIMIT) return;
    if (receiptTimestampMs(receipts[key]) < cutoff) {
      delete receipts[key];
    }
  }
  for (const key of evictable) {
    if (Object.keys(receipts).length <= SEALED_RECEIPT_LIMIT) return;
    if (Object.hasOwn(receipts, key)) {
      delete receipts[key];
    }
  }
}

export function matchOrMigrateSealedReceipt(
  receipts: Record<string, SealedReceiptEntry>,
  requestId: string,
  domainFingerprint: string,
  action: string,
  revision: number,
  conflictMessage: string,
  onMigrated?: () => void,
): boolean {
  const existing = receipts[requestId] ?? receipts[requestId.toLowerCase()];
  if (existing === undefined) return false;
  const ctx = currentOperationContext();
  const matchingCtx = ctx && ctx.operationId === requestId.toLowerCase() ? ctx : undefined;
  if (typeof existing !== "string") {
    if (existing.role && matchingCtx?.role && existing.role !== matchingCtx.role) {
      throw new OperationForbiddenError("This device is not allowed to perform that action");
    }
    if (existing.subject && matchingCtx?.subject && existing.subject !== matchingCtx.subject) {
      throw new OperationConflictError(requestId.toLowerCase(), "This operation ID belongs to another device.");
    }
  }
  if (sealedReceiptDigest(existing) !== domainFingerprint) {
    throw new TeamError(409, "request-conflict", conflictMessage);
  }
  if (typeof existing !== "string" && existing.requestDigest && matchingCtx?.requestDigest && existing.requestDigest !== matchingCtx.requestDigest) {
    throw new TeamError(409, "request-conflict", conflictMessage);
  }
  if (matchingCtx && (typeof existing === "string" || existing.requestDigest === undefined)) {
    const fallbackAction = canonicalReceiptAction(action);
    const normalized = canonicalReceiptAction(
      matchingCtx.action || fallbackAction.action,
      matchingCtx.target.subresourceId ?? fallbackAction.subresourceId,
    );
    putSealedReceipt(receipts, requestId, {
      digest: domainFingerprint,
      action: normalized.action,
      ...(normalized.subresourceId === undefined ? {} : { subresourceId: normalized.subresourceId }),
      revision: typeof existing === "string" ? revision : (existing.revision ?? revision),
      at: typeof existing === "string" ? new Date().toISOString() : existing.at,
      ...(matchingCtx.requestDigest ? { requestDigest: matchingCtx.requestDigest } : {}),
      ...(matchingCtx.subject ? { subject: matchingCtx.subject } : {}),
      ...(matchingCtx.role ? { role: matchingCtx.role } : {}),
    });
    onMigrated?.();
  }
  return true;
}

export function inspectSealedReceipt(
  receipts: Record<string, SealedReceiptEntry>,
  operationId: string,
  expectedRequestDigest?: string,
  fallbackAt?: string,
  fallbackRevision?: number,
  callerSubject?: string,
  callerRole?: string,
  mode: "lookup" | "mutation" = "lookup",
):
  | {
      readonly found: true;
      readonly digestMatches: boolean;
      readonly hasRequestDigest: boolean;
      readonly action: string;
      readonly revision?: number;
      readonly subresourceId?: string;
      readonly subject?: string;
      readonly role?: string;
      readonly settled: boolean;
      readonly recordedAt: string;
    }
  | { readonly found: false } {
  const key = operationId.toLowerCase();
  const entry = receipts[key] ?? receipts[operationId];
  if (entry === undefined) return { found: false };
  if (typeof entry === "string") {
    return {
      found: true,
      digestMatches: expectedRequestDigest === undefined ? true : entry === expectedRequestDigest,
      hasRequestDigest: false,
      action: "mutation",
      ...(fallbackRevision === undefined ? {} : { revision: fallbackRevision }),
      settled: true,
      recordedAt: fallbackAt ?? new Date(0).toISOString(),
    };
  }
  if (entry.role && callerRole && entry.role !== callerRole) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (entry.subject && callerSubject && entry.subject !== callerSubject) {
    if (mode === "mutation") {
      throw new OperationConflictError(key, "This operation ID belongs to another device.");
    }
    throw new OperationForbiddenError();
  }
  const normalized = canonicalReceiptAction(entry.action, entry.subresourceId);
  const hasRequestDigest = entry.requestDigest !== undefined;
  const matches = expectedRequestDigest === undefined
    ? true
    : hasRequestDigest
      ? entry.requestDigest === expectedRequestDigest
      : entry.digest === expectedRequestDigest;
  return {
    found: true,
    digestMatches: matches,
    hasRequestDigest,
    action: normalized.action,
    ...(entry.revision === undefined ? (fallbackRevision === undefined ? {} : { revision: fallbackRevision }) : { revision: entry.revision }),
    ...(normalized.subresourceId === undefined ? {} : { subresourceId: normalized.subresourceId }),
    ...(entry.subject === undefined ? {} : { subject: entry.subject }),
    ...(entry.role === undefined ? {} : { role: entry.role }),
    settled: entry.settled !== false,
    recordedAt: entry.at,
  };
}

export type SealedEntityLookup = OperationLookupResponse & { readonly hasRequestDigest?: boolean; readonly receiptsFull?: boolean };

export function lookupSealedEntityOperation(input: {
  readonly targetKind: OperationTargetKind;
  readonly targetId: string;
  readonly operationId: string;
  readonly expectedDigest?: string;
  readonly callerSubject?: string;
  readonly callerRole?: string;
  readonly mode?: "lookup" | "mutation";
  readonly record?: {
    readonly id: string;
    readonly revision: number;
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly fingerprint: string;
    readonly receipts: Record<string, SealedReceiptEntry>;
  };
}): SealedEntityLookup {
  const opId = input.operationId.toLowerCase();
  const baseTarget: OperationTarget = { kind: input.targetKind, id: input.targetId.toLowerCase() };
  const record = input.record;
  if (!record) {
    return { found: false, operationId: opId, target: baseTarget, entityExists: false };
  }
  const receipt = inspectSealedReceipt(
    record.receipts,
    opId,
    input.expectedDigest,
    record.updatedAt,
    record.revision,
    input.callerSubject,
    input.callerRole,
    input.mode ?? "lookup",
  );
  if (receipt.found) {
    const target: OperationTarget = receipt.subresourceId === undefined
      ? baseTarget
      : { ...baseTarget, subresourceId: receipt.subresourceId };
    return {
      found: true,
      operationId: opId,
      digestMatches: receipt.digestMatches,
      hasRequestDigest: receipt.hasRequestDigest,
      state: receipt.settled ? "applied" : "intent-pending",
      action: receipt.action,
      target,
      ...(receipt.revision === undefined ? {} : { entityRevision: receipt.revision }),
      recordedAt: receipt.recordedAt,
    };
  }
  if (opId === record.id.toLowerCase()) {
    return {
      found: true,
      operationId: opId,
      digestMatches: input.expectedDigest === undefined ? true : record.fingerprint === input.expectedDigest,
      hasRequestDigest: false,
      state: "applied",
      action: "create",
      target: baseTarget,
      entityRevision: record.revision,
      recordedAt: record.createdAt,
    };
  }
  return {
    found: false,
    operationId: opId,
    target: baseTarget,
    currentEntityRevision: record.revision,
    entityExists: true,
    ...(Object.keys(record.receipts).length < SEALED_RECEIPT_LIMIT ? {} : { receiptsFull: true }),
  };
}

export function matchingSessionOp(action: string, id: string): OperationWriteContext | undefined {
  const ctx = currentOperationContext();
  return ctx && ctx.action === action && ctx.target.kind === "session" && ctx.target.id === id.toLowerCase() ? ctx : undefined;
}

export function sessionCreateReceipts(id: string, fingerprint: string, createdAt: string): SealedReceiptsMap | undefined {
  const ctx = currentOperationContext();
  if (!ctx || ctx.operationId !== id.toLowerCase() || !ctx.requestDigest) return undefined;
  const receipts: SealedReceiptsMap = {};
  putSealedReceipt(receipts, id, {
    digest: fingerprint,
    requestDigest: ctx.requestDigest,
    action: "create",
    at: createdAt,
    subject: ctx.subject,
    role: ctx.role,
    pinned: true,
  });
  return receipts;
}

export function checkSessionArchiveOp(
  id: string,
  createdAt: string,
  receipts: SealedReceiptsMap,
  op: OperationWriteContext | undefined,
  store?: OperationReceiptStore,
): boolean {
  if (!op) return false;
  const prior = inspectSealedReceipt(receipts, op.operationId, op.requestDigest, createdAt, undefined, op.subject, op.role, "mutation");
  if (prior.found) {
    if (!prior.digestMatches) throw new OperationConflictError(op.operationId);
    return true;
  }
  if (store?.available()) {
    const sqlitePrior = store.lookupByOperationId(op.operationId, op.requestDigest);
    if (sqlitePrior.found) {
      if (sqlitePrior.role && op.role && sqlitePrior.role !== op.role) {
        throw new OperationForbiddenError("This device is not allowed to perform that action");
      }
      if (
        !sqlitePrior.digestMatches
        || sqlitePrior.target.kind !== "session"
        || sqlitePrior.target.id !== id.toLowerCase()
        || (sqlitePrior.subject && op.subject && sqlitePrior.subject !== op.subject)
      ) {
        throw new OperationConflictError(op.operationId);
      }
      return true;
    }
  }
  return false;
}

export function checkSessionDeleteOp(
  alreadyDeleted: { operationId?: string; requestDigest?: string; subject?: string; role?: string } | undefined,
  op: OperationWriteContext | undefined,
): boolean {
  if (!alreadyDeleted || !op || alreadyDeleted.operationId !== op.operationId) return false;
  if (alreadyDeleted.role && op.role && alreadyDeleted.role !== op.role) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (
    (alreadyDeleted.requestDigest && op.requestDigest && alreadyDeleted.requestDigest !== op.requestDigest)
    || (alreadyDeleted.subject && op.subject && alreadyDeleted.subject !== op.subject)
  ) {
    throw new OperationConflictError(op.operationId);
  }
  return true;
}

export function currentOperationReceiptMeta(): StoredOperationIdentity | undefined {
  const ctx = currentOperationContext();
  if (!ctx) return undefined;
  return {
    operationId: ctx.operationId,
    ...(ctx.requestDigest === undefined ? {} : { requestDigest: ctx.requestDigest }),
    action: ctx.action,
    target: ctx.target,
    ...(ctx.subject ? { subject: ctx.subject } : {}),
    ...(ctx.role ? { role: ctx.role } : {}),
  };
}

export function workerOperationIdentity(): { operationIdentity?: { requestDigest?: string; subject?: string; role?: string; action?: string } } {
  const ctx = currentOperationContext();
  if (!ctx) return {};
  return {
    operationIdentity: {
      ...(ctx.requestDigest === undefined ? {} : { requestDigest: ctx.requestDigest }),
      ...(ctx.subject ? { subject: ctx.subject } : {}),
      ...(ctx.role ? { role: ctx.role } : {}),
      action: ctx.action,
    },
  };
}

export function assertFeedCachedIdentity(op: StoredOperationIdentity | undefined): void {
  const ctx = currentOperationContext();
  if (!ctx || !op) return;
  if (op.role && ctx.role && op.role !== ctx.role) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (op.subject && ctx.subject && op.subject !== ctx.subject) {
    throw new OperationConflictError(ctx.operationId, "This operation ID belongs to another device.");
  }
  if (
    op.target.kind !== ctx.target.kind
    || op.target.id !== ctx.target.id
    || op.target.subresourceId !== ctx.target.subresourceId
    || (op.requestDigest && ctx.requestDigest && op.requestDigest !== ctx.requestDigest)
  ) {
    throw new OperationConflictError(ctx.operationId);
  }
}

export function recordFeedOperationInTx(
  tx: EvidenceTx,
  receipts: OperationReceiptStore | undefined,
  response: unknown,
  state: OperationReceiptState = "applied",
): void {
  const ctx = currentOperationContext();
  if (!ctx || !ctx.requestDigest || !receipts?.available()) return;
  const recorded = receipts.recordInTx(tx, {
    scope: ctx.target,
    operationId: ctx.operationId,
    requestDigest: ctx.requestDigest,
    action: ctx.action,
    state,
    subject: ctx.subject,
    role: ctx.role,
    statusCode: 200,
    response,
  });
  if (state === "applied") {
    ctx.recordedInTx = true;
    if (recorded.replayed) ctx.replayed = true;
  }
}

export type PendingGoalExtensionMeta = {
  requestId: string;
  fingerprint: string;
  requestDigest?: string;
  subject?: string;
  role?: string;
};

export function lookupPendingGoalExtension(input: {
  readonly goalId: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly intent: PendingGoalExtensionMeta | undefined;
  readonly operationId: string;
  readonly expectedDigest?: string;
  readonly callerSubject?: string;
  readonly callerRole?: string;
  readonly mode?: "lookup" | "mutation";
}): SealedEntityLookup | undefined {
  const { intent } = input;
  const opId = input.operationId.toLowerCase();
  if (!intent || intent.requestId.toLowerCase() !== opId) return undefined;
  if (intent.role && input.callerRole && intent.role !== input.callerRole) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (intent.subject && input.callerSubject && intent.subject !== input.callerSubject) {
    if (input.mode === "mutation") {
      throw new OperationConflictError(opId, "This operation ID belongs to another device.");
    }
    throw new OperationForbiddenError();
  }
  const hasRequestDigest = intent.requestDigest !== undefined;
  const digestMatches = input.expectedDigest === undefined
    ? true
    : hasRequestDigest && intent.requestDigest === input.expectedDigest;
  return {
    found: true,
    operationId: opId,
    digestMatches,
    hasRequestDigest,
    state: "intent-pending",
    action: "extend",
    target: { kind: "goal", id: input.goalId.toLowerCase() },
    entityRevision: input.revision,
    recordedAt: input.updatedAt,
  };
}

export function assertGoalExtensionOwner(intent: PendingGoalExtensionMeta, requestId: string): void {
  const ctx = currentOperationContext();
  if (!ctx || ctx.operationId !== requestId.toLowerCase()) return;
  if (intent.role && ctx.role && intent.role !== ctx.role) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (intent.subject && ctx.subject && intent.subject !== ctx.subject) {
    throw new OperationConflictError(ctx.operationId, "This operation ID belongs to another device.");
  }
  if (intent.requestDigest && ctx.requestDigest && intent.requestDigest !== ctx.requestDigest) {
    throw new TeamError(409, "request-conflict", "This request ID belongs to a different goal action.");
  }
  if (intent.requestDigest === undefined && ctx.requestDigest) intent.requestDigest = ctx.requestDigest;
  if (intent.subject === undefined && ctx.subject) intent.subject = ctx.subject;
  if (intent.role === undefined && ctx.role) intent.role = ctx.role;
}

const ANSWER_RESULT_SET: ReadonlySet<string> = new Set(["closed", "still-open", "changed", "refused"]);

export function extractAnswerResult(value: unknown): "closed" | "still-open" | "changed" | "refused" | undefined {
  if (typeof value === "string" && ANSWER_RESULT_SET.has(value)) {
    return value as "closed" | "still-open" | "changed" | "refused";
  }
  return undefined;
}

export function isFeedTargetKind(kind: OperationTargetKind): boolean {
  return kind === "feed-post" || kind === "feed-opportunity" || kind === "feed-space";
}

export function isFeedRequestRemoved(evidence: import("./evidence/store.js").EvidenceStore, opId: string): boolean {
  const status = evidence.status();
  if (status.state !== "ready" || status.modules.feed !== "ready") return false;
  try {
    return evidence.read(db => {
      const reqHash = db.index("feed-request", opId);
      const completed = db.get<{ sealed: string }>("SELECT sealed FROM feed_requests WHERE request_id=?", reqHash);
      if (completed) {
        const opened = db.open<{ removed?: boolean }>("feed_requests", reqHash, completed.sealed);
        if (opened.removed === true) return true;
      }
      const prepKey = db.index("feed-request", `prepare:${opId}`);
      const prepared = db.get<{ sealed: string }>("SELECT sealed FROM feed_meta WHERE meta_key=?", prepKey);
      if (prepared) {
        const opened = db.open<{ removed?: boolean }>("feed_meta", prepKey, prepared.sealed);
        if (opened.removed === true) return true;
      }
      return false;
    });
  } catch {
    return false;
  }
}

export function findFeedOperationTarget(evidence: import("./evidence/store.js").EvidenceStore, opId: string): OperationTarget | undefined {
  const status = evidence.status();
  if (status.state !== "ready" || status.modules.feed !== "ready") return undefined;
  try {
    return evidence.read(db => {
      const reqHash = db.index("feed-request", opId);
      const row = db.get<{ sealed: string }>("SELECT sealed FROM feed_requests WHERE request_id=?", reqHash);
      if (row) {
        const opened = db.open<{ op?: StoredOperationIdentity }>("feed_requests", reqHash, row.sealed);
        if (opened.op?.target) return opened.op.target;
      }
      const prepKey = db.index("feed-request", `prepare:${opId}`);
      const prep = db.get<{ sealed: string }>("SELECT sealed FROM feed_meta WHERE meta_key=?", prepKey);
      if (prep) {
        const opened = db.open<{ op?: StoredOperationIdentity }>("feed_meta", prepKey, prep.sealed);
        if (opened.op?.target) return opened.op.target;
      }
      return undefined;
    });
  } catch {
    return undefined;
  }
}

export function targetConflictsWithOwner(owner: OperationTarget, requested: OperationTarget): boolean {
  if (owner.kind !== requested.kind || owner.id !== requested.id) return true;
  if (owner.subresourceId !== undefined && owner.subresourceId !== requested.subresourceId) return true;
  return false;
}

export interface DeletedSessionReceipt {
  id: string;
  fingerprint: string;
  operationId?: string;
  requestDigest?: string;
  subject?: string;
  role?: string;
  deletedAt?: string;
}

export function readDeletedSessionReceipt(path: string, key: Buffer, id: string, strict: boolean): DeletedSessionReceipt | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    if (strict) throw new OperationLookupIncompleteError("Deleted session receipt could not be read.");
    return undefined;
  }
  try {
    return unseal<DeletedSessionReceipt>(key, `deleted:${id}`, raw);
  } catch {
    if (strict) throw new OperationLookupIncompleteError("Deleted session receipt could not be authenticated.");
    return undefined;
  }
}

export function findSessionOperationTarget(
  stateDir: string,
  opId: string,
  readMeta: (id: string) => { receipts?: Record<string, unknown> },
  readDeleted: (id: string) => DeletedSessionReceipt | undefined,
): { readonly kind: "session"; readonly id: string } | undefined {
  const key = opId.toLowerCase();
  const sessionsDir = join(stateDir, "sessions");
  if (!existsSync(sessionsDir)) return undefined;
  if (existsSync(join(sessionsDir, key, "meta.sealed")) || existsSync(join(sessionsDir, key, "deleted.sealed"))) {
    return { kind: "session", id: key };
  }
  for (const dir of readdirSync(sessionsDir)) {
    if (!/^[a-f0-9-]{36}$/i.test(dir)) continue;
    try {
      const meta = readMeta(dir);
      if (meta.receipts && Object.keys(meta.receipts).some(r => r.toLowerCase() === key)) {
        return { kind: "session", id: dir.toLowerCase() };
      }
    } catch {}
    try {
      const del = readDeleted(dir);
      if (del?.operationId?.toLowerCase() === key) return { kind: "session", id: dir.toLowerCase() };
    } catch {}
  }
  return undefined;
}
