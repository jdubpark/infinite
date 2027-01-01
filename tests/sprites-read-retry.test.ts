import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { SpritesConnectionError, SpritesHttpError } from "../packages/host/src/sprites/types.js";
import { prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import type { Stored } from "../packages/host/src/teams.js";
import { git, setup } from "./fixtures/sprite-collect.js";

type Fixture = ReturnType<typeof setup>;
const short = [1_000, 4_000, 16_000];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const dropped = () => new SpritesConnectionError("Connection dropped");

function fakeClock(t: TestContext) {
  const clock = { now: 0, waits: [] as number[], hold: false };
  const original = timers.setTimeout;
  const fake = t.mock.method(timers, "setTimeout", async (ms: number, value: unknown, options?: { signal?: AbortSignal }) => {
    clock.waits.push(ms);
    if (clock.hold && ms >= 30_000) return original(ms, value, options);
    options?.signal?.throwIfAborted();
    clock.now += ms;
  });
  syncBuiltinESMExports();
  t.after(() => { fake.mock.restore(); syncBuiltinESMExports(); });
  return clock;
}

const steps = ["lookup", "manifest", "bundle", "transfer", "scratch"] as const;
type Step = typeof steps[number];
function onRead(s: Fixture, before: (step: Step) => void) {
  const { getSprite, exec, openExec } = s.api;
  s.api.getSprite = async (...args) => { before("lookup"); return getSprite(...args); };
  s.api.exec = async (name, input) => {
    if (input.user !== "root") before(input.argv.includes(SPRITE_SCRATCH) ? "scratch" : "manifest");
    return exec(name, input);
  };
  s.api.openExec = async (...args) => {
    before("bundle");
    const session = await openExec(...args);
    try { before("transfer"); }
    catch (error) {
      const exit = Promise.reject(error);
      exit.catch(() => {});
      return { ...session, exit };
    }
    return session;
  };
}

function finished(t: TestContext) {
  const s = setup(t);
  const { run, member, guest, scratch } = s;
  Object.assign(member, { role: "implementer", status: "reported", taskId: "change", report: { kind: "result", summary: "Updated the tracked file." },
    scratchDirectory: prepareMemberScratch(run.workspace, member.memberId) });
  run.status = "implementing";
  run.tasks.push({ id: "change", title: "Update", instructions: "Update the tracked file.", paths: ["tracked"],
    dependsOn: [], memberId: member.memberId, revision: run.revision, status: "running" });
  s.f.state.status = "exited";
  writeFileSync(join(guest, "tracked"), "from the Sprite");
  writeFileSync(join(scratch, "proof"), "saved");
  return s;
}

function open(s: Fixture) {
  const service = s.f.openTeam({ sprites: s.sprites as unknown as SpritesService });
  const read = () => s.f.readRecord<Stored>("team", s.run.id);
  const until = async (done: (stored: Stored) => boolean) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const stored = read();
      if (done(stored)) return stored;
      assert.ok(Date.now() < deadline, `The run stayed ${stored.run.status}: ${stored.run.reason}`);
      await sleep(25);
    }
  };
  service.start();
  return { service, read, until };
}
const settled = ({ run }: Stored) => run.tasks[0]?.status === "integrated" || run.status === "blocked";

test("each read of a final collect is repeated once after a passing failure", async t => {
  const clock = fakeClock(t);
  const shapes = [dropped, ...[429, 500, 502, 503, 504].map(status => () => new SpritesHttpError("read", status))];
  for (const step of steps) for (const failure of step === "lookup" ? shapes : [dropped]) {
    const s = finished(t);
    s.member.status = "stopped";
    clock.waits = [];
    let failed = false;
    onRead(s, current => {
      if (failed || current !== step) return;
      failed = true;
      throw failure();
    });
    await s.work.collect(s, s.member);
    assert.ok(failed, step);
    assert.deepEqual(clock.waits, [1_000], step);
    assert.equal(readFileSync(join(s.member.cwd, "tracked"), "utf8"), "from the Sprite");
    assert.equal(readFileSync(join(s.member.scratchDirectory!, "proof"), "utf8"), "saved");
    assert.ok(s.member.sprite?.collected);
  }
});

