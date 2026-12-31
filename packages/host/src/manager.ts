import { assertHostRuntime, sessionSlotCount } from "./sprites/member-liveness.js";
import { SpriteWorkerRecovery, type RecoveryHost } from "./sprites/worker-resume.js";
import { SpriteWorkerStarts } from "./sprites/worker-resume-state.js";
import type { LaunchOwner } from "./sprites/launch-store.js";
import type { SpritesService } from "./sprites/service.js";
import { ProjectContexts } from "./project-context.js";
import { acquireAndVerifyLaunchSink, assertResumeEnrollmentValid, bindLaunchDigest, persistLaunchSessionProvenance, prepareProvenanceFromPlan, prepareSessionProvenance, type PreparedSessionProvenance, type SessionAuthorityDeps } from "./authority/session-provenance.js";
import type { PersistedProvenanceState } from "./authority/provenance.js";
import { prepareAntigravityMissionMcp } from "./antigravity-launch.js";
import { assertFreshAntigravityProfile, assertFreshNativeContext, launchModel, nativeResumeArgs } from "./context-continuation.js";
import { handoffNativePrompt, handoffPathsOverlap } from "./handoff-types.js";
import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, readdirSync, existsSync, rmdirSync, rmSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { unseal, unsealWith, verifyJournalContinuity, writeSealed } from "./vault.js";
import type { OperationReceiptStore } from "./evidence/operation-receipts.js";
import { checkSessionArchiveOp, checkSessionDeleteOp, findSessionOperationTarget, matchingSessionOp, putSealedReceipt, readDeletedSessionReceipt, sessionCreateReceipts, type DeletedSessionReceipt, type SealedReceiptsMap } from "./operation-receipt-helpers.js";
import type { WorkChangeBus } from "./work-change-bus.js";
import { readIndexedEvents } from "./signal-index.js";
import { canonicalOrResolved, collectLivePermissionSockets, ensureSocketDir, readRecordedSocketPath, removeWorkerSockets, workerCall, type SocketTarget } from "./ipc.js";
import { SessionIndex } from "./session-index.js";
import { parseStoredSession, publicAttention, savedState, unavailableState, withDefaultAttention, withPromptOwner, type StoredSession } from "./session-listing.js";
import { assertRunnerDeployment } from "./deployment.js";
import { DEFAULT_HOOKS } from "./config.js";
import { codeModeEnabled } from "./code-mode.js";
import { HostLoadGate, LaunchHeldError, readHostLoad, type HostLoadProbe } from "./host-load.js";
import { validateNativeCodexArgs } from "./native-codex.js";
import { validateNativeOpenCodeArgs } from "./native-opencode.js";
import { readOpenCodeVersion } from "./opencode-version.js";
import { prepareOpenCodeMemberIsolation, removeAbandonedOpenCodePreflights, removeOpenCodeMemberConfig, type OpenCodeMemberBootstrap } from "./opencode-isolation.js";
import { reviewerCommand } from "./permission-reviewer.js";
import { ContentError } from "./session-content.js";
import { ProviderRegistry, type DirectLaunchResolution } from "./provider-registry.js";
import { fuseReason, workLaunch } from "./fuse/rules.js";
import type { FuseGate } from "./fuse/types.js";
import { haltReason } from "./halt/rules.js";
import { agentAcceptOption, oneShotRejectOption, permissionEvidenceHash, oneShotPermissionOption } from "./team-permissions.js";
import { lineupProfiles, nativeContinuationSchema, teamModelProfileSchema, type NativeContinuation, type TeamAssignment, type TeamModelProfile, type TeamPermissionDecision } from "./team-types.js";
import { composeLaunchPrompt, hasHostLaunchFields, headlessLaunch, missionCoordinatorLaunch, parseMissionCoordinatorProvider, permissionCoordinatorLaunch, scoutCodeModeEnabled, scoutLaunch, sessionAgentProfile, sessionRequestFingerprint, stripHostLaunchFields, teamModelLaunch, withoutSharedContext } from "./launch.js";
import { withNativeContinuation } from "./native-continuation.js";
import { SESSION_PERMISSION_ACTOR_LABEL, isRequesterNotice, sessionPermissionRequestId, type SessionPermissionAnswer } from "./permission-session-requests.js";
import { deferredCallOpen, type HeadlessPermissionChannel } from "./permission-headless.js";
import { agentBoundary, confirmDeadTeamRuntime, inventoryRuntimeProcesses, mergeRecordedRuntimeTree, runtimeIdentity, stopRuntimeTree, type RuntimeProcess, type TeamRuntimeInspection, type TeamRuntimeRetirement } from "./team-retirement.js";
import { TeamError } from "./team-workspace.js";
import { prepareMemberTrace } from "./member-traces.js";
import { projectGithubRepository, sessionGithubGrant, sessionGithubScopeFor, type GithubGrantScope, type SessionGithubOrigin } from "./github-grants.js";
import {
  isBuiltInProvider, isEvalSession, missingTeamExecutionIdentity, resolveLaunchExecutionIdentity, sessionExecutionIdentity,
  type Config, type ControlLease, type ExecutionIdentity,
  type Receipt, type Session, type SessionPurpose, type SwarmSessionAssignment, type TeamLaunchScope, type TeamPermissionExpansionExpectation,
  type WorkerRequest, type WorkerState,
} from "./types.js";

import {
  assertDelegable, projectCwd, sameAssignment, validAssignment,
  type CreateSession, type LaunchRequest, type ManagedCreateSession,
  type StoredTeamRetirement, type TeamPermissionExpansionLedger,
} from "./manager-types.js";
export { projectCwd, publicAttention, withDefaultAttention, type CreateSession };
export class TeamStopRefused extends ContentError {}

