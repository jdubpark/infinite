import type { ConnectorSource } from "./mcp-types.js";
import { hostClosedBlockedReason, inputSourceLabel, teamActionSchema, teamProcessesEndedSchema, type SteeringSource, type TeamMember, type TeamProcessesEnded, type TeamRun, type TeamView } from "./team-types.js";
import { pauseWithPendingCreates, type PendingCreates } from "./keyed-queue.js";
import { HALT_PAUSED_TEAM, KEPT_PAUSED, LEFT_AS_IS, STILL_HALTED, pauseFailure, releaseRefusal, type HaltCovers, type HaltHeldBy, type HaltMark, type HaltOutcome } from "./halt/rules.js";
import type { LinearService } from "./linear.js";
import { TeamError } from "./team-workspace.js";
import { putSealedReceipt, sealedReceiptDigest } from "./operation-receipt-helpers.js";
import { HALT_CENSUS_MS, preparesAgent, stopFenceLifted, type CommandFence, type TakenCensus } from "./team-command-fence.js";
import { activeMember, commitId, digest, filesystemEntryExists, hasQueuedAnswer, heldStage, nextDeliveryReason, ownerDeliveryRoute, teamRunDirectory, timestamp, waitingDelivery, type TeamKernel } from "./team-kernel.js";
import { stoppingReason } from "./goal-reasons.js";
import { heldWaiting } from "./team-mutations.js";
import { completedChecks } from "./team-operations.js";
import type { TeamIntent } from "./team-intent.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import { missingRunExecutionIdentity, teamExecutionIdentityRequiredReason } from "./team-creator.js";
import type { Action, Stored } from "./teams.js";

export const receiptDigest = <T extends object>(value: T & { source?: SteeringSource | string; by?: string }) => {
  const { source, by, ...body } = value;
  return digest({ ...body, ...(by && by !== "coordinator" ? { by } : {}),
    ...(typeof source === "object" ? { source: { kind: source.kind, id: source.id } } : {}) });
};
const resumedWhere = (stored: Stored, inPlace: TeamRun["status"] | undefined) => !inPlace ? "with a fresh plan" : waitingDelivery(stored) ? "where its next delivery agent waited"
  : inPlace === "needs-input" ? "where it waited for input" : "with its queued member";
const unreportedDeliveryRoute = ({ run, pending, deliveryAttempt }: Stored) => !pending && run.members.some(member => member.memberId === deliveryAttempt?.memberId && !member.report)
  ? ownerDeliveryRoute(run, "The host recorded no report from the delivery agent before the stop. Two minutes after its end,") : "";
export function validVerificationRecovery(stored: Stored) {
  const { run, pending, verificationRecovery } = stored;
  const head = run.headCommit;
  return Boolean(pending && verificationRecovery && run.status === "blocked" && pending.kind === "check" &&
    pending.id === verificationRecovery.pendingId && verificationRecovery.pendingKind === "check" &&
    pending.revision === run.revision && verificationRecovery.revision === run.revision &&
    head && commitId.test(head) && verificationRecovery.headCommit === head && stored.checkHead !== head &&
    !stored.deliveryAttempt && !run.deliveryReceipt && !run.stopReason && completedChecks(stored, run.revision) &&
    (verificationRecovery.failure === "legacy-completed-check" || verificationRecovery.failure === "setup-changed-files" || verificationRecovery.failure === "verification-changed-files"));
}

