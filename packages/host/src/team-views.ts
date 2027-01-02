import { accountSettingPrompt, type Prompt } from "@infinite/attention";
import type { LinearService } from "./linear.js";
import type { PromptAssignment } from "./notifier.js";
import type { ProviderLimits } from "./provider-limits.js";
import { teamLastActivityAt } from "./team-activity.js";
import { failedSetupSettled, stopFenceLifted } from "./team-command-fence.js";
import { repairLimitReason } from "./team-consumer.js";
import { missingRunExecutionIdentity } from "./team-creator.js";
import { activeMember, boundedRecoveryText, coordinatorPermissionPrompt, livePermissionRecoveryStatuses, nextDeliveryReason, permissionRequestCount, type TeamKernel } from "./team-kernel.js";
import { holdsWorkerSlot } from "./team-launcher.js";
import { leftoverView } from "./team-leftover.js";
import { validVerificationRecovery } from "./team-lifecycle.js";
import { copyTeamView, teamListItem, type TeamListItem } from "./team-list.js";
import { heldWaiting } from "./team-mutations.js";
import { selectPermissionRecoveryHistory } from "./team-permissions.js";
import { relayCoordinatorReason } from "./team-permission-agent.js";
import { capacityCeiling } from "./team-planning.js";
import type { TeamPublisher } from "./team-publisher.js";
import { missingAgentReportReason, verificationRecoveryReason } from "./team-restore.js";
import { taskLimitations } from "./team-task-limitations.js";
import { buildTeamPendingOperation, type TeamPermissionRecoveryView, type TeamRun, type TeamView } from "./team-types.js";
import { teamUsage } from "./team-usage.js";
import { describeTeamWaitReasons } from "./team-wait-reasons.js";
import { TeamError, teamCommand, teamGitArgs } from "./team-workspace.js";
import { blockedTeamCanResume, type Stored } from "./teams.js";
import { combineCoverage, type UsageService } from "./usage-service.js";

const promptTooLargeReason = "The accumulated team requirements exceed the prompt limit. Start a new team with consolidated requirements.";
const recoverableContinueCodes = new Set(["repair-limit", "team-prompt-too-large", "repeated-check-failure", "agent-blocked", "missing-agent-report", "team-setup-failed", "sprite-read-failed"]);
let nextViewVersion = 0;

function blockedTeamCanContinue(run: TeamRun, allowRemovedWorkspace = false): boolean {
  if (run.status !== "blocked" || run.workspaceRemovedAt && !allowRemovedWorkspace || run.goal || run.missionId || run.handoff || run.stopReason || run.deliveryReceipt) return false;
  const code = run.blockCode ?? (run.reason === repairLimitReason ? "repair-limit"
    : run.reason === promptTooLargeReason || run.reason === "The team requirements exceed the prompt limit. Start a new team with consolidated requirements." ? "team-prompt-too-large"
      : run.reason === missingAgentReportReason ? "missing-agent-report" : undefined);
  return code !== undefined && recoverableContinueCodes.has(code);
}

export type ViewsHost = Pick<TeamKernel, "records" | "commands" | "config" | "assertRunPath"> & {
  readonly linear: Pick<LinearService, "updateTeam" | "getTeam"> | undefined;
  readonly usage: UsageService | undefined;
  readonly limits: Pick<ProviderLimits, "active">;
  readonly publisher: Pick<TeamPublisher, "isPublicationPending">;
  saveVersion?(runId: string): number;
  failedChecksReplaced(stored: Stored): boolean;
  currentDate(): Date;
  visible(id: string): Stored;
  agentEligible(stored: Stored): boolean;
  agentServes?(stored: Stored): boolean;
};

type ViewEntry = {
  key: string;
  saved?: number;
  missingIdentity: boolean;
  version: number;
  snapshot: ReturnType<TeamViews["snapshot"]>;
  detail?: TeamView;
  item?: TeamListItem;
};

export class TeamViews {
  private readonly views = new WeakMap<Stored, ViewEntry>();

