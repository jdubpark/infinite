import {
  canonicalOperationId,
  OperationReconciler,
  prepareOperation,
  validateOperationLookup,
  type OperationTarget,
  type PreparedOperation,
} from "@infinite/remote";
import {
  api,
  ApiError,
  getOperationCorrelationVersion,
  lookupOperation,
  reconcilePreparedOperation,
  type Connection,
  type LogEvent,
  type SessionDetail,
} from "./client";

export function inferRunOperation(
  path: string,
  requestId: string,
  body: Record<string, unknown>,
): PreparedOperation {
  const seg = path.replace(/^\/api\//, "/").split("/").filter(Boolean);
  let action = "mutate";
  let target: OperationTarget = { kind: "team", id: canonicalOperationId(requestId) };
  if (seg[0] === "teams" && seg[1]) {
    if (seg.length === 5 && seg[2] === "decisions" && seg[3] && seg[4] === "answer") {
      action = "answer";
      target = { kind: "team", id: canonicalOperationId(seg[1]), subresourceId: canonicalOperationId(seg[3]) };
    } else if (seg.length === 3) {
      action = seg[2]!;
      target = { kind: "team", id: canonicalOperationId(seg[1]) };
    }
  } else if (seg[0] === "goals" && seg[1] && seg.length === 3) {
    action = seg[2]!;
    target = { kind: "goal", id: canonicalOperationId(seg[1]) };
  } else if (seg[0] === "missions" && seg[1]) {
    if (seg.length === 4 && seg[2] === "answer" && seg[3]) {
      action = "answer";
      target = { kind: "mission", id: canonicalOperationId(seg[1]), subresourceId: canonicalOperationId(seg[3]) };
    } else if (seg.length === 3) {
      action = seg[2]!;
      target = { kind: "mission", id: canonicalOperationId(seg[1]) };
    }
  } else if (seg[0] === "sessions" && seg[1] && seg.length === 3) {
    action = seg[2]!;
    target = { kind: "session", id: canonicalOperationId(seg[1]) };
  }
  return prepareOperation({
    operationId: requestId,
    action,
    method: "POST",
    path,
    target,
    body,
  });
}

export function legacyEntityPathForTarget(target: OperationTarget): string | undefined {
  if (target.kind === "team") return `/teams/${encodeURIComponent(target.id)}`;
  if (target.kind === "goal") return `/goals/${encodeURIComponent(target.id)}`;
  if (target.kind === "mission") return `/missions/${encodeURIComponent(target.id)}`;
  if (target.kind === "session") return `/sessions/${encodeURIComponent(target.id)}`;
  return undefined;
}

export type SessionAnswerResult = "closed" | "still-open" | "changed" | "refused";

const SESSION_ANSWER_RESULTS: ReadonlySet<string> = new Set(["closed", "still-open", "changed", "refused"]);

function parseSessionAnswerResult(value: unknown): SessionAnswerResult | undefined {
  return typeof value === "string" && SESSION_ANSWER_RESULTS.has(value) ? (value as SessionAnswerResult) : undefined;
}

export type SessionInputReconciliation =
  | { readonly outcome: "settled"; readonly answerResult?: SessionAnswerResult }
  | { readonly outcome: "replayable" }
  | { readonly outcome: "superseded"; readonly reason: string }
  | { readonly outcome: "held"; readonly reason: string };

export type EntityCreateReconciliation<T> =
  | { readonly outcome: "settled"; readonly entity?: T }
  | { readonly outcome: "replayable" }
  | { readonly outcome: "superseded"; readonly reason: string }
  | { readonly outcome: "held"; readonly reason: string };

async function checkSessionInputPrecondition(
  connection: Connection,
  sessionId: string,
  options: { force?: boolean; allowPrompt?: boolean } = {},
): Promise<SessionInputReconciliation> {
  try {
    const detail = await api<SessionDetail>(connection, `/sessions/${encodeURIComponent(sessionId)}`);
    if (
      !detail
      || typeof detail !== "object"
      || typeof detail.id !== "string"
      || detail.id.toLowerCase() !== sessionId.toLowerCase()
      || typeof detail.status !== "string"
      || detail.status.length === 0
    ) {
      return { outcome: "held", reason: "Host returned malformed session state." };
    }
    if (detail.status !== "running") {
      return { outcome: "superseded", reason: `Session is ${detail.status}.` };
    }
    if (!options.allowPrompt && !options.force && detail.attention?.state === "needs-you" && detail.attention.prompt) {
      return { outcome: "superseded", reason: "A prompt is now open on this session. Answer it before sending again." };
    }
    return { outcome: "replayable" };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { outcome: "superseded", reason: "This session no longer exists." };
    }
    return { outcome: "held", reason: error instanceof Error ? error.message : "Could not verify session state." };
  }
}

