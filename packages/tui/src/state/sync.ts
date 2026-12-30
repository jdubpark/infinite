import type {
  BoardSnapshot, DecisionQueueSnapshot, EntryHead, EntryPage, FreshnessEvent, FreshnessState,
  LiveTopic, LiveUpdate, MissionProgressObservation, MissionProgressPage,
  MissionProgressResyncReason, MissionProgressSnapshot, ResourcesSnapshot, WorkbenchApi,
} from "./types.js";

export const STALE_GRACE_MS = 3000;
export const MAX_LIVE_TOPICS = 16;
export const SSE_RECONNECT_BASE_MS = 1000;
export const SSE_RECONNECT_MAX_MS = 15000;

export const POLL_INTERVALS_MS = {
  decisionsVisible: 1800,
  decisionsBackground: 10000,
  boardVisible: 2000,
  missionProgressVisible: 1800,
  teamEntriesVisible: 2000,
  resourcesVisible: 2000,
} as const;

export const BOARD_PAGE_LIMIT = 100;
export const MAX_SYNC_PAGES = 100;
export const MAX_RETAINED_BOARD_ENTRIES = 600;
export const BOARD_TAIL_REVALIDATE_ENTRIES = 100;
export const BOARD_REVALIDATE_EVERY_TICKS = 5;
export const MAX_RETAINED_OBSERVATIONS = 40;

const MISSION_CURSOR_RE = /^mp1\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.([1-9][0-9]{0,8})$/;

export function createFreshnessState(options?: { focused?: boolean; graceMs?: number }): FreshnessState {
  return {
    phase: "connecting",
    focused: options?.focused ?? true,
    connected: false,
    mutationsAllowed: false,
    visuallyStale: false,
    lastFreshAt: null,
    degradedSince: null,
    focusedDegradedMs: 0,
    lastTickAt: null,
    pendingResync: false,
    lastError: null,
    failureCount: 0,
    graceMs: options?.graceMs ?? STALE_GRACE_MS,
  };
}

function advanceFocusedElapsed(state: FreshnessState, now: number): number {
  if (!state.focused || state.phase !== "degraded-grace") return state.focusedDegradedMs;
  const reference = state.lastTickAt ?? state.degradedSince ?? now;
  return state.focusedDegradedMs + Math.max(0, now - reference);
}

