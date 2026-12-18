import type { LinearTracking } from "./model";

export const LINEAR_STATUS_LABELS: Record<LinearTracking["status"], string> = {
  pending: "Tracking pending", synced: "Issue checked", blocked: "Tracking blocked", error: "Tracking unavailable",
};

export function linearIssueDescription(tracking?: LinearTracking): string | undefined {
  const value: unknown = (tracking?.issue as { description?: unknown } | undefined)?.description;
  if (typeof value !== "string") return undefined;
  const text = [...value.replace(/\r\n?/g, "\n")].filter(char => {
    const code = char.charCodeAt(0);
    return code === 9 || code === 10 || (code >= 32 && code !== 127);
  }).join("").trim();
  return text ? text : undefined;
}

export function linearIssueLink(tracking?: LinearTracking): string | undefined {
  const url = tracking?.issue?.url;
  if (typeof url !== "string" || !/^https:\/\//.test(url)) return undefined;
  const authority = url.slice("https://".length).split(/[/?#]/, 1)[0] ?? "";
  return authority && !authority.includes("@") ? url : undefined;
}

export function linearCheckedLine(tracking: LinearTracking, stale: boolean, ago: (at: string) => string): string {
  const checked = tracking.checkedAt && Number.isFinite(Date.parse(tracking.checkedAt)) ? tracking.checkedAt : undefined;
  return `${checked ? `Last checked ${ago(checked)}` : "No check recorded"}${stale ? " · showing cached host data" : ""}`;
}
