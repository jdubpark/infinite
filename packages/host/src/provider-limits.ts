import { existsSync, readFileSync } from "node:fs";
import { recoveryTurnEnd, type SignalData } from "@infinite/attention";
import { isBuiltInProvider, type Provider, type SessionProvider } from "./types.js";
import { writeSealed, unsealWith } from "./vault.js";

export interface ProviderLimit { provider: Provider; limit?: "usage" | "credits"; detectedAt: string; resetsAt?: string; expiresAt: string; sessionId: string; runId?: string; confidence: "corroborated" }
export interface ProviderLimitEvent { provider: Provider; limit: "usage" | "credits"; detectedAt: string; resetsAt?: string; sessionId: string; runId?: string }
export type LimitObservation = { kind: "provider-limit"; limit: "usage" | "credits"; confidence: "single-source" | "corroborated"; resetsAt?: string; message: string; source: "hook" | "screen" | "protocol"; provider: Provider };
export interface LimitRow { id: string; provider: SessionProvider; team?: { runId: string }; attention: { limit?: { limit?: "usage" | "credits"; confidence: string; since: string; resetsAt?: string } } }
type BuiltInRow = LimitRow & { provider: Provider };
export interface LimitSessions {
  events(id: string, after: number, limit: number, types?: Set<string>): { events: { at: string; data: Record<string, unknown> }[]; cursor: number; more: boolean };
}
type LimitEpisode = { limit: "usage" | "credits"; startedAt: string; lastDetectedAt: string; resetsAt?: string; sessionId: string; runId?: string };
type JournalTransition =
  | { kind: "recovery"; at: number; iso: string; provider: Provider; sessionId: string }
  | { kind: "limit"; at: number; iso: string; provider: Provider; limit: "usage" | "credits"; resetsAt?: string; sessionId: string; runId?: string }
  | { kind: "single-limit"; at: number };
type SessionCursor = { provider: Provider; cursor: number; limitAt?: number; singleLimitAt?: number; turnAt?: string; pending: JournalTransition[] };
type State = { limits: Partial<Record<Provider, ProviderLimit>>; cleared: Partial<Record<Provider, string>>; episodes?: Partial<Record<Provider, LimitEpisode>>; history?: ProviderLimitEvent[] };

const SCOPE = "provider-limits";
const DAY_MS = 86_400_000;
const HISTORY_DAYS = 30;
const MAX_HISTORY = 500;
const UNSTATED_MS = 15 * 60_000;
const SUPPORTED_PROVIDERS = new Set<Provider>(["claude", "codex", "antigravity"]);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isSafeProviderKey = (key: string) => !UNSAFE_KEYS.has(key) && !(key in Object.prototype);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const time = (value?: string) => { const ms = value === undefined ? NaN : Date.parse(value); return Number.isNaN(ms) ? undefined : ms; };

function validLimit(value: unknown, expectedProvider: string): value is ProviderLimit {
  return isRecord(value)
    && typeof value.provider === "string"
    && value.provider === expectedProvider
    && typeof value.detectedAt === "string"
    && time(value.detectedAt) !== undefined
    && typeof value.expiresAt === "string"
    && time(value.expiresAt) !== undefined
    && typeof value.sessionId === "string"
    && value.confidence === "corroborated"
    && (value.limit === undefined || value.limit === "usage" || value.limit === "credits")
    && (value.resetsAt === undefined || (typeof value.resetsAt === "string" && time(value.resetsAt) !== undefined))
    && (value.runId === undefined || typeof value.runId === "string");
}

function validEvent(value: unknown): value is ProviderLimitEvent {
  return isRecord(value) && typeof value.provider === "string" && (value.limit === "usage" || value.limit === "credits")
    && typeof value.detectedAt === "string" && time(value.detectedAt) !== undefined && typeof value.sessionId === "string"
    && (value.resetsAt === undefined || (typeof value.resetsAt === "string" && time(value.resetsAt) !== undefined))
    && (value.runId === undefined || typeof value.runId === "string");
}

function validEpisode(value: unknown): value is LimitEpisode {
  return isRecord(value) && (value.limit === "usage" || value.limit === "credits")
    && typeof value.startedAt === "string" && time(value.startedAt) !== undefined
    && typeof value.lastDetectedAt === "string" && time(value.lastDetectedAt) !== undefined
    && typeof value.sessionId === "string"
    && (value.resetsAt === undefined || (typeof value.resetsAt === "string" && time(value.resetsAt) !== undefined))
    && (value.runId === undefined || typeof value.runId === "string");
}

