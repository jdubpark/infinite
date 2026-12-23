import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Prompt } from "@infinite/attention";
import { sameRevision } from "../packages/host/src/prompt-revision.js";
import { SpriteLinkClient, type FrameReceipt } from "../packages/host/src/sprites/link-client.js";
import { encodeLine, helloSchema, hostFrameSchema, JsonLines, type HostFrame } from "../packages/host/src/sprites/link-protocol.js";
import { SpriteInputs, type FrameRule, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
import type { Event } from "../packages/host/src/types.js";

const invariants = [
  "bound-frame", "shown-dialog", "merged-hooks", "retired-silent", "honest-receipt", "current-delivered", "intact-replayed",
] as const;
type Invariant = typeof invariants[number];
type Answer = {
  id: string; accepted: Prompt; cursor?: number; frames: Map<string, boolean>; unsent: Set<string>;
  feedback?: () => Promise<void>; complete: boolean; disturbed: boolean; interrupted: boolean; spoiled: boolean;
};

const stamp = new Date(0).toISOString();
const typed = (frame: HostFrame) => frame.k === "i" ? Buffer.from(frame.d, "base64").toString() : "";
const asked = (id: string) => ({ k: "h" as const, id, path: "/hook/claude", body: "{}" });

async function within(work: Promise<void>, failure: string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(failure)), 10_000); });
  try { await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

function rig(mutant?: Invariant) {
  const history: Event[] = [];
  const retired = new Set<unknown>();
  const inputs = new SpriteInputs();
  const runner = { applied: 0, out: 0, typed: new Set<string>(), pending: new Set<string>() };
  const owners = new Map<string, Answer>();
  const finals = new Map<string, string>();
  const answers: Answer[] = [];
  const seen = new Set<string>();
  const broken: Partial<Record<"link" | Invariant, string>> = {};
  const stats = { delivered: 0, replayed: 0, reconnects: 0, request: 0, screen: 0, hook: 0, cursor: 0 };
  let live: Prompt | undefined;
  let shown: number | undefined;
  let prompts = 0, merges = 0, redraws = 0, hooks = 0, activity = 0, outFrom = 0;
  let welcomed = false, blocked = false, dropping = false;
  let replaying: "hook" | "cursor" | undefined;
  let held: { frame: HostFrame; done: () => void } | undefined;
  let stream: Duplex | undefined;
  let greeted: (() => void) | undefined;

  const unmerged = () => [...runner.pending].some(id => !seen.has(id));
  const delivered = (entry: Answer) => inputs.receipts.get(entry.id)?.state === "delivered";
  const waits = (entry: Answer) => [...entry.frames].filter(([text]) => !runner.typed.has(text));
  const offScreen = (entry: Answer, reviewed: boolean) => reviewed ? shown !== entry.accepted.id : shown !== undefined;
  const stale = (entry: Answer, reviewed: boolean) => offScreen(entry, reviewed) || (reviewed && !sameRevision(live, entry.accepted));

  const append = (type: Event["type"], data: Event["data"]) => {
    const event = { seq: history.length + 1, at: stamp, type, data };
    history.push(event);
    if (!data.spriteRetired) return event;
    retired.add(data.requestId);
    const entry = answers.find(answer => answer.id === data.requestId);
    if (!entry) return event;
    const left = waits(entry);
    stats[left.some(([, reviewed]) => reviewed && !sameRevision(live, entry.accepted)) ? "request"
      : left.some(([, reviewed]) => offScreen(entry, reviewed)) ? "screen"
      : replaying === "hook" && left.some(([, reviewed]) => reviewed) ? "hook" : "cursor"]++;
    return event;
  };
  const unrecorded = (type: Event["type"], data: Event["data"]) =>
    data.spriteRetired ? { seq: history.length, at: stamp, type, data } : append(type, data);

  function receive(frame: HostFrame, acknowledge = true) {
    if (frame.n !== runner.applied + 1) {
      broken.link ??= "frame " + frame.n + " reached the runner after frame " + runner.applied;
      return;
    }
    runner.applied = frame.n;
    if (frame.k === "i") runner.typed.add(typed(frame));
    if (frame.k === "hr") runner.pending.delete(frame.id);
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
          const entry = owners.get(text);
          if (entry) {
            const reviewed = entry.frames.get(text) === true;
            if (reviewed && !sameRevision(live, entry.accepted)) broken["bound-frame"] ??= text + " was sent after its request changed";
            if (offScreen(entry, reviewed)) broken["shown-dialog"] ??= text + " was sent to a screen that no longer passed its check";
            if (reviewed && unmerged()) broken["merged-hooks"] ??= text + " was sent before the worker merged a pending hook";
            if (retired.has(entry.id)) broken["retired-silent"] ??= text + " was sent after its answer was retired";
            entry.unsent.delete(text);
          }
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
    async onHook({ id }) {
      activity++;
      seen.add(id);
      if (live) change({ ...live, source: "hook", destructive: { pattern: "merge-" + ++merges } }, shown);
      return { status: 204, type: "", body: "" };
    },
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

  function change(next: Prompt | undefined, dialog: number | undefined) {
    live = next;
    shown = dialog;
    for (const entry of answers) {
      if ([...entry.unsent].some(text => stale(entry, entry.frames.get(text) === true))) entry.disturbed = true;
    }
  }

  function emit() {
    runner.out++;
    if (welcomed) stream?.push(encodeLine({ k: "o", n: runner.out, t: 1, d: "YQ==" }));
  }

  function rule(entry: Answer, reviewed: boolean): FrameRule | undefined {
    if (mutant === "bound-frame") return undefined;
    if (mutant === "current-delivered") return () => false;
    const shows = (dialog: number | undefined) => mutant === "shown-dialog" || shown === dialog;
    return reviewed
      ? unseenHook => !unseenHook && sameRevision(live, entry.accepted) && client.inputGeneration !== undefined && shows(entry.accepted.id)
      : () => client.inputGeneration !== undefined && shows(undefined);
  }

  function wrap(receipt: FrameReceipt, reviewed: boolean): FrameReceipt {
    if (mutant === "retired-silent" && !reviewed) return { ...receipt, current: () => true };
    if (mutant === "merged-hooks") return { ...receipt, replay: lastOut => receipt.replay?.(lastOut, false) ?? true };
    if (mutant === "intact-replayed") return { ...receipt, replay: () => receipt.replay?.() ?? false };
    return receipt;
  }

  const prompt = (): Prompt => ({
    id: ++prompts, kind: "permission", title: "Do you want to proceed?", options: [], acceptsText: false,
    source: "screen", hash: "screen-" + prompts,
  });

  async function welcome() {
    if (welcomed || !stream) return;
    welcomed = true;
    const unseen = unmerged();
    const applied = (entry: Answer) => runner.typed.has(finals.get(entry.id) ?? "");
    const intact = answers.filter(entry => entry.complete && !delivered(entry) && (applied(entry) ||
      (!entry.spoiled && !entry.disturbed && entry.cursor === runner.out &&
        waits(entry).every(([, reviewed]) => !stale(entry, reviewed) && !(reviewed && unseen)))));
    const lost = intact.filter(entry => !applied(entry));
    for (const entry of answers) if (!delivered(entry) && !intact.includes(entry)) entry.spoiled = true;
    replaying = unseen ? "hook" : "cursor";
    let lines = encodeLine({ hello: { v: 2, lastApplied: runner.applied, lastOut: runner.out, pending: [...runner.pending].map(asked) } });
    for (let n = outFrom + 1; n <= runner.out; n++) lines += encodeLine({ k: "o", n, t: 1, d: "YQ==" });
    stream.push(lines);
    await settle();
    replaying = undefined;
    assert.ok(client.connected, "the link did not come up");
    for (const entry of intact) if (!delivered(entry)) broken["intact-replayed"] ??= entry.id + " was intact at the reconnect and is not delivered";
    stats.replayed += lost.filter(delivered).length;
  }

  return {
    history, inputs, runner, settle, welcome,
    async start() {
      await within(opened, "the link did not open");
      live = prompt();
      shown = live.id;
      await welcome();
    },
    async answer(keys: number, feedback: boolean) {
      const accepted = live, generation = client.answerGeneration;
      if (!accepted || shown !== accepted.id || generation === undefined) return;
      const id = "answer-" + finals.size;
      const delivery = inputs.begin(intent(id, "answer"), mutant === "honest-receipt" ? unrecorded : append, undefined, client.screenCursor);
      const entry: Answer = {
        id, accepted, cursor: client.screenCursor, frames: new Map(), unsent: new Set(),
        complete: !feedback, disturbed: false, interrupted: false, spoiled: false,
      };
      const press = (reviewed: boolean, final: boolean) => {
        const text = id + "/" + entry.frames.size;
        entry.frames.set(text, reviewed);
        entry.unsent.add(text);
        owners.set(text, entry);
        finals.set(id, text);
        client.write(text, wrap(delivery.frame(final, rule(entry, reviewed)), reviewed));
      };
      answers.push(entry);
      for (let index = 1; index <= keys; index++) press(true, !feedback && index === keys);
      if (!feedback) return delivery.finish("still-open", false);
      entry.feedback = async () => {
        entry.feedback = undefined;
        if (shown !== undefined || client.answerGeneration !== generation) return;
        press(false, false);
        press(false, true);
        entry.complete = true;
        await delivery.finish("closed", false);
      };
    },
    async text() {
      await answers.find(entry => entry.feedback)?.feedback?.();
    },
    async key() {
      const id = "key-" + finals.size;
      const delivery = inputs.begin(intent(id, "key"), append, undefined, client.screenCursor);
      finals.set(id, id);
      client.write(id, delivery.frame(true));
      await delivery.finish(undefined, false);
    },
    hook() {
      const id = "hook-" + ++hooks;
      runner.pending.add(id);
      if (welcomed) stream?.push(encodeLine(asked(id)));
    },
    replace() {
      if (!welcomed) return;
      const next = prompt();
      change(next, next.id);
      emit();
    },
    close() {
      if (!welcomed) return;
      change(undefined, undefined);
      emit();
    },
    redraw() {
      if (!welcomed) return;
      change(live, -(++redraws));
      emit();
    },
    clear() {
      if (!welcomed) return;
      change(live, undefined);
      emit();
    },
    output() {
      emit();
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
      if (!welcomed || !stream) return;
      for (const entry of answers) if (!delivered(entry)) entry.interrupted = true;
      if (held && arrives) receive(held.frame, false);
      const reopened = new Promise<void>(resolve => { greeted = resolve; });
      dropping = true;
      stream.destroy();
      await within(reopened, "the link did not reconnect");
      dropping = false;
      stats.reconnects++;
    },
    stats: () => ({ ...stats, delivered: answers.filter(delivered).length }),
    verify(context = "") {
      for (const name of ["link", "bound-frame", "shown-dialog", "merged-hooks", "retired-silent", "intact-replayed"] as const) {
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
      for (const entry of answers) {
        assert.ok(!entry.complete || entry.disturbed || entry.interrupted || delivered(entry),
          "current-delivered" + context + ": " + entry.id + " kept its request, its screen and its link and is not delivered");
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
    await sim.settle();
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

test("a queued answer frame is withheld when another dialog replaces its dialog on screen", async () => {
  const sim = rig();
  try {
    await sim.start();
    sim.block();
    await sim.key();
    await sim.answer(1, false);
    sim.redraw();
    await sim.settle();
    sim.drain();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-0"]);
    assert.equal(sim.inputs.receipts.get("answer-1")?.state, "uncertain");
    assert.deepEqual(sim.history.filter(event => event.data.spriteRetired).map(event => event.data.requestId), ["answer-1"]);
    assert.deepEqual(sim.stats(), { delivered: 0, replayed: 0, reconnects: 0, request: 0, screen: 1, hook: 0, cursor: 0 });
    sim.verify();
  } finally {
    sim.stop();
  }
});

const script = [
  "answer",
  "block", "key", "answer", "key", "hook", "drain",
  "block", "key", "answer", "redraw", "drain", "replace",
  "block", "key", "feedback", "clear", "text", "drain", "replace",
  "feedback", "clear", "block", "key", "text", "redraw", "drain", "replace",
  "feedback", "clear", "text", "replace",
  "block", "answer", "disconnect", "welcome",
  "block", "answer", "hook", "disconnect", "welcome",
  "block", "answer", "disconnect", "hook", "welcome",
  "block", "key", "hook", "answer", "disconnect", "welcome",
  "block", "answer", "disconnect", "output", "welcome",
] as const;
const mix = [
  "answer", "answer", "answer", "answer", "feedback", "feedback", "text", "text", "key", "key", "hook", "hook",
  "replace", "replace", "replace", "redraw", "clear", "output", "block", "block", "drain", "drain", "drain",
  "disconnect", "welcome", "welcome", "welcome",
] as const;

async function simulate(seed: number, mutant?: Invariant) {
  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };
  const sim = rig(mutant);
  try {
    await sim.start();
    for (let step = 0; step < 500; step++) {
      const context = " seed=" + seed + " step=" + step;
      const scripted = step < script.length;
      const operation = scripted ? script[step] : mix[random(mix.length)];
      const pick = (bound: number) => scripted ? 0 : random(bound);
      if (operation === "answer" || operation === "feedback") await sim.answer(1 + pick(3), operation === "feedback");
      else if (operation === "text") await sim.text();
      else if (operation === "key") await sim.key();
      else if (operation === "hook") sim.hook();
      else if (operation === "replace" && pick(8) === 7) sim.close();
      else if (operation === "replace") sim.replace();
      else if (operation === "redraw") sim.redraw();
      else if (operation === "clear") sim.clear();
      else if (operation === "output") sim.output();
      else if (operation === "block") sim.block();
      else if (operation === "drain") sim.drain();
      else if (operation === "disconnect") await sim.disconnect(pick(2) === 1);
      else await sim.welcome();
      await sim.settle(context);
      sim.verify(context);
    }
    return sim.stats();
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
