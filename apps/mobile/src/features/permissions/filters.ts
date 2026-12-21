import type { DecisionEntry, RateFlag, Verdict } from "./model";

export type Since = "" | "1h" | "24h" | "7d";
export type LogFilters = { rejected: boolean; raised: boolean; workspace: string; since: Since };
export const NO_FILTERS: LogFilters = { rejected: false, raised: false, workspace: "", since: "" };
export type Rates = { decisions: number; byVerdict: Record<Verdict, number>; replays: number; medianDecisionMs: number | null };
export type Workspace = { workspaceId: string; name: string };
export type ProjectCoverage = { projectId: string; name: string; state: "covered" | "opt-out" | "not-covered" };
export type WorkspaceCoverage = Workspace & {
  state?: "delegated" | "partly-delegated" | "not-delegated";
  projects?: ProjectCoverage[];
};
export type PermissionStatus = {
  agent: string;
  workspaces: WorkspaceCoverage[];
  savedProjectGrants?: number;
  rates: { lastHour: Rates; lastDay: Rates } | null;
  rateFlags: RateFlag[] | null;
  readiness?: { ready: boolean; reasons: string[] };
  replay?: {
    pilot?: { cases: number };
    latest: { cases: number; finishedAt: string; pilot?: object; aborted?: string } | null;
    running: { done: number; total: number } | null;
  };
};
export type StatusLoad = { kind: "status"; status: PermissionStatus } | { kind: "refused"; message: string };

const spans: Record<Exclude<Since, "">, number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000 };
export const SINCE_LABELS: Record<Since, string> = { "": "Any time", "1h": "Last hour", "24h": "Last 24 hours", "7d": "Last 7 days" };
export const SINCE_OPTIONS = Object.keys(SINCE_LABELS) as Since[];

export function logPath(filters: LogFilters, before?: string, now = Date.now()) {
  const params: string[] = [];
  if (filters.rejected) params.push("rejected=1");
  if (filters.raised) params.push("raised=1");
  if (filters.workspace) params.push(`workspace=${encodeURIComponent(filters.workspace)}`);
  if (filters.since) params.push(`since=${encodeURIComponent(new Date(now - spans[filters.since]).toISOString())}`);
  if (before) params.push(`before=${encodeURIComponent(before)}`);
  return `/permissions/log${params.length ? `?${params.join("&")}` : ""}`;
}

export function decisionRows<T extends Pick<DecisionEntry, "id" | "at">>(latest: T[], older: T[], since: Since, requestedAt: number): T[] {
  const cutoff = since ? requestedAt - spans[since] : null;
  const seen = new Set(latest.map(entry => entry.id));
  const rows = [...latest];
  for (const entry of older) {
    if (seen.has(entry.id) || (cutoff !== null && Date.parse(entry.at) < cutoff)) continue;
    rows.push(entry);
    seen.add(entry.id);
  }
  return rows;
}

export const filtered = (filters: LogFilters) => filters.rejected || filters.raised || Boolean(filters.workspace) || Boolean(filters.since);
export const toggleFilter = (filters: LogFilters, key: "rejected" | "raised"): LogFilters => ({ ...filters, [key]: !filters[key] });
export const allVerdicts = (filters: LogFilters): LogFilters => ({ ...filters, rejected: false, raised: false });

export function workspaceChoices(status: Workspace[] | undefined, seen: Workspace[], selected: string): Workspace[] {
  const names = new Map<string, string>();
  for (const workspace of status ?? []) names.set(workspace.workspaceId, workspace.name);
  for (const workspace of seen) if (!names.has(workspace.workspaceId)) names.set(workspace.workspaceId, workspace.name);
  if (selected && !names.has(selected)) names.set(selected, selected);
  return [...names].map(([workspaceId, name]) => ({ workspaceId, name })).sort((a, b) => a.name.localeCompare(b.name));
}

export function learnWorkspaces(known: Workspace[], entries: Pick<DecisionEntry, "workspaceId" | "workspaceName">[]): Workspace[] {
  const ids = new Set(known.map(workspace => workspace.workspaceId));
  const fresh: Workspace[] = [];
  for (const entry of entries) {
    if (ids.has(entry.workspaceId)) continue;
    ids.add(entry.workspaceId);
    fresh.push({ workspaceId: entry.workspaceId, name: entry.workspaceName ?? entry.workspaceId });
  }
  return fresh.length ? [...known, ...fresh] : known;
}

export const STATUS_UNAVAILABLE = "Decision rates are not available on this host yet.";
export function refusedStatus(failure: unknown): StatusLoad | null {
  const value = (typeof failure === "object" && failure !== null ? failure : {}) as { status?: unknown };
  if (value.status === 403 || value.status === 404) return { kind: "refused", message: STATUS_UNAVAILABLE };
  if (value.status === 503) return { kind: "refused", message: "Permission delegation is unavailable on this host." };
  return null;
}

export function rateBreakdown(rates: Rates) {
  return `${rates.byVerdict.allow} allowed · ${rates.byVerdict.reject} rejected · ${rates.byVerdict.owner} sent to you${rates.replays ? ` · ${rates.replays} replayed` : ""}`;
}
export const FLAG_RULE = "A flag means a session had more than 20 decisions in the last hour and more than three times the workspace median per session per hour over the previous seven days. A flag does not stop work.";

export type FlagSnapshot = { sequence: number; flags: RateFlag[] | null };

export function decisionFlags(previous: FlagSnapshot | null, sequence: number, flags: RateFlag[] | null | undefined): FlagSnapshot | null {
  if (flags === undefined || (previous && previous.sequence >= sequence)) return previous;
  return { sequence, flags };
}

export function aboveUsualRate(flags: RateFlag[] | null | undefined, entry: Pick<DecisionEntry, "workspaceId" | "sessionId">) {
  return flags?.some(flag => flag.workspaceId === entry.workspaceId && flag.sessionId === entry.sessionId) ?? false;
}

export function flagSummary(flags: RateFlag[] | null | undefined) {
  if (flags === undefined) return "";
  if (flags === null) return "The rate check is unavailable.";
  return flags.length ? "" : "No session is above its workspace's usual rate.";
}
