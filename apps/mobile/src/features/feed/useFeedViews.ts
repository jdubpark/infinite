import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FeedCreatePostRequest,
  FeedEngageKind,
  FeedEngineState,
  FeedNotification,
  FeedPostView,
  FeedProfile,
  FeedProfileActionKind,
  FeedProfileResponse,
  FeedSearchResponse,
  FeedThreadResponse,
} from "@infinite/attention/feed";
import { ApiError, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import {
  answerFeedDecision,
  createFeedPost,
  engageFeedPost,
  getFeedNotifications,
  getFeedPost,
  getFeedProfile,
  getFeedProfiles,
  getFeedStatus,
  isFeedUnsupported,
  markFeedNotificationsRead,
  searchFeed,
} from "./api";
import {
  buildHandleIndex,
  collectProfilesFromPosts,
  formatFeedError,
  isStaleFeedAction,
  isUncertainError,
  patchPostProfile,
} from "./parts";
import {
  NOTIF_POLL_MS,
  PROFILE_POLL_MS,
  THREAD_POLL_MS,
  dedupePosts,
  isMeFeedUnsupported,
  useFeedMe,
  useFeedRequestIds,
} from "./useFeedShared";
import { composeRequestKey, decisionRequestKey } from "./requestIds";

type ThreadPollResult =
  | { kind: "ok"; data: FeedThreadResponse; at: number }
  | { kind: "unsupported"; at: number }
  | { kind: "not-found"; at: number };

export function useFeedThread(connection: Connection, postId: string) {
  const mePoll = useFeedMe(connection);
  const requests = useFeedRequestIds(connection);
  const [postPatches, setPostPatches] = useState<Record<string, { post: FeedPostView; at: number }>>({});
  const [profilePatches, setProfilePatches] = useState<Record<string, { profile: FeedProfile; at: number }>>({});
  const [extraReplies, setExtraReplies] = useState<FeedPostView[]>([]);
  const [error, setError] = useState("");
  const [directoryProfiles, setDirectoryProfiles] = useState<FeedProfile[]>([]);

  const meUnsupported = isMeFeedUnsupported(mePoll.data);

  const poll = usePoll<ThreadPollResult>(
    async () => {
      if (meUnsupported) return { kind: "unsupported", at: Date.now() };
      try {
        const data = await getFeedPost(connection, postId);
        return { kind: "ok", data, at: Date.now() };
      } catch (err) {
        if (isFeedUnsupported(err)) {
          if (err instanceof ApiError && err.status === 403) {
            return { kind: "unsupported", at: Date.now() };
          }
          try {
            await getFeedStatus(connection);
            return { kind: "not-found", at: Date.now() };
          } catch (statusErr) {
            if (isFeedUnsupported(statusErr)) return { kind: "unsupported", at: Date.now() };
            return { kind: "not-found", at: Date.now() };
          }
        }
        throw err;
      }
    },
    meUnsupported ? 3_600_000 : THREAD_POLL_MS,
    [connection, meUnsupported, postId],
  );

  useEffect(() => {
    if (meUnsupported) return;
    let active = true;
    getFeedProfiles(connection)
      .then((res) => {
        if (active) setDirectoryProfiles([res.owner, ...res.topAgents, ...res.swarmAgents]);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [connection, meUnsupported]);

  const pollData = poll.data?.kind === "ok" ? poll.data.data : null;
  const pollAt = poll.data?.at ?? 0;

  const hydrate = useCallback(
    (post: FeedPostView): FeedPostView => {
      const postPatch = postPatches[post.id];
      let current = postPatch && postPatch.at >= pollAt ? postPatch.post : post;
      for (const patch of Object.values(profilePatches)) {
        if (patch.at >= pollAt) current = patchPostProfile(current, patch.profile);
      }
      return current;
    },
    [pollAt, postPatches, profilePatches],
  );

  const focal = pollData ? hydrate(pollData.focal) : null;
  const ancestors = useMemo(() => (pollData ? pollData.ancestors.map(hydrate) : []), [hydrate, pollData]);
  const replies = useMemo(() => {
    const base = pollData ? pollData.replies.map(hydrate) : [];
    return dedupePosts([...base, ...extraReplies.map(hydrate)]);
  }, [extraReplies, hydrate, pollData]);

  const knownProfiles = useMemo(() => {
    const all = focal ? [focal, ...ancestors, ...replies] : [...ancestors, ...replies];
    return collectProfilesFromPosts(all, directoryProfiles);
  }, [ancestors, directoryProfiles, focal, replies]);

  const profileByHandle = useMemo(() => buildHandleIndex(knownProfiles), [knownProfiles]);

  const engage = useCallback(
    async (targetId: string, kind: FeedEngageKind, active?: boolean) => {
      const key = `engage:${targetId}:${kind}:${active === undefined ? "auto" : active ? "1" : "0"}`;
      const requestId = requests.acquire(key);
      try {
        const res = await engageFeedPost(connection, targetId, { requestId, kind, active });
        requests.release(key, requestId);
        setPostPatches((prev) => ({ ...prev, [res.post.id]: { post: res.post, at: Date.now() } }));
        setError("");
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        setError(formatFeedError(err, "Could not update engagement."));
        throw err;
      }
    },
    [connection, requests],
  );

  const answerDecision = useCallback(
    async (targetId: string, input: { optionId?: string; text?: string; revision?: number }) => {
      const key = decisionRequestKey(targetId, input);
      const requestId = requests.acquire(key);
      try {
        const res = await answerFeedDecision(connection, targetId, { requestId, ...input });
        requests.release(key, requestId);
        setPostPatches((prev) => ({ ...prev, [res.post.id]: { post: res.post, at: Date.now() } }));
        setError("");
        void poll.refresh();
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) void poll.refresh();
        setError(formatFeedError(err, "Could not record decision answer."));
        throw err;
      }
    },
    [connection, poll, requests],
  );

  const createPost = useCallback(
    async (input: Omit<FeedCreatePostRequest, "requestId">) => {
      const mode = input.dispatchMode ?? "broadcast";
      const key = composeRequestKey(input);
      const requestId = requests.acquire(key);
      try {
        const res = await createFeedPost(connection, {
          requestId,
          ...input,
          dispatchMode: mode,
        });
        requests.release(key, requestId);
        if (input.replyToId) {
          setExtraReplies((prev) => dedupePosts([...prev, res.post]));
        }
        setError("");
        void poll.refresh();
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) void poll.refresh();
        setError(formatFeedError(err, "Could not publish post."));
        throw err;
      }
    },
    [connection, poll, requests],
  );

  const profileAction = useCallback(
    async (target: FeedProfile, action: FeedProfileActionKind) => {
      try {
        const res = await requests.updateProfile(target, action);
        setProfilePatches((prev) => ({ ...prev, [res.profile.id]: { profile: res.profile, at: Date.now() } }));
        setError("");
        return res;
      } catch (err) {
        if (isStaleFeedAction(err)) void poll.refresh();
        setError(formatFeedError(err, "Could not update agent state."));
        throw err;
      }
    },
    [poll, requests],
  );

  return {
    focal,
    ancestors,
    replies,
    engine: pollData?.engine ?? null,
    loading: poll.loading && !meUnsupported,
    refreshing: poll.refreshing,
    online: poll.online,
    stale: poll.stale,
    unsupported: meUnsupported || poll.data?.kind === "unsupported",
    notFound: !meUnsupported && poll.data?.kind === "not-found",
    error,
    clearError: () => setError(""),
    me: mePoll.data,
    role: mePoll.data?.role,
    projects: mePoll.data?.projects ?? [],
    knownProfiles,
    profileByHandle,
    refresh: poll.refresh,
    engage,
    answerDecision,
    createPost,
    profileAction,
  };
}

type ProfilePollResult =
  | { kind: "ok"; data: FeedProfileResponse; at: number }
  | { kind: "unsupported"; at: number }
  | { kind: "not-found"; at: number };

export function useFeedProfile(connection: Connection, profileId: string) {
  const mePoll = useFeedMe(connection);
  const requests = useFeedRequestIds(connection);
  const [profilePatch, setProfilePatch] = useState<{ profile: FeedProfile; at: number } | null>(null);
  const [postPatches, setPostPatches] = useState<Record<string, { post: FeedPostView; at: number }>>({});
  const [error, setError] = useState("");

  const meUnsupported = isMeFeedUnsupported(mePoll.data);

  const poll = usePoll<ProfilePollResult>(
    async () => {
      if (meUnsupported) return { kind: "unsupported", at: Date.now() };
      try {
        const data = await getFeedProfile(connection, profileId);
        return { kind: "ok", data, at: Date.now() };
      } catch (err) {
        if (isFeedUnsupported(err)) {
          if (err instanceof ApiError && err.status === 403) {
            return { kind: "unsupported", at: Date.now() };
          }
          try {
            await getFeedStatus(connection);
            return { kind: "not-found", at: Date.now() };
          } catch (statusErr) {
            if (isFeedUnsupported(statusErr)) return { kind: "unsupported", at: Date.now() };
            return { kind: "not-found", at: Date.now() };
          }
        }
        throw err;
      }
    },
    meUnsupported ? 3_600_000 : PROFILE_POLL_MS,
    [connection, meUnsupported, profileId],
  );

  const pollData = poll.data?.kind === "ok" ? poll.data.data : null;
  const pollAt = poll.data?.at ?? 0;

  const profile = useMemo(() => {
    if (!pollData) return null;
    if (profilePatch && profilePatch.at >= pollAt && profilePatch.profile.id === pollData.profile.id) {
      return profilePatch.profile;
    }
    return pollData.profile;
  }, [pollAt, pollData, profilePatch]);

  const hydrateList = useCallback(
    (items: FeedPostView[]): FeedPostView[] =>
      items.map((post) => {
        const postPatch = postPatches[post.id];
        let next = postPatch && postPatch.at >= pollAt ? postPatch.post : post;
        if (profilePatch && profilePatch.at >= pollAt) next = patchPostProfile(next, profilePatch.profile);
        return next;
      }),
    [pollAt, postPatches, profilePatch],
  );

  const posts = useMemo(() => (pollData ? hydrateList(pollData.posts) : []), [hydrateList, pollData]);
  const replies = useMemo(() => (pollData ? hydrateList(pollData.replies) : []), [hydrateList, pollData]);
  const likes = useMemo(() => (pollData ? hydrateList(pollData.likes) : []), [hydrateList, pollData]);

  const profileByHandle = useMemo(() => {
    const seed = [
      ...(profile ? [profile] : []),
      ...(pollData?.followers ?? []),
      ...(pollData?.following ?? []),
    ];
    return buildHandleIndex(collectProfilesFromPosts([...posts, ...replies, ...likes], seed));
  }, [likes, pollData?.followers, pollData?.following, posts, profile, replies]);

  const profileAction = useCallback(
    async (target: FeedProfile, action: FeedProfileActionKind) => {
      try {
        const res = await requests.updateProfile(target, action);
        if (target.id === profileId) setProfilePatch({ profile: res.profile, at: Date.now() });
        setError("");
        void poll.refresh();
        return res;
      } catch (err) {
        if (isStaleFeedAction(err)) void poll.refresh();
        setError(formatFeedError(err, "Could not update profile."));
        throw err;
      }
    },
    [poll, profileId, requests],
  );

  const engage = useCallback(
    async (postId: string, kind: FeedEngageKind, active?: boolean) => {
      const key = `engage:${postId}:${kind}:${active === undefined ? "auto" : active ? "1" : "0"}`;
      const requestId = requests.acquire(key);
      try {
        const res = await engageFeedPost(connection, postId, { requestId, kind, active });
        requests.release(key, requestId);
        setPostPatches((prev) => ({ ...prev, [res.post.id]: { post: res.post, at: Date.now() } }));
        setError("");
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        setError(formatFeedError(err, "Could not update engagement."));
        throw err;
      }
    },
    [connection, requests],
  );

  const answerDecision = useCallback(
    async (postId: string, input: { optionId?: string; text?: string; revision?: number }) => {
      const key = decisionRequestKey(postId, input);
      const requestId = requests.acquire(key);
      try {
        const res = await answerFeedDecision(connection, postId, { requestId, ...input });
        requests.release(key, requestId);
        setPostPatches((prev) => ({ ...prev, [res.post.id]: { post: res.post, at: Date.now() } }));
        setError("");
        void poll.refresh();
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) void poll.refresh();
        setError(formatFeedError(err, "Could not record decision answer."));
        throw err;
      }
    },
    [connection, poll, requests],
  );

  return {
    profile,
    followers: pollData?.followers ?? [],
    following: pollData?.following ?? [],
    posts,
    replies,
    likes,
    engine: pollData?.engine ?? null,
    loading: poll.loading && !meUnsupported,
    refreshing: poll.refreshing,
    online: poll.online,
    stale: poll.stale,
    unsupported: meUnsupported || poll.data?.kind === "unsupported",
    notFound: !meUnsupported && poll.data?.kind === "not-found",
    error,
    clearError: () => setError(""),
    me: mePoll.data,
    role: mePoll.data?.role,
    profileByHandle,
    refresh: poll.refresh,
    profileAction,
    engage,
    answerDecision,
  };
}

type NotificationsPollResult =
  | { kind: "ok"; items: FeedNotification[]; unreadCount: number; latestSeq: number; engine: FeedEngineState }
  | { kind: "unsupported" };

export function useFeedNotifications(connection: Connection) {
  const mePoll = useFeedMe(connection);
  const requests = useFeedRequestIds(connection);
  const acknowledgedSeqRef = useRef(0);
  const inFlightSeqRef = useRef<number | null>(null);
  const refusedSeqRef = useRef(0);
  const [markedReadSeq, setMarkedReadSeq] = useState(0);

  const meUnsupported = isMeFeedUnsupported(mePoll.data);

  const poll = usePoll<NotificationsPollResult>(
    async () => {
      if (meUnsupported) return { kind: "unsupported" };
      try {
        const res = await getFeedNotifications(connection, 80);
        return { kind: "ok", ...res };
      } catch (err) {
        if (isFeedUnsupported(err)) return { kind: "unsupported" };
        throw err;
      }
    },
    meUnsupported ? 3_600_000 : NOTIF_POLL_MS,
    [connection, meUnsupported],
  );

  const data = poll.data?.kind === "ok" ? poll.data : null;
  const role = mePoll.data?.role;

  useEffect(() => {
    if (meUnsupported || !data || !role || role === "viewer") return;
    if (data.unreadCount <= 0) return;
    const targetSeq = data.latestSeq;
    if (targetSeq <= acknowledgedSeqRef.current) return;
    if (inFlightSeqRef.current !== null) return;
    if (targetSeq === refusedSeqRef.current) return;
    inFlightSeqRef.current = targetSeq;
    const key = `read:${targetSeq}`;
    const requestId = requests.acquire(key);
    markFeedNotificationsRead(connection, { requestId, upToSeq: targetSeq })
      .then(() => {
        requests.release(key, requestId);
        acknowledgedSeqRef.current = Math.max(acknowledgedSeqRef.current, targetSeq);
        setMarkedReadSeq((prev) => Math.max(prev, targetSeq));
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429 && !isUncertainError(err)) {
          requests.release(key, requestId);
          refusedSeqRef.current = targetSeq;
        }
      })
      .finally(() => {
        inFlightSeqRef.current = null;
      });
  }, [connection, data, meUnsupported, requests, role]);

  const items = useMemo(
    () => (data ? data.items.map((item) => (item.seq <= markedReadSeq ? { ...item, read: true } : item)) : []),
    [data, markedReadSeq],
  );

  return {
    items,
    unreadCount: data ? (data.latestSeq <= markedReadSeq ? 0 : data.unreadCount) : 0,
    engine: data?.engine ?? null,
    loading: poll.loading && !meUnsupported,
    refreshing: poll.refreshing,
    online: poll.online,
    stale: poll.stale,
    unsupported: meUnsupported || poll.data?.kind === "unsupported",
    role,
    refresh: poll.refresh,
  };
}

