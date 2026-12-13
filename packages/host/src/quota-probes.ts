import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  QuotaPoolConfig,
  QuotaProbeSourceConfig,
  QuotaSnapshot,
  QuotaSnapshotStatus,
  QuotaWindow,
  QuotaWindowKind,
} from "./wave-p0-types.js";
import type { Config } from "./types.js";
import {
  ProviderAccountError,
  type ProviderAccountRegistry,
  type ResolvedQuotaPool,
} from "./provider-accounts.js";
import { buildWorkerLaunchEnv, prepareProviderLaunchEnv } from "./credential-bindings.js";
import type { QuotaPoolStore } from "./quota-pools.js";

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MIN_FORCE_COOLDOWN_MS = 2_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

export type QuotaExecCommand = (input: {
  command: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}) => Promise<{ stdout: string; stderr?: string; exitCode: number }>;

export interface QuotaProbeServiceOptions {
  defaultCooldownMs?: number;
  minForceCooldownMs?: number;
  execCommand?: QuotaExecCommand;
  fetchFn?: typeof fetch;
  now?: () => number;
  estimateWindows?: (pool: QuotaPoolConfig, accountIds: readonly string[], nowMs: number) => QuotaWindow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function firstRecord(...candidates: unknown[]): Record<string, unknown> | undefined {
  for (const item of candidates) {
    if (isRecord(item)) return item;
  }
  return undefined;
}

function readDurationMins(entry: Record<string, unknown>): number | undefined {
  const mins = finiteNumber(
    entry.windowDurationMins ?? entry.window_duration_mins ?? entry.windowMinutes ?? entry.window_minutes,
  );
  if (mins !== undefined) return mins;
  const secs = finiteNumber(
    entry.limitWindowSeconds ?? entry.limit_window_seconds ?? entry.windowSeconds ?? entry.window_seconds,
  );
  return secs !== undefined ? secs / 60 : undefined;
}

function clampPercent(value: number): number {
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10_000) / 10_000;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) return Number(trimmed);
  }
  return undefined;
}

function normalizeResetsAt(raw: unknown, resetsInSeconds?: unknown, nowMs = Date.now()): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric) && numeric > 0) {
          const ms = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
          return new Date(ms).toISOString();
        }
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }
    }
  }
  const seconds = finiteNumber(resetsInSeconds);
  if (seconds !== undefined && seconds >= 0) {
    return new Date(nowMs + seconds * 1000).toISOString();
  }
  return undefined;
}

function inferWindowKind(rawKind: unknown, rawName?: unknown, durationMins?: number): QuotaWindowKind {
  if (rawKind === "session" || rawKind === "weekly" || rawKind === "monthly" || rawKind === "other") {
    return rawKind;
  }
  if (durationMins !== undefined) {
    if (durationMins <= 12 * 60) return "session";
    if (durationMins <= 14 * 24 * 60) return "weekly";
    return "monthly";
  }
  const text = String(rawKind ?? rawName ?? "").toLowerCase();
  if (/five[_-]?hour|5h|session|primary|hourly/.test(text)) return "session";
  if (/seven[_-]?day|7d|week|secondary/.test(text)) return "weekly";
  if (/month|30d|overage|extra_usage/.test(text)) return "monthly";
  return "other";
}

function normalizeUnit(value: unknown): QuotaWindow["unit"] | undefined {
  if (value === "percent" || value === "requests" || value === "tokens" || value === "credits") {
    return value;
  }
  return undefined;
}

