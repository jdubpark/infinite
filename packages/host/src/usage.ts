import type { UsageConfig } from "./config.js";
import { PRICE_CATALOG, type CatalogPrice } from "./price-catalog.js";
import type { Provider } from "./types.js";

export const USAGE_RECORD_PROVIDERS = ["opencode", "claude", "codex", "antigravity"] as const satisfies readonly Provider[];

export type UsagePeriod = "day" | "week" | "month";
export type ProviderSpendUnmeasurableReason =
  | "ledger-unavailable"
  | "reconciliation-pending"
  | "reconciliation-stale"
  | "provider-unmeasured"
  | "recording-error"
  | "unmeasured-sessions"
  | "partial-sessions"
  | "unpriced-records"
  | "read-failed"
  | "ingestion-incomplete"
  | "invalid-measurement";
export type ProviderSpendSnapshot =
  | {
      measured: true;
      provider: Provider;
      projectId?: string;
      period: { kind: UsagePeriod; start: string; end: string };
      usd: number;
      tokens: UsageTokens;
      messages: number;
      unpriced: 0;
      unmeasuredSessions: 0;
      partialSessions: 0;
    }
  | {
      measured: false;
      provider: Provider;
      projectId?: string;
      period: { kind: UsagePeriod; start: string; end: string };
      reason: ProviderSpendUnmeasurableReason;
      usd?: number;
      tokens?: UsageTokens;
      messages?: number;
      unpriced?: number;
      unmeasuredSessions?: number;
      partialSessions?: number;
    };

