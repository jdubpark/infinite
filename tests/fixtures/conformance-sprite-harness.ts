import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { initialAttention } from "@infinite/attention";
import { checkTrace, type Scenario } from "../../packages/host/src/conformance/check.js";
import { MemoryTraceSink, type TraceStep } from "../../packages/host/src/conformance/trace.js";
import { appendRunEvent } from "../../packages/host/src/run-events.js";
import { runnerDirectory } from "../../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK, spriteStartedSchema } from "../../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { SpriteLedger } from "../../packages/host/src/sprites/ledger.js";
import { encodeLine, type RunnerFrame, type Welcome } from "../../packages/host/src/sprites/link-protocol.js";
import { SpritePty } from "../../packages/host/src/sprites/member-pty.js";
import { SPRITE_SCRATCH } from "../../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../../packages/host/src/sprites/member-work.js";
import type { SpritesService } from "../../packages/host/src/sprites/service.js";
import type { SpriteSummary } from "../../packages/host/src/sprites/types.js";
import { SpriteInputs, type StoredReceipt } from "../../packages/host/src/sprites/worker-input.js";
import { SpriteWorkerRecovery, type RecoveryHost } from "../../packages/host/src/sprites/worker-resume.js";
import { SpriteWorkerStarts, type StartRecord } from "../../packages/host/src/sprites/worker-resume-state.js";
import { SpriteWorkerRetry } from "../../packages/host/src/sprites/worker-retry.js";
import type { Stored } from "../../packages/host/src/teams.js";
import type { Bootstrap, Config, Event, Session, WorkerState } from "../../packages/host/src/types.js";
import { unseal, writeSealed } from "../../packages/host/src/vault.js";
import { smallRun } from "./team-prompt-run.js";

const CRASH_CHILD_PATH = fileURLToPath(new URL("./conformance-sprite-crash-child.ts", import.meta.url));

export type SpriteCrashCut = "after-lock" | "after-reserve" | "after-spawn" | "after-starting";

export type CapturedResumeInput = {
  sprite: NonNullable<Bootstrap["sprite"]>;
  profile: Bootstrap["profile"];
  hooks: Bootstrap["attention"]["hooks"];
};

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function peerStream() {
  const sent = new PassThrough({ objectMode: true });
  const messages = sent[Symbol.asyncIterator]();
  const stream = new Duplex({
    read() {},
    write(bytes, _enc, done) {
      sent.write(JSON.parse(bytes.toString()));
      done();
    },
  });
  return {
    stream,
    read: async () => (await messages.next()).value,
    send(...frames: (RunnerFrame | Welcome)[]) {
      stream.push(Buffer.from(frames.map(frame => encodeLine(frame)).join("")));
    },
  };
}

export type SpriteHarnessOptions = {
  spritePresent?: boolean;
  spriteForeign?: boolean;
  lookupThrow?: boolean;
  tokenThrow?: boolean;
  goneResult?: boolean | ((identity: StartRecord | undefined, pid: number | undefined) => Promise<boolean>);
  statusOverride?: Partial<WorkerState>;
  memberStopped?: boolean;
};

