import { existsSync, readFileSync } from "node:fs";
import { recoveryTurnEnd, type SignalData } from "@infinite/attention";
import type { Provider } from "./types.js";
import { writeSealed, unsealWith } from "./vault.js";

export interface ProviderLimit { provider: Provider; limit?: "usage" | "credits"; detectedAt: string; resetsAt?: string; expiresAt: string; sessionId: string; runId?: string; accountId?: string; quotaPoolId?: string; confidence: "corroborated" }
export interface ProviderLimitEvent { provider: Provider; limit: "usage" | "credits"; detectedAt: string; resetsAt?: string; sessionId: string; runId?: string; accountId?: string; quotaPoolId?: string }
export type LimitObservation = { kind: "provider-limit"; limit: "usage" | "credits"; confidence: "single-source" | "corroborated"; resetsAt?: string; message: string; source: "hook" | "screen" | "protocol"; provider: Provider };
export interface LimitRow { id: string; provider: Provider; accountId?: string; quotaPoolId?: string; team?: { runId: string }; attention: { limit?: { limit?: "usage" | "credits"; confidence: string; since: string; resetsAt?: string } } }
export interface LimitSessions {
  events(id: string, after: number, limit: number, types?: Set<string>): { events: { at: string; data: Record<string, unknown> }[]; cursor: number; more: boolean };
}
export type ConfiguredPoolsByProvider = Partial<Record<Provider, readonly string[]>>;
export function limitRowFromSession<T extends LimitRow & { teamModelProfile?: { accountId?: string; quotaPoolId?: string } }>(row: T): LimitRow {
  const accountId = row.accountId ?? row.teamModelProfile?.accountId;
  const quotaPoolId = row.quotaPoolId ?? row.teamModelProfile?.quotaPoolId;
  if (accountId === row.accountId && quotaPoolId === row.quotaPoolId) return row;
  return {
    ...row,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(quotaPoolId !== undefined ? { quotaPoolId } : {}),
  };
}
export function limitScopeKey(provider: Provider, quotaPoolId?: string, accountId?: string): string {
  return quotaPoolId ? `${provider}:${quotaPoolId}` : accountId ? `${provider}:acct:${accountId}` : provider;
}
type LimitEpisode = { limit: "usage" | "credits"; startedAt: string; lastDetectedAt: string; resetsAt?: string; sessionId: string; runId?: string; accountId?: string; quotaPoolId?: string };
type JournalTransition =
  | { kind: "recovery"; at: number; iso: string; provider: Provider; sessionId: string; accountId?: string; quotaPoolId?: string; scopeKey: string }
  | { kind: "limit"; at: number; iso: string; provider: Provider; limit: "usage" | "credits"; resetsAt?: string; sessionId: string; runId?: string; accountId?: string; quotaPoolId?: string }
  | { kind: "single-limit"; at: number };
type SessionCursor = { provider: Provider; accountId?: string; quotaPoolId?: string; scopeKey: string; cursor: number; limitAt?: number; singleLimitAt?: number; turnAt?: string; pending: JournalTransition[] };
type State = {
  limits: Partial<Record<Provider, ProviderLimit>>;
  cleared: Partial<Record<Provider, string>>;
  episodes?: Partial<Record<Provider, LimitEpisode>>;
  history?: ProviderLimitEvent[];
  poolLimits?: Record<string, ProviderLimit>;
  poolCleared?: Record<string, string>;
  poolEpisodes?: Record<string, LimitEpisode>;
};

const SCOPE = "provider-limits";
const DAY_MS = 86_400_000;
const HISTORY_DAYS = 30;
const MAX_HISTORY = 500;
const UNSTATED_MS = 15 * 60_000;
const SUPPORTED_PROVIDERS = new Set<Provider>(["claude", "codex", "antigravity"]);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isSafeProviderKey = (key: string) => key.length > 0 && !UNSAFE_KEYS.has(key) && !(key in Object.prototype);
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
    && (value.runId === undefined || typeof value.runId === "string")
    && (value.accountId === undefined || typeof value.accountId === "string")
    && (value.quotaPoolId === undefined || typeof value.quotaPoolId === "string");
}

