import { ContentError } from "./session-content.js";
import type {
  CommandOutputFrame,
  CommandOutputPage,
  CommandOutputSummary,
} from "./wave-p0-types.js";

export const DEFAULT_MAX_ACTIVE_SESSIONS = 64;
export const DEFAULT_MAX_APPEND_BYTES = 16 * 1024;
export const DEFAULT_MAX_SESSION_BYTES = 64 * 1024;
export const DEFAULT_COALESCE_MS = 100;
export const DEFAULT_OVERFLOW_WINDOW_MS = 500;
export const DEFAULT_COMMAND_OUTPUT_LIMIT = 200;
export const MAX_COMMAND_OUTPUT_LIMIT = 1000;
const MAX_EVICTED_SESSION_IDS = 4096;

export interface CommandOutputHubOptions {
  maxActiveSessions?: number;
  maxAppendBytes?: number;
  maxSessionBytes?: number;
  coalesceMs?: number;
  overflowWindowMs?: number;
  now?: () => number;
}

interface ArrivalSample {
  atMs: number;
  bytes: number;
}

interface SessionBuffer {
  frames: CommandOutputFrame[];
  bufferedBytes: number;
  latestFrameSeq: number;
  truncated: boolean;
  evictedResume: boolean;
  updatedAt: string | null;
  pendingChunks: Buffer[];
  pendingBytes: number;
  pendingRawBytes: number;
  pendingTruncated: boolean;
  pendingFirstMs: number;
  pendingLastMs: number;
  pendingHighSurrogate: string;
  timer: ReturnType<typeof setTimeout> | undefined;
  arrivals: ArrivalSample[];
  windowBytes: number;
}

