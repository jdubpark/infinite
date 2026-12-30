import express from "express";
import { ProjectContexts, contextLinksRequest } from "./project-context.js";
import { createServer } from "node:http";
import { connectTerminals, terminalPages } from "./terminal-stream.js";
import { connectNativeFrontends } from "./native-bridge.js";
import { proxyNativeHttp } from "./native-http.js";
import { z } from "zod";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Manager, publicAttention } from "./manager.js";
import { MainCheckService, type HostProcesses } from "./main-check.js";
import { mainCheckRoute } from "./main-check-route.js";
import { validateLinearConfig, validateMcpConfig, validateReviewerDirectory, validateSpritesTokenPath } from "./config.js";
import { runtimeSecurity } from "./deployment.js";
import { workerCall, type WorkerError } from "./ipc.js";
import { controlActor, devicePrincipalKey } from "./device-control.js";
import { registerDeviceRoutes } from "./device-routes.js";
import { createDeviceRuntime, registerPushRoutes } from "./device-runtime.js";
import { machineIdentity } from "./machine.js";
import { CmuxSessions } from "./cmux/index.js";
import { CmuxError } from "./cmux/client.js";
import { ContentError, recordedMessages, sessionFile } from "./session-content.js";
import { connectRemoteAccess } from "./remote-access.js";
import { formatSyncFailureLog, parseSyncGeneration, parseSyncPublisherId, ProjectSync, ProjectSyncError, syncFailure } from "./project-sync.js";
import { ProjectSourceError, ProjectSourceService } from "./project-source.js";
import { pinReaderOf } from "./pin-reader.js";
import { MirroredProjects } from "./mirrored-projects.js";
import { ProjectSetup, SetupJournal, addProjectRoute } from "./project-setup.js";
import { RepoEnrollmentService, autonomyChangeSchema, repoEnrollmentRequestSchema, type RepoEnrollmentRequest } from "./repo-enrollment.js";
import { evaluatorOverlaps } from "./evaluator-profiles.js";
import { onboardingPermissions } from "./permission-onboarding.js";
import { HandoffService } from "./handoffs.js";
import { handoffPathsOverlap } from "./handoff-types.js";
import { WORKSPACE_LIMITS } from "./workspace-checkpoint.js";
import { inspectHybridSessions } from "./workspace-pool-gc.js";
import { UsageService } from "./usage-service.js";
import { EvidenceStore, evidenceDatabasePath } from "./evidence/store.js";
import { AuditChain, permissionAuditPort } from "./evidence/audit-chain.js";
import { AuditService } from "./audit/service.js";
import { registerAuditRoutes } from "./audit/routes.js";
import { EventOutbox } from "./evidence/outbox.js";
import { DurableEffectQueue } from "./evidence/effect-outbox.js";
import { OperationConflictError, OperationReceiptStore } from "./evidence/operation-receipts.js";
import { WorkChangeBus, type WorkChangeHint } from "./work-change-bus.js";
import { buildEventsAuthorityCheck, registerEventsRoute } from "./live-routes.js";
import { OperationLookupIncompleteError } from "./operation-context.js";
import { OperationForbiddenError, workerOperationIdentity } from "./operation-receipt-helpers.js";
import { registerOperationRoutes } from "./operation-routes.js";
import { FuseService } from "./fuse/service.js"; import { createFuseSpendReader } from "./fuse/usage-reader.js";
import { MAX_SIGNAL_PAGE, MAX_SIGNAL_TEXT_LENGTH, SignalService } from "./signals/service.js";
import { CiSignalIngest } from "./signals/ci-ingest.js";
import { clearDisabledCi } from "./signals/ci-store.js";
import { CI_OWNER_PATH, ownerCiRoutes, signedCiRoute } from "./ci-signal-routes.js";
import { HaltService } from "./halt/service.js";
import type { HaltTarget } from "./halt/rules.js";
import { EvidenceError } from "./evidence/types.js";
import { advanceEpoch, configurationModule, configurationProjector, EpochRequestConflict } from "./configuration-store.js";
import { outcomeBackfill } from "./outcome-backfill.js";
import { outcomeProjector } from "./outcome-projector.js";
import { EvalHost } from "./eval-host.js";
import { EXCLUSION_REASONS, OUTCOMES_MODULE, outcomeModule, runOutcomeView, sweepExpiredOutcomes, type SignalRow } from "./outcome-store.js";
import { deliveryPort } from "./verdict-delivery.js";
import { registerVerdicts, sweepExpiredVerdicts } from "./verdict-store.js";
import { RoutingRecorder } from "./routing-recorder.js";
import { registerRouting, sweepExpiredDecisions } from "./routing-store.js";
import { ownerSignal, SignalRequestError, type OwnerSignalInput } from "./outcome-signals.js";
import { recordHindsightFromScan } from "./hindsight-signal.js";
import { COMMIT_ID, HOLD_DAYS_DEFAULT } from "./outcome-hold.js"; import { BaseScanner } from "./outcome-scan.js";
import { profileKeyOf } from "./config-identity.js";
import { Blackboard } from "./evidence/blackboard.js";
import { registerTeamEntryRoutes } from "./team-entry-routes.js";
import { usagePlanSchema } from "./usage-api.js";
import { registerInterruptedTaskMetricsRoute, registerRepairMetricsRoute } from "./repair-metrics-routes.js";
import { registerTeamMemberRoutes } from "./team-member-routes.js";
import { TeamService, TeamError } from "./teams.js";
import { deliverSessionAnswer, externalSession } from "./decision-answer.js";
import { withFeedSpend } from "./feed-spend.js";
import { FeedStore, feedGoalKey } from "./feed-store.js";
import { createFeedSubsystem } from "./feed-routes.js";
import { readDecisionQueue } from "./decision-queue-read.js";
import { objectiveRoutes } from "./objective-routes.js";
import { sendSessionList } from "./session-list.js";
import { liveSessions } from "./sprites/member-liveness.js";
import { withoutCodeMode } from "./session-listing.js";
import { promptOwner } from "./notifier.js";
import { parseGoalCreateBody } from "./objective-input.js";
import { routingRoutes } from "./routing-routes.js";
import { spawnTeamBundle } from "./team-workspace.js";
import { signalGroup, watchLeader } from "./process-group.js";
import { lineupProfiles, createTeamSchema, teamContinueSchema, teamMutationSchema, teamDeliveryReconcileSchema, teamVerificationReconcileSchema, teamProcessesEndedSchema, teamActionSchema, teamTaskRatingSchema, teamParallelismSchema } from "./team-types.js";
import { scorecardFromRows, type ProfileIdentityOf } from "./scorecard.js";
import { profileIdentity } from "./run-events.js";
import { CellQueryRefused, type CellQuery, type CostLookup } from "./outcome-cells.js";
import { currentEpochs, productionRows, queryCells, queryRollup } from "./outcome-reads.js";
import { latestAssessment, rollupMissing, type RollupTarget } from "./outcome-rollup.js";
import { outcomeCostSync, sessionCostOf } from "./outcome-cost.js";
import { GoalService } from "./goals.js";
import { RoutineService } from "./routines.js";
import { createRoutineSchema, routineActionSchema } from "./routine-types.js";
import { MissionService, missionBoard } from "./missions.js";
import { registerMissionReadRoutes } from "./mission-read-routes.js";
import { registerDigestRoute } from "./daily-digest.js";
import { IntakeStore } from "./intake-store.js";
import { IntakeLinear } from "./intake-linear.js";
import { IntakeService } from "./intake.js";
import { createMcpServer } from "./mcp-server.js";
import { McpRequestService } from "./mcp-requests.js";
import { IntakeSlackSurface } from "./intake-slack.js";
import { SlackClient } from "./slack-client.js";
import { createIntakeAudienceGuard, createIntakeMissionCreator } from "./intake-audience.js";
import { createMissionSchema, missionActionSchema, missionExtendSchema, missionTextSchema } from "./mission-types.js";
import { ProjectGroupService } from "./project-groups.js";
import { PermissionDelegationService } from "./permission-delegation.js";
import type { PermissionAgentServices } from "./permission-agent-types.js";
import { SessionPermissionRequests } from "./permission-session-requests.js";
import { EvidenceDeliveryStore, InteractivePermissionDelivery, permissionDeliveryModule } from "./permission-delivery.js";
import { HeadlessPermissionChannel } from "./permission-headless.js";
import { INTERRUPT_CLASSES, PERMISSION_POLICY_VERSION } from "./permission-policy.js";
import { PermissionJournal, permissionJournalModule } from "./evidence/permission-journal.js";
import { HostPermissionPipeline, PermissionOwnerControls, closeRejectsOnDirectionChange, openPermissionPipelineState } from "./permission-pipeline.js";
import { registerPermissionControlRoutes } from "./permission-control-routes.js";
import { permissionRateFlags, registerPermissionReviewRoutes } from "./permission-review-routes.js";
import { PermissionMeasurements, permissionMeasurementsModule } from "./evidence/permission-measurements.js";
import { hostReviewers } from "./permission-host-reviewers.js";
import { createPermissionAgentCore } from "./permission-core.js";
import { realHostPath } from "./permission-shell.js";
import type { PermissionTurnGate } from "./permission-reviewer.js";
import { PermissionReplayJobs } from "./permission-replay.js";
import { authorityWriteFence, type AuthorityFence } from "./permission-write-fence.js";
import { createAuthorityAuditHook } from "./authority/audit-hook.js";
import { attachEntityProvenanceHooks, createAuthorityRuntime } from "./authority/runtime.js";
import { registerAuthorityRoutes } from "./authority/routes.js";
import { acquireSpriteDispatchPermit } from "./authority/team-launch-fence.js";
import { AuthorityFenceError } from "./authority/types.js";
import { PERMISSION_REPLAY_PATH, permissionAgentStatus, registerPermissionAgentRoutes } from "./permission-agent-routes.js";
import { DecisionMonitor } from "./permission-decision-monitor.js";
import { LinearService } from "./linear.js";
import { goalActionSchema, goalExtendSchema, goalSteerSchema, goalOutcomeSchema } from "./goal-types.js";
import { createProjectGroupSchema, projectGroupIdSchema, updateProjectGroupSchema } from "./project-group-types.js";
import { DesktopError, DesktopFiles, DesktopResources, DESKTOP_LIMITS } from "./desktop.js";
import { type Role, type Receipt, type Session, httpControlRequestSchema, isEvalSession, normalizeControlRequest } from "./types.js";
import { ProviderRegistry, type HostDriverVerifier } from "./provider-registry.js";
import { registerProviderRoutes, registerSwarmRoutes, type ProviderConfig } from "./swarm-routes.js";
import { SwarmRunService } from "./swarm-service.js";
import { Summarizer, SummaryError } from "./summary.js";
import { DictationCleaner, DictationError } from "./dictation.js";
import { RepositoryBriefings } from "./repository-briefings.js";
import { RepositoryGraphs } from "./repository-graphs.js";
import { ContextTouches, hostProviderCapabilities, type SessionTouches } from "./context-touches.js";
import { UnderstandingService } from "./understanding.js";
import { UnderstandingCatalog, CatalogError } from "./understanding-catalog.js";
import { UnderstandingRuntime } from "./understanding-runtime.js";
import { createUnderstandingAdapter } from "./understanding-adapter.js";
import { WorkBriefService } from "./understanding-work.js";
import { WorkNarrativeStore } from "./understanding-work-narrative.js";
import { BehaviorError, UnderstandingBehaviorService } from "./understanding-behavior.js";
import { BalanceService } from "./balances.js";
import { SpritesService } from "./sprites/service.js";
import { LiveFeed } from "./live.js";
import { teamSnapshotVersion } from "./team-list.js";
import { Readings } from "./readings.js";
import { EGRESS_PROJECT, egressView } from "./egress.js";

const id = z.uuid();
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const permissionDelegationBodySchema = z.object({
  requestId: id,
  workspaceId: projectGroupIdSchema.optional(),
  all: z.literal(true).optional(),
  direction: z.string().max(4000).nullable().optional(),
}).strict().refine(body => (body.workspaceId === undefined) !== (body.all === undefined), { message: "Name exactly one workspace, or all: true." });
const permissionRevocationBodySchema = z.object({ requestId: id, workspaceId: projectGroupIdSchema }).strict();
const permissionRatesQuerySchema = z.object({
  scope: z.enum(["session", "task", "workspace", "host"]),
  id: z.string().min(1).max(200).optional(),
  hours: z.coerce.number().int().min(1).max(168).default(1),
}).strict().refine(query => (query.scope === "host") === (query.id === undefined), {
  message: "A session, task or workspace scope needs an id, and the host scope takes none.",
});
const createSchema = z
  .object({
    requestId: id,
    backend: z.enum(["infinite", "cmux"]).optional(),
    transport: z.enum(["pty", "headless"]).optional(),
    protocol: z.enum(["jsonl", "text"]).optional(),
    provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]),
    projectId: z.string().max(80),
    title: z.string().trim().min(1).max(100),
    generatedTitle: z.literal(true).optional(),
    prompt: z.string().max(24000).default(""),
    nativeArgs: z.array(z.string().max(8192).refine((s) => !s.includes("\0")))
      .max(256).refine((args) => args.join("").length <= 32000).optional(),
    localUi: z.boolean().optional(),
    cwd: z.string().max(4096).optional(),
    workspace: z.object({
      cwd: z.string().min(1).max(4096).refine(value => value.startsWith("/") && !value.includes("\0")),
      roots: z.array(z.string().min(1).max(4096).refine(value => value.startsWith("/") && !value.includes("\0"))).min(1).max(16),
      token: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().optional(),
  })
  .strict();
const ANSWER_REFUSALS = new Set([
  "prompt-changed",
  "unsupported",
  "invalid-option",
  "text-not-accepted",
]);
const inputSchema = z
  .object({
    requestId: id,
    text: z
      .string()
      .min(1)
      .max(32000)
      .regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/),
    submit: z.boolean().default(true),
    force: z.boolean().optional(),
  })
  .strict();
