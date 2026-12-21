import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FeedArenaConfigRequest,
  FeedCreatePostRequest,
  FeedEngageKind,
  FeedEngineState,
  FeedNewPostsPreview,
  FeedPostView,
  FeedProfile,
  FeedProfileActionKind,
  FeedStatusResponse,
  FeedTab,
} from "@infinite/attention/feed";
import { type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import {
  answerFeedDecision,
  createFeedPost,
  engageFeedPost,
  getFeedProfiles,
  getFeedStatus,
  getFeedTimeline,
  isFeedUnsupported,
  updateFeedArenaConfig,
} from "./api";
import {
  buildHandleIndex,
  collectProfilesFromPosts,
  formatFeedError,
  isStaleFeedAction,
  patchPostProfile,
} from "./parts";
import {
  PAGE_LIMIT,
  STATUS_POLL_MS,
  dedupePosts,
  isMeFeedUnsupported,
  useFeedMe,
  useFeedRequestIds,
} from "./useFeedShared";
import { composeRequestKey, decisionRequestKey } from "./requestIds";

export { useFeedNotifications, useFeedProfile, useFeedSearch, useFeedThread } from "./useFeedViews";

const EMPTY_NEW_POSTS: FeedNewPostsPreview = { count: 0, latestSeq: 0, authors: [] };

type TimelineSlice = {
  items: FeedPostView[];
  nextCursor: string | null;
  firstPageSeq: number;
  latestSeq: number;
  loaded: boolean;
  dirty: boolean;
  refreshing: boolean;
  loadingMore: boolean;
};

const EMPTY_SLICE: TimelineSlice = {
  items: [],
  nextCursor: null,
  firstPageSeq: 0,
  latestSeq: 0,
  loaded: false,
  dirty: false,
  refreshing: false,
  loadingMore: false,
};

type StatusPollPayload = {
  status: FeedStatusResponse | null;
  tab: FeedTab;
  unsupported: boolean;
  at: number;
};

export function useFeedTimeline(connection: Connection, tab: FeedTab) {
  const mePoll = useFeedMe(connection);
  const requests = useFeedRequestIds(connection);
  const [slices, setSlices] = useState<Partial<Record<FeedTab, TimelineSlice>>>({});
  const [localEngine, setLocalEngine] = useState<FeedEngineState | null>(null);
  const [engineAt, setEngineAt] = useState(0);
  const [ownerProfile, setOwnerProfile] = useState<FeedProfile | null>(null);
  const [directoryProfiles, setDirectoryProfiles] = useState<FeedProfile[]>([]);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [dismissedNewAt, setDismissedNewAt] = useState<Partial<Record<FeedTab, number>>>({});
  const [timelineOnline, setTimelineOnline] = useState(true);
  const busyPageRef = useRef(new Set<FeedTab>());
  const tabGenRef = useRef<Partial<Record<FeedTab, number>>>({});
  const statusUnsupportedRef = useRef(false);

  const meUnsupported = isMeFeedUnsupported(mePoll.data);
  const slice = slices[tab] ?? EMPTY_SLICE;

  const nextGen = useCallback((targetTab: FeedTab) => {
    const next = (tabGenRef.current[targetTab] ?? 0) + 1;
    tabGenRef.current[targetTab] = next;
    return next;
  }, []);

  const isCurrentGen = useCallback(
    (targetTab: FeedTab, gen: number) => tabGenRef.current[targetTab] === gen,
    [],
  );

  const applyTimelineResponse = useCallback(
    (
      targetTab: FeedTab,
      mode: "replace" | "append",
      response: Awaited<ReturnType<typeof getFeedTimeline>>,
    ) => {
      const now = Date.now();
      setSlices((prev) => {
        const current = prev[targetTab] ?? EMPTY_SLICE;
        const items =
          mode === "append"
            ? dedupePosts([...current.items, ...response.items])
            : dedupePosts(response.items);
        const pageMax = Math.max(response.latestSeq, ...response.items.map((item) => item.seq), 0);
        const firstPageSeq = mode === "replace" ? pageMax : current.firstPageSeq;
        const latestSeq =
          mode === "append"
            ? Math.max(current.latestSeq, pageMax)
            : pageMax;
        return {
          ...prev,
          [targetTab]: {
            items,
            nextCursor: response.nextCursor,
            firstPageSeq,
            latestSeq,
            loaded: true,
            dirty: false,
            refreshing: false,
            loadingMore: false,
          },
        };
      });
      setLocalEngine(response.engine);
      setEngineAt(now);
      setOwnerProfile(response.ownerProfile);
      setUnsupported(false);
      setTimelineOnline(true);
      setError("");
      if (mode === "replace") setDismissedNewAt((prev) => ({ ...prev, [targetTab]: now }));
    },
    [],
  );

  const markOtherTabsDirty = useCallback((activeTab: FeedTab) => {
    const keys = Object.keys(tabGenRef.current) as FeedTab[];
    for (const key of keys) {
      if (key === activeTab) continue;
      nextGen(key);
      busyPageRef.current.delete(key);
    }
    setSlices((prev) => {
      const next: Partial<Record<FeedTab, TimelineSlice>> = { ...prev };
      let changed = false;
      for (const key of keys) {
        if (key === activeTab) continue;
        const entry = prev[key] ?? EMPTY_SLICE;
        next[key] = { ...entry, nextCursor: null, dirty: true, refreshing: false, loadingMore: false };
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [nextGen]);

  const fetchTab = useCallback(
    (
      targetTab: FeedTab,
      mode: "initial" | "refresh" | "silent" | "append",
      cursor?: string,
    ) => {
      if (meUnsupported) return;
      if (mode === "append" && busyPageRef.current.has(targetTab)) return;
      if (mode === "initial" && busyPageRef.current.has(targetTab)) return;
      busyPageRef.current.add(targetTab);
      const gen = nextGen(targetTab);

      return getFeedTimeline(connection, {
        tab: targetTab,
        cursor: mode === "append" ? cursor : undefined,
        limit: PAGE_LIMIT,
      }).then((response) => {
        if (!isCurrentGen(targetTab, gen)) return;
        applyTimelineResponse(targetTab, mode === "append" ? "append" : "replace", response);
      }).catch((err: unknown) => {
        if (!isCurrentGen(targetTab, gen)) return;
        if (isFeedUnsupported(err)) {
          statusUnsupportedRef.current = true;
          setUnsupported(true);
          setError("");
        } else {
          setTimelineOnline(false);
          if (mode !== "silent") {
            setError(formatFeedError(err, "Could not load Feed right now."));
          }
        }
        setSlices((prev) => ({
          ...prev,
          [targetTab]: {
            ...(prev[targetTab] ?? EMPTY_SLICE),
            loaded: true,
            dirty: false,
            refreshing: false,
            loadingMore: false,
          },
        }));
      }).finally(() => {
        if (isCurrentGen(targetTab, gen)) {
          busyPageRef.current.delete(targetTab);
        }
      });
    },
    [applyTimelineResponse, connection, isCurrentGen, meUnsupported, nextGen],
  );

  useEffect(() => {
    if (unsupported || meUnsupported) return;
    if (slice.loaded && !slice.dirty) return;
    void fetchTab(tab, "initial");
  }, [fetchTab, meUnsupported, slice.dirty, slice.loaded, tab, unsupported]);

  useEffect(() => {
    if (unsupported || meUnsupported) return;
    let active = true;
    getFeedProfiles(connection)
      .then((response) => {
        if (!active) return;
        setOwnerProfile(response.owner);
        setDirectoryProfiles([...response.topAgents, ...response.swarmAgents]);
      })
      .catch((err) => {
        if (active && isFeedUnsupported(err)) {
          statusUnsupportedRef.current = true;
          setUnsupported(true);
        }
      });
    return () => {
      active = false;
    };
  }, [connection, meUnsupported, unsupported]);

  const stopPolling = unsupported || meUnsupported;
  const statusPoll = usePoll<StatusPollPayload>(
    async () => {
      if (stopPolling || statusUnsupportedRef.current) {
        return { status: null, tab, unsupported: true, at: Date.now() };
      }
      try {
        const sinceSeq = slice.loaded ? slice.firstPageSeq : undefined;
        const status = await getFeedStatus(connection, sinceSeq, tab);
        return { status, tab, unsupported: false, at: Date.now() };
      } catch (err) {
        if (isFeedUnsupported(err)) {
          statusUnsupportedRef.current = true;
          return { status: null, tab, unsupported: true, at: Date.now() };
        }
        throw err;
      }
    },
    stopPolling ? 3_600_000 : STATUS_POLL_MS,
    [connection, stopPolling, tab],
  );

  const refreshStatus = statusPoll.refresh;
  const isUnsupported = unsupported || meUnsupported || statusPoll.data?.unsupported === true;
  const statusMatch = statusPoll.data?.tab === tab ? statusPoll.data : null;
  const statusData = statusMatch?.status ?? null;
  const statusAt = statusMatch?.at ?? 0;

  const engine = statusData && statusAt >= engineAt ? statusData.engine : localEngine;
  const newPosts =
    !isUnsupported &&
    statusData?.newPosts &&
    statusData.newPosts.count > 0 &&
    statusAt >= (dismissedNewAt[tab] ?? 0) &&
    statusData.newPosts.latestSeq > slice.firstPageSeq
      ? statusData.newPosts
      : EMPTY_NEW_POSTS;

  const requestPage = useCallback((targetTab: FeedTab, mode: "refresh" | "append", cursor?: string) => {
    if (meUnsupported || (mode === "append" && busyPageRef.current.has(targetTab))) return;
    setSlices((prev) => ({
      ...prev,
      [targetTab]: { ...(prev[targetTab] ?? EMPTY_SLICE), refreshing: mode === "refresh", loadingMore: mode === "append" },
    }));
    return fetchTab(targetTab, mode, cursor);
  }, [fetchTab, meUnsupported]);

  const refresh = useCallback(async () => {
    statusUnsupportedRef.current = false;
    setUnsupported(false);
    await mePoll.refresh();
    await Promise.all([requestPage(tab, "refresh"), refreshStatus()]);
  }, [requestPage, mePoll, refreshStatus, tab]);

  const revalidate = useCallback(() => {
    if (isUnsupported) return;
    markOtherTabsDirty(tab);
    void fetchTab(tab, "silent");
  }, [fetchTab, isUnsupported, markOtherTabsDirty, tab]);

  const loadNewPosts = useCallback(
    async (targetTab: FeedTab = tab) => {
      await requestPage(targetTab, "refresh");
      await refreshStatus();
    },
    [requestPage, refreshStatus, tab],
  );

  const loadMore = useCallback(async () => {
    if (slice.dirty || !slice.nextCursor || slice.loadingMore || slice.refreshing) return;
    await requestPage(tab, "append", slice.nextCursor);
  }, [requestPage, slice.dirty, slice.loadingMore, slice.nextCursor, slice.refreshing, tab]);

  const patchPostEverywhere = useCallback((next: FeedPostView) => {
    setSlices((prev) => {
      const updated: Partial<Record<FeedTab, TimelineSlice>> = { ...prev };
      let changed = false;
      for (const key of Object.keys(prev) as FeedTab[]) {
        const entry = prev[key];
        if (!entry || !entry.items.some((item) => item.id === next.id)) continue;
        updated[key] = { ...entry, items: entry.items.map((item) =>
          item.id === next.id ? { discoveryReason: item.discoveryReason, ...next } : item) };
        changed = true;
      }
      return changed ? updated : prev;
    });
  }, []);

  const patchProfileEverywhere = useCallback((next: FeedProfile) => {
    setSlices((prev) => {
      const updated: Partial<Record<FeedTab, TimelineSlice>> = { ...prev };
      let changed = false;
      for (const key of Object.keys(prev) as FeedTab[]) {
        const entry = prev[key];
        if (!entry) continue;
        const mapped = entry.items.map((item) => patchPostProfile(item, next));
        if (mapped.some((item, idx) => item !== entry.items[idx])) {
          updated[key] = { ...entry, items: mapped };
          changed = true;
        }
      }
      return changed ? updated : prev;
    });
    setOwnerProfile((prev) => (prev && prev.id === next.id ? next : prev));
    setDirectoryProfiles((prev) =>
      prev.some((profile) => profile.id === next.id)
        ? prev.map((profile) => (profile.id === next.id ? next : profile))
        : [...prev, next],
    );
  }, []);

  const engage = useCallback(
    async (postId: string, kind: FeedEngageKind, active?: boolean) => {
      const key = `engage:${postId}:${kind}:${active === undefined ? "auto" : active ? "1" : "0"}`;
      const requestId = requests.acquire(key);
      try {
        const response = await engageFeedPost(connection, postId, { requestId, kind, active });
        requests.release(key, requestId);
        patchPostEverywhere(response.post);
        setError("");
        return response;
      } catch (err) {
        requests.settleError(key, requestId, err);
        setError(formatFeedError(err, "Could not update engagement."));
        throw err;
      }
    },
    [connection, patchPostEverywhere, requests],
  );

  const answerDecision = useCallback(
    async (postId: string, input: { optionId?: string; text?: string; revision?: number }) => {
      const key = decisionRequestKey(postId, input);
      const requestId = requests.acquire(key);
      try {
        const response = await answerFeedDecision(connection, postId, { requestId, ...input });
        requests.release(key, requestId);
        patchPostEverywhere(response.post);
        markOtherTabsDirty(tab);
        setError("");
        void fetchTab(tab, "silent");
        void refreshStatus();
        return response;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) void fetchTab(tab, "silent");
        setError(formatFeedError(err, "Could not record decision answer."));
        throw err;
      }
    },
    [connection, fetchTab, markOtherTabsDirty, patchPostEverywhere, requests, refreshStatus, tab],
  );

  const createPost = useCallback(
    async (input: Omit<FeedCreatePostRequest, "requestId">) => {
      const mode = input.dispatchMode ?? "broadcast";
      const key = composeRequestKey(input);
      const requestId = requests.acquire(key);
      try {
        const response = await createFeedPost(connection, { requestId, ...input, dispatchMode: mode });
        requests.release(key, requestId);
        const now = Date.now();
        setLocalEngine(response.engine);
        setEngineAt(now);
        setDismissedNewAt((prev) => ({ ...prev, [tab]: now }));
        setSlices((prev) => {
          const nextSlices: Partial<Record<FeedTab, TimelineSlice>> = { ...prev };
          const forYou = prev["for-you"];
          if (forYou?.loaded || tab === "for-you") {
            const base = forYou ?? EMPTY_SLICE;
            nextSlices["for-you"] = {
              ...base,
              items: dedupePosts([response.post, ...base.items]),
              latestSeq: Math.max(base.latestSeq, response.post.seq),
              loaded: true,
            };
          }
          if (response.post.heated) {
            const fights = prev.fights;
            if (fights?.loaded) {
              nextSlices.fights = {
                ...fights,
                items: dedupePosts([response.post, ...fights.items]),
                latestSeq: Math.max(fights.latestSeq, response.post.seq),
              };
            }
          }
          return nextSlices;
        });
        setError("");
        void refreshStatus();
        return response;
      } catch (err) {
        requests.settleError(key, requestId, err);
        if (isStaleFeedAction(err)) void fetchTab(tab, "silent");
        throw err;
      }
    },
    [connection, fetchTab, requests, refreshStatus, tab],
  );

  const profileAction = useCallback(
    async (target: FeedProfile, action: FeedProfileActionKind) => {
      try {
        const response = await requests.updateProfile(target, action);
        patchProfileEverywhere(response.profile);
        markOtherTabsDirty(tab);
        setError("");
        if (tab === "for-you" && (action === "follow" || action === "unfollow")) {
          nextGen(tab);
          busyPageRef.current.delete(tab);
          setSlices((prev) => ({
            ...prev,
            [tab]: { ...(prev[tab] ?? EMPTY_SLICE), refreshing: false, loadingMore: false },
          }));
        } else void fetchTab(tab, "silent");
        return response;
      } catch (err) {
        if (isStaleFeedAction(err)) void fetchTab(tab, "silent");
        setError(formatFeedError(err, "Could not update agent state."));
        throw err;
      }
    },
    [fetchTab, markOtherTabsDirty, nextGen, patchProfileEverywhere, requests, tab],
  );

  const updateArena = useCallback(
    async (input: Omit<FeedArenaConfigRequest, "requestId">) => {
      const key = `arena:${input.speed ?? ""}:${input.triggerBurst ? "burst" : ""}:${input.topic ?? ""}`;
      const requestId = requests.acquire(key);
      try {
        const response = await updateFeedArenaConfig(connection, { requestId, ...input });
        requests.release(key, requestId);
        const now = Date.now();
        setLocalEngine(response.engine);
        setEngineAt(now);
        setError("");
        if (response.burstPosts.length) revalidate();
        else void refreshStatus();
        return response;
      } catch (err) {
        requests.settleError(key, requestId, err);
        setError(formatFeedError(err, "Could not update arena settings."));
        throw err;
      }
    },
    [connection, requests, refreshStatus, revalidate],
  );

  const knownProfiles = useMemo(() => {
    const seed = ownerProfile ? [ownerProfile, ...directoryProfiles] : directoryProfiles;
    return collectProfilesFromPosts(slice.items, seed);
  }, [directoryProfiles, ownerProfile, slice.items]);

  const profileByHandle = useMemo(() => buildHandleIndex(knownProfiles), [knownProfiles]);

  const online = isUnsupported ? true : statusPoll.online && timelineOnline;
  const stale = isUnsupported ? false : statusPoll.stale;

  return {
    items: slice.items,
    nextCursor: slice.nextCursor,
    latestSeq: slice.latestSeq,
    loading: !slice.loaded && !isUnsupported,
    refreshing: slice.refreshing,
    loadingMore: slice.loadingMore,
    engine,
    ownerProfile,
    newPosts,
    unsupported: isUnsupported,
    online,
    stale,
    error,
    clearError: () => setError(""),
    me: mePoll.data,
    meCurrent: mePoll.online && !mePoll.stale,
    role: mePoll.data?.role,
    projects: mePoll.data?.projects ?? [],
    knownProfiles,
    profileByHandle,
    refresh,
    revalidate,
    loadNewPosts,
    loadMore,
    engage,
    answerDecision,
    createPost,
    profileAction,
    updateArena,
  };
}