function normalizeWindowEntry(
  entry: unknown,
  defaults: {
    id: string;
    kind?: QuotaWindowKind;
    label: string;
    fractionScale?: boolean;
    nowMs?: number;
  },
): QuotaWindow | undefined {
  if (!isRecord(entry)) return undefined;

  const used = finiteNumber(entry.used ?? entry.used_credits ?? entry.consumed ?? entry.count);
  const limit = finiteNumber(entry.limit ?? entry.monthly_limit ?? entry.allowance ?? entry.total ?? entry.quota ?? entry.max);
  const remaining = finiteNumber(entry.remaining ?? entry.available);

  const explicitUsedPercent = finiteNumber(
    entry.usedPercent ?? entry.used_percent ?? entry.utilizationPercent ?? entry.utilization_percent ?? entry.percentUsed ?? entry.percent_used,
  );
  const explicitRemainingPercent = finiteNumber(
    entry.remainingPercent ?? entry.remaining_percent ?? entry.percentRemaining ?? entry.percent_remaining,
  );
  const usedFraction = finiteNumber(entry.usedFraction ?? entry.used_fraction);
  const remainingFraction = finiteNumber(entry.remainingFraction ?? entry.remaining_fraction);
  const utilization = finiteNumber(entry.utilization);

  let rawUsedPercent: number | undefined;
  if (explicitUsedPercent !== undefined) {
    rawUsedPercent = explicitUsedPercent;
  } else if (utilization !== undefined) {
    rawUsedPercent = utilization > 1 || defaults.fractionScale === false ? utilization : utilization * 100;
  } else if (usedFraction !== undefined) {
    rawUsedPercent = usedFraction * 100;
  } else if (explicitRemainingPercent !== undefined) {
    rawUsedPercent = 100 - explicitRemainingPercent;
  } else if (remainingFraction !== undefined) {
    rawUsedPercent = (1 - remainingFraction) * 100;
  } else if (used !== undefined && limit !== undefined && limit > 0) {
    rawUsedPercent = (used / limit) * 100;
  } else if (remaining !== undefined && limit !== undefined && limit > 0) {
    rawUsedPercent = ((limit - remaining) / limit) * 100;
  } else if (entry.status === "rejected") {
    rawUsedPercent = 100;
  }

  if (rawUsedPercent === undefined || !Number.isFinite(rawUsedPercent)) {
    return undefined;
  }

  const usedPercent = clampPercent(rawUsedPercent);
  const remainingPercent = clampPercent(100 - usedPercent);

  const durationMins = readDurationMins(entry);

  const rawId = entry.id ?? entry.rateLimitType ?? entry.rate_limit_type ?? entry.model ?? entry.bucket ?? entry.name;
  const id = typeof rawId === "string" && rawId.trim() ? rawId.trim() : defaults.id;
  const kind = inferWindowKind(
    entry.kind ?? entry.rateLimitType ?? entry.rate_limit_type ?? entry.window ?? entry.period ?? defaults.kind,
    id,
    durationMins,
  );
  const rawLabel = entry.label ?? entry.title ?? entry.name ?? entry.model;
  const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : defaults.label;
  const resetsAt = normalizeResetsAt(
    entry.resetsAt ?? entry.resets_at ?? entry.resetAt ?? entry.reset_at ?? entry.resetTime ?? entry.reset_time,
    entry.resetsInSeconds ?? entry.resets_in_seconds,
    defaults.nowMs,
  );
  const unit = normalizeUnit(entry.unit) ?? (entry.used_credits !== undefined ? "credits" : undefined);

  return {
    id,
    kind,
    label,
    usedPercent,
    remainingPercent,
    ...(resetsAt ? { resetsAt } : {}),
    ...(unit ? { unit } : {}),
    ...(used !== undefined && used >= 0 ? { used } : {}),
    ...(limit !== undefined && limit >= 0 ? { limit } : {}),
  };
}

function collectCodexBucketWindows(bucket: Record<string, unknown>, bucketKey: string | undefined, nowMs: number): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  const prefix = bucketKey && bucketKey !== "codex" ? `${bucketKey}:` : "";
  const rawLimitName = bucket.limitName ?? bucket.limit_name;
  const labelPrefix = typeof rawLimitName === "string" && rawLimitName.trim() && bucketKey !== "codex"
    ? `${rawLimitName.trim()} `
    : "";

  if (isRecord(bucket.primary)) {
    const primaryMins = readDurationMins(bucket.primary);
    const primaryKind: QuotaWindowKind = primaryMins !== undefined && primaryMins >= 40_000
      ? "monthly"
      : primaryMins !== undefined && primaryMins >= 7 * 24 * 60
        ? "weekly"
        : "session";
    const primaryLabel = primaryMins !== undefined && primaryMins !== 300
      ? primaryKind === "monthly"
        ? `${labelPrefix}Monthly`
        : primaryKind === "weekly"
          ? `${labelPrefix}7d weekly`
          : `${labelPrefix}${Math.max(1, Math.round(primaryMins / 60))}h session`
      : `${labelPrefix}5h session`;
    const win = normalizeWindowEntry(bucket.primary, { id: `${prefix}${primaryKind}`, kind: primaryKind, label: primaryLabel, nowMs });
    if (win) windows.push(win);
  }
  if (isRecord(bucket.secondary)) {
    const durationMins = readDurationMins(bucket.secondary);
    const kind = durationMins !== undefined && durationMins >= 40_000 ? "monthly" : "weekly";
    const defaultLabel = kind === "monthly" ? `${labelPrefix}Monthly` : `${labelPrefix}7d weekly`;
    const win = normalizeWindowEntry(bucket.secondary, { id: `${prefix}${kind}`, kind, label: defaultLabel, nowMs });
    if (win) windows.push(win);
  }
  return windows;
}

export function parseCodexRateLimitSnapshot(payload: unknown, nowMs = Date.now()): QuotaWindow[] {
  if (!isRecord(payload)) return [];
  const unwrapped = firstRecord(payload.result, payload.params, payload.payload) ?? payload;
  const unwrappedInfo = isRecord(unwrapped.info) ? unwrapped.info : undefined;
  const root = firstRecord(unwrapped.rateLimits, unwrapped.rate_limits, unwrappedInfo?.rateLimits, unwrappedInfo?.rate_limits) ?? unwrapped;

  const windows: QuotaWindow[] = [];
  if (Array.isArray(root.windows)) {
    for (let idx = 0; idx < root.windows.length; idx++) {
      const win = normalizeWindowEntry(root.windows[idx], { id: `window-${idx + 1}`, label: `Window ${idx + 1}`, nowMs });
      if (win) windows.push(win);
    }
    if (windows.length > 0) return windows;
  }

  const byLimitId = firstRecord(
    root.rateLimitsByLimitId,
    root.rate_limits_by_limit_id,
    unwrapped.rateLimitsByLimitId,
    unwrapped.rate_limits_by_limit_id,
    unwrappedInfo?.rateLimitsByLimitId,
    unwrappedInfo?.rate_limits_by_limit_id,
  );
  if (byLimitId) {
    const entries = Object.entries(byLimitId).sort(([a], [b]) => (a === "codex" ? -1 : b === "codex" ? 1 : a.localeCompare(b)));
    for (const [limitId, bucket] of entries) {
      if (isRecord(bucket)) windows.push(...collectCodexBucketWindows(bucket, limitId, nowMs));
    }
    if (windows.length > 0) return windows;
  }

  const rawLimitId = root.limitId ?? root.limit_id;
  return collectCodexBucketWindows(root, typeof rawLimitId === "string" ? rawLimitId : undefined, nowMs);
}

