import { useMemo, useRef, useState } from "react";
import { ApiError, useApi, type Api } from "../api";
import { useLiveRefresh } from "../live-refresh";
import { useMachineId } from "../machines";
import { contextRequests, nextBatch, SESSION_BATCH } from "./graph-model";
import type { SwarmModel } from "@infinite/attention/swarm";
import type { CodeMap, SessionTouches, TeamTouches } from "./types";

const MAP_INTERVAL = 60_000;
const CONTEXT_INTERVAL = 5_000;

const EMPTY_MAPS: Record<string, CodeMap | undefined> = {};
const EMPTY_TOUCHES: Record<string, SessionTouches | undefined> = {};

const unavailablePaths = new Set<string>();

type Request = { key: string; path: string };

async function fetchEach<T>(api: Api, machineId: string, requests: Request[]): Promise<{ results: Map<string, T>; settled: Map<string, boolean> }> {
  const results = new Map<string, T>();
  const settled = new Map<string, boolean>();
  await Promise.all(requests.map(async ({ key, path }) => {
    const cacheKey = `${machineId}:${path}`;
    if (unavailablePaths.has(cacheKey)) return;
    try { results.set(key, await api<T>(path)); settled.set(path, true); }
    catch (error) {
      if (error instanceof ApiError && error.status === 404) { unavailablePaths.add(cacheKey); settled.set(path, true); }
      else settled.set(path, false);
    }
  }));
  return { results, settled };
}

function mark(failed: ReadonlySet<string>, settled: Map<string, boolean>): ReadonlySet<string> {
  const next = new Set(failed);
  for (const [path, ok] of settled) { if (ok) next.delete(path); else next.add(path); }
  return next.size === failed.size && [...next].every(path => failed.has(path)) ? failed : next;
}

function settle<T>(wanted: string[], fresh: Map<string, T>, previous: Record<string, T>): Record<string, T> {
  const next: Record<string, T> = {};
  for (const key of wanted) {
    const value = fresh.get(key) ?? previous[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}

export function useSwarmContext(model: SwarmModel, enabled: boolean): {
  maps: Record<string, CodeMap | undefined>;
  touches: Record<string, SessionTouches | undefined>;
  failing: boolean;
} {
  const api = useApi();
  const machineId = useMachineId();
  const plan = contextRequests(model);
  const [maps, setMaps] = useState<Record<string, CodeMap>>({});
  const [teamTouches, setTeamTouches] = useState<Record<string, TeamTouches>>({});
  const [sessionTouches, setSessionTouches] = useState<Record<string, SessionTouches>>({});
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const sessionOffset = useRef(0);
  const mapPath = (id: string) => `/projects/${encodeURIComponent(id)}/graph/map`;
  const teamPath = (id: string) => `/teams/${encodeURIComponent(id)}/context`;
  const sessionPath = (id: string) => `/sessions/${encodeURIComponent(id)}/context`;

  const projectKey = enabled && plan.projects.length ? `projects:${plan.projects.join(",")}` : undefined;
  const teamKey = enabled && plan.teams.length ? `teams:${plan.teams.join(",")}` : undefined;
  const sessionKey = enabled && plan.sessions.length ? `sessions:${plan.sessions.join(",")}` : undefined;

  useLiveRefresh(async current => {
    const { results, settled } = await fetchEach<CodeMap>(api, machineId, plan.projects.map(id => ({ key: id, path: mapPath(id) })));
    if (!current()) return;
    setMaps(previous => settle(plan.projects, results, previous));
    setFailed(previous => mark(previous, settled));
  }, MAP_INTERVAL, projectKey);

  useLiveRefresh(async current => {
    const { results, settled } = await fetchEach<TeamTouches>(api, machineId, plan.teams.map(id => ({ key: id, path: teamPath(id) })));
    if (!current()) return;
    setTeamTouches(previous => settle(plan.teams, results, previous));
    setFailed(previous => mark(previous, settled));
  }, CONTEXT_INTERVAL, teamKey);

  useLiveRefresh(async current => {
    const { batch, offset } = nextBatch(plan.sessions, sessionOffset.current, SESSION_BATCH);
    sessionOffset.current = offset;
    const { results, settled } = await fetchEach<SessionTouches>(api, machineId, batch.map(id => ({ key: id, path: sessionPath(id) })));
    if (!current()) return;
    setSessionTouches(previous => settle(plan.sessions, results, previous));
    setFailed(previous => mark(previous, settled));
  }, CONTEXT_INTERVAL, sessionKey);

  const touches = useMemo(() => {
    const all: Record<string, SessionTouches | undefined> = { ...sessionTouches };
    for (const team of Object.values(teamTouches)) for (const member of team.members) all[member.sessionId] = member;
    return all;
  }, [teamTouches, sessionTouches]);

  if (!enabled) return { maps: EMPTY_MAPS, touches: EMPTY_TOUCHES, failing: false };
  const wanted = [...plan.projects.map(mapPath), ...plan.teams.map(teamPath), ...plan.sessions.map(sessionPath)];
  return { maps, touches, failing: wanted.some(path => failed.has(path)) };
}