export function reduceFreshness(state: FreshnessState, event: FreshnessEvent): FreshnessState {
  switch (event.type) {
    case "resync-dispatched":
      return state.pendingResync ? { ...state, pendingResync: false } : state;
    case "sync-ok": {
      const live = state.focused;
      return {
        ...state,
        phase: live ? "live" : "degraded-grace",
        connected: true,
        mutationsAllowed: live,
        visuallyStale: false,
        lastFreshAt: event.now,
        degradedSince: live ? null : (state.degradedSince ?? event.now),
        focusedDegradedMs: 0,
        lastTickAt: event.now,
        pendingResync: false,
        lastError: null,
        failureCount: 0,
      };
    }
    case "sync-error":
    case "sse-drop":
    case "overdue": {
      const error = event.type === "sync-error"
        ? event.error
        : event.type === "sse-drop"
          ? (event.error ?? "Live event stream disconnected.")
          : "Live refresh is overdue.";
      const failureCount = state.failureCount + 1;
      if (state.lastFreshAt === null && state.phase === "connecting") {
        return {
          ...state, phase: "stale", connected: false, mutationsAllowed: false, visuallyStale: true,
          degradedSince: event.now, focusedDegradedMs: state.focused ? state.graceMs : 0,
          lastTickAt: event.now, lastError: error, failureCount,
        };
      }
      if (state.phase === "stale") {
        return {
          ...state, connected: false, mutationsAllowed: false, visuallyStale: true,
          lastTickAt: event.now, lastError: error, failureCount,
        };
      }
      if (state.phase === "degraded-grace") {
        const focusedDegradedMs = advanceFocusedElapsed(state, event.now);
        const becameStale = state.focused && focusedDegradedMs >= state.graceMs;
        return {
          ...state, phase: becameStale ? "stale" : "degraded-grace", connected: false,
          mutationsAllowed: false, visuallyStale: becameStale, focusedDegradedMs,
          lastTickAt: event.now, lastError: error, failureCount,
        };
      }
      return {
        ...state, phase: "degraded-grace", connected: false, mutationsAllowed: false, visuallyStale: false,
        degradedSince: event.now, focusedDegradedMs: 0, lastTickAt: event.now, lastError: error, failureCount,
      };
    }
    case "blur": {
      if (!state.focused) return { ...state, lastTickAt: event.now };
      if (state.phase === "live") {
        return {
          ...state, phase: "degraded-grace", focused: false, mutationsAllowed: false, visuallyStale: false,
          degradedSince: event.now, focusedDegradedMs: 0, lastTickAt: event.now,
        };
      }
      if (state.phase === "degraded-grace") {
        const focusedDegradedMs = advanceFocusedElapsed(state, event.now);
        const becameStale = focusedDegradedMs >= state.graceMs;
        return {
          ...state, phase: becameStale ? "stale" : "degraded-grace", focused: false,
          mutationsAllowed: false, visuallyStale: becameStale, focusedDegradedMs, lastTickAt: event.now,
        };
      }
      return { ...state, focused: false, mutationsAllowed: false, lastTickAt: event.now };
    }
    case "focus": {
      if (state.focused && state.phase === "live") {
        return { ...state, pendingResync: true, lastTickAt: event.now };
      }
      if (state.phase === "connecting") {
        return { ...state, focused: true, pendingResync: true, lastTickAt: event.now };
      }
      if (state.lastFreshAt === null) {
        return {
          ...state, phase: "stale", focused: true, mutationsAllowed: false, visuallyStale: true,
          focusedDegradedMs: state.graceMs, pendingResync: true, lastTickAt: event.now,
        };
      }
      return {
        ...state, phase: "degraded-grace", focused: true, mutationsAllowed: false, visuallyStale: false,
        degradedSince: event.now, focusedDegradedMs: 0, pendingResync: true, lastTickAt: event.now,
      };
    }
    case "tick": {
      if (state.phase !== "degraded-grace" || !state.focused) {
        return { ...state, lastTickAt: event.now };
      }
      const focusedDegradedMs = advanceFocusedElapsed(state, event.now);
      const becameStale = focusedDegradedMs >= state.graceMs;
      return {
        ...state, phase: becameStale ? "stale" : "degraded-grace", mutationsAllowed: false,
        visuallyStale: becameStale, focusedDegradedMs, lastTickAt: event.now,
      };
    }
  }
}

export function msUntilVisualStale(state: FreshnessState, now: number): number | null {
  if (!state.focused || state.phase !== "degraded-grace") return null;
  return Math.max(0, state.graceMs - advanceFocusedElapsed(state, now));
}

export class FreshnessTracker {
  private state: FreshnessState;
  constructor(options?: { focused?: boolean; graceMs?: number; initialState?: FreshnessState }) {
    this.state = options?.initialState ?? createFreshnessState(options);
  }
  getState(): FreshnessState { return this.state; }
  dispatch(event: FreshnessEvent): FreshnessState {
    this.state = reduceFreshness(this.state, event);
    return this.state;
  }
  syncOk(now: number): FreshnessState { return this.dispatch({ type: "sync-ok", now }); }
  syncError(now: number, error: string): FreshnessState { return this.dispatch({ type: "sync-error", now, error }); }
  sseDrop(now: number, error?: string): FreshnessState {
    return this.dispatch({ type: "sse-drop", now, ...(error === undefined ? {} : { error }) });
  }
  overdue(now: number): FreshnessState { return this.dispatch({ type: "overdue", now }); }
  focus(now: number): FreshnessState { return this.dispatch({ type: "focus", now }); }
  blur(now: number): FreshnessState { return this.dispatch({ type: "blur", now }); }
  tick(now: number): FreshnessState { return this.dispatch({ type: "tick", now }); }
  consumePendingResync(): boolean {
    if (!this.state.pendingResync) return false;
    this.state = reduceFreshness(this.state, { type: "resync-dispatched" });
    return true;
  }
  msUntilStale(now: number): number | null { return msUntilVisualStale(this.state, now); }
}

export type ParsedSseEvent =
  | { kind: "comment"; text: string }
  | { kind: "update"; update: LiveUpdate; id?: string }
  | { kind: "close"; reason: string }
  | { kind: "malformed"; event: string; rawData: string; error: string };

export class SseStreamParser {
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private eventName = "message";
  private dataLines: string[] = [];
  private lastEventId?: string;
  private sawField = false;

  push(chunk: string | Uint8Array): ParsedSseEvent[] {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    if (!text) return [];
    this.buffer += text;
    return this.drain(false);
  }

