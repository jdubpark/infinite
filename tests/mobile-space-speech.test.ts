import assert from "node:assert/strict";
import { test } from "node:test";
import type { FeedSpace, FeedSpaceEvent, FeedSpaceSpeaker } from "../packages/attention/src/feed/types.ts";
import { SpaceSpeechPlayback, type SpeechState } from "../apps/mobile/src/features/feed/spaceSpeechPlayback.ts";

type Engine = Awaited<ReturnType<ConstructorParameters<typeof SpaceSpeechPlayback>[0]>>;
type Options = Parameters<Engine["speak"]>[1];

const profile = (id: string, voiceIndex: number): FeedSpaceSpeaker => ({
  id, handle: id, displayName: id, voiceIndex, origin: "swarm-persona",
  accentColor: "#ffffff", avatarInitials: id[0]!, status: "idle",
});
const room = (events: FeedSpaceEvent[], id = "room"): FeedSpace => ({
  id, topic: "Build status", startedAt: "2026-01-01", speakers: [profile("alpha", 0), profile("beta", 1)],
  onStage: ["alpha", "beta"], events, endReason: null,
});
const speech = (seq: number, agentId: string, body: string): FeedSpaceEvent => ({ seq, kind: "speech", agentId, body });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(voices: Awaited<ReturnType<Engine["getAvailableVoicesAsync"]>>) {
  let state: SpeechState = { speaking: null, error: null, stopping: false };
  let finishStop: (() => void) | null = null;
  const spoken: { text: string; options: Options }[] = [];
  const engine: Engine = {
    maxSpeechInputLength: 4000,
    getAvailableVoicesAsync: async () => voices,
    speak: (text, options) => spoken.push({ text, options }),
    stop: () => new Promise<void>(resolve => { finishStop = resolve; }),
  };
  const playback = new SpaceSpeechPlayback(async () => engine, value => { state = value; });
  return { playback, spoken, state: () => state, completeStop: () => { assert.ok(finishStop); finishStop(); } };
}

const style = ({ voice, pitch, rate }: Options) => ({ voice, pitch, rate });

test("listening tunes in to the current speech and serializes new speech with stable distinct agent voices", async () => {
  const { playback, spoken, state } = setup([
    { identifier: "voice-b", language: "en-GB" }, { identifier: "voice-a", language: "en-US" },
    { identifier: "voice-c", language: "de" },
  ]);
  const initial = [speech(1, "alpha", "Old speech"), { seq: 2, kind: "join", agentId: "beta" } as const,
    speech(3, "beta", "Current speech"), { seq: 4, kind: "question", body: "Any questions?" } as const];
  playback.update(room(initial), false);
  await tick();
  assert.equal(spoken.length, 0);
  playback.update(room(initial), true);
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["Current speech"]);
  assert.equal(state().speaking, null);
  spoken[0]!.options.onStart();
  assert.equal(state().speaking, "beta");
  const next = [...initial, speech(5, "alpha", "Next"), { seq: 6, kind: "leave", agentId: "beta" } as const,
    speech(7, "beta", "Last")];
  playback.update(room(next), true);
  playback.update(room(initial), true);
  playback.update(room(next), true);
  await tick();
  assert.equal(spoken.length, 1);
  spoken[0]!.options.onDone();
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["Current speech", "Next"]);
  spoken[1]!.options.onStart();
  assert.equal(state().speaking, "alpha");
  spoken[0]!.options.onDone();
  assert.equal(state().speaking, "alpha");
  assert.notEqual(spoken[0]!.options.voice, spoken[1]!.options.voice);
  assert.ok(spoken.every(call => ["voice-a", "voice-b"].includes(call.options.voice!)));
  spoken[1]!.options.onDone();
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["Current speech", "Next", "Last"]);
  assert.deepEqual(style(spoken[2]!.options), style(spoken[0]!.options));
  spoken[2]!.options.onDone();
  playback.update(room(next), true);
  await tick();
  assert.equal(spoken.length, 3);
  assert.deepEqual(state(), { speaking: null, error: null, stopping: false });
});

test("mute and room changes cancel pending speech and wait for stop before allowing new speech", async () => {
  const { playback, spoken, state, completeStop } = setup([]);
  const first = [speech(1, "alpha", "First")];
  playback.update(room(first), true);
  await tick();
  spoken[0]!.options.onStart();
  const queued = [...first, speech(2, "beta", "Queued")];
  playback.update(room(queued), true);
  playback.update(room(queued), false);
  assert.equal(state().speaking, null);
  const missed = [...queued, speech(3, "alpha", "Missed"), speech(4, "beta", "Live")];
  playback.update(room(missed), true);
  spoken[0]!.options.onDone();
  await tick();
  assert.equal(spoken.length, 1);
  completeStop();
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["First", "Live"]);
  spoken[1]!.options.onStart();
  spoken[0]!.options.onStopped();
  assert.equal(state().speaking, "beta");
  assert.notDeepEqual(style(spoken[0]!.options), style(spoken[1]!.options));
  const nextRoom = room([speech(1, "alpha", "New room")], "new-room");
  playback.update({ ...nextRoom, speakers: [...nextRoom.speakers].reverse() }, true);
  await tick();
  assert.equal(spoken.length, 2);
  completeStop();
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["First", "Live", "New room"]);
  assert.deepEqual(style(spoken[0]!.options), style(spoken[2]!.options));
  spoken[2]!.options.onStart();
  playback.update({ ...nextRoom, endReason: "Ended" }, true);
  assert.deepEqual(style(spoken[0]!.options), style(spoken[2]!.options));
  spoken[2]!.options.onStart();
  assert.deepEqual(state(), { speaking: null, error: null, stopping: true });
  completeStop();
  await tick();
  assert.equal(state().stopping, false);
});

