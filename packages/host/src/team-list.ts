import type { LinearIssueView } from "./linear-types.js";
import type { TeamModelProfile, TeamView } from "./team-types.js";
import { MAX_WAIT_REASON_SUMMARY, orderTeamWaitReasons } from "./team-wait-reasons.js";
import type { UsageTotals } from "./usage.js";

type ViewMember = TeamView["members"][number];
type ViewTask = TeamView["tasks"][number];
type ViewPermissionDecision = NonNullable<TeamView["permissionDecisions"]>[number];

type ViewVersion = {
  snapshot: TeamView | TeamListItem;
  version: number;
  keys: string[];
  getters: Map<string, () => unknown>;
};

const viewVersions = new WeakMap<object, ViewVersion>();
const compactViews = new WeakMap<TeamView, TeamListItem>();

function untouched(view: object): ViewVersion | undefined {
  const entry = viewVersions.get(view);
  if (!entry) return undefined;
  const keys = Object.keys(view);
  if (keys.length !== entry.keys.length) return undefined;
  const unchanged = entry.keys.every((key, index) => {
    if (key !== keys[index]) return false;
    const property = Object.getOwnPropertyDescriptor(view, key);
    if (!property) return false;
    if ("value" in property) return Object.is(property.value, Reflect.get(entry.snapshot, key));
    const get = entry.getters.get(key);
    return get !== undefined && property.get === get;
  });
  return unchanged ? entry : undefined;
}

export function teamSnapshotVersion(topic: string, data: unknown): string | undefined {
  if (topic !== "teams" || !data || typeof data !== "object" || !("teams" in data) || !Array.isArray(data.teams)) return;
  const versions: number[] = [];
  for (const view of data.teams) {
    const entry = untouched(view);
    if (!entry) return;
    versions.push(entry.version);
  }
  return versions.join(",");
}

export function copyTeamView<T extends TeamView | TeamListItem>(snapshot: T, version: number): T {
  const view = { ...snapshot };
  const keys = Object.keys(view) as (keyof T & string)[];
  const getters = new Map<string, () => unknown>();
  for (const key of keys) {
    const value = snapshot[key];
    if (value === null || typeof value !== "object") continue;
    const detach = (next: unknown) => {
      viewVersions.delete(view);
      Object.defineProperty(view, key, { value: next, writable: true, enumerable: true, configurable: true });
    };
    let materialized: object | undefined;
    const get = () => {
      viewVersions.delete(view);
      materialized ??= structuredClone(value);
      const property = Object.getOwnPropertyDescriptor(view, key);
      if (property?.configurable && property.get === get) detach(materialized);
      return materialized;
    };
    getters.set(key, get);
    Object.defineProperty(view, key, { get, set: detach, enumerable: true, configurable: true });
  }
  viewVersions.set(view, { snapshot, version, keys, getters });
  return view;
}

export const LIST_CHANGED_PATHS = 20;
export const LIST_WAIT_REASONS = 16;

export type TeamListMember = Pick<ViewMember, "memberId" | "sessionId" | "role" | "revision" | "title" | "status" | "taskId" | "provider"
  | "startedAt" | "reportedAt" | "lastActivityAt" | "spinnerOnlySince" | "pendingLimit" | "stalledAt" | "stoppedReason"> & {
  modelProfile?: Pick<TeamModelProfile, "label" | "provider" | "tier">;
  usage?: Pick<UsageTotals, "cost" | "messages" | "pricing">;
};
export type TeamListTask = Pick<ViewTask, "id" | "title" | "status" | "paths" | "dependsOn" | "memberId" | "changedPaths" | "ownerRating">;

export type TeamListItem = Pick<TeamView, "id" | "projectId" | "provider" | "title" | "status" | "revision" | "parallelism" | "createdAt" | "updatedAt" | "lastActivityAt"
  | "workspace" | "branch" | "baseCommit" | "headCommit" | "reason" | "missionId" | "permissionsRevokedAt" | "decisions" | "workers" | "waitReasons" | "resumable" | "continuable" | "held"> & {
  members: TeamListMember[];
  tasks: TeamListTask[];
  checks: Pick<TeamView["checks"][number], "command" | "phase" | "status" | "revision">[];
  events: TeamView["events"];
  lineup?: Pick<NonNullable<TeamView["lineup"]>, "coordinator">;
  goal?: Pick<NonNullable<TeamView["goal"]>, "id" | "revision" | "cycle">;
  linear?: Omit<NonNullable<TeamView["linear"]>, "issue"> & { issue?: Pick<LinearIssueView, "identifier" | "url" | "title" | "state"> };
  review?: Pick<NonNullable<TeamView["review"]>, "verdict" | "revision">;
  discovery?: Pick<NonNullable<TeamView["discovery"]>, "revision">;
  deliveryReceipt?: Omit<NonNullable<TeamView["deliveryReceipt"]>, "summary">;
  pullRequest?: Omit<NonNullable<TeamView["pullRequest"]>, "summary">;
  permissions?: Pick<NonNullable<TeamView["permissions"]>, "mode" | "maxDecisions">;
  permissionDecisions?: Pick<ViewPermissionDecision, "targetSessionId" | "promptId" | "status">[];
  usage: Pick<TeamView["usage"], "total" | "unmeasuredMembers">;
};

