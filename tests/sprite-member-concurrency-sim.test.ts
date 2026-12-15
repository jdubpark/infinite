import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { holdsWorkerSlot } from "../packages/host/src/team-launcher.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";

const seeds = [591, 592, 593, 594, 595, 596];
const mutations = ["reservation", "capacity", "sprites", "concurrent", "saved"] as const;
type Mutation = typeof mutations[number];

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function verifySaved(records: TeamRun[], members: TeamMember[], from: number, fail: (text: string) => void) {
  for (let index = Math.max(1, from); index < records.length; index++) {
    for (const before of records[index - 1].members) {
      const after = records[index].members.find(member => member.memberId === before.memberId);
      if (before.sprite?.name !== undefined && after?.sprite?.name !== before.sprite.name)
        fail("saved: " + before.memberId + " lost or changed its Sprite name in snapshot " + index);
      if (before.startedAt !== undefined && after?.startedAt !== before.startedAt)
        fail("saved: " + before.memberId + " lost or changed startedAt in snapshot " + index);
      if (before.status === "running" && after?.status === "queued")
        fail("saved: " + before.memberId + " went from running back to queued in snapshot " + index);
    }
  }
  const last = records.at(-1);
  for (const member of members) {
    const saved = last?.members.find(item => item.memberId === member.memberId);
    if (saved?.status !== member.status || saved?.sprite?.name !== member.sprite?.name ||
        saved?.pendingCapacity !== member.pendingCapacity || saved?.startedAt !== member.startedAt)
      fail("saved: the last snapshot differs from memory for " + member.memberId);
  }
}

async function simulateSeed(t: TestContext, initial: number, mutation?: Mutation) {
  t.diagnostic("Sprite member concurrency seed " + initial + (mutation ? " with the " + mutation + " mutation" : ""));
  let rng = initial;
  const pick = (count: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * count);
  };
  pick(1);
  const n = 2 + pick(3), p = 1 + pick(n), s = 1 + pick(n);
  const { f, state, members, stored, launcher, options } = await launcherFixture(t, undefined, { members: n, parallelism: p, maxSessions: s });
  const m = f.host.gate.status().liveCount + 1 + pick(n);
  f.config.maxSprites = m;
  t.diagnostic("members " + n + ", parallelism " + p + ", sessions " + s + ", Sprite limit " + m);

  let violation: string | undefined;
  const fail = (text: string) => { violation ??= text; };
  const forked = new Set<string>();
  let round = { entries: [] as string[], slots: 0, gate: Promise.resolve() };
  f.state.beforeFork = async target => {
    const index = round.entries.push(target);
    if (!state.records.at(-1)?.members.some(member => member.sprite?.name === target))
      fail("reservation: no saved snapshot holds the reservation of " + target + " at its fork");
    if (index > round.slots || index > s) fail("capacity: fork " + index + " exceeds " + round.slots + " worker slots or " + s + " session slots");
    const owner = members.find(member => member.sprite?.name === target);
    if (owner) {
      if (forked.has(owner.memberId)) fail("capacity: " + owner.memberId + " forked twice");
      forked.add(owner.memberId);
    }
    const live = f.host.gate.status().liveCount;
    if (live > m) fail("sprites: " + live + " live Sprites exceed the limit of " + m);
    await round.gate;
  };
  if (mutation === "reservation") {
    assert.ok(options.onReserved, "bindMembers has not run");
    options.onReserved = async (owner, name) => {
      const member = members.find(item => item.memberId === owner.memberId);
      member!.sprite!.name = name;
    };
  }

  for (let turn = 0; turn < 2 * n; turn++) {
    const queued = members.filter(member => member.status === "queued");
    if (!queued.length) break;
    const held = members.filter(member => holdsWorkerSlot(member, 1) && member.status !== "queued").length;
    const live = f.host.gate.status().liveCount;
    const expected = Math.max(0, Math.min(queued.length, p - held, s, m - live));
    let open!: () => void;
    round = { entries: [], slots: Math.max(0, p - held), gate: new Promise<void>(resolve => { open = resolve; }) };
    const start = state.records.length;
    const origin = structuredClone(stored.run);
    if (mutation === "capacity") stored.run.parallelism = n;
    if (mutation === "sprites") f.config.maxSprites = m + n;
    const launch = mutation === "concurrent"
      ? (async () => { for (const member of queued) await launcher.launch(stored, member); })()
      : launcher.launchTogether(stored, queued);
    let settled = false;
    const done = launch.then(() => undefined, () => undefined).finally(() => { settled = true; });
    try {
      const until = Date.now() + 10_000;
      while (round.entries.length < expected && !settled && Date.now() < until) await sleep(10);
      if (round.entries.length < expected && !settled) fail("concurrent: " + round.entries.length + " of " + expected + " forks entered before the wait ended");
      if (expected && !settled) await sleep(25);
    } finally {
      open();
      await done;
      stored.run.parallelism = p;
      f.config.maxSprites = m;
    }
    await launch;
    if (round.entries.length !== expected) fail("capacity: " + round.entries.length + " forks entered, expected " + expected);
    if (mutation === "saved") {
      for (let index = state.records.length - 1; index > start; index--) {
        if (JSON.stringify(state.records[index - 1]) !== JSON.stringify(origin)) {
          state.records[index] = structuredClone(origin);
          break;
        }
      }
    }
    verifySaved(state.records, members, Math.max(0, start - 1), fail);
    assert.ok(!violation, violation);
    const running = members.filter(member => member.status === "running");
    if (!running.length && !expected) break;
    if (running.length) {
      const chosen = running.filter(() => pick(2) === 0);
      if (!chosen.length) chosen.push(running[pick(running.length)]);
      for (const member of chosen) {
        member.status = "reported";
        member.exitConfirmedAt = new Date().toISOString();
      }
      state.records.push(structuredClone(stored.run));
    }
  }
  assert.ok(forked.size > 0, "the seed never started a member");
}

async function simulate(t: TestContext, mutation?: Mutation) {
  for (const seed of seeds) await simulateSeed(t, seed, mutation);
}

test("concurrent Sprite member launches keep reservation, capacity, Sprite limit and saved state across seeded rounds", { timeout: 240000 }, async t => {
  await simulate(t);
});

for (const mutation of mutations) {
  test("the concurrent launch simulator detects a " + mutation + " fault", { timeout: 240000 }, async t => {
    await assert.rejects(simulate(t, mutation), new RegExp(mutation));
  });
}
