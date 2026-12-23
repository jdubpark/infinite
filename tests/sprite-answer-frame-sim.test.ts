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
  "written-at-once", "bound-frame", "merged-hooks", "retired-silent", "ordered-frames", "honest-receipt", "intact-replayed",
] as const;
type Invariant = typeof invariants[number];
type Answer = {
  id: string; accepted: Prompt; generation: number; cursor?: number; wrote: string[]; reviewed: Set<string>; applied: string[];
  text?: () => Promise<void>; complete: boolean; spoiled: boolean;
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
  const written = new Set<string>();
  const broken: Partial<Record<"link" | Invariant, string>> = {};
  const stats = { delivered: 0, replayed: 0, reconnects: 0, refused: 0, request: 0, hook: 0, cursor: 0 };
  let live: Prompt | undefined;
  let shown: number | undefined;
  let prompts = 0, merges = 0, redraws = 0, hooks = 0, serial = 0, welcomes = 0, activity = 0, outFrom = 0;
  let welcomed = false, blocked = false, lagging = false, dropping = false;
  let replaying: "hook" | "cursor" | undefined;
  let held: { frame: HostFrame; done: () => void } | undefined;
  let transit: HostFrame[] = [];
  let stream: Duplex | undefined;
  let greeted: (() => void) | undefined;

  const unmerged = () => [...runner.pending].some(id => !seen.has(id));
  const delivered = (entry: Answer) => inputs.receipts.get(entry.id)?.state === "delivered";
  const waits = (entry: Answer) => entry.wrote.filter(text => !runner.typed.has(text));

  const append = (type: Event["type"], data: Event["data"]) => {
    const event = { seq: history.length + 1, at: stamp, type, data };
    history.push(event);
    if (!data.spriteRetired) return event;
    retired.add(data.requestId);
    const entry = answers.find(answer => answer.id === data.requestId);
    if (!entry) return event;
    const reviewed = waits(entry).some(text => entry.reviewed.has(text));
    stats[reviewed && !sameRevision(live, entry.accepted) ? "request" : reviewed && replaying === "hook" ? "hook" : "cursor"]++;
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
    if (frame.k === "hr") runner.pending.delete(frame.id);
    if (frame.k === "i") {
      runner.typed.add(typed(frame));
      owners.get(typed(frame))?.applied.push(typed(frame));
    }
    if (acknowledge) stream?.push(encodeLine({ ack: runner.applied }));
  }

  function pass(frame: HostFrame) {
    if (lagging) transit.push(frame);
    else receive(frame);
  }

  function connect() {
    const lines = new JsonLines();
    welcomed = blocked = lagging = false;
    held = undefined;
    transit = [];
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
            const reviewed = entry.reviewed.has(text);
            if (retired.has(entry.id)) broken["retired-silent"] ??= text + " was sent after its answer was retired";
            if (reviewed && !sameRevision(live, entry.accepted)) broken["bound-frame"] ??= text + " was sent after its request changed";
            if (reviewed && unmerged()) broken["merged-hooks"] ??= text + " was sent before the worker merged a pending hook";
            written.add(text);
          }
          if (blocked) held = { frame, done };
          else pass(frame);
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
      if (live) live = { ...live, source: "hook", destructive: { pattern: "merge-" + ++merges } };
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

  function emit() {
    runner.out++;
    if (welcomed) stream?.push(encodeLine({ k: "o", n: runner.out, t: 1, d: "YQ==" }));
  }

  function rule(entry: Answer, reviewed: boolean): FrameRule | undefined {
    if (mutant === "bound-frame") return undefined;
    return reviewed
      ? unseenHook => !unseenHook && sameRevision(live, entry.accepted) && client.inputGeneration !== undefined && shown === entry.accepted.id
      : () => client.inputGeneration !== undefined && shown === undefined;
  }

  function wrap(receipt: FrameReceipt, first: boolean, final: boolean): FrameReceipt {
    if (mutant === "retired-silent" && !first) return { ...receipt, replay: () => true };
    if (mutant === "merged-hooks") return { ...receipt, replay: lastOut => receipt.replay?.(lastOut, false) ?? true };
    if (mutant === "ordered-frames" && !final) return { ...receipt, replay: () => false };
    if (mutant === "intact-replayed") return { ...receipt, replay: () => receipt.replay?.() ?? false };
    return receipt;
  }

  const ready = () => mutant !== "written-at-once" ? client.answerGeneration
    : client.connected && client.inputGeneration !== undefined ? welcomes : undefined;

  function before(entry: Answer, reviewed: boolean) {
    if ((rule(entry, reviewed)?.() ?? true) && ready() === entry.generation) return true;
    stats.refused++;
    return false;
  }

  const prompt = (): Prompt => ({
    id: ++prompts, kind: "permission", title: "Do you want to proceed?", options: [], acceptsText: false,
    source: "screen", hash: "screen-" + prompts,
  });

  async function welcome() {
    if (welcomed || !stream) return;
    welcomed = true;
    welcomes++;
    const unseen = unmerged();
    const applied = (entry: Answer) => runner.typed.has(finals.get(entry.id) ?? "");
    const holds = (entry: Answer, text: string) => entry.reviewed.has(text)
      ? !unseen && sameRevision(live, entry.accepted) && shown === entry.accepted.id : shown === undefined;
    const intact = answers.filter(entry => entry.complete && !delivered(entry) && (applied(entry) ||
      (!entry.spoiled && entry.cursor === runner.out && waits(entry).every(text => holds(entry, text)))));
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
      const accepted = live, generation = ready();
      if (!accepted || shown !== accepted.id) return;
      if (generation === undefined) {
        if (welcomed) stats.refused++;
        return;
      }
      const id = "answer-" + ++serial;
      const delivery = inputs.begin(intent(id, "answer"), mutant === "honest-receipt" ? unrecorded : append, undefined, client.screenCursor);
      const entry: Answer = {
        id, accepted, generation, cursor: client.screenCursor, wrote: [], reviewed: new Set(), applied: [], complete: false, spoiled: false,
      };
      const press = (reviewed: boolean, final: boolean) => {
        const text = id + "/" + entry.wrote.length;
        entry.wrote.push(text);
        if (reviewed) entry.reviewed.add(text);
        owners.set(text, entry);
        finals.set(id, text);
        client.write(text, wrap(delivery.frame(final, rule(entry, reviewed)), entry.wrote.length === 1, final));
        if (!written.has(text)) broken["written-at-once"] ??= text + " waited unsent in the queue";
      };
      answers.push(entry);
      for (let key = 1; key <= keys; key++) {
        if (key > 1) await nextTurn();
        if (!before(entry, true)) return;
        press(true, !feedback && key === keys);
      }
      if (!feedback) {
        entry.complete = true;
        return delivery.finish("still-open", false);
      }
      entry.text = async () => {
        entry.text = undefined;
        for (const final of [false, true]) {
          if (!before(entry, false)) return;
          press(false, final);
        }
        entry.complete = true;
        await delivery.finish("closed", false);
      };
    },
    async text() {
      await answers.find(entry => entry.text)?.text?.();
    },
    async key() {
      const id = "key-" + ++serial;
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
      live = prompt();
      shown = live.id;
      emit();
    },
    close() {
      if (!welcomed) return;
      live = shown = undefined;
      emit();
    },
    redraw() {
      if (!welcomed) return;
      shown = -(++redraws);
      emit();
    },
    clear() {
      if (!welcomed) return;
      shown = undefined;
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
      pass(waiting.frame);
      waiting.done();
    },
    lag() {
      if (welcomed) lagging = true;
    },
    deliver() {
      lagging = false;
      for (const frame of transit.splice(0)) receive(frame);
    },
    async disconnect(arrivals: (flight: number) => number) {
      if (!welcomed || !stream) return;
      const flight = held ? [...transit, held.frame] : transit;
      for (const frame of flight.slice(0, arrivals(flight.length))) receive(frame, false);
      const reopened = new Promise<void>(resolve => { greeted = resolve; });
      dropping = true;
      stream.destroy();
      await within(reopened, "the link did not reconnect");
      dropping = false;
      stats.reconnects++;
    },
    stats: () => ({ ...stats, delivered: answers.filter(delivered).length }),
    verify(context = "") {
      for (const name of ["link", "written-at-once", "retired-silent", "bound-frame", "merged-hooks", "intact-replayed"] as const) {
        assert.ok(!broken[name], name + context + ": " + broken[name]);
      }
      for (const entry of answers) {
        const unsent = entry.wrote.filter(text => !written.has(text));
        assert.ok(!unsent.length, "written-at-once" + context + ": " + unsent.join(" ") + " is queued unsent");
        const expected = delivered(entry) ? entry.wrote : entry.wrote.slice(0, entry.applied.length);
        assert.ok(entry.applied.join() === expected.join(),
          "ordered-frames" + context + ": the runner applied " + (entry.applied.join(" ") || "nothing") + " and the answer wrote " + entry.wrote.join(" "));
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
    },
    stop() {
      dropping = true;
      client.close();
    },
  };
}