export function useFeedSearch(connection: Connection, query: string) {
  const mePoll = useFeedMe(connection);
  const requests = useFeedRequestIds(connection);
  const trimmedQuery = query.trim();
  const [debouncedQuery, setDebouncedQuery] = useState(trimmedQuery);
  const [settledRequest, setSettledRequest] = useState<{ query: string; revision: number } | null>(null);
  const [result, setResult] = useState<FeedSearchResponse | null>(null);
  const [online, setOnline] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const requestSeqRef = useRef(0);

  const meUnsupported = isMeFeedUnsupported(mePoll.data);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(trimmedQuery), 220);
    return () => clearTimeout(timer);
  }, [trimmedQuery]);

  useEffect(() => {
    if (meUnsupported) return;
    const seq = ++requestSeqRef.current;
    let active = true;
    searchFeed(connection, debouncedQuery)
      .then((res) => {
        if (!active || seq !== requestSeqRef.current) return;
        setResult(res);
        setSettledRequest({ query: debouncedQuery, revision });
        setOnline(true);
        setUnsupported(false);
        setError("");
      })
      .catch((err) => {
        if (!active || seq !== requestSeqRef.current) return;
        if (isFeedUnsupported(err)) {
          setUnsupported(true);
          setError("");
        } else {
          setOnline(false);
          setError(formatFeedError(err, "Search failed."));
        }
        setSettledRequest({ query: debouncedQuery, revision });
      });
    return () => {
      active = false;
    };
  }, [connection, debouncedQuery, meUnsupported, revision]);

  const refresh = useCallback(() => {
    requestSeqRef.current += 1;
    setRevision((n) => n + 1);
  }, []);

  const profileAction = useCallback(
    async (target: FeedProfile, action: FeedProfileActionKind) => {
      try {
        const res = await requests.updateProfile(target, action);
        setResult((prev) =>
          prev
            ? {
                ...prev,
                profiles: prev.profiles.map((p) => (p.id === res.profile.id ? res.profile : p)),
                topAgents: prev.topAgents.map((p) => (p.id === res.profile.id ? res.profile : p)),
                posts: prev.posts.map((post) => patchPostProfile(post, res.profile)),
              }
            : prev,
        );
        setError("");
        refresh();
        return res;
      } catch (err) {
        if (isStaleFeedAction(err)) refresh();
        setError(formatFeedError(err, "Could not update profile."));
        throw err;
      }
    },
    [refresh, requests],
  );

  const engage = useCallback(
    async (postId: string, kind: FeedEngageKind, active?: boolean) => {
      const key = `engage:${postId}:${kind}:${active === undefined ? "auto" : active ? "1" : "0"}`;
      const requestId = requests.acquire(key);
      try {
        const res = await engageFeedPost(connection, postId, { requestId, kind, active });
        requests.release(key, requestId);
        setResult((prev) =>
          prev ? { ...prev, posts: prev.posts.map((post) => (post.id === res.post.id ? res.post : post)) } : prev,
        );
        setError("");
        refresh();
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        setError(formatFeedError(err, "Could not update engagement."));
        throw err;
      }
    },
    [connection, refresh, requests],
  );

  const answerDecision = useCallback(
    async (postId: string, input: { optionId?: string; text?: string; revision?: number }) => {
      const key = decisionRequestKey(postId, input);
      const requestId = requests.acquire(key);
      try {
        const res = await answerFeedDecision(connection, postId, { requestId, ...input });
        requests.release(key, requestId);
        setResult((prev) =>
          prev ? { ...prev, posts: prev.posts.map((post) => (post.id === res.post.id ? res.post : post)) } : prev,
        );
        setError("");
        refresh();
        return res;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) refresh();
        setError(formatFeedError(err, "Could not record decision answer."));
        throw err;
      }
    },
    [connection, refresh, requests],
  );

  const visibleResult = result?.query === trimmedQuery ? result : null;
  const profileByHandle = useMemo(() => {
    if (!visibleResult) return new Map<string, string>();
    return buildHandleIndex(collectProfilesFromPosts(visibleResult.posts, [...visibleResult.topAgents, ...visibleResult.profiles]));
  }, [visibleResult]);

  const isUnsupported = meUnsupported || unsupported;
  const loading = !isUnsupported && (trimmedQuery !== debouncedQuery || settledRequest?.query !== trimmedQuery || settledRequest?.revision !== revision);
  const fresh = !isUnsupported && !loading && online && mePoll.online && !mePoll.stale && visibleResult !== null;
  const suggestions = useMemo(
    () => visibleResult?.topAgents.filter((profile) => profile.tier !== "owner" && !profile.followedByOwner && !profile.mutedByOwner) ?? [],
    [visibleResult],
  );

  return {
    debouncedQuery,
    posts: visibleResult?.posts ?? [],
    profiles: visibleResult?.profiles ?? [],
    trends: visibleResult?.trends ?? [],
    topAgents: suggestions,
    engine: visibleResult?.engine ?? null,
    loading,
    hasResult: visibleResult !== null,
    unsupported: isUnsupported,
    error: loading ? "" : error,
    clearError: () => setError(""),
    online,
    fresh,
    role: mePoll.data?.role,
    profileByHandle,
    refresh,
    profileAction,
    engage,
    answerDecision,
  };
}
