import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { initialAttention } from "@infinite/attention";
import { socketPath } from "../packages/host/src/ipc.js";
import { Manager, type CreateSession } from "../packages/host/src/manager.js";
import type { Config, Session, WorkerState } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

const TIME = "2026-11-01T00:00:00.000Z";
const CLOCK_ADVANCE_MS = 60_000;
const SEEDS = [7, 69, 132, 741];
const LISTING = "list preserves row values and order";
const UNREADABLE = "unreadable active states preserve row values and order";
const SOCKET_COST = "warm socket probes are bounded by active sessions";

type Metadata = "readable" | "corrupt" | "missing";
type Lifetime = "starting" | "running" | "exited";
type Mutant = "reuse-rows-for-same-directory-mtime" | "ignore-unreadable-running" | "probe-every-exited-socket";

function sessionId(index: number) {
  return "00000000-0000-4000-8000-" + (Math.imul(index, 0x9e3779b1) >>> 0).toString(16).padStart(12, "0");
}

function seededChoice(seed: number) {
  let next = seed;
  return (length: number) => {
    next = (Math.imul(next, 1664525) + 1013904223) >>> 0;
    return Math.floor(next / 0x100000000 * length);
  };
}

function fixture(maxSessions = 32) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mi-")));
  const config: Config = {
    port: 0,
    origin: "http://127.0.0.1",
    stateDir: join(root, "state"),
    runDir: join(root, "run"),
    keyFile: join(root, "key"),
    tokens: [],
    projects: [{ id: "sim", name: "Sim", path: root }],
    agents: { demo: { command: process.execPath, args: ["-e", "process.stdout.write('demo complete')"] } },
    environment: "local",
    enableDemo: true,
    maxSessions,
  };
  const key = Buffer.alloc(32, 7);
  const manager = new Manager(config, key);
  const sessions = join(config.stateDir, "sessions");
  return { root, config, key, manager, sessions };
}

type Fixture = ReturnType<typeof fixture>;
type Row = Awaited<ReturnType<Manager["list"]>>[number];
type RecordFixture = { session: Session; metadata: Metadata };

function workerState(status: Lifetime, seq: number): WorkerState {
  return {
    status, seq, screen: "", attention: initialAttention(TIME, false),
    ...(status === "exited" ? { exitCode: 0 } : {}),
  };
}

function writeStatus(f: Fixture, id: string, state: WorkerState) {
  writeSealed(join(f.sessions, id, "status.sealed"), f.key, `${id}:status`, state);
}

function setMetadata(f: Fixture, record: RecordFixture, metadata: Metadata) {
  const { session } = record;
  const file = join(f.sessions, session.id, "meta.sealed");
  if (metadata === "readable")
    writeSealed(file, f.key, `${session.id}:meta`, { session, fingerprint: "a".repeat(64) });
  else if (metadata === "corrupt") writeFileSync(file, "invalid sealed metadata");
  else rmSync(file, { force: true });
  record.metadata = metadata;
}

function writeRecord(f: Fixture, id: string, status: Lifetime, seq: number): RecordFixture {
  const record: RecordFixture = {
    session: {
      id, provider: "demo", title: `Simulation ${seq}`, projectId: "sim", cwd: f.root,
      createdAt: TIME, status, contextVersion: 0, context: "", initialPrompt: "",
    },
    metadata: "readable",
  };
  mkdirSync(join(f.sessions, id), { recursive: true, mode: 0o700 });
  setMetadata(f, record, record.metadata);
  writeStatus(f, id, workerState(status, seq));
  return record;
}