function isHighSurrogateCode(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function utf8SequenceLength(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 0;
}

function truncateUtf8TailBuffer(
  buf: Buffer,
  maxBytes: number,
): { buf: Buffer; truncated: boolean } {
  if (buf.length <= maxBytes) {
    return { buf, truncated: false };
  }
  let start = buf.length - maxBytes;
  if (start > 0 && isUtf8Continuation(buf[start]!)) {
    let back = 1;
    while (back <= 3 && start - back >= 0 && isUtf8Continuation(buf[start - back]!)) {
      back += 1;
    }
    if (start - back >= 0) {
      const expected = utf8SequenceLength(buf[start - back]!);
      if (expected > back) {
        start = Math.min(buf.length, start - back + expected);
      }
    }
  }
  return { buf: buf.subarray(start), truncated: true };
}

function decodeBoundedUtf8Tail(
  raw: Buffer,
  maxBytes: number,
): { data: string; byteLength: number; truncated: boolean } {
  const sliced = truncateUtf8TailBuffer(raw, maxBytes);
  let data = sliced.buf.toString("utf8");
  let byteLength = Buffer.byteLength(data, "utf8");
  let truncated = sliced.truncated;
  if (byteLength > maxBytes) {
    truncated = true;
    const chars = Array.from(data);
    while (chars.length > 0 && byteLength > maxBytes) {
      const removed = chars.shift()!;
      byteLength -= Buffer.byteLength(removed, "utf8");
    }
    data = chars.join("");
    byteLength = Buffer.byteLength(data, "utf8");
  }
  return { data, byteLength, truncated };
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function assertNonNegativeFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
  return value;
}

export class CommandOutputHub {
  private readonly maxActiveSessions: number;
  private readonly maxAppendBytes: number;
  private readonly maxSessionBytes: number;
  private readonly effectiveAppendLimit: number;
  private readonly coalesceMs: number;
  private readonly overflowWindowMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, SessionBuffer>();
  private readonly evictedSessionIds = new Set<string>();
  private globalFrameSeqFloor = 0;
  private closed = false;

  constructor(options: CommandOutputHubOptions = {}) {
    this.maxActiveSessions = assertPositiveInt(
      options.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS,
      "maxActiveSessions",
    );
    this.maxAppendBytes = assertPositiveInt(
      options.maxAppendBytes ?? DEFAULT_MAX_APPEND_BYTES,
      "maxAppendBytes",
    );
    this.maxSessionBytes = assertPositiveInt(
      options.maxSessionBytes ?? DEFAULT_MAX_SESSION_BYTES,
      "maxSessionBytes",
    );
    this.effectiveAppendLimit = Math.min(this.maxAppendBytes, this.maxSessionBytes);
    this.coalesceMs = assertNonNegativeFinite(
      options.coalesceMs ?? DEFAULT_COALESCE_MS,
      "coalesceMs",
    );
    this.overflowWindowMs = assertNonNegativeFinite(
      options.overflowWindowMs ?? DEFAULT_OVERFLOW_WINDOW_MS,
      "overflowWindowMs",
    );
    this.now = options.now ?? Date.now;
  }

  append(sessionId: string, chunk: string | Buffer, nowMs?: number): void {
    if (this.closed) return;
    if (!sessionId) throw new ContentError("Invalid session identifier", 400);
    const ts = nowMs ?? this.now();
    if (!Number.isFinite(ts)) {
      throw new ContentError("Invalid output timestamp", 400);
    }
    if (typeof chunk === "string") {
      if (chunk.length === 0) return;
      const session = this.touchSession(sessionId);
      let text = chunk;
      if (session.pendingHighSurrogate) {
        text = session.pendingHighSurrogate + text;
        session.pendingHighSurrogate = "";
      }
      if (isHighSurrogateCode(text.charCodeAt(text.length - 1))) {
        session.pendingHighSurrogate = text.slice(-1);
        text = text.slice(0, -1);
      }
      if (text.length === 0) {
        if (session.pendingChunks.length === 0) {
          session.pendingFirstMs = ts;
          session.pendingLastMs = ts;
        } else {
          session.pendingLastMs = Math.max(session.pendingLastMs, ts);
        }
        if (this.coalesceMs > 0) {
          this.ensureCoalesceTimer(sessionId, session);
        }
        return;
      }
      const rawBuf = Buffer.from(text, "utf8");
      this.enqueueBuffer(sessionId, session, rawBuf, ts);
      return;
    }

    if (chunk.length === 0) return;
    const session = this.touchSession(sessionId);
    if (session.pendingHighSurrogate) {
      const orphan = Buffer.from(session.pendingHighSurrogate, "utf8");
      session.pendingHighSurrogate = "";
      this.enqueueBuffer(sessionId, session, orphan, ts);
    }
    this.enqueueBuffer(sessionId, session, chunk, ts);
  }

  flush(sessionId?: string, nowMs?: number): void {
    if (sessionId !== undefined) {
      const session = this.sessions.get(sessionId);
      if (!session) return;
      if (session.pendingChunks.length === 0 && !session.pendingHighSurrogate) {
        if (session.timer) {
          clearTimeout(session.timer);
          session.timer = undefined;
        }
        return;
      }
      const ts = nowMs ?? (session.pendingLastMs || this.now());
      this.commitPending(session, ts, true);
      return;
    }

    for (const id of [...this.sessions.keys()]) {
      this.flush(id, nowMs);
    }
  }

  summary(sessionId: string): CommandOutputSummary {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        latestFrameSeq: 0,
        bufferedBytes: 0,
        frameCount: 0,
        truncated: false,
        updatedAt: null,
      };
    }
    return {
      latestFrameSeq: session.latestFrameSeq,
      bufferedBytes: session.bufferedBytes,
      frameCount: session.frames.length,
      truncated: session.truncated,
      updatedAt: session.updatedAt,
    };
  }

  read(
    sessionId: string,
    options?: { afterFrame?: number; limit?: number },
  ): CommandOutputPage {
    if (!sessionId) throw new ContentError("Invalid session identifier", 400);
    const afterFrame = options?.afterFrame ?? 0;
    if (
      typeof afterFrame !== "number" ||
      !Number.isSafeInteger(afterFrame) ||
      afterFrame < 0
    ) {
      throw new ContentError("Invalid command output cursor", 400);
    }
    const rawLimit = options?.limit ?? DEFAULT_COMMAND_OUTPUT_LIMIT;
    if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
      throw new ContentError("Invalid command output limit", 400);
    }
    const limit = Math.min(rawLimit, MAX_COMMAND_OUTPUT_LIMIT);

    this.flush(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        sessionId,
        frames: [],
        latestFrameSeq: 0,
        bufferedBytes: 0,
        truncated: false,
        more: false,
      };
    }

    const frames: CommandOutputFrame[] = [];
    let more = false;
    for (const frame of session.frames) {
      if (frame.frameSeq <= afterFrame) continue;
      if (frames.length >= limit) {
        more = true;
        break;
      }
      frames.push({ ...frame });
    }

    return {
      sessionId,
      frames,
      latestFrameSeq: session.latestFrameSeq,
      bufferedBytes: session.bufferedBytes,
      truncated: session.truncated,
      more,
    };
  }

  clear(sessionId: string): void {
    this.evictedSessionIds.delete(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    this.sessions.delete(sessionId);
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) {
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
    }
    this.sessions.clear();
    this.evictedSessionIds.clear();
  }

  private enqueueBuffer(
    sessionId: string,
    session: SessionBuffer,
    rawBuf: Buffer,
    ts: number,
  ): void {
    if (rawBuf.length === 0) return;
    const bounded = truncateUtf8TailBuffer(rawBuf, this.effectiveAppendLimit);

    if (session.pendingChunks.length > 0) {
      const coalesceElapsed = ts - session.pendingFirstMs >= this.coalesceMs;
      const exceedsPendingLimit =
        session.pendingBytes + bounded.buf.length > this.effectiveAppendLimit;
      if (coalesceElapsed || exceedsPendingLimit) {
        this.commitPending(session, session.pendingLastMs, false);
      }
    }

    if (session.pendingChunks.length === 0) {
      session.pendingFirstMs = ts;
      session.pendingLastMs = ts;
    } else {
      session.pendingLastMs = Math.max(session.pendingLastMs, ts);
    }
    session.pendingChunks.push(bounded.buf);
    session.pendingBytes += bounded.buf.length;
    session.pendingRawBytes += rawBuf.length;
    if (bounded.truncated) {
      session.pendingTruncated = true;
    }

    if (this.coalesceMs <= 0) {
      this.commitPending(session, ts, false);
      return;
    }
    this.ensureCoalesceTimer(sessionId, session);
  }

  private ensureCoalesceTimer(sessionId: string, session: SessionBuffer): void {
    if (session.timer) return;
    const timer = setTimeout(() => {
      if (this.closed) return;
      const current = this.sessions.get(sessionId);
      if (!current || current.timer !== timer) return;
      current.timer = undefined;
      if (current.pendingChunks.length === 0 && !current.pendingHighSurrogate) return;
      this.commitPending(current, current.pendingLastMs || this.now(), true);
    }, this.coalesceMs);
    timer.unref();
    session.timer = timer;
  }

  private touchSession(sessionId: string): SessionBuffer {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, existing);
      return existing;
    }
    if (this.sessions.size >= this.maxActiveSessions) {
      this.evictOldestInactive();
    }
    const wasEvicted = this.evictedSessionIds.delete(sessionId);
    const created: SessionBuffer = {
      frames: [],
      bufferedBytes: 0,
      latestFrameSeq: this.globalFrameSeqFloor,
      truncated: wasEvicted,
      evictedResume: wasEvicted,
      updatedAt: null,
      pendingChunks: [],
      pendingBytes: 0,
      pendingRawBytes: 0,
      pendingTruncated: false,
      pendingFirstMs: 0,
      pendingLastMs: 0,
      pendingHighSurrogate: "",
      timer: undefined,
      arrivals: [],
      windowBytes: 0,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private evictOldestInactive(): void {
    let victimKey: string | undefined;
    for (const [key, entry] of this.sessions) {
      if (entry.pendingChunks.length === 0 && !entry.pendingHighSurrogate) {
        victimKey = key;
        break;
      }
    }
    if (victimKey === undefined) {
      victimKey = this.sessions.keys().next().value;
    }
    if (victimKey === undefined) return;
    const victim = this.sessions.get(victimKey);
    if (victim?.timer) {
      clearTimeout(victim.timer);
      victim.timer = undefined;
    }
    if (victim) {
      this.globalFrameSeqFloor = Math.max(this.globalFrameSeqFloor, victim.latestFrameSeq);
    }
    this.evictedSessionIds.delete(victimKey);
    this.evictedSessionIds.add(victimKey);
    while (this.evictedSessionIds.size > MAX_EVICTED_SESSION_IDS) {
      const oldest = this.evictedSessionIds.values().next().value;
      if (oldest === undefined) break;
      this.evictedSessionIds.delete(oldest);
    }
    this.sessions.delete(victimKey);
  }

  private commitPending(session: SessionBuffer, atMs: number, flushSurrogate = false): void {
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = undefined;
    }
    if (flushSurrogate && session.pendingHighSurrogate) {
      const orphan = Buffer.from(session.pendingHighSurrogate, "utf8");
      session.pendingHighSurrogate = "";
      const boundedOrphan = truncateUtf8TailBuffer(orphan, this.effectiveAppendLimit);
      if (
        session.pendingChunks.length > 0 &&
        session.pendingBytes + boundedOrphan.buf.length > this.effectiveAppendLimit
      ) {
        this.commitPending(session, atMs, false);
      }
      if (session.pendingChunks.length === 0) {
        session.pendingFirstMs = atMs;
        session.pendingLastMs = atMs;
      }
      session.pendingChunks.push(boundedOrphan.buf);
      session.pendingBytes += boundedOrphan.buf.length;
      session.pendingRawBytes += orphan.length;
      if (boundedOrphan.truncated) {
        session.pendingTruncated = true;
      }
    }
    if (session.pendingChunks.length === 0) return;

    const combined =
      session.pendingChunks.length === 1
        ? session.pendingChunks[0]!
        : Buffer.concat(session.pendingChunks, session.pendingBytes);
    const pendingTruncated = session.pendingTruncated;
    const rawBytes = session.pendingRawBytes;

    session.pendingChunks = [];
    session.pendingBytes = 0;
    session.pendingRawBytes = 0;
    session.pendingTruncated = false;
    session.pendingFirstMs = 0;
    session.pendingLastMs = 0;

    const decoded = decodeBoundedUtf8Tail(combined, this.effectiveAppendLimit);
    const wasEvictedResume = session.evictedResume;
    session.evictedResume = false;
    const frameTruncated = pendingTruncated || decoded.truncated || wasEvictedResume;

    while (
      session.arrivals.length > 0 &&
      atMs - session.arrivals[0]!.atMs > this.overflowWindowMs
    ) {
      const expired = session.arrivals.shift()!;
      session.windowBytes -= expired.bytes;
    }
    const tailSample = session.arrivals[session.arrivals.length - 1];
    if (tailSample && tailSample.atMs === atMs) {
      tailSample.bytes += rawBytes;
    } else {
      session.arrivals.push({ atMs, bytes: rawBytes });
    }
    session.windowBytes += rawBytes;

    const frameSeq = ++session.latestFrameSeq;
    const at = new Date(atMs).toISOString();
    session.updatedAt = at;

    if (session.windowBytes > this.maxSessionBytes) {
      session.truncated = true;
      const frame: CommandOutputFrame = {
        frameSeq,
        at,
        data: decoded.data,
        byteLength: decoded.byteLength,
        truncated: true,
      };
      session.frames = [frame];
      session.bufferedBytes = decoded.byteLength;
      return;
    }

    const frame: CommandOutputFrame = frameTruncated
      ? {
          frameSeq,
          at,
          data: decoded.data,
          byteLength: decoded.byteLength,
          truncated: true,
        }
      : {
          frameSeq,
          at,
          data: decoded.data,
          byteLength: decoded.byteLength,
        };
    if (frameTruncated) {
      session.truncated = true;
    }
    session.frames.push(frame);
    session.bufferedBytes += decoded.byteLength;

    while (
      session.bufferedBytes > this.maxSessionBytes &&
      session.frames.length > 1
    ) {
      const evicted = session.frames.shift()!;
      session.bufferedBytes -= evicted.byteLength;
      session.truncated = true;
    }
  }
}
