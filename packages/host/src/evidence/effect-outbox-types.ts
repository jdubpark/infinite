import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { EffectTelemetryData, EvidenceTx } from "./types.js";

export const EFFECT_OUTBOX_MODULE = "effect-outbox";
export const EFFECT_OUTBOX_SCHEMA = `
CREATE TABLE IF NOT EXISTS durable_effects (
  effect_id          TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  scope_key          TEXT NOT NULL,
  dedup_key_hmac     TEXT NOT NULL,
  state              TEXT NOT NULL CHECK (state IN ('due', 'claimed', 'done', 'failed', 'exhausted')),
  attempt            INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL CHECK (max_attempts >= 1 AND max_attempts <= 32),
  created_at_ms      INTEGER NOT NULL,
  due_at_ms          INTEGER NOT NULL,
  lease_token        TEXT,
  lease_until_ms     INTEGER,
  finished_at_ms     INTEGER,
  authority_gen      INTEGER NOT NULL DEFAULT 0,
  sealed_bridge      INTEGER NOT NULL DEFAULT 0,
  encrypted_payload  TEXT NOT NULL,
  UNIQUE (kind, dedup_key_hmac)
);
CREATE INDEX IF NOT EXISTS durable_effects_due_by_kind_scope
  ON durable_effects (kind, state, due_at_ms, scope_key);
CREATE INDEX IF NOT EXISTS durable_effects_claimed_lease
  ON durable_effects (kind, state, lease_until_ms)
  WHERE state = 'claimed';
CREATE INDEX IF NOT EXISTS durable_effects_prune
  ON durable_effects (kind, state, finished_at_ms)
  WHERE state IN ('done', 'failed', 'exhausted');
`;

export function emptyEffectTickReport(): EffectTickReport {
  return { claimed: 0, done: 0, retried: 0, deferred: 0, released: 0, failed: 0, exhausted: 0, expired: 0, lost: 0, pending: 0, recovered: 0, more: false };
}
export const MIN_EFFECT_INTERVAL_MS = 100;
export const MIN_EFFECT_LEASE_MS = 5_000;
export const MAX_EFFECT_LEASE_MARGIN_MS = 5_000;
export const MIN_EFFECT_DEFER_MS = 1_000;
export const EFFECT_SCOPES_PER_TICK = 16;
export const EFFECT_SCANS_PER_TICK = 4;
export const EFFECT_MAX_DUE_SCAN_ROWS = 10_000;
export const EFFECT_MAX_SKIPPED_SCOPES = 256;

const KIND_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const SCOPE_RE = /^[\x21-\x7e]{1,200}$/;
const MAX_AGE_SAMPLES = 512;

export type ActiveEffectFence = {
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
};

export type PendingSettlementFence = {
  readonly waiters: Set<() => void>;
};

const activeEffectsByDb = new Map<string, Map<string, ActiveEffectFence>>();
const pendingSettlementsByDb = new Map<string, Map<string, PendingSettlementFence>>();

export function canonicalDbKey(databasePath: string): string {
  if (databasePath === ":memory:") return ":memory:";
  try {
    const stat = statSync(databasePath);
    if (stat.ino > 0) return `ino:${stat.dev}:${stat.ino}`;
  } catch {}
  try {
    return `path:${realpathSync(databasePath)}`;
  } catch {}
  try {
    return `path:${join(realpathSync(dirname(databasePath)), basename(databasePath))}`;
  } catch {
    return `path:${resolve(databasePath)}`;
  }
}

export function getActiveEffect(dbKey: string, effectId: string): ActiveEffectFence | undefined {
  return activeEffectsByDb.get(dbKey)?.get(effectId);
}

export function activeEffectCount(dbKey: string): number {
  return activeEffectsByDb.get(dbKey)?.size ?? 0;
}

export function getPendingSettlement(dbKey: string, effectId: string): PendingSettlementFence | undefined {
  return pendingSettlementsByDb.get(dbKey)?.get(effectId);
}

