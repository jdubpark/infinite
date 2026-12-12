import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  api,
  connectionKey,
  conversationSnapshot,
  type ActiveConversationTurn,
  type ChatMessage,
  type Connection,
  type ConversationSnapshot,
  type MessagesPage,
  type PendingConversationRequest,
} from "../../api/client";
import { useLive } from "../../api/useLive";
import { conversationActivity, shouldRefreshConversation, type ConversationActivity } from "./liveState";
import { theme } from "../../theme";

export const CONVERSATION_MESSAGE_LIMIT = 500;
export const FALLBACK_MAX_BATCHES = 12;
export const CONVERSATION_FRESHNESS_GRACE_MS = 3000;

export type ConversationSyncState = {
  sessionKey: string;
  snapshotSeq: number;
  historyCursor: string | number;
  eventCursor: number;
  messages: ChatMessage[];
  pendingRequests: PendingConversationRequest[];
  activeTurn: ActiveConversationTurn | null;
  source: "transcript" | "recording" | "";
  available: boolean;
  lastSyncedSeq: number;
  observedSeq: number;
  behindSinceMs: number | null;
  fallbackMore: boolean;
};

export function conversationSessionKey(
  connection: Pick<Connection, "id" | "url" | "relay">,
  id: string,
): string {
  return `${connectionKey(connection)}:${id}`;
}

export function createConversationState(sessionKey: string): ConversationSyncState {
  return {
    sessionKey,
    snapshotSeq: 0,
    historyCursor: "",
    eventCursor: 0,
    messages: [],
    pendingRequests: [],
    activeTurn: null,
    source: "",
    available: false,
    lastSyncedSeq: 0,
    observedSeq: 0,
    behindSinceMs: null,
    fallbackMore: false,
  };
}

export function ensureConversationState(
  state: ConversationSyncState,
  sessionKey: string,
): ConversationSyncState {
  return state.sessionKey === sessionKey ? state : createConversationState(sessionKey);
}

export function mergeConversationMessages(
  existing: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): ChatMessage[] {
  const merged = new Map<string, ChatMessage>();
  for (const message of existing) merged.set(message.id, message);
  for (const message of incoming) merged.set(message.id, message);
  return [...merged.values()].slice(-CONVERSATION_MESSAGE_LIMIT);
}

export function applyConversationSnapshot(
  state: ConversationSyncState,
  snapshot: ConversationSnapshot,
  expectedKey: string,
): ConversationSyncState {
  if (state.sessionKey !== expectedKey) return state;
  const messages = snapshot.mode === "snapshot"
    ? mergeConversationMessages([], snapshot.messages)
    : mergeConversationMessages(state.messages, snapshot.messages);
  const snapshotSeq = snapshot.mode === "snapshot"
    ? snapshot.snapshotSequence
    : Math.max(state.snapshotSeq, snapshot.snapshotSequence);
  const lastSyncedSeq = snapshot.mode === "snapshot"
    ? snapshotSeq
    : Math.max(state.lastSyncedSeq, snapshotSeq);
  const observedSeq = Math.max(state.observedSeq, lastSyncedSeq);
  return {
    ...state,
    snapshotSeq,
    historyCursor: snapshot.historyCursor ?? state.historyCursor,
    messages,
    pendingRequests: snapshot.pendingRequests,
    activeTurn: snapshot.activeTurn,
    source: snapshot.source,
    available: snapshot.available,
    lastSyncedSeq,
    observedSeq,
    behindSinceMs: observedSeq > lastSyncedSeq ? state.behindSinceMs : null,
    fallbackMore: snapshot.synchronized === false,
  };
}