  flush(): ParsedSseEvent[] {
    const tail = this.decoder.decode();
    if (tail) this.buffer += tail;
    return this.drain(true);
  }

  reset(): void {
    this.buffer = "";
    this.eventName = "message";
    this.dataLines = [];
    this.lastEventId = undefined;
    this.sawField = false;
  }

  private drain(final: boolean): ParsedSseEvent[] {
    const events: ParsedSseEvent[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i += 1) {
      const ch = this.buffer[i];
      if (ch !== "\n" && ch !== "\r") continue;
      if (ch === "\r" && i + 1 === this.buffer.length && !final) break;
      const line = this.buffer.slice(start, i);
      if (ch === "\r" && this.buffer[i + 1] === "\n") i += 1;
      start = i + 1;
      const emitted = this.processLine(line);
      if (emitted) events.push(emitted);
    }
    this.buffer = this.buffer.slice(start);
    if (final && this.buffer.length > 0) {
      const emitted = this.processLine(this.buffer);
      if (emitted) events.push(emitted);
      this.buffer = "";
    }
    if (final && (this.sawField || this.dataLines.length > 0)) {
      const dispatched = this.dispatchEvent();
      if (dispatched) events.push(dispatched);
    }
    return events;
  }

  private processLine(line: string): ParsedSseEvent | null {
    if (line === "") return this.dispatchEvent();
    if (line.startsWith(":")) return { kind: "comment", text: line.slice(1).trim() };
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.sawField = true;
    if (field === "event") this.eventName = value || "message";
    else if (field === "data") this.dataLines.push(value);
    else if (field === "id" && !value.includes("\0")) this.lastEventId = value;
    return null;
  }

  private dispatchEvent(): ParsedSseEvent | null {
    const event = this.eventName;
    const rawData = this.dataLines.join("\n");
    const hadData = this.dataLines.length > 0;
    const id = this.lastEventId;
    this.eventName = "message";
    this.dataLines = [];
    this.sawField = false;
    if (!hadData) return null;
    try {
      const parsed = JSON.parse(rawData) as unknown;
      if (event === "close") {
        const reason = typeof parsed === "object" && parsed !== null && typeof (parsed as { reason?: unknown }).reason === "string"
          ? (parsed as { reason: string }).reason : "closed";
        return { kind: "close", reason };
      }
      if (typeof parsed === "object" && parsed !== null && typeof (parsed as { topic?: unknown }).topic === "string") {
        return { kind: "update", update: parsed as LiveUpdate, ...(id === undefined ? {} : { id }) };
      }
      return { kind: "malformed", event, rawData, error: "SSE payload is missing a topic string." };
    } catch (error) {
      return { kind: "malformed", event, rawData, error: error instanceof Error ? error.message : "Invalid SSE JSON payload." };
    }
  }
}

export type SyncContext = {
  decisionsVisible: boolean;
  boardVisible: boolean;
  resourcesVisible: boolean;
  activeSessionId?: string | null;
  missionId?: string | null;
  missionCursor?: string | null;
  teamEntriesTeamId?: string | null;
  hostTopics?: readonly ("decisions" | "board")[];
  sseLive?: boolean;
};

export type PollJobId = "decisions" | "board" | "mission-progress" | "team-entries" | "resources";
export type PollJobSpec = { id: PollJobId; path: string; intervalMs: number; teamId?: string; missionId?: string };

export function buildLiveTopics(context: Pick<SyncContext, "activeSessionId" | "hostTopics">): LiveTopic[] {
  const topics: LiveTopic[] = ["sessions", "teams"];
  for (const extra of context.hostTopics ?? []) {
    if (!topics.includes(extra)) topics.push(extra);
  }
  if (context.activeSessionId) {
    const sessionTopic: LiveTopic = `session/${context.activeSessionId}`;
    if (!topics.includes(sessionTopic)) topics.push(sessionTopic);
  }
  return topics.slice(0, MAX_LIVE_TOPICS);
}

export function buildEventsPath(topics: readonly LiveTopic[], after?: number): string {
  const unique = [...new Set(topics)].slice(0, MAX_LIVE_TOPICS);
  const query = new URLSearchParams({ topics: unique.join(",") });
  if (after !== undefined && Number.isSafeInteger(after) && after > 0) query.set("after", String(after));
  return `/events?${query.toString()}`;
}