function claudeLabelForType(rateLimitType: string): { id: string; kind: QuotaWindowKind; label: string } {
  const lower = rateLimitType.toLowerCase();
  if (lower === "five_hour" || lower === "5h" || lower === "session") {
    return { id: "five_hour", kind: "session", label: "5h session" };
  }
  if (lower === "seven_day" || lower === "7d" || lower === "weekly") {
    return { id: "seven_day", kind: "weekly", label: "7d weekly" };
  }
  if (lower === "seven_day_opus") {
    return { id: "seven_day_opus", kind: "weekly", label: "7d Opus" };
  }
  if (lower === "seven_day_sonnet") {
    return { id: "seven_day_sonnet", kind: "weekly", label: "7d Sonnet" };
  }
  if (lower === "monthly" || lower === "overage") {
    return { id: lower, kind: "monthly", label: lower === "overage" ? "Monthly overage" : "Monthly" };
  }
  return { id: rateLimitType || "session", kind: inferWindowKind(rateLimitType), label: rateLimitType || "Claude quota" };
}

function detectPercentScale(records: readonly unknown[]): boolean {
  let maxUtil = 0;
  for (const item of records) {
    if (!isRecord(item)) continue;
    const util = finiteNumber(item.utilization);
    if (util !== undefined && util > maxUtil) maxUtil = util;
  }
  return maxUtil <= 1;
}

export function parseClaudeRateLimitEvent(payload: unknown, nowMs = Date.now()): QuotaWindow[] {
  if (!isRecord(payload)) return [];
  const outer = firstRecord(
    payload.rate_limit_info,
    payload.rateLimitInfo,
    payload.rateLimits,
    payload.rate_limits,
    payload.data,
    payload.usage,
  ) ?? payload;
  const info = firstRecord(outer.rateLimits, outer.rate_limits) ?? outer;

  const namedKeys: Array<[string, { id: string; kind: QuotaWindowKind; label: string }]> = [
    ["five_hour", { id: "five_hour", kind: "session", label: "5h session" }],
    ["fiveHour", { id: "five_hour", kind: "session", label: "5h session" }],
    ["session", { id: "five_hour", kind: "session", label: "5h session" }],
    ["seven_day", { id: "seven_day", kind: "weekly", label: "7d weekly" }],
    ["sevenDay", { id: "seven_day", kind: "weekly", label: "7d weekly" }],
    ["weekly", { id: "seven_day", kind: "weekly", label: "7d weekly" }],
    ["seven_day_opus", { id: "seven_day_opus", kind: "weekly", label: "7d Opus" }],
    ["sevenDayOpus", { id: "seven_day_opus", kind: "weekly", label: "7d Opus" }],
    ["seven_day_sonnet", { id: "seven_day_sonnet", kind: "weekly", label: "7d Sonnet" }],
    ["sevenDaySonnet", { id: "seven_day_sonnet", kind: "weekly", label: "7d Sonnet" }],
    ["monthly", { id: "monthly", kind: "monthly", label: "Monthly" }],
    ["month", { id: "monthly", kind: "monthly", label: "Monthly" }],
    ["extra_usage", { id: "extra_usage", kind: "monthly", label: "Monthly extra usage" }],
    ["extraUsage", { id: "extra_usage", kind: "monthly", label: "Monthly extra usage" }],
  ];

  const subObjects = namedKeys.map(([key]) => info[key]).filter(Boolean);
  const fractionScale = detectPercentScale([info, ...subObjects]);

  const windows: QuotaWindow[] = [];
  if (Array.isArray(info.windows)) {
    for (let idx = 0; idx < info.windows.length; idx++) {
      const win = normalizeWindowEntry(info.windows[idx], {
        id: `window-${idx + 1}`,
        label: `Window ${idx + 1}`,
        fractionScale,
        nowMs,
      });
      if (win) windows.push(win);
    }
    if (windows.length > 0) return windows;
  }

  const seenIds = new Set<string>();
  for (const [key, defaults] of namedKeys) {
    const sub = info[key];
    if (!isRecord(sub)) continue;
    if ((key === "extra_usage" || key === "extraUsage") && sub.is_enabled === false) continue;
    const win = normalizeWindowEntry(sub, { ...defaults, fractionScale, nowMs });
    if (win && !seenIds.has(win.id)) {
      seenIds.add(win.id);
      windows.push(win);
    }
  }

  const rawRateLimitType = info.rateLimitType ?? info.rate_limit_type;
  if (
    windows.length === 0
    && (
      typeof rawRateLimitType === "string"
      || info.utilization !== undefined
      || info.usedPercent !== undefined
      || info.used_percent !== undefined
      || info.remainingPercent !== undefined
      || info.remaining_percent !== undefined
      || info.status === "rejected"
    )
  ) {
    const defaults = claudeLabelForType(typeof rawRateLimitType === "string" ? rawRateLimitType : "five_hour");
    const win = normalizeWindowEntry(info, {
      ...defaults,
      fractionScale,
      nowMs,
    });
    if (win) windows.push(win);
  }

  return windows;
}