export function applyFallbackMessagesPage(
  state: ConversationSyncState,
  page: MessagesPage,
  expectedKey: string,
): ConversationSyncState {
  if (state.sessionKey !== expectedKey) return state;
  const source = page.source === "recording"
    ? "recording"
    : page.source === "transcript"
      ? "transcript"
      : state.source;
  return {
    ...state,
    historyCursor: page.cursor,
    messages: mergeConversationMessages(state.messages, page.messages),
    source,
    available: page.available ?? state.available,
    fallbackMore: Boolean(page.more),
  };
}

export function markObservedSessionSeq(
  state: ConversationSyncState,
  seq: number,
  expectedKey: string,
  nowMs = Date.now(),
): ConversationSyncState {
  if (state.sessionKey !== expectedKey || !Number.isFinite(seq)) return state;
  const observedSeq = Math.max(state.observedSeq, seq);
  const behind = observedSeq > state.lastSyncedSeq;
  return {
    ...state,
    observedSeq,
    behindSinceMs: behind ? (state.behindSinceMs ?? nowMs) : null,
  };
}

export function isConversationBehind(
  state: Pick<ConversationSyncState, "lastSyncedSeq" | "observedSeq">,
): boolean {
  return state.observedSeq > state.lastSyncedSeq;
}

export function isConversationFreshnessStale(
  state: Pick<ConversationSyncState, "lastSyncedSeq" | "observedSeq" | "behindSinceMs">,
  nowMs: number,
  graceMs = CONVERSATION_FRESHNESS_GRACE_MS,
): boolean {
  if (state.observedSeq <= state.lastSyncedSeq || state.behindSinceMs === null) return false;
  return nowMs - state.behindSinceMs >= graceMs;
}

export function isNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { status?: unknown }).status === 404);
}

