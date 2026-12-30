import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import express from "express";
import { AuthorityCoordinator } from "../packages/host/src/authority/coordinator.js";
import { EffectGate, type DrainOptions, type FenceDrainResult } from "../packages/host/src/authority/effect-gate.js";
import type { AuthorityLedger } from "../packages/host/src/authority/ledger.js";
import { registerAuthorityRoutes } from "../packages/host/src/authority/routes.js";
import {
  compareBeforeSink as realCompareBeforeSink,
  type ProvenanceAuthorityView,
  type ProvenanceFlowState,
  type ProvenanceSnapshot,
  type SinkCheckResult,
  type SinkDestination,
} from "../packages/host/src/authority/provenance.js";
import { AuthorityReconciler, type ManagedAuthorityHandle, type ReconcileReport, type ReconcileTrigger } from "../packages/host/src/authority/reconciler.js";
import { createAuthorityRuntime, type AuthorityRuntime } from "../packages/host/src/authority/runtime.js";
import {
  type AuthorityAuditEntry,
  type AuthorityChangeHint,
  type AuthorityHintBus,
  type AuthorityStamp,
  type ConformanceTracer,
  type ScopeKey,
  type StampCheckResult,
  type VerifyStampOptions,
  scopeKeyString,
} from "../packages/host/src/authority/types.js";
import { missionDecisionQueueCandidates } from "../packages/host/src/decision-queue.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import { IntakeService } from "../packages/host/src/intake.js";
import { IntakeSlackSurface } from "../packages/host/src/intake-slack.js";
import { IntakeStore } from "../packages/host/src/intake-store.js";
import { McpRequestService } from "../packages/host/src/mcp-requests.js";
import { MirroredProjects } from "../packages/host/src/mirrored-projects.js";
import { MissionService } from "../packages/host/src/missions.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { InteractivePermissionDelivery } from "../packages/host/src/permission-delivery.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { ProjectContexts } from "../packages/host/src/project-context.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import { RepoEnrollmentService } from "../packages/host/src/repo-enrollment.js";
import type { Config, Role } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { ALL_MUTANTS, activeMutant, type MutantId } from "./authority-fence-sim-mutant-hook.js";

export { ALL_MUTANTS, activeMutant, type MutantId };

export interface Rng {
  next(): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(min: number, max: number) {
      return min + Math.floor(next() * (max - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)]!;
    },
    chance(probability: number) {
      return next() < probability;
    },
  };
}

interface ScheduledTask {
  at: number;
  fn: () => void;
  cancelled: boolean;
}

export class VirtualClock {
  private currentMs: number;
  private readonly tasks: ScheduledTask[] = [];

  constructor(initialIso = "2026-12-29T12:00:00.000Z") {
    this.currentMs = Date.parse(initialIso);
  }

  now = (): number => this.currentMs;

  advance(deltaMs: number): void {
    this.currentMs += deltaMs;
    this.flushDue();
  }

  jump(deltaMs: number): void {
    this.currentMs += deltaMs;
  }

  scheduleTimeout = (fn: () => void, ms: number): (() => void) => {
    const task: ScheduledTask = { at: this.currentMs + ms, fn, cancelled: false };
    this.tasks.push(task);
    return () => { task.cancelled = true; };
  };

  flushDue(): void {
    for (;;) {
      this.tasks.sort((left, right) => left.at - right.at);
      const next = this.tasks.find(item => !item.cancelled && item.at <= this.currentMs);
      if (!next) return;
      next.cancelled = true;
      next.fn();
    }
  }
}

export class DropHintBus implements AuthorityHintBus {
  private readonly listeners = new Set<(hint: AuthorityChangeHint) => void>();
  dropped = 0;
  delivered = 0;
  dropAll: boolean;

  constructor(dropAll = true) {
    this.dropAll = dropAll;
  }

  publish(_event: "authority.changed", hint: AuthorityChangeHint): void {
    if (this.dropAll) {
      this.dropped += 1;
      return;
    }
    this.delivered += 1;
    for (const listener of [...this.listeners]) listener(hint);
  }