test("a read that keeps failing ends the collect with its own code after three repeats", async t => {
  const clock = fakeClock(t);
  for (const step of steps) {
    const s = finished(t);
    s.member.status = "stopped";
    clock.waits = [];
    onRead(s, current => { if (current === step) throw dropped(); });
    await assert.rejects(s.work.collect(s, s.member), { code: "sprite-read-failed" }, step);
    assert.deepEqual(clock.waits, short, step);
    assert.equal(s.member.sprite?.collected, undefined);
  }
});

test("a bundle that misses its own deadline is sent again", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const timeout = AbortSignal.timeout;
  let bundles = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 120_000 || ++bundles > 1) return timeout(ms);
    const late = new AbortController();
    setTimeout(() => late.abort(new DOMException("deadline", "TimeoutError")), 50);
    return late.signal;
  });
  const { openExec } = s.api;
  s.api.openExec = async (...args) => {
    const session = await openExec(...args);
    return bundles > 1 ? session : { ...session, exit: new Promise<number>(() => {}) };
  };
  await s.work.collect(s, s.member);
  assert.equal(bundles, 2);
  assert.deepEqual(clock.waits, [1_000]);
});

test("a repeated manifest writes the same collect commit", async t => {
  const s = finished(t);
  const ids: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    await s.work.collect(s, s.member);
    ids.push(git(s.guest, "rev-parse", "refs/infinite/collect"));
    if (!pass) await sleep(1_100);
  }
  assert.equal(s.counts.manifests, 2);
  assert.equal(ids[0], ids[1]);
});

const refusals: [string, string, (s: Fixture) => void][] = [
  ["a missing owner label", "sprite-unavailable", s => { s.api.getSprite = async name => ({ name, labels: [], status: "running" }); }],
  ["a Sprite the ledger no longer holds as live", "sprite-unavailable", s => { s.ledger.retire(s.name, new Date().toISOString()); }],
  ["HTTP 403", "sprite-unavailable", s => { s.api.getSprite = async () => { throw new SpritesHttpError("get", 403); }; }],
  ["a malformed answer", "sprite-unavailable", s => { s.api.getSprite = async () => { throw new Error("Invalid Sprites API response for get"); }; }],
  ["a refused lockdown", "sprite-lockdown-failed", s => { s.faults.failLockdownAt = 1; }],
  ["a changed host copy", "sprite-workspace-changed", s => { writeFileSync(join(s.member.cwd, "tracked"), "owner edit"); }],
  ["a missing Sprite", "sprite-work-lost", s => { s.faults.missing = true; }],
];
for (const [name, code, arrange] of refusals) test(`the result step reads once after ${name}`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  s.member.status = "stopped";
  arrange(s);
  let lookups = 0;
  onRead(s, step => { if (step === "lookup") lookups++; });
  const perform = s.work.result(s, s.member, async () => assert.fail("The result was used without the member's work"));
  await assert.rejects(perform(new AbortController().signal), (error: unknown) => error instanceof TeamError && error.code === code);
  assert.deepEqual(clock.waits, []);
  assert.ok(lookups <= (name === "a refused lockdown" ? 2 : 1), "Only the stop after a refused lockdown looks the Sprite up again");
});

for (const first of ["lookup", "scratch"] as const) test(`a run integrates a finished member after an outage of five minutes that starts at the ${first}`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  let down = false, failures = 0;
  onRead(s, step => {
    down ||= step === first;
    if (!down || clock.now >= 300_000) return;
    failures++;
    throw dropped();
  });
  s.f.writeTeam();
  const { service, until } = open(s);
  try {
    const { run } = await until(settled);
    assert.equal(run.tasks[0].status, "integrated", run.reason);
    assert.equal(git(run.workspace, "show", "HEAD:tracked"), "from the Sprite");
    assert.ok(run.members[0].sprite?.collected);
    assert.equal(failures, 16);
    assert.deepEqual(clock.waits, [30_000, 60_000, 120_000, 240_000].flatMap(wait => [...short, wait]));
  } finally { await service.close(); }
});

test("a run blocks with the read failure once every repeat has failed", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  onRead(s, () => { throw dropped(); });
  s.f.writeTeam();
  const { service, until } = open(s);
  try {
    const { run, pending } = await until(settled);
    assert.equal(run.blockCode, "sprite-read-failed");
    assert.equal(pending?.failure?.code, "sprite-read-failed");
    assert.equal(run.tasks[0].status, "running");
    assert.deepEqual(clock.waits.slice(0, 19), [30_000, 60_000, 120_000, 240_000].flatMap(wait => [...short, wait]).concat(short));
  } finally { await service.close(); }
});

