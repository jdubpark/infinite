import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, fstatSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SpriteLinkClient, type SpriteLinkState } from "../packages/host/src/sprites/link-client.js";
import {
  encodeLine, hostFrameSchema, JsonLines, MAX_LINE_BYTES, runnerFrameSchema, type HostFrame, type OutEvent,
} from "../packages/host/src/sprites/link-protocol.js";
import { bootProvider, privateDirectory, providerAccount, providerCommand, providerEvents, readLaunch } from "../packages/host/src/sprites/runner-account.js";
import { RunnerStore, type RunnerActions } from "../packages/host/src/sprites/runner-store.js";
import { simulateWatchdog, WATCHDOG_MUTANTS } from "./fixtures/sprite-runner-watchdog-sim.js";

const start = { k: "started", pid: 12, cols: 80, rows: 25 } as const;
const lost = { k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" } as const;
const instance = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
type Batch = Parameters<RunnerStore["accept"]>;

const mutations = {
  "ordered-input": class extends RunnerStore {
    override accept([first]: Batch[0], actions: Batch[1], publish: Batch[2]) {
      return super.accept([first], actions, publish);
    }
  },
  "durable-replay": class extends RunnerStore {
    override *after(n: number) { yield* super.after(Math.min(n + 1, this.lastOut)); }
  },
  "epoch-fence": class extends RunnerStore {
    override acceptEpoch(epoch: number) { return super.acceptEpoch(epoch, instance(0)); }
  },
  "terminal-size": class extends RunnerStore {
    override accept(frames: Batch[0], actions: Batch[1], publish: Batch[2]) {
      return super.accept(frames.map(frame => frame.k === "z"
        ? { k: "i", d: "", n: frame.n } : frame), actions, publish);
    }
  },
};

async function simulate(seed: number, Store: typeof RunnerStore = RunnerStore) {
  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const dir = mkdtempSync(join(tmpdir(), "sprite-sim-"));
  const log = join(dir, "out.jsonl");
  const expected: OutEvent[] = [];
  const applied: HostFrame[] = [];
  const received: HostFrame[] = [];
  let last = 0;
  let active = false;
  let store = new Store(dir);
  let epoch = 2;
  let size: { cols: number; rows: number } | undefined;
  store.acceptEpoch(epoch, instance(epoch));
  const append = (event: OutEvent) => {
    store.append(event);
    expected.push(event);
    active = event.k !== "x";
  };
  const actions: RunnerActions = {
    apply(frame) { received.push(frame); },
    async start(argv) {
      if (argv[0] === "missing") throw new Error("could not execute provider");
      return start;
    },
  };
  try {
    for (let step = 0; step < 350; step++) {
      const context = " seed=" + seed + " step=" + step;
      const operation = step === 1 ? 0 : random(6);
      if (operation === 0) {
        store.close();
        appendFileSync(log, '{"k":"o","n":' + (expected.length + 1));
        store = new Store(dir);
        if (active) expected.push(lost);
        active = false;
      } else if (operation === 1 && active) {
        append({ k: "x", code: random(8), signal: null, lost: false, tailComplete: true, drain: "skipped" });
      } else if (operation === 2) {
        epoch += 1 + random(5);
        assert.ok(store.acceptEpoch(epoch, instance(epoch)), "epoch-fence" + context);
      } else if (operation === 3) {
        append({ ...lost, lost: false, failed: "start", error: "Sandbox changed" });
      }
      const batch: HostFrame[] = [];
      const length = step === 0 ? 4 : 1 + random(5);
      for (let i = 0; i < length; i++) {
        if (last && !random(3)) batch.push({ k: "i", n: last, d: "YQ==" });
        if (!random(4)) batch.push({ k: "i", n: last + 2 + random(5), d: "Yg==" });
        const n = ++last;
        const kind = step === 0 ? i : random(6);
        let frame: HostFrame;
        if (kind === 0) {
          size = { cols: 1 + random(65535), rows: 1 + random(65535) };
          frame = { k: "z", n, ...size };
        } else if (kind === 1) {
          frame = { k: "hr", n, id: String(n), status: 204, type: "", body: "" };
        } else if (kind === 2) {
          const fail = step !== 0 && random(3) === 0;
          frame = { k: "relaunch", n, argv: [fail ? "missing" : "provider"] };
          if (!active) {
            expected.push(fail ? { ...lost, lost: false, failed: "start", error: "Provider start failed" } : start);
            active = !fail;
          }
        } else if (kind === 3) frame = { k: "s", n, signal: "SIGWINCH" };
        else frame = { k: "i", n, d: "YQ==" };
        batch.push(frame);
        if (frame.k !== "relaunch") applied.push(frame);
      }
      const ack = await store.accept(batch, actions, () => {});
      if (active) append({ k: "o", d: Buffer.from(String(random(65536))).toString("base64") });
      assert.equal(store.acceptEpoch(epoch - 1, instance(epoch - 1)), false, "epoch-fence" + context);
      assert.equal(store.acceptEpoch(epoch, instance(epoch + 1)), false, "epoch-fence" + context);
      assert.equal(store.acceptEpoch(epoch, instance(epoch)), true, "epoch-fence" + context);
      assert.equal(ack, last, "ordered-input" + context);
      assert.equal(store.lastApplied, last, "ordered-input" + context);
      assert.deepEqual(store.lastSize, size, "terminal-size" + context);
      assert.deepEqual(received, applied, "ordered-input" + context);
      assert.equal(store.lastOut, expected.length, "durable-replay" + context);
      const from = step <= 1 || step === 349 ? 0 : random(expected.length + 1);
      const replay = [...store.after(from)].map(({ t, ...record }) => {
        assert.ok(Number.isSafeInteger(t) && t > 0, "durable-replay" + context);
        return record;
      });
      assert.deepEqual(replay, expected.slice(from).map((event, i) => ({ ...event, n: from + i + 1 })), "durable-replay" + context);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Sprite input order, epoch and durable output survive replays, gaps, torn writes and restarts", async t => {
  const seed = Number(process.env.SPRITE_RUNNER_SEED ?? 573);
  t.diagnostic("SPRITE_RUNNER_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  await simulate(seed);
  for (const [invariant, mutant] of Object.entries(mutations)) {
    await assert.rejects(simulate(seed, mutant), new RegExp(invariant + " seed="));
  }
});

test("Sprite v3 watchdog grants, wake grace, truthful drain and post-expiry relaunch refusal hold under seeded faults", async t => {
  const seed = Number(process.env.SPRITE_RUNNER_SEED ?? 573);
  t.diagnostic("SPRITE_RUNNER_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  await simulateWatchdog(seed);
  for (const mutant of WATCHDOG_MUTANTS) {
    await assert.rejects(simulateWatchdog(seed, mutant), new RegExp(mutant + " seed="));
  }
});

test("root requires the agent account, checks both paths above the leaf and leaves the workspace change to the child", t => {
  const cwd = mkdtempSync(join(tmpdir(), "sprite work-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const user = { uid: 123, gid: 456, name: "agent", home: cwd };
  for (const launch of [{}, { testOwnAccount: true }, { testOwnAccount: true, user }] as const) {
    assert.throws(() => providerAccount(0, launch), /requires a separate Sprite provider account/);
  }
  assert.throws(() => privateDirectory(join(cwd, "runner"), 0), /root-controlled/);
  assert.throws(() => readLaunch(join(cwd, "config.json"), 0), /root-controlled/);
  const command = providerCommand(providerAccount(0, { user }), cwd, [
    process.execPath, "-e", "console.log(JSON.stringify([process.cwd(), ...process.argv.slice(1)]))", "two words", "$0",
  ]);
  assert.deepEqual(command.options, { cwd: "/", uid: user.uid, gid: user.gid });
  const child = spawnSync(command.file, command.args, { cwd: command.options.cwd, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [cwd, "two words", "$0"]);
});

test("a compliant root chain admits private files and a single unsafe ancestor blocks both reads and attachment", t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "launch.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  const alias = join(dir, "link");
  symlinkSync(dir, alias);
  const link = lstatSync(alias);
  assert.ok(link.isSymbolicLink());
  const safe = { uid: 0, mode: 0o755, isDirectory: () => true };
  let parent = safe;
  let leaf = { uid: 0, mode: 0o600, isFile: () => true };
  const fs = {
    lstat(path: string) {
      if (path === dir) return { ...safe, mode: 0o700 };
      return path === dirname(dir) ? parent : safe;
    },
    fstat(fd: number) {
      assert.ok(fstatSync(fd).isFile());
      return leaf;
    },
  };
  assert.equal(privateDirectory(dir, 0, false, fs), dir);
  assert.deepEqual(readLaunch(file, 0, fs), {});
  for (const change of [{ uid: 1 }, { mode: 0o775 }, { mode: 0o757 }, { isDirectory: () => link.isDirectory() }]) {
    parent = { ...safe, ...change };
    assert.throws(() => privateDirectory(dir, 0, false, fs), /root-controlled/);
    assert.throws(() => readLaunch(file, 0, fs), /root-controlled/);
  }
  parent = safe;
  for (const change of [{ uid: 1 }, { mode: 0o640 }, { isFile: () => false }]) {
    leaf = { uid: 0, mode: 0o600, isFile: () => true, ...change };
    assert.throws(() => readLaunch(file, 0, fs), /private Sprite launch file/);
  }
});

test("provider output before boot returns follows started in both the live stream and replay", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-early-"));
  let store = new RunnerStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const events = providerEvents(store);
  const output = { k: "o" as const, d: "YWJj" };
  await bootProvider(store, ["provider"], undefined, async () => {
    events.emit(output);
    await nextTurn();
    return start;
  });
  const live: number[] = [];
  events.bind(record => live.push(record.n));
  events.emit(lost);
  assert.deepEqual(live, [2, 3]);
  store.close();
  store = new RunnerStore(dir);
  assert.deepEqual([...store.after(0)].map(({ n, t, ...event }) => event), [start, output, lost]);
});

test("lockdown gates the first launch, a restart with history and every retry under one start deadline", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-boot-"));
  let store = new RunnerStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const attempts: { remaining: number; deadline: number }[] = [];
  const modes: (string | undefined)[] = [];
  const starts: number[] = [];
  let deny = true;
  const boot = () => bootProvider(store, ["provider"], {
    async lockdown(deadline, mode) {
      modes.push(mode);
      attempts.push({ remaining: deadline - performance.now(), deadline });
      if (deny) throw new Error("private diagnostics");
    },
  }, async (_argv, deadline) => {
    starts.push(deadline);
    return start;
  });
  const first = await boot();
  const retry = (n: number, start: RunnerActions["start"]) => store.accept(
    [{ k: "relaunch", n, argv: ["provider"] }], { start, apply() {} }, () => {},
  );
  assert.equal(await retry(1, first), 1);
  store.close();
  store = new RunnerStore(dir);
  const resumed = await boot();
  assert.deepEqual(starts, []);
  assert.deepEqual([...store.after(0)].map(({ n, t, ...event }) => event), Array(3).fill({
    k: "x", code: null, signal: null, lost: false, tailComplete: false, drain: "skipped",
    failed: "start", error: "Sandbox lockdown failed",
  }));
  deny = false;
  assert.equal(await retry(2, resumed), 2);
  assert.equal(attempts.length, 4);
  assert.deepEqual(modes, ["fork", "normal", "fork", "normal"]);
  assert.deepEqual(starts, [attempts[3].deadline]);
  for (const attempt of attempts) {
    assert.ok(attempt.remaining > 0 && attempt.remaining <= 10000);
  }
  assert.deepEqual([...store.after(3)].map(record => record.k), ["started"]);
});

test("a premature relaunch leaves no intent or intermediate checkpoint in a batch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-batch-"));
  const store = new RunnerStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.acceptEpoch(2, instance(2));
  store.append(start);
  const readCheckpoint = () => JSON.parse(readFileSync(join(dir, "in.json"), "utf8"));
  const during: unknown[] = [];
  const ack = await store.accept([
    { k: "i", n: 1, d: "YQ==" },
    { k: "relaunch", n: 2, argv: ["premature"] },
    { k: "i", n: 3, d: "Yg==" },
  ], {
    start: async () => start,
    apply() { during.push(readCheckpoint()); },
  }, () => assert.fail("A running provider cannot relaunch"));
  assert.deepEqual(during, [{ epoch: 2, instance: instance(2), lastApplied: 0 }, { epoch: 2, instance: instance(2), lastApplied: 0 }]);
  assert.deepEqual(readCheckpoint(), { epoch: 2, instance: instance(2), lastApplied: 3 });
  assert.equal(ack, 3);
});

test("a crash after a durable relaunch but before its acknowledgment cannot start another provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-resume-"));
  const frame: HostFrame = { k: "relaunch", argv: ["provider"], n: 1 };
  let store = new RunnerStore(dir);
  try {
    store.append(start);
    store.append({ k: "x", code: 0, signal: null, lost: false, tailComplete: true, drain: "skipped" });
    let starts = 0;
    const actions = { async start() { starts++; return start; }, apply() {} };
    await assert.rejects(store.accept([frame], actions, () => { throw new Error("interrupted"); }), /interrupted/);
    store.close();
    store = new RunnerStore(dir);
    assert.equal(await store.accept([frame], actions, () => {}), 1);
    assert.equal(starts, 1);
    assert.deepEqual([...store.after(2)].map(record => record.k), ["started", "x"]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a throwing start records one redacted failure and the rest of the batch still applies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-failure-"));
  let store = new RunnerStore(dir);
  try {
    store.append(start);
    store.append(lost);
    const applied: number[] = [];
    const published: OutEvent[] = [];
    const actions: RunnerActions = {
      async start() { throw new Error("sensitive " + "x".repeat(300)); },
      apply(frame) {
        applied.push(frame.n);
        if (frame.n < 5) throw new Error("closed terminal");
      },
    };
    const batch: HostFrame[] = [
      { k: "relaunch", n: 1, argv: ["provider"] },
      { k: "i", n: 2, d: "YQ==" },
      { k: "s", n: 3, signal: "SIGTERM" },
      { k: "z", n: 4, cols: 98, rows: 29 },
      { k: "i", n: 5, d: "Yg==" },
    ];
    assert.equal(await store.accept(batch, actions, record => published.push(record)), 5);
    assert.deepEqual(applied, [2, 3, 4, 5]);
    assert.equal(published.length, 1);
    const [failure] = published;
    assert.ok(failure.k === "x" && failure.failed === "start" && failure.error);
    assert.ok(failure.error.length <= 200);
    assert.doesNotMatch(failure.error, /sensitive/);
    assert.equal(failure.code, null);
    assert.equal(failure.signal, null);
    store.close();
    store = new RunnerStore(dir);
    assert.equal(store.lastApplied, 5);
    assert.deepEqual([...store.after(2)], published);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Sprite frames split at any byte, including inside UTF-8, and reject malformed or oversized lines", () => {
  const request = { k: "h", id: "one", path: "/hook/claude", body: "π\ntext" } as const;
  const encoded = Buffer.from(encodeLine(request) + encodeLine({ ack: 7 }));
  const lines = new JsonLines();
  const decoded = [...encoded].flatMap(byte => [...lines.push(Buffer.of(byte))]).map(value => runnerFrameSchema.parse(value));
  lines.finish();
  assert.deepEqual(decoded, [request, { ack: 7 }]);
  for (const invalid of [Buffer.from("oops\n"), Buffer.of(34, 255, 34, 10), Buffer.alloc(MAX_LINE_BYTES + 1, 97)]) {
    assert.throws(() => [...new JsonLines().push(invalid)]);
  }
  const incomplete = new JsonLines();
  assert.deepEqual([...incomplete.push(Buffer.from("{}"))], []);
  assert.throws(() => incomplete.finish(), /Unterminated/);
  assert.throws(() => encodeLine({ ...request, body: "π".repeat(MAX_LINE_BYTES / 2) }), /too long/);
  assert.throws(() => hostFrameSchema.parse({ n: 1, k: "i", d: "bad base64" }));
  assert.throws(() => hostFrameSchema.parse({ n: 0, k: "z", cols: 20, rows: 15 }));
  assert.throws(() => hostFrameSchema.parse({ n: 1, k: "s", signal: "SIGINFO" }));
  assert.throws(() => hostFrameSchema.parse({ n: 1, k: "s", signal: "SIGABRT" }));
  assert.throws(() => runnerFrameSchema.parse({ ack: -1 }));
});

test("a buffered cancellation wins before hook dispatch even at the output backpressure limit", { timeout: 10000 }, async t => {
  const stream = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
  let release!: () => void;
  let started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const receiving = new Promise<void>(resolve => { started = resolve; });
  const calls: string[] = [];
  let dispatched!: () => void;
  const sent = new Promise<void>(resolve => { dispatched = resolve; });
  const client = new SpriteLinkClient({
    outFrom: 0, epoch: 1, open: () => stream,
    async onRecord() { started(); await blocked; },
    async onHook({ id }) { calls.push(id); dispatched(); return { status: 204, type: "", body: "" }; },
  });
  t.after(() => { release(); client.close(); });
  stream.push(Buffer.from(
    encodeLine({ hello: { v: 2, lastApplied: 0, pending: [] } }) +
    encodeLine({ ...start, n: 1, t: 1 }) +
    encodeLine({ k: "h", id: "cancel", path: "/hook/permission-check/1", body: "{}" }) +
    Array.from({ length: 64 }, (_, i) => encodeLine({ k: "o", n: i + 2, t: 2, d: "AAAA".repeat(MAX_LINE_BYTES / 256) })).join(""),
  ));
  await receiving;
  stream.push(Buffer.from(
    encodeLine({ k: "hc", id: "cancel" }) +
    encodeLine({ k: "h", id: "live", path: "/hook/team-report", body: "{}" }),
  ));
  await nextTurn();
  assert.deepEqual(calls, []);
  release();
  await sent;
  await nextTurn();
  assert.deepEqual(calls, ["live"]);
});

test("three rejections of one hello or input stop the client, and a new input has its own budget", { timeout: 10000 }, async t => {
  for (const rejectHello of [true, false]) {
    const events: SpriteLinkState[] = [];
    const attempts: number[] = [];
    const hello: { instance: string }[] = [];
    let firstAccepted = false;
    let done!: () => void;
    const failed = new Promise<void>(resolve => { done = resolve; });
    const error = { code: "frame", message: "Frame rejected" };
    const client = new SpriteLinkClient({
      epoch: 4, outFrom: 0,
      open() {
        let rejected = false;
        const stream = new Duplex({
          read() {},
          write(chunk, _encoding, callback) {
            const frame = JSON.parse(chunk.toString());
            if (frame.hello) hello.push(frame.hello);
            if (!rejected && !rejectHello && frame.hello) {
              stream.push(encodeLine({ hello: { v: 2, lastApplied: firstAccepted ? 1 : 0, pending: [] } }));
            } else if (!rejected && frame.n === 1 && attempts.length === 2) {
              firstAccepted = true;
              stream.push(encodeLine({ ack: 1 }));
            } else if (!rejected) {
              rejected = true;
              attempts.push(frame.n ?? 0);
              stream.push(encodeLine({ e: error }));
            }
            callback();
          },
        });
        return stream;
      },
      onRecord() {},
      async onHook() { throw new Error("Unexpected hook"); },
      onState(event) {
        if (event.state === "error" || event.state === "failed") events.push(event);
        if (event.state === "failed") done();
      },
    });
    t.after(() => client.close());
    client.write("one");
    client.write("two");
    await failed;
    assert.match(hello[0].instance, /^[0-9a-f-]{36}$/);
    assert.deepEqual(hello[0], { v: 2, epoch: 4, instance: hello[0].instance, outFrom: 0, inNext: 1 });
    for (const frame of hello) assert.equal(frame.instance, hello[0].instance);
    assert.deepEqual(attempts, rejectHello ? [0, 0, 0] : [1, 1, 2, 2, 2]);
    assert.deepEqual(events, [...attempts.map(() => ({ state: "error", ...error })), { state: "failed", ...error }]);
    assert.throws(() => client.write("closed"), /closed/);
  }
});

test("missing and incompatible welcome versions reject the link before any queued input or hooks", { timeout: 10000 }, async t => {
  const events: string[] = [];
  const versions = [undefined, 1, 3];
  let done!: () => void;
  const failed = new Promise<void>(resolve => { done = resolve; });
  const client = new SpriteLinkClient({
    epoch: 1, outFrom: 0,
    open() {
      return new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          assert.equal(JSON.parse(chunk.toString()).hello.v, 2);
          this.push(JSON.stringify({ hello: { v: versions.shift(), lastApplied: 0, pending: [] } }) + "\n");
          callback();
        },
      });
    },
    onRecord() { assert.fail("unexpected output"); },
    async onHook() { throw new Error("unexpected hook"); },
    onState(event) {
      assert.notEqual(event.state, "up");
      if (event.state === "error" || event.state === "failed") events.push(event.code);
      if (event.state === "failed") done();
    },
  });
  t.after(() => client.close());
  client.write("queued");
  await failed;
  assert.deepEqual(events, Array(4).fill("version"));
  assert.deepEqual(versions, []);
});

