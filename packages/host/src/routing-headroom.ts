import type { UsageConfig } from "./config.js";
import type { EvidenceDb } from "./evidence/types.js";
import { median } from "./outcome-cells.js";
import { limitScopeKey, type ProviderLimitEvent } from "./provider-limits.js";
import type { ProviderHeadroom } from "./routing-types.js";
import type { TeamModelProfile } from "./team-types.js";
import type { Provider } from "./types.js";
import { listPriceUsage } from "./usage.js";
import { providerUsageRevision, quotaPoolUsageRevision, readRecords } from "./usage-store.js";
import type { QuotaSnapshot, QuotaWindow } from "./wave-p0-types.js";

export const SHORT_WINDOW_MS = 5 * 3_600_000;
export const LONG_WINDOW_MS = 7 * 86_400_000;
export const SHORT_RESET_MAX_MS = 24 * 3_600_000;
export const LIMIT_LOOKBACK_MS = 30 * 86_400_000;
export const MIN_LIMIT_EVENTS = 2;
export const PRESSURE_KNEE = 0.5;
export const NEAR_HEADROOM = 0.2;
const MICRO_DOLLARS = 1_000_000;

export type HeadroomUsagePoint = {
  completedAt: string;
  listUsd: number | null;
  tokens: number;
  quotaPoolId?: string;
  accountId?: string;
};

export type QuotaPoolHeadroomTarget = {
  quotaPoolId: string;
  provider: Provider;
  accountId?: string;
  accountIds?: readonly string[];
};

export type HeadroomLookupOptions = {
  quotaSnapshots?: ReadonlyMap<string, QuotaSnapshot>;
  activePoolLimits?: ReadonlySet<string>;
};

type ParsedPoint = { at: number; microUsd: number | null; tokens: number };
type PrefixIndex = { times: number[]; microUsd: number[]; tokens: number[]; unpriced: number[] };

export function limitPressure(headroom: number | null | undefined): number {
  if (headroom === null || headroom === undefined || !Number.isFinite(headroom)) return 0;
  if (headroom >= PRESSURE_KNEE) return 0;
  const clamped = Math.max(0, headroom);
  return (PRESSURE_KNEE - clamped) / PRESSURE_KNEE;
}

export function isNearLimit(headroom: number | null | undefined): boolean {
  return headroom !== null && headroom !== undefined && Number.isFinite(headroom) && headroom < NEAR_HEADROOM;
}

function windowClass(detectedMs: number, resetsAt?: string): "short" | "long" {
  if (resetsAt === undefined) return "long";
  const resetsMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetsMs)) return "long";
  const delta = resetsMs - detectedMs;
  return delta >= 0 && delta <= SHORT_RESET_MAX_MS ? "short" : "long";
}

function buildIndex(points: readonly ParsedPoint[]): PrefixIndex {
  const sorted = [...points].sort((a, b) => a.at - b.at);
  const count = sorted.length;
  const times = new Array<number>(count);
  const microUsd = new Array<number>(count + 1);
  const tokens = new Array<number>(count + 1);
  const unpriced = new Array<number>(count + 1);
  microUsd[0] = 0;
  tokens[0] = 0;
  unpriced[0] = 0;
  for (let i = 0; i < count; i++) {
    const point = sorted[i]!;
    times[i] = point.at;
    microUsd[i + 1] = microUsd[i]! + (point.microUsd ?? 0);
    tokens[i + 1] = tokens[i]! + point.tokens;
    unpriced[i + 1] = unpriced[i]! + (point.microUsd === null ? 1 : 0);
  }
  return { times, microUsd, tokens, unpriced };
}

