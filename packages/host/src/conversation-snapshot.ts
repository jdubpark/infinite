import type { Attention } from "@infinite/attention";
import { ContentError, type ChatMessage } from "./session-content.js";
import type { Event, Session, WorkerState } from "./types.js";
import {
  CONVERSATION_EVENT_TYPES,
  type ActiveConversationTurn,
  type CommandOutputSummary,
  type ConversationSnapshot,
  type PendingConversationRequest,
} from "./wave-p0-types.js";

export const DEFAULT_SNAPSHOT_LIMIT = 100;
export const MAX_SNAPSHOT_LIMIT = 200;
export const DELTA_MAX_MESSAGES = 128;
export const DELTA_MAX_BYTES = 256 * 1024;
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
export const MAX_CACHED_SESSIONS = 64;
export const CACHE_MAX_MESSAGES = 400;
const EVENT_DRAIN_PAGE_LIMIT = 256;
export const EVENT_DRAIN_MAX_PAGES = 4096;

interface CachedSessionState {
  key: string;
  createdAt: string;
  initialPrompt: string;
  available: boolean;
  highWaterCursor: number;
  snapshot?: {
    cursor: number;
    messages: ChatMessage[];
    hasEarlier: boolean;
  };
}

export class ConversationSnapshotCache {
  private readonly entries = new Map<string, CachedSessionState>();

  constructor(
    readonly maxSessions = MAX_CACHED_SESSIONS,
    readonly maxMessages = CACHE_MAX_MESSAGES,
  ) {
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
      throw new RangeError("maxSessions must be a positive safe integer");
    }
    if (!Number.isSafeInteger(maxMessages) || maxMessages < MAX_SNAPSHOT_LIMIT) {
      throw new RangeError("maxMessages must be at least MAX_SNAPSHOT_LIMIT");
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): CachedSessionState | undefined {
    const existing = this.entries.get(key);
    if (!existing) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(entry: CachedSessionState): void {
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

const defaultSnapshotCache = new ConversationSnapshotCache();

export interface ConversationEventsSource {
  events(
    id: string,
    after: number,
    limit: number,
    types?: Set<string>,
  ): { events: Event[]; cursor: number; more: boolean };
}

export interface BuildConversationSnapshotOptions {
  afterSequence?: number;
  limit?: number;
  commandOutput?: CommandOutputSummary;
  cache?: ConversationSnapshotCache;
}

export interface CmuxSnapshotMessage {
  id: string;
  role: ChatMessage["role"];
  text: string;
  toolName?: string;
  ts?: string;
  seq?: number;
}

export interface BuildCmuxConversationSnapshotInput {
  session: Pick<Session, "id" | "runtime">;
  messages: readonly CmuxSnapshotMessage[];
  cursor: string;
  more: boolean;
  state?: Pick<WorkerState, "seq" | "attention" | "runtime">;
  afterSequence?: number;
  limit?: number;
  commandOutput?: CommandOutputSummary;
}

function validateAfterSequence(value: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ContentError("Invalid conversation sequence cursor", 400);
  }
  return value;
}

function validateSnapshotLimit(value: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_SNAPSHOT_LIMIT
  ) {
    throw new ContentError("Invalid conversation snapshot limit", 400);
  }
  return value;
}

export function parseAfterSequence(raw: string | null | undefined): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "string" || !/^\d{1,16}$/.test(raw)) {
    throw new ContentError("Invalid conversation sequence cursor", 400);
  }
  return validateAfterSequence(Number(raw));
}

export function parseSnapshotLimit(
  raw: string | null | undefined,
  fallback = DEFAULT_SNAPSHOT_LIMIT,
): number {
  const defaultLimit = validateSnapshotLimit(fallback);
  if (raw === undefined || raw === null) return defaultLimit;
  if (typeof raw !== "string" || !/^\d{1,16}$/.test(raw)) {
    throw new ContentError("Invalid conversation snapshot limit", 400);
  }
  return validateSnapshotLimit(Number(raw));
}