test("the client pings a quiet link and reconnects after inbound silence", { timeout: 10000 }, async t => {
  const pings: number[] = [];
  const streams: Duplex[] = [];
  let ready!: () => void;
  const reconnected = new Promise<void>(resolve => { ready = resolve; });
  const client = new SpriteLinkClient({
    epoch: 1, outFrom: 0, pingMs: 20, silenceMs: 300,
    open() {
      const stream = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          const frame = JSON.parse(chunk.toString());
          if (frame.hello) stream.push(encodeLine({ hello: { v: 2, lastApplied: 0, pending: [] } }));
          else if (frame.p) pings.push(frame.p);
          callback();
        },
      });
      streams.push(stream);
      return stream;
    },
    onRecord() {},
    async onHook() { throw new Error("Unexpected hook"); },
    onState(event) {
      if (event.state === "up" && streams.length > 1) ready();
    },
  });
  t.after(() => client.close());
  await reconnected;
  assert.ok(streams[0].destroyed);
  assert.ok(pings.length && pings.every(p => Number.isSafeInteger(p) && p > 0));
});

test("an answer key is written at once or not at all, while ordinary input still queues behind a held stream", { timeout: 10000 }, async t => {
  const written: string[] = [];
  const numbered: number[] = [];
  let hold = false;
  let release!: () => void;
  const stream = new Duplex({
    read() {},
    writableHighWaterMark: 1,
    write(chunk, _encoding, done) {
      const frame = JSON.parse(chunk.toString());
      if (frame.hello) stream.push(encodeLine({ hello: { v: 2, lastApplied: 0, lastOut: 0, pending: [] } }));
      else written.push(Buffer.from(frame.d, "base64").toString());
      if (hold) release = done;
      else done();
    },
  });
  const client = new SpriteLinkClient({
    epoch: 1, outFrom: 0, open: () => stream,
    onRecord() {},
    async onHook() { throw new Error("Unexpected hook"); },
  });
  t.after(() => client.close());
  while (client.answerGeneration === undefined) await nextTurn();
  const generation = client.answerGeneration;
  const answerKey = () => {
    if (client.answerGeneration === generation && client.writesNow) client.write("\r", { numbered(n) { numbered.push(n); }, applied() {} });
  };

  hold = true;
  client.write("typed");
  client.write("queued");
  assert.deepEqual(written, ["typed"]);
  assert.deepEqual([client.answerGeneration, client.writesNow], [generation, false]);
  answerKey();
  assert.deepEqual(numbered, [], "an answer key was queued behind a frame the link had not written");
  hold = false;
  release();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(written, ["typed", "queued"]);
  assert.deepEqual([client.answerGeneration, client.writesNow], [generation, true]);
  answerKey();
  assert.deepEqual(written, ["typed", "queued", "\r"]);
  assert.deepEqual(numbered, [3]);
});
