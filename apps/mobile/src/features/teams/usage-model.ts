import { usd } from "../cost/model";

export type UsageTotalsView = {
  cost: number;
  messages: number;
  pricing: { configured: number; provider: number; unknown: number; catalog?: number };
};

export type UsageRollupView = {
  total: UsageTotalsView;
  byProfile: Record<string, UsageTotalsView>;
  byProvider: Partial<Record<string, UsageTotalsView>>;
  unmeasuredMembers: number;
  partialMembers?: number;
  unavailable?: boolean;
};

export type UsageFigure = { text: string; atLeast: boolean; unpriced: boolean; provenance: string };
export type UsageBreakdownRow = { key: string; label: string; figure: UsageFigure };
export type UsageRollupLines = { figure: UsageFigure | null; missing: "Usage unavailable" | "Unmeasured"; unmeasured: string | null; rows: UsageBreakdownRow[] };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function usageProvenance(totals: UsageTotalsView): string {
  const { configured, provider, unknown, catalog = 0 } = totals.pricing;
  const sources = [
    configured ? `${configured} configured price` : "",
    catalog ? `${catalog} catalog price` : "",
    provider ? `${provider} reported by OpenCode` : "",
  ].filter(Boolean).join(", ");
  return [
    plural(totals.messages, "step") + (sources ? ` (${sources})` : ""),
    unknown ? `${plural(unknown, "step")} unpriced` : "",
  ].filter(Boolean).join(" · ");
}

export function usageFigure(totals: UsageTotalsView, incomplete = false): UsageFigure {
  const provenance = usageProvenance(totals);
  if (totals.messages > 0 && totals.pricing.unknown >= totals.messages) return { text: "No price available", atLeast: false, unpriced: true, provenance };
  const atLeast = incomplete || totals.pricing.unknown > 0;
  const text = atLeast
    ? `$${totals.cost.toLocaleString([], { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`
    : usd(totals.cost);
  return { text, atLeast, unpriced: false, provenance };
}

export function usageRollupLines(usage: UsageRollupView, providerLabel: (provider: string) => string): UsageRollupLines {
  const partial = usage.partialMembers ?? 0;
  const incomplete = partial > 0 || usage.unmeasuredMembers > 0 || usage.unavailable === true;
  const measured = usage.total.messages > 0 || !incomplete;
  const notes = [
    usage.unavailable && measured ? "Usage is unavailable for some members." : "",
    partial ? `${plural(partial, "member")} partially measured.` : "",
    usage.unmeasuredMembers ? `${plural(usage.unmeasuredMembers, "member")} unmeasured. Only OpenCode team members report usage, and their totals exclude unmeasured members.` : "",
  ];
  const providers = Object.entries(usage.byProvider)
    .flatMap(([name, totals]) => totals ? [{ key: `provider/${name}`, label: providerLabel(name), figure: usageFigure(totals, incomplete) }] : []);
  const profiles = Object.entries(usage.byProfile)
    .map(([name, totals]) => ({ key: `profile/${name}`, label: `Profile ${name}`, figure: usageFigure(totals, incomplete) }));
  return {
    figure: measured ? usageFigure(usage.total, incomplete) : null,
    missing: usage.unavailable ? "Usage unavailable" : "Unmeasured",
    unmeasured: notes.filter(Boolean).join(" ") || null,
    rows: [...providers, ...profiles],
  };
}

export function readUsageRollup(value: unknown): UsageRollupView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<UsageRollupView>;
  const totalsOk = (totals: unknown): totals is UsageTotalsView => Boolean(totals) && typeof totals === "object"
    && typeof (totals as UsageTotalsView).cost === "number" && typeof (totals as UsageTotalsView).messages === "number"
    && Boolean((totals as UsageTotalsView).pricing) && typeof (totals as UsageTotalsView).pricing.unknown === "number";
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!totalsOk(candidate.total) || !count(candidate.unmeasuredMembers)) return undefined;
  if (candidate.partialMembers !== undefined && !count(candidate.partialMembers)) return undefined;
  if (candidate.unavailable !== undefined && typeof candidate.unavailable !== "boolean") return undefined;
  const pick = (record: unknown): Record<string, UsageTotalsView> => record && typeof record === "object"
    ? Object.fromEntries(Object.entries(record as Record<string, unknown>).filter((entry): entry is [string, UsageTotalsView] => totalsOk(entry[1])))
    : {};
  return {
    total: candidate.total, byProfile: pick(candidate.byProfile), byProvider: pick(candidate.byProvider),
    unmeasuredMembers: candidate.unmeasuredMembers, partialMembers: candidate.partialMembers ?? 0, unavailable: candidate.unavailable === true,
  };
}