export function computePollPlan(context: SyncContext): PollJobSpec[] {
  const jobs: PollJobSpec[] = [];
  const sseCarriesDecisions = Boolean(context.sseLive && context.hostTopics?.includes("decisions"));
  const sseCarriesBoard = Boolean(context.sseLive && context.hostTopics?.includes("board"));
  if (!sseCarriesDecisions) {
    jobs.push({
      id: "decisions",
      path: "/decision-queue",
      intervalMs: context.decisionsVisible ? POLL_INTERVALS_MS.decisionsVisible : POLL_INTERVALS_MS.decisionsBackground,
    });
  }
  if (context.boardVisible && !sseCarriesBoard) {
    jobs.push({ id: "board", path: "/board", intervalMs: POLL_INTERVALS_MS.boardVisible });
  }
  if (context.missionId) {
    const cursorQuery = context.missionCursor ? `?cursor=${encodeURIComponent(context.missionCursor)}` : "";
    jobs.push({
      id: "mission-progress",
      path: `/missions/${encodeURIComponent(context.missionId)}/progress${cursorQuery}`,
      intervalMs: POLL_INTERVALS_MS.missionProgressVisible,
      missionId: context.missionId,
    });
  }
  if (context.teamEntriesTeamId) {
    jobs.push({
      id: "team-entries",
      path: `/teams/${encodeURIComponent(context.teamEntriesTeamId)}/entries`,
      intervalMs: POLL_INTERVALS_MS.teamEntriesVisible,
      teamId: context.teamEntriesTeamId,
    });
  }
  if (context.resourcesVisible) {
    jobs.push({ id: "resources", path: "/resources", intervalMs: POLL_INTERVALS_MS.resourcesVisible });
  }
  return jobs;
}

export type ParsedMissionProgressCursor = { generation: string; missionId: string; instance: string; sequence: number };

export function parseMissionProgressCursor(cursor: string | null | undefined): ParsedMissionProgressCursor | null {
  if (!cursor) return null;
  const match = MISSION_CURSOR_RE.exec(cursor);
  return match ? { generation: match[1]!, missionId: match[2]!, instance: match[3]!, sequence: Number(match[4]) } : null;
}

export function formatMissionResyncNotice(reason: MissionProgressResyncReason | null | undefined, resyncCount = 0): string | null {
  if (!reason || reason === "initial") return null;
  const suffix = resyncCount > 1 ? ` (${resyncCount} resyncs)` : "";
  const labels: Record<Exclude<MissionProgressResyncReason, "initial">, string> = {
    "host-restarted": "Host restarted; replaced local view with current snapshot.",
    "history-evicted": "Progress history evicted on host; replaced local view with current snapshot.",
    "retention-gap": "Progress cursor fell behind retained observations; replaced local view with current snapshot.",
    "cursor-ahead": "Local cursor ahead of host sequence; replaced local view with current snapshot.",
    "invalid-cursor": "Invalid progress cursor; replaced local view with current snapshot.",
    "mission-mismatch": "Progress cursor belonged to another mission; replaced local view with current snapshot.",
  };
  return `RESYNC NOTICE (${reason}): ${labels[reason]}${suffix}`;
}

export type MissionProgressSyncState = {
  cursor: string | null;
  lastSequence: number;
  lastResyncReason: MissionProgressResyncReason | null;
  resyncCount: number;
  observations: MissionProgressObservation[];
  snapshot: MissionProgressSnapshot | null;
};

export function applyMissionProgressPage(previous: MissionProgressSyncState, page: MissionProgressPage): MissionProgressSyncState {
  const parsedSeq = parseMissionProgressCursor(page.cursor)?.sequence ?? 0;
  if (page.resync.required) {
    const maxObs = page.observations.reduce((max, item) => Math.max(max, item.sequence), 0);
    return {
      cursor: page.cursor,
      lastSequence: Math.max(parsedSeq, maxObs),
      lastResyncReason: page.resync.reason,
      resyncCount: previous.resyncCount + (page.resync.reason === "initial" ? 0 : 1),
      observations: page.observations.slice(-MAX_RETAINED_OBSERVATIONS),
      snapshot: page.snapshot,
    };
  }
  const freshObs = page.observations.filter(item => item.sequence > previous.lastSequence).sort((a, b) => a.sequence - b.sequence);
  const maxObs = freshObs.reduce((max, item) => Math.max(max, item.sequence), previous.lastSequence);
  return {
    cursor: page.cursor,
    lastSequence: Math.max(maxObs, parsedSeq),
    lastResyncReason: previous.lastResyncReason,
    resyncCount: previous.resyncCount,
    observations: freshObs.length ? [...previous.observations, ...freshObs].slice(-MAX_RETAINED_OBSERVATIONS) : previous.observations,
    snapshot: page.snapshot,
  };
}