function upperBound(sorted: readonly number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function classHeadroom(
  eventTimes: readonly number[],
  windowMs: number,
  index: PrefixIndex,
  nowMs: number,
): { headroom: number; near: boolean; unit: "usd" | "tokens" } | undefined {
  if (eventTimes.length < MIN_LIMIT_EVENTS) return undefined;
  const rangeOf = (endMs: number): [number, number] => [
    upperBound(index.times, endMs - windowMs),
    upperBound(index.times, endMs),
  ];
  const eventRanges = eventTimes.map(rangeOf);
  const currentRange = rangeOf(nowMs);
  const useUsd = index.unpriced[currentRange[1]] === index.unpriced[currentRange[0]]
    && eventRanges.every(([lo, hi]) => index.unpriced[hi] === index.unpriced[lo]);
  const totals = useUsd ? index.microUsd : index.tokens;
  const ceiling = median(eventRanges.map(([lo, hi]) => totals[hi]! - totals[lo]!));
  if (ceiling === null || ceiling <= 0) return undefined;
  const used = totals[currentRange[1]]! - totals[currentRange[0]]!;
  const remaining = Math.max(0, ceiling - used);
  const headroom = Math.min(1, remaining / ceiling);
  const near = Math.round(remaining * 2) * 5 < Math.round(ceiling * 2);
  return { headroom, near, unit: useUsd ? "usd" : "tokens" };
}

export function quotaSnapshotHeadroom(snapshot: QuotaSnapshot | undefined, nowMs = Date.now()): ProviderHeadroom | undefined {
  if (!snapshot || snapshot.status === "unknown" || snapshot.status === "unsupported" || !snapshot.windows.length) {
    return undefined;
  }
  if (snapshot.status === "stale") return undefined;
  if (snapshot.fetchedAt) {
    const fetchedMs = Date.parse(snapshot.fetchedAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(fetchedMs) || nowMs - fetchedMs > snapshot.staleAfterMs) {
      return undefined;
    }
  }
  const rawMax = Math.max(...snapshot.windows.map(window => window.usedPercent));
  if (!Number.isFinite(rawMax)) return undefined;
  const maxUsedPercent = Math.max(0, Math.min(100, rawMax));
  if (snapshot.status === "limited" || maxUsedPercent >= 100) {
    return { headroom: 0, basis: "limited", pressure: 1, near: true, unit: "percent" };
  }
  const rem = Math.max(0, Math.min(1, (100 - maxUsedPercent) / 100));
  return {
    headroom: rem,
    basis: snapshot.source === "provider"
      ? "provider"
      : snapshot.source === "estimated"
        ? "estimated"
        : "observed",
    pressure: limitPressure(rem),
    near: isNearLimit(rem),
    unit: "percent",
  };
}

function estimateStatisticalHeadroom(
  events: readonly Pick<ProviderLimitEvent, "limit" | "detectedAt" | "resetsAt">[],
  usage: readonly HeadroomUsagePoint[],
  nowMs: number,
): ProviderHeadroom {
  const cutoff = nowMs - LIMIT_LOOKBACK_MS;
  const shortTimes: number[] = [];
  const longTimes: number[] = [];
  for (const event of events) {
    if (event.limit !== "usage") continue;
    const at = Date.parse(event.detectedAt);
    if (!Number.isFinite(at) || at < cutoff || at > nowMs) continue;
    if (windowClass(at, event.resetsAt) === "short") shortTimes.push(at);
    else longTimes.push(at);
  }
  if (shortTimes.length < MIN_LIMIT_EVENTS && longTimes.length < MIN_LIMIT_EVENTS) {
    return { headroom: null, basis: "unestimated", pressure: 0, near: false };
  }
  const points: ParsedPoint[] = [];
  for (const item of usage) {
    const at = Date.parse(item.completedAt);
    if (!Number.isFinite(at)) continue;
    const microUsd = item.listUsd !== null && Number.isFinite(item.listUsd) && item.listUsd >= 0
      ? Math.round(item.listUsd * MICRO_DOLLARS)
      : null;
    points.push({ at, microUsd, tokens: item.tokens });
  }
  const index = buildIndex(points);
  const estimates = [
    classHeadroom(shortTimes, SHORT_WINDOW_MS, index, nowMs),
    classHeadroom(longTimes, LONG_WINDOW_MS, index, nowMs),
  ].filter((value): value is NonNullable<typeof value> => value !== undefined);
  if (estimates.length === 0) return { headroom: null, basis: "unestimated", pressure: 0, near: false };
  const lowest = estimates.reduce((best, item) => (
    item.headroom < best.headroom || (item.headroom === best.headroom && item.near && !best.near) ? item : best
  ));
  return {
    headroom: lowest.headroom,
    basis: "estimated",
    pressure: limitPressure(lowest.headroom),
    near: lowest.near,
    unit: lowest.unit,
  };
}

function targetAccountIds(target: Pick<QuotaPoolHeadroomTarget, "accountId" | "accountIds">): string[] {
  const out = new Set<string>(target.accountIds ?? []);
  if (target.accountId) out.add(target.accountId);
  return [...out];
}

function poolIsLimited(
  provider: Provider,
  quotaPoolId: string,
  accountIds: readonly string[],
  limited?: ReadonlySet<Provider>,
  activePoolLimits?: ReadonlySet<string>,
): boolean {
  if (limited?.has(provider)) return true;
  if (!activePoolLimits || activePoolLimits.size === 0) return false;
  if (activePoolLimits.has(provider)) return true;
  if (activePoolLimits.has(limitScopeKey(provider, quotaPoolId)) || activePoolLimits.has(quotaPoolId)) return true;
  return accountIds.some(acct => activePoolLimits.has(limitScopeKey(provider, undefined, acct)) || activePoolLimits.has(acct));
}

function eventMatchesPool(
  event: Pick<ProviderLimitEvent, "provider" | "quotaPoolId" | "accountId">,
  provider: Provider,
  quotaPoolId: string,
  accountIds: readonly string[],
): boolean {
  if (event.provider !== provider) return false;
  if (event.quotaPoolId !== undefined) return event.quotaPoolId === quotaPoolId;
  if (event.accountId !== undefined) return accountIds.includes(event.accountId);
  return false;
}

export function providerHeadroom(input: {
  provider: Provider;
  limited: ReadonlySet<Provider>;
  events: readonly Pick<ProviderLimitEvent, "provider" | "limit" | "detectedAt" | "resetsAt">[];
  usage: readonly HeadroomUsagePoint[];
  now: string;
  quotaSnapshot?: QuotaSnapshot;
}): ProviderHeadroom {
  if (input.limited.has(input.provider)) {
    return { headroom: 0, basis: "limited", pressure: 1, near: true };
  }
  const nowMs = Date.parse(input.now);
  const authoritative = quotaSnapshotHeadroom(input.quotaSnapshot, nowMs);
  if (authoritative !== undefined) return authoritative;
  if (!Number.isFinite(nowMs)) return { headroom: null, basis: "unestimated", pressure: 0, near: false };
  return estimateStatisticalHeadroom(
    input.events.filter(event => event.provider === input.provider),
    input.usage,
    nowMs,
  );
}

export function quotaPoolHeadroom(input: {
  quotaPoolId: string;
  provider: Provider;
  accountId?: string;
  accountIds?: readonly string[];
  limited?: ReadonlySet<Provider>;
  activePoolLimits?: ReadonlySet<string>;
  quotaSnapshots?: ReadonlyMap<string, QuotaSnapshot>;
  quotaSnapshot?: QuotaSnapshot;
  events: readonly Pick<ProviderLimitEvent, "provider" | "limit" | "detectedAt" | "resetsAt" | "quotaPoolId" | "accountId">[];
  usage: readonly HeadroomUsagePoint[];
  now: string;
}): ProviderHeadroom {
  const accountIds = targetAccountIds(input);
  if (poolIsLimited(input.provider, input.quotaPoolId, accountIds, input.limited, input.activePoolLimits)) {
    return { headroom: 0, basis: "limited", pressure: 1, near: true };
  }
  const nowMs = Date.parse(input.now);
  const snapshot = input.quotaSnapshot ?? input.quotaSnapshots?.get(input.quotaPoolId);
  const authoritative = quotaSnapshotHeadroom(snapshot, nowMs);
  if (authoritative !== undefined) return authoritative;
  if (!Number.isFinite(nowMs)) return { headroom: null, basis: "unestimated", pressure: 0, near: false };
  const poolEvents = input.events.filter(event => eventMatchesPool(event, input.provider, input.quotaPoolId, accountIds));
  const hasScopedUsage = input.usage.some(point => point.quotaPoolId !== undefined || point.accountId !== undefined);
  const poolUsage = hasScopedUsage
    ? input.usage.filter(point => (
        point.quotaPoolId !== undefined
          ? point.quotaPoolId === input.quotaPoolId
          : point.accountId !== undefined
            ? accountIds.includes(point.accountId)
            : false
      ))
    : input.usage;
  const poolEstimate = estimateStatisticalHeadroom(poolEvents, poolUsage, nowMs);
  if (poolEstimate.basis !== "unestimated") return poolEstimate;
  const unscopedEvents = input.events.filter(
    event => event.provider === input.provider && event.quotaPoolId === undefined && event.accountId === undefined,
  );
  if (unscopedEvents.length < MIN_LIMIT_EVENTS) {
    return { headroom: null, basis: "unestimated", pressure: 0, near: false };
  }
  return estimateStatisticalHeadroom(unscopedEvents, input.usage, nowMs);
}

const UNESTIMATED: ProviderHeadroom = { headroom: null, basis: "unestimated", pressure: 0, near: false };
const LIMITED: ProviderHeadroom = { headroom: 0, basis: "limited", pressure: 1, near: true };

function hasUsageTables(db: EvidenceDb): boolean {
  return (db.get<{ n: number }>(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('usage_records', 'usage_sessions')",
  )?.n ?? 0) === 2;
}

export function poolTargetsFor(
  profiles: readonly Pick<TeamModelProfile, "provider" | "accountId" | "quotaPoolId">[],
  quotaSnapshots?: readonly QuotaSnapshot[],
): QuotaPoolHeadroomTarget[] {
  const byPool = new Map<string, { provider: Provider; accounts: Set<string> }>();
  const add = (quotaPoolId: string, provider: Provider, accountIds: readonly (string | undefined)[]) => {
    let entry = byPool.get(quotaPoolId);
    if (!entry) {
      entry = { provider, accounts: new Set() };
      byPool.set(quotaPoolId, entry);
    }
    for (const id of accountIds) if (id) entry.accounts.add(id);
  };
  for (const profile of profiles) {
    if (profile.quotaPoolId) add(profile.quotaPoolId, profile.provider, [profile.accountId]);
  }
  for (const snapshot of quotaSnapshots ?? []) {
    add(snapshot.quotaPoolId, snapshot.provider, snapshot.accountIds);
  }
  return [...byPool.entries()].map(([quotaPoolId, { provider, accounts }]) => ({
    quotaPoolId,
    provider,
    ...(accounts.size > 0 ? { accountIds: [...accounts] } : {}),
  }));
}

function eventsKeyFor(events: readonly ProviderLimitEvent[]): string {
  return events
    .filter(event => event.limit === "usage")
    .map(event => `${event.detectedAt}|${event.resetsAt ?? ""}|${event.quotaPoolId ?? ""}|${event.accountId ?? ""}`)
    .sort()
    .join("\n");
}

function pricesKeyOf(prices: UsageConfig["prices"] | undefined): string {
  return prices === undefined ? "" : JSON.stringify(prices);
}

type ProviderWindowPlan = {
  qualifies: boolean;
  shortQualifies: boolean;
  longQualifies: boolean;
  earliest: number;
  validUntilMs: number;
};

function windowPlanForEvents(events: readonly ProviderLimitEvent[], nowMs: number): ProviderWindowPlan {
  if (!Number.isFinite(nowMs)) {
    return { qualifies: false, shortQualifies: false, longQualifies: false, earliest: Number.POSITIVE_INFINITY, validUntilMs: Number.POSITIVE_INFINITY };
  }
  const cutoff = nowMs - LIMIT_LOOKBACK_MS;
  const shortTimes: number[] = [];
  const longTimes: number[] = [];
  let validUntilMs = Number.POSITIVE_INFINITY;
  for (const event of events) {
    if (event.limit !== "usage") continue;
    const at = Date.parse(event.detectedAt);
    if (!Number.isFinite(at)) continue;
    if (at > nowMs) {
      validUntilMs = Math.min(validUntilMs, at);
      continue;
    }
    if (at < cutoff) continue;
    validUntilMs = Math.min(validUntilMs, at + LIMIT_LOOKBACK_MS + 1);
    if (windowClass(at, event.resetsAt) === "short") shortTimes.push(at);
    else longTimes.push(at);
  }
  const shortQualifies = shortTimes.length >= MIN_LIMIT_EVENTS;
  const longQualifies = longTimes.length >= MIN_LIMIT_EVENTS;
  let earliest = Number.POSITIVE_INFINITY;
  if (shortQualifies) earliest = Math.min(earliest, ...shortTimes.map(at => at - SHORT_WINDOW_MS), nowMs - SHORT_WINDOW_MS);
  if (longQualifies) earliest = Math.min(earliest, ...longTimes.map(at => at - LONG_WINDOW_MS), nowMs - LONG_WINDOW_MS);
  return { qualifies: shortQualifies || longQualifies, shortQualifies, longQualifies, earliest, validUntilMs };
}

function computeScopedHeadroom(
  db: EvidenceDb,
  filter: { providers: [Provider]; quotaPoolId?: string; accountIds?: readonly string[] },
  events: readonly ProviderLimitEvent[],
  prices: UsageConfig["prices"] | undefined,
  nowMs: number,
  plan: ProviderWindowPlan,
): { headroom: ProviderHeadroom; validUntilMs: number } {
  if (!plan.qualifies || !Number.isFinite(plan.earliest)) {
    return { headroom: UNESTIMATED, validUntilMs: plan.validUntilMs };
  }
  let records: ReturnType<typeof readRecords>;
  try {
    records = readRecords(db, {
      ...filter,
      from: new Date(plan.earliest).toISOString(),
    });
  } catch {
    return { headroom: UNESTIMATED, validUntilMs: plan.validUntilMs };
  }
  let validUntilMs = plan.validUntilMs;
  const points: HeadroomUsagePoint[] = [];
  for (const { record } of records) {
    const at = Date.parse(record.completedAt);
    if (!Number.isFinite(at)) continue;
    if (at > nowMs) {
      validUntilMs = Math.min(validUntilMs, at);
      continue;
    }
    if (plan.shortQualifies && at > nowMs - SHORT_WINDOW_MS) {
      validUntilMs = Math.min(validUntilMs, at + SHORT_WINDOW_MS);
    }
    if (plan.longQualifies && at > nowMs - LONG_WINDOW_MS) {
      validUntilMs = Math.min(validUntilMs, at + LONG_WINDOW_MS);
    }
    const priced = listPriceUsage(record, prices);
    const { input, output, reasoning, cacheRead, cacheWrite } = record.tokens;
    points.push({
      completedAt: record.completedAt,
      listUsd: priced.pricing === "unknown" ? null : priced.cost,
      tokens: input + output + reasoning + cacheRead + cacheWrite,
    });
  }
  return {
    headroom: estimateStatisticalHeadroom(events, points, nowMs),
    validUntilMs,
  };
}

function providerSnapshotHeadroom(
  provider: Provider,
  nowMs: number,
  options?: HeadroomLookupOptions,
): ProviderHeadroom | undefined {
  if (!options?.quotaSnapshots || options.quotaSnapshots.size === 0) return undefined;
  const matching: QuotaSnapshot[] = [];
  for (const snapshot of options.quotaSnapshots.values()) {
    if (snapshot.provider === provider) matching.push(snapshot);
  }
  if (matching.length === 0) return undefined;
  const resolved: ProviderHeadroom[] = [];
  for (const snapshot of matching) {
    if (poolIsLimited(provider, snapshot.quotaPoolId, snapshot.accountIds, undefined, options.activePoolLimits)) {
      resolved.push({ headroom: 0, basis: "limited", pressure: 1, near: true, unit: "percent" });
      continue;
    }
    const item = quotaSnapshotHeadroom(snapshot, nowMs);
    if (item === undefined) return undefined;
    resolved.push(item);
  }
  return resolved.reduce((best, item) => ((item.headroom ?? -1) > (best.headroom ?? -1) ? item : best));
}

export function overlayLimitedHeadrooms(
  providers: readonly Provider[],
  cached: ReadonlyMap<Provider, ProviderHeadroom>,
  limited: ReadonlySet<Provider>,
  options?: HeadroomLookupOptions & { now?: string },
): Map<Provider, ProviderHeadroom> {
  const nowMs = options?.now ? Date.parse(options.now) : Date.now();
  const result = new Map<Provider, ProviderHeadroom>();
  for (const provider of new Set(providers)) {
    if (limited.has(provider)) {
      result.set(provider, LIMITED);
      continue;
    }
    const snapshot = providerSnapshotHeadroom(provider, nowMs, options);
    result.set(provider, snapshot ?? cached.get(provider) ?? UNESTIMATED);
  }
  return result;
}

export function overlayQuotaPoolHeadrooms(
  targets: readonly QuotaPoolHeadroomTarget[],
  cached: ReadonlyMap<string, ProviderHeadroom>,
  limited: ReadonlySet<Provider>,
  options?: HeadroomLookupOptions & { now?: string },
): Map<string, ProviderHeadroom> {
  const nowMs = options?.now ? Date.parse(options.now) : Date.now();
  const result = new Map<string, ProviderHeadroom>();
  for (const target of targets) {
    const accountIds = targetAccountIds(target);
    if (poolIsLimited(target.provider, target.quotaPoolId, accountIds, limited, options?.activePoolLimits)) {
      result.set(target.quotaPoolId, LIMITED);
      continue;
    }
    const snapshot = quotaSnapshotHeadroom(options?.quotaSnapshots?.get(target.quotaPoolId), nowMs);
    result.set(target.quotaPoolId, snapshot ?? cached.get(target.quotaPoolId) ?? UNESTIMATED);
  }
  return result;
}

type CachedEntry = {
  eventsKey: string;
  pricesKey: string;
  usageRev: string;
  computedAtMs: number;
  validUntilMs: number;
  headroom: ProviderHeadroom;
};

export class ProviderHeadroomCache {
  private readonly entries = new Map<string, CachedEntry>();
  private readonly poolEntries = new Map<string, CachedEntry>();

  clear(): void {
    this.entries.clear();
    this.poolEntries.clear();
  }

  peekPoolHeadroom(quotaPoolId: string, nowMs: number): ProviderHeadroom | undefined {
    const existing = this.poolEntries.get(`pool:${quotaPoolId}`);
    if (existing && nowMs >= existing.computedAtMs && nowMs < existing.validUntilMs) {
      return existing.headroom;
    }
    return undefined;
  }

  private readCachedOrCompute(
    cache: Map<string, CachedEntry>,
    cacheKey: string,
    db: EvidenceDb,
    filter: { providers: [Provider]; quotaPoolId?: string; accountIds?: readonly string[] },
    events: readonly ProviderLimitEvent[],
    getUsageRev: () => string,
    prices: UsageConfig["prices"] | undefined,
    pricesKey: string,
    nowMs: number,
    tableReadyRef: { value: boolean | undefined },
  ): ProviderHeadroom {
    const plan = windowPlanForEvents(events, nowMs);
    if (!plan.qualifies) {
      cache.delete(cacheKey);
      return UNESTIMATED;
    }
    if (tableReadyRef.value === undefined) tableReadyRef.value = hasUsageTables(db);
    if (!tableReadyRef.value) {
      cache.delete(cacheKey);
      return UNESTIMATED;
    }
    const usageRev = getUsageRev();
    const eventsKey = eventsKeyFor(events);
    const existing = cache.get(cacheKey);
    if (
      existing !== undefined
      && existing.eventsKey === eventsKey
      && existing.pricesKey === pricesKey
      && existing.usageRev === usageRev
      && nowMs >= existing.computedAtMs
      && nowMs < existing.validUntilMs
    ) {
      return existing.headroom;
    }
    const computed = computeScopedHeadroom(db, filter, events, prices, nowMs, plan);
    cache.set(cacheKey, {
      eventsKey,
      pricesKey,
      usageRev,
      computedAtMs: nowMs,
      validUntilMs: computed.validUntilMs,
      headroom: computed.headroom,
    });
    return computed.headroom;
  }

  refresh(
    db: EvidenceDb,
    providers: readonly Provider[],
    events: readonly ProviderLimitEvent[],
    prices: UsageConfig["prices"] | undefined,
    now: string,
  ): void {
    const unique = [...new Set(providers)];
    const nowMs = Date.parse(now);
    const pricesKey = pricesKeyOf(prices);
    const tableReadyRef: { value: boolean | undefined } = { value: undefined };
    for (const provider of unique) {
      const providerEvents = events.filter(event => event.provider === provider);
      this.readCachedOrCompute(
        this.entries,
        provider,
        db,
        { providers: [provider] },
        providerEvents,
        () => providerUsageRevision(db, provider),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      );
    }
  }

  refreshPools(
    db: EvidenceDb,
    targets: readonly QuotaPoolHeadroomTarget[],
    events: readonly ProviderLimitEvent[],
    prices: UsageConfig["prices"] | undefined,
    now: string,
  ): void {
    const nowMs = Date.parse(now);
    const pricesKey = pricesKeyOf(prices);
    const tableReadyRef: { value: boolean | undefined } = { value: undefined };
    for (const target of targets) {
      const accountIds = targetAccountIds(target);
      const poolEvents = events.filter(event => eventMatchesPool(event, target.provider, target.quotaPoolId, accountIds));
      const poolHeadroom = this.readCachedOrCompute(
        this.poolEntries,
        `pool:${target.quotaPoolId}`,
        db,
        { providers: [target.provider], quotaPoolId: target.quotaPoolId, accountIds },
        poolEvents,
        () => quotaPoolUsageRevision(db, target.quotaPoolId, accountIds),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      );
      if (poolHeadroom.basis !== "unestimated") continue;
      const unscopedEvents = events.filter(
        event => event.provider === target.provider && event.quotaPoolId === undefined && event.accountId === undefined,
      );
      this.readCachedOrCompute(
        this.poolEntries,
        `unscoped:${target.provider}`,
        db,
        { providers: [target.provider] },
        unscopedEvents,
        () => providerUsageRevision(db, target.provider),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      );
    }
  }

  read(
    db: EvidenceDb,
    providers: readonly Provider[],
    limited: ReadonlySet<Provider>,
    events: readonly ProviderLimitEvent[],
    prices: UsageConfig["prices"] | undefined,
    now: string,
    options?: HeadroomLookupOptions,
  ): Map<Provider, ProviderHeadroom> {
    const unique = [...new Set(providers)];
    const result = new Map<Provider, ProviderHeadroom>();
    const nowMs = Date.parse(now);
    const pricesKey = pricesKeyOf(prices);
    const tableReadyRef: { value: boolean | undefined } = { value: undefined };
    for (const provider of unique) {
      if (limited.has(provider)) {
        result.set(provider, LIMITED);
        continue;
      }
      const snapshot = providerSnapshotHeadroom(provider, nowMs, options);
      if (snapshot !== undefined) {
        result.set(provider, snapshot);
        continue;
      }
      const providerEvents = events.filter(event => event.provider === provider);
      result.set(provider, this.readCachedOrCompute(
        this.entries,
        provider,
        db,
        { providers: [provider] },
        providerEvents,
        () => providerUsageRevision(db, provider),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      ));
    }
    return result;
  }

  readQuotaPools(
    db: EvidenceDb,
    targets: readonly QuotaPoolHeadroomTarget[],
    limited: ReadonlySet<Provider>,
    events: readonly ProviderLimitEvent[],
    prices: UsageConfig["prices"] | undefined,
    now: string,
    options?: HeadroomLookupOptions,
  ): Map<string, ProviderHeadroom> {
    const result = new Map<string, ProviderHeadroom>();
    const nowMs = Date.parse(now);
    const pricesKey = pricesKeyOf(prices);
    const tableReadyRef: { value: boolean | undefined } = { value: undefined };
    for (const target of targets) {
      const accountIds = targetAccountIds(target);
      if (poolIsLimited(target.provider, target.quotaPoolId, accountIds, limited, options?.activePoolLimits)) {
        result.set(target.quotaPoolId, LIMITED);
        continue;
      }
      const snapshot = quotaSnapshotHeadroom(options?.quotaSnapshots?.get(target.quotaPoolId), nowMs);
      if (snapshot !== undefined) {
        result.set(target.quotaPoolId, snapshot);
        continue;
      }
      const poolEvents = events.filter(event => eventMatchesPool(event, target.provider, target.quotaPoolId, accountIds));
      const poolEstimate = this.readCachedOrCompute(
        this.poolEntries,
        `pool:${target.quotaPoolId}`,
        db,
        { providers: [target.provider], quotaPoolId: target.quotaPoolId, accountIds },
        poolEvents,
        () => quotaPoolUsageRevision(db, target.quotaPoolId, accountIds),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      );
      if (poolEstimate.basis !== "unestimated") {
        result.set(target.quotaPoolId, poolEstimate);
        continue;
      }
      const unscopedEvents = events.filter(
        event => event.provider === target.provider && event.quotaPoolId === undefined && event.accountId === undefined,
      );
      result.set(target.quotaPoolId, this.readCachedOrCompute(
        this.poolEntries,
        `unscoped:${target.provider}`,
        db,
        { providers: [target.provider] },
        unscopedEvents,
        () => providerUsageRevision(db, target.provider),
        prices,
        pricesKey,
        nowMs,
        tableReadyRef,
      ));
    }
    return result;
  }
}

export function readProviderHeadrooms(
  db: EvidenceDb,
  providers: readonly Provider[],
  limited: ReadonlySet<Provider>,
  events: readonly ProviderLimitEvent[],
  prices: UsageConfig["prices"] | undefined,
  now: string,
  options?: HeadroomLookupOptions,
): Map<Provider, ProviderHeadroom> {
  const unique = [...new Set(providers)];
  const result = new Map<Provider, ProviderHeadroom>();
  const nowMs = Date.parse(now);
  let tableReady: boolean | undefined;
  for (const provider of unique) {
    if (limited.has(provider)) {
      result.set(provider, LIMITED);
      continue;
    }
    const snapshot = providerSnapshotHeadroom(provider, nowMs, options);
    if (snapshot !== undefined) {
      result.set(provider, snapshot);
      continue;
    }
    const providerEvents = events.filter(event => event.provider === provider);
    const plan = windowPlanForEvents(providerEvents, nowMs);
    if (!plan.qualifies) {
      result.set(provider, UNESTIMATED);
      continue;
    }
    if (tableReady === undefined) tableReady = hasUsageTables(db);
    if (!tableReady) {
      result.set(provider, UNESTIMATED);
      continue;
    }
    result.set(provider, computeScopedHeadroom(db, { providers: [provider] }, providerEvents, prices, nowMs, plan).headroom);
  }
  return result;
}

export type HeadroomTarget = QuotaPoolHeadroomTarget;
export type LimitSignalRecord = Pick<
  ProviderLimitEvent,
  "provider" | "limit" | "detectedAt" | "resetsAt" | "quotaPoolId" | "accountId"
>;
export type PriceTable = UsageConfig["prices"] | undefined;

function toEstimatedQuotaWindow(
  id: string,
  kind: "session" | "weekly",
  label: string,
  headroom: number,
): QuotaWindow {
  const usedPercent = Math.max(0, Math.min(100, Math.round((1 - headroom) * 100 * 10_000) / 10_000));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10_000) / 10_000));
  return {
    id,
    kind,
    label,
    usedPercent,
    remainingPercent,
    unit: "percent",
  };
}