function collectArrayWindows(items: readonly unknown[], nowMs: number): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const fallbackId = isRecord(item) && typeof item.model === "string"
      ? item.model
      : isRecord(item) && typeof item.name === "string"
        ? item.name
        : `window-${idx + 1}`;
    const win = normalizeWindowEntry(item, { id: fallbackId, label: fallbackId, nowMs });
    if (win) windows.push(win);
  }
  return windows;
}

function collectNamedPeriodWindows(root: Record<string, unknown>, nowMs: number): QuotaWindow[] {
  const keys: Array<[string, { id: string; kind: QuotaWindowKind; label: string }]> = [
    ["rolling5h", { id: "session", kind: "session", label: "5h session" }],
    ["fiveHour", { id: "session", kind: "session", label: "5h session" }],
    ["five_hour", { id: "session", kind: "session", label: "5h session" }],
    ["session", { id: "session", kind: "session", label: "5h session" }],
    ["daily", { id: "daily", kind: "other", label: "Daily" }],
    ["weekly", { id: "weekly", kind: "weekly", label: "7d weekly" }],
    ["seven_day", { id: "weekly", kind: "weekly", label: "7d weekly" }],
    ["sevenDay", { id: "weekly", kind: "weekly", label: "7d weekly" }],
    ["monthly", { id: "monthly", kind: "monthly", label: "Monthly" }],
    ["month", { id: "monthly", kind: "monthly", label: "Monthly" }],
    ["credits", { id: "credits", kind: "monthly", label: "Credits" }],
  ];
  const seen = new Set<string>();
  const windows: QuotaWindow[] = [];
  for (const [key, defaults] of keys) {
    const entry = root[key];
    if (!isRecord(entry)) continue;
    const win = normalizeWindowEntry(entry, { ...defaults, nowMs });
    if (win && !seen.has(win.id)) {
      seen.add(win.id);
      windows.push(win);
    }
  }
  return windows;
}

export function parseAntigravityUsageJson(rawJson: string, nowMs = Date.now()): QuotaWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    throw new Error("Invalid Antigravity usage JSON");
  }
  if (Array.isArray(parsed)) {
    return collectArrayWindows(parsed, nowMs);
  }
  if (!isRecord(parsed)) {
    throw new Error("Invalid Antigravity usage JSON");
  }
  const root = isRecord(parsed.usage) ? parsed.usage : parsed;
  for (const arrayKey of ["windows", "quotas", "buckets", "limits"] as const) {
    const candidate = root[arrayKey];
    if (Array.isArray(candidate)) {
      return collectArrayWindows(candidate, nowMs);
    }
  }
  if (Array.isArray(root.models)) {
    return collectArrayWindows(root.models, nowMs);
  }
  if (isRecord(root.models)) {
    const windows: QuotaWindow[] = [];
    for (const [model, entry] of Object.entries(root.models)) {
      const win = normalizeWindowEntry(entry, { id: model, kind: "other", label: model, nowMs });
      if (win) windows.push(win);
    }
    if (windows.length > 0) return windows;
  }
  const named = collectNamedPeriodWindows(root, nowMs);
  if (named.length > 0) return named;

  const direct = normalizeWindowEntry(root, { id: "antigravity", label: "Antigravity quota", nowMs });
  return direct ? [direct] : [];
}

export function parseOpenCodeSubscriptionJson(payload: unknown, nowMs = Date.now()): QuotaWindow[] {
  let value: unknown = payload;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value.trim());
    } catch {
      throw new Error("Invalid OpenCode subscription JSON");
    }
  }
  if (Array.isArray(value)) {
    return collectArrayWindows(value, nowMs);
  }
  if (!isRecord(value)) return [];
  const root = firstRecord(value.subscription, value.go, value.usage, value.quota) ?? value;

  for (const arrayKey of ["windows", "allowances", "limits", "quotas"] as const) {
    const candidate = root[arrayKey];
    if (Array.isArray(candidate)) return collectArrayWindows(candidate, nowMs);
  }
  const named = collectNamedPeriodWindows(root, nowMs);
  if (named.length > 0) return named;

  const direct = normalizeWindowEntry(root, { id: "opencode", label: "OpenCode Go allowance", nowMs });
  return direct ? [direct] : [];
}

