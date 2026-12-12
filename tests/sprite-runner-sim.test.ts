import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SpriteLinkClient, type SpriteLinkState } from "../packages/host/src/sprites/link-client.js";
import {
  encodeLine, hostFrameSchema, JsonLines, MAX_LINE_BYTES, runnerFrameSchema, type HostFrame, type OutEvent,
} from "../packages/host/src/sprites/link-protocol.js";
import { RunnerStore, type RunnerActions } from "../packages/host/src/sprites/runner-store.js";

type Invariant = "ordered-input" | "durable-replay" | "epoch-fence" | "terminal-size";
const start = { k: "started", pid: 12, cols: 80, rows: 25 } as const;
const lost = { k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" } as const;

async function simulate(seed: number, mutant?: Invariant) {
  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const dir = mkdtempSync(join(tmpdir(), "sprite-sim-"));
  const log = join(dir, "out.jsonl");
  const checkpoint = join(dir, "in.json");
  const expected: OutEvent[] = [];
  const received: number[] = [];
  let last = 0;
  let active = false;
  let store = new RunnerStore(dir);
  let epoch = 2;
  let size: { cols: number; rows: number } | undefined;
  store.acceptEpoch(epoch);
  const append = (event: OutEvent) => {
    store.append(event);
    expected.push(event);
    active = event.k !== "x";
  };
  const restart = () => {
    store.close();
    appendFileSync(log, '{"k":"o","n":' + (expected.length + 1));
    store = new RunnerStore(dir);
    if (active) expected.push(lost);
    active = false;
  };
  const apply = (frame: HostFrame) => { received.push(frame.n); };
  const actions = { apply, start: async () => start };

  try {
    for (let step = 0; step < 350; step++) {
      const operation = step < 2 ? step : random(8);
      if (operation === 0 || operation === 6) {
        const n = last + 1;
        if (operation === 6 || step === 0) {
          size = { cols: 1 + random(65535), rows: 1 + random(65535) };
          await store.accept([{ k: "z", n, ...size }], actions, () => {});
        } else await store.accept([{ k: "i", n, d: "YQ==" }], actions, () => {});
        last = n;
      } else if (operation === 1 || operation === 2) {
        const n = operation === 1 ? last : last + 2 + random(6);
        const frame = { k: "i", n, d: "Yg==" } as const;
        await store.accept([frame], actions, () => {});
        if (mutant === "ordered-input" && n === last) apply(frame);
      } else if (operation === 3) restart();
      else if (operation === 4 && active) {
        append({ k: "x", code: random(8), signal: null, lost: false, tailComplete: true, drain: "skipped" });
      } else if (operation === 5) {
        epoch += 1 + random(5);
        assert.ok(store.acceptEpoch(epoch), "epoch-fence");
      }
      if (!active) append(start);
      const text = Buffer.from(String(random(65536))).toString("base64");
      append({ k: "o", d: text });
      if (step === 1) {
        if (mutant === "durable-replay") {
          const data = readFileSync(log, "utf8").replace(/"d":"[^"]+"/, '"d":"YQ=="');
          writeFileSync(log, data);
        }
        if (mutant === "epoch-fence") writeFileSync(checkpoint, JSON.stringify({ lastApplied: last, size }));
        if (mutant === "terminal-size") writeFileSync(checkpoint, JSON.stringify({ lastApplied: last, epoch }));
        restart();
      }
      const context = " seed=" + seed + " step=" + step;
      assert.equal(store.acceptEpoch(epoch - 1), false, "epoch-fence" + context);
      assert.equal(store.acceptEpoch(epoch), true, "epoch-fence" + context);
      assert.deepEqual(store.lastSize, size, "terminal-size" + context);
      assert.equal(store.lastApplied, last, "ordered-input" + context);
      assert.deepEqual(received, Array.from({ length: last }, (_, i) => i + 1), "ordered-input" + context);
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
  for (const invariant of ["ordered-input", "durable-replay", "epoch-fence", "terminal-size"] as const) {
    await assert.rejects(simulate(seed, invariant), new RegExp(invariant));
  }
});

test("a premature relaunch leaves no intent or intermediate checkpoint in a batch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-batch-"));
  const store = new RunnerStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.acceptEpoch(2);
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
  assert.deepEqual(during, [{ epoch: 2, lastApplied: 0 }, { epoch: 2, lastApplied: 0 }]);
  assert.deepEqual(readCheckpoint(), { epoch: 2, lastApplied: 3 });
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
  let calls = 0;
  const client = new SpriteLinkClient({
    outFrom: 0, epoch: 1, open: () => stream,
    async onRecord() { started(); await blocked; },
    async onHook() { calls++; return { status: 204, type: "", body: "" }; },
  });
  t.after(() => { release(); client.close(); });
  stream.push(Buffer.from(
    encodeLine({ hello: { lastApplied: 0, pending: [] } }) +
    encodeLine({ ...start, n: 1, t: 1 }) +
    encodeLine({ k: "h", id: "cancel", path: "/hook/permission-check/1", body: "{}" }) +
    Array.from({ length: 64 }, (_, i) => encodeLine({ k: "o", n: i + 2, t: 2, d: "AAAA".repeat(MAX_LINE_BYTES / 256) })).join("") +
    encodeLine({ k: "hc", id: "cancel" }),
  ));
  await receiving;
  await nextTurn();
  assert.equal(calls, 0);
});

test("three rejections of one hello or input stop the client, and a new input has its own budget", { timeout: 10000 }, async t => {
  for (const rejectHello of [true, false]) {
    const events: SpriteLinkState[] = [];
    const attempts: number[] = [];
    const hello: unknown[] = [];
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
              stream.push(encodeLine({ hello: { lastApplied: firstAccepted ? 1 : 0, pending: [] } }));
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
    assert.deepEqual(hello[0], { v: 1, epoch: 4, outFrom: 0, inNext: 1 });
    assert.deepEqual(attempts, rejectHello ? [0, 0, 0] : [1, 1, 2, 2, 2]);
    assert.deepEqual(events, [...attempts.map(() => ({ state: "error", ...error })), { state: "failed", ...error }]);
    assert.throws(() => client.write("closed"), /closed/);
  }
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
          if (frame.hello) stream.push(encodeLine({ hello: { lastApplied: 0, pending: [] } }));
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