export function extractPendingRequests(
  attention: Attention | undefined,
): PendingConversationRequest[] {
  if (attention?.state !== "needs-you" || !attention.prompt) {
    return [];
  }
  return [
    {
      promptId: attention.prompt.id,
      kind: attention.prompt.kind,
      title: attention.prompt.title,
      ...(attention.prompt.detail ? { detail: attention.prompt.detail } : {}),
      options: attention.prompt.options,
      acceptsText: attention.prompt.acceptsText,
      ...(attention.prompt.destructive ? { destructive: true } : {}),
      ...(attention.prompt.tool?.name ? { tool: attention.prompt.tool.name } : {}),
      since: attention.since,
    },
  ];
}

export function extractActiveTurn(
  attention: Attention | undefined,
): ActiveConversationTurn | null {
  if (!attention) return null;
  return {
    working: attention.state === "working",
    state: attention.state,
    since: attention.since,
    now: attention.now,
    lastActivityAt: attention.lastActivityAt,
    ...("lastTool" in attention && attention.lastTool
      ? { lastTool: attention.lastTool }
      : {}),
  };
}

function appendEventMessages(
  messages: ChatMessage[],
  events: readonly Event[],
  transcript: boolean,
): void {
  for (const event of events) {
    const data = event.data;
    if (event.type === "message") {
      if (
        typeof data.text !== "string" ||
        typeof data.role !== "string" ||
        !["user", "assistant", "tool"].includes(data.role)
      ) {
        continue;
      }
      messages.push({
        id:
          typeof data.id === "string"
            ? `message:${data.id}`
            : `message:${event.seq}`,
        role: data.role as ChatMessage["role"],
        text: data.text,
        ...(typeof data.toolName === "string" ? { toolName: data.toolName } : {}),
        ts: typeof data.ts === "string" ? data.ts : event.at,
        seq: event.seq,
      });
    } else if (transcript) {
      continue;
    } else if (
      event.type === "input-result" &&
      data.state === "delivered" &&
      typeof data.message === "string"
    ) {
      messages.push({
        id: `input:${event.seq}`,
        role: "user",
        text: data.message,
        ts: event.at,
        seq: event.seq,
      });
    } else if (
      event.type === "signal" &&
      data.kind === "turn-end" &&
      typeof data.message === "string" &&
      data.message.trim()
    ) {
      messages.push({
        id: `reply:${event.seq}`,
        role: "assistant",
        text: data.message,
        ts: event.at,
        seq: event.seq,
      });
    } else if (
      event.type === "signal" &&
      data.kind === "tool-start" &&
      typeof data.tool === "string"
    ) {
      messages.push({
        id: `tool:${event.seq}`,
        role: "tool",
        toolName: data.tool,
        text: data.tool,
        ts: event.at,
        seq: event.seq,
      });
    }
  }
}

