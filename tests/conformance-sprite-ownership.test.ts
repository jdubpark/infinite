import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import headless from "@xterm/headless";
import { checkTrace, type Scenario } from "../packages/host/src/conformance/check.js";
import {
  SPRITE_OWNERSHIP_VOCABULARY,
  SPRITE_RECOVER_EXIT_REASONS,
} from "../packages/host/src/conformance/sprite-ownership-machine.js";
import { MemoryTraceSink, traceHash, type TraceStep } from "../packages/host/src/conformance/trace.js";
import { startHookServer } from "../packages/host/src/hooks.js";
import { socketPath } from "../packages/host/src/ipc.js";
import { bootId } from "../packages/host/src/process-census.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SpritePty } from "../packages/host/src/sprites/member-pty.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import type { SpritesApi } from "../packages/host/src/sprites/types.js";
import { lookupExistingReceipt, SpriteInputs, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
import { restoreSprite } from "../packages/host/src/sprites/worker-recording.js";
import { workerGone } from "../packages/host/src/sprites/worker-resume-state.js";
import { inventoryRuntimeProcesses } from "../packages/host/src/team-retirement.js";
import { TerminalSnapshots } from "../packages/host/src/terminal-snapshot.js";
import type { Event } from "../packages/host/src/types.js";
import { Journal, writeSealed } from "../packages/host/src/vault.js";
import { renumber } from "./fixtures/conformance-builders.js";
import {
  assertFail,
  assertPass,
  createSpriteHarness,
  makeBootstrap,
  mulberry32,
  peerStream,
  runInputCrashTrace,
  runReplayWithHook,
} from "./fixtures/conformance-sprite-harness.js";

const DEFAULT_SEEDS = 12;
const ONLY = process.env.CONFORMANCE_SPRITE_SEED;
const COUNT = Number(process.env.CONFORMANCE_SPRITE_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.CONFORMANCE_SPRITE_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "CONFORMANCE_SPRITE_* take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

test("SS1, SS2, SS3, SS4, SS5, and SpriteSweep session ID alignment", async t => {
  {
    const h = createSpriteHarness();
    const hookServer = await startHookServer({ token: "hook-tok", onError() {}, onPayload() {} });
    t.after(() => hookServer.close());
    try {
      const currentBoot = bootId();
      h.sink.harness("sprite-ownership", h.sessionId, "sprite.process-observed", { pid: 2147483647, boot: traceHash(currentBoot), born: "dead", alive: false });
      h.sink.harness("sprite-ownership", h.sessionId, "sprite.org-observed", { name: h.name, present: true });
      await runReplayWithHook(h, hookServer.url, "hook-tok", "hello", "hello world");
      if (currentBoot !== "unsupported") {
        assert.equal(h.sink.jsonl().includes(currentBoot), false, "raw bootId must not appear in trace output");
      }
      assertPass(h.sink.steps(), {
        name: "SS1",
        machine: "sprite-ownership",
        outcome: "terminal",
        required: [
          { kind: "sprite.lock", where: { held: true } },
          { kind: "sprite.answering", where: { answering: false } },
          { kind: "sprite.census", where: { gone: true } },
          { kind: "sprite.lookup", where: { result: "present-owned" } },
          { kind: "sprite.reserve" },
          { kind: "sprite.spawn", where: { resume: true } },
          { kind: "sprite.starting" },
          { kind: "sprite.journal-observed" },
          { kind: "sprite.replay", where: { result: "match" } },
          { kind: "sprite.admit" },
          { kind: "sprite.attached" },
          { kind: "sprite.stable" },
          { kind: "sprite.unlock" },
        ],
      }, "SS1");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness();
    const sockPath = socketPath(h.socketTarget, h.sessionId);
    const server = createNetServer(conn => {
      conn.once("data", () => {
        conn.end(`${JSON.stringify({ ok: true, result: { status: "running" } })}\n`);
      });
    });
    await new Promise<void>(resolve => server.listen(sockPath, resolve));
    t.after(() => server.close());
    try {
      const recovery = h.makeRecovery(async () => { assert.fail("should not spawn"); });
      await recovery.detect(h.sessionId);
      assertPass(h.sink.steps(), {
        name: "SS2",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.answering", where: { answering: true } },
          { kind: "sprite.recover-exit", where: { reason: "answering" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }],
      }, "SS2");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness({ goneResult: false });
    try {
      const recovery = h.makeRecovery(async () => { assert.fail("should not spawn"); });
      await recovery.detect(h.sessionId);
      assertPass(h.sink.steps(), {
        name: "SS3",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.census", where: { gone: false } },
          { kind: "sprite.recover-exit", where: { reason: "census-alive" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }],
      }, "SS3");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness({ spritePresent: false });
    try {
      h.sink.harness("sprite-ownership", h.sessionId, "sprite.org-observed", { name: h.name, present: false });
      const recovery = h.makeRecovery(async () => { assert.fail("should not spawn"); });
      await recovery.detect(h.sessionId);
      assertPass(h.sink.steps(), {
        name: "SS4",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [
          { kind: "sprite.lookup", where: { result: "absent" } },
          { kind: "sprite.absent-confirmed" },
          { kind: "sprite.absent-recorded" },
          { kind: "sprite.recover-exit", where: { reason: "absent" } },
        ],
        forbidden: [{ kind: "sprite.reserve" }, { kind: "sprite.spawn" }],
      }, "SS4");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness({ spritePresent: false });
    try {
      const sweep = new SpriteSweep(
        h.sprites.config as unknown as ConstructorParameters<typeof SpriteSweep>[0],
        h.ledger,
        h.api as unknown as SpritesApi,
        h.ownerLabel,
        Date.now,
        () => false,
        (target, missing) => h.memberWork.reconcile(target, missing),
        h.sink,
        target => h.memberWork.sessionIdFor(target),
      );
      await sweep.sweep();
      const lookup = h.sink.steps().find(st => st.kind === "sprite.lookup");
      const absent = h.sink.steps().find(st => st.kind === "sprite.absent-recorded");
      assert.equal(lookup?.entity, h.sessionId);
      assert.equal(absent?.entity, h.sessionId);
      assertPass(h.sink.steps(), {
        name: "sweep-absent",
        machine: "sprite-ownership",
        outcome: "terminal",
        required: [
          { kind: "sprite.lookup", where: { attempt: 0, result: "absent" } },
          { kind: "sprite.absent-recorded", where: { name: h.name } },
        ],
      }, "sweep-absent");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness({ goneResult: false });
    try {
      let entered!: () => void;
      let release!: () => void;
      const inLock = new Promise<void>(resolve => { entered = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const first = h.makeRecovery(async () => {}, async () => {
        entered();
        await hold;
        return false;
      });
      const second = h.makeRecovery(async () => {}, async () => false);
      const p1 = first.detect(h.sessionId);
      await inLock;
      await second.detect(h.sessionId);
      release();
      await p1;
      assertPass(h.sink.steps(), {
        name: "SS5",
        machine: "sprite-ownership",
        outcome: "early-refusal",
        required: [{ kind: "sprite.lock", where: { held: false } }],
        forbidden: [{ kind: "sprite.reserve" }],
      }, "SS5");
    } finally { h.close(); }
  }
});

test("SS6, SS7, SS8, SS9, SS10, and restoreSprite abandoned-epoch regression", async t => {
  {
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-reserve");
      assert.equal(h.starts.read()?.phase, "reserved");
      assert.equal(h.starts.read()?.epoch, 2);
      assert.equal(h.starts.read()?.worker, undefined);
      assert.equal(h.retry.read().infrastructure, 0);
      h.sink.harness("host", "host", "host.crash", { point: "after-reserve" });
      h.sink.harness("host", "host", "host.restart", {});
      const second = h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      });
      await second.detect(h.sessionId);
      const steps = renumber([...child.steps, ...h.sink.steps()]);
      assertPass(steps, {
        name: "SS6",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [
          { kind: "sprite.reserve", where: { epoch: 2 } },
          { kind: "host.crash", where: { point: "after-reserve" } },
          { kind: "host.restart" },
          { kind: "sprite.census", where: { basis: "no-identity" } },
          { kind: "sprite.reserve", where: { fromEpoch: 2, epoch: 3 } },
        ],
        forbidden: [{ kind: "sprite.spawn", where: { epoch: 2 } }],
      }, "SS6");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-spawn");
      assert.ok(child.capturedInput);
      assert.equal(h.starts.read()?.phase, "reserved");
      assert.equal(h.starts.read()?.epoch, 2);
      assert.equal(h.starts.read()?.worker, undefined);
      assert.equal(h.retry.read().infrastructure, 0);
      h.sink.harness("host", "host", "host.crash", { point: "after-spawn" });
      h.sink.harness("host", "host", "host.restart", {});
      const second = h.makeRecovery(async input => {
        await assert.rejects(
          h.starts.starting(process.pid, {
            sprite: child.capturedInput!.sprite,
            profile: child.capturedInput!.profile,
            attention: { hooks: child.capturedInput!.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
          }),
          /start changed/,
        );
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      });
      await second.detect(h.sessionId);
      const steps = renumber([...child.steps, ...h.sink.steps()]);
      assertPass(steps, {
        name: "SS7",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [
          { kind: "sprite.spawn", where: { epoch: 2 } },
          { kind: "host.crash", where: { point: "after-spawn" } },
          { kind: "host.restart" },
          { kind: "sprite.reserve", where: { epoch: 3 } },
          { kind: "sprite.starting-refused", where: { epoch: 2 } },
        ],
        forbidden: [{ kind: "sprite.write", where: { epoch: 2 } }],
      }, "SS7");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness();
    const terminal = new headless.Terminal({ allowProposedApi: true });
    t.after(() => terminal.dispose());
    try {
      const journal = new Journal(join(h.sessionDir, "events"), h.key, h.sessionId);
      journal.append("lifecycle", { status: "running", spritePid: 42 });
      h.setStatus({ seq: journal.seq, spriteEpoch: 1, spriteOutSeq: 1 });
      const plan = { profile: { command: "claude", args: [] }, hooks: { claude: true, codex: false } };
      h.starts.reserve(undefined, 2, plan);
      h.starts.reserve(h.starts.read(), 3, plan);
      const boot3 = makeBootstrap(h, 3, 1);
      await h.starts.starting(process.pid, { sprite: boot3.sprite, profile: boot3.profile, attention: boot3.attention });
      const restored = await restoreSprite(boot3, h.sessionDir, journal, terminal, new TerminalSnapshots(terminal), () => "", h.sink);
      assert.ok(restored);
      assert.equal(restored.state.spriteEpoch, 3);
      assert.equal(restored.state.spriteOutSeq, 1);
      await assert.rejects(
        restoreSprite(makeBootstrap(h, 2, 1), h.sessionDir, journal, terminal, new TerminalSnapshots(terminal), () => "", h.sink),
        /does not own this Sprite resume/,
      );
      await assert.rejects(
        restoreSprite(makeBootstrap(h, 1, 1), h.sessionDir, journal, terminal, new TerminalSnapshots(terminal), () => "", h.sink),
        /cursors do not match/,
      );
    } finally { h.close(); }
  }
  {
    const sink = new MemoryTraceSink();
    const sess = "sess-ss8";
    const p = peerStream();
    let done!: () => void;
    const ended = new Promise<void>(resolve => { done = resolve; });
    sink.harness("sprite-ownership", sess, "sprite.journal-observed", { epoch: 2, outSeq: 1, bytes: 8 });
    const pty = new SpritePty(
      { name: "spr-8", dir: runnerDirectory("m"), epoch: 2, token: "t", apiUrl: "https://example.invalid", apiVersion: "1", resume: true },
      { url: "", token: "t", teamRunId: "r", channelRun: () => 1 },
      { started() {}, async flush() {}, checkpoint() {}, connected() {}, link() {}, missing() { done(); } },
      () => p.stream,
      { from: Date.now(), pendingOutput: "expected" },
      sink,
      sess,
    );
    await p.read();
    p.send({ hello: { v: 2, lastApplied: 0, pending: [] } }, { k: "o", n: 1, t: 1, d: Buffer.from("mismatch").toString("base64") });
    await ended;
    pty.close();
    assertPass(sink.steps(), {
      name: "SS8",
      machine: "sprite-ownership",
      outcome: "terminal",
      required: [
        { kind: "sprite.replay", where: { result: "mismatch" } },
        { kind: "sprite.missing", where: { reason: "mismatch" } },
      ],
      forbidden: [{ kind: "sprite.admit", where: { epoch: 2 } }],
    }, "SS8");
  }
  {
    for (const [name, lastApplied, expectedState] of [["SS9", 4, "uncertain"], ["SS10", 5, "delivered"]] as const) {
      const sink = await runInputCrashTrace(`sess-${name}`, "req-in-1", 5, lastApplied);
      assertPass(sink.steps(), {
        name,
        machine: "sprite-ownership",
        outcome: name === "SS9" ? "crash-cut" : "terminal",
        required: name === "SS9"
          ? [
              { kind: "sprite.input-intent" },
              { kind: "sprite.input-send" },
              { kind: "host.crash", where: { point: "after-input-intent" } },
              { kind: "host.restart" },
              { kind: "sprite.input-restored", where: { state: "uncertain" } },
              { kind: "sprite.input-welcome", where: { state: "uncertain", retired: true } },
            ]
          : [
              { kind: "sprite.runner-observed" },
              { kind: "sprite.input-welcome", where: { state: expectedState, final: true } },
            ],
        forbidden: [{ kind: "sprite.input-send", where: { requestId: "req-in-1" }, maxCount: 1 }],
      }, name);
    }
  }
});

test("Red mutants M-SO1 through M-SO8c and tightened census/reserve/replay/input checks", async t => {
  {
    const h = createSpriteHarness();
    try {
      const recovery = h.makeRecovery(async input => {
        const saved = h.starts.read()!;
        writeSealed(join(h.sessionDir, "sprite-worker.sealed"), h.key, `${h.sessionId}:sprite-worker`, { ...saved, epoch: input.sprite.epoch - 1 });
        await h.starts.starting(process.pid, {
          sprite: { ...input.sprite, epoch: input.sprite.epoch - 1 },
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      });
      await recovery.detect(h.sessionId);
      assertFail(h.sink.steps(), { name: "M-SO2", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.starting" }] }, "StateMismatch", "SO2", "M-SO2");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness({ goneResult: true });
    try {
      const rows = await inventoryRuntimeProcesses();
      const self = rows.find(r => r.pid === process.pid)!;
      h.setStatus({ workerPid: process.pid });
      h.sink.harness("sprite-ownership", h.sessionId, "sprite.process-observed", {
        pid: process.pid,
        boot: traceHash(bootId()),
        born: traceHash(self.born),
        alive: true,
      });
      const recovery = h.makeRecovery(async () => {});
      await recovery.detect(h.sessionId);
      assertFail(h.sink.steps(), { name: "M-SO4", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.reserve" }] }, "ForbiddenTransition", "SO4", "M-SO4");
    } finally { h.close(); }
  }
  {
    const h = createSpriteHarness();
    try {
      let oldPeer!: ReturnType<typeof peerStream>;
      let oldPty!: SpritePty;
      let oldWrote!: () => void;
      const oldWriteDone = new Promise<void>(resolve => { oldWrote = resolve; });
      const recovery1 = h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
        oldPeer = peerStream();
        oldPty = new SpritePty(
          input.sprite,
          { url: "", token: "t", teamRunId: h.runId, channelRun: () => 1 },
          { started() {}, async flush() {}, checkpoint() { oldWrote(); }, connected() {}, link() {}, missing() {} },
          () => oldPeer.stream,
          undefined,
          h.sink,
          h.sessionId,
          process.pid,
        );
        oldPty.onData(() => {});
        oldPty.onExit(() => {});
        await oldPeer.read();
        oldPeer.send({ hello: { v: 2, lastApplied: 0, pending: [] } });
        h.starts.attached(input.sprite.epoch);
        h.starts.stable(input.sprite.epoch);
      });
      await recovery1.detect(h.sessionId);
      const recovery2 = h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      }, async () => true);
      await recovery2.detect(h.sessionId);
      oldPeer.send({ k: "o", n: 2, t: 2, d: Buffer.from("stale").toString("base64") });
      await oldWriteDone;
      oldPty.close();
      assertFail(h.sink.steps(), { name: "M-SO6", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.write" }] }, "AuthorityStale", "SO6", "M-SO6");
    } finally { h.close(); }
  }
  {
    const sink = new MemoryTraceSink();
    const sess = "sess-mso7a";
    sink.harness("sprite-ownership", sess, "sprite.journal-observed", { epoch: 2, outSeq: 1, bytes: 10 });
    const p = peerStream();
    const pty = new SpritePty(
      { name: "spr-7a", dir: runnerDirectory("m"), epoch: 2, token: "t", apiUrl: "https://example.invalid", apiVersion: "1", resume: true },
      { url: "", token: "t", teamRunId: "r", channelRun: () => 1 },
      { started() {}, async flush() {}, checkpoint() {}, connected() {}, link() {}, missing() {} },
      () => p.stream,
      { from: Date.now(), pendingOutput: "short" },
      sink,
      sess,
    );
    pty.close();
    assertFail(sink.steps(), { name: "M-SO7a", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.replay" }] }, "StateMismatch", "SO7", "M-SO7a");
  }
  {
    const h = createSpriteHarness();
    const terminal = new headless.Terminal({ allowProposedApi: true });
    t.after(() => terminal.dispose());
    try {
      const journal = new Journal(join(h.sessionDir, "events"), h.key, h.sessionId);
      const append = (type: Event["type"], data: Event["data"]) => journal.append(type, data);
      const inputs1 = new SpriteInputs(h.sink, h.sessionId, 1);
      const intent = append("input-intent", { requestId: "dup-1", op: "input", spriteDigest: "dup-1", submit: true, text: "hi" });
      const receipt: StoredReceipt = { requestId: "dup-1", seq: intent.seq, state: "uncertain", digest: "dup-1" };
      inputs1.begin(receipt, append, "hi", 1).frame(true).numbered(2);
      h.setStatus({ seq: journal.seq, spriteEpoch: 1, spriteOutSeq: 1 });
      const plan = { profile: { command: "claude", args: [] }, hooks: { claude: true, codex: false } };
      h.starts.reserve(undefined, 2, plan);
      const boot2 = makeBootstrap(h, 2, 1);
      await h.starts.starting(process.pid, { sprite: boot2.sprite, profile: boot2.profile, attention: boot2.attention });
      h.sink.harness("host", "host", "host.crash", { point: "after-input-intent" });
      h.sink.harness("host", "host", "host.restart", {});
      const restored = await restoreSprite(boot2, h.sessionDir, journal, terminal, new TerminalSnapshots(terminal), () => "dup-1", h.sink);
      assert.ok(restored);
      const req = { requestId: "dup-1", op: "input" as const };
      const greenHit = lookupExistingReceipt(restored.inputs.receipts, req, "dup-1", id => restored.inputs.retryStop(id));
      assert.equal(greenHit?.requestId, "dup-1");
      h.sink.harness("sprite-ownership", h.sessionId, "sprite.runner-observed", { lastApplied: 2, lastOut: 5 });
      restored.inputs.welcome(2, append);
      const greenSteps = h.sink.steps().filter(st => st.kind.startsWith("sprite.input-") || st.kind === "sprite.runner-observed" || st.machine === "host");
      assertPass(renumber(greenSteps), {
        name: "M-SO8a-green-dedupe",
        machine: "sprite-ownership",
        outcome: "crash-cut",
        required: [{ kind: "sprite.input-restored" }, { kind: "sprite.input-welcome", where: { state: "delivered" } }],
        forbidden: [{ kind: "sprite.input-send", maxCount: 1 }],
      }, "M-SO8a-green-dedupe");
      restored.inputs.receipts.clear();
      const missAfterDrop = lookupExistingReceipt(restored.inputs.receipts, req, "dup-1", id => restored.inputs.retryStop(id));
      assert.equal(missAfterDrop, undefined);
      const fresh = append("input-intent", { requestId: "dup-1", op: "input", spriteDigest: "dup-1" });
      restored.inputs.begin({ requestId: "dup-1", seq: fresh.seq, state: "uncertain", digest: "dup-1" }, append).frame(true).numbered(3);
      const redSteps = h.sink.steps().filter(st => st.kind.startsWith("sprite.input-") || st.kind === "sprite.runner-observed" || st.machine === "host");
      assertFail(renumber(redSteps), { name: "M-SO8a", machine: "sprite-ownership", outcome: "crash-cut", required: [{ kind: "sprite.input-send" }] }, "DuplicateDispatch", "SO8", "M-SO8a");
    } finally { h.close(); }
  }
  {
    const sink = new MemoryTraceSink();
    const sess = "sess-mso8b";
    const history: Event[] = [];
    const append = (type: Event["type"], data: Event["data"]) => {
      const ev = { seq: history.length + 1, at: new Date().toISOString(), type, data };
      history.push(ev);
      return ev;
    };
    const inputs1 = new SpriteInputs(sink, sess, 1);
    const intent = append("input-intent", { requestId: "wel-1", op: "input", spriteDigest: "wel-1" });
    const receipt: StoredReceipt = { requestId: "wel-1", seq: intent.seq, state: "uncertain", digest: "wel-1" };
    inputs1.begin(receipt, append).frame(true).numbered(5);
    sink.harness("sprite-ownership", sess, "sprite.runner-observed", { lastApplied: 4, lastOut: 10 });
    const inputs2 = new SpriteInputs(sink, sess, 2);
    for (const ev of history) inputs2.restore(ev, () => "wel-1");
    inputs2.welcome(5, append);
    assertFail(sink.steps(), { name: "M-SO8b", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.input-welcome" }] }, "StateMismatch", "SO8", "M-SO8b");
  }
  {
    const h = createSpriteHarness();
    try {
      const recovery = h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      });
      await recovery.detect(h.sessionId);
      const noSpawn = renumber(h.sink.steps().filter(st => st.kind !== "sprite.spawn"));
      assertFail(noSpawn, { name: "M-SO1", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.starting" }] }, "IllegalTransition", "SO1", "M-SO1");
    } finally { h.close(); }
  }
  {
    const s = new MemoryTraceSink();
    const sess = "sess-tight";
    s.record("sprite-ownership", sess, "sprite.lock", { attempt: 1, held: true });
    s.record("sprite-ownership", sess, "sprite.answering", { attempt: 1, answering: false });
    s.record("sprite-ownership", sess, "sprite.census", { attempt: 1, pid: 100, boot: "b1", born: "t1", gone: true, basis: "absent" });
    s.record("sprite-ownership", sess, "sprite.lookup", { attempt: 1, name: "spr-t", result: "present-owned" });
    s.record("sprite-ownership", sess, "sprite.reserve", { attempt: 1, fromEpoch: 1, epoch: 2, outFrom: 1 });
    s.record("sprite-ownership", sess, "sprite.spawn", { attempt: 1, epoch: 2, outFrom: 1, resume: true });
    s.record("sprite-ownership", sess, "sprite.starting", { epoch: 2, pid: 100, boot: "b1", born: "t1" });
    s.record("sprite-ownership", sess, "sprite.unlock", { attempt: 1 });
    const base = s.steps();

    assertFail(renumber([
      ...base,
      { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: sess, kind: "sprite.process-observed", source: "harness", payload: { pid: 100, boot: "b1", born: "t1", alive: true } },
      { schemaVersion: 1, seq: 100, machine: "sprite-ownership", entity: sess, kind: "sprite.lock", source: "product", payload: { attempt: 2, held: true } },
      { schemaVersion: 1, seq: 101, machine: "sprite-ownership", entity: sess, kind: "sprite.answering", source: "product", payload: { attempt: 2, answering: false } },
      { schemaVersion: 1, seq: 102, machine: "sprite-ownership", entity: sess, kind: "sprite.census", source: "product", payload: { attempt: 2, pid: 999, boot: "b1", born: "t1", gone: true, basis: "absent" } },
    ]), { name: "M-SO4-wrong-pid", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.census" }] }, "StateMismatch", "SO4", "M-SO4-wrong-pid");

    assertFail(renumber([
      ...base.slice(0, 5),
      { schemaVersion: 1, seq: 99, machine: "host", entity: "host", kind: "host.crash", source: "harness", payload: { point: "after-reserve" } },
      { schemaVersion: 1, seq: 100, machine: "host", entity: "host", kind: "host.restart", source: "harness", payload: {} },
      { schemaVersion: 1, seq: 101, machine: "sprite-ownership", entity: sess, kind: "sprite.lock", source: "product", payload: { attempt: 2, held: true } },
      { schemaVersion: 1, seq: 102, machine: "sprite-ownership", entity: sess, kind: "sprite.spawn", source: "product", payload: { attempt: 2, epoch: 2, outFrom: 1, resume: true } },
    ]), { name: "M-SO2-reuse-reserve", machine: "sprite-ownership", outcome: "crash-cut", required: [{ kind: "sprite.spawn" }] }, "IllegalTransition", "SO2", "M-SO2-reuse-reserve");

    assertFail(renumber([
      ...base,
      { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: sess, kind: "sprite.hook-forwarded", source: "product", payload: { epoch: 2 } },
    ]), { name: "M-SO7-early-hook", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.hook-forwarded" }] }, "ForbiddenTransition", "SO7", "M-SO7-early-hook");

    assertFail(renumber([
      ...base,
      { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: sess, kind: "sprite.replay-start", source: "product", payload: { epoch: 2, expectedPid: 42, observedPid: 99, result: "match" } },
    ]), { name: "M-SO7-replay-start-pid", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.replay-start" }] }, "StateMismatch", "SO7", "M-SO7-replay-start-pid");

    assertFail(renumber([
      { schemaVersion: 1, seq: 1, machine: "sprite-ownership", entity: sess, kind: "sprite.input-restored", source: "product", payload: { requestId: "r1", state: "uncertain", frame: 5, final: true } },
      { schemaVersion: 1, seq: 2, machine: "sprite-ownership", entity: sess, kind: "sprite.runner-observed", source: "harness", payload: { lastApplied: 5, lastOut: 10 } },
      { schemaVersion: 1, seq: 3, machine: "sprite-ownership", entity: sess, kind: "sprite.input-welcome", source: "product", payload: { requestId: "r1", frame: 6, final: true, lastApplied: 5, state: "uncertain", retired: true } },
    ]), { name: "M-SO8-welcome-mismatch", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.input-welcome" }] }, "StateMismatch", "SO8", "M-SO8-welcome-mismatch");

    assertFail(renumber([
      { schemaVersion: 1, seq: 1, machine: "sprite-ownership", entity: sess, kind: "sprite.runner-observed", source: "harness", payload: { lastApplied: 5, lastOut: 10 } },
      { schemaVersion: 1, seq: 2, machine: "host", entity: "host", kind: "host.crash", source: "harness", payload: { point: "after-input-intent" } },
      { schemaVersion: 1, seq: 3, machine: "host", entity: "host", kind: "host.restart", source: "harness", payload: {} },
      { schemaVersion: 1, seq: 4, machine: "sprite-ownership", entity: sess, kind: "sprite.input-restored", source: "product", payload: { requestId: "r1", state: "uncertain", frame: 5, final: true } },
      { schemaVersion: 1, seq: 5, machine: "sprite-ownership", entity: sess, kind: "sprite.input-welcome", source: "product", payload: { requestId: "r1", frame: 5, final: true, lastApplied: 5, state: "delivered", retired: false } },
    ]), { name: "M-SO8-stale-runner", machine: "sprite-ownership", outcome: "crash-cut", required: [{ kind: "sprite.input-welcome" }] }, "StateMismatch", "SO8", "M-SO8-stale-runner");

    assertFail(renumber([
      ...base,
      { schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: sess, kind: "sprite.lock", source: "product", payload: { attempt: 2, held: true } },
      { schemaVersion: 1, seq: 100, machine: "sprite-ownership", entity: sess, kind: "sprite.answering", source: "product", payload: { attempt: 2, answering: false } },
      { schemaVersion: 1, seq: 101, machine: "sprite-ownership", entity: sess, kind: "sprite.census", source: "product", payload: { attempt: 2, pid: 100, boot: "b1", born: "t1", gone: true, basis: "absent" } },
      { schemaVersion: 1, seq: 102, machine: "sprite-ownership", entity: sess, kind: "sprite.lookup", source: "product", payload: { attempt: 2, name: "spr-t", result: "present-owned" } },
      { schemaVersion: 1, seq: 103, machine: "sprite-ownership", entity: sess, kind: "sprite.reserve", source: "product", payload: { attempt: 2, fromEpoch: 2, epoch: 3, outFrom: 1 } },
      { schemaVersion: 1, seq: 104, machine: "sprite-ownership", entity: sess, kind: "sprite.write", source: "product", payload: { epoch: 2, pid: 100, n: 2 } },
    ]), { name: "M-SO6-before-starting", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.write" }] }, "AuthorityStale", "SO6", "M-SO6-before-starting");

    const mk = (kind: string, payload: Record<string, unknown>, source: "product" | "harness" = "product"): TraceStep =>
      ({ schemaVersion: 1, seq: 99, machine: "sprite-ownership", entity: sess, kind, source, payload });
    assertFail(renumber([
      ...base,
      mk("sprite.replay", { epoch: 2, expectedBytes: 4, matchedBytes: 4, result: "match" }),
      mk("sprite.replay-start", { epoch: 2, expectedPid: 42, observedPid: 99, result: "mismatch" }),
      mk("sprite.admit", { epoch: 2 }),
    ]), { name: "M-SO7-start-mismatch-admit", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.admit" }] }, "ForbiddenTransition", "SO7", "M-SO7-start-mismatch-admit");
    assertFail(renumber([
      ...base,
      mk("sprite.replay", { epoch: 2, expectedBytes: 4, matchedBytes: 4, result: "match" }),
      mk("sprite.admit", { epoch: 2 }),
      mk("sprite.replay-start", { epoch: 2, expectedPid: 42, observedPid: 99, result: "mismatch" }),
    ]), { name: "M-SO7-start-mismatch-after-admit", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.replay-start" }] }, "ForbiddenTransition", "SO7", "M-SO7-start-mismatch-after-admit");
    assertFail(renumber([
      ...base,
      mk("sprite.replay", { epoch: 2, expectedBytes: 4, matchedBytes: 4, result: "match" }),
      mk("sprite.replay-start", { epoch: 2, expectedPid: 42, observedPid: 99, result: "mismatch" }),
    ]), { name: "M-SO7-start-mismatch-unclosed", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.replay-start" }] }, "MissingObservation", "outcome", "M-SO7-start-mismatch-unclosed");
    assertFail(renumber([
      ...base,
      mk("sprite.replay", { epoch: 2, expectedBytes: 4, matchedBytes: 2, result: "mismatch" }),
      mk("sprite.replay", { epoch: 3, expectedBytes: 4, matchedBytes: 2, result: "mismatch" }),
      mk("sprite.missing", { epoch: 3, reason: "mismatch" }),
    ]), { name: "M-SO7-prior-epoch-mismatch-stays-open", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.missing" }] }, "MissingObservation", "outcome", "M-SO7-prior-epoch-mismatch-stays-open");
    assertFail(renumber([
      mk("sprite.input-restored", { requestId: "r2", state: "uncertain", frame: 5, final: false }),
      mk("sprite.runner-observed", { lastApplied: 6, lastOut: 10 }, "harness"),
      mk("sprite.input-result", { requestId: "r2", state: "delivered", frame: 6, retired: false }),
      mk("sprite.input-welcome", { requestId: "r2", frame: 6, final: true, lastApplied: 6, state: "delivered", retired: false }),
    ]), { name: "M-SO8-result-masks-welcome", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.input-welcome" }] }, "StateMismatch", "SO8", "M-SO8-result-masks-welcome");
    assertFail(renumber([
      mk("sprite.input-intent", { requestId: "r3", epoch: 2, final: true }),
      mk("sprite.input-send", { requestId: "r3", epoch: 2, frame: 5 }),
      mk("sprite.runner-observed", { lastApplied: 4, lastOut: 10 }, "harness"),
      mk("sprite.input-welcome", { requestId: "r3", frame: 4, final: true, lastApplied: 4, state: "delivered", retired: false }),
    ]), { name: "M-SO8-welcome-unsent-frame", machine: "sprite-ownership", outcome: "terminal", required: [{ kind: "sprite.input-welcome" }] }, "StateMismatch", "SO8", "M-SO8-welcome-unsent-frame");

    const multiSink = new MemoryTraceSink();
    const multiSess = "sess-multi";
    const multiHistory: Event[] = [];
    const multiAppend = (type: Event["type"], data: Event["data"]) => {
      const ev = { seq: multiHistory.length + 1, at: new Date().toISOString(), type, data };
      multiHistory.push(ev);
      return ev;
    };
    const mi1 = new SpriteInputs(multiSink, multiSess, 1);
    const miIntent = multiAppend("input-intent", { requestId: "mf-1", op: "input", spriteDigest: "mf-1", submit: true, text: "hi" });
    const miDelivery = mi1.begin({ requestId: "mf-1", seq: miIntent.seq, state: "uncertain", digest: "mf-1" }, multiAppend, "hi", 10);
    miDelivery.frame(false).numbered(4);
    miDelivery.frame(true).numbered(5);
    multiSink.harness("host", "host", "host.crash", { point: "after-input-intent" });
    multiSink.harness("host", "host", "host.restart", {});
    multiSink.harness("sprite-ownership", multiSess, "sprite.runner-observed", { lastApplied: 5, lastOut: 10 });
    const mi2 = new SpriteInputs(multiSink, multiSess, 2);
    for (const ev of multiHistory) mi2.restore(ev, () => "mf-1");
    mi2.welcome(5, multiAppend);
    assertPass(multiSink.steps(), {
      name: "multi-frame-restore",
      machine: "sprite-ownership",
      outcome: "crash-cut",
      required: [
        { kind: "sprite.input-send", where: { frame: 4 } },
        { kind: "sprite.input-send", where: { frame: 5 } },
        { kind: "sprite.input-welcome", where: { frame: 5, final: true, state: "delivered" } },
      ],
    }, "multi-frame-restore");
  }
});

type SpriteSeedMode =
  | "terminal-full-replay-and-hooks"
  | "terminal-inputs-and-replay-frame"
  | "terminal-replay-mismatch"
  | "early-answering-and-census"
  | "early-absent-and-errors"
  | "early-not-eligible-exited-budget-changed"
  | "crash-after-lock"
  | "crash-after-reserve"
  | "crash-after-spawn-1"
  | "crash-after-spawn-2"
  | "crash-after-starting"
  | "crash-after-input-intent";

const SPRITE_SEED_MODES: readonly SpriteSeedMode[] = [
  "terminal-full-replay-and-hooks",
  "terminal-inputs-and-replay-frame",
  "terminal-replay-mismatch",
  "early-answering-and-census",
  "early-absent-and-errors",
  "early-not-eligible-exited-budget-changed",
  "crash-after-lock",
  "crash-after-reserve",
  "crash-after-spawn-1",
  "crash-after-spawn-2",
  "crash-after-starting",
  "crash-after-input-intent",
];

async function runSpriteSeed(
  seed: number,
  counts: { kinds: Set<string>; outcomes: Record<string, number>; exits: Set<string>; afterSpawn: number },
  hookUrl: string,
) {
  const rng = mulberry32(seed);
  const mode = SPRITE_SEED_MODES[(seed - 1) % SPRITE_SEED_MODES.length]!;
  let outcome: Scenario["outcome"] = "terminal";
  let required: Scenario["required"] = [{ kind: "sprite.lock" }];
  let steps: readonly TraceStep[] = [];
  let jsonl = "";

  if (mode === "terminal-full-replay-and-hooks") {
    const h = createSpriteHarness();
    try {
      await runReplayWithHook(h, hookUrl, "seed-tok", "test", "test!", true);
      steps = h.sink.steps();
      jsonl = h.sink.jsonl();
      outcome = "terminal";
      required = [{ kind: "sprite.stable" }, { kind: "sprite.hook-forwarded" }, { kind: "sprite.owner-refused" }];
    } finally { h.close(); }
  } else if (mode === "terminal-inputs-and-replay-frame") {
    const sink = new MemoryTraceSink();
    const sess = `sess-in-${seed}`;
    const history: Event[] = [];
    const append = (type: Event["type"], data: Event["data"]) => {
      const ev = { seq: history.length + 1, at: new Date().toISOString(), type, data };
      history.push(ev);
      return ev;
    };
    const inputs = new SpriteInputs(sink, sess, 1);
    const intent = append("input-intent", { requestId: `r-${seed}`, op: "key", key: "enter", spriteDigest: `r-${seed}` });
    const receipt: StoredReceipt = { requestId: `r-${seed}`, seq: intent.seq, state: "uncertain", digest: `r-${seed}` };
    const delivery = inputs.begin(receipt, append, undefined, 11);
    const frame = delivery.frame(true);
    frame.numbered(4);
    assert.equal(frame.replay?.(11), true);
    assert.equal(frame.replay?.(12), false);
    await delivery.finish(undefined, false);
    sink.harness("sprite-ownership", sess, "sprite.runner-observed", { lastApplied: 4, lastOut: 12 });
    const inputs2 = new SpriteInputs(sink, sess, 2);
    for (const ev of history) inputs2.restore(ev, () => `r-${seed}`);
    inputs2.welcome(4, append);
    steps = sink.steps();
    jsonl = sink.jsonl();
    outcome = "terminal";
    required = [{ kind: "sprite.input-replay" }, { kind: "sprite.input-result" }];
  } else if (mode === "terminal-replay-mismatch") {
    const sink = new MemoryTraceSink();
    const sess = `sess-mis-${seed}`;
    const p = peerStream();
    let done!: () => void;
    const ended = new Promise<void>(resolve => { done = resolve; });
    sink.harness("sprite-ownership", sess, "sprite.journal-observed", { epoch: 2, outSeq: 1, bytes: 6 });
    const pty = new SpritePty(
      { name: "spr-m", dir: runnerDirectory("m"), epoch: 2, token: "t", apiUrl: "https://example.invalid", apiVersion: "1", resume: true },
      { url: "", token: "t", teamRunId: "r", channelRun: () => 1 },
      { started() {}, async flush() {}, checkpoint() {}, connected() {}, link() {}, missing() { done(); } },
      () => p.stream,
      { from: Date.now(), pendingOutput: "prefix" },
      sink,
      sess,
    );
    await p.read();
    p.send({ hello: { v: 2, lastApplied: 0, pending: [] } }, { k: "o", n: 1, t: 1, d: Buffer.from("wrong!").toString("base64") });
    await ended;
    pty.close();
    steps = sink.steps();
    jsonl = sink.jsonl();
    outcome = "terminal";
    required = [{ kind: "sprite.missing", where: { reason: "mismatch" } }];
  } else if (mode === "early-answering-and-census") {
    const h = createSpriteHarness({ goneResult: false });
    const sockPath = socketPath(h.socketTarget, h.sessionId);
    const server = createNetServer(conn => {
      conn.once("data", () => { conn.end(`${JSON.stringify({ ok: true, result: { status: "running" } })}\n`); });
    });
    await new Promise<void>(resolve => server.listen(sockPath, resolve));
    try {
      const r1 = h.makeRecovery(async () => {});
      await r1.detect(h.sessionId);
      await new Promise<void>(resolve => server.close(() => resolve()));
      rmSync(sockPath, { force: true });
      await r1.detect(h.sessionId);
      let entered!: () => void;
      let release!: () => void;
      const locked = new Promise<void>(resolve => { entered = resolve; });
      const hold = new Promise<void>(resolve => { release = resolve; });
      const blocker = h.makeRecovery(async () => {}, async () => { entered(); await hold; return false; });
      const contender = h.makeRecovery(async () => {}, async () => false);
      const p1 = blocker.detect(h.sessionId);
      await locked;
      await contender.detect(h.sessionId);
      release();
      await p1;
      steps = h.sink.steps();
      jsonl = h.sink.jsonl();
      outcome = "early-refusal";
      required = [
        { kind: "sprite.recover-exit", where: { reason: "answering" } },
        { kind: "sprite.recover-exit", where: { reason: "census-alive" } },
        { kind: "sprite.lock", where: { held: false } },
      ];
    } finally { h.close(); }
  } else if (mode === "early-absent-and-errors") {
    const h = createSpriteHarness({ lookupThrow: true });
    try {
      const r = h.makeRecovery(async () => {});
      await r.detect(h.sessionId);
      h.resetRetry();
      h.apiState.lookupThrow = false;
      h.apiState.foreign = true;
      await r.detect(h.sessionId);
      h.resetRetry();
      h.apiState.foreign = false;
      h.apiState.tokenThrow = true;
      await r.detect(h.sessionId);
      h.resetRetry();
      h.apiState.tokenThrow = false;
      h.apiState.present = false;
      await r.detect(h.sessionId);
      steps = h.sink.steps();
      jsonl = h.sink.jsonl();
      outcome = "early-refusal";
      required = [
        { kind: "sprite.recover-exit", where: { reason: "lookup-error" } },
        { kind: "sprite.recover-exit", where: { reason: "owner-mismatch" } },
        { kind: "sprite.recover-exit", where: { reason: "preparation-failed" } },
        { kind: "sprite.recover-exit", where: { reason: "absent" } },
      ];
    } finally { h.close(); }
  } else if (mode === "early-not-eligible-exited-budget-changed") {
    const h = createSpriteHarness();
    try {
      const r = h.makeRecovery(async () => {});
      h.setStatus({ workerPid: undefined });
      await r.detect(h.sessionId);
      h.resetRetry();
      h.setStatus({ workerPid: 2147483647, status: "exited", exitCode: 0 });
      await r.detect(h.sessionId);
      h.setStatus({ status: "unavailable", exitCode: undefined });
      h.apiState.onGetSprite = () => { h.setStatus({ screen: `changed-${rng()}` }); };
      await r.detect(h.sessionId);
      h.apiState.onGetSprite = undefined;
      h.resetRetry({ attempts: 3, exhaustion: { id: randomUUID(), reported: false, at: Date.now() } });
      await r.detect(h.sessionId);
      h.resetRetry();
      h.ledger.retire(h.name, new Date().toISOString());
      await r.detect(h.sessionId);
      steps = h.sink.steps();
      jsonl = h.sink.jsonl();
      outcome = "early-refusal";
      required = [
        { kind: "sprite.recover-exit", where: { reason: "identity-missing" } },
        { kind: "sprite.recover-exit", where: { reason: "exited" } },
        { kind: "sprite.recover-exit", where: { reason: "changed" } },
        { kind: "sprite.recover-exit", where: { reason: "budget" } },
        { kind: "sprite.recover-exit", where: { reason: "not-eligible" } },
      ];
    } finally { h.close(); }
  } else if (mode === "crash-after-lock") {
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-lock");
      assert.equal(h.starts.read(), undefined);
      assert.equal(h.retry.read().infrastructure, 0);
      h.sink.harness("host", "host", "host.crash", { point: "after-lock" });
      h.sink.harness("host", "host", "host.restart", {});
      const second = h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      });
      await second.detect(h.sessionId);
      steps = renumber([...child.steps, ...h.sink.steps()]);
      jsonl = steps.map(st => JSON.stringify(st)).join("\n");
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-lock" } }, { kind: "sprite.reserve", where: { epoch: 2 } }, { kind: "sprite.starting" }];
    } finally { h.close(); }
  } else if (mode === "crash-after-reserve") {
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-reserve");
      assert.equal(h.starts.read()?.phase, "reserved");
      assert.equal(h.starts.read()?.epoch, 2);
      assert.equal(h.starts.read()?.worker, undefined);
      assert.equal(h.retry.read().infrastructure, 0);
      h.sink.harness("host", "host", "host.crash", { point: "after-reserve" });
      h.sink.harness("host", "host", "host.restart", {});
      await h.makeRecovery(async input => {
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      }).detect(h.sessionId);
      steps = renumber([...child.steps, ...h.sink.steps()]);
      jsonl = steps.map(st => JSON.stringify(st)).join("\n");
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-reserve" } }, { kind: "sprite.reserve", where: { epoch: 3 } }];
    } finally { h.close(); }
  } else if (mode === "crash-after-spawn-1" || mode === "crash-after-spawn-2") {
    counts.afterSpawn += 1;
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-spawn");
      assert.ok(child.capturedInput);
      assert.equal(h.starts.read()?.phase, "reserved");
      assert.equal(h.starts.read()?.epoch, 2);
      assert.equal(h.starts.read()?.worker, undefined);
      assert.equal(h.retry.read().infrastructure, 0);
      h.sink.harness("host", "host", "host.crash", { point: "after-spawn" });
      h.sink.harness("host", "host", "host.restart", {});
      await h.makeRecovery(async input => {
        await assert.rejects(
          h.starts.starting(process.pid, {
            sprite: child.capturedInput!.sprite,
            profile: child.capturedInput!.profile,
            attention: { hooks: child.capturedInput!.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
          }),
          /start changed/,
        );
        await h.starts.starting(process.pid, {
          sprite: input.sprite,
          profile: input.profile,
          attention: { hooks: input.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
        });
      }).detect(h.sessionId);
      steps = renumber([...child.steps, ...h.sink.steps()]);
      jsonl = steps.map(st => JSON.stringify(st)).join("\n");
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-spawn" } }, { kind: "sprite.starting-refused" }];
    } finally { h.close(); }
  } else if (mode === "crash-after-starting") {
    const h = createSpriteHarness();
    try {
      const child = h.runCrashChild("after-starting");
      assert.equal(h.starts.read()?.phase, "starting");
      assert.equal(h.starts.read()?.epoch, 2);
      assert.equal(h.starts.read()?.worker?.pid, process.pid);
      h.sink.harness("host", "host", "host.crash", { point: "after-starting" });
      h.sink.harness("host", "host", "host.restart", {});
      await h.makeRecovery(async () => { assert.fail("alive worker must not spawn"); }, workerGone).detect(h.sessionId);
      steps = renumber([...child.steps, ...h.sink.steps()]);
      jsonl = steps.map(st => JSON.stringify(st)).join("\n");
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-starting" } }, { kind: "sprite.census", where: { gone: false } }];
    } finally { h.close(); }
  } else {
    const sink = await runInputCrashTrace(`sess-c-in-${seed}`, `ci-${seed}`, 3, 2);
    steps = sink.steps();
    jsonl = sink.jsonl();
    outcome = "crash-cut";
    required = [{ kind: "host.crash", where: { point: "after-input-intent" } }, { kind: "sprite.input-welcome", where: { state: "uncertain", retired: true } }];
  }

  const res = checkTrace(steps, { name: `sprite-seed-${seed}`, machine: "sprite-ownership", outcome, required });
  assert.equal(res.ok, true, `seed=${seed} mode=${mode} failed: ${JSON.stringify(res)}\n${jsonl}`);
  counts.outcomes[outcome] = (counts.outcomes[outcome] ?? 0) + 1;
  for (const step of steps) {
    if (step.source === "product") counts.kinds.add(step.kind);
    if (step.kind === "sprite.recover-exit") counts.exits.add(step.payload.reason as string);
  }
}

test("seeded sprite ownership conformance corpus passes with all coverage floors", async t => {
  const started = performance.now();
  const hookServer = await startHookServer({ token: "seed-tok", onError() {}, onPayload() {} });
  t.after(() => hookServer.close());
  const counts = {
    kinds: new Set<string>(),
    outcomes: {} as Record<string, number>,
    exits: new Set<string>(),
    afterSpawn: 0,
  };
  for (const seed of SEEDS) {
    await runSpriteSeed(seed, counts, hookServer.url);
  }
  t.diagnostic(`sprite conformance corpus: ${SEEDS.length} seeds in ${((performance.now() - started) / 1000).toFixed(2)}s, kinds=${counts.kinds.size}, outcomes=${JSON.stringify(counts.outcomes)}, exits=${counts.exits.size}, afterSpawn=${counts.afterSpawn}`);
  if (!DEFAULT_CORPUS) return;

  const productKinds = Object.entries(SPRITE_OWNERSHIP_VOCABULARY)
    .filter(([, spec]) => spec.source === "product")
    .map(([kind]) => kind);
  for (const kind of productKinds) {
    assert.ok(counts.kinds.has(kind), `CoverageBreach: sprite product kind ${kind} never appeared`);
  }
  for (const outcome of ["terminal", "early-refusal", "crash-cut"]) {
    assert.ok((counts.outcomes[outcome] ?? 0) >= 3, `CoverageBreach: outcome ${outcome} ran ${counts.outcomes[outcome] ?? 0} times (< 3)`);
  }
  for (const reason of SPRITE_RECOVER_EXIT_REASONS) {
    if (reason === "channel-missing") continue;
    assert.ok(counts.exits.has(reason), `CoverageBreach: sprite.recover-exit reason ${reason} never appeared`);
  }
  assert.ok(counts.afterSpawn >= 2, `CoverageBreach: after-spawn appeared ${counts.afterSpawn} times (< 2)`);
});
