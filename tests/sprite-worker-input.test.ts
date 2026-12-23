import assert from "node:assert/strict";
import test from "node:test";
import { spriteKeyEcho, SpriteInputs, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
import type { Event } from "../packages/host/src/types.js";

function journal() {
  const history: Event[] = [];
  function append(type: Event["type"], data: Event["data"]) {
    const event = { seq: history.length + 1, at: new Date().toISOString(), type, data };
    history.push(event);
    return event;
  }
  function recover(lastApplied: number) {
    const worker = new SpriteInputs();
    for (const event of history) worker.restore(event, () => "legacy");
    worker.welcome(lastApplied, append);
    return worker;
  }
  function start(requestId: string, op: "input" | "answer" | "stop") {
    const intent = append("input-intent", { requestId, op, spriteDigest: requestId, submit: true, text: "message" });
    const receipt: StoredReceipt = { requestId, digest: requestId, seq: intent.seq, state: "uncertain" };
    const worker = new SpriteInputs();
    const delivery = worker.begin(receipt, append, op === "input" ? "message" : undefined);
    return { receipt, delivery, worker };
  }
  return { history, start, recover, append };
}

test("a late acknowledgment confirms a submitted message only after its final frame", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { start, history, recover } = journal();
  const { delivery, receipt } = start("submit", "input");
  const paste = delivery.frame(false), enter = delivery.frame(true);
  paste.numbered(4);
  enter.numbered(5);
  const finished = delivery.finish();
  paste.applied();
  t.mock.timers.tick(750);
  await finished;
  assert.equal(receipt.state, "uncertain");
  assert.ok(!history.some(event => event.data.message));
  enter.applied();
  assert.equal(receipt.state, "delivered");
  assert.deepEqual(recover(5).receipts.get("submit"), receipt);
  assert.deepEqual(history.filter(event => event.data.message).map(event => event.data.spriteFrame), [5]);
});

test("a later welcome cannot confirm an input retired after the runner reported a lower cursor", async () => {
  const { start, recover, history } = journal();
  const { delivery, receipt } = start("decision", "answer");
  const enter = delivery.frame(true);
  enter.numbered(5);
  enter.applied();
  await delivery.finish("closed");
  assert.equal(receipt.state, "delivered");
  assert.deepEqual(recover(5).receipts.get("decision"), receipt);
  const downgraded = recover(4).receipts.get("decision");
  assert.equal(downgraded?.state, "uncertain");
  const size = history.length;
  assert.deepEqual(recover(12).receipts.get("decision"), downgraded);
  assert.equal(history.length, size);
});

test("an applied stop is deduplicated and an unnumbered legacy receipt stays uncertain", () => {
  const { start, recover, append } = journal();
  start("stop", "stop").delivery.frame(true).numbered(11);
  append("input-intent", { op: "raw", requestId: "old", text: "legacy" });
  append("input-result", { requestId: "old", state: "delivered" });
  const worker = recover(11);
  assert.equal(worker.retryStop("stop"), false);
  assert.equal(worker.receipts.get("stop")?.state, "delivered");
  assert.equal(worker.receipts.get("old")?.state, "uncertain");
});

const seed = 594;
const faults = ["premature", "prefix", "cursor", "retirement", "identity", "local"] as const;
async function simulate(fault?: typeof faults[number]) {
  let state = seed;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const { history, start, recover } = journal();
  let cursor = 0;
  const expected = new Map<string, boolean>();
  for (let index = 0; index < 40; index++) {
    const id = "input-" + index;
    if (index === 0 || (next() >>> 8) % 4 === 0) {
      const stop = "local-" + index;
      const { delivery } = start(stop, "stop");
      await delivery.finish();
      if (fault === "local") delete history.at(-1)!.data.spriteLocal;
      const restored = recover(cursor);
      assert.equal(restored.receipts.get(stop)?.state, "delivered", "local");
      assert.equal(restored.retryStop(stop), false, "local");
    }
    const { delivery, receipt } = start(id, "input");
    const first = cursor + 1;
    const submit = index === 0 || index >= 2 && (next() >>> 8) % 3 !== 0;
    const applied = index === 0 ? 0 : index === 1 ? 1 : (next() >>> 8) % (submit ? 3 : 2);
    delivery.frame(fault === "prefix").numbered(first);
    if (submit) delivery.frame(true).numbered(first + 1);
    if (fault === "premature") receipt.state = "delivered";
    assert.equal(receipt.state, "uncertain", "premature");
    cursor += applied;
    expected.set(id, submit && applied === 2);
    if (fault === "retirement") {
      for (const event of history) if (event.data.spriteRetired) delete event.data.spriteRetired;
    }
    if (fault === "identity") history.find(event => event.data.requestId === id)!.data.spriteDigest = "wrong";
    const worker = recover(fault === "cursor" ? first + 1 : cursor);
    for (const [requestId, confirmed] of expected) {
      const saved = worker.receipts.get(requestId);
      assert.equal(saved?.digest, requestId, "identity");
      const invariant = requestId !== id ? "retirement" : submit ? "cursor" : "prefix";
      assert.equal(saved?.state, confirmed ? "delivered" : "uncertain", invariant);
    }
  }
}