  subscribe(_event: "authority.changed", listener: (hint: AuthorityChangeHint) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}

export class RecordingTracer implements ConformanceTracer {
  readonly enabled = true;
  readonly events: Array<{ machine: string; entity: string; kind: string; payload: Record<string, unknown> }> = [];

  record(machine: string, entity: string, kind: string, payload: Record<string, unknown>): void {
    this.events.push({ machine, entity, kind, payload });
  }
}

export function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), `sim repo ${dir}\n`);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Sim",
    GIT_AUTHOR_EMAIL: "sim@example.invalid",
    GIT_COMMITTER_NAME: "Sim",
    GIT_COMMITTER_EMAIL: "sim@example.invalid",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env }).trim();
}

export function createSimConfig(root: string): {
  config: Config;
  key: Buffer;
  projectDirs: Record<"alpha" | "beta" | "gamma", string>;
  rootCommits: Record<"alpha" | "beta" | "gamma", string>;
  tokenFile: string;
} {
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const homeDir = join(root, "home");
  const workspaceDir = join(root, "team-workspaces");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const alphaDir = join(homeDir, "Projects", "alpha");
  const betaDir = join(homeDir, "Projects", "beta");
  const gammaDir = join(homeDir, "Projects", "gamma");
  const alphaHead = initGitRepo(alphaDir);
  const betaHead = initGitRepo(betaDir);
  const gammaHead = initGitRepo(gammaDir);
  const projectDirs = {
    alpha: realpathSync(alphaDir),
    beta: realpathSync(betaDir),
    gamma: realpathSync(gammaDir),
  };

  const tokenFile = join(root, "slack-token.txt");
  writeFileSync(tokenFile, "xoxb-sim-token\n", { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const key = randomBytes(32);
  const keyFile = join(root, "vault.key");
  writeFileSync(keyFile, key.toString("base64"), { mode: 0o600 });
  const hashOf = (raw: string) => createHash("sha256").update(raw).digest("hex");

  const config: Config = {
    port: 0,
    origin: "http://127.0.0.1:8787",
    stateDir,
    runDir,
    keyFile,
    environment: "cloud",
    enableDemo: true,
    maxSessions: 8,
    sync: { homeDir: realpathSync(homeDir) },
    teams: { workspaceDir: realpathSync(workspaceDir) },
    tokens: [
      { id: "owner", label: "Owner", role: "owner", hash: hashOf("owner-sim-token-000000000000000000000001") },
      { id: "viewer", label: "Viewer", role: "viewer", hash: hashOf("viewer-sim-token-00000000000000000000002") },
    ],
    projects: [
      { id: "alpha", name: "Alpha", path: projectDirs.alpha },
      { id: "beta", name: "Beta", path: projectDirs.beta },
      { id: "gamma", name: "Gamma", path: projectDirs.gamma },
    ],
    agents: {},
    linear: { apiKeyFile: tokenFile },
    intake: {
      linear: {
        teamIds: ["11111111-1111-4111-8111-111111111111"],
        creatorId: "22222222-2222-4222-8222-222222222222",
        label: "infinite",
        commentsMirrorToSlack: false,
        admitIssues: true,
      },
      slack: {
        appTokenFile: tokenFile,
        botTokenFile: tokenFile,
        teamId: "TSIM001",
        ownerUserId: "USIMOWNER",
        bindByMention: false,
        directRequests: true,
        answerQuestions: false,
        classify: false,
        organizationScope: {
          channelIds: ["CSIM001"],
          workspaces: [
            { projectId: "alpha", path: projectDirs.alpha, repository: null, rootCommit: alphaHead },
            { projectId: "beta", path: projectDirs.beta, repository: null, rootCommit: betaHead },
          ],
        },
      },
      mission: {
        groupId: "alpha",
        maxSubtasks: 4,
        maxMinutes: 60,
      },
      maxActive: 3,
      requireSlackThread: false,
    },
    mcp: {
      connectors: [
        { id: "conn-1", name: "Connector One", tokenHash: hashOf("conn-token-00000000000000000000000000001"), projectIds: ["alpha", "beta"] },
      ],
    },
  };

  return {
    config,
    key,
    projectDirs,
    rootCommits: { alpha: alphaHead, beta: betaHead, gamma: gammaHead },
    tokenFile,
  };
}

export interface SimHost {
  config: Config;
  key: Buffer;
  clock: VirtualClock;
  evidence: EvidenceStore;
  ledger: AuthorityLedger;
  effectGate: EffectGate;
  hintBus: DropHintBus;
  tracer: RecordingTracer;
  auditEntries: AuthorityAuditEntry[];
  halt: HaltService;
  groups: ProjectGroupService;
  delegation: PermissionDelegationService;
  enrollment: RepoEnrollmentService;
  mirrored: MirroredProjects;
  projectContexts: ProjectContexts;
  intakeStore: IntakeStore;
  runtime: AuthorityRuntime;
  coordinator: AuthorityCoordinator;
  reconciler: AuthorityReconciler;
  workspaceBindingsThrow: boolean;
  workspacesAllowedFlag: boolean;
  verifyStamp(stamp: AuthorityStamp, options?: VerifyStampOptions): StampCheckResult;
  compareSink(
    flow: ProvenanceFlowState,
    snap: ProvenanceSnapshot,
    destination: SinkDestination,
  ): SinkCheckResult;
  coverageHash(projectId: string): string;
  retireEnrollment(projectId: string, path: string): void;
  setLinksMutantAware(sourceId: string, expectedVersion: number, links: Array<{ projectId: string; relationship: string }>): void;
  fenceAfterCommit(scopes: readonly ScopeKey[], options?: DrainOptions): Promise<FenceDrainResult>;
  acquireEffect(stamp: AuthorityStamp, options?: VerifyStampOptions & { deadlineMs?: number; effectId?: string }): ReturnType<EffectGate["acquireEffect"]>;
  reconcileNow(trigger?: ReconcileTrigger): ReconcileReport;
  reconcileStartup(): ReturnType<AuthorityCoordinator["reconcileStartup"]>;
  restart(): SimHost;
  close(): void;
}

export function openSimHost(options: {
  config: Config;
  key: Buffer;
  clock: VirtualClock;
  mutant?: MutantId;
  dropHints?: boolean;
}): SimHost {
  const { config, key, clock, mutant } = options;
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
  const tracer = new RecordingTracer();
  const hintBus = new DropHintBus(options.dropHints ?? false);
  const effectGate = new EffectGate({ clock: clock.now, tracer, scheduleTimeout: clock.scheduleTimeout });
  const auditEntries: AuthorityAuditEntry[] = [];

  let workspaceBindingsThrow = false;
  let workspacesAllowedFlag = true;
  const workspaceBindings = () => {
    if (workspaceBindingsThrow) throw new Error("EIO: workspace bindings unreadable");
    const map = new Map<string, { companyId: string; repositoryId: string }>();
    for (const pin of config.intake?.slack?.organizationScope.workspaces ?? []) {
      map.set(pin.projectId, {
        companyId: "sim-company",
        repositoryId: `root:${pin.rootCommit ?? pin.projectId}`,
      });
    }
    return map;
  };
  const audienceGuard = {
    workspacesAllowed: () => {
      if (workspaceBindingsThrow) throw new Error("EIO: workspace bindings unreadable");
      return workspacesAllowedFlag;
    },
    workspaceBindings,
  };

  const halt = new HaltService({ config, key, now: clock.now, effectGate });
  const groups = new ProjectGroupService(config, key);
  const mirrored = new MirroredProjects(config, key);
  const enrollment = new RepoEnrollmentService(config, key, { effectGate });
  const delegation = new PermissionDelegationService(config, key, groups, { now: clock.now });
  const projectContexts = new ProjectContexts(config, key, workspaceBindings);
  const intakeStore = new IntakeStore(config, key);

  const runtime = createAuthorityRuntime({
    config,
    key,
    evidence,
    halt,
    enrollment,
    mirroredProjects: mirrored,
    delegation,
    projectContexts,
    groups,
    audienceGuard,
    intakeStore,
    effectGate,
    hintBus,
    tracer,
    audit: (_tx, entry) => { auditEntries.push(entry); },
    now: clock.now,
    skipInitialReconcile: true,
  });
  const ledger = runtime.ledger;
  if (!ledger) throw new Error("AuthorityLedger failed to open");
  const { coordinator, reconciler } = runtime;

  const positiveCache = new Map<string, StampCheckResult>();
  if (mutant === "INV-6") {
    hintBus.subscribe("authority.changed", () => {
      positiveCache.clear();
    });
  }

  const trackedHandles = new Map<string, ManagedAuthorityHandle>();
  const origRegisterHandle = reconciler.registerHandle.bind(reconciler);
  reconciler.registerHandle = (handle: ManagedAuthorityHandle) => {
    trackedHandles.set(handle.id, handle);
    const off = origRegisterHandle(handle);
    return () => {
      trackedHandles.delete(handle.id);
      off();
    };
  };

  const origVerifyStamp = coordinator.verifyStamp.bind(coordinator);
  const verifyStamp = (stamp: AuthorityStamp, opts?: VerifyStampOptions): StampCheckResult => {
    if (mutant === "INV-6") {
      const cacheKey = `${stamp.stampDigest}:${opts?.allowHalted === true}`;
      const cached = positiveCache.get(cacheKey);
      if (cached) return cached;
      const fresh = origVerifyStamp(stamp, opts);
      if (fresh.ok) positiveCache.set(cacheKey, fresh);
      return fresh;
    }
    if (mutant === "INV-1") {
      const real = origVerifyStamp(stamp, opts);
      if (real.ok || real.code !== "authority-retired") return real;
      for (const ref of stamp.scopes) {
        const live = coordinator.resolveScope({ kind: ref.kind, scopeId: ref.scopeId });
        if (!live.ok || !live.record.active || live.record.generation < 1) return real;
        if (live.record.bindingDigest !== ref.bindingDigest) return real;
      }
      return { ok: true, verifiedAt: coordinator.nowIso() };
    }
    return origVerifyStamp(stamp, opts);
  };
  if (mutant === "INV-1" || mutant === "INV-6") {
    coordinator.verifyStamp = verifyStamp;
  }

  const mutantAuthorityView: ProvenanceAuthorityView = {
    captureStamp: (scopes, opts) => coordinator.captureStamp(scopes, opts),
    verifyStamp: (stamp, opts) => verifyStamp(stamp, opts),
    resolveScope: scope => coordinator.resolveScope(scope),
    slackAllowedProjectIds: () => coordinator.slackAllowedProjectIds(),
    connectorProjectIds: id => coordinator.connectorProjectIds(id),
    nowIso: () => coordinator.nowIso(),
  };

  const host: SimHost = {
    config,
    key,
    clock,
    evidence,
    ledger,
    effectGate,
    hintBus,
    tracer,
    auditEntries,
    halt,
    groups,
    delegation,
    enrollment,
    mirrored,
    projectContexts,
    intakeStore,
    runtime,
    coordinator,
    reconciler,
    get workspaceBindingsThrow() { return workspaceBindingsThrow; },
    set workspaceBindingsThrow(value: boolean) { workspaceBindingsThrow = value; },
    get workspacesAllowedFlag() { return workspacesAllowedFlag; },
    set workspacesAllowedFlag(value: boolean) { workspacesAllowedFlag = value; },
    verifyStamp,
    compareSink(flow, snap, destination) {
      return realCompareBeforeSink(flow, snap, destination, mutantAuthorityView, tracer);
    },
    coverageHash(projectId: string) {
      const cov = delegation.coverage(projectId);
      if (!cov.covered) throw new Error(`Project ${projectId} not covered`);
      return cov.authorityHash;
    },
    retireEnrollment(projectId: string, path: string) {
      enrollment.beginRetire(projectId, path);
      mirrored.ensureForgotten(projectId);
      enrollment.completeRetire(projectId);
      if (mutant === "INV-3") {
        const file = join(config.stateDir, "repo-enrollments.sealed");
        const stored = unseal<{
          version: 2;
          projects: Record<string, unknown>;
          requests: Record<string, unknown>;
          generations: Record<string, unknown>;
        }>(key, "repo-enrollments", readFileSync(file, "utf8"));
        delete stored.generations[projectId];
        writeSealed(file, key, "repo-enrollments", stored);
        evidence.write(tx => {
          const hmac = tx.index("authority-scope", `enrollment:${projectId}`);
          tx.run("DELETE FROM authority_scopes WHERE scope_key_hmac=?", hmac);
        });
      }
    },
    setLinksMutantAware(sourceId, expectedVersion, links) {
      projectContexts.setLinks(sourceId, { expectedVersion, links });
      if (mutant === "INV-3") {
        const file = join(config.stateDir, "context-links", `${sourceId}.sealed`);
        const stored = unseal<Record<string, unknown>>(key, `context-links:${sourceId}`, readFileSync(file, "utf8"));
        delete stored.retiredLinks;
        writeSealed(file, key, `context-links:${sourceId}`, stored);
      }
    },
    async fenceAfterCommit(scopes, opts) {
      if (mutant === "INV-4" && opts?.teardown) {
        await opts.teardown({
          timedOut: false,
          remainingEffectIds: [],
          quiescedScopes: [...scopes],
          unquiescedScopes: [],
        });
        return effectGate.fenceAfterDurableCommit(scopes, { ...opts, teardown: undefined });
      }
      return effectGate.fenceAfterDurableCommit(scopes, opts);
    },
    async acquireEffect(stamp, opts) {
      return effectGate.acquireEffect(stamp, (candidate, verifyOpts) => verifyStamp(candidate, verifyOpts), opts);
    },
    reconcileNow(trigger = "manual") {
      if (mutant === "INV-7") {
        const preHandles = [...trackedHandles.values()];
        const report = reconciler.reconcileNow(trigger);
        if (report.handlesClosed.length > 0) {
          const retiredScopeIds = new Set<string>();
          for (const id of report.handlesClosed) {
            const handle = preHandles.find(item => item.id === id);
            if (!handle) continue;
            for (const ref of handle.stamp.scopes) retiredScopeIds.add(scopeKeyString(ref));
          }
          for (const handle of [...trackedHandles.values()]) {
            if (handle.stamp.scopes.some(ref => retiredScopeIds.has(scopeKeyString(ref)))) {
              trackedHandles.delete(handle.id);
              report.handlesClosed.push(handle.id);
              handle.close("authority-revoked", {
                ok: false,
                code: "authority-retired",
                retryable: false,
                reason: "Mutant over-broad disconnect",
              });
            }
          }
        }
        return report;
      }
      return reconciler.reconcileNow(trigger);
    },
    reconcileStartup() {
      if (mutant === "INV-10") {
        const haltState = halt.currentEpochs();
        if (haltState.readable) {
          evidence.write(tx => {
            const hmac = tx.index("authority-scope", "host-halt:host");
            tx.run("DELETE FROM authority_rollback_holds WHERE scope_key_hmac=?", hmac);
            tx.run(
              "UPDATE authority_scopes SET generation=? WHERE scope_key_hmac=? AND generation > ?",
              haltState.epochs.hostGen,
              hmac,
              haltState.epochs.hostGen,
            );
          });
        }
        for (const project of config.projects) {
          const state = enrollment.scopeState(project.id);
          if (state) {
            evidence.write(tx => {
              const hmac = tx.index("authority-scope", `enrollment:${project.id}`);
              tx.run("DELETE FROM authority_rollback_holds WHERE scope_key_hmac=?", hmac);
              tx.run(
                "UPDATE authority_scopes SET generation=? WHERE scope_key_hmac=? AND generation > ?",
                state.generation,
                hmac,
                state.generation,
              );
            });
          }
        }
      }
      return coordinator.reconcileStartup();
    },
    restart() {
      host.close();
      const next = openSimHost({ config, key, clock, mutant, dropHints: hintBus.dropAll });
      return next;
    },
    close() {
      reconciler.stop();
      halt.stop();
      evidence.close();
    },
  };

  return host;
}

export async function invokeAuthorityRollbackRoute(
  coordinator: AuthorityCoordinator,
  method: "GET" | "POST",
  path: string,
  role: Role,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.role = role;
    res.locals.deviceId = role === "owner" ? "owner" : "viewer";
    next();
  });
  registerAuthorityRoutes(app, {
    requireRole: allowed => (_req, res, next) => {
      if (!allowed.includes(res.locals.role as Role)) {
        res.status(403).json({ code: "forbidden", error: "Forbidden" });
        return;
      }
      next();
    },
    coordinator,
    actorId: res => String(res.locals.deviceId),
  });
  const server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await response.json() as Record<string, unknown>;
    return { status: response.status, body: json };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

export function createSimMissionService(host: SimHost, config: Config, key: Buffer): MissionService {
  const fakeTeams = {
    useMissionReservations() {},
    useMissionReviews() { return () => {}; },
    isActiveRun() { return false; },
    list() { return []; },
    get() { throw new Error("team-not-found"); },
  };
  const fakeManager = {
    projectContexts: host.projectContexts,
    list: async () => [],
  };
  return new MissionService(config, key, fakeManager as never, fakeTeams as never, host.groups);
}

export async function runSimFeedProjection(
  host: SimHost,
  missions: Mission[],
): Promise<{ store: FeedStore; projector: FeedProjector }> {
  const store = new FeedStore(host.evidence);
  const liveStatuses = new Set(["planning", "working", "needs-input"]);
  const feedHost: FeedHost = {
    manager: {
      list: async () => [],
      meta: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
      metaRevision: () => undefined,
    } as never,
    cmux: undefined,
    permissions: { holder: () => "undecided" },
    teams: {
      list: () => [],
      decisionQueueCandidates: () => [],
      decisionQueueSessionOrigin: () => undefined,
      promptOwner: () => undefined,
    } as never,
    missions: {
      list: () => missions,
      decisionQueueCandidates: () => missionDecisionQueueCandidates(
        missions.map(mission => ({ mission })),
        liveStatuses,
      ),
    } as never,
    goals: {
      list: () => [],
      decisionAnswerable: () => true,
    } as never,
    blackboard: { list: () => ({ entries: [], cursor: 0, more: false }), get: () => undefined },
    missionManagedSession: () => false,
    authority: { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger },
  };
  const projector = new FeedProjector(store, feedHost);
  await projector.sync();
  return { store, projector };
}

export async function runDelayedPermissionDelivery(
  host: SimHost,
  projectId: string,
  duringDecide: () => Promise<void> | void,
): Promise<{ handled: Awaited<ReturnType<InteractivePermissionDelivery["handle"]>>; answerCalls: number }> {
  let answerCalls = 0;
  let releaseDecide!: () => void;
  let onEntered!: () => void;
  const entered = new Promise<void>(resolve => { onEntered = resolve; });
  const gate = new Promise<void>(resolve => { releaseDecide = resolve; });
  const decisionId = randomUUID();
  const entries = new Map<string, { decisionId: string; state: "intent" | "receipt" | "refusal" | "uncertain" | "stale" }>();
  const pipeline = {
    serves: () => ({ served: true as const }),
    decide: async () => {
      onEntered();
      await gate;
      return { kind: "allow" as const, decisionId, strongTier: true };
    },
    applicable: () => true,
    recordDelivery: () => {},
  };
  const delivery = new InteractivePermissionDelivery({
    pipeline: () => pipeline as never,
    ledger: {
      get: id => entries.get(id),
      set: (id, entry) => { entries.set(id, { decisionId: entry.decisionId, state: entry.state }); },
    },
    authority: { coordinator: host.coordinator, effectGate: host.effectGate },
    now: host.clock.now,
  });
  const pending = delivery.handle({
    request: {
      id: randomUUID(),
      requester: { sessionId: randomUUID(), projectId, cwd: host.config.projects.find(p => p.id === projectId)!.path },
      prompt: { id: 1, kind: "permission", title: "Run tool", hash: "a".repeat(64), options: [{ index: 0, label: "Allow once", role: "accept" }] },
    } as never,
    check: async () => ({ ok: true as const, accept: 0, reject: 1 }),
    answer: async () => {
      answerCalls += 1;
      return "delivered" as const;
    },
  });
  await entered;
  await duringDecide();
  releaseDecide();
  const handled = await pending;
  return { handled, answerCalls };
}

export async function runDelayedIntakeConsumers(host: SimHost): Promise<{
  mcp: McpRequestService;
  mcpRunId: string;
  linearCalls: () => number;
  slackPostCalls: () => number;
  runLinearFile: () => Promise<void>;
  runSlackDeliver: () => Promise<void>;
  close: () => void;
}> {
  let linearCalls = 0;
  let slackPostCalls = 0;
  const fakeLinear = {
    candidates: async () => ({ issues: [], capped: false }),
    states: async () => new Map(),
    createIssue: async (_input: unknown, authorize?: () => Promise<unknown>) => {
      const permit = await authorize?.() as { release?: () => void } | (() => void) | undefined;
      try {
        linearCalls += 1;
        return {
          id: randomUUID(),
          identifier: "SIM-EXT",
          url: "https://linear.app/sim/SIM-EXT",
          title: "t",
          description: "d",
          createdAt: host.coordinator.nowIso(),
          updatedAt: host.coordinator.nowIso(),
          archivedAt: null,
          teamId: host.config.intake!.linear.teamIds[0]!,
          stateType: "started",
          labels: ["infinite"],
          creatorId: host.config.intake!.linear.creatorId,
        };
      } finally {
        if (typeof permit === "function") permit();
        else permit?.release?.();
      }
    },
    comment: async () => { linearCalls += 1; },
  };
  const fakeMissions = {
    peek: () => undefined,
    onChange: () => () => {},
  };
  const intake = new IntakeService(
    host.config,
    host.intakeStore,
    fakeMissions as never,
    fakeLinear as never,
    {
      authority: { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger },
      audience: { recordAllowed: () => host.workspacesAllowedFlag },
      log: () => {},
    },
  );
  const mcp = new McpRequestService(
    host.config,
    host.intakeStore,
    intake,
    fakeMissions as never,
    host.groups,
    { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger },
  );
  const mcpView = mcp.startRequest("conn-1", {
    requestId: randomUUID(),
    projectId: "alpha",
    objective: "Inspect alpha",
  });
  const fakeSlackClient = {
    authTest: async () => ({ teamId: "TSIM001", userId: "UBOT", botId: "BBOT" }),
    connect: () => ({ close() {}, connected: () => true }),
    organizationChannelAllowed: async () => host.workspacesAllowedFlag,
    post: async () => {
      slackPostCalls += 1;
      return { ts: "1700000001.000100" };
    },
    thread: async () => [],
  };
  const slackSurface = new IntakeSlackSurface(
    host.config,
    host.intakeStore,
    fakeMissions as never,
    { get: () => { throw new Error("not-found"); } } as never,
    fakeSlackClient as never,
    {
      authority: { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger },
      audience: { recordAllowed: () => host.workspacesAllowedFlag },
      log: () => {},
    },
  );
  return {
    mcp,
    mcpRunId: mcpView.runId,
    linearCalls: () => linearCalls,
    slackPostCalls: () => slackPostCalls,
    runLinearFile: () => intake.poll(),
    runSlackDeliver: async () => {
      await slackSurface.start();
      await new Promise(resolve => setTimeout(resolve, 25));
    },
    close: () => {
      slackSurface.close();
      intake.close();
    },
  };
}
