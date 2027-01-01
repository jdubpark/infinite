import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GoalService } from "../packages/host/src/goals.js";
import type { CreateGoal, ProductGoal } from "../packages/host/src/goal-types.js";
import type { Manager } from "../packages/host/src/manager.js";
import { newWitness } from "../packages/host/src/process-census.js";
import type { TeamView } from "../packages/host/src/team-types.js";
import { CommandStopUnconfirmed } from "../packages/host/src/team-workspace.js";
import { repeatedCheckFailureReason, TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { finite, hostFixture, lineup, stubFixture, SWITCHES, until } from "./fixtures/verdict-goals.js";
import { waitFor } from "./helpers.js";

const HEAD = "b".repeat(40);
const failed = "Configured checks failed.", refused = "The issue changed.", stopping = "The failed run is still stopping. The next feature starts after it has stopped.";
const GOES_ON = ["repair-limit", "repeated-check-failure", "missing-agent-report", "member-stalled"];
const pass = () => new Promise(resolve => setTimeout(resolve, 1200));
const act = (goal: ProductGoal) => ({ requestId: randomUUID(), revision: goal.revision });
const members = (status: "running" | "stopped", role: "implementer" | "delivery" = "implementer") => [{ memberId: randomUUID(), role, revision: 1, status }] as TeamView["members"];
const fields = (value: object) => value as Partial<TeamView>;
const unpublished = fields({ headCommit: HEAD, publication: { failure: { commit: HEAD } } });

function fixture(t: TestContext) {
  const f = stubFixture(t);
  f.config.projects.push({ ...structuredClone(f.config.projects[0]!), id: "supervised", autonomy: "supervised" }, { ...structuredClone(f.config.projects[0]!), id: "switched" });
  let goals = f.goals;
  const runs = (id: string) => f.teams.launches.filter(item => item.context.id === id);
  const run = async (id: string, n = 1) => (await until(() => runs(id)[n - 1], Boolean, `run ${n}`))!.request.requestId;
  const start = async (extra: Partial<CreateGoal> = {}) => {
    const created = await goals.create(finite({ maxMinutes: 60, ...extra }));
    goals.start();
    return { id: created.id, first: await run(created.id) };
  };
  const block = (id: string, extra: Partial<TeamView> = {}, count = 1) => f.teams.settle(id, "blocked", { reason: failed, blockCode: "repair-limit", ...extra }, count);
  const restart = async () => {
    await goals.close();
    goals = new GoalService(f.config, f.key, f.teams as unknown as TeamService);
    t.after(() => goals.close());
    goals.start();
  };
  const reach = (id: string, accept: (goal: ProductGoal) => boolean, what: string) => until(() => goals.get(id), accept, what);
  return { ...f, start, run, runs, block, restart, reach, service: () => goals };
}

type Case = { name: string; extra?: Partial<TeamView>; goal?: Partial<CreateGoal>; status?: string; members?: number; ends?: string; reason?: string };
const pending = (extra: object) => fields({ pendingOperation: { id: randomUUID(), kind: "check", revision: 1, ...extra } });
const CASES: readonly Case[] = [
  { name: "the project is supervised", goal: { projectId: "supervised" } },
  { name: "the project left autonomous mode during the run", goal: { projectId: "switched" } },
  { name: "the provider reached its limit", extra: { blockCode: "provider-limit" } },
  { name: "the run has no block code", extra: { blockCode: undefined } },
  { name: "an agent reported a blocker", extra: { blockCode: "agent-blocked" } },
  { name: "the permission recovery needs the owner", extra: { blockCode: "permission-recovery-exhausted" } },
  { name: "the block code is not known", extra: { blockCode: "code-of-a-later-release" } },
  { name: "the run was cancelled", status: "cancelled" },
  { name: "the run stopped at its deadline", extra: { stopReason: "deadline" } },
  { name: "the run stopped at its member limit", extra: { stopReason: "member-limit" }, ends: "limit-reached" },
  { name: "a crash left a command pending without a failure code", extra: pending({ failed: false }) },
  { name: "a stopped command may still run", extra: pending({ failed: true, failureCode: "command-stop-unconfirmed", processes: "running" }) },
  { name: "an earlier command left a process behind", extra: fields({ leftoverProcesses: { since: "2026-11-14T00:00:00.000Z" } }) },
  { name: "a delivery agent of an earlier revision asked for a repair", extra: { revision: 2, members: [...members("stopped", "delivery"), ...members("stopped")] } },
  { name: "a permission answer may have been sent", extra: fields({ permissionDecisions: [{ status: "uncertain" }] }) },
  { name: "a permission request went to the owner", extra: fields({ permissionDecisions: [{ status: "escalated" }] }) },
  { name: "an answer of the permission agent may have been sent", extra: fields({ permissionAgentDecisions: [{ result: "undeliverable", delivery: "uncertain" }] }) },
  { name: "a reported merge is not validated", extra: fields({ deliveryReceipt: { revision: 1 } }) },
  { name: "the head did not reach GitHub", extra: unpublished },
  { name: "the run's Linear issue changed", extra: fields({ linear: { status: "blocked", reason: refused } }), reason: refused },
  { name: "the run's Linear issue changed and then changed back", extra: fields({ blockCode: "linear-issue-changed", linear: { status: "synced" } }) },
  { name: "no run is left", goal: { maxRuns: 1 } },
  { name: "no agent attempt is left", goal: { maxMembers: 4 }, members: 4 },
];

test("a failed run ends its goal as before when any item of the allow list does not hold, and only then", async t => {
  const f = fixture(t);
  const controls = await Promise.all(GOES_ON.map(async blockCode => ({ blockCode, ...await f.start() })));
  const started = await Promise.all(CASES.map(async item => ({ item, ...await f.start(item.goal) })));
  f.config.projects.find(project => project.id === "switched")!.autonomy = "supervised";
  for (const { item, first } of started) {
    f.teams.settle(first, item.status ?? "blocked", { reason: failed, blockCode: "repair-limit", ...item.extra }, item.members ?? 1);
  }
  for (const { blockCode, id, first } of controls) {
    f.block(first, { blockCode, ...fields({ permissionDecisions: [{ status: "answered" }, { status: "stale" }],
      permissionAgentDecisions: [{ result: "allowed", delivery: "receipt" }, { result: "stale", delivery: "refusal" }, { result: "owner" }] }) });
    await f.run(id, 2);
    assert.equal(f.service().get(id).cycles[0]!.class, "failed", blockCode);
  }
  await pass();
  for (const { item, id } of started) {
    const goal = f.service().get(id);
    const ends = item.ends ?? (item.extra?.stopReason === "deadline" ? "running" : "blocked");
    assert.equal(goal.status, ends, item.name);
    assert.equal(goal.cycles[0]!.class, undefined, `${item.name}: the run is not a counted failure`);
    if (ends !== "running") assert.deepEqual([goal.reason, f.runs(id).length], [item.reason ?? failed, 1], item.name);
  }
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

type Drain = { name: string; shows?: string; ends?: string; before: Partial<TeamView>; after?: Partial<TeamView>; forget?: true; act?: "pause" | "extend"; continues?: true };
const DRAINS: readonly Drain[] = [
  { name: "a member stops", before: { members: members("running") }, after: { members: members("stopped") }, continues: true },
  { name: "a publication ends", before: { publishing: true }, after: { publishing: false }, continues: true },
  { name: "a publication fails", before: { publishing: true }, after: { publishing: false, ...unpublished } },
  { name: "Linear confirms the issue", shows: "Linear has not confirmed the issue.", before: fields({ linear: { status: "pending", reason: "Linear has not confirmed the issue." } }), after: fields({ linear: { status: "synced" } }), continues: true },
  { name: "Linear refuses the issue after an error", shows: "Linear did not answer.", ends: refused, before: fields({ linear: { status: "error", reason: "Linear did not answer." } }), after: fields({ linear: { status: "blocked", reason: refused } }) },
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
    const held = await f.reach(id, goal => goal.cycles[0]?.class === "failed" && goal.reason !== undefined, "the goal to show why it waits");
    assert.deepEqual([held.status, held.reason], ["running", drain.shows ?? stopping]);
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
    if (drain.continues) {
      await f.run(id, 2);
      return assert.equal((await f.reach(id, goal => goal.cycles.length === 2, "the next run")).reason, undefined, "a started run clears the reason");
    }
    const ended = await f.reach(id, goal => goal.status === "blocked", "the goal to end");
    assert.equal(ended.reason, drain.ends ?? failed);
    await pass();
    assert.equal(f.runs(id).length, 1);
  });
}

for (const left of ["crash", "stop", "nothing"] as const) {
  const crashed = left === "crash";
  test(`with the real team service, a goal ${crashed ? "ends after a host crash left its run's check command pending" : left === "stop" ? "ends after the host could not confirm the stop of its failed run's command" : "continues after a failed run with nothing pending"}`, async t => {
    const f = schedulerFixture(), at = new Date().toISOString(), deadlineAt = new Date(Date.now() + 3_600_000).toISOString();
    f.config.projects[0]!.autonomy = "autonomous";
    const goal: ProductGoal = { ...finite({ projectId: f.run.projectId, maxRuns: 3, maxMinutes: 60 }), id: randomUUID(), revision: 1, status: "running", autonomy: "autonomous", createdAt: at, updatedAt: at,
      deadlineAt, lineup, activeTeamId: f.run.id, memberCount: 1, cycles: [{ teamId: f.run.id, cycle: 1, goalRevision: 1, status: "verifying", startedAt: at, memberCount: 1 }], steering: [], events: [], outcomes: [] };
    f.run.goal = { id: goal.id, revision: 1, cycle: 1, successCriteria: goal.successCriteria, nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt, maxMembers: 6 };
    f.run.headCommit = f.run.baseCommit;
    f.run.members.forEach(member => { member.status = "stopped"; });
    f.run.status = crashed ? "verifying" : "blocked";
    if (!crashed) Object.assign(f.run, { blockCode: "repeated-check-failure", reason: failed });
    const witness = { ...newWitness(), processes: [{ pid: 101, start: "start-101" }], sessions: [101], groups: [101] }, unconfirmed = new CommandStopUnconfirmed("");
    f.writeTeam({ prepared: true, ...(left !== "nothing" ? { pending: { id: randomUUID(), kind: "check", revision: 1, witness, ...(crashed ? {} : { failure: { code: unconfirmed.code, reason: unconfirmed.message, at } }) } } : {}) });
    f.writeRecord("goal", goal.id, { goal, receipts: {}, fingerprint: "fixture" });
    const processes = { table: async () => ({ boot: "test-boot", rows: [] }), start: async () => "test-start", census: async () => crashed ? { ok: true as const, findings: [{ pid: 101, reason: "recorded-group" as const }] } : { ok: false as const, problem: "prefix-unsupported" } };
    const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { processes });
    let launches = 0;
    teams.createForGoal = () => { launches++; return new Promise<never>(() => {}); };
    const goals = new GoalService(f.config, f.key, teams);
    t.after(async () => { await teams.close(); void goals.close(); f.close(); });
    if (left === "stop") {
      const { records, block } = teams as unknown as { records: Map<string, object>; block(stored: object, error: Error): void };
      block.call(teams, records.get(f.run.id)!, unconfirmed);
    }
    teams.start();
    goals.start();
    if (left === "nothing") return void await until(() => launches, count => count === 1, "the next run");
    const ended = await until(() => goals.get(goal.id), value => value.status !== "running", "the goal to end");
    assert.equal(ended.status, "blocked");
    const run = teams.get(f.run.id);
    assert.equal(run.pendingOperation?.failed, !crashed, "a crash records no failure, an unconfirmed stop does");
    if (!crashed) {
      assert.deepEqual([run.blockCode, run.reason, ended.reason], ["repeated-check-failure", failed, failed]);
      assert.ok(run.events.some(event => event.text === unconfirmed.message), "the unconfirmed stop is in the run's events");
      await assert.rejects(teams.resume(f.run.id, { requestId: randomUUID(), revision: 1 }), { code: "team-command-running", message: new RegExp(`infinite team processes-ended ${f.run.id}`) });
    }
    await pass();
    assert.equal(launches, 0);
  });
}

