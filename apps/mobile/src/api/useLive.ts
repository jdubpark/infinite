import { useCallback, useEffect, useRef, useState } from "react";
import { useIsFocused } from "expo-router";
import {
  canonicalLiveTopic,
  isLiveTopicV2,
  type LiveCursorMap,
  type LiveResyncReason,
  type LiveTopicCursor,
  type LiveTopicV2,
} from "@infinite/remote/protocol";
import { connectionCredentialKey, connectionKey, getLiveEventsVersion, openEvents, watchConnectionClose, watchHostCapabilities, type Connection } from "./client";
import { APP_BACKGROUND_GRACE_MS, inForeground, onForegroundChange } from "./foreground";
import { ConnectionLiveMultiplexer, type MultiplexerConsumer } from "./liveMultiplexer";
import { canUseLiveFallback, invalidatesLiveLoad, isLiveOnline, LIVE_STALE_DELAY_MS, shouldMarkLiveStale, shouldRetryEmptyLiveLoad } from "./liveStatus";

const LIVE_INACTIVITY_TIMEOUT_MS = 45_000;

export type Freshness<T> =
  | { kind: "loading"; online: boolean; seen: string; stale: boolean }
  | { kind: "online"; data: T | null; seen: string; refreshing: boolean }
  | { kind: "offline"; data: T | null; seen: string; stale: boolean; refreshing: boolean };

function freshnessView<T>(
  freshness: Freshness<T>,
): { data: T | null; online: boolean; stale: boolean; loading: boolean; refreshing: boolean; seen: string } {
  switch (freshness.kind) {
    case "loading":
      return { data: null, online: freshness.online, stale: freshness.stale && !freshness.online, loading: true, refreshing: false, seen: freshness.seen };
    case "online":
      return { data: freshness.data, online: true, stale: false, loading: false, refreshing: freshness.refreshing, seen: freshness.seen };
    case "offline":
      return { data: freshness.data, online: false, stale: freshness.stale, loading: false, refreshing: freshness.refreshing, seen: freshness.seen };
  }
}

const multiplexers = new Map<string, ConnectionLiveMultiplexer>();
let consumerSeq = 0;

function multiplexerKey(connection: Connection): string {
  return `${connectionKey(connection)}/${connection.url}/${connection.relay?.machineId ?? "direct"}/${connectionCredentialKey(connection)}`;
}

watchConnectionClose(connection => {
  const key = multiplexerKey(connection);
  const existing = multiplexers.get(key);
  if (existing) {
    existing.closeAll();
    multiplexers.delete(key);
  }
});

watchHostCapabilities(connection => {
  const key = multiplexerKey(connection);
  const existing = multiplexers.get(key);
  if (existing) void existing.notifyCapabilitiesChanged();
});

function getMultiplexer(connection: Connection): ConnectionLiveMultiplexer {
  const key = multiplexerKey(connection);
  let mux = multiplexers.get(key);
  if (!mux) {
    mux = new ConnectionLiveMultiplexer(
      options => openEvents(connection, {
        version: options.version,
        topics: options.topics,
        after: options.after,
        cursors: options.cursors,
        onEvent: options.onEvent,
        onResync: options.onResync,
        onHeartbeat: options.onHeartbeat,
        onClose: options.onClose,
      }),
      { getVersion: () => getLiveEventsVersion(connection) },
    );
    multiplexers.set(key, mux);
  }
  return mux;
}

function jitteredDelay(baseMs: number): number {
  const spread = Math.floor(baseMs * 0.25);
  return Math.min(10000, baseMs + Math.floor(Math.random() * (spread + 1)));
}

type LiveOptions<T> = {
  topics: string[];
  intervalMs: number;
  deps: unknown[];
  load(): Promise<T>;
  select(topic: string, payload: unknown, previous: T | null): T | undefined;
  after?: () => number;
  cursors?: () => LiveCursorMap;
  onResync?: (topic: string, reason: LiveResyncReason, cursor?: LiveTopicCursor) => void;
  refreshOnEvent?: boolean | ((topic: string, payload: unknown) => boolean);
  continuePolling?: (data: T | null) => boolean;
};

