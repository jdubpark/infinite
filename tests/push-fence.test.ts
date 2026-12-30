import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { PushStore, type PushMessage, type PushTicket } from "../packages/host/src/push.js";
import { Notifier } from "../packages/host/src/notifier.js";
import type { Attention } from "@infinite/attention";

const TOKEN = "ExponentPushToken[fenceToken01]";
const OTHER = "ExponentPushToken[fenceToken02]";

const att = (state: Attention["state"], promptId?: number): Attention => ({
  state, since: "t", source: "hook", now: "Do you want to proceed?",
  prompt: promptId ? { id: promptId, kind: "permission", title: "Do you want to proceed?", options: [], acceptsText: false, source: "hook" } : undefined,
  lastActivityAt: "t", hooks: "active", hookErrors: 0, sawTurnEnd: false,
});

function gatedSender() {
  const batches: PushMessage[][] = [];
  const gates: ((tickets: (message: PushMessage) => PushTicket) => void)[] = [];
  const sender = (messages: PushMessage[]) => new Promise<PushTicket[]>((resolve) => {
    batches.push(messages);
    gates.push((ticket) => resolve(messages.map(ticket)));
  });
  return { sender, batches, gates };
}

const gone = (): PushTicket => ({ status: "error", details: { error: "DeviceNotRegistered" } });

async function primedNotifier(store: PushStore, sender: (messages: PushMessage[]) => Promise<PushTicket[]>, id: string) {
  const session = { id, title: `Session ${id}`, provider: "claude", status: "running", attention: att("working") };
  const notifier = new Notifier({ list: async () => [session] } as never, store, sender, { detail: "minimal", events: ["needs-you"], intervalMs: 100_000, machineId: "machine-1" });
  await notifier.tick();
  session.attention = att("needs-you", 1);
  return notifier;
}