function memberRow(member: ViewMember): TeamListMember {
  const { memberId, sessionId, role, revision, title, status, taskId, provider, startedAt, reportedAt, lastActivityAt, spinnerOnlySince, pendingLimit, stalledAt, stoppedReason, modelProfile, usage } = member;
  return {
    memberId, sessionId, role, revision, title, status, taskId, provider, startedAt, reportedAt, lastActivityAt, spinnerOnlySince, pendingLimit, stalledAt, stoppedReason,
    modelProfile: modelProfile && { label: modelProfile.label, provider: modelProfile.provider, tier: modelProfile.tier },
    usage: usage && { cost: usage.cost, messages: usage.messages, pricing: usage.pricing },
  };
}

function taskRow(task: ViewTask): TeamListTask {
  const { id, title, status, paths, dependsOn, memberId, changedPaths, ownerRating } = task;
  return {
    id, title, status, paths, dependsOn, memberId, ownerRating,
    changedPaths: changedPaths && changedPaths.paths.length > LIST_CHANGED_PATHS ? { paths: changedPaths.paths.slice(0, LIST_CHANGED_PATHS), truncated: true } : changedPaths,
  };
}

function listWaitReasons(waitReasons: TeamView["waitReasons"]): TeamView["waitReasons"] {
  if (!waitReasons || waitReasons.length === 0) return waitReasons;
  const ordered = orderTeamWaitReasons(waitReasons).map(reason => {
    const collapsed = reason.summary.replace(/\s+/g, " ").trim();
    if (collapsed.length <= MAX_WAIT_REASON_SUMMARY) {
      return collapsed === reason.summary ? reason : { ...reason, summary: collapsed };
    }
    return { ...reason, summary: `${collapsed.slice(0, MAX_WAIT_REASON_SUMMARY - 3)}...` };
  });
  return ordered.length > LIST_WAIT_REASONS ? ordered.slice(0, LIST_WAIT_REASONS) : ordered;
}

export function teamListItem(view: Pick<TeamView, keyof TeamListItem>): TeamListItem {
  const cached = untouched(view);
  if (!cached || !("objective" in cached.snapshot)) return projectItem(view);
  let row = compactViews.get(cached.snapshot);
  if (!row) {
    row = projectItem(cached.snapshot);
    compactViews.set(cached.snapshot, row);
  }
  return copyTeamView(row, -cached.version);
}

function projectItem(view: Pick<TeamView, keyof TeamListItem>): TeamListItem {
  const { id, projectId, provider, title, status, revision, parallelism, createdAt, updatedAt, lastActivityAt, workspace, branch, baseCommit, headCommit, reason,
    missionId, permissionsRevokedAt, decisions, workers, waitReasons, resumable, continuable, lineup, goal, linear, review, discovery, deliveryReceipt, pullRequest,
    permissions, permissionDecisions, usage } = view;
  return {
    id, projectId, provider, title, status, revision, parallelism, createdAt, updatedAt, lastActivityAt, workspace, branch, baseCommit, headCommit, reason,
    missionId, permissionsRevokedAt, decisions, workers, waitReasons: listWaitReasons(waitReasons), resumable, continuable,
    held: view.held,
    members: view.members.map(memberRow),
    tasks: view.tasks.map(taskRow),
    checks: view.checks.map(check => ({ command: check.command, phase: check.phase, status: check.status, revision: check.revision })),
    events: view.events.slice(-1),
    lineup: lineup && { coordinator: lineup.coordinator },
    goal: goal && { id: goal.id, revision: goal.revision, cycle: goal.cycle },
    linear: linear && { status: linear.status, reason: linear.reason, checkedAt: linear.checkedAt, retryAt: linear.retryAt,
      issue: linear.issue && { identifier: linear.issue.identifier, url: linear.issue.url, title: linear.issue.title, state: linear.issue.state } },
    review: review && { verdict: review.verdict, revision: review.revision },
    discovery: discovery && { revision: discovery.revision },
    deliveryReceipt: deliveryReceipt && { revision: deliveryReceipt.revision, headCommit: deliveryReceipt.headCommit, pullRequestUrl: deliveryReceipt.pullRequestUrl,
      mergeCommit: deliveryReceipt.mergeCommit, reportedAt: deliveryReceipt.reportedAt },
    pullRequest: pullRequest && { revision: pullRequest.revision, headCommit: pullRequest.headCommit, pullRequestUrl: pullRequest.pullRequestUrl, reportedAt: pullRequest.reportedAt },
    permissions: permissions && { mode: permissions.mode, maxDecisions: permissions.maxDecisions },
    permissionDecisions: permissionDecisions?.map(decision => ({ targetSessionId: decision.targetSessionId, promptId: decision.promptId, status: decision.status })),
    usage: { total: usage.total, unmeasuredMembers: usage.unmeasuredMembers },
  };
}
