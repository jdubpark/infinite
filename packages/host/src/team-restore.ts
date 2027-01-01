import { NOOP_TRACER } from "./conformance/trace.js";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { unsealWith, writeSealed } from "./vault.js";
import type { TeamCommand, TeamMember, TeamPermissionDecision, TeamPermissionRecoveryOutcome, TeamPermissionRecoveryRequest, TeamPermissionRecoveryStep, TeamRun } from "./team-types.js";
import { pruneMemberPromptSections } from "./team-prompts.js";
import { planCredentialRefusal, refusedReportKind } from "./team-plan-credentials.js";
import { TEAM_ROLE_VALUES } from "./team-role.js";
import type { EntryIngestQueue } from "./team-entry-ingest.js";
import type { TeamSaveTracker } from "./team-activity.js";
import { COMMAND_STOP_UNCONFIRMED_REASON, LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON, TeamError } from "./team-workspace.js";
import { preparesAgent, processesCleared, RestoredCommandStops, stopFenced } from "./team-command-fence.js";
import { censusCounts } from "./team-leftover.js";
import { hostProcesses, sameOrUnverifiedBoot, type CensusResult } from "./process-census.js";
import { isReadPoolMember, TeamReadPool } from "./team-read-pool.js";
import { parseReadsState } from "./read-phases.js";
import { sharedReadBasePath, sharedReadStagingPath } from "./scout-workspace.js";
import { activeTeamRun, automaticRecoveryLimit, commitId, deliveredAtRevision, livePermissionRecoveryStatuses, teamRunDirectory, terminalPermissionCoordinator, timestamp, type TeamKernel } from "./team-kernel.js";
import type { TeamDiagnostics } from "./team-diagnostics.js";
import { automaticOperationRecoveryCodes, endedForOwner, interruptedOperationReason, recoverableOperationFailure, recoverableUnattributedResult } from "./team-recovery.js";
import { agentQuestionReason, invalidNoChangeReason } from "./team-consumer.js";
import { automaticRecoveryCodes, completedChecks } from "./team-operations.js";
import { validVerificationRecovery } from "./team-lifecycle.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import type { TeamRegister } from "./team-register.js";
import type { TeamVerdicts } from "./team-verdicts.js";
import type { PendingOperation, Stored, TeamServiceOptions } from "./teams.js";

export const missingAgentReportReason = "An agent exited without a valid structured report. Its task is unresolved.";
const wrongAgentReportReason = "An agent's report does not match its assigned role.";
function roleAcceptsReport(role: TeamMember["role"], kind: NonNullable<TeamMember["report"]>["kind"]) {
  const expected: Record<TeamMember["role"], string[]> = {
    "permission-coordinator": ["permission-decision"], "project-manager": ["plan", "plan-credential-refusal", "explore", "read", "no-change"], scout: ["findings", "read", "read-result", "plan-credential-refusal"],
    implementer: ["result", "escalate"], integrator: ["result"], reviewer: ["review"], delivery: ["delivery", "delivery-repair", "delivery-reconciliation", "pull-request"], "intent-checker": ["intent-check"], evaluator: ["verdict"], judge: ["judgement"],
  };
  return Object.hasOwn(expected, role) && (kind === "question" || kind === "blocked" || expected[role].includes(kind));
}
export const verificationRecoveryReason = "A read-only verification command changed its workspace. Inspect the check evidence before resuming from the recorded integration commit.";
function readWorkspaceRecovery(stored: Stored, pending: PendingOperation) {
  const { run } = stored, { source } = pending;
  if (!stored.prepared || stored.halt || pending.failure || !pending.witness || !source || source.workspace !== "member" ||
      pending.revision !== run.revision || source.headCommit !== run.headCommit || run.stopReason || run.replay ||
      run.permissionsRevokedAt || !["planning", "discovering", "needs-input"].includes(run.status)) return;
  const pool = new TeamReadPool();
  const member = run.members.find(item => item.memberId === source.memberId);
  if (member && (member.runId !== run.id || member.revision !== run.revision || member.role !== source.role ||
      member.cwd !== source.cwd || member.baseCommit !== source.baseCommit || member.status !== "stopped")) return;
  const step = member?.role === "scout" && pool.findMemberStep(run, member.memberId);
  let status: TeamMember["status"] | undefined, directory = source.cwd;
  if (pending.kind === "result") {
    if (!member) return;
    const kind = member.report?.kind === "plan-credential-refusal" ? refusedReportKind(member.report) : member.report?.kind;
    if (kind === "read" && (member.role === "project-manager" || step) ||
        step && (kind === "read-result" || kind === "findings")) status = "reported";
    else if (step && !kind) status = "unavailable";
    else return;
  } else if (pending.kind === "member" && source.role === "scout") {
    const clone = pending.readClone;
    if (!commitId.test(source.baseCommit)) return;
    const shared = sharedReadBasePath(run.workspace, source.baseCommit);
    const validDirectory = (path: string, id: string) => {
      try {
        const staging = sharedReadStagingPath(run.workspace, id);
        return path === staging || path === shared || path === join(run.workspace, "..", "members", id);
      } catch { return false; }
    };
    if (clone) {
      if (!pool.findScoutTask(stored, clone.taskId) || (member ? member.taskId !== clone.taskId : source.memberId !== clone.memberId)) return;
      directory = clone.directory ?? join(run.workspace, "..", "members", clone.memberId);
      if (!validDirectory(directory, clone.memberId)) return;
    }
    if (member) {
      if (!step) return;
      if (pool.nextLeadResume(stored)?.step.memberIds.at(-1) !== member.memberId) status = member.report ? "reported" : "unavailable";
    } else if (source.baseCommit !== run.headCommit || !validDirectory(source.cwd, source.memberId) ||
        !pool.nextReadySteps(stored).length) return;
  } else return;
  return { directory, witness: pending.witness, member, status };
}
const openDecision = (decision: TeamPermissionDecision) => ["pending", "reviewing", "approved"].includes(decision.status);
function obsoletePermissionResult(stored: Stored, pending: PendingOperation) {
  const { run } = stored;
  if (endedForOwner(run) || run.status === "paused" || run.status === "cancelled" || stored.halt === "pause" || stored.halt === "cancel" || pending.kind !== "result" || pending.revision !== run.revision) return undefined;
  const reported = run.members.filter(member => member.revision === pending.revision && member.report && roleAcceptsReport(member.role, member.report.kind));
  const candidates = reported.filter(member => {
    const report = member.report;
    return member.role === "permission-coordinator" &&
      (!pending.source || pending.source.memberId === member.memberId) && report?.kind === "permission-decision" &&
      Boolean(run.permissionDecisions?.some(decision => decision.coordinatorMemberId === member.memberId &&
        (decision.coordinatorSessionId === member.sessionId || decision.coordinatorSessionId === undefined) && decision.id === report.decisionId &&
        decision.revision === member.revision && terminalPermissionCoordinator(run, member)));
  });
  return candidates.length === 1 && (pending.source || reported.length === 1) ? candidates[0] : undefined;
}