export function pendingSettlementCount(dbKey: string): number {
  return pendingSettlementsByDb.get(dbKey)?.size ?? 0;
}

export function isEffectFenced(dbKey: string, effectId: string): boolean {
  return getActiveEffect(dbKey, effectId) !== undefined || getPendingSettlement(dbKey, effectId) !== undefined;
}

export function registerPendingSettlement(dbKey: string, effectId: string): () => void {
  let map = pendingSettlementsByDb.get(dbKey);
  if (!map) pendingSettlementsByDb.set(dbKey, map = new Map());
  const fence: PendingSettlementFence = { waiters: new Set() };
  map.set(effectId, fence);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (map?.get(effectId) === fence) {
      map.delete(effectId);
      if (map.size === 0) pendingSettlementsByDb.delete(dbKey);
    }
    for (const wake of fence.waiters) {
      try { wake(); } catch {}
    }
    fence.waiters.clear();
  };
}

export function registerActiveEffect(dbKey: string, effectId: string, controller: AbortController): () => void {
  let map = activeEffectsByDb.get(dbKey);
  if (!map) activeEffectsByDb.set(dbKey, map = new Map());
  const fence: ActiveEffectFence = { controller, waiters: new Set() };
  map.set(effectId, fence);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (map?.get(effectId) === fence) {
      map.delete(effectId);
      if (map.size === 0) activeEffectsByDb.delete(dbKey);
    }
    for (const wake of fence.waiters) {
      try { wake(); } catch {}
    }
    fence.waiters.clear();
  };
}

export function validateEffectPolicy(policy: EffectPolicy): void {
  if (!KIND_RE.test(policy.kind)) throw new TypeError("Invalid effect policy kind");
  if (!Number.isSafeInteger(policy.batch) || policy.batch < 1) throw new TypeError("Invalid effect policy batch");
  if (!Number.isSafeInteger(policy.leaseMs) || policy.leaseMs < MIN_EFFECT_LEASE_MS) {
    throw new TypeError(`Effect leaseMs must be at least ${MIN_EFFECT_LEASE_MS}`);
  }
  if (!Number.isSafeInteger(policy.pollIntervalMs) || policy.pollIntervalMs < MIN_EFFECT_INTERVAL_MS) {
    throw new TypeError(`Effect pollIntervalMs must be at least ${MIN_EFFECT_INTERVAL_MS}`);
  }
  if (!Number.isSafeInteger(policy.maxAttemptsDefault) || policy.maxAttemptsDefault < 1 || policy.maxAttemptsDefault > 32) {
    throw new TypeError("Effect maxAttemptsDefault must be between 1 and 32");
  }
  if (!Number.isSafeInteger(policy.backoffBaseMs) || policy.backoffBaseMs < 1 || policy.backoffMaxMs < policy.backoffBaseMs) {
    throw new TypeError("Invalid effect backoff bounds");
  }
}

export function validateEffectItem(
  item: NewDurableEffect<Record<string, unknown>>,
  defaultMaxAttempts: number,
  defaultNowMs: number,
): { effectId: string; maxAttempts: number; dueAtMs: number } {
  if (!KIND_RE.test(item.kind)) throw new TypeError("Invalid durable effect kind");
  if (!SCOPE_RE.test(item.scopeKey)) throw new TypeError("Invalid durable effect scopeKey");
  if (typeof item.dedupKey !== "string" || item.dedupKey.length === 0 || item.dedupKey.length > 512) {
    throw new TypeError("Invalid durable effect dedupKey");
  }
  const maxAttempts = item.maxAttempts ?? defaultMaxAttempts;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 32) {
    throw new TypeError("Durable effect maxAttempts must be between 1 and 32");
  }
  const effectId = item.effectId ?? randomUUID();
  const dueAtMs = item.dueAtMs ?? defaultNowMs;
  if (!Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new TypeError("Invalid durable effect dueAtMs");
  return { effectId, maxAttempts, dueAtMs };
}

