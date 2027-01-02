import { NOOP_TRACER } from "./conformance/trace.js";
import { randomUUID } from "node:crypto";
import { captureWitnessDescendants } from "./host-processes.js";
import { extendWitness, hostProcesses, liveWitness, newWitness, recordCommand, WITNESS_LIMIT } from "./process-census.js";
import { commandStillRunningEvent, notedLeftover, settledLeftover } from "./team-leftover.js";
import type { TeamCommand, TeamMember, TeamPermissionRecoveryOutcome, TeamPermissionRecoveryRequest, TeamPermissionRecoveryStep, TeamRun } from "./team-types.js";
import type { LinearService } from "./linear.js";
import { CommandStopUnconfirmed, TeamError, commandScope, type CommandScope } from "./team-workspace.js";
import { preparesAgent, type CommandFence } from "./team-command-fence.js";
import { automaticRecoveryLimit, commitId, deliveredAtRevision, livePermissionRecoveryStatuses, openGoalDelivery, permissionUncertain, recordsGoalDelivery, timestamp, type TeamKernel } from "./team-kernel.js";
import { genericOperationFailureReason, keepsFirstReason, recoverableOperationFailure, recoverableUnattributedResult } from "./team-recovery.js";
import type { TeamReplay } from "./team-replay.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import type { PendingOperation, Stored, TeamServiceOptions } from "./teams.js";

const WITNESS_SAVE_MS = 200;
const deliveryLimitReason = "The goal's time limit passed during its delivery, so this run paused.";
const preparationLimitReason = "The goal's time limit passed before the host finished preparing another delivery agent.";
export type OperationRecorder = { pendingId: string; inFlight: number; spawning: number; sampling?: true; save?: NodeJS.Timeout };
export const automaticRecoveryCodes = new Set(["agent-blocked", "agent-question", "missing-agent-report", "invalid-no-change", "wrong-agent-report"]);
export function completedChecks(stored: Stored, revision: number) {
  const checks = stored.run.checks.filter(check => check.revision === revision);
  return checks.length > 0 && checks.every(check => (check.status === "passed" || check.status === "failed") && Boolean(check.finishedAt));
}

const pausesAtLimit = (stored: Stored) => openGoalDelivery(stored) && !["blocked", "cancelled"].includes(stored.run.status);

export type OperationsHost = Pick<TeamKernel, "commands" | "closed" | "save" | "event" | "enqueue" | "assertBudget"> & {
  readonly options: TeamServiceOptions | undefined;
  readonly recorders: Map<string, OperationRecorder>;
  readonly sampleTimers: Set<NodeJS.Timeout>;
  readonly fence: Pick<CommandFence, "watch">;
  prefixFor(run: TeamRun): TeamCommand | undefined;
  readonly replays: Pick<TeamReplay, "blocked">;
  readonly linear: Pick<LinearService, "updateTeam"> | undefined;
  readonly searchRuntime: Pick<TeamSearchRuntime, "onHalt">;
  canResume(stored: Stored): boolean;
  haltStop(stored: Stored, mark: { reason: string }): Promise<void>;
  queueAutomaticDeliveryRecovery(stored: Stored, member: TeamMember, reason: string): boolean;
  invalidatePermissionDecisions(stored: Stored, reason: string, fenceAgent?: boolean): Promise<boolean>;
  recordPermissionRecoveryStep(stored: Stored, request: TeamPermissionRecoveryRequest, step: Omit<TeamPermissionRecoveryStep, "id" | "requestId" | "at" | "execution"> & { at?: string }): void;
  finishPermissionRecovery(stored: Stored, request: TeamPermissionRecoveryRequest, status: TeamPermissionRecoveryOutcome["status"], cause: string, action: string, decision: string, consequence: string, decisionId?: string): void;
};