export function isSnapshotUnsupportedError(error: unknown): boolean {
  if (isNotFoundError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof record.message === "string" ? record.message : "";
  if (message.startsWith("Unexpected request:")) return true;
  if (record.status !== 403) return false;
  return record.code === "remote-endpoint-denied"
    || /not available remotely|remote-endpoint-denied|unavailable through remote/i.test(message);
}

export function commitConversationLoad(params: {
  current: ConversationSyncState;
  next: ConversationSyncState;
  targetKey: string;
  loadGen: number;
  applied: { sessionKey: string; gen: number };
  nowMs?: number;
}): { applied: boolean; state: ConversationSyncState; behind: boolean } {
  if (params.current.sessionKey !== params.targetKey) {
    return { applied: false, state: params.current, behind: isConversationBehind(params.current) };
  }
  if (params.applied.sessionKey === params.targetKey && params.loadGen <= params.applied.gen) {
    return { applied: false, state: params.current, behind: isConversationBehind(params.current) };
  }
  const observedSeq = Math.max(params.next.observedSeq, params.current.observedSeq);
  const behind = observedSeq > params.next.lastSyncedSeq;
  const mergedState: ConversationSyncState = {
    ...params.next,
    eventCursor: Math.max(params.next.eventCursor, params.current.eventCursor),
    observedSeq,
    behindSinceMs: behind ? (params.current.behindSinceMs ?? params.next.behindSinceMs ?? (params.nowMs ?? Date.now())) : null,
  };
  params.applied.sessionKey = params.targetKey;
  params.applied.gen = params.loadGen;
  return { applied: true, state: mergedState, behind };
}

export async function loadConversationWithFallback(params: {
  state: ConversationSyncState;
  sessionKey: string;
  fetchSnapshot: (afterSequence: number, limit: number) => Promise<ConversationSnapshot>;
  fetchMessages: (cursor: string | number, limit: number) => Promise<MessagesPage>;
  limit?: number;
  maxFallbackBatches?: number;
  getCurrentSessionKey?: () => string;
  isLoadCurrent?: () => boolean;
}): Promise<ConversationSyncState> {
  const limit = params.limit ?? 100;
  const maxBatches = params.maxFallbackBatches ?? FALLBACK_MAX_BATCHES;
  const base = ensureConversationState(params.state, params.sessionKey);
  const stillCurrent = () => (!params.getCurrentSessionKey || params.getCurrentSessionKey() === params.sessionKey)
    && (!params.isLoadCurrent || params.isLoadCurrent());
  try {
    const snapshot = await params.fetchSnapshot(base.snapshotSeq, limit);
    if (!stillCurrent()) {
      return base;
    }
    return applyConversationSnapshot(base, snapshot, params.sessionKey);
  } catch (error) {
    if (!isSnapshotUnsupportedError(error)) throw error;
    let next = base;
    let batches = 0;
    let more = true;
    while (more && batches < maxBatches) {
      const page = await params.fetchMessages(next.historyCursor, limit);
      if (!stillCurrent()) {
        return next;
      }
      batches += 1;
      next = applyFallbackMessagesPage(next, page, params.sessionKey);
      more = Boolean(page.more);
    }
    if (!more && next.observedSeq > next.lastSyncedSeq) {
      next = { ...next, lastSyncedSeq: next.observedSeq, behindSinceMs: null };
    }
    return next;
  }
}

const time = (ts: string) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function pendingKindLabel(req: PendingConversationRequest): string {
  if (req.destructive) return "Destructive request";
  if (req.kind === "permission") return "Approval needed";
  if (req.kind === "question") return "Question";
  if (req.kind === "elicitation") return "Input needed";
  if (req.kind === "yes-no") return "Confirmation";
  return "Decision needed";
}

export function Conversation({
  connection,
  id,
  sessionSeq,
  onStaleChange,
}: {
  connection: Connection;
  id: string;
  sessionSeq?: number;
  onStaleChange?: (stale: boolean) => void;
}) {
  const sessionKey = conversationSessionKey(connection, id);
  const stateRef = useRef<ConversationSyncState>(createConversationState(sessionKey));
  const activityRef = useRef<{ sessionKey: string; value: ConversationActivity | null }>({
    sessionKey,
    value: null,
  });
  const loadGenerationRef = useRef(0);
  const appliedGenerationRef = useRef<{ sessionKey: string; gen: number }>({ sessionKey, gen: 0 });
  const [behindState, setBehindState] = useState<{ sessionKey: string; since: number | null }>({
    sessionKey,
    since: null,
  });
  const [behindStaleKey, setBehindStaleKey] = useState<string | null>(null);

  const syncScope = () => {
    if (stateRef.current.sessionKey !== sessionKey) {
      stateRef.current = createConversationState(sessionKey);
      appliedGenerationRef.current = { sessionKey, gen: loadGenerationRef.current };
    }
    if (activityRef.current.sessionKey !== sessionKey) {
      activityRef.current = { sessionKey, value: null };
    }
  };

  const { data, loading, stale, refresh } = useLive<ConversationSyncState>(connection, {
    topics: [`session/${id}`],
    intervalMs: 15000,
    deps: [sessionKey],
    after: () => {
      syncScope();
      return stateRef.current.eventCursor;
    },
    refreshOnEvent(topic, payload) {
      if (topic !== `session/${id}`) return false;
      syncScope();
      const previous = activityRef.current.value;
      const refresh = shouldRefreshConversation(previous, payload);
      activityRef.current = { sessionKey, value: conversationActivity(payload) };
      const incomingSeq = (payload as { state?: { seq?: unknown } } | null)?.state?.seq;
      if (typeof incomingSeq === "number" && incomingSeq > stateRef.current.lastSyncedSeq) {
        return true;
      }
      return refresh;
    },
    async load() {
      syncScope();
      const targetKey = sessionKey;
      const loadGen = ++loadGenerationRef.current;
      const initial = stateRef.current;
      const next = await loadConversationWithFallback({
        state: initial,
        sessionKey: targetKey,
        fetchSnapshot: (afterSequence, limit) => conversationSnapshot(connection, id, afterSequence, limit),
        fetchMessages: (cursor, limit) => api<MessagesPage>(
          connection,
          `/sessions/${encodeURIComponent(id)}/messages?limit=${limit}${cursor === "" ? "" : `&after=${encodeURIComponent(String(cursor))}`}`,
        ),
        getCurrentSessionKey: () => stateRef.current.sessionKey,
        isLoadCurrent: () => stateRef.current.sessionKey === targetKey
          && !(appliedGenerationRef.current.sessionKey === targetKey && loadGen <= appliedGenerationRef.current.gen),
      });
      const committed = commitConversationLoad({
        current: stateRef.current,
        next,
        targetKey,
        loadGen,
        applied: appliedGenerationRef.current,
      });
      if (!committed.applied) {
        return stateRef.current;
      }
      stateRef.current = committed.state;
      setBehindState(prev => {
        if (!committed.behind) {
          return prev.sessionKey === targetKey && prev.since === null ? prev : { sessionKey: targetKey, since: null };
        }
        return prev.sessionKey === targetKey && prev.since !== null ? prev : { sessionKey: targetKey, since: committed.state.behindSinceMs };
      });
      return committed.state;
    },
    select(topic, payload, previous) {
      if (topic !== `session/${id}`) return;
      syncScope();
      const typed = payload as { events?: { cursor?: number }; state?: { seq?: unknown } } | null;
      const cursor = typed?.events?.cursor;
      if (typeof cursor === "number") {
        stateRef.current = {
          ...stateRef.current,
          eventCursor: Math.max(stateRef.current.eventCursor, cursor),
        };
      }
      const nextSeq = typed?.state?.seq;
      if (typeof nextSeq === "number") {
        stateRef.current = markObservedSessionSeq(stateRef.current, nextSeq, sessionKey);
        if (isConversationBehind(stateRef.current)) {
          const since = stateRef.current.behindSinceMs ?? Date.now();
          setBehindState(prev => (
            prev.sessionKey === sessionKey && prev.since !== null ? prev : { sessionKey, since }
          ));
        }
      }
      return previous?.sessionKey === sessionKey ? previous : undefined;
    },
  });

  useEffect(() => {
    if (stateRef.current.sessionKey !== sessionKey) {
      stateRef.current = createConversationState(sessionKey);
      appliedGenerationRef.current = { sessionKey, gen: loadGenerationRef.current };
    }
    if (activityRef.current.sessionKey !== sessionKey) {
      activityRef.current = { sessionKey, value: null };
    }
    if (typeof sessionSeq === "number") {
      stateRef.current = markObservedSessionSeq(stateRef.current, sessionSeq, sessionKey);
      if (isConversationBehind(stateRef.current)) {
        const since = stateRef.current.behindSinceMs ?? Date.now();
        setBehindState(prev => (
          prev.sessionKey === sessionKey && prev.since !== null ? prev : { sessionKey, since }
        ));
      }
    }
  }, [sessionKey, sessionSeq]);

  const activeBehindSince = behindState.sessionKey === sessionKey ? behindState.since : null;
  useEffect(() => {
    if (activeBehindSince === null) return;
    const remaining = Math.max(0, CONVERSATION_FRESHNESS_GRACE_MS - (Date.now() - activeBehindSince));
    const timer = setTimeout(() => setBehindStaleKey(sessionKey), remaining);
    return () => clearTimeout(timer);
  }, [activeBehindSince, sessionKey]);

  const freshnessStale = activeBehindSince !== null && behindStaleKey === sessionKey;
  const effectiveStale = stale || freshnessStale;
  useEffect(() => { onStaleChange?.(effectiveStale); }, [onStaleChange, effectiveStale]);

  const view = data?.sessionKey === sessionKey ? data : null;
  const fallbackMore = view?.fallbackMore ?? false;
  const fallbackCursor = view?.historyCursor ?? "";
  const fallbackSeq = view?.snapshotSeq ?? 0;
  useEffect(() => {
    if (!fallbackMore) return;
    const timer = setTimeout(() => { refresh(); }, 40);
    return () => clearTimeout(timer);
  }, [fallbackMore, fallbackCursor, fallbackSeq, sessionKey, refresh]);
  const messages = view?.messages ?? [];
  const pendingRequests = view?.pendingRequests ?? [];
  const behindSync = Boolean(view && isConversationBehind(view));

  return <View style={s.list}>
    <Text style={s.note}>
      {view?.source === "recording" ? "From the recording · full output in Terminal" : "Provider conversation"}
      {behindSync ? " · catching up" : ""}
    </Text>
    {pendingRequests.length > 0 ? <View style={s.pendingList} accessibilityLabel="Open requests">
      {pendingRequests.map(req => <View key={req.promptId} style={[s.pendingCard, req.destructive && s.pendingDestructive]}>
        <View style={s.pendingHead}>
          <Text style={[s.pendingKind, req.destructive && s.pendingKindDestructive]}>
            {pendingKindLabel(req)}{req.tool ? ` · ${req.tool}` : ""}
          </Text>
          <Text style={s.pendingTime}>{time(req.since)}</Text>
        </View>
        <Text style={s.pendingTitle}>{req.title}</Text>
        {req.detail ? <Text selectable style={s.pendingDetail} numberOfLines={5}>{req.detail}</Text> : null}
        {req.options.length > 0 ? <Text style={s.pendingOptions}>
          Options: {req.options.map(option => option.label).join(" · ")}
        </Text> : null}
        {req.acceptsText ? <Text style={s.pendingOptions}>Accepts text reply</Text> : null}
      </View>)}
    </View> : null}
    {messages.map(message => {
      const mine = message.role === "user";
      const who = message.toolName || (message.role === "assistant" ? "Agent" : mine ? "You" : message.role);
      return <View key={message.id} style={[s.message, mine ? s.mine : s.theirs]}>
        <Text style={s.role}>{who}{message.ts ? ` · ${time(message.ts)}` : ""}</Text>
        <Text selectable style={s.text}>{message.text}</Text>
      </View>;
    })}
    {!messages.length ? <Text style={s.note}>{loading ? "Loading conversation…" : "No structured messages are available yet. Open Terminal to see the session output."}</Text> : null}
  </View>;
}

const s = StyleSheet.create({
  list: { gap: 6, paddingVertical: 6 },
  note: { fontSize: 12, lineHeight: 18, color: theme.colors.mutedInk, marginBottom: 2 },
  pendingList: { gap: 8, marginBottom: 4 },
  pendingCard: {
    padding: 12,
    borderRadius: theme.radius.card,
    backgroundColor: theme.colors.warningSurface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.fieldRule,
    gap: 4,
  },
  pendingDestructive: { borderColor: theme.colors.error },
  pendingHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  pendingKind: { fontSize: 11, fontWeight: "700", color: theme.colors.warningInk },
  pendingKindDestructive: { color: theme.colors.error },
  pendingTime: { fontSize: 11, color: theme.colors.mutedInk },
  pendingTitle: { fontSize: 14, lineHeight: 19, fontWeight: "600", color: theme.colors.ink },
  pendingDetail: { fontSize: 12, lineHeight: 17, fontFamily: theme.mono, color: theme.colors.ink },
  pendingOptions: { fontSize: 12, lineHeight: 17, color: theme.colors.secondaryInk },
  message: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 16, gap: 2, maxWidth: "92%" },
  theirs: { alignSelf: "flex-start", backgroundColor: theme.colors.secondarySurface, borderBottomLeftRadius: 5 },
  mine: { alignSelf: "flex-end", backgroundColor: theme.colors.selectedRow, borderBottomRightRadius: 5 },
  role: { fontSize: 11, lineHeight: 14, color: theme.colors.mutedInk, fontWeight: "600" },
  text: { fontSize: 14, lineHeight: 21, color: theme.colors.ink },
});
