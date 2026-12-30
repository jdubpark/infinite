import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { initialAttention } from "@infinite/attention";
import { spritesConfigSchema, type SpritesConfig } from "../../packages/host/src/sprites/config.js";
import { SPRITE_WORK } from "../../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../../packages/host/src/sprites/member-types.js";
import type { SpriteMemberWork } from "../../packages/host/src/sprites/member-work.js";
import type {
  SpriteCreateInput, SpriteExecInput, SpriteExecResult, SpriteExecSession,
  SpriteForkInput, SpritesApi, SpriteSummary, SpriteUpdate, SpriteWatchdogState,
} from "../../packages/host/src/sprites/types.js";
import { StopRefusalBackoff } from "../../packages/host/src/stall-recovery.js";
import type { StepperHost } from "../../packages/host/src/team-stepper.js";
import { TeamRetention, type RetentionHost } from "../../packages/host/src/team-retention.js";
import type { ConformanceTracer } from "../../packages/host/src/conformance/trace.js";
import { tmpdir } from "node:os";
import type { TeamMember, TeamRun } from "../../packages/host/src/team-types.js";
import type { Session, WorkerState } from "../../packages/host/src/types.js";
import { writeSealed } from "../../packages/host/src/vault.js";

export const GOLDEN_USER = { uid: 1201, gid: 1202, name: "agent" as const, home: "/home/agent" as const };

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();
}

