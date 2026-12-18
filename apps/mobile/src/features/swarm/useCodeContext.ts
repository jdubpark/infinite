import { useMemo, useRef } from "react";
import type { SwarmModel } from "@infinite/attention/swarm";
import { connectionKey, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { NOT_SHARED, readCodeMap, readResources, readSessionContext, readTeamContext, type Shared } from "./api";
import { contextPlan, nextBatch, teamTouches, type CodeMap, type SessionTouches, type TeamTouches } from "./areas";
import type { MachineResources } from "./resources";

const MAP_MS = 60_000;
const CONTEXT_MS = 10_000;
const RESOURCES_MS = 5_000;
const TEAM_BATCH = 4;
const SESSION_BATCH = 3;
const NO_MAPS: Record<string, CodeMap> = {};
const NO_TOUCHES: Record<string, SessionTouches> = {};
const unshared = new Set<string>();

type Round<T> = { values: Record<string, T>; failed: boolean; refused: number; asked: number };

async function readRound<T>(machine: string, ids: readonly string[], kind: string, read: (id: string) => Promise<Shared<T>>, previous: Record<string, T>, wanted: readonly string[]): Promise<Round<T>> {
  const values: Record<string, T> = {};
  for (const id of wanted) if (previous[id] !== undefined) values[id] = previous[id];
  let failed = false, refused = 0;
  await Promise.all(ids.map(async id => {
    const key = `${machine}/${kind}/${id}`;
    if (unshared.has(key)) { refused++; return; }
    try {
      const value = await read(id);
      if (value === NOT_SHARED) { unshared.add(key); refused++; delete values[id]; return; }
      values[id] = value;
    } catch {
      failed = true;
    }
  }));
  return { values, failed, refused, asked: ids.length };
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
  const machine = connectionKey(connection);
  const plan = useMemo(() => contextPlan(model), [model]);
  const projectKey = enabled ? plan.projects.join("\n") : "";
  const teamKey = enabled ? plan.teams.join("\n") : "";
  const sessionKey = enabled ? plan.sessions.join("\n") : "";
  const maps = useRef<Record<string, CodeMap>>({});
  const teams = useRef<Record<string, TeamTouches>>({});
  const sessions = useRef<Record<string, SessionTouches>>({});
  const offsets = useRef({ teams: 0, sessions: 0 });

  const mapPoll = usePoll(async () => {
    const ids = projectKey ? projectKey.split("\n") : [];
    const round = await readRound(machine, ids, "map", id => readCodeMap(connection, id), maps.current, ids);
    maps.current = round.values;
    return round;
  }, MAP_MS, [connection, machine, projectKey]);

  const contextPoll = usePoll(async () => {
    const teamIds = teamKey ? teamKey.split("\n") : [], sessionIds = sessionKey ? sessionKey.split("\n") : [];
    const teamBatch = nextBatch(teamIds, offsets.current.teams, TEAM_BATCH), sessionBatch = nextBatch(sessionIds, offsets.current.sessions, SESSION_BATCH);
    offsets.current = { teams: teamBatch.offset, sessions: sessionBatch.offset };
    const [teamRound, sessionRound] = await Promise.all([
      readRound(machine, teamBatch.batch, "team", id => readTeamContext(connection, id), teams.current, teamIds),
      readRound(machine, sessionBatch.batch, "session", id => readSessionContext(connection, id), sessions.current, sessionIds),
    ]);
    teams.current = teamRound.values;
    sessions.current = sessionRound.values;
    return {
      touches: { ...sessionRound.values, ...teamTouches(Object.values(teamRound.values)) },
      failed: teamRound.failed || sessionRound.failed, refused: teamRound.refused + sessionRound.refused, asked: teamRound.asked + sessionRound.asked,
    };
  }, CONTEXT_MS, [connection, machine, teamKey, sessionKey]);

  const mapRound = mapPoll.data, contextRound = contextPoll.data;
  if (!enabled) return { maps: NO_MAPS, touches: NO_TOUCHES, reading: false, failing: false, unshared: false };
  const asked = (mapRound?.asked ?? 0) + (contextRound?.asked ?? 0), refused = (mapRound?.refused ?? 0) + (contextRound?.refused ?? 0);
  return {
    maps: mapRound?.values ?? NO_MAPS,
    touches: contextRound?.touches ?? NO_TOUCHES,
    reading: mapPoll.loading || contextPoll.loading,
    failing: Boolean(mapRound?.failed || contextRound?.failed) || mapPoll.stale || contextPoll.stale,
    unshared: asked > 0 && refused === asked,
  };
}
