import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import timers from "node:timers/promises";
import { commandDigest } from "../packages/host/src/objective-input.js";
import { repeatRead } from "../packages/host/src/sprites/api.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { SpritesConnectionError, SpritesHttpError } from "../packages/host/src/sprites/types.js";
import { prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { git, setup } from "./fixtures/sprite-collect.js";

type Fixture = ReturnType<typeof setup>;
const short = [1_000, 4_000, 16_000];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const dropped = () => new SpritesConnectionError("Connection dropped");

function fakeClock(t: TestContext) {
  const clock = { now: 0, waits: [] as number[] };
  const original = timers.setTimeout;
  const fake = t.mock.method(timers, "setTimeout", async (ms: number, value: unknown, options?: { signal?: AbortSignal }) => {
    clock.waits.push(ms);
    if (ms >= 30_000) return original(ms, value, options);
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
  Object.assign(s.f.config.projects[0]!, { team: { checks: [], establishChecks: true } });
  s.f.state.status = "exited";
  writeFileSync(join(guest, "tracked"), "from the Sprite");
  writeFileSync(join(scratch, "proof"), "saved");
  return s;
}

function serve(s: Fixture, clock: { now: number }) {
  const opened = Date.now();
  return s.f.openTeam({ sprites: s.sprites as unknown as SpritesService, now: () => opened + clock.now });
}

function open(s: Fixture, clock = { now: 0 }) {
  const service = serve(s, clock);
  const read = () => s.f.readRecord<Stored>("team", s.run.id);
  const until = async (done: (stored: Stored) => boolean) => {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const stored = read();
      if (done(stored)) return stored;
      assert.ok(Date.now() < deadline, `The run stayed ${stored.run.status}: ${stored.run.recovery?.source.reason ?? stored.run.reason}`);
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
  ["a refused lockdown", "sprite-lockdown-failed", s => {
    const { exec } = s.api;
    s.api.exec = (name, input) => input.user === "root" ? Promise.resolve({ exitStatus: 1, stdout: "", stderr: "", truncated: false }) : exec(name, input);
  }],
  ["a changed host copy", "sprite-workspace-changed", s => { writeFileSync(join(s.member.cwd, "tracked"), "owner edit"); }],
  ["a missing Sprite", "sprite-work-lost", s => { s.faults.missing = true; }],
];
async function read(work: SpriteMemberWork) {
  const { collecting } = work as unknown as { collecting: Map<string, unknown> };
  do await sleep(1); while (collecting.size);
  await sleep(1);
}

for (const [name, code, arrange] of refusals) test(`the run stops waiting at once after ${name}`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  s.member.status = "reported";
  arrange(s);
  let lookups = 0;
  onRead(s, step => { if (step === "lookup") lookups++; });
  assert.equal(s.work.holdsReport(s, s.member), true);
  await read(s.work);
  const once = lookups;
  assert.ok(once <= (name === "a refused lockdown" ? 2 : 1), "Only the stop after a refused lockdown looks the Sprite up again");
  for (let step = 0; step < 2; step++) {
    assert.equal(s.work.holdsReport({ run: s.run, pending: {} }, s.member), true, "An open operation keeps the run from blocking");
    assert.throws(() => s.work.holdsReport(s, s.member), (error: unknown) => error instanceof TeamError && error.code === code);
  }
  assert.equal(lookups, once);
  assert.deepEqual(clock.waits, []);
  assert.deepEqual(s.run.events.filter(event => event.text.includes("holds back")), []);
});

test("a failed Git command of the host leaves the report to the operation and its recovery", async t => {
  const s = finished(t);
  const work = new SpriteMemberWork(s.sprites, () => ({ command: "/bin/sh", args: ["-c", "exit 1"] }));
  assert.equal(work.holdsReport(s, s.member), true);
  await read(work);
  assert.equal(work.holdsReport(s, s.member), false);
  assert.equal(s.member.sprite!.collected, undefined);
});

test("a closing host starts no new read", async t => {
  const s = finished(t);
  let lookups = 0;
  onRead(s, () => { lookups++; });
  const work = new SpriteMemberWork(s.sprites, undefined, undefined, undefined, { closed: true } as never);
  assert.equal(work.holdsReport(s, s.member), true);
  await read(work);
  assert.equal(lookups, 0);
});

test("each member has its own tries, with waits of 30, 60, 120 and 240 seconds", async t => {
  fakeClock(t);
  const s = finished(t);
  const { run, member } = s;
  const memberId = randomUUID(), cwd = join(dirname(member.cwd), memberId);
  const { name } = s.ledger.begin({ kind: "team-member", runId: run.id, memberId });
  s.ledger.bindSource(name, s.source);
  s.ledger.markLive(name);
  git(dirname(cwd), "clone", "-q", "--no-local", "--", run.workspace, cwd);
  git(cwd, "checkout", "--detach", "-q", s.base);
  const other = { ...structuredClone(member), memberId, sessionId: randomUUID(), title: "Second", cwd,
    scratchDirectory: prepareMemberScratch(run.workspace, memberId), sprite: { ...structuredClone(member.sprite!), name } };
  run.members.push(other);
  let now = 0;
  const work = new SpriteMemberWork(s.sprites, undefined, undefined, () => now * 1_000);
  const { getSprite } = s.api;
  const tries = new Map<string, Set<number>>([[s.name, new Set()], [name, new Set()]]), ended = new Map<string, string>();
  s.api.getSprite = async (target, signal) => {
    tries.get(target)!.add(now);
    if (target === s.name || now < 30) throw dropped();
    return getSprite(target, signal);
  };
  for (; now <= 600; now += 10) for (const pass of ["start", "observe"]) {
    for (const item of [member, other]) {
      item.status = "reported";
      let end: string | undefined;
      try { if (!work.holdsReport(s, item)) end = `collected at ${now}`; }
      catch (error) { end = `${(error as TeamError).code} at ${now}`; }
      if (end && !ended.has(item.title)) ended.set(item.title, end);
    }
    if (pass === "start") await read(work);
  }
  assert.deepEqual([...tries.get(s.name)!], [0, 30, 90, 210, 450]);
  assert.deepEqual([...tries.get(name)!], [0, 30]);
  assert.deepEqual([...ended], [["Second", "collected at 30"], ["Coordinator", "sprite-read-failed at 450"]]);
  assert.ok(other.sprite.collected);
  assert.equal(member.sprite!.collected, undefined);
  assert.deepEqual(run.events.map(event => event.text), [
    "The connection to Coordinator's Sprite failed. The run holds back this member's report while the host tries again.",
    "The connection to Second's Sprite failed. The run holds back this member's report while the host tries again.",
    "The host can read Second's Sprite again. The run continues with this member's report.",
  ]);
});

test("a later read that loses the scratch starts a new final read instead of holding the report for good", async t => {
  fakeClock(t);
  const s = finished(t);
  const work = new SpriteMemberWork(s.sprites);
  let down = false;
  onRead(s, step => { if (down && step === "scratch") throw dropped(); });
  for (const lost of [false, true]) {
    if (lost) {
      down = true;
      await work.collect(s, s.member);
      assert.equal(s.member.sprite!.scratchIssue, "unavailable");
      down = false;
    }
    assert.equal(work.holdsReport(s, s.member), true);
    await read(work);
    assert.equal(work.holdsReport(s, s.member), false);
    assert.equal(s.member.sprite!.scratchIssue, undefined);
  }
});

const passing = (t: TestContext, clock: { now: number }) => {
  const timer = setInterval(() => { clock.now += 1_000; }, 10);
  t.after(() => clearInterval(timer));
};

for (const first of ["lookup", "scratch"] as const) test(`a run integrates a finished member after an outage of five minutes that starts at the ${first}`, async t => {
  const clock = fakeClock(t);
  passing(t, clock);
  const s = finished(t);
  let down = false, failures = 0;
  onRead(s, step => {
    down ||= step === first;
    if (!down || clock.now >= 300_000) return;
    failures++;
    throw dropped();
  });
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    const { run } = await until(settled);
    assert.equal(run.tasks[0].status, "integrated", run.reason);
    assert.equal(git(run.workspace, "show", "HEAD:tracked"), "from the Sprite");
    assert.ok(run.members[0].sprite?.collected);
    assert.ok(failures >= 8 && failures % 4 === 0, String(failures));
    for (const text of ["The run holds back", "The run continues with"])
      assert.equal(run.events.filter(event => event.text.includes(text)).length, 1, text);
  } finally { await service.close(); }
});

test("a run blocks with the read failure once every try has failed, and its owner can continue it", async t => {
  const clock = fakeClock(t);
  passing(t, clock);
  const s = finished(t);
  let up = false;
  const reads = outage(s, clock, () => up);
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    const { run, pending } = await until(stored => settled(stored) && !stored.halt);
    assert.equal(run.blockCode, "sprite-read-failed");
    assert.equal(pending, undefined);
    assert.equal(run.tasks[0].status, "running");
    assert.ok(clock.now >= 450_000);
    assert.ok(reads.failed >= 20);
    await service.continueRun(s.run.id, action(s.run));
    up = true;
    const { run: next } = await until(({ run }) => run.members.length > 1 && Boolean(run.members[0].sprite?.collected));
    assert.equal(next.revision, 2);
    assert.notEqual(next.status, "blocked");
    assert.equal(readFileSync(join(next.members[0].cwd, "tracked"), "utf8"), "from the Sprite");
  } finally { await service.close(); }
});

test("a run paused right after the last failed try resumes with a fresh plan", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const reads = outage(s, clock);
  s.f.writeTeam();
  const service = serve(s, clock), stored = service["record"](s.run.id);
  try {
    for (const wait of [0, 30_000, 60_000, 120_000, 240_000]) {
      clock.now += wait;
      await service["step"](stored);
      await read(service["memberWork"]);
    }
    assert.equal(reads.failed, 20);
    assert.equal(stored.run.status, "implementing");
    await service.pause(s.run.id, action(s.run));
    await service["step"](stored);
    assert.equal(stored.halt, undefined);
    await service.resume(s.run.id, action(s.run));
    assert.equal(stored.run.revision, 2);
    assert.equal(stored.run.status, "planning");
  } finally { await service.close(); }
});