function validEvent(value: unknown): value is ProviderLimitEvent {
  return isRecord(value) && typeof value.provider === "string" && (value.limit === "usage" || value.limit === "credits")
    && typeof value.detectedAt === "string" && time(value.detectedAt) !== undefined && typeof value.sessionId === "string"
    && (value.resetsAt === undefined || (typeof value.resetsAt === "string" && time(value.resetsAt) !== undefined))
    && (value.runId === undefined || typeof value.runId === "string")
    && (value.accountId === undefined || typeof value.accountId === "string")
    && (value.quotaPoolId === undefined || typeof value.quotaPoolId === "string");
}

function validEpisode(value: unknown): value is LimitEpisode {
  return isRecord(value) && (value.limit === "usage" || value.limit === "credits")
    && typeof value.startedAt === "string" && time(value.startedAt) !== undefined
    && typeof value.lastDetectedAt === "string" && time(value.lastDetectedAt) !== undefined
    && typeof value.sessionId === "string"
    && (value.resetsAt === undefined || (typeof value.resetsAt === "string" && time(value.resetsAt) !== undefined))
    && (value.runId === undefined || typeof value.runId === "string")
    && (value.accountId === undefined || typeof value.accountId === "string")
    && (value.quotaPoolId === undefined || typeof value.quotaPoolId === "string");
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
    ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
    ...(entry.quotaPoolId !== undefined ? { quotaPoolId: entry.quotaPoolId } : {}),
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
    ...(item.accountId !== undefined ? { accountId: item.accountId } : {}),
    ...(item.quotaPoolId !== undefined ? { quotaPoolId: item.quotaPoolId } : {}),
  };
}

function normalizeEpisode(entry: LimitEpisode): LimitEpisode {
  return {
    limit: entry.limit,
    startedAt: entry.startedAt,
    lastDetectedAt: entry.lastDetectedAt,
    ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
    sessionId: entry.sessionId,
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
    ...(entry.quotaPoolId !== undefined ? { quotaPoolId: entry.quotaPoolId } : {}),
  };
}

function episodeFromLimit(entry: ProviderLimit): LimitEpisode {
  return {
    limit: entry.limit === "credits" ? "credits" : "usage",
    startedAt: entry.detectedAt,
    lastDetectedAt: entry.detectedAt,
    ...(entry.resetsAt !== undefined ? { resetsAt: entry.resetsAt } : {}),
    sessionId: entry.sessionId,
    ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
    ...(entry.accountId !== undefined ? { accountId: entry.accountId } : {}),
    ...(entry.quotaPoolId !== undefined ? { quotaPoolId: entry.quotaPoolId } : {}),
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
        episodes[provider as Provider] = normalizeEpisode(entry);
      }
    }
  } else {
    for (const [provider, entry] of Object.entries(limits)) {
      if (entry) episodes[provider as Provider] = episodeFromLimit(entry);
    }
  }
  const poolLimits: Record<string, ProviderLimit> = {};
  if (isRecord(value.poolLimits)) {
    for (const [scopeKey, entry] of Object.entries(value.poolLimits)) {
      if (isSafeProviderKey(scopeKey) && isRecord(entry) && typeof entry.provider === "string" && isSafeProviderKey(entry.provider) && validLimit(entry, entry.provider) && limitScopeKey(entry.provider, entry.quotaPoolId, entry.accountId) === scopeKey) {
        poolLimits[scopeKey] = normalizeLimit(entry);
      }
    }
  }
  const poolCleared: Record<string, string> = {};
  if (isRecord(value.poolCleared)) {
    for (const [scopeKey, entry] of Object.entries(value.poolCleared)) {
      if (isSafeProviderKey(scopeKey) && typeof entry === "string" && time(entry) !== undefined) {
        poolCleared[scopeKey] = entry;
      }
    }
  }
  const poolEpisodes: Record<string, LimitEpisode> = {};
  if (isRecord(value.poolEpisodes)) {
    for (const [scopeKey, entry] of Object.entries(value.poolEpisodes)) {
      if (isSafeProviderKey(scopeKey) && validEpisode(entry)) {
        poolEpisodes[scopeKey] = normalizeEpisode(entry);
      }
    }
  } else {
    for (const [scopeKey, entry] of Object.entries(poolLimits)) {
      poolEpisodes[scopeKey] = episodeFromLimit(entry);
    }
  }
  return {
    limits,
    cleared,
    ...(Object.keys(episodes).length > 0 ? { episodes } : {}),
    ...(history && history.length > 0 ? { history } : {}),
    ...(Object.keys(poolLimits).length > 0 ? { poolLimits } : {}),
    ...(Object.keys(poolCleared).length > 0 ? { poolCleared } : {}),
    ...(Object.keys(poolEpisodes).length > 0 ? { poolEpisodes } : {}),
  };
}