export interface EffectAuthorityStamp {
  readonly generation: number;
  readonly scope?: string;
  readonly targetId?: string;
}

export interface EffectConformanceTracer {
  readonly enabled: boolean;
  record(machine: string, entity: string, kind: string, payload: Record<string, unknown>): void;
}

export const NOOP_EFFECT_TRACER: EffectConformanceTracer = {
  enabled: false,
  record() {},
};

export interface EffectGatePermit {
  release(): void;
}

export interface EffectGateCheck {
  acquire(scopeKey: string, authority?: EffectAuthorityStamp):
    | { readonly state: "granted"; readonly permit: EffectGatePermit }
    | { readonly state: "draining"; readonly afterMs?: number }
    | { readonly state: "superseded"; readonly error?: string };
}

export type EffectTerminalCounterOutcome =
  | "done"
  | "retry"
  | "deferred"
  | "released"
  | "failed"
  | "exhausted";

export type EffectLeaseAbandonOutcome = "expired" | "lost";

export type EffectMetricOutcome = EffectTerminalCounterOutcome | EffectLeaseAbandonOutcome;

const ALL_METRIC_OUTCOMES: readonly EffectMetricOutcome[] = [
  "done",
  "retry",
  "deferred",
  "released",
  "failed",
  "exhausted",
  "expired",
  "lost",
];

export type EffectHandlerOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "retry"; readonly error: string; readonly afterMs?: number }
  | { readonly kind: "defer"; readonly afterMs: number }
  | { readonly kind: "fail"; readonly error: string };

export interface EffectPolicy {
  readonly kind: string;
  readonly batch: number;
  readonly leaseMs: number;
  readonly pollIntervalMs: number;
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  readonly maxAttemptsDefault: number;
  readonly keepDone: boolean;
  readonly doneRetentionMs: number;
  readonly failedRetentionMs: number;
  readonly pruneIntervalMs: number;
  readonly dbBackoffMaxMs: number;
  readonly refusedSkipMs: number;
}

export interface NewDurableEffect<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  readonly effectId?: string;
  readonly kind: string;
  readonly scopeKey: string;
  readonly dedupKey: string;
  readonly maxAttempts?: number;
  readonly dueAtMs?: number;
  readonly authority?: EffectAuthorityStamp;
  readonly payload: TPayload;
}

export interface ClaimedDurableEffect<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  readonly effectId: string;
  readonly kind: string;
  readonly scopeKey: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly createdAtMs: number;
  readonly claimedAtMs: number;
  readonly leaseToken: string;
  readonly leaseUntilMs: number;
  readonly deadlineMs: number;
  readonly authority?: EffectAuthorityStamp;
  readonly payload: TPayload;
}

export interface EffectTickReport {
  readonly claimed: number;
  readonly done: number;
  readonly retried: number;
  readonly deferred: number;
  readonly released: number;
  readonly failed: number;
  readonly exhausted: number;
  readonly expired: number;
  readonly lost: number;
  readonly pending: number;
  readonly recovered: number;
  readonly more: boolean;
}

export interface EffectTelemetrySnapshot extends EffectTelemetryData {
  readonly itemsTotal: Readonly<Record<string, Readonly<Record<EffectMetricOutcome, number>>>>;
  readonly ageSeconds: Readonly<Record<string, {
    readonly count: number;
    readonly p50: number;
    readonly p95: number;
    readonly p99: number;
    readonly max: number;
  }>>;
}

export interface EffectHandler<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  admitScope?(scopeKey: string): boolean;
  handle(item: ClaimedDurableEffect<TPayload>, signal: AbortSignal): Promise<EffectHandlerOutcome>;
}

export interface EffectWorkerOptions {
  readonly tracer?: EffectConformanceTracer;
  readonly gate?: EffectGateCheck;
  readonly autoStart?: boolean;
  readonly now?: () => number;
}

export interface EffectWorkerHandle {
  wake(): void;
  tick(): Promise<EffectTickReport>;
  close(): Promise<void>;
}