function normalizeLimit(entry: ProviderLimit): ProviderLimit {
  return {
    provider: entry.provider,
    ...(entry.limit !== undefined ? { limit: entry.limit } : {}),
    detectedAt: entry.detectedAt,
    ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
    expiresAt: entry.expiresAt,
    sessionId: entry.sessionId,
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    confidence: entry.confidence,
  };
}

function normalizeEvent(item: ProviderLimitEvent): ProviderLimitEvent {
  return {
    provider: item.provider,
    limit: item.limit,
    detectedAt: item.detectedAt,
    ...(item.resetsAt !== undefined ? { resetsAt: item.resetsAt } : {}),
    sessionId: item.sessionId,
    ...(item.runId !== undefined ? { runId: item.runId } : {}),
  };
}

function parseStoredState(value: unknown): State {
  if (!isRecord(value) || !isRecord(value.limits) || !isRecord(value.cleared)) {
    throw new Error("unexpected provider limit shape");
  }
  const limits: Partial<Record<Provider, ProviderLimit>> = {};
  for (const [provider, entry] of Object.entries(value.limits)) {
    if (isSafeProviderKey(provider) && validLimit(entry, provider)) {
      limits[provider as Provider] = normalizeLimit(entry);
    }
  }
  const cleared: Partial<Record<Provider, string>> = {};
  for (const [provider, entry] of Object.entries(value.cleared)) {
    if (isSafeProviderKey(provider) && typeof entry === "string" && time(entry) !== undefined) {
      cleared[provider as Provider] = entry;
    }
  }
  const history = Array.isArray(value.history)
    ? value.history.filter(validEvent).map(normalizeEvent)
    : undefined;
  const episodes: Partial<Record<Provider, LimitEpisode>> = {};
  if (isRecord(value.episodes)) {
    for (const [provider, entry] of Object.entries(value.episodes)) {
      if (isSafeProviderKey(provider) && validEpisode(entry)) {
        episodes[provider as Provider] = {
          limit: entry.limit,
          startedAt: entry.startedAt,
          lastDetectedAt: entry.lastDetectedAt,
          ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
          sessionId: entry.sessionId,
          ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
        };
      }
    }
  } else {
    for (const [provider, entry] of Object.entries(limits)) {
      if (!entry) continue;
      episodes[provider as Provider] = {
        limit: entry.limit === "credits" ? "credits" : "usage",
        startedAt: entry.detectedAt,
        lastDetectedAt: entry.detectedAt,
        ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
        sessionId: entry.sessionId,
        ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
      };
    }
  }
  return {
    limits,
    cleared,
    ...(Object.keys(episodes).length > 0 ? { episodes } : {}),
    ...(history && history.length > 0 ? { history } : {}),
  };
}

export const switchesMember = (data: Record<string, unknown>): data is LimitObservation =>
  data.kind === "provider-limit" && (data.confidence === "corroborated" || (data.source === "hook" && data.provider === "claude"));

