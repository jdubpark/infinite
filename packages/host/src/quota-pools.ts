import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ACCOUNT_ID_REGEX, type QuotaSnapshot, type QuotaWindow } from "./wave-p0-types.js";
import type { Config } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

const QUOTA_POOLS_SCOPE = "quota-pools";
const QUOTA_POOLS_FILE = "quota-pools.sealed";

const quotaWindowSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(["session", "weekly", "monthly", "other"]),
  label: z.string().min(1).max(160),
  usedPercent: z.number().finite().min(0).max(100),
  remainingPercent: z.number().finite().min(0).max(100),
  resetsAt: z.string().min(1).max(64).optional(),
  unit: z.enum(["percent", "requests", "tokens", "credits"]).optional(),
  used: z.number().finite().min(0).optional(),
  limit: z.number().finite().min(0).optional(),
}).strict();

const quotaSnapshotSchema = z.object({
  quotaPoolId: z.string().regex(ACCOUNT_ID_REGEX),
  provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]),
  label: z.string().min(1).max(160),
  accountIds: z.array(z.string().regex(ACCOUNT_ID_REGEX)),
  status: z.enum(["available", "limited", "stale", "unknown", "unsupported"]),
  source: z.enum(["provider", "observed", "estimated"]),
  windows: z.array(quotaWindowSchema),
  fetchedAt: z.string().min(1).nullable(),
  staleAfterMs: z.number().int().min(1),
  bindingVersion: z.number().int().min(1).optional(),
  lastError: z.string().max(1000).optional(),
}).strict();

interface StoredQuotaPools {
  version: 1;
  pools: Record<string, QuotaSnapshot>;
  minBindingVersions?: Record<string, number>;
}

const isSafeRecordKey = (key: string) =>
  key !== "__proto__" && key !== "constructor" && key !== "prototype" && !(key in Object.prototype);

function cloneWindow(window: QuotaWindow): QuotaWindow {
  return { ...window };
}

function cloneSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  return {
    quotaPoolId: snapshot.quotaPoolId,
    provider: snapshot.provider,
    label: snapshot.label,
    accountIds: [...snapshot.accountIds],
    status: snapshot.status,
    source: snapshot.source,
    windows: snapshot.windows.map(cloneWindow),
    fetchedAt: snapshot.fetchedAt,
    staleAfterMs: snapshot.staleAfterMs,
    ...(snapshot.bindingVersion !== undefined ? { bindingVersion: snapshot.bindingVersion } : {}),
    ...(snapshot.lastError !== undefined ? { lastError: snapshot.lastError } : {}),
  };
}

function projectSnapshot(snapshot: QuotaSnapshot, nowMs: number): QuotaSnapshot {
  const projected = cloneSnapshot(snapshot);
  if (projected.fetchedAt !== null && projected.status !== "unsupported") {
    const fetchedMs = Date.parse(projected.fetchedAt);
    if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs > projected.staleAfterMs) {
      projected.status = "stale";
    }
  }
  return projected;
}

function parseStoredQuotaPools(raw: unknown): StoredQuotaPools {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid quota pool store");
  }
  const record = raw as Record<string, unknown>;
  if (
    record.version !== 1
    || record.pools === null
    || typeof record.pools !== "object"
    || Array.isArray(record.pools)
  ) {
    throw new Error("Invalid quota pool store");
  }
  const pools: Record<string, QuotaSnapshot> = {};
  for (const [poolId, entry] of Object.entries(record.pools as Record<string, unknown>)) {
    if (!isSafeRecordKey(poolId) || !ACCOUNT_ID_REGEX.test(poolId)) {
      throw new Error("Invalid quota pool store");
    }
    const parsed = quotaSnapshotSchema.safeParse(entry);
    if (!parsed.success || parsed.data.quotaPoolId !== poolId) {
      throw new Error("Invalid quota pool store");
    }
    pools[poolId] = cloneSnapshot(parsed.data);
  }
  const minBindingVersions: Record<string, number> = {};
  if (record.minBindingVersions !== undefined) {
    if (record.minBindingVersions === null || typeof record.minBindingVersions !== "object" || Array.isArray(record.minBindingVersions)) {
      throw new Error("Invalid quota pool store");
    }
    for (const [poolId, ver] of Object.entries(record.minBindingVersions as Record<string, unknown>)) {
      if (!isSafeRecordKey(poolId) || !ACCOUNT_ID_REGEX.test(poolId) || typeof ver !== "number" || !Number.isInteger(ver) || ver < 1) {
        throw new Error("Invalid quota pool store");
      }
      minBindingVersions[poolId] = ver;
    }
  }
  return { version: 1, pools, minBindingVersions };
}