export class TeamOperations {
  constructor(private readonly host: OperationsHost) {}
  async stillRunning(pending: PendingOperation) {
    if (!pending.witness || process.platform === "win32") return undefined;
    try {
      const processes = this.host.options?.processes ?? hostProcesses;
      if (!liveWitness(pending.witness, await processes.table())) return undefined;
      await new Promise(resolve => setTimeout(resolve, 250));
      return liveWitness(pending.witness, await processes.table());
    } catch { return undefined; }
  }
  holdLive(stored: Stored, pending: PendingOperation, live: ReturnType<typeof liveWitness>) {
    if (!live) return;
    const drained = stored.leftover?.operation === pending.id;
    stored.leftover = notedLeftover(stored.leftover, live.witness, pending.id, timestamp());
    if (!drained) this.host.event(stored, commandStillRunningEvent(live.count));
  }
  commandRecorder(stored: Stored, id: string): CommandScope {
    const recorder: OperationRecorder = { pendingId: id, inFlight: 0, spawning: 0 };
    this.host.recorders.set(stored.run.id, recorder);
    const settle = () => { recorder.inFlight--; this.saveWitnessSoon(stored, recorder); };
    const failed = () => new TeamError(409, "command-unavailable", "The team operation failed; the command was not started.");
    this.saveWitnessSoon(stored, recorder);
    return {
      starting: () => {
        const active = this.intent(stored, id);
        if (!active || active.failure || this.host.closed) return Promise.reject(failed());
        recorder.inFlight++;
        recorder.spawning++;
        if (this.intent(stored, id)?.recording) return undefined;
        return this.host.enqueue(stored.run.id, () => {
          if (this.host.closed) throw new TeamError(409, "command-unavailable", "The host is stopping; the command was not started.");
          const pending = this.intent(stored, id);
          if (!pending || pending.failure) throw failed();
          if (pending.recording) return;
          pending.recording = true;
          try { this.host.save(stored); } catch (error) { delete pending.recording; throw error; }
        }).catch(error => { recorder.inFlight--; recorder.spawning--; throw error; });
      },
      started: pid => {
        recorder.spawning--;
        const witness = this.intent(stored, id)?.witness;
        if (pid === undefined || !witness) { settle(); return; }
        if (process.platform !== "win32") recordCommand(witness, pid);
        if (!recorder.sampling) {
          recorder.sampling = true;
          this.sampleWitness(stored, id, [250, 1000, 5000]);
        }
        const processes = this.host.options?.processes ?? hostProcesses;
        void Promise.resolve().then(() => processes.start(pid)).then(start => this.host.enqueue(stored.run.id, () => {
          const current = this.intent(stored, id)?.witness;
          if (start && current) recordCommand(current, pid, start);
        })).catch(() => {}).finally(settle);
      },
    };
  }
  intent(stored: Stored, id: string) { return stored.pending?.id === id ? stored.pending : undefined; }
  recorderOf(stored: Stored, pending: PendingOperation) {
    const recorder = this.host.recorders.get(stored.run.id);
    return recorder?.pendingId === pending.id ? recorder : undefined;
  }
  saveWitnessSoon(stored: Stored, recorder: OperationRecorder) {
    if (recorder.save) { clearTimeout(recorder.save); this.host.sampleTimers.delete(recorder.save); }
    const timer = setTimeout(() => {
      this.host.sampleTimers.delete(timer);
      if (recorder.save === timer) recorder.save = undefined;
      void this.host.enqueue(stored.run.id, () => {
        const pending = this.intent(stored, recorder.pendingId);
        if (this.host.closed || !pending) return;
        const open = pending.recording;
        if (recorder.inFlight === 0) delete pending.recording;
        try { this.host.save(stored); } catch (error) { if (open) pending.recording = open; throw error; }
      }).catch(() => {});
    }, WITNESS_SAVE_MS);
    timer.unref();
    this.host.sampleTimers.add(timer);
    recorder.save = timer;
  }
  sampleWitness(stored: Stored, id: string, delays: number[]) {
    const delay = delays[0] ?? 15000;
    const timer = setTimeout(() => {
      this.host.sampleTimers.delete(timer);
      if (this.host.closed || !this.intent(stored, id) || !this.host.commands.has(stored.run.id)) return;
      const processes = this.host.options?.processes ?? hostProcesses;
      void Promise.resolve().then(() => processes.table()).then(table => this.host.enqueue(stored.run.id, async () => {
        const witness = this.intent(stored, id)?.witness;
        if (this.host.closed || !witness || !this.host.commands.has(stored.run.id)) return;
        const captured = await captureWitnessDescendants(witness, table, pid => processes.start(pid), WITNESS_LIMIT);
        if (this.host.closed || this.intent(stored, id)?.witness !== witness) return;
        if (extendWitness(witness, table) || captured) this.host.save(stored);
      })).catch(() => {}).finally(() => this.sampleWitness(stored, id, delays.slice(1)));
    }, delay);
    timer.unref();
    this.host.sampleTimers.add(timer);
  }
  replaceCheck(stored: Stored, running: TeamRun["checks"][number], finished: TeamRun["checks"][number], observe?: () => void) {
    return this.host.enqueue(stored.run.id, () => {
      if (this.host.closed) return;
      const index = stored.run.checks.indexOf(running);
      if (index >= 0) stored.run.checks[index] = finished;
      observe?.();
      this.host.save(stored);
    });
  }
  operation<T>(stored: Stored, kind: NonNullable<Stored["pending"]>["kind"], perform: (signal: AbortSignal) => Promise<T>, complete: (value: T) => void | (() => void),
    sourceMember?: TeamMember, sourceWorkspace: "member" | "integration" = "member", search?: PendingOperation["search"]) {
    if (stored.pending) throw new TeamError(409, "team-operation-running", "A team workspace operation is already running.");
    if ((kind === "gate") !== (search?.effect === "gate") ||
        (search?.effect === "capture" && (kind !== "result" || sourceMember?.memberId !== search.memberId)))
      throw new TeamError(409, "invalid-search-operation", "A search operation needs its original assignment.");
    const id = search?.effect === "gate" ? search.verificationId : randomUUID();
    const pending: PendingOperation = { id, kind, ...(search ? { search } : {}), revision: stored.run.revision, prefixed: Boolean(this.host.prefixFor(stored.run)), witness: newWitness(), recording: true,
      ...(sourceMember ? { source: { memberId: sourceMember.memberId, role: sourceMember.role, cwd: sourceMember.cwd, baseCommit: sourceMember.baseCommit,
        headCommit: stored.run.headCommit ?? sourceMember.baseCommit, workspace: sourceWorkspace } } : {}) };
    const controller = new AbortController(); this.host.commands.set(stored.run.id, controller);
    stored.pending = pending;
    try { this.host.save(stored); }
    catch (error) {
      this.host.commands.delete(stored.run.id);
      stored.pending = undefined;
      throw error;
    }
    void commandScope.run(this.commandRecorder(stored, pending.id), () => perform(controller.signal)).then(async value => {
      const live = await this.stillRunning(pending);
      return this.host.enqueue(stored.run.id, () => {
      if (this.host.closed || stored.pending !== pending) return;
      this.host.commands.delete(stored.run.id);
      stored.leftover = settledLeftover(stored.leftover, pending);
      this.holdLive(stored, pending, live);
      if (search && live) {
        const error = new CommandStopUnconfirmed("");
        pending.failure = { code: error.code, reason: error.message, at: timestamp() };
        this.block(stored, error);
        this.host.fence.watch(stored);
        return;
      }
      try { this.host.assertBudget(stored.run); } catch (error) {
        const limited = error instanceof TeamError && error.code === "goal-deadline";
        if (!limited || !recordsGoalDelivery(stored)) {
          if (limited && preparesAgent(pending) && pausesAtLimit(stored)) pending.failure = { code: "preparation-interrupted", reason: preparationLimitReason, at: timestamp() };
          this.block(stored, error);
          this.host.fence.watch(stored);
          return;
        }
      }
      if (stored.run.stopReason) { this.block(stored, new TeamError(409, "goal-budget-exhausted", "The goal exhausted its execution budget.")); return; }
      const held = ["paused", "cancelled", "blocked"].includes(stored.run.status) ? stored.run.status : undefined;
      stored.pending = undefined;
      let afterSave: (() => void) | undefined;
      try {
        if (!search || (!held && !stored.halt && !controller.signal.aborted && pending.revision === stored.run.revision)) {
          const hook = complete(value);
          if (typeof hook === "function") afterSave = hook;
        }
      } catch (error) { this.block(stored, error); }
      if (held) stored.run.status = held;
      this.host.save(stored);
      afterSave?.();
    });
    }, error => this.host.enqueue(stored.run.id, async () => {
      if (this.host.closed || stored.pending !== pending) return;
      this.host.commands.get(stored.run.id)?.abort();
      this.host.commands.delete(stored.run.id);
      stored.leftover = settledLeftover(stored.leftover, pending);
      const failed = stored.pending, recorder = this.recorderOf(stored, failed);
      if (recorder?.spawning === 0 && (process.platform !== "win32" || recorder.inFlight === 0)) delete failed.recording;
      failed.failure = { code: error instanceof TeamError ? error.code : "workspace-operation-failed",
        reason: error instanceof Error ? error.message : "A team workspace operation failed.", at: timestamp() };
      this.host.save(stored);
      const live = error instanceof CommandStopUnconfirmed ? undefined : await this.stillRunning(pending);
      if (this.host.closed || stored.pending !== pending) return;
      this.holdLive(stored, pending, live);
      this.block(stored, error);
      this.host.fence.watch(stored);
    })).catch(() => {});
  }
  block(stored: Stored, error: unknown, sourceMember?: TeamMember) {
    if (stored.run.replay) return void this.host.replays.blocked(stored, error);
    const pending = stored.pending, run = stored.run, kept = keepsFirstReason(run);
    const code = error instanceof TeamError ? error.code : undefined;
    if (code === "goal-deadline" && pausesAtLimit(stored)) {
      if (run.status !== "paused") void this.host.haltStop(stored, { reason: deliveryLimitReason }).catch(error => console.warn("Team pause at the goal's time limit failed.", error));
      this.host.save(stored); return;
    }
    if (!pending && sourceMember?.role === "delivery" && sourceMember.report?.kind === "blocked" &&
        this.host.queueAutomaticDeliveryRecovery(stored, sourceMember, sourceMember.report.summary)) return;
    const operationSource = pending && recoverableOperationFailure(stored, pending);
    const unattributedOperation = pending && recoverableUnattributedResult(stored, pending);
    if ((operationSource || unattributedOperation) && !stored.deliveryAttempt && !run.deliveryReceipt && !deliveredAtRevision(run) && !run.stopReason &&
        !run.permissionsRevokedAt && (!run.linearTracking || run.linear?.status === "synced") && !["paused", "cancelled"].includes(run.status) &&
        !["pause", "cancel", "steer"].includes(stored.halt ?? "")) {
      const attempts = run.recovery?.attempts ?? 0;
      const source = { code: pending!.failure?.code ?? "unattributed-result", memberId: operationSource?.memberId ?? "unattributed", revision: pending!.revision,
        ...(operationSource?.report ? { reportKind: operationSource.report.kind } : {}),
        reason: pending!.failure?.reason ?? (error instanceof Error ? error.message : "A retained result intent needs coordinator diagnosis."), at: pending!.failure?.at ?? timestamp() };
      if (attempts < automaticRecoveryLimit) {
        run.recovery = { attempts: attempts + 1, status: "stopping", source };
        this.host.commands.get(run.id)?.abort();
        void this.host.invalidatePermissionDecisions(stored, "The team is stopping members before an automatic PM recovery.").catch(error => console.warn("Team permission invalidation failed during automatic recovery.", error));
        run.status = "planning"; stored.halt = "block"; run.blockCode = source.code; run.reason = source.reason;
        this.host.event(stored, "The project manager will diagnose the retained result after write-capable members stop; no result intent will be replayed.");
        this.host.save(stored); return;
      }
      run.recovery = { attempts, status: "exhausted", source };
    }
    const recoverable = Boolean(code && automaticRecoveryCodes.has(code) && sourceMember && sourceMember.revision === run.revision &&
      sourceMember.role !== "delivery" && sourceMember.role !== "permission-coordinator" && !pending && !stored.deliveryAttempt &&
      !run.deliveryReceipt && !deliveredAtRevision(run) && !run.stopReason && !run.permissionsRevokedAt && !permissionUncertain(run) &&
      (!run.linearTracking || run.linear?.status === "synced") && !["paused", "cancelled"].includes(run.status));
    if (recoverable && code && sourceMember) {
      const attempts = run.recovery?.attempts ?? 0;
      const source = { code, memberId: sourceMember.memberId, revision: sourceMember.revision,
        ...(sourceMember.report ? { reportKind: sourceMember.report.kind } : {}), reason: error instanceof Error ? error.message : "A team member needs a corrected plan.", at: timestamp() };
      if (attempts < automaticRecoveryLimit) {
        run.recovery = { attempts: attempts + 1, status: "stopping", source };
        this.host.commands.get(run.id)?.abort();
        void this.host.invalidatePermissionDecisions(stored, "The team is stopping members before an automatic PM recovery.").catch(error => console.warn("Team permission invalidation failed during automatic recovery.", error));
        run.status = "planning"; stored.halt = "block"; run.blockCode = code; run.reason = source.reason;
        this.host.event(stored, `The project manager will diagnose ${sourceMember.title}'s ${code} report after all active members stop.`);
        this.host.save(stored); return;
      }
      run.recovery = { attempts, status: "exhausted", source };
    } else if (run.recovery) {
      run.recovery.status = "exhausted";
    }
    for (const request of run.permissionRecovery?.requests ?? []) if (livePermissionRecoveryStatuses.has(request.status)) {
      const cause = error instanceof Error ? error.message : "The team became blocked during permission recovery.";
      const latest = request.latestDecisionId ? run.permissionDecisions?.find(item => item.id === request.latestDecisionId) : undefined;
      const uncertainAnswer = latest?.status === "answering" || latest?.status === "uncertain";
      this.host.recordPermissionRecoveryStep(stored, request, { ...(request.latestDecisionId ? { decisionId: request.latestDecisionId } : {}), cause,
        action: "team-blocked", decision: "stop-recovery", consequence: uncertainAnswer ? "An answer may have been sent; inspect the target session before further action." :
          "No answer is in flight; the retained prompt remains for owner review." });
      this.host.finishPermissionRecovery(stored, request, "interrupted", cause, "team-blocked", "stop-recovery", uncertainAnswer ?
        "An answer may have been sent; inspect the target session before further action. Command execution remains unknown." :
        "No answer is in flight; the retained prompt remains for owner review.", request.latestDecisionId);
    }
    const failure = error instanceof TeamError && (error.code === "setup-changed-files" || error.code === "verification-changed-files") ? error.code : undefined;
    if (failure && pending?.kind === "check" && pending.revision === run.revision && run.status === "verifying" &&
        run.headCommit && commitId.test(run.headCommit) && stored.checkHead !== run.headCommit && !stored.deliveryAttempt &&
        !run.deliveryReceipt && !run.stopReason && !stored.halt && completedChecks(stored, run.revision)) {
      stored.verificationRecovery = { pendingId: pending.id, pendingKind: "check", revision: pending.revision, headCommit: run.headCommit, failure };
    } else if (pending?.kind === "check") delete stored.verificationRecovery;
    this.host.commands.get(stored.run.id)?.abort();
    void this.host.invalidatePermissionDecisions(stored, "The team became blocked before the permission request could be answered.").catch(error => console.warn("Team permission invalidation failed while blocking the run.", error));
    if (!["paused", "cancelled"].includes(stored.run.status)) { stored.run.status = "blocked"; stored.halt = "block"; }
    if (run.searches?.length) this.host.searchRuntime.onHalt(stored, "block");
    if (run.deliveryRecovery && run.deliveryRecovery.status !== "complete") {
      run.deliveryRecovery.status = "exhausted";
      if (run.recovery) run.recovery.status = "exhausted";
    }
    const reason = stored.run.stopReason === "deadline" ? "The goal reached its deadline. Active work is being stopped and retained for inspection."
      : stored.run.stopReason === "member-limit" ? "The goal reached this run's agent attempt limit. Active work is being stopped and retained for inspection."
        : error instanceof TeamError ? error.message : genericOperationFailureReason;
    if (!kept) { stored.run.blockCode = code; stored.run.reason = reason; }
    if (this.host.options?.events) stored.ledgerBlockSource = sourceMember?.memberId ?? pending?.source?.memberId;
    this.host.event(stored, reason); this.host.save(stored); this.trackBlocked(stored);
    if (code === "delivery-reconciliation-required" || code === "delivery-recovery-exhausted" || code === "relay-publication-refused") {
      const tracer = this.host.options?.tracer ?? NOOP_TRACER;
      if (tracer.enabled) tracer.record("git-delivery", stored.run.id, "git.blocked", { code });
    }
  }
  trackBlocked(stored: Stored) {
    if (stored.run.status === "blocked") this.host.linear?.updateTeam(stored.run, stored.run.linearTracking === true, this.host.canResume(stored));
  }
}