function parseCmuxCursorSeq(cursor: string): number {
  const match = /^(\d{1,16})(?::\d{1,16})?$/.exec(cursor);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

interface DrainResult {
  messages: ChatMessage[];
  lastCursor: number;
  stillMore: boolean;
}

function drainConversationEvents(
  eventsSource: ConversationEventsSource,
  sessionId: string,
  startCursor: number,
  transcript: boolean,
  maxPages: number,
): DrainResult {
  const messages: ChatMessage[] = [];
  const eventTypes = new Set(CONVERSATION_EVENT_TYPES);
  let cursor = startCursor;
  let lastCursor = startCursor;
  let pages = 0;
  let stillMore = false;
  for (;;) {
    const page = eventsSource.events(
      sessionId,
      cursor,
      EVENT_DRAIN_PAGE_LIMIT,
      eventTypes,
    );
    const filtered = page.events.filter((event) => event.seq > cursor);
    appendEventMessages(messages, filtered, transcript);
    const pageMaxEventSeq = filtered.reduce((max, event) => Math.max(max, event.seq), 0);
    const effectiveCursor = Math.max(page.cursor, pageMaxEventSeq);
    lastCursor = Math.max(lastCursor, effectiveCursor);
    pages += 1;
    if (!page.more) {
      stillMore = false;
      break;
    }
    if (pages >= maxPages || effectiveCursor <= cursor) {
      stillMore = true;
      break;
    }
    cursor = effectiveCursor;
  }
  return { messages, lastCursor, stillMore };
}

function retainLatestMessages(
  messages: readonly ChatMessage[],
  priorHasEarlier: boolean,
  maxMessages: number,
): { messages: ChatMessage[]; hasEarlier: boolean } {
  if (messages.length <= maxMessages) {
    return { messages: [...messages], hasEarlier: priorHasEarlier };
  }
  return {
    messages: messages.slice(-maxMessages),
    hasEarlier: true,
  };
}

function safeUtf16Prefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return "";
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateTextForJsonBudget(text: string, maxJsonStringBytes: number): string {
  if (maxJsonStringBytes <= 2) return "";
  if (Buffer.byteLength(JSON.stringify(text), "utf8") <= maxJsonStringBytes) {
    return text;
  }
  let lo = 0;
  let hi = text.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = safeUtf16Prefix(text, mid);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxJsonStringBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function fitSnapshotToMaxBytes(
  base: Omit<ConversationSnapshot, "messages" | "historyCursor">,
  allMessages: readonly ChatMessage[],
  limit: number,
  priorHasEarlier: boolean,
  moreHint: boolean,
  cursorHint: string,
): ConversationSnapshot {
  const computeHistoryCursor = (
    firstMessage: ChatMessage | undefined,
    keptCount: number,
  ): string | null => {
    const truncatedByWindow = priorHasEarlier || allMessages.length > keptCount;
    if (truncatedByWindow) {
      const firstIncludedSeq = firstMessage?.seq ?? 0;
      return firstIncludedSeq > 1 ? String(firstIncludedSeq - 1) : "0";
    }
    return moreHint ? cursorHint || "0" : null;
  };

  const window = allMessages.slice(-limit);
  if (window.length === 0) {
    return {
      ...base,
      messages: [],
      historyCursor: computeHistoryCursor(undefined, 0),
    };
  }

  const msgBytes = window.map((msg) => Buffer.byteLength(JSON.stringify(msg), "utf8"));
  let totalMsgPayloadBytes = msgBytes.reduce((sum, n) => sum + n, 0);
  const emptyNullBytes = Buffer.byteLength(
    JSON.stringify({ ...base, messages: [], historyCursor: null }),
    "utf8",
  );
  const fixedEnvelopeBytes = emptyNullBytes - 6;

  let dropIdx = 0;
  let remainingCount = window.length;
  while (remainingCount > 1) {
    const cursor = computeHistoryCursor(window[dropIdx], remainingCount);
    const cursorJsonBytes = cursor === null ? 4 : 2 + Buffer.byteLength(cursor, "utf8");
    const windowJsonBytes = 2 + totalMsgPayloadBytes + Math.max(0, remainingCount - 1);
    const totalSnapshotBytes = fixedEnvelopeBytes + cursorJsonBytes + windowJsonBytes;
    if (windowJsonBytes <= MAX_SNAPSHOT_BYTES && totalSnapshotBytes <= MAX_SNAPSHOT_BYTES) {
      break;
    }
    totalMsgPayloadBytes -= msgBytes[dropIdx]!;
    dropIdx += 1;
    remainingCount -= 1;
  }

  const kept = dropIdx > 0 ? window.slice(dropIdx) : window;
  let historyCursor = computeHistoryCursor(kept[0], kept.length);
  let snapshot: ConversationSnapshot = {
    ...base,
    messages: kept,
    historyCursor,
  };

  while (
    kept.length > 1 &&
    (Buffer.byteLength(JSON.stringify(kept), "utf8") > MAX_SNAPSHOT_BYTES ||
      Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_BYTES)
  ) {
    kept.shift();
    historyCursor = computeHistoryCursor(kept[0], kept.length);
    snapshot = {
      ...base,
      messages: kept,
      historyCursor,
    };
  }

  if (kept.length === 1) {
    const currentSnapshotBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    const currentWindowBytes = Buffer.byteLength(JSON.stringify(kept), "utf8");
    if (currentSnapshotBytes > MAX_SNAPSHOT_BYTES || currentWindowBytes > MAX_SNAPSHOT_BYTES) {
      const msg = kept[0]!;
      const emptyMsgSnapshotBytes = Buffer.byteLength(
        JSON.stringify({
          ...base,
          messages: [{ ...msg, text: "" }],
          historyCursor,
        }),
        "utf8",
      );
      const emptyMsgWindowBytes = Buffer.byteLength(
        JSON.stringify([{ ...msg, text: "" }]),
        "utf8",
      );
      const maxJsonStringBytes = Math.min(
        MAX_SNAPSHOT_BYTES - emptyMsgSnapshotBytes + 2,
        MAX_SNAPSHOT_BYTES - emptyMsgWindowBytes + 2,
      );
      const truncatedText = truncateTextForJsonBudget(msg.text, maxJsonStringBytes);
      snapshot = {
        ...base,
        messages: [{ ...msg, text: truncatedText }],
        historyCursor,
      };
    }
  }

  return snapshot;
}

export function buildConversationSnapshot(
  eventsSource: ConversationEventsSource,
  session: Pick<Session, "id" | "initialPrompt" | "createdAt" | "runtime">,
  state: Pick<WorkerState, "seq" | "attention" | "capabilities" | "runtime"> | undefined,
  options?: BuildConversationSnapshotOptions,
): ConversationSnapshot {
  const afterSequence = validateAfterSequence(options?.afterSequence ?? 0);
  const limit = validateSnapshotLimit(options?.limit ?? DEFAULT_SNAPSHOT_LIMIT);
  const transcript = Boolean(state?.capabilities?.transcript);
  const runtimeId = state?.runtime?.id ?? session.runtime?.id;
  const activeTurn = extractActiveTurn(state?.attention);
  const pendingRequests = extractPendingRequests(state?.attention);
  const source = transcript ? "transcript" : "recording";
  const cache = options?.cache ?? defaultSnapshotCache;
  const cacheKey = `${session.id}\0${runtimeId ?? ""}\0${transcript ? "1" : "0"}`;
  const targetSeq = state?.seq;

  let cached = cache.get(cacheKey);
  if (
    cached &&
    (cached.createdAt !== session.createdAt ||
      cached.initialPrompt !== (session.initialPrompt ?? "") ||
      (targetSeq !== undefined &&
        (cached.highWaterCursor > targetSeq ||
          (cached.snapshot !== undefined && cached.snapshot.cursor > targetSeq))))
  ) {
    cache.delete(cacheKey);
    cached = undefined;
  }

  const makeDelta = (
    snapshotSequence: number,
    deltaMessages: ChatMessage[],
    available: boolean,
    synchronized = true,
  ): ConversationSnapshot => ({
    sessionId: session.id,
    ...(runtimeId ? { runtimeId } : {}),
    snapshotSequence,
    mode: "delta",
    synchronized,
    messages: deltaMessages,
    activeTurn,
    pendingRequests,
    historyCursor: null,
    source,
    available,
    ...(options?.commandOutput !== undefined
      ? { commandOutput: options.commandOutput }
      : {}),
  });

  const makeSnapshot = (
    snapshotSequence: number,
    messages: readonly ChatMessage[],
    hasEarlier: boolean,
    available: boolean,
    synchronized = true,
  ): ConversationSnapshot =>
    fitSnapshotToMaxBytes(
      {
        sessionId: session.id,
        ...(runtimeId ? { runtimeId } : {}),
        snapshotSequence,
        mode: "snapshot",
        synchronized,
        activeTurn,
        pendingRequests,
        source,
        available,
        ...(options?.commandOutput !== undefined
          ? { commandOutput: options.commandOutput }
          : {}),
      },
      messages,
      limit,
      hasEarlier,
      false,
      "",
    );

  if (
    afterSequence > 0 &&
    (targetSeq === undefined || afterSequence <= targetSeq)
  ) {
    const canUseCachedSnapshot =
      cached?.snapshot !== undefined &&
      cached.snapshot.cursor >= afterSequence &&
      (!cached.snapshot.hasEarlier ||
        (cached.snapshot.messages[0]?.seq !== undefined &&
          cached.snapshot.messages[0].seq <= afterSequence));

    if (canUseCachedSnapshot && cached?.snapshot) {
      const drain = drainConversationEvents(
        eventsSource,
        session.id,
        cached.snapshot.cursor,
        transcript,
        EVENT_DRAIN_MAX_PAGES,
      );
      const merged = [...cached.snapshot.messages, ...drain.messages];
      const deltaMessages = merged.filter((msg) => (msg.seq ?? 0) > afterSequence);
      const retained = retainLatestMessages(
        merged,
        cached.snapshot.hasEarlier,
        cache.maxMessages,
      );
      const lastMessageSeq = retained.messages.reduce(
        (max, msg) => Math.max(max, msg.seq ?? 0),
        0,
      );
      const snapshotSequence = drain.stillMore
        ? drain.lastCursor
        : Math.max(targetSeq ?? 0, drain.lastCursor, lastMessageSeq);
      const available = retained.messages.length > 0 || retained.hasEarlier;
      cache.set({
        key: cacheKey,
        createdAt: session.createdAt,
        initialPrompt: session.initialPrompt ?? "",
        available,
        highWaterCursor: snapshotSequence,
        snapshot: {
          cursor: drain.lastCursor,
          messages: retained.messages,
          hasEarlier: retained.hasEarlier,
        },
      });
      if (
        !drain.stillMore &&
        deltaMessages.length <= DELTA_MAX_MESSAGES &&
        Buffer.byteLength(JSON.stringify(deltaMessages), "utf8") <= DELTA_MAX_BYTES
      ) {
        return makeDelta(snapshotSequence, deltaMessages, available, true);
      }
      return makeSnapshot(
        snapshotSequence,
        retained.messages,
        retained.hasEarlier,
        available,
        !drain.stillMore,
      );
    }

    const drain = drainConversationEvents(
      eventsSource,
      session.id,
      afterSequence,
      transcript,
      EVENT_DRAIN_MAX_PAGES,
    );
    const lastMessageSeq = drain.messages.reduce(
      (max, msg) => Math.max(max, msg.seq ?? 0),
      0,
    );
    const snapshotSequence = drain.stillMore
      ? drain.lastCursor
      : Math.max(targetSeq ?? 0, drain.lastCursor, lastMessageSeq);
    const available =
      Boolean(cached?.available) ||
      drain.messages.length > 0 ||
      Boolean(session.initialPrompt && !transcript);
    const nextHighWater = drain.stillMore
      ? Math.max(cached?.highWaterCursor ?? 0, snapshotSequence)
      : snapshotSequence;
    const fitsDeltaBudget =
      drain.messages.length <= DELTA_MAX_MESSAGES &&
      Buffer.byteLength(JSON.stringify(drain.messages), "utf8") <= DELTA_MAX_BYTES;
    if (drain.stillMore) {
      if (fitsDeltaBudget) {
        cache.set({
          key: cacheKey,
          createdAt: session.createdAt,
          initialPrompt: session.initialPrompt ?? "",
          available,
          highWaterCursor: nextHighWater,
          ...(cached?.snapshot ? { snapshot: cached.snapshot } : {}),
        });
        return makeDelta(snapshotSequence, drain.messages, available, false);
      }
      const retained = retainLatestMessages(drain.messages, true, cache.maxMessages);
      cache.set({
        key: cacheKey,
        createdAt: session.createdAt,
        initialPrompt: session.initialPrompt ?? "",
        available,
        highWaterCursor: nextHighWater,
        snapshot: {
          cursor: drain.lastCursor,
          messages: retained.messages,
          hasEarlier: retained.hasEarlier,
        },
      });
      return makeSnapshot(
        snapshotSequence,
        retained.messages,
        retained.hasEarlier,
        available,
        false,
      );
    }
    cache.set({
      key: cacheKey,
      createdAt: session.createdAt,
      initialPrompt: session.initialPrompt ?? "",
      available,
      highWaterCursor: nextHighWater,
      ...(cached?.snapshot ? { snapshot: cached.snapshot } : {}),
    });
    cached = cache.get(cacheKey);
    if (fitsDeltaBudget) {
      return makeDelta(snapshotSequence, drain.messages, available, true);
    }
  }

  const startMessages: ChatMessage[] = cached?.snapshot
    ? [...cached.snapshot.messages]
    : [];
  const priorHasEarlier = cached?.snapshot?.hasEarlier ?? false;
  if (!cached?.snapshot && session.initialPrompt && !transcript) {
    startMessages.push({
      id: "initial",
      role: "user",
      text: session.initialPrompt,
      ts: session.createdAt,
    });
  }
  const startCursor = cached?.snapshot?.cursor ?? 0;
  const drain = drainConversationEvents(
    eventsSource,
    session.id,
    startCursor,
    transcript,
    EVENT_DRAIN_MAX_PAGES,
  );
  const combined = [...startMessages, ...drain.messages];
  const retained = retainLatestMessages(combined, priorHasEarlier, cache.maxMessages);
  const lastMessageSeq = retained.messages.reduce(
    (max, msg) => Math.max(max, msg.seq ?? 0),
    0,
  );
  const snapshotSequence = drain.stillMore
    ? drain.lastCursor
    : Math.max(targetSeq ?? 0, drain.lastCursor, lastMessageSeq);
  const available = retained.messages.length > 0 || retained.hasEarlier;

  cache.set({
    key: cacheKey,
    createdAt: session.createdAt,
    initialPrompt: session.initialPrompt ?? "",
    available,
    highWaterCursor: snapshotSequence,
    snapshot: {
      cursor: drain.lastCursor,
      messages: retained.messages,
      hasEarlier: retained.hasEarlier,
    },
  });

  return makeSnapshot(
    snapshotSequence,
    retained.messages,
    retained.hasEarlier,
    available,
    !drain.stillMore,
  );
}

export function buildCmuxConversationSnapshot(
  input: BuildCmuxConversationSnapshotInput,
): ConversationSnapshot {
  const afterSequence = validateAfterSequence(input.afterSequence ?? 0);
  const limit = validateSnapshotLimit(input.limit ?? DEFAULT_SNAPSHOT_LIMIT);

  const allMessages: ChatMessage[] = input.messages.map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text,
    ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
    ts: typeof message.ts === "string" ? message.ts : "",
    ...(message.seq !== undefined ? { seq: message.seq } : {}),
  }));

  const lastMessageSeq = allMessages.reduce(
    (max, msg) => Math.max(max, msg.seq ?? 0),
    0,
  );
  const snapshotSequence = Math.max(
    input.state?.seq ?? 0,
    lastMessageSeq,
    parseCmuxCursorSeq(input.cursor),
  );
  const runtimeId = input.state?.runtime?.id ?? input.session.runtime?.id;
  const activeTurn = extractActiveTurn(input.state?.attention);
  const pendingRequests = extractPendingRequests(input.state?.attention);
  const available = allMessages.length > 0;

  if (
    lastMessageSeq > 0 &&
    afterSequence > 0 &&
    afterSequence <= snapshotSequence
  ) {
    const deltaMessages = allMessages.filter(
      (msg) => (msg.seq ?? 0) > afterSequence,
    );
    const deltaBytes = Buffer.byteLength(JSON.stringify(deltaMessages), "utf8");
    if (
      deltaMessages.length <= DELTA_MAX_MESSAGES &&
      deltaBytes <= DELTA_MAX_BYTES
    ) {
      return {
        sessionId: input.session.id,
        ...(runtimeId ? { runtimeId } : {}),
        snapshotSequence,
        mode: "delta",
        synchronized: true,
        messages: deltaMessages,
        activeTurn,
        pendingRequests,
        historyCursor: null,
        source: "transcript",
        available,
        ...(input.commandOutput !== undefined
          ? { commandOutput: input.commandOutput }
          : {}),
      };
    }
  }

  return fitSnapshotToMaxBytes(
    {
      sessionId: input.session.id,
      ...(runtimeId ? { runtimeId } : {}),
      snapshotSequence,
      mode: "snapshot",
      synchronized: true,
      activeTurn,
      pendingRequests,
      source: "transcript",
      available,
      ...(input.commandOutput !== undefined
        ? { commandOutput: input.commandOutput }
        : {}),
    },
    allMessages,
    limit,
    false,
    input.more,
    input.cursor,
  );
}