test("a stale DeviceNotRegistered ticket leaves a registration made while the send was in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-fence-"));
  try {
    const store = new PushStore(dir, randomBytes(32));
    const first = store.add("controller", TOKEN, "android");
    const { sender, batches, gates } = gatedSender();
    const notifier = await primedNotifier(store, sender, "s1");
    const inFlight = notifier.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches.length, 1);
    const fresh = store.add("controller", TOKEN, "android");
    assert.ok(fresh.generation > first.generation);
    gates[0]!(gone);
    await inFlight;
    assert.deepEqual(store.list().map((row) => [row.deviceId, row.token, row.generation]), [["controller", TOKEN, fresh.generation]]);
    for (const message of batches.flat()) assert.deepEqual(Object.keys(message.data).sort(), ["machineId", "url"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a re-registration survives two overlapping sends that both report the old registration gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-fence-"));
  try {
    const store = new PushStore(dir, randomBytes(32));
    store.add("controller", TOKEN, "android");
    const a = gatedSender();
    const b = gatedSender();
    const first = await primedNotifier(store, a.sender, "s1");
    const second = await primedNotifier(store, b.sender, "s2");
    const ticks = [first.tick(), second.tick()];
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(a.batches.length + b.batches.length, 2);
    const fresh = store.add("controller", TOKEN, "android");
    b.gates[0]!(gone);
    a.gates[0]!(gone);
    await Promise.all(ticks);
    assert.deepEqual(store.targets(), [{ deviceId: "controller", token: TOKEN, generation: fresh.generation }]);
    a.gates.length = 0;
    const third = await primedNotifier(store, a.sender, "s3");
    const tick = third.tick();
    await new Promise((resolve) => setImmediate(resolve));
    a.gates[0]!(gone);
    await tick;
    assert.deepEqual(store.list(), [], "a failure for the current generation still removes it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a re-registration survives two overlapping ticks on the same Notifier instance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-fence-"));
  try {
    const store = new PushStore(dir, randomBytes(32));
    store.add("controller", TOKEN, "android");
    const { sender, batches, gates } = gatedSender();
    const session = { id: "s-overlap", title: "Overlap", provider: "claude", status: "running", attention: att("working") };
    const notifier = new Notifier({ list: async () => [session] } as never, store, sender, { detail: "minimal", events: ["needs-you"], intervalMs: 100_000 });
    await notifier.tick();
    session.attention = att("needs-you", 1);
    const firstTick = notifier.tick();
    await new Promise((resolve) => setImmediate(resolve));
    session.attention = att("needs-you", 2);
    const secondTick = notifier.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches.length, 2);
    const fresh = store.add("controller", TOKEN, "android");
    gates[1]!(gone);
    gates[0]!(gone);
    await Promise.all([firstTick, secondTick]);
    assert.deepEqual(store.targets(), [{ deviceId: "controller", token: TOKEN, generation: fresh.generation }]);
    session.attention = att("needs-you", 3);
    const thirdTick = notifier.tick();
    await new Promise((resolve) => setImmediate(resolve));
    gates[2]!(gone);
    await thirdTick;
    assert.deepEqual(store.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main check and fuse acknowledgement map tickets to the right notice with two targets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-fence-"));
  try {
    const store = new PushStore(dir, randomBytes(32));
    store.add("controller", TOKEN, "android");
    store.add("viewer", OTHER, "ios");
    const accepted: number[] = [];
    const marked: string[][] = [];
    const mainCheck = {
      notices: () => [{ projectId: "p", label: "Alpha", notice: 7, outcome: "passed" as const, summary: { head: "a".repeat(40), outcome: "passed", expected: 1 } as never }],
      accepted: (_projectId: string, notice: number) => { accepted.push(notice); },
    };
    const fuse = {
      interrupts: () => [{ tripId: "trip-1", scope: "host" as const, label: "the host", cause: "unmeasurable" as const, ownerClose: false, openedAt: "2026-12-01T00:00:00.000Z" }],
      markAnnounced: (ids: readonly string[]) => { marked.push([...ids]); },
    };
    let sent: PushMessage[] = [];
    const sender = async (messages: PushMessage[]) => {
      sent = messages;
      return messages.map((message): PushTicket =>
        message.collapseId.startsWith("main-check") && message.to === OTHER ? { status: "ok", id: "x" } : { status: "error", message: "network" });
    };
    const notifier = new Notifier({ list: async () => [] } as never, store, sender, { detail: "minimal", events: ["main-check", "autonomy-interrupt"], intervalMs: 100_000 },
      undefined, undefined, undefined, fuse, undefined, mainCheck);
    await notifier.tick();
    assert.deepEqual(sent.map((message) => [message.collapseId.split(":")[0], message.to]), [["main-check", TOKEN], ["main-check", OTHER], ["interrupt", TOKEN], ["interrupt", OTHER]]);
    assert.deepEqual(accepted, [7]);
    assert.deepEqual(marked, []);
    assert.equal(store.list().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a store issues a new generation per registration and keeps one row per device and per token", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-fence-"));
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  try {
    const key = randomBytes(32);
    const store = new PushStore(dir, key, { lifetimeDays: 7, now: () => now });
    const a = store.add("controller", TOKEN, "android");
    const b = store.add("controller", TOKEN, "android");
    assert.ok(b.generation > a.generation);
    assert.equal(b.expiresAt, "2026-12-08T00:00:00.000Z");
    assert.equal(store.removeIfExact(a), false);
    store.add("viewer", TOKEN, "ios");
    assert.deepEqual(store.list().map((row) => row.deviceId), ["viewer"]);
    assert.equal(store.removeForDevice("controller", TOKEN), false);
    assert.equal(store.list().length, 1);
    now += 7 * 86_400_000;
    assert.deepEqual(store.targets(), []);
    assert.equal(store.list().length, 1, "an expired row stays listed until the next write");
    assert.equal(store.migrate(), true);
    assert.deepEqual(store.list(), []);
    const c = store.add("controller", OTHER, "android");
    assert.ok(c.generation > b.generation, "an emptied store never reissues a generation");
    const paired = new PushStore(dir, key, { lifetimeDays: 7, now: () => now, devices: new Set(["viewer"]) });
    assert.deepEqual(paired.targets(), [], "a device that is no longer paired gets no push even before its row is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