export type TeamEntrySyncCache = { entries: EntryHead[]; cursor: number; ticks: number };

export function createTeamEntrySyncCache(): TeamEntrySyncCache {
  return { entries: [], cursor: 0, ticks: 0 };
}

const isValidBoardCursor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isTeamNotFoundError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return status === 404 && (code === "team-not-found" || code === undefined);
}

export function shouldRevalidateTeamTail(
  startCursor: number,
  hasMore: boolean,
  nextTicks: number,
  entries: readonly EntryHead[],
): { revalidate: boolean; refreshSince: number } {
  if (startCursor <= 0 || hasMore || nextTicks % BOARD_REVALIDATE_EVERY_TICKS !== 0) {
    return { revalidate: false, refreshSince: 0 };
  }
  const tail = [...entries].sort((a, b) => a.seq - b.seq).slice(-BOARD_TAIL_REVALIDATE_ENTRIES);
  if (!tail.some(entry => entry.seq <= startCursor)) return { revalidate: false, refreshSince: 0 };
  return { revalidate: true, refreshSince: Math.max(0, tail[0]!.seq - 1) };
}

export function mergeTeamEntryPages(
  cache: TeamEntrySyncCache,
  pages: readonly EntryPage[],
  revalidatedPage?: EntryPage,
): TeamEntrySyncCache {
  const merged = new Map<string, EntryHead>();
  for (const entry of cache.entries) merged.set(entry.entryId, entry);
  let finalCursor = cache.cursor;
  for (const page of pages) {
    for (const entry of page.entries) merged.set(entry.entryId, entry);
    if (isValidBoardCursor(page.cursor) && page.cursor > finalCursor) finalCursor = page.cursor;
  }
  if (revalidatedPage) {
    for (const entry of revalidatedPage.entries) merged.set(entry.entryId, entry);
    if (isValidBoardCursor(revalidatedPage.cursor) && revalidatedPage.cursor > finalCursor) finalCursor = revalidatedPage.cursor;
  }
  const entries = [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_BOARD_ENTRIES);
  return { entries, cursor: finalCursor, ticks: cache.ticks + 1 };
}

export async function syncTeamEntriesIncremental(
  api: WorkbenchApi,
  teamId: string,
  cache: TeamEntrySyncCache,
  signal?: AbortSignal,
): Promise<TeamEntrySyncCache> {
  const pages: EntryPage[] = [];
  const startCursor = cache.cursor;
  let nextSince = startCursor;
  let hasMore = false;
  for (let hops = 0; hops < MAX_SYNC_PAGES && !signal?.aborted; hops += 1) {
    const query = nextSince > 0 ? `&since=${nextSince}` : "";
    const page = await api.json<EntryPage>(`/teams/${encodeURIComponent(teamId)}/entries?limit=${BOARD_PAGE_LIMIT}${query}`, undefined, signal);
    const entries = Array.isArray(page?.entries) ? page.entries : [];
    const cursor = isValidBoardCursor(page?.cursor) ? page.cursor : nextSince;
    hasMore = Boolean(page?.more);
    pages.push({ entries, cursor, more: hasMore });
    if (!hasMore || entries.length === 0 || cursor <= nextSince) break;
    nextSince = cursor;
  }
  const interim = mergeTeamEntryPages(cache, pages);
  const revalidation = shouldRevalidateTeamTail(startCursor, hasMore, interim.ticks, interim.entries);
  if (!revalidation.revalidate || signal?.aborted) return interim;
  const refreshQuery = revalidation.refreshSince > 0 ? `&since=${revalidation.refreshSince}` : "";
  const refreshed = await api.json<EntryPage>(`/teams/${encodeURIComponent(teamId)}/entries?limit=${BOARD_PAGE_LIMIT}${refreshQuery}`, undefined, signal);
  const refreshedPage: EntryPage = {
    entries: Array.isArray(refreshed?.entries) ? refreshed.entries : [],
    cursor: isValidBoardCursor(refreshed?.cursor) ? refreshed.cursor : interim.cursor,
    more: Boolean(refreshed?.more),
  };
  return mergeTeamEntryPages(cache, pages, refreshedPage);
}

