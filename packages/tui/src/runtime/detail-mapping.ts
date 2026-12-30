import type { SessionSummary } from "../state/types.js";
import type {
  MeasuredSpend, SessionDetailData, SystemFuseHaltData, SystemFuseScopeView, SystemHaltScopeView, SystemPermissionLogEntryView,
  SystemPermissionsData, SystemUsageData,
} from "../views/inspector-helpers.js";
import { asNumber, asRecord, asRows, asString } from "./runner-helpers.js";

export function mapUsage(raw: unknown): SystemUsageData {
  const usage = asRecord(raw), month = asRecord(usage?.month);
  return { ...month, monthSpent: month?.spent, previousSpent: month?.previous, accounts: usage?.accounts } as SystemUsageData;
}

export function mapProjectUsage(raw: unknown): SystemUsageData {
  const projects = asRows(asRecord(raw)?.projects).map(project => ({ ...asRecord(project.month) as MeasuredSpend, name: String(project.name ?? project.id) }));
  return { projects: projects.filter(row => row.usd || row.unpriced || row.unmeasured || row.partial).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0)) };
}

function mapFuseScope(raw: Record<string, unknown>, name: string): SystemFuseScopeView {
  const trip = asRecord(raw.trip), hour = asRecord(raw.hour);
  return {
    ...raw as Pick<SystemFuseScopeView, "state" | "day" | "week">,
    name,
    hourLaunches: asNumber(hour?.launches) ?? 0,
    hourLimit: asNumber(hour?.limit) ?? 0,
    tripCause: trip ? [asString(trip.window), asString(trip.cause)].filter(Boolean).join(" ") : undefined,
    ownerClose: trip?.ownerClose === true,
  };
}

export function mapFuse(raw: unknown): SystemFuseHaltData {
  const fuse = asRecord(raw), host = asRecord(fuse?.host);
  if (!host) throw new Error("The host returned no spend fuse.");
  if (fuse?.authoritative === false) return { fuseReadable: false, fuseWriteFailedAt: asString(fuse.writeFailedAt) };
  const projects = asRows(fuse?.projects).map(project => mapFuseScope(project, String(project.projectId)));
  const busy = projects.filter(project => project.state === "open" || project.hourLaunches > 0);
  return {
    fuseScopes: [mapFuseScope(host, "host"), ...busy],
    quietFuseProjects: projects.length - busy.length,
    fuseWriteFailedAt: asString(fuse?.writeFailedAt),
  };
}

export function mapHalt(raw: unknown): SystemFuseHaltData {
  const halt = asRecord(raw), host = asRecord(halt?.host);
  if (typeof halt?.readable !== "boolean") throw new Error("The host returned no halt record.");
  const scope = (row: Record<string, unknown>, name: string): SystemHaltScopeView => ({ ...row, scope: name, halted: true });
  return {
    haltReadable: halt.readable,
    haltScopes: [...(host ? [scope(host, "Host")] : []), ...asRows(halt.projects).map(project => scope(project, String(project.projectId)))],
  };
}

export function mapPermissionStatus(raw: unknown): SystemPermissionsData {
  const status = asRecord(raw), readiness = asRecord(status?.readiness), rates = asRecord(status?.rates), headless = asRecord(status?.headless);
  if (typeof readiness?.ready !== "boolean") throw new Error("The host returned no permission status.");
  const live = asRows(headless?.sessions);
  return {
    agent: asString(status?.agent),
    policyVersion: asNumber(status?.policyVersion),
    ready: readiness.ready,
    readinessReasons: Array.isArray(readiness.reasons) ? readiness.reasons.map(String) : [],
    delegatedWorkspaces: asRows(status?.workspaces).map(({ name, state }) => ({
      name: `${name}${state === "partly-delegated" ? " (partly)" : ""}`, delegated: state === "delegated" || state === "partly-delegated",
    })),
    ...(headless ? { headlessActive: live.filter(session => session.state === "served").length, headlessTotal: live.length } : {}),
    lastHourDecisions: asNumber(asRecord(rates?.lastHour)?.decisions),
    lastDayDecisions: asNumber(asRecord(rates?.lastDay)?.decisions),
    rateFlagCount: asRows(status?.rateFlags).length,
  };
}

export function mapPermissionLog(raw: unknown): SystemPermissionsData {
  return {
    log: asRows(asRecord(raw)?.entries).map(entry => ({
      ...entry as SystemPermissionLogEntryView,
      ...asRecord(entry.action) as { tool: string; summary: string },
      workspace: String(entry.workspaceName ?? entry.workspaceId),
      project: asString(entry.projectName) ?? asString(entry.projectId),
      markedWrong: asRows(entry.marks).some(mark => mark.label === "wrong"),
    })),
  };
}

export function mapSession(raw: unknown): SessionSummary {
  const session = asRecord(raw), control = asRecord(session?.control);
  if (!asString(session?.id)) throw new Error("The host returned no session details.");
  return { ...raw as SessionSummary, controlHolder: session?.control === null ? null : asString(control?.label) ?? asString(control?.id) };
}

export function mapFiles(raw: unknown): Pick<SessionDetailData, "files" | "fileTotal"> | null {
  const listing = asRecord(raw);
  return Array.isArray(listing?.entries) ? { files: listing.entries, fileTotal: asNumber(listing.total) } : null;
}