export function createApp(config: ProviderConfig, key: Buffer, options: {
  configFile?: string; processCensus?: HostProcesses; hostVerifier?: HostDriverVerifier; providers?: ProviderRegistry;
} = {}) {
  config.machine = machineIdentity(config, key);
  if ((config.cmux?.enabled || config.remote?.enabled) && runtimeSecurity(config.deployment).tenancy !== "single-tenant")
    throw new Error("Machine access and cmux require a single-tenant host");
  validateLinearConfig(config);
  const app = express();
  const mirroredProjects = runtimeSecurity(config.deployment).tenancy === "single-tenant" ? new MirroredProjects(config, key) : undefined;
  const enrollment = new RepoEnrollmentService(config, key, { isBusy: async projectId =>
    projectSync.applying(projectId) || projectSource.refreshing(projectId) || await projectRunning(projectId, true) });
  if (mirroredProjects) for (const pending of enrollment.listPendingRetirements()) { mirroredProjects.ensureForgotten(pending.projectId); enrollment.completeRetire(pending.projectId); }
  validateMcpConfig(config);
  validateReviewerDirectory(config);
  validateSpritesTokenPath(config);
  const sprites = config.sprites ? new SpritesService(config.sprites, config.stateDir, key) : undefined;
  let intakeAudience: ReturnType<typeof createIntakeAudienceGuard> | undefined;
  const setupJournal = mirroredProjects && new SetupJournal(config, key, mirroredProjects);
  setupJournal?.recover();
  const manager = new Manager(config, key, undefined, { sprites, projectContexts: new ProjectContexts(config, key, () => intakeAudience?.workspaceBindings()) });
  const projectSync = new ProjectSync(config, key, { inspectHybridSessions: () => inspectHybridSessions(config.stateDir, listSessions) });
  const desktopFiles = new DesktopFiles(config);
  const startsInFlight = new Map<string, number>();
  const routineStarts = new Set<string>();
  const projectFileChanges = new Set<string>();
  const projectConfigChanges = new Set<string>();
  let sourceChanged: (projectId: string) => void = () => {};
  let sourceAppliedGraph: (projectId: string, head: string) => void = () => {};
  let baseScanner: BaseScanner | undefined;
  let mainCheck: MainCheckService | undefined;
  const projectSource = new ProjectSourceService(config, { running: id => sessionRunningInProject(id), prefix: config.teams?.commandPrefix, onApplied: (id, head) => { sourceChanged(id); sourceAppliedGraph(id, head); }, onMirror: fetch => { baseScanner?.notify(fetch); mainCheck?.observe(fetch); } });
  const repositoryGraphs = config.repositoryGraphs
    ? new RepositoryGraphs(config.repositoryGraphs, config.projects, config.teams?.workspaceDir, config.teams?.commandPrefix)
    : undefined;
  const scheduleGraphForSession = (projectId: string) => {
    const project = config.projects.find(item => item.id === projectId);
    if (repositoryGraphs && project) void repositoryGraphs.refreshCurrent(projectId, project.path, "shared").catch(() => undefined);
  };
  const startInProject = async <T>(projectId: string, start: () => Promise<T>, routineStart = false): Promise<T> => {
    if (routineStarts.has(projectId) && !routineStart) throw new TeamError(409, "routine-starting", "A scheduled goal is being admitted for this project. Retry after it appears.");
    if (projectConfigChanges.has(projectId)) throw new TeamError(409, "project-config-changing", "Repository setup is being updated. Retry after it finishes.");
    if (projectFileChanges.has(projectId)) throw new DesktopError("files-changing", "Project files are being changed. Retry after the transfer finishes.");
    if (projectSource.isGithub(projectId) && projectSource.refreshing(projectId))
      throw new ProjectSourceError("A refresh from GitHub is updating this project. Start the session after it finishes.", "source-refreshing");
    if (projectSync.applying(projectId))
      throw new ProjectSyncError("A workspace sync is being applied to this project. Start the session after it finishes.", "sync-applying");
    startsInFlight.set(projectId, (startsInFlight.get(projectId) ?? 0) + 1);
    try { return await start(); } finally {
      const left = startsInFlight.get(projectId)! - 1;
      if (left) startsInFlight.set(projectId, left); else startsInFlight.delete(projectId);
    }
  };
  const linear = new LinearService(config, key);
  const summarizer = config.summaries ? new Summarizer(config.summaries) : undefined;
  const readings = new Readings(config, key, manager, summarizer);
  const ownerServices: { goals?: GoalService; missions?: MissionService; handoffs?: HandoffService } = {};
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  const auditChain = new AuditChain({ store: evidence, vaultKey: key });
  const halt = new HaltService({ config, key, deferEpochMint: true });
  let permissionDelegation: PermissionDelegationService | undefined;
  const audit = new AuditService({
    stateDir: config.stateDir, vaultKey: key, store: evidence, chain: auditChain, halt,
    config: config.audit, delegationDigest: () => permissionDelegation?.stateDigest(),
  });
  halt.useAudit(audit.haltAudit());
  const changeBus = new WorkChangeBus({
    assertNoActiveTx: () => {
      if (evidence.hasActiveTx()) throw new EvidenceError("nested-write", "WorkChangeBus.publish cannot run inside an active EvidenceTx.");
    },
  });
  manager.useChangeBus(changeBus);
  linear.useChangeBus(changeBus);
  const outbox = new EventOutbox(evidence);
  const effectOutbox = new DurableEffectQueue(evidence);
  const operationReceipts = new OperationReceiptStore(evidence);
  manager.useOperationReceipts(operationReceipts);
  let authorityGeneration = 0;
  const bumpAuthority = (scope: Extract<WorkChangeHint, { kind: "authority" }>["scope"], targetId?: string) => {
    authorityGeneration += 1;
    changeBus.publish({ kind: "authority", scope, ...(targetId ? { targetId } : {}), generation: authorityGeneration });
  };
  changeBus.subscribe(batch => {
    for (const item of batch.changes) {
      if (item.hint.kind === "authority" && item.hint.generation > authorityGeneration) {
        authorityGeneration = item.hint.generation;
      }
    }
  }, { kinds: ["authority"] });
  evidence.register(configurationModule());
  outbox.registerProjector(configurationProjector());
  evidence.register(outcomeModule());
  registerRouting(evidence, outbox);
  registerVerdicts(evidence, outbox);
  const signals = new SignalService({ store: evidence, changeBus });
  const ciSignals = config.ciSignals ? new CiSignalIngest({
    config, store: evidence, signals, source: projectId => enrollment.get(projectId).source,
  }) : undefined;
  if (!ciSignals) clearDisabledCi(evidence);
  let lateReceipts: () => void = () => {};
  baseScanner = new BaseScanner({
    store: evidence, mirrorPath: id => projectSource.mirrorPath(id), prefix: config.teams?.commandPrefix, holdDays: () => config.teams?.outcomes?.holdDays ?? HOLD_DAYS_DEFAULT,
    onApplied: scan => {
      signals.recordScan(scan); try { recordHindsightFromScan(evidence, scan); } catch {}
      try { ciSignals?.observe(scan); } catch {}
      lateReceipts();
    },
  });
  outbox.registerProjector(outcomeProjector(evidence, { prices: config.usage?.prices }));
  const evalHost: EvalHost = new EvalHost({ config, store: evidence, source: projectSource, hostLoad: manager.hostLoad, halt: () => halt, runs: () => teams.understandingRecords(), teams: () => teams, sessions: manager, cost: sessionId => sessionCostOf(usage.session(sessionId)), usage: () => usage, fuse: () => gate });
  const feedStore = config.feed?.surface === "off" ? undefined : new FeedStore(evidence, manager);
  feedStore?.useOperationReceipts(operationReceipts);
  const fuse = new FuseService({ config, key, store: evidence, audit: auditChain, spend: withFeedSpend(evidence, createFuseSpendReader(() => usage)), sessionExists: id => {
    try { manager.meta(id); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  } });
  const blackboard = new Blackboard(evidence, { changeBus });
  const teams: TeamService = new TeamService(config, key, manager, startInProject, linear, readings, {
    sprites, source: projectSource, audit: { store: evidence, chain: auditChain, gate: audit.gate, noteChainLag: source => audit.noteChainLag(source), clearChainLag: source => audit.clearChainLag(source) },
    graphs: repositoryGraphs,
    events: outbox, changeBus,
    capture: evalHost.capture, replayLaunchGate: input => evalHost.replayLaunchWait(input),
    entries: blackboard, ...(options.processCensus ? { processes: options.processCensus } : {}),
    delivery: deliveryPort(evidence),
    onMerged: id => {
      lateReceipts();
      void projectSource.refresh(id).then(status => {
        sourceChanged(id);
        if (status.appliedHead && !status.pending) scheduleGraphForSession(id);
      }, () => sourceChanged(id));
    },
    ownerActive: run => {
      if (ownerServices.goals?.retainsTeamRun(run.id) || ownerServices.missions?.retainsSubteamRun(run.id)) return true;
      return Boolean(run.handoff && ownerServices.handoffs?.ownsActiveTeam(run.id));
    },
  });
  teams.useEvidence(evidence);
  lateReceipts = () => { void teams.settleReceipts().catch(() => {}); };
  const router = new RoutingRecorder({ store: evidence }); teams.useRouter(router);
  const backfillOutcomes = outcomeBackfill(evidence, () => teams.understandingRecords(), {
    mapOf: projectId => config.projects.find(project => project.id === projectId)?.team?.features,
    now: () => new Date().toISOString(), prices: config.usage?.prices, storedOf: id => teams.outcomeBackfillContext(id),
  });
  backfillOutcomes();
  const usage = new UsageService(config, key, manager, evidence); const syncCosts = outcomeCostSync(evidence, config.usage?.prices); syncCosts();
  const balances = new BalanceService(config.usage?.accounts ?? {});
  usage.useBalances(balances);
  teams.useUsage(usage); const refreshHeadrooms = () => router.refreshHeadrooms(config.teams?.lineup, teams.providerLimitHistory(), config.usage?.prices); refreshHeadrooms(); usage.onUpdated(refreshHeadrooms); teams.onLimitsChanged(refreshHeadrooms);
  const goals = new GoalService(config, key, teams, linear);
  goals.useChangeBus(changeBus);
  goals.usePinReader(pinReaderOf(projectSource, () => config.teams?.commandPrefix));
  lateReceipts = () => { void teams.settleReceipts().then(() => goals.syncReceipts()).catch(() => {}); };
  ownerServices.goals = goals;
  const projectGroups = new ProjectGroupService(config, key, undefined, { appliedAt: id => projectSync.status(id).appliedAt });
  let permissionJournal: PermissionJournal | undefined;
  try {
    evidence.register(permissionJournalModule);
    permissionJournal = new PermissionJournal(evidence);
  } catch { permissionJournal = undefined; }
  try { permissionDelegation = new PermissionDelegationService(config, key, projectGroups, { audit: { store: evidence, chain: auditChain, noteChainLag: () => audit.haltAudit().noteChainLag?.() } }); }
  catch { console.warn("[Infinite] Permission delegation is unavailable on this host."); }
  const auditReady = audit.reconcileStartup();
  const permissionAgent: PermissionAgentServices = {};
  let permissionMeasurements: PermissionMeasurements | undefined;
  try {
    evidence.register(permissionMeasurementsModule);
    permissionMeasurements = new PermissionMeasurements(evidence);
  } catch { permissionMeasurements = undefined; }
  const permissionTurnGate: { hold?: PermissionTurnGate } = {};
  const decisionMonitor = config.permissionAgent?.decisionReview?.mode === "live" ? new DecisionMonitor() : undefined;
  const noSavedGrants = () => permissionDelegation?.statusFor("owner").savedProjectGrants === 0;
  const permissionCoreOptions = {
    ...hostReviewers(config, options.configFile, turn => {
      if (config.permissionAgent?.decisionReview && turn.purpose === "replay" && !noSavedGrants()) return false;
      return permissionTurnGate.hold?.(turn) ?? true;
    }, usage => permissionMeasurements?.recordUsage(usage)),
    results: permissionMeasurements,
  };
  void permissionCoreOptions.launcher.prepare();
  const permissionCore = createPermissionAgentCore({ ...permissionCoreOptions, resolvePath: realHostPath });
  permissionAgent.core = permissionCore;
  const permissionReplays = permissionMeasurements
    ? new PermissionReplayJobs({ core: () => createPermissionAgentCore({ ...permissionCoreOptions, purpose: "replay" }), measurements: permissionMeasurements, noSavedGrants,
      onSettled: () => { void teams.permissionAuthorityChanged().catch(() => {}); } })
    : undefined;
  const permissionState = permissionJournal ? openPermissionPipelineState(evidence) : undefined;
  const permissionControls = permissionJournal && permissionState ? new PermissionOwnerControls(permissionJournal, permissionState) : undefined;
  if (permissionAgent.core && permissionJournal && permissionDelegation && permissionState)
    permissionAgent.pipeline = new HostPermissionPipeline({
      core: permissionAgent.core, journal: permissionJournal, delegation: permissionDelegation, state: permissionState, monitor: decisionMonitor,
      halted: projectId => halt.check({ projectId }).state === "halted",
      haltEpoch: projectId => halt.epoch(projectId),
      auditGate: audit.gate,
    });
  const sessionPermissions: SessionPermissionRequests = new SessionPermissionRequests(config, manager, {
    delivery: () => permissionAgent.delivery,
    serves: projectId => permissionAgent.pipeline ? permissionAgent.pipeline.serves(projectId).served : true,
    authority: projectId => { const found = permissionDelegation?.coverage(projectId); return found?.covered ? found.authorityHash : undefined; },
    taskEnded: taskId => permissionAgent.pipeline?.taskEnded(taskId),
  }, { changeBus });
  manager.observeListings(rows => sessionPermissions.observe(rows));
  let permissionDeliveryStore: EvidenceDeliveryStore | undefined;
  const permissionAudit = permissionAuditPort(auditChain);
  if (permissionJournal) {
    try {
      evidence.register(permissionDeliveryModule);
      permissionDeliveryStore = new EvidenceDeliveryStore({ store: evidence, journal: permissionJournal, audit: permissionAudit });
    } catch { permissionDeliveryStore = undefined; }
  }
  const permissionDelivery = new InteractivePermissionDelivery({ pipeline: () => permissionAgent.pipeline, store: permissionDeliveryStore, auditGate: audit.gate });
  permissionAgent.delivery = permissionDelivery;
  teams.usePermissionAgent(permissionAgent);
  const settlePermissionAuthority = async (): Promise<AuthorityFence> => {
    let confirmed = await teams.permissionAuthorityChanged().catch(() => false);
    try { if (!await permissionDelivery.fenceRetired()) confirmed = false; } catch { confirmed = false; }
    return confirmed ? {} : { deliveryFence: "uncertain" };
  };
  const permissionAgentState = () => {
    try { return permissionAgent.pipeline && permissionDelivery.active() && permissionCore.readiness().ready ? "active" as const : "inactive" as const; }
    catch { return "inactive" as const; }
  };
  const headlessChannel = new HeadlessPermissionChannel({ key, target: manager.socketTarget, legacySockets: () => manager.activePermissionSockets(), sessions: manager, services: permissionAgent,
    requiresReceipt: session => teams.relayDelivery.requiresReceipt(session),
    publication: (session, action) => teams.relayDelivery.request(session, action),
    teamLive: session => teams.permissionAgentLive(session), teamSettled: runId => teams.permissions.authoritySettled(runId), teamTask: session => teams.permissionAgentTask(session),
    auditGate: audit.gate, audit: { store: evidence, port: permissionAudit } });
  permissionAgent.headless = headlessChannel;
  manager.useHeadlessChannel(headlessChannel);
  const missions = new MissionService(config, key, manager, teams, projectGroups);
  missions.useChangeBus(changeBus);
  ownerServices.missions = missions;
  const sweepEvidence = () => {
    lateReceipts();
    const goalIds = feedStore && new Set(goals.statuses().map(goal => feedGoalKey(goal.id)));
    evidence.sweep(id => teams.hasRecordFile(id) || missions.hasRecordFile(id) || Boolean(goalIds?.has(id)));
    blackboard.pruneTombstones();
    sweepExpiredOutcomes(evidence, new Date().toISOString(), undefined, config.teams?.outcomes?.retentionDays);
    sweepExpiredVerdicts(evidence, new Date().toISOString());
    sweepExpiredDecisions(evidence, new Date().toISOString());
    ciSignals?.sweep();
    operationReceipts.sweep();
    signals.sweep(); projectSync.scheduleGarbageCollection(true);
  };
  let evidenceSweep: NodeJS.Timeout | undefined;
  const advanceOutbox = () => {
    for (let pass = 0; pass < 20; pass++) {
      const result = outbox.advance();
      if (!result.pending || result.blocked.length > 0) break;
    }
    backfillOutcomes(); syncCosts();
  };
  let outboxTimer: NodeJS.Timeout | undefined;
  const closeEvidence = async () => { changeBus.close(); await effectOutbox.close().catch(() => {}); permissionCoreOptions.decisions?.transport.close(); baseScanner?.close(); clearInterval(evidenceSweep); clearInterval(outboxTimer); fuse.stop(); evalHost.close(); evidence.close(); };
  missions.useUsage(usage);
  usage.useResolvers({
    goalOfRun: runId => { const goal = goals.list().find(value => value.cycles.some(cycle => cycle.teamId === runId)); return goal ? { id: goal.id, title: goal.title } : undefined; },
    runTitle: runId => { try { return teams.get(runId).title; } catch { return undefined; } },
    projectName: projectId => config.projects.find(project => project.id === projectId)?.name,
    sessionTitle: sessionId => { try { return manager.meta(sessionId).session.title; } catch { return undefined; } },
  });
  const projectSchema = z.string().regex(/^[a-z0-9-]{1,80}$/);
  const cmux = config.cmux?.enabled ? new CmuxSessions(config, key, manager.projectContexts) : undefined;
  const handoffs: HandoffService = new HandoffService(config, key, manager, teams, startInProject, async (sessionId, projectId) => {
    const sourcePath = realpathSync(manager.meta(sessionId).session.cwd);
    for (const project of config.projects) {
      if (!handoffPathsOverlap(sourcePath, realpathSync(project.path))) continue;
      if ((startsInFlight.get(project.id) ?? 0) > (project.id === projectId ? 1 : 0) ||
          goals.activeForProject(project.id) || teams.activeForProject(project.id) ||
          projectSync.applying(project.id) || projectFileChanges.has(project.id) || projectConfigChanges.has(project.id))
        throw new TeamError(409, "project-busy", "Another operation may still be using this repository. Finish it before handing off work.");
    }
    const external = (await listSessions()).filter(session => session.backend === "cmux");
    if (external.some(session => session.id !== sessionId && session.status !== "exited" &&
        (session.projectId === projectId || handoffPathsOverlap(sourcePath, realpathSync(session.cwd)))))
      throw new TeamError(409, "project-busy", "Another native session may still be using this project. Release it before handing off work.");
  });
  ownerServices.handoffs = handoffs;
  const assertNoHandoff = (projectId: string) => {
    if (handoffs.activeForProject(projectId)) throw new TeamError(409, "handoff-in-progress", "This project is transferring a task to a team. Wait for its checkpoint to finish.");
  };
  intakeAudience = createIntakeAudienceGuard({ config, groups: projectGroups, sourceAppliedHead: projectId => projectSource.status(projectId).appliedHead });
  const createMission = createIntakeMissionCreator({ config, missions, groups: projectGroups, audience: intakeAudience, assertNoHandoff });
  const intakeStore = config.intake ? new IntakeStore(config, key) : undefined;
  const intakeSlackClient = config.intake?.slack ? new SlackClient({ botTokenFile: config.intake.slack.botTokenFile, appTokenFile: config.intake.slack.appTokenFile, endpoint: config.intake.slack.endpoint, teamId: config.intake.slack.teamId, organizationScope: config.intake.slack.organizationScope, workspaceAllowed: intakeAudience.workspacesAllowed }) : undefined;
  const intake = config.intake && intakeStore ? new IntakeService(config, intakeStore, missions, new IntakeLinear(linear), { create: createMission, threads: intakeSlackClient, audience: intakeAudience, ...(config.intake.slack?.classify ? { router: text => readings.requestRoute(text) } : {}) }) : undefined;
  const mcpService = config.mcp && intakeStore && intake ? new McpRequestService(config, intakeStore, intake, missions, projectGroups) : undefined;
  const mcp = mcpService ? createMcpServer(config, mcpService) : undefined;
  const intakeSlack = intakeStore && intakeSlackClient && intake ? new IntakeSlackSurface(config, intakeStore, missions, teams, intakeSlackClient, { audience: intakeAudience, direct: input => intake.requestFromSlack(input) }) : undefined;
  const resumable = (session: { status: string; provider: string; runtime?: Session["runtime"]; workspace?: unknown; team?: unknown; nativeSession?: unknown; resumeNativeSession?: unknown }) =>
    session.status === "exited" && session.runtime?.transport !== "headless" && !session.workspace && !session.team && Boolean(session.nativeSession || (session.provider !== "antigravity" && session.resumeNativeSession)) && ["claude", "codex", "opencode", "antigravity"].includes(session.provider);
  const executionLocation = (session: { executionLocation?: "cloud" | "laptop"; workspace?: unknown }): "cloud" | "laptop" =>
    session.executionLocation ?? (session.workspace ? "laptop" : "cloud");
  const usageRow = (id: string) => { const row = usage.session(id); return row.measured ? { usage: row } : {}; };
  const listSessions = async (options: { includeFullMessage?: boolean } = {}) => {
    const native = (await manager.list({ includeFullMessage: true })).filter(session => !isEvalSession(session)).map(session => {
      const handoff = handoffs.listedView(session.id);
      const managed = managedBy(session);
      return { ...session, ...(managed ? { managedBy: managed } : {}), handoff, ...usageRow(session.id), executionLocation: executionLocation(session), backend: "infinite" as const, machineId: config.machine!.id,
        resumable: resumable(session) && ["unavailable", "available"].includes(handoff.status) };
    });
    const known = new Set(native.filter(s => s.status === "running" && s.nativeSession && s.pid)
      .map(s => `${s.provider}:${s.nativeSession!.id}:${s.pid}`));
    const external = cmux ? (await cmux.list()).filter(s => s.status !== "running" || !s.nativeSession || !s.pid || !known.has(`${s.provider}:${s.nativeSession.id}:${s.pid}`)) : [];
    const merged = readings.merge([...native, ...external.map(s => ({ ...s, backend: "cmux" as const, machineId: config.machine!.id, resumable: resumable(s) }))]);
    return options.includeFullMessage === true ? merged : merged.map(session => ({ ...session, attention: publicAttention(session.attention, promptOwner(session, sessionPermissions, teams)) }));
  };
  const sessionDetail = async (sessionId: string) => {
    if (cmux && !existsSync(join(config.stateDir, "sessions", sessionId, "meta.sealed"))) {
      const session = await cmux.get(sessionId);
      return { ...session, machineId: config.machine!.id, resumable: resumable(session) };
    }
    const session = withoutCodeMode({ ...manager.meta(sessionId).session, ...(await manager.state(sessionId, true)) });
    const handoff = handoffs.view(sessionId);
    const managed = managedBy(session);
    const { generatedTitle: _generatedTitle, ...publicSession } = readings.merge([session], false)[0];
    return { ...publicSession, ...(managed ? { managedBy: managed } : {}), handoff, executionLocation: executionLocation(session), backend: "infinite", machineId: config.machine!.id,
      resumable: resumable(session) && ["unavailable", "available"].includes(handoff.status) };
  };
  const sessionEvents = async (sessionId: string, after: number, limit = 200, types?: Set<string>) => {
    if (cmux && !existsSync(join(config.stateDir, "sessions", sessionId, "meta.sealed"))) {
      await cmux.get(sessionId);
      return cmux.events(sessionId, after, limit, types);
    }
    return manager.events(sessionId, after, limit, types);
  };
  let missionProgressService: ReturnType<typeof registerMissionReadRoutes> | undefined;
  const live = new LiveFeed({
    sessions: async () => ({ sessions: await listSessions() }),
    teams: () => ({ teams: teams.list() }),
    version: teamSnapshotVersion,
    goals: () => ({ goals: goals.list() }),
    missions: () => ({ missions: missions.list() }),
    missionProgress: (missionId, cursor) => missionProgressService
      ? missionProgressService.read(missionId, cursor)
      : Promise.reject(new Error("Mission progress unavailable")),
    blackboard: runId => blackboard.liveWatermark(runId),
    session: sessionDetail,
    events: (sessionId, after) => sessionEvents(sessionId, after),
    cmuxEnabled: () => Boolean(cmux),
    authorityGeneration: () => authorityGeneration,
  }, 750, { changeBus });
  const hasUnreadableLiveSession = async () => (await liveSessions((await manager.unreadableActiveStates()).map(({ state }) => state), sprites)).length > 0;
  async function sessionRunningInProject(projectId: string) {
    if (startsInFlight.has(projectId) || projectFileChanges.has(projectId) || projectConfigChanges.has(projectId)) return true;
    const project = config.projects.find(p => p.id === projectId);
    if (!project) return true;
    const canonical = (value: string) => { try { return realpathSync(value); } catch { return resolve(value); } };
    const tree = canonical(project.path);
    const insideTree = (cwd: unknown) => {
      if (typeof cwd !== "string" || !cwd) return true;
      const target = canonical(cwd);
      return target === tree || target.startsWith(tree.endsWith(sep) ? tree : `${tree}${sep}`);
    };
    let sessions: Awaited<ReturnType<typeof listSessions>>;
    try { if (await hasUnreadableLiveSession()) return true; sessions = await listSessions(); } catch { return true; }
    return (await liveSessions(sessions.filter(s => s.projectId === projectId && s.executionLocation !== "laptop" && insideTree((s as { cwd?: unknown }).cwd)), sprites)).length > 0;
  }
  const projectRunning = async (projectId: string, ignoreConfigChange = false) => {
    if (!ignoreConfigChange && projectConfigChanges.has(projectId)) return true;
    if (startsInFlight.has(projectId) || handoffs.activeForProject(projectId) || teams.activeForProject(projectId) || goals.activeForProject(projectId)) return true;
    let sessions: Awaited<ReturnType<typeof listSessions>>;
    try { if (await hasUnreadableLiveSession()) return true; sessions = await listSessions(); } catch { return true; }
    return (await liveSessions(sessions.filter(s => s.projectId === projectId && s.executionLocation !== "laptop"), sprites)).length > 0;
  };
  const routineProjectBusy = async (projectId: string) => {
    if (routineStarts.has(projectId) || projectFileChanges.has(projectId) || projectSync.applying(projectId) || projectSource.refreshing(projectId)) return true;
    if (missions.list().some(mission => mission.repoProjectIds.includes(projectId) && !["ready-for-review", "cancelled"].includes(mission.status))) return true;
    return projectRunning(projectId);
  };
  const routines = new RoutineService(config, key, goals, {
    isProjectBusy: routineProjectBusy,
    startGoal: async (request, admit) => {
      try { goals.get(request.requestId); return await goals.create(request, admit); }
      catch (error) { if (!(error instanceof TeamError) || error.code !== "goal-not-found") throw error; }
      if (await routineProjectBusy(request.projectId)) throw new TeamError(409, "routine-project-busy", "This project already has active work. The routine has not launched another goal.");
      if (startsInFlight.has(request.projectId) || goals.activeForProject(request.projectId) || teams.activeForProject(request.projectId))
        throw new TeamError(409, "routine-project-busy", "Work started in this project while the routine checked it.");
      routineStarts.add(request.projectId);
      try {
        assertNoHandoff(request.projectId);
        return await startInProject(request.projectId, () => goals.create(request, admit), true);
      } finally { routineStarts.delete(request.projectId); }
    },
  });
  let reconcileDeviceAuth: (() => void) | undefined;
  const checkpointPublicKey = audit.publicKeyHex();
  if (config.remote?.checkpointPublicKey && config.remote.checkpointPublicKey !== checkpointPublicKey) throw new Error("remote.checkpointPublicKey does not match the host audit signing key");
  const { pushStore, deviceAudit, deviceRegistry, remoteBridge, hostKey, enrollmentService, hostCliEnrollmentIpc } = createDeviceRuntime(config, key, { onDeviceAuthChanged: () => reconcileDeviceAuth?.(), checkpointPublicKey });
  const authority = createAuthorityRuntime({
    config, key, evidence, halt, deviceAuth: deviceRegistry, enrollment, mirroredProjects, delegation: permissionDelegation,
    projectContexts: manager.projectContexts, groups: projectGroups, audienceGuard: intakeAudience,
    intakeStore, intake, intakeSlack, migrateLegacyIntake: (_store, record) => intake?.migrateLegacyRecord(record) ?? "deferred",
    audit: createAuthorityAuditHook(evidence, auditChain, audit),
    skipInitialReconcile: true,
  });
  reconcileDeviceAuth = () => { try { authority.coordinator.reconcileLiveConfig(["device-auth"]); } catch {} };
  const authorityDeps = { coordinator: authority.coordinator, effectGate: authority.effectGate, ledger: authority.ledger };
  manager.useAuthority(authorityDeps);
  cmux?.useAuthority(authorityDeps);
  sprites?.operations.useBeforeDispatch(op => acquireSpriteDispatchPermit(authorityDeps, op, op.spec.env.INFINITE_PROJECT_ID));
  permissionAgent.pipeline?.useEnrollmentEpoch?.(projectId => {
    const resolved = authority.coordinator.resolveScope({ kind: "enrollment", scopeId: projectId });
    return resolved.ok && resolved.record.active ? `${resolved.record.generation}:${resolved.record.bindingDigest}` : undefined;
  });
  permissionDelivery.useAuthority(authorityDeps);
  headlessChannel.useAuthority(authorityDeps);
  mcpService?.useAuthority(authorityDeps);
  intake?.useAuthority(authorityDeps);
  intakeSlack?.useAuthority(authorityDeps);
  attachEntityProvenanceHooks({ authority: authorityDeps, projectContexts: manager.projectContexts, missions, goals });
  authority.hintBus.subscribe("authority.changed", hint => {
    for (const scope of hint.scopes) bumpAuthority(scope.kind, scope.scopeId);
  });
  permissionTurnGate.hold = () => { const view = halt.view(); return view.readable && !view.host; };
  halt.useServices({ routines, goals, missions, teams }, teamId => goals.ownsActiveTeam(teamId) || missions.ownsActiveSubteam(teamId));
  const gate = halt.gate(fuse);
  mainCheck = new MainCheckService({ config, key, mirrorPath: id => projectSource.mirrorPath(id), halt, hostLoad: manager.hostLoad, ...(options.processCensus ? { ports: { processes: options.processCensus } } : {}) });
  manager.useFuse(gate);
  teams.useFuse(gate);
  goals.useFuse(gate);
  missions.useFuse(gate);
  routines.useFuse(gate);
  routines.useChangeBus(changeBus);
  routines.useSignals(signals.reader(), goalIds => {
    const wanted = new Set(goalIds);
    return goals.understandingRecords().filter(goal => wanted.has(goal.id))
      .flatMap(goal => [...goal.cycles.map(cycle => cycle.teamId), ...(goal.activeTeamId ? [goal.activeTeamId] : [])]);
  });
  goals.useSignals(signals.reader());
  fuse.start();
  const desktopResources = new DesktopResources(config, () => listSessions());
  const changeProjectFiles = async <T>(projectId: string, action: () => Promise<T>) => {
    if (projectFileChanges.has(projectId)) throw new DesktopError("files-changing", "Project files are being changed. Retry after the transfer finishes.");
    projectFileChanges.add(projectId);
    let held = false;
    try {
      if (await projectRunning(projectId)) throw new DesktopError("session-running", "Stop this project's running sessions before replacing files");
      if (projectSync.applying(projectId)) throw new DesktopError("sync-applying", "A workspace sync is being applied. Retry after it finishes.");
      if (projectSource.refreshing(projectId)) throw new DesktopError("source-refreshing", "A refresh from GitHub is updating this project. Retry after it finishes.");
      startsInFlight.set(projectId, (startsInFlight.get(projectId) ?? 0) + 1); held = true;
      return await action();
    } finally {
      if (held) { const left = startsInFlight.get(projectId)! - 1; if (left) startsInFlight.set(projectId, left); else startsInFlight.delete(projectId); }
      projectFileChanges.delete(projectId);
    }
  };
  const dictationCleaner = config.dictation ? new DictationCleaner(config.dictation) : undefined;
  const repositoryBriefings = config.repositoryBriefings
    ? new RepositoryBriefings(config.repositoryBriefings, manager, config.projects, config.teams?.workspaceDir)
    : undefined;
  repositoryBriefings?.useUsage(usage);
  const understandingCatalog = new UnderstandingCatalog({ config, key, groups: projectGroups });
  const understandingAdapter = createUnderstandingAdapter(config);
  const understandingRuntime = new UnderstandingRuntime({ config, key, groups: projectGroups, catalog: understandingCatalog, adapter: understandingAdapter });
  sourceChanged = id => understandingRuntime.sourceChanged(id);
  sourceAppliedGraph = (id, head) => {
    if (!repositoryGraphs) return;
    const project = config.projects.find(item => item.id === id);
    if (!project) return;
    void repositoryGraphs.refresh(id, project.path, head, "shared").catch(() => undefined);
  };
  const understandingBehaviors = new UnderstandingBehaviorService({ config, key, groups: projectGroups, catalog: understandingCatalog, runtime: understandingRuntime });
  const understanding = new UnderstandingService({ config, key, manager, groups: projectGroups, missions, teams, goals, briefings: repositoryBriefings,
    knowledge: { read: workspaceId => ({ schemaVersion: 1, catalog: understandingCatalog.read(workspaceId), ...understandingRuntime.read(workspaceId) }) },
  });
  async function inputAuthority(sessionId: string, res: express.Response) {
    const op = workerOperationIdentity();
    return (await manager.state(sessionId)).capabilities?.inputControl
      ? { actor: res.locals.actor, leaseId: res.locals.leaseId, ...op } : {};
  }
  const eventStreamCounts = new Map<string, number>();
  const origin = new URL(config.origin);
  let listeningPort = config.port;
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
    });
    if (req.headers.authorization?.startsWith("InfiniteRemote ")) {
      if (!remoteBridge.authenticateLoopbackHeader(req))
        return res.status(401).json({ error: "Connect with a device key" });
    } else if (req.headers.authorization?.startsWith("InfiniteHostCli ")) {
      if (!hostCliEnrollmentIpc.authorize(req))
        return res.status(401).json({ error: "Host CLI enrollment authorization failed" });
    } else if (req.headers.origin && req.headers.origin !== origin.origin)
      return res.status(403).json({ error: "Origin is not allowed" });
    const allowedHosts = [
      origin.host,
      `127.0.0.1:${config.port}`,
      `localhost:${config.port}`,
      `127.0.0.1:${listeningPort}`,
      `localhost:${listeningPort}`,
    ];
    if (!allowedHosts.includes(req.headers.host ?? ""))
      return res.status(403).json({ error: "Host is not allowed" });
    next();
  });
  app.post("/api/login", (_req, res) =>
    res.status(403).json({ code: "browser-sessions-disabled", error: "Browser sign-in is disabled on this instance" }));
  signedCiRoute(app, ciSignals);
  app.use((req, res, next) => /^\/api\/projects\/[^/]+\/sync\/commit$/.test(req.path) || PERMISSION_REPLAY_PATH.test(req.path) || CI_OWNER_PATH.test(req.path) ? next()
    : express.json({ limit: /^\/api\/sessions\/[^/]+\/opencode(?:\/|$)/.test(req.path) ? "8mb" : "96kb" })(req, res, next));
  hostCliEnrollmentIpc.registerRoutes(app);
  function authenticate(token: string) {
    deviceRegistry.refreshIfChanged();
    return deviceRegistry.findByToken(token);
  }
  function authenticateRequest(req: express.Request) {
    deviceRegistry.refreshIfChanged();
    if (!deviceRegistry.isHealthy()) return undefined;
    if (req.headers.authorization?.startsWith("InfiniteRemote ")) return remoteBridge.authenticateLoopbackHeader(req);
    const bearer = req.headers.authorization?.match(/^Bearer (.{32,200})$/)?.[1];
    return bearer ? deviceRegistry.findByToken(bearer) : undefined;
  }
  app.use("/api", (req, res, next) => {
    const device = authenticateRequest(req);
    if (!device)
      return res.status(401).json({ error: "Connect with a device key" });
    res.locals.role = device.role;
    res.locals.deviceId = device.id;
    res.locals.authCredentialHash = devicePrincipalKey(device);
    const clientId = req.get("X-Infinite-Client");
    res.locals.actor = controlActor(device, clientId ? id.parse(clientId) : "legacy");
    res.locals.leaseId = id.optional().parse(req.get("X-Infinite-Control"));
    next();
  });
  app.use("/api", authorityWriteFence(context => authority.settleWriteFence(settlePermissionAuthority, context)));
  const requireRole =
    (roles: Role[]): express.RequestHandler =>
    (_req, res, next) =>
      roles.includes(res.locals.role)
        ? next()
        : void res.status(403).json({
            error: "This device is not allowed to perform that action",
          });
  registerOperationRoutes(app, { teams, goals, missions, manager, cmux, receipts: operationReceipts, evidence, requireRole });
  const managedBy = (session: Pick<Session, "team">): Session["managedBy"] => {
    const assignment = session.team;
    if (!assignment) return undefined;
    if (assignment.role === "mission-coordinator") return { kind: "mission", missionId: assignment.runId };
    try {
      const missionId = teams.missionIdOf(assignment.runId);
      return missionId ? { kind: "mission", missionId, teamId: assignment.runId } : undefined;
    }
    catch (error) {
      if (error instanceof TeamError && error.code === "team-not-found") return undefined;
      throw error;
    }
  };
  const missionManagedSession = (sessionId: string) => Boolean(managedBy(manager.meta(sessionId).session));
  const missionManagedError = { error: "This session is run by its mission coordinator. Talk to the coordinator from the mission.", code: "mission-managed" };
  const missionGuard = (exception?: "sprite-recovery"): express.RequestHandler => (req, res, next) => {
    const param = req.params.id ?? req.params[0];
    const sessionId = Array.isArray(param) ? param[0] : param;
    if (!sessionId || !id.safeParse(sessionId).success) return next();
    try {
      const session = manager.meta(sessionId).session;
      const recovery = exception === "sprite-recovery" && res.locals.role === "owner" && session.team && session.runtime?.transport === "sprite";
      if (!recovery && managedBy(session)) return void res.status(409).json(missionManagedError);
      next();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return next();
      next(error);
    }
  };
  const refuseMissionManaged = missionGuard();
  const refuseTeamSessionDeletion: express.RequestHandler = (req, res, next) => {
    const param = req.params.id;
    const sessionId = Array.isArray(param) ? param[0] : param;
    if (!sessionId || !id.safeParse(sessionId).success) return next();
    try {
      if (manager.meta(sessionId).session.team)
        return void res.status(409).json({ code: "team-session", error: "Team sessions cannot be deleted individually" });
      next();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return next();
      next(error);
    }
  };
  const refuseManagedOutsideProviderPrompt: express.RequestHandler = (req, res, next) => {
    const param = req.params.id ?? req.params[0];
    const sessionId = Array.isArray(param) ? param[0] : param;
    if (!sessionId || !id.safeParse(sessionId).success) return next();
    void (async () => {
      if (!missionManagedSession(sessionId)) return next();
      if ((await manager.state(sessionId)).attention?.state === "needs-you") return next();
      res.status(409).json(missionManagedError);
    })().catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") next();
      else next(error);
    });
  };
  const refuseManagedClaim: express.RequestHandler = (req, res, next) =>
    req.body?.action === "claim" || req.body?.action === "renew" ? refuseManagedOutsideProviderPrompt(req, res, next) : next();
  const providers = options.providers ?? new ProviderRegistry(config.customDrivers, options.hostVerifier);
  registerProviderRoutes(app, { config, requireRole, providers });
  const swarms = new SwarmRunService({ config, key, halt, fuse, manager, providers });
  registerSwarmRoutes(app, { swarms, requireRole });
  app.get("/api/me", (_req, res) =>
    res.json({
      role: res.locals.role,
      deviceId: res.locals.deviceId,
      machine: { ...config.machine, environment: config.environment },
      backends: ["infinite", ...(cmux ? ["cmux"] : [])],
      backendProviders: { infinite: Object.keys(config.agents).filter(p => p !== "demo" || config.enableDemo), cmux: cmux ? ["claude", "codex"].filter(p => p in config.agents) : [] },
      terminal: { stream: true, duplex: true, snapshot: true, control: true, raw: res.locals.role === "owner" },
      nativeUi: ["codex", "opencode"].filter(provider => config.agents[provider as "codex" | "opencode"]),
      execution: { laptop: Boolean(config.agents.codex) && runtimeSecurity(config.deployment).tenancy === "single-tenant", cloudHandoff: Boolean(config.agents.codex) && runtimeSecurity(config.deployment).tenancy === "single-tenant", default: "cloud" as const },
      environment: config.environment,
      security: runtimeSecurity(config.deployment),
      providers: Object.keys(config.agents).filter(
        (p) => p !== "demo" || config.enableDemo,
      ),
      providerCapabilities: hostProviderCapabilities(config.enableDemo),
      teams: { enabled: Boolean(config.teams), repoEnrollment: 1, permissionDelegation: 1, establishChecks: 1, sessionHandoff: 1, projectSource: 1, autonomyMode: 1, routing: 1, routingAuto: 1, routingPoints: 1, search: 1, optimizationRelay: 1, objective: 1, mainCheck: 1, frozen: 1, maxParallelism: 4, ...(config.teams?.lineup ? { lineup: config.teams.lineup, evaluatorOverlaps: evaluatorOverlaps(config.teams.lineup) } : {}) },
      permissions: { workspaceDelegation: 1, decisionLog: 1, onboardingCoverage: 1 },
      goals: { enabled: goals.enabled() },
      missions: { enabled: missions.enabled() },
      usage: { enabled: Boolean(config.usage), budgets: config.usage?.budgets ?? {} },
      providerLimits: teams.providerLimits(),
      projects: config.projects.map(({ id, name, path, team, linear }) => ({ id, name, path, ...(team ? { team } : {}), ...(linear ? { linear: { enabled: true } } : {}) })),
      capabilities: {
        headlessTransport: 1,
        ...(mirroredProjects ? { workspaceMirror: 1, mirrorForget: 1, projectSetup: 1 } : {}),
        signals: true,
        answer: ["owner", "controller"].includes(res.locals.role),
        push: Boolean(config.push?.enabled),
        ...(repositoryBriefings || summarizer ? { summaries: { model: repositoryBriefings?.model ?? summarizer!.model } } : {}),
        ...(dictationCleaner ? { dictation: { model: dictationCleaner.config.model } } : {}),
        ...(repositoryBriefings ? { repositoryBriefings: { model: repositoryBriefings.model, automatic: config.repositoryBriefings!.automatic } } : {}),
        ...(config.remote?.enabled ? { remoteTerminal: 1, remoteProtocolV2: 1, deviceEnrollment: 1 } : {}),
        desktop: { resources: 1, files: 1, fileTransfer: 1, chunkBytes: DESKTOP_LIMITS.chunkBytes, maxFileBytes: DESKTOP_LIMITS.maxFileBytes },
        swarmContext: 1, ...(feedStore ? { feed: 1 } : {}), liveEvents: 2, operationCorrelation: 1,
      },
      audit: audit.meAudit(),
    }),
  );
  registerAuditRoutes(app, { audit, requireRole });
  const usageUnavailable = { error: "The usage ledger is unavailable" };
  const ledgerUnavailable = (error: unknown) => error instanceof EvidenceError && error.code === "unavailable";
  const requireLedger = () => { if (!usage.readable()) throw new EvidenceError("unavailable", "The usage ledger is unavailable."); };
  registerInterruptedTaskMetricsRoute(app, { runs: filter => teams.interruptedTaskRuns(filter), evidence });
  app.use("/api/usage", (_req, res, next) => usage.available() ? next() : void res.status(503).json(usageUnavailable));
  app.get("/api/usage", (_req, res) => res.json(usage.summary()));
  app.get("/api/evidence/status", (_req, res) => res.json(evidence.describe()));
  app.get("/api/linear/status", (_req, res) => res.json(linear.status()));
  app.get("/api/fuse", (_req, res) => res.json(fuse.view()));
  app.get("/api/egress", requireRole(["owner"]), (req, res) => {
    const project = req.query.project;
    if (project !== undefined && (typeof project !== "string" || !EGRESS_PROJECT.test(project))) return void res.status(400).json({ error: "Invalid project" });
    res.json(egressView(config, project));
  });
  const fuseCloseSchema = z.discriminatedUnion("scope", [
    z.object({ scope: z.literal("host") }).strict(),
    z.object({ scope: z.literal("project"), projectId: z.string().min(1) }).strict(),
  ]);
  app.post("/api/fuse/close", requireRole(["owner"]), (req, res) => {
    const body = fuseCloseSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "Invalid fuse close request" });
    const scope = body.data, projectId = scope.scope === "project" ? scope.projectId : undefined;
    if (projectId !== undefined && !config.projects.some(project => project.id === projectId))
      return void res.status(404).json({ error: "Project not found" });
    const result = fuse.close(scope);
    if (result === "unmeasurable") return void res.status(409).json({ error: "The fuse cannot close until its launch record can be read", code: "unmeasurable" });
    if (result === "write-failed") return void res.status(503).json({ error: "The fuse could not record the close", code: "write-failed" });
    return void res.json({ result, view: fuse.view() });
  });
  app.get("/api/halt", (_req, res) => res.json(halt.view()));
  const haltNote = z.string().trim().min(1).max(500);
  const haltEngageSchema = z.discriminatedUnion("scope", [
    z.object({ requestId: z.uuid(), scope: z.literal("host"), reason: haltNote.optional() }).strict(),
    z.object({ requestId: z.uuid(), scope: z.literal("project"), projectId: z.string().min(1), reason: haltNote.optional() }).strict(),
  ]);
  const haltReleaseSchema = z.discriminatedUnion("scope", [
    z.object({ requestId: z.uuid(), scope: z.literal("host"), keepPaused: z.boolean().optional() }).strict(),
    z.object({ requestId: z.uuid(), scope: z.literal("project"), projectId: z.string().min(1), keepPaused: z.boolean().optional() }).strict(),
  ]);
  const haltTarget = (body: { scope: "host" } | { scope: "project"; projectId: string }): HaltTarget =>
    body.scope === "host" ? { scope: "host" } : { scope: "project", projectId: body.projectId };
  const haltActor = (res: express.Response) => ({ deviceId: String(res.locals.deviceId), label: String(res.locals.actor?.label ?? "Paired device") });
  const projectMissing = () => new TeamError(404, "project-not-found", "Project not found");
  app.post("/api/halt", requireRole(["owner"]), async (req, res) => {
    const body = haltEngageSchema.parse(req.body), target = haltTarget(body);
    if (target.scope === "project" && !config.projects.some(project => project.id === target.projectId)) throw projectMissing();
    const out = await halt.engage(target, { requestId: body.requestId, ...(body.reason === undefined ? {} : { reason: body.reason }) }, haltActor(res));
    bumpAuthority(target.scope === "project" ? "project-halt" : "host-halt", target.scope === "project" ? target.projectId : undefined);
    res.json(out);
  });
  app.post("/api/halt/release", requireRole(["owner"]), async (req, res) => {
    const body = haltReleaseSchema.parse(req.body), target = haltTarget(body);
    if (target.scope === "project" && !config.projects.some(project => project.id === target.projectId) &&
        !halt.view().projects.some(project => project.projectId === target.projectId)) throw projectMissing();
    const out = await halt.release(target, { requestId: body.requestId, ...(body.keepPaused === undefined ? {} : { keepPaused: body.keepPaused }) }, haltActor(res));
    bumpAuthority(target.scope === "project" ? "project-halt" : "host-halt", target.scope === "project" ? target.projectId : undefined);
    res.json(out);
  });
  registerAuthorityRoutes(app, { requireRole, coordinator: authority.coordinator, actorId: res => String(res.locals.deviceId) });
  const sessionCost: CostLookup = sessionId => sessionCostOf(usage.session(sessionId));
  const profileLabels = (): ((profileId: string) => string | undefined) => {
    const labels = new Map<string, string>();
    for (const run of teams.list()) for (const member of run.members) {
      const profile = member.modelProfile;
      if (profile && !labels.has(profile.id)) labels.set(profile.id, profile.label);
    }
    for (const profile of config.teams?.lineup ? lineupProfiles(config.teams.lineup) : []) labels.set(profile.id, profile.label);
    return profileId => labels.get(profileId);
  };
  const configuredIdentity: ProfileIdentityOf = profileId => {
    const profile = config.teams?.lineup ? lineupProfiles(config.teams.lineup).find(candidate => candidate.id === profileId) : undefined;
    if (!profile) return undefined;
    const identity = profileIdentity(profile, profile.provider);
    return { provider: identity.provider, model: identity.model ?? "default", effort: identity.effort ?? null };
  };
  app.get("/api/usage/models", (req, res) => {
    const query = z.object({ role: z.string().trim().min(1).max(40).optional() }).strict().parse(req.query);
    const role = query.role ?? "implementer";
    try {
      if (role !== "implementer" && role !== "scout") return void res.json(scorecardFromRows([], { role, label: () => undefined, cost: sessionCost }));
      const { rows } = productionRows(evidence, role);
      const epoch = currentEpochs(evidence, new Date().toISOString());
      return void res.json(scorecardFromRows(rows, { role, label: profileLabels(), identity: configuredIdentity, epoch, cost: sessionCost }));
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  app.get("/api/usage/daily", (req, res, next) => { try { const query = z.object({ days: z.coerce.number().int().min(1).max(366).default(30), tz: z.string().default("UTC"), project: z.string().optional() }).strict().parse(req.query); return void res.json(usage.daily({ days: query.days, tz: query.tz, projectId: query.project })); } catch (error) { if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone or day range" }); return next(error); } });
  app.get("/api/usage/projects", (req, res, next) => { try { const query = z.object({ tz: z.string().default("UTC") }).strict().parse(req.query); return void res.json(usage.projects({ tz: query.tz })); } catch (error) { if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone" }); return next(error); } });
  app.get("/api/usage/projects/:id", (req, res, next) => { try { const query = z.object({ tz: z.string().default("UTC") }).strict().parse(req.query), result = usage.project(String(req.params.id), { tz: query.tz }); if (!result) return void res.status(404).json({ error: "Project usage not found" }); return void res.json(result); } catch (error) { if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone" }); return next(error); } });
  registerRepairMetricsRoute(app, { runs: filter => teams.repairMetricsRuns(filter), memberUsage: (runId, memberId) => usage.memberFinal(runId, memberId), evidence, readable: () => usage.readable() });
  app.put("/api/usage/accounts/:id/plan", requireRole(["owner"]), (req, res) => {
    const accounts = config.usage?.accounts, accountId = String(req.params.id);
    const account = accounts && Object.hasOwn(accounts, accountId) ? accounts[accountId] : undefined;
    if (!account) return void res.status(404).json({ error: "Usage account not found" });
    if (account.kind !== "subscription") return void res.status(400).json({ error: "Only subscription plans can be updated" });
    const body = usagePlanSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "Invalid usage plan" });
    requireLedger();
    usage.setPlan(accountId, body.data.planUsd);
    return void res.json({ accounts: usage.summary().accounts });
  });
  app.post("/api/usage/balances/refresh", requireRole(["owner"]), async (_req, res) => { requireLedger(); await balances.refresh(true); return res.json({ accounts: usage.summary().accounts }); });
  app.use("/api/usage", (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => ledgerUnavailable(error) ? void res.status(503).json(usageUnavailable) : next(error));
  const outcomeCellsQuery = z.object({
    project: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
    role: z.enum(["implementer", "scout"]).default("implementer"),
    by: z.string().max(200).optional()
      .transform(value => value === undefined ? ["profile"] : value === "" ? [] : value.split(","))
      .pipe(z.array(z.enum(["project", "profile", "area", "kind", "risk"])).refine(list => new Set(list).size === list.length, { message: "A dimension may appear once." })),
    sources: z.string().max(200).optional()
      .transform(value => (value ?? "production").split(","))
      .pipe(z.array(z.enum(["production", "duel", "replay", "legacy", "search", "relay"])).min(1)),
    days: z.coerce.number().int().min(1).max(3650).optional(),
  }).strict();
  app.get("/api/outcomes", (req, res) => {
    const query = outcomeCellsQuery.parse(req.query);
    const scope = { role: query.role, by: query.by, sources: query.sources, ...(query.project === undefined ? {} : { projectId: query.project }), ...(query.days === undefined ? {} : { days: query.days }) };
    try {
      const result = queryCells(evidence, { use: "display", ...scope } satisfies CellQuery, { now: new Date().toISOString(), cost: sessionCost });
      return void res.json({ use: "display", query: scope, cells: result.cells, unreadable: result.unreadable });
    } catch (error) {
      if (error instanceof CellQueryRefused) return void res.status(400).json({ code: error.code, error: "The host refused the outcome query." });
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  const lowerUuid = z.uuid().transform(value => value.toLowerCase());
  const rollupQuery = z.union([z.strictObject({ goal: lowerUuid }), z.strictObject({ mission: lowerUuid })]);
  app.get("/api/outcomes/rollup", (req, res) => {
    const query = rollupQuery.parse(req.query);
    const target: RollupTarget = "goal" in query ? { kind: "goal", id: query.goal } : { kind: "mission", id: query.mission };
    try {
      const goal = target.kind === "goal" ? goals.understandingRecords().find(record => record.id === target.id) : undefined;
      const known = target.kind === "goal" ? goal !== undefined : missions.hasRecordFile(target.id);
      const rollup = queryRollup(evidence, target, { known, assessment: goal ? latestAssessment(goal.outcomes) : null, cost: sessionCost });
      if (rollupMissing(rollup)) return void res.status(404).json({ code: "rollup-not-found", error: "No roll-up exists for this goal or mission." });
      return void res.json(rollup);
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  const servedSignal = (signal: SignalRow) => ({ ...signal, payload: Object.fromEntries(Object.entries(signal.payload).filter(([name]) => name !== "request")) });
  app.get("/api/outcomes/runs/:runId", (req, res) => {
    const runId = id.parse(req.params.runId);
    try {
      if (evidence.status().modules[OUTCOMES_MODULE] !== "ready") throw new EvidenceError("unavailable", "The evidence store is unavailable.");
      const view = runOutcomeView(evidence, runId);
      if (view === undefined) return void res.status(404).json({ code: "outcomes-not-found", error: "No outcome rows exist for this run." });
      const served = (row: object) => Object.fromEntries(Object.entries(row).filter(([name]) => !["projectRef", "taskRef", "areaRef"].includes(name)));
      return void res.json({ ...(view.summary ? { summary: served(view.summary) } : {}), rows: view.rows.map(served), members: view.members.map(served), signals: view.signals.map(servedSignal), unreadable: view.unreadable });
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  app.post("/api/outcomes/epochs", requireRole(["owner"]), (req, res) => {
    const body = z.object({ profileId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), requestId: z.uuid() }).strict().parse(req.body);
    const profile = config.teams?.lineup ? profileKeyOf(lineupProfiles(config.teams.lineup), body.profileId) : undefined;
    if (profile === undefined) return void res.status(404).json({ code: "profile-not-found", error: "No configured profile has this ID." });
    if (profile === "ambiguous") return void res.status(409).json({ code: "profile-ambiguous", error: "This profile ID names more than one configuration. Give each its own ID." });
    try {
      const advanced = advanceEpoch(evidence, { profile, requestId: body.requestId, now: new Date().toISOString() });
      return void res.json({ profileId: body.profileId, provider: profile.provider, model: profile.model, effort: profile.effort,
        epoch: advanced.epoch, since: advanced.since, repeated: advanced.repeated });
    } catch (error) {
      if (error instanceof EpochRequestConflict) return void res.status(409).json({ code: "request-conflict", error: error.message });
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  const signalIssue = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,9}-[0-9]{1,9}$/);
  const signalCommit = z.string().regex(COMMIT_ID);
  const signalTime = z.iso.datetime({ offset: true }).refine(value => Date.parse(value) <= Date.now(), "A signal time cannot be later than the request.").transform(value => new Date(value).toISOString());
  const ownerSignalSchema = z.union([
    z.object({ action: z.literal("record"), kind: z.literal("linked-fix"), requestId: z.uuid(), runId: z.uuid(), memberId: z.uuid().optional(),
      issue: signalIssue.optional(), commit: signalCommit.optional(), at: signalTime.optional() }).strict()
      .refine(body => body.issue !== undefined || body.commit !== undefined, "A linked fix names an issue, a commit, or both."),
    z.object({ action: z.literal("record"), kind: z.literal("exclusion"), requestId: z.uuid(), runId: z.uuid(), memberId: z.uuid(), reason: z.enum(EXCLUSION_REASONS) }).strict(),
    z.object({ action: z.literal("withdraw"), kind: z.enum(["linked-fix", "exclusion"]), signalId: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  ]);
  const signalStatus = { "request-conflict": 409, "signal-not-withdrawable": 409, "outcome-not-found": 404, "signal-not-found": 404 } as const;
  app.post("/api/outcomes/signals", requireRole(["owner"]), (req, res) => {
    const body = ownerSignalSchema.parse(req.body);
    try {
      const result = ownerSignal(evidence, body as OwnerSignalInput, new Date().toISOString());
      return void res.json({ signal: servedSignal(result.signal), repeated: result.repeated });
    } catch (error) {
      if (error instanceof SignalRequestError) return void res.status(signalStatus[error.code]).json({ code: error.code, error: error.message });
      if (error instanceof EvidenceError && error.code === "unavailable") return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
      throw error;
    }
  });
  app.post("/api/dictation/cleanup", requireRole(["owner", "controller"]), async (req, res) => {
    const body = z.object({ text: z.string().trim().min(1).max(32000) }).strict().parse(req.body);
    if (!dictationCleaner) return void res.status(503).json({ code: "dictation-unavailable", error: "This host has no dictation model configured." });
    try {
      res.json(await dictationCleaner.clean(body.text));
    } catch (error) {
      if (error instanceof DictationError) return void res.status(502).json({ code: "dictation-failed", error: error.message });
      throw error;
    }
  });
  app.get("/api/teams", (req, res) => res.json({ teams: z.enum(["full", "list"]).default("full").parse(req.query.view) === "list" ? teams.listItems() : teams.list() }));
  app.get("/api/goals", (_req, res) => res.json({ goals: goals.list() }));
  app.get("/api/goals/:id", (req, res) => res.json(goals.get(id.parse(req.params.id))));
  objectiveRoutes(app, { goals, teams }, requireRole(["owner", "controller", "viewer"]), requireRole(["owner"]));
  routingRoutes(app, { evidence, config: () => config, teams, headroomCache: router.headroomCache }, requireRole(["owner", "controller", "viewer"]), requireRole(["owner"]));
  evalHost.routes(app, requireRole(["owner", "controller", "viewer"]), requireRole(["owner"]));
  app.get("/api/routines", (_req, res) => res.json({ routines: routines.list() }));
  app.get("/api/routines/:id", (req, res) => res.json(routines.get(id.parse(req.params.id))));
  app.post("/api/routines", requireRole(["owner"]), async (req, res) => res.json(await routines.create(createRoutineSchema.parse(req.body))));
  for (const action of ["pause", "resume", "cancel"] as const)
    app.post(`/api/routines/:id/${action}`, requireRole(["owner"]), async (req, res) => res.json(await routines[action](id.parse(req.params.id), routineActionSchema.parse(req.body))));
  app.get("/api/project-groups", requireRole(["owner", "controller", "viewer"]), (_req, res) => res.json(projectGroups.list()));
  const workNarratives = new WorkNarrativeStore({ config, key, adapter: understandingAdapter, teams });
  const workBriefs = new WorkBriefService({
    groups: projectGroups, missions, teams, goals,
    knowledge: { read: workspaceId => { const { knowledge, contexts } = understandingRuntime.readWithContexts(workspaceId); return { components: knowledge.components, relationships: knowledge.relationships, contexts }; } },
    work: understanding,
  }, workNarratives);
  const workIdSchema = z.string().regex(/^(team|mission|goal):[0-9a-f-]{36}$/);
  const teamRun = (workId: string) => workId.startsWith("team:") ? teams.understandingRecords().find(run => `team:${run.id}` === workId) ?? null : null;
  const workBriefError = (error: unknown, res: express.Response) => {
    if (error instanceof CatalogError && error.statusCode === 404) return res.status(404).json({ code: "understanding-work", error: error.message });
    throw error;
  };
  app.get("/api/project-groups/:id/understanding/work/:workId", requireRole(["owner", "controller", "viewer"]), (req, res) => {
    const workspaceId = projectGroupIdSchema.parse(req.params.id);
    const workId = workIdSchema.parse(req.params.workId);
    try {
      const brief = workBriefs.get(workspaceId, workId);
      if (workId.startsWith("team:")) brief.narrative = workNarratives.status(workspaceId, workId, teamRun(workId));
      return res.json(brief);
    } catch (error) {
      return workBriefError(error, res);
    }
  });
  app.post("/api/project-groups/:id/understanding/work/:workId/refresh", requireRole(["owner", "controller"]), (req, res) => {
    const workspaceId = projectGroupIdSchema.parse(req.params.id);
    const workId = workIdSchema.parse(req.params.workId);
    z.object({}).strict().parse(req.body);
    try {
      workBriefs.get(workspaceId, workId);
      const { narrative, queued } = workNarratives.refresh(workspaceId, workId, teamRun(workId), res.locals.role);
      return res.status(queued ? 202 : 200).json({ narrative });
    } catch (error) {
      return workBriefError(error, res);
    }
  });
  app.get("/api/project-groups/:id/understanding", requireRole(["owner", "controller", "viewer"]), (req, res) => res.json(understanding.get(projectGroupIdSchema.parse(req.params.id))));
  const readRoles = requireRole(["owner", "controller", "viewer"]);
  const pageQuery = z.object({ repository: z.string().regex(/^[a-z0-9-]{1,80}$/), cursor: z.string().max(200).optional() }).strict();
  app.get("/api/project-groups/:id/understanding/briefs", readRoles, (req, res) => {
    const query = pageQuery.parse(req.query);
    return res.json(understanding.briefsPage(projectGroupIdSchema.parse(req.params.id), query.repository, query.cursor));
  });
  app.get("/api/project-groups/:id/understanding/planned", readRoles, (req, res) => {
    const query = pageQuery.parse(req.query);
    return res.json(understanding.plannedPage(projectGroupIdSchema.parse(req.params.id), query.repository, query.cursor));
  });
  app.get("/api/project-groups/:id/understanding/work", readRoles, (req, res) => {
    const query = pageQuery.pick({ cursor: true }).strict().parse(req.query);
    return res.json(understanding.workPage(projectGroupIdSchema.parse(req.params.id), query.cursor));
  });
  app.get("/api/project-groups/:id/understanding/generated", readRoles, (req, res) => {
    const query = pageQuery.pick({ cursor: true }).strict().parse(req.query);
    return res.json(understanding.generatedPage(projectGroupIdSchema.parse(req.params.id), query.cursor));
  });
  app.get("/api/project-groups/:id/understanding/diagrams/:diagramId", readRoles, (req, res) => {
    const diagramId = z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/).parse(req.params.diagramId);
    const diagram = understandingRuntime.read(projectGroupIdSchema.parse(req.params.id)).diagrams?.find(item => item.id === diagramId);
    return diagram ? res.json(diagram) : void res.status(404).json({ error: "Diagram is unavailable in this workspace." });
  });
  app.get("/api/project-groups/:id/understanding/brief", readRoles, (req, res) => {
    const query = pageQuery.pick({ repository: true }).strict().parse(req.query);
    const brief = understandingRuntime.read(projectGroupIdSchema.parse(req.params.id)).briefs?.find(item => item.repositoryId === query.repository);
    return brief ? res.json(brief) : void res.status(404).json({ error: "No brief is available for this repository." });
  });
  app.get("/api/project-groups/:id/understanding/catalog", requireRole(["owner", "controller", "viewer"]), (req, res) => res.json(understandingCatalog.read(projectGroupIdSchema.parse(req.params.id))));
  app.get("/api/project-groups/:id/understanding/components", requireRole(["owner", "controller", "viewer"]), (req, res) => {
    const value = understandingRuntime.read(projectGroupIdSchema.parse(req.params.id));
    return res.json({ components: value.components.map(({ id, name, description, repositoryIds, pinned, retired, redirectTo }) => ({ id, name, description, repositoryIds, pinned, retired, redirectTo })), coverage: value.coverage });
  });
  app.get("/api/project-groups/:id/understanding/components/:componentId", requireRole(["owner", "controller", "viewer"]), (req, res) => {
    const componentId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).parse(req.params.componentId);
    const workspaceId = projectGroupIdSchema.parse(req.params.id);
    const value = understandingRuntime.read(workspaceId);
    const component = value.components.find(item => item.id === componentId);
    if (!component) return void res.status(404).json({ error: "Component is unavailable in this workspace." });
    const behaviors = understandingBehaviors.list(workspaceId, componentId);
    return res.json({ component, relationships: value.relationships.filter(edge => edge.from === componentId || edge.to === componentId), behaviors: behaviors.behaviors,
      coverage: [...new Set([...value.coverage, ...behaviors.coverage])].slice(0, 200) });
  });
  app.get("/api/project-groups/:id/understanding/behaviors", requireRole(["owner", "controller", "viewer"]), (req, res) =>
    res.json(understandingBehaviors.list(projectGroupIdSchema.parse(req.params.id))));
  app.get("/api/project-groups/:id/understanding/behaviors/:behaviorId", requireRole(["owner", "controller", "viewer"]), (req, res) =>
    res.json(understandingBehaviors.get(projectGroupIdSchema.parse(req.params.id), String(req.params.behaviorId))));
  app.get("/api/project-groups/:id/understanding/behaviors/:behaviorId/suite", requireRole(["owner", "controller", "viewer"]), (req, res) =>
    res.json(understandingBehaviors.suite(projectGroupIdSchema.parse(req.params.id), String(req.params.behaviorId))));
  app.post("/api/project-groups/:id/understanding/behaviors", requireRole(["owner"]), (req, res) =>
    res.json(understandingBehaviors.save(projectGroupIdSchema.parse(req.params.id), req.body)));
  app.post("/api/project-groups/:id/understanding/behaviors/:behaviorId/run", requireRole(["owner"]), (req, res) =>
    res.status(202).json(understandingBehaviors.run(projectGroupIdSchema.parse(req.params.id), String(req.params.behaviorId), req.body)));
  app.post("/api/project-groups/:id/understanding/refresh", requireRole(["owner"]), (req, res) => {
    z.object({}).strict().parse(req.body);
    return res.status(202).json(understandingRuntime.refresh(projectGroupIdSchema.parse(req.params.id)));
  });
  app.post(["/api/project-groups/:id/understanding/catalog/:collection", "/api/project-groups/:id/understanding/catalog/:collection/:entityId"], requireRole(["owner"]), (req, res) => {
    const workspaceId = projectGroupIdSchema.parse(req.params.id);
    const collection = z.enum(["projects", "features", "plans", "components", "policy"]).parse(req.params.collection);
    const entityId = req.params.entityId === undefined ? undefined : z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).parse(req.params.entityId);
    return res.json(understandingCatalog.mutate(workspaceId, collection, entityId, req.body, {
      work: understanding.workReferences(workspaceId), components: understandingRuntime.read(workspaceId).components,
    }));
  });
  app.get("/api/project-groups/:id", requireRole(["owner", "controller", "viewer"]), (req, res) => res.json(projectGroups.get(projectGroupIdSchema.parse(req.params.id))));
  app.post("/api/project-groups", requireRole(["owner"]), (req, res) => res.json(projectGroups.create(createProjectGroupSchema.parse(req.body))));
  app.put("/api/project-groups/:id", requireRole(["owner"]), (req, res) => res.json(projectGroups.update(projectGroupIdSchema.parse(req.params.id), updateProjectGroupSchema.parse(req.body))));
  app.delete("/api/project-groups/:id", requireRole(["owner"]), (req, res) => res.json(projectGroups.remove(projectGroupIdSchema.parse(req.params.id), z.object({ requestId: z.uuid(), revision: z.number().int().min(1) }).strict().parse(req.body))));
  const permissionsUnavailable = (res: express.Response) => res.status(503).json({ error: "Permission delegation is unavailable on this host." });
  app.get("/api/permissions/status", requireRole(["owner", "controller"]), async (_req, res) => {
    if (!permissionDelegation) return permissionsUnavailable(res);
    await permissionCore?.prepareReviewers().catch(() => {});
    const journal = permissionJournal, now = Date.now();
    const rateWindow = (windowMs: number) => journal!.rates({ scope: "host", since: new Date(now - windowMs).toISOString(), until: new Date(now).toISOString() });
    let rates: { lastHour: ReturnType<PermissionJournal["rates"]>; lastDay: ReturnType<PermissionJournal["rates"]> } | null = null;
    if (journal) { try { rates = { lastHour: rateWindow(HOUR_MS), lastDay: rateWindow(DAY_MS) }; } catch { rates = null; } }
    const agentStatus = permissionAgentStatus(permissionCore, permissionMeasurements, permissionReplays, res.locals.role === "owner" ? decisionMonitor : undefined);
    const agent = permissionAgent.pipeline && permissionDelivery.active() && agentStatus.readiness.ready ? "active" : "inactive";
    res.json({ agent, policyVersion: PERMISSION_POLICY_VERSION, interruptClasses: [...INTERRUPT_CLASSES],
      ...permissionDelegation.statusFor(res.locals.role), rates, rateFlags: permissionRateFlags(journal, now),
      ...agentStatus, headless: await headlessChannel.status().catch(() => null) });
  });
  registerPermissionAgentRoutes(app, {
    requireRole, jobs: permissionReplays,
    migration: { requireRole, config, delegation: permissionDelegation, permissionAgentReady: () => permissionAgentState() === "active" },
  });
  app.get("/api/permissions/rates", requireRole(["owner", "controller"]), (req, res) => {
    if (!permissionJournal) return res.status(503).json({ error: "The permission journal is unavailable on this host." });
    const query = permissionRatesQuerySchema.parse(req.query);
    const until = Date.now();
    return res.json({
      scope: query.scope,
      ...(query.id === undefined ? {} : { id: query.id }),
      hours: query.hours,
      rates: permissionJournal.rates({
        scope: query.scope,
        ...(query.id === undefined ? {} : { id: query.id }),
        since: new Date(until - query.hours * HOUR_MS).toISOString(),
        until: new Date(until).toISOString(),
      }),
    });
  });
  app.post("/api/permissions/delegations", requireRole(["owner"]), async (req, res) => {
    if (!permissionDelegation) return permissionsUnavailable(res);
    const body = permissionDelegationBodySchema.parse(req.body);
    const actor = { deviceId: String(res.locals.deviceId) };
    const request = { requestId: body.requestId, direction: body.direction };
    const delegation = permissionDelegation;
    const recorded = <T>(act: () => T) => closeRejectsOnDirectionChange(delegation, permissionJournal, config.projects.map(project => project.id), act);
    if (body.all) {
      const result = recorded(() => delegation.delegateAll(request, actor));
      bumpAuthority("delegation");
      return res.json({ agent: permissionAgentState(), views: result.views, replacedOptOuts: result.replacedOptOuts });
    }
    const result = recorded(() => delegation.delegate(body.workspaceId!, request, actor));
    bumpAuthority("delegation", body.workspaceId);
    return res.json({ agent: permissionAgentState(), views: [result.view], replacedOptOuts: result.replacedOptOuts });
  });
  app.post("/api/permissions/revocations", requireRole(["owner"]), async (req, res) => {
    if (!permissionDelegation) return permissionsUnavailable(res);
    const body = permissionRevocationBodySchema.parse(req.body);
    const view = permissionDelegation.revoke(body.workspaceId, { requestId: body.requestId }, { deviceId: String(res.locals.deviceId) });
    bumpAuthority("delegation", body.workspaceId);
    return res.json({ agent: permissionAgentState(), view });
  });
  registerPermissionControlRoutes(app, { guard: requireRole(["owner"]), controls: permissionControls });
  registerPermissionReviewRoutes(app, { journal: permissionJournal, requireRole, workspaces: projectGroups, projects: () => config.projects });
  app.post("/api/goals", requireRole(["owner"]), async (req, res) => {
    const { goal: body, criteria, promote } = parseGoalCreateBody(req.body);
    assertNoHandoff(body.projectId);
    return res.json(await startInProject(body.projectId, () => goals.create(body, undefined, criteria, promote)));
  });
  app.post("/api/goals/:id/steer", requireRole(["owner", "controller"]), async (req, res) => res.json(await goals.steer(id.parse(req.params.id), goalSteerSchema.parse(req.body))));
  app.post("/api/goals/:id/outcome", requireRole(["owner", "controller"]), async (req, res) => res.json(await goals.outcome(id.parse(req.params.id), goalOutcomeSchema.parse(req.body))));
  for (const action of ["pause", "resume", "cancel"] as const)
    app.post(`/api/goals/:id/${action}`, requireRole(["owner"]), async (req, res) => res.json(await goals[action](id.parse(req.params.id), goalActionSchema.parse(req.body))));
  app.post("/api/goals/:id/extend", requireRole(["owner"]), async (req, res) => res.json(await goals.extend(id.parse(req.params.id), goalExtendSchema.parse(req.body))));
  missionProgressService = registerMissionReadRoutes(app, { missions, teams, manager, blackboard, config, enrollment, projectContexts: manager.projectContexts });
  app.get("/api/intake", (_req, res) => res.json({ records: intake?.list() ?? [], ...intake?.status(), ...(intakeSlack ? { slack: intakeSlack.status() } : {}) }));
  app.get("/api/intake/workspace-scope", requireRole(["owner"]), (_req, res) => { authority.coordinator.reconcileLiveConfig(["audience-slack"]); res.json({ state: !config.intake?.slack ? "unconfigured" : intakeAudience.workspacesAllowed() ? "verified" : "blocked" }); });
  app.post("/api/missions", requireRole(["owner"]), async (req, res) => res.json(await createMission(createMissionSchema.parse(req.body))));
  app.post("/api/missions/:id/steer", requireRole(["owner"]), async (req, res) => res.json(await missions.steer(id.parse(req.params.id), missionTextSchema.parse(req.body))));
  app.post("/api/missions/:id/answer/:decisionId", requireRole(["owner"]), async (req, res) =>
    res.json(await missions.answer(id.parse(req.params.id), id.parse(req.params.decisionId), missionTextSchema.parse(req.body))));
  for (const action of ["pause", "resume", "cancel"] as const)
    app.post(`/api/missions/:id/${action}`, requireRole(["owner"]), async (req, res) => res.json(await missions[action](id.parse(req.params.id), missionActionSchema.parse(req.body))));
  app.post("/api/missions/:id/extend", requireRole(["owner"]), async (req, res) => res.json(await missions.extend(id.parse(req.params.id), missionExtendSchema.parse(req.body))));
  app.get("/api/board", (_req, res) => {
    const memberships = projectGroups.membershipSnapshot();
    return res.json(missionBoard(missions.list(), teams.list(), goals.list(), config.projects, id => memberships.get(id)));
  });
  app.get("/api/decision-queue", async (_req, res) => res.json(await readDecisionQueue({ manager, cmux, permissions: sessionPermissions, teams, goals, missions })));
  const answers = { manager, inputAuthority, missionManagedSession };
  const feedSubsystem = feedStore && createFeedSubsystem({ ...answers, app, config, cmux, permissions: sessionPermissions,
    teams, goals, missions, blackboard, store: feedStore, halt, fuse, changeBus, evidence, requireRole, startInProject, assertNoHandoff, authority: authorityDeps });
  if (!feedSubsystem) app.use("/api/feed", (_req, res) =>
    res.status(503).json({ error: "Feed is disabled on this host.", code: "feed-disabled" }));
  registerDigestRoute(app, { teams, goals, missions, fuse, halt });
  app.get("/api/teams/:id", (req, res) => res.json(teams.get(id.parse(req.params.id))));
  const contextTouches = new ContextTouches({
    read: (sessionId, after) => manager.events(sessionId, after, 200, new Set(["signal"])),
    areas: projectId => repositoryGraphs?.areas(projectId),
  });
  const unobservedTouches = (sessionId: string): SessionTouches => ({ sessionId, observable: false, complete: true, graphQueries: 0, files: [], truncated: false });
  const sessionTouches = async (source: { sessionId: string; cwd: string; provider: string; projectId: string }) => {
    if (!existsSync(join(config.stateDir, "sessions", source.sessionId, "meta.sealed"))) return unobservedTouches(source.sessionId);
    try { return await contextTouches.session(source); }
    catch { return unobservedTouches(source.sessionId); }
  };
  app.get("/api/teams/:id/context", async (req, res) => {
    const team = teams.get(id.parse(req.params.id));
    const shown = team.members.filter(member => member.revision === team.revision || member.status === "running" || member.status === "waiting");
    const members = await Promise.all(shown.map(async member => ({ memberId: member.memberId,
      ...await sessionTouches({ sessionId: member.sessionId, cwd: member.cwd, provider: member.provider ?? team.provider, projectId: team.projectId }) })));
    res.json({ teamId: team.id, revision: team.revision, members });
  });
  registerTeamEntryRoutes(app, { teams, blackboard, requireRole, operationReceipts });
  app.delete("/api/teams/:id", requireRole(["owner"]), async (req, res) => {
    const teamId = id.parse(req.params.id);
    if (goals.ownsActiveTeam(teamId)) throw new TeamError(409, "goal-owned-team", "Control this feature from its goal.");
    if (missions.ownsActiveSubteam(teamId)) throw new TeamError(409, "mission-owned-team", "Control this subteam from its mission.");
    return res.json(await teams.removeRun(teamId));
  });
  app.post("/api/teams/:id/tasks/:taskId/rating", requireRole(["owner"]), (req, res) =>
    res.json(teams.rateTask(id.parse(req.params.id), z.string().regex(/^(?:scout:)?[a-z][a-z0-9-]{0,39}$/).parse(req.params.taskId), teamTaskRatingSchema.parse(req.body))));
  app.post("/api/teams/:id/permissions/revoke", requireRole(["owner"]), async (req, res) => {
    const teamId = id.parse(req.params.id);
    const out = await teams.revokePermissions(teamId, teamActionSchema.parse(req.body));
    bumpAuthority("delegation", teamId);
    res.json(out);
  });
  app.get("/api/teams/:id/bundle", requireRole(["owner"]), async (req, res) => {
    let finished = false, child: ReturnType<typeof spawnTeamBundle> | undefined;
    const stop = () => {
      if (!child || finished) return;
      signalGroup(child, "SIGKILL");
      child.stdout.destroy();
    };
    const disconnect = () => { if (!res.writableEnded) { stop(); finished = true; clearTimeout(timer); } };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    const timer = setTimeout(() => { stop(); finished = true; res.destroy(); }, 10 * 60 * 1000);
    timer.unref();
    res.once("close", () => clearTimeout(timer));
    const bundle = await teams.bundle(id.parse(req.params.id));
    if (req.aborted || res.destroyed || res.writableEnded) return;
    const limit = 512 * 1024 * 1024;
    child = spawnTeamBundle(bundle.workspace, bundle.branch, config.teams?.commandPrefix);
    const leader = watchLeader(child);
    res.status(200).set({ "Content-Type": "application/octet-stream", "X-Infinite-Branch": bundle.branch, "X-Infinite-Head": bundle.head });
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { stop(); finished = true; clearTimeout(timer); res.destroy(); return; }
      if (!res.write(chunk)) child.stdout.pause();
    });
    res.on("drain", () => child.stdout.resume());
    child.stderr.resume();
    child.once("error", () => { finished = true; clearTimeout(timer); res.destroy(); });
    child.once("close", code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0 || leader.leftover) res.destroy(); else res.end();
    });
  });
  app.post("/api/teams", requireRole(["owner"]), async (req, res) => {
    const body = createTeamSchema.parse(req.body);
    assertNoHandoff(body.projectId);
    return res.json(await startInProject(body.projectId, () => teams.create(body)));
  });
  const standaloneTeam = (value: unknown, allowOrphanedBlockedCancel = false) => {
    const teamId = id.parse(value), team = teams.get(teamId);
    if (allowOrphanedBlockedCancel && !team.goal && team.status === "blocked") {
      if (missions.ownsActiveSubteam(teamId)) throw new TeamError(409, "mission-owned-team", "Control this subteam from its mission.");
      return teamId;
    }
    if (team.goal) throw new TeamError(409, "goal-owned-team", "Control this feature from its goal. Team decisions can still be answered here.");
    if (team.missionId) throw new TeamError(409, "mission-owned-team", "Control this subteam from its mission.");
    return teamId;
  };
  app.post("/api/teams/:id/steer", requireRole(["owner", "controller"]), async (req, res) =>
    res.json(await teams.steer(standaloneTeam(req.params.id), teamMutationSchema.parse(req.body))));
  app.post("/api/teams/:id/continue", requireRole(["owner"]), async (req, res) =>
    res.json(await teams.continueRun(standaloneTeam(req.params.id), teamContinueSchema.parse(req.body))));
  app.post("/api/teams/:id/reconcile-delivery", requireRole(["owner"]), async (req, res) =>
    res.json(await teams.reconcileDelivery(standaloneTeam(req.params.id), teamDeliveryReconcileSchema.parse(req.body))));
  app.post("/api/teams/:id/reconcile-verification", requireRole(["owner"]), async (req, res) =>
    res.json(await teams.reconcileVerification(standaloneTeam(req.params.id), teamVerificationReconcileSchema.parse(req.body))));
  app.post("/api/teams/:id/processes-ended", requireRole(["owner"]), async (req, res) => res.json(await teams.processesEnded(id.parse(req.params.id), teamProcessesEndedSchema.parse(req.body))));
  registerTeamMemberRoutes(app, requireRole(["owner"]), teams, standaloneTeam);
  app.post("/api/teams/:id/parallelism", requireRole(["owner"]), async (req, res) =>
    res.json(await teams.setParallelism(id.parse(req.params.id), teamParallelismSchema.parse(req.body))));
  app.post("/api/teams/:id/decisions/:decisionId/answer", requireRole(["owner", "controller"]), async (req, res) => {
    const teamId = id.parse(req.params.id), decisionId = id.parse(req.params.decisionId), body = teamMutationSchema.parse(req.body);
    if (teams.get(teamId).missionId) throw new TeamError(409, "mission-owned-team", "The mission coordinator answers this subteam's decisions and escalates owner questions to the mission.");
    res.json(await (teams.get(teamId).goal ? goals.answer(teamId, decisionId, body) : teams.answer(teamId, decisionId, body)));
  });
  for (const action of ["pause", "resume", "cancel"] as const) {
    app.post(`/api/teams/:id/${action}`, requireRole(["owner"]), async (req, res) => {
      const teamId = id.parse(req.params.id);
      res.json(await (action === "cancel" && teams.get(teamId).goal && !missions.ownsActiveSubteam(teamId) ? goals.cancelReleasedRun(teamId, teamActionSchema.parse(req.body)) : teams[action](standaloneTeam(teamId, action === "cancel"), teamActionSchema.parse(req.body))));
    });
  }
  app.get("/api/machine/resources", async (_req, res) => res.json(await desktopResources.sample()));
  app.post("/api/projects/resolve", requireRole(["owner"]), (req, res) => {
    if (!mirroredProjects) return void res.status(403).json({ error: "Folder mirroring requires a single-tenant host" });
    const { path } = z.object({ path: z.string().max(4096) }).strict().parse(req.body);
    const project = mirroredProjects.resolve(path);
    enrollment.restore(project.id);
    res.json(project);
  });
  app.delete("/api/projects/:id/mirror", requireRole(["owner"]), async (req, res) => {
    if (!mirroredProjects || runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      return void res.status(403).json({ error: "Folder mirroring requires a single-tenant host" });
    const projectId = projectSchema.parse(req.params.id);
    if (!mirroredProjects.isMirrored(projectId)) throw new TeamError(409, "project-not-mirrored", "Only mirrored projects can be forgotten.");
    if (projectConfigChanges.has(projectId)) throw new TeamError(409, "project-config-changing", "Repository setup is being updated. Retry after it finishes.");
    projectConfigChanges.add(projectId);
    try {
      if (projectSync.applying(projectId)) throw new TeamError(409, "sync-applying", "A workspace sync is being applied to this project. Retry after it finishes.");
      if (projectFileChanges.has(projectId)) throw new TeamError(409, "project-files-changing", "Project files are being changed. Retry after the transfer finishes.");
      assertNoHandoff(projectId);
      if (teams.list().some(team => team.projectId === projectId && !["ready-for-review", "merged", "no-change", "cancelled"].includes(team.status)))
        throw new TeamError(409, "project-team-active", "A team run for this project is still active. Finish or cancel it before forgetting the mirror.");
      if (goals.list().some(goal => goal.projectId === projectId && ["running", "needs-input", "paused"].includes(goal.status)))
        throw new TeamError(409, "project-goal-active", "A goal for this project is still active. Finish or cancel it before forgetting the mirror.");
      if (await projectRunning(projectId, true)) throw new TeamError(409, "session-running", "A session is running or starting in this project. Stop it before forgetting the mirror.");
      const forgotten = await authority.effectGate.withExclusiveBarrier([{ kind: "enrollment", scopeId: projectId }], {
        mutate: () => {
          const targetProject = config.projects.find(item => item.id === projectId);
          const resolvedPath = targetProject ? (() => { try { return realpathSync(targetProject.path); } catch { return targetProject.path; } })() : undefined;
          enrollment.beginRetire(projectId, resolvedPath);
          const removed = mirroredProjects.forget(projectId);
          enrollment.completeRetire(projectId);
          return removed;
        },
        teardown: () => { authority.coordinator.publishChangedHint([{ kind: "enrollment", scopeId: projectId }]); },
      });
      res.json(forgotten);
    } finally { projectConfigChanges.delete(projectId); }
  });
  app.get("/api/projects/:id/team", requireRole(["owner"]), (req, res) => {
    res.json(enrollment.get(projectSchema.parse(req.params.id)));
  });
  app.put("/api/projects/:id/team", requireRole(["owner"]), async (req, res) => {
    const body = repoEnrollmentRequestSchema.parse(req.body);
    const view = await enrollRepository(projectSchema.parse(req.params.id), body, String(res.locals.deviceId));
    return view ? res.json(view) : permissionsUnavailable(res);
  });
  const holdProject = (projectId: string) => {
    if (projectConfigChanges.has(projectId) || projectFileChanges.has(projectId))
      throw new TeamError(409, "project-busy", "Repository setup or files are being updated. Retry after the operation finishes.");
    projectConfigChanges.add(projectId);
    return () => { projectConfigChanges.delete(projectId); };
  };
  const enrollRepository = async (projectId: string, body: RepoEnrollmentRequest, deviceId: string, guard?: () => void) => {
    if (runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      throw new TeamError(403, "single-tenant-required", "Repository enrollment requires a single-tenant host.");
    if (!guard && projectConfigChanges.has(projectId) || projectFileChanges.has(projectId))
      throw new TeamError(409, "project-busy", "Repository setup or files are being updated. Retry after the operation finishes.");
    if (body.permissionOptOut && !permissionDelegation) return undefined;
    const onboarding = onboardingPermissions(permissionDelegation, projectId, body, { deviceId }, () => bumpAuthority("delegation", projectId));
    const release = guard ? undefined : holdProject(projectId);
    try {
      const { view, first } = await enrollment.enroll(projectId, body, { beforeWrite: guard ? () => { guard(); onboarding.beforeWrite?.(); } : onboarding.beforeWrite });
      bumpAuthority("enrollment", projectId);
      const coverage = onboarding.after(first);
      return { ...view, permissionAgent: coverage };
    } finally { release?.(); }
  };
  app.post("/api/projects", requireRole(["owner"]), addProjectRoute(mirroredProjects && setupJournal
    ? new ProjectSetup({ config, journal: setupJournal, projects: mirroredProjects, source: projectSource, enrollment, enroll: enrollRepository, hold: holdProject }) : undefined));
  app.put("/api/projects/:id/autonomy", requireRole(["owner"]), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    const body = autonomyChangeSchema.parse(req.body);
    if (runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      throw new TeamError(403, "single-tenant-required", "Repository enrollment requires a single-tenant host.");
    const out = await enrollment.setAutonomy(projectId, body);
    bumpAuthority("enrollment", projectId);
    res.json(out);
  });
  app.get("/api/projects/:id/files", async (req, res) => {
    res.json(await desktopFiles.list(projectSchema.parse(req.params.id), z.string().max(4096).default("").parse(req.query.path),
      z.coerce.number().int().min(1).max(200).default(100).parse(req.query.limit), z.string().max(512).optional().parse(req.query.cursor)));
  });
  app.get("/api/projects/:id/file", async (req, res) => {
    res.json(await desktopFiles.download(projectSchema.parse(req.params.id), z.string().min(1).max(4096).parse(req.query.path),
      z.coerce.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes).default(0).parse(req.query.offset),
      z.coerce.number().int().min(0).max(DESKTOP_LIMITS.chunkBytes).default(DESKTOP_LIMITS.chunkBytes).parse(req.query.length),
      z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.query.sha256)));
  });
  app.post("/api/projects/:id/uploads", requireRole(["owner"]), async (req, res) => {
    const body = z.object({ path: z.string().min(1).max(4096), size: z.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes),
      sha256: z.string().regex(/^[a-f0-9]{64}$/), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict().parse(req.body);
    res.json(await desktopFiles.begin(projectSchema.parse(req.params.id), String(res.locals.deviceId), body));
  });
  app.put("/api/projects/:id/uploads/:upload", requireRole(["owner"]), async (req, res) => {
    const body = z.object({ offset: z.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes), base64: z.string().max(DESKTOP_LIMITS.chunkBytes / 3 * 4) }).strict().parse(req.body);
    res.json(await desktopFiles.chunk(projectSchema.parse(req.params.id), String(res.locals.deviceId), id.parse(req.params.upload), body.offset, body.base64));
  });
  app.post("/api/projects/:id/uploads/:upload/commit", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id);
    res.json(await changeProjectFiles(project, () => desktopFiles.commit(project, String(res.locals.deviceId), id.parse(req.params.upload))));
  });
  app.delete("/api/projects/:id/uploads/:upload", requireRole(["owner"]), async (req, res) => {
    res.json(await desktopFiles.abort(projectSchema.parse(req.params.id), String(res.locals.deviceId), id.parse(req.params.upload)));
  });
  app.delete("/api/projects/:id/file", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id), path = z.string().min(1).max(4096).parse(req.query.path);
    const { expectedHash } = z.object({ expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(req.body);
    res.json(await changeProjectFiles(project, () => desktopFiles.remove(project, path, expectedHash)));
  });
  app.post("/api/projects/:id/directories", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id), { path } = z.object({ path: z.string().min(1).max(4096) }).strict().parse(req.body);
    res.json(await changeProjectFiles(project, () => desktopFiles.directory(project, path)));
  });
  registerPushRoutes(app, config, pushStore);
  registerDeviceRoutes(app, { config, registry: deviceRegistry, hostKey, enrollment: enrollmentService, checkpointPublicKey, requireRole });
  app.get("/api/sessions", (req, res) => sendSessionList(req, res, () => listSessions()));
  const eventsRoute = registerEventsRoute(app, {
    live, eventStreamCounts, authenticateRequest, currentAuthorityGeneration: () => authorityGeneration,
    authority, manager, cmux, config,
    checkAuthority: buildEventsAuthorityCheck({ teams, missions, manager, currentAuthorityGeneration: () => authorityGeneration }),
  });
  app.post("/api/sessions", requireRole(["owner"]), async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ code: "invalid-create", error: "Invalid session details", details: parsed.error.issues.map(issue => ({ path: issue.path.join("."), message: issue.message })) });
    const request = parsed.data;
    if (request.backend === "cmux" && (request.transport === "headless" || request.protocol !== undefined))
      throw new ContentError("cmux does not support headless transport or protocol", 400);
    assertNoHandoff(request.projectId);
    if (request.workspace && runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      return void res.status(403).json({ error: "Laptop execution requires an owner device key and a single-tenant host" });
    if (request.backend === "cmux") {
      if (!cmux) return void res.status(409).json({ error: "cmux is not enabled on this machine" });
      if (request.nativeArgs || request.workspace || request.localUi) return void res.status(400).json({ error: "Choose a configured project and agent for cmux" });
      scheduleGraphForSession(request.projectId);
      return void res.status(201).json(await startInProject(request.projectId, () => cmux.create(request)));
    }
    const { backend: _backend, ...nativeRequest } = request;
    scheduleGraphForSession(request.projectId);
    res.status(201).json(withoutCodeMode(await startInProject(request.projectId, () => manager.create(nativeRequest, "owner"))));
  });
  app.use("/api/sessions/:id", async (req, res, next) => {
    if (!cmux) return next();
    const sessionId = id.parse(req.params.id);
    if (!externalSession(config, cmux, sessionId)) return next();
    const action = req.path;
    if ((req.method === "POST" && action === "/archive") || req.method === "DELETE") {
      if (res.locals.role !== "owner") return void res.status(403).json({ error: "This device is not allowed to perform that action" });
      try { await cmux.get(sessionId); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return next();
        throw error;
      }
      return void res.status(409).json({ error: "This action is unavailable for cmux sessions", code: "unsupported" });
    }
    if (req.method === "GET") {
      if (action === "/" || action === "") {
        const session = await cmux.get(sessionId);
        return void res.json({ ...session, machineId: config.machine!.id, resumable: resumable(session) });
      }
      if (action === "/events") {
        await cmux.get(sessionId);
        const after = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0).parse(req.query.after);
        const limit = z.coerce.number().int().min(1).max(200).default(200).parse(req.query.limit);
        const types = typeof req.query.types === "string" ? new Set(req.query.types.split(",")) : undefined;
        const page = cmux.events(sessionId, after, limit, types?.size === 1 && types.has("signal") ? types : undefined);
        return void res.json({ ...page, events: types ? page.events.filter(e => types.has(e.type)) : page.events });
      }
      if (action === "/messages") return void res.json(await cmux.messages(sessionId,
        z.string().max(100).optional().parse(req.query.after), z.coerce.number().int().min(1).max(200).default(200).parse(req.query.limit)));
      if (action === "/file") return void res.json(await sessionFile(await cmux.get(sessionId), z.string().parse(req.query.path)));
      if (action === "/summary" && req.query.status === "1") return void res.json({ state: "unavailable", error: "Repository briefing is unavailable for cmux sessions." });
      return void res.status(409).json({ error: "This action is unavailable for cmux sessions", code: "unsupported" });
    }
    if (req.method !== "POST") return void res.status(405).json({ error: "Unsupported method" });
    const roles = ["/stop", "/resize", "/resume"].includes(action) ? ["owner"] : ["owner", "controller"];
    if (!roles.includes(res.locals.role)) return void res.status(403).json({ error: "This device is not allowed to perform that action" });
    const authority = { actor: res.locals.actor, leaseId: res.locals.leaseId, ...workerOperationIdentity() };
    try {
      if (action === "/control") {
        const normalized = normalizeControlRequest(httpControlRequestSchema.parse(req.body), res.locals.actor);
        return void (normalized.ok ? res.json({ control: await cmux.call(sessionId, normalized.request) }) : (cmux.requireStored(sessionId), res.status(409).json({ code: normalized.code, error: "Control changed or expired. This input was not sent. Refresh and take control again." })));
      }
      if (action === "/input") return void res.json(await cmux.call(sessionId, { op: "input", ...inputSchema.parse(req.body), ...authority }));
      if (action === "/answer") return void res.json(await deliverSessionAnswer(answers, cmux, res, sessionId, req.body, "receipt"));
      if (action === "/key") {
        const body = z.object({ requestId: id, key: z.enum(["interrupt", "enter", "escape", "up", "down", "tab"]) }).strict().parse(req.body);
        return void res.json(await cmux.call(sessionId, { op: "key", ...body, ...authority }));
      }
      if (action === "/stop") return void res.json(await cmux.call(sessionId, { op: "stop", ...z.object({ requestId: id }).strict().parse(req.body), ...authority }));
      if (action === "/resume") {
        const { requestId } = z.object({ requestId: id }).strict().parse(req.body);
        const projectId = (await cmux.get(sessionId)).projectId;
        scheduleGraphForSession(projectId);
        return void res.json(await startInProject(projectId, () => cmux.resume(sessionId, requestId)));
      }
      return void res.status(409).json({ error: "This action is unavailable for cmux sessions", code: "unsupported" });
    } catch (error) {
      const code = (error as WorkerError).code;
      if (code === "prompt-open" || (code && ANSWER_REFUSALS.has(code)))
        return void res.status(409).json({ error: code, attention: (await cmux.get(sessionId)).attention });
      throw error;
    }
  });
  app.get("/api/sessions/:id", async (req, res) => {
    res.json(await sessionDetail(id.parse(req.params.id)));
  });
  app.get("/api/sessions/:id/handoff", (req, res) => res.json(handoffs.view(id.parse(req.params.id))));
  app.get("/api/sessions/:id/context", async (req, res) => {
    const sessionId = id.parse(req.params.id);
    if (cmux && !existsSync(join(config.stateDir, "sessions", sessionId, "meta.sealed"))) { await cmux.get(sessionId); return void res.json(unobservedTouches(sessionId)); }
    const session = manager.meta(sessionId).session;
    res.json(await sessionTouches({ sessionId, cwd: session.cwd, provider: session.provider, projectId: session.projectId }));
  });
  app.get("/api/sessions/:id/messages", async (req, res) => {
    const sessionId = id.parse(req.params.id);
    const session = manager.meta(sessionId).session;
    const transcript = (await manager.state(sessionId)).capabilities?.transcript === 1;
    res.json(recordedMessages(manager, session, z.string().max(100).optional().parse(req.query.after),
      z.coerce.number().int().min(1).max(200).default(200).parse(req.query.limit), transcript));
  });
  app.get("/api/sessions/:id/summary", async (req, res) => {
    const sessionId = id.parse(req.params.id);
    const session = manager.meta(sessionId).session;
    if (req.query.status === "1") {
      if (!repositoryBriefings) return void res.json({ state: "unavailable", error: "Repository briefings are not configured on this host." });
      return void res.json(await repositoryBriefings.status(session));
    }
    if (req.query.status !== undefined) return void res.status(400).json({ error: "Use status=1 to read repository briefing status." });
    const from = z.string().regex(/^\d{1,16}$/).default("0").parse(req.query.after);
    if (!Number.isSafeInteger(Number(from))) return void res.status(400).json({ error: "Invalid message cursor" });
    if (repositoryBriefings) {
      try {
        res.json(await repositoryBriefings.summarize(session, from));
      } catch {
        res.status(502).json({ code: "repository-briefing-failed", error: "The repository brief could not be generated." });
      }
      return;
    }
    const transcript = (await manager.state(sessionId)).capabilities?.transcript === 1;
    const messages = [];
    let cursor = from, pages = 0;
    for (;;) {
      const page = recordedMessages(manager, session, cursor, 200, transcript);
      messages.push(...page.messages);
      cursor = page.cursor;
      if (!page.more || ++pages >= 10 || messages.length >= 1000) break;
    }
    if (!summarizer) return void res.status(503).json({ code: "summaries-unavailable", error: "This host has no summary model configured." });
    try {
      res.json(await summarizer.summarize(sessionId, messages, from, cursor));
    } catch (error) {
      if (error instanceof SummaryError) return void res.status(error.status).json({ code: "summary-failed", error: error.message });
      throw error;
    }
  });
  app.get("/api/sessions/:id/file", async (req, res) => {
    const sessionId = id.parse(req.params.id);
    const session = manager.meta(sessionId).session;
    if (session.workspace) throw new ContentError("Hybrid files must be inspected on their executor or through an explicit recovery copy");
    res.json(await sessionFile(session, z.string().parse(req.query.path)));
  });
  app.post("/api/sessions/:id/archive", requireRole(["owner"]), refuseMissionManaged, async (req, res) => {
    const sessionId = id.parse(req.params.id);
    const body = z.object({ requestId: id, archived: z.boolean() }).strict().parse(req.body);
    const archivedResult = await manager.setArchived(sessionId, body.archived);
    if (archivedResult.replayed) res.locals.operationReplayed = true;
    res.json(await sessionDetail(sessionId));
  });
  app.delete("/api/sessions/:id", requireRole(["owner"]), refuseTeamSessionDeletion, refuseMissionManaged, async (req, res) => {
    const sessionId = id.parse(req.params.id);
    try {
      const alreadyDeleted = manager.deletedReceipt(sessionId);
      if (!alreadyDeleted && manager.meta(sessionId).session.team)
        return void res.status(409).json({ code: "team-session", error: "Team sessions cannot be deleted individually" });
      const removed = await manager.remove(sessionId);
      if (removed.replayed) res.locals.operationReplayed = true;
      projectSync.scheduleGarbageCollection(true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return void res.status(404).json({ code: "not-found", error: "Session not found" });
      throw error;
    }
    res.json({ ok: true, id: sessionId });
  });
  app.post("/api/sessions/:id/resume", missionGuard("sprite-recovery"), requireRole(["owner"]), async (req, res) => {
    const sessionId = id.parse(req.params.id);
    const { requestId } = z.object({ requestId: id }).strict().parse(req.body);
    const projectId = manager.meta(sessionId).session.projectId;
    scheduleGraphForSession(projectId);
    res.json(withoutCodeMode(await startInProject(projectId, () => manager.resume(sessionId, requestId, "owner"))));
  });
  app.get("/api/sessions/:id/native", refuseMissionManaged, requireRole(["owner"]), async (req, res) => {
    const sessionId = id.parse(req.params.id);
    if (!manager.meta(sessionId).session.runtime?.nativeUi) return res.status(409).json({ error: "This session uses its original terminal transport" });
    res.json(await workerCall(manager.socketTarget, sessionId, { op: "native-info" }));
  });
  app.post("/api/sessions/:id/workspace-export", requireRole(["owner"]), async (req, res) => {
    if (req.headers.origin) return void res.status(403).json({ error: "Workspace recovery requires a paired owner CLI" });
    const sessionId = id.parse(req.params.id);
    if (!manager.meta(sessionId).session.workspace) return void res.status(409).json({ error: "This session has no hybrid workspace" });
    const request = z.object({ method: z.enum(["sync/export", "sync/blob"]), hash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict().parse(req.body);
    if (request.method === "sync/blob" && !request.hash) return void res.status(400).json({ error: "A content hash is required" });
    if (request.method === "sync/export" && request.hash) return void res.status(400).json({ error: "sync/export does not accept a content hash" });
    res.json(await workerCall(manager.socketTarget, sessionId, request.method === "sync/blob" ? { op: "workspace-export", method: "sync/blob", hash: request.hash! } : { op: "workspace-export", method: "sync/export" }, 300000));
  });
  app.all(/^\/api\/sessions\/([a-f\d-]{36})\/opencode(\/.*)?$/, refuseMissionManaged, requireRole(["owner"]), async (req, res) => {
    if (req.headers.origin || !res.locals.leaseId) return void res.status(403).json({ error: "Native access requires an owner CLI and current control" });
    const sessionId = id.parse(req.params[0]);
    if (manager.meta(sessionId).session.runtime?.nativeUi !== "opencode") return void res.status(409).json({ error: "This session does not use an OpenCode server" });
    const backend = await workerCall<{ url: string; token: string }>(manager.socketTarget, sessionId, { op: "native-connect", actor: res.locals.actor, leaseId: res.locals.leaseId });
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(backend.url)) throw new Error("Invalid native endpoint");
    const path = new URL(req.originalUrl, origin).pathname.slice(`/api/sessions/${sessionId}/opencode`.length) || "/";
    const query = new URL(req.originalUrl, origin).search;
    proxyNativeHttp(req, res, new URL(backend.url + path + query), { Authorization: backend.token }, req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body)));
  });
  app.get("/api/sessions/:id/events", async (req, res) => {
    const after = z.coerce
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .default(0)
      .parse(req.query.after);
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(200)
      .parse(req.query.limit);
    const types: Set<string> | undefined =
      typeof req.query.types === "string"
        ? new Set(
            z
              .array(
                z.enum([
                  "output",
                  "lifecycle",
                  "input-intent",
                  "input-result",
                  "signal",
                  "usage",
                  "message",
                ]),
              )
              .min(1)
              .max(6)
              .parse(req.query.types.split(",")),
          )
        : undefined;
    const sessionId = id.parse(req.params.id);
    const page = await sessionEvents(sessionId, after, limit, types?.size === 1 && types.has("signal") ? types : undefined);
    res.json({ ...page, events: types ? page.events.filter(event => types.has(event.type)) : page.events });
  });
  app.post("/api/sessions/:id/control", refuseManagedClaim, requireRole(["owner", "controller"]), async (req, res) => {
    const sessionId = id.parse(req.params.id);
    manager.meta(sessionId);
    const normalized = normalizeControlRequest(httpControlRequestSchema.parse(req.body), res.locals.actor);
    if (!(await manager.state(sessionId)).capabilities?.inputControl)
      return void res.status(409).json({ error: "This session uses an older worker without input control", code: "unsupported" });
    res.status(normalized.ok ? 200 : 409).json(normalized.ok ? { control: await manager.controlSession(sessionId, normalized.request) } : { code: normalized.code, error: "Control changed or expired. This input was not sent. Refresh and take control again." });
  });
  app.post("/api/sessions/:id/raw", refuseManagedOutsideProviderPrompt, requireRole(["owner"]), async (req, res) => {
    const sessionId = id.parse(req.params.id);
    manager.meta(sessionId);
    const body = z.object({ requestId: id, text: z.string().min(1).max(8192) }).strict().parse(req.body);
    res.json(await workerCall<Receipt>(manager.socketTarget, sessionId, { op: "raw", ...body, ...await inputAuthority(sessionId, res) }));
  });
  app.get("/api/sessions/:id/stream", async (req, res) => {
    const sessionId = id.parse(req.params.id);
    manager.meta(sessionId);
    let cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0).parse(req.query.after);
    res.set({ "Content-Type": "application/x-ndjson", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const send = async (value: unknown) => {
      if (res.destroyed) return;
      if (!res.write(JSON.stringify(value) + "\n")) {
        await new Promise<void>((resolve) => {
          const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
          res.once("drain", done); res.once("close", done);
        });
      }
    };
    try {
      for await (const page of terminalPages(manager, sessionId, cursor, abort.signal, req.query.snapshot === "1")) await send(page);
    } catch {
      if (!res.destroyed) await send({ error: "Recording stream interrupted; reconnect to replay from the last cursor" });
    } finally { res.end(); }
  });
  app.post(
    "/api/sessions/:id/input",
    refuseManagedOutsideProviderPrompt,
    requireRole(["owner", "controller"]),
    async (req, res) => {
      const sessionId = id.parse(req.params.id);
      manager.meta(sessionId);
      const body = inputSchema.parse(req.body);
      try {
        res.json(
          await workerCall<Receipt>(manager.socketTarget, sessionId, {
            op: "input",
            ...body,
            ...await inputAuthority(sessionId, res),
          }),
        );
      } catch (error) {
        if ((error as WorkerError).code === "prompt-open")
          return void res.status(409).json({
            error: "prompt-open",
            attention: (await manager.state(sessionId)).attention,
          });
        throw error;
      }
    },
  );
  app.post(
    "/api/sessions/:id/answer",
    requireRole(["owner", "controller"]),
    async (req, res) => {
      const sessionId = id.parse(req.params.id);
      manager.meta(sessionId);
      try {
        res.json(await deliverSessionAnswer(answers, undefined, res, sessionId, req.body, "receipt"));
      } catch (error) {
        const code = (error as WorkerError).code;
        if (code && ANSWER_REFUSALS.has(code))
          return void res.status(409).json({
            error: code,
            attention: (await manager.state(sessionId)).attention,
          });
        throw error;
      }
    },
  );
  app.post(
    "/api/sessions/:id/key",
    refuseManagedOutsideProviderPrompt,
    requireRole(["owner", "controller"]),
    async (req, res) => {
      const sessionId = id.parse(req.params.id);
      manager.meta(sessionId);
      const body = z
        .object({
          requestId: id,
          key: z.enum(["interrupt", "enter", "escape", "up", "down", "tab"]),
        })
        .strict()
        .parse(req.body);
      res.json(
        await workerCall(manager.socketTarget, sessionId, { op: "key", ...body, ...await inputAuthority(sessionId, res) }),
      );
    },
  );
  app.post(
    "/api/sessions/:id/stop",
    refuseMissionManaged,
    requireRole(["owner"]),
    async (req, res) => {
      const sessionId = id.parse(req.params.id);
      manager.meta(sessionId);
      const body = z.object({ requestId: id }).strict().parse(req.body);
      res.json(
        await workerCall(manager.socketTarget, sessionId, { op: "stop", ...body, ...await inputAuthority(sessionId, res) }),
      );
    },
  );
  app.post(
    "/api/sessions/:id/resize",
    requireRole(["owner"]),
    async (req, res) => {
      const sessionId = id.parse(req.params.id);
      manager.meta(sessionId);
      const body = z
        .object({
          cols: z.number().int().min(20).max(240),
          rows: z.number().int().min(5).max(100),
        })
        .strict()
        .parse(req.body);
      res.json(
        await workerCall(manager.socketTarget, sessionId, { op: "resize", ...body, ...await inputAuthority(sessionId, res) }),
      );
    },
  );
  app.get("/api/projects/:id", async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    const project = config.projects.find(p => p.id === projectId);
    if (!project) return void res.status(404).json({ error: "Unknown project" });
    res.json({ id: project.id, name: project.name, path: project.path, source: projectSource.status(projectId), sync: await projectSync.liveStatus(projectId, () => projectRunning(projectId)) });
  });
  app.get("/api/projects/:id/graph/map", (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (!config.projects.some(project => project.id === projectId)) return void res.status(404).json({ error: "Unknown project" });
    const lane = z.string().regex(/^(?:shared|run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/).default("shared").parse(req.query.lane);
    res.json(repositoryGraphs ? repositoryGraphs.codeMap(projectId, lane) : { state: "disabled" });
  });
  app.get("/api/projects/:id/graph", requireRole(["owner"]), (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (!config.projects.some(project => project.id === projectId)) return void res.status(404).json({ error: "Unknown project" });
    const enabled = Boolean(repositoryGraphs && (!config.repositoryGraphs?.projectIds || config.repositoryGraphs.projectIds.includes(projectId)));
    res.json({ enabled, state: enabled ? "enabled" : "disabled", receipts: enabled ? repositoryGraphs!.status(projectId) : [] });
  });
  const signalsUnavailable = { code: "evidence-unavailable", error: "The evidence store is unavailable." };
  if (ciSignals) ownerCiRoutes(app, ciSignals, requireRole(["owner"]));
  const ownerSignalBody = z.object({ requestId: z.uuid(), text: z.string().trim().min(1).max(MAX_SIGNAL_TEXT_LENGTH) }).strict();
  const signalPageQuery = z.object({
    after: z.coerce.number().int().min(0).default(0),
    limit: z.coerce.number().int().min(1).max(MAX_SIGNAL_PAGE).default(50),
  });
  app.post("/api/projects/:id/signals", requireRole(["owner"]), (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (!config.projects.some(project => project.id === projectId)) return void res.status(404).json({ error: "Unknown project" });
    const body = ownerSignalBody.parse(req.body);
    const result = signals.record({ projectId, kind: "owner", key: body.requestId, text: body.text });
    if ("failure" in result) {
      if (result.failure === "invalid") return void res.status(400).json({ error: "Invalid signal" });
      if (result.failure === "gone") return void res.status(410).json({ code: "signal-gone", error: "This request was recorded before. Its signal is no longer kept." });
      if (result.failure === "full") return void res.status(503).json({ code: "signal-inbox-full", error: "The signal inbox is full. Try again after old signals expire." });
      return void res.status(503).json(signalsUnavailable);
    }
    res.json({ recorded: result.recorded, signal: result.signal });
  });
  app.get("/api/projects/:id/signals", requireRole(["owner", "controller", "viewer"]), (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (!config.projects.some(project => project.id === projectId)) return void res.status(404).json({ error: "Unknown project" });
    const query = signalPageQuery.parse(req.query);
    const page = signals.page(projectId, query.after, { limit: query.limit });
    if (!page) return void res.status(503).json(signalsUnavailable);
    res.json(page);
  });
  app.get("/api/projects/:id/main-check", requireRole(["owner"]), mainCheckRoute(config, projectId => mainCheck?.view(projectId)));
  app.post("/api/projects/:id/source/refresh", requireRole(["owner"]), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (!projectSource.isGithub(projectId)) throw new ProjectSourceError("This project follows the laptop, not GitHub.", "not-github");
    res.json(await projectSource.refresh(projectId));
  });
  app.use("/api/projects/:id/sync", (_req, res, next) => runtimeSecurity(config.deployment).tenancy === "single-tenant" ? next()
    : void res.status(403).json({ error: "Workspace sync requires a single-tenant host" }));
  const refuseGithubSync = (projectId: string, res: express.Response) => {
    if (!projectSource.isGithub(projectId)) return false;
    res.status(409).json({ error: "This project follows GitHub; laptop sync is off. Re-enroll with --source laptop to upload from this computer.", code: "source-github" });
    return true;
  };
  const syncWriter = (req: express.Request, res: express.Response) => ({ deviceId: String(res.locals.deviceId), publisherId: parseSyncPublisherId(req.get("X-Infinite-Sync-Publisher")) });
  const syncLease = (req: express.Request, res: express.Response) => ({ writer: syncWriter(req, res), generation: parseSyncGeneration(req.get("X-Infinite-Sync-Generation")) });
  app.post("/api/projects/:id/sync/begin", requireRole(["owner"]), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (refuseGithubSync(projectId, res)) return;
    res.json(await projectSync.begin(projectId, syncWriter(req, res), z.object({ expectEmpty: z.boolean().optional() }).strict().parse(req.body ?? {})));
  });
  app.post("/api/projects/:id/sync/has", requireRole(["owner"]), async (req, res) => {
    const { writer, generation } = syncLease(req, res);
    const body = z.object({ hashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(512) }).strict().parse(req.body);
    res.json({ missing: await projectSync.missing(projectSchema.parse(req.params.id), body.hashes, writer, generation) });
  });
  app.put("/api/projects/:id/sync/blob/:hash", requireRole(["owner"]), express.raw({ type: "application/octet-stream", limit: WORKSPACE_LIMITS.chunkBytes }), async (req, res) => {
    const { writer, generation } = syncLease(req, res);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return void res.status(400).json({ error: "Send the chunk as application/octet-stream" });
    await projectSync.putBlob(projectSchema.parse(req.params.id), String(req.params.hash), req.body, writer, generation);
    res.json({ stored: true });
  });
  app.put("/api/projects/:id/sync/blobs", requireRole(["owner"]), express.raw({ type: "application/octet-stream", limit: WORKSPACE_LIMITS.batchBytes }), async (req, res) => {
    const { writer, generation } = syncLease(req, res);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return void res.status(400).json({ error: "Send the chunk batch as application/octet-stream" });
    res.json({ stored: await projectSync.putBlobs(projectSchema.parse(req.params.id), req.body, writer, generation) });
  });
  app.post("/api/projects/:id/sync/commit", requireRole(["owner"]), express.json({ limit: WORKSPACE_LIMITS.manifestBytes + 64 * 1024 }), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (refuseGithubSync(projectId, res)) return;
    const { writer, generation } = syncLease(req, res);
    const body = z.object({ generation: z.uuid(), manifest: z.unknown() }).strict().parse(req.body);
    if (generation !== body.generation) throw new ProjectSyncError("The sync generation does not match this request", "stale-generation");
    res.json(await projectSync.commit(projectId, body.generation, body.manifest, () => projectRunning(projectId), writer));
  });
  app.post("/api/projects/:id/sync/apply", requireRole(["owner"]), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    if (refuseGithubSync(projectId, res)) return;
    const body = z.object({ force: z.boolean().optional() }).strict().parse(req.body ?? {});
    res.json(await projectSync.apply(projectId, { force: body.force, running: () => projectRunning(projectId) }));
  });
  app.post("/api/projects/:id/sync/export", requireRole(["owner"]), async (req, res) => {
    res.json({ manifest: await projectSync.exportTree(projectSchema.parse(req.params.id)) });
  });
  app.get("/api/projects/:id/sync/blob/:hash", requireRole(["owner"]), async (req, res) => {
    res.json({ base64: await projectSync.readBlob(projectSchema.parse(req.params.id), String(req.params.hash)) });
  });
  app.get("/api/projects/:id/context-links", (req, res) => {
    return res.json(manager.projectContexts.listLinks(String(req.params.id)));
  });
  app.put("/api/projects/:id/context-links", requireRole(["owner"]), (req, res) => {
    const projectId = String(req.params.id);
    const out = manager.projectContexts.setLinks(projectId, contextLinksRequest.parse(req.body));
    bumpAuthority("context-link", projectId);
    return res.json(out);
  });
  app.get("/api/projects/:id/context", (req, res) => {
    if (!config.projects.some((p) => p.id === req.params.id)) return res.status(404).json({ error: "Unknown project" });
    return res.json(manager.projectContexts.context(req.params.id));
  });
  app.put("/api/projects/:id/context", requireRole(["owner"]), (req, res) => {
    if (!config.projects.some((p) => p.id === req.params.id))
      return res.status(404).json({ error: "Unknown project" });
    const body = z
      .object({
        text: z.string().max(24000),
        expectedVersion: z.number().int().min(0),
      })
      .strict()
      .parse(req.body);
    const out = manager.projectContexts.setContext(
      String(req.params.id),
      body.text,
      body.expectedVersion,
    );
    bumpAuthority("context-self", String(req.params.id));
    return res.json(out);
  });
  app.use("/api", (_req, res) =>
    res.status(404).json({ code: "route-not-found", error: "Endpoint not found" }),
  );
  app.use((_req, res) => res.status(503).type("html").send(
    "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Browser sign-in disabled</title><main><h1>Browser sign-in is disabled</h1><p>Do not enter a device key here. Connect with a paired CLI or native app.</p></main></html>",
  ));
  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (typeof res.locals.releaseOperationLock === "function") (res.locals.releaseOperationLock as () => void)();
      if (error instanceof AuthorityFenceError) return res.status(error.status).json({ code: error.code, error: error.message, retryable: error.retryable });
      if (error instanceof OperationConflictError) return res.status(error.status).json({ code: error.code, operationId: error.operationId, error: error.message });
      if (error instanceof OperationForbiddenError) return res.status(error.status).json({ code: error.code, error: error.message });
      if (error instanceof OperationLookupIncompleteError) return res.status(error.status).json({ code: error.code, error: error.message });
      if (error instanceof TeamError) {
        const rawOpId = req.get("X-Infinite-Operation-Id") ?? (typeof req.body?.requestId === "string" ? req.body.requestId : undefined);
        const opId = error.code === "request-conflict" && rawOpId ? rawOpId.toLowerCase() : undefined;
        return res.status(error.status).json({ code: error.code, ...(opId ? { operationId: opId } : {}), error: error.message });
      }
      if (error instanceof CatalogError) return res.status(error.statusCode).json({ code: "understanding-catalog", error: error.message });
      if (error instanceof BehaviorError) return res.status(error.statusCode).json({ code: "understanding-behavior", error: error.message });
      if (error instanceof ProjectSyncError) {
        if (error.retryAfterSeconds !== undefined) res.setHeader("Retry-After", String(error.retryAfterSeconds));
        return res.status(error.status).json({ code: error.code, error: error.message, ...(error.category ? { category: error.category, message: error.message } : {}), ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}) });
      }
      if (error instanceof ProjectSourceError) return res.status(error.status).json({ error: error.message, code: error.code });
      if (error instanceof ContentError) return res.status(error.status).json({ error: error.message });
      if (error instanceof DesktopError) return res.status(error.status).json({ code: error.code, error: error.message });
      if (error instanceof z.ZodError)
        return res.status(400).json({
          error: "Invalid request",
          details: error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
      if ((error as { type?: string }).type === "entity.too.large")
        return res.status(413).json({ error: "Request body is too large" });
      if (error instanceof SyntaxError && (error as { type?: string }).type === "entity.parse.failed")
        return res.status(400).json({ error: "Invalid JSON" });
      if (/^\/api\/projects\/[^/]+\/(?:files?|uploads|directories)(?:\/|$)/.test(req.path)) {
        const code = (error as NodeJS.ErrnoException).code;
        return res.status(code === "ENOENT" ? 404 : code === "EACCES" || code === "EPERM" ? 403 : 409)
          .json({ code: "file-unavailable", error: "The file operation could not be completed. Refresh the project before retrying." });
      }
      if (/^\/api\/projects\/[^/]+\/sync\//.test(req.path)) {
        const failure = syncFailure(error);
        console.warn(formatSyncFailureLog(req.method, req.path, failure.category, error));
        return res.status(409).json({ code: "sync-failed", category: failure.category, error: failure.message, message: failure.message });
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return res.status(404).json({ error: "Session not found" });
      if ((error as WorkerError).code === "resize-refused")
        return res.status(503).json({ code: "resize-refused", error: (error as Error).message });
      if (["control-busy", "control-lost"].includes((error as WorkerError).code ?? ""))
        return res.status(409).json({
          code: (error as WorkerError).code,
          error: (error as WorkerError).code === "control-busy"
            ? "Another device controls this session. Take over explicitly to send input."
            : "Control changed or expired. This input was not sent. Refresh and take control again.",
        });
      if (error instanceof CmuxError) {
        const status = ["cmux-unavailable", "session-unavailable", "cmux-busy"].includes(error.code) ? 503
          : ["invalid-cursor", "invalid-control"].includes(error.code) ? 400 : 409;
        return res.status(status).json({ code: error.code, error: error.message });
      }
      return res.status(409).json({
        error:
          "Operation could not be completed. Refresh the session before retrying. Input delivery may be uncertain.",
      });
    },
  );
  const server = createServer(app);
  let startupGeneration = 0;
  let closing = false;
  let authorityStarted = false;
  const startAuthorityOnce = () => {
    if (closing || authorityStarted) return;
    authorityStarted = true;
    authority.startReconciliation();
  };
  void auditReady.catch(() => {}).then(startAuthorityOnce);
  server.once("listening", () => {
    const gen = ++startupGeneration;
    if (closing) return;
    const bound = server.address();
    if (bound && typeof bound !== "string") listeningPort = bound.port;
    hostCliEnrollmentIpc.publishListening(bound);
    feedSubsystem?.start();
    linear.start();
    intake?.start();
    void intakeSlack?.start().catch(() => undefined);
    handoffs.start();
    readings.start();
    projectSource.start();
    repositoryGraphs?.start();
    void repositoryBriefings?.start().catch(() => {});
    understandingRuntime.start();
    balances.start(); sprites?.start();
    void auditReady.catch(error => {
      audit.noteStartupFailure();
      console.warn(`[Infinite] Audit startup reconciliation failed (${error instanceof Error ? error.message : String(error)}).`);
    }).then(() => {
      if (closing || gen !== startupGeneration) return;
      startAuthorityOnce();
      authority.reconciler.start();
      audit.start();
      teams.start();
      goals.start();
      routines.start();
      missions.start();
      void headlessChannel.listen().then(() => {
        if (closing || gen !== startupGeneration) { headlessChannel.close(); return; }
        teams.relayDelivery.open();
      }).catch(() => console.warn("[Infinite] The headless permission channel could not start."));
      void halt.start().catch(() => {});
    });
    sweepEvidence();
    evidenceSweep = setInterval(sweepEvidence, 60 * 60 * 1000).unref();
    advanceOutbox();
    outboxTimer = setInterval(advanceOutbox, 60 * 1000).unref();
    evalHost.start();
    void mainCheck?.start().catch(() => {});
  });
  let evidenceClosed: Promise<void> | undefined;
  const stopFeed = () => evidenceClosed ??= (feedSubsystem?.stop() ?? Promise.resolve()).finally(() => closeEvidence());
  server.once("close", () => {
    closing = true;
    startupGeneration += 1;
    hostCliEnrollmentIpc.cleanup();
    void swarms.close();
    void stopFeed();
    headlessChannel.close();
    void mcp?.close();
    teams.close();
    usage.close(); balances.close(); void sprites?.close();
    goals.close();
    routines.close();
    missions.close();
    intake?.close();
    intakeSlack?.close();
    repositoryBriefings?.close();
    repositoryGraphs?.close();
    void understandingRuntime.close();
    void understandingBehaviors.close();
    void workNarratives.close().catch(() => {});
    linear.close();
    handoffs.close();
    readings.stop();
    projectSource.stop(); void projectSync.close();
    authority.reconciler.stop();
    halt.stop();
    audit.stop();
    void mainCheck?.close();
  });
  const closeTerminals = connectTerminals(server, manager, authenticate, missionManagedSession, remoteBridge);
  const closeNative = connectNativeFrontends(server, manager, authenticate, missionManagedSession);
  const closeRemote = connectRemoteAccess(server, config, { registry: deviceRegistry, bridge: remoteBridge, hostKey, enrollment: enrollmentService, authority: { coordinator: authority.coordinator, reconciler: authority.reconciler } });
  const closeConnections = () => { closing = true; startupGeneration += 1; hostCliEnrollmentIpc.cleanup(); eventsRoute.closeAll(); const feedClosed = stopFeed(); const mainCheckClosed = mainCheck?.close() ?? Promise.resolve(); routines.close(); live.close(); authority.reconciler.stop(); handoffs.close(); missions.close(); intake?.close(); intakeSlack?.close(); readings.stop(); goals.close(); const teamsClosed = teams.close(); halt.stop(); audit.stop(); headlessChannel.close(); usage.close(); balances.close(); linear.close(); repositoryGraphs?.close(); const briefingClosed = Promise.allSettled([swarms.close(), feedClosed, teamsClosed, mainCheckClosed, sprites?.close(), projectSync.close(), mcp?.close(), repositoryBriefings?.close(), understandingRuntime.close(), understandingBehaviors.close(), workNarratives.close()]).then(results => { const failed = results.find(result => result.status === "rejected"); if (failed) throw failed.reason; }); closeTerminals(); closeNative(); closeRemote(); desktopFiles.close(); cmux?.close(); server.closeAllConnections(); return briefingClosed; };
  return { app, manager, projectSync, feed: feedSubsystem?.feed, teams, swarms, goals, routines, missions, readings, sessions: { list: listSessions }, pushStore, deviceRegistry, deviceAudit, enrollmentService, remoteBridge, hostKey, server, mcpServer: mcp?.server, closeConnections, fuse, halt, authority, audit, auditReady, mainCheck, sprites, changeBus, effectOutbox, operationReceipts, live,
    permissions: { holder: (sessionId: string, promptId: number) => sessionPermissions.holder(sessionId, promptId),
      ownerClass: (sessionId: string, promptId: number) => permissionDelivery.ownerClass(sessionId, promptId) }, permissionAgent };
}