export function useLive<T>(connection: Connection, options: LiveOptions<T>): {
  data: T | null; online: boolean; stale: boolean; loading: boolean; refreshing: boolean; seen: string; refresh: () => void;
} {
  const [freshness, setFreshness] = useState<Freshness<T>>({ kind: "loading", online: false, seen: "", stale: false });
  const current = useRef(options), value = useRef<T | null>(null), hasValue = useRef(false), refreshRef = useRef<() => void>(() => {});
  const focused = useIsFocused(), blurred = useRef(false);
  useEffect(() => { current.current = options; });
  const topicsKey = options.topics.join(",");
  useEffect(() => {
    if (!focused) {
      blurred.current = true;
      refreshRef.current = () => {};
      return;
    }
    const refocused = blurred.current;
    blurred.current = false;
    let active = true, appActive = inForeground(), streamUp = false, fallbackOnly = false, lastLoadOk = false, connecting = false, polling = false;
    let backgroundedAt: number | null = appActive ? null : Date.now();
    let resumeCatchup = false, resumeEventSeen = false;
    let unsubscribe: (() => void) | undefined;
    let restartShared: (() => Promise<void>) | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    let backgroundGrace: ReturnType<typeof setTimeout> | undefined;
    let resumeStateTimer: ReturnType<typeof setTimeout> | undefined;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let retryMs = 500, revision = 0, pollAgain = false;
    let offlineSince: number | null = null;
    const stamp = () => new Date().toLocaleTimeString();
    const clearInactivity = () => { clearTimeout(inactivityTimer); inactivityTimer = undefined; };
    const clearTimers = () => { clearTimeout(fallback); clearTimeout(retry); clearInactivity(); fallback = retry = undefined; };
    const onlineNow = () => isLiveOnline(streamUp && !fallbackOnly && (!resumeCatchup || resumeEventSeen), lastLoadOk);
    const detach = () => {
      clearInactivity();
      const close = unsubscribe; unsubscribe = undefined; restartShared = undefined; close?.();
    };
    const toOffline = (stale?: boolean) => {
      setFreshness(prev => {
        switch (prev.kind) {
          case "loading": {
            const nextStale = stale ?? prev.stale;
            return !prev.online && prev.stale === nextStale ? prev : { ...prev, online: false, stale: nextStale };
          }
          case "online": return { kind: "offline", data: prev.data, seen: prev.seen, stale: stale ?? false, refreshing: prev.refreshing };
          case "offline": return stale === undefined || prev.stale === stale ? prev : { ...prev, stale };
        }
      });
    };
    const setSeenOnly = (seen: string) => {
      setFreshness(prev => ({ ...prev, seen }));
    };
    const delayStale = () => {
      if (!appActive || onlineNow() || staleTimer !== undefined) return;
      offlineSince ??= Date.now();
      staleTimer = setTimeout(() => {
        staleTimer = undefined;
        if (active && appActive && !onlineNow() && shouldMarkLiveStale(offlineSince, Date.now())) toOffline(true);
      }, LIVE_STALE_DELAY_MS);
    };
    const markOnline = (seenOverride?: string) => {
      clearTimeout(staleTimer); staleTimer = undefined; offlineSince = null;
      setFreshness(prev => {
        const seen = seenOverride ?? (prev.kind === "loading" && !prev.seen ? stamp() : prev.seen);
        if (!hasValue.current) {
          if (prev.kind === "loading") return { kind: "loading", online: true, seen, stale: false };
          if (prev.kind === "offline") return { kind: "online", data: null, seen, refreshing: prev.refreshing };
          return seenOverride !== undefined ? { ...prev, seen } : prev;
        }
        return {
          kind: "online",
          data: value.current as T,
          seen,
          refreshing: prev.kind === "loading" ? false : prev.refreshing,
        };
      });
    };
    const updateOnline = (seenOverride?: string) => {
      if (onlineNow()) markOnline(seenOverride);
      else { toOffline(); delayStale(); }
    };
    const resetInactivity = () => {
      clearInactivity();
      if (!active || !appActive || !streamUp || fallbackOnly || getLiveEventsVersion(connection) !== 2) return;
      inactivityTimer = setTimeout(() => {
        inactivityTimer = undefined;
        if (!active || !appActive || !streamUp) return;
        failed();
      }, LIVE_INACTIVITY_TIMEOUT_MS);
    };
    const load = async (manual = false) => {
      if (!active || !appActive) return;
      if (polling) { pollAgain = true; return; }
      polling = true;
      const resumeLoad = resumeCatchup;
      const readRevision = revision;
      if (manual) {
        setFreshness(prev => {
          switch (prev.kind) {
            case "loading": return prev;
            case "online":
            case "offline":
              return prev.refreshing ? prev : { ...prev, refreshing: true };
          }
        });
      }
      try {
        const next = await current.current.load();
        if (active && readRevision === revision) {
          hasValue.current = true;
          value.current = next;
          lastLoadOk = true;
          updateOnline(stamp());
          if (resumeLoad) {
            resumeCatchup = false;
            if (resumeEventSeen) reconnectAfterResume();
          }
        }
      } catch {
        if (active && readRevision === revision && (!streamUp || fallbackOnly)) { lastLoadOk = false; updateOnline(); }
        if (resumeLoad && active && appActive && readRevision === revision) {
          recoverAfterResumeFailure();
        }
      }
      finally {
        polling = false;
        if (active) {
          setFreshness(prev => {
            switch (prev.kind) {
              case "loading":
                return onlineNow()
                  ? { kind: "online", data: null, seen: prev.seen || stamp(), refreshing: false }
                  : { kind: "offline", data: null, seen: prev.seen, stale: prev.stale, refreshing: false };
              case "online":
              case "offline":
                return manual && prev.refreshing ? { ...prev, refreshing: false } : prev;
            }
          });
        }
        if ((pollAgain || shouldRetryEmptyLiveLoad(readRevision !== revision, value.current)) && active && appActive) {
          pollAgain = false; void load();
        }
      }
    };
    const scheduleFallback = () => {
      clearTimeout(fallback);
      if (!canUseLiveFallback(value.current, current.current.continuePolling)) return;
      fallback = setTimeout(() => {
        if (!active || !appActive || (streamUp && !fallbackOnly) || !canUseLiveFallback(value.current, current.current.continuePolling)) return;
        void load().finally(() => { if (active && appActive && (!streamUp || fallbackOnly)) scheduleFallback(); });
      }, current.current.intervalMs);
    };
    const scheduleRetry = () => {
      clearTimeout(retry);
      const delay = jitteredDelay(retryMs);
      retry = setTimeout(() => { retry = undefined; void connect(); }, delay);
      retryMs = Math.min(retryMs * 2, 10000);
    };
    const failed = () => {
      if (!active || !appActive) return;
      streamUp = false; fallbackOnly = false; detach(); updateOnline();
      if (canUseLiveFallback(value.current, current.current.continuePolling)) void load();
      scheduleFallback(); scheduleRetry();
    };
    const readCursors = (): LiveCursorMap => {
      if (current.current.cursors) return current.current.cursors();
      const sessionTopics = current.current.topics.filter(topic => topic.startsWith("session/") && isLiveTopicV2(topic));
      if (sessionTopics.length === 1 && current.current.after) {
        return { [canonicalLiveTopic(sessionTopics[0] as LiveTopicV2)]: current.current.after() };
      }
      return {};
    };
    const connect = async () => {
      if (!active || !appActive || connecting || streamUp) return;
      connecting = true;
      const canonicalTopics = current.current.topics.filter(isLiveTopicV2).map(topic => canonicalLiveTopic(topic));
      const consumerId = `live-${++consumerSeq}`;
      const mux = getMultiplexer(connection);
      try {
        const consumer: MultiplexerConsumer = {
          id: consumerId,
          topics: canonicalTopics,
          cursors: readCursors,
          ...(current.current.after ? { after: () => current.current.after?.() ?? 0 } : {}),
          onEvent(event) {
            if (!active || !appActive) return;
            resetInactivity();
            if (resumeCatchup) { resumeEventSeen = true; markOnline(); return; }
            const next = current.current.select(event.topic, event.data, value.current);
            const refreshOnEvent = typeof current.current.refreshOnEvent === "function"
              ? current.current.refreshOnEvent(event.topic, event.data)
              : current.current.refreshOnEvent;
            if (invalidatesLiveLoad(next, value.current)) revision++;
            const nextSeen = stamp();
            if (next !== undefined) {
              hasValue.current = true;
              value.current = next;
              markOnline(nextSeen);
            } else {
              setSeenOnly(nextSeen);
            }
            if (next === undefined || refreshOnEvent) void load();
          },
          onResync(event) {
            if (!active || !appActive) return;
            resetInactivity();
            current.current.onResync?.(event.topic, event.reason, event.cursor);
            void load();
          },
          onHeartbeat() {
            if (!active || !appActive) return;
            resetInactivity();
          },
          onClose() {
            streamUp = false;
            clearInactivity();
            if (!active) return;
            if (appActive) failed();
            else detach();
          },
          onRestart() {
            revision++;
            resumeCatchup = false; resumeEventSeen = false;
            streamUp = false; clearTimers();
            if (!lastLoadOk) updateOnline();
          },
          onOpen() {
            connecting = false;
            if (!active || !appActive) return;
            streamUp = true; retryMs = 500;
            if (!fallbackOnly) {
              lastLoadOk = false;
              clearTimers();
              markOnline(stamp());
              resetInactivity();
            }
          },
          onFallbackOnly(uncovered) {
            if (!active || !appActive) return;
            const nextFallback = uncovered.length > 0;
            if (nextFallback === fallbackOnly) return;
            fallbackOnly = nextFallback;
            if (fallbackOnly) {
              clearInactivity();
              updateOnline();
              scheduleFallback();
            } else if (streamUp) {
              clearTimeout(fallback); fallback = undefined;
              markOnline(stamp());
              resetInactivity();
            }
          },
        };
        const attached = mux.subscribe(consumer);
        unsubscribe = attached.close;
        restartShared = attached.restart;
        await attached.ready;
        if (!active || unsubscribe !== attached.close) { attached.close(); return; }
      } catch { failed(); }
      finally {
        connecting = false;
        if (active && appActive && !streamUp && !fallbackOnly && !retry) {
          scheduleRetry();
        }
      }
    };
    const reconnectAfterResume = () => {
      resumeCatchup = false; resumeEventSeen = false;
      if (restartShared) void restartShared().catch(() => {});
      else { streamUp = false; detach(); void connect(); }
    };
    const recoverAfterResumeFailure = () => {
      resumeCatchup = false; resumeEventSeen = false;
      streamUp = false; lastLoadOk = false;
      clearTimers();
      toOffline(); delayStale();
      if (restartShared) void restartShared().catch(() => {});
      else { detach(); void connect(); }
    };
    refreshRef.current = () => { void load(true); };
    if (refocused && appActive) {
      resumeStateTimer = setTimeout(() => {
        if (!active || !appActive) return;
        if (!onlineNow()) toOffline(false);
      }, 0);
      offlineSince = Date.now();
      delayStale();
    }
    void load();
    void connect();
    const removeForegroundListener = onForegroundChange(foreground => {
      revision++;
      appActive = foreground;
      if (!foreground) {
        backgroundedAt = Date.now();
        resumeCatchup = false; resumeEventSeen = false;
        clearTimers();
        clearTimeout(staleTimer); staleTimer = undefined;
        clearTimeout(backgroundGrace); backgroundGrace = undefined;
        if (streamUp) backgroundGrace = setTimeout(() => {
          backgroundGrace = undefined;
          if (!active || appActive || !streamUp) return;
          streamUp = false; lastLoadOk = false;
          detach();
        }, APP_BACKGROUND_GRACE_MS);
        return;
      }
      const awayFor = backgroundedAt === null ? 0 : Date.now() - backgroundedAt;
      backgroundedAt = null;
      clearTimeout(backgroundGrace); backgroundGrace = undefined;
      if (streamUp && awayFor < APP_BACKGROUND_GRACE_MS) {
        resumeCatchup = true; resumeEventSeen = false;
        lastLoadOk = false;
        toOffline(false); offlineSince = Date.now(); delayStale();
        void load();
      } else {
        const restart = streamUp && awayFor >= APP_BACKGROUND_GRACE_MS ? restartShared : undefined;
        if (streamUp) {
          streamUp = false; lastLoadOk = false;
          if (!restart) detach();
        }
        lastLoadOk = false;
        toOffline(false);
        offlineSince = Date.now();
        delayStale();
        if (restart) void restart().catch(() => {});
        else { detach(); void connect(); }
      }
    });
    return () => {
      active = false; clearTimers(); clearTimeout(staleTimer); clearTimeout(backgroundGrace); clearTimeout(resumeStateTimer); detach(); removeForegroundListener(); refreshRef.current = () => {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused, connection, topicsKey, options.intervalMs, ...options.deps]);
  const refresh = useCallback(() => refreshRef.current(), []);
  return { ...freshnessView(freshness), refresh };
}