function explicitEntryPoolId(entry: Record<string, unknown>): string | undefined {
  if (typeof entry.quotaPoolId === "string") return entry.quotaPoolId;
  if (typeof entry.poolId === "string") return entry.poolId;
  return undefined;
}

export function parseHttpQuotaPayload(
  payload: unknown,
  matchId?: { quotaPoolId: string; accountIds: readonly string[] },
  nowMs = Date.now(),
): QuotaWindow[] {
  if (!isRecord(payload)) {
    throw new Error("Invalid HTTP quota payload");
  }
  if (payload.version !== undefined && payload.version !== 1) {
    throw new Error("Unsupported HTTP quota payload version");
  }

  let rawWindows: unknown[];
  if (Array.isArray(payload.accounts)) {
    let matched: Record<string, unknown> | undefined;
    if (matchId) {
      const entries = payload.accounts.filter(isRecord);
      matched = entries.find(entry => {
        const entryPoolId = explicitEntryPoolId(entry);
        return entryPoolId === matchId.quotaPoolId || (entryPoolId === undefined && entry.id === matchId.quotaPoolId);
      });
      if (!matched) {
        matched = entries.find(entry => {
          if (explicitEntryPoolId(entry) !== undefined) return false;
          const entryId = typeof entry.id === "string" ? entry.id : undefined;
          const entryAccountId = typeof entry.accountId === "string" ? entry.accountId : undefined;
          if (entryId !== undefined && entryAccountId !== undefined && entryId !== entryAccountId && !matchId.accountIds.includes(entryId)) {
            return false;
          }
          return (entryId !== undefined && matchId.accountIds.includes(entryId))
            || (entryAccountId !== undefined && matchId.accountIds.includes(entryAccountId));
        });
      }
      if (!matched) {
        throw new Error(`HTTP quota payload did not contain an entry for pool "${matchId.quotaPoolId}"`);
      }
    } else if (payload.accounts.length === 1 && isRecord(payload.accounts[0])) {
      matched = payload.accounts[0];
    } else if (payload.accounts.length === 0) {
      return [];
    } else {
      throw new Error("Ambiguous HTTP quota payload accounts without matchId");
    }
    if (!Array.isArray(matched.windows)) {
      throw new Error("Invalid HTTP quota payload account entry: missing windows array");
    }
    rawWindows = matched.windows;
  } else if (Array.isArray(payload.windows)) {
    rawWindows = payload.windows;
  } else {
    throw new Error("Invalid HTTP quota payload: expected accounts or windows");
  }

  const windows: QuotaWindow[] = [];
  for (let idx = 0; idx < rawWindows.length; idx++) {
    const rawWin = rawWindows[idx];
    const win = normalizeWindowEntry(rawWin, {
      id: `window-${idx + 1}`,
      label: `Window ${idx + 1}`,
      fractionScale: false,
      nowMs,
    });
    if (!win) {
      throw new Error("Invalid quota window in HTTP quota payload");
    }
    windows.push(win);
  }
  return windows;
}

const defaultExecCommand: QuotaExecCommand = (input) =>
  new Promise((resolvePromise, rejectPromise) => {
    execFile(
      input.command,
      input.args,
      { env: input.env, timeout: input.timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolvePromise({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
        if (error.killed) return rejectPromise(new Error(`Quota probe command "${input.command}" timed out`));
        const exitCode = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
        resolvePromise({ stdout: String(stdout), stderr: String(stderr), exitCode });
      },
    );
  });

function assertAllowedQuotaProbeUrl(rawUrl: string, environment: "local" | "cloud"): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch {
    throw new ProviderAccountError(400, "invalid-quota-url", `Invalid quota probe URL "${rawUrl}"`);
  }
  if (parsed.username || parsed.password) {
    throw new ProviderAccountError(400, "invalid-quota-url", "Quota probe URL must not embed credentials");
  }
  if (parsed.protocol === "https:") return parsed;
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (environment === "local" && parsed.protocol === "http:" && loopback) return parsed;
  throw new ProviderAccountError(400, "insecure-quota-url", "Quota probe HTTP URL requires HTTPS (loopback HTTP is only allowed in local environment)");
}

function readProbeHeadersFile(headersFile: string): Record<string, string> {
  if (!isAbsolute(headersFile)) {
    throw new ProviderAccountError(400, "invalid-headers-file", "Quota headersFile must be absolute");
  }
  const info = lstatSync(headersFile);
  if (info.isSymbolicLink() || !info.isFile() || (info.mode & 0o777) !== 0o600) {
    throw new ProviderAccountError(400, "invalid-headers-file", "Quota headersFile must be a private 0600 regular file");
  }
  const raw: unknown = JSON.parse(readFileSync(headersFile, "utf8"));
  if (!isRecord(raw)) {
    throw new ProviderAccountError(400, "invalid-headers-file", "Quota headersFile must contain a JSON object");
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string" || /[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new ProviderAccountError(400, "invalid-headers-file", "Invalid header entry in quota headersFile");
    }
    headers[key] = value;
  }
  return headers;
}

function statusFromWindows(windows: readonly QuotaWindow[]): QuotaSnapshotStatus {
  if (windows.length === 0) return "unknown";
  return windows.some(window => window.usedPercent >= 100) ? "limited" : "available";
}