test("reused frame numbers cannot confirm incomplete or retired requests across worker deaths", async t => {
  t.diagnostic("seed=" + seed);
  await simulate();
  for (const fault of faults) await assert.rejects(simulate(fault), new RegExp(fault));
});

test("local stops stay delivered through recovery while unnumbered signals and partial answers stay uncertain", async () => {
  const { start, recover } = journal();
  const local = start("retire", "stop");
  await local.delivery.finish();
  assert.equal(local.receipt.state, "delivered");
  const offline = start("signal", "stop");
  offline.delivery.frame(true);
  await offline.delivery.finish(undefined, false);
  const answer = start("incomplete", "answer");
  await answer.delivery.finish("changed");
  const restored = recover(10);
  assert.deepEqual(restored.receipts.get("retire"), local.receipt);
  assert.equal(restored.retryStop("retire"), false);
  assert.equal(restored.receipts.get("signal")?.state, "uncertain");
  assert.equal(restored.retryStop("signal"), true);
  assert.equal(restored.receipts.get("incomplete")?.state, "uncertain");
});

test("a reconnect retires stale input before another frame can reuse its number", async () => {
  for (const lastOut of [12, undefined]) {
    const { append, recover } = journal();
    const intent = append("input-intent", { requestId: "key", op: "key", key: "enter", spriteDigest: "key" });
    const receipt: StoredReceipt = { requestId: "key", seq: intent.seq, state: "uncertain", digest: "key" };
    const delivery = new SpriteInputs().begin(receipt, append, undefined, 11);
    const frame = delivery.frame(true);
    frame.numbered(4);
    await delivery.finish(undefined, false);
    assert.equal(frame.replay?.(11), true);
    assert.equal(frame.replay?.(lastOut), false);
    assert.equal(recover(5).receipts.get("key")?.state, "uncertain");
  }
});

test("the yes or no prompt can echo the reviewed key but cannot change before Enter", () => {
  const before = "Prompt A [Y/n]";
  assert.equal(spriteKeyEcho(before, before + " n", "n"), true);
  assert.equal(spriteKeyEcho(before, before + "y", "n"), false);
  assert.equal(spriteKeyEcho(before, "Prompt B [Y/n] n", "n"), false);
});

test("a frame lost before a reconnect asks the rule passed with its write before it is replayed", async () => {
  const { append, history, recover } = journal();
  const begin = (requestId: string) => {
    const intent = append("input-intent", { requestId, op: "answer", spriteDigest: requestId });
    const receipt: StoredReceipt = { requestId, seq: intent.seq, state: "uncertain", digest: requestId };
    return { receipt, delivery: new SpriteInputs().begin(receipt, append, undefined, 11) };
  };
  let shown = true;
  const asked: (boolean | undefined)[] = [];
  const rule = (unseenHook?: boolean) => { asked.push(unseenHook); return shown && !unseenHook; };

  const lost = begin("lost");
  const arrow = lost.delivery.frame(false, rule), enter = lost.delivery.frame(true, rule);
  arrow.numbered(4);
  enter.numbered(5);
  await lost.delivery.finish("still-open", false);
  assert.equal(arrow.replay?.(11, false), true);
  assert.equal(enter.replay?.(11, false), true);
  shown = false;
  assert.equal(arrow.replay?.(11, false), false, "the frame was replayed after its dialog left the screen");
  shown = true;
  assert.equal(enter.replay?.(11, false), false, "a later frame was replayed after its answer was retired");
  enter.applied();
  assert.equal(lost.receipt.state, "uncertain");
  assert.deepEqual(asked, [false, false, false]);

  const hooked = begin("hooked").delivery.frame(true, rule);
  hooked.numbered(4);
  assert.equal(hooked.replay?.(11, true), false, "the frame was replayed while the runner held a hook the worker had not seen");
  const moved = begin("moved").delivery.frame(true, rule);
  moved.numbered(4);
  assert.equal(moved.replay?.(12, false), false, "the frame was replayed after the output cursor moved");
  assert.deepEqual(asked, [false, false, false, true]);
  assert.deepEqual(history.filter(event => event.data.spriteRetired).map(event => event.data.requestId), ["lost", "hooked", "moved"]);
  for (const id of ["lost", "hooked", "moved"]) assert.equal(recover(5).receipts.get(id)?.state, "uncertain");

  const plain = begin("plain").delivery.frame(true);
  assert.equal(plain.replay?.(11, true), true);
  assert.equal("current" in plain, false, "the receipt still offers a check at send time");
});

test("losing the link releases a waiting receipt without waiting for the acknowledgment deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { start } = journal();
  const { worker, delivery, receipt } = start("disconnect", "input");
  const frame = delivery.frame(true);
  frame.numbered(1);
  const confirmation = delivery.finish();
  worker.offline();
  await confirmation;
  assert.equal(receipt.state, "uncertain");
  frame.applied();
  assert.equal(receipt.state, "delivered");
});
