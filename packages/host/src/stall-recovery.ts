import type { Attention, AttentionState } from "@infinite/attention";
import { advanceOfflineWatchdog, type SpriteWatchdogState } from "./sprites/types.js";
import { isOpen } from "./search-engine.js";
import { ACTIVE_MEMBER_STATUSES, memberLimit, type TeamMember, type TeamPermissionDecision, type TeamRun, type TeamStatus } from "./team-types.js";

export const MEMBER_STALL_REASON = "An agent showed no activity twice on the same assignment. Its workspace was preserved.";
export const STOP_REFUSED_REASON = "An agent could not be stopped. Release its input control or inspect its terminal before integration.";
export const STOP_REFUSAL_BACKOFF_MS = 30_000;

export function hasActiveControl(state: { control?: { expiresAt: number } | null }, nowMs: number): boolean {
  return Boolean(state.control && state.control.expiresAt > nowMs);
}

export function clearStopRefusedReason(run: Pick<TeamRun, "reason" | "revision" | "members">, member: TeamMember): void {
  if (run.reason === STOP_REFUSED_REASON && !run.members.some(other => other !== member && other.revision === run.revision && ACTIVE_MEMBER_STATUSES.includes(other.status) && other.status === "unavailable")) {
    run.reason = undefined;
  }
}

export class StopRefusalBackoff {
  private readonly retryAt = new Map<string, number>();

  isActive(memberId: string, nowMs: number): boolean {
    const until = this.retryAt.get(memberId);
    if (until === undefined) return false;
    if (nowMs < until) return true;
    this.retryAt.delete(memberId);
    return false;
  }

  record(memberId: string, nowMs: number): void {
    this.retryAt.set(memberId, nowMs + STOP_REFUSAL_BACKOFF_MS);
  }

  clear(memberId: string): void {
    this.retryAt.delete(memberId);
  }
}

const ACTIVE_STALL_RUN_STATUSES = new Set<TeamRun["status"]>([
  "planning",
  "discovering",
  "implementing",
  "integrating",
  "verifying",
  "reviewing",
  "delivering",
  "needs-input",
]);
const REVIEW_PERMISSION_DECISION_STATUSES = new Set(["pending", "reviewing", "approved"]);
const LIVE_PERMISSION_RECOVERY_STATUSES = new Set(["expanding", "diagnosing", "reviewing-evidence"]);

export interface LivePromptRef {
  id: number;
  hash?: string;
}

export function activeStageForRole(role: TeamMember["role"]): TeamStatus {
  if (role === "project-manager" || role === "intent-checker") return "planning";
  if (role === "scout") return "discovering";
  if (role === "reviewer" || role === "evaluator" || role === "judge") return "reviewing";
  if (role === "delivery") return "delivering";
  if (role === "integrator") return "integrating";
  return "implementing";
}

function matchesLivePrompt(decision: Pick<TeamPermissionDecision, "promptId" | "promptHash">, prompt: LivePromptRef): boolean {
  return prompt.id === decision.promptId && (prompt.hash === undefined || prompt.hash === decision.promptHash);
}