export const switchesMember = (data: Record<string, unknown>): data is LimitObservation =>
  data.kind === "provider-limit" && (data.confidence === "corroborated" || (data.source === "hook" && data.provider === "claude"));

export class ProviderLimits {
  private state: State = { limits: {}, cleared: {} };
  private readonly sessions = new Map<string, SessionCursor>();
  private readonly recovery = new Map<string, SessionCursor>();
  private configuredPools = new Map<Provider, string[]>();
  private listener?: () => void;
  constructor(private readonly file: string, private readonly key: Buffer, configuredPoolsByProvider?: ConfiguredPoolsByProvider) {
    if (configuredPoolsByProvider) this.setConfiguredPools(configuredPoolsByProvider);
    if (existsSync(file)) try {
      this.state = unsealWith(key, SCOPE, readFileSync(file, "utf8"), parseStoredState);
    } catch (error) {
      console.warn(`[Infinite] Provider limits cannot be read and start empty: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  setConfiguredPools(configuredPoolsByProvider: ConfiguredPoolsByProvider): void {
    const next = new Map<Provider, string[]>();
    for (const [providerKey, pools] of Object.entries(configuredPoolsByProvider)) {
      if (!pools || pools.length === 0) continue;
      const provider = providerKey as Provider;
      const keys = [...new Set(pools.filter(Boolean).map(pool => (pool.startsWith(`${provider}:`) ? pool : limitScopeKey(provider, pool))))];
      if (keys.length > 0) next.set(provider, keys);
    }
    this.configuredPools = next;
  }
  private isMultiPool(provider: Provider): boolean {
    return (this.configuredPools.get(provider)?.length ?? 0) >= 2;
  }
  private activeFrom(entry: ProviderLimit | undefined, nowMs: number): ProviderLimit | undefined {
    return entry && Date.parse(entry.expiresAt) > nowMs ? entry : undefined;
  }
  private appendEpisodeHistory(
    open: LimitEpisode | undefined,
    limit: Omit<ProviderLimit, "expiresAt">,
    kind: "usage" | "credits",
    detected: number,
    resets: number | undefined,
    matchesScope: (item: ProviderLimitEvent) => boolean,
  ): LimitEpisode | undefined {
    if (open) {
      open.lastDetectedAt = limit.detectedAt;
      if (resets !== undefined && open.resetsAt === undefined) {
        open.resetsAt = limit.resetsAt;
        const matchIndex = this.state.history?.findIndex(item => matchesScope(item) && item.detectedAt === open.startedAt) ?? -1;
        if (matchIndex >= 0 && this.state.history) {
          this.state.history[matchIndex] = normalizeEvent({ ...this.state.history[matchIndex]!, resetsAt: limit.resetsAt });
        }
      }
      return undefined;
    }
    const episode: LimitEpisode = {
      limit: kind,
      startedAt: limit.detectedAt,
      lastDetectedAt: limit.detectedAt,
      ...(resets === undefined ? {} : { resetsAt: limit.resetsAt }),
      sessionId: limit.sessionId,
      ...(limit.runId === undefined ? {} : { runId: limit.runId }),
      ...(limit.accountId === undefined ? {} : { accountId: limit.accountId }),
      ...(limit.quotaPoolId === undefined ? {} : { quotaPoolId: limit.quotaPoolId }),
    };
    const event = normalizeEvent({
      provider: limit.provider,
      limit: kind,
      detectedAt: limit.detectedAt,
      ...(resets === undefined ? {} : { resetsAt: limit.resetsAt }),
      sessionId: limit.sessionId,
      ...(limit.runId === undefined ? {} : { runId: limit.runId }),
      ...(limit.accountId === undefined ? {} : { accountId: limit.accountId }),
      ...(limit.quotaPoolId === undefined ? {} : { quotaPoolId: limit.quotaPoolId }),
    });
    const cutoff = detected - HISTORY_DAYS * DAY_MS;
    const kept = (this.state.history ?? []).filter(item => {
      const at = time(item.detectedAt);
      return at !== undefined && at >= cutoff && !(matchesScope(item) && item.detectedAt === event.detectedAt);
    });
    kept.push(event);
    kept.sort((a, b) => (time(a.detectedAt) ?? 0) - (time(b.detectedAt) ?? 0));
    this.state.history = kept.slice(-MAX_HISTORY);
    return episode;
  }
  observe(limit: Omit<ProviderLimit, "expiresAt">) {
    const detected = time(limit.detectedAt);
    if (detected === undefined) return;
    const hasScope = Boolean(limit.quotaPoolId || limit.accountId);
    const scopeKey = limitScopeKey(limit.provider, limit.quotaPoolId, limit.accountId);
    const multiPool = this.isMultiPool(limit.provider);
    const legacyFloor = Math.max(time(this.state.limits[limit.provider]?.detectedAt) ?? -Infinity, time(this.state.cleared[limit.provider]) ?? -Infinity);
    const floor = hasScope
      ? Math.max(time(this.state.poolLimits?.[scopeKey]?.detectedAt) ?? -Infinity, time(this.state.poolCleared?.[scopeKey]) ?? -Infinity, multiPool ? -Infinity : legacyFloor)
      : legacyFloor;
    if (detected <= floor) return;
    const { resetsAt, ...entry } = limit, resets = time(resetsAt);
    const kind = limit.limit ?? "usage";
    const normalized = normalizeLimit({
      ...entry,
      limit: kind,
      ...(resets === undefined ? {} : { resetsAt }),
      expiresAt: new Date(resets === undefined ? detected + UNSTATED_MS : Math.min(resets, detected + DAY_MS)).toISOString(),
    });
    if (hasScope) {
      this.state.poolLimits = { ...this.state.poolLimits, [scopeKey]: normalized };
      const created = this.appendEpisodeHistory(
        this.state.poolEpisodes?.[scopeKey],
        normalized,
        kind,
        detected,
        resets,
        item => item.provider === limit.provider && limitScopeKey(item.provider, item.quotaPoolId, item.accountId) === scopeKey,
      );
      if (created) this.state.poolEpisodes = { ...this.state.poolEpisodes, [scopeKey]: created };
      if (!multiPool) {
        this.state.limits[limit.provider] = normalized;
        if (created) this.state.episodes = { ...this.state.episodes, [limit.provider]: { ...created } };
        else if (this.state.episodes?.[limit.provider]) {
          this.state.episodes[limit.provider]!.lastDetectedAt = limit.detectedAt;
          if (resets !== undefined && this.state.episodes[limit.provider]!.resetsAt === undefined) {
            this.state.episodes[limit.provider]!.resetsAt = resetsAt;
          }
        }
      }
    } else {
      this.state.limits[limit.provider] = normalized;
      const created = this.appendEpisodeHistory(
        this.state.episodes?.[limit.provider],
        normalized,
        kind,
        detected,
        resets,
        item => item.provider === limit.provider && !item.quotaPoolId && !item.accountId,
      );
      if (created) this.state.episodes = { ...this.state.episodes, [limit.provider]: created };
    }
    this.save();
  }
  clear(provider: Provider, at = new Date().toISOString()) {
    const poolKeys = Object.keys(this.state.poolLimits ?? {}).filter(key => this.state.poolLimits![key]?.provider === provider);
    const episodeKeys = Object.keys(this.state.poolEpisodes ?? {}).filter(key => key === provider || key.startsWith(`${provider}:`));
    if (!this.state.limits[provider] && !this.state.episodes?.[provider] && poolKeys.length === 0 && episodeKeys.length === 0) return;
    delete this.state.limits[provider];
    if (this.state.episodes?.[provider]) delete this.state.episodes[provider];
    this.state.cleared[provider] = at;
    for (const key of poolKeys) {
      delete this.state.poolLimits![key];
      this.state.poolCleared = { ...this.state.poolCleared, [key]: at };
    }
    for (const key of episodeKeys) {
      delete this.state.poolEpisodes![key];
      this.state.poolCleared = { ...this.state.poolCleared, [key]: at };
    }
    this.save();
  }
  private clearUnscopedProvider(provider: Provider, at = new Date().toISOString()) {
    const legacy = this.state.limits[provider];
    const episode = this.state.episodes?.[provider];
    const clearLimit = Boolean(legacy && !legacy.quotaPoolId && !legacy.accountId);
    const clearEpisode = Boolean(episode && !episode.quotaPoolId && !episode.accountId);
    if (!clearLimit && !clearEpisode) return;
    if (clearLimit) delete this.state.limits[provider];
    if (clearEpisode && this.state.episodes) delete this.state.episodes[provider];
    this.state.cleared[provider] = at;
    this.save();
  }
  clearScope(provider: Provider, quotaPoolId?: string, accountId?: string, at = new Date().toISOString()) {
    if (!quotaPoolId && !accountId) {
      this.clear(provider, at);
      return;
    }
    const scopeKey = limitScopeKey(provider, quotaPoolId, accountId);
    const hasPool = Boolean(this.state.poolLimits?.[scopeKey] || this.state.poolEpisodes?.[scopeKey]);
    const legacy = this.state.limits[provider];
    const mirrored = !this.isMultiPool(provider) && legacy !== undefined
      && limitScopeKey(provider, legacy.quotaPoolId, legacy.accountId) === scopeKey;
    if (!hasPool && !mirrored) return;
    if (this.state.poolLimits?.[scopeKey]) delete this.state.poolLimits[scopeKey];
    if (this.state.poolEpisodes?.[scopeKey]) delete this.state.poolEpisodes[scopeKey];
    this.state.poolCleared = { ...this.state.poolCleared, [scopeKey]: at };
    if (mirrored) {
      delete this.state.limits[provider];
      if (this.state.episodes?.[provider]) delete this.state.episodes[provider];
      this.state.cleared[provider] = at;
    }
    this.save();
  }
  activePoolLimits(now = new Date()): ProviderLimit[] {
    const nowMs = now.getTime();
    const out: ProviderLimit[] = [];
    const seenKeys = new Set<string>();
    for (const [scopeKey, entry] of Object.entries(this.state.poolLimits ?? {})) {
      const active = this.activeFrom(entry, nowMs);
      if (!active) continue;
      out.push(active);
      seenKeys.add(scopeKey);
    }
    for (const entry of Object.values(this.state.limits)) {
      const active = this.activeFrom(entry, nowMs);
      if (!active) continue;
      const scopeKey = limitScopeKey(active.provider, active.quotaPoolId, active.accountId);
      if (seenKeys.has(scopeKey)) continue;
      out.push(active);
    }
    return out;
  }
  active(now = new Date()): ProviderLimit[] {
    const nowMs = now.getTime();
    const result: ProviderLimit[] = [];
    const providers = new Set<Provider>([
      ...(Object.keys(this.state.limits) as Provider[]),
      ...this.configuredPools.keys(),
    ]);
    for (const provider of providers) {
      const legacy = this.activeFrom(this.state.limits[provider], nowMs);
      const configured = this.configuredPools.get(provider);
      if (configured && configured.length >= 2) {
        if (legacy && !legacy.quotaPoolId && !legacy.accountId) {
          result.push(legacy);
          continue;
        }
        const poolEntries = configured.map(key => this.activeFrom(this.state.poolLimits?.[key], nowMs));
        if (poolEntries.every((item): item is ProviderLimit => item !== undefined)) {
          const earliest = poolEntries.reduce((best, item) => Date.parse(item.expiresAt) < Date.parse(best.expiresAt) ? item : best);
          const { quotaPoolId: _qp, accountId: _acct, ...providerLevel } = earliest;
          result.push(providerLevel);
        }
        continue;
      }
      if (legacy) result.push(legacy);
    }
    return result;
  }
  isPoolLimited(provider: Provider, quotaPoolId?: string, accountId?: string, now = new Date()): boolean {
    const nowMs = now.getTime();
    if (!quotaPoolId && !accountId) {
      return this.active(now).some(limit => limit.provider === provider);
    }
    const scopeKey = limitScopeKey(provider, quotaPoolId, accountId);
    if (this.activeFrom(this.state.poolLimits?.[scopeKey], nowMs)) return true;
    if (quotaPoolId && this.activeFrom(this.state.poolLimits?.[limitScopeKey(provider, quotaPoolId)], nowMs)) return true;
    if (accountId && this.activeFrom(this.state.poolLimits?.[limitScopeKey(provider, undefined, accountId)], nowMs)) return true;
    const legacy = this.activeFrom(this.state.limits[provider], nowMs);
    if (legacy && !legacy.quotaPoolId && !legacy.accountId) return true;
    return this.isMultiPool(provider) && this.active(now).some(limit => limit.provider === provider);
  }
  limited(now = new Date()): Set<Provider> { return new Set(this.active(now).map(limit => limit.provider)); }
  limitedScopes(now = new Date()): Set<string> {
    const scopes = new Set<string>();
    for (const limit of this.activePoolLimits(now)) {
      scopes.add(limitScopeKey(limit.provider, limit.quotaPoolId, limit.accountId));
    }
    for (const limit of this.active(now)) scopes.add(limit.provider);
    return scopes;
  }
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
    session: LimitRow,
    map: Map<string, SessionCursor>,
    fallbackMap?: Map<string, SessionCursor>,
  ): { drained: boolean; seen: SessionCursor } | undefined {
    const scopeKey = limitScopeKey(session.provider, session.quotaPoolId, session.accountId);
    const seen = map.get(session.id) ?? fallbackMap?.get(session.id) ?? {
      provider: session.provider,
      ...(session.accountId ? { accountId: session.accountId } : {}),
      ...(session.quotaPoolId ? { quotaPoolId: session.quotaPoolId } : {}),
      scopeKey,
      cursor: 0,
      pending: [],
    };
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
            ...(session.accountId ? { accountId: session.accountId } : {}),
            ...(session.quotaPoolId ? { quotaPoolId: session.quotaPoolId } : {}),
          });
        } else {
          seen.pending.push({ kind: "single-limit", at });
        }
      } else if (recoveryTurnEnd(event.data as unknown as SignalData)) {
        if (at > (time(seen.turnAt) ?? -Infinity)) seen.turnAt = event.at;
        seen.pending.push({
          kind: "recovery",
          at,
          iso: event.at,
          provider: session.provider,
          sessionId: session.id,
          ...(session.accountId ? { accountId: session.accountId } : {}),
          ...(session.quotaPoolId ? { quotaPoolId: session.quotaPoolId } : {}),
          scopeKey,
        });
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
    const nowMs = now.getTime();
    for (const item of ordered) {
      if (item.kind === "recovery") {
        const hasScope = Boolean(item.quotaPoolId || item.accountId);
        if (hasScope) {
          const poolEntry = this.activeFrom(this.state.poolLimits?.[item.scopeKey], nowMs);
          const poolEpisode = this.state.poolEpisodes?.[item.scopeKey];
          const poolSince = poolEntry ? Date.parse(poolEntry.detectedAt) : poolEpisode ? Date.parse(poolEpisode.lastDetectedAt) : undefined;
          if (poolSince !== undefined && item.at > poolSince) this.clearScope(item.provider, item.quotaPoolId, item.accountId, item.iso);
          const legacyEntry = this.activeFrom(this.state.limits[item.provider], nowMs);
          const legacyEpisode = this.state.episodes?.[item.provider];
          if ((!legacyEntry || (!legacyEntry.quotaPoolId && !legacyEntry.accountId)) && (!legacyEpisode || (!legacyEpisode.quotaPoolId && !legacyEpisode.accountId))) {
            const legacySince = legacyEntry ? Date.parse(legacyEntry.detectedAt) : legacyEpisode ? Date.parse(legacyEpisode.lastDetectedAt) : undefined;
            if (legacySince !== undefined && item.at > legacySince) this.clearUnscopedProvider(item.provider, item.iso);
          }
        } else {
          const legacyEntry = this.activeFrom(this.state.limits[item.provider], nowMs);
          const legacyEpisode = this.state.episodes?.[item.provider];
          const entryUnscoped = legacyEntry && !legacyEntry.quotaPoolId && !legacyEntry.accountId ? legacyEntry : undefined;
          const episodeUnscoped = legacyEpisode && !legacyEpisode.quotaPoolId && !legacyEpisode.accountId ? legacyEpisode : undefined;
          const sinceMs = entryUnscoped ? Date.parse(entryUnscoped.detectedAt) : episodeUnscoped ? Date.parse(episodeUnscoped.lastDetectedAt) : undefined;
          if (sinceMs !== undefined && item.at > sinceMs) this.clearUnscopedProvider(item.provider, item.iso);
        }
      } else {
        this.observe({
          provider: item.provider,
          limit: item.limit,
          detectedAt: item.iso,
          ...(item.resetsAt ? { resetsAt: item.resetsAt } : {}),
          sessionId: item.sessionId,
          ...(item.runId ? { runId: item.runId } : {}),
          ...(item.accountId ? { accountId: item.accountId } : {}),
          ...(item.quotaPoolId ? { quotaPoolId: item.quotaPoolId } : {}),
          confidence: "corroborated",
        });
      }
    }
  }
  private scopeStateFor(session: Pick<LimitRow, "provider" | "quotaPoolId" | "accountId">, now: Date): { active: boolean; episode: boolean } {
    const nowMs = now.getTime();
    const hasScope = Boolean(session.quotaPoolId || session.accountId);
    const scopeKey = limitScopeKey(session.provider, session.quotaPoolId, session.accountId);
    if (hasScope) {
      const poolActive = Boolean(this.activeFrom(this.state.poolLimits?.[scopeKey], nowMs));
      const poolEp = Boolean(this.state.poolEpisodes?.[scopeKey]);
      const legacy = this.activeFrom(this.state.limits[session.provider], nowMs);
      const legacyEp = this.state.episodes?.[session.provider];
      const multi = this.isMultiPool(session.provider);
      const legacyMatches = Boolean(legacy && (!multi || (!legacy.quotaPoolId && !legacy.accountId)));
      const legacyEpMatches = Boolean(legacyEp && (!multi || (!legacyEp.quotaPoolId && !legacyEp.accountId)));
      return { active: poolActive || legacyMatches, episode: poolEp || legacyEpMatches };
    }
    return {
      active: Boolean(this.active(now).find(limit => limit.provider === session.provider)),
      episode: Boolean(this.state.episodes?.[session.provider]),
    };
  }
  private scanOpenProviders(sessions: LimitSessions, rows: LimitRow[], now: Date, scanned: Set<string>, undrained: Set<string>): void {
    const transitions: Exclude<JournalTransition, { kind: "single-limit" }>[] = [];
    for (const session of rows) {
      if (scanned.has(session.id)) continue;
      const scope = this.scopeStateFor(session, now);
      if (!scope.active && !scope.episode) continue;
      const map = scope.active ? this.sessions : this.recovery;
      const fallback = scope.active ? this.recovery : this.sessions;
      const read = this.drainCursor(sessions, session, map, fallback);
      scanned.add(session.id);
      if (read === undefined) continue;
      if (read.drained) transitions.push(...this.extractTransitions(read.seen));
      else undrained.add(limitScopeKey(session.provider, session.quotaPoolId, session.accountId));
    }
    if (transitions.length > 0) this.replayTransitions(transitions, now);
  }
  async reconcile(sessions: LimitSessions, rows: LimitRow[], now = new Date()) {
    const scanned = new Set<string>();
    const undrained = new Set<string>();
    this.scanOpenProviders(sessions, rows, now, scanned, undrained);
    let observedNew = false;
    for (const session of rows) {
      const shown = session.attention.limit;
      if (SUPPORTED_PROVIDERS.has(session.provider) && shown?.confidence === "corroborated") {
        const hasScope = Boolean(session.quotaPoolId || session.accountId);
        const scopeKey = limitScopeKey(session.provider, session.quotaPoolId, session.accountId);
        const existingStored = hasScope
          ? Boolean(this.state.poolLimits?.[scopeKey] || this.state.poolEpisodes?.[scopeKey])
          : Boolean(this.state.limits[session.provider] || this.state.episodes?.[session.provider]);
        if ((undrained.has(scopeKey) || (!hasScope && undrained.has(session.provider))) && existingStored) continue;
        const before = hasScope ? this.state.poolLimits?.[scopeKey]?.detectedAt : this.state.limits[session.provider]?.detectedAt;
        this.observe({
          provider: session.provider,
          ...(shown.limit ? { limit: shown.limit } : {}),
          detectedAt: shown.since,
          ...(shown.resetsAt ? { resetsAt: shown.resetsAt } : {}),
          sessionId: session.id,
          ...(session.team ? { runId: session.team.runId } : {}),
          ...(session.accountId ? { accountId: session.accountId } : {}),
          ...(session.quotaPoolId ? { quotaPoolId: session.quotaPoolId } : {}),
          confidence: "corroborated",
        });
        const after = hasScope ? this.state.poolLimits?.[scopeKey]?.detectedAt : this.state.limits[session.provider]?.detectedAt;
        if (after !== before) observedNew = true;
      }
    }
    if (observedNew) this.scanOpenProviders(sessions, rows, now, scanned, undrained);
    const listed = new Set(rows.map(row => row.id));
    for (const cursors of [this.sessions, this.recovery]) {
      for (const [sessionId, seen] of cursors) {
        if (!listed.has(sessionId)) {
          cursors.delete(sessionId);
          continue;
        }
        const scope = this.scopeStateFor(seen, now);
        const destination = scope.active ? this.sessions : scope.episode ? this.recovery : undefined;
        if (destination === cursors) continue;
        cursors.delete(sessionId);
        destination?.set(sessionId, seen);
      }
    }
  }
  private save() { writeSealed(this.file, this.key, SCOPE, this.state); try { this.listener?.(); } catch {} }
}
