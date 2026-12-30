import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GoalService } from "../packages/host/src/goals.js";
import type { CreateGoal, ProductGoal } from "../packages/host/src/goal-types.js";
import type { Manager } from "../packages/host/src/manager.js";
import { newWitness } from "../packages/host/src/process-census.js";
import type { TeamView } from "../packages/host/src/team-types.js";
import { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { finite, hostFixture, lineup, stubFixture, SWITCHES, until } from "./fixtures/verdict-goals.js";

const HEAD = "b".repeat(40);
const failed = "Configured checks failed.";
const pass = () => new Promise(resolve => setTimeout(resolve, 1200));
const act = (goal: ProductGoal) => ({ requestId: randomUUID(), revision: goal.revision });
const members = (status: "running" | "stopped") => [{ memberId: randomUUID(), role: "implementer", revision: 1, status }] as TeamView["members"];
const fields = (value: object) => value as Partial<TeamView>;
const unpublished = fields({ headCommit: HEAD, publication: { failure: { commit: HEAD } } });

function fixture(t: TestContext) {
  const f = stubFixture(t);
  f.config.projects.push({ ...structuredClone(f.config.projects[0]!), id: "supervised", autonomy: "supervised" }, { ...structuredClone(f.config.projects[0]!), id: "switched" });
  const attempts = new Set<string>();
  Object.assign(f.teams, { hasDeliveryAttempt: (id: string) => attempts.has(id) });
  let goals = f.goals;
  const runs = (id: string) => f.teams.launches.filter(item => item.context.id === id);
  const run = async (id: string, n = 1) => (await until(() => runs(id)[n - 1], Boolean, `run ${n}`))!.request.requestId;
  const start = async (extra: Partial<CreateGoal> = {}) => {
    const created = await goals.create(finite({ maxMinutes: 60, ...extra }));
    goals.start();
    return { id: created.id, first: await run(created.id) };
  };
  const block = (id: string, extra: Partial<TeamView> = {}, count = 1) => f.teams.settle(id, "blocked", { reason: failed, ...extra }, count);
  const restart = async () => {
    await goals.close();
    goals = new GoalService(f.config, f.key, f.teams as unknown as TeamService);
    t.after(() => goals.close());
    goals.start();
  };
  const reach = (id: string, accept: (goal: ProductGoal) => boolean, what: string) => until(() => goals.get(id), accept, what);
  return { ...f, attempts, start, run, runs, block, restart, reach, service: () => goals };
}

type Case = { name: string; extra?: Partial<TeamView>; goal?: Partial<CreateGoal>; attempt?: true; status?: string; members?: number; ends?: string };
const pending = (extra: object) => fields({ pendingOperation: { id: randomUUID(), kind: "check", revision: 1, ...extra } });
const CASES: readonly Case[] = [
  { name: "the project is supervised", goal: { projectId: "supervised" } },
  { name: "the project left autonomous mode during the run", goal: { projectId: "switched" } },
  { name: "the provider reached its limit", extra: { blockCode: "provider-limit" } },
  { name: "the run was cancelled", status: "cancelled" },
  { name: "the run stopped at its deadline", extra: { stopReason: "deadline" } },
  { name: "the run stopped at its member limit", extra: { stopReason: "member-limit" }, ends: "limit-reached" },
  { name: "a crash left a command pending without a failure code", extra: pending({ failed: false }) },
  { name: "a stopped command may still run", extra: pending({ failed: true, failureCode: "command-stop-unconfirmed", processes: "running" }) },
  { name: "an earlier command left a process behind", extra: fields({ leftoverProcesses: { since: "2026-11-14T00:00:00.000Z" } }) },
  { name: "a delivery was attempted", attempt: true },
  { name: "a delivery recovery is recorded", extra: fields({ deliveryRecovery: { status: "complete" } }) },
  { name: "a reported merge is not validated", extra: fields({ deliveryReceipt: { revision: 1 } }) },
  { name: "the head did not reach GitHub", extra: unpublished },
  { name: "the run's Linear issue changed", extra: fields({ linear: { status: "blocked", reason: "The issue changed." } }) },
  { name: "the run's Linear issue changed and then changed back", extra: fields({ blockCode: "linear-issue-changed", linear: { status: "synced" } }) },
  { name: "no run is left", goal: { maxRuns: 1 } },
  { name: "no agent attempt is left", goal: { maxMembers: 4 }, members: 4 },
];

test("a failed run ends its goal as before when any item of the allow list does not hold, and only then", async t => {
  const f = fixture(t);
  const control = await f.start();
  const started = await Promise.all(CASES.map(async item => ({ item, ...await f.start(item.goal) })));
  f.config.projects.find(project => project.id === "switched")!.autonomy = "supervised";
  for (const { item, first } of started) {
    if (item.attempt) f.attempts.add(first);
    f.teams.settle(first, item.status ?? "blocked", { reason: failed, ...item.extra }, item.members ?? 1);
  }
  f.block(control.first);
  await f.run(control.id, 2);
  await pass();
  for (const { item, id } of started) {
    const goal = f.service().get(id);
    const ends = item.ends ?? (item.extra?.stopReason === "deadline" ? "running" : "blocked");
    assert.equal(goal.status, ends, item.name);
    assert.equal(goal.cycles[0]!.class, undefined, `${item.name}: the run is not a counted failure`);
    if (ends !== "running") assert.deepEqual([goal.reason, f.runs(id).length], [failed, 1], item.name);
  }
  assert.equal(f.service().get(control.id).cycles[0]!.class, "failed");
});

test("three failed runs in a row end a goal that has runs left; a reviewed run breaks the row and stays the parent", async t => {
  const f = fixture(t);
  const { id, first } = await f.start({ maxRuns: 9 });
  f.block(first);
  const reviewed = await f.run(id, 2);
  f.teams.settle(reviewed, "ready-for-review", {}, 1);
  f.block(await f.run(id, 3));
  f.block(await f.run(id, 4));
  await f.run(id, 5);
  assert.deepEqual(f.runs(id).slice(2).map(item => item.context.parentRunId), [reviewed, reviewed, reviewed], "a failed run is never a parent");
  await f.restart();
  f.block(await f.run(id, 5));
  const ended = await f.reach(id, goal => goal.status !== "running", "the goal to end");
  assert.deepEqual([ended.status, ended.reason, ended.cycles.map(cycle => cycle.class)], ["blocked", failed, ["failed", undefined, "failed", "failed", undefined]]);
  await pass();
  assert.equal(f.runs(id).length, 5);
});

type Drain = { name: string; before: Partial<TeamView>; after?: Partial<TeamView>; forget?: true; act?: "pause" | "extend"; continues?: true };
const DRAINS: readonly Drain[] = [
  { name: "a member stops", before: { members: members("running") }, after: { members: members("stopped") }, continues: true },
  { name: "a publication ends", before: { publishing: true }, after: { publishing: false }, continues: true },
  { name: "a publication fails", before: { publishing: true }, after: { publishing: false, ...unpublished } },
  { name: "Linear confirms the issue", before: fields({ linear: { status: "pending" } }), after: fields({ linear: { status: "synced" } }), continues: true },
  { name: "Linear refuses the issue", before: fields({ linear: { status: "pending" } }), after: fields({ linear: { status: "blocked" } }) },
  { name: "the run's record is lost", before: { members: members("running") }, forget: true },
  { name: "a member stops while the goal is paused", act: "pause", before: { members: members("running") }, after: { members: members("stopped") }, continues: true },
  { name: "a publication fails while the goal is paused", act: "pause", before: { publishing: true }, after: { publishing: false, ...unpublished } },
  { name: "a publication fails after the goal's deadline", act: "extend", before: { publishing: true }, after: { publishing: false, ...unpublished } },
];

for (const drain of DRAINS) {
  test(`a failed run that has not settled holds the next run, and the goal ${drain.continues ? "continues" : "ends"} when ${drain.name}`, async t => {
    const f = fixture(t);
    const { id, first } = await f.start();
    f.block(first, drain.before);
    const held = await f.reach(id, goal => goal.cycles[0]?.class === "failed", "the failure to count");
    assert.equal(held.status, "running");
    if (drain.act === "pause") await f.service().pause(id, act(held));
    if (drain.act === "extend") {
      f.advance(61);
      await f.reach(id, goal => goal.status === "limit-reached", "the deadline");
    }
    await f.restart();
    await pass();
    assert.equal(f.runs(id).length, 1, "no run starts beside an unsettled one");
    if (drain.forget) f.teams.forget(first);
    else f.block(first, drain.after, 1);
    if (drain.act) {
      await f.reach(id, goal => !goal.activeTeamId, "the run to detach");
      assert.equal(f.runs(id).length, 1);
      if (drain.act === "pause") await f.service().resume(id, act(f.service().get(id)));
      else await f.service().extend(id, { ...act(f.service().get(id)), minutes: 60 });
    }
    if (drain.continues) return void await f.run(id, 2);
    const ended = await f.reach(id, goal => goal.status === "blocked", "the goal to end");
    assert.equal(ended.reason, failed);
    await pass();
    assert.equal(f.runs(id).length, 1);
  });
}

for (const crashed of [true, false]) {
  test(`with the real team service, a goal ${crashed ? "ends after a host crash left its run's check command pending" : "continues after a failed run with nothing pending"}`, async t => {
    const f = schedulerFixture(), at = new Date().toISOString(), deadlineAt = new Date(Date.now() + 3_600_000).toISOString();
    f.config.projects[0]!.autonomy = "autonomous";
    const goal: ProductGoal = { ...finite({ projectId: f.run.projectId, maxRuns: 3, maxMinutes: 60 }), id: randomUUID(), revision: 1, status: "running", autonomy: "autonomous", createdAt: at, updatedAt: at,
      deadlineAt, lineup, activeTeamId: f.run.id, memberCount: 1, cycles: [{ teamId: f.run.id, cycle: 1, goalRevision: 1, status: "verifying", startedAt: at, memberCount: 1 }], steering: [], events: [], outcomes: [] };
    f.run.goal = { id: goal.id, revision: 1, cycle: 1, successCriteria: goal.successCriteria, nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt, maxMembers: 6 };
    f.run.headCommit = f.run.baseCommit;
    f.run.members.forEach(member => { member.status = "stopped"; });
    f.run.status = crashed ? "verifying" : "blocked";
    if (!crashed) Object.assign(f.run, { blockCode: "repeated-check-failure", reason: failed });
    const witness = { ...newWitness(), processes: [{ pid: 101, start: "start-101" }], sessions: [101], groups: [101] };
    f.writeTeam({ prepared: true, ...(crashed ? { pending: { id: randomUUID(), kind: "check", revision: 1, witness } } : {}) });
    f.writeRecord("goal", goal.id, { goal, receipts: {}, fingerprint: "fixture" });
    const processes = { table: async () => ({ boot: "test-boot", rows: [] }), start: async () => "test-start", census: async () => ({ ok: true as const, findings: [{ pid: 101, reason: "recorded-group" as const }] }) };
    const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { processes });
    let launches = 0;
    teams.createForGoal = () => { launches++; return new Promise<never>(() => {}); };
    const goals = new GoalService(f.config, f.key, teams);
    t.after(async () => { await teams.close(); void goals.close(); f.close(); });
    teams.start();
    goals.start();
    if (!crashed) return void await until(() => launches, count => count === 1, "the next run");
    const ended = await until(() => goals.get(goal.id), value => value.status !== "running", "the goal to end");
    assert.equal(ended.status, "blocked");
    assert.equal(teams.get(f.run.id).pendingOperation?.failed, false, "the crash recorded no failure");
    await pass();
    assert.equal(launches, 0);
  });
}

test("on a real host, a run that fails its configured check is counted, and the next run starts from the last reviewed commit", { timeout: 300_000 }, async () => {
  const { evaluator: _evaluator, ...without } = SWITCHES;
  const f = await hostFixture({ objective: without, mode: "autonomous" });
  try {
    const created = await f.host.fetchApi("/goals", "owner", f.create({ maxRuns: 4, maxMembers: 60, maxMinutes: 10 }));
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const goal = await f.stopped(created.body.id, value => value.cycles.length === 4);
    assert.deepEqual(goal.cycles.map(cycle => [cycle.status, cycle.class]), [["ready-for-review", undefined], ["ready-for-review", undefined], ["blocked", "failed"], ["blocked", undefined]], JSON.stringify(goal.cycles.map(cycle => cycle.reason)));
    assert.equal(goal.cycles[3]!.baseCommit, goal.cycles[1]!.headCommit);
    assert.deepEqual([goal.status, goal.reason], ["blocked", goal.cycles[3]!.reason]);
  } finally { await f.close(); }
});