async function drive(service: ReturnType<typeof serve>, stored: Stored, clock: { now: number }, done: () => boolean) {
  const deadline = Date.now() + 30_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `The run stayed ${stored.run.status}: ${stored.run.reason}`);
    await service["step"](stored);
    await read(service["memberWork"]);
    if (stored.pending) await sleep(20);
    else clock.now += 10_000;
  }
}

async function addFirst(s: Fixture, report?: TeamMember["report"]) {
  const { run, member, f } = s;
  const first: TeamMember = { ...structuredClone(member), memberId: randomUUID(), sessionId: randomUUID(), stopRequestId: randomUUID(), title: "First", taskId: "first",
    cwd: join(dirname(member.cwd), "first"), scratchDirectory: undefined, sprite: undefined, report, status: report ? "reported" : "running" };
  git(dirname(member.cwd), "clone", "-q", "--no-local", "--", run.workspace, first.cwd);
  git(first.cwd, "checkout", "--detach", "-q", s.base);
  writeFileSync(join(first.cwd, "remove"), "changed by the first member");
  await f.manager.createTeamSession({ requestId: first.sessionId, provider: "demo", title: first.title, prompt: first.prompt },
    { runId: run.id, memberId: first.memberId, revision: 1, role: "implementer", taskId: "first" }, first.cwd);
  if (report) await f.manager.stopTeamSession(first.sessionId);
  f.config.teams!.stallMinutes = 60;
  run.parallelism = 2;
  run.members.push(first);
  run.tasks.unshift({ ...structuredClone(run.tasks[0]!), id: "first", title: "First", paths: ["remove"], memberId: first.memberId });
  return { first, finish: () => f.report(first.sessionId, { requestId: randomUUID(), runId: run.id, memberId: first.memberId, revision: 1,
    report: { kind: "result", summary: "Updated the other file." } }) };
}