export type RestoreHost = Pick<TeamKernel, "records" | "save" | "event"> & {
  readonly searchRuntime: Pick<TeamSearchRuntime, "onHalt">;
  readonly directory: string;
  readonly key: Buffer;
  readonly retiredRunIds: Set<string>;
  readonly activity: Pick<TeamSaveTracker, "seed">;
  readonly entryQueue: Pick<EntryIngestQueue, "add">;
  readonly entryBacklog: Set<string>;
  readonly options: TeamServiceOptions | undefined;
  readonly diag: Pick<TeamDiagnostics, "warnUnexpected">;
  readonly objectiveTests: Pick<TeamRegister, "restore">;
  readonly verdicts: Pick<TeamVerdicts, "restore">;
  recordPermissionRecoveryStep(stored: Stored, request: TeamPermissionRecoveryRequest, step: Omit<TeamPermissionRecoveryStep, "id" | "requestId" | "at" | "execution"> & { at?: string }): void;
  finishPermissionRecovery(stored: Stored, request: TeamPermissionRecoveryRequest, status: TeamPermissionRecoveryOutcome["status"], cause: string, action: string, decision: string, consequence: string, decisionId?: string): void;
  finishLinkedPermissionRecovery(stored: Stored, decision: TeamPermissionDecision, cause: string, action: string, outcome: string, consequence: string): void;
  trackBlocked(stored: Stored): void;
  admitBlockedDeliveryRecovery(stored: Stored): void;
  flushOutbox(stored: Stored, afterGap?: boolean): boolean;
  drainEntries(): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function isRecordWithTimestamps(value: unknown, ...fields: string[]): value is Record<string, unknown> {
  return isRecord(value) && fields.every(field => value[field] === undefined || typeof value[field] === "string");
}
function isOptionalRecordWithTimestamp(value: unknown, field: string): boolean {
  return value === undefined || isRecordWithTimestamps(value, field);
}
function parseRetiredRunIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.some(id => typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)))
    throw new TeamError(409, "invalid-team-retired", "The team deletion history cannot be authenticated.");
  return raw;
}
function isValidMember(value: unknown): boolean {
  return isRecordWithTimestamps(value, "startedAt", "lastActivityAt", "reportedAt", "exitConfirmedAt", "stalledAt")
    && typeof value.memberId === "string"
    && typeof value.role === "string"
    && (TEAM_ROLE_VALUES as readonly string[]).includes(value.role)
    && typeof value.status === "string"
    && typeof value.prompt === "string";
}
function isValidCheck(value: unknown): boolean {
  return isRecordWithTimestamps(value, "startedAt", "finishedAt") && typeof value.status === "string";
}
function isOptionalRecordArray(value: unknown, check: (item: unknown) => boolean = isRecord): boolean {
  return value === undefined || (Array.isArray(value) && value.every(check));
}
function isOptionalRecord(value: unknown): boolean {
  return value === undefined || isRecord(value);
}
function isValidTask(value: unknown): boolean {
  return isRecord(value) && isOptionalRecordArray(value.limitSwitches, item => isRecordWithTimestamps(item, "at"))
    && isOptionalRecordWithTimestamp(value.ownerRating, "at") && isOptionalRecordWithTimestamp(value.escalation, "at");
}
function isValidRevision(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
const pendingKinds = { prepare: true, member: true, result: true, check: true, gate: true } satisfies Record<PendingOperation["kind"], true>;
function isValidPending(value: unknown): boolean {
  return isRecord(value)
    && typeof value.id === "string" && value.id.length > 0
    && typeof value.kind === "string" && Object.hasOwn(pendingKinds, value.kind)
    && isValidRevision(value.revision)
    && (value.prefixed === undefined || typeof value.prefixed === "boolean")
    && (value.readClone === undefined || (value.kind === "member" && isRecord(value.readClone) &&
      typeof value.readClone.memberId === "string" && /^[0-9a-f-]{36}$/i.test(value.readClone.memberId) && typeof value.readClone.taskId === "string" &&
      (value.readClone.directory === undefined || (typeof value.readClone.directory === "string" && value.readClone.directory.trim().length > 0))))
    && (value.source === undefined || (isRecord(value.source) && typeof value.source.memberId === "string"))
    && (value.failure === undefined || (isRecord(value.failure) && typeof value.failure.reason === "string" && typeof value.failure.at === "string"));
}
const storedFields = {
  fingerprint: true, receipts: true, prepared: true, root: true, anchor: true, goalPlanCorrectionRevision: true,
  deliveryReviewLineage: true, deliveryReviewApproval: true, retention: true, census: true, leftover: true,
  outbox: true, ledgerStatus: true, permissionTaskEnded: true, ledgerBlockSource: true, ledgerGap: true,
  pending: true, verificationRecovery: true, halt: true, ownerHalt: true, unfencedAnswers: true, answersMarked: true, unresolvedSupersedeWarned: true,
  deliveryAttempt: true, continuationHead: true, checkHead: true, checkObservations: true, source: true,
  handoffPolicy: true, goalExtensions: true, ratings: true, ledgerReplaces: true, objectiveRecord: true,
  objectiveNotice: true, intentCheck: true, register: true, verdict: true, reviewIntake: true, memberPromptSections: true,
  readFindings: true, readSpecs: true, relayProfileDigest: true, relayIsolationDigest: true, relayAuthorityDigest: true, damagedReads: true,
} satisfies Record<Exclude<keyof Stored, "run">, true>;

function parseStoredTeam(expectedId: string): (raw: unknown) => Stored {
  return (raw: unknown): Stored => {
    if (!isRecord(raw) || !isRecord(raw.run) || !isRecord(raw.receipts)) {
      throw new TeamError(409, "invalid-team-record", "A team record cannot be authenticated.");
    }
    const { run } = raw;
    if (
      run.id !== expectedId
      || typeof run.projectId !== "string"
      || typeof run.title !== "string"
      || typeof run.objective !== "string"
      || typeof run.status !== "string"
      || typeof run.createdAt !== "string"
      || typeof run.updatedAt !== "string"
      || !isRecordWithTimestamps(run, "lastActivityAt", "permissionsRevokedAt", "routingRevokedAt", "workspaceRemovedAt")
      || !isValidRevision(run.revision)
      || !Array.isArray(run.members) || !run.members.every(isValidMember)
      || !Array.isArray(run.checks) || !run.checks.every(isValidCheck)
      || !Array.isArray(run.tasks) || !run.tasks.every(isValidTask)
      || !Array.isArray(run.events) || !run.events.every(item => isRecordWithTimestamps(item, "at"))
      || !Array.isArray(run.decisions) || !run.decisions.every(item => isRecordWithTimestamps(item, "createdAt", "answeredAt"))
      || !Array.isArray(run.steering) || !run.steering.every(item => isRecordWithTimestamps(item, "at"))
      || !isOptionalRecordArray(run.permissionDecisions, d => isRecord(d) && (d.id === undefined || typeof d.id === "string") && typeof d.status === "string")
      || !(run.permissionRecovery === undefined || (isRecord(run.permissionRecovery) && Array.isArray(run.permissionRecovery.requests) && run.permissionRecovery.requests.every(r => isRecord(r) && typeof r.id === "string" && typeof r.status === "string")))
      || !isOptionalRecordArray(run.reviewFeedback, item => isRecordWithTimestamps(item, "receivedAt"))
      || !isOptionalRecordArray(run.continuations, item => isRecordWithTimestamps(item, "at"))
      || !isOptionalRecordWithTimestamp(run.discovery, "completedAt")
      || !isOptionalRecordWithTimestamp(run.deliveryReceipt, "reportedAt")
      || !isOptionalRecordWithTimestamp(run.pullRequest, "reportedAt")
      || !isOptionalRecordWithTimestamp(run.observedPullRequest, "reportedAt")
      || !isOptionalRecordWithTimestamp(run.changes, "recordedAt")
      || !isOptionalRecordWithTimestamp(run.assessment, "at")
      || !isOptionalRecord(run.blackboard) || !isOptionalRecord(run.linear)
      || (run.publication !== undefined && !(isRecordWithTimestamps(run.publication, "publishedAt") && isOptionalRecordWithTimestamp(run.publication.failure, "at")))
      || (run.publicationIntent !== undefined && !(isRecordWithTimestamps(run.publicationIntent, "startedAt")
        && typeof run.publicationIntent.operationId === "string"
        && typeof run.publicationIntent.repository === "string"
        && typeof run.publicationIntent.branch === "string"
        && typeof run.publicationIntent.commit === "string"
        && (run.publicationIntent.expectedRemoteCommit === undefined
          || run.publicationIntent.expectedRemoteCommit === null
          || typeof run.publicationIntent.expectedRemoteCommit === "string")))
      || (run.recovery !== undefined && !(isRecord(run.recovery) && isRecordWithTimestamps(run.recovery.source, "at") && typeof run.recovery.source.reason === "string"))
      || (raw.pending !== undefined && !isValidPending(raw.pending))
      || ![raw.census, raw.verificationRecovery, raw.memberPromptSections, raw.readFindings, raw.readSpecs].every(isOptionalRecord)
      || (raw.unfencedAnswers !== undefined && !(Array.isArray(raw.unfencedAnswers) && raw.unfencedAnswers.every(id => typeof id === "string")))
      || !isOptionalRecordArray(raw.outbox)
    ) {
      throw new TeamError(409, "invalid-team-record", "A team record cannot be authenticated.");
    }
    const stored = Object.fromEntries(Object.entries(raw).filter(([key, value]) => Object.hasOwn(storedFields, key) && value !== undefined));
    stored.run = Object.fromEntries(Object.entries(run).filter(([key]) => key !== "__proto__" && key !== "constructor" && key !== "prototype"));
    return stored as Stored;
  };
}

export class TeamRestore {
  private readonly stops = new RestoredCommandStops(() => this.host.options?.now?.() ?? Date.now());
  private readonly restoredReads = new WeakSet<PendingOperation>();
  constructor(private readonly host: RestoreHost) {}
  private interruptReview(stored: Stored, decision: TeamPermissionDecision) {
    decision.status = "stale";
    decision.reason = "The host restarted during a team operation. Review this request with the user.";
    this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason, "restore-after-restart", "do-not-replay",
      "No permission answer was sent; execution is unknown.");
    this.host.save(stored);
  }
  private dispositionObsoletePermissionResult(stored: Stored) {
    stored.pending = undefined;
    stored.halt = undefined;
    stored.run.status = "planning"; stored.run.reason = undefined; stored.run.blockCode = undefined;
    delete stored.census;
    this.host.event(stored, "A retained permission-review result was dispositioned because its one-shot decision is already terminal. Its report and unavailable session record remain in history; no permission answer or report was replayed.");
    this.host.save(stored);
  }
  private setAsideDamagedReads(stored: Stored) {
    const { run } = stored, value: unknown = run.reads;
    if (value === undefined) return;
    const parsed = parseReadsState(value);
    if (parsed.ok) return;
    const planNeedsReads = !run.tasks.length && run.members.some(member => member.revision === run.revision && Object.hasOwn(stored.readSpecs ?? {}, member.memberId));
    stored.damagedReads = { ...(planNeedsReads ? { planRevision: run.revision } : {}), error: parsed.error, value };
    run.setAsideReadAttempts = run.members.filter(isReadPoolMember).length;
    delete run.reads;
    this.host.event(stored, "The saved record of this team's read requests is damaged. The host set it aside and kept a copy with the team.");
  }
  async resumeReadWorkspace(stored: Stored, prefix: TeamCommand | undefined) {
    if (stored.pending?.witness && this.restoredReads.has(stored.pending) && !readWorkspaceRecovery(stored, stored.pending)) {
      this.restoredReads.delete(stored.pending);
      this.stops.remember(stored.pending, stored.pending.prefixed ?? true);
    }
    const settledThisTick = await this.stops.settle(stored, prefix, this.host);
    const pending = stored.pending;
    if (pending && obsoletePermissionResult(stored, pending)) {
      if (!pending.witness || processesCleared(stored)) {
        this.dispositionObsoletePermissionResult(stored);
        return;
      }
      if (settledThisTick) return;
      let census: CensusResult;
      if (pending.prefixed && !prefix) census = { ok: false, problem: "prefix-removed" };
      else {
        try { census = await (this.host.options?.processes ?? hostProcesses).census(pending.witness, teamRunDirectory(stored.run.workspace), prefix); }
        catch (error) { this.host.diag.warnUnexpected("obsolete-permission-census", error); return; }
      }
      if (stored.pending !== pending || !obsoletePermissionResult(stored, pending)) return;
      const found = censusCounts(census);
      const counts = found.state === "ended" && (pending.prefixed ?? Boolean(prefix)) && pending.recording && sameOrUnverifiedBoot(pending.witness.boot)
        ? { state: "unknown" as const, detail: "The host restarted while starting a wrapped command, before all its processes were recorded." } : found;
      if (counts.state !== "ended" && !(counts.state === "unknown" && pending.processesEnded)) {
        if (stored.census?.pendingId !== pending.id || stored.census.state !== counts.state) {
          stored.census = { pendingId: pending.id, at: timestamp(), ...counts };
          this.host.event(stored, "The host is waiting for the interrupted permission-review workspace operation to end.");
          this.host.save(stored);
        }
        return;
      }
      this.dispositionObsoletePermissionResult(stored);
      return;
    }
    const recovery = pending && readWorkspaceRecovery(stored, pending);
    if (!pending || !recovery) return;
    let census: CensusResult;
    if (pending.prefixed && !prefix) census = { ok: false, problem: "prefix-removed" };
    else {
      try { census = await (this.host.options?.processes ?? hostProcesses).census(recovery.witness, recovery.directory, prefix); }
      catch (error) { this.host.diag.warnUnexpected("read-workspace-census", error); return; }
    }
    if (stored.pending !== pending || !readWorkspaceRecovery(stored, pending)) return;
    const found = censusCounts(census);
    const counts = found.state === "ended" && (pending.prefixed ?? Boolean(prefix)) && pending.recording && sameOrUnverifiedBoot(recovery.witness.boot)
      ? { state: "unknown" as const, detail: "The host restarted while starting a wrapped command, before all its processes were recorded." } : found;
    if (counts.state !== "ended" && !(counts.state === "unknown" && pending.processesEnded)) {
      if (stored.census?.pendingId !== pending.id || stored.census.state !== counts.state) {
        stored.census = { pendingId: pending.id, at: timestamp(), ...counts };
        this.host.event(stored, "The host is waiting for the interrupted read-only workspace operation to end.");
        this.host.save(stored);
      }
      return;
    }
    if (recovery.member && recovery.status) recovery.member.status = recovery.status;
    stored.pending = undefined;
    if (stored.census?.pendingId === pending.id) delete stored.census;
    this.host.event(stored, pending.kind === "member" ? "The host will prepare the scout's read-only workspace again." : "The host will check the read-only workspace again before continuing the assignment.");
    this.host.save(stored);
  }
  restore() {
    const retiredPath = join(this.host.directory, "retired.sealed");
    try {
      const retired = unsealWith(this.host.key, "team:retired", readFileSync(retiredPath, "utf8"), parseRetiredRunIds);
      for (const id of retired.slice(-2000)) this.host.retiredRunIds.add(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        if (error instanceof TeamError) throw error;
        throw new TeamError(409, "invalid-team-retired", "The team deletion history cannot be authenticated.");
      }
    }
    for (const file of readdirSync(this.host.directory).filter(name => /^[a-f0-9-]{36}\.sealed$/.test(name))) {
      const id = file.slice(0, -7);
      const stored = unsealWith(this.host.key, `team:${id}`, readFileSync(join(this.host.directory, file), "utf8"), parseStoredTeam(id));
      pruneMemberPromptSections(stored, stored.run.members); this.host.records.set(id, stored); this.host.activity.seed(stored);
      const tracer = this.host.options?.tracer ?? NOOP_TRACER;
      if (tracer.enabled) tracer.record("git-delivery", id, "git.attempt-observed", {
        present: Boolean(stored.deliveryAttempt),
        memberId: stored.deliveryAttempt?.memberId ?? null,
        head: stored.deliveryAttempt?.headCommit ?? null,
      });
      if (this.host.options?.events && stored.ledgerStatus === undefined) stored.ledgerStatus = stored.run.status;
      let screened = false;
      for (const member of stored.run.members) {
        if (member.report?.kind !== "plan" || member.status === "stopped") continue;
        const refusal = planCredentialRefusal(member.report);
        if (refusal) { member.report = refusal; screened = true; }
      }
      if (screened) this.host.save(stored);
      this.setAsideDamagedReads(stored);
      if (stored.run.blackboard?.tools === true) for (const member of stored.run.members) if (member.entryTools === true) this.host.entryQueue.add(stored.run.id, member.memberId);
      for (const request of stored.run.permissionRecovery?.requests ?? []) if (request.status === "expanding" &&
          (request.expansion?.status === "intent" || request.expansion?.status === "uncertain")) {
        request.expansion.status = "uncertain";
        request.status = "interrupted";
        const cause = "The host restarted with an unresolved display-expansion intent; the keystroke will not be replayed.";
        this.host.recordPermissionRecoveryStep(stored, request, { cause, action: "expand-display", decision: "do-not-replay", consequence: "The prompt remains unanswered and requires fresh owner or coordinator inspection." });
        this.host.finishPermissionRecovery(stored, request, "interrupted", cause, "expand-display", "do-not-replay", "The prompt remains unanswered; no provider command execution was observed.");
        this.host.event(stored, cause);
        this.host.save(stored);
      }
      if (stored.run.parallelismCeiling === undefined && !stored.run.missionId &&
          !["cancelled", "ready-for-review", "merged", "no-change"].includes(stored.run.status)) {
        const ceiling = stored.run.handoff ? 2 : 4;
        const previous = stored.run.parallelism;
        stored.run.parallelismCeiling = ceiling;
        stored.run.parallelism = ceiling;
        this.host.event(stored, `Legacy worker capacity was moved to agent management: ${previous} to ${ceiling} (capacity ceiling ${ceiling}).`);
        this.host.save(stored);
      }
      if (!stored.pending && !stored.prepared && stored.run.members.length === 0 &&
          !["cancelled", "merged", "no-change", "ready-for-review", "blocked"].includes(stored.run.status)) {
        stored.run.status = "blocked"; stored.halt = "block";
        stored.run.reason = "The host restarted before this team's workspace was prepared. Start a new team.";
        this.host.event(stored, stored.run.reason);
        this.host.save(stored); this.host.trackBlocked(stored);
      }
      const openReceipts = stored.run.checkReceipts?.filter(receipt => receipt.finishedAt === undefined) ?? [];
      if (openReceipts.length) {
        for (const receipt of openReceipts) Object.assign(receipt, { finishedAt: timestamp(), outcome: "stopped", reason: "The host restarted while the checks were running." });
        this.host.save(stored);
      }
      if (stored.pending) {
        stored.run.checks = stored.run.checks.map(check => check.status === "running" ? { ...check, status: "interrupted", finishedAt: timestamp() } : check);
        const pending = stored.pending, run = stored.run, interruptedInFlight = !pending.failure || pending.failure.code === "preparation-interrupted";
        const interruptedReview = interruptedInFlight && pending.kind === "result" && pending.source?.role === "permission-coordinator"
          ? run.permissionDecisions?.find(decision => decision.coordinatorMemberId === pending.source!.memberId && openDecision(decision)) : undefined;
        if (interruptedReview) this.interruptReview(stored, interruptedReview);
        const resumingRead = Boolean(readWorkspaceRecovery(stored, pending));
        const recoverableMarker = validVerificationRecovery(stored);
        const legacyGuardFailure = run.reason === LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON;
        const legacyCompletedCheck = run.status === "blocked" && legacyGuardFailure && pending.kind === "check" &&
          pending.revision === run.revision && Boolean(run.headCommit && commitId.test(run.headCommit)) && stored.checkHead !== run.headCommit &&
          !stored.deliveryAttempt && !run.deliveryReceipt && !run.stopReason && completedChecks(stored, run.revision);
        if (stored.run.status === "paused") {
          stored.halt = "pause";
          if (interruptedInFlight && preparesAgent(pending))
            pending.failure = { code: "preparation-interrupted", reason: "The host restarted while it prepared an agent for a paused team.", at: timestamp() };
          this.host.event(stored, "The host restarted with an unresolved operation from a paused team. The pause remains in effect and the intent will not be replayed.");
        } else if (stored.run.status === "cancelled") {
          stored.halt = "cancel";
          this.host.event(stored, "The host restarted with an unresolved operation from a cancelled team. The intent remains retained and will not be replayed.");
        } else if (stopFenced(stored)) {
          run.status = "blocked";
          stored.halt = "block";
          run.reason ??= COMMAND_STOP_UNCONFIRMED_REASON;
          this.host.event(stored, "The host restarted while a configured command it had stopped may still run. The run keeps its reason and its record of that operation's processes.");
        } else if (pending.kind === "member" && pending.failure?.code === "team-setup-failed") {
          run.status = "blocked"; stored.halt = "block";
          run.reason ??= pending.failure.reason; run.blockCode = pending.failure.code;
        } else if (resumingRead) {
          this.host.event(stored, "The host will check for remaining processes before resuming the read-only workspace operation.");
        } else if (obsoletePermissionResult(stored, pending)) {
          if (!pending.witness || processesCleared(stored)) {
            this.dispositionObsoletePermissionResult(stored);
          } else {
            stored.halt = "block";
            run.status = "planning"; run.reason = undefined; run.blockCode = undefined;
            this.host.event(stored, "The host will check for remaining processes before dispositioning the terminal permission-review result.");
          }
        } else if (recoverableOperationFailure(stored, pending) || recoverableUnattributedResult(stored, pending)) {
          const sourceMember = recoverableOperationFailure(stored, pending);
          if (!pending.failure) pending.failure = {
            code: run.blockCode && automaticOperationRecoveryCodes.has(run.blockCode) ? run.blockCode : "unattributed-result",
            reason: run.reason ?? "The host restarted with a result intent that has no member provenance. All original reports and workspaces are retained for coordinator diagnosis.",
            at: timestamp(),
          };
          pending.failure.code ??= run.blockCode && automaticOperationRecoveryCodes.has(run.blockCode) ? run.blockCode : "unattributed-result";
          const source = { code: pending.failure.code, memberId: sourceMember?.memberId ?? "unattributed", revision: pending.revision,
            ...(sourceMember?.report ? { reportKind: sourceMember.report.kind } : {}),
            reason: pending.failure.reason, at: pending.failure.at };
          const attempts = run.recovery?.attempts ?? 0;
          const reserved = run.recovery?.status === "stopping" && run.recovery.source.revision === pending.revision &&
            run.recovery.source.memberId === source.memberId && run.recovery.source.code === source.code;
          if (reserved) {
            run.status = "planning"; stored.halt = "block"; run.reason = run.recovery!.source.reason; run.blockCode = run.recovery!.source.code;
            this.host.event(stored, "The persisted automatic recovery reservation was restored without consuming another attempt.");
          } else if (attempts < automaticRecoveryLimit) {
            run.recovery = { attempts: attempts + 1, status: "stopping", source };
            run.status = "planning"; stored.halt = "block"; run.reason = source.reason; run.blockCode = source.code;
            this.host.event(stored, "The project manager will diagnose the retained result intent after write-capable members are confirmed stopped.");
          } else {
            run.recovery = { attempts, status: "exhausted", source };
            run.status = "blocked"; stored.halt = "block"; run.reason = interruptedOperationReason; run.blockCode = source.code;
          }
          this.host.save(stored);
        } else if (recoverableMarker || legacyCompletedCheck) {
          if (!recoverableMarker) stored.verificationRecovery = {
            pendingId: pending.id, pendingKind: "check", revision: pending.revision, headCommit: run.headCommit!, failure: "legacy-completed-check",
          };
          run.status = "blocked"; stored.halt = "block";
          run.reason ??= verificationRecoveryReason;
          this.host.event(stored, "The host restarted with a completed verification operation. Its rejected evidence and original integration workspace were preserved for review.");
        } else if (endedForOwner(run)) {
          stored.halt = "block";
        } else {
          stored.run.status = "blocked"; stored.halt = "block";
          stored.run.reason = interruptedOperationReason;
          stored.run.blockCode = undefined;
          delete stored.verificationRecovery;
          this.host.event(stored, stored.run.reason);
        }
        if (stored.halt && run.searches?.length) this.host.searchRuntime.onHalt(stored, stored.halt);
        if (stored.pending === pending && pending.witness) {
          if (interruptedInFlight) {
            if (resumingRead) this.restoredReads.add(pending);
            else this.stops.remember(pending, (pending.source?.role === "permission-coordinator" || ["paused", "blocked", "cancelled"].includes(run.status)) && (pending.prefixed ?? true));
          } else if (stopFenced(stored) && !processesCleared(stored)) {
            this.stops.remember(pending, pending.prefixed ?? true, false);
          }
        }
        this.host.save(stored); this.host.trackBlocked(stored);
      }
      if (!stored.answersMarked) {
        const uncertain = (stored.run.permissionDecisions ?? []).filter(decision => decision.status === "uncertain").map(decision => decision.id).filter((id): id is string => typeof id === "string");
        stored.answersMarked = true;
        if (uncertain.length) {
          stored.unfencedAnswers = [...new Set([...(stored.unfencedAnswers ?? []), ...uncertain])];
          this.host.save(stored);
        }
      }
      for (const decision of stored.run.permissionDecisions ?? []) if (decision.status === "answering") {
        decision.status = "uncertain";
        if (typeof decision.id === "string") stored.unfencedAnswers = [...new Set([...(stored.unfencedAnswers ?? []), decision.id])];
        decision.reason = "The host restarted while an answer was in flight. Inspect the target session before taking any further action.";
        this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason, "restore-after-restart", "answer-state-uncertain",
          "The target session must be inspected before any further action.");
        this.host.event(stored, decision.reason);
        this.host.save(stored);
      }
      for (const decision of stored.run.permissionDecisions ?? []) if (openDecision(decision) &&
          (stored.pending || decision.recoveryRequestId && stored.run.permissionRecovery?.requests.some(request => request.id === decision.recoveryRequestId)))
        this.interruptReview(stored, decision);
      for (const decision of stored.run.permissionDecisions ?? []) if (["pending", "reviewing", "approved"].includes(decision.status) &&
          (stored.run.members.find(member => member.memberId === decision.targetMemberId)?.provider ?? stored.run.provider) === "codex") {
        decision.status = "stale";
        decision.reason = "Codex requests are always yours to answer.";
        this.host.finishLinkedPermissionRecovery(stored, decision, decision.reason, "restore-after-restart", "do-not-replay",
          "No permission answer was sent; execution is unknown.");
        this.host.save(stored);
      }
      for (const request of stored.run.permissionRecovery?.requests ?? []) if (livePermissionRecoveryStatuses.has(request.status)) {
        const cause = "The host restarted during permission recovery; the retained operation will not be replayed.";
        this.host.recordPermissionRecoveryStep(stored, request, { cause, action: "restore-after-restart", decision: "do-not-replay", consequence: "The provider request remains unanswered and requires fresh owner review." });
        this.host.finishPermissionRecovery(stored, request, "interrupted", cause, "restore-after-restart", "do-not-replay", "No permission answer was sent; execution is unknown.", request.latestDecisionId);
        this.host.save(stored);
      }
      for (const decision of stored.run.permissionDecisions ?? []) if (!decision.authorityHash && ["pending", "reviewing", "approved"].includes(decision.status)) {
        decision.status = "stale";
        decision.reason = "Recorded before owner authority was pinned; the request is reviewed again under the current owner direction.";
        this.host.save(stored);
      }
      this.recoverLegacyBlocked(stored);
      this.host.admitBlockedDeliveryRecovery(stored);
    }
    if (this.host.options?.events) for (const stored of this.host.records.values()) if (stored.outbox?.length || stored.run.relayApplied || stored.run.searches?.length) this.host.flushOutbox(stored);
    if (this.host.options?.entries) {
      for (const stored of this.host.records.values()) if (activeTeamRun(stored.run.status)) this.host.entryBacklog.add(stored.run.id);
      for (const stored of this.host.records.values()) this.host.entryBacklog.add(stored.run.id);
      this.host.drainEntries();
    }
    this.host.objectiveTests.restore(this.host.records.values()); this.host.verdicts.restore(this.host.records.values());
  }
  recoverLegacyBlocked(stored: Stored) {
    const run = stored.run, code = run.blockCode;
    if (run.status !== "blocked" || stored.run.recovery || !stored.prepared || stored.pending || stored.deliveryAttempt ||
        run.deliveryReceipt || deliveredAtRevision(run) || endedForOwner(run) || run.handoff || run.stopReason || run.permissionsRevokedAt ||
        run.linearTracking && run.linear?.status !== "synced" ||
        (run.permissionDecisions ?? []).some(decision => ["pending", "reviewing", "approved", "answering", "escalated", "uncertain"].includes(decision.status)) ||
        !code || !automaticRecoveryCodes.has(code)) return;
    if (code === "invalid-no-change" && (run.headCommit !== run.baseCommit || run.tasks.some(task => task.status === "integrated"))) return;
    const candidates = run.members.filter(member => member.revision === run.revision && member.status === "stopped" &&
      member.role !== "delivery" && member.role !== "permission-coordinator" && (
        code === "agent-blocked" ? member.report?.kind === "blocked" && member.report.summary === run.reason :
          code === "agent-question" ? member.report?.kind === "question" && agentQuestionReason(member.role, member.report) === run.reason :
            code === "missing-agent-report" ? member.report === undefined && run.reason === missingAgentReportReason :
              code === "invalid-no-change" ? member.role === "project-manager" && member.report?.kind === "no-change" && run.reason === invalidNoChangeReason :
                code === "wrong-agent-report" ? Boolean(member.report && !roleAcceptsReport(member.role, member.report.kind)) && run.reason === wrongAgentReportReason : false));
    if (candidates.length !== 1) return;
    const source = candidates[0]!;
    const reason = run.reason ?? "The recorded agent report requires a corrected plan.";
    run.recovery = { attempts: 1, status: "stopping", source: { code, memberId: source.memberId, revision: source.revision,
      ...(source.report ? { reportKind: source.report.kind } : {}), reason, at: timestamp() } };
    run.status = "planning"; stored.halt = "block";
    this.host.event(stored, `The project manager will diagnose the retained ${code} report from ${source.title} after confirming all members stopped.`);
    this.host.save(stored);
  }
  hasRecordFile(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return false;
    try {
      lstatSync(join(this.host.directory, `${id}.sealed`));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }
  sealedRun(id: string): TeamRun | undefined {
    try { return unsealWith(this.host.key, `team:${id}`, readFileSync(join(this.host.directory, `${id}.sealed`), "utf8"), parseStoredTeam(id)).run; }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") this.host.diag.warnUnexpected("sealed-run", error); return undefined; }
  }
  persistRetiredRunId(id: string) {
    const ids = [...this.host.retiredRunIds].filter(item => item !== id);
    ids.push(id);
    if (ids.length > 2000) ids.splice(0, ids.length - 2000);
    writeSealed(join(this.host.directory, "retired.sealed"), this.host.key, "team:retired", ids);
    this.host.retiredRunIds.clear();
    for (const item of ids) this.host.retiredRunIds.add(item);
  }
}
