import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Prompt } from "@infinite/attention";
import { sameRevision } from "../packages/host/src/prompt-revision.js";
import { SpriteLinkClient, type FrameReceipt } from "../packages/host/src/sprites/link-client.js";
import { encodeLine, helloSchema, hostFrameSchema, JsonLines, type HostFrame } from "../packages/host/src/sprites/link-protocol.js";
import { SpriteInputs, type StoredReceipt } from "../packages/host/src/sprites/worker-input.js";
import type { Event } from "../packages/host/src/types.js";

const invariants = [
  "bound-frame", "never-replayed", "written-at-once", "ordered-frames", "retired-silent", "honest-receipt", "uninterrupted-delivered",
  "welcome-delivered", "wait-cursor",
] as const;
type Invariant = typeof invariants[number];
type Mutant = Invariant | "unchecked-wait";
const mutations: readonly (readonly [Mutant, Invariant])[] = [
  ...invariants.map(invariant => [invariant, invariant] as const), ["unchecked-wait", "bound-frame"],
];
type Delivery = ReturnType<SpriteInputs["begin"]>;
type Answer = {
  id: string; accepted: Prompt; generation: number; link: number; delivery: Delivery; plan: boolean[]; wrote: string[];
  reviewed: Set<string>; applied: string[]; acked: number; final?: string; complete: boolean; waited: number; reported: boolean;
  began?: { cursor?: number; out: number };
};
const WAITS = 2;

const stamp = new Date(0).toISOString();
const typed = (frame: HostFrame) => frame.k === "i" ? Buffer.from(frame.d, "base64").toString() : "";
const asked = (id: string) => ({ k: "h" as const, id, path: "/hook/claude", body: "{}" });

