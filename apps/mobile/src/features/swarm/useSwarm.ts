import { useMemo } from "react";
import { buildSwarm, type SwarmInput, type SwarmMission } from "@infinite/attention/swarm";
import { api, ApiError, listSessions, type Connection, type Me, type SessionRow } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import type { ProductGoal } from "../teams/model";
import { feedNotes, feedState, freshness, missionInput, sharedFeed, shownFeeds, swarmView, type FeedSource } from "./freshness";
import { swarmSessions, type SwarmRoutine, type SwarmTeamRow } from "./model";
import { useLiveFeed } from "./useLiveFeed";

export type SwarmMe = Me & { providerCapabilities?: SwarmInput["providerCapabilities"]; missions?: { enabled: boolean }; capabilities?: { swarmContext?: number } };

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
  const host = useLiveFeed(connection, {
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
  const teams = useLiveFeed<SwarmTeamRow[] | null>(connection, {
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
  const goals = usePoll(async () => ({
    asked: hasGoals,
    list: hasGoals ? (await api<{ goals: ProductGoal[] }>(connection, "/goals")).goals : NO_GOALS,
  }), 5000, [connection, hasGoals]);
  const routines = usePoll(async () => ({ list: await readRoutines(connection) }), 5000, [connection]);

  const sessions = host.data?.sessions, at = host.data?.at ?? 0;
  const teamList = teams.data, missionList = missions.data?.list, capabilities = me?.providerCapabilities;
  const routineList = routines.data ? routines.data.list : undefined;
  const missionsRead = missions.data?.asked === hasMissions, goalsRead = goals.data?.asked === hasGoals;
  const missionsFresh = !hasMissions || (missions.online && missionsRead);
  const missionsSettled = missionsRead || (!missions.loading && !missions.online);
  const loaded = sessions !== undefined && (!hasTeams || teamList !== null) && missionsSettled;
  const { model, unread } = useMemo(() => {
    const shownTeams = loaded ? teamList ?? NO_TEAMS : NO_TEAMS;
    const input = missionInput(missionList ?? NO_MISSIONS, shownTeams, missionsFresh);
    return {
      model: buildSwarm({ sessions: loaded ? swarmSessions(sessions ?? []) : [], teams: shownTeams, missions: input.missions, providerCapabilities: capabilities, role: me?.role, now: at }),
      unread: input.unread,
    };
  }, [loaded, sessions, teamList, missionList, missionsFresh, capabilities, me?.role, at]);

  const agents: FeedSource = { key: "agents", shown: true, online: host.online, stale: host.stale, held: sessions !== undefined };
  const grouping: FeedSource[] = [
    { key: "teams", shown: hasTeams, online: teams.online, stale: teams.stale, held: teamList !== null },
    { key: "missions", shown: hasMissions, online: missions.online && missionsRead, stale: missions.stale, held: missions.data?.asked === true },
  ];
  const fresh = freshness({ key: "agents", state: feedState(agents) }, shownFeeds([
    ...grouping,
    { key: "goals", shown: hasGoals, online: goals.online && goalsRead, stale: goals.stale, held: goals.data?.asked === true },
    sharedFeed("routines", routines, routineList),
  ]));

  return {
    model,
    unread,
    teams: loaded ? teamList ?? NO_TEAMS : NO_TEAMS,
    me,
    at,
    goals: goals.data?.list ?? NO_GOALS,
    routines: routineList,
    loaded,
    view: swarmView([agents, ...grouping]),
    loading: host.loading,
    online: fresh.status === "live",
    stale: fresh.status === "offline",
    reachable: host.connected,
    behind: fresh.behind,
    notes: feedNotes(fresh.behind),
    refreshing: host.refreshing || teams.refreshing || missions.refreshing || goals.refreshing || routines.refreshing,
    seen: host.seen,
    refresh: () => { host.refresh(); teams.refresh(); void missions.refresh(); void goals.refresh(); void routines.refresh(); },
  };
}
