import { randomUUID } from "node:crypto";
import { NOOP_TRACER, type ConformanceTracer } from "./conformance/trace.js";
import type { WorkerState } from "./types.js";
import type { Manager } from "./manager.js";
import type { AttentionState, Prompt } from "@infinite/attention";
import { activeStageForRole, clearStopRefusedReason, hasActiveControl, STOP_REFUSED_REASON, syncObservedMemberState, type LivePromptRef, type StopRefusalBackoff } from "./stall-recovery.js";
import { PERMISSION_AGENT_REASON as permissionAgentReason, PERMISSION_REVIEW_REASON as permissionReviewReason, PROVIDER_INPUT_REASON as providerInputReason } from "./team-wait-reasons.js";
import { decisionAnswerLabel, type TeamMember, type TeamModelProfile, type TeamPermissionDecision, type TeamPermissionRecoveryRequest, type TeamRun, type TeamScout, type TeamTask } from "./team-types.js";
import { appendBuiltPrompt, builtPromptForMember, pullRequestBranch, setStoredMemberPrompt, teamPromptSpec, type BuiltPrompt } from "./team-prompts.js";
import { resumeFailed } from "./native-continuation.js";
import { appendRunEvent as runEvent, type MemberStopDetail, type MemberStopReason, type ReplacementCause } from "./run-events.js";
import type { ProviderLimits } from "./provider-limits.js";
import type { LinearService } from "./linear.js";
import { TeamError, assertMemberReadOnly } from "./team-workspace.js";
import { commandStopReasons, stopFenced } from "./team-command-fence.js";
import { HOST_LOAD_REASON_PREFIX } from "./host-load.js";
import { permissionEvidenceHash } from "./team-permissions.js";
import { activeMember, answerFeedback, assignment, canReuseMemberPrompt, damagedReadStateReason, livePermissionRecoveryStatuses, permissionCoordinatorDecision, recordsGoalDelivery, terminalPermissionCoordinator, timestamp, waitingDelivery, type TeamKernel } from "./team-kernel.js";
import { expireQueuedPermissionReview, isBenignFenceError, isBenignStopError, type TeamDiagnostics } from "./team-diagnostics.js";
import type { TeamReviewFeedback } from "./team-review-feedback.js";
import { missingDeliveryReportReason, recoverableOperationFailure, recoverableUnattributedResult } from "./team-recovery.js";
import { runtimeUnavailableReason } from "./team-mutations.js";
import { holdsReadSlot, holdsWorkerSlot, type LimitSwitch, type TeamLauncher } from "./team-launcher.js";
import type { TeamIntent } from "./team-intent.js";
import type { TeamReplay } from "./team-replay.js";
import type { TeamVerdicts } from "./team-verdicts.js";
import { READ_POOL_LIMITS, readStepToScout, type TeamReadPool } from "./team-read-pool.js";
import type { SpriteMemberWork } from "./sprites/member-work.js";
import { isOpen } from "./search-engine.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import { assertTeamExecutionIdentity, missingRunExecutionIdentity } from "./team-creator.js";
import { memberStateReasons, type Stored } from "./teams.js";

export type StepperHost = Pick<TeamKernel, "records" | "manager" | "config" | "closed" | "save" | "event" | "assertRunPath" | "assertBudget" | "block"> & {
  readonly diag: Pick<TeamDiagnostics, "warnUnexpected">;
  readonly limits: Pick<ProviderLimits, "active">;
  readonly linear: Pick<LinearService, "updateTeam"> | undefined;
  readonly replays: Pick<TeamReplay, "judgeStep" | "step" | "end">;
  readonly intentChecks: Pick<TeamIntent, "failed" | "step" | "settleReads">;
  readonly verdicts: Pick<TeamVerdicts, "recover" | "failed" | "step" | "reviewed">;
  readonly memberWork: Pick<SpriteMemberWork, "collect"> & Partial<Pick<SpriteMemberWork, "holdsReport" | "syncWatchdog" | "tripIdleBreaker" | "launchHeld" | "unattachedSpriteActive">>;
  readonly readPool: TeamReadPool;
  readonly searchRuntime: Pick<TeamSearchRuntime, "onTick" | "onMemberLeft" | "findMemberSearch" | "dispatchEvent" | "onMemberResult" | "resumeSelection" | "beforeFinalChecks">;
  readonly reviewFeedback: Pick<TeamReviewFeedback, "ensureLegacyPullRequestBranch">;
  readonly stopBackoff: Pick<StopRefusalBackoff, "clear" | "isActive">;
  readonly agentSwitched: Set<string>;
  readonly tracer?: ConformanceTracer;
  retire(stored: Stored): Promise<void>;
  startPublication(stored: Stored): boolean;
  currentDate(): Date;
  hasLaunch(member: TeamMember): boolean;
  stopCappedRead(stored: Stored, member: TeamMember): Promise<boolean>;
  stopped(member: TeamMember): Promise<WorkerState | undefined>;
  readMemberJournal(stored: Stored, member: TeamMember, exited?: boolean, singlePage?: boolean): ReturnType<TeamLauncher["readMemberJournal"]>;
  memberStopped(stored: Stored, member: TeamMember, reason: MemberStopReason, detail?: MemberStopDetail): boolean;
  startAutomaticRecovery(stored: Stored, trackingReady: boolean): Promise<boolean>;
  promptHolder(run: TeamRun, sessionId: string, promptId?: number): "agent" | "coordinator" | "user";
  launch(stored: Stored, member: TeamMember): Promise<void>;
  launchesOnSprite(stored: Stored, member: TeamMember): boolean;
  launchTogether(stored: Stored, members: TeamMember[]): Promise<void>;
  switchLimitedMember(stored: Stored, member: TeamMember, limit: LimitSwitch): Promise<void>;
  detectStall(stored: Stored, member: TeamMember, attentionState: AttentionState, journalDrained: boolean, exited?: boolean, activePrompt?: LivePromptRef | null, controlHeld?: boolean, stopBackoffActive?: boolean): Promise<boolean>;
  queuePermissionRecoveryPm(stored: Stored, request: TeamPermissionRecoveryRequest, cause: string, decisionId?: string): boolean;
  finishLinkedPermissionRecovery(stored: Stored, decision: TeamPermissionDecision, cause: string, action: string, outcome: string, consequence: string): void;
  advanceExpandedPermissionPrompt(stored: Stored, request: TeamPermissionRecoveryRequest, target: TeamMember, prompt: Prompt): boolean;
  agentEligible(stored: Stored): boolean;
  retireCoordinatorReviews(stored: Stored): Promise<void>;
  agentServes(stored: Stored): boolean;
  handOffPermission(stored: Stored, member: TeamMember, state: Awaited<ReturnType<Manager["state"]>>): void;
  agentBusy(runId: string): boolean;
  maybeStartPermissionReview(stored: Stored, member: TeamMember, observedState?: Awaited<ReturnType<Manager["state"]>>): Promise<boolean>;
  consume(stored: Stored, member: TeamMember): void;
  newMember(run: TeamRun, role: TeamMember["role"], cwd: string, baseCommit: string, taskId?: string, promptInput?: string | BuiltPrompt, pinnedProfile?: TeamModelProfile): TeamMember;
  linkReplacement(stored: Stored, next: TeamMember, previous: TeamMember, cause: ReplacementCause): void;
  prepareMember(stored: Stored, role: TeamMember["role"], task?: TeamTask | TeamScout, feedback?: string, onPrepared?: (member: TeamMember) => void): void;
  prepareImplementers(stored: Stored, ready: TeamTask[], slots: number): void;
  holdForHostLoad(stored: Stored, reason: string): void;
  check(stored: Stored): void;
  assertDelivery(stored: Stored): void;
  publicationGate(stored: Stored, role: TeamMember["role"]): boolean;
  holdAutomaticMerge(stored: Stored, queued?: TeamMember): boolean;
  stopObsoletePermissionCoordinators(stored: Stored): Promise<void>;
};

