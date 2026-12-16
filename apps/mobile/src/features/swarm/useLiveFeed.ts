import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useIsFocused } from "expo-router";
import type { Connection } from "../../api/client";
import { inForeground, onForegroundChange } from "../../api/foreground";
import { useLive } from "../../api/useLive";
import { liveRead, NEW_TRACK, nextLifecycle, payloadRead, readFailed, readSucceeded, type PayloadTrack } from "./freshness";

type LiveOptions<T> = Parameters<typeof useLive<T>>[1];

const watchForeground = (notify: () => void) => onForegroundChange(notify);

export function useLiveFeed<T>(connection: Connection, options: LiveOptions<T>) {
  const track = useRef<PayloadTrack>(NEW_TRACK);
  const [refetchFailed, setRefetchFailed] = useState(false);
  const [quiet, setQuiet] = useState(false);
  const focused = useIsFocused();
  const foreground = useSyncExternalStore(watchForeground, inForeground);
  const { intervalMs } = options;
  const topicsKey = options.topics.join(",");
  useEffect(() => onForegroundChange((next) => {
    if (!next) track.current = nextLifecycle(track.current);
  }), []);
  useEffect(() => () => {
    track.current = nextLifecycle(track.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, connection, topicsKey, intervalMs, ...options.deps]);
  const settle = (next: PayloadTrack) => {
    track.current = next;
    setRefetchFailed(next.failed);
  };
  const live = useLive<T>(connection, {
    ...options,
    load: async () => {
      const started = track.current;
      try {
        const value = await options.load();
        settle(readSucceeded(track.current, started));
        return value;
      } catch (error) {
        settle(readFailed(track.current, started));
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
  const retrying = refetchFailed && connected && focused && foreground;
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
