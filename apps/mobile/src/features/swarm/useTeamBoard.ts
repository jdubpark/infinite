import { useMemo, useRef } from "react";
import { buildSwarm, findUnit } from "@infinite/attention/swarm";
import { api, ApiError, listSessions, listTeamEntries, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import type { TeamView } from "../teams/model";
import { emptyPosts, POSTS_PAGE, readPosts, type PostFeed } from "./board-model";
import { feedNotes, feedState, freshness, missionInput, sharedFeed, shownFeeds } from "./freshness";
import { furOrder, swarmSessions, unitMonkeys, type Monkey } from "./model";
import { useLiveFeed } from "./useLiveFeed";
import type { SwarmMe } from "./useSwarm";

const NO_MONKEYS: Monkey[] = [];

export function useTeamBoard(connection: Connection, id: string) {
  const team = useLiveFeed<TeamView>(connection, {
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
  const watermarkRef = useRef<string | number | undefined>(undefined);
  const visibilityGenRef = useRef<number | undefined>(undefined);
  const posts = useLiveFeed<{ entries: PostFeed["entries"] | null }>(connection, {
    topics: ["teams", `blackboard/${id}`],
    intervalMs: 5000,
    deps: [id],
    cursors: () => {
      if (feed.current.key !== id) return {};
      return watermarkRef.current === undefined ? {} : { [`blackboard/${id}`]: watermarkRef.current };
    },
    load: async () => {
      if (feed.current.key !== id) {
        feed.current = emptyPosts(id);
        watermarkRef.current = undefined;
        visibilityGenRef.current = undefined;
      }
      const force = sweep.current;
      sweep.current = false;
      try {
        feed.current = await readPosts(feed.current, since => listTeamEntries(connection, id, { since, limit: POSTS_PAGE }), Date.now(), force);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return { entries: null };
        throw error;
      }
      return { entries: feed.current.entries };
    },
    select: (topic, payload, previous) => {
      if (topic === `blackboard/${id}`) {
        const mark = payload as { journalEpoch?: string; headChangeSeq?: number; visibilityGeneration?: number; deleted?: boolean } | null;
        if (mark && typeof mark.headChangeSeq === "number") {
          const nextVis = typeof mark.visibilityGeneration === "number" ? mark.visibilityGeneration : undefined;
          const prevVis = visibilityGenRef.current;
          const visChanged = prevVis !== undefined && nextVis !== undefined && nextVis !== prevVis;
          if (nextVis !== undefined) visibilityGenRef.current = nextVis;
          watermarkRef.current = typeof mark.journalEpoch === "string"
            ? `je1.${mark.journalEpoch}.${mark.headChangeSeq}${nextVis === undefined ? "" : `.${nextVis}`}`
            : mark.headChangeSeq;
          if (mark.deleted || visChanged) {
            sweep.current = true;
            return undefined;
          }
          if (mark.headChangeSeq <= feed.current.cursor && previous !== null) {
            return previous;
          }
        }
        return undefined;
      }
      return previous ?? undefined;
    },
    onResync: topic => {
      if (topic === `blackboard/${id}`) {
        watermarkRef.current = undefined;
        visibilityGenRef.current = undefined;
        sweep.current = true;
      }
    },
  });

  const record = team.data, sessions = host.data?.sessions, at = host.data?.at ?? 0, capabilities = host.data?.me.providerCapabilities;
  const view = useMemo(() => {
    if (!record || !sessions) return undefined;
    const model = buildSwarm({ sessions: swarmSessions(sessions), teams: [record], missions: missionInput([], [record], false).missions, providerCapabilities: capabilities, now: at });
    const unit = findUnit(model, record.id), order = furOrder([record]);
    return { unit, order, monkeys: unit ? unitMonkeys(unit, order, at) : NO_MONKEYS };
  }, [record, sessions, capabilities, at]);
  const entries = posts.data ? posts.data.entries : undefined;
  const fresh = freshness(
    { key: "team", state: feedState({ online: team.online, stale: team.stale, held: Boolean(record) }) },
    shownFeeds([
      { key: "agents", shown: true, online: host.online, stale: host.stale, held: sessions !== undefined },
      sharedFeed("posts", posts, entries),
    ]),
  );

  return {
    team: record,
    unit: view?.unit,
    order: view?.order,
    monkeys: view?.monkeys ?? NO_MONKEYS,
    entries,
    me: host.data?.me,
    loaded: Boolean(record && sessions),
    loading: team.loading,
    online: fresh.status === "live",
    stale: fresh.status === "offline",
    behind: fresh.behind,
    notes: feedNotes(fresh.behind),
    refreshing: team.refreshing || host.refreshing || posts.refreshing,
    seen: team.seen,
    refresh: () => { sweep.current = true; team.refresh(); void host.refresh(); void posts.refresh(); },
  };
}