  constructor(private readonly host: ViewsHost) {}
  canResume(stored: Stored, linearStatus = stored.run.linear?.status, allowRemovedWorkspace = false) {
    const run = stored.run;
    if (run.workspaceRemovedAt && !allowRemovedWorkspace) return false;
    const verificationRecovery = validVerificationRecovery(stored);
    return blockedTeamCanResume({
      status: run.status,
      reason: verificationRecovery ? verificationRecoveryReason : run.reason,
      pending: Boolean(stored.pending) && !verificationRecovery && !stopFenceLifted(stored),
      deliveryAttempt: Boolean(stored.deliveryAttempt),
      deliveryReceipt: Boolean(run.deliveryReceipt),
      prepared: stored.prepared,
      stopReason: run.stopReason,
      linearStatus,
      verificationRecovery: verificationRecovery || this.host.failedChecksReplaced(stored),
    }) && !missingRunExecutionIdentity(this.host.config, run);
  }
  canContinue(stored: Stored, linearStatus = stored.run.linear?.status, allowRemovedWorkspace = false) {
    const run = stored.run;
    if (!blockedTeamCanContinue(run, allowRemovedWorkspace) || !stored.prepared || stored.pending && !failedSetupSettled(stored) || this.host.commands.has(run.id) || stored.halt ||
        stored.deliveryAttempt || run.deliveryReceipt || run.stopReason || run.members.length >= 60 || run.members.some(member =>
          member.status !== "stopped" && !(member.role === "permission-coordinator" && member.status === "waiting")) ||
        (run.permissionDecisions ?? []).some(decision => ["pending", "reviewing", "approved", "answering", "uncertain"].includes(decision.status))) return false;
    if ((run.linearTracking || run.linear) && (!this.host.linear || linearStatus !== "synced")) return false;
    return !missingRunExecutionIdentity(this.host.config, run);
  }
  permissionRecoveryHistory(run: TeamRun): TeamPermissionRecoveryView[] {
    return selectPermissionRecoveryHistory(run, this.host.records.values(), boundedRecoveryText);
  }
  private trackingHold(stored: Stored, tracking: TeamRun["linear"]) {
    const run = stored.run;
    if (!run.linearTracking || !tracking || (tracking.status !== "pending" && tracking.status !== "error") || run.reason && run.reason !== nextDeliveryReason || stored.halt
      || ["paused", "ready-for-review", "merged", "no-change", "blocked", "cancelled"].includes(run.status)) return false;
    return tracking.status === "error" || Boolean(tracking.retryAt) || Date.now() - Date.parse(tracking.checkedAt ?? run.createdAt) > 60000;
  }
  private entry(stored: Stored): ViewEntry {
    const run = stored.run;
    const prior = this.views.get(stored);
    const saved = this.host.saveVersion?.(run.id);
    const missingIdentity = missingRunExecutionIdentity(this.host.config, run);
    const tracking = !prior || prior.saved !== saved || prior.missingIdentity !== missingIdentity
      ? this.host.linear?.updateTeam(run, run.linearTracking === true, this.canResume(stored)) : undefined;
    const linear = this.host.linear?.getTeam(run.id) ?? tracking ?? run.linear;
    const held = this.trackingHold(stored, linear);
    const now = this.host.currentDate();
    const providerLimits = this.host.limits.active(now);
    const publishing = this.host.publisher.isPublicationPending(stored);
    const usage = this.host.usage;
    const key = JSON.stringify([
      saved, run.status, run.revision, run.updatedAt, run.lastActivityAt, run.workspace, run.workspaceRemovedAt,
      run.reason, run.stopReason, run.parallelism, run.headCommit, run.goal?.id ?? Boolean(run.goal), run.missionId,
      run.members.length, run.tasks.length, run.decisions.length,
      stored.pending?.id, stored.pending?.failure, stored.census?.pendingId, Boolean(stored.leftover), stored.halt,
      linear?.status, linear?.checkedAt, linear?.retryAt, linear?.reason, linear?.issue?.updatedAt, held,
      usage?.revision, usage?.available(), providerLimits, this.host.commands.has(run.id), publishing, missingIdentity,
    ]);
    if (saved !== undefined && prior?.key === key) return prior;
    const snapshot = this.snapshot(stored, linear, held, providerLimits, now.getTime(), publishing);
    const entry = { key, saved, missingIdentity, version: ++nextViewVersion, snapshot };
    if (saved !== undefined && !snapshot.usage.unavailable) this.views.set(stored, entry);
    else this.views.delete(stored);
    return entry;
  }
  private viewState(stored: Stored, linear: TeamRun["linear"], held: boolean, providerLimits: TeamView["providerLimits"], now: number) {
    const run = stored.run;
    const trackingReason = linear && held
      ? { reason: `New work waits for Linear tracking: ${linear.reason ?? "Linear has not confirmed current requirements."}` }
      : run.status === "paused" && linear?.status === "blocked" ? { reason: [...new Set([run.reason, linear.reason])].filter(Boolean).join(" ") } : {};
    const resumable = this.canResume(stored, linear?.status);
    const continuable = this.canContinue(stored, linear?.status);
    const withUsage = teamUsage(run.members, run.provider, this.host.usage);
    const ready = run.tasks.filter(task => task.status === "pending" && task.dependsOn.every(id => run.tasks.find(item => item.id === id)?.status === "integrated")).length +
      (run.discovery && run.discovery.revision === run.revision && !run.discovery.completedAt ? run.discovery.tasks.filter(task => task.status === "pending").length : 0);
    const workers = { limit: run.parallelism, max: capacityCeiling(run), running: run.members.filter(member => holdsWorkerSlot(member, run.revision)).length, ready };
    const waitReasons = describeTeamWaitReasons({ ...run, linear, ...trackingReason }, providerLimits, now);
    return { linear, ...trackingReason, lastActivityAt: teamLastActivityAt(run), resumable, continuable, withUsage, providerLimits, workers, waitReasons };
  }
  listItem(stored: Stored): TeamListItem {
    const entry = this.entry(stored);
    entry.item ??= teamListItem(entry.snapshot);
    return copyTeamView(entry.item, -entry.version);
  }
  private snapshot(stored: Stored, linear: TeamRun["linear"], held: boolean, providerLimits: TeamView["providerLimits"], now: number, publishing: boolean) {
    const { members: _members, permissionRecovery, permissionDecisions, replay: _replay, ...run } = stored.run;
    const { withUsage, ...state } = this.viewState(stored, linear, held, providerLimits, now);
    const members = withUsage.members.map(({ prompt: _prompt, contextFeedback: _feedback, nativeSessionId: _nativeSessionId, goalCriteriaPlan: _goalCriteriaPlan,
      continuation: _continuation, turns: _turns, pendingFeedback: _pendingFeedback, ...member }) => member);
    const pending = stored.pending;
    const input = {
      ...run, linear: state.linear, lastActivityAt: state.lastActivityAt,
      ...(state.reason === undefined ? {} : { reason: state.reason }),
      checks: run.checks.map(({ scan: _scan, ...check }) => check),
      resumable: state.resumable,
      continuable: state.continuable,
      ...(run.status === "paused" ? { held: heldWaiting(stored) } : {}),
      ...(permissionDecisions ? { permissionDecisions: permissionDecisions.map(({ prompt: _prompt, coordinatorSessionId: _sessionId, ...decision }) => decision) } : {}),
      ...(permissionRecovery ? { permissionRecovery: { outcomes: permissionRecovery.outcomes.slice(-10).map(({ requestId: _requestId, ...outcome }) => ({
        ...outcome, cause: boundedRecoveryText(outcome.cause), action: boundedRecoveryText(outcome.action),
        decision: boundedRecoveryText(outcome.decision), consequence: boundedRecoveryText(outcome.consequence),
      })) } } : {}),
      ...(publishing ? { publishing: true } : {}),
      ...(pending ? { pendingOperation: buildTeamPendingOperation({ id: pending.id, kind: pending.kind, revision: pending.revision, failure: pending.failure,
        source: pending.search ? undefined : pending.source, census: stored.census?.pendingId === pending.id ? stored.census : undefined }) } : {}),
      ...(stored.leftover ? { leftoverProcesses: leftoverView(stored.leftover) } : {}),
      members, usage: withUsage.rollup, providerLimits: state.providerLimits, workers: state.workers, waitReasons: state.waitReasons,
    } satisfies TeamView;
    return structuredClone(input);
  }
  view(stored: Stored): TeamView {
    const entry = this.entry(stored);
    if (entry.detail) return copyTeamView(entry.detail, entry.version);
    const detached = entry.snapshot;
    const snapshot: TeamView = {
      ...detached,
      tasks: detached.tasks.map(task => {
        const revision = task.revision ?? detached.revision;
        const attempts = detached.members.filter(member => member.taskId === task.id && member.revision === revision);
        const usage = attempts.flatMap(member => member.usage?.messages ? [member.usage] : []);
        const coverage = combineCoverage(attempts.map(member => member.usage ?? { coverage: "none" as const }));
        return { ...task, revision, limitations: taskLimitations(task), ...(usage.length ? { usage: { usd: Math.round(usage.reduce((n, row) => n + row.cost, 0) * 1_000_000) / 1_000_000, unpriced: usage.reduce((n, row) => n + row.pricing.unknown, 0), tokens: usage.reduce((n, row) => n + Object.values(row.tokens).reduce((a, b) => a + b, 0), 0), attempts: attempts.length, profiles: [...new Set(attempts.map(member => member.modelProfile?.id).filter((id): id is string => Boolean(id)))].sort(), coverage: coverage.coverage as "partial" | "complete", ...(coverage.reason ? { coverageReason: coverage.reason } : {}) } } : {}) };
      }),
    };
    entry.detail = snapshot;
    return copyTeamView(snapshot, entry.version);
  }
  decisionQueueCandidates() { return [...this.host.records.values()].flatMap(stored => {
    const run = stored.run, held = heldWaiting(stored), decisions = run.decisions.filter(item => item.revision === run.revision && !item.answer);
    return !run.replay && ((!stored.halt && run.status !== "paused") || held) && decisions.length
      ? [{ id: run.id, title: run.title, projectId: run.projectId, revision: run.revision, status: run.status, missionId: run.missionId,
        goal: Boolean(run.goal), held, decisions: structuredClone(decisions) }]
      : [];
  }); }
  promptAssignment(sessionId: string, prompt: Prompt): PromptAssignment {
    const user = (reviewReason: string): PromptAssignment => ({ owner: "user", ...(prompt.kind === "permission" ? { reviewReason } : {}) });
    if (accountSettingPrompt(prompt)) return user("Account settings require your own review.");
    if (prompt.ownerOnly) return user("Codex requests are always yours to answer.");
    for (const stored of this.host.records.values()) {
      const run = stored.run;
      const member = run.members.find(item => item.sessionId === sessionId && item.revision === run.revision);
      if (!member) continue;
      if (run.relayApplied) return user(relayCoordinatorReason);
      const teamReview = (reason: string) => {
        if (!run.permissions || run.permissionsRevokedAt || this.host.agentEligible(stored) || !Number.isSafeInteger(run.permissions.maxDecisions)
          || stored.halt || ["paused", "cancelled", "blocked"].includes(run.status) || !activeMember(member)) return user(reason);
        const limit = run.permissions.maxDecisions;
        const remaining = Math.max(0, limit - permissionRequestCount(run));
        return user(`${reason} This run has ${remaining} of ${limit} coordinator reviews left.`);
      };
      const activeRecovery = (run.permissionRecovery?.requests ?? []).find(item => item.targetSessionId === sessionId &&
        (item.promptId === prompt.id || item.status === "expanding" && item.expansion?.observedPromptId === undefined) &&
        item.revision === run.revision && livePermissionRecoveryStatuses.has(item.status));
      if (activeRecovery && run.permissions && !run.permissionsRevokedAt && !stored.halt && !["paused", "cancelled", "blocked"].includes(run.status)) return { owner: "coordinator" };
      const decision = (run.permissionDecisions ?? []).filter(item => item.targetSessionId === sessionId && item.promptId === prompt.id &&
        (!prompt.hash || item.promptHash === prompt.hash)).at(-1);
      if (decision) {
        if (["pending", "reviewing", "approved", "answering"].includes(decision.status)) return { owner: "coordinator" };
        if (decision.status === "escalated") return teamReview("The team sent this permission request to you for review.");
        if (decision.status === "stale") return teamReview("The team's previous permission review is no longer current.");
        if (decision.status === "uncertain") return teamReview("The team could not confirm whether its permission answer was delivered.");
        if (decision.status === "answered") return teamReview("This request is still open after the team recorded an answer.");
        return teamReview("The team could not complete this permission review.");
      }
      if (stored.halt || ["paused", "cancelled", "blocked"].includes(run.status)) return user("This team cannot review permissions while paused, stopped, or blocked.");
      if (!activeMember(member)) return user("This team member is no longer active.");
      if (member.role === "permission-coordinator") return user("A permission reviewer cannot approve its own requests.");
      if (run.permissionsRevokedAt) return user("The owner revoked permission review for this team.");
      if (this.host.agentEligible(stored)) {
        return user(this.host.agentServes?.(stored) === false
          ? "The workspace permission agent has not finished taking over this run yet."
          : "The workspace permission agent left this request for you.");
      }
      if (!run.permissions) return user("This team has no permission to review requests for you.");
      if (!run.lineup || !run.lineup.permissionReviewer && run.lineup.coordinator.tier !== "strong") return user("This team has no eligible permission reviewer configured.");
      if (permissionRequestCount(run) >= run.permissions.maxDecisions) {
        const limit = run.permissions.maxDecisions;
        return user(Number.isSafeInteger(limit) ? `This team reached its limit of ${limit} permission ${limit === 1 ? "review" : "reviews"}.` : "This team reached its permission review limit.");
      }
      const finishedRecovery = (run.permissionRecovery?.requests ?? []).filter(item => item.targetSessionId === sessionId &&
        item.revision === run.revision && (item.promptId === prompt.id || item.expansion?.observedPromptId === prompt.id) &&
        ["complete", "exhausted", "interrupted"].includes(item.status)).at(-1);
      if (finishedRecovery) return teamReview("The team's previous permission review is no longer current.");
      if (!coordinatorPermissionPrompt(prompt)) return teamReview("The coordinator could not identify a one-time choice it can review.");
      return { owner: "undecided" };
    }
    return { owner: "user" };
  }
  async bundle(id: string) {
    const stored = this.host.visible(id), run = stored.run;
    if (run.workspaceRemovedAt) throw new TeamError(409, "team-workspace-removed", "This run's workspaces were removed under the retention policy; start a new run.");
    if (run.status !== "ready-for-review") throw new TeamError(409, "team-not-ready", "This team is not ready to pull.");
    const { revision, headCommit, branch, workspace } = run;
    if (!headCommit) throw new TeamError(409, "team-no-result", "This team has no recorded result to pull.");
    this.host.assertRunPath(stored, workspace);
    const head = await teamCommand({ command: "git", args: teamGitArgs(workspace, ["rev-parse", "--verify", `refs/heads/${branch}`]) }, workspace, undefined, 30000, this.host.config.teams?.commandPrefix).catch(() => {
      throw new TeamError(409, "team-branch-changed", "The team's integration branch no longer matches its recorded result.");
    });
    if (run.status !== "ready-for-review" || run.revision !== revision || run.headCommit !== headCommit)
      throw new TeamError(409, "team-not-ready", "This team changed while its result was being prepared. Refresh team status and retry.");
    if (head.exitCode !== 0 || head.interrupted || head.truncated || head.stdout.trim() !== headCommit)
      throw new TeamError(409, "team-branch-changed", "The team's integration branch no longer matches its recorded result.");
    return { workspace, branch, head: headCommit };
  }
}