test("listening prepares voices before the first reply and discards audio if the listener leaves during preparation", async () => {
  let loads = 0;
  let inventories = 0;
  let releaseVoices!: (voices: Awaited<ReturnType<Engine["getAvailableVoicesAsync"]>>) => void;
  const voiceInventory = new Promise<Awaited<ReturnType<Engine["getAvailableVoicesAsync"]>>>(resolve => {
    releaseVoices = resolve;
  });
  const spoken: { text: string; options: Options }[] = [];
  const engine: Engine = {
    maxSpeechInputLength: 4000,
    getAvailableVoicesAsync: () => { inventories++; return voiceInventory; },
    speak: (text, options) => spoken.push({ text, options }),
    stop: async () => {},
  };
  const playback = new SpaceSpeechPlayback(async () => { loads++; return engine; }, () => {});
  const waiting = room([{ seq: 1, kind: "join", agentId: "alpha" }, { seq: 2, kind: "join", agentId: "beta" }]);
  playback.update(waiting, false);
  playback.update({ ...waiting, endReason: "Ended" }, true);
  await tick();
  assert.deepEqual({ loads, inventories, spoken: spoken.length }, { loads: 0, inventories: 0, spoken: 0 });

  playback.update(waiting, true);
  playback.update(waiting, true);
  await tick();
  assert.deepEqual({ loads, inventories, spoken: spoken.length }, { loads: 1, inventories: 1, spoken: 0 });
  const firstReply = room([...waiting.events, speech(3, "alpha", "First reply")]);
  playback.update(firstReply, true);
  playback.suspend();
  releaseVoices([{ identifier: "voice-a", language: "en-US" }]);
  await tick();
  assert.deepEqual(spoken, []);

  playback.update(firstReply, true);
  await tick();
  assert.deepEqual(spoken, []);
  const rejoined = {
    ...room([...firstReply.events, { seq: 4, kind: "join", agentId: "gamma" }, speech(5, "gamma", "Live reply")]),
    speakers: [...waiting.speakers, profile("gamma", 2)],
  };
  playback.update(rejoined, true);
  await tick();
  assert.deepEqual(spoken.map(call => call.text), ["Live reply"]);
  assert.equal(spoken[0]!.options.voice, "voice-a");
  assert.deepEqual({ loads, inventories }, { loads: 1, inventories: 1 });
  spoken[0]!.options.onDone();
});

test("leaving while speech initializes prevents delayed audio, and missing speech keeps the transcript usable", async () => {
  const activeRoom = room([speech(1, "alpha", "Current")]);
  let release!: (engine: Engine) => void;
  const spoken: string[] = [];
  const playback = new SpaceSpeechPlayback(() => new Promise(resolve => { release = resolve; }), () => {});
  playback.update(activeRoom, true);
  playback.suspend();
  release({
    maxSpeechInputLength: 4000,
    getAvailableVoicesAsync: async () => [],
    speak: (text) => spoken.push(text),
    stop: async () => {},
  });
  await tick();
  assert.deepEqual(spoken, []);
  for (const initial of [room([]), activeRoom]) {
    const states: SpeechState[] = [];
    const unavailable = new SpaceSpeechPlayback(async () => { throw new Error("Missing native module"); }, state => states.push(state));
    unavailable.update(initial, true);
    await tick();
    assert.deepEqual(states.at(-1), { speaking: null, error: "Speech is unavailable on this device.", stopping: false });
    unavailable.update(room([...activeRoom.events, speech(2, "beta", "Next")]), true);
    await tick();
    assert.equal(states.length, 1);
  }
});

test("Mute retries a failed stop without waiting for another utterance and reports persistent failures", async () => {
  const states: SpeechState[] = [];
  let stops = 0;
  const engine: Engine = {
    maxSpeechInputLength: 4000,
    getAvailableVoicesAsync: async () => [],
    speak: (_text, options) => options.onStart(),
    stop: async () => {
      stops++;
      if (stops !== 2) throw new Error("Device busy");
    },
  };
  const playback = new SpaceSpeechPlayback(async () => engine, state => states.push(state));
  const turns = [speech(1, "alpha", "First")];
  playback.update(room(turns), true);
  await tick();
  playback.suspend();
  assert.equal(states.at(-1)?.stopping, true);
  await tick();
  assert.equal(stops, 2);
  assert.deepEqual(states.at(-1), { speaking: null, stopping: false, error: null });
  playback.update(room([...turns, speech(2, "beta", "Second")]), true);
  await tick();
  playback.suspend();
  await tick();
  assert.equal(stops, 4);
  playback.update(room(turns), false);
  assert.match(states.at(-1)?.error ?? "", /may still be playing/);
});