async function within(work: Promise<void>, failure: string) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(failure)), 10_000); });
  try { await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

function rig(mutant?: Mutant) {
  const history: Event[] = [];
  const retired = new Set<unknown>();
  const silent = new Set<string>();
  const inputs = new SpriteInputs();
  const runner = { applied: 0, out: 0, typed: new Set<string>(), pending: new Set<string>() };
  const owners = new Map<string, Answer>();
  const finals = new Map<string, string | undefined>();
  const written = new Map<string, number[]>();
  const carried = new Map<string, number>();
  const answers: Answer[] = [];
  const broken: Partial<Record<"link" | Invariant, string>> = {};
  const stats = { delivered: 0, reconnects: 0, refused: 0, changed: 0, retired: 0, replayed: 0, held: 0, waited: 0, recovered: 0, moved: 0 };
  let live: Prompt | undefined;
  let shown: number | undefined;
  let prompts = 0, merges = 0, redraws = 0, hooks = 0, serial = 0, link = 0, activity = 0, outFrom = 0;
  let welcomed = false, blocked = false, lagging = false, dropping = false;
  let held: { frame: HostFrame; done: () => void } | undefined;
  let transit: HostFrame[] = [];
  let stream: Duplex | undefined;
  let greeted: (() => void) | undefined;

  const delivered = (entry: Answer) => inputs.receipts.get(entry.id)?.state === "delivered";
  const writes = () => mutant === "written-at-once" || client.writesNow !== false;

  const append = (type: Event["type"], data: Event["data"]) => {
    const event = { seq: history.length + 1, at: stamp, type, data };
    history.push(event);
    if (!data.spriteRetired) return event;
    retired.add(data.requestId);
    if (answers.some(answer => answer.id === data.requestId)) stats.retired++;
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
      const entry = owners.get(typed(frame));
      runner.typed.add(typed(frame));
      entry?.applied.push(typed(frame));
      if (entry && acknowledge) entry.acked++;
      if (!acknowledge) silent.add(typed(frame));
    }
    if (acknowledge) stream?.push(encodeLine({ ack: runner.applied }));
  }

  function pass(frame: HostFrame) {
    if (lagging) transit.push(frame);
    else receive(frame);
  }

  function connect() {
    const lines = new JsonLines();
    const own = ++link;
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
          const sends = written.get(text) ?? [];
          if (entry) {
            if (sends.length) broken["never-replayed"] ??= text + " was written again on connection " + own;
            if (retired.has(entry.id)) broken["retired-silent"] ??= text + " was written after its answer was retired";
            if (entry.reviewed.has(text) && !sameRevision(live, entry.accepted)) broken["bound-frame"] ??= text + " was written after its request changed";
            if (!entry.reviewed.has(text) && shown !== undefined) broken["bound-frame"] ??= text + " was written while the screen showed a dialog";
            if (!entry.reviewed.has(text) && entry.began?.out !== runner.out) broken["wait-cursor"] ??= text + " was written after output arrived during its wait";
          } else if (sends.length) stats.replayed++;
          if (frame.k === "i") written.set(text, [...sends, own]);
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
    async onHook() {
      activity++;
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

  function wrap(receipt: FrameReceipt, text: string, first: boolean, final: boolean): FrameReceipt {
    const replay = mutant === "retired-silent" && !first ? () => true
      : mutant === "ordered-frames" ? () => final
      : (lastOut?: number) => receipt.replay?.(lastOut) ?? true;
    return {
      ...receipt,
      replay(lastOut) {
        const kept = replay(lastOut);
        if (kept) carried.set(text, link);
        return kept;
      },
      ...(mutant === "uninterrupted-delivered" && final ? { applied() {} } : {}),
      ...(mutant === "welcome-delivered" && final ? { applied() { if (!silent.has(text)) receipt.applied(); } } : {}),
    };
  }

  async function advance(entry: Answer) {
    const reviewed = entry.plan[0], final = entry.plan.length === 1;
    if (!reviewed) entry.began ??= { cursor: client.screenCursor, out: runner.out };
    if (!reviewed && client.connected && !writes() && entry.waited < WAITS) {
      if (!entry.waited++) stats.waited++;
      return true;
    }
    const current = reviewed
      ? (mutant === "bound-frame" || sameRevision(live, entry.accepted)) && shown === entry.accepted.id
      : shown === undefined;
    const moved = !reviewed && mutant !== "wait-cursor" && client.screenCursor !== entry.began?.cursor;
    const unchecked = mutant === "unchecked-wait" && !reviewed && entry.waited > 0;
    if (!writes() || !unchecked && (moved || !current || client.inputGeneration === undefined || client.answerGeneration !== entry.generation)) {
      if (moved) stats.moved++;
      else if (!current) stats.changed++;
      else if (welcomed && link === entry.link) stats.refused++;
      entry.plan = [];
      return false;
    }
    entry.plan.shift();
    const text = entry.id + "/" + entry.wrote.length;
    entry.wrote.push(text);
    if (reviewed) entry.reviewed.add(text);
    if (final) finals.set(entry.id, entry.final = text);
    owners.set(text, entry);
    client.write(text, wrap(entry.delivery.frame(final, mutant === "never-replayed"), text, entry.wrote.length === 1, final));
    if (!written.get(text)?.includes(entry.link)) broken["written-at-once"] ??= text + " waited unsent in the queue";
    if (!final) return true;
    entry.complete = true;
    await entry.delivery.finish(reviewed ? "still-open" : "closed", false);
    return true;
  }

  const prompt = (): Prompt => ({
    id: ++prompts, kind: "permission", title: "Do you want to proceed?", options: [], acceptsText: false,
    source: "screen", hash: "screen-" + prompts,
  });

  async function welcome(hold = false) {
    if (welcomed || !stream) return;
    welcomed = true;
    blocked = hold;
    const reported = answers.filter(entry => entry.final !== undefined && runner.typed.has(entry.final));
    let lines = encodeLine({ hello: { v: 2, lastApplied: runner.applied, lastOut: runner.out, pending: [...runner.pending].map(asked) } });
    for (let n = outFrom + 1; n <= runner.out; n++) lines += encodeLine({ k: "o", n, t: 1, d: "YQ==" });
    stream.push(lines);
    await settle();
    assert.ok(client.connected, "the link did not come up");
    for (const entry of reported) {
      if (!entry.reported && entry.acked < entry.wrote.length) stats.recovered++;
      entry.reported = true;
    }
    if (hold && held) stats.held++;
  }

  return {
    history, inputs, runner, settle, welcome,
    async start() {
      await within(opened, "the link did not open");
      live = prompt();
      shown = live.id;
      await welcome();
    },
    async answer(keys: number, feedback: boolean, burst = keys) {
      const accepted = live, generation = client.answerGeneration;
      if (!accepted || shown !== accepted.id) return;
      if (generation === undefined || !writes()) {
        if (welcomed) stats.refused++;
        return;
      }
      const id = "answer-" + ++serial;
      const delivery = inputs.begin(intent(id, "answer"), mutant === "honest-receipt" ? unrecorded : append, undefined, client.screenCursor);
      const entry: Answer = {
        id, accepted, generation, link, delivery, plan: [...Array<boolean>(keys).fill(true), ...(feedback ? [false] : [])],
        wrote: [], reviewed: new Set(), applied: [], acked: 0, complete: false, waited: 0, reported: false,
      };
      answers.push(entry);
      finals.set(id, undefined);
      for (let key = 0; key < burst; key++) {
        if (key) await nextTurn();
        if (!await advance(entry)) return;
      }
    },
    async next() {
      const entry = answers.find(answer => answer.plan.length);
      if (entry) await advance(entry);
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
      const fail = (name: "link" | Invariant, detail?: string) => assert.fail(name + context + ": " + detail);
      const flagged = (...names: ("link" | Invariant)[]) => { for (const name of names) if (broken[name]) fail(name, broken[name]); };
      flagged("link", "retired-silent", "bound-frame", "wait-cursor");
      for (const entry of answers) {
        const expected = delivered(entry) ? entry.wrote : entry.wrote.slice(0, entry.applied.length);
        if (entry.applied.join() !== expected.join() || (delivered(entry) && entry.final !== entry.wrote.at(-1)))
          fail("ordered-frames", "the runner applied " + (entry.applied.join(" ") || "nothing") + " and the answer wrote " +
            entry.wrote.join(" ") + " with " + (entry.final ?? "no") + " final frame");
      }
      flagged("never-replayed", "written-at-once");
      for (const [text, id] of carried)
        if (id === link && !written.get(text)?.includes(id)) fail("written-at-once", text + " waits unsent on connection " + id);
      const recovered = new SpriteInputs();
      for (const event of history) recovered.restore(event, () => "");
      recovered.welcome(runner.applied, (type, data) => ({ seq: history.length + 1, at: stamp, type, data }));
      for (const [id, final] of finals) {
        for (const [view, saved] of [["worker", inputs.receipts.get(id)], ["journal", recovered.receipts.get(id)]] as const) {
          if (saved?.state === "delivered" && !(final !== undefined && runner.typed.has(final)))
            fail("honest-receipt", "the " + view + " reports " + id + " delivered and the runner never typed " + (final ?? "a final frame"));
        }
      }
      for (const entry of answers) {
        if (entry.complete && entry.acked === entry.wrote.length && !delivered(entry))
          fail("uninterrupted-delivered", entry.id + " was acknowledged on an uninterrupted link and is not delivered");
      }
      for (const entry of answers.filter(answer => answer.reported)) {
        for (const [view, saved] of [["worker", inputs.receipts.get(entry.id)], ["journal", recovered.receipts.get(entry.id)]] as const) {
          if (saved?.state !== "delivered")
            fail("welcome-delivered", "a welcome reported " + entry.final + " applied and the " + view + " does not report " + entry.id + " delivered");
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
    assert.deepEqual(sim.stats(), { delivered: 1, reconnects: 0, refused: 1, changed: 0, retired: 0, replayed: 0, held: 0, waited: 0, recovered: 0, moved: 0 });
    sim.verify();
  } finally {
    sim.stop();
  }
});

test("a reconnect retires an answer in transit, replays ordinary input on a held connection and refuses an answer behind it", async () => {
  const sim = rig();
  try {
    await sim.start();
    sim.lag();
    await sim.answer(2, false);
    await sim.key();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], []);
    await sim.disconnect(() => 0);
    await sim.welcome(true);
    assert.deepEqual([...sim.runner.typed], []);
    assert.equal(sim.inputs.receipts.get("answer-1")?.state, "uncertain");
    assert.deepEqual(sim.history.filter(event => event.data.spriteRetired).map(event => event.data.requestId), ["answer-1"]);
    await sim.answer(1, false);
    assert.equal(sim.history.filter(event => event.data.op === "answer").length, 1, "an answer was accepted behind a replayed frame the link had not written");
    sim.drain();
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-2"], "the reconnect replayed an answer frame");
    await sim.answer(1, false);
    await sim.settle();
    assert.deepEqual([...sim.runner.typed], ["key-2", "answer-3/0"]);
    assert.equal(sim.inputs.receipts.get("answer-3")?.state, "delivered");
    assert.deepEqual(sim.stats(), { delivered: 1, reconnects: 1, refused: 1, changed: 0, retired: 1, replayed: 1, held: 1, waited: 0, recovered: 0, moved: 0 });
    sim.verify();
  } finally {
    sim.stop();
  }
});

const script = [
  "answer",
  "block", "key", "answer", "drain",
  "split", "hook", "next", "replace",
  "lag", "answer2", "disconnect", "welcome", "key", "key",
  "lag", "key", "disconnect", "welcome-held", "answer", "drain", "answer",
  "feedback", "clear", "next", "replace",
  "feedback", "clear", "block", "hook", "next", "drain", "next", "replace",
  "feedback", "clear", "block", "hook", "next", "redraw", "drain", "next", "replace",
  "feedback", "clear", "block", "hook", "next", "next", "next", "drain", "replace",
  "lag", "answer", "disconnect-applied", "welcome",
  "replace", "feedback", "clear", "block", "hook", "next", "output", "drain", "next",
] as const;
const mix = [
  "answer", "answer", "answer", "answer", "answer", "feedback", "feedback", "next", "next", "next", "next", "next", "key", "key",
  "hook", "hook", "replace", "replace", "replace", "redraw", "clear", "output", "block", "drain", "drain", "lag", "lag", "lag",
  "deliver", "deliver", "disconnect", "disconnect", "disconnect", "welcome", "welcome", "welcome", "welcome", "welcome-held", "welcome-held",
] as const;

async function simulate(seed: number, mutant?: Mutant) {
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
      else if (operation === "split") await sim.answer(2, false, 1);
      else if (operation === "answer" || operation === "feedback") {
        const keys = 1 + pick(3);
        await sim.answer(keys, operation === "feedback", 1 + pick(keys));
      } else if (operation === "next") await sim.next();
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
      else if (operation === "disconnect-applied") await sim.disconnect(flight => flight);
      else await sim.welcome(operation === "welcome-held");
      await sim.settle(context);
      sim.verify(context);
    }
    return sim.stats();
  } finally {
    sim.stop();
  }
}

test("the Sprite link writes an answer frame at once, on one connection, and never replays it", { timeout: 120_000 }, async t => {
  const seed = Number(process.env.SPRITE_ANSWER_FRAME_SEED ?? 681);
  t.diagnostic("SPRITE_ANSWER_FRAME_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  const coverage = await simulate(seed);
  t.diagnostic("coverage " + JSON.stringify(coverage));
  for (const [reached, count] of Object.entries(coverage)) assert.ok(count > 0, "the simulation never reached " + reached);
  for (const [mutant, invariant] of mutations) {
    const caught = await simulate(seed, mutant).then(() => "survived", error => error instanceof Error ? error.message : String(error));
    t.diagnostic("mutation " + caught + (mutant === invariant ? "" : " (" + mutant + ")"));
    assert.match(caught, new RegExp("^" + invariant + " seed=" + seed + " "));
  }
});