for (const early of [true, false]) test(`after the fourth wait a result that is ${early ? "not " : ""}due ${early ? "is read again every 240 seconds" : "has no try left"}`, async t => {
  fakeClock(t);
  const s = finished(t);
  let now = 0;
  const work = new SpriteMemberWork(s.sprites, undefined, undefined, () => now * 1_000), tries = new Set<number>();
  s.api.getSprite = async () => { tries.add(now); throw dropped(); };
  const hold = async (due: boolean) => { assert.equal(work.holdsReport(s, s.member, !due), true); await read(work); };
  for (; now <= 1_200; now += 10) {
    if (!early && now > 450) break;
    await hold(!early);
  }
  const expected = early ? [0, 30, 90, 210, 450, 690, 930, 1_170] : [0, 30, 90, 210, 450];
  assert.deepEqual([...tries], expected);
  if (early) for (; now <= 1_410; now += 10) await hold(true);
  assert.throws(() => work.holdsReport(s, s.member), (error: unknown) => error instanceof TeamError && error.code === "sprite-read-failed");
  assert.deepEqual([...tries], early ? [...expected, 1_410] : expected);
  assert.equal(s.run.events.length, 1);
});

test("an early result whose Sprite stays unreadable for 20 minutes waits for its turn and stops no one", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const { first, finish } = await addFirst(s);
  let up = false;
  const reads = outage(s, clock, () => up);
  s.f.writeTeam();
  const service = serve(s, clock), stored = service["record"](s.run.id), { run } = stored;
  const held = () => run.events.filter(event => event.text.includes("holds back")).length;
  try {
    await drive(service, stored, clock, () => clock.now > 1_200_000);
    assert.ok(reads.failed > 20, String(reads.failed));
    assert.equal(run.status, "implementing", run.reason);
    assert.deepEqual(run.members.map(member => member.status), ["reported", "running"]);
    assert.equal((await s.f.manager.state(first.sessionId)).status, "running");
    assert.equal(held(), 1);
    up = true;
    finish();
    await drive(service, stored, clock, () => run.tasks.every(task => task.status === "integrated") || run.status === "blocked");
    assert.deepEqual(run.tasks.map(task => task.status), ["integrated", "integrated"], run.reason);
    assert.equal(git(run.workspace, "show", `${run.headCommit}:tracked`), "from the Sprite");
    assert.equal(git(run.workspace, "show", `${run.headCommit}:remove`), "changed by the first member");
    assert.equal(held(), 1);
  } finally { await service.close(); }
});