export class QuotaPoolStore {
  private readonly file: string;
  private readonly pools = new Map<string, QuotaSnapshot>();
  private readonly minBindingVersions = new Map<string, number>();

  constructor(configOrStateDir: string | Pick<Config, "stateDir">, private readonly key: Buffer) {
    const stateDir = typeof configOrStateDir === "string" ? configOrStateDir : configOrStateDir.stateDir;
    this.file = join(stateDir, QUOTA_POOLS_FILE);
    if (existsSync(this.file)) {
      try {
        const stored = unsealWith(
          this.key,
          QUOTA_POOLS_SCOPE,
          readFileSync(this.file, "utf8"),
          parseStoredQuotaPools,
        );
        for (const [poolId, snapshot] of Object.entries(stored.pools)) {
          this.pools.set(poolId, snapshot);
        }
        for (const [poolId, ver] of Object.entries(stored.minBindingVersions ?? {})) {
          this.minBindingVersions.set(poolId, ver);
        }
      } catch {}
    }
  }

  private persist(): void {
    const pools: Record<string, QuotaSnapshot> = {};
    for (const [poolId, snapshot] of this.pools.entries()) {
      pools[poolId] = cloneSnapshot(snapshot);
    }
    const minBindingVersions: Record<string, number> = {};
    for (const [poolId, ver] of this.minBindingVersions.entries()) {
      minBindingVersions[poolId] = ver;
    }
    const payload: StoredQuotaPools = {
      version: 1,
      pools,
      ...(Object.keys(minBindingVersions).length > 0 ? { minBindingVersions } : {}),
    };
    writeSealed(this.file, this.key, QUOTA_POOLS_SCOPE, payload);
  }

  list(nowMs = Date.now()): QuotaSnapshot[] {
    return [...this.pools.values()].map(snapshot => projectSnapshot(snapshot, nowMs));
  }

  get(quotaPoolId: string, nowMs = Date.now()): QuotaSnapshot | undefined {
    const snapshot = this.pools.get(quotaPoolId);
    return snapshot ? projectSnapshot(snapshot, nowMs) : undefined;
  }

  forAccount(accountId: string, nowMs = Date.now()): QuotaSnapshot | undefined {
    for (const snapshot of this.pools.values()) {
      if (snapshot.accountIds.includes(accountId)) {
        return projectSnapshot(snapshot, nowMs);
      }
    }
    return undefined;
  }

  upsert(snapshot: QuotaSnapshot, currentBindingVersion?: number): boolean {
    if (
      snapshot.bindingVersion !== undefined
      && currentBindingVersion !== undefined
      && snapshot.bindingVersion < currentBindingVersion
    ) {
      return false;
    }
    const minVersion = this.minBindingVersions.get(snapshot.quotaPoolId);
    if (snapshot.bindingVersion !== undefined && minVersion !== undefined && snapshot.bindingVersion < minVersion) {
      return false;
    }
    const existing = this.pools.get(snapshot.quotaPoolId);
    if (
      snapshot.bindingVersion !== undefined
      && existing?.bindingVersion !== undefined
      && snapshot.bindingVersion < existing.bindingVersion
    ) {
      return false;
    }

    const validated = quotaSnapshotSchema.parse(cloneSnapshot(snapshot));
    const stored = cloneSnapshot(validated);
    this.pools.set(stored.quotaPoolId, stored);
    if (stored.bindingVersion !== undefined) {
      const nextMin = Math.max(minVersion ?? 0, stored.bindingVersion);
      this.minBindingVersions.set(stored.quotaPoolId, nextMin);
    }
    this.persist();
    return true;
  }

  invalidatePool(quotaPoolId: string, newBindingVersion: number): void {
    if (!Number.isInteger(newBindingVersion) || newBindingVersion < 1) {
      throw new Error("Invalid binding version");
    }
    const nextMin = Math.max(this.minBindingVersions.get(quotaPoolId) ?? 0, newBindingVersion);
    this.minBindingVersions.set(quotaPoolId, nextMin);
    const existing = this.pools.get(quotaPoolId);
    if (existing) {
      this.pools.set(quotaPoolId, {
        quotaPoolId: existing.quotaPoolId,
        provider: existing.provider,
        label: existing.label,
        accountIds: [...existing.accountIds],
        status: "unknown",
        source: existing.source,
        windows: [],
        fetchedAt: null,
        staleAfterMs: existing.staleAfterMs,
        bindingVersion: Math.max(existing.bindingVersion ?? 0, newBindingVersion),
      });
    }
    this.persist();
  }
}
