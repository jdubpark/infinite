import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import {
  canonicalOperationId,
  computeOperationDigest,
  isOperationTargetKind,
  type OperationCorrelation,
  type OperationLookupResponse,
  type OperationTarget,
  type OperationTargetKind,
} from "@infinite/remote";
import { UUID } from "@infinite/remote/protocol";
import type { CmuxSessions } from "./cmux/index.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { OperationReceiptState, OperationReceiptStore } from "./evidence/operation-receipts.js";
import type { GoalService } from "./goals.js";
import type { Manager } from "./manager.js";
import type { MissionService } from "./missions.js";
import {
  currentOperationContext,
  OperationConflictError,
  OperationForbiddenError,
  OperationLookupIncompleteError,
  runWithOperationContext,
  type OperationWriteContext,
} from "./operation-context.js";
import {
  extractAnswerResult,
  findFeedOperationTarget,
  inspectSealedReceipt,
  isFeedRequestRemoved,
  isFeedTargetKind,
  targetConflictsWithOwner,
  type StoredOperationIdentity,
} from "./operation-receipt-helpers.js";
import type { TeamService } from "./teams.js";
import type { Event, OperationIdentityRecord, Role } from "./types.js";

export { OperationLookupIncompleteError } from "./operation-context.js";

const DIGEST_RE = /^[a-f0-9]{64}$/i;
const TARGET_ID_RE = /^@?[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/;
const SESSION_INPUT_ACTIONS: ReadonlySet<string> = new Set(["input", "key", "raw", "stop", "answer"]);
const MAX_SESSION_EVENT_SCAN_PAGES = 10_000;

export interface OperationRoutesDeps {
  readonly teams: Pick<TeamService, "lookupOperation"> & { readonly findOperationTarget?: TeamService["findOperationTarget"] };
  readonly goals: Pick<GoalService, "lookupOperation"> & { readonly findOperationTarget?: GoalService["findOperationTarget"] };
  readonly missions: Pick<MissionService, "lookupOperation"> & { readonly findOperationTarget?: MissionService["findOperationTarget"] };
  readonly manager: Pick<Manager, "meta" | "events" | "deletedReceipt" | "readDeletedReceipt"> & {
    readonly verifyJournal?: Manager["verifyJournal"];
    readonly findOperationTarget?: Manager["findOperationTarget"];
  };
  readonly cmux?: Pick<CmuxSessions, "lookupOperation"> & { readonly findOperationTarget?: CmuxSessions["findOperationTarget"] };
  readonly receipts: OperationReceiptStore;
  readonly evidence: EvidenceStore;
  readonly requireRole: (roles: Role[]) => RequestHandler;
}

function findDomainOperationOwner(
  deps: OperationRoutesDeps,
  opId: string,
  committedTargets: Map<string, OperationTarget>,
): OperationTarget | undefined {
  return committedTargets.get(opId)
    ?? deps.teams.findOperationTarget?.(opId)
    ?? deps.goals.findOperationTarget?.(opId)
    ?? deps.missions.findOperationTarget?.(opId)
    ?? deps.manager.findOperationTarget?.(opId)
    ?? deps.cmux?.findOperationTarget?.(opId)
    ?? findFeedOperationTarget(deps.evidence, opId);
}

function sameTarget(a: OperationTarget, b: OperationTarget): boolean {
  return a.kind === b.kind && a.id === b.id && a.subresourceId === b.subresourceId;
}

function checkIdentityAccess(
  recordedSubject: string | undefined,
  recordedRole: string | undefined,
  callerSubject: string | undefined,
  callerRole: string | undefined,
  operationId: string,
  mode: "lookup" | "mutation",
): void {
  if (recordedRole && callerRole && recordedRole !== callerRole) {
    throw new OperationForbiddenError("This device is not allowed to perform that action");
  }
  if (recordedSubject && callerSubject && recordedSubject !== callerSubject) {
    if (mode === "mutation") {
      throw new OperationConflictError(operationId, "This operation ID belongs to another device.");
    }
    throw new OperationForbiddenError();
  }
}

function inferOperationMeta(method: string, pathname: string, body: unknown): { action: string; target: OperationTarget } | undefined {
  const seg = pathname.replace(/^\/api\//, "").split("/").filter(Boolean);
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const opId = typeof record?.requestId === "string" && UUID.test(record.requestId) ? record.requestId.toLowerCase() : undefined;

  if (seg[0] === "teams") {
    if (seg.length === 1 && method === "POST" && opId) return { action: "create", target: { kind: "team", id: opId } };
    if (seg.length === 3 && UUID.test(seg[1]!)) return { action: seg[2]!, target: { kind: "team", id: seg[1]!.toLowerCase() } };
    if (seg.length === 5 && UUID.test(seg[1]!) && seg[2] === "decisions" && UUID.test(seg[3]!) && seg[4] === "answer") {
      return { action: "answer", target: { kind: "team", id: seg[1]!.toLowerCase(), subresourceId: seg[3]!.toLowerCase() } };
    }
    if (seg.length === 5 && UUID.test(seg[1]!) && seg[2] === "tasks" && seg[4] === "rating") {
      return { action: "rating", target: { kind: "team", id: seg[1]!.toLowerCase(), subresourceId: seg[3]! } };
    }
    if (seg.length === 5 && UUID.test(seg[1]!) && seg[2] === "entries" && UUID.test(seg[3]!) && seg[4] === "withdraw") {
      return { action: "withdraw", target: { kind: "team", id: seg[1]!.toLowerCase(), subresourceId: seg[3]!.toLowerCase() } };
    }
  }
  if (seg[0] === "goals") {
    if (seg.length === 1 && method === "POST" && opId) return { action: "create", target: { kind: "goal", id: opId } };
    if (seg.length === 3 && UUID.test(seg[1]!)) return { action: seg[2]!, target: { kind: "goal", id: seg[1]!.toLowerCase() } };
  }
  if (seg[0] === "missions") {
    if (seg.length === 1 && method === "POST" && opId) return { action: "create", target: { kind: "mission", id: opId } };
    if (seg.length === 3 && UUID.test(seg[1]!)) return { action: seg[2]!, target: { kind: "mission", id: seg[1]!.toLowerCase() } };
    if (seg.length === 4 && UUID.test(seg[1]!) && seg[2] === "answer" && UUID.test(seg[3]!)) {
      return { action: "answer", target: { kind: "mission", id: seg[1]!.toLowerCase(), subresourceId: seg[3]!.toLowerCase() } };
    }
  }
  if (seg[0] === "sessions") {
    if (seg.length === 1 && method === "POST" && opId) return { action: "create", target: { kind: "session", id: opId } };
    if (seg.length === 3 && UUID.test(seg[1]!)) return { action: seg[2]!, target: { kind: "session", id: seg[1]!.toLowerCase() } };
    if (seg.length === 2 && method === "DELETE" && UUID.test(seg[1]!)) return { action: "delete", target: { kind: "session", id: seg[1]!.toLowerCase() } };
  }
  if (seg[0] === "feed") {
    if (seg[1] === "posts" && seg.length === 2 && opId) return { action: "create-post", target: { kind: "feed-post", id: opId } };
    if (seg[1] === "posts" && seg.length === 4 && UUID.test(seg[2]!) && seg[3] === "engage") {
      return { action: "engage", target: { kind: "feed-post", id: seg[2]!.toLowerCase() } };
    }
    if (seg[1] === "decisions" && seg.length === 4 && UUID.test(seg[2]!) && seg[3] === "answer") {
      return { action: "answer", target: { kind: "feed-post", id: seg[2]!.toLowerCase() } };
    }
    if (seg[1] === "opportunities" && seg.length === 4 && seg[3] === "action") {
      return { action: "opportunity-action", target: { kind: "feed-opportunity", id: seg[2]! } };
    }
    if (seg[1] === "profiles" && seg.length === 4 && seg[3] === "action") {
      return { action: "profile-action", target: { kind: "feed-post", id: decodeURIComponent(seg[2]!) } };
    }
    if (seg[1] === "arena" && seg.length === 3 && seg[2] === "config") {
      return { action: "arena-config", target: { kind: "feed-space", id: "arena" } };
    }
    if (seg[1] === "notifications" && seg.length === 3 && seg[2] === "read") {
      return { action: "notifications-read", target: { kind: "feed-space", id: "notifications" } };
    }
    if (seg[1] === "spaces" && seg.length === 2) {
      const spaceId = typeof record?.spaceId === "string" ? record.spaceId : typeof record?.lobbyId === "string" ? record.lobbyId : opId ?? "space";
      return { action: typeof record?.action === "string" ? record.action : "space", target: { kind: "feed-space", id: canonicalOperationId(spaceId) } };
    }
  }
  if (seg[0] === "halt") {
    const scopeId = typeof record?.projectId === "string" ? record.projectId : "host";
    return { action: seg[1] === "release" ? "release" : "engage", target: { kind: "halt", id: scopeId } };
  }
  if (seg[0] === "fuse") {
    const scopeId = typeof record?.projectId === "string" ? record.projectId : "host";
    return { action: seg[1] ?? "fuse", target: { kind: "fuse", id: scopeId } };
  }
  if (seg[0] === "devices" && seg[1] === "push") {
    return { action: method === "DELETE" ? "remove" : "register", target: { kind: "device-push", id: opId ?? "device" } };
  }
  return undefined;
}

function deriveReceiptState(meta: { action: string; target: OperationTarget }, payload: unknown): OperationReceiptState {
  if (meta.target.kind === "session" && SESSION_INPUT_ACTIONS.has(meta.action)) {
    const obj = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
    const nested = obj?.receipt && typeof obj.receipt === "object" && !Array.isArray(obj.receipt)
      ? (obj.receipt as Record<string, unknown>)
      : obj;
    if (!nested || nested.accepted === true || nested.state === "uncertain") return "uncertain";
    if (nested.state === "delivered") return "applied";
    return "uncertain";
  }
  return "applied";
}

function readEventIdentity(event: Event | undefined): OperationIdentityRecord | undefined {
  const raw = event?.data.operationIdentity;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as OperationIdentityRecord;
}

function lookupSessionOperation(
  deps: OperationRoutesDeps,
  sessionId: string,
  operationId: string,
  expectedDigest?: string,
  callerSubject?: string,
  callerRole?: string,
  mode: "lookup" | "mutation" = "lookup",
): OperationLookupResponse {
  const opId = operationId.toLowerCase();
  const target: OperationTarget = { kind: "session", id: sessionId.toLowerCase() };
  const receipt = (mode === "lookup" || deps.receipts.available())
    ? deps.receipts.lookup(target, opId, expectedDigest)
    : ({ found: false } as const);
  if (receipt.found) {
    checkIdentityAccess(receipt.subject, receipt.role, callerSubject, callerRole, opId, mode);
    if (!SESSION_INPUT_ACTIONS.has(receipt.action) && receipt.state === "applied") {
      return {
        found: true,
        operationId: opId,
        digestMatches: receipt.digestMatches,
        state: "applied",
        action: receipt.action,
        target: receipt.target,
        ...(receipt.entityRevision === undefined ? {} : { entityRevision: receipt.entityRevision }),
        recordedAt: receipt.recordedAt,
      };
    }
  }

  let storedMeta: ReturnType<Manager["meta"]> | undefined;
  let exists = false;
  try {
    storedMeta = deps.manager.meta(sessionId);
    exists = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") throw new OperationLookupIncompleteError();
    exists = false;
  }

  if (!exists) {
    const deleted = deps.manager.readDeletedReceipt(sessionId);
    if (deleted && deleted.operationId?.toLowerCase() === opId) {
      checkIdentityAccess(deleted.subject, deleted.role, callerSubject, callerRole, opId, mode);
      if (deleted.requestDigest === undefined && (expectedDigest !== undefined || callerSubject || callerRole)) {
        throw new OperationLookupIncompleteError("Deleted session receipt lacks verified operation identity.");
      }
      const digestMatches = expectedDigest === undefined
        ? true
        : deleted.requestDigest !== undefined && deleted.requestDigest === expectedDigest;
      return {
        found: true,
        operationId: opId,
        digestMatches,
        state: "applied",
        action: "delete",
        target,
        recordedAt: deleted.deletedAt ?? new Date(0).toISOString(),
      };
    }
    if (deleted) {
      return { found: false, operationId: opId, target, entityExists: false, entityDeleted: true };
    }
    if (deps.cmux) {
      const cmuxResult = deps.cmux.lookupOperation(sessionId, opId);
      if (cmuxResult.exists) {
        if (cmuxResult.incomplete) throw new OperationLookupIncompleteError();
        if (cmuxResult.found) {
          const verifiedDigest = receipt.found ? receipt.requestDigest : cmuxResult.requestDigest;
          const verifiedSubject = receipt.found ? receipt.subject : cmuxResult.subject;
          const verifiedRole = receipt.found ? receipt.role : cmuxResult.role;
          checkIdentityAccess(verifiedSubject, verifiedRole, callerSubject, callerRole, opId, mode);
          if (verifiedDigest === undefined) {
            throw new OperationLookupIncompleteError("Session operation identity could not be verified.");
          }
          return {
            found: true,
            operationId: opId,
            digestMatches: expectedDigest === undefined ? true : verifiedDigest === expectedDigest,
            state: cmuxResult.state,
            action: receipt.found ? receipt.action : cmuxResult.action,
            target,
            ...(cmuxResult.answerResult ? { answerResult: cmuxResult.answerResult } : {}),
            recordedAt: cmuxResult.recordedAt,
          };
        }
        if (receipt.found) {
          return {
            found: true,
            operationId: opId,
            digestMatches: receipt.digestMatches,
            state: receipt.state,
            action: receipt.action,
            target: receipt.target,
            recordedAt: receipt.recordedAt,
          };
        }
        return { found: false, operationId: opId, target, entityExists: true };
      }
    }
    return { found: false, operationId: opId, target, entityExists: false };
  }

  if (storedMeta?.receipts) {
    const sealed = inspectSealedReceipt(
      storedMeta.receipts,
      opId,
      expectedDigest,
      storedMeta.session.createdAt,
      undefined,
      callerSubject,
      callerRole,
      mode,
    );
    if (sealed.found) {
      return {
        found: true,
        operationId: opId,
        digestMatches: sealed.digestMatches,
        state: sealed.settled ? "applied" : "intent-pending",
        action: sealed.action,
        target,
        recordedAt: sealed.recordedAt,
      };
    }
  }

  if (opId === sessionId.toLowerCase()) {
    if (receipt.found) {
      return {
        found: true,
        operationId: opId,
        digestMatches: receipt.digestMatches,
        state: receipt.state,
        action: receipt.action,
        target: receipt.target,
        recordedAt: receipt.recordedAt,
      };
    }
    if (expectedDigest !== undefined || callerSubject || callerRole) {
      throw new OperationLookupIncompleteError("Session creation lacks verified operation identity.");
    }
    return {
      found: true,
      operationId: opId,
      digestMatches: false,
      state: "uncertain",
      action: "create",
      target,
      recordedAt: storedMeta!.session.createdAt ?? new Date(0).toISOString(),
    };
  }

  if (deps.manager.verifyJournal) {
    try {
      deps.manager.verifyJournal(sessionId);
    } catch {
      throw new OperationLookupIncompleteError("Session journal continuity could not be verified.");
    }
  }
  const types = new Set(["input-intent", "input-result"]);
  let cursor = 0;
  let intentEvent: Event | undefined;
  let resultEvent: Event | undefined;
  let complete = false;
  for (let pages = 0; pages < MAX_SESSION_EVENT_SCAN_PAGES; pages++) {
    let page: { events: Event[]; cursor: number; more: boolean };
    try {
      page = deps.manager.events(sessionId, cursor, 200, types);
    } catch {
      throw new OperationLookupIncompleteError();
    }
    for (const event of page.events) {
      const reqId = typeof event.data.requestId === "string" ? event.data.requestId.toLowerCase() : undefined;
      if (reqId !== opId) continue;
      if (event.type === "input-intent") intentEvent = event;
      if (event.type === "input-result") resultEvent = event;
    }
    if (!page.more) {
      complete = true;
      break;
    }
    if (page.cursor <= cursor) break;
    cursor = page.cursor;
  }

  const intentOp = readEventIdentity(intentEvent);
  const verifiedDigest = receipt.found ? receipt.requestDigest : intentOp?.requestDigest;
  const verifiedSubject = receipt.found ? receipt.subject : intentOp?.subject;
  const verifiedRole = receipt.found ? receipt.role : intentOp?.role;
  const receiptAnswerResult = receipt.found && receipt.response && typeof receipt.response === "object" && !Array.isArray(receipt.response)
    ? extractAnswerResult((receipt.response as Record<string, unknown>).result)
    : undefined;

  if (resultEvent || intentEvent) {
    checkIdentityAccess(verifiedSubject, verifiedRole, callerSubject, callerRole, opId, mode);
    if (verifiedDigest === undefined) {
      throw new OperationLookupIncompleteError("Session journal entry lacks verified operation identity.");
    }
    const digestMatches = expectedDigest === undefined ? true : verifiedDigest === expectedDigest;
    const action = receipt.found
      ? receipt.action
      : (intentOp?.action ?? (typeof intentEvent?.data.op === "string" ? intentEvent.data.op : "input"));
    if (resultEvent) {
      const state = resultEvent.data.state === "delivered" ? "applied" : "uncertain";
      const answerResult = extractAnswerResult(resultEvent.data.result) ?? receiptAnswerResult;
      return {
        found: true,
        operationId: opId,
        digestMatches,
        state,
        action,
        target,
        ...(answerResult ? { answerResult } : {}),
        recordedAt: resultEvent.at,
      };
    }
    if (!complete) throw new OperationLookupIncompleteError();
    return {
      found: true,
      operationId: opId,
      digestMatches,
      state: receipt.found && receipt.state === "uncertain" ? "uncertain" : "intent-pending",
      action,
      target,
      recordedAt: intentEvent!.at,
    };
  }
  if (!complete) {
    throw new OperationLookupIncompleteError();
  }
  if (receipt.found) {
    return {
      found: true,
      operationId: opId,
      digestMatches: receipt.digestMatches,
      state: receipt.state,
      action: receipt.action,
      target: receipt.target,
      ...(receiptAnswerResult ? { answerResult: receiptAnswerResult } : {}),
      recordedAt: receipt.recordedAt,
    };
  }
  return { found: false, operationId: opId, target, entityExists: true };
}

function lookupFeedRequestInEvidence(
  evidence: EvidenceStore,
  target: OperationTarget,
  operationId: string,
  expectedDigest?: string,
  callerSubject?: string,
  callerRole?: string,
  mode: "lookup" | "mutation" = "lookup",
): OperationLookupResponse {
  const status = evidence.status();
  if (status.state !== "ready" || status.modules.feed !== "ready") {
    throw new OperationLookupIncompleteError("Feed storage is unavailable.");
  }
  const opId = operationId.toLowerCase();
  try {
    return evidence.read(db => {
      const reqHash = db.index("feed-request", opId);
      const completed = db.get<{ created_at: string; sealed: string }>(
        "SELECT created_at, sealed FROM feed_requests WHERE request_id=?",
        reqHash,
      );
      if (completed) {
        const opened = db.open<{ response: unknown; removed?: boolean; op?: StoredOperationIdentity }>(
          "feed_requests",
          reqHash,
          completed.sealed,
        );
        if (opened.removed === true) {
          return { found: false, operationId: opId, target, entityExists: false, entityDeleted: true };
        }
        if (!opened.op || !opened.op.requestDigest) {
          throw new OperationLookupIncompleteError("Feed receipt lacks verified operation identity.");
        }
        checkIdentityAccess(opened.op.subject, opened.op.role, callerSubject, callerRole, opId, mode);
        const digestMatches = sameTarget(opened.op.target, target)
          && (expectedDigest === undefined ? true : opened.op.requestDigest === expectedDigest);
        return {
          found: true,
          operationId: opId,
          digestMatches,
          state: "applied",
          action: opened.op.action,
          target: opened.op.target,
          recordedAt: completed.created_at,
        };
      }
      const prepKey = db.index("feed-request", `prepare:${opId}`);
      const prepared = db.get<{ sealed: string }>(
        "SELECT sealed FROM feed_meta WHERE meta_key=?",
        prepKey,
      );
      if (prepared) {
        const opened = db.open<{ fingerprint?: string; removed?: boolean; op?: StoredOperationIdentity }>(
          "feed_meta",
          prepKey,
          prepared.sealed,
        );
        if (opened.removed === true) {
          return { found: false, operationId: opId, target, entityExists: false, entityDeleted: true };
        }
        if (!opened.op || !opened.op.requestDigest) {
          throw new OperationLookupIncompleteError("Feed preparation lacks verified operation identity.");
        }
        checkIdentityAccess(opened.op.subject, opened.op.role, callerSubject, callerRole, opId, mode);
        const digestMatches = sameTarget(opened.op.target, target)
          && (expectedDigest === undefined ? true : opened.op.requestDigest === expectedDigest);
        return {
          found: true,
          operationId: opId,
          digestMatches,
          state: "intent-pending",
          action: opened.op.action,
          target: opened.op.target,
          recordedAt: new Date().toISOString(),
        };
      }
      const entityExists = target.kind === "feed-post" && UUID.test(target.id)
        ? db.get("SELECT 1 AS n FROM feed_posts WHERE post_id=?", target.id) !== undefined
        : true;
      return { found: false, operationId: opId, target, entityExists };
    });
  } catch (error) {
    if (
      error instanceof OperationForbiddenError
      || error instanceof OperationConflictError
      || error instanceof OperationLookupIncompleteError
    ) {
      throw error;
    }
    throw new OperationLookupIncompleteError("Feed storage could not be read.");
  }
}

export function lookupOperation(
  deps: OperationRoutesDeps,
  targetKind: OperationTargetKind,
  targetId: string,
  operationId: string,
  expectedDigest?: string,
  callerSubject?: string,
  callerRole?: string,
  mode: "lookup" | "mutation" = "lookup",
): OperationLookupResponse {
  const opId = operationId.toLowerCase();
  const normalizedTargetId = canonicalOperationId(targetId);
  const target: OperationTarget = { kind: targetKind, id: normalizedTargetId };

  if (targetKind === "session") {
    return lookupSessionOperation(deps, normalizedTargetId, opId, expectedDigest, callerSubject, callerRole, mode);
  }

  const stored = deps.receipts.lookup(target, opId, expectedDigest);
  if (stored.found) {
    checkIdentityAccess(stored.subject, stored.role, callerSubject, callerRole, opId, mode);
    return {
      found: true,
      operationId: opId,
      digestMatches: stored.digestMatches,
      state: stored.state,
      action: stored.action,
      target: stored.target,
      ...(stored.entityRevision === undefined ? {} : { entityRevision: stored.entityRevision }),
      recordedAt: stored.recordedAt,
    };
  }

  if (targetKind === "team") {
    return deps.teams.lookupOperation(normalizedTargetId, opId, expectedDigest, callerSubject, callerRole, mode);
  }
  if (targetKind === "goal") {
    return deps.goals.lookupOperation(normalizedTargetId, opId, expectedDigest, callerSubject, callerRole, mode);
  }
  if (targetKind === "mission") {
    return deps.missions.lookupOperation(normalizedTargetId, opId, expectedDigest, callerSubject, callerRole, mode);
  }

  if (targetKind === "feed-post" || targetKind === "feed-opportunity" || targetKind === "feed-space") {
    return lookupFeedRequestInEvidence(deps.evidence, target, opId, expectedDigest, callerSubject, callerRole, mode);
  }

  return { found: false, operationId: opId, target, entityExists: true };
}

function sendCorrelatedResponse(
  res: Response,
  originalJson: Response["json"],
  statusCode: number,
  payload: unknown,
  correlation: OperationCorrelation,
  includeBodyCorrelation: boolean,
) {
  res.status(statusCode);
  res.setHeader("X-Infinite-Correlation", JSON.stringify(correlation));
  if (includeBodyCorrelation && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    return originalJson({ ...obj, correlation });
  }
  return originalJson(payload);
}

export function registerOperationRoutes(app: Pick<Express, "use" | "get">, deps: OperationRoutesDeps): void {
  const scopeLocks = new Map<string, Promise<void>>();
  const committedTargets = new Map<string, OperationTarget>();
  const rememberCommittedTarget = (opId: string, target: OperationTarget) => {
    if (!committedTargets.has(opId) && committedTargets.size >= 16_384) {
      const oldest = committedTargets.keys().next().value;
      if (oldest !== undefined) committedTargets.delete(oldest);
    }
    committedTargets.set(opId, target);
  };

  const acquireSingleLock = async (scopeKey: string): Promise<() => void> => {
    const previous = scopeLocks.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    scopeLocks.set(scopeKey, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (scopeLocks.get(scopeKey) === tail) scopeLocks.delete(scopeKey);
    };
  };

  const acquireLocks = async (keys: readonly string[]): Promise<() => void> => {
    const sorted = [...new Set(keys)].sort();
    const releases: (() => void)[] = [];
    try {
      for (const key of sorted) {
        releases.push(await acquireSingleLock(key));
      }
    } catch (error) {
      while (releases.length > 0) releases.pop()!();
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (releases.length > 0) releases.pop()!();
    };
  };

  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (!["POST", "PUT", "DELETE"].includes(req.method)) return next();
    const headerRaw = req.get("X-Infinite-Operation-Id");
    const body = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : undefined;
    const bodyRequestId = typeof body?.requestId === "string" ? body.requestId : undefined;

    if (headerRaw !== undefined) {
      if (!UUID.test(headerRaw)) {
        return void res.status(400).json({ code: "invalid-operation-id", error: "X-Infinite-Operation-Id must be a valid UUID." });
      }
      if (bodyRequestId !== undefined && headerRaw.toLowerCase() !== bodyRequestId.toLowerCase()) {
        return void res.status(400).json({
          code: "invalid-operation-id",
          error: "X-Infinite-Operation-Id does not match body.requestId.",
        });
      }
    }

    const effectiveOpId = headerRaw?.toLowerCase() ?? (bodyRequestId && UUID.test(bodyRequestId) ? bodyRequestId.toLowerCase() : undefined);
    if (!effectiveOpId) return next();
    if (body && bodyRequestId !== undefined) {
      body.requestId = effectiveOpId;
    }

    const pathname = req.originalUrl.split("?")[0] ?? req.path;
    const meta = inferOperationMeta(req.method, pathname, body);
    if (!meta) return next();

    const canonicalPath = pathname
      .split("/")
      .map(segment => (UUID.test(segment) ? segment.toLowerCase() : segment))
      .join("/");
    let canonicalBody: Record<string, unknown> = body
      ? (typeof body.requestId === "string" ? { ...body, requestId: body.requestId.toLowerCase() } : { ...body })
      : {};
    if (
      !headerRaw
      && meta.target.kind === "team"
      && meta.action === "create"
      && canonicalBody.useConfiguredLineup === false
      && canonicalBody.lineup === undefined
    ) {
      const { useConfiguredLineup: _legacyLineupFlag, ...rest } = canonicalBody;
      canonicalBody = rest;
    }
    let computedDigest: string | undefined;
    try {
      computedDigest = computeOperationDigest({
        action: meta.action,
        method: req.method as "POST" | "PUT" | "DELETE",
        path: canonicalPath,
        target: meta.target,
        body: canonicalBody,
      });
    } catch {
      computedDigest = undefined;
    }

    const subject = String(res.locals.deviceId ?? "");
    const role = String(res.locals.role ?? "");
    if (role === "viewer") return next();
    const lockKeys = [`op:${effectiveOpId}`, `scope:${meta.target.kind}:${meta.target.id}`];
    const originalJson = res.json.bind(res);
    const originalEnd = res.end.bind(res);
    let clientDisconnected = false;
    const markDisconnected = () => { clientDisconnected = true; };
    req.once("aborted", markDisconnected);
    res.once("close", markDisconnected);

    void acquireLocks(lockKeys).then(release => {
      req.off("aborted", markDisconnected);
      res.off("close", markDisconnected);
      if (clientDisconnected || req.aborted || res.destroyed || res.writableEnded) {
        release();
        return;
      }

      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        if (res.locals.releaseOperationLock === done) delete res.locals.releaseOperationLock;
        release();
      };
      res.locals.releaseOperationLock = done;
      res.end = ((...args: Parameters<Response["end"]>) => {
        try { return originalEnd(...args); }
        finally { done(); }
      }) as Response["end"];
      res.once("finish", done);
      res.once("error", done);

      const isSessionInput = meta.target.kind === "session" && SESSION_INPUT_ACTIONS.has(meta.action);
      let existedBefore = false;

      if (deps.receipts.available()) {
        const stored = deps.receipts.lookupByOperationId(effectiveOpId, computedDigest);
        if (stored.found) {
          if (stored.role && role && stored.role !== role) {
            return void res.status(403).json({ error: "This device is not allowed to perform that action" });
          }
          if (stored.subject && subject && stored.subject !== subject) {
            return void res.status(409).json({
              code: "request-conflict",
              operationId: effectiveOpId,
              error: "This operation ID belongs to another device.",
            });
          }
          if (!sameTarget(stored.target, meta.target)) {
            return void res.status(409).json({
              code: "request-conflict",
              operationId: effectiveOpId,
              error: "This operation ID belongs to a different target.",
            });
          }
          if (!stored.digestMatches) {
            return void res.status(409).json({
              code: "request-conflict",
              operationId: effectiveOpId,
              error: "This operation ID belongs to a different request.",
            });
          }
          existedBefore = true;
          const deletedSessionCreate = meta.target.kind === "session"
            && meta.action === "create"
            && deps.manager.deletedReceipt(meta.target.id) !== undefined;
          const removedFeedRequest = isFeedTargetKind(meta.target.kind) && isFeedRequestRemoved(deps.evidence, effectiveOpId);
          const liveIdempotentDomain =
            meta.target.kind === "team"
            || meta.target.kind === "goal"
            || meta.target.kind === "mission"
            || meta.target.kind === "feed-space"
            || (meta.target.kind === "session" && (meta.action === "create" || meta.action === "resume"));
          if (stored.state === "applied" && !isSessionInput && !deletedSessionCreate && !removedFeedRequest && !liveIdempotentDomain) {
            const correlation: OperationCorrelation = {
              operationId: effectiveOpId,
              action: stored.action,
              target: stored.target,
              replayed: true,
            };
            return void sendCorrelatedResponse(
              res,
              originalJson,
              stored.statusCode ?? 200,
              stored.response,
              correlation,
              headerRaw !== undefined,
            );
          }
        }
      }

      if (!existedBefore) {
        const existingOwner = findDomainOperationOwner(deps, effectiveOpId, committedTargets);
        if (existingOwner && targetConflictsWithOwner(existingOwner, meta.target)) {
          return void res.status(409).json({
            code: "request-conflict",
            operationId: effectiveOpId,
            error: "This operation ID belongs to a different target.",
          });
        }
      }

      if (!existedBefore && meta.target.kind === "session") {
        try {
          const priorSession = lookupSessionOperation(deps, meta.target.id, effectiveOpId, computedDigest, subject, role, "mutation");
          if (priorSession.found) {
            if (!priorSession.digestMatches) {
              return void res.status(409).json({
                code: "request-conflict",
                operationId: effectiveOpId,
                error: "This operation ID belongs to a different request.",
              });
            }
            existedBefore = true;
          }
        } catch (error) {
          if (error instanceof OperationForbiddenError) {
            return void res.status(error.status).json({ code: error.code, error: error.message });
          }
          if (error instanceof OperationConflictError) {
            return void res.status(error.status).json({ code: error.code, operationId: error.operationId, error: error.message });
          }
          if (error instanceof OperationLookupIncompleteError) {
            return void res.status(error.status).json({ code: error.code, error: error.message });
          }
        }
      }

      if (!existedBefore && (meta.target.kind === "team" || meta.target.kind === "goal" || meta.target.kind === "mission")) {
        try {
          const prior = meta.target.kind === "team"
            ? deps.teams.lookupOperation(meta.target.id, effectiveOpId, computedDigest, subject, role, "mutation")
            : meta.target.kind === "goal"
              ? deps.goals.lookupOperation(meta.target.id, effectiveOpId, computedDigest, subject, role, "mutation")
              : deps.missions.lookupOperation(meta.target.id, effectiveOpId, computedDigest, subject, role, "mutation");
          if (prior.found) {
            const hasWireDigest = (prior as { hasRequestDigest?: boolean }).hasRequestDigest !== false;
            if (!prior.digestMatches && hasWireDigest) {
              return void res.status(409).json({
                code: "request-conflict",
                operationId: effectiveOpId,
                error: "This operation ID belongs to a different request.",
              });
            }
            if (prior.digestMatches) existedBefore = true;
          }
        } catch (error) {
          if (error instanceof OperationForbiddenError) {
            return void res.status(error.status).json({ code: error.code, error: error.message });
          }
          if (error instanceof OperationConflictError) {
            return void res.status(error.status).json({ code: error.code, operationId: error.operationId, error: error.message });
          }
        }
      }

      const opContext: OperationWriteContext = {
        operationId: effectiveOpId,
        requestDigest: computedDigest,
        action: meta.action,
        target: meta.target,
        subject,
        role,
      };

      res.json = ((payload: unknown) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const receiptState = deriveReceiptState(meta, payload);
          let replayed = existedBefore || res.locals.operationReplayed === true || opContext.replayed === true;
          if (!res.locals.operationRecordedInTx && !opContext.recordedInTx && computedDigest && deps.receipts.available()) {
            const obj = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
            const nested = obj?.mission && typeof obj.mission === "object" && !Array.isArray(obj.mission)
              ? (obj.mission as Record<string, unknown>)
              : obj;
            const entityRevision = typeof nested?.revision === "number" && Number.isSafeInteger(nested.revision)
              ? nested.revision
              : undefined;
            try {
              deps.evidence.tryWrite(tx => {
                const recorded = deps.receipts.recordInTx(tx, {
                  scope: meta.target,
                  operationId: effectiveOpId,
                  requestDigest: computedDigest,
                  action: meta.action,
                  ...(entityRevision === undefined ? {} : { entityRevision }),
                  state: receiptState,
                  subject,
                  role,
                  statusCode: res.statusCode,
                  response: payload,
                });
                if (recorded.replayed) replayed = true;
              });
            } catch {}
          }
          const correlation: OperationCorrelation = {
            operationId: effectiveOpId,
            action: meta.action,
            target: meta.target,
            replayed,
          };
          rememberCommittedTarget(effectiveOpId, meta.target);
          return sendCorrelatedResponse(res, originalJson, res.statusCode, payload, correlation, headerRaw !== undefined);
        }
        if (res.statusCode === 409 && payload && typeof payload === "object" && !Array.isArray(payload)) {
          const obj = payload as Record<string, unknown>;
          if (obj.code === "request-conflict" && !("operationId" in obj)) {
            return originalJson({ ...obj, operationId: effectiveOpId });
          }
        }
        return originalJson(payload);
      }) as Response["json"];

      try {
        runWithOperationContext(opContext, () => {
          const activeCtx = currentOperationContext();
          if (activeCtx !== opContext) throw new Error("Operation context mismatch");
          next();
        });
      } catch (error) {
        done();
        next(error);
      }
    }).catch(next);
  });

  app.get("/api/operations/:targetKind/:targetId/:operationId", deps.requireRole(["owner", "controller"]), (req: Request, res: Response) => {
    const targetKind = String(req.params.targetKind);
    const targetId = String(req.params.targetId);
    const operationId = String(req.params.operationId);
    if (!isOperationTargetKind(targetKind) || !TARGET_ID_RE.test(targetId) || !UUID.test(operationId)) {
      return void res.status(400).json({ code: "invalid-operation-lookup", error: "Invalid operation lookup parameters." });
    }
    const rawDigest = req.query.digest;
    if (rawDigest !== undefined && (typeof rawDigest !== "string" || !DIGEST_RE.test(rawDigest))) {
      return void res.status(400).json({ code: "invalid-operation-lookup", error: "Invalid operation digest parameter." });
    }
    try {
      const callerSubject = String(res.locals.deviceId ?? "");
      const callerRole = String(res.locals.role ?? "");
      res.json(lookupOperation(deps, targetKind, targetId, operationId, rawDigest?.toLowerCase(), callerSubject, callerRole, "lookup"));
    } catch (error) {
      if (error instanceof OperationForbiddenError) {
        return void res.status(error.status).json({ code: error.code, error: error.message });
      }
      if (error instanceof OperationLookupIncompleteError) {
        return void res.status(error.status).json({ code: error.code, error: error.message });
      }
      throw error;
    }
  });
}