function estimateScopedWindows(
  db: EvidenceDb,
  filter: { providers: [Provider]; quotaPoolId?: string; accountIds?: readonly string[] },
  events: readonly LimitSignalRecord[],
  prices: PriceTable,
  nowMs: number,
): QuotaWindow[] {
  const cutoff = nowMs - LIMIT_LOOKBACK_MS;
  const shortTimes: number[] = [];
  const longTimes: number[] = [];
  for (const event of events) {
    if (event.limit !== "usage") continue;
    const at = Date.parse(event.detectedAt);
    if (!Number.isFinite(at) || at < cutoff || at > nowMs) continue;
    if (windowClass(at, event.resetsAt) === "short") shortTimes.push(at);
    else longTimes.push(at);
  }
  const shortQualifies = shortTimes.length >= MIN_LIMIT_EVENTS;
  const longQualifies = longTimes.length >= MIN_LIMIT_EVENTS;
  if (!shortQualifies && !longQualifies) return [];

  let earliest = Number.POSITIVE_INFINITY;
  if (shortQualifies) earliest = Math.min(earliest, ...shortTimes.map(at => at - SHORT_WINDOW_MS), nowMs - SHORT_WINDOW_MS);
  if (longQualifies) earliest = Math.min(earliest, ...longTimes.map(at => at - LONG_WINDOW_MS), nowMs - LONG_WINDOW_MS);
  if (!Number.isFinite(earliest)) return [];

  let records: ReturnType<typeof readRecords>;
  try {
    records = readRecords(db, {
      ...filter,
      from: new Date(earliest).toISOString(),
    });
  } catch {
    return [];
  }

  const points: ParsedPoint[] = [];
  for (const { record } of records) {
    const at = Date.parse(record.completedAt);
    if (!Number.isFinite(at) || at > nowMs) continue;
    const priced = listPriceUsage(record, prices);
    const { input, output, reasoning, cacheRead, cacheWrite } = record.tokens;
    const listUsd = priced.pricing === "unknown" ? null : priced.cost;
    const microUsd = listUsd !== null && Number.isFinite(listUsd) && listUsd >= 0
      ? Math.round(listUsd * MICRO_DOLLARS)
      : null;
    points.push({
      at,
      microUsd,
      tokens: input + output + reasoning + cacheRead + cacheWrite,
    });
  }

  const index = buildIndex(points);
  const windows: QuotaWindow[] = [];
  const shortEstimate = classHeadroom(shortTimes, SHORT_WINDOW_MS, index, nowMs);
  if (shortEstimate) {
    windows.push(toEstimatedQuotaWindow("estimated-5h", "session", "5h estimated", shortEstimate.headroom));
  }
  const longEstimate = classHeadroom(longTimes, LONG_WINDOW_MS, index, nowMs);
  if (longEstimate) {
    windows.push(toEstimatedQuotaWindow("estimated-7d", "weekly", "7d estimated", longEstimate.headroom));
  }
  return windows;
}