export interface UsageTokens { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
export interface UsageRecord {
  provider: typeof USAGE_RECORD_PROVIDERS[number];
  providerId: string;
  modelId: string;
  accountId?: string;
  quotaPoolId?: string;
  providerInstanceId?: string;
  messageId: string;
  partId: string;
  nativeId?: string;
  secondary?: true;
  modelSource: "requested" | "reported" | "unknown";
  completedAt: string;
  tokens: UsageTokens;
  cacheWrite1h?: number;
  reportedCost: number;
}
export type Pricing = "configured" | "catalog" | "provider" | "unknown";
export interface UsageTotals { cost: number; tokens: UsageTokens; messages: number; pricing: Record<Pricing, number> }

const MICRO_DOLLARS_PER_DOLLAR = 1_000_000;

export function listPriceUsage(record: UsageRecord, prices: UsageConfig["prices"] | undefined, catalog: Record<string, CatalogPrice> = PRICE_CATALOG): { cost: number; pricing: "configured" | "catalog" | "unknown" } {
  if (record.modelSource === "unknown") return { cost: 0, pricing: "unknown" };
  if (record.provider === "codex" && record.tokens.cacheWrite > 0) return { cost: 0, pricing: "unknown" };
  const key = `${record.providerId}/${record.modelId}`;
  const configured = prices?.[key], catalogPrice = catalog[key], price = configured ?? catalogPrice;
  if (!price) return { cost: 0, pricing: "unknown" };
  const { tokens } = record;
  const date = new Date(record.completedAt);
  const peak = !configured && catalogPrice?.peak && catalogPrice.peak.days.includes(date.getUTCDay()) && catalogPrice.peak.hoursUtc.some(([start, end]) => date.getUTCHours() >= start && date.getUTCHours() < end);
  const multiplier = peak && catalogPrice?.peak ? catalogPrice.peak.multiplier : 1;
  const microDollars = (tokens.input * price.input
    + (tokens.output + tokens.reasoning) * price.output
    + tokens.cacheRead * (price.cacheRead ?? price.input)
    + tokens.cacheWrite * (price.cacheWrite ?? price.input)) * multiplier;
  return { cost: Math.round(microDollars) / MICRO_DOLLARS_PER_DOLLAR, pricing: configured ? "configured" : "catalog" };
}

export function priceUsage(record: UsageRecord, prices: UsageConfig["prices"] | undefined, catalog: Record<string, CatalogPrice> = PRICE_CATALOG): { cost: number; pricing: Pricing } {
  const listed = listPriceUsage(record, prices, catalog);
  if (listed.pricing !== "unknown") return listed;
  if (record.modelSource !== "unknown" && record.reportedCost > 0) return { cost: record.reportedCost, pricing: "provider" };
  return { cost: 0, pricing: "unknown" };
}

const MAX_GLOB_CACHE = 512;
const globCache = new Map<string, RegExp>();

export function accountOf(providerId: string, modelId: string, accounts: UsageConfig["accounts"], explicitAccountId?: string): string {
  if (explicitAccountId && explicitAccountId.length > 0) return explicitAccountId;
  const value = `${providerId}/${modelId}`;
  for (const [id, account] of Object.entries(accounts)) if (account.match.some(pattern => glob(pattern, value))) return id;
  return providerId;
}
export function resolveBillingAccount(
  providerId: string,
  modelId: string,
  usageAccounts: UsageConfig["accounts"] | undefined,
  providerSubscriptionIds: ReadonlySet<string> | undefined,
  explicitAccountId?: string,
): { accountId: string; kind: "metered" | "subscription" } {
  if (explicitAccountId && explicitAccountId.length > 0) {
    if (usageAccounts && Object.hasOwn(usageAccounts, explicitAccountId)) {
      return { accountId: explicitAccountId, kind: usageAccounts[explicitAccountId]!.kind };
    }
    if (providerSubscriptionIds?.has(explicitAccountId)) {
      return { accountId: explicitAccountId, kind: "subscription" };
    }
    return { accountId: explicitAccountId, kind: "metered" };
  }
  const value = `${providerId}/${modelId}`;
  for (const [id, account] of Object.entries(usageAccounts ?? {})) {
    if (account.match.some(pattern => glob(pattern, value))) return { accountId: id, kind: account.kind };
  }
  const fallback = usageAccounts && Object.hasOwn(usageAccounts, providerId) ? usageAccounts[providerId]! : undefined;
  return {
    accountId: providerId,
    kind: fallback && fallback.match.length === 0 ? fallback.kind : "metered",
  };
}
function glob(pattern: string, value: string) {
  let compiled = globCache.get(pattern);
  if (!compiled) {
    const escaped = pattern.split("*").map(part => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&")).join(".*");
    compiled = new RegExp(`^${escaped}$`);
    if (globCache.size >= MAX_GLOB_CACHE) globCache.clear();
    globCache.set(pattern, compiled);
  }
  return compiled.test(value);
}

export function periodStart(period: UsagePeriod, now: Date): Date {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  if (period === "month") return new Date(Date.UTC(year, month, 1));
  if (period === "day") return new Date(Date.UTC(year, month, day));
  const daysSinceMonday = (now.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(year, month, day - daysSinceMonday));
}

export function periodEnd(period: UsagePeriod, start: Date): Date {
  return period === "month"
    ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1))
    : new Date(start.getTime() + (period === "week" ? 7 : 1) * 86_400_000);
}

export function sumUsage(rows: { cost: number; pricing: Pricing; tokens: UsageTokens }[]): UsageTotals {
  const tokens: UsageTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  const pricing: Record<Pricing, number> = { configured: 0, catalog: 0, provider: 0, unknown: 0 };
  let dollars = 0;
  for (const row of rows) {
    dollars += row.cost;
    pricing[row.pricing] += 1;
    tokens.input += row.tokens.input;
    tokens.output += row.tokens.output;
    tokens.reasoning += row.tokens.reasoning;
    tokens.cacheRead += row.tokens.cacheRead;
    tokens.cacheWrite += row.tokens.cacheWrite;
  }
  return { cost: Math.round(dollars * MICRO_DOLLARS_PER_DOLLAR) / MICRO_DOLLARS_PER_DOLLAR, tokens, messages: rows.length, pricing };
}

export function formatUsd(usd: number): string {
  if (usd === 0) return "0.00";
  if (usd >= 0.01) return usd.toFixed(2);
  return usd < 0.0001 ? "<0.0001" : usd.toFixed(4);
}