for (const [name, code, arrange] of refusals.filter(([name]) => ["HTTP 403", "a changed host copy"].includes(name))) test(`${name} blocks the run only when the result is due`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const { finish } = await addFirst(s);
  arrange(s);
  s.f.writeTeam();
  const service = serve(s, clock), stored = service["record"](s.run.id), { run } = stored;
  try {
    await drive(service, stored, clock, () => clock.now > 600_000);
    assert.equal(run.status, "implementing", run.reason);
    assert.equal(run.members[1]!.status, "running");
    finish();
    await drive(service, stored, clock, () => run.status === "blocked");
    assert.equal(run.blockCode, code);
    assert.equal(stored.pending, undefined);
    assert.deepEqual(run.tasks.map(task => task.status), ["integrated", "running"]);
  } finally { await service.close(); }
});

test("a live search blocks without an open operation when a contestant's Sprite stays unreadable", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const check = { command: process.execPath, args: ["-e", "process.exit(1)"] };
  Object.assign(s.f.config.projects[0]!, { team: { checks: [check], search: { mode: "live" } } });
  await addFirst(s);
  outage(s, clock);
  s.f.writeTeam();
  const service = serve(s, clock), stored = service["record"](s.run.id), { run } = stored;
  bindSearchGoal(run, service.searchRuntime, check, { path: "remove", mode: "100644", blob: git(run.workspace, "rev-parse", "HEAD:remove") });
  run.tasks[1]!.criterionRefs = run.tasks[0]!.criterionRefs;
  delete run.tasks[0]!.criterionRefs;
  run.searches = [{ id: randomUUID(), mode: "live", state: "admitting", start: "after-fail", baseCommit: s.base, criterionId: "c1",
    command: commandDigest(check), decisionKey: "change", contestants: [{ memberId: s.member.memberId, profileId: "primary" }] }];
  try {
    await drive(service, stored, clock, () => run.status === "blocked");
    assert.equal(run.searches[0]!.base?.result, "fail-check");
    assert.equal(run.blockCode, "sprite-read-failed");
    assert.equal(stored.pending, undefined);
    assert.equal(run.searches[0]!.state, "abandoned");
  } finally { await service.close(); }
});