export type LiveSyncCallbacks = {
  onFreshness?: (state: FreshnessState) => void;
  onSseUpdate?: (update: LiveUpdate) => void;
  onDecisions?: (queue: DecisionQueueSnapshot) => void;
  onBoard?: (board: BoardSnapshot) => void;
  onMissionProgress?: (missionId: string, page: MissionProgressPage) => void;
  onTeamEntries?: (teamId: string, cache: TeamEntrySyncCache) => void;
  onResources?: (resources: ResourcesSnapshot) => void;
};

type TimerHandle = ReturnType<typeof setTimeout>;

export class LiveSyncEngine {
  readonly freshness: FreshnessTracker;
  private readonly api: WorkbenchApi;
  private readonly callbacks: LiveSyncCallbacks;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => TimerHandle;
  private readonly clearTimer: (handle: TimerHandle) => void;
  private context: SyncContext;
  private running = false;
  private stopAbort: AbortController | null = null;
  private sseAbort: AbortController | null = null;
  private sseTopicSignature = "";
  private sseLive = false;
  private sseReconnectTimer: TimerHandle | null = null;
  private sseReconnectAttempt = 0;
  private staleTimer: TimerHandle | null = null;
  private degradedSources = new Set<string>();
  private pollTimers = new Map<PollJobId, { handle: TimerHandle; intervalMs: number; key: string }>();
  private inFlightPolls = new Set<PollJobId>();
  private teamEntryCaches = new Map<string, TeamEntrySyncCache>();
  private missionCursors = new Map<string, string>();

  constructor(options: {
    api: WorkbenchApi;
    context: SyncContext;
    callbacks?: LiveSyncCallbacks;
    focused?: boolean;
    graceMs?: number;
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => TimerHandle;
    clearTimer?: (handle: TimerHandle) => void;
  }) {
    this.api = options.api;
    this.context = { ...options.context };
    this.callbacks = options.callbacks ?? {};
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? (handle => clearTimeout(handle));
    this.freshness = new FreshnessTracker({ focused: options.focused, graceMs: options.graceMs });
  }

  getFreshness(): FreshnessState { return this.freshness.getState(); }

  getPollPlan(): PollJobSpec[] {
    const missionCursor = this.context.missionId
      ? (this.missionCursors.get(this.context.missionId) ?? this.context.missionCursor ?? null)
      : null;
    return computePollPlan({ ...this.context, missionCursor, sseLive: this.sseLive });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopAbort = new AbortController();
    this.ensureSseConnection();
    this.reconcilePollers(true);
  }

  stop(): void {
    this.running = false;
    this.sseLive = false;
    this.stopAbort?.abort();
    this.stopAbort = null;
    this.sseAbort?.abort();
    this.sseAbort = null;
    this.sseTopicSignature = "";
    this.clearSseReconnectTimer();
    this.sseReconnectAttempt = 0;
    this.degradedSources.clear();
    this.clearStaleTimer();
    for (const entry of this.pollTimers.values()) this.clearTimer(entry.handle);
    this.pollTimers.clear();
  }

  setContext(next: SyncContext): void {
    this.context = { ...next };
    this.pruneDegradedSources();
    if (!this.running) return;
    this.ensureSseConnection();
    this.reconcilePollers(false);
  }

  handleBlur(): FreshnessState {
    const next = this.freshness.blur(this.now());
    this.clearStaleTimer();
    this.callbacks.onFreshness?.(next);
    return next;
  }

  handleFocus(): FreshnessState {
    const next = this.freshness.focus(this.now());
    this.scheduleStaleTimer();
    this.callbacks.onFreshness?.(next);
    if (this.running && this.freshness.consumePendingResync()) {
      this.ensureSseConnection(true);
      this.reconcilePollers(true);
    }
    return this.freshness.getState();
  }

  tick(now = this.now()): FreshnessState {
    const next = this.freshness.tick(now);
    this.callbacks.onFreshness?.(next);
    return next;
  }