export function canAdmitSpriteReplacement(previous: Pick<TeamMember, "status" | "sprite" | "savedWork" | "report">): boolean {
  if (!previous.sprite?.name) return true;
  if (previous.status === "unavailable") return false;
  if (previous.sprite.watchdog?.phase === "lease-expired-unconfirmed" || previous.sprite.watchdog?.phase === "disconnected") return false;
  if (previous.savedWork?.state === "lost") return true;
  return Boolean(previous.sprite.collected && !previous.sprite.scratchIssue)
    && (previous.status === "stopped" || (previous.status === "waiting" && previous.report?.kind === "question"));
}

const readyForWork = (run: TeamRun, task: TeamTask) => task.status === "pending" &&
  task.dependsOn.every(id => run.tasks.find(item => item.id === id)?.status === "integrated");

function liveBase(stored: Stored) {
  const pending = stored.pending, search = pending?.search;
  return pending?.kind === "gate" && search?.effect === "gate" && search.mode === "live" && !search.memberId
    ? stored.run.searches?.find(item => item.id === search.id && item.state === "admitting") : undefined;
}

export class TeamStepper {
  constructor(private readonly host: StepperHost) {}
  expirePermissionDecision(stored: Stored, decision: TeamPermissionDecision, expired: ReturnType<typeof expireQueuedPermissionReview>) {
    if (!expired.decisionChanged) return false;
    if (decision.purpose === "diagnose" && expired.recovery) return this.host.queuePermissionRecoveryPm(stored, expired.recovery, decision.reason!, decision.id);
    this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason!, "coordinator-timeout", "review-expired", "No provider answer was sent; the request remains with the owner."); return false;
  }
  async stopObsoletePermissionCoordinators(stored: Stored) {
    const run = stored.run;
    for (const member of run.members.filter(item => item.role === "permission-coordinator" &&
      (activeMember(item) || item.status === "waiting"))) {
      if (member.status === "unavailable" && terminalPermissionCoordinator(run, member)) continue;
      const terminal = run.relayApplied || member.revision !== run.revision || run.permissionsRevokedAt !== undefined ||
        !run.permissions || ["paused", "cancelled", "blocked", "ready-for-review", "merged", "no-change"].includes(run.status);
      if (member.status === "waiting") {
        if (terminal) { member.status = "stopped"; member.report = undefined; this.host.save(stored); }
        continue;
      }
      const decision = permissionCoordinatorDecision(run, member);
      const target = decision && run.members.find(item => item.memberId === decision.targetMemberId && item.sessionId === decision.targetSessionId);
      const recovery = decision?.recoveryRequestId
        ? run.permissionRecovery?.requests.find(request => request.id === decision.recoveryRequestId)
        : undefined;
      let continuedAfterExpansion = false;
      const awaitingExpandedPrompt = Boolean(recovery?.expansion && ["expanded", "uncertain"].includes(recovery.expansion.status) &&
        recovery.expansion.observedPromptId === undefined && livePermissionRecoveryStatuses.has(recovery.status));
      let obsolete = terminal || !decision || decision.status !== "reviewing" || !target || !activeMember(target), promptClosed = !target || !activeMember(target);
      if (!obsolete && decision && target) {
        try {
          const state = await this.host.manager.state(target.sessionId, true), prompt = state.attention.prompt;
          obsolete = state.status !== "running" || state.attention.state !== "needs-you" || !prompt ||
            prompt.id !== decision.promptId || prompt.hash !== decision.promptHash ||
            permissionEvidenceHash(prompt) !== decision.evidenceHash;
          promptClosed = obsolete && (state.status === "running" || state.status === "exited");
          if (obsolete && state.status === "running" && state.attention.state === "needs-you" &&
              (!state.control || state.control.expiresAt <= Date.now()) && prompt && recovery)
            continuedAfterExpansion = this.host.advanceExpandedPermissionPrompt(stored, recovery, target, prompt);
        } catch (error) { if (!isBenignFenceError(error, this.host.closed)) this.host.diag.warnUnexpected("permission-target-state", error); obsolete = true; }
      }
      if (!obsolete) continue;
      const decisionChanged = decision?.status === "reviewing";
      if (decision && decisionChanged) {
        decision.status = "escalated"; if (promptClosed) decision.promptClosedAt ??= timestamp();
        decision.reason = "The target request or team stage changed while the read-only permission review was running.";
        if (run.relayApplied || !continuedAfterExpansion && !awaitingExpandedPrompt) this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason, "target-prompt-changed", "stop-stale-review",
          "No provider answer was sent; the current prompt requires a fresh review or owner attention.");
        else if (recovery) {
          recovery.latestDecisionId = undefined;
          if (!continuedAfterExpansion) recovery.status = "expanding";
        }
      }
      if (member.status === "queued" && !this.host.hasLaunch(member)) {
        member.status = terminal ? "stopped" : "waiting";
        member.report = undefined;
        this.host.event(stored, terminal
          ? "The queued permission reviewer was stopped because the run authority or revision changed."
          : "The obsolete queued permission review turn was cleared; the request remains with the user.");
        this.host.save(stored);
        continue;
      }
      const wasUnavailable = member.status === "unavailable";
      let stopConfirmed = false;
      try { stopConfirmed = Boolean(await this.host.stopped(member)); }
      catch (error) { if (!isBenignStopError(error, this.host.closed)) this.host.diag.warnUnexpected("stop-permission-coordinator", error); }
      if (!stopConfirmed) {
        member.status = "unavailable";
        if (!wasUnavailable) {
          this.host.event(stored, "The obsolete permission coordinator could not be confirmed stopped and remains unavailable for inspection.");
        }
        if (decisionChanged || !wasUnavailable) this.host.save(stored);
        continue;
      }
      member.status = terminal ? "stopped" : "waiting";
      member.report = undefined;
      this.host.event(stored, terminal
        ? "The permission reviewer was stopped because the run authority or revision changed."
        : "The obsolete permission review turn was confirmed stopped; the request remains with the user.");
      this.host.save(stored);
    }
  }
  async step(stored: Stored) {
    const run = stored.run;
    await this.host.retire(stored);
    if (!this.host.records.has(run.id)) return;
    if (!missingRunExecutionIdentity(this.host.config, run)) this.host.startPublication(stored);
    try {
      const tracking = this.host.linear?.updateTeam(run, run.linearTracking === true) ?? run.linear;
      if (JSON.stringify(run.linear) !== JSON.stringify(tracking)) { run.linear = tracking; this.host.save(stored); }
      if (tracking?.status === "blocked" && !stored.halt && !["cancelled", "blocked", "ready-for-review", "merged", "no-change"].includes(run.status)) {
        const refused = new TeamError(409, "linear-issue-changed", tracking.reason ?? "The Linear issue no longer permits this work. Review its requirements before starting another team.");
        if (run.status !== "paused") this.host.block(stored, refused);
        else if (!run.events.some(event => event.text === refused.message)) { this.host.event(stored, refused.message); this.host.save(stored); }
      }
      const trackingReady = !tracking || tracking.status === "synced";
      const budget = run.goal ?? run.handoff;
      if (!stored.halt && budget?.extendMinutes && budget.ceilingAt && Date.now() >= Date.parse(budget.deadlineAt) && Date.now() < Date.parse(budget.ceilingAt)) {
        for (const member of run.members.filter(item => item.revision === run.revision && item.status === "running" && !item.report)) {
          const state = await this.host.manager.state(member.sessionId);
          if (state.status !== "running") member.status = "unavailable";
          syncObservedMemberState(run, member, state, timestamp());
          if (member.sprite?.name && member.sprite.watchdog) this.host.memberWork.syncWatchdog?.(member.sprite.name, member.sprite.watchdog);
          if (state.spriteUnexpectedSuspend) this.host.memberWork.tripIdleBreaker?.(state.spriteUnexpectedSuspend);
        }
        this.host.save(stored);
      }
      if (!stored.halt && !["paused", "cancelled", "blocked", "ready-for-review", "merged", "no-change"].includes(run.status)) {
        assertTeamExecutionIdentity(this.host.config, run);
        if (!recordsGoalDelivery(stored)) this.host.assertBudget(run);
      }
      if (stored.halt) {
        let all = true;
        const drainRevision = stored.halt === "block" && run.recovery?.status === "stopping" ? run.recovery.source.revision
          : stored.halt === "steer" && run.recovery ? run.revision - 1 : undefined;
        const membersToStop = run.members.filter(member => (activeMember(member) ||
          member.role === "permission-coordinator" && member.status === "waiting" ||
          drainRevision !== undefined && member.revision === drainRevision) &&
          !(drainRevision !== undefined && member.revision === drainRevision && member.status !== "waiting" && terminalPermissionCoordinator(run, member)));
        const halt = stored.halt;
        const syncHaltedSpriteState = async (member: TeamMember, knownState?: WorkerState) => {
          if (!member.sprite?.name) return;
          const observed = knownState ?? (this.host.hasLaunch(member) ? await this.host.manager.state(member.sessionId).catch(() => undefined) : undefined);
          if (!observed) return;
          const prevPhase = member.sprite.watchdog?.phase;
          syncObservedMemberState(run, member, observed, timestamp());
          if (member.sprite.watchdog) {
            this.host.memberWork.syncWatchdog?.(member.sprite.name, member.sprite.watchdog);
            const tracer = this.host.tracer ?? NOOP_TRACER;
            if (prevPhase !== "lease-expired-unconfirmed" && member.sprite.watchdog.phase === "lease-expired-unconfirmed"
                && member.sprite.watchdog.advisoryExpiryAt) {
              if (tracer.enabled) {
                tracer.record("sprite-substrate", member.sprite.name, "watchdog.host-unconfirmed", {
                  spriteName: member.sprite.name,
                  sessionId: member.sessionId,
                  runId: run.id,
                  memberId: member.memberId,
                  grantSeq: member.sprite.watchdog.grantSeq,
                  advisoryExpiryAt: member.sprite.watchdog.advisoryExpiryAt,
                });
              }
            }
          }
          if (observed.spriteUnexpectedSuspend) this.host.memberWork.tripIdleBreaker?.(observed.spriteUnexpectedSuspend);
        };
        const spriteUnattachedHeld = (member: TeamMember) => Boolean(
          member.sprite?.name && (this.host.memberWork.unattachedSpriteActive?.(member.sprite.name) ?? this.host.memberWork.launchHeld?.(member.sprite.name)),
        );
        for (const member of membersToStop) {
          const statusBefore = member.status;
          try {
            if (member.role === "permission-coordinator" && member.status === "waiting") {
              member.status = "stopped"; member.report = undefined; continue;
            }
            if (drainRevision === undefined || member.revision !== drainRevision) {
              if ((member.status === "queued" || (!member.startedAt && !member.report && member.status === "unavailable")) && !this.host.hasLaunch(member)) {
                if (spriteUnattachedHeld(member)) {
                  member.status = "unavailable";
                  all = false;
                } else {
                  member.status = "stopped";
                }
              } else {
                const stopped = await this.host.stopped(member);
                await syncHaltedSpriteState(member, stopped);
                if (!stopped) {
                  if (member.role === "permission-coordinator") member.status = "unavailable";
                  all = false;
                }
              }
              continue;
            }
            if (!member.startedAt && !member.report && !this.host.hasLaunch(member)) {
              if (spriteUnattachedHeld(member)) {
                member.status = "unavailable";
                all = false;
              } else {
                member.status = "stopped";
              }
              continue;
            }
            let stopped = member.status === "stopped" ? await this.host.manager.state(member.sessionId) : undefined;
            if (stopped?.status !== "exited") stopped = await this.host.stopped(member);
            await syncHaltedSpriteState(member, stopped);
            if (!stopped) {
              if (member.role === "permission-coordinator") member.status = "unavailable";
              all = false; continue;
            }
            const { page } = this.host.readMemberJournal(stored, member, false, true);
            member.status = "stopped";
            if (page.more || member.cursor < stopped.seq) all = false;
          } catch {
            all = false;
            member.status = "unavailable";
            await syncHaltedSpriteState(member);
          } finally {
            if (statusBefore !== "stopped" && member.status === "stopped")
              this.host.memberStopped(stored, member, halt === "block" ? "host" : "owner", halt);
          }
        }
        const safePendingRecovery = Boolean(run.recovery?.status === "stopping" && stored.pending &&
          (recoverableOperationFailure(stored, stored.pending) || recoverableUnattributedResult(stored, stored.pending)));
        if (all && (!stored.pending || safePendingRecovery || stopFenced(stored) || run.status === "blocked" || run.status === "cancelled")) { stored.halt = undefined; if (!["blocked", "cancelled"].includes(run.status) && !commandStopReasons.has(run.reason ?? "")) run.reason = run.status === "paused" ? stored.ownerHalt?.reason : undefined; }
        this.host.save(stored); return;
      }
      if (await this.host.startAutomaticRecovery(stored, trackingReady)) return;
      if (!stored.prepared) return;
      this.host.verdicts.recover(stored);
      if (["paused", "cancelled", "blocked", "ready-for-review", "merged", "no-change"].includes(run.status)) {
        await this.host.stopObsoletePermissionCoordinators(stored); return;
      }
      await this.host.stopObsoletePermissionCoordinators(stored);
      if (memberStateReasons.has(run.reason ?? "")) {
        const observedMembers = run.members.filter(member => member.revision === run.revision && activeMember(member) && member.status !== "queued" && !member.report);
        const states = await Promise.all(observedMembers.map(member => this.host.manager.state(member.sessionId)));
        if (this.host.closed) return;
        const held = states.flatMap((state, index) => state.status !== "exited" && state.attention.state === "needs-you"
          ? [this.host.promptHolder(run, observedMembers[index].sessionId, state.attention.prompt?.id)] : []);
        const reason = states.some(state => ["unavailable", "recording-error"].includes(state.status)) ? runtimeUnavailableReason
          : held.includes("user") ? providerInputReason : held.includes("agent") ? permissionAgentReason : held.length ? permissionReviewReason : undefined;
        if (run.reason !== reason) { run.reason = reason; this.host.save(stored); }
      }
      if (run.searches?.length && !stored.pending?.failure) {
        this.host.searchRuntime.onTick(stored);
        if (stored.halt) return;
        if (trackingReady && !stored.pending) {
          const released = this.host.searchRuntime.resumeSelection(stored);
          if (released) {
            if (released.reason === "no-report") {
              this.host.block(stored, new TeamError(409, "missing-agent-report", "An agent exited without a valid structured report. Its task is unresolved."), released.member);
            } else {
              released.member.status = "unavailable";
              await this.host.detectStall(stored, released.member, "working", true, true, null);
            }
            return;
          }
        }
      }
      if (stored.pending && (!run.searches?.length || stored.pending.failure)) return;
      if (stored.damagedReads?.planRevision === run.revision) return this.host.block(stored, new TeamError(409, "damaged-read-state", damagedReadStateReason));
      this.host.assertRunPath(stored, run.workspace);
      const stepMembers = run.members.filter(item => item.revision === run.revision && activeMember(item)), launched = new Set<TeamMember>();
      for (const member of stepMembers) {
        if (launched.has(member)) continue;
        const search = run.searches?.length && member.role === "implementer"
          ? this.host.searchRuntime.findMemberSearch(run, member.memberId, "live") : undefined;
        const live = search && isOpen(search) ? search : undefined;
        const challenger = search && search.contestants[0]?.memberId !== member.memberId;
        if (search && (search.state === "resolved" && search.winner !== member.memberId ||
            challenger && (!live || search.contestants.some(item => item.memberId === member.memberId && item.left)))) {
          try {
            if (member.status === "queued" && !this.host.hasLaunch(member)) {
              if (member.sprite?.name && this.host.memberWork.launchHeld?.(member.sprite.name)) {
                member.status = "unavailable";
                this.host.save(stored);
                continue;
              }
              member.status = "stopped";
            } else if (!await this.host.stopped(member)) continue;
          } catch { member.status = "unavailable"; run.reason = STOP_REFUSED_REASON; }
          this.host.save(stored);
          continue;
        }
        const base = liveBase(stored);
        if (stored.pending && (!live || member.status === "queued") && !(base && member.role === "implementer")) continue;
        if (member === waitingDelivery(stored) && this.host.publicationGate(stored, "delivery")) continue;
        if (member.status === "queued") {
          const decision = member.role === "permission-coordinator" && !this.host.hasLaunch(member) ? permissionCoordinatorDecision(run, member) : undefined;
          if (decision && this.host.currentDate().getTime() >= Date.parse(decision.expiresAt)) {
            if (this.expirePermissionDecision(stored, decision, expireQueuedPermissionReview(run, member, decision, this.host.limits.active(this.host.currentDate()), { reviewing: permissionReviewReason, userInput: providerInputReason }))) return;
            this.host.event(stored, "The permission coordinator exceeded its review window; the request remains with the user."); this.host.save(stored); continue;
          }
          const batch = this.host.launchesOnSprite(stored, member)
            ? stepMembers.filter(item => item.status === "queued" && (!stored.pending || item.role === "implementer") &&
                !launched.has(item) && this.host.launchesOnSprite(stored, item)) : [member];
          for (const item of batch) launched.add(item);
          if (batch.length > 1) await this.host.launchTogether(stored, batch);
          else await this.host.launch(stored, member);
          if (run.status === "ready-for-review") return;
          continue;
        }
        if (!member.report) {
          if (member.role === "permission-coordinator" && member.startedAt && Date.now() - Date.parse(member.startedAt) > 5 * 60 * 1000) {
            const decision = permissionCoordinatorDecision(run, member), decisionChanged = decision?.status === "reviewing", before = member.status;
            if (decision && decisionChanged) {
              decision.status = "escalated"; decision.reason = "The five-minute review window expired without a decision.";
              const recovery = decision.recoveryRequestId ? run.permissionRecovery?.requests.find(item => item.id === decision.recoveryRequestId) : undefined;
              if (this.expirePermissionDecision(stored, decision, { decisionChanged: true, recovery })) return;
            }
            let stopConfirmed = false;
            try { stopConfirmed = Boolean(await this.host.stopped(member)); }
            catch (error) { if (!isBenignStopError(error, this.host.closed)) this.host.diag.warnUnexpected("stop-permission-timeout", error); }
            member.status = stopConfirmed ? "waiting" : "unavailable";
            if (stopConfirmed) member.report = undefined;
            if (decisionChanged || before !== "unavailable") this.host.event(stored, "The permission coordinator exceeded its review window; the request remains with the user.");
            if (decisionChanged || member.status !== before) this.host.save(stored);
            continue;
          }
          const { page, limit } = this.host.readMemberJournal(stored, member);
          if (member.role === "scout" && !member.report && await this.host.stopCappedRead(stored, member)) {
            if (stored.pending) return;
            continue;
          }
          if (!member.report && base && !live) {
            if (limit) {
              member.cursor = limit.seq - 1;
              this.host.searchRuntime.dispatchEvent(stored, base.id, { kind: "base", outcome: "yielded", ms: 0 });
            }
            continue;
          }
          if (!member.report && limit) {
            if (stored.pending && !challenger) {
              member.cursor = limit.seq - 1;
              this.host.searchRuntime.onMemberLeft(stored, member, "limit");
              continue;
            }
            await this.host.switchLimitedMember(stored, member, limit);
            if (stored.pending || run.status === "blocked") return;
            continue;
          }
          if (!member.report) {
            let state = await this.host.manager.state(member.sessionId);
            if (state.status === "unavailable") state = (await this.host.manager.confirmDeadTeamSession?.(member.sessionId, assignment(member), state)) ?? state;
            syncObservedMemberState(run, member, state, timestamp());
            if (member.sprite?.name && member.sprite.watchdog) this.host.memberWork.syncWatchdog?.(member.sprite.name, member.sprite.watchdog);
            if (state.spriteUnexpectedSuspend) this.host.memberWork.tripIdleBreaker?.(state.spriteUnexpectedSuspend);
            const journalDrained = !page.more && member.cursor >= state.seq;
            if (state.status === "exited" && (page.more || member.cursor < state.seq)) { this.host.save(stored); continue; }
            if (!run.relayApplied && member.role === "permission-coordinator" && resumeFailed(state, member.continuation) &&
                member.turns?.at(-1)?.mode === "resume") {
              const decision = permissionCoordinatorDecision(run, member);
              let prompt: BuiltPrompt;
              try {
                prompt = teamPromptSpec(run, "permission-coordinator", undefined, member.pendingFeedback ?? "", member.provider ?? run.provider, member.modelProfile);
              } catch (error) { this.host.block(stored, error); return; }
              const nativeSessionId = randomUUID(), sessionId = randomUUID(), startedAt = timestamp();
              const turn = member.turns.at(-1)!;
              member.sessionId = sessionId;
              member.stopRequestId = randomUUID();
              member.cursor = 0;
              member.startedAt = undefined;
              member.lastActivityAt = undefined; member.spinnerOnlySince = undefined;
              member.pendingLimit = undefined;
              member.report = undefined;
              member.exitConfirmedAt = undefined;
              setStoredMemberPrompt(stored, member, prompt);
              member.nativeSessionId = nativeSessionId;
              member.continuation = { mode: "start", nativeSessionId };
              turn.sessionId = sessionId;
              turn.startedAt = startedAt;
              turn.mode = "start";
              if (decision) decision.coordinatorSessionId = sessionId;
              member.status = "queued";
              runEvent(run, "The permission reviewer's conversation could not be resumed; the review restarts with the full assignment.");
              this.host.save(stored);
              continue;
            }
            if (state.status === "exited") { this.host.stopBackoff.clear(member.memberId);
              if (member.stalledAt && journalDrained) {
                if (stored.pending && !challenger) continue;
                if (await this.host.detectStall(stored, member, state.attention.state, journalDrained, true, null)) return;
                continue;
              }
              if (member.role === "permission-coordinator") {
                const decision = permissionCoordinatorDecision(run, member);
                member.status = "waiting"; clearStopRefusedReason(run, member); member.report = undefined;
                if (decision && ["pending", "reviewing"].includes(decision.status)) {
                  decision.status = "escalated"; decision.reason = "The permission coordinator exited without its assigned decision report.";
                  const recovery = decision.recoveryRequestId ? run.permissionRecovery?.requests.find(item => item.id === decision.recoveryRequestId) : undefined;
                  if (decision.purpose === "diagnose" && recovery) {
                    if (this.host.queuePermissionRecoveryPm(stored, recovery, decision.reason, decision.id)) return;
                  } else this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason, "coordinator-exit", "report-missing",
                    "No provider answer was sent; the request remains with the owner.");
                }
                this.host.event(stored, "The permission coordinator exited without a decision; the provider request remains with the user."); this.host.save(stored); continue;
              }
              member.status = "stopped";
              if (this.host.memberStopped(stored, member, "no-report") || stored.pending) { this.host.save(stored); continue; }
              const watchdogExpired = state.spriteWatchdog?.phase === "expired-confirmed"
                || member.sprite?.watchdog?.phase === "expired-confirmed";
              if (watchdogExpired) {
                const tracer = this.host.tracer ?? NOOP_TRACER;
                if (member.sprite?.name) {
                  const wd = state.spriteWatchdog ?? member.sprite.watchdog;
                  if (tracer.enabled) {
                    tracer.record("sprite-substrate", member.sprite.name, "watchdog.exit-confirmed", {
                      spriteName: member.sprite.name,
                      sessionId: member.sessionId,
                      runId: run.id,
                      memberId: member.memberId,
                      attempt: wd?.attempt ?? 1,
                      cause: wd?.expiredCause ?? "disconnect",
                      outSeq: state.spriteOutSeq ?? 0,
                      tailComplete: !state.outputTailIncomplete,
                    });
                  }
                }
                this.host.block(stored, new TeamError(409, "sprite-watchdog-expired", "The member's Sprite watchdog expired before it submitted a report. Its work is preserved for collection."), member);
                return;
              }
              if (member.sprite?.name) {
                const tracer = this.host.tracer ?? NOOP_TRACER;
                if (tracer.enabled) {
                  tracer.record("sprite-substrate", member.sprite.name, "exit.confirmed", {
                    spriteName: member.sprite.name,
                    sessionId: member.sessionId,
                    runId: run.id,
                    memberId: member.memberId,
                  });
                }
              }
              const read = member.role === "scout" && this.host.readPool.findMemberStep(run, member.memberId);
              if (read) {
                const task = member.taskId && this.host.readPool.findScoutTask(stored, member.taskId);
                if (task && this.host.readPool.canRetry(stored, member.memberId)) {
                  if (member.sprite?.name && !canAdmitSpriteReplacement(member)) {
                    try {
                      await this.host.memberWork.collect(stored, member);
                    } catch {
                      if (member.savedWork?.state !== "lost") {
                        member.status = "unavailable";
                        this.host.save(stored);
                        continue;
                      }
                    }
                  }
                  if (canAdmitSpriteReplacement(member)) {
                    let nextMemberId: string | undefined;
                    this.host.prepareMember(stored, "scout", task, "The previous scout exited without a report.", next => {
                      nextMemberId = next.memberId;
                      const started = this.host.readPool.markStarted(stored, read.request.id, read.step.id, next.memberId);
                      if (!started.ok) throw new TeamError(409, "invalid-discovery", started.message);
                    });
                    const replacementTracer = this.host.tracer ?? NOOP_TRACER;
                    if (member.sprite?.name && nextMemberId) {
                      if (replacementTracer.enabled) {
                        replacementTracer.record("sprite-substrate", member.sprite.name, "member.replacement-admitted", {
                          runId: run.id,
                          taskId: member.taskId ?? member.role,
                          previousMemberId: member.memberId,
                          nextMemberId,
                          cause: "scout-retry",
                        });
                      }
                    }
                    return;
                  }
                }
                this.host.readPool.failMemberStep(stored, member.memberId, "Scout exited without a report.");
                this.host.save(stored); continue;
              }
              if (this.host.intentChecks.failed(stored, member) || this.host.verdicts.failed(stored, member)) return;
              this.host.block(stored, new TeamError(409, "missing-agent-report", member.role === "delivery" ? missingDeliveryReportReason(run)
                : "An agent exited without a valid structured report. Its task is unresolved."), member); return;
            }
            const nowMs = this.host.currentDate().getTime(), controlHeld = hasActiveControl(state, nowMs), stopBackoffActive = this.host.stopBackoff.isActive(member.memberId, nowMs);
            if (state.status === "running" && member.status === "unavailable" && member.role !== "permission-coordinator" && !stopBackoffActive) member.status = "running";
            if (challenger && state.status === "running" && state.attention.state === "needs-you") {
              this.host.searchRuntime.onMemberLeft(stored, member, "permission");
              continue;
            }
            if (stored.pending) {
              if (challenger && state.status === "running")
                await this.host.detectStall(stored, member, state.attention.state, journalDrained, false, null, controlHeld, stopBackoffActive);
              continue;
            }
            if (this.host.agentEligible(stored)) {
              await this.host.retireCoordinatorReviews(stored);
              if (this.host.agentServes(stored)) this.host.handOffPermission(stored, member, state);
            } else {
              this.host.agentSwitched.delete(run.id);
              if (!this.host.agentBusy(run.id) && await this.host.maybeStartPermissionReview(stored, member, state)) return;
            }
            if (["unavailable", "recording-error"].includes(state.status)) { member.status = "unavailable"; run.reason = runtimeUnavailableReason; }
            else if (state.attention.state === "needs-you") {
              const holder = this.host.promptHolder(run, member.sessionId, state.attention.prompt?.id);
              if (run.replay && holder === "user") return void this.host.replays.end(stored, "permission");
              run.reason = run.reason === providerInputReason || holder === "user" ? providerInputReason : holder === "agent" ? permissionAgentReason : permissionReviewReason;
            }
            else if (member.role === "permission-coordinator" ? (member.status !== "unavailable" || permissionCoordinatorDecision(run, member)?.status === "reviewing") : !stopBackoffActive) member.status = "running";
            this.host.save(stored);
            if (state.status === "running" && member.role !== "permission-coordinator" && await this.host.detectStall(stored, member, state.attention.state, journalDrained, false, state.attention.state === "needs-you" && state.attention.prompt ? { id: state.attention.prompt.id, ...(state.attention.prompt.hash ? { hash: state.attention.prompt.hash } : {}) } : null, controlHeld, stopBackoffActive)) return;
            continue;
          }
          this.host.save(stored);
        }
        const reportedState = await this.host.manager.state(member.sessionId).catch(() => undefined);
        if (reportedState) {
          syncObservedMemberState(run, member, reportedState, timestamp());
          if (member.sprite?.name && member.sprite.watchdog) this.host.memberWork.syncWatchdog?.(member.sprite.name, member.sprite.watchdog);
          if (reportedState.spriteUnexpectedSuspend) this.host.memberWork.tripIdleBreaker?.(reportedState.spriteUnexpectedSuspend);
        }
        if (reportedState && reportedState.status !== "exited" && hasActiveControl(reportedState, this.host.currentDate().getTime())) { if (member.status !== "unavailable" || run.reason !== STOP_REFUSED_REASON) { member.status = "unavailable"; run.reason = STOP_REFUSED_REASON; this.host.save(stored); } continue; }
        let stoppedState: WorkerState | undefined;
        try {
          stoppedState = await this.host.stopped(member);
          if (!stoppedState) continue;
          this.host.stopBackoff.clear(member.memberId);
          clearStopRefusedReason(run, member);
        } catch { member.status = "unavailable"; run.reason = STOP_REFUSED_REASON; this.host.save(stored); continue; }
        syncObservedMemberState(run, member, stoppedState, timestamp());
        if (member.sprite?.name && member.sprite.watchdog) this.host.memberWork.syncWatchdog?.(member.sprite.name, member.sprite.watchdog);
        if (stoppedState.spriteUnexpectedSuspend) this.host.memberWork.tripIdleBreaker?.(stoppedState.spriteUnexpectedSuspend);
        if (member.sprite?.name) {
          const tracer = this.host.tracer ?? NOOP_TRACER;
          if (tracer.enabled) {
            tracer.record("sprite-substrate", member.sprite.name, "exit.confirmed", {
              spriteName: member.sprite.name,
              sessionId: member.sessionId,
              runId: run.id,
              memberId: member.memberId,
            });
          }
        }
        if (stored.halt) return;
        const position = member.role === "implementer" && member.report?.kind === "result" ? run.tasks.findIndex(task => task.id === member.taskId) : 0;
        const early = run.tasks.slice(0, position).some(task => task.status !== "integrated");
        if (!trackingReady || member.sprite?.name && this.host.memberWork.holdsReport?.(stored, member, early && !live)) { member.status = "reported"; member.exitConfirmedAt ??= timestamp(); this.host.save(stored); continue; }
        if (live && member.report?.kind === "result") {
          member.exitConfirmedAt ??= timestamp();
          if (this.host.searchRuntime.onMemberResult(stored, member)) continue;
        }
        if (stored.pending) {
          member.status = "reported"; member.exitConfirmedAt ??= timestamp();
          const reason = member.report?.kind;
          if (base && !live && (reason !== "result" || run.tasks.find(task => task.status !== "integrated")?.memberId === member.memberId))
            this.host.searchRuntime.dispatchEvent(stored, base.id, { kind: "base", outcome: "yielded", ms: 0 });
          if (live && (reason === "question" || reason === "blocked" || reason === "escalate")) {
            if (this.host.searchRuntime.onMemberLeft(stored, member, reason)) member.status = "stopped";
          }
          this.host.save(stored); continue;
        }
        if (early) { member.status = "reported"; member.exitConfirmedAt ??= timestamp(); this.host.save(stored); continue; }
        if (member.report?.kind === "question" || member.report?.kind === "blocked") await this.host.memberWork.collect(stored, member);
        if (stored.halt) return;
        this.host.consume(stored, member);
        if (stored.halt || run.status === "blocked" || run.status === "no-change") return;
      }
      if (stored.halt) return;
      if (stored.pending) {
        const base = liveBase(stored);
        if (base && trackingReady && run.members.filter(member => holdsWorkerSlot(member, run.revision)).length < run.parallelism &&
            run.tasks.some(task => readyForWork(run, task)))
          this.host.searchRuntime.dispatchEvent(stored, base.id, { kind: "base", outcome: "yielded", ms: 0 });
        return;
      }
      await this.host.stopObsoletePermissionCoordinators(stored);
      if (!trackingReady) return;
      for (const decision of run.decisions.filter(item => item.revision === run.revision && item.answer)) {
        const prior = run.members.find(member => member.memberId === decision.memberId);
        if (prior === undefined && !run.replay) throw new TeamError(409, "decision-member-missing", "A team decision names a member its run does not hold.");
        if (prior?.status !== "waiting") continue;
        if (prior.role === "implementer" && run.members.filter(member => holdsWorkerSlot(member, run.revision)).length >= run.parallelism) continue;
        if (prior.role === "scout" && run.members.filter(member => holdsReadSlot(member, run.revision)).length >= run.parallelism) continue;
        await this.host.memberWork.collect(stored, prior);
        if (!canAdmitSpriteReplacement(prior)) continue;
        const answeredBy = decisionAnswerLabel(decision);
        const prompt = canReuseMemberPrompt(run, prior)
          ? appendBuiltPrompt(builtPromptForMember(stored, prior), `${answeredBy} answered: ${decision.answer}`) : undefined;
        const next = this.host.newMember(run, prior.role, prior.cwd, prior.baseCommit, prior.taskId, prompt, prior.modelProfile);
        next.contextFeedback = answerFeedback(run, prior, decision);
        next.provider = next.modelProfile?.provider ?? prior.provider ?? run.provider;
        prior.status = "stopped"; run.members.push(next);
        this.host.linkReplacement(stored, next, prior, "answer");
        const replacementTracer = this.host.tracer ?? NOOP_TRACER;
        if (prior.sprite?.name) {
          if (replacementTracer.enabled) {
            replacementTracer.record("sprite-substrate", prior.sprite.name, "member.replacement-admitted", {
              runId: run.id,
              taskId: prior.taskId ?? prior.role,
              previousMemberId: prior.memberId,
              nextMemberId: next.memberId,
              cause: "answer",
            });
          }
        }
        if (prior.role === "delivery" && stored.deliveryAttempt?.memberId === prior.memberId)
          stored.deliveryAttempt.memberId = next.memberId;
        const task = prior.role === "scout" ? run.discovery?.tasks.find(item => item.id === prior.taskId) : run.tasks.find(item => item.id === prior.taskId);
        if (task) { task.memberId = next.memberId; task.status = "running"; }
        if (run.status === "needs-input" && !run.decisions.some(item => item.revision === run.revision && !item.answer) && !run.members.some(item => item.revision === run.revision && item.status === "waiting" && item.role !== "permission-coordinator")) run.status = activeStageForRole(next.role);
        this.host.save(stored);
      }
      if (run.discovery && !run.discovery.completedAt && run.discovery.revision === run.revision) {
        const scouts = run.discovery.tasks;
        const active = run.members.filter(member => holdsReadSlot(member, run.revision)).length;
        const next = scouts.find(scout => scout.status === "pending");
        if (next && active < run.parallelism) { this.host.prepareMember(stored, "scout", next); return; }
        if (scouts.every(scout => scout.status === "complete")) {
          run.discovery.completedAt = timestamp(); run.status = "planning";
          this.host.event(stored, "Read-only discovery finished. The coordinator will use its recorded evidence once."); this.host.save(stored);
        } else {
          run.status = scouts.some(scout => scout.status === "waiting") ? "needs-input" : "discovering";
          this.host.save(stored); return;
        }
      }
      const readyRead = this.host.readPool.nextLeadResume(stored) ?? this.host.readPool.nextReadySteps(stored)[0];
      if (readyRead && run.members.filter(member => holdsReadSlot(member, run.revision)).length < READ_POOL_LIMITS.runConcurrency) {
        this.host.prepareMember(stored, "scout", readStepToScout(readyRead), undefined, member => {
          const started = this.host.readPool.markStarted(stored, readyRead.requestId, readyRead.step.id, member.memberId);
          if (!started.ok) throw new TeamError(409, "invalid-discovery", started.message);
        });
        return;
      }
      if (run.reads?.requests.some(request => request.revision === run.revision && request.status === "running")) return;
      if (run.members.some(member => member.revision === run.revision && activeMember(member) && member.role !== "implementer" && member.role !== "permission-coordinator")) return;
      if (run.members.some(member => member.revision === run.revision && member.status === "waiting" && member.role !== "implementer" && member.role !== "permission-coordinator")) { run.status = "needs-input"; this.host.save(stored); return; }
      const reconciledBaseline = run.deliveryRecovery?.status === "replanning" && run.deliveryRecovery.revision === run.revision &&
        Boolean(run.deliveryRecovery.integratedHeadCommit) && run.deliveryRecovery.integratedHeadCommit === run.headCommit;
      if (!run.tasks.length && !reconciledBaseline) {
        await this.host.intentChecks.settleReads(stored);
        if (stored.halt || run.status === "blocked") return;
        if (this.host.intentChecks.step(stored) || this.host.verdicts.step(stored) || this.host.replays.judgeStep(stored)) return;
        if (run.members.some(member => member.revision === run.revision && member.role === "project-manager" && member.status === "waiting")) { run.status = "needs-input"; this.host.save(stored); return; }
        this.host.prepareMember(stored, "project-manager", undefined, this.host.readPool.formatFindingsFeedback(stored)); return;
      }
      const activeCount = run.members.filter(member => member.revision === run.revision && activeMember(member) && member.role !== "permission-coordinator").length;
      const workerCount = run.members.filter(member => holdsWorkerSlot(member, run.revision)).length;
      const ready = run.tasks.filter(task => readyForWork(run, task));
      if (ready.length && workerCount < run.parallelism) { this.host.prepareImplementers(stored, ready, run.parallelism - workerCount); return; }
      if (run.tasks.some(task => task.status !== "integrated")) {
        run.status = run.decisions.some(decision => decision.revision === run.revision && !decision.answer) ? "needs-input" : "implementing";
        this.host.save(stored); return;
      }
      if (activeCount) return;
      if (run.replay) return void this.host.replays.step(stored);
      if (run.establishChecks && !run.verification?.checks.length)
        throw new TeamError(409, "verification-required", "Required verification commands have not been established; review cannot start.");
      if (stored.checkHead !== run.headCommit) {
        if (run.searches?.length && (this.host.searchRuntime.beforeFinalChecks(stored) || stored.pending || stored.halt)) return;
        const hold = this.host.manager.hostLoad.held();
        if (hold) { this.host.holdForHostLoad(stored, hold); return; }
        if (run.reason?.startsWith(HOST_LOAD_REASON_PREFIX)) run.reason = undefined;
        this.host.check(stored); return;
      }
      if (!run.review || run.review.revision !== run.revision) {
        this.host.prepareMember(stored, "reviewer"); return;
      }
      if (run.review.verdict === "approved") {
        if (this.host.verdicts.reviewed(stored)) return;
        assertTeamExecutionIdentity(this.host.config, run);
        await assertMemberReadOnly(run.workspace, run.headCommit!, this.host.config.teams?.commandPrefix, undefined, "integration");
        this.host.assertBudget(run);
        if (run.delivery) {
          if (run.pullRequest && !pullRequestBranch(run) && !this.host.reviewFeedback.ensureLegacyPullRequestBranch(stored)) return;
          this.host.assertDelivery(stored);
          if (stored.deliveryAttempt) throw new TeamError(409, "delivery-reconciliation-required", "Delivery started without a confirmed report. Inspect the recorded branch and pull request before retrying.");
          if (this.host.holdAutomaticMerge(stored)) return;
          this.host.prepareMember(stored, "delivery");
        } else {
          run.status = "ready-for-review"; run.reason = undefined;
          if (run.recovery) run.recovery.status = "complete";
          const publication = run.publication?.commit === run.headCommit ? run.publication : undefined;
          this.host.event(stored, publication
            ? `The reviewer approved the integrated change and configured checks passed. Ready for human review. The host published the integration head to GitHub ${publication.repository} ${publication.branch}.`
            : "The reviewer approved the integrated change and configured checks passed. Ready for human review; nothing was published."); this.host.save(stored);
        }
      }
    } catch (error) { this.host.block(stored, error); }
  }
}
