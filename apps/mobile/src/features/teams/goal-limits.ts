export const LIMITS = [
  { key: "maxRuns", label: "Maximum cycles", min: 1, max: 10, initial: 3 },
  { key: "maxMinutes", label: "Time limit (minutes)", min: 5, max: 1440, initial: 60 },
  { key: "extendMinutes", label: "Extension when agents are active (minutes)", min: 0, max: 240, initial: 0 },
  { key: "maxTotalMinutes", label: "Total time ceiling (minutes)", min: 5, max: 1440, initial: 60 },
  { key: "maxMembers", label: "Maximum agent members", min: 4, max: 200, initial: 24 },
] as const;
export type LimitKey = (typeof LIMITS)[number]["key"];

export const limitNumber = (value: string) => /^\d+$/.test(value) ? Number(value) : NaN;

export function raiseCeiling(previous: Record<LimitKey, string>, key: LimitKey, value: string): Record<LimitKey, string> {
  const next = { ...previous, [key]: value };
  if (key !== "maxMinutes" || !value) return next;
  return limitNumber(value) > limitNumber(previous.maxTotalMinutes || "0") ? { ...next, maxTotalMinutes: value } : next;
}