  async runPollJob(job: PollJobSpec, signal?: AbortSignal): Promise<void> {
    if (this.inFlightPolls.has(job.id)) return;
    const effectiveSignal = signal ?? this.stopAbort?.signal;
    this.inFlightPolls.add(job.id);
    try {
      if (job.id === "decisions") {
        const queue = await this.api.json<DecisionQueueSnapshot>(job.path, undefined, effectiveSignal);
        if (effectiveSignal?.aborted) return;
        this.markSourceOk(job.id);
        this.callbacks.onDecisions?.(queue);
      } else if (job.id === "board") {
        const board = await this.api.json<BoardSnapshot>(job.path, undefined, effectiveSignal);
        if (effectiveSignal?.aborted) return;
        this.markSourceOk(job.id);
        this.callbacks.onBoard?.(board);
      } else if (job.id === "mission-progress" && job.missionId) {
        const page = await this.api.json<MissionProgressPage>(job.path, undefined, effectiveSignal);
        if (effectiveSignal?.aborted) return;
        this.missionCursors.set(job.missionId, page.cursor);
        this.markSourceOk(job.id);
        this.callbacks.onMissionProgress?.(job.missionId, page);
      } else if (job.id === "team-entries" && job.teamId) {
        const prior = this.teamEntryCaches.get(job.teamId) ?? createTeamEntrySyncCache();
        const synced = await syncTeamEntriesIncremental(this.api, job.teamId, prior, effectiveSignal);
        if (effectiveSignal?.aborted) return;
        this.teamEntryCaches.set(job.teamId, synced);
        this.markSourceOk(job.id);
        this.callbacks.onTeamEntries?.(job.teamId, synced);
      } else if (job.id === "resources") {
        const resources = await this.api.json<ResourcesSnapshot>(job.path, undefined, effectiveSignal);
        if (effectiveSignal?.aborted) return;
        this.markSourceOk(job.id);
        this.callbacks.onResources?.(resources);
      }
    } catch (error) {
      if (effectiveSignal?.aborted) return;
      if (job.id === "team-entries" && job.teamId && isTeamNotFoundError(error)) {
        this.teamEntryCaches.delete(job.teamId);
        this.callbacks.onTeamEntries?.(job.teamId, createTeamEntrySyncCache());
      }
      this.degradedSources.add(job.id);
      const next = this.freshness.syncError(this.now(), error instanceof Error ? error.message : "Poll request failed.");
      this.scheduleStaleTimer();
      this.callbacks.onFreshness?.(next);
    } finally {
      this.inFlightPolls.delete(job.id);
    }
  }

  private pruneDegradedSources(): void {
    const activeIds = new Set<string>(this.getPollPlan().map(job => job.id));
    for (const source of [...this.degradedSources]) {
      if (source !== "sse" && !activeIds.has(source)) this.degradedSources.delete(source);
    }
  }

  private markSourceOk(source: string): void {
    this.degradedSources.delete(source);
    this.pruneDegradedSources();
    if (this.degradedSources.size > 0) return;
    this.markSyncOk();
  }

  private markSyncOk(): void {
    const next = this.freshness.syncOk(this.now());
    this.clearStaleTimer();
    this.callbacks.onFreshness?.(next);
  }

  private clearSseReconnectTimer(): void {
    if (this.sseReconnectTimer !== null) {
      this.clearTimer(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
  }

  private scheduleSseReconnect(): void {
    if (!this.running || this.sseReconnectTimer !== null) return;
    const delayMs = Math.min(SSE_RECONNECT_MAX_MS, SSE_RECONNECT_BASE_MS * (2 ** Math.min(this.sseReconnectAttempt, 4)));
    this.sseReconnectAttempt += 1;
    this.sseReconnectTimer = this.setTimer(() => {
      this.sseReconnectTimer = null;
      if (this.running) this.ensureSseConnection(true);
    }, delayMs);
  }

  private clearStaleTimer(): void {
    if (this.staleTimer !== null) {
      this.clearTimer(this.staleTimer);
      this.staleTimer = null;
    }
  }

  private scheduleStaleTimer(): void {
    this.clearStaleTimer();
    const waitMs = this.freshness.msUntilStale(this.now());
    if (waitMs === null) return;
    this.staleTimer = this.setTimer(() => {
      this.staleTimer = null;
      this.tick(this.now());
    }, waitMs);
  }

  private ensureSseConnection(forceReconnect = false): void {
    const topics = buildLiveTopics(this.context);
    const signature = topics.join(",");
    if (!forceReconnect && this.sseAbort && signature === this.sseTopicSignature) return;
    this.clearSseReconnectTimer();
    this.sseAbort?.abort();
    this.sseTopicSignature = signature;
    const controller = new AbortController();
    this.sseAbort = controller;
    void this.consumeSse(topics, controller.signal);
  }

  private async consumeSse(topics: LiveTopic[], signal: AbortSignal): Promise<void> {
    const parser = new SseStreamParser();
    let closedByEvent = false;
    try {
      const response = await this.api.request(buildEventsPath(topics), undefined, signal, { Accept: "text/event-stream" }, "GET");
      if (!response.body) throw new Error("Live event stream body is unavailable.");
      if (signal.aborted || !this.running) {
        void response.body.cancel().catch(() => {});
        return;
      }
      this.sseLive = true;
      const reader = response.body.getReader();
      const onAbort = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        while (!signal.aborted && this.running) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            for (const event of parser.push(value)) {
              if (this.handleSseEvent(event)) {
                closedByEvent = true;
                break;
              }
            }
          }
          if (closedByEvent) {
            void reader.cancel().catch(() => {});
            break;
          }
        }
        if (!closedByEvent) {
          for (const event of parser.flush()) {
            if (this.handleSseEvent(event)) {
              closedByEvent = true;
              break;
            }
          }
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        void reader.cancel().catch(() => {});
      }
      if (!closedByEvent && !signal.aborted && this.running) this.handleSseDrop("Live event stream closed.");
    } catch (error) {
      if (!closedByEvent && !signal.aborted && this.running) {
        this.handleSseDrop(error instanceof Error ? error.message : "Live event stream failed.");
      }
    }
  }