export function syncObservedMemberState(
  run: Pick<TeamRun, "revision" | "permissionDecisions">,
  member: TeamMember,
  state: { status: string; spriteWatchdog?: SpriteWatchdogState; attention: Pick<Attention, "state" | "lastActivityAt" | "spinnerOnlySince" | "limit" | "prompt"> },
  nowIso: string,
): void {
  if (!["unavailable", "recording-error"].includes(state.status)) {
    member.lastActivityAt = state.attention.lastActivityAt;
    member.spinnerOnlySince = state.attention.spinnerOnlySince;
  } else {
    member.spinnerOnlySince = undefined;
  }
  if (member.sprite) {
    const nowMs = Date.parse(nowIso);
    if (["unavailable", "recording-error"].includes(state.status)) {
      const source = state.spriteWatchdog ?? member.sprite.watchdog;
      if (source) {
        member.sprite.watchdog = advanceOfflineWatchdog(
          source,
          state.attention.lastActivityAt,
          Number.isFinite(nowMs) ? nowMs : Date.now(),
          member.sprite.watchdog,
        ).watchdog;
      }
    } else if (state.status === "exited") {
      if (state.spriteWatchdog?.phase === "expired-confirmed") {
        member.sprite.watchdog = { ...state.spriteWatchdog };
      } else if (state.spriteWatchdog) {
        const watchdog = { ...state.spriteWatchdog };
        if (watchdog.phase === "disconnected" || watchdog.phase === "lease-expired-unconfirmed") {
          watchdog.phase = "active";
          delete watchdog.disconnectedAt;
          delete watchdog.advisoryExpiryAt;
        }
        member.sprite.watchdog = watchdog;
      } else if (member.sprite.watchdog && (member.sprite.watchdog.phase === "disconnected" || member.sprite.watchdog.phase === "lease-expired-unconfirmed")) {
        const watchdog = { ...member.sprite.watchdog, phase: "active" as const };
        delete watchdog.disconnectedAt;
        delete watchdog.advisoryExpiryAt;
        member.sprite.watchdog = watchdog;
      }
    } else if (state.spriteWatchdog) {
      const watchdog = { ...state.spriteWatchdog };
      if (watchdog.phase === "disconnected" && watchdog.advisoryExpiryAt && Number.isFinite(nowMs) && nowMs >= Date.parse(watchdog.advisoryExpiryAt)) {
        watchdog.phase = "lease-expired-unconfirmed";
      }
      member.sprite.watchdog = watchdog;
    }
  }
  member.pendingLimit = Boolean(state.attention.limit);
  if (state.status !== "running" && state.status !== "exited") return;
  const livePrompt: LivePromptRef | undefined =
    state.status === "running" && state.attention.state === "needs-you" && state.attention.prompt
      ? { id: state.attention.prompt.id, ...(state.attention.prompt.hash ? { hash: state.attention.prompt.hash } : {}) }
      : undefined;
  for (const decision of run.permissionDecisions ?? []) {
    if (
      decision.revision !== run.revision ||
      decision.targetMemberId !== member.memberId ||
      decision.targetSessionId !== member.sessionId ||
      decision.status !== "escalated" ||
      decision.promptClosedAt !== undefined
    ) {
      continue;
    }
    if (!livePrompt || !matchesLivePrompt(decision, livePrompt)) {
      decision.promptClosedAt = nowIso;
    }
  }
}

function isLivePermissionBlocker(
  decision: Pick<TeamPermissionDecision, "promptId" | "promptHash" | "status" | "promptClosedAt">,
  attentionState: AttentionState,
  activePrompt: LivePromptRef | null | undefined,
): boolean {
  if (decision.status === "answering") return true;
  if (decision.promptClosedAt !== undefined) return false;
  if (decision.status === "escalated") {
    if (attentionState !== "needs-you" || activePrompt === null) return false;
    return activePrompt === undefined || matchesLivePrompt(decision, activePrompt);
  }
  if (REVIEW_PERMISSION_DECISION_STATUSES.has(decision.status)) {
    if (activePrompt === null) return false;
    return activePrompt === undefined || matchesLivePrompt(decision, activePrompt);
  }
  return false;
}

export type StallRecoveryGuard =
  | "current-assignment"
  | "eligible-cause"
  | "retry-budget"
  | "duplicate-suppression";

export type StallRecoveryDecision =
  | { action: "none"; guard: StallRecoveryGuard; reason: string }
  | { action: "wait"; guard: "eligible-cause"; reason: "journal-not-drained" }
  | { action: "report-won"; guard: "current-assignment"; reason: "member-reported" }
  | { action: "suppress-duplicate"; guard: "duplicate-suppression"; reason: "replacement-already-exists" }
  | { action: "end-replay"; reason: "stalled" }
  | { action: "initiate-stop" }
  | {
      action: "block";
      guard: StallRecoveryGuard;
      code: "delivery-reconciliation-required" | "member-stalled" | "team-attempt-limit" | "goal-deadline";
      message: string;
    }
  | { action: "replace"; editing: boolean };

