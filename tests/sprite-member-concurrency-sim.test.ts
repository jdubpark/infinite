import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { sessionSlotCount } from "../packages/host/src/sprites/member-liveness.js";
import type { WorkerState } from "../packages/host/src/types.js";
import { holdsWorkerSlot } from "../packages/host/src/team-launcher.js";
import type { TeamLineup, TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { describeTeamWaitReasons, SESSION_SLOT_REASON } from "../packages/host/src/team-wait-reasons.js";
import { git } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";
import { random, reconcileMutations, reconcileSeedList, simulateReconcile, type ReconcileMutation } from "./fixtures/sprite-reconcile.js";
import { limitLineup } from "./team-fixture.js";

const seeds = [591, 592, 593, 594, 595, 596];
const mutations = ["reservation", "capacity", "sprites", "concurrent", "saved", "rollback", "hold", "codex-slot"] as const;
type Mutation = typeof mutations[number];
type Coverage = { interleaved: number; lockdowns: number; holds: number; releases: number };

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const SWITCH_EVENT = "Switching implementer launched on";

function verifyEvents(records: TeamRun[], memory: TeamRun["events"], from: number, rolledBack: boolean, fail: (text: string) => void) {
  const keeps = (event: TeamRun["events"][number], events: TeamRun["events"]) =>
    (rolledBack && event.text.startsWith(SWITCH_EVENT)) || events.some(item => item.at === event.at && item.text === event.text);
  for (let index = Math.max(1, from); index < records.length; index++) {
    for (const event of records[index - 1].events)
      if (!keeps(event, records[index].events)) fail("rollback: the saved event \"" + event.text + "\" vanished in snapshot " + index);
  }
  for (const event of records.at(-1)?.events ?? [])
    if (!keeps(event, memory)) fail("rollback: the saved event \"" + event.text + "\" vanished from memory");
}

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
  const pick = random(initial);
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
    verifyEvents(state.records, stored.run.events, Math.max(0, start - 1), false, fail);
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

function switchLineup(): TeamLineup {
  const lineup = structuredClone(limitLineup);
  lineup.implementers = [
    { id: "switching", label: "Switching implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "medium", tier: "light", limitFallback: "host-fallback" },
    { id: "deferred", label: "Deferred implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "low", tier: "light" },
  ];
  lineup.fallbacks = [{ id: "host-fallback", label: "Host fallback", provider: "codex", model: "gpt-6-astra", effort: "medium", tier: "light" }];
  return lineup;
}

async function simulateRollbackSeed(t: TestContext, initial: number, coverage: Coverage, mutation?: Mutation) {
  const pick = random(Math.imul(initial, 0xc2b2ae35) >>> 0);
  const n = 2 + pick(3), p = 1 + pick(n + 1), position = pick(n + 1), lockdown = pick(2) === 1, starts = pick(3) === 0;
  const { f, state, members, stored, launcher } = await launcherFixture(t, undefined, { members: n, parallelism: p, maxSessions: n + 2 });
  const m = f.host.gate.status().liveCount + n + 2;
  f.config.maxSprites = m;
  t.diagnostic("Host fallback rollback seed " + initial + ": " + n + " Sprite members, parallelism " + p + ", switching member at " + position +
    (lockdown ? ", Sprite lockdown fails" : "") + (starts ? ", host session starts" : ", host session limit"));
  const run = stored.run, root = dirname(members[0].cwd);
  run.lineup = switchLineup();
  const add = (id: string, profile: string, index: number) => {
    run.tasks.push({ id, title: id, instructions: "Change module " + id, agentProfileId: profile, paths: ["src/" + id], dependsOn: [], revision: run.revision, status: "running" });
    const cwd = join(root, "members", id);
    mkdirSync(cwd, { recursive: true });
    git(cwd, "init", "-q");
    const member = launcher.newMember(run, "implementer", cwd, members[0].baseCommit, id);
    run.members.splice(index, 0, member);
    run.tasks.at(-1)!.memberId = member.memberId;
    return member;
  };
  const switching = add("switching", "switching", position);
  const deferred = add("deferred", "deferred", position + 1 + pick(n - position + 1));
  const now = Date.now();
  state.limits = [{ provider: "opencode", detectedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString(), sessionId: "limited", confidence: "corroborated" }];
  if (lockdown) f.state.execExit = command => command.env?.INFINITE_SPRITE_RECHECK === "1" ? 1 : 0;

  let slots = p, expected = 0, admitted = false;
  for (const member of run.members) {
    if (member === deferred || !slots) continue;
    slots--;
    if (member === switching) admitted = true;
    else expected++;
  }
  let violation: string | undefined;
  const fail = (text: string) => { violation ??= text; };
  const entries: string[] = [];
  let openForks!: () => void, openHost!: () => void, hostWaiting = false;
  const forkGate = new Promise<void>(resolve => { openForks = resolve; }), hostGate = new Promise<void>(resolve => { openHost = resolve; });
  f.state.beforeFork = async target => {
    entries.push(target);
    if (!state.records.at(-1)?.members.some(member => member.sprite?.name === target))
      fail("reservation: no saved snapshot holds the reservation of " + target + " at its fork");
    if (entries.length > expected) fail("capacity: fork " + entries.length + " exceeds " + expected + " worker slots");
    if (f.host.gate.status().liveCount > m) fail("sprites: live Sprites exceed the limit of " + m);
    await forkGate;
  };
  state.beforeHost = async member => {
    if (member !== switching) return;
    hostWaiting = true;
    await hostGate;
    if (starts) return;
    const index = run.events.findIndex(event => event.text.startsWith(SWITCH_EVENT));
    if (mutation === "rollback" && index !== -1) run.events.length = index;
    throw new Error("The configured session limit is reached.");
  };
  const forked = () => run.members.filter(member => member.sprite?.name);
  let settled = false;
  const launch = launcher.launchTogether(stored, run.members.filter(member => member.status === "queued"));
  const done = launch.then(() => undefined, () => undefined).finally(() => { settled = true; });
  try {
    const until = Date.now() + 10_000;
    const refused = () => run.members.filter(member => member !== switching && member !== deferred && member.pendingCapacity === true).length;
    const admissions = () => entries.length === expected && refused() === n - expected && (admitted ? hostWaiting : switching.pendingCapacity === true) && deferred.pendingLimit === true;
    while (!admissions() && !settled && Date.now() < until) await sleep(10);
    if (!admissions()) fail("concurrent: " + entries.length + " of " + expected + " forks entered and the switching member " + (hostWaiting ? "waited" : "did not wait") + " before the wait ended");
    openForks();
    const finished = () => forked().every(member => lockdown
      ? run.events.some(event => event.text.includes(member.memberId) && event.text.includes("lockdown failed"))
      : member.status === "running");
    while (!finished() && Date.now() < until) await sleep(10);
    const switched = run.events.findIndex(event => event.text.startsWith(SWITCH_EVENT));
    const sibling = run.events.findIndex(event => event.text.startsWith(deferred.title + " launch deferred"));
    if (admitted && !starts && switched !== -1 && sibling > switched) coverage.interleaved++;
    if (admitted && !starts && lockdown && expected) coverage.lockdowns++;
  } finally {
    openForks();
    openHost();
    await done;
  }
  const failure = await launch.then(() => undefined, (error: unknown) => error);
  if (lockdown && expected) assert.match(String(failure), /lockdown failed/);
  else assert.equal(failure, undefined);
  if (entries.length !== expected) fail("capacity: " + entries.length + " forks entered, expected " + expected);
  const rolledBack = admitted && !starts;
  verifySaved(state.records, run.members, 0, fail);
  verifyEvents(state.records, run.events, 0, rolledBack, fail);
  if (!run.events.some(event => event.text.startsWith(deferred.title + " launch deferred"))) fail("rollback: the deferred sibling lost its saved deferral event");
  if (rolledBack && (switching.status !== "queued" || switching.provider !== "opencode" || run.events.some(event => event.text.startsWith(SWITCH_EVENT))))
    fail("rollback: the switching member kept its fallback after the session limit");
  if (admitted && starts && (switching.status !== "running" || switching.provider !== "codex")) fail("rollback: the switching member did not start on its fallback");
  assert.ok(!violation, violation);
}

function sessionWaits(run: TeamRun) {
  return describeTeamWaitReasons(run, [], Date.now()).filter(reason => reason.kind === "worker-slot").map(reason => reason.summary);
}

async function simulateHoldSeed(t: TestContext, initial: number, coverage: Coverage, mutation?: Mutation) {
  const pick = random(Math.imul(initial, 0x27d4eb2f) >>> 0);
  const n = 2 + pick(3), s = 1 + pick(n - 1);
  const { f, state, members, stored, launcher } = await launcherFixture(t, undefined, { members: n, parallelism: n, maxSessions: s });
  f.config.maxSprites = f.host.gate.status().liveCount + n + 1;
  t.diagnostic("Session hold seed " + initial + ": " + n + " Sprite members, parallelism " + n + ", sessions " + s);
  if (mutation === "hold") {
    const launch = launcher.launch.bind(launcher);
    launcher.launch = async (target, member) => {
      await launch(target, member);
      if (member.status !== "running" || target.run.reason !== SESSION_SLOT_REASON) return;
      target.run.reason = undefined;
      state.records.push(structuredClone(target.run));
    };
  }
  let violation: string | undefined, held = false;
  const fail = (text: string) => { violation ??= text; };
  for (let turn = 0; turn < 2 * n; turn++) {
    const queued = members.filter(member => member.status === "queued");
    if (!queued.length) break;
    const expected = Math.min(queued.length, s), waiting = queued.length - expected, entries: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    f.state.beforeFork = async target => {
      entries.push(target);
      if (!state.records.at(-1)?.members.some(member => member.sprite?.name === target))
        fail("reservation: no saved snapshot holds the reservation of " + target + " at its fork");
      if (entries.length > expected) fail("capacity: fork " + entries.length + " exceeds " + s + " session slots");
      await gate;
    };
    const start = state.records.length;
    const launch = launcher.launchTogether(stored, queued);
    let settled = false;
    const done = launch.then(() => undefined, () => undefined).finally(() => { settled = true; });
    const holdSaved = () => waiting === 0 || state.records.at(-1)?.reason === SESSION_SLOT_REASON;
    try {
      const until = Date.now() + 10_000;
      while ((entries.length < expected || !holdSaved()) && !settled && Date.now() < until) await sleep(10);
      if (entries.length < expected || !holdSaved())
        fail("concurrent: " + entries.length + " of " + expected + " forks entered and the session hold was " + (holdSaved() ? "" : "not ") + "saved before the wait ended");
    } finally {
      open();
      await done;
    }
    await launch;
    const saved = state.records.at(-1)!, waits = sessionWaits(saved);
    if (waiting) {
      held = true;
      coverage.holds++;
      if (saved.reason !== SESSION_SLOT_REASON || stored.run.reason !== SESSION_SLOT_REASON || !waits.includes(SESSION_SLOT_REASON))
        fail("hold: " + waiting + " queued member(s) wait for a session slot after " + expected + " sibling(s) started, but the saved reason is " +
          JSON.stringify(saved.reason) + " and the wait view lists " + JSON.stringify(waits));
    } else if (saved.reason !== undefined || stored.run.reason !== undefined || waits.length) {
      fail("hold: every member started, but the saved reason is " + JSON.stringify(saved.reason) + " and the wait view lists " + JSON.stringify(waits));
    } else if (held) coverage.releases++;
    verifySaved(state.records, members, Math.max(0, start - 1), fail);
    assert.ok(!violation, violation);
  }
  const unstarted = members.filter(member => member.status !== "running").map(member => member.memberId);
  assert.deepEqual(unstarted, [], "hold: members never started after their session hold");
}

type SlotRow = Omit<WorkerState, "screen"> & { id: string; team?: { runId: string; memberId: string; revision: number; role: "implementer" } };
type SlotRecord = { name: string; state: "creating" | "live" | "retiring" | "deleted"; owner: { kind: "team-member"; runId: string; memberId: string } };

function simulateSlotSeed(t: TestContext, initial: number, mutation?: Mutation, coverage?: { codex: number; counted: number }) {
  const pick = random(Math.imul(initial, 0x85ebca6b) >>> 0);
  const count = 3 + pick(6);
  const statuses = ["running", "starting", "unavailable", "exited"] as const;
  const states = ["creating", "live", "retiring", "deleted"] as const;
  const kinds = ["sprite", "codex", "pty"] as const;
  const placement = (name: string) => ({ name, cwd: "/work", scratch: "/scratch" });
  const records: SlotRecord[] = [];
  const rows: SlotRow[] = [];
  const pending = new Map<string, undefined>();
  t.diagnostic("Codex slot seed " + initial + ": " + count + " sessions");
  const slots = (readers: "codex" | "converted" | "ignoring") => {
    const convert = (row: SlotRow): SlotRow => {
      const { runtime } = row;
      if (runtime?.transport !== "pty" || !runtime.sprite) return row;
      if (readers === "converted") return { ...row, runtime: { id: runtime.id, location: "cloud", transport: "sprite", sprite: runtime.sprite } };
      if (readers === "ignoring") { const { sprite: _sprite, ...rest } = runtime; return { ...row, runtime: rest }; }
      return row;
    };
    const ledger = { get: (name: string) => records.find(record => record.name === name), records: () => records } as never;
    const [listed, unreadable] = [rows.filter((_, index) => index % 2 === 0), rows.filter((_, index) => index % 2 === 1)];
    return sessionSlotCount(listed.map(convert), unreadable.map(convert), pending, { ledger });
  };
  for (let step = 0; step < count; step++) {
    const kind = kinds[pick(kinds.length)], status = statuses[pick(statuses.length)];
    const runId = randomUUID(), memberId = randomUUID(), name = "infinite-m-" + step.toString(16).padStart(32, "0");
    const team = { runId, memberId, revision: 1, role: "implementer" as const };
    const id = randomUUID();
    const runtime = kind === "sprite" ? { id: randomUUID(), location: "cloud", transport: "sprite", sprite: placement(name) } as const
      : kind === "codex" ? { id: randomUUID(), location: "cloud", transport: "pty", sprite: placement(name) } as const
        : { id: randomUUID(), location: "local", transport: "pty" } as const;
    rows.push({ id, team, status, runtime, seq: 1, attention: initialAttention(new Date().toISOString(), false) });
    if (kind !== "pty" && pick(4) !== 0) {
      const foreign = pick(3) === 0;
      records.push({ name, state: states[pick(states.length)], owner: { kind: "team-member", runId: foreign ? randomUUID() : runId, memberId: foreign ? randomUUID() : memberId } });
    }
    if (pick(3) === 0) records.push({ name: "infinite-m-" + (1000 + step).toString(16).padStart(32, "0"), state: states[pick(states.length)], owner: { kind: "team-member", runId: randomUUID(), memberId: randomUUID() } });
    const codex = slots(mutation === "codex-slot" ? "ignoring" : "codex"), converted = slots("converted");
    if (coverage) { coverage.counted++; if (rows.some(row => row.runtime?.transport === "pty" && row.runtime.sprite)) coverage.codex++; }
    if (codex !== converted)
      throw new Error("codex-slot: seed " + initial + " step " + step + " counts " + codex + " slots with Codex runtimes and " + converted + " with Sprite transport runtimes");
  }
}

async function simulate(t: TestContext, mutation?: Mutation) {
  const coverage: Coverage = { interleaved: 0, lockdowns: 0, holds: 0, releases: 0 };
  const slotCoverage = { codex: 0, counted: 0 };
  for (const seed of seeds) simulateSlotSeed(t, seed, mutation, slotCoverage);
  assert.ok(slotCoverage.codex > 0, "no seed counted a Codex Sprite session");
  for (const seed of seeds) {
    await simulateSeed(t, seed, mutation);
    await simulateRollbackSeed(t, seed, coverage, mutation);
    await simulateHoldSeed(t, seed, coverage, mutation);
  }
  t.diagnostic("Host fallback rollbacks with a saved sibling event: " + coverage.interleaved + ", with failed Sprite lockdowns: " + coverage.lockdowns);
  t.diagnostic("Rounds that left a session hold while siblings started: " + coverage.holds + ", later releases: " + coverage.releases);
  assert.ok(coverage.interleaved > 0, "no seed saved a sibling event inside a host fallback's launch");
  assert.ok(coverage.lockdowns > 0, "no seed failed a Sprite lockdown inside a host fallback's launch");
  assert.ok(coverage.holds > 0 && coverage.releases > 0, "no seed held a member for a session slot and released it later");
}

test("concurrent Sprite member launches keep reservation, capacity, Sprite limit, saved state, sibling events and session holds across seeded rounds", { timeout: 240000 }, async t => {
  await simulate(t);
});

for (const mutation of mutations) {
  test("the concurrent launch simulator detects a " + mutation + " fault", { timeout: 240000 }, async t => {
    await assert.rejects(simulate(t, mutation), new RegExp(mutation));
  });
}

async function simulateReconcileSeeds(t: TestContext, mutation?: ReconcileMutation) {
  for (const seed of reconcileSeedList()) {
    for (const command of [false, true]) await simulateReconcile(t, seed, command, mutation);
  }
}

test("seeded Sprite member reconciliation never aborts an active command, deletes retired Sprites past a blocked collect and saves each loss once", { timeout: 120000 }, async t => {
  await simulateReconcileSeeds(t);
});

for (const mutation of reconcileMutations) {
  test("the reconcile simulator detects a " + mutation + " fault", { timeout: 120000 }, async t => {
    await assert.rejects(simulateReconcileSeeds(t, mutation), { message: new RegExp("^" + mutation + ":") });
  });
}