async function serveWorker(f: Fixture, id: string, currentState: () => WorkerState | Promise<WorkerState>) {
  const path = socketPath(f.manager.socketTarget, id);
  const server = createServer(socket => {
    socket.on("error", () => {});
    let request = "";
    socket.on("data", async (chunk) => {
      request += chunk;
      if (request.includes("\n")) socket.end(`${JSON.stringify({ result: await currentState() })}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
}

function ageRecords(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + CLOCK_ADVANCE_MS });
}

async function simulate(t: TestContext, seed: number, mutant?: Mutant) {
  const f = fixture();
  const choose = seededChoice(seed);
  const records = new Map<string, RecordFixture>();
  const retired = new Set<string>();
  let nextId = 1;
  let closeWorker: (() => Promise<void>) | undefined;
  let priorListing: { mtimeMs: number; rows: Row[] } | undefined;
  let step = 0;

  function add(status: Lifetime) {
    const record = writeRecord(f, sessionId(nextId), status, nextId);
    nextId++;
    records.set(record.session.id, record);
    return record;
  }

  async function check(operation: string) {
    const context = `seed ${seed}, step ${step++} (${operation})`;
    const mtimeMs = statSync(f.sessions).mtimeMs;
    const [poll, unreadable, full] = await Promise.all([
      f.manager.list(), f.manager.unreadableActiveStates(), f.manager.list({ includeFullMessage: true }),
    ]);
    const listedRows = mutant === "reuse-rows-for-same-directory-mtime" && priorListing?.mtimeMs === mtimeMs
      ? priorListing.rows
      : poll;
    priorListing = { mtimeMs, rows: listedRows };
    const unreadableRows = mutant === "ignore-unreadable-running" ? unreadable.filter(row => row.state.status !== "running") : unreadable;

    const directoryOrder = readdirSync(f.sessions);
    const expectedListedIds = directoryOrder.filter(id => records.get(id)?.metadata === "readable" && !retired.has(id));
    const expectedUnreadableIds = directoryOrder.filter(id => records.has(id) && records.get(id)?.metadata !== "readable" && !retired.has(id));
    const cold = new Manager(f.config, f.key);
    const [coldList, coldUnreadable, coldFull] = await Promise.all([
      cold.list(), cold.unreadableActiveStates(), cold.list({ includeFullMessage: true }),
    ]);
    assert.deepEqual(listedRows, coldList, `${LISTING}: ${context}`);
    assert.deepEqual(full, coldFull, `${LISTING} with full attention: ${context}`);
    assert.deepEqual(listedRows.map(row => row.id), expectedListedIds, `${LISTING}: ${context}`);
    assert.deepEqual(unreadableRows, coldUnreadable, `${UNREADABLE}: ${context}`);
    assert.deepEqual(unreadableRows.map(row => row.id), expectedUnreadableIds, `${UNREADABLE}: ${context}`);
  }

  ageRecords(t);
  try {
    const archived = add("exited");
    const worker = add("starting");
    let liveState = workerState("starting", 1);
    closeWorker = await serveWorker(f, worker.session.id, () => liveState);
    const timestamp = new Date(TIME);
    utimesSync(f.sessions, timestamp, timestamp);
    await check("warm initial folder snapshot");

    const sameTime = statSync(f.sessions).mtimeMs;
    const external = add("exited");
    add("exited");
    utimesSync(f.sessions, timestamp, timestamp);
    assert.equal(statSync(f.sessions).mtimeMs, sameTime);
    await check("add folders at the same directory mtime");

    const externalId = external.session.id;
    const deleted = join(f.config.stateDir, "deleted-sessions");
    writeSealed(join(deleted, `${externalId}.sealed`), f.key, `deleted:${externalId}`, { id: externalId, fingerprint: "a".repeat(64) });
    utimesSync(deleted, timestamp, timestamp);
    retired.add(externalId);
    await check("write a deletion receipt outside Manager");

    liveState = workerState("running", 2);
    writeStatus(f, worker.session.id, liveState);
    await check("worker becomes running");
    setMetadata(f, worker, "corrupt");
    await check("corrupt metadata of a running worker");
    setMetadata(f, worker, "missing");
    await check("remove metadata of a running worker");

    for (let round = 0; round < 4; round++) {
      const steps = [
        { name: "add direct history", run: () => { add("exited"); } },
        { name: "change worker lifecycle", run: () => {
          const statuses: Lifetime[] = ["starting", "running", "exited"];
          liveState = workerState(statuses[choose(statuses.length)]!, liveState.seq + 1);
          writeStatus(f, worker.session.id, liveState);
        } },
        { name: "rewrite worker metadata", run: () => {
          const states: Metadata[] = ["readable", "corrupt", "missing"];
          worker.session = { ...worker.session, title: `Worker revision ${round}` };
          setMetadata(f, worker, states[choose(states.length)]!);
        } },
        { name: "toggle archive through Manager", run: async () => {
          archived.session = (await f.manager.setArchived(archived.session.id, archived.session.archivedAt === undefined)).session;
        } },
        { name: "stop or restore socket", run: async () => {
          if (closeWorker) {
            await closeWorker();
            closeWorker = undefined;
          } else closeWorker = await serveWorker(f, worker.session.id, () => liveState);
        } },
        { name: "change the membership of the history", run: () => {
          const candidates = [...records.values()].filter(record =>
            record !== archived && record !== worker && !retired.has(record.session.id));
          const target = candidates[choose(candidates.length)];
          if (!target) { add("exited"); return; }
          rmSync(join(f.sessions, target.session.id), { recursive: true });
          records.delete(target.session.id);
        } },
        { name: "delete through Manager and replay the removed folder", run: async () => {
          const { session: { id } } = add("exited");
          await check("warm the record before deletion");
          await f.manager.remove(id);
          assert.ok(existsSync(join(f.config.stateDir, "deleted-sessions", `${id}.sealed`)));
          retired.add(id);
          writeRecord(f, id, "exited", nextId);
        } },
      ];
      while (steps.length) {
        const [operation] = steps.splice(choose(steps.length), 1);
        await operation!.run();
        await check(operation!.name);
      }
    }
  } finally {
    await closeWorker?.();
    t.mock.timers.reset();
    rmSync(f.root, { force: true, recursive: true });
  }
}

test("manager index matches a cold manager throughout seeded changes", { timeout: 60_000 }, async t => {
  for (const seed of SEEDS) {
    t.diagnostic(`manager index seed ${seed}`);
    await simulate(t, seed);
  }
});

test("manager index simulator catches stale membership and missing unreadable workers", async t => {
  const seed = SEEDS[0]!;
  t.diagnostic(`manager index mutation seed ${seed}`);
  await assert.rejects(() => simulate(t, seed, "reuse-rows-for-same-directory-mtime"), {
    message: /list preserves row values and order: .*add folders at the same directory mtime/,
  });
  await assert.rejects(() => simulate(t, seed, "ignore-unreadable-running"), {
    message: /unreadable active states preserve row values and order: .*corrupt metadata of a running worker/,
  });
});

async function checkSocketCost(t: TestContext, mutant?: Mutant) {
  const f = fixture();
  const workers: (() => Promise<void>)[] = [];
  ageRecords(t);
  try {
    const activeIds = [sessionId(1), sessionId(2)];
    for (const [index, id] of activeIds.entries()) {
      const state = workerState(index === 0 ? "starting" : "running", index + 1);
      writeRecord(f, id, "exited", 0);
      workers.push(await serveWorker(f, id, () => state));
    }

    const historyPaths = new Set<string>();
    const activePaths = new Set(activeIds.map(id => socketPath(f.manager.socketTarget, id)));
    for (const historySize of [8, 128]) {
      for (let n = historyPaths.size; n < historySize; n++) {
        const id = sessionId(n + 3);
        writeRecord(f, id, "exited", n);
        historyPaths.add(socketPath(f.manager.socketTarget, id));
      }
      await f.manager.list();
      const spy = t.mock.method(fs, "lstatSync");
      syncBuiltinESMExports();
      try {
        if (mutant === "probe-every-exited-socket")
          for (const path of historyPaths) fs.lstatSync(path, { throwIfNoEntry: false });
        const rows = await f.manager.list();
        assert.equal(rows.length, historySize + activeIds.length);
        assert.deepEqual(activeIds.map(id => rows.find(row => row.id === id)?.status), ["starting", "running"]);
        const probes = spy.mock.calls.filter(({ arguments: [path] }) => typeof path === "string" &&
          (activePaths.has(path) || historyPaths.has(path))).length;
        t.diagnostic(`manager index history ${historySize}, active ${activeIds.length}, warm socket probes ${probes}`);
        assert.ok(probes <= 2 * activeIds.length, `${SOCKET_COST}: ${probes} probes for ${activeIds.length} active, ${historySize} exited`);
      } finally {
        spy.mock.restore();
        syncBuiltinESMExports();
      }
    }
  } finally {
    for (const close of workers) await close();
    t.mock.timers.reset();
    rmSync(f.root, { force: true, recursive: true });
  }
}

test("settled exited history does not add warm socket probes", async t => {
  await checkSocketCost(t);
  await assert.rejects(() => checkSocketCost(t, "probe-every-exited-socket"), {
    message: /warm socket probes are bounded by active sessions/,
  });
});

test("admission sees a worker socket that appears after a warm poll", { timeout: 30_000 }, async t => {
  const f = fixture(1);
  const exitedId = sessionId(1);
  const request: CreateSession = {
    requestId: sessionId(2), provider: "demo", projectId: "sim", title: "Create through Manager", prompt: "", nativeArgs: [],
  };
  ageRecords(t);
  try {
    writeRecord(f, exitedId, "exited", 1);
    await f.manager.list();
    assert.equal((await f.manager.list()).find(row => row.id === exitedId)?.status, "exited");
    const close = await serveWorker(f, exitedId, () => workerState("running", 2));
    try {
      await assert.rejects(() => f.manager.create(request), /configured session limit/);
    } finally {
      await close();
    }
    assert.equal((await f.manager.create(request)).id, request.requestId);
    const path = socketPath(f.manager.socketTarget, request.requestId);
    const deadline = performance.now() + 10_000;
    while (existsSync(path) && performance.now() < deadline) await delay(10);
    assert.ok(!existsSync(path), "the demo worker closed its socket");
    const cold = new Manager(f.config, f.key);
    const [list, unreadable, coldList, coldUnreadable] = await Promise.all([
      f.manager.list(), f.manager.unreadableActiveStates(), cold.list(), cold.unreadableActiveStates(),
    ]);
    assert.deepEqual(list, coldList, LISTING);
    assert.deepEqual(unreadable, coldUnreadable, UNREADABLE);
    assert.equal(list.find(row => row.id === request.requestId)?.status, "exited");
  } finally {
    t.mock.timers.reset();
    rmSync(f.root, { force: true, recursive: true });
  }
});

for (const change of ["corrupt", "repair"] as const)
test(`polls and admission see metadata ${change} during an outstanding worker read`, { timeout: 15_000 }, async t => {
  const f = fixture(2);
  const slow = sessionId(1), history = sessionId(2), added = sessionId(3);
  let notify!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { notify = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const close = await serveWorker(f, slow, async () => {
    if (++reads === 2) notify();
    await hold;
    return workerState("running", 1);
  });
  let closeCandidate: (() => Promise<void>) | undefined;
  ageRecords(t);
  try {
    writeRecord(f, slow, "running", 1);
    writeRecord(f, history, "exited", 1);
    const candidate = writeRecord(f, added, "running", 1);
    if (change === "repair") {
      setMetadata(f, candidate, "corrupt");
      closeCandidate = await serveWorker(f, added, () => workerState("running", 2));
    }
    const first = f.manager.list();
    const pending = f.manager.withSpriteSlot(sessionId(4), async () => assert.fail("The slot is full"));
    const rejected = assert.rejects(pending, /configured session limit/);
    await arrived;
    writeStatus(f, history, workerState("exited", 2));
    setMetadata(f, candidate, change === "repair" ? "readable" : "corrupt");
    if (change === "corrupt") writeStatus(f, added, { ...workerState("running", 1), workerPid: process.pid });
    const second = f.manager.list();
    release();
    const [before, after] = await Promise.all([first, second, rejected]);
    assert.equal(before.find(row => row.id === history)?.seq, 1);
    assert.equal(after.find(row => row.id === history)?.seq, 2);
    assert.equal(after.some(row => row.id === added), change === "repair");
  } finally {
    release();
    await closeCandidate?.();
    await close();
    t.mock.timers.reset();
    rmSync(f.root, { force: true, recursive: true });
  }
});