test("an answer is refused while a held stream keeps an earlier frame, and ordinary keys still queue behind it", async () => {
  const sim = rig();
  try {
    await sim.start();
    sim.block();
    await sim.key();
    await sim.answer(1, false);
    await sim.key();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], []);
    assert.equal(sim.history.some(event => event.data.op === "answer"), false, "an answer was accepted while the link could not write");
    sim.drain();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-1", "key-2"]);
    await sim.answer(1, false);
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-1", "key-2", "answer-3/0"]);
    assert.equal(sim.inputs.receipts.get("answer-3")?.state, "delivered");
    assert.deepEqual(sim.stats(), { delivered: 1, replayed: 0, reconnects: 0, refused: 1, request: 0, hook: 0, cursor: 0 });
    sim.verify();
  } finally {
    sim.stop();
  }
});

test("a reconnect replays an intact answer in the order it was written and holds back one whose request a hook changed", async () => {
  const sim = rig();
  try {
    await sim.start();
    sim.lag();
    await sim.answer(2, false);
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], []);
    await sim.disconnect(() => 0);
    await sim.welcome();
    assert.deepEqual([...sim.runner.typed], ["answer-1/0", "answer-1/1"]);
    assert.equal(sim.inputs.receipts.get("answer-1")?.state, "delivered");

    sim.lag();
    await sim.answer(1, false);
    sim.hook();
    await sim.settle();
    await sim.disconnect(() => 0);
    await sim.welcome();
    assert.deepEqual([...sim.runner.typed], ["answer-1/0", "answer-1/1"]);
    assert.equal(sim.inputs.receipts.get("answer-2")?.state, "uncertain");
    assert.deepEqual(sim.history.filter(event => event.data.spriteRetired).map(event => event.data.requestId), ["answer-2"]);
    assert.deepEqual(sim.stats(), { delivered: 1, replayed: 1, reconnects: 2, refused: 0, request: 1, hook: 0, cursor: 0 });
    sim.verify();
  } finally {
    sim.stop();
  }
});

