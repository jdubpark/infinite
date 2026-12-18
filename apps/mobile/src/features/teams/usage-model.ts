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
};

export type UsageFigure = { text: string; atLeast: boolean; unpriced: boolean; provenance: string };
export type UsageBreakdownRow = { key: string; label: string; figure: UsageFigure };
export type UsageRollupLines = { figure: UsageFigure | null; unmeasured: string | null; rows: UsageBreakdownRow[] };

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

export function usageFigure(totals: UsageTotalsView): UsageFigure {
  const provenance = usageProvenance(totals);
  if (totals.messages > 0 && totals.pricing.unknown >= totals.messages) return { text: "No price available", atLeast: false, unpriced: true, provenance };
  return { text: usd(totals.cost), atLeast: totals.pricing.unknown > 0, unpriced: false, provenance };
}

export function usageRollupLines(usage: UsageRollupView, providerLabel: (provider: string) => string): UsageRollupLines {
  const measured = usage.total.messages > 0 || usage.unmeasuredMembers === 0;
  const providers = Object.entries(usage.byProvider)
    .flatMap(([name, totals]) => totals ? [{ key: `provider/${name}`, label: providerLabel(name), figure: usageFigure(totals) }] : []);
  const profiles = Object.entries(usage.byProfile)
    .map(([name, totals]) => ({ key: `profile/${name}`, label: `Profile ${name}`, figure: usageFigure(totals) }));
  return {
    figure: measured ? usageFigure(usage.total) : null,
    unmeasured: usage.unmeasuredMembers > 0
      ? `${plural(usage.unmeasuredMembers, "member")} unmeasured. Only OpenCode team members report usage, so these totals leave them out.`
      : null,
    rows: [...providers, ...profiles],
  };
}

export function readUsageRollup(value: unknown): UsageRollupView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Partial<UsageRollupView>;
  const totalsOk = (totals: unknown): totals is UsageTotalsView => Boolean(totals) && typeof totals === "object"
    && typeof (totals as UsageTotalsView).cost === "number" && typeof (totals as UsageTotalsView).messages === "number"
    && Boolean((totals as UsageTotalsView).pricing) && typeof (totals as UsageTotalsView).pricing.unknown === "number";
  if (!totalsOk(candidate.total) || typeof candidate.unmeasuredMembers !== "number") return undefined;
  const pick = (record: unknown): Record<string, UsageTotalsView> => record && typeof record === "object"
    ? Object.fromEntries(Object.entries(record as Record<string, unknown>).filter((entry): entry is [string, UsageTotalsView] => totalsOk(entry[1])))
    : {};
  return { total: candidate.total, byProfile: pick(candidate.byProfile), byProvider: pick(candidate.byProvider), unmeasuredMembers: candidate.unmeasuredMembers };
}