export type LifecycleHost = Pick<TeamKernel, "records" | "commands" | "config" | "save" | "event" | "record" | "enqueue"> & {
  readonly fence: Pick<CommandFence, "apply" | "busy" | "check" | "forHalt" | "lift" | "recent" | "refusal" | "state" | "take">;
  readonly linear: Pick<LinearService, "getTeam"> | undefined;
  readonly intentChecks: Pick<TeamIntent, "release">;
  readonly searchRuntime: Pick<TeamSearchRuntime, "onHalt">;
  readonly pendingCreates: PendingCreates;
  readonly activeTicks: Set<Promise<unknown>>;
  confirmed(id: string): Promise<void>;
  view(stored: Stored): TeamView;
  trackBlocked(stored: Stored): void;
  invalidatePermissionDecisions(stored: Stored, reason: string, fenceAgent?: boolean): Promise<boolean>;
  replay(stored: Stored, operation: string, body: Action): boolean;
  admit(stored: Stored, operation: string, body: Action): string | undefined;
  recordReceipt(stored: Stored, requestId: string, fingerprint: string, action?: string): void;
  resumeVerificationRecovery(stored: Stored, body: Action & { source?: ConnectorSource }, recovery: NonNullable<Stored["verificationRecovery"]>): Promise<TeamView>;
  canResume(stored: Stored, linearStatus?: NonNullable<TeamRun["linear"]>["status"], allowRemovedWorkspace?: boolean): boolean;
  emit(stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: { memberId?: string; taskId?: string; revision?: number }, data: Record<string, unknown>): void;
  hasLaunch(member: TeamMember): boolean;
  failedChecksReplaced(stored: Stored): boolean;
  resumeRun(stored: Stored, inPlace?: TeamRun["status"], record?: () => void): Promise<void>;
  stopRun(stored: Stored, action: "pause" | "cancel", ownerHalt?: Stored["ownerHalt"], source?: ConnectorSource, line?: string, reason?: string): Promise<void>;
};

