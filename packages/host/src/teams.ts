import type { ConnectorSource } from "./mcp-types.js";
import { runMayOverlapWindow, snapshotRepairRun, type RepairMetricsRun, type RepairRunFilter } from "./repair-metrics.js";
import { runMayHaveInterruptedWork, snapshotInterruptedRun, type InterruptedRunFilter, type InterruptedTaskRun } from "./interrupted-task-metrics.js";
import type { HandoffPolicy, TeamHandoffContext } from "./handoff-types.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Config, Provider, Session } from "./types.js";
import type { Manager } from "./manager.js";
import type { HostProcesses } from "./process-census.js";
import type { PendingOperation, OperationCensus } from "./team-state-schemas.js";
import type { StoredLeftover } from "./team-leftover.js";
import { writeSealed } from "./vault.js";
import type { AttentionState, Prompt } from "@infinite/attention";
import { clearStopRefusedReason, evaluateStallRecovery, MEMBER_STALL_REASON, StopRefusalBackoff, type LivePromptRef } from "./stall-recovery.js";
import { PERMISSION_AGENT_REASON, PERMISSION_REVIEW_REASON, PROVIDER_INPUT_REASON } from "./team-wait-reasons.js";
import { teamContinueSchema, teamDeliveryReconcileSchema, teamVerificationReconcileSchema, type CreateTeam, type TeamContinue, type TeamGoalContext, type TeamLineup, type TeamMember, type TeamMemberRetire, type TeamParallelism, type TeamProcessesEnded, type TeamRun, type TeamTask, type TeamView, type TeamVerificationReconcile, type TeamDeliveryReconcile, memberLimit, type SteeringSource } from "./team-types.js";
import { storedWithPrunedPromptSections, type StoredMemberPromptSections } from "./team-prompts.js";
import { reviewedObservationsOf } from "./check-observations.js";
import type { UsageService } from "./usage-service.js";
import type { EvidenceStore } from "./evidence/store.js";
import { applyFuseReason } from "./fuse/rules.js";
import type { FuseAdmission, FuseCheck, FuseGate } from "./fuse/types.js";
import { KeyedQueue, PendingCreates, mapConcurrent } from "./keyed-queue.js";
import type { CaptureSink } from "./eval-types.js";
import type { HaltCovers, HaltHeldBy, HaltMark, HaltOutcome } from "./halt/rules.js";
import type { EventOutbox, OutboxEvent } from "./evidence/outbox.js";
import type { Blackboard } from "./evidence/blackboard.js";
import type { RoutingRecorder } from "./routing-recorder.js";
import { ScheduledEntryQueue, TeamScheduler, TeamSessionReconciliation } from "./team-scheduler.js";
import { appendRunEvent as runEvent, type ReplacementCause } from "./run-events.js";
import type { TeamListItem } from "./team-list.js";
import { projectCheckpoint } from "./team-project-hooks.js";
import { TeamSaveTracker } from "./team-activity.js";
import { ProviderLimits } from "./provider-limits.js";
import type { LinearService } from "./linear.js";
import type { Readings } from "./readings.js";
import type { ProjectSourceService } from "./project-source.js";
import type { RepositoryGraphs } from "./repository-graphs.js";
import { TeamError, assertTeamPath, ensureDefaultTeamRoot, ensureHostDirectory } from "./team-workspace.js";
import { CommandFence, commandStopReasons } from "./team-command-fence.js";
import { failedChecksReplaced, recordCheckCorrection, runInTheWay } from "./check-correction.js";
import type { VolumeUsage } from "./storage.js";
import type { PermissionAgentServices } from "./permission-agent-types.js";
import { activeMember, activeTeamRun, assignment, damagedReadStateReason, digest, timestamp } from "./team-kernel.js";
import type { PermissionHost } from "./team-permission-agent.js";
import { TeamPermissionReview } from "./team-permission-review.js";
import { teamRetentionState, TeamRetention, type RetentionHost } from "./team-retention.js";
import { RelayDelivery, type DeliveryAttempt } from "./relay-delivery.js";
import { TeamPublisher, type PublisherHost } from "./team-publisher.js";
import { TeamDiagnostics, TrackedTaskSet, type TeamDiagnosticsSnapshot } from "./team-diagnostics.js";
import { TeamReviewFeedback, type ReviewFeedbackHost } from "./team-review-feedback.js";
import type { ReviewIntake } from "./review-feedback.js";
import { TeamRecovery, reconciledLiveGateReason, type RecoveryHost } from "./team-recovery.js";
import { TeamConsumer, checkSpriteFailedReason, checkTimeoutReason, type ConsumerHost } from "./team-consumer.js";
import { assessRelay, relayCalibration, relayReadiness, type CalibrationRequest } from "./goal-relay-launch.js";
import { TeamCreator, assertTeamExecutionIdentity, missingRunExecutionIdentity, teamExecutionIdentityRequiredReason, type CreatorHost } from "./team-creator.js";
import { TeamMutations, runtimeUnavailableReason, type MutationsHost } from "./team-mutations.js";
import { TeamLauncher, clock, holdsWorkerSlot, type LauncherHost } from "./team-launcher.js";
import { TeamReadPool, type ReadStepFinding, type ReadStepSpec } from "./team-read-pool.js";
import { TeamSearchRuntime } from "./team-search-runtime.js";
import { createTeamSearchHost } from "./team-search-host.js";
import { TeamOperations, type OperationRecorder, type OperationsHost } from "./team-operations.js";
import { TeamLifecycle, receiptDigest, type LifecycleHost } from "./team-lifecycle.js";
import { TeamStepper, type StepperHost } from "./team-stepper.js";
import { TeamRestore, type RestoreHost } from "./team-restore.js";
import { TeamViews, type ViewsHost } from "./team-views.js";
import { TeamOutbox, type OutboxHost } from "./team-outbox.js";
export { checkSpriteFailedReason, checkTimeoutReason };
export { repeatedCheckFailureReason } from "./team-consumer.js";
import { runObjectiveView, type ObjectiveUnavailable } from "./objective-runs.js";
import { TeamIntent, type GoalRecordPort, type IntentCheckState } from "./team-intent.js";
import { TeamRegister, type RegisterState } from "./team-register.js";
import { TeamReplay, type JudgeCreate, type ReplayCreate, type ReplayLaunchGate, type ReplayState } from "./team-replay.js";
import { assertReviewedDelivery, type DeliveryReviewApproval, type DeliveryReviewLineage } from "./delivery-review.js";
import { projectMissionChild, type MissionProgressChild } from "./mission-progress.js";
export { applyTeamBriefTitle } from "./team-planning.js";
import { TeamVerdicts, type VerdictState } from "./team-verdicts.js";
import type { DeliveryFact } from "./verdict-types.js";
import { SpriteMemberWork } from "./sprites/member-work.js";
import type { SpritesService } from "./sprites/service.js";
import type { ConformanceTracer } from "./conformance/trace.js";
export { TeamError } from "./team-workspace.js"; export { changeIndex } from "./team-changes.js";
import { lookupSealedEntityOperation, matchOrMigrateSealedReceipt, putSealedReceipt, type SealedReceiptEntry } from "./operation-receipt-helpers.js";
import { publishTeamPostCommit, type WorkChangeBus } from "./work-change-wiring.js";

export type Mutation = { requestId: string; revision: number; text: string };
export type VerificationMutation = TeamVerificationReconcile;
export type Action = { requestId: string; revision: number };
export type StartInProject = <T>(projectId: string, start: () => Promise<T>) => Promise<T>;
export type MissionReservationLookup = (projectId: string, exceptMissionId?: string) => string | undefined;
export type TeamServiceOptions = {
  processes?: HostProcesses;
  source?: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> & Partial<Pick<ProjectSourceService, "onTick">>;
  graphs?: Pick<RepositoryGraphs, "refresh">;
  onMerged?: (projectId: string) => void;
  ownerActive?: (run: TeamRun) => boolean;
  now?: () => number;
  memberWorkCommandTimeoutMs?: number;
  memberWorkPushTimeoutMs?: number;
  memberWorkCommandStopGraceMs?: number;
  volumeUsage?: (path: string) => Promise<VolumeUsage>;
  events?: EventOutbox;
  entries?: Blackboard;
  capture?: CaptureSink; memory?: (run: TeamRun) => string | undefined; tracer?: ConformanceTracer;
  delivery?: (runId: string, head: string, since: string) => DeliveryFact | undefined; replayLaunchGate?: ReplayLaunchGate;
  sprites?: SpritesService; changeBus?: WorkChangeBus; audit?: { store: import("./evidence/store.js").EvidenceStore; chain: import("./evidence/audit-chain.js").AuditChain; gate: import("./audit/types.js").AuditGate; noteChainLag?: (source?: string) => void; clearChainLag?: (source: string) => void };
};
export type RetentionState = { status: TeamRun["status"]; statusAt: string; integratedAt: Record<string, string>; removalErrors: Record<string, string[]>; retryAt?: Record<string, string>;
  evidenceHeldAt?: string };
const REVIEW_QUIET_WINDOW_MS = 5 * 60_000;
export type { PendingOperation } from "./team-state-schemas.js";
export type Stored = {
  run: TeamRun; fingerprint: string; receipts: Record<string, SealedReceiptEntry>; prepared: boolean; root?: string; anchor?: string;
  goalPlanCorrectionRevision?: number; relayProfileDigest?: string; relayIsolationDigest?: string; relayAuthorityDigest?: string | null;
  deliveryReviewLineage?: DeliveryReviewLineage;
  deliveryReviewApproval?: DeliveryReviewApproval;
  retention?: RetentionState;
  census?: OperationCensus;
  leftover?: StoredLeftover;
  outbox?: OutboxEvent[];
  ledgerStatus?: TeamRun["status"];
  permissionTaskEnded?: true;
  ledgerBlockSource?: string;
  ledgerGap?: { dropped: number; firstAt: string };
  pending?: PendingOperation;
  verificationRecovery?: { pendingId: string; pendingKind: "check"; revision: number; headCommit: string; failure: "setup-changed-files" | "verification-changed-files" | "legacy-completed-check" };
  halt?: "pause" | "cancel" | "steer" | "block";
  ownerHalt?: { haltId?: string; reason: string; waiting?: true; resumeStage?: TeamRun["status"] };
  unfencedAnswers?: string[];
  answersMarked?: true; unresolvedSupersedeWarned?: true;
  deliveryAttempt?: DeliveryAttempt;
  continuationHead?: { revision: number; headCommit: string };
  checkHead?: string;
  checkObservations?: unknown;
  source?: { path: string; head?: string; startCommit?: string };
  handoffPolicy?: HandoffPolicy;
  goalExtensions?: Record<string, { deadlineAt: string; ceilingAt: string }>;
  ratings?: Record<string, { fingerprint: string; result: TeamTask["ownerRating"]; target?: { kind: "task" | "scout" | "read"; revision: number; taskId: string; memberId?: string; findingKey?: string } }>;
  ledgerReplaces?: Record<string, { memberId: string; cause: ReplacementCause }>;
  objectiveRecord?: unknown; objectiveNotice?: ObjectiveUnavailable; intentCheck?: IntentCheckState; register?: RegisterState;
  verdict?: VerdictState; reviewIntake?: ReviewIntake; memberPromptSections?: Record<string, StoredMemberPromptSections>; readFindings?: Record<string, ReadStepFinding>; readSpecs?: Record<string, Record<string, ReadStepSpec>>;
  damagedReads?: { planRevision?: number; error: string; value: unknown };
};
export const providerInputReason = PROVIDER_INPUT_REASON;
const permissionReviewReason = PERMISSION_REVIEW_REASON;
const permissionAgentReason = PERMISSION_AGENT_REASON;
export const memberStateReasons: ReadonlySet<string> = new Set([runtimeUnavailableReason, permissionReviewReason, permissionAgentReason, providerInputReason]);
export const memberTimeLimitReason = "An agent exceeded its one-hour runtime limit. Its workspace was preserved.";
export const memberStallReason = MEMBER_STALL_REASON;
export const commandLeftoverEvent = "A configured command exited while a process it started still held its output. The host judged the command by its exit code and neither waited for that process nor stopped it. It keeps this run's directories until a process census finds none of that command's processes.";