function outage(s: Fixture, clock: { now: number }, up = () => false) {
  const reads = { failed: 0 };
  onRead(s, () => { if (up()) return; reads.failed++; throw dropped(); });
  return Object.assign(reads, { async waiting() {
    while (reads.failed < 4) await sleep(10);
    await sleep(600);
    assert.equal(reads.failed, 4);
    assert.ok(clock.now < 30_000);
  } });
}
const action = (run: TeamRun) => ({ requestId: randomUUID(), revision: run.revision });

test("a run paused while it waits for a Sprite resumes with a fresh plan and keeps the work", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  let up = false;
  const reads = outage(s, clock, () => up);
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    await reads.waiting();
    await service.pause(s.run.id, action(s.run));
    await until(({ run, halt }) => run.status === "paused" && !halt);
    up = true;
    await service.resume(s.run.id, action(s.run));
    const { run, pending } = await until(stored => Boolean(stored.run.members[0].sprite?.collected));
    assert.equal(run.revision, 2);
    assert.notEqual(run.status, "blocked");
    assert.equal(pending?.failure, undefined);
    assert.equal(readFileSync(join(run.members[0].cwd, "tracked"), "utf8"), "from the Sprite");
  } finally { await service.close(); }
});

test("steering is accepted while a run waits for a Sprite", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  let up = false;
  const reads = outage(s, clock, () => up);
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    await reads.waiting();
    await service.steer(s.run.id, { ...action(s.run), text: "Change the other file instead." });
    up = true;
    const { run } = await until(({ run, halt }) => !halt && run.members.length > 1 && Boolean(run.members[0].sprite?.collected));
    assert.equal(run.revision, 2);
    assert.equal(run.tasks.length, 0);
    assert.equal(run.members[0].status, "stopped");
    assert.equal(git(run.workspace, "rev-parse", "HEAD"), s.base);
    for (const cwd of [run.workspace, run.members[1].cwd]) assert.equal(readFileSync(join(cwd, "tracked"), "utf8"), "original");
  } finally { await service.close(); }
});

test("a host restart while a run waits for a Sprite continues the wait and integrates the work", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  let up = false;
  const reads = outage(s, clock, () => up);
  s.f.writeTeam();
  const first = open(s, clock);
  try { await reads.waiting(); }
  finally { await first.service.close(); }
  const held = first.read();
  assert.equal(held.pending, undefined);
  assert.equal(held.run.members[0].status, "reported");
  up = true;
  const { service, until } = open(s, clock);
  try {
    const { run } = await until(settled);
    assert.equal(run.tasks[0].status, "integrated", run.reason);
    assert.equal(git(run.workspace, "show", "HEAD:tracked"), "from the Sprite");
  } finally { await service.close(); }
});

for (const discard of [false, true]) test(`a host shutdown ends a read in progress at once${discard ? " when an owner's discard waits for it" : ""}`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const started = Promise.withResolvers<void>(), stuck = Promise.withResolvers<never>();
  s.api.getSprite = (_name, signal) => {
    started.resolve();
    if (!signal) return Promise.reject(new Error("The host is closing"));
    signal.addEventListener("abort", () => stuck.reject(signal.reason), { once: true });
    return stuck.promise;
  };
  s.f.writeTeam();
  const { service, read, until } = open(s, clock);
  await started.promise;
  let removed: Promise<unknown> | undefined;
  if (discard) {
    await service.cancel(s.run.id, action(s.run));
    await until(stored => stored.run.members[0].status === "stopped" && !stored.halt);
    removed = assert.rejects(service.retireSprite(s.run.id, s.member.memberId, { revision: s.run.revision, sessionId: s.member.sessionId, discardUncollectedWork: true }));
    await sleep(600);
  }
  const closed = service.close().then(() => "closed");
  try { assert.equal(await Promise.race([closed, sleep(10_000).then(() => "still waiting")]), "closed"); }
  finally { stuck.reject(new Error("The test ended")); }
  await removed;
  assert.equal(read().run.members[0].status, discard ? "stopped" : "reported");
});