export class QuotaProbeService {
  private readonly defaultCooldownMs: number;
  private readonly minForceCooldownMs: number;
  private readonly execCommand: QuotaExecCommand;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly estimateWindows?: QuotaProbeServiceOptions["estimateWindows"];
  private readonly inFlight = new Map<string, Promise<QuotaSnapshot>>();
  private readonly lastAttemptByPool = new Map<string, { at: number; bindingVersion: number }>();

  constructor(
    private readonly config: Pick<Config, "environment" | "stateDir" | "providerAccounts">
      & Partial<Pick<Config, "agents" | "projects" | "runDir" | "socketDir" | "teams">>,
    private readonly registry: ProviderAccountRegistry,
    private readonly store: QuotaPoolStore,
    options: QuotaProbeServiceOptions = {},
  ) {
    this.defaultCooldownMs = options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.minForceCooldownMs = Math.max(DEFAULT_MIN_FORCE_COOLDOWN_MS, options.minForceCooldownMs ?? DEFAULT_MIN_FORCE_COOLDOWN_MS);
    this.execCommand = options.execCommand ?? defaultExecCommand;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.estimateWindows = options.estimateWindows;
    this.registry.onPoolBindingRotated((quotaPoolId, newPoolBindingVersion) => {
      this.store.invalidatePool(quotaPoolId, newPoolBindingVersion);
    });
  }

  private isLiveSnapshot(snapshot: QuotaSnapshot | undefined): snapshot is QuotaSnapshot {
    return Boolean(
      snapshot
      && (snapshot.source === "provider" || snapshot.source === "observed")
      && (snapshot.status === "available" || snapshot.status === "limited")
    );
  }

  private buildSnapshot(
    pool: ResolvedQuotaPool,
    fields: Pick<QuotaSnapshot, "status" | "source" | "windows" | "fetchedAt" | "bindingVersion" | "lastError">,
  ): QuotaSnapshot {
    return {
      quotaPoolId: pool.id,
      provider: pool.provider,
      label: pool.label,
      accountIds: [...pool.accountIds],
      status: fields.status,
      source: fields.source,
      windows: fields.windows.map(win => ({ ...win })),
      fetchedAt: fields.fetchedAt,
      staleAfterMs: pool.staleAfterMs,
      ...(fields.bindingVersion !== undefined ? { bindingVersion: fields.bindingVersion } : {}),
      ...(fields.lastError !== undefined ? { lastError: fields.lastError } : {}),
    };
  }

  private maybeEstimatePoolSnapshot(
    pool: ResolvedQuotaPool,
    startBindingVersion: number,
    nowMs: number,
    fallbackStatus: QuotaSnapshotStatus,
  ): QuotaSnapshot {
    const existing = this.store.get(pool.id, nowMs);
    if (this.isLiveSnapshot(existing)) return existing;
    const rawWindows = this.estimateWindows?.(pool, [...pool.accountIds], nowMs) ?? [];
    if (rawWindows.length === 0) {
      return existing ?? this.fallbackSnapshot(pool, startBindingVersion, fallbackStatus);
    }
    this.registry.syncBindings();
    const endBindingVersion = this.poolBindingVersion(pool);
    if (endBindingVersion > startBindingVersion) {
      return this.store.get(pool.id, nowMs) ?? this.fallbackSnapshot(pool, endBindingVersion, "unknown");
    }
    const latest = this.store.get(pool.id, nowMs);
    if (this.isLiveSnapshot(latest)) return latest;
    const windows = rawWindows.map(win => {
      const usedPercent = clampPercent(win.usedPercent);
      return { ...win, usedPercent, remainingPercent: clampPercent(Math.max(0, 100 - usedPercent)) };
    });
    const estimatedSnapshot = this.buildSnapshot(pool, {
      status: windows.some(w => w.remainingPercent <= 0) ? "limited" : "available",
      source: "estimated",
      windows,
      fetchedAt: new Date(nowMs).toISOString(),
      bindingVersion: startBindingVersion,
    });
    this.store.upsert(estimatedSnapshot, endBindingVersion);
    return this.store.get(pool.id, nowMs) ?? estimatedSnapshot;
  }

  private safeBindingVersion(accountId: string): number {
    try {
      return this.registry.bindingVersion(accountId);
    } catch {
      return 1;
    }
  }

  private poolBindingVersion(pool: ResolvedQuotaPool): number {
    if (pool.accountIds.length === 0) return 1;
    let maxVersion = 1;
    for (const accountId of pool.accountIds) {
      maxVersion = Math.max(maxVersion, this.safeBindingVersion(accountId));
    }
    return maxVersion;
  }

  private fallbackSnapshot(pool: ResolvedQuotaPool, bindingVersion: number, status: QuotaSnapshotStatus): QuotaSnapshot {
    return this.buildSnapshot(pool, {
      status,
      source: pool.probe ? "provider" : "observed",
      windows: [],
      fetchedAt: null,
      bindingVersion,
    });
  }