export type SealedIntentStatus = "pending" | "done" | "failed" | "exhausted";

export interface SyncedSealedIntent {
  readonly dedupKey: string;
  readonly effectId: string;
  readonly inserted: boolean;
  readonly status: SealedIntentStatus;
}

export interface DurableEffectOutbox {
  enqueueInTx<TPayload extends Record<string, unknown>>(
    tx: EvidenceTx,
    item: NewDurableEffect<TPayload>,
  ): { readonly effectId: string; readonly inserted: boolean };
  syncSealedIntents<TPayload extends Record<string, unknown>>(
    intents: readonly NewDurableEffect<TPayload>[],
  ): readonly SyncedSealedIntent[];
  acknowledgeSealedIntents(kind: string, dedupKeys: readonly string[]): number;
  registerWorker<TPayload extends Record<string, unknown>>(
    policy: EffectPolicy,
    handler: EffectHandler<TPayload>,
    options?: EffectWorkerOptions,
  ): EffectWorkerHandle;
  telemetry(): EffectTelemetrySnapshot;
  close(): Promise<void>;
}

export function retryDelayMs(effectId: string, attempt: number, backoffBaseMs: number, backoffMaxMs: number): number {
  const exponent = Math.min(31, Math.max(0, attempt - 1));
  const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** exponent);
  const hex = effectId.replaceAll("-", "");
  const tail = hex.length >= 8 ? hex.slice(-8) : hex.padStart(8, "0");
  const parsed = Number.parseInt(tail, 16);
  const low32 = Number.isFinite(parsed) ? parsed >>> 0 : 0;
  const half = Math.floor(delay / 2);
  return half + Math.floor(half * (low32 / 0xffffffff));
}

export function effectLeaseMarginMs(leaseMs: number): number {
  return Math.min(MAX_EFFECT_LEASE_MARGIN_MS, Math.max(1, Math.floor(leaseMs / 10)));
}

function emptyCounters(): Record<EffectMetricOutcome, number> {
  return { done: 0, retry: 0, deferred: 0, released: 0, failed: 0, exhausted: 0, expired: 0, lost: 0 };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx]!;
}

export class EffectTelemetryCollector {
  private readonly counters = new Map<string, Record<EffectMetricOutcome, number>>();
  private readonly ages = new Map<string, { samples: number[]; count: number; max: number }>();

  recordOutcome(kind: string, outcome: EffectMetricOutcome, count = 1): void {
    if (count <= 0) return;
    let row = this.counters.get(kind);
    if (!row) {
      row = emptyCounters();
      this.counters.set(kind, row);
    }
    row[outcome] += count;
  }

  recordAgeSeconds(kind: string, ageSeconds: number): void {
    const safe = Number.isFinite(ageSeconds) && ageSeconds >= 0 ? ageSeconds : 0;
    let bucket = this.ages.get(kind);
    if (!bucket) {
      bucket = { samples: [], count: 0, max: 0 };
      this.ages.set(kind, bucket);
    }
    bucket.count += 1;
    if (safe > bucket.max) bucket.max = safe;
    bucket.samples.push(safe);
    if (bucket.samples.length > MAX_AGE_SAMPLES) bucket.samples.shift();
  }

  snapshot(): EffectTelemetrySnapshot {
    const itemsTotal: Record<string, Record<EffectMetricOutcome, number>> = {};
    for (const [kind, row] of this.counters) {
      const copy = emptyCounters();
      for (const key of ALL_METRIC_OUTCOMES) copy[key] = row[key];
      itemsTotal[kind] = copy;
    }
    const ageSeconds: Record<string, { count: number; p50: number; p95: number; p99: number; max: number }> = {};
    for (const [kind, bucket] of this.ages) {
      const sorted = [...bucket.samples].sort((a, b) => a - b);
      ageSeconds[kind] = {
        count: bucket.count,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        p99: percentile(sorted, 0.99),
        max: bucket.max,
      };
    }
    return { itemsTotal, ageSeconds };
  }
}