for (const reading of [true, false]) test(`the owner can cancel and remove the Sprite while the host ${reading ? "reads it" : "waits for it"}`, async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const release = Promise.withResolvers<void>();
  const { exec } = s.api;
  let manifests = 0;
  s.api.exec = async (name, input) => {
    if (input.user !== "root") {
      manifests++;
      if (!reading) throw dropped();
      await release.promise;
    }
    return exec(name, input);
  };
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    while (manifests < (reading ? 1 : 4)) await sleep(10);
    await service.cancel(s.run.id, action(s.run));
    await until(stored => stored.run.members[0].status === "stopped" && !stored.halt);
    const removed = service.retireSprite(s.run.id, s.member.memberId, { revision: s.run.revision, sessionId: s.member.sessionId, discardUncollectedWork: true });
    await sleep(100);
    if (reading) assert.equal(s.counts.stops, 0);
    release.resolve();
    await removed;
    const before = manifests;
    clock.now += 600_000;
    await sleep(600);
    const { run } = await until(() => s.reopen().get(s.name)?.state === "retiring");
    assert.equal(s.counts.stops, 1);
    assert.equal(run.status, "cancelled");
    assert.equal(run.members[0].savedWork?.state === "lost", !reading);
    assert.equal(Boolean(run.members[0].sprite?.collected), reading);
    if (!reading) assert.equal(manifests, before);
  } finally { release.resolve(); await service.close(); }
});

test("the run takes another member's report while it waits for a Sprite", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const { run, member } = s;
  const evidence = [{ source: "tracked", observation: "The tracked file exists." }];
  const report = { kind: "findings" as const, summary: "The fixture has one tracked file.", evidence };
  run.tasks = [];
  run.status = "discovering";
  run.parallelism = 2;
  const other = { ...structuredClone(member), memberId: randomUUID(), sessionId: randomUUID(), stopRequestId: randomUUID(), title: "Second scout", taskId: "second", role: "scout" as const, report,
    cwd: join(dirname(member.cwd), "second"), scratchDirectory: undefined, sprite: undefined };
  git(dirname(member.cwd), "clone", "-q", "--no-local", "--", run.workspace, other.cwd);
  git(other.cwd, "checkout", "--detach", "-q", s.base);
  await s.f.manager.createTeamSession({ requestId: other.sessionId, provider: "demo", title: other.title, prompt: other.prompt },
    { runId: run.id, memberId: other.memberId, revision: 1, role: "scout" }, other.cwd);
  await s.f.manager.stopTeamSession(other.sessionId);
  Object.assign(member, { role: "scout", taskId: "first", report });
  run.members.push(other);
  run.discovery = { revision: 1, summary: "Read the fixture", tasks: [member, other].map(item =>
    ({ id: item.taskId!, title: item.title, instructions: "Read the tracked file.", status: "running" as const, memberId: item.memberId })) };
  const reads = outage(s, clock);
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    await reads.waiting();
    const { run: now } = await until(stored => stored.run.discovery?.tasks[1].status === "complete");
    assert.equal(now.discovery!.tasks[0].status, "running");
    assert.equal(now.members[0].status, "reported");
  } finally { await service.close(); }
});

for (const moment of ["the use of another member's result", "the use of another member's question", "its own next step"]) test(`a Sprite that goes missing during ${moment} blocks the run once`, async t => {
  const s = finished(t);
  const { f, member } = s, own = moment.startsWith("its own"), asks = moment.endsWith("question");
  const other = own ? undefined : (await addFirst(s, asks ? { kind: "question", question: "Which file should change?", options: [] } : member.report)).first;
  const missing = Promise.withResolvers<void>();
  s.api.getSprite = async () => { await missing.promise; return undefined; };
  const { stopTeamSession } = f.manager;
  let stops = 0;
  const goMissing = async () => { missing.resolve(); await until(stored => stored.run.status === "blocked"); };
  f.manager.stopTeamSession = async (...args) => {
    const state = await stopTeamSession(...args);
    if (own ? ++stops === 2 : !asks && args[0] === other?.sessionId) await goMissing();
    return state;
  };
  f.writeTeam();
  const { service, read, until } = open(s);
  const work = service["memberWork"], { collect } = work;
  t.mock.method(work, "collect", async (...args: Parameters<typeof collect>) => {
    await collect.apply(work, args);
    if (asks && args[1].memberId === other?.memberId) await goMissing();
  });
  try {
    await until(stored => stored.run.status === "blocked" && !stored.halt);
    await sleep(600);
    const { run: now, pending } = read();
    assert.equal(now.status, "blocked");
    assert.equal(now.blockCode, "sprite-work-lost");
    assert.equal(pending, undefined);
    assert.equal(now.events.filter(event => event.text === now.reason).length, 1);
    assert.ok(now.tasks.every(task => task.status === "running"));
    assert.equal(git(now.workspace, "rev-parse", "HEAD"), s.base);
  } finally { missing.resolve(); await service.close(); }
});

