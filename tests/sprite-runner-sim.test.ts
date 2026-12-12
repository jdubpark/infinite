import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SpriteLinkClient } from "../packages/host/src/sprites/link-client.js";
import {
  encodeLine, hostFrameSchema, JsonLines, MAX_LINE_BYTES, runnerFrameSchema, type HostFrame, type OutEvent,
} from "../packages/host/src/sprites/link-protocol.js";
import { RunnerStore } from "../packages/host/src/sprites/runner-store.js";

type Invariant = "ordered-input" | "durable-replay";
const start = { k: "started", pid: 12, cols: 80, rows: 25 } as const;
const lost = { k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" } as const;

function simulate(seed: number, mutant?: Invariant) {
  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const dir = mkdtempSync(join(tmpdir(), "sprite-sim-"));
  const log = join(dir, "out.jsonl");
  const expected: OutEvent[] = [];
  const received: number[] = [];
  let last = 0;
  let active = false;
  let store = new RunnerStore(dir);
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

  try {
    for (let step = 0; step < 350; step++) {
      const operation = step < 2 ? step : random(8);
      if (operation === 0) {
        const n = last + 1;
        store.accept({ k: "i", n, d: "YQ==" }, apply);
        last = n;
      } else if (operation === 1 || operation === 2) {
        const n = operation === 1 ? last : last + 2 + random(6);
        const frame = { k: "i", n, d: "Yg==" } as const;
        store.accept(frame, apply);
        if (mutant === "ordered-input" && n === last) apply(frame);
      } else if (operation === 3) restart();
      else if (operation === 4 && active) {
        append({ k: "x", code: random(8), signal: null, lost: false, tailComplete: true, drain: "skipped" });
      }
      if (!active) append(start);
      const text = Buffer.from(String(random(65536))).toString("base64");
      append({ k: "o", d: text });
      if (step === 1) {
        if (mutant === "durable-replay") {
          const data = readFileSync(log, "utf8").replace(/"d":"[^"]+"/, '"d":"YQ=="');
          writeFileSync(log, data);
        }
        restart();
      }
      const context = " seed=" + seed + " step=" + step;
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

test("Sprite input order and durable output survive replays, gaps, torn writes and restarts", t => {
  const seed = Number(process.env.SPRITE_RUNNER_SEED ?? 573);
  t.diagnostic("SPRITE_RUNNER_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  simulate(seed);
  for (const invariant of ["ordered-input", "durable-replay"] as const) {
    assert.throws(() => simulate(seed, invariant), new RegExp(invariant));
  }
});

test("a crash after a durable relaunch but before its acknowledgment cannot start another provider", () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-resume-"));
  const frame: HostFrame = { k: "relaunch", argv: ["provider"], n: 1 };
  let store = new RunnerStore(dir);
  try {
    store.append(start);
    store.append({ k: "x", code: 0, signal: null, lost: false, tailComplete: true, drain: "skipped" });
    assert.throws(() => store.accept(frame, () => {
      store.append(start);
      throw new Error("interrupted");
    }), /interrupted/);
    store.close();
    store = new RunnerStore(dir);
    assert.equal(store.accept(frame, () => assert.fail("repeated relaunch")), 1);
    assert.deepEqual([...store.after(2)].map(record => record.k), ["started", "x"]);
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
    outFrom: 0, open: () => stream,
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
