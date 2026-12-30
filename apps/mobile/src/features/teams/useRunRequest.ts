import { useCallback, useEffect, useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import { OperationReconciler, type PreparedOperation } from "@infinite/remote";
import {
  api,
  ApiError,
  dispatchPreparedOperation,
  reconcilePreparedOperation,
  type Connection,
} from "../../api/client";
import { inferRunOperation, legacyEntityPathForTarget } from "../../api/operations";
import { runRequests, type RunRequest } from "../../store/requests";

const inFlight = new Set<string>();
const pendingReconcilers = new Map<string, { prepared: PreparedOperation; reconciler: OperationReconciler<unknown> }>();

function getOrCreateEntry(request: RunRequest) {
  let entry = pendingReconcilers.get(request.requestId);
  if (!entry) {
    const prepared = inferRunOperation(request.path, request.requestId, {
      requestId: request.requestId,
      revision: request.revision,
      ...request.fields,
    });
    const reconciler = new OperationReconciler<unknown>(prepared, { expectedRevision: request.revision });
    entry = { prepared, reconciler };
    pendingReconcilers.set(request.requestId, entry);
  }
  return entry;
}

export function useRunRequest<R extends { id: string; revision: number }>(connection: Connection, key: string, handlers: {
  accepted: (result: R, request: RunRequest) => void;
  refused: () => void;
}) {
  const state = runRequests.use(key);
  const pending = state.pending;
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const busy = sending || Boolean(pending && inFlight.has(pending.requestId));
  const mounted = useRef(true);
  const latest = useRef(handlers);
  const dismissMessage = useCallback(() => runRequests.clearMessage(key), [key]);
  useEffect(() => { latest.current = handlers; });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  async function dispatch(request: RunRequest, reconcileFirst: boolean) {
    if (inFlight.has(request.requestId)) return;
    inFlight.add(request.requestId);
    setSending(true);
    const entry = getOrCreateEntry(request);
    try {
      if (reconcileFirst) {
        if (entry.reconciler.state === "Prepared") {
          entry.reconciler.beginDispatch();
          entry.reconciler.recordResponse({ status: "indeterminate", code: "delivery-unknown", message: "Restored pending request." });
        }
        const entityPath = legacyEntityPathForTarget(entry.prepared.target);
        const reconciled = await reconcilePreparedOperation(connection, entry.reconciler, {
          readLegacyEntity: entityPath
            ? async () => {
                try {
                  const latestEntity = await api<{ id?: string; revision?: number }>(connection, entityPath);
                  return {
                    exists: true,
                    ...(typeof latestEntity.revision === "number" ? { revision: latestEntity.revision } : {}),
                  };
                } catch (error) {
                  if (error instanceof ApiError && error.status === 404) return { exists: false };
                  throw error;
                }
              }
            : undefined,
        });
        if (reconciled === "Settled") {
          pendingReconcilers.delete(request.requestId);
          let refreshed: R | undefined;
          if (entityPath) {
            try { refreshed = await api<R>(connection, entityPath); } catch {}
          }
          const settled = runRequests.complete(
            key,
            request.requestId,
            { id: refreshed?.id ?? entry.prepared.target.id },
            refreshed
              ? `${request.label} was already recorded · revision ${refreshed.revision}.`
              : `${request.label} was already recorded.`,
          );
          if (settled && mounted.current) {
            if (refreshed) latest.current.accepted(refreshed, request);
            else latest.current.refused();
          }
          return;
        }
        if (reconciled === "Superseded") {
          pendingReconcilers.delete(request.requestId);
          runRequests.fail(key, request.requestId, "State changed on the host. The latest state was requested; review it before sending again.", true);
          if (mounted.current) latest.current.refused();
          return;
        }
        if (reconciled !== "Replayable") {
          runRequests.fail(key, request.requestId, "Delivery is still unconfirmed. Reconcile again when connected.", false);
          return;
        }
      }

      entry.reconciler.beginDispatch();
      const disposition = await dispatchPreparedOperation<R>(connection, entry.prepared);
      const nextState = entry.reconciler.recordResponse(disposition);
      if (nextState === "Settled" && disposition.status === "succeeded") {
        pendingReconcilers.delete(request.requestId);
        const settled = runRequests.complete(key, request.requestId, { id: disposition.data.id }, `${request.label} recorded · revision ${disposition.data.revision}.`);
        if (settled && mounted.current) latest.current.accepted(disposition.data, request);
      } else if (nextState === "FailedNoEffect" && disposition.status === "failed") {
        pendingReconcilers.delete(request.requestId);
        runRequests.fail(key, request.requestId, `${disposition.message} The latest state was requested; review it before sending again.`, true);
        if (mounted.current) latest.current.refused();
      } else {
        const msg = disposition.status === "indeterminate" ? disposition.message : "Delivery is unconfirmed.";
        runRequests.fail(key, request.requestId, `${msg} Retry reconciles with the host before sending.`, false);
      }
    } catch (error) {
      runRequests.fail(key, request.requestId, `${(error as Error).message} Delivery is unconfirmed. Retry reconciles with the host before sending.`, false);
    } finally {
      inFlight.delete(request.requestId);
      if (mounted.current) { setRetrying(false); setSending(false); }
    }
  }
  return {
    pending,
    busy,
    retrying,
    message: state.message,
    recorded: Boolean(state.result),
    dismissMessage,
    send(path: string, label: string, revision: number, fields: Record<string, string | number> = {}) {
      if (busy || pending) return;
      void dispatch(runRequests.begin(key, { requestId: Crypto.randomUUID(), revision, path, label, fields }), false);
    },
    retry() { if (pending && !busy) { setRetrying(true); void dispatch(pending, true); } },
    discard() {
      if (!busy) {
        if (pending) pendingReconcilers.delete(pending.requestId);
        runRequests.clear(key);
      }
    },
  };
}
export type RunRequestControl = ReturnType<typeof useRunRequest>;