export class TeamLifecycle {
  constructor(private readonly host: LifecycleHost) {}
  pause(id: string, input: Action, source?: ConnectorSource) { return this.action(id, "pause", { ...teamActionSchema.parse(input), ...(source ? { source } : {}) }); }
  resume(id: string, input: Action, source?: ConnectorSource, censusReuseMs = 0) { const body = { ...teamActionSchema.parse(input), ...(source ? { source } : {}) }; return this.host.confirmed(id).then(() => this.host.fence.recent(id, censusReuseMs)).then(taken => this.action(id, "resume", body, taken)); }
  cancel(id: string, input: Action, source?: ConnectorSource) { return this.action(id, "cancel", { ...teamActionSchema.parse(input), ...(source ? { source } : {}) }); }
  processesEnded(id: string, input: TeamProcessesEnded) {
    const body = teamProcessesEndedSchema.parse(input), fingerprint = receiptDigest({ operation: "processes-ended", ...body });
    const existing = this.host.records.get(id), priorBefore = sealedReceiptDigest(existing?.receipts[body.requestId]);
    if (priorBefore && priorBefore !== fingerprint) return Promise.reject(new TeamError(409, "request-conflict", "This request ID belongs to a different team action."));
    if (!priorBefore && existing && missingRunExecutionIdentity(this.host.config, existing.run))
      return Promise.reject(new TeamError(409, "team-execution-identity-required", teamExecutionIdentityRequiredReason));
    const replayed = priorBefore === fingerprint;
    return (replayed ? Promise.resolve(undefined) : this.host.fence.take(id, true, true)).then(taken => this.host.enqueue(id, async () => {
      const stored = this.host.record(id), pending = stored.pending, prior = sealedReceiptDigest(stored.receipts[body.requestId]);
      if (prior) {
        if (prior !== fingerprint) throw new TeamError(409, "request-conflict", "This request ID belongs to a different team action.");
        return this.host.view(stored);
      }
      if (missingRunExecutionIdentity(this.host.config, stored.run))
        throw new TeamError(409, "team-execution-identity-required", teamExecutionIdentityRequiredReason);
      if (!pending?.witness && !stored.leftover) throw new TeamError(409, "team-no-process-record", "This run holds no record of an operation's processes, or of processes an earlier command left behind, for the owner to state as ended.");
      const state = taken && this.host.fence.apply(stored, taken);
      if (state === undefined) throw new TeamError(409, "team-operation-running", "The run's operation is running, or changed during the host's census. Retry the statement after it settles.");
      if (state === "running" || state === "in-use") throw this.host.fence.busy(stored);
      if (state === "unknown") this.host.fence.state(stored, body.requestId);
      putSealedReceipt(stored.receipts, body.requestId, { digest: fingerprint, action: "processes-ended", revision: stored.run.revision, at: timestamp() });
      this.host.save(stored);
      this.host.trackBlocked(stored);
      return this.host.view(stored);
    }));
  }
  async closeStaleBlockedRun(stored: Stored, hours: number) {
    const { run } = stored;
    if (run.status !== "blocked" || !run.workspaceRemovedAt || filesystemEntryExists(teamRunDirectory(run.workspace))) return;
    const reason = hostClosedBlockedReason(hours, run.reason);
    if (run.recovery && run.recovery.status !== "exhausted") {
      run.recovery.status = "exhausted";
      run.recovery.source = { ...run.recovery.source, code: "host-closed-blocked", reason };
    }
    run.status = "cancelled"; stored.halt = "cancel"; run.reason = reason;
    stored.ledgerStatus = "cancelled";
    this.host.event(stored, reason); this.host.save(stored);
    this.host.commands.get(run.id)?.abort();
    await this.host.invalidatePermissionDecisions(stored, "The host closed the blocked team before the permission request could be answered.");
  }
  action(id: string, action: "pause" | "resume" | "cancel", body: Action & { source?: ConnectorSource }, taken?: TakenCensus) {
    return this.host.enqueue(id, async () => {
      const stored = this.host.record(id), run = stored.run;
      if (this.host.replay(stored, action, body)) return this.host.view(stored);
      if (action === "resume" && (run.linearTracking || run.linear)) {
        const tracking = this.host.linear?.getTeam(run.id, true) ?? run.linear;
        if (tracking && JSON.stringify(run.linear) !== JSON.stringify(tracking)) { run.linear = tracking; this.host.save(stored); }
      }
      if (action === "pause" && (["ready-for-review", "merged", "no-change"].includes(run.status) || run.status === "blocked" && !run.workspaceRemovedAt)) throw new TeamError(409, "team-not-running", "This team is not running and cannot be paused.");
      if (action === "resume") this.host.fence.check(stored, taken);
      const verificationRecovery = action === "resume" && validVerificationRecovery(stored) ? stored.verificationRecovery : undefined;
      if (action === "resume") { const refusal = this.resumeRefusal(stored, verificationRecovery); if (refusal) throw refusal; }
      if (action === "resume" && verificationRecovery) return this.host.resumeVerificationRecovery(stored, body, verificationRecovery);
      const recheck = action === "resume" && this.host.failedChecksReplaced(stored);
      const inPlace = recheck ? "verifying" : heldStage(stored, member => this.unlaunchedMember(member)), by = body.source ? ` by ${inputSourceLabel(body.source)}` : "";
      const receipt = this.host.admit(stored, action, body);
      if (!receipt) return this.host.view(stored);
      const record = () => this.host.recordReceipt(stored, body.requestId, receipt, action);
      if (action === "resume") {
        if (run.status !== "paused" && !this.host.canResume(stored)) { record(); this.host.save(stored); return this.host.view(stored); }
        this.host.fence.lift(stored);
        if (recheck) Object.assign(run, { round: run.round + 1, blockCode: undefined });
        await this.host.resumeRun(stored, inPlace, record);
        this.host.event(stored, `Team resumed ${recheck ? "to run the changed checks on the same commit" : resumedWhere(stored, inPlace)}${by}.`); this.host.save(stored);
      } else if (action === "pause" && waitingDelivery(stored) && this.waitsWithNothingInFlight(stored)) {
        record(); await this.haltStop(stored, { reason: `${body.source ? inputSourceLabel(body.source) : "The owner"} paused this run.` });
      } else { record(); await this.host.stopRun(stored, action, undefined, body.source, `Team ${action === "pause" ? "paused" : "cancelled"}${by}.`); }
      return this.host.view(stored);
    });
  }
  interruptedDelivery(stored: Stored): { reason: string; confirmable: boolean } | undefined {
    const { run, pending } = stored;
    if (!["paused", "blocked", "cancelled"].includes(run.status) || !stored.deliveryAttempt || heldWaiting(stored)) return undefined;
    const clearing = run.status === "paused" && preparesAgent(pending) ? this.host.fence.refusal(stored, undefined)?.message : undefined;
    const stopping = stored.halt && (!pending || this.host.commands.has(run.id)), route = stored.halt ? "" : unreportedDeliveryRoute(stored);
    return { confirmable: route !== "", reason: route || (clearing ? `${stoppingReason} ${clearing}` : stopping ? stoppingReason : `The goal's run stopped during its delivery, and the host cannot start another delivery agent for it. Look at the branch and the pull request on GitHub. \`infinite goal cancel ${run.goal?.id}\` ends the goal, and its existing work remains available.`) };
  }
  resumeRefusal(stored: Stored, verificationRecovery: Stored["verificationRecovery"]): TeamError | undefined {
    const run = stored.run;
    if (missingRunExecutionIdentity(this.host.config, run))
      return new TeamError(409, "team-execution-identity-required", teamExecutionIdentityRequiredReason);
    if (heldWaiting(stored)) {
      if (run.workspaceRemovedAt) return new TeamError(409, "team-workspace-removed", "This run's workspaces were removed under the retention policy; start a new run.");
      if (stored.pending || !stored.prepared)
        return new TeamError(409, "team-reconciliation-required", "This team requires workspace reconciliation. Inspect its evidence and start a new team rather than replaying uncertain work.");
      if (stored.halt) return new TeamError(409, "members-stopping", "Wait for the team's active members to stop before resuming.");
      return undefined;
    }
    if (run.status === "paused" && stored.pending && this.host.commands.has(run.id))
      return new TeamError(409, "members-stopping", "Wait for the team's active members to stop before resuming.");
    if ((stored.pending && !verificationRecovery && !stopFenceLifted(stored)) || stored.deliveryAttempt || run.deliveryReceipt)
      return new TeamError(409, "team-reconciliation-required", run.status === "paused" && !stored.ownerHalt?.haltId && !stored.halt && unreportedDeliveryRoute(stored) || "This team requires workspace reconciliation. Inspect its evidence and start a new team rather than replaying uncertain work.");
    if (run.workspaceRemovedAt) return new TeamError(409, "team-workspace-removed", "This run's workspaces were removed under the retention policy; start a new run.");
    if (!stored.prepared || (run.status === "blocked" && !this.host.canResume(stored, undefined, true)))
      return new TeamError(409, "team-reconciliation-required", "This team requires workspace reconciliation. Inspect its evidence and start a new team rather than replaying uncertain work.");
    if (verificationRecovery && this.host.commands.has(run.id)) return new TeamError(409, "team-operation-running", "The verification operation is still stopping. Retry Resume after it settles.");
    if (stored.halt) return new TeamError(409, "members-stopping", "Wait for the team's active members to stop before resuming.");
    return undefined;
  }
  async resumeRun(stored: Stored, inPlace?: TeamRun["status"], record?: () => void) {
    const run = stored.run;
    if (!inPlace) await this.host.invalidatePermissionDecisions(stored, "A resume started before the permission request could be answered.");
    record?.();
    if (inPlace) { run.status = inPlace; run.reason = waitingDelivery(stored) && nextDeliveryReason; return; }
    run.revision++; run.tasks = []; run.review = undefined; run.round = 0; stored.checkHead = undefined;
    this.host.emit(stored, "run.revision-advanced", [run.revision], {}, { cause: "resume", fromRevision: run.revision - 1, baseChanged: false });
    run.brief = undefined; run.noChange = undefined;
    if (run.discovery && !run.discovery.completedAt) run.discovery.completedAt = timestamp();
    run.status = "planning"; run.reason = undefined; run.blockCode = undefined;
  }
  async stopRun(stored: Stored, action: "pause" | "cancel", ownerHalt?: Stored["ownerHalt"], source?: ConnectorSource, line?: string, reason = "Stopping active team members; any human input lease remains authoritative.") {
    const run = stored.run;
    if (run.recovery && run.recovery.status !== "exhausted") {
      run.recovery.status = "exhausted";
      run.recovery.source = { ...run.recovery.source, code: `${source ? "connector" : "owner"}-${action}`, reason: `${source ? inputSourceLabel(source) : "The owner"} requested ${action} before automatic recovery finished.` };
    }
    run.status = action === "pause" ? "paused" : "cancelled"; stored.halt = action;
    if (ownerHalt) stored.ownerHalt = ownerHalt;
    run.reason = reason;
    if (line) this.host.event(stored, line);
    if (action === "cancel") this.host.intentChecks.release(stored, "cancelled");
    if (run.searches?.length) this.host.searchRuntime.onHalt(stored, action);
    await this.host.invalidatePermissionDecisions(stored, `The team was ${action === "pause" ? "paused" : "cancelled"} before the permission request could be answered.`);
    this.host.commands.get(run.id)?.abort();
  }
  unlaunchedMember(member: TeamMember) { try { return member.status === "queued" && !this.host.hasLaunch(member); } catch { return false; } }
  waitsWithNothingInFlight(stored: Stored) {
    const run = stored.run, delivery = waitingDelivery(stored);
    return (run.status === "needs-input" || hasQueuedAnswer(stored) || delivery !== undefined) && !stored.halt && !stored.pending && !this.host.commands.has(run.id) &&
      !run.members.some(member => member !== delivery && activeMember(member) && member.role !== "permission-coordinator" && !this.unlaunchedMember(member));
  }
  async haltStop(stored: Stored, mark: { haltId?: string; reason: string }) {
    const run = stored.run;
    if (this.waitsWithNothingInFlight(stored)) {
      const answeredQueued = run.status !== "needs-input";
      stored.ownerHalt = { ...mark, waiting: true, resumeStage: heldStage(stored) ?? run.status }; run.status = "paused"; run.reason = mark.reason;
      this.host.event(stored, waitingDelivery(stored)
        ? `Team paused before its next delivery agent started: ${mark.reason} That agent can start after the run resumes.` : answeredQueued
        ? `Team paused before its queued member started: ${mark.reason} The answer is kept; the member starts after the release.`
        : `Team paused where it waits for input: ${mark.reason} Its questions stay open; an answer is kept until it resumes.`);
      await this.host.invalidatePermissionDecisions(stored, "The team was paused before the permission request could be answered.");
    } else {
      await this.host.stopRun(stored, "pause", mark, undefined, `Team paused: ${mark.reason}`, mark.reason);
    }
    this.host.save(stored);
  }
  releasedMark(stored: Stored, reason: string): NonNullable<Stored["ownerHalt"]> {
    return { reason, ...(stored.ownerHalt?.waiting ? { waiting: true as const, resumeStage: stored.ownerHalt.resumeStage } : {}) };
  }
  async haltResumeRun(stored: Stored) {
    this.host.fence.lift(stored);
    const inPlace = heldStage(stored, member => this.unlaunchedMember(member));
    await this.host.resumeRun(stored, inPlace);
    stored.ownerHalt = undefined;
    this.host.event(stored, `Team resumed ${resumedWhere(stored, inPlace)}: the owner released the halt.`);
    this.host.save(stored);
  }
  haltPause(mark: HaltMark, covers: HaltCovers): Promise<HaltOutcome[]> {
    const task: Promise<HaltOutcome[]> = pauseWithPendingCreates<HaltOutcome>(this.host.pendingCreates, this.host.records, covers, id => this.host.enqueue(id, async () => {
      const stored = this.host.records.get(id);
      if (!stored) return undefined;
      const run = stored.run;
      if (!HALT_PAUSED_TEAM.has(run.status) || !covers([run.projectId], run.id)) return undefined;
      try {
        await this.haltStop(stored, { haltId: mark.haltId, reason: mark.reason });
        return { kind: "team", id: run.id, title: run.title, result: "paused" } satisfies HaltOutcome;
      } catch (error) { return pauseFailure("team", run.id, run.title, error); }
    })).finally(() => { this.host.activeTicks.delete(task); });
    this.host.activeTicks.add(task);
    return task;
  }
  async haltResume(haltId: string, heldBy: HaltHeldBy, keep: boolean): Promise<HaltOutcome[]> {
    const ids = [...this.host.records.keys()];
    const outcomes = await Promise.all(ids.map(id => (keep ? Promise.resolve(undefined) : this.host.fence.forHalt(id, haltId)).then(taken => this.host.enqueue<HaltOutcome | undefined>(id, async () => {
      const stored = this.host.records.get(id);
      if (!stored || stored.ownerHalt?.haltId !== haltId) return undefined;
      const run = stored.run, base = { kind: "team" as const, id: run.id, title: run.title };
      try {
        if (run.status !== "paused") {
          stored.ownerHalt = undefined; this.host.save(stored);
          return { ...base, result: "left", reason: LEFT_AS_IS } satisfies HaltOutcome;
        }
        if (keep) {
          stored.ownerHalt = this.releasedMark(stored, KEPT_PAUSED);
          if (!stored.halt) run.reason = KEPT_PAUSED;
          this.host.save(stored);
          return { ...base, result: "kept", reason: KEPT_PAUSED } satisfies HaltOutcome;
        }
        const other = heldBy([run.projectId]);
        if (other) {
          stored.ownerHalt = { ...this.releasedMark(stored, other.reason), haltId: other.haltId };
          if (!stored.halt) run.reason = other.reason;
          this.host.save(stored);
          return { ...base, result: "held", reason: STILL_HALTED } satisfies HaltOutcome;
        }
        const refusal = this.host.fence.refusal(stored, taken) ?? this.resumeRefusal({ ...stored, ownerHalt: this.releasedMark(stored, stored.ownerHalt.reason) }, undefined);
        if (refusal) {
          stored.ownerHalt = this.releasedMark(stored, releaseRefusal(refusal.message));
          if (!stored.halt) run.reason = stored.ownerHalt.reason;
          this.host.save(stored);
          return { ...base, result: "refused", reason: refusal.message } satisfies HaltOutcome;
        }
        await this.haltResumeRun(stored);
        return { ...base, result: "resumed" } satisfies HaltOutcome;
      } catch (error) { return { ...base, result: "refused", reason: error instanceof Error ? error.message : "The run could not resume." } satisfies HaltOutcome; }
    }))));
    return outcomes.filter((item): item is HaltOutcome => item !== undefined);
  }
  haltPauseChild(id: string, token: string, reason: string): Promise<boolean> {
    return this.host.enqueue(id, async () => {
      const stored = this.host.record(id), run = stored.run;
      if (stored.ownerHalt?.haltId === token) {
        if (run.status === "paused" && stored.ownerHalt.reason !== reason) {
          stored.ownerHalt = { ...stored.ownerHalt, reason };
          if (!stored.halt) run.reason = reason;
          this.host.save(stored);
        }
        return run.status === "paused";
      }
      if (!HALT_PAUSED_TEAM.has(run.status)) return false;
      await this.haltStop(stored, { haltId: token, reason });
      return true;
    });
  }
  haltResumeChild(id: string, token: string): Promise<boolean> {
    return this.host.fence.forHalt(id, token, HALT_CENSUS_MS).then(taken => this.host.enqueue(id, async () => {
      const stored = this.host.record(id), run = stored.run;
      if (run.status !== "paused" || stored.ownerHalt?.haltId !== token) return false;
      const fence = this.host.fence.refusal(stored, taken, "team-operation-running");
      if (fence) throw fence;
      const refusal = this.resumeRefusal(stored, undefined);
      if (refusal?.code === "members-stopping") throw refusal;
      if (refusal) {
        stored.ownerHalt = this.releasedMark(stored, releaseRefusal(refusal.message));
        if (!stored.halt) run.reason = stored.ownerHalt.reason;
        this.host.save(stored);
        throw refusal;
      }
      await this.haltResumeRun(stored);
      return true;
    }));
  }
  haltSettleChild(id: string, token: string, reason: string): Promise<boolean> {
    return this.host.enqueue(id, async () => {
      const stored = this.host.record(id), run = stored.run;
      if (run.status !== "paused" || stored.ownerHalt?.haltId !== token) return false;
      stored.ownerHalt = this.releasedMark(stored, reason);
      if (!stored.halt) run.reason = reason;
      this.host.save(stored);
      return true;
    });
  }
}