export function createSpriteHarness(opts: SpriteHarnessOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "inf-sp-"));
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const workspaceDir = join(root, "workspaces");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const sink = new MemoryTraceSink();
  const runId = randomUUID();
  const memberId = randomUUID();
  const sessionId = randomUUID();
  const ownerLabel = "infinite-owner:test-host";
  const workspace = join(workspaceDir, runId, "integration");
  const cwd = join(workspaceDir, runId, "members", memberId);
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(cwd, { recursive: true, mode: 0o700 });

  const ledger = new SpriteLedger(stateDir, key, "inf-");
  const owner = { kind: "team-member" as const, runId, memberId };
  const { name } = ledger.begin(owner);
  ledger.markLive(name);
  const opStore = new SpriteLaunchStore(stateDir, key);
  const startedRecord = spriteStartedSchema.parse({
    k: "started",
    n: 1,
    t: 1,
    pid: 42,
    cols: 80,
    rows: 24,
  });
  opStore.save({ phase: "started", owner, name, record: startedRecord });

  const placement = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } as const;
  const runtime = { transport: "sprite" as const, id: randomUUID(), location: "cloud" as const, sprite: placement };
  const team = { runId, memberId, role: "implementer" as const, revision: 1 };
  const at = new Date().toISOString();
  const run = smallRun({ id: runId, workspace, parallelismCeiling: 1 });
  run.members.push({
    ...team,
    sprite: placement,
    cwd,
    title: "implementer",
    prompt: "work",
    baseCommit: run.baseCommit,
    sessionId,
    status: opts.memberStopped ? "stopped" : "running",
    startedAt: at,
    cursor: 0,
    stopRequestId: randomUUID(),
  });
  const stored: Stored = { run, prepared: true, fingerprint: "fp", receipts: {} };
  const teamFile = join(stateDir, "teams", `${runId}.sealed`);
  mkdirSync(join(stateDir, "teams"), { recursive: true, mode: 0o700 });
  writeSealed(teamFile, key, `team:${runId}`, stored);

  const session: Session = {
    id: sessionId,
    team,
    runtime,
    cwd,
    projectId: run.projectId,
    title: "implementer",
    provider: run.provider,
    createdAt: at,
    status: "starting",
    contextVersion: 1,
    context: "",
    initialPrompt: "work",
  };
  const sessionDir = join(stateDir, "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  writeSealed(join(sessionDir, "meta.sealed"), key, `${sessionId}:meta`, { session, fingerprint: randomUUID() });

  let statusState: WorkerState = {
    status: "unavailable",
    runtime,
    seq: 3,
    spriteEpoch: 1,
    spriteOutSeq: 1,
    spritePid: 42,
    workerPid: 2147483647,
    screen: "",
    attention: initialAttention(at, false),
    ...opts.statusOverride,
  };
  const statusFile = join(sessionDir, "status.sealed");
  const saveStatus = () => writeSealed(statusFile, key, `${sessionId}:status`, statusState);
  saveStatus();

  const config: Config = {
    stateDir,
    runDir,
    keyFile: join(root, "key"),
    maxSessions: 4,
    port: 0,
    origin: "http://127.0.0.1",
    tokens: [],
    environment: "cloud",
    enableDemo: false,
    agents: { claude: { command: "claude", args: [] } },
    projects: [{ id: run.projectId, name: run.title, path: workspace }],
    teams: { workspaceDir },
  };

  const socketTarget = { runDir };
  const manager = {
    config,
    key,
    socketTarget,
    meta: () => ({ session, fingerprint: "fp" }),
  };

  const host: RecoveryHost = {
    manager: manager as unknown as RecoveryHost["manager"],
    closed: false,
    records: new Map([[runId, stored]]),
    async enqueue(_id, work) { return work(); },
    event: (record, text) => appendRunEvent(record.run, text),
    save: record => writeSealed(teamFile, key, `team:${runId}`, record),
    sealedRun: () => unseal<Stored>(key, `team:${runId}`, readFileSync(teamFile, "utf8")).run,
  };

  const apiState = {
    present: opts.spritePresent !== false,
    foreign: opts.spriteForeign === true,
    lookupThrow: opts.lookupThrow === true,
    tokenThrow: opts.tokenThrow === true,
    onGetSprite: undefined as (() => Promise<void> | void) | undefined,
  };

  const api = {
    async listSprites(): Promise<SpriteSummary[]> {
      if (!apiState.present) return [];
      return [{ name, status: "running", labels: apiState.foreign ? ["other-owner"] : [ownerLabel] }];
    },
    async getSprite(targetName: string): Promise<SpriteSummary | undefined> {
      await apiState.onGetSprite?.();
      if (apiState.lookupThrow) throw new Error("sprites API error");
      if (!apiState.present || targetName !== name) return undefined;
      return {
        name,
        status: "running",
        labels: apiState.foreign ? ["other-owner"] : [ownerLabel],
      };
    },
    async deleteSprite() {},
    async workerToken(): Promise<string> {
      if (apiState.tokenThrow) throw new Error("token error");
      return "scoped-token";
    },
  };

  const sprites = {
    config: { namePrefix: "inf-", apiUrl: "https://example.invalid", apiVersion: "2026-12-01", orphanGraceMinutes: 30 },
    api,
    ledger,
    ownerLabel,
    tracer: sink,
    launches: { recovered: true, active: new Set<string>() },
    operations: { store: opStore },
    reconcileMember: undefined as ((n: string, missing: boolean) => Promise<void>) | undefined,
    memberSessionId: undefined as ((n: string) => string | undefined) | undefined,
    async confirmMemberMissing(targetName: string) {
      await sprites.reconcileMember?.(targetName, true);
    },
    async workerBootstrap(placementArg: typeof placement & { dir: string }) {
      if (apiState.tokenThrow) throw new Error("token error");
      return {
        name: placementArg.name,
        dir: placementArg.dir,
        token: "scoped-token",
        epoch: 1,
        apiUrl: "https://example.invalid",
        apiVersion: "2026-12-01",
      };
    },
  };

  const memberWork = new SpriteMemberWork(
    sprites as unknown as ConstructorParameters<typeof SpriteMemberWork>[0],
    undefined,
    undefined,
    undefined,
    { ...host, commands: new Map(), block: record => host.save(record) },
  );
  sprites.reconcileMember = (target, missing) => memberWork.reconcile(target, missing);
  sprites.memberSessionId = target => memberWork.sessionIdFor(target);

  const starts = new SpriteWorkerStarts(sessionDir, key, sessionId, sink);
  const retry = new SpriteWorkerRetry(sessionDir, key, sessionId);
  const spawnedInputs: Array<{ epoch: number; outFrom: number; resume?: true }> = [];

  const goneFn = async (identity: StartRecord | undefined, pid: number | undefined) => {
    if (typeof opts.goneResult === "function") return opts.goneResult(identity, pid);
    return opts.goneResult ?? true;
  };

  function makeRecovery(
    onStart: (input: Parameters<ConstructorParameters<typeof SpriteWorkerRecovery>[2]>[0]) => Promise<void>,
    customGone = goneFn,
  ) {
    return new SpriteWorkerRecovery(
      host,
      sprites as unknown as SpritesService,
      async input => {
        spawnedInputs.push({ epoch: input.sprite.epoch, outFrom: input.sprite.outFrom ?? 0, resume: input.sprite.resume });
        await onStart(input);
      },
      customGone,
      sink,
    );
  }

  function resetRetry(overrides: { attempts?: number; exhaustion?: { id: string; reported: boolean; at: number } } = {}) {
    writeSealed(join(sessionDir, "sprite-retry.sealed"), key, `${sessionId}:sprite-retry`, {
      version: 1,
      attempts: overrides.attempts ?? 0,
      infrastructure: 0,
      retryAt: 0,
      starts: [],
      resets: [],
      ...(overrides.exhaustion ? { exhaustion: overrides.exhaustion } : {}),
    });
  }

  function runCrashChild(cut: SpriteCrashCut): { steps: TraceStep[]; capturedInput?: CapturedResumeInput } {
    const argsFile = join(root, `crash-args-${cut}.json`);
    const outFile = join(root, `crash-out-${cut}.json`);
    writeFileSync(argsFile, JSON.stringify({
      root,
      runId,
      memberId,
      sessionId,
      name,
      keyHex: key.toString("hex"),
      cut,
      workerPid: process.pid,
      outputPath: outFile,
    }));
    execFileSync(process.execPath, ["--enable-source-maps", "--import", "tsx", CRASH_CHILD_PATH, argsFile], {
      stdio: "pipe",
      timeout: 30_000,
    });
    return JSON.parse(readFileSync(outFile, "utf8")) as { steps: TraceStep[]; capturedInput?: CapturedResumeInput };
  }

  return {
    root,
    stateDir,
    runDir,
    socketTarget,
    sessionDir,
    sessionId,
    runId,
    memberId,
    name,
    key,
    sink,
    config,
    session,
    stored,
    statusState,
    saveStatus,
    setStatus(patch: Partial<WorkerState>) {
      statusState = { ...statusState, ...patch };
      saveStatus();
    },
    apiState,
    api,
    sprites,
    memberWork,
    ownerLabel,
    starts,
    retry,
    ledger,
    spawnedInputs,
    makeRecovery,
    resetRetry,
    runCrashChild,
    close() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function assertPass(steps: readonly TraceStep[], scenario: Scenario, label: string) {
  const res = checkTrace(steps, scenario);
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
}

export function assertFail(steps: readonly TraceStep[], scenario: Scenario, expectedClass: string, expectedRule: string, label: string) {
  const res = checkTrace(steps, scenario);
  assert.equal(res.ok, false, `${label}: expected ${expectedClass} ${expectedRule}, got ok`);
  assert.equal(res.failure.class, expectedClass, `${label}: got ${JSON.stringify(res.failure)}`);
  assert.equal(res.failure.rule, expectedRule, `${label}: got ${JSON.stringify(res.failure)}`);
}

export function makeBootstrap(h: ReturnType<typeof createSpriteHarness>, epoch: number, outFrom = 1): Bootstrap {
  return {
    session: h.session,
    stateDir: h.stateDir,
    runDir: h.runDir,
    keyHex: h.key.toString("hex"),
    profile: { command: "claude", args: [] },
    prompt: "",
    attention: { hooks: { claude: true, codex: false }, idleAfterMs: 20000, limitConfirmMs: 30000 },
    sprite: {
      name: h.name,
      dir: runnerDirectory(h.memberId),
      token: "tok",
      apiUrl: "https://example.invalid",
      apiVersion: "2026-12-01",
      resume: true,
      epoch,
      outFrom,
    },
  };
}

export async function runReplayWithHook(
  h: ReturnType<typeof createSpriteHarness>,
  hookUrl: string,
  token: string,
  pendingOutput: string,
  replayedOutput: string,
  expectStaleOwnerRefusal = false,
) {
  h.sink.harness("sprite-ownership", h.sessionId, "sprite.journal-observed", {
    epoch: 2,
    outSeq: 1,
    bytes: Buffer.byteLength(pendingOutput, "utf8"),
  });
  const recovery = h.makeRecovery(async input => {
    await h.starts.starting(process.pid, {
      sprite: input.sprite,
      profile: input.profile,
      attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
    });
    const p = peerStream();
    let checkpointDone!: () => void;
    const wrote = new Promise<void>(resolve => { checkpointDone = resolve; });
    const pty = new SpritePty(
      input.sprite,
      { url: hookUrl, token, teamRunId: h.runId, channelRun: () => 1 },
      { started() {}, async flush() {}, checkpoint(n) { if (n === 3) checkpointDone(); }, connected() {}, link() {}, missing() {} },
      () => p.stream,
      { from: Date.now(), pendingOutput, pendingStart: 42 },
      h.sink,
      h.sessionId,
      process.pid,
    );
    pty.onData(() => {});
    pty.onExit(() => {});
    await p.read();
    p.send(
      { hello: { v: 2, lastApplied: 0, pending: [] } },
      { k: "started", n: 2, t: 1, pid: 42, cols: 80, rows: 24 },
      { k: "o", n: 3, t: 2, d: Buffer.from(replayedOutput).toString("base64") },
    );
    await wrote;
    p.send({ k: "h", id: randomUUID(), path: "/hook/team-report", body: JSON.stringify({ runId: h.runId }) });
    await p.read();
    pty.close();
    if (expectStaleOwnerRefusal) assert.throws(() => h.starts.attached(input.sprite.epoch - 1));
    h.starts.attached(input.sprite.epoch);
    h.starts.stable(input.sprite.epoch);
  });
  await recovery.detect(h.sessionId);
}

export async function runInputCrashTrace(sess: string, requestId: string, frameNum: number, lastApplied: number) {
  const sink = new MemoryTraceSink();
  const history: Event[] = [];
  const append = (type: Event["type"], data: Event["data"]) => {
    const ev = { seq: history.length + 1, at: new Date().toISOString(), type, data };
    history.push(ev);
    return ev;
  };
  const inputs1 = new SpriteInputs(sink, sess, 1);
  const intent = append("input-intent", { requestId, op: "input", spriteDigest: requestId, submit: true, text: "hi" });
  const receipt: StoredReceipt = { requestId, seq: intent.seq, state: "uncertain", digest: requestId };
  const delivery = inputs1.begin(receipt, append, "hi", 10);
  delivery.frame(true).numbered(frameNum);
  await delivery.finish(undefined, false);
  sink.harness("host", "host", "host.crash", { point: "after-input-intent" });
  sink.harness("host", "host", "host.restart", {});
  sink.harness("sprite-ownership", sess, "sprite.runner-observed", { lastApplied, lastOut: 10 });
  const inputs2 = new SpriteInputs(sink, sess, 2);
  for (const ev of history) inputs2.restore(ev, () => requestId);
  inputs2.welcome(lastApplied, append);
  return sink;
}