export interface StallRecoveryInput {
  run: Pick<
    TeamRun,
    | "id"
    | "revision"
    | "status"
    | "members"
    | "tasks"
    | "searches"
    | "discovery"
    | "reads"
    | "decisions"
    | "permissionDecisions"
    | "permissionRecovery"
    | "goal"
    | "handoff"
    | "stopReason"
    | "replay"
  >;
  member: TeamMember;
  attentionState: AttentionState;
  activePrompt?: LivePromptRef | null;
  quietForMs: number;
  stallWindowMs: number;
  journalDrained: boolean;
  hasDeliveryAttempt: boolean;
  controlHeld?: boolean;
  stopBackoffActive?: boolean;
  nowMs: number;
  phase: "detect" | "replace";
}

export function evaluateStallRecovery(input: StallRecoveryInput): StallRecoveryDecision {
  const { run, member, attentionState, activePrompt, quietForMs, stallWindowMs, journalDrained, hasDeliveryAttempt, controlHeld, stopBackoffActive, nowMs, phase } = input;

  if (run.members.some(item => item !== member && item.stalledSourceMemberId === member.memberId)) {
    return { action: "suppress-duplicate", guard: "duplicate-suppression", reason: "replacement-already-exists" };
  }

  if (!ACTIVE_STALL_RUN_STATUSES.has(run.status)) {
    return { action: "none", guard: "current-assignment", reason: "inactive-run-status" };
  }
  if (member.role === "permission-coordinator") {
    return { action: "none", guard: "current-assignment", reason: "permission-coordinator-excluded" };
  }
  if (member.revision !== run.revision) {
    return { action: "none", guard: "current-assignment", reason: "stale-revision" };
  }
  if (member.report) {
    return { action: "report-won", guard: "current-assignment", reason: "member-reported" };
  }
  if (member.status === "queued" || member.status === "waiting" || member.status === "reported") {
    return { action: "none", guard: "current-assignment", reason: "member-not-running" };
  }
  if (phase === "detect" && member.status === "stopped") {
    return { action: "none", guard: "current-assignment", reason: "member-already-stopped" };
  }
  const memberIndex = run.members.findIndex(item => item === member || item.memberId === member.memberId);
  if (memberIndex === -1) {
    return { action: "none", guard: "current-assignment", reason: "not-in-run-members" };
  }
  const task = member.role === "implementer" ? run.tasks.find(item => item.id === member.taskId) : undefined;
  const search = task && run.searches?.find(item => item.mode === "live" && item.decisionKey === task.id &&
    item.contestants[0]?.memberId === task.memberId && item.baseCommit === member.baseCommit);
  if (member.role === "implementer") {
    const challenger = phase === "detect" && search && isOpen(search) &&
      search.contestants.some(item => item.memberId === member.memberId && !item.left && !item.resultAt);
    if (!task || (task.memberId !== member.memberId && !challenger) || (task.revision ?? run.revision) !== run.revision || task.status === "integrated") {
      return { action: "none", guard: "current-assignment", reason: "not-current-task-member" };
    }
  }
  if (member.role === "scout") {
    const inReadPool = Boolean(
      run.reads?.requests.some(
        req =>
          req.revision === run.revision &&
          req.status === "running" &&
          req.phases.some(
            ph => ph.status === "started" && ph.steps.some(st => st.status === "running" && st.memberIds.includes(member.memberId)),
          ),
      ),
    );
    if (!inReadPool) {
      if (!run.discovery || run.discovery.revision !== run.revision || run.discovery.completedAt) {
        return { action: "none", guard: "current-assignment", reason: "discovery-inactive" };
      }
      const scout = run.discovery.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId);
      if (!scout || scout.status === "complete") {
        return { action: "none", guard: "current-assignment", reason: "not-current-scout-member" };
      }
    }
  }
  const superseded = run.members.slice(memberIndex + 1).some(
    item =>
      item.revision === member.revision &&
      item.role === member.role &&
      item.taskId === member.taskId &&
      !search?.contestants.some(contestant => contestant.memberId === item.memberId),
  );
  if (superseded) {
    return { action: "none", guard: "current-assignment", reason: "already-superseded" };
  }

  if (!journalDrained) {
    return { action: "wait", guard: "eligible-cause", reason: "journal-not-drained" };
  }

  const memberPermissionDecisions = (run.permissionDecisions ?? []).filter(
    decision =>
      decision.revision === run.revision &&
      decision.targetMemberId === member.memberId &&
      decision.targetSessionId === member.sessionId,
  );
  if (memberPermissionDecisions.some(decision => decision.status === "uncertain")) {
    return { action: "none", guard: "eligible-cause", reason: "uncertain-permission-decision" };
  }

  const hasOpenOwnerDecision = run.decisions.some(
    decision => decision.revision === run.revision && !decision.answer && decision.memberId === member.memberId,
  );
  const hasOpenPermissionDecision = memberPermissionDecisions.some(decision =>
    isLivePermissionBlocker(decision, attentionState, activePrompt),
  );
  const hasLivePermissionRecovery = (run.permissionRecovery?.requests ?? []).some(
    request =>
      request.revision === run.revision &&
      request.targetMemberId === member.memberId &&
      request.targetSessionId === member.sessionId &&
      LIVE_PERMISSION_RECOVERY_STATUSES.has(request.status) &&
      (activePrompt === undefined ||
        request.status === "expanding" ||
        (activePrompt !== null &&
          (request.promptId === activePrompt.id || request.expansion?.observedPromptId === activePrompt.id))),
  );

  if (!member.stalledAt) {
    if (attentionState === "needs-you") {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-prompt" };
    }
    if (member.pendingLimit) {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-limit" };
    }
    if (hasOpenOwnerDecision) {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-owner-decision" };
    }
    if (hasOpenPermissionDecision) {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-permission-decision" };
    }
    if (hasLivePermissionRecovery) {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-permission-recovery" };
    }
    if (quietForMs <= stallWindowMs) {
      return { action: "none", guard: "eligible-cause", reason: "within-stall-window" };
    }
  }

  if (phase === "detect") {
    if (run.replay) {
      return { action: "end-replay", reason: "stalled" };
    }
    if (controlHeld) {
      return { action: "none", guard: "eligible-cause", reason: "waiting-on-control" };
    }
    if (stopBackoffActive) {
      return { action: "none", guard: "eligible-cause", reason: "stop-refusal-backoff" };
    }
    return { action: "initiate-stop" };
  }

  if (run.replay) {
    return { action: "end-replay", reason: "stalled" };
  }
  if (member.role === "delivery" && hasDeliveryAttempt) {
    return {
      action: "block",
      guard: "eligible-cause",
      code: "delivery-reconciliation-required",
      message: "The delivery agent stalled after a publication attempt. Inspect the remote branch and PR before replacing it.",
    };
  }

  const sameSlotPrior = run.members
    .slice(0, memberIndex)
    .filter(item => item.revision === member.revision && item.role === member.role && item.taskId === member.taskId);
  let lastReportedIndex = -1;
  for (let i = sameSlotPrior.length - 1; i >= 0; i -= 1) {
    if (sameSlotPrior[i]!.report !== undefined) {
      lastReportedIndex = i;
      break;
    }
  }
  const priorStalled = sameSlotPrior.slice(lastReportedIndex + 1).some(item => Boolean(item.stalledAt));
  if (priorStalled) {
    return {
      action: "block",
      guard: "retry-budget",
      code: "member-stalled",
      message: MEMBER_STALL_REASON,
    };
  }

  const limit = memberLimit(run);
  if (run.stopReason === "member-limit" || run.members.length + 1 > limit) {
    return {
      action: "block",
      guard: "retry-budget",
      code: "team-attempt-limit",
      message: `The team reached its limit of ${limit} agent attempts. Review its evidence before continuing.`,
    };
  }

  const budget = run.goal ?? run.handoff;
  const canExtendDeadline = Boolean(
    budget?.extendMinutes &&
      budget.ceilingAt &&
      nowMs < Date.parse(budget.ceilingAt) &&
      run.members.some(
        item =>
          item.revision === run.revision &&
          item.status === "running" &&
          !item.report &&
          !item.pendingLimit &&
          item.lastActivityAt &&
          nowMs - Date.parse(item.lastActivityAt) <= stallWindowMs,
      ),
  );
  if (run.stopReason === "deadline" || (budget && nowMs >= Date.parse(budget.deadlineAt) && !canExtendDeadline)) {
    return {
      action: "block",
      guard: "retry-budget",
      code: "goal-deadline",
      message: "The goal reached its deadline. Active work is being stopped and retained for inspection.",
    };
  }

  return {
    action: "replace",
    editing: member.role === "implementer" || member.role === "integrator",
  };
}