const script = [
  "answer",
  "block", "key", "answer", "drain",
  "block", "answer2", "drain",
  "feedback", "clear", "text", "replace",
  "lag", "answer2", "disconnect", "welcome",
  "lag", "answer2", "hook", "disconnect", "welcome", "key",
  "lag", "answer", "disconnect", "hook", "welcome",
  "lag", "hook", "answer", "disconnect", "welcome",
  "lag", "answer", "disconnect", "output", "welcome",
] as const;
const mix = [
  "answer", "answer", "answer", "answer", "answer", "feedback", "feedback", "text", "text", "key", "key", "hook", "hook",
  "replace", "replace", "replace", "redraw", "clear", "output", "block", "drain", "drain", "lag", "lag", "lag", "lag", "deliver", "deliver",
  "disconnect", "disconnect", "disconnect", "welcome", "welcome", "welcome", "welcome", "welcome", "welcome",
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
      if (operation === "answer2") await sim.answer(2, false);
      else if (operation === "answer" || operation === "feedback") await sim.answer(1 + pick(3), operation === "feedback");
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
      else if (operation === "lag") sim.lag();
      else if (operation === "deliver") sim.deliver();
      else if (operation === "disconnect") await sim.disconnect(flight => pick(flight + 1));
      else await sim.welcome();
      await sim.settle(context);
      sim.verify(context);
    }
    return sim.stats();
  } finally {
    sim.stop();
  }
}

test("the Sprite link never holds an unsent answer frame and replays only an intact answer", { timeout: 120_000 }, async t => {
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
