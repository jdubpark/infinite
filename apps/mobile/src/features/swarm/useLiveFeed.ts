import { useCallback, useEffect, useRef, useState } from "react";
import type { Connection } from "../../api/client";
import { useLive } from "../../api/useLive";
import { liveRead, NEW_TRACK, payloadRead, readFailed, type PayloadTrack } from "./freshness";

type LiveOptions<T> = Parameters<typeof useLive<T>>[1];

export function useLiveFeed<T>(connection: Connection, options: LiveOptions<T>) {
  const track = useRef<PayloadTrack>(NEW_TRACK);
  const [refetchFailed, setRefetchFailed] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const settle = (next: PayloadTrack) => {
    track.current = next;
    setRefetchFailed(next.failed);
  };
  const live = useLive<T>(connection, {
    ...options,
    load: async () => {
      const startedAt = track.current.mark;
      try {
        const value = await options.load();
        settle(payloadRead(track.current));
        return value;
      } catch (error) {
        settle(readFailed(track.current, startedAt));
        throw error;
      }
    },
    select: (topic, payload, previous) => {
      const next = options.select(topic, payload, previous);
      if (next !== undefined) settle(payloadRead(track.current));
      return next;
    },
  });
  const { refresh, online: connected } = live;
  const retrying = refetchFailed && connected;
  const { intervalMs } = options;
  useEffect(() => {
    if (!retrying) return;
    const timer = setInterval(() => {
      setQuiet(true);
      refresh();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [retrying, refresh, intervalMs]);
  const refreshNow = useCallback(() => {
    setQuiet(false);
    refresh();
  }, [refresh]);
  return { ...live, ...liveRead(live, refetchFailed), connected, refreshing: live.refreshing && !quiet, refresh: refreshNow };
}
