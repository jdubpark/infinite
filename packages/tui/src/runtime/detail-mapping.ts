import type { SessionSummary } from "../state/types.js";
import type { GoalViewData } from "../views/goal.js";
import type {
  MeasuredSpend, RepositoryBriefData, SessionDetailData, SystemFuseHaltData, SystemFuseScopeView, SystemHaltScopeView, SystemPermissionLogEntryView,
  SystemPermissionsData, SystemUnderstandingData, SystemUsageData,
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

export function mapGoal(raw: unknown): GoalViewData {
  const goal = asRecord(raw);
  if (!asString(goal?.status) || !Array.isArray(goal?.cycles)) throw new Error("The host returned no goal.");
  return { record: raw as GoalViewData["record"] };
}

export function mapGoalMetrics(raw: unknown): GoalViewData {
  if (!Array.isArray(asRecord(raw)?.series)) throw new Error("The host returned no metric values.");
  return { metrics: raw as GoalViewData["metrics"] };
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

export function mapBrief(raw: unknown): RepositoryBriefData {
  const status = asRecord(raw), summary = asRecord(status?.summary), repository = asRecord(summary?.repository), brief = asRecord(repository?.brief);
  return {
    ...brief as RepositoryBriefData,
    state: status?.state as RepositoryBriefData["state"],
    error: asString(status?.error),
    summary: (asString(brief?.summary) || asString(summary?.text))?.trim(),
    generatedAt: asString(repository?.generatedAt) ?? asString(summary?.at),
    sessionSummary: Boolean(summary) && !brief && summary?.engine !== "jevcode",
  };
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const newest = (rows: Record<string, unknown>[]) => rows.sort((left, right) => String(right.generatedAt).localeCompare(String(left.generatedAt)))[0];

export function mapRepositoryBrief(raw: unknown) {
  const brief = asRecord(raw);
  return {
    omitted: false, head: asString(brief?.head), generatedAt: asString(brief?.generatedAt), summary: asString(asRecord(brief?.brief)?.summary),
    stale: brief?.state === "stale", fromSession: asString(brief?.sessionId) !== undefined, coverage: strings(brief?.coverage),
  };
}

export function mapUnderstanding(raw: unknown): SystemUnderstandingData {
  const value = asRecord(raw), workspace = asRecord(value?.workspace), knowledge = asRecord(value?.knowledge), briefs = asRows(knowledge?.briefs);
  if (!workspace) throw new Error("The host returned no Understanding for this project.");
  const incomplete = strings(knowledge?.coverage).some(line => line.startsWith("Briefs:"));
  return {
    workspaceName: asString(workspace.name),
    revision: asNumber(workspace.revision),
    observedAt: asString(value?.observedAt),
    coverage: [...strings(value?.coverage), ...strings(knowledge?.coverage)],
    repositories: asRows(value?.repositories).map(repository => {
      const maintained = newest(briefs.filter(brief => brief.repositoryId === repository.id));
      return {
        ...mapRepositoryBrief(maintained ?? newest(asRows(repository.current))),
        id: String(repository.id), name: asString(repository.name) ?? String(repository.id), state: asString(repository.state) ?? "unknown",
        notes: [...strings(repository.warnings), ...strings(repository.coverage)], omitted: incomplete && !maintained,
      };
    }),
    ...(knowledge ? { components: asRows(knowledge.components).map(component => ({
      name: String(component.name), description: asString(component.description), pinned: component.pinned === true, retired: component.retired === true,
    })) } : {}),
  };
}

export function mapBehaviors(raw: unknown): SystemUnderstandingData {
  const list = asRecord(raw);
  if (!Array.isArray(list?.behaviors)) throw new Error("The host returned no behavior checks.");
  return {
    behaviors: asRows(list.behaviors).map(behavior => ({ title: asString(asRecord(behavior.definition)?.title) ?? String(behavior.id), status: asString(behavior.status) ?? "unknown" })),
    behaviorCoverage: strings(list.coverage),
  };
}