  private handleSseDrop(message: string): void {
    this.sseLive = false;
    this.sseAbort = null;
    this.degradedSources.add("sse");
    const next = this.freshness.sseDrop(this.now(), message);
    this.scheduleStaleTimer();
    this.scheduleSseReconnect();
    this.callbacks.onFreshness?.(next);
  }

  private handleSseEvent(event: ParsedSseEvent): boolean {
    if (event.kind === "comment") {
      this.sseReconnectAttempt = 0;
      this.markSourceOk("sse");
      return false;
    }
    if (event.kind === "close") {
      this.handleSseDrop(`Stream closed (${event.reason}).`);
      return true;
    }
    if (event.kind === "update") {
      this.sseReconnectAttempt = 0;
      this.markSourceOk("sse");
      this.callbacks.onSseUpdate?.(event.update);
      if (event.update.topic === "refetch") {
        for (const job of this.getPollPlan()) {
          if (job.id === "board" || job.id === "decisions") void this.runPollJob(job);
        }
      }
    }
    return false;
  }

  private reconcilePollers(immediate: boolean): void {
    const plan = this.getPollPlan();
    const desired = new Map(plan.map(job => [job.id, job]));
    for (const [id, active] of this.pollTimers) {
      const next = desired.get(id);
      const nextKey = next ? `${next.intervalMs}:${next.teamId ?? ""}:${next.missionId ?? ""}` : "";
      if (!next || nextKey !== active.key) {
        this.clearTimer(active.handle);
        this.pollTimers.delete(id);
      }
    }
    for (const job of plan) {
      const key = `${job.intervalMs}:${job.teamId ?? ""}:${job.missionId ?? ""}`;
      if (immediate) {
        const existing = this.pollTimers.get(job.id);
        if (existing) {
          this.clearTimer(existing.handle);
          this.pollTimers.delete(job.id);
        }
        void this.runPollJob(job).finally(() => {
          if (!this.running) return;
          const currentJob = this.getPollPlan().find(item => item.id === job.id);
          if (!currentJob) return;
          const currentKey = `${currentJob.intervalMs}:${currentJob.teamId ?? ""}:${currentJob.missionId ?? ""}`;
          this.scheduleNextPoll(job.id, currentKey, currentJob.intervalMs);
        });
      } else if (!this.pollTimers.has(job.id)) {
        this.scheduleNextPoll(job.id, key, job.intervalMs);
      }
    }
  }

  private scheduleNextPoll(id: PollJobId, key: string, intervalMs: number): void {
    const existing = this.pollTimers.get(id);
    if (existing) {
      this.clearTimer(existing.handle);
      this.pollTimers.delete(id);
    }
    if (!this.running) return;
    const handle = this.setTimer(() => {
      this.pollTimers.delete(id);
      if (!this.running) return;
      const currentJob = this.getPollPlan().find(job => job.id === id);
      if (!currentJob) return;
      const currentKey = `${currentJob.intervalMs}:${currentJob.teamId ?? ""}:${currentJob.missionId ?? ""}`;
      void this.runPollJob(currentJob).finally(() => {
        if (this.running) this.scheduleNextPoll(id, currentKey, currentJob.intervalMs);
      });
    }, intervalMs);
    this.pollTimers.set(id, { handle, intervalMs, key });
  }
}