test("an abort ends the wait of the result step at once and starts no further read", async t => {
  const clock = fakeClock(t);
  clock.hold = true;
  const s = finished(t);
  s.member.status = "stopped";
  let reads = 0;
  onRead(s, () => { reads++; throw dropped(); });
  const controller = new AbortController();
  const waiting = s.work.result(s, s.member, async () => assert.fail("The result was used without the member's work"))(controller.signal);
  const ended = assert.rejects(waiting, { name: "AbortError" });
  while (!clock.waits.includes(30_000)) await sleep(10);
  const started = Date.now();
  controller.abort();
  await ended;
  assert.ok(Date.now() - started < 5_000);
  await sleep(100);
  assert.equal(reads, 4);
  assert.deepEqual(clock.waits, [...short, 30_000]);
});

for (const stop of ["pause", "cancel", "deadline", "shutdown"] as const) test(`${stop} ends a run's wait for an unreachable Sprite`, async t => {
  const clock = fakeClock(t);
  clock.hold = true;
  const s = finished(t);
  const { run } = s;
  const later = new Date(Date.now() + 3_600_000).toISOString();
  if (stop === "deadline") run.goal = { id: randomUUID(), revision: 1, cycle: 1, successCriteria: "The file is updated", nonGoals: [], allowedPaths: ["."],
    evidence: [], previousWork: [], deadlineAt: later, maxMembers: 4, extendMinutes: 0, ceilingAt: later };
  onRead(s, () => { throw dropped(); });
  s.f.writeTeam();
  const { service, read, until } = open(s);
  const { commands, records } = service as unknown as { commands: Map<string, AbortController>; records: Map<string, Stored> };
  try {
    while (!clock.waits.includes(30_000)) await sleep(10);
    assert.equal(read().run.status, "integrating");
    assert.equal(s.ledger.get(s.name)?.state, "live");
    const controller = commands.get(run.id)!, started = Date.now();
    if (stop === "shutdown") await service.close();
    else if (stop === "deadline") records.get(run.id)!.run.goal!.deadlineAt = new Date(0).toISOString();
    else await service[stop](run.id, { requestId: randomUUID(), revision: run.revision });
    while (!controller.signal.aborted) await sleep(10);
    if (stop !== "shutdown") {
      const stored = await until(value => Boolean(value.pending?.failure));
      assert.equal(stored.run.status, { pause: "paused", cancel: "cancelled", deadline: "blocked" }[stop]);
      assert.equal(stored.run.tasks[0].status, "running");
      if (stop === "deadline") assert.equal(stored.run.stopReason, "deadline");
    }
    assert.ok(Date.now() - started < 10_000);
    assert.equal(clock.waits.filter(ms => ms >= 30_000).length, 1);
  } finally { await service.close(); }
});

test("recovery keeps an integrated member whose Sprite is dead and blocks on one the host never collected", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  s.f.writeTeam();
  Object.assign(s.f.config.projects[0]!, { team: { checks: [], establishChecks: true } });
  const first = open(s);
  const integrated = await first.until(settled);
  await first.service.close();
  assert.equal(integrated.run.tasks[0].status, "integrated", integrated.run.reason);
  onRead(s, () => { throw dropped(); });
  for (const collected of [true, false]) {
    const record = structuredClone(integrated), { run } = record, member = run.members[0]!;
    const reason = "Another member left its assigned scope.";
    delete record.pending;
    delete record.halt;
    run.members = [member];
    run.status = "planning";
    run.recovery = { attempts: 1, status: "stopping", source: { code: "task-scope-violation", memberId: "other", revision: run.revision, reason, at: run.createdAt } };
    if (!collected) delete member.sprite!.collected;
    s.f.writeRecord("team", run.id, record);
    clock.waits = [];
    const { service, until } = open(s);
    try {
      const next = await until(value => value.run.revision === 2 || value.run.status === "blocked");
      assert.equal(next.run.revision, collected ? 2 : 1);
      assert.equal(next.run.blockCode, collected ? undefined : "sprite-read-failed");
      if (collected) assert.deepEqual(clock.waits, []);
    } finally { await service.close(); }
  }
});