  private buildProbeEnv(pool: ResolvedQuotaPool): Record<string, string> {
    const candidateAccountId = pool.accountIds.find(id => this.registry.getAccount(id)?.enabled) ?? pool.accountIds[0];
    if (!candidateAccountId) {
      return buildWorkerLaunchEnv({ baseEnv: process.env });
    }
    const selection = this.registry.resolveLaunchSelection({
      provider: pool.provider,
      accountId: candidateAccountId,
    });
    if (!selection) {
      return buildWorkerLaunchEnv({ baseEnv: process.env });
    }
    const prepared = prepareProviderLaunchEnv(
      {
        stateDir: this.config.stateDir,
        projects: this.config.projects ?? [],
        runDir: this.config.runDir ?? "",
        socketDir: this.config.socketDir,
        teams: this.config.teams,
      },
      selection,
    );
    return buildWorkerLaunchEnv({ baseEnv: process.env, providerAccountEnv: prepared.env });
  }

  private async fetchProbeJson(rawUrl: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
    const url = assertAllowedQuotaProbeUrl(rawUrl, this.config.environment);
    const response = await this.fetchFn(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`HTTP quota probe returned status ${response.status}`);
    }
    return response.json();
  }

  private async runProbe(pool: ResolvedQuotaPool, source: QuotaProbeSourceConfig): Promise<QuotaWindow[]> {
    const timeoutMs = source.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const nowMs = this.now();

    if (source.kind === "http-json") {
      const headers = source.headersFile ? readProbeHeadersFile(source.headersFile) : {};
      const body = await this.fetchProbeJson(source.url, timeoutMs, headers);
      return parseHttpQuotaPayload(body, { quotaPoolId: pool.id, accountIds: pool.accountIds }, nowMs);
    }

    if (source.url && (source.kind === "codex-app-server" || source.kind === "claude-events")) {
      const body = await this.fetchProbeJson(source.url, timeoutMs);
      return source.kind === "codex-app-server"
        ? parseCodexRateLimitSnapshot(body, nowMs)
        : parseClaudeRateLimitEvent(body, nowMs);
    }

    const env = this.buildProbeEnv(pool);
    const cliSpec: Record<"agy-cli" | "opencode-cli" | "codex-app-server" | "claude-events", { command: string; args: string[] }> = {
      "agy-cli": { command: source.command ?? this.config.agents?.antigravity?.command ?? "agy", args: source.args ? [...source.args] : ["usage", "--json"] },
      "opencode-cli": { command: source.command ?? this.config.agents?.opencode?.command ?? "opencode", args: source.args ? [...source.args] : ["usage", "--json"] },
      "codex-app-server": { command: source.command ?? this.config.agents?.codex?.appServerCommand ?? this.config.agents?.codex?.command ?? "codex", args: source.args ? [...source.args] : ["app-server", "rate-limits", "--json"] },
      "claude-events": { command: source.command ?? this.config.agents?.claude?.command ?? "claude", args: source.args ? [...source.args] : ["usage", "--json"] },
    };
    const { command, args } = cliSpec[source.kind];
    const result = await this.execCommand({ command, args, env, timeoutMs });
    if (result.exitCode !== 0) {
      throw new Error(result.stderr?.trim() || `Quota probe "${command}" exited with code ${result.exitCode}`);
    }
    if (source.kind === "agy-cli") return parseAntigravityUsageJson(result.stdout, nowMs);
    const parsedJson: unknown = JSON.parse(result.stdout.trim());
    if (source.kind === "opencode-cli") return parseOpenCodeSubscriptionJson(parsedJson, nowMs);
    if (source.kind === "codex-app-server") return parseCodexRateLimitSnapshot(parsedJson, nowMs);
    return parseClaudeRateLimitEvent(parsedJson, nowMs);
  }

  async refreshPool(quotaPoolId: string, options: { force?: boolean } = {}): Promise<QuotaSnapshot> {
    const pool = this.registry.resolvePool(quotaPoolId);
    if (!pool) {
      throw new ProviderAccountError(404, "quota-pool-not-found", `Unknown quota pool "${quotaPoolId}"`);
    }

    const active = this.inFlight.get(quotaPoolId);
    if (active) {
      return active;
    }

    this.registry.syncBindings();
    const nowMs = this.now();
    const startBindingVersion = this.poolBindingVersion(pool);
    const cached = this.store.get(quotaPoolId, nowMs);
    if (cached && cached.bindingVersion !== undefined && cached.bindingVersion < startBindingVersion) {
      this.store.invalidatePool(quotaPoolId, startBindingVersion);
    }
    const probe = pool.probe;
    if (!probe) {
      return this.maybeEstimatePoolSnapshot(pool, startBindingVersion, nowMs, "unsupported");
    }

    if (
      (probe.kind === "claude-events" || probe.kind === "codex-app-server")
      && !probe.url
      && !probe.command
    ) {
      return this.maybeEstimatePoolSnapshot(pool, startBindingVersion, nowMs, "unknown");
    }

    const lastAttempt = this.lastAttemptByPool.get(quotaPoolId);
    if (lastAttempt && lastAttempt.bindingVersion === startBindingVersion) {
      const elapsed = nowMs - lastAttempt.at;
      const limitMs = options.force ? this.minForceCooldownMs : (probe.cooldownMs ?? this.defaultCooldownMs);
      if (elapsed < limitMs) {
        return this.store.get(quotaPoolId, nowMs) ?? this.fallbackSnapshot(pool, startBindingVersion, "unknown");
      }
    }

    const startAccountVersions = new Map<string, number>();
    for (const accountId of pool.accountIds) {
      startAccountVersions.set(accountId, this.safeBindingVersion(accountId));
    }
    this.lastAttemptByPool.set(quotaPoolId, { at: nowMs, bindingVersion: startBindingVersion });

    const promise = (async (): Promise<QuotaSnapshot> => {
      let windows: QuotaWindow[] | undefined;
      let failure: unknown;
      try {
        windows = await this.runProbe(pool, probe);
      } catch (error) {
        failure = error;
      }
      this.registry.syncBindings();
      const endNow = this.now();
      const endBindingVersion = this.poolBindingVersion(pool);
      const rotatedMidFlight = endBindingVersion > startBindingVersion
        || pool.accountIds.some(id => this.safeBindingVersion(id) !== startAccountVersions.get(id));
      if (rotatedMidFlight) {
        return this.store.get(quotaPoolId, endNow) ?? this.fallbackSnapshot(pool, endBindingVersion, "unknown");
      }
      const previous = windows ? undefined : this.store.get(quotaPoolId, endNow);
      const snapshot = windows
        ? this.buildSnapshot(pool, {
            status: statusFromWindows(windows),
            source: "provider",
            windows,
            fetchedAt: new Date(endNow).toISOString(),
            bindingVersion: startBindingVersion,
          })
        : this.buildSnapshot(pool, {
            status: "stale",
            source: previous?.source ?? "provider",
            windows: previous?.windows ?? [],
            fetchedAt: previous?.fetchedAt ?? null,
            bindingVersion: startBindingVersion,
            lastError: failure instanceof Error ? failure.message : String(failure),
          });
      this.store.upsert(snapshot, endBindingVersion);
      return this.store.get(quotaPoolId, endNow) ?? snapshot;
    })();

    this.inFlight.set(quotaPoolId, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(quotaPoolId) === promise) {
        this.inFlight.delete(quotaPoolId);
      }
    }
  }

  async refreshAll(options: { force?: boolean } = {}): Promise<QuotaSnapshot[]> {
    const pools = this.registry.listPools();
    return Promise.all(pools.map(pool => this.refreshPool(pool.id, options)));
  }

  ingestProviderObservation(input: {
    quotaPoolId: string;
    source: "provider" | "observed";
    windows: QuotaWindow[];
    bindingVersion?: number;
    nowMs?: number;
  }): boolean {
    const pool = this.registry.resolvePool(input.quotaPoolId);
    if (!pool) return false;
    if (input.windows.length === 0) return false;
    this.registry.syncBindings();
    const currentBindingVersion = this.poolBindingVersion(pool);
    if (input.bindingVersion !== undefined && input.bindingVersion < currentBindingVersion) {
      return false;
    }
    const at = input.nowMs ?? this.now();
    const effectiveBindingVersion = input.bindingVersion ?? currentBindingVersion;
    const existing = this.store.get(pool.id, at);
    if (
      this.isLiveSnapshot(existing)
      && (existing.bindingVersion ?? 1) === effectiveBindingVersion
      && existing.fetchedAt !== null
      && Date.parse(existing.fetchedAt) > at
    ) {
      return false;
    }
    const windows = input.windows.map(win => ({
      ...win,
      usedPercent: clampPercent(win.usedPercent),
      remainingPercent: clampPercent(100 - clampPercent(win.usedPercent)),
    }));
    const snapshot = this.buildSnapshot(pool, {
      status: statusFromWindows(windows),
      source: input.source,
      windows,
      fetchedAt: new Date(at).toISOString(),
      bindingVersion: effectiveBindingVersion,
    });
    return this.store.upsert(snapshot, currentBindingVersion);
  }

  observeProviderLimit(input: { provider?: string; quotaPoolId?: string; accountId?: string; bindingVersion?: number; resetsAt?: string; detectedAt?: string; nowMs?: number }): boolean {
    const pool = input.quotaPoolId
      ? this.registry.resolvePool(input.quotaPoolId)
      : input.accountId
        ? this.registry.listPools().find(p => p.accountIds.includes(input.accountId!))
        : undefined;
    if (!pool || (input.provider && pool.provider !== input.provider)) return false;
    const detectedMs = input.detectedAt ? Date.parse(input.detectedAt) : NaN;
    const nowMs = input.nowMs ?? (Number.isFinite(detectedMs) ? detectedMs : undefined);
    const window: QuotaWindow = { id: "limit-observed", kind: "session", label: "Observed rate limit", usedPercent: 100, remainingPercent: 0, ...(input.resetsAt ? { resetsAt: input.resetsAt } : {}) };
    return this.ingestProviderObservation({ quotaPoolId: pool.id, source: "observed", windows: [window], ...(input.bindingVersion !== undefined ? { bindingVersion: input.bindingVersion } : {}), nowMs });
  }
}