test("on a real host, a run that fails its configured check is counted, and the next run starts from the last reviewed commit", { timeout: 300_000 }, async () => {
  const { evaluator: _evaluator, ...without } = SWITCHES;
  const f = await hostFixture({ objective: without, mode: "autonomous", scenario: "failed-check", completed: 1 });
  try {
    const created = await f.host.fetchApi("/goals", "owner", f.create({ maxRuns: 3, maxMembers: 60, maxMinutes: 10 }));
    assert.equal(created.status, 200, JSON.stringify(created.body));
    for (const index of [0, 1, 2]) await waitFor(() => f.goal(created.body.id), value => value.cycles[index]?.finishedAt !== undefined, 90_000);
    const goal = await f.stopped(created.body.id);
    assert.deepEqual(goal.cycles.map(cycle => [cycle.status, cycle.class]), [["ready-for-review", undefined], ["blocked", "failed"], ["blocked", undefined]], JSON.stringify(goal.cycles.map(cycle => cycle.reason)));
    assert.deepEqual(goal.cycles.slice(1).map(cycle => cycle.reason), [repeatedCheckFailureReason, repeatedCheckFailureReason]);
    assert.equal(goal.cycles[2]!.baseCommit, goal.cycles[0]!.headCommit);
    assert.deepEqual([goal.status, goal.reason], ["blocked", repeatedCheckFailureReason]);
  } finally { await f.close(); }
});