export class Manager {
  private contexts?: ProjectContexts;
  get projectContexts() { return this.contexts ??= new ProjectContexts(this.config, this.key); }
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private readonly conversationQueues = new Map<string, Promise<unknown>>();
  private readonly pendingCreates = new Map<string, LaunchOwner | undefined>();
  private createAdmission: Promise<unknown> = Promise.resolve();
  readonly hostLoad: HostLoadGate;
  readonly providers: ProviderRegistry;
  readonly sprites?: SpritesService;
  private spriteWorkers?: SpriteWorkerRecovery;
  useSpriteWorkers(host: RecoveryHost) {
    if (this.sprites) this.spriteWorkers = new SpriteWorkerRecovery(host, this.sprites, input =>
      this.startWorker({ ...input, prompt: "", executionIdentity: "production" }));
  }
  readonly socketDir: string; readonly socketTarget: Exclude<SocketTarget, string>;
  private readonly index: SessionIndex;
  private readonly handoffProjects = new Map<string, string>();
  private fuse?: FuseGate;
  private changeBus?: WorkChangeBus;
  private operationReceipts?: OperationReceiptStore;
  useFuse(fuse: FuseGate) { this.fuse = fuse; }
  useChangeBus(bus: WorkChangeBus) { this.changeBus = bus; }
  useOperationReceipts(store: OperationReceiptStore) { this.operationReceipts = store; }
  headlessChannel?: Pick<HeadlessPermissionChannel, "admit"> & Partial<Pick<HeadlessPermissionChannel, "primarySocketPath">>;
  authority?: SessionAuthorityDeps;
  useHeadlessChannel(channel: Pick<HeadlessPermissionChannel, "admit">) { this.headlessChannel = channel; }
  useAuthority(authority: SessionAuthorityDeps) { this.authority = authority; }
  reserveHandoff(projectId: string) {
    const project = this.config.projects.find(project => project.id === projectId);
    if (!project) throw new ContentError("Handoff project is unavailable");
    this.handoffProjects.set(projectId, realpathSync(project.path));
  }
  releaseHandoff(projectId: string) { this.handoffProjects.delete(projectId); }
  async assertHandoffAlone(sessionId: string) {
    const source = this.meta(sessionId).session;
    for (const id of readdirSync(join(this.config.stateDir, "sessions")).filter(id => /^[a-f0-9-]{36}$/i.test(id))) {
      if (id.toLowerCase() === sessionId.toLowerCase() || existsSync(this.deletedReceiptPath(id))) continue;
      if ((await this.state(id)).status === "exited") continue;
      const other = this.meta(id).session;
      const otherPath = realpathSync(other.cwd);
      const overlappingPath = handoffPathsOverlap(realpathSync(source.cwd), otherPath);
      if (other.projectId === source.projectId || overlappingPath)
        throw new ContentError("Another session in this project has not confirmed exit");
    }
  }
  async stopHandoffSession(sessionId: string, requestId: string) {
    if (!this.meta(sessionId).session.handoff?.policy || !this.handoffRequest(sessionId))
      throw new ContentError("This session has not requested handoff", 403);
    const state = await this.state(sessionId);
    if (state.status === "exited") {
      if (state.handoffQuiescence?.requestId !== requestId) throw new ContentError("The source exited without verified handoff process quiescence");
      return state;
    }
    if (state.status !== "running") throw new ContentError("The source runtime has not confirmed a controllable state");
    await workerCall(this.socketTarget, sessionId, { op: "handoff-stop", requestId }, 10000);
    this.index.changed(sessionId);
    return this.state(sessionId);
  }
  constructor(
    readonly config: Config,
    readonly key: Buffer,
    hostProbe: HostLoadProbe = readHostLoad,
    options?: { socketDir?: string; projectContexts?: ProjectContexts; sprites?: SpritesService; providers?: ProviderRegistry },
  ) {
    this.providers = options?.providers ?? new ProviderRegistry(config.customDrivers);
    this.contexts = options?.projectContexts; this.sprites = options?.sprites;
    assertRunnerDeployment(config);
    const configuredSocketDir = options?.socketDir ?? config.socketDir;
    this.socketDir = ensureSocketDir(configuredSocketDir ?? config.runDir, configuredSocketDir !== undefined ? "socketDir" : "runDir");
    const hostKey = canonicalOrResolved(config.runDir);
    const target = { runDir: config.runDir, socketDir: this.socketDir, hostKey };
    this.index = new SessionIndex(config.stateDir, key, target);
    this.socketTarget = { ...target, recordedSocket: id => readRecordedSocketPath(this.config.stateDir, this.key, id) };
    this.hostLoad = new HostLoadGate(config.hostLoad, hostProbe);
    mkdirSync(join(config.stateDir, "sessions"), { recursive: true, mode: 0o700 });
    removeAbandonedOpenCodePreflights(join(config.stateDir, "sessions"));
    const deletedDir = join(config.stateDir, "deleted-sessions");
    mkdirSync(deletedDir, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(deletedDir).filter(name => /^[a-f0-9-]{36}\.sealed$/i.test(name))) {
      const id = name.slice(0, -7);
      let receipt: DeletedSessionReceipt;
      try {
        receipt = unseal<DeletedSessionReceipt>(key, `deleted:${id}`, readFileSync(join(deletedDir, name), "utf8"));
      } catch { continue; }
      if (receipt.id !== id || !/^[a-f0-9]{64}$/.test(receipt.fingerprint)) continue;
      this.recoveredDeletions.add(id);
      rmSync(join(config.stateDir, "sessions", id), { recursive: true, force: true });
    }
    mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
  }
  activePermissionSockets(): string[] { return collectLivePermissionSockets(this.config.stateDir, this.key); }
  private deletedReceiptPath(id: string) { return join(this.config.stateDir, "deleted-sessions", `${id}.sealed`); }
  private readonly recoveredDeletions = new Set<string>();
  private onDeletion?: (ids: ReadonlySet<string>) => void;
  observeDeletions(observer: (ids: ReadonlySet<string>) => void) {
    this.onDeletion = observer;
    observer(this.recoveredDeletions);
    this.recoveredDeletions.clear();
  }
  private resumptionReceiptEntry(requestId: string): string | undefined {
    const dir = join(this.config.stateDir, "resumptions");
    if (!existsSync(dir)) return undefined;
    const lower = requestId.toLowerCase();
    const entry = readdirSync(dir).find(name => name.endsWith(".sealed") && name.slice(0, -7).toLowerCase() === lower);
    return entry ? entry.slice(0, -7) : undefined;
  }
  meta(id: string): StoredSession {
    if (existsSync(this.deletedReceiptPath(id))) throw Object.assign(new Error("Session not found"), { code: "ENOENT" });
    return unsealWith(this.key, `${id}:meta`, readFileSync(join(this.config.stateDir, "sessions", id, "meta.sealed"), "utf8"), parseStoredSession(id));
  }
  private serializeKeyed<T>(queues: Map<string, Promise<unknown>>, key: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(key) ?? Promise.resolve();
    const operation = prev.then(fn);
    const settled = operation.catch(() => {}).finally(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    queues.set(key, settled);
    return operation;
  }
  private serializeSession<T>(id: string, fn: () => Promise<T>): Promise<T> { return this.serializeKeyed(this.sessionQueues, id.toLowerCase(), fn); }
  private serializeConversation<T>(key: string, task: () => Promise<T>): Promise<T> { return this.serializeKeyed(this.conversationQueues, key, task); }
  private withSessionSlotCount<T>(use: (active: number) => T, owner?: LaunchOwner): Promise<T> {
    const operation = this.createAdmission.then(async () => {
      const pendingBeforeList = new Map(this.pendingCreates);
      for (let attempt = 0; attempt < 3; attempt++) {
        const rows = await this.list({ admission: true }), unreadable = await this.unreadableActiveStates();
        const listed = this.index.admission(rows, unreadable, pendingBeforeList);
        if (!listed) continue;
        return use(sessionSlotCount(listed, unreadable.map(({ id, state }) => ({ id, ...state })), pendingBeforeList, this.sprites, owner));
      }
      throw new Error("Session membership changed before the host could confirm the configured session limit");
    });
    this.createAdmission = operation.catch(() => {});
    return operation;
  }
  freeSessionSlots() {
    return this.withSessionSlotCount(active => Math.max(0, this.config.maxSessions - active));
  }
  private reserveCreateSlot(id: string, permissionCoordinator = false, owner?: LaunchOwner): Promise<void> {
    const key = id.toLowerCase();
    return this.withSessionSlotCount(active => {
      const limit = permissionCoordinator && this.config.maxSessions > 0 ? this.config.maxSessions + 1 : this.config.maxSessions;
      if (this.pendingCreates.has(key) || active >= limit) throw Object.assign(new Error("The configured session limit has been reached"), { code: "session-limit" });
      this.pendingCreates.set(key, owner);
    }, owner);
  }
  async withSpriteSlot<T>(id: string, launch: () => Promise<T>, owner?: LaunchOwner): Promise<T> {
    await this.reserveCreateSlot(id, false, owner);
    try {
      const hold = this.hostLoad.held();
      if (hold) throw new LaunchHeldError(hold);
      return await launch();
    } finally { this.pendingCreates.delete(id.toLowerCase()); }
  }
  deletedReceipt(id: string): DeletedSessionReceipt | undefined {
    return readDeletedSessionReceipt(this.deletedReceiptPath(id), this.key, id, false);
  }
  readDeletedReceipt(id: string): DeletedSessionReceipt | undefined {
    return readDeletedSessionReceipt(this.deletedReceiptPath(id), this.key, id, true);
  }
  setArchived(id: string, archived: boolean): Promise<{ session: StoredSession["session"]; replayed: boolean }> {
    return this.serializeSession(id, async () => {
      const stored = this.meta(id), receipts: SealedReceiptsMap = { ...(stored.receipts ?? {}) }, op = matchingSessionOp("archive", id);
      if (checkSessionArchiveOp(id, stored.session.createdAt, receipts, op, this.operationReceipts)) return { session: stored.session, replayed: true };
      if (stored.session.team) throw new ContentError("Team sessions cannot be archived", 409);
      if ((await this.state(id)).status !== "exited") throw new ContentError("Only an exited session can be archived", 409);
      const { archivedAt: _archivedAt, ...unarchived } = stored.session, nowIso = new Date().toISOString();
      const session = archived ? { ...stored.session, archivedAt: stored.session.archivedAt ?? nowIso } : unarchived;
      if (op?.requestDigest) putSealedReceipt(receipts, op.operationId, { digest: op.requestDigest, requestDigest: op.requestDigest, action: "archive", at: nowIso, subject: op.subject, role: op.role });
      writeSealed(join(this.config.stateDir, "sessions", id, "meta.sealed"), this.key, `${id}:meta`, { session, fingerprint: stored.fingerprint, ...(Object.keys(receipts).length > 0 ? { receipts } : {}) });
      this.index.changed(id);
      this.changeBus?.publish({ kind: "session", sessionId: id, projectId: session.projectId });
      this.changeBus?.publish({ kind: "sessions" });
      return { session, replayed: false };
    });
  }
  remove(id: string): Promise<{ replayed: boolean }> {
    return this.serializeSession(id, async () => {
      const op = matchingSessionOp("delete", id);
      if (checkSessionDeleteOp(this.deletedReceipt(id), op)) return { replayed: true };
      const stored = this.meta(id);
      if (stored.session.team && !isEvalSession(stored.session)) throw new ContentError("Team sessions cannot be removed", 409);

      let workerStateReadFailed = false;
      try { await workerCall(this.socketTarget, id, { op: "state" }); } catch { workerStateReadFailed = true; }
      if (!workerStateReadFailed)
        throw new ContentError("Only an exited session with unavailable worker state can be removed", 409);

      const statusFile = join(this.config.stateDir, "sessions", id, "status.sealed");
      if (!existsSync(statusFile))
        throw new ContentError("Only an exited session with unavailable worker state can be removed", 409);
      let saved: WorkerState;
      try { saved = unseal<WorkerState>(this.key, `${id}:status`, readFileSync(statusFile, "utf8")); }
      catch { throw new ContentError("Only an exited session with unavailable worker state can be removed", 409); }
      if (saved.status !== "exited")
        throw new ContentError("Only an exited session with unavailable worker state can be removed", 409);

      writeSealed(this.deletedReceiptPath(id), this.key, `deleted:${id}`, { id, fingerprint: stored.fingerprint, ...(op ? { operationId: op.operationId, requestDigest: op.requestDigest, subject: op.subject, role: op.role, deletedAt: new Date().toISOString() } : {}) } satisfies DeletedSessionReceipt);
      this.index.changed(id, "removed");
      this.onDeletion?.(new Set([id]));
      rmSync(join(this.config.stateDir, "sessions", id), { recursive: true });
      removeWorkerSockets(this.socketTarget, id, saved.socketPath);
      this.changeBus?.publish({ kind: "session", sessionId: id, projectId: stored.session.projectId });
      this.changeBus?.publish({ kind: "sessions" });
      return { replayed: false };
    });
  }
  async state(id: string, screen = false): Promise<WorkerState> {
    const state = await this.reportedState(id, screen);
    return state.attention.state === "needs-you" && state.attention.prompt ? withPromptOwner(state, this.providerOf(id)) : state;
  }
  private providerOf(id: string): Session["provider"] {
    try { return this.meta(id).session.provider; } catch { return "codex"; }
  }
  private async reportedState(id: string, screen: boolean): Promise<WorkerState> {
    try { return withDefaultAttention(await workerCall(this.socketTarget, id, { op: "state", screen })); }
    catch {
      const now = new Date().toISOString();
      const file = join(this.config.stateDir, "sessions", id, "status.sealed");
      if (!existsSync(file)) { void this.spriteWorkers?.detect(id); return unavailableState(now); }
      let state: WorkerState;
      try { state = savedState(unseal<WorkerState>(this.key, `${id}:status`, readFileSync(file, "utf8")), now); }
      catch (error) {
        const runtime = this.spriteWorkers && this.meta(id).session.runtime;
        if (runtime?.transport !== "sprite") throw error;
        void this.spriteWorkers?.detect(id);
        return { ...unavailableState(now), runtime };
      }
      void this.spriteWorkers?.detect(id, state);
      return state;
    }
  }
  unreadableActiveStates() { return this.index.unreadableActiveStates(); }
  async list(options: { includeFullMessage?: boolean; admission?: true } = {}) {
    const listed = await this.index.list(options, this.spriteWorkers);
    for (const observer of this.listingObservers) try { observer(listed); } catch { }
    return listed;
  }
  private readonly listingObservers = new Set<(rows: Awaited<ReturnType<Manager["list"]>>) => void>();
  observeListings(observer: (rows: Awaited<ReturnType<Manager["list"]>>) => void): () => void {
    this.listingObservers.add(observer);
    return () => { this.listingObservers.delete(observer); };
  }

  metaRevision(id: string): string | undefined { return this.index.metaRevision(id); }
  create(request: CreateSession, startedBy?: "owner"): Promise<Session & WorkerState> {
    if (request.continuation !== undefined)
      throw new ContentError("Native continuation is only available for managed coordinator team sessions", 400);
    if (hasHostLaunchFields(request))
      throw new ContentError("Host-owned launch fields cannot be supplied when creating a session", 400);
    return this.serializeSession(request.requestId, () => this.createOnce(stripHostLaunchFields(request), false, startedBy === "owner" ? "owner-started" : undefined));
  }
  async createSwarmSession(request: Pick<CreateSession, "requestId" | "provider" | "projectId" | "title" | "prompt" | "protocol">,
    swarmCwd: string, workspaceRoot: string, swarm?: SwarmSessionAssignment): Promise<Session & WorkerState> {
    if (hasHostLaunchFields(request)) throw new ContentError("Host-owned launch fields cannot be supplied when creating a swarm session", 400);
    let canonical: string;
    try {
      canonical = realpathSync(swarmCwd);
      const rel = relative(realpathSync(workspaceRoot), canonical);
      if (!rel || rel.startsWith("..") || isAbsolute(rel) || !statSync(canonical).isDirectory()) throw new Error();
    } catch { throw new ContentError("Invalid swarm working directory", 400); }
    const { requestId, provider, projectId, title, prompt, protocol } = stripHostLaunchFields(request);
    return this.serializeSession(requestId, () => this.createOnce({
      requestId, provider, projectId, title, prompt, protocol: protocol ?? "jsonl", transport: "headless", swarmCwd: canonical, ...(swarm ? { swarm } : {}),
    }, false));
  }
  async stopSwarmSession(sessionId: string, requestId: string): Promise<WorkerState> {
    let failure: unknown;
    try { await workerCall(this.socketTarget, sessionId, { op: "stop", requestId }, 10000); }
    catch (error) { failure = error; }
    this.index.changed(sessionId);
    const state = await this.state(sessionId);
    if (failure && state.status !== "exited" && state.status !== "unavailable") throw failure;
    return state;
  }
  createTeamSession(request: CreateSession, team: TeamAssignment, cwd: string, modelProfile?: TeamModelProfile, workspaceRoot?: string, workspaceTrusted = false,
    header: TeamLaunchScope & { purpose?: SessionPurpose; executionIdentity?: ExecutionIdentity; configId?: string } = {}, github?: GithubGrantScope): Promise<Session & WorkerState> {
    if (header.sprite) try { this.fuse?.started(request.requestId); } catch {}
    if (!this.config.teams || request.nativeArgs !== undefined || request.localUi || request.workspace || request.resumedFrom)
      throw new ContentError("Team sessions require a configured team workspace and managed launch", 400);
    if (hasHostLaunchFields(request))
      throw new ContentError("Host-owned launch fields must be supplied through the team launch header", 400);
    const resolvedIdentity = resolveLaunchExecutionIdentity(header);
    if (!resolvedIdentity.ok) throw new ContentError(resolvedIdentity.message, 400);
    if (header.configId !== undefined && !/^[0-9a-f]{64}$/.test(header.configId)) throw new ContentError("The session config ID must be a lowercase SHA-256 digest", 400);
    let continuation: NativeContinuation | undefined;
    if (request.continuation !== undefined) {
      const parsed = nativeContinuationSchema.safeParse(request.continuation);
      if (!parsed.success) throw new ContentError("Native continuation must include a valid Claude session ID and start or resume mode", 400);
      continuation = parsed.data;
      if (request.provider !== "claude") throw new ContentError("Native continuation is only supported for Claude Code team sessions", 400);
      if (team.role !== "permission-coordinator" && team.role !== "mission-coordinator")
        throw new ContentError("Native continuation is only supported for permission or mission coordinators", 400);
    }
    const selection = modelProfile ? teamModelProfileSchema.parse(modelProfile) : undefined;
    if (selection && selection.provider !== request.provider) throw new ContentError("The team model profile does not match its assigned provider", 400);
    const root = realpathSync(workspaceRoot ?? this.config.teams.workspaceDir);
    const canonical = realpathSync(cwd);
    const rel = relative(root, canonical);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new ContentError("Invalid team working directory", 400);
    return this.serializeSession(request.requestId, () => this.createOnce({
      ...stripHostLaunchFields(request), ...(continuation ? { continuation } : {}), team, teamCwd: canonical, ...(selection ? { teamModelProfile: selection } : {}),
      ...(header.purpose !== undefined ? { purpose: header.purpose } : {}),
      ...(header.executionIdentity !== undefined ? { executionIdentity: header.executionIdentity } : {}),
      ...(header.configId !== undefined ? { configId: header.configId } : {}),
    }, workspaceTrusted, { team: github }, header));
  }
  async inspectTeamRuntime(sessionId: string, team: TeamAssignment): Promise<TeamRuntimeInspection> {
    const stored = this.meta(sessionId).session;
    const same = (left: TeamAssignment | undefined) => Boolean(left && left.runId === team.runId && left.memberId === team.memberId &&
      left.revision === team.revision && left.role === team.role && left.taskId === team.taskId);
    if (!same(stored.team)) throw new TeamError(403, "team-assignment-mismatch", "This session does not match the exact team assignment.");
    await assertHostRuntime(stored, this.sprites);
    const state = await this.state(sessionId);
    if (state.control) throw new TeamError(409, "control-busy", "A person currently controls this session.");
    if (state.status !== "recording-error") throw new TeamError(409, "runtime-not-retirable", "Only a runtime in recording-error can be retired.");
    let sealed: WorkerState;
    try { sealed = unseal<WorkerState>(this.key, `${sessionId}:status`, readFileSync(join(this.config.stateDir, "sessions", sessionId, "status.sealed"), "utf8")); }
    catch { throw new TeamError(409, "runtime-identity-changed", "The sealed worker identity is unavailable."); }
    const workerPid = sealed.workerPid;
    if (!workerPid || !Number.isSafeInteger(workerPid) || workerPid <= 1) throw new TeamError(409, "runtime-identity-changed", "The sealed worker identity is invalid.");
    const processes = await inventoryRuntimeProcesses();
    const worker = processes.find(row => row.pid === workerPid);
    if (!worker) throw new TeamError(409, "runtime-identity-changed", "The sealed worker process is no longer alive.");
    const pid = state.pid ?? sealed.pid ?? null;
    const pty = pid === null ? undefined : processes.find(row => row.pid === pid);
    if (pid === null || !pty || pty.parent !== workerPid) throw new TeamError(409, "runtime-identity-changed", "The PTY process no longer belongs to the sealed worker.");
    const selected = new Set([workerPid]);
    for (;;) { const before = selected.size; for (const row of processes) if (selected.has(row.parent)) selected.add(row.pid); if (selected.size === before) break; }
    const tree = processes.filter(row => selected.has(row.pid));
    if (tree.some(row => row.pid === process.pid || row.pid <= 1)) throw new TeamError(409, "runtime-identity-changed", "The runtime tree contains an unsafe process identity.");
    const boundary = this.config.teams?.commandPrefix ? agentBoundary(this.config.teams.commandPrefix, stored.cwd) : undefined;
    const agentUid = boundary ? await boundary.uid() : null;
    const identity = runtimeIdentity(sessionId, team, stored.runtime?.id ?? null, worker, pid, pty);
    return { sessionId, status: "recording-error", runtimeId: stored.runtime?.id ?? null, workerPid, pid, seq: state.seq,
      ...(state.attention?.since ? { since: state.attention.since } : {}), agentUid, processes: tree, identity };
  }
  retireTeamRuntime(sessionId: string, requestId: string, team: TeamAssignment, identity: string): Promise<TeamRuntimeRetirement> {
    return this.serializeSession(sessionId, () => this.retireTeamRuntimeOnce(sessionId, requestId, team, identity).finally(() => this.index.changed(sessionId)));
  }
  controlSession(sessionId: string, request: Extract<WorkerRequest, { op: "control" }>): Promise<ControlLease | null> {
    return this.serializeSession(sessionId, async () => {
      this.meta(sessionId);
      if (request.action !== "release" && existsSync(join(this.config.stateDir, "sessions", sessionId, "retirement.sealed")))
        throw new TeamError(409, "runtime-retiring", "This runtime is being retired; its retained journal remains available read-only.");
      return workerCall<ControlLease | null>(this.socketTarget, sessionId, request).finally(() => this.index.changed(sessionId));
    });
  }
  private async retireTeamRuntimeOnce(sessionId: string, requestId: string, team: TeamAssignment, identity: string): Promise<TeamRuntimeRetirement> {
    const stored = this.meta(sessionId).session;
    const matches = stored.team && stored.team.runId === team.runId && stored.team.memberId === team.memberId &&
      stored.team.revision === team.revision && stored.team.role === team.role && stored.team.taskId === team.taskId;
    if (!matches) throw new TeamError(403, "team-assignment-mismatch", "This session does not match the exact team assignment.");
    await assertHostRuntime(stored, this.sprites);
    if (!/^[a-f0-9]{64}$/.test(identity) || !requestId) throw new TeamError(409, "retirement-conflict", "A valid retirement request and inspected identity are required.");
    const file = join(this.config.stateDir, "sessions", sessionId, "retirement.sealed"), scope = `${sessionId}:retirement`;
    let record: StoredTeamRetirement;
    if (existsSync(file)) {
      try { record = unseal<StoredTeamRetirement>(this.key, scope, readFileSync(file, "utf8")); }
      catch { throw new TeamError(409, "retirement-conflict", "The existing runtime retirement record cannot be authenticated."); }
      if (record.requestId !== requestId || record.identity !== identity || record.sessionId !== sessionId) throw new TeamError(409, "retirement-conflict", "A different runtime retirement already owns this session.");
      if (record.state === "retired") return { state: "retired", requestId, identity, sessionId, seq: record.seq,
        stoppedAt: record.stoppedAt!, processes: record.processes ?? record.known, unsignalable: record.unsignalable ?? [] };
    } else {
      const inspection = await this.inspectTeamRuntime(sessionId, team);
      if (inspection.identity !== identity) throw new TeamError(409, "runtime-identity-changed", "The runtime identity changed before retirement began.");
      const boundary = this.config.teams?.commandPrefix ? agentBoundary(this.config.teams.commandPrefix, stored.cwd) : undefined;
      const agentUid = boundary ? await boundary.uid() : null;
      if (inspection.agentUid !== agentUid) throw new TeamError(409, "runtime-identity-changed", "The configured agent identity changed before retirement began.");
      record = { state: "stopping", requestId, identity, sessionId, seq: inspection.seq, agentUid, known: inspection.processes, at: new Date().toISOString() };
      writeSealed(file, this.key, scope, record);
    }
    const currentState = await this.state(sessionId);
    if (currentState.control) throw new TeamError(409, "control-busy", "A person currently controls this session.");
    if (currentState.status !== "recording-error" && !(record.state === "stopping" && ["unavailable", "exited"].includes(currentState.status)))
      throw new TeamError(409, "runtime-not-retirable", "Only a runtime in recording-error, or its authenticated in-progress retirement, can be retired.");
    const boundary = this.config.teams?.commandPrefix ? agentBoundary(this.config.teams.commandPrefix, stored.cwd) : undefined;
    const agentUid = boundary ? await boundary.uid() : null;
    if (record.agentUid !== agentUid) throw new TeamError(409, "runtime-identity-changed", "The configured agent identity changed during retirement.");
    const sealed = unseal<WorkerState>(this.key, `${sessionId}:status`, readFileSync(join(this.config.stateDir, "sessions", sessionId, "status.sealed"), "utf8"));
    const workerPid = sealed.workerPid;
    if (!workerPid || !record.known.some(row => row.pid === workerPid)) throw new TeamError(409, "runtime-identity-changed", "The recorded worker identity is unavailable.");
    record.known = mergeRecordedRuntimeTree(record.known, await inventoryRuntimeProcesses());
    writeSealed(file, this.key, scope, record);
    try {
      const result = await stopRuntimeTree(record.known, workerPid, {
        checkpoint: known => { record.known = known; writeSealed(file, this.key, scope, record); },
        ...(boundary && agentUid !== null ? { agent: { uid: agentUid, signal: boundary.signal } } : {}),
      });
      const retired: StoredTeamRetirement = { ...record, state: "retired", stoppedAt: new Date().toISOString(), known: result.processes, processes: result.processes, unsignalable: result.unsignalable };
      writeSealed(file, this.key, scope, retired);
      return { state: "retired", requestId, identity, sessionId, seq: retired.seq, stoppedAt: retired.stoppedAt!, processes: retired.processes!, unsignalable: retired.unsignalable! };
    } catch (error) {
      const updated = (error as Error & { knownProcesses?: RuntimeProcess[] }).knownProcesses;
      if (updated) record.known = mergeRecordedRuntimeTree(record.known, updated);
      try { record.known = mergeRecordedRuntimeTree(record.known, await inventoryRuntimeProcesses()); }
      catch (inventoryError) {
        if ((inventoryError as { code?: string }).code === "runtime-identity-changed") throw inventoryError;
      }
      writeSealed(file, this.key, scope, record);
      throw error;
    }
  }
  async confirmDeadTeamSession(sessionId: string, team: TeamAssignment, state?: WorkerState): Promise<WorkerState | undefined> {
    if (!this.config?.stateDir || !this.key) return undefined;
    let session: Session;
    try { session = this.meta(sessionId).session; } catch { return undefined; }
    const stored = session.team;
    if (!stored || stored.runId !== team.runId || stored.memberId !== team.memberId || stored.revision !== team.revision) return undefined;
    const current = state ?? await this.state(sessionId);
    const confirmed = await confirmDeadTeamRuntime({ stateDir: this.config.stateDir, key: this.key, socketTarget: this.socketTarget, sessionId, session, sprites: this.sprites, state: current });
    if (confirmed) this.index.changed(sessionId);
    return confirmed;
  }
  async stopTeamSession(sessionId: string, requestId: string, team: TeamAssignment): Promise<WorkerState> {
    const stored = this.meta(sessionId).session.team;
    if (!stored || stored.runId !== team.runId || stored.memberId !== team.memberId || stored.revision !== team.revision)
      throw new TeamStopRefused("This session does not belong to the team assignment", 403);
    const state = await this.state(sessionId);
    if (state.status === "exited") return state;
    if (state.status === "unavailable" || state.status === "recording-error") {
      const dead = await this.confirmDeadTeamSession?.(sessionId, team, state);
      if (dead) return dead;
    }
    if (state.status !== "running") throw new TeamStopRefused("The team member has not confirmed a controllable runtime");
    await workerCall(this.socketTarget, sessionId, { op: "stop", requestId });
    this.index.changed(sessionId);
    return this.state(sessionId);
  }
  expandTeamPermission(
    sessionId: string,
    requestId: string,
    team: TeamAssignment,
    expected: TeamPermissionExpansionExpectation,
  ): Promise<Receipt> {
    return this.serializeSession(sessionId, () => this.expandTeamPermissionOnce(sessionId, requestId, team, expected).finally(() => this.index.changed(sessionId)));
  }
  private async expandTeamPermissionOnce(
    sessionId: string,
    requestId: string,
    team: TeamAssignment,
    expected: TeamPermissionExpansionExpectation,
  ): Promise<Receipt> {
    this.meta(sessionId);
    if (!validAssignment(team) || !/^[a-f0-9-]{36}$/i.test(requestId) || !expected ||
        !Number.isInteger(expected.promptId) || expected.promptId < 1 ||
        !/^[a-f0-9]{64}$/i.test(expected.promptHash) || !/^[a-f0-9]{64}$/i.test(expected.evidenceHash) ||
        typeof expected.targetCwd !== "string" || expected.targetCwd.length < 1 || expected.targetCwd.length > 4096 ||
        typeof expected.expiresAt !== "string" || !Number.isFinite(Date.parse(expected.expiresAt)))
      throw new ContentError("The collapsed permission expansion request is incomplete or does not match the team assignment", 403);

    const requestIdentity = {
      sessionId,
      requestId,
      assignment: { runId: team.runId, memberId: team.memberId, revision: team.revision, role: team.role, taskId: team.taskId ?? null },
      expected: {
        promptId: expected.promptId, promptHash: expected.promptHash, evidenceHash: expected.evidenceHash,
        targetCwd: expected.targetCwd, expiresAt: expected.expiresAt,
      },
    };
    const digest = createHash("sha256").update(JSON.stringify(requestIdentity)).digest("hex");
    const promptKey = createHash("sha256").update(JSON.stringify({
      promptId: expected.promptId, promptHash: expected.promptHash, evidenceHash: expected.evidenceHash,
    })).digest("hex");
    const file = join(this.config.stateDir, "sessions", sessionId, "team-permission-expansions.sealed");
    const scope = `${sessionId}:team-permission-expansions`;
    let ledger: TeamPermissionExpansionLedger = { version: 1, requests: {}, prompts: {} };
    if (existsSync(file)) {
      try {
        const saved = unseal<TeamPermissionExpansionLedger>(this.key, scope, readFileSync(file, "utf8"));
        if (!saved || saved.version !== 1 || !saved.requests || typeof saved.requests !== "object" ||
            Array.isArray(saved.requests) || !saved.prompts || typeof saved.prompts !== "object" || Array.isArray(saved.prompts))
          throw new Error("Invalid expansion ledger");
        ledger = saved;
      } catch {
        throw new ContentError("The existing permission expansion receipt cannot be authenticated", 409);
      }
    }
    const previous = ledger.requests[requestId];
    if (previous) {
      if (previous.digest !== digest || previous.promptKey !== promptKey)
        throw new ContentError("Request ID already belongs to different permission expansion arguments", 409);
      return { ...previous.receipt };
    }
    throw new ContentError("Only the owner can answer or expand a Codex request", 403);
  }
  async answerTeamPermission(
    sessionId: string, requestId: string, team: TeamAssignment,
    decision: TeamPermissionDecision, current?: () => boolean, sourceCoordinatorMemberId?: string,
  ): Promise<Receipt & { result?: import("@infinite/attention").AnswerResult }> {
    const session = this.meta(sessionId).session;
    assertDelegable(session);
    const stored = session.team;
    if (!validAssignment(team) || !validAssignment(stored) || !sameAssignment(stored, team) || decision.revision !== stored.revision ||
        decision.targetMemberId !== stored.memberId || decision.targetSessionId !== sessionId ||
        requestId !== decision.answerRequestId)
      throw new ContentError("This permission decision does not match the assigned team member", 403);
    const coordinatorMemberId = decision.coordinatorMemberId
      ? (sourceCoordinatorMemberId === undefined || sourceCoordinatorMemberId === decision.coordinatorMemberId ? decision.coordinatorMemberId : undefined)
      : (decision.reusedFromDecisionId && /^[a-f0-9-]{36}$/i.test(decision.reusedFromDecisionId) ? sourceCoordinatorMemberId : undefined);
    if (decision.status !== "answering" || !/^[a-f0-9-]{36}$/i.test(decision.id) ||
        !/^[a-f0-9-]{36}$/i.test(decision.answerRequestId) ||
        !/^[a-f0-9]{64}$/i.test(decision.policyHash) || !coordinatorMemberId ||
        !/^[a-f0-9-]{36}$/i.test(coordinatorMemberId) ||
        !Number.isInteger(decision.promptId) || decision.promptId < 1 || decision.prompt.id !== decision.promptId ||
        !/^[a-f0-9]{64}$/i.test(decision.promptHash) || !/^[a-f0-9]{64}$/i.test(decision.evidenceHash) ||
        decision.prompt.hash !== decision.promptHash || permissionEvidenceHash(decision.prompt) !== decision.evidenceHash ||
        oneShotPermissionOption(decision.prompt) !== decision.option ||
        !Number.isFinite(Date.parse(decision.expiresAt)) || Date.parse(decision.expiresAt) <= Date.now())
      throw new ContentError("The permission decision is incomplete, expired, or not a one-shot approval");
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(session.cwd); }
    catch { throw new ContentError("The assigned team working directory is unavailable"); }
    if (decision.targetCwd !== canonicalCwd)
      throw new ContentError("The permission decision targets a different working directory", 403);
    const state = await this.state(sessionId);
    if (state.status !== "running" || session.runtime?.nativeUi || state.runtime?.nativeUi)
      throw new ContentError("The assigned team member has no running managed terminal");
    if (state.control) throw new ContentError("A person currently controls this session", 409);

    const actor = { id: `team-permission:${decision.id}`, label: "Team permission" };
    let lease: { id: string } | undefined;
    try {
      const acquired = await workerCall<{ id: string }>(this.socketTarget, sessionId, {
        op: "control", action: "claim", actor,
      });
      lease = acquired;
      const controlled = await this.state(sessionId);
      if (controlled.status !== "running" || controlled.control?.id !== acquired.id ||
          controlled.runtime?.nativeUi || session.runtime?.nativeUi)
        throw new ContentError("The team member or its control lease changed before the answer");
      if (decision.status !== "answering" || Date.parse(decision.expiresAt) <= Date.now() || (current && !current()))
        throw new ContentError("The permission decision was invalidated before the answer");
      try {
        return await workerCall(this.socketTarget, sessionId, {
          op: "team-answer", requestId, decisionId: decision.id,
          coordinatorMemberId,
          targetSessionId: sessionId, assignment: stored, targetCwd: canonicalCwd,
          expiresAt: decision.expiresAt, policyHash: decision.policyHash,
          promptId: decision.promptId, promptHash: decision.promptHash,
          evidenceHash: decision.evidenceHash, option: decision.option,
          actor, leaseId: acquired.id,
        }, 12000);
      } catch (error) {
        if ((error as { code?: unknown }).code) throw error;
        return { requestId, state: "uncertain", seq: controlled.seq };
      }
    } finally {
      if (lease) {
        try { await workerCall(this.socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }); }
        catch { }
      }
      this.index.changed(sessionId);
    }
  }
  async answerSessionPermission(sessionId: string, input: SessionPermissionAnswer): Promise<Receipt & { result?: import("@infinite/attention").AnswerResult }> {
    const session = this.meta(sessionId).session;
    assertDelegable(session);
    if (session.team || session.workspace || session.executionLocation === "laptop" || session.runtime?.transport !== "pty" || session.runtime.nativeUi)
      throw new ContentError("Only an interactive host session outside a team run takes a permission-agent answer", 403);
    if (!input || typeof input.decisionId !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.decisionId) ||
        !Number.isInteger(input.promptId) || input.promptId < 1 || !Number.isInteger(input.option) || input.option < 0 ||
        !/^[a-f0-9]{64}$/i.test(input.promptHash) || !/^[a-f0-9]{64}$/i.test(input.evidenceHash) || typeof input.targetCwd !== "string")
      throw new ContentError("The permission answer is incomplete");
    if (input.notice !== undefined && !isRequesterNotice(input.notice))
      throw new ContentError("The permission answer's notice is not the host's fixed reject notice");
    let cwd: string;
    try { cwd = realpathSync(session.cwd); }
    catch { throw new ContentError("The session directory is unavailable"); }
    if (cwd !== input.targetCwd) throw new ContentError("The permission answer targets a different directory", 403);
    const state = await this.state(sessionId);
    if (state.status !== "running" || state.runtime?.nativeUi) throw new ContentError("The session has no running managed terminal");
    if (state.control) throw new ContentError("A person currently controls this session", 409);
    const requestId = sessionPermissionRequestId(sessionId, input.decisionId);
    const actor = { id: `session-permission:${input.decisionId}`, label: SESSION_PERMISSION_ACTOR_LABEL };
    let lease: ControlLease | undefined;
    try {
      lease = await workerCall<ControlLease>(this.socketTarget, sessionId, { op: "control", action: "claim", actor });
      const controlled = await this.state(sessionId);
      if (controlled.status !== "running" || controlled.control?.id !== lease.id)
        throw new ContentError("The session or its control lease changed before the answer", 409);
      if (input.current && !input.current())
        throw new ContentError("The permission answer was invalidated before the answer", 409);
      try {
        return await workerCall(this.socketTarget, sessionId, {
          op: "session-permission-answer", requestId, decisionId: input.decisionId, targetSessionId: sessionId, targetCwd: cwd,
          promptId: input.promptId, promptHash: input.promptHash, evidenceHash: input.evidenceHash, option: input.option,
          ...(input.notice !== undefined ? { text: input.notice } : {}),
          actor, leaseId: lease.id,
        }, 12000);
      } catch (error) {
        if ((error as { code?: unknown }).code) throw error;
        return { requestId, state: "uncertain", seq: controlled.seq };
      }
    } finally {
      if (lease) {
        try { await workerCall(this.socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }); }
        catch { }
      }
      this.index.changed(sessionId);
    }
  }
  async answerAgentPermission(
    sessionId: string,
    team: TeamAssignment,
    delivery: {
      deliveryId: string; requestId: string; choice: "accept" | "reject"; option: number; notice?: string;
      prompt: import("@infinite/attention").Prompt; evidenceHash: string; targetCwd: string; expiresAt: string; authorityHash: string;
      current: () => boolean;
    },
  ): Promise<import("./types.js").Receipt & { result?: import("@infinite/attention").AnswerResult }> {
    const session = this.meta(sessionId).session;
    assertDelegable(session);
    const stored = session.team;
    const sameAssignment = Boolean(stored && stored.runId === team.runId && stored.memberId === team.memberId &&
      stored.revision === team.revision && stored.role === team.role && stored.taskId === team.taskId);
    if (!sameAssignment || !stored || stored.role === "mission-coordinator" || !/^[a-f0-9-]{36}$/i.test(delivery.deliveryId) || !/^[a-f0-9-]{36}$/i.test(delivery.requestId) ||
        team.role === "permission-coordinator")
      throw new ContentError("This permission delivery does not match the assigned team member", 403);
    const prompt = delivery.prompt;
    const option = delivery.choice === "accept" ? agentAcceptOption(prompt) : oneShotRejectOption(prompt);
    if (!prompt.hash || permissionEvidenceHash(prompt) !== delivery.evidenceHash || option === undefined || option !== delivery.option ||
        !/^[a-f0-9]{64}$/i.test(delivery.authorityHash) || !Number.isFinite(Date.parse(delivery.expiresAt)) || Date.parse(delivery.expiresAt) <= Date.now())
      throw new ContentError("The permission delivery is incomplete, expired, or not a one-shot option");
    let canonicalCwd: string;
    try { canonicalCwd = realpathSync(session.cwd); }
    catch { throw new ContentError("The assigned team working directory is unavailable"); }
    if (delivery.targetCwd !== canonicalCwd)
      throw new ContentError("The permission delivery targets a different working directory", 403);
    const state = await this.state(sessionId);
    if (state.status !== "running" || session.runtime?.nativeUi || state.runtime?.nativeUi)
      throw new ContentError("The assigned team member has no running managed terminal");
    if (state.control) throw new ContentError("A person currently controls this session", 409);

    const actor = { id: `team-permission:${delivery.deliveryId}`, label: "Team permission" };
    let lease: { id: string } | undefined;
    try {
      const acquired = await workerCall<{ id: string }>(this.socketTarget, sessionId, { op: "control", action: "claim", actor });
      lease = acquired;
      const controlled = await this.state(sessionId);
      if (controlled.status !== "running" || controlled.control?.id !== acquired.id || controlled.runtime?.nativeUi || session.runtime?.nativeUi)
        throw new ContentError("The team member or its control lease changed before the answer");
      if (!delivery.current() || Date.parse(delivery.expiresAt) <= Date.now())
        throw new ContentError("The permission delivery was invalidated before the answer");
      try {
        return await workerCall(this.socketTarget, sessionId, {
          op: "team-answer", requestId: delivery.requestId, decisionId: delivery.deliveryId,
          ...(delivery.choice === "accept" ? { choice: "accept" as const } : { choice: "reject" as const, ...(delivery.notice ? { text: delivery.notice } : {}) }),
          targetSessionId: sessionId, assignment: { ...stored, role: stored.role }, targetCwd: canonicalCwd,
          expiresAt: delivery.expiresAt, policyHash: delivery.authorityHash,
          promptId: prompt.id, promptHash: prompt.hash, evidenceHash: delivery.evidenceHash, option: delivery.option,
          actor, leaseId: acquired.id,
        }, 12000);
      } catch (error) {
        if ((error as { code?: unknown }).code) throw error;
        return { requestId: delivery.requestId, state: "uncertain", seq: controlled.seq };
      }
    } finally {
      if (lease) {
        try { await workerCall(this.socketTarget, sessionId, { op: "control", action: "release", actor, leaseId: lease.id }); }
        catch { }
      }
      this.index.changed(sessionId);
    }
  }
  async invalidateSessionPermission(sessionId: string, decisionId: string): Promise<"invalidated" | "uncertain"> {
    try {
      if (this.meta(sessionId).session.team || !/^[A-Za-z0-9._:-]{1,100}$/.test(decisionId)) return "uncertain";
      const result = await workerCall<{ invalidated: boolean }>(this.socketTarget, sessionId, { op: "session-permission-invalidate", decisionId }, 4000);
      this.index.changed(sessionId);
      return result.invalidated === true ? "invalidated" : "uncertain";
    } catch { return "uncertain"; }
  }
  async invalidateTeamPermission(sessionId: string, decisionId: string): Promise<"invalidated" | "uncertain"> {
    if (!this.meta(sessionId).session.team || !/^[a-f0-9-]{36}$/i.test(decisionId)) return "uncertain";
    try {
      const result = await workerCall<{ invalidated: boolean }>(this.socketTarget, sessionId, { op: "team-answer-invalidate", decisionId }, 4000);
      this.index.changed(sessionId);
      return result.invalidated === true ? "invalidated" : "uncertain";
    } catch { return "uncertain"; }
  }
  resume(sessionId: string, requestId: string, startedBy?: "owner"): Promise<Session & WorkerState> {
    if (requestId.toLowerCase() === sessionId.toLowerCase()) throw new ContentError("Resumption needs a new request identity", 400);
    const [first, second] = sessionId.toLowerCase() < requestId.toLowerCase() ? [sessionId, requestId] : [requestId, sessionId];
    return this.serializeSession(first, () => this.serializeSession(second, () =>
      this.resumeOnce(sessionId, requestId, startedBy).finally(() => this.index.changed(sessionId)),
    )).then(outcome => "aliasedTargetId" in outcome ? this.serializeSession(outcome.aliasedTargetId, async () => {
      const target = this.meta(outcome.aliasedTargetId).session;
      if (target.projectId !== outcome.projectId || (target.projectRoot ?? target.cwd) !== outcome.projectPath)
        throw new ContentError("The saved continuation receipt belongs to another project or codebase. Open the original session instead.", 409);
      return { ...target, ...(await this.state(outcome.aliasedTargetId)) };
    }) : outcome);
  }
  private async resumeOnce(sessionId: string, requestId: string, startedBy?: "owner"): Promise<(Session & WorkerState) | { aliasedTargetId: string; projectId: string; projectPath: string }> {
    const session = this.meta(sessionId).session;
    if (!isBuiltInProvider(session.provider)) throw new ContentError("Custom driver sessions cannot be resumed interactively", 409);
    if (session.team && session.runtime?.transport === "sprite") {
      if (!this.spriteWorkers || startedBy !== "owner") throw new ContentError("Only the owner can retry Sprite recovery");
      await this.spriteWorkers.reset(sessionId, requestId);
      return { ...session, ...await this.state(sessionId) };
    }
    const github: SessionGithubOrigin | undefined = startedBy === "owner" ? "owner-started" : undefined;
    if (this.handoffRequest(sessionId)) throw new ContentError("This session yielded to a team; inspect its handoff instead of resuming it");
    const project = this.config.projects.find(project => project.id === session.projectId);
    if (!project || (session.projectRoot ? realpathSync(project.path) !== session.projectRoot : session.cwd !== realpathSync(project.path)))
      throw new ContentError("The recorded conversation belongs to a different codebase binding. Start a new session.", 409);
    if (this.authority) assertResumeEnrollmentValid(this.authority, session);
    const existingReceiptId = this.resumptionReceiptEntry(requestId);
    const receiptFile = join(this.config.stateDir, "resumptions", `${existingReceiptId ?? requestId}.sealed`);
    if (existingReceiptId !== undefined) {
      const receipt = unseal<{ sourceId: string; targetId: string }>(this.key, `resume:${existingReceiptId}`, readFileSync(receiptFile, "utf8"));
      if (receipt.sourceId.toLowerCase() !== sessionId.toLowerCase()) throw new ContentError("Request ID already belongs to a different resumption");
      const projectPath = realpathSync(project.path);
      if (receipt.targetId.toLowerCase() !== sessionId.toLowerCase() && receipt.targetId.toLowerCase() !== requestId.toLowerCase())
        return { aliasedTargetId: receipt.targetId, projectId: session.projectId, projectPath };
      const target = this.meta(receipt.targetId).session;
      if (target.projectId !== session.projectId || (target.projectRoot ?? target.cwd) !== projectPath)
        throw new ContentError("The saved continuation receipt belongs to another project or codebase. Open the original session instead.", 409);
      return { ...target, ...(await this.state(receipt.targetId)) };
    }
    const remember = (result: Session & WorkerState) => {
      writeSealed(receiptFile, this.key, `resume:${requestId}`, { sourceId: sessionId, targetId: result.id });
      return result;
    };
    if (session.team) throw new ContentError("Resume this member from its team so its assignment stays consistent");
    if (isEvalSession(session)) throw new ContentError("Eval sessions cannot be resumed", 409);
    const state = await this.state(sessionId);
    if (session.headless?.channel && deferredCallOpen((after, limit) => this.events(sessionId, after, limit, new Set(["lifecycle"]))))
      throw new ContentError("This session ended while a call waited for the owner's answer. Start a new session instead of resuming it.", 409);
    if (state.status === "running" || state.status === "starting") return remember({ ...session, ...state });
    if (session.runtime?.transport === "headless")
      throw new ContentError("Headless sessions cannot be resumed interactively", 409);
    const native = state.nativeSession ?? (session.provider === "antigravity" ? undefined : session.resumeNativeSession);
    if (state.status !== "exited") throw new ContentError("The previous process has not confirmed exit. Reconnect before resuming.");
    const args = native && nativeResumeArgs(session.provider, native.id);
    if (!native || !args) throw new ContentError("This recording has no supported native conversation to resume");
    if (session.workspace) throw new ContentError("Recover this hybrid workspace with the laptop CLI before starting a new runtime");
    const request: ManagedCreateSession = { requestId, provider: session.provider, projectId: session.projectId,
      title: session.title, prompt: "", nativeArgs: args, resumedFrom: sessionId, resumeNativeSession: native, ...(session.codeMode === true ? { recordedCodeMode: true as const } : {}) };
    if (project) {
      const cwd = relative(realpathSync(project.path), session.cwd);
      if (cwd) request.cwd = cwd;
    }
    return this.serializeConversation(`${session.provider}:${native.id}`, async () => {
      const existingTarget = this.index.lookup(requestId).existing;
      if (existingTarget && existsSync(join(this.config.stateDir, "sessions", existingTarget, "meta.sealed")))
        return remember(await this.createOnce(request, false, github, undefined, session.provenance));
      const ids = readdirSync(join(this.config.stateDir, "sessions")).filter(id => /^[a-f0-9-]{36}$/i.test(id) && id.toLowerCase() !== sessionId.toLowerCase());
      const continuations = await Promise.all(ids.map(async id => {
        let candidate: Session;
        try { candidate = this.meta(id).session; }
        catch { throw new ContentError("A recording cannot be authenticated. Recover it before starting another continuation."); }
        if (candidate.provider !== session.provider) return undefined;
        const current = await this.state(id).catch(() => unavailableState(new Date().toISOString()));
        if (candidate.resumedFrom !== sessionId && candidate.resumeNativeSession?.id !== native.id && current.nativeSession?.id !== native.id) return undefined;
        if (current.status === "exited") return undefined;
        if (candidate.projectId !== session.projectId || (candidate.projectRoot ?? candidate.cwd) !== realpathSync(project.path))
          throw new ContentError("This native conversation has a continuation in another project or codebase. Open its original session instead.", 409);
        if (current.status !== "running" && current.status !== "starting")
          throw new ContentError("Another continuation has not confirmed exit. Reconnect before resuming.");
        return { ...candidate, ...current };
      }));
      const live = continuations.filter((candidate): candidate is Session & WorkerState => candidate !== undefined);
      if (live.length > 1) throw new ContentError("Multiple continuations are active. Open an existing session before resuming.");
      if (live[0]) return remember(live[0]);
      return remember(await this.createOnce(request, false, github, undefined, session.provenance));
    });
  }
  private async createOnce(request: LaunchRequest, workspaceTrusted = false, github?: SessionGithubOrigin, scope?: TeamLaunchScope, parentProvenance?: PersistedProvenanceState) {
    const reservation = { owned: Boolean(request.team) };
    try { return await this.createRecorded(request, reservation, workspaceTrusted, github, scope, parentProvenance); }
    catch (error) {
      if (reservation.owned) try { this.fuse?.release(request.requestId); } catch { }
      throw error;
    }
  }
  private async createRecorded(request: LaunchRequest, reservation: { owned: boolean }, workspaceTrusted: boolean, github?: SessionGithubOrigin, scope?: TeamLaunchScope, parentProvenance?: PersistedProvenanceState) {
    const sprite = scope?.sprite, plan = scope?.spritePlan;
    const resolvedIdentity = resolveLaunchExecutionIdentity(request);
    if (!resolvedIdentity.ok) throw new ContentError(resolvedIdentity.message, 400);
    const executionIdentity = resolvedIdentity.identity;
    const { provider } = request;
    const builtIn = isBuiltInProvider(provider);
    let resolved: DirectLaunchResolution | undefined;
    let customModel: string | undefined;
    if (!builtIn) {
      if (request.team || request.localUi || request.workspace || request.nativeArgs !== undefined || request.resumedFrom !== undefined ||
          request.continuation !== undefined || executionIdentity !== "production")
        throw new ContentError("Custom drivers require a new direct production session", 400);
      const driver = this.providers.get(provider);
      if (!driver || driver.builtIn) throw new ContentError("Provider is not configured on this host", 400);
      assertRunnerDeployment({ ...this.config, agents: { ...this.config.agents, [provider]: driver.config } });
      resolved = this.providers.launchProfile(provider, this.config);
      if (!resolved) throw new ContentError("This driver execution class cannot be launched directly on the host", 400);
      customModel = driver.config.model;
    }
    const effectiveTransport = request.transport ?? resolved?.defaultTransport ?? "pty";
    if (resolved && !resolved.allowedTransports.includes(effectiveTransport)) throw new ContentError("This driver requires headless transport", 400);
    if (request.protocol !== undefined && effectiveTransport !== "headless")
      throw new ContentError("Headless protocol requires headless transport", 400);
    if (effectiveTransport === "headless" && (request.localUi || request.workspace || request.resumedFrom !== undefined || sprite))
      throw new ContentError("Headless transport requires a new direct host process", 400);
    const requiresFuse = Boolean(request.team) || effectiveTransport === "headless" || !builtIn;
    if (builtIn && !request.resumedFrom && request.nativeArgs) assertFreshNativeContext(provider, request.nativeArgs);
    if (request.workspace && (request.provider !== "codex" || !request.localUi))
      throw new Error("Laptop execution requires the Codex native interface");
    let nativeOpenCode: ReturnType<typeof validateNativeOpenCodeArgs> | undefined;
    if (request.localUi) {
      if (!["codex", "opencode"].includes(request.provider)) throw new Error("Local native UI is available for Codex and OpenCode");
      if (request.provider === "codex") validateNativeCodexArgs(request.nativeArgs ?? [], request.nativeArgs === undefined ? request.prompt : "", Boolean(request.workspace));
      else nativeOpenCode = validateNativeOpenCodeArgs(request.nativeArgs ?? [], request.nativeArgs === undefined ? request.prompt : "");
    }
    const id = request.requestId;
    const fingerprint = sessionRequestFingerprint(request, id);
    const dir = join(this.config.stateDir, "sessions", id);
    const { existing: existingId, deleted: deletedId } = this.index.lookup(id);
    if (deletedId !== undefined) {
      const deleted = unseal<DeletedSessionReceipt>(this.key, `deleted:${deletedId}`, readFileSync(this.deletedReceiptPath(deletedId), "utf8"));
      if (deleted.id !== deletedId) throw new Error("Invalid deleted session receipt");
      if (deleted.fingerprint !== sessionRequestFingerprint(request, deletedId)) throw new Error("Request ID already belongs to a different session");
      throw new ContentError("This session was deleted and cannot be started again", 410);
    }
    if (existingId !== undefined && existsSync(join(this.config.stateDir, "sessions", existingId, "meta.sealed"))) {
      const stored = this.meta(existingId);
      const savedSprite = stored.session.runtime?.transport === "sprite" ? stored.session.runtime.sprite.name : undefined;
      if (savedSprite !== sprite?.name || stored.fingerprint !== sessionRequestFingerprint(request, existingId) || sessionExecutionIdentity(stored.session) !== executionIdentity)
        throw new Error("Request ID already belongs to a different session");
      return { ...stored.session, ...(await this.state(existingId)) };
    }
    const project = this.config.projects.find(p => p.id === request.projectId);
    if (!project) throw new Error("Unknown project");
    if (request.provider === "demo" && !this.config.enableDemo) throw new Error("Demo is disabled");
    const assertHostLoad = () => { const hold = (request.team || request.swarmCwd) && !sprite ? this.hostLoad.held() : undefined; if (hold) throw new LaunchHeldError(hold); };
    assertHostLoad();
    if (sprite && !this.pendingCreates.has(id.toLowerCase())) throw new Error("The Sprite session has no reserved slot");
    if (!sprite) await this.reserveCreateSlot(id, request.team?.role === "permission-coordinator");
    let openCodeMemberEnv: OpenCodeMemberBootstrap["openCodeMemberEnv"];
    try {
      assertHostLoad();
      if (requiresFuse && this.fuse) {
        const spanning = scope?.haltScope?.length ? this.fuse.held?.(scope.haltScope) : undefined;
        const admission = spanning ? { ok: false as const, launchId: id, halted: spanning }
          : this.fuse.admit(request.team
            ? workLaunch({ launchId: id, projectId: request.projectId, provider: request.provider, team: request.team, profile: request.teamModelProfile, purpose: request.purpose })
            : { launchId: id, projectId: request.projectId, purpose: "work", role: "implementer", profileId: request.provider });
        if (!admission.ok && "halted" in admission) {
          this.fuse.refund?.(id);
          throw new TeamError(409, "halted", haltReason(admission.halted));
        }
        if (!admission.ok) throw new TeamError(409, "fuse-open", fuseReason("open" in admission ? admission.open : "write-failed"));
        if (!request.team && admission.repeat) throw new TeamError(409, "request-conflict", "This request ID already belongs to another launch.");
        reservation.owned = true;
        if (sprite && !admission.repeat) try { this.fuse.started(id); } catch {}
      }
      if (!request.team && [...this.handoffProjects.values()].some(path => handoffPathsOverlap(path, realpathSync(project.path)))) throw new ContentError("This project is capturing an accepted team handoff");
      if (sprite && (!request.team || !plan || !this.sprites || plan.provider !== request.provider || executionIdentity !== "production"))
        throw new Error("Missing Sprite team launch");
      const configuredProfile = resolved?.profile ?? plan?.profile ?? sessionAgentProfile(this.config, provider, executionIdentity);
      if (!configuredProfile) throw new Error("Provider is not configured on this host");
      if (request.provider === "antigravity") assertFreshAntigravityProfile(configuredProfile);
      const openCodeLaunch = provider === "opencode" ? reviewerCommand("opencode", configuredProfile) : undefined;
      const openCode = request.provider === "opencode" && (request.localUi || request.team || request.teamModelProfile) ? await readOpenCodeVersion(openCodeLaunch) : undefined;
      if (request.localUi && openCode?.major === 2) throw new ContentError("Local native OpenCode sessions need OpenCode 1; the installed OpenCode is version 2. Use terminal mode or a team member.");
      const cwd = request.swarmCwd ?? request.teamCwd ?? projectCwd(project.path, request.cwd);
      let profile = plan?.profile ?? teamModelLaunch(configuredProfile, request.teamModelProfile, openCode?.major);
      const scout = request.team?.role === "scout";
      const recorded = request.recordedCodeMode ?? (request.resumedFrom === undefined ? undefined : false);
      const scoutCodeMode = builtIn && scout ? (plan?.codeMode ?? scoutCodeModeEnabled(this.config.codeMode?.claude, provider, recorded, executionIdentity)) : false;
      if (builtIn && request.team?.role === "permission-coordinator") profile = permissionCoordinatorLaunch(provider, profile);
      if (builtIn && request.team?.role === "mission-coordinator") profile = missionCoordinatorLaunch(parseMissionCoordinatorProvider(provider), profile, scope?.missionReadPaths, request.teamCwd);
      if (builtIn && !plan && scout) profile = scoutLaunch(provider, profile, { entryTools: request.team?.entryTools, codeMode: scoutCodeMode });
      if (request.continuation) profile = withNativeContinuation(profile, request.continuation);
      let preparedProvenance: PreparedSessionProvenance | undefined;
      let context;
      if (plan?.context) {
        context = plan.context;
        if (this.authority && executionIdentity === "production") {
          preparedProvenance = prepareProvenanceFromPlan(this.authority, {
            projectId: request.projectId,
            automatic: Boolean(request.team),
            kind: request.team ? "team-member-launch" : "session-launch",
            authorityStamp: plan.authorityStamp,
            provenance: plan.provenance,
          });
        }
      } else if (scope?.preparedProvenance && this.authority && executionIdentity === "production") {
        preparedProvenance = scope.preparedProvenance;
        context = withoutSharedContext(this.projectContexts.snapshot(request.projectId), executionIdentity);
      } else if (this.authority && executionIdentity === "production") {
        const built = prepareSessionProvenance({
          authority: this.authority,
          projectContexts: this.projectContexts,
          projectId: request.projectId,
          automatic: Boolean(request.team),
          kind: request.resumedFrom ? "session-continuation" : request.team ? "team-member-launch" : "session-launch",
          parentProvenance,
          isContinuation: Boolean(request.resumedFrom),
        });
        context = built.context;
        preparedProvenance = built.prepared;
      } else {
        context = withoutSharedContext(this.projectContexts.snapshot(request.projectId), executionIdentity);
      }
      const session: Session = {
        id,
        ...(request.team ? { team: request.team } : {}), ...(request.swarm ? { swarm: request.swarm } : {}),
        ...(request.teamModelProfile ? { teamModelProfile: request.teamModelProfile } : {}),
        ...(request.purpose !== undefined ? { purpose: request.purpose } : {}),
        executionIdentity,
        ...(request.configId !== undefined ? { configId: request.configId } : {}),
        ...(request.team && workspaceTrusted ? { workspaceTrusted: true as const } : {}),
        backend: "infinite",
        machineId: this.config.machine?.id,
        executionLocation: request.workspace ? "laptop" : "cloud",
        ...(request.resumedFrom ? { resumedFrom: request.resumedFrom, resumeNativeSession: request.resumeNativeSession } : {}),
        provider,
        model: !builtIn ? customModel : nativeOpenCode ? nativeOpenCode.model : launchModel({ provider, nativeArgs: request.nativeArgs }, profile),
        title: request.title,
        ...(request.generatedTitle ? { generatedTitle: true as const } : {}),
        projectId: request.projectId,
        cwd,
        createdAt: new Date().toISOString(),
        status: "starting",
        projectRoot: context.root,
        contextSources: context.sources,
        contextLinksVersion: context.linksVersion,
        contextVersion: context.version,
        context: context.text,
        initialPrompt: request.prompt,
        runtime: sprite ? { id: randomUUID(), location: "cloud", transport: "sprite", sprite: { name: sprite.name, cwd: sprite.cwd, scratch: sprite.scratch } }
          : effectiveTransport === "headless" ? { id: randomUUID(), location: this.config.environment, transport: "headless", protocol: request.protocol ?? "jsonl" }
          : { id: randomUUID(), location: this.config.environment, transport: "pty", ...(request.localUi ? { nativeUi: request.provider as "codex" | "opencode" } : {}) },
        ...(request.nativeArgs !== undefined ? { nativeArgs: request.nativeArgs } : {}),
        ...(request.workspace ? { workspace: { cwd: request.workspace.cwd, roots: request.workspace.roots } } : {}),
        ...(preparedProvenance ? { authorityStamp: preparedProvenance.authorityStamp, provenance: preparedProvenance.persisted } : {}),
      };
      if (!request.team && !request.swarm) {
        const userRequest = request.nativeArgs === undefined ? request.prompt : handoffNativePrompt(request.provider, request.nativeArgs);
        let reason = "This project has not enabled automatic team handoff.";
        if (project.team?.handoff === "auto") {
          reason = "Handoff requires a new Claude or Codex PTY session at the project root, a supported prompt up to 12000 characters, and only supported model flags.";
          if (session.runtime?.transport === "pty" && !request.localUi && !request.workspace && !request.resumedFrom && ["claude", "codex"].includes(request.provider) && userRequest !== undefined && userRequest.length <= 12000 && session.cwd === realpathSync(project.path)) {
            reason = "Handoff requires configured checks or authorization to establish them, and a reviewed model lineup.";
            if (this.config.teams?.lineup && (project.team.checks.length || project.team.establishChecks)) {
              if (missingTeamExecutionIdentity(this.config, [request.provider, ...lineupProfiles(this.config.teams.lineup).map(item => item.provider)])) reason = "Configure a team command prefix using the provider's execution identity before enabling handoff.";
              else session.handoff = { policy: structuredClone({ sourceSessionId: id, projectId: project.id, path: session.cwd, userRequest, lineup: this.config.teams.lineup, project: project.team, linear: project.linear, commandPrefix: this.config.teams.commandPrefix, workspaceDir: this.config.teams.workspaceDir, maxMinutes: project.team.handoffMinutes ?? 60, maxMembers: 16, parallelism: 2, ...(project.team.handoffExtendMinutes ? { extendMinutes: project.team.handoffExtendMinutes } : {}), ...(project.team.handoffMaxTotalMinutes ? { maxTotalMinutes: project.team.handoffMaxTotalMinutes } : {}) }) };
            }
          }
        }
        session.handoff ??= { reason };
      }
      const launchProfile = request.nativeArgs === undefined || request.localUi ? profile : { ...profile, args: [...profile.args, ...request.nativeArgs] };
      const headless = !builtIn ? undefined : plan ? plan.headless : this.headlessChannel?.admit({ provider, profile: launchProfile, session, hooks: request.nativeArgs === undefined && !request.localUi });
      if (headless) session.headless = headless.record;
      const coordinator = request.team?.role === "permission-coordinator" || request.team?.role === "mission-coordinator";
      const facts = { headless: headlessLaunch(request.provider, launchProfile, Boolean(request.team)).headless, served: session.headless?.channel === true, excluded: coordinator };
      session.codeMode = builtIn && (scout ? scoutCodeMode : (plan?.codeMode ?? codeModeEnabled(this.config.codeMode?.claude, provider, facts, recorded, executionIdentity)));
      if (request.recordedCodeMode && !session.codeMode)
        throw new ContentError("The host asked for Code Mode when this conversation started. Claude Code resumes a Code Mode conversation only with Code Mode on, and a headless resume on this host cannot ask for it. Start a new session instead of resuming it.", 409);
      const prompt = request.nativeArgs !== undefined ? "" : plan?.prompt ?? composeLaunchPrompt(context, request.prompt, request.provider, Boolean(request.team), session.codeMode);
      if (preparedProvenance) bindLaunchDigest(preparedProvenance, { projectId: request.projectId, contextText: context.text, prompt, sources: context.sources });
      const remote = sprite ? await this.sprites!.workerBootstrap(sprite, request.team) : undefined;
      if (request.team?.role === "mission-coordinator" && request.provider === "antigravity") prepareAntigravityMissionMcp(session.cwd, scope?.missionReadPaths);
      if (openCode?.major === 2 && openCodeLaunch)
        openCodeMemberEnv = await prepareOpenCodeMemberIsolation(openCodeLaunch, cwd, dir);
      if (remote || !request.team) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const githubScope = remote ? undefined : sessionGithubScopeFor({ team: Boolean(request.team), origin: github, repository: projectGithubRepository(project), executionIdentity });
      const githubGrant = remote ? undefined : sessionGithubGrant(this.config, githubScope, { sessionId: id, projectId: request.projectId }), codexTraceRoot = remote || !builtIn ? undefined : prepareMemberTrace(this.config, id, provider, request.team, launchProfile);
      const input = {
        session, executionIdentity, profile: launchProfile, sprite: remote, openCodeMemberEnv, prompt,
        ...(scope?.teamContextPath ? { teamContextPath: scope.teamContextPath } : {}),
        hooks: plan?.hooks ?? (!builtIn || request.nativeArgs !== undefined ? { claude: false, codex: false } : this.config.attention?.hooks ?? DEFAULT_HOOKS),
        ...(request.workspace ? { executorTokenHash: createHash("sha256").update(request.workspace.token).digest("hex") } : {}),
        ...(headless?.bootstrap ? { permissionChannel: { socket: this.headlessChannel?.primarySocketPath?.() ?? headless.bootstrap.socket } } : {}),
        ...(githubGrant ? { github: githubGrant } : {}), ...(codexTraceRoot ? { codexTraceRoot } : {}),
      };
      const start = async () => {
        const permit = this.authority && preparedProvenance ? await acquireAndVerifyLaunchSink(this.authority, preparedProvenance) : undefined;
        try {
          persistLaunchSessionProvenance(this.authority, id, request.team, session.provenance);
          const publish = () => {
            const receipts = sessionCreateReceipts(id, fingerprint, session.createdAt);
            this.index.changed(id, "created");
            writeSealed(join(dir, "meta.sealed"), this.key, `${id}:meta`, { session, fingerprint, ...(receipts ? { receipts } : {}) });
            this.changeBus?.publish({ kind: "session", sessionId: id, projectId: session.projectId });
            this.changeBus?.publish({ kind: "sessions" });
          };
          if (requiresFuse && !sprite) {
            await this.startWorker(input, publish);
            try { this.fuse?.started(id); } catch {}
          } else { publish(); await this.startWorker(input); }
        } finally { permit?.release(); }
      };
      if (remote) await new SpriteWorkerStarts(dir, this.key, id).launch(input, start);
      else await start();
      openCodeMemberEnv = undefined;
      for (let attempt = 0; attempt < 84; attempt++) {
        const state = await this.state(id);
        if (state.status !== "unavailable" && (request.workspace || state.status !== "starting")) return { ...session, ...state };
        await new Promise((resolve) => setTimeout(resolve, attempt < 2 ? 10 : attempt < 5 ? 25 : 50));
      }
      return { ...session, ...(await this.state(id)) };
    } finally {
      this.index.changed(id);
      if (!sprite) this.pendingCreates.delete(id.toLowerCase());
      removeOpenCodeMemberConfig(openCodeMemberEnv);
      if (openCodeMemberEnv && request.team && !sprite && !existingId) {
        try { rmdirSync(dir); this.index.changed(id, "removed"); } catch {}
      }
    }
  }
  private async startWorker({ hooks, ...input }: Omit<OpenCodeMemberBootstrap, "stateDir" | "runDir" | "socketDir" | "key" | "codeMode" | "attention"> & { hooks: OpenCodeMemberBootstrap["attention"]["hooks"] },
    beforeBootstrap?: () => void) {
    this.index.changed(input.session.id);
    const { stateDir, runDir, attention } = this.config;
    const bootstrap: OpenCodeMemberBootstrap = {
      ...input, stateDir, runDir, ...(this.socketDir !== runDir ? { socketDir: this.socketDir } : {}),
      key: this.key.toString("base64"), codeMode: input.session.codeMode === true,
      attention: { hooks, idleAfterMs: attention?.idleAfterMs ?? 20000, limitConfirmMs: attention?.limitConfirmMs ?? 30000 },
    };
    const builtWorker = import.meta.url.endsWith(".ts") && process.env.INFINITE_PRECOMPILED_HOST === "1" ? fileURLToPath(new URL("../dist/worker.js", import.meta.url)) : undefined;
    const worker = builtWorker && existsSync(builtWorker) ? builtWorker : fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url));
    const args = worker.endsWith(".ts") ? ["--import", "tsx", worker] : [worker];
    const child = spawn(process.execPath, args, {
      detached: true, stdio: ["pipe", "ignore", "ignore"], ...(input.sprite ? { env: {} } : {}),
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    });
    child.on("error", () => {});
    if (!child.pid) throw new Error(input.sprite ? "The Sprite worker did not start" : "The worker did not start");
    child.stdin.on("error", () => {});
    child.unref();
    if (input.openCodeMemberEnv) child.once("close", removeOpenCodeMemberConfig.bind(null, input.openCodeMemberEnv));
    try {
      if (input.sprite) {
        const id = input.session.id;
        await new SpriteWorkerStarts(join(stateDir, "sessions", id), this.key, id).starting(child.pid, bootstrap);
      }
      const body = JSON.stringify(bootstrap);
      beforeBootstrap?.();
      child.stdin.end(body);
    } catch (error) { child.stdin.destroy(); throw error; }
  }
  handoffRequest(id: string) {
    let cursor = 0;
    for (;;) {
      const page = this.events(id, cursor, 1, new Set(["team-handoff"]));
      if (page.events[0]) return page.events[0];
      if (!page.more) return undefined;
      cursor = page.cursor;
    }
  }
  events(id: string, after: number, limit: number, types?: Set<string>) {
    this.meta(id);
    return readIndexedEvents(join(this.config.stateDir, "sessions", id), this.key, id, after, limit, types);
  }
  verifyJournal(id: string) {
    this.meta(id);
    verifyJournalContinuity(join(this.config.stateDir, "sessions", id, "events"));
  }
  findOperationTarget(opId: string): { readonly kind: "session"; readonly id: string } | undefined {
    return findSessionOperationTarget(this.config.stateDir, opId, id => this.meta(id), id => this.deletedReceipt(id));
  }
}