test("the host keeps a Sprite until the member of a continued run holds its work", async t => {
  const s = finished(t);
  Object.assign(s.run, { status: "blocked", blockCode: "agent-blocked", reason: "The member needs a decision." });
  s.member.status = "stopped";
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { getSprite } = s.api;
  s.api.getSprite = async (...args) => { started.resolve(); await release.promise; return getSprite(...args); };
  s.f.writeTeam();
  const { service, until } = open(s);
  try {
    await started.promise;
    await service.continueRun(s.run.id, action(s.run));
    release.resolve();
    const { run } = await until(() => s.reopen().get(s.name)?.state === "retiring");
    assert.equal(run.revision, 2);
    assert.ok(run.members[0].sprite?.collected);
  } finally { release.resolve(); await service.close(); }
});

test("the run takes a question after one final read and replaces the member once the owner answers", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  s.run.tasks = [];
  s.run.status = "planning";
  Object.assign(s.member, { role: "project-manager", taskId: undefined, report: { kind: "question", question: "Which file should change?", options: [] } });
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  try {
    const { run } = await until(stored => ["needs-input", "blocked"].includes(stored.run.status));
    assert.equal(run.status, "needs-input", run.reason);
    assert.ok(run.members[0].sprite?.collected);
    assert.equal(s.counts.manifests, 1);
    await service.answer(run.id, run.decisions[0]!.id, { ...action(run), text: "The tracked file." });
    const { members: [asked, next] } = (await until(stored => stored.run.members.length > 1)).run;
    assert.equal(asked!.status, "stopped");
    assert.equal(next!.role, "project-manager");
    assert.match(next!.contextFeedback ?? "", /The tracked file\./);
  } finally { await service.close(); }
});

test("an abort ends a short wait at once", async () => {
  const controller = new AbortController();
  let reads = 0;
  const waiting = assert.rejects(repeatRead(() => { reads++; return Promise.reject(dropped()); }, [20_000], controller.signal), { name: "AbortError" });
  const started = Date.now();
  setTimeout(() => controller.abort(), 20);
  await waiting;
  assert.ok(Date.now() - started < 5_000);
  assert.equal(reads, 1);
});

test("the run's deadline ends a wait for a Sprite", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  const { run } = s;
  const later = new Date(Date.now() + 3_600_000).toISOString();
  run.goal = { id: randomUUID(), revision: 1, cycle: 1, successCriteria: "The file is updated", nonGoals: [], allowedPaths: ["."],
    evidence: [], previousWork: [], deadlineAt: later, maxMembers: 4, extendMinutes: 0, ceilingAt: later };
  const reads = outage(s, clock);
  s.f.writeTeam();
  const { service, until } = open(s, clock);
  const { records } = service as unknown as { records: Map<string, Stored> };
  try {
    await reads.waiting();
    records.get(run.id)!.run.goal!.deadlineAt = new Date(0).toISOString();
    const stored = await until(value => value.run.status === "blocked" && !value.halt);
    assert.equal(stored.run.stopReason, "deadline");
    assert.equal(stored.run.tasks[0].status, "running");
  } finally { await service.close(); }
});

test("recovery keeps an integrated member whose Sprite is dead and blocks on one the host never collected", async t => {
  const clock = fakeClock(t);
  const s = finished(t);
  s.f.writeTeam();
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