async function scanSessionInputJournal(
  connection: Connection,
  sessionId: string,
  opId: string,
  precondition: { force?: boolean; allowPrompt?: boolean },
): Promise<SessionInputReconciliation> {
  let cursor = 0;
  let intentFound = false;
  let resultState: string | undefined;
  let answerResult: SessionAnswerResult | undefined;
  let complete = false;
  try {
    for (let pages = 0; pages < 200; pages++) {
      const page = await api<unknown>(
        connection,
        `/sessions/${encodeURIComponent(sessionId)}/events?after=${cursor}&limit=200&types=input-intent,input-result`,
      );
      if (!page || typeof page !== "object" || Array.isArray(page)) {
        return { outcome: "held", reason: "Host returned a malformed session event page." };
      }
      const record = page as { events?: unknown; cursor?: unknown; more?: unknown };
      if (
        !Array.isArray(record.events)
        || typeof record.more !== "boolean"
        || typeof record.cursor !== "number"
        || !Number.isSafeInteger(record.cursor)
        || record.cursor < 0
      ) {
        return { outcome: "held", reason: "Host returned a malformed session event page." };
      }
      for (const event of record.events as LogEvent[]) {
        const reqId = typeof event?.data?.requestId === "string" ? event.data.requestId.toLowerCase() : undefined;
        if (reqId !== opId) continue;
        if (event.type === "input-intent") intentFound = true;
        if (event.type === "input-result") {
          resultState = typeof event.data?.state === "string" ? event.data.state : "uncertain";
          answerResult = parseSessionAnswerResult(event.data?.result);
        }
      }
      if (!record.more) {
        complete = true;
        break;
      }
      if (record.cursor <= cursor) break;
      cursor = record.cursor;
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return { outcome: "superseded", reason: "This session no longer exists." };
    }
    return { outcome: "held", reason: error instanceof Error ? error.message : "Could not read session journal." };
  }

  if (resultState === "delivered") {
    return { outcome: "settled", ...(answerResult ? { answerResult } : {}) };
  }
  if (resultState !== undefined || intentFound) {
    return { outcome: "held", reason: "Input delivery is still uncertain on the host. Check the screen before sending again." };
  }
  if (!complete) {
    return { outcome: "held", reason: "Session journal could not be read completely." };
  }
  return await checkSessionInputPrecondition(connection, sessionId, precondition);
}

async function reconcileSessionOperation(
  connection: Connection,
  sessionId: string,
  prepared: PreparedOperation,
  precondition: { force?: boolean; allowPrompt?: boolean },
): Promise<SessionInputReconciliation> {
  const opId = prepared.operationId;
  if (getOperationCorrelationVersion(connection) === 1) {
    try {
      const rawLookup = await lookupOperation(connection, prepared.target, opId, prepared.requestDigest);
      const checked = validateOperationLookup(prepared, rawLookup);
      if (!checked.ok) return { outcome: "held", reason: checked.reason };
      const lookup = checked.lookup;
      if (lookup.found) {
        if (!lookup.digestMatches) return { outcome: "superseded", reason: "Another payload used this operation ID." };
        if (lookup.action !== prepared.action) return { outcome: "superseded", reason: "Another action used this operation ID." };
        if (lookup.state === "applied") {
          return { outcome: "settled", ...(lookup.answerResult ? { answerResult: lookup.answerResult } : {}) };
        }
        return { outcome: "held", reason: "Delivery is still uncertain on the host. Check the screen before sending again." };
      }
      if (!lookup.entityExists) return { outcome: "superseded", reason: "This session no longer exists." };
      return await checkSessionInputPrecondition(connection, sessionId, precondition);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) {
        return { outcome: "held", reason: error instanceof Error ? error.message : "Could not reconcile session delivery." };
      }
    }
  }
  return await scanSessionInputJournal(connection, sessionId, opId, precondition);
}

export async function reconcileSessionInput(
  connection: Connection,
  sessionId: string,
  prepared: PreparedOperation,
  force?: boolean,
): Promise<SessionInputReconciliation> {
  return await reconcileSessionOperation(connection, sessionId, prepared, { force, allowPrompt: false });
}

export async function reconcileSessionAnswer(
  connection: Connection,
  sessionId: string,
  prepared: PreparedOperation,
): Promise<SessionInputReconciliation> {
  return await reconcileSessionOperation(connection, sessionId, prepared, { allowPrompt: true });
}

export async function reconcileEntityCreate<T extends { id: string }>(
  connection: Connection,
  path: string,
  prepared: PreparedOperation,
): Promise<EntityCreateReconciliation<T>> {
  const reconciler = new OperationReconciler<T>(prepared);
  reconciler.beginDispatch();
  reconciler.recordResponse({ status: "indeterminate", code: "delivery-unknown", message: "Reconciling pending creation." });
  let fetchedEntity: T | undefined;
  const state = await reconcilePreparedOperation(connection, reconciler, {
    readLegacyEntity: async () => {
      try {
        const entity = await api<T>(connection, `${path}/${encodeURIComponent(prepared.operationId)}`);
        if (!entity || typeof entity !== "object" || typeof entity.id !== "string" || entity.id.toLowerCase() !== prepared.operationId) {
          throw new Error("Host returned malformed entity during creation reconciliation.");
        }
        fetchedEntity = entity;
        return { exists: true, settled: true };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          return { exists: false, settled: false };
        }
        throw error;
      }
    },
  });
  if (state === "Settled") {
    if (!fetchedEntity) {
      try {
        const loaded = await api<T>(connection, `${path}/${encodeURIComponent(prepared.operationId)}`);
        if (loaded && typeof loaded === "object" && typeof loaded.id === "string" && loaded.id.toLowerCase() === prepared.operationId) {
          fetchedEntity = loaded;
        }
      } catch {}
    }
    return { outcome: "settled", ...(fetchedEntity ? { entity: fetchedEntity } : {}) };
  }
  if (state === "Replayable") return { outcome: "replayable" };
  if (state === "Superseded") return { outcome: "superseded", reason: "This request ID is already bound to a different or removed item." };
  return { outcome: "held", reason: "Creation could not be confirmed yet. Reconcile again when connected." };
}
