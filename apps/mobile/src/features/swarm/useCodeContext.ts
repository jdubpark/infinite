import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useIsFocused } from "expo-router";
import type { SwarmModel } from "@infinite/attention/swarm";
import type { Connection } from "../../api/client";
import { inForeground, onForegroundChange } from "../../api/foreground";
import { usePoll } from "../../api/usePoll";
import { readCodeMap, readResources, readSessionContext, readTeamContext } from "./api";
import { contextPlan, teamTouches, type CodeMap, type SessionTouches } from "./areas";
import { createContextFeed, NOT_SHARED, type ContextKind, type Shared } from "./context-feed";
import type { MachineResources } from "./resources";

const MAP_MS = 60_000;
const CONTEXT_MS = 10_000;
const RESOURCES_MS = 5_000;

function useContextFeed<T extends object>(connection: Connection, enabled: boolean, kind: ContextKind, ids: readonly string[], read: (connection: Connection, id: string) => Promise<Shared<T>>) {
  const feed = useMemo(() => createContextFeed<T>(kind, id => read(connection, id)), [connection, kind, read]);
  const focused = useIsFocused();
  useLayoutEffect(() => {
    feed.setWanted(enabled ? ids : []);
  }, [feed, enabled, ids]);
  useLayoutEffect(() => {
    if (!enabled || !focused) return;
    feed.setActive(inForeground());
    const remove = onForegroundChange(feed.setActive);
    return () => {
      feed.setActive(false);
      remove();
    };
  }, [feed, enabled, focused]);
  const poll = usePoll(feed.refresh, kind === "map" ? MAP_MS : CONTEXT_MS, [feed, enabled]);
  const snapshot = useSyncExternalStore(feed.subscribe, feed.snapshot);
  return { ...snapshot, reading: snapshot.pending(ids), failing: snapshot.failed || poll.stale };
}

export function useResources(connection: Connection): MachineResources | typeof NOT_SHARED | undefined {
  const poll = usePoll(() => readResources(connection), RESOURCES_MS, [connection]);
  return poll.online || poll.data === NOT_SHARED ? poll.data ?? undefined : undefined;
}

export type CodeContext = {
  maps: Readonly<Record<string, CodeMap>>;
  touches: Readonly<Record<string, SessionTouches>>;
  reading: boolean;
  failing: boolean;
  unshared: boolean;
};

export function useCodeContext(connection: Connection, model: SwarmModel, enabled: boolean): CodeContext {
  const plan = useMemo(() => contextPlan(model), [model]);
  const maps = useContextFeed(connection, enabled, "map", plan.projects, readCodeMap);
  const teams = useContextFeed(connection, enabled, "team", plan.teams, readTeamContext);
  const sessions = useContextFeed(connection, enabled, "session", plan.sessions, readSessionContext);
  const touches = useMemo(() => ({ ...sessions.values, ...teamTouches(Object.values(teams.values)) }), [sessions.values, teams.values]);
  const wanted = maps.wanted + teams.wanted + sessions.wanted;
  return {
    maps: maps.values, touches,
    reading: enabled && (maps.reading || teams.reading || sessions.reading),
    failing: enabled && (maps.failing || teams.failing || sessions.failing),
    unshared: enabled && wanted > 0 && maps.refused + teams.refused + sessions.refused === wanted,
  };
}
