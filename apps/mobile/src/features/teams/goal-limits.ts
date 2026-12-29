import type { GoalCreationRequest } from "../../store/requests";
import type { FuseView } from "../halt/FuseBanner";
import { formatMoney } from "../halt/model";

type Range = { label: string; min: number; max: number };
export const LIMITS = [
  { key: "maxRuns", label: "Maximum cycles", min: 1, max: 10, initial: 3 },
  { key: "maxMinutes", label: "Time limit (minutes)", min: 5, max: 1440, initial: 60 },
  { key: "extendMinutes", label: "Extension when agents are active (minutes)", min: 0, max: 240, initial: 0 },
  { key: "maxTotalMinutes", label: "Total time ceiling (minutes)", min: 5, max: 1440, initial: 60 },
  { key: "maxMembers", label: "Maximum agent members", min: 4, max: 200, initial: 24 },
] as const;
export const CADENCE = { label: "Minutes between cycle starts", min: 30, max: 10080, initial: 1440 };
export const CYCLE_MEMBERS = 60;
export const cycleMembers = (maxMembers: number | string) => Number(maxMembers) > CYCLE_MEMBERS ? CYCLE_MEMBERS : maxMembers;
export const READERS_NOTE = "Readers are read-only agents with a separate allowance. They are not counted here, and their usage still counts as spending.";
export type LimitKey = (typeof LIMITS)[number]["key"];

export const limitNumber = (value: string) => /^\d+$/.test(value) ? Number(value) : NaN;

export function raiseCeiling(previous: Record<LimitKey, string>, key: LimitKey, value: string): Record<LimitKey, string> {
  const next = { ...previous, [key]: value };
  if (key !== "maxMinutes" || !value) return next;
  return limitNumber(value) > limitNumber(previous.maxTotalMinutes || "0") ? { ...next, maxTotalMinutes: value } : next;
}

export const inRange = (value: number, { min, max }: Range) => Number.isInteger(value) && value >= min && value <= max;

export function runFields(limits: Record<LimitKey, string>, cadence: string | undefined):
  { error: string } | { error?: undefined; value: Pick<GoalCreationRequest, LimitKey | "standing"> } {
  const { maxRuns, ...values } = Object.fromEntries(LIMITS.map(limit => [limit.key, limitNumber(limits[limit.key])])) as Record<LimitKey, number>;
  const cadenceMinutes = limitNumber(cadence ?? "");
  const ranges: [number, Range][] = LIMITS.map(limit => limit.key === "maxRuns"
    ? cadence === undefined ? [maxRuns, limit] : [cadenceMinutes, CADENCE]
    : [values[limit.key], limit]);
  const outside = ranges.find(([value, range]) => !inRange(value, range))?.[1];
  if (outside) return { error: `${outside.label} must be a whole number from ${outside.min} to ${outside.max}.` };
  if (values.maxTotalMinutes < values.maxMinutes) return { error: "The total time ceiling cannot be shorter than the time limit." };
  return { value: cadence === undefined ? { maxRuns, ...values } : { standing: { shape: "objective", cadenceMinutes }, ...values } };
}

export function spendLimitLines(view: FuseView, projectId: string | undefined): string[] | undefined {
  const workspace = view.projects.find(project => project.projectId === projectId);
  if (!workspace) return undefined;
  const scopes = [["This workspace", workspace], ["The whole host", view.host]] as const;
  return scopes.flatMap(([name, scope]) => (["day", "week"] as const).flatMap(window => {
    const { tokensLimit, listUsdLimit, spentUsdLimit } = scope[window] ?? {};
    const limits = [
      tokensLimit === undefined ? "" : `${tokensLimit.toLocaleString("en-US")} tokens`,
      listUsdLimit === undefined ? "" : `$${formatMoney(listUsdLimit)} at list price`,
      spentUsdLimit === undefined ? "" : `$${formatMoney(spentUsdLimit)} metered`,
    ].filter(Boolean);
    return limits.length ? [`${name}: ${limits.join(" or ")} per ${window}`] : [];
  }));
}
