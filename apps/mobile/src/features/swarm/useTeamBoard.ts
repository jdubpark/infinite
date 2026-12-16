import { useMemo, useRef } from "react";
import { buildSwarm, findUnit } from "@infinite/attention/swarm";
import { api, ApiError, listSessions, listTeamEntries, type Connection } from "../../api/client";
import { useLive } from "../../api/useLive";
import { usePoll } from "../../api/usePoll";
import type { TeamView } from "../teams/model";
import { emptyPosts, POSTS_PAGE, readPosts, type PostFeed } from "./board-model";
import { furOrder, swarmSessions, unitMonkeys, type Monkey } from "./model";
import type { SwarmMe } from "./useSwarm";

const NO_MONKEYS: Monkey[] = [];

export function useTeamBoard(connection: Connection, id: string) {
  const team = useLive<TeamView>(connection, {
    topics: ["teams"], intervalMs: 2000, deps: [id],
    load: () => api<TeamView>(connection, `/teams/${id}`),
    select: (topic, payload) => topic === "teams" ? (payload as { teams: TeamView[] }).teams.find(item => item.id === id) : undefined,
  });
  const host = usePoll(async () => {
    const [sessions, me] = await Promise.all([listSessions(connection), api<SwarmMe>(connection, "/me")]);
    return { sessions, me, at: Date.now() };
  }, 4000, [connection]);
  const feed = useRef<PostFeed>(emptyPosts(id));
  const sweep = useRef(false);
  const posts = usePoll(async () => {
    const force = sweep.current;
    sweep.current = false;
    try {
      feed.current = await readPosts(feed.current, since => listTeamEntries(connection, id, { since, limit: POSTS_PAGE }), Date.now(), force);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
    return feed.current.entries;
  }, 5000, [connection, id]);

  const record = team.data, sessions = host.data?.sessions, at = host.data?.at ?? 0, capabilities = host.data?.me.providerCapabilities;
  const view = useMemo(() => {
    if (!record || !sessions) return undefined;
    const model = buildSwarm({ sessions: swarmSessions(sessions), teams: [record], missions: [], providerCapabilities: capabilities, now: at });
    const unit = findUnit(model, record.id), order = furOrder([record]);
    return { unit, order, monkeys: unit ? unitMonkeys(unit, order, at) : NO_MONKEYS };
  }, [record, sessions, capabilities, at]);

  return {
    team: record,
    unit: view?.unit,
    order: view?.order,
    monkeys: view?.monkeys ?? NO_MONKEYS,
    entries: posts.data,
    me: host.data?.me,
    loaded: Boolean(record && sessions),
    loading: team.loading,
    online: team.online,
    stale: team.stale,
    refreshing: team.refreshing || host.refreshing || posts.refreshing,
    seen: team.seen,
    refresh: () => { sweep.current = true; team.refresh(); void host.refresh(); void posts.refresh(); },
  };
}
