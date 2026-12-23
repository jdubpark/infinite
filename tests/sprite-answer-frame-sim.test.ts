import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Prompt } from "@infinite/attention";
import { sameRevision } from "../packages/host/src/prompt-revision.js";
import { SpriteLinkClient } from "../packages/host/src/sprites/link-client.js";
import { encodeLine, helloSchema, hostFrameSchema, JsonLines, type HostFrame } from "../packages/host/src/sprites/link-protocol.js";
import { SpriteInputs, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
import type { Event } from "../packages/host/src/types.js";

const invariants = ["bound-frame", "retired-silent", "honest-receipt", "current-delivered"] as const;
type Invariant = typeof invariants[number];
type Answer = { id: string; accepted: Prompt; unsent: Set<string>; changed: boolean; interrupted: boolean };

const stamp = new Date(0).toISOString();
const typed = (frame: HostFrame) => frame.k === "i" ? Buffer.from(frame.d, "base64").toString() : "";

async function within(work: Promise<void>, failure: string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(failure)), 10_000); });
  try { await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

function rig(mutant?: Invariant) {
  const history: Event[] = [];
  const retired = new Set<unknown>();
  const append = (type: Event["type"], data: Event["data"]) => {
    const event = { seq: history.length + 1, at: stamp, type, data };
    history.push(event);
    if (data.spriteRetired) retired.add(data.requestId);
    return event;
  };
  const unrecorded = (type: Event["type"], data: Event["data"]) =>
    data.spriteRetired ? { seq: history.length, at: stamp, type, data } : append(type, data);
  const inputs = new SpriteInputs();
  const runner = { applied: 0, out: 0, typed: new Set<string>() };
  const frames = new Map<string, { answer: Answer; reviewed: boolean }>();
  const finals = new Map<string, string>();
  const answers: Answer[] = [];
  const broken: Partial<Record<"link" | Invariant, string>> = {};
  let live: Prompt | undefined;
  let prompts = 0, merges = 0, activity = 0, outFrom = 0;
  let welcomed = false, blocked = false, dropping = false;
  let held: { frame: HostFrame; done: () => void } | undefined;
  let stream: Duplex | undefined;
  let greeted: (() => void) | undefined;

  function receive(frame: HostFrame, acknowledge = true) {
    if (frame.n !== runner.applied + 1) {
      broken.link ??= "frame " + frame.n + " reached the runner after frame " + runner.applied;
      return;
    }
    runner.applied = frame.n;
    runner.typed.add(typed(frame));
    if (acknowledge) stream?.push(encodeLine({ ack: runner.applied }));
  }

  function connect() {
    const lines = new JsonLines();
    welcomed = blocked = false;
    held = undefined;
    stream = new Duplex({
      read() {},
      writableHighWaterMark: 1,
      write(chunk: Buffer, _encoding, done) {
        activity++;
        for (const value of lines.push(chunk)) {
          const hello = helloSchema.safeParse(value);
          if (hello.success) {
            outFrom = hello.data.hello.outFrom;
            greeted?.();
            continue;
          }
          const frame = hostFrameSchema.parse(value);
          const text = typed(frame);
          const sent = frames.get(text);
          if (sent?.reviewed && !sameRevision(live, sent.answer.accepted)) broken["bound-frame"] ??= text + " was sent after its request changed";
          if (sent && retired.has(sent.answer.id)) broken["retired-silent"] ??= text + " was sent after its answer was retired";
          sent?.answer.unsent.delete(text);
          if (blocked) held = { frame, done };
          else receive(frame);
        }
        if (!held) done();
      },
    });
    return stream;
  }

  const opened = new Promise<void>(resolve => { greeted = resolve; });
  const client = new SpriteLinkClient({
    epoch: 1, outFrom: 0, pingMs: 600_000, silenceMs: 1_800_000, open: connect,
    onRecord() { activity++; },
    async onHook() { throw new Error("Unexpected hook"); },
    onState(event) {
      activity++;
      if (event.state !== "up" && !dropping) broken.link ??= "the link went " + event.state + " without a disconnect";
    },
  });

  async function settle(context = "") {
    for (let quiet = 0, turns = 0; quiet < 4; turns++) {
      assert.ok(turns < 1000, "the link did not settle" + context);
      const before = activity + history.length;
      await nextTurn();
      quiet = activity + history.length === before ? quiet + 1 : 0;
    }
  }

  function intent(id: string, op: string): StoredReceipt {
    const { seq } = append("input-intent", { requestId: id, op, spriteDigest: id });
    const receipt: StoredReceipt = { requestId: id, digest: id, state: "uncertain", seq };
    inputs.receipts.set(id, receipt);
    return receipt;
  }

  function change(next: Prompt | undefined) {
    live = next;
    for (const entry of answers) if (entry.unsent.size) entry.changed = true;
  }

  const prompt = (): Prompt => ({
    id: ++prompts, kind: "permission", title: "Do you want to proceed?", options: [], acceptsText: false,
    source: "screen", hash: "screen-" + prompts,
  });

  async function welcome() {
    if (welcomed || !stream) return;
    welcomed = true;
    let lines = encodeLine({ hello: { v: 2, lastApplied: runner.applied, lastOut: runner.out, pending: [] } });
    for (let n = outFrom + 1; n <= runner.out; n++) lines += encodeLine({ k: "o", n, t: 1, d: "YQ==" });
    stream.push(lines);
    await settle();
    assert.ok(client.connected, "the link did not come up");
  }

  return {
    history, inputs, runner, settle, welcome,
    async start() {
      await within(opened, "the link did not open");
      live = prompt();
      await welcome();
    },
    async answer(keys: number, feedback: boolean) {
      const accepted = live;
      if (!accepted || client.answerGeneration === undefined) return;
      const id = "answer-" + finals.size;
      const entry: Answer = { id, accepted, unsent: new Set(), changed: false, interrupted: false };
      const delivery = inputs.begin(intent(id, "answer"), mutant === "honest-receipt" ? unrecorded : append, undefined, client.screenCursor);
      const rule = mutant === "bound-frame" ? undefined : () => mutant !== "current-delivered" && sameRevision(live, accepted);
      const total = keys + (feedback ? 2 : 0);
      answers.push(entry);
      for (let index = 0; index < total; index++) {
        const text = id + "/" + index, reviewed = index < keys;
        const receipt = delivery.frame(index === total - 1, reviewed ? rule : undefined);
        frames.set(text, { answer: entry, reviewed });
        finals.set(id, text);
        if (reviewed) entry.unsent.add(text);
        client.write(text, mutant === "retired-silent" && !reviewed ? { ...receipt, current: () => true } : receipt);
      }
      await delivery.finish(feedback ? "closed" : "still-open", false);
    },
    async key() {
      const id = "key-" + finals.size;
      const delivery = inputs.begin(intent(id, "key"), append, undefined, client.screenCursor);
      finals.set(id, id);
      client.write(id, delivery.frame(true));
      await delivery.finish(undefined, false);
    },
    hook() {
      change(live ? { ...live, source: "hook", destructive: { pattern: "merge-" + ++merges } } : prompt());
    },
    replace() {
      change(prompt());
    },
    close() {
      change(undefined);
    },
    output() {
      runner.out++;
      if (welcomed) stream?.push(encodeLine({ k: "o", n: runner.out, t: 1, d: "YQ==" }));
    },
    block() {
      if (welcomed) blocked = true;
    },
    drain() {
      const waiting = held;
      blocked = false;
      held = undefined;
      if (!waiting) return;
      receive(waiting.frame);
      waiting.done();
    },
    async disconnect(arrives: boolean) {
      if (!welcomed || !stream) return false;
      for (const entry of answers) if (inputs.receipts.get(entry.id)?.state !== "delivered") entry.interrupted = true;
      if (held && arrives) receive(held.frame, false);
      const reopened = new Promise<void>(resolve => { greeted = resolve; });
      dropping = true;
      stream.destroy();
      await within(reopened, "the link did not reconnect");
      dropping = false;
      return true;
    },
    delivered: () => answers.filter(entry => inputs.receipts.get(entry.id)?.state === "delivered").length,
    verify(context = "") {
      for (const name of ["link", "bound-frame", "retired-silent"] as const) {
        assert.ok(!broken[name], name + context + ": " + broken[name]);
      }
      const recovered = new SpriteInputs();
      for (const event of history) recovered.restore(event, () => "");
      recovered.welcome(runner.applied, (type, data) => ({ seq: history.length + 1, at: stamp, type, data }));
      for (const [id, final] of finals) {
        for (const [view, saved] of [["worker", inputs.receipts.get(id)], ["journal", recovered.receipts.get(id)]] as const) {
          assert.ok(saved?.state !== "delivered" || runner.typed.has(final),
            "honest-receipt" + context + ": the " + view + " reports " + id + " delivered and the runner never typed " + final);
        }
      }
      if (!welcomed || blocked) return;
      for (const { id, changed, interrupted } of answers) {
        assert.ok(changed || interrupted || inputs.receipts.get(id)?.state === "delivered",
          "current-delivered" + context + ": " + id + " kept its request and its link and is not delivered");
      }
    },
    stop() {
      dropping = true;
      client.close();
    },
  };
}

test("a queued answer frame is withheld when a hook changes its request before the stream drains", async () => {
  const sim = rig();
  try {
    await sim.start();
    sim.block();
    await sim.key();
    await sim.answer(1, false);
    await sim.key();
    sim.hook();
    sim.drain();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-0", "key-2"]);
    assert.equal(sim.inputs.receipts.get("answer-1")?.state, "uncertain");
    assert.equal(sim.inputs.receipts.get("key-2")?.state, "delivered");
    assert.deepEqual(sim.history.filter(event => event.data.spriteRetired).map(event => event.data.requestId), ["answer-1"]);
    sim.verify();
  } finally {
    sim.stop();
  }
});

const script = [
  "answer", "block", "key", "answer", "feedback", "key", "hook", "drain",
  "block", "answer", "hook", "disconnect", "welcome",
  "block", "feedback", "close", "drain", "replace",
] as const;
const mix = [
  "answer", "answer", "answer", "feedback", "feedback", "key", "key", "key", "hook", "hook", "replace", "replace", "output",
  "block", "block", "drain", "drain", "drain", "disconnect", "welcome", "welcome", "welcome",
] as const;

async function simulate(seed: number, mutant?: Invariant) {
  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const sim = rig(mutant);
  const coverage = { delivered: 0, withheld: 0, unreplayed: 0, reconnects: 0 };
  try {
    await sim.start();
    for (let step = 0; step < 400; step++) {
      const context = " seed=" + seed + " step=" + step;
      const scripted = step < script.length;
      const operation = scripted ? script[step] : mix[random(mix.length)];
      const pick = (bound: number) => scripted ? 0 : random(bound);
      const before = sim.history.length;
      if (operation === "answer" || operation === "feedback") await sim.answer(1 + pick(3), operation === "feedback");
      else if (operation === "key") await sim.key();
      else if (operation === "hook") sim.hook();
      else if (operation === "close" || (operation === "replace" && pick(4) === 3)) sim.close();
      else if (operation === "replace") sim.replace();
      else if (operation === "output") sim.output();
      else if (operation === "block") sim.block();
      else if (operation === "drain") sim.drain();
      else if (operation === "disconnect") coverage.reconnects += Number(await sim.disconnect(pick(2) === 1));
      else await sim.welcome();
      await sim.settle(context);
      const retired = sim.history.slice(before)
        .filter(event => event.data.spriteRetired && String(event.data.requestId).startsWith("answer-")).length;
      if (operation === "welcome") coverage.unreplayed += retired;
      else coverage.withheld += retired;
      sim.verify(context);
    }
    coverage.delivered = sim.delivered();
    return coverage;
  } finally {
    sim.stop();
  }
}

test("a queued or replayed Sprite answer frame never reaches a request that changed", { timeout: 120_000 }, async t => {
  const seed = Number(process.env.SPRITE_ANSWER_FRAME_SEED ?? 681);
  t.diagnostic("SPRITE_ANSWER_FRAME_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  const coverage = await simulate(seed);
  t.diagnostic("coverage " + JSON.stringify(coverage));
  for (const [reached, count] of Object.entries(coverage)) assert.ok(count > 0, "the simulation never reached " + reached);
  for (const invariant of invariants) {
    const caught = await simulate(seed, invariant).then(() => "survived", error => error instanceof Error ? error.message : String(error));
    t.diagnostic("mutation " + caught);
    assert.match(caught, new RegExp("^" + invariant + " seed=" + seed + " "));
  }
});