export class ProviderLimits {
  private state: State = { limits: {}, cleared: {} };
  private readonly sessions = new Map<string, SessionCursor>();
  private readonly recovery = new Map<string, SessionCursor>();
  private listener?: () => void;
  constructor(private readonly file: string, private readonly key: Buffer) {
    if (existsSync(file)) try {
      this.state = unsealWith(key, SCOPE, readFileSync(file, "utf8"), parseStoredState);
    } catch (error) {
      console.warn(`[Infinite] Provider limits cannot be read and start empty: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  observe(limit: Omit<ProviderLimit, "expiresAt">) {
    const detected = time(limit.detectedAt);
    if (detected === undefined) return;
    const floor = Math.max(time(this.state.limits[limit.provider]?.detectedAt) ?? -Infinity, time(this.state.cleared[limit.provider]) ?? -Infinity);
    if (detected <= floor) return;
    const { resetsAt, ...entry } = limit, resets = time(resetsAt);
    const kind = limit.limit ?? "usage";
    this.state.limits[limit.provider] = normalizeLimit({
      ...entry,
      limit: kind,
      ...(resets === undefined ? {} : { resetsAt }),
      expiresAt: new Date(resets === undefined ? detected + UNSTATED_MS : Math.min(resets, detected + DAY_MS)).toISOString(),
    });
    const open = this.state.episodes?.[limit.provider];
    if (open) {
      open.lastDetectedAt = limit.detectedAt;
      if (resets !== undefined && open.resetsAt === undefined) {
        open.resetsAt = resetsAt;
        const matchIndex = this.state.history?.findIndex(item => item.provider === limit.provider && item.detectedAt === open.startedAt) ?? -1;
        if (matchIndex >= 0 && this.state.history) {
          this.state.history[matchIndex] = normalizeEvent({ ...this.state.history[matchIndex]!, resetsAt });
        }
      }
    } else {
      const episode: LimitEpisode = {
        limit: kind,
        startedAt: limit.detectedAt,
        lastDetectedAt: limit.detectedAt,
        ...(resets === undefined ? {} : { resetsAt }),
        sessionId: limit.sessionId,
        ...(limit.runId === undefined ? {} : { runId: limit.runId }),
      };
      this.state.episodes = { ...this.state.episodes, [limit.provider]: episode };
      const event = normalizeEvent({
        provider: limit.provider,
        limit: kind,
        detectedAt: limit.detectedAt,
        ...(resets === undefined ? {} : { resetsAt }),
        sessionId: limit.sessionId,
        ...(limit.runId === undefined ? {} : { runId: limit.runId }),
      });
      const cutoff = detected - HISTORY_DAYS * DAY_MS;
      const kept = (this.state.history ?? []).filter(item => {
        const at = time(item.detectedAt);
        return at !== undefined && at >= cutoff && !(item.provider === event.provider && item.detectedAt === event.detectedAt);
      });
      kept.push(event);
      kept.sort((a, b) => (time(a.detectedAt) ?? 0) - (time(b.detectedAt) ?? 0));
      this.state.history = kept.slice(-MAX_HISTORY);
    }
    this.save();
  }
  clear(provider: Provider, at = new Date().toISOString()) {
    if (!this.state.limits[provider] && !this.state.episodes?.[provider]) return;
    delete this.state.limits[provider];
    if (this.state.episodes?.[provider]) delete this.state.episodes[provider];
    this.state.cleared[provider] = at;
    this.save();
  }
  active(now = new Date()): ProviderLimit[] {
    return Object.values(this.state.limits).filter(limit => Date.parse(limit.expiresAt) > now.getTime());
  }
  limited(now = new Date()): Set<Provider> { return new Set(this.active(now).map(limit => limit.provider)); }
  history(now = new Date()): ProviderLimitEvent[] {
    const nowMs = now.getTime(), cutoff = nowMs - HISTORY_DAYS * DAY_MS;
    return (this.state.history ?? []).filter(item => {
      const at = time(item.detectedAt);
      return at !== undefined && at >= cutoff && at <= nowMs;
    });
  }
  onChanged(listener: () => void) { this.listener = listener; }
  private drainCursor(
    sessions: LimitSessions,
    session: BuiltInRow,
    map: Map<string, SessionCursor>,
    fallbackMap?: Map<string, SessionCursor>,
  ): { drained: boolean; seen: SessionCursor } | undefined {
    const seen = map.get(session.id) ?? fallbackMap?.get(session.id) ?? { provider: session.provider, cursor: 0, pending: [] };
    let page: ReturnType<LimitSessions["events"]>;
    try { page = sessions.events(session.id, seen.cursor, 200, new Set(["signal"])); } catch { return undefined; }
    for (const event of page.events) {
      const at = time(event.at);
      if (at === undefined) continue;
      if (event.data.kind === "provider-limit") {
        seen.limitAt = Math.max(at, seen.limitAt ?? at);
        if (SUPPORTED_PROVIDERS.has(session.provider) && event.data.confidence === "corroborated") {
          const resetsAt = typeof event.data.resetsAt === "string" && time(event.data.resetsAt) !== undefined ? event.data.resetsAt : undefined;
          seen.pending.push({
            kind: "limit",
            at,
            iso: event.at,
            provider: session.provider,
            limit: event.data.limit === "credits" ? "credits" : "usage",
            ...(resetsAt ? { resetsAt } : {}),
            sessionId: session.id,
            ...(session.team ? { runId: session.team.runId } : {}),
          });
        } else {
          seen.pending.push({ kind: "single-limit", at });
        }
      } else if (recoveryTurnEnd(event.data as unknown as SignalData)) {
        if (at > (time(seen.turnAt) ?? -Infinity)) seen.turnAt = event.at;
        seen.pending.push({ kind: "recovery", at, iso: event.at, provider: session.provider, sessionId: session.id });
      }
    }
    seen.cursor = page.cursor;
    map.set(session.id, seen);
    if (fallbackMap && fallbackMap !== map) fallbackMap.delete(session.id);
    return { drained: !page.more, seen };
  }
  private extractTransitions(seen: SessionCursor): Exclude<JournalTransition, { kind: "single-limit" }>[] {
    const events = seen.pending;
    seen.pending = [];
    if (events.length === 0) return [];
    const out: Exclude<JournalTransition, { kind: "single-limit" }>[] = [];
    let segmentStart = 0;
    const flushSegment = (end: number) => {
      let singleAt = seen.singleLimitAt ?? -Infinity;
      for (let index = segmentStart; index < end; index++) {
        const item = events[index]!;
        if (item.kind === "single-limit") singleAt = Math.max(singleAt, item.at);
      }
      seen.singleLimitAt = Number.isFinite(singleAt) ? singleAt : undefined;
      for (let index = segmentStart; index < end; index++) {
        const item = events[index]!;
        if (item.kind === "recovery" && item.at > singleAt) out.push(item);
      }
    };
    for (let index = 0; index < events.length; index++) {
      const item = events[index]!;
      if (item.kind !== "limit") continue;
      flushSegment(index);
      seen.singleLimitAt = undefined;
      out.push(item);
      segmentStart = index + 1;
    }
    flushSegment(events.length);
    return out;
  }
  private replayTransitions(transitions: readonly Exclude<JournalTransition, { kind: "single-limit" }>[], now: Date): void {
    const ordered = [...transitions].sort((left, right) => left.at - right.at || (left.kind === "recovery" ? -1 : 1));
    for (const item of ordered) {
      if (item.kind === "recovery") {
        const entry = this.active(now).find(limit => limit.provider === item.provider);
        const episode = this.state.episodes?.[item.provider];
        const sinceMs = entry ? Date.parse(entry.detectedAt) : episode ? Date.parse(episode.lastDetectedAt) : undefined;
        if (sinceMs !== undefined && item.at > sinceMs) this.clear(item.provider, item.iso);
      } else {
        this.observe({
          provider: item.provider,
          limit: item.limit,
          detectedAt: item.iso,
          ...(item.resetsAt ? { resetsAt: item.resetsAt } : {}),
          sessionId: item.sessionId,
          ...(item.runId ? { runId: item.runId } : {}),
          confidence: "corroborated",
        });
      }
    }
  }
  private scanOpenProviders(sessions: LimitSessions, rows: BuiltInRow[], now: Date, scanned: Set<string>, undrained: Set<Provider>): void {
    const transitions: Exclude<JournalTransition, { kind: "single-limit" }>[] = [];
    for (const session of rows) {
      if (scanned.has(session.id)) continue;
      const entry = this.active(now).find(limit => limit.provider === session.provider);
      const episode = this.state.episodes?.[session.provider];
      if (!entry && !episode) continue;
      const map = entry ? this.sessions : this.recovery;
      const fallback = entry ? this.recovery : this.sessions;
      const read = this.drainCursor(sessions, session, map, fallback);
      scanned.add(session.id);
      if (read === undefined) continue;
      if (read.drained) transitions.push(...this.extractTransitions(read.seen));
      else undrained.add(session.provider);
    }
    if (transitions.length > 0) this.replayTransitions(transitions, now);
  }
  async reconcile(sessions: LimitSessions, listedRows: LimitRow[], now = new Date()) {
    const rows = listedRows.filter((session): session is BuiltInRow => isBuiltInProvider(session.provider));
    const scanned = new Set<string>();
    const undrained = new Set<Provider>();
    this.scanOpenProviders(sessions, rows, now, scanned, undrained);
    let observedNew = false;
    for (const session of rows) {
      const shown = session.attention.limit;
      if (SUPPORTED_PROVIDERS.has(session.provider) && shown?.confidence === "corroborated") {
        if (undrained.has(session.provider) && (this.state.limits[session.provider] || this.state.episodes?.[session.provider])) continue;
        const before = this.state.limits[session.provider]?.detectedAt;
        this.observe({
          provider: session.provider,
          ...(shown.limit ? { limit: shown.limit } : {}),
          detectedAt: shown.since,
          ...(shown.resetsAt ? { resetsAt: shown.resetsAt } : {}),
          sessionId: session.id,
          ...(session.team ? { runId: session.team.runId } : {}),
          confidence: "corroborated",
        });
        if (this.state.limits[session.provider]?.detectedAt !== before) observedNew = true;
      }
    }
    if (observedNew) this.scanOpenProviders(sessions, rows, now, scanned, undrained);
    const listed = new Set(rows.map(row => row.id)), limited = this.limited(now);
    for (const cursors of [this.sessions, this.recovery]) {
      for (const [sessionId, seen] of cursors) {
        if (!listed.has(sessionId)) {
          cursors.delete(sessionId);
          continue;
        }
        const destination = limited.has(seen.provider) ? this.sessions : this.state.episodes?.[seen.provider] ? this.recovery : undefined;
        if (destination === cursors) continue;
        cursors.delete(sessionId);
        destination?.set(sessionId, seen);
      }
    }
  }
  private save() { writeSealed(this.file, this.key, SCOPE, this.state); try { this.listener?.(); } catch {} }
}