export function estimateQuotaPoolWindows(
  db: EvidenceDb,
  target: HeadroomTarget,
  events: readonly LimitSignalRecord[],
  prices: PriceTable,
  nowMs = Date.now(),
): QuotaWindow[] {
  if (!Number.isFinite(nowMs) || !hasUsageTables(db)) return [];
  const accountIds = targetAccountIds(target);
  const poolEvents = events.filter(event => eventMatchesPool(event, target.provider, target.quotaPoolId, accountIds));
  const poolWindows = estimateScopedWindows(
    db,
    { providers: [target.provider], quotaPoolId: target.quotaPoolId, accountIds },
    poolEvents,
    prices,
    nowMs,
  );
  if (poolWindows.length > 0) return poolWindows;
  const unscopedEvents = events.filter(
    event => event.provider === target.provider && event.quotaPoolId === undefined && event.accountId === undefined,
  );
  return estimateScopedWindows(db, { providers: [target.provider] }, unscopedEvents, prices, nowMs);
}

export function readQuotaPoolHeadrooms(
  db: EvidenceDb,
  targets: readonly QuotaPoolHeadroomTarget[],
  limited: ReadonlySet<Provider>,
  events: readonly ProviderLimitEvent[],
  prices: UsageConfig["prices"] | undefined,
  now: string,
  options?: HeadroomLookupOptions,
): Map<string, ProviderHeadroom> {
  const result = new Map<string, ProviderHeadroom>();
  const nowMs = Date.parse(now);
  let tableReady: boolean | undefined;
  for (const target of targets) {
    const accountIds = targetAccountIds(target);
    if (poolIsLimited(target.provider, target.quotaPoolId, accountIds, limited, options?.activePoolLimits)) {
      result.set(target.quotaPoolId, LIMITED);
      continue;
    }
    const snapshot = quotaSnapshotHeadroom(options?.quotaSnapshots?.get(target.quotaPoolId), nowMs);
    if (snapshot !== undefined) {
      result.set(target.quotaPoolId, snapshot);
      continue;
    }
    const poolEvents = events.filter(event => eventMatchesPool(event, target.provider, target.quotaPoolId, accountIds));
    const poolPlan = windowPlanForEvents(poolEvents, nowMs);
    if (poolPlan.qualifies) {
      if (tableReady === undefined) tableReady = hasUsageTables(db);
      if (tableReady) {
        const computed = computeScopedHeadroom(
          db,
          { providers: [target.provider], quotaPoolId: target.quotaPoolId, accountIds },
          poolEvents,
          prices,
          nowMs,
          poolPlan,
        );
        if (computed.headroom.basis !== "unestimated") {
          result.set(target.quotaPoolId, computed.headroom);
          continue;
        }
      }
    }
    const unscopedEvents = events.filter(
      event => event.provider === target.provider && event.quotaPoolId === undefined && event.accountId === undefined,
    );
    const unscopedPlan = windowPlanForEvents(unscopedEvents, nowMs);
    if (!unscopedPlan.qualifies) {
      result.set(target.quotaPoolId, UNESTIMATED);
      continue;
    }
    if (tableReady === undefined) tableReady = hasUsageTables(db);
    if (!tableReady) {
      result.set(target.quotaPoolId, UNESTIMATED);
      continue;
    }
    result.set(target.quotaPoolId, computeScopedHeadroom(db, { providers: [target.provider] }, unscopedEvents, prices, nowMs, unscopedPlan).headroom);
  }
  return result;
}
