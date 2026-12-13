import assert from "node:assert/strict";
import test from "node:test";
import { SpriteInputs, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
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
    const delivery = new SpriteInputs().begin(receipt, append, op === "input" ? "message" : undefined);
    return { receipt, delivery };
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
const faults = ["premature", "prefix", "cursor", "retirement", "identity"] as const;
function simulate(fault?: typeof faults[number]) {
  let state = seed;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const { history, start, recover } = journal();
  let cursor = 0;
  const expected = new Map<string, boolean>();
  for (let index = 0; index < 40; index++) {
    const id = "input-" + index;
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
    if (fault === "identity") history[0].data.spriteDigest = "wrong";
    const worker = recover(fault === "cursor" ? first + 1 : cursor);
    for (const [requestId, confirmed] of expected) {
      const saved = worker.receipts.get(requestId);
      assert.equal(saved?.digest, requestId, "identity");
      const invariant = requestId !== id ? "retirement" : submit ? "cursor" : "prefix";
      assert.equal(saved?.state, confirmed ? "delivered" : "uncertain", invariant);
    }
  }
}

test("reused frame numbers cannot confirm incomplete or retired requests across worker deaths", t => {
  t.diagnostic("seed=" + seed);
  simulate();
  for (const fault of faults) assert.throws(() => simulate(fault), new RegExp(fault));
});
