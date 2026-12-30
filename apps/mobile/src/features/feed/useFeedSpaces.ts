import { useLayoutEffect, useRef, useState } from "react";
import type { FeedSpaceRequest, FeedSpacesResponse } from "@infinite/attention/feed";
import { OperationReconciler, prepareOperation } from "@infinite/remote";
import {
  ApiError,
  dispatchPreparedOperation,
  reconcilePreparedOperation,
  type Connection,
} from "../../api/client";
import { getFeedSpaces, isFeedUnsupported } from "./api";

const POLL_MS = 1500;
const FRESH_MS = 4500;
type Status = "loading" | "ready" | "offline" | "unsupported";

type Snapshot = {
  connection: Connection;
  active: boolean;
  response: FeedSpacesResponse | null;
  status: Status;
};

function supported(response: FeedSpacesResponse): boolean {
  return typeof response?.lobbyId === "string" && Array.isArray(response.suggestions) &&
    (response.mode === "reactor" || response.mode === "llm") &&
    (response.space === null || (typeof response.space?.id === "string" &&
      Array.isArray(response.space.events) && Array.isArray(response.space.speakers) &&
      Array.isArray(response.space.onStage)));
}

export function useFeedSpaces(connection: Connection, active: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>({ connection, active, response: null, status: "loading" });
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef<() => void>(() => {});
  const submitRef = useRef<(body: FeedSpaceRequest) => Promise<FeedSpacesResponse | null>>(async () => null);

  if (snapshot.connection !== connection || snapshot.active !== active) {
    const response = snapshot.connection === connection ? snapshot.response : null;
    setSnapshot({ connection, active, response, status: response ? "offline" : "loading" });
    setBusy(false);
    setRefreshing(false);
  }

  useLayoutEffect(() => {
    if (!active) return;

    let alive = true;
    let reading = false;
    let writing = false;
    let revision = 0;
    let fresh = false;
    let available = true;
    let freshUntil = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const pendingOps = new Map<string, { prepared: ReturnType<typeof prepareOperation>; reconciler: OperationReconciler<FeedSpacesResponse> }>();

    const offline = () => {
      fresh = false;
      clearTimeout(expiry);
      setSnapshot(previous => ({ ...previous, status: "offline" }));
    };
    const unsupported = () => {
      fresh = false;
      available = false;
      clearTimeout(expiry);
      setSnapshot({ connection, active, response: null, status: "unsupported" });
    };
    const accept = (response: FeedSpacesResponse) => {
      fresh = true;
      available = true;
      freshUntil = Date.now() + FRESH_MS;
      setSnapshot({ connection, active, response, status: "ready" });
      clearTimeout(expiry);
      expiry = setTimeout(offline, FRESH_MS);
    };
    const schedule = () => {
      clearTimeout(timer);
      if (alive && !writing && available) timer = setTimeout(() => void read(), POLL_MS);
    };
    const read = async () => {
      if (!alive || reading || writing) return;
      clearTimeout(timer);
      reading = true;
      const started = revision;
      try {
        const response = await getFeedSpaces(connection);
        if (!alive || started !== revision) return;
        if (supported(response)) accept(response);
        else unsupported();
      } catch (error) {
        if (!alive || started !== revision) return;
        if (isFeedUnsupported(error)) unsupported();
        else offline();
      } finally {
        reading = false;
        if (alive) {
          setRefreshing(false);
          schedule();
        }
      }
    };

    refreshRef.current = () => {
      if (writing) return;
      available = true;
      setRefreshing(true);
      void read();
    };
    submitRef.current = async body => {
      if (!alive || writing || !fresh || Date.now() >= freshUntil) return null;
      writing = true;
      revision++;
      clearTimeout(timer);
      setBusy(true);
      const opKey = body.requestId.toLowerCase();
      try {
        let entry = pendingOps.get(opKey);
        if (entry) {
          const outcome = await reconcilePreparedOperation(connection, entry.reconciler, {
            readLegacyEntity: async () => {
              const latest = await getFeedSpaces(connection);
              if (!supported(latest)) return { exists: false };
              if (body.action === "end") return { exists: true, settled: latest.space === null || latest.space.id !== body.spaceId };
              if (body.action === "start") return { exists: true, settled: latest.space !== null && latest.lobbyId !== body.lobbyId };
              return { exists: latest.space?.id === body.spaceId };
            },
          });
          if (outcome === "Settled") {
            pendingOps.delete(opKey);
            const latest = await getFeedSpaces(connection);
            if (!alive) return null;
            if (!supported(latest)) {
              unsupported();
              return null;
            }
            accept(latest);
            return latest;
          }
          if (outcome === "Superseded") {
            pendingOps.delete(opKey);
            throw new ApiError("This space changed before your request could be retried.", 409, "stale-space");
          }
          if (outcome !== "Replayable") {
            throw new ApiError("Delivery is still unconfirmed. Reconcile again when connected.", 0, "delivery-unknown");
          }
        } else {
          const targetId = body.action === "start" ? body.lobbyId : body.spaceId;
          const prepared = prepareOperation({
            operationId: body.requestId,
            action: body.action,
            method: "POST",
            path: "/feed/spaces",
            target: { kind: "feed-space", id: targetId },
            body,
          });
          entry = { prepared, reconciler: new OperationReconciler<FeedSpacesResponse>(prepared) };
          pendingOps.set(opKey, entry);
        }
        entry.reconciler.beginDispatch();
        const disposition = await dispatchPreparedOperation<FeedSpacesResponse>(connection, entry.prepared);
        const nextState = entry.reconciler.recordResponse(disposition);
        if (nextState === "Settled" && disposition.status === "succeeded") {
          pendingOps.delete(opKey);
          if (!alive) return null;
          if (!supported(disposition.data)) {
            unsupported();
            return null;
          }
          accept(disposition.data);
          return disposition.data;
        }
        if (nextState === "FailedNoEffect" && disposition.status === "failed") {
          pendingOps.delete(opKey);
          throw new ApiError(disposition.message, disposition.httpStatus, disposition.code);
        }
        const message = disposition.status === "indeterminate" ? disposition.message : "Delivery is unconfirmed.";
        const code = disposition.status === "indeterminate" ? disposition.code : "delivery-unknown";
        throw new ApiError(message, 0, code);
      } catch (error) {
        const rejected = error instanceof ApiError && (error.status === 400 ||
          error.status === 409 && error.code !== "stale-space");
        if (alive && !rejected) offline();
        throw error;
      } finally {
        writing = false;
        if (alive) {
          setBusy(false);
          if (!reading) void read();
        }
      }
    };

    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
      clearTimeout(expiry);
      refreshRef.current = () => {};
      submitRef.current = async () => null;
    };
  }, [active, connection]);

  const current = snapshot.connection === connection;
  return {
    response: current ? snapshot.response : null,
    status: current ? snapshot.status : "loading" as const,
    fresh: active && current && snapshot.status === "ready",
    busy,
    refreshing,
    refresh: () => refreshRef.current(),
    submit: (body: FeedSpaceRequest) => submitRef.current(body),
  };
}