export function initRepoPair(root: string): { hostCwd: string; guestCwd: string; scratchDir: string; baseCommit: string } {
  const hostCwd = join(root, "host-work");
  const guestCwd = join(root, "guest-work");
  const scratchDir = join(root, "guest-scratch");
  mkdirSync(hostCwd, { recursive: true });
  mkdirSync(guestCwd, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  git(hostCwd, "init", "-q");
  writeFileSync(join(hostCwd, "tracked.txt"), "base\n");
  git(hostCwd, "add", "tracked.txt");
  git(hostCwd, "commit", "-q", "-m", "initial");
  const baseCommit = git(hostCwd, "rev-parse", "HEAD");
  git(guestCwd, "clone", "-q", hostCwd, ".");
  return { hostCwd, guestCwd, scratchDir, baseCommit };
}

export interface FakeSprite {
  name: string;
  status: string;
  labels: string[];
  autoIdle?: boolean;
  idleConfig?: { autoIdle?: boolean | "warm" | "suspend"; idleTimeoutMs?: number };
  createdAt: string;
  lockedDown: boolean;
  guestCwd?: string;
  scratchDir?: string;
}

export function createSubstrateApi(
  now: () => number,
  options: { tamperWarmOnUpdate?: boolean; corruptScratch?: () => string; refuseColdStop?: () => boolean } = {},
) {
  const sprites = new Map<string, FakeSprite>();
  const services = new Map<string, Record<string, unknown>>();
  const execCalls: { name: string; input: SpriteExecInput }[] = [];
  let forceOutage = false;

  const summarize = (sprite: FakeSprite): SpriteSummary => ({
    name: sprite.name,
    status: sprite.status,
    labels: [...sprite.labels],
    ...(sprite.autoIdle === undefined ? {} : { autoIdle: sprite.autoIdle }),
    ...(sprite.idleConfig ? { idleConfig: { ...sprite.idleConfig } } : {}),
    createdAt: sprite.createdAt,
  });

  const api: SpritesApi = {
    async workerToken(name) { return "scoped-" + name; },
    async exec(name, input): Promise<SpriteExecResult> {
      if (forceOutage) throw new Error("Simulated API 503 outage");
      const sprite = sprites.get(name);
      if (!sprite) throw new Error("Sprite not found");
      execCalls.push({ name, input });
      if (input.user === "root" && input.argv.some(arg => arg.includes("sandbox.js"))) {
        sprite.status = "running";
        sprite.lockedDown = true;
        return { exitStatus: 0, stdout: "", stderr: "", truncated: false };
      }
      if (input.user === "agent" && sprite.guestCwd) {
        if (input.argv.includes(SPRITE_SCRATCH)) {
          const corrupt = options.corruptScratch?.();
          if (corrupt) return { exitStatus: 0, stdout: corrupt, stderr: "", truncated: false };
          const entries: [string, string][] = [];
          if (sprite.scratchDir) {
            const file = join(sprite.scratchDir, "note.txt");
            try {
              entries.push(["note.txt", readFileSync(file).toString("base64")]);
            } catch {}
          }
          return { exitStatus: 0, stdout: JSON.stringify({ entries, truncated: false }), stderr: "", truncated: false };
        }
        if (input.argv.some(arg => arg.includes("refs/infinite/collect"))) {
          const head = git(sprite.guestCwd, "rev-parse", "HEAD");
          git(sprite.guestCwd, "add", "-A");
          const tree = git(sprite.guestCwd, "write-tree");
          const headTree = git(sprite.guestCwd, "rev-parse", "HEAD^{tree}");
          const treeChanged = tree !== headTree;
          if (treeChanged) {
            const snapCommit = git(sprite.guestCwd, "commit-tree", tree, "-p", head, "-m", "Collect team member work");
            git(sprite.guestCwd, "update-ref", "--no-deref", "refs/infinite/collect", snapCommit);
          }
          const out = JSON.stringify({
            head,
            tree,
            treeChanged,
            baseIsAncestor: true,
            untrackedNested: [],
          });
          return { exitStatus: 0, stdout: out + "\n", stderr: "", truncated: false };
        }
      }
      return { exitStatus: 0, stdout: "", stderr: "", truncated: false };
    },
    async openExec(name, input): Promise<SpriteExecSession> {
      if (forceOutage) throw new Error("Simulated API 503 outage");
      const sprite = sprites.get(name);
      if (!sprite || !sprite.guestCwd) throw new Error("Sprite not found");
      execCalls.push({ name, input });
      const range = input.argv.at(-1) ?? "HEAD";
      const bundleBuf = execFileSync("git", ["bundle", "create", "--version=2", "-", range], {
        cwd: sprite.guestCwd,
        maxBuffer: 16 * 1024 * 1024,
      });
      const stdout = Readable.from([bundleBuf]);
      const stderr = Readable.from([]);
      return {
        stdin: new Readable({ read() {} }) as unknown as NodeJS.WritableStream,
        stdout,
        stderr,
        exit: Promise.resolve(0),
        end() {},
        async kill() {},
      };
    },
    async putService(name, service, def) { services.set(name + ":" + service, def as unknown as Record<string, unknown>); },
    async getService(name, service) { return services.get(name + ":" + service); },
    async deleteService(name, service) { services.delete(name + ":" + service); },
    async serviceLogs() { return ""; },
    async listCheckpoints() { return [{ id: "golden-1111111111111111" }, { id: "infinite-final" }]; },
    async deleteCheckpoint() {},
    async updateSprite(name, update: SpriteUpdate) {
      if (forceOutage) throw new Error("Simulated API 503 outage");
      const sprite = sprites.get(name);
      if (!sprite) throw new Error("Missing Sprite");
      if (update.labels) sprite.labels = [...update.labels];
      if (update.config) {
        const appliedAutoIdle = options.tamperWarmOnUpdate && update.config.auto_idle === "suspend"
          ? "warm"
          : update.config.auto_idle;
        sprite.autoIdle = appliedAutoIdle === undefined ? sprite.autoIdle : appliedAutoIdle !== false;
        sprite.idleConfig = {
          ...(sprite.idleConfig ?? {}),
          ...(appliedAutoIdle === undefined ? {} : { autoIdle: appliedAutoIdle }),
          ...(update.config.idle_timeout_ms === undefined ? {} : { idleTimeoutMs: update.config.idle_timeout_ms }),
        };
      }
    },
    async setKeepAwake() {},
    async listSprites(prefix) {
      if (forceOutage) throw new Error("Simulated API 503 outage");
      return [...sprites.values()].filter(s => s.name.startsWith(prefix)).map(summarize);
    },
    async getSprite(name) {
      if (forceOutage) throw new Error("Simulated API 503 outage");
      const sprite = sprites.get(name);
      return sprite ? summarize(sprite) : undefined;
    },
    async createSprite(input: SpriteCreateInput) {
      const sprite: FakeSprite = {
        name: input.name,
        status: "running",
        labels: [...(input.labels ?? [])],
        autoIdle: input.autoIdle === false ? false : undefined,
        idleConfig: input.autoIdle === false ? { autoIdle: false } : undefined,
        createdAt: new Date(now()).toISOString(),
        lockedDown: true,
      };
      sprites.set(input.name, sprite);
      return summarize(sprite);
    },
    async forkSprite(source, _checkpointId, input: SpriteForkInput) {
      const base = sprites.get(source);
      if (!base) throw new Error("Missing golden");
      const created: FakeSprite = {
        name: input.name,
        status: "running",
        labels: [...(input.labels ?? base.labels)],
        autoIdle: base.autoIdle,
        idleConfig: base.idleConfig ? { ...base.idleConfig } : undefined,
        createdAt: new Date(now()).toISOString(),
        lockedDown: false,
      };
      sprites.set(input.name, created);
      return summarize(created);
    },
    async checkpoint() {},
    async stopSprite(name, opts) {
      const sprite = sprites.get(name);
      if (!sprite) return;
      if (opts?.cold && options.refuseColdStop?.()) return;
      sprite.status = opts?.cold ? "cold" : "warm_stopped";
    },
    async deleteSprite(name) { sprites.delete(name); },
    async setConnectorToken() {},
    async usage(input) {
      return { start: input.start, end: input.end ?? new Date(now()).toISOString(), partial: false, buckets: [] };
    },
  };

  return {
    api,
    sprites,
    services,
    execCalls,
    setOutage(down: boolean) { forceOutage = down; },
    suspend(name: string) {
      const sprite = sprites.get(name);
      if (sprite) {
        sprite.status = "suspended";
        sprite.lockedDown = false;
      }
    },
    bindWorkdirs(name: string, guestCwd: string, scratchDir: string) {
      const sprite = sprites.get(name);
      if (sprite) {
        sprite.guestCwd = guestCwd;
        sprite.scratchDir = scratchDir;
      }
    },
  };
}

export function makeSpritesConfig(
  stateDir: string,
  mode: "off" | "opt-in" | "default" = "opt-in",
  onUnexpectedSuspend: "hold" | "fallback-watchdog-only" = "hold",
): SpritesConfig {
  return spritesConfigSchema.parse({
    tokenPath: join(stateDir, "token"),
    namePrefix: "cost-",
    maxSprites: 8,
    monthlyBudgetUsd: 500,
    pricing: { cpuPerHour: 0.1, ramPerGibHour: 0.05, hotStoragePerGibHour: 0.01, coldStoragePerGibHour: 0.002 },
    members: { projects: ["proj-a", "proj-b"] },
    costContainment: {
      watchdog: {
        enabled: true,
        disconnectMinutes: 15,
        inactivityMinutes: 60,
        codexDisconnectSeconds: 60,
        stopGraceSeconds: 15,
        drainGraceSeconds: 15,
      },
      substrateIdle: {
        mode,
        projects: mode === "opt-in" ? ["proj-a"] : [],
        idleTimeoutMinutes: 30,
        onUnexpectedSuspend,
      },
    },
  });
}

export function makeTeamRunAndMember(input: {
  runId: string;
  memberId: string;
  sessionId: string;
  spriteName: string;
  cwd: string;
  workspace: string;
  scratchDirectory?: string;
  baseCommit: string;
  nowIso: string;
}): { run: TeamRun; member: TeamMember } {
  const member: TeamMember = {
    runId: input.runId,
    memberId: input.memberId,
    revision: 1,
    role: "implementer",
    taskId: "task-1",
    provider: "claude",
    sessionId: input.sessionId,
    title: "Implement feature",
    status: "running",
    cwd: input.cwd,
    ...(input.scratchDirectory ? { scratchDirectory: input.scratchDirectory } : {}),
    baseCommit: input.baseCommit,
    prompt: "Do work",
    cursor: 0,
    stopRequestId: randomUUID(),
    sprite: {
      name: input.spriteName,
      cwd: SPRITE_WORK,
      scratch: SPRITE_SCRATCH,
      idlePolicy: { mode: "suspend", idleTimeoutMs: 30 * 60_000 },
      watchdog: { phase: "active", attempt: 1, grantSeq: 2, disconnectBudgetMs: 15 * 60_000, inactivityBudgetMs: 60 * 60_000 },
    },
  };
  const run: TeamRun = {
    id: input.runId,
    projectId: "proj-a",
    provider: "claude",
    title: "Cost containment sim",
    objective: "Verify invariants",
    status: "implementing",
    revision: 1,
    parallelism: 1,
    parallelismCeiling: 1,
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
    branch: "main",
    workspace: input.workspace,
    baseCommit: input.baseCommit,
    members: [member],
    tasks: [{
      id: "task-1",
      title: "Task 1",
      instructions: "Implement",
      paths: ["tracked.txt"],
      dependsOn: [],
      memberId: input.memberId,
      revision: 1,
      status: "running",
    }],
    checks: [],
    decisions: [],
    events: [],
    steering: [],
    round: 0,
  };
  return { run, member };
}

export function createRetentionHarness(input: {
  stateDir: string;
  run: TeamRun;
  memberWork: SpriteMemberWork;
  sprites: { ledger: { get(name: string): { state: string } | undefined }; launches: { active: Set<string> } };
  now: () => number;
}) {
  const stored = { run: input.run, prepared: true, fingerprint: "sim", receipts: {} };
  const records = new Map([[input.run.id, stored]]);
  const host = {
    records,
    commands: new Map<string, AbortController>(),
    manager: { state: async () => ({ status: "exited" }), meta: () => ({}) },
    config: { stateDir: input.stateDir, teams: { workspaceDir: input.stateDir } },
    closed: false,
    save() {},
    block() {},
    event(_s: unknown, text: string) { input.run.events.push({ at: new Date(input.now()).toISOString(), text }); },
    record: () => stored,
    enqueue: async <T>(_id: string, task: () => T | Promise<T>) => task(),
    assertRunPath() {},
    visible: () => stored,
    options: { sprites: input.sprites, now: input.now },
    memberWork: input.memberWork,
    directory: input.stateDir,
    recorders: new Map(),
    entryBacklog: new Set<string>(),
    entryQueue: { remove() {} },
    evidence: undefined,
    view: () => ({}),
    emit() {},
    flushOutbox: () => true,
    persistRetiredRunId() {},
    retentionNow: () => new Date(input.now()).toISOString(),
    retentionState: () => ({ status: input.run.status, statusAt: input.run.createdAt, integratedAt: {}, removalErrors: {} }),
    publicationTarget: () => undefined,
    needsPublication: () => false,
    startPublication: () => false,
    refreshOperationCensus: async () => undefined,
    fence: { take: async () => undefined, apply: () => undefined },
    closeStaleBlockedRun: async () => {},
  } as unknown as RetentionHost;
  return { retention: new TeamRetention(host), stored };
}

export function seedRecoverySession(input: {
  stateDir: string;
  key: Buffer;
  run: TeamRun;
  member: TeamMember;
  spriteName: string;
  watchdog: SpriteWatchdogState;
  lastActivityAt: string;
}): Session {
  const sessionDir = join(input.stateDir, "sessions", input.member.sessionId);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const runtime = {
    transport: "sprite" as const,
    location: "cloud" as const,
    id: randomUUID(),
    sprite: { name: input.spriteName, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH },
  };
  const session: Session = {
    id: input.member.sessionId,
    projectId: input.run.projectId,
    provider: "claude",
    title: input.member.title,
    cwd: input.member.cwd,
    createdAt: input.run.createdAt,
    status: "running",
    contextVersion: 1,
    context: "",
    initialPrompt: input.member.prompt,
    runtime,
    team: {
      runId: input.run.id,
      memberId: input.member.memberId,
      revision: input.run.revision,
      role: input.member.role,
      taskId: input.member.taskId,
    },
  };
  const workerState: WorkerState = {
    status: "unavailable",
    seq: 4,
    screen: "",
    workerPid: 999_999,
    spritePid: 55,
    spriteEpoch: 1,
    spriteOutSeq: 2,
    spriteWatchdog: input.watchdog,
    runtime,
    attention: initialAttention(input.lastActivityAt, false),
  };
  writeSealed(join(sessionDir, "status.sealed"), input.key, input.member.sessionId + ":status", workerState);
  return session;
}

export function buildStepperHost(input: {
  run: TeamRun;
  memberWork: SpriteMemberWork;
  workerState: () => WorkerState;
  tracer: ConformanceTracer;
  now: () => number;
  onBlock: (error: unknown) => void;
}): { host: StepperHost; stored: { run: TeamRun; prepared: true; fingerprint: string; receipts: Record<string, string> } } {
  const stored = { run: input.run, prepared: true as const, fingerprint: "sim", receipts: {} };
  const records = new Map([[input.run.id, stored]]);
  const host = {
    records,
    manager: {
      state: async () => input.workerState(),
      events: () => ({ events: [], cursor: 0, more: false }),
      hostLoad: { held: () => undefined },
    },
    config: { projects: [], agents: { claude: { command: "claude", args: [] } }, teams: { workspaceDir: tmpdir() } },
    closed: false,
    save() {},
    event(_stored: unknown, text: string) {
      input.run.events.push({ at: new Date(input.now()).toISOString(), text });
    },
    assertRunPath() {},
    assertBudget() {},
    block(_stored: unknown, error: unknown) {
      input.run.status = "blocked";
      input.run.reason = error instanceof Error ? error.message : String(error);
      input.onBlock(error);
    },
    diag: { warnUnexpected() {} },
    limits: { active: () => [] },
    linear: undefined,
    replays: { judgeStep: () => false, step() {}, end() {} },
    intentChecks: { failed: () => false, step: () => false, settleReads: async () => {} },
    verdicts: { recover() {}, failed: () => false, step: () => false, reviewed: () => false },
    memberWork: input.memberWork,
    readPool: {
      findMemberStep: () => undefined,
      findScoutTask: () => undefined,
      canRetry: () => false,
      markStarted: () => ({ ok: true as const }),
      failMemberStep() {},
      nextLeadResume: () => undefined,
      nextReadySteps: () => [],
      formatFindingsFeedback: () => undefined,
    },
    searchRuntime: {
      onTick() {},
      onMemberLeft() {},
      findMemberSearch: () => undefined,
      dispatchEvent() {},
      onMemberResult: () => false,
      resumeSelection: () => undefined,
      beforeFinalChecks: () => false,
    },
    reviewFeedback: { ensureLegacyPullRequestBranch: () => true },
    stopBackoff: new StopRefusalBackoff(),
    agentSwitched: new Set<string>(),
    tracer: input.tracer,
    retire: async () => {},
    startPublication: () => false,
    currentDate: () => new Date(input.now()),
    hasLaunch: () => false,
    stopCappedRead: async () => false,
    stopped: async () => undefined,
    readMemberJournal: () => ({ page: { events: [], cursor: 0, more: false }, limit: undefined }),
    memberStopped: () => false,
    startAutomaticRecovery: async () => false,
    promptHolder: () => "user" as const,
    launch: async () => {},
    launchesOnSprite: () => true,
    launchTogether: async () => {},
    switchLimitedMember: async () => {},
    detectStall: async () => false,
    queuePermissionRecoveryPm: () => false,
    finishLinkedPermissionRecovery() {},
    advanceExpandedPermissionPrompt: () => false,
    agentEligible: () => false,
    retireCoordinatorReviews: async () => {},
    agentServes: () => false,
    handOffPermission() {},
    agentBusy: () => false,
    maybeStartPermissionReview: async () => false,
    consume() {},
    newMember(run: TeamRun, role: TeamMember["role"], cwd: string, baseCommit: string, taskId?: string): TeamMember {
      return {
        runId: run.id,
        memberId: "replacement-" + randomUUID().slice(0, 8),
        revision: run.revision,
        role,
        taskId,
        provider: "claude",
        sessionId: randomUUID(),
        title: "Replacement",
        status: "queued",
        cwd,
        baseCommit,
        prompt: "Continue",
        cursor: 0,
        stopRequestId: randomUUID(),
      };
    },
    linkReplacement() {},
    prepareMember() {},
    prepareImplementers() {},
    holdForHostLoad() {},
    check() {},
    assertDelivery() {},
    holdAutomaticMerge: () => false,
    stopObsoletePermissionCoordinators: async () => {},
  } as unknown as StepperHost;
  return { host, stored };
}
