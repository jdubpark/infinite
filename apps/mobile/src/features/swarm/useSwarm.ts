import { useMemo } from "react";
import { buildSwarm, type SwarmInput, type SwarmMission } from "@infinite/attention/swarm";
import { api, ApiError, listSessions, type Connection, type Me, type SessionRow } from "../../api/client";
import { useLive } from "../../api/useLive";
import { usePoll } from "../../api/usePoll";
import type { ProductGoal } from "../teams/model";
import { swarmSessions, type SwarmRoutine, type SwarmTeamRow } from "./model";

export type SwarmMe = Me & { providerCapabilities?: SwarmInput["providerCapabilities"]; missions?: { enabled: boolean } };

const NO_GOALS: ProductGoal[] = [];
const NO_MISSIONS: SwarmMission[] = [];
const NO_TEAMS: SwarmTeamRow[] = [];

async function readRoutines(connection: Connection): Promise<SwarmRoutine[] | null> {
  try {
    return (await api<{ routines: SwarmRoutine[] }>(connection, "/routines")).routines;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
}

export function useSwarm(connection: Connection) {
  const host = useLive(connection, {
    topics: ["sessions"],
    intervalMs: 2500,
    deps: [],
    load: async () => {
      const [sessions, me] = await Promise.all([listSessions(connection), api<SwarmMe>(connection, "/me")]);
      return { sessions, me, at: Date.now() };
    },
    select: (topic, payload, previous) => {
      if (topic !== "sessions" || !previous) return;
      return { ...previous, sessions: (payload as { sessions: SessionRow[] }).sessions, at: Date.now() };
    },
  });
  const me = host.data?.me;
  const hasTeams = Boolean(me?.teams), hasGoals = Boolean(me?.goals), hasMissions = Boolean(me?.missions?.enabled);
  const teams = useLive<SwarmTeamRow[] | null>(connection, {
    topics: ["teams"],
    intervalMs: 4000,
    deps: [hasTeams],
    load: () => hasTeams ? api<{ teams: SwarmTeamRow[] }>(connection, "/teams?view=list").then(value => value.teams) : Promise.resolve(null),
    select: (topic, payload) => topic === "teams" && Array.isArray((payload as { teams?: unknown }).teams) ? (payload as { teams: SwarmTeamRow[] }).teams : undefined,
  });
  const missions = usePoll(async () => ({
    asked: hasMissions,
    list: hasMissions ? (await api<{ missions: SwarmMission[] }>(connection, "/missions")).missions : NO_MISSIONS,
  }), 5000, [connection, hasMissions]);
  const standing = usePoll(async () => {
    const [goals, routines] = await Promise.all([
      hasGoals ? api<{ goals: ProductGoal[] }>(connection, "/goals").then(value => value.goals) : NO_GOALS,
      readRoutines(connection),
    ]);
    return { goals, routines };
  }, 5000, [connection, hasGoals]);

  const sessions = host.data?.sessions, at = host.data?.at ?? 0;
  const teamList = teams.data, missionList = missions.data?.list, capabilities = me?.providerCapabilities;
  const missionsSettled = missions.data?.asked === hasMissions || (!missions.loading && !missions.online);
  const loaded = sessions !== undefined && (!hasTeams || teamList !== null) && missionsSettled;
  const model = useMemo(() => buildSwarm({
    sessions: loaded ? swarmSessions(sessions ?? []) : [], teams: loaded ? teamList ?? [] : [], missions: missionList ?? [], providerCapabilities: capabilities, now: at,
  }), [loaded, sessions, teamList, missionList, capabilities, at]);

  return {
    model,
    teams: loaded ? teamList ?? NO_TEAMS : NO_TEAMS,
    me,
    at,
    goals: standing.data?.goals ?? NO_GOALS,
    routines: standing.data?.routines,
    loaded,
    loading: host.loading,
    online: host.online && (!hasTeams || teams.online),
    stale: host.stale || (hasTeams && teams.stale),
    refreshing: host.refreshing || teams.refreshing || missions.refreshing || standing.refreshing,
    seen: host.seen,
    refresh: () => { host.refresh(); teams.refresh(); void missions.refresh(); void standing.refresh(); },
  };
}