export function blockedTeamCanResume(input: {
  status: string;
  reason?: string;
  pending: boolean;
  deliveryAttempt: boolean;
  deliveryReceipt: boolean;
  prepared: boolean;
  stopReason?: string;
  linearStatus?: string;
  verificationRecovery?: boolean;
}): boolean {
  return input.status === "blocked"
    && (input.verificationRecovery === true || input.reason === memberStallReason || input.reason === memberTimeLimitReason || input.reason === checkTimeoutReason || input.reason === checkSpriteFailedReason || input.reason === reconciledLiveGateReason || input.reason === damagedReadStateReason || input.reason === teamExecutionIdentityRequiredReason || commandStopReasons.has(input.reason ?? ""))
    && input.prepared
    && !input.pending
    && !input.deliveryAttempt
    && !input.deliveryReceipt
    && !input.stopReason
    && input.linearStatus !== "blocked";
}
export class TeamService {
  private readonly records = new Map<string, Stored>();
  private readonly activity = new TeamSaveTracker(stored => projectCheckpoint(stored, this.consumer, this.config.teams?.retention));
  private readonly retiredRunIds = new Set<string>();
  private readonly queues = new KeyedQueue();
  private readonly pendingCreates = new PendingCreates();
  private readonly diag = new TeamDiagnostics(() => this.options?.now?.() ?? Date.now());
  private readonly activeTicks = new TrackedTaskSet<Promise<unknown>>(() => this.diag.idle.bump());
  private closed = false;
  private readonly entryBacklog = new Set<string>();
  private readonly entryQueue = new ScheduledEntryQueue(this.activeTicks);
  private readonly commands = new Map<string, AbortController>();
  private readonly recorders = new Map<string, OperationRecorder>();
  private readonly sampleTimers = new Set<NodeJS.Timeout>();
  private readonly fence = new CommandFence(this.retentionHost(), (stored, pending) => this.recorderOf(stored, pending));
  private readonly memberWork: SpriteMemberWork;
  private readonly retention = new TeamRetention(this.retentionHost());
  readonly relayDelivery = new RelayDelivery(this.launcherHost());
  private readonly publisher = new TeamPublisher(this.publisherHost());
  private readonly recovery = new TeamRecovery(this.recoveryHost());
  private readonly consumer = new TeamConsumer(this.consumerHost());
  private readonly creator = new TeamCreator(this.creatorHost());
  private readonly mutations = new TeamMutations(this.mutationsHost());
  private readonly launcher = new TeamLauncher(this.launcherHost());
  private readonly operations = new TeamOperations(this.operationsHost());
  private readonly lifecycle = new TeamLifecycle(this.lifecycleHost());
  private readonly stepper = new TeamStepper(this.stepperHost());
  private readonly restore = new TeamRestore(this.restoreHost());
  private readonly views = new TeamViews(this.viewsHost());
  private readonly outbox = new TeamOutbox(this.outboxHost((id, task) =>
    this.entryQueue.track(id, this.enqueue(id, task))));
  readonly permissions = new TeamPermissionReview(this.permissionHost());
  private readonly reviewFeedback = new TeamReviewFeedback((service => ({ get records() { return new Map([...service.records].filter(([, stored]) => !missingRunExecutionIdentity(service.config, stored.run))); }, get config() { return service.config; },
    get key() { return service.key; }, get directory() { return service.directory; }, save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
    enqueue: (runId, task) => service.enqueue(runId, task), steer: (id, input, source, censusReuseMs) => service.steer(id, input, source, censusReuseMs), held: projectId => Boolean(service.fuse?.held?.([projectId])),
    now: () => service.options?.now?.() ?? Date.now(), block: (stored, error) => service.block(stored, error), step: stored => service.step(stored),
    rebuildDeliveryPrompts: stored => service.rebuildDeliveryPrompts(stored) }) satisfies ReviewFeedbackHost)(this));
  private readonly directory: string;
  private usage?: UsageService;
  private evidence?: EvidenceStore;
  private router?: RoutingRecorder;
  private fuse?: FuseGate;
  private missionReservations?: MissionReservationLookup;
  private readonly limits: ProviderLimits;
  private readonly replays = new TeamReplay({ config: () => this.config, emit: (s, k, keys, ids, data) => this.emit(s as Stored, k, keys, ids, data), save: s => this.save(s as Stored), cancel: s => this.enqueue((s as Stored).run.id, () => this.stopRun(s as Stored, "cancel")), sessionStatus: async id => (await this.manager.state(id).catch(() => undefined))?.status, activeMember,
    prepare: (s, o, p) => this.prepareMember(s as Stored, "judge", undefined, undefined, o, p),
    operation: (s, p, c, m) => this.operation(s as Stored, "result", p, c, m) });
  readonly readPool = new TeamReadPool();
  private readonly intentChecks = new TeamIntent({ readPool: this.readPool, prepare: (s, r, f, o, p) => this.prepareMember(s as Stored, r, undefined, f, o, p), consume: (s, m) => this.consume(s as Stored, m), operation: (s, p, c, m) => this.operation(s as Stored, "result", p, c, m), save: s => this.save(s as Stored), event: (s, t) => this.event(s as Stored, t), block: (s, e, m) => this.block(s as Stored, e, m), project: run => this.config.projects.find(project => project.id === run.projectId), limited: () => this.limits.limited(this.currentDate()), prefix: () => this.config.teams?.commandPrefix });
  readonly objectiveTests = new TeamRegister({ holder: id => this.records.get(id), configured: run => this.config.projects.find(project => project.id === run.projectId)?.team?.checks ?? [], workspace: s => { try { assertTeamExecutionIdentity(this.config, (s as Stored).run); this.assertRunPath(s as Stored, s.run.workspace); return s.run.workspace; } catch { return undefined; } }, enqueue: (runId, work) => this.enqueue(runId, work), save: s => this.save(s as Stored), event: (s, text) => this.event(s as Stored, text), prefix: () => this.config.teams?.commandPrefix, now: timestamp });
  readonly verdicts = new TeamVerdicts({ holder: id => this.records.get(id), prepare: (s, o, p, f) => this.prepareMember(s as Stored, "evaluator", undefined, undefined, o, p, f), consume: (s, m) => this.consume(s as Stored, m), operation: (s, p, c, m) => this.operation(s as Stored, "result", p, c, m), save: s => this.save(s as Stored), delivery: (runId, head, since) => this.options?.delivery?.(runId, head, since), event: (s, t) => this.event(s as Stored, t), emit: (s, d) => this.emitWith(s as Stored, "verdict.recorded", [d.verdictId], { revision: s.verdict?.revision ?? s.run.revision }, () => d), configured: run => this.config.projects.find(project => project.id === run.projectId)?.team?.checks ?? [], limited: () => this.limits.limited(this.currentDate()), prefix: () => this.config.teams?.commandPrefix, register: this.objectiveTests, now: timestamp, uuid: randomUUID });
  readonly searchRuntime: TeamSearchRuntime = ((service: TeamService): TeamSearchRuntime => new TeamSearchRuntime(createTeamSearchHost({ get memberWork() { return service.memberWork; }, get config() { return service.config; }, get manager() { return service.manager; }, get closed() { return service.closed; }, nowMs: () => service.options?.now?.() ?? Date.now(), currentDate: () => service.currentDate(), limited: () => service.limits.limited(service.currentDate()), requiredChecks: run => service.requiredChecks(run), prefixFor: run => service.prefixFor(run),
    freeSessionSlots: () => service.sessions.freeSessionSlots(service.records.values(), service.config.maxSessions),
    activeWorkerCount: run => run.members.filter(m => holdsWorkerSlot(m, run.revision)).length, enqueue: (id, fn) => service.enqueue(id, fn), save: h => service.save(h as Stored), event: (h, t) => service.event(h as Stored, t), block: (h, e, m) => service.block(h as Stored, e, m), stopped: m => service.stopped(m), assertRunPath: (h, p) => service.assertRunPath(h as Stored, p), isPending: h => Boolean((h as Stored).pending), isHalted: h => Boolean((h as Stored).halt || ["paused", "cancelled", "blocked"].includes(h.run.status)),
    isExploratoryStart: (r, t) => Boolean(service.router?.isExploratoryStart(r, t)), startCandidateIds: (r, t) => service.router?.startCandidateIds(r, t) ?? [],
    get sprites() { return service.options?.sprites; }, hasLaunch: member => service.hasLaunch(member),
    operation: (h, k, p, c, m, w, s) => s ? service.operations.operation(h as Stored, k, p, c, m, w, s) : service.operation(h as Stored, k, p, c, m, w),
    prepareChallengers: (h, launch) => service.launcher.prepareChallengers(h as Stored, launch), recordIntegrated: (h, m, task, data) => service.consumer.applyTaskIntegration(h as Stored, m, task, data), onReleaseResult: (h, m) => service.consume(h as Stored, m), runtime: () => service.searchRuntime }),
    (holder, e) => service.emit(holder as Stored, e.kind, e.keyParts, e.ids, e.data)))(this);
  private readonly stopBackoff = new StopRefusalBackoff();
  private readonly sessions = new TeamSessionReconciliation();
  constructor(private readonly config: Config, private readonly key: Buffer, private readonly manager: Manager, private readonly startInProject: StartInProject, private readonly linear?: LinearService, private readonly titler?: Pick<Readings, "requestTitle">, private readonly options?: TeamServiceOptions) {
    this.memberWork = new SpriteMemberWork(options?.sprites, run => this.prefixFor(run), config.teams?.retention?.memberMinutes, options?.now, this.retentionHost());
    this.directory = join(config.stateDir, "teams");
    this.limits = new ProviderLimits(join(config.stateDir, "provider-limits.sealed"), key);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.retention.findMemberTraces();
    this.restore.restore();
    if (options?.sprites) { this.memberWork.bind(options.sprites); manager.useSpriteWorkers?.(this.outboxHost()); }
  }
  useUsage(service: UsageService) { this.usage = service; } useEvidence(store: EvidenceStore) { this.evidence = store; this.searchRuntime.useEvidence(store, this.records.values()); }
  useMissionReservations(lookup: MissionReservationLookup) { this.missionReservations = lookup; } useRouter(router: RoutingRecorder) { this.router = router; }
  useMissionReviews(destination: Parameters<TeamReviewFeedback["useMissions"]>[0]) { return this.reviewFeedback.useMissions(destination); } useFuse(fuse: FuseGate) { this.fuse = fuse; }
  lookupOperation(id: string, operationId: string, expectedDigest?: string, callerSubject?: string, callerRole?: string, mode?: "lookup" | "mutation") { const s = this.records.get(id); return lookupSealedEntityOperation({ targetKind: "team", targetId: id, operationId, expectedDigest, callerSubject, callerRole, mode, record: s ? { id: s.run.id, revision: s.run.revision, createdAt: s.run.createdAt, updatedAt: s.run.updatedAt, fingerprint: s.fingerprint, receipts: s.receipts } : undefined }); }
  findOperationTarget(opId: string) { const k = opId.toLowerCase(); for (const [id, s] of this.records) if (id.toLowerCase() === k || Object.keys(s.receipts ?? {}).some(r => r.toLowerCase() === k)) return { kind: "team" as const, id: id.toLowerCase() }; return undefined; }
  useGoalRecords(port: GoalRecordPort) { this.intentChecks.goals = port; this.objectiveTests.goals = port; this.verdicts.goals = port; this.searchRuntime.goals = port; this.verdicts.restore(this.records.values()); }
  private fuseWait(stored: Stored, result: FuseCheck | FuseAdmission): boolean {
    const keeps = memberStateReasons.has(stored.run.reason ?? "");
    const fuse = applyFuseReason(keeps ? {} : stored.run, result);
    if (!keeps && fuse.changed) this.save(stored);
    return fuse.wait;
  }
  hasRecordFile(id: string) { return this.restore.hasRecordFile(id); }
  readRunForEntries(id: string): TeamRun | undefined { if (!this.hasRecordFile(id)) return undefined; const run = this.records.get(id)?.run ?? this.sealedRun(id); return run && !run.replay && run.id === id ? run : undefined; }
  private currentDate() { return new Date(this.options?.now?.() ?? Date.now()); }
  diagnostics(): TeamDiagnosticsSnapshot { return this.diag.snapshot(); }
  providerLimits() { return this.limits.active(this.currentDate()); } providerLimitHistory() { return this.limits.history(this.currentDate()); } onLimitsChanged(listener: () => void) { this.limits.onChanged(listener); }
  private confirmed(id: string): Promise<void> {
    const run = this.records.get(id)?.run;
    if (!this.linear || !run || !(run.linearTracking || run.linear)) return Promise.resolve();
    return this.linear.confirmTeam(id).then(() => undefined, () => undefined);
  }
  private enqueue<T>(runId: string, task: () => T | Promise<T>): Promise<T> { this.diag.idle.bump(); return this.queues.enqueue(runId, task); }
  private record(id: string) {
    const stored = this.records.get(id);
    if (!stored) throw new TeamError(404, "team-not-found", "This team does not exist.");
    return stored;
  }
  private retentionNow() { return new Date(this.options?.now?.() ?? Date.now()).toISOString(); }
  private retentionState(stored: Stored) { return teamRetentionState(stored, () => this.retentionNow()); }
  private assertRunPath(stored: Stored, path: string, create = false) {
    const root = stored.root ?? this.config.teams?.workspaceDir;
    if (!root) throw new TeamError(409, "invalid-workspace", "The team workspace is outside its configured root.");
    if (!stored.anchor && root !== this.config.teams?.workspaceDir && !(stored.run.replay && root === this.replays.root()))
      throw new TeamError(409, "team-root-unsafe", "A team root outside the configured workspace directory requires a trusted anchor.");
    const canonical = stored.anchor ? ensureHostDirectory(stored.anchor, root, 0o750, create) : stored.run.replay ? this.replays.canonicalRoot() : ensureDefaultTeamRoot(root, create);
    assertTeamPath(canonical, path); return canonical;
  }
  private viewsHost(): ViewsHost {
    const service = this;
    return {
      get records() { return service.records; },
      get commands() { return service.commands; },
      get config() { return service.config; },
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      get linear() { return service.linear; },
      get usage() { return service.usage; },
      get limits() { return service.limits; },
      get publisher() { return service.publisher; },
      saveVersion: id => service.activity.version(id),
      currentDate: () => service.currentDate(),
      visible: id => service.visible(id), failedChecksReplaced: stored => failedChecksReplaced(stored, run => service.verificationCommands(run)),
      agentEligible: stored => service.agentEligible(stored), agentServes: stored => service.agentServes(stored),
    };
  }
  private canResume(...args: Parameters<TeamViews["canResume"]>) { return this.views.canResume(...args); }
  private canContinue(...args: Parameters<TeamViews["canContinue"]>) { return this.views.canContinue(...args); }
  private permissionRecoveryHistory(...args: Parameters<TeamViews["permissionRecoveryHistory"]>) { return this.views.permissionRecoveryHistory(...args); }
  private view(stored: Stored) { return this.views.view(stored); }
  private save(stored: Stored) {
    const retention = this.retentionState(stored);
    if (this.options?.events) this.emitStatusEvents(stored, retention.statusAt);
    this.endPermissionTask(stored);
    if (!missingRunExecutionIdentity(this.config, stored.run)) this.objectiveTests.mark(stored);
    const wrote = this.activity.commit(stored, () => writeSealed(join(this.directory, `${stored.run.id}.sealed`), this.key, `team:${stored.run.id}`, storedWithPrunedPromptSections(stored)), timestamp, this.records);
    if (wrote) publishTeamPostCommit(this.options?.changeBus, stored.run);
    if (this.options?.events && (wrote || stored.outbox?.length)) this.flushOutbox(stored);
    if (wrote || this.entryBacklog.has(stored.run.id) && this.options?.entries?.retryable()) this.mirrorEntries(stored.run);
  }
  private outboxHost(enqueue: OutboxHost["enqueue"] = (id, task) => this.enqueue(id, task)): OutboxHost {
    const service = this;
    return {
      get records() { return service.records; },
      get manager() { return service.manager; },
      get closed() { return service.closed; },
      save: stored => service.save(stored),
      event: (stored, text) => service.event(stored, text),
      enqueue,
      get options() { return service.options; },
      get entryBacklog() { return service.entryBacklog; },
      get entryQueue() { return service.entryQueue; },
      get deletingRuns() { return service.retention.deletingRuns; },
      get diag() { return service.diag; },
      get objectiveTests() { return service.objectiveTests; }, get stopBackoff() { return service.stopBackoff; }, get searchRuntime() { return service.searchRuntime; },
      sealedRun: id => service.sealedRun(id),
    };
  }
  private mirrorEntries(...args: Parameters<TeamOutbox["mirrorEntries"]>) { return this.outbox.mirrorEntries(...args); }
  private drainEntries(...args: Parameters<TeamOutbox["drainEntries"]>) { return this.outbox.drainEntries(...args); }
  ingestEntries() { return this.outbox.ingestEntries(); }
  private ingestEntriesAsync(...args: Parameters<TeamOutbox["ingestEntriesAsync"]>) { return this.outbox.ingestEntriesAsync(...args); }
  private sealedRun(...args: Parameters<TeamRestore["sealedRun"]>) { return this.restore.sealedRun(...args); }
  private emitStatusEvents(...args: Parameters<TeamOutbox["emitStatusEvents"]>) { return this.outbox.emitStatusEvents(...args); }
  private emit(...args: Parameters<TeamOutbox["emit"]>) { return this.outbox.emit(...args); }
  private emitWith(...args: Parameters<TeamOutbox["emitWith"]>) { return this.outbox.emitWith(...args); }
  private captureIntegrated(...args: Parameters<TeamOutbox["captureIntegrated"]>) { return this.outbox.captureIntegrated(...args); }
  private captureApproved(...args: Parameters<TeamOutbox["captureApproved"]>) { return this.outbox.captureApproved(...args); }
  private linkReplacement(...args: Parameters<TeamOutbox["linkReplacement"]>) { return this.outbox.linkReplacement(...args); }
  private memberStopped(...args: Parameters<TeamOutbox["memberStopped"]>) { return this.outbox.memberStopped(...args); }
  private flushOutbox(...args: Parameters<TeamOutbox["flushOutbox"]>) { return this.outbox.flushOutbox(...args); }
  private event(stored: Stored, text: string) { runEvent(stored.run, text); }
  private noteLeftover(...args: Parameters<TeamOutbox["noteLeftover"]>) { return this.outbox.noteLeftover(...args); }
  list(): TeamView[] { return [...this.records.values()].filter(stored => !stored.run.replay).map(record => this.view(record)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  listItems(): TeamListItem[] { return [...this.records.values()].filter(stored => !stored.run.replay).map(record => this.views.listItem(record)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  understandingRecords() { return [...this.records.values()].filter(stored => !stored.run.replay).map(stored => structuredClone(stored.run)); }
  outcomeBackfillContext(runId: string) { const s = this.records.get(runId); return s && !s.run.replay ? { readFindings: structuredClone(s.readFindings), ratings: structuredClone(s.ratings) } : undefined; }
  repairMetricsRuns(filter?: RepairRunFilter): RepairMetricsRun[] { return [...this.records.values()].flatMap(stored => runMayOverlapWindow(stored.run, filter) ? [snapshotRepairRun(stored.run)] : []); }
  interruptedTaskRuns(filter?: InterruptedRunFilter): InterruptedTaskRun[] { return [...this.records.values()].flatMap(stored => runMayHaveInterruptedWork(stored.run, filter) ? [snapshotInterruptedRun(stored.run)] : []); }
  pendingOperation(runId: string): boolean { return Boolean(this.records.get(runId)?.pending); }
  understandingOwnsSession(runId: string, memberId: string, sessionId: string, projectId: string): boolean { const stored = this.records.get(runId); return Boolean(stored && stored.run.projectId === projectId && stored.run.members.some(member => member.memberId === memberId && member.sessionId === sessionId && member.runId === runId)); }
  statuses() { return [...this.records.values()].filter(stored => !stored.run.replay).map(stored => ({ id: stored.run.id, title: stored.run.title, status: stored.run.status, reason: stored.run.reason, resumable: this.canResume(stored) && !stored.run.goal && !stored.run.missionId, goal: Boolean(stored.run.goal), mission: Boolean(stored.run.missionId), ...(stored.run.autonomy ? { autonomy: stored.run.autonomy } : {}) })); }
  decisionQueueCandidates() { return this.views.decisionQueueCandidates(); }
  decisionQueueSessionOrigin(runId: string, role: string) { const run = this.records.get(runId)?.run; return run && { id: run.id, title: run.title, role }; }
  promptAssignment(sessionId: string, prompt: Prompt) { return this.views.promptAssignment(sessionId, prompt); }
  promptOwner(sessionId: string, prompt: Prompt): "coordinator" | "user" | "undecided" { return this.promptAssignment(sessionId, prompt).owner; }
  missionIdOf(id: string): string | undefined { return this.record(id).run.missionId; }
  goalIdOf(id: string): string | undefined { return this.records.get(id)?.run.goal?.id; }
  assessmentOf(id: string): Pick<TeamRun, "revision" | "assessment"> | undefined {
    const run = this.records.get(id)?.run;
    return run === undefined ? undefined : { revision: run.revision, assessment: run.assessment };
  }
  async settleReceipts(): Promise<string[]> {
    if (this.closed) return [];
    const ids = [...this.records.keys()];
    const settled = await mapConcurrent(ids, 16, id => this.enqueue(id, () => {
      const stored = this.records.get(id);
      if (!stored || this.closed) return false;
      try { return this.verdicts.settleReceipt(stored); } catch { return false; }
    }));
    return ids.filter((_, index) => settled[index]);
  }
  reviewedObservations(id: string) { return reviewedObservationsOf(this.records.get(id)); }
  reviewedMetricBounds(id: string, head?: string) { return this.objectiveTests.reviewedBounds(id, head); }
  hasDeliveryAttempt(id: string): boolean { return Boolean(this.records.get(id)?.deliveryAttempt); }
  ensureMissionCapacityCeiling(id: string, missionId: string, ceiling: number): number | undefined {
    if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling > 4)
      throw new TeamError(409, "team-parallelism-limit", "The assigned worker capacity ceiling must be between one and the host limit.");
    const stored = this.record(id), run = stored.run;
    if (run.missionId !== missionId) return undefined;
    if (["cancelled", "ready-for-review", "merged", "no-change"].includes(run.status)) return undefined;
    if (run.parallelismCeiling === ceiling && run.parallelism <= ceiling) return run.parallelism;
    const previousCeiling = run.parallelismCeiling;
    const previous = run.parallelism;
    run.parallelismCeiling = ceiling;
    if (run.parallelism > ceiling) run.parallelism = ceiling;
    this.event(stored, `Mission capacity was reconciled from ceiling ${previousCeiling ?? "unset"} to ${ceiling}; the worker limit is ${previous} to ${run.parallelism}.`);
    this.save(stored);
    return run.parallelism;
  }
  get(id: string): TeamView { return this.view(this.visible(id)); }
  missionProgressChild(teamId: string, missionId: string, projectId: string): MissionProgressChild { const run = this.records.get(teamId)?.run; return run && !run.replay && run.id === teamId ? projectMissionChild(run, missionId, projectId) : { kind: "missing" }; }
  objectiveRecord(id: string, version?: number) { return runObjectiveView(this.visible(id), version); }
  private visible(id: string) { const stored = this.record(id); if (stored.run.replay) throw new TeamError(404, "team-not-found", "This team does not exist."); return stored; }
  private prefixFor(run: TeamRun) { return this.replays.prefixFor(run, this.config.teams?.commandPrefix); }
  createForReplay(input: ReplayCreate | JudgeCreate): Promise<{ runId: string }> { return this.enqueue(input.trialId, () => {
    const existing = this.records.get(input.trialId); if (existing) return { runId: existing.run.id };
    const stored: Stored = { run: this.replays.seed(input, timestamp()), fingerprint: digest(input), receipts: {}, prepared: true, root: this.replays.root() };
    this.records.set(stored.run.id, stored); this.replays.created(stored, input); this.save(stored); return { runId: stored.run.id }; }); }
  replayState(trialId: string): Promise<ReplayState | undefined> { return this.enqueue(trialId, () => this.replays.state(this.records.get(trialId))); }
  endReplay(trialId: string, ending: "timeout" | "void-owner" | "void-host"): Promise<void> { return this.enqueue(trialId, () => { const stored = this.records.get(trialId); if (stored?.run.replay) this.replays.end(stored, ending); }); }
  forgetReplay(trialId: string): Promise<boolean> { return this.enqueue(trialId, async () => { const stored = this.records.get(trialId); if (!stored) return true; if (!stored.run.replay || !this.replays.forgettable(stored)) return false; await this.retention.deleteRecord(stored, true); this.records.delete(trialId); return true; }); }
  replayIds(): string[] { return [...this.records.values()].filter(stored => stored.run.replay).map(stored => stored.run.id); }

  private retentionHost(): RetentionHost {
    const service = this;
    return {
      block: (stored, error, member) => service.block(stored, error, member),
      get records() { return service.records; },
      get commands() { return service.commands; },
      get manager() { return service.manager; },
      get config() { return service.config; },
      get closed() { return service.closed; },
      save: stored => service.save(stored),
      event: (stored, text) => service.event(stored, text),
      record: id => service.record(id),
      visible: id => service.visible(id),
      enqueue: (runId, task) => service.enqueue(runId, task),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      get options() { return service.options; },
      get directory() { return service.directory; },
      get recorders() { return service.recorders; }, get memberWork() { return service.memberWork; },
      get entryBacklog() { return service.entryBacklog; },
      get entryQueue() { return service.entryQueue; },
      get evidence() { return service.evidence; },
      view: stored => service.view(stored),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      flushOutbox: (stored, afterGap) => service.flushOutbox(stored, afterGap),
      persistRetiredRunId: id => service.persistRetiredRunId(id),
      retentionNow: () => service.retentionNow(),
      retentionState: stored => service.retentionState(stored),
      publicationTarget: stored => service.publicationTarget(stored),
      needsPublication: stored => service.needsPublication(stored),
      startPublication: stored => service.startPublication(stored),
      refreshOperationCensus: (stored, force, withLeftover) => service.fence.refresh(stored, force, withLeftover),
      get fence() { return service.fence; },
      closeStaleBlockedRun: (stored, hours) => service.closeStaleBlockedRun(stored, hours),
      onBackgroundTask: () => service.diag.idle.bump(),
    };
  }
  private get removingRuns() { return this.retention.removingRuns; }
  private get removalTasks() { return this.retention.removalTasks; }
  private get memberWorkSaveTasks() { return this.retention.memberWorkSaveTasks; }
  async removeRun(id: string): Promise<TeamView> { const stored = this.records.get(id); if (stored) assertTeamExecutionIdentity(this.config, stored.run); return this.retention.removeRun(id); }
  private retire(stored: Stored) { return missingRunExecutionIdentity(this.config, stored.run) ? Promise.resolve() : this.retention.retire(stored); }

  private publisherHost(): PublisherHost {
    const service = this;
    return {
      get records() { return service.records; }, get config() { return service.config; },
      get options() { return service.options; }, get relayDelivery() { return service.relayDelivery; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      enqueue: (runId, task) => service.enqueue(runId, task),
      retentionNow: () => service.retentionNow(),
      onBackgroundTask: () => service.diag.idle.bump(),
    };
  }
  private get publicationTasks() { return this.publisher.publicationTasks; }
  private publishHeadsEnabled(...args: Parameters<TeamPublisher["publishHeadsEnabled"]>) { return this.publisher.publishHeadsEnabled(...args); }
  private publicationTarget(...args: Parameters<TeamPublisher["publicationTarget"]>) { return this.publisher.publicationTarget(...args); }
  private needsPublication(...args: Parameters<TeamPublisher["needsPublication"]>) { return this.publisher.needsPublication(...args); }
  private publicationGate(stored: Stored, role: TeamMember["role"]) { return missingRunExecutionIdentity(this.config, stored.run) ? false : this.publisher.publicationGate(stored, role); }
  private startPublication(stored: Stored) { return missingRunExecutionIdentity(this.config, stored.run) ? false : this.publisher.startPublication(stored); }
  private restoreHost(): RestoreHost {
    const service = this;
    return {
      get records() { return service.records; },
      save: stored => service.save(stored),
      event: (stored, text) => service.event(stored, text),
      get directory() { return service.directory; },
      get key() { return service.key; },
      get retiredRunIds() { return service.retiredRunIds; }, get searchRuntime() { return service.searchRuntime; },
      get activity() { return service.activity; },
      get entryQueue() { return service.entryQueue; },
      get entryBacklog() { return service.entryBacklog; },
      get options() { return service.options; },
      get diag() { return service.diag; },
      get objectiveTests() { return { restore: (holders: Parameters<TeamRegister["restore"]>[0]) => service.objectiveTests.restore([...holders].filter(holder => !missingRunExecutionIdentity(service.config, holder.run))) }; },
      get verdicts() { return service.verdicts; },
      recordPermissionRecoveryStep: (stored, request, step) => service.recordPermissionRecoveryStep(stored, request, step),
      finishPermissionRecovery: (stored, request, status, cause, action, decision, consequence, decisionId) => service.finishPermissionRecovery(stored, request, status, cause, action, decision, consequence, decisionId),
      finishLinkedPermissionRecovery: (stored, decision, cause, action, outcome, consequence) => service.finishLinkedPermissionRecovery(stored, decision, cause, action, outcome, consequence),
      trackBlocked: stored => service.trackBlocked(stored),
      admitBlockedDeliveryRecovery: stored => service.admitBlockedDeliveryRecovery(stored),
      flushOutbox: (stored, afterGap) => service.flushOutbox(stored, afterGap),
      drainEntries: () => service.drainEntries(),
    };
  }
  private persistRetiredRunId(...args: Parameters<TeamRestore["persistRetiredRunId"]>) { return this.restore.persistRetiredRunId(...args); }
  rateTask(id: string, taskId: string, input: { requestId: string; score: number; note?: string; expectedRevision?: number }) { return this.mutations.rateTask(id, taskId, input); }
  async bundle(id: string) { assertTeamExecutionIdentity(this.config, this.visible(id).run); return this.views.bundle(id); }
  private activeRuns(projectId: string) { return [...this.records.values()].filter(({ run }) => !run.replay && run.projectId === projectId && activeTeamRun(run.status)); }
  activeForProject(projectId: string) { return this.activeRuns(projectId).length > 0; }
  correctionBlocker(projectId: string) { return runInTheWay(this.activeRuns(projectId)); }
  checksCorrected(projectId: string, changed: string) { recordCheckCorrection(this.activeRuns(projectId), changed, { event: (stored, text) => this.event(stored, text), save: stored => this.save(stored) }); }
  projectHolders(projectId: string): Pick<TeamView, "id" | "projectId" | "status" | "reason" | "missionId">[] { return [...this.records.values()].flatMap(({ run }) => !run.replay && run.projectId === projectId && activeTeamRun(run.status) ? [{ id: run.id, projectId: run.projectId, status: run.status, ...(run.reason ? { reason: run.reason } : {}), ...(run.missionId ? { missionId: run.missionId } : {}) }] : []); }
  isActiveRun(id: string) { const stored = this.records.get(id); return Boolean(stored && activeTeamRun(stored.run.status)); }
  private creatorHost(): CreatorHost {
    const service = this;
    return {
      get records() { return service.records; }, get relayPermissions() { return service.permissions; }, get config() { return service.config; }, get closed() { return service.closed; }, get manager() { return service.manager; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      record: id => service.record(id), enqueue: (runId, task) => service.enqueue(runId, task),
      operation: (stored, kind, perform, complete, sourceMember, sourceWorkspace) => service.operation(stored, kind, perform, complete, sourceMember, sourceWorkspace),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      get options() { return service.options; }, get diag() { return service.diag; }, get router() { return service.router; },
      get titler() { return service.titler; }, get missionReservations() { return service.missionReservations; },
      get startInProject() { return service.startInProject; }, get queues() { return service.queues; },
      get pendingCreates() { return service.pendingCreates; }, get retiredRunIds() { return service.retiredRunIds; },
      get removingRuns() { return service.removingRuns; },
      activeForProject: projectId => service.activeForProject(projectId),
      ensureMissionCapacityCeiling: (id, missionId, ceiling) => service.ensureMissionCapacityCeiling(id, missionId, ceiling),
      view: stored => service.view(stored),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      noteLeftover: (stored, result) => service.noteLeftover(stored, result),
    };
  }
  create(request: CreateTeam): Promise<TeamView> { return this.creator.create(request); }
  relayCalibration(input: CalibrationRequest) { return relayCalibration(input, this.config, this.records, this.searchRuntime, this.permissions); }
  relayReadiness(projectId: string) { return relayReadiness({ config: this.config, projectId, relayPermissions: this.permissions, sprites: this.options?.sprites, entries: this.options?.entries, projectContexts: this.manager.projectContexts }); }
  assessRelay(input: Parameters<typeof assessRelay>[0]) {
    return assessRelay(input, { config: this.config, relayPermissions: this.permissions, records: this.records, sprites: this.options?.sprites, projectContexts: this.manager.projectContexts, exploratory: (run, task) => this.searchRuntime.exploratory(run, task) });
  }
  createForGoal(...args: Parameters<TeamCreator["createForGoal"]>) { return this.creator.createForGoal(...args); }
  createForMission(request: CreateTeam, missionId: string, lineup: TeamLineup, options: { baseRunId?: string; parallelismCeiling?: number; linearTracking?: boolean; requestSource?: ConnectorSource } = {}): Promise<TeamView> { return this.creator.createForMission(request, missionId, lineup, options); }
  assertHandoffPolicy(policy: HandoffPolicy, sourceProvider?: Provider, started = false) { return this.creator ? this.creator.assertHandoffPolicy(policy, sourceProvider, started) : TeamCreator.prototype.assertHandoffPolicy.call({ host: this } as never, policy, sourceProvider, started); }
  createForHandoff(request: CreateTeam, handoff: TeamHandoffContext, policy: HandoffPolicy): Promise<TeamView> { return this.creator.createForHandoff(request, handoff, policy); }
  private replay(stored: Stored, operation: string, body: Action | Mutation | TeamContinue | TeamParallelism | VerificationMutation) {
    return matchOrMigrateSealedReceipt(stored.receipts, body.requestId, receiptDigest({ operation, ...body }), operation, stored.run.revision, "This request ID belongs to a different team action.", () => this.save(stored));
  }
  private mutation(stored: Stored, operation: string, body: Action | Mutation | TeamContinue | TeamParallelism | VerificationMutation) {
    const fingerprint = this.admit(stored, operation, body);
    if (fingerprint) this.recordReceipt(stored, body.requestId, fingerprint, operation);
    return fingerprint !== undefined;
  }
  private admit(stored: Stored, operation: string, body: Action | Mutation | TeamContinue | TeamParallelism | VerificationMutation) {
    const fingerprint = receiptDigest({ operation, ...body });
    if (matchOrMigrateSealedReceipt(stored.receipts, body.requestId, fingerprint, operation, stored.run.revision, "This request ID belongs to a different team action.", () => this.save(stored))) return undefined;
    if (body.revision !== stored.run.revision) throw new TeamError(409, "stale-team-revision", "The team changed. Refresh it before sending this action.");
    if (stored.run.status === "cancelled") throw new TeamError(409, "team-cancelled", "This team has been cancelled.");
    return fingerprint;
  }
  private recordReceipt(stored: Stored, requestId: string, fingerprint: string, action = "mutation") {
    putSealedReceipt(stored.receipts, requestId, { digest: fingerprint, action, revision: stored.run.revision, at: timestamp() });
    stored.ownerHalt = undefined;
  }
  steer(id: string, input: Mutation, source?: SteeringSource, censusReuseMs = 0) { return this.mutations.steer(id, input, source, censusReuseMs); }

  private recoveryHost(): RecoveryHost {
    const service = this;
    return {
      get memberWork() { return service.memberWork; },
      get commands() { return service.commands; }, get config() { return service.config; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      record: id => service.record(id), enqueue: (runId, task) => service.enqueue(runId, task),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      get manager() { return service.manager; }, hasLaunch: member => service.hasLaunch(member), stopped: member => service.stopped(member),
      get linear() { return service.linear; }, get removingRuns() { return service.removingRuns; }, get sprites() { return service.options?.sprites; }, get options() { return service.options; },
      confirmed: id => service.confirmed(id), replay: (stored, operation, body) => service.replay(stored, operation, body),
      mutation: (stored, operation, body) => service.mutation(stored, operation, body), view: stored => service.view(stored),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      assertDelivery: stored => service.assertDelivery(stored),
      prepareMember: (stored, role, task, feedback, onPrepared) => service.prepareMember(stored, role, task, feedback, onPrepared),
      refreshOperationCensus: (stored, force) => service.fence.refresh(stored, force),
      verificationCommands: run => service.verificationCommands(run),
      canContinue: (stored, linearStatus, allowRemovedWorkspace) => service.canContinue(stored, linearStatus, allowRemovedWorkspace),
      canResume: (stored, linearStatus, allowRemovedWorkspace) => service.canResume(stored, linearStatus, allowRemovedWorkspace),
      invalidatePermissionDecisions: (stored, reason, fenceAgent) => service.invalidatePermissionDecisions(stored, reason, fenceAgent),
      stopObsoletePermissionCoordinators: stored => service.stopObsoletePermissionCoordinators(stored),
      trackBlocked: stored => service.trackBlocked(stored), needsPublication: stored => service.needsPublication(stored),
      startPublication: stored => service.startPublication(stored), publicationGate: (stored, role) => service.publicationGate(stored, role),
    };
  }
  async reconcileDelivery(id: string, input: TeamDeliveryReconcile): Promise<TeamView> { const parsed = teamDeliveryReconcileSchema.parse(input), stored = this.records.get(id); if (stored && !this.replay(stored, "reconcile-delivery", parsed)) assertTeamExecutionIdentity(this.config, stored.run); return this.recovery.reconcileDelivery(id, input); }
  async reconcileVerification(id: string, input: VerificationMutation): Promise<TeamView> { const parsed = teamVerificationReconcileSchema.parse(input), stored = this.records.get(id); if (stored && !this.replay(stored, "reconcile-verification", parsed)) assertTeamExecutionIdentity(this.config, stored.run); return this.recovery.reconcileVerification(id, input); }
  async continueRun(id: string, input: TeamContinue): Promise<TeamView> { const parsed = teamContinueSchema.parse(input), stored = this.records.get(id); if (stored && !this.replay(stored, "continue", parsed)) assertTeamExecutionIdentity(this.config, stored.run); return this.recovery.continueRun(id, input); }
  private resumeVerificationRecovery(...args: Parameters<TeamRecovery["resumeVerificationRecovery"]>) { return this.recovery.resumeVerificationRecovery(...args); }
  private queueAutomaticDeliveryRecovery(...args: Parameters<TeamRecovery["queueAutomaticDeliveryRecovery"]>) { return this.recovery.queueAutomaticDeliveryRecovery(...args); }
  private admitBlockedDeliveryRecovery(...args: Parameters<TeamRecovery["admitBlockedDeliveryRecovery"]>) { return this.recovery.admitBlockedDeliveryRecovery(...args); }
  private startAutomaticRecovery(...args: Parameters<TeamRecovery["startAutomaticRecovery"]>) { return this.recovery.startAutomaticRecovery(...args); }
  private queueDeliveryRetryAfterEvidence(...args: Parameters<TeamRecovery["queueDeliveryRetryAfterEvidence"]>) { return this.recovery.queueDeliveryRetryAfterEvidence(...args); }
  private mutationsHost(): MutationsHost {
    const service = this;
    return {
      get commands() { return service.commands; }, get manager() { return service.manager; }, get config() { return service.config; }, get closed() { return service.closed; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      record: id => service.record(id), enqueue: (runId, task) => service.enqueue(runId, task),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      get diag() { return service.diag; }, get fence() { return service.fence; },
      get reviewFeedback() { return service.reviewFeedback; }, get intentChecks() { return service.intentChecks; }, get searchRuntime() { return service.searchRuntime; },
      get deletingRuns() { return service.retention.deletingRuns; }, get readPool() { return service.readPool; },
      visible: id => service.visible(id), view: stored => service.view(stored),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      emitWith: (stored, kind, keyParts, ids, build) => service.emitWith(stored, kind, keyParts, ids, build),
      replay: (stored, operation, body) => service.replay(stored, operation, body),
      mutation: (stored, operation, body) => service.mutation(stored, operation, body),
      admit: (stored, operation, body) => service.admit(stored, operation, body),
      recordReceipt: (stored, requestId, fingerprint, action) => service.recordReceipt(stored, requestId, fingerprint, action),
      memberStopped: (stored, member, reason, detail) => service.memberStopped(stored, member, reason, detail),
      agentEligible: stored => service.agentEligible(stored), fenceAgentDeliveries: runId => service.fenceAgentDeliveries(runId),
      finishLinkedPermissionRecovery: (stored, decision, cause, action, outcome, consequence) => service.finishLinkedPermissionRecovery(stored, decision, cause, action, outcome, consequence),
      interruptOpenPermissionRecoveries: (stored, cause, action, outcome, consequence) => service.permissions.interruptOpenPermissionRecoveries(stored, cause, action, outcome, consequence),
    };
  }
  inspectMemberRuntime(id: string, memberId: string) { return this.mutations.inspectMemberRuntime(id, memberId); }
  retireSprite(id: string, memberId: string, input: unknown) { return this.retention.retireSprite(id, memberId, input); }
  retireMember(id: string, memberId: string, input: TeamMemberRetire) {
    const stored = this.records.get(id), member = stored?.run.members.find(item => item.memberId === memberId);
    return this.memberWork.withSource(stored, member, () => this.mutations.retireMember(id, memberId, input));
  }
  setParallelism(id: string, input: TeamParallelism) { return this.mutations.setParallelism(id, input); }
  setMissionParallelism(id: string, input: TeamParallelism) { return this.mutations.setMissionParallelism(id, input); }
  answer(id: string, decisionId: string, input: Mutation, authorizeNewAnswer?: (held: boolean) => void, by: "owner" | "coordinator" | "connector" = "owner", source?: ConnectorSource) { return this.mutations.answer(id, decisionId, input, authorizeNewAnswer, by, source); }
  revokePermissions(id: string, input: Action) { return this.mutations.revokePermissions(id, input); }
  revokeRouting(id: string, input: Action) { return this.mutations.revokeRouting(id, input); }
  private invalidatePermissionDecisions(...args: Parameters<TeamMutations["invalidatePermissionDecisions"]>) { return this.mutations.invalidatePermissionDecisions(...args); }
  private refenceCoordinatorAnswers(...args: Parameters<TeamMutations["refenceCoordinatorAnswers"]>) { return this.mutations.refenceCoordinatorAnswers(...args); }
  private settleAnswerMark(...args: Parameters<TeamMutations["settleAnswerMark"]>) { return this.mutations.settleAnswerMark(...args); }
  private lifecycleHost(): LifecycleHost {
    const service = this;
    return {
      get records() { return service.records; }, get commands() { return service.commands; }, get config() { return service.config; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      record: id => service.record(id), enqueue: (runId, task) => service.enqueue(runId, task),
      get fence() { return service.fence; }, get linear() { return service.linear; },
      get intentChecks() { return service.intentChecks; }, get pendingCreates() { return service.pendingCreates; }, get searchRuntime() { return service.searchRuntime; },
      get activeTicks() { return service.activeTicks; },
      confirmed: id => service.confirmed(id), view: stored => service.view(stored),
      trackBlocked: stored => service.trackBlocked(stored),
      invalidatePermissionDecisions: (stored, reason, fenceAgent) => service.invalidatePermissionDecisions(stored, reason, fenceAgent),
      replay: (stored, operation, body) => service.replay(stored, operation, body),
      admit: (stored, operation, body) => service.admit(stored, operation, body),
      recordReceipt: (stored, requestId, fingerprint, action) => service.recordReceipt(stored, requestId, fingerprint, action),
      resumeVerificationRecovery: (stored, body, recovery) => service.resumeVerificationRecovery(stored, body, recovery),
      canResume: (stored, linearStatus, allowRemovedWorkspace) => service.canResume(stored, linearStatus, allowRemovedWorkspace),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      hasLaunch: member => service.hasLaunch(member), failedChecksReplaced: stored => failedChecksReplaced(stored, run => service.verificationCommands(run)),
      resumeRun: (stored, inPlace, record) => service.resumeRun(stored, inPlace, record),
      stopRun: (stored, action, ownerHalt, source, line, reason) => service.stopRun(stored, action, ownerHalt, source, line, reason),
    };
  }
  pause(id: string, input: Action, source?: ConnectorSource) { return this.lifecycle.pause(id, input, source); }
  resume(id: string, input: Action, source?: ConnectorSource, censusReuseMs = 0) { return this.lifecycle.resume(id, input, source, censusReuseMs); }
  cancel(id: string, input: Action, source?: ConnectorSource) { return this.lifecycle.cancel(id, input, source); }
  processesEnded(id: string, input: TeamProcessesEnded) { return this.lifecycle.processesEnded(id, input); }
  haltPause(mark: HaltMark, covers: HaltCovers): Promise<HaltOutcome[]> { return this.lifecycle.haltPause(mark, covers); }
  haltResume(haltId: string, heldBy: HaltHeldBy, keep: boolean): Promise<HaltOutcome[]> { return this.lifecycle.haltResume(haltId, heldBy, keep); }
  haltPauseChild(id: string, token: string, reason: string): Promise<boolean> { return this.lifecycle.haltPauseChild(id, token, reason); }
  haltResumeChild(id: string, token: string): Promise<boolean> { return this.lifecycle.haltResumeChild(id, token); }
  haltSettleChild(id: string, token: string, reason: string): Promise<boolean> { return this.lifecycle.haltSettleChild(id, token, reason); }
  private closeStaleBlockedRun(...args: Parameters<TeamLifecycle["closeStaleBlockedRun"]>) { return this.lifecycle.closeStaleBlockedRun(...args); }
  private resumeRun(...args: Parameters<TeamLifecycle["resumeRun"]>) { return this.lifecycle.resumeRun(...args); }
  private stopRun(...args: Parameters<TeamLifecycle["stopRun"]>) { return this.lifecycle.stopRun(...args); }
  private readonly scheduler: TeamScheduler = new TeamScheduler({
    activeTicks: this.activeTicks,
    runIds: () => this.records.keys(),
    step: id => this.enqueue(id, async () => {
      const stored = this.records.get(id);
      if (stored && !this.closed) await this.step(stored);
    }),
    reconcile: scheduleLimits => this.sessions.reconcile(this.manager, this.usage, this.limits, () => this.currentDate(), scheduleLimits),
    drain: ingest => {
      this.drainEntries();
      this.scheduler.drainObjectives(this.objectiveTests);
      if (ingest) this.scheduler.ingest(() => this.ingestEntriesAsync());
    },
    warn: (scope, error) => this.diag.warnUnexpected(scope, error),
  });
  start() {
    if (!this.scheduler.start()) return;
    void this.reviewFeedback.start(listener => this.options?.source?.onTick?.(listener) ?? (() => {}));
  }
  async close(): Promise<void> {
    this.relayDelivery.close();
    this.publisher.close();
    const reviewFeedback = this.reviewFeedback.close();
    this.closed = true;
    this.scheduler.close();
    for (const timer of this.sampleTimers) clearTimeout(timer);
    this.sampleTimers.clear();
    for (const controller of this.commands.values()) controller.abort();
    for (const controller of this.publisher.publicationControllers.values()) controller.abort();
    for (const controller of this.retention.memberWorkSaveControllers.values()) controller.abort();
    for (const controller of this.permissions.agentControllers.values()) controller.abort();
    this.searchRuntime.close();
    this.objectiveTests.close();
    this.permissions.removeAgentSource?.();
    while (this.activeTicks.size > 0) await Promise.allSettled([...this.activeTicks]);
    await Promise.allSettled([reviewFeedback, this.queues.drain(), ...this.retention.retiringSprites.values()]);
    await this.memberWork.drain();
  }
  async idle() {
    await this.diag.idle.drain({
      reviewFeedback: () => this.reviewFeedback.settled(),
      activeTicks: this.activeTicks, removalTasks: this.removalTasks,
      publicationTasks: this.publicationTasks, memberWorkSaveTasks: this.memberWorkSaveTasks,
      queuesSize: () => this.queues.size, settleQueues: () => this.queues.settle(),
    }, { onUnsettled: detail => this.diag.warnIdleUnsettled(detail) });
  }
  private stallWindow() { return (this.config.teams?.stallMinutes ?? 30) * 60000; }
  private stallWindowFor(member: TeamMember) {
    return member.role === "reviewer" ? Math.min(this.stallWindow(), REVIEW_QUIET_WINDOW_MS) : this.stallWindow();
  }
  private evalStall(stored: Stored, member: TeamMember, attentionState: AttentionState, journalDrained: boolean, phase: "detect" | "replace", activePrompt?: LivePromptRef | null, controlHeld = false, stopBackoffActive = false) {
    const nowMs = this.currentDate().getTime();
    return evaluateStallRecovery({ run: stored.run, member, attentionState, ...(activePrompt !== undefined ? { activePrompt } : {}), ...(controlHeld ? { controlHeld } : {}), ...(stopBackoffActive ? { stopBackoffActive } : {}), quietForMs: nowMs - Date.parse(member.lastActivityAt ?? member.startedAt ?? timestamp()), stallWindowMs: this.stallWindowFor(member), journalDrained, hasDeliveryAttempt: Boolean(stored.deliveryAttempt), nowMs, phase });
  }
  private async detectStall(stored: Stored, member: TeamMember, attentionState: AttentionState, journalDrained: boolean, exited = false, activePrompt?: LivePromptRef | null, controlHeld = false, stopBackoffActive = false) {
    const stall = this.evalStall(stored, member, attentionState, journalDrained, "detect", activePrompt, controlHeld, stopBackoffActive);
    if (stall.action === "suppress-duplicate" || (exited && stall.action === "none" && stall.guard === "current-assignment" && stall.reason !== "inactive-run-status")) { member.status = "stopped"; this.stopBackoff.clear(member.memberId); clearStopRefusedReason(stored.run, member); this.save(stored); return false; }
    if (stall.action !== "initiate-stop" && stall.action !== "end-replay") return false;
    await this.replaceStalledMember(stored, member, attentionState, activePrompt);
    return Boolean(stored.pending || stored.run.status === "blocked");
  }
  private extendDeadline(run: TeamRun, budget: TeamGoalContext | TeamHandoffContext) {
    if (!budget.extendMinutes || !budget.ceilingAt) return false;
    const ceiling = Date.parse(budget.ceilingAt);
    if (Date.now() >= ceiling) return false;
    const windowMs = this.stallWindow();
    if (!run.members.some(member => member.revision === run.revision && member.status === "running" && !member.report && !member.pendingLimit && member.lastActivityAt && Date.now() - Date.parse(member.lastActivityAt) <= windowMs)) return false;
    const requested = Math.max(Date.now(), Date.parse(budget.deadlineAt)) + budget.extendMinutes * 60000;
    budget.deadlineAt = new Date(Math.min(requested, ceiling)).toISOString();
    runEvent(run, `The time limit was extended by ${budget.extendMinutes} minutes under the approved extension policy (ceiling ${clock(budget.ceilingAt)}) because an agent showed activity within the ${this.config.teams?.stallMinutes ?? 30}-minute stall window.`);
    const stored = this.records.get(run.id);
    if (stored) this.save(stored);
    return true;
  }
  goalExtension(teamId: string, requestId: string) {
    const stored = this.record(teamId), receipt = stored.goalExtensions?.[requestId];
    return receipt && { ...receipt, stopReason: stored.run.stopReason };
  }
  extendGoalTime(teamId: string, requestId: string, minutes: number, goalDeadlineAt: string, goalCeilingAt: string,
    intent?: { deadlineAt: string; ceilingAt: string }) {
    return this.enqueue(teamId, () => {
      const stored = this.record(teamId);
      const recorded = this.goalExtension(teamId, requestId);
      if (recorded) return recorded;
      if (!stored.run.goal) throw new TeamError(409, "not-a-goal-team", "This team does not belong to a goal.");
      if (stored.run.stopReason && stored.run.stopReason !== "deadline") throw new TeamError(409, "team-stopped-at-limit", "The active team has already stopped at its member limit.");
      const deadline = intent?.deadlineAt ?? new Date(Math.max(Date.now(), Date.parse(stored.run.goal.deadlineAt), Date.parse(goalDeadlineAt)) + minutes * 60000).toISOString();
      const ceiling = intent?.ceilingAt ?? new Date(Math.max(Date.parse(stored.run.goal.ceilingAt ?? goalCeilingAt), Date.parse(goalCeilingAt), Date.parse(deadline))).toISOString();
      const goal = { ...stored.run.goal };
      goal.deadlineAt = new Date(Math.max(Date.parse(goal.deadlineAt), Date.parse(deadline))).toISOString();
      goal.ceilingAt = new Date(Math.max(Date.parse(goal.ceilingAt ?? goalCeilingAt), Date.parse(ceiling), Date.parse(goal.deadlineAt))).toISOString();
      goal.ownerExtendedDeadlineAt = goal.deadlineAt;
      const receipt = { deadlineAt: goal.deadlineAt, ceilingAt: goal.ceilingAt };
      const next = { ...stored, run: { ...stored.run, goal }, goalExtensions: { ...stored.goalExtensions, [requestId]: receipt } };
      this.save(next);
      Object.assign(stored.run, next.run); stored.goalExtensions = next.goalExtensions;
      return { ...receipt, stopReason: stored.run.stopReason };
    });
  }
  private assertBudget(run: TeamRun, addingMember = false) {
    assertTeamExecutionIdentity(this.config, run);
    const policy = this.records.get(run.id)?.handoffPolicy;
    if (policy) this.assertHandoffPolicy(policy, undefined, true);
    const budget = run.goal ?? run.handoff;
    if (budget && Date.now() >= Date.parse(budget.deadlineAt) && !this.extendDeadline(run, budget)) {
      run.stopReason = "deadline";
      throw new TeamError(409, "goal-deadline", "The goal reached its deadline. Active work is being stopped and retained for inspection.");
    }
    const limit = memberLimit(run);
    if (run.members.length + (addingMember ? 1 : 0) > limit) {
      if (run.goal || run.handoff) run.stopReason = "member-limit";
      throw new TeamError(409, "team-attempt-limit", `The team reached its limit of ${limit} agent attempts. Review its evidence before continuing.`);
    }
  }
  private operationsHost(): OperationsHost {
    const service = this;
    return {
      get commands() { return service.commands; }, get closed() { return service.closed; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      enqueue: (runId, task) => service.enqueue(runId, task),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      get options() { return service.options; }, get recorders() { return service.recorders; },
      get sampleTimers() { return service.sampleTimers; }, get fence() { return service.fence; }, prefixFor: run => service.prefixFor(run),
      get replays() { return service.replays; }, get linear() { return service.linear; }, get searchRuntime() { return service.searchRuntime; },
      canResume: stored => service.canResume(stored),
      queueAutomaticDeliveryRecovery: (stored, member, reason) => service.queueAutomaticDeliveryRecovery(stored, member, reason),
      invalidatePermissionDecisions: (stored, reason, fenceAgent) => service.invalidatePermissionDecisions(stored, reason, fenceAgent),
      recordPermissionRecoveryStep: (stored, request, step) => service.recordPermissionRecoveryStep(stored, request, step),
      finishPermissionRecovery: (stored, request, status, cause, action, decision, consequence, decisionId) => service.finishPermissionRecovery(stored, request, status, cause, action, decision, consequence, decisionId),
    };
  }
  private recorderOf(...args: Parameters<TeamOperations["recorderOf"]>) { return this.operations.recorderOf(...args); }
  private replaceCheck(...args: Parameters<TeamOperations["replaceCheck"]>) { return this.operations.replaceCheck(...args); }
  private operation<T>(stored: Stored, kind: NonNullable<Stored["pending"]>["kind"], perform: (signal: AbortSignal) => Promise<T>, complete: (value: T) => void | (() => void), sourceMember?: TeamMember, sourceWorkspace?: "member" | "integration") {
    return this.operations.operation(stored, kind, kind === "result" ? this.memberWork.result(stored, sourceMember, perform) : perform, complete, sourceMember, sourceWorkspace);
  }
  private block(...args: Parameters<TeamOperations["block"]>) { return this.operations.block(...args); }
  private trackBlocked(...args: Parameters<TeamOperations["trackBlocked"]>) { return this.operations.trackBlocked(...args); }
  private hasLaunch(member: TeamMember) {
    try { this.manager.meta(member.sessionId); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  }
  private async stopped(member: TeamMember) {
    const state = await this.manager.stopTeamSession(member.sessionId, member.stopRequestId, assignment(member));
    if (state.status !== "exited") return undefined;
    member.status = "stopped"; return state;
  }
  private stepperHost(): StepperHost {
    const service = this;
    return {
      get memberWork() { return service.memberWork; },
      get records() { return service.records; }, get manager() { return service.manager; },
      get config() { return service.config; }, get closed() { return service.closed; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      get diag() { return service.diag; }, get limits() { return service.limits; },
      get linear() { return service.linear; }, get replays() { return service.replays; },
      get intentChecks() { return service.intentChecks; }, get verdicts() { return service.verdicts; }, get readPool() { return service.readPool; }, get searchRuntime() { return service.searchRuntime; },
      get reviewFeedback() { return service.reviewFeedback; }, get stopBackoff() { return service.stopBackoff; },
      get agentSwitched() { return service.agentSwitched; }, get tracer() { return service.options?.sprites?.tracer; },
      stopCappedRead: (stored, member) => service.launcher.stopCappedRead(stored, member),
      retire: stored => service.retire(stored),
      startPublication: stored => service.startPublication(stored),
      currentDate: () => service.currentDate(),
      hasLaunch: member => service.hasLaunch(member),
      stopped: member => service.stopped(member),
      readMemberJournal: (stored, member, exited, singlePage) => service.readMemberJournal(stored, member, exited, singlePage),
      memberStopped: (stored, member, reason, detail) => service.memberStopped(stored, member, reason, detail),
      startAutomaticRecovery: (stored, trackingReady) => service.startAutomaticRecovery(stored, trackingReady),
      promptHolder: (run, sessionId, promptId) => service.promptHolder(run, sessionId, promptId),
      launch: (stored, member) => service.launch(stored, member),
      launchesOnSprite: (stored, member) => service.launcher.launchesOnSprite(stored, member), launchTogether: (stored, members) => service.launcher.launchTogether(stored, members), prepareImplementers: (stored, ready, slots) => service.launcher.prepareImplementers(stored, ready, slots),
      switchLimitedMember: (stored, member, limit) => service.switchLimitedMember(stored, member, limit),
      detectStall: (stored, member, attentionState, journalDrained, exited, activePrompt, controlHeld, stopBackoffActive) => service.detectStall(stored, member, attentionState, journalDrained, exited, activePrompt, controlHeld, stopBackoffActive),
      queuePermissionRecoveryPm: (stored, request, cause, decisionId) => service.queuePermissionRecoveryPm(stored, request, cause, decisionId),
      finishLinkedPermissionRecovery: (stored, decision, cause, action, outcome, consequence) => service.finishLinkedPermissionRecovery(stored, decision, cause, action, outcome, consequence),
      advanceExpandedPermissionPrompt: (stored, request, target, prompt) => service.advanceExpandedPermissionPrompt(stored, request, target, prompt),
      agentEligible: stored => service.agentEligible(stored),
      retireCoordinatorReviews: stored => service.retireCoordinatorReviews(stored),
      agentServes: stored => service.agentServes(stored),
      handOffPermission: (stored, member, state) => service.handOffPermission(stored, member, state),
      agentBusy: runId => service.agentBusy(runId),
      maybeStartPermissionReview: (stored, member, observedState) => service.maybeStartPermissionReview(stored, member, observedState),
      consume: (stored, member) => service.consume(stored, member),
      newMember: (run, role, cwd, baseCommit, taskId, promptInput, pinnedProfile) => service.newMember(run, role, cwd, baseCommit, taskId, promptInput, pinnedProfile),
      linkReplacement: (stored, next, previous, cause) => service.linkReplacement(stored, next, previous, cause),
      prepareMember: (stored, role, task, feedback, onPrepared) => service.prepareMember(stored, role, task, feedback, onPrepared),
      holdForHostLoad: (stored, reason) => service.holdForHostLoad(stored, reason),
      check: stored => service.check(stored),
      assertDelivery: stored => service.assertDelivery(stored),
      publicationGate: (stored, role) => service.publicationGate(stored, role),
      holdAutomaticMerge: (stored, queued) => service.holdAutomaticMerge(stored, queued),
      stopObsoletePermissionCoordinators: stored => service.stopObsoletePermissionCoordinators(stored),
    };
  }
  private stopObsoletePermissionCoordinators(...args: Parameters<TeamStepper["stopObsoletePermissionCoordinators"]>) { return this.stepper.stopObsoletePermissionCoordinators(...args); }
  private async step(stored: Stored) {
    if (stored.pending && !this.commands.has(stored.run.id) && missingRunExecutionIdentity(this.config, stored.run)) return;
    if (stored.pending && !this.commands.has(stored.run.id)) await this.restore.resumeReadWorkspace(stored, this.prefixFor(stored.run));
    if (!this.closed) await this.stepper.step(stored);
  }

  private permissionHost(): PermissionHost {
    const service = this;
    return {
      get memberWork() { return service.memberWork; }, get options() { return service.options; },
      get records() { return service.records; },
      get commands() { return service.commands; },
      get manager() { return service.manager; },
      get config() { return service.config; },
      get closed() { return service.closed; },
      save: stored => service.save(stored),
      event: (stored, text) => service.event(stored, text),
      record: id => service.record(id),
      enqueue: (runId, task) => service.enqueue(runId, task),
      operation: (stored, kind, perform, complete, sourceMember, sourceWorkspace) => service.operation(stored, kind, perform, complete, sourceMember, sourceWorkspace),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      assertDelivery: stored => service.assertDelivery(stored),
      invalidatePermissionDecisions: (stored, reason, fenceAgent) => service.invalidatePermissionDecisions(stored, reason, fenceAgent),
      newMember: (run, role, cwd, baseCommit, taskId, prompt, pinnedProfile) => service.newMember(run, role, cwd, baseCommit, taskId, prompt, pinnedProfile),
      permissionRecoveryHistory: run => service.permissionRecoveryHistory(run),
      refenceCoordinatorAnswers: stored => service.refenceCoordinatorAnswers(stored),
      requiredChecks: run => service.requiredChecks(run),
      reviewerProfile: run => service.reviewerProfile(run),
      settleAnswerMark: (stored, decisionId) => service.settleAnswerMark(stored, decisionId),
      trackBlocked: stored => service.trackBlocked(stored),
      prefixFor: run => service.prefixFor(run),
    };
  }
  private get agentSwitched() { return this.permissions.agentSwitched; }
  usePermissionAgent(services: PermissionAgentServices) { this.permissions.usePermissionAgent(services); }
  permissionAuthorityChanged(): Promise<boolean> { return this.permissions.permissionAuthorityChanged(); }
  permissionAgentLive(session: Pick<Session, "id" | "team">): boolean { return this.permissions.permissionAgentLive(session); }
  permissionAgentTask(session: Pick<Session, "team">): { title: string; text: string } | undefined { return this.permissions.permissionAgentTask(session); }
  private finishLinkedPermissionRecovery(...args: Parameters<TeamPermissionReview["finishLinkedPermissionRecovery"]>) { return this.permissions.finishLinkedPermissionRecovery(...args); }
  private advanceExpandedPermissionPrompt(...args: Parameters<TeamPermissionReview["advanceExpandedPermissionPrompt"]>) { return this.permissions.advanceExpandedPermissionPrompt(...args); }
  private recordPermissionRecoveryStep(...args: Parameters<TeamPermissionReview["recordPermissionRecoveryStep"]>) { return this.permissions.recordPermissionRecoveryStep(...args); }
  private finishPermissionRecovery(...args: Parameters<TeamPermissionReview["finishPermissionRecovery"]>) { return this.permissions.finishPermissionRecovery(...args); }
  private queuePermissionRecoveryPm(...args: Parameters<TeamPermissionReview["queuePermissionRecoveryPm"]>) { return this.permissions.queuePermissionRecoveryPm(...args); }
  private agentEligible(...args: Parameters<TeamPermissionReview["agentEligible"]>) { return this.permissions.agentEligible(...args); }
  private retireCoordinatorReviews(...args: Parameters<TeamPermissionReview["retireCoordinatorReviews"]>) { return this.permissions.retireCoordinatorReviews(...args); }
  private agentServes(...args: Parameters<TeamPermissionReview["agentServes"]>) { return this.permissions.agentServes(...args); }
  private agentBusy(...args: Parameters<TeamPermissionReview["agentBusy"]>) { return this.permissions.agentBusy(...args); }
  private promptHolder(...args: Parameters<TeamPermissionReview["promptHolder"]>) { return this.permissions.promptHolder(...args); }
  private fenceAgentDeliveries(...args: Parameters<TeamPermissionReview["fenceAgentDeliveries"]>) { return this.permissions.fenceAgentDeliveries(...args); }
  private endPermissionTask(...args: Parameters<TeamPermissionReview["endPermissionTask"]>) { return this.permissions.endPermissionTask(...args); }
  private handOffPermission(...args: Parameters<TeamPermissionReview["handOffPermission"]>) { return this.permissions.handOffPermission(...args); }
  private maybeStartPermissionReview(...args: Parameters<TeamPermissionReview["maybeStartPermissionReview"]>) { return this.permissions.maybeStartPermissionReview(...args); }
  private consumePermissionCoordinator(...args: Parameters<TeamPermissionReview["consumePermissionCoordinator"]>) { return this.permissions.consumePermissionCoordinator(...args); }
  private assertDelivery(stored: Stored) { assertReviewedDelivery(stored.run, stored.checkHead, this.config.projects.find(project => project.id === stored.run.projectId)?.team?.delivery); }
  private launcherHost(): LauncherHost {
    const service = this;
    return {
      get records() { return service.records; }, get relayPermissions() { return service.permissions; }, get manager() { return service.manager; }, get config() { return service.config; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      operation: (stored, kind, perform, complete, sourceMember, sourceWorkspace) => service.operation(stored, kind, perform, complete, sourceMember, sourceWorkspace),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      get options() { return service.options; }, get limits() { return service.limits; }, get linear() { return service.linear; },
      get fuse() { return service.fuse; }, get router() { return service.router; }, get replays() { return service.replays; },
      get intentChecks() { return service.intentChecks; }, get verdicts() { return service.verdicts; }, get readPool() { return service.readPool; }, get searchRuntime() { return service.searchRuntime; }, get reviewFeedback() { return service.reviewFeedback; },
      get entryQueue() { return service.entryQueue; }, get startInProject() { return service.startInProject; }, get stopBackoff() { return service.stopBackoff; },
      assertDelivery: stored => service.assertDelivery(stored),
      currentDate: () => service.currentDate(),
      emitWith: (stored, kind, keyParts, ids, build) => service.emitWith(stored, kind, keyParts, ids, build),
      enrich: (stored, read) => service.enrich(stored, read),
      evalStall: (stored, member, attentionState, journalDrained, phase, activePrompt, controlHeld, stopBackoffActive) => service.evalStall(stored, member, attentionState, journalDrained, phase, activePrompt, controlHeld, stopBackoffActive),
      fuseWait: (stored, result) => service.fuseWait(stored, result),
      hasLaunch: member => service.hasLaunch(member),
      linkReplacement: (stored, next, previous, cause) => service.linkReplacement(stored, next, previous, cause),
      memberStopped: (stored, member, reason, detail) => service.memberStopped(stored, member, reason, detail),
      noteLeftover: (stored, result) => service.noteLeftover(stored, result),
      permissionRecoveryHistory: run => service.permissionRecoveryHistory(run),
      prefixFor: run => service.prefixFor(run),
      publicationGate: (stored, role) => service.publicationGate(stored, role), recordDeliveryLaunch: (stored, member, start) => service.publisher.recordDeliveryLaunch(stored, member, start),
      publishHeadsEnabled: () => service.publishHeadsEnabled(),
      stallWindowFor: member => service.stallWindowFor(member),
      stopped: member => service.stopped(member),
    };
  }
  private holdAutomaticMerge(...args: Parameters<TeamLauncher["holdAutomaticMerge"]>) { return this.launcher.holdAutomaticMerge(...args); }
  private memberProfile(...args: Parameters<TeamLauncher["memberProfile"]>) { return this.launcher.memberProfile(...args); }
  private reviewerProfile(...args: Parameters<TeamLauncher["reviewerProfile"]>) { return this.launcher.reviewerProfile(...args); }
  private newMember(...args: Parameters<TeamLauncher["newMember"]>) { return this.launcher.newMember(...args); }
  private readMemberJournal(...args: Parameters<TeamLauncher["readMemberJournal"]>) { return this.launcher.readMemberJournal(...args); }
  private replaceStalledMember(...args: Parameters<TeamLauncher["replaceStalledMember"]>) { return this.memberWork.withSource(args[0], args[1], () => this.launcher.replaceStalledMember(...args)); }
  private switchLimitedMember(...args: Parameters<TeamLauncher["switchLimitedMember"]>) { return this.memberWork.withSource(args[0], args[1], () => this.launcher.switchLimitedMember(...args)); }
  private prepareMember(...args: Parameters<TeamLauncher["prepareMember"]>) { return this.launcher.prepareMember(...args); }
  private routerInput(...args: Parameters<TeamLauncher["routerInput"]>) { return this.launcher.routerInput(...args); }
  private rebuildDeliveryPrompts(...args: Parameters<TeamLauncher["rebuildDeliveryPrompts"]>) { return this.launcher.rebuildDeliveryPrompts(...args); }
  private launch(...args: Parameters<TeamLauncher["launch"]>) { return this.launcher.launch(...args); }
  private holdForHostLoad(...args: Parameters<TeamLauncher["holdForHostLoad"]>) { return this.launcher.holdForHostLoad(...args); }
  private applyProjectManagerCapacity(...args: Parameters<TeamLauncher["applyProjectManagerCapacity"]>) { return this.launcher.applyProjectManagerCapacity(...args); }
  private consumerHost(): ConsumerHost {
    const service = this;
    return {
      get relayDelivery() { return service.relayDelivery; },
      get records() { return service.records; }, get relayPermissions() { return service.permissions; }, get config() { return service.config; }, get closed() { return service.closed; },
      save: stored => service.save(stored), event: (stored, text) => service.event(stored, text),
      enqueue: (runId, task) => service.enqueue(runId, task),
      operation: (stored, kind, perform, complete, sourceMember, sourceWorkspace) => service.operation(stored, kind, perform, complete, sourceMember, sourceWorkspace),
      assertRunPath: (stored, path, create) => service.assertRunPath(stored, path, create),
      assertBudget: (run, addingMember) => service.assertBudget(run, addingMember),
      block: (stored, error, sourceMember) => service.block(stored, error, sourceMember),
      get options() { return service.options; }, get diag() { return service.diag; }, get router() { return service.router; },
      get replays() { return service.replays; }, get intentChecks() { return service.intentChecks; }, get verdicts() { return service.verdicts; }, get readPool() { return service.readPool; },
      get startInProject() { return service.startInProject; }, get searchRuntime() { return service.searchRuntime; },
      consumePermissionCoordinator: (stored, member) => service.consumePermissionCoordinator(stored, member),
      prefixFor: run => service.prefixFor(run),
      applyProjectManagerCapacity: (stored, requested) => service.applyProjectManagerCapacity(stored, requested),
      emit: (stored, kind, keyParts, ids, data) => service.emit(stored, kind, keyParts, ids, data),
      emitWith: (stored, kind, keyParts, ids, build) => service.emitWith(stored, kind, keyParts, ids, build),
      routerInput: run => service.routerInput(run),
      limitedProviders: () => service.limits.limited(service.currentDate()),
      newMember: (run, role, cwd, baseCommit, taskId, promptInput, pinnedProfile) => service.newMember(run, role, cwd, baseCommit, taskId, promptInput, pinnedProfile),
      linkReplacement: (stored, next, previous, cause) => service.linkReplacement(stored, next, previous, cause),
      prepareMember: (stored, role, task, feedback, onPrepared, pinnedProfile) => service.prepareMember(stored, role, task, feedback, onPrepared, undefined, undefined, pinnedProfile),
      assertDelivery: stored => service.assertDelivery(stored),
      queueDeliveryRetryAfterEvidence: (stored, member, report) => service.queueDeliveryRetryAfterEvidence(stored, member, report),
      memberProfile: (run, role, task) => service.memberProfile(run, role, task),
      captureApproved: (stored, reviewedHead) => service.captureApproved(stored, reviewedHead),
      captureIntegrated: (stored, member, task, commit, head) => service.captureIntegrated(stored, member, task, commit, head),
      retentionState: stored => service.retentionState(stored),
      retentionNow: () => service.retentionNow(),
      flushOutbox: (stored, afterGap) => service.flushOutbox(stored, afterGap),
      replaceCheck: (stored, running, finished, observe) => service.replaceCheck(stored, running, finished, observe),
      noteLeftover: (stored, result) => service.noteLeftover(stored, result),
    };
  }
  private consume(...args: Parameters<TeamConsumer["consume"]>) { return this.consumer.consume(...args); }
  private requiredChecks(...args: Parameters<TeamConsumer["requiredChecks"]>) { return this.consumer.requiredChecks(...args); }
  private verificationCommands(...args: Parameters<TeamConsumer["verificationCommands"]>) { return this.consumer.verificationCommands(...args); }
  private enrich(...args: Parameters<TeamConsumer["enrich"]>) { return this.consumer.enrich(...args); }
  private check(...args: Parameters<TeamConsumer["check"]>) { return this.consumer.check(...args); }
}
