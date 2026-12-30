import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { commandDigest } from "../packages/host/src/objective-input.js";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import { isOpen } from "../packages/host/src/search-engine.js";
import type { TeamMember, TeamTask } from "../packages/host/src/team-types.js";
import { prepareMemberWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { holdFetch } from "./fixtures/held-fetch.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { rand } from "./outcome-sim-script.js";

type Scenario = "winner" | "release" | "empty" | "scope" | "measure";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", env: teamGitEnvironment() }).trim();
}

type Observation = {
  order: string[];
  selected?: string;
  applied?: string;
  open: boolean;
  checking: boolean;
};

function invariants(state: Observation) {
  assert.deepEqual(state.order, ["first", "second"].slice(0, state.order.length), "plan order");
  if (state.order.includes("second")) assert.equal(state.applied, state.selected, "original capture");
  assert.ok(!state.checking || (!state.open && state.order.length === 2), "final check boundary");
}

async function scenario(t: TestContext, kind: Scenario, seed: number, freeze?: "project list" | "owner criterion") {
  const r = rand(seed);
  t.diagnostic(`Search schedule seed ${seed}`);
  const f = schedulerFixture();
  const { workspace, revision } = f.run, mode = kind === "measure" ? "measure" : "live";
  const log = join(dirname(workspace), "executions");
  const check = { command: process.execPath, args: ["gate.cjs", log] };
  writeFileSync(join(workspace, "gate.cjs"), `
    const fs = require("node:fs");
    const head = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
    fs.appendFileSync(process.argv[2], head);
    if (!fs.existsSync("first") && (!fs.existsSync("second") || fs.readFileSync("second", "utf8") !== "winner")) process.exit(1);
  `);
  git(workspace, "add", "gate.cjs");
  git(workspace, "commit", "-qm", "Pin the test command");
  const base = f.run.headCommit = f.run.baseCommit = git(workspace, "rev-parse", "HEAD");
  f.run.status = "implementing";
  f.run.parallelism = 2;
  f.config.teams!.stallMinutes = 60;
  f.config.projects[0]!.team = { checks: [check], search: { mode } };
  const original = f.run.members[0]!;
  async function worker(id: string, existing: boolean) {
    const memberId = existing ? original.memberId : randomUUID();
    const member: TeamMember = { ...original, memberId, baseCommit: base, taskId: id, role: "implementer", title: id,
      cwd: await prepareMemberWorkspace(workspace, memberId, base), sessionId: existing ? original.sessionId : randomUUID() };
    if (!existing) await f.manager.createTeamSession({ requestId: member.sessionId, provider: "demo", title: id, prompt: id }, member, member.cwd);
    const task: TeamTask = { id, memberId, revision, title: id, instructions: id, paths: [id], dependsOn: [], status: "running" };
    return { member, task };
  }
  const first = await worker("first", true), second = await worker("second", false);
  f.run.tasks = [first.task, second.task];
  f.run.members = [first.member, second.member];
  f.writeTeam();
  let teams = f.openTeam();
  t.after(async () => { await teams.close(); f.close(); });
  let stored = teams["record"](f.run.id);
  const { run } = stored;
  const blob = git(workspace, "rev-parse", "HEAD:gate.cjs");
  const goal = bindSearchGoal(run, teams.searchRuntime, check, { path: "gate.cjs", mode: "100644", blob });
  run.tasks[1]!.criterionRefs = run.tasks[0]!.criterionRefs;
  delete run.tasks[0]!.criterionRefs;
  run.searches = [{ id: randomUUID(), mode, state: "admitting", start: "after-fail", baseCommit: base,
    criterionId: "c1", command: commandDigest(check), decisionKey: second.task.id,
    contestants: [{ memberId: second.member.memberId, profileId: "primary" }] }];
  const search = () => stored.run.searches![0]!;
  const executions = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const report = (member: TeamMember) => f.report(member.sessionId, { requestId: randomUUID(), runId: run.id,
    memberId: member.memberId, revision, report: { kind: "result", summary: member.title } });
  function observe() {
    const state = {
      order: stored.run.tasks.filter(task => task.status === "integrated").map(task => task.id),
      selected: search().contestants[0]!.commit, applied: stored.run.tasks[1]!.commit, open: isOpen(search()),
      checking: stored.pending?.kind === "check" || stored.run.checks.length > 0,
    };
    invariants(state);
    return state;
  }
  const tick = async () => { await teams["step"](stored); observe(); };
  async function settled(ready: () => boolean) {
    for (let i = 0; i < 1000; i++) {
      assert.equal(stored.halt, undefined, stored.run.reason);
      if (!stored.pending && ready()) { observe(); return; }
      await delay(20);
    }
    assert.fail(JSON.stringify({ status: stored.run.status, reason: stored.run.reason, search: search(), pending: stored.pending?.kind }));
  }
  async function restart() {
    const goals = teams.searchRuntime.goals;
    await teams.close();
    teams = f.openTeam();
    teams.searchRuntime.goals = goals;
    stored = teams["record"](f.run.id);
    observe();
  }
  await tick();
  if (mode === "live") {
    await settled(() => Boolean(search().base));
    assert.equal(search().base?.result, "fail-check");
    assert.deepEqual(executions(), [base]);
  }
  const result = kind === "measure" ? "winner" : kind;
  if (kind !== "empty") writeFileSync(join(second.member.cwd, kind === "scope" ? "outside" : "second"), result);
  report(second.member);
  await tick();
  if (mode === "live") {
    assert.ok(search().contestants[0]!.resultAt, "A stopped contestant must enter search before its plan turn.");
    await settled(() => !isOpen(search()));
    assert.equal(search().state, kind === "winner" ? "resolved" : "exhausted");
    assert.equal(search().contestants[0]!.gate?.result, kind === "winner" ? "pass" : kind === "release" ? "fail-check" : `fail-${kind}`);
    await restart();
    writeFileSync(join(second.member.cwd, "second"), "later change");
  } else {
    assert.equal(search().holdUntil, undefined);
    assert.deepEqual(executions(), []);
  }
  const extra = r.int(2, 5);
  for (let i = 0; i < extra; i++) {
    switch (r.pick(["restart", "tick", "duplicate"])) {
      case "restart": await restart(); break;
      case "tick": await tick(); break;
      case "duplicate": report(second.member); await tick(); break;
    }
    assert.equal(stored.pending, undefined);
    assert.equal(git(workspace, "rev-parse", "HEAD"), base);
  }
  assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "running"]);
  writeFileSync(join(first.member.cwd, "first"), "first");
  report(first.member);
  await tick();
  await settled(() => stored.run.tasks[0]!.status === "integrated");
  assert.equal(stored.run.tasks[1]!.status, "running");
  assert.equal(existsSync(join(workspace, "second")), false);
  const head = git(workspace, "rev-parse", "HEAD");
  if (freeze) f.config.projects[0]!.team!.frozen = [freeze === "project list" ? "second" : "gate.cjs"];
  if (freeze === "project list" || r.chance(0.5)) await restart();
  const fetch = freeze === "owner criterion" ? holdFetch(dirname(workspace)) : undefined;
  if (fetch) f.config.teams!.commandPrefix = fetch.prefix;
  await tick();
  if (fetch) {
    await fetch.held();
    goal.objectiveRecord = applyOwnerOps(goal.objectiveRecord, { version: goal.objectiveRecord.version, ops: [
      { op: "criterion.add", criterion: { statement: "Keep the file.", check: { kind: "command", run: check }, threshold: { kind: "pass" }, pins: ["second"] } },
    ] }, { configured: [check], requestId: randomUUID(), at: run.updatedAt, pins: { commit: base, entries: new Map([["second", { path: "second", mode: "100644", blob }]]) } });
    fetch.release();
  }
  if (kind === "scope" || freeze) {
    for (let i = 0; i < 1000 && !stored.pending?.failure && stored.run.tasks[1]!.status === "running"; i++) await delay(20);
    assert.equal(stored.run.tasks[1]!.status, "running");
    assert.equal(stored.pending?.failure?.code, "task-scope-violation");
    if (freeze) assert.match(stored.pending!.failure!.reason, /An agent changed "second", which the owner froze/);
    assert.equal(git(workspace, "rev-parse", "HEAD"), head);
    return;
  }
  await settled(() => stored.run.tasks[1]!.status === "integrated");
  const commit = stored.run.tasks[1]!.commit;
  assert.equal(commit, search().contestants[0]!.commit);
  assert.equal(git(workspace, "rev-list", "--count", base + "..HEAD"), kind === "empty" ? "1" : "2");
  if (kind === "empty") assert.equal(existsSync(join(workspace, "second")), false);
  else assert.equal(readFileSync(join(workspace, "second"), "utf8"), result);
  if (mode === "measure") {
    assert.equal(search().holdUntil, undefined);
    assert.deepEqual(executions(), []);
    await tick();
    assert.ok(search().holdUntil);
    assert.equal(stored.run.checks.length, 0);
    await settled(() => !isOpen(search()));
    assert.equal(search().state, "measured");
  }
  await tick();
  await settled(() => stored.checkHead === stored.run.headCommit);
  assert.deepEqual(stored.run.checks.map(check => check.status), ["passed"]);
  assert.deepEqual(executions(), [base, ...(commit ? [commit] : []), stored.run.headCommit]);
  assert.equal(stored.run.members.length, 2);
  if (kind === "winner") {
    const final = observe();
    assert.throws(() => invariants({ ...final, order: ["second", "first"] }), /plan order/);
    assert.throws(() => invariants({ ...final, applied: base }), /original capture/);
    assert.throws(() => invariants({ ...final, open: true }), /final check boundary/);
  }
}

const scenarios: Scenario[] = ["winner", "release", "empty", "scope", "measure"];
for (const [index, kind] of scenarios.entries()) {
  const seed = Number(process.env.SEARCH_ORDER_SEED ?? index + 1);
  test(`Search preserves plan order after the second task reports first (${kind})`, t => scenario(t, kind, seed));
}
for (const [index, kind] of (["winner", "release"] as const).entries()) for (const freeze of ["project list", "owner criterion"] as const)
  test(`a captured ${kind === "winner" ? "search winner" : "primary result"} cannot integrate once ${freeze === "project list" ? "the project list freezes its file" : "an owner criterion freezes its file while Git fetches it"}`, t => scenario(t, kind, index + 1, freeze));

test("a challenger permission prompt releases a missing primary report without a decision or replacement", async t => {
  const f = schedulerFixture(), { run } = f;
  const check = { command: process.execPath, args: ["test.cjs"] };
  f.config.projects[0]!.team = { checks: [check], search: { mode: "live" } };
  run.status = "implementing";
  run.permissions = { mode: "coordinator", scope: "Approve configured checks.", maxDecisions: 3 };
  const challenger = run.members[0]!;
  challenger.role = "implementer";
  challenger.taskId = "edit";
  const primary = { ...challenger, memberId: randomUUID(), sessionId: randomUUID() };
  run.members.unshift(primary);
  run.tasks = [{ id: "edit", memberId: primary.memberId, revision: run.revision, title: "Edit", instructions: "Edit",
    paths: ["second"], dependsOn: [], status: "running" }];
  run.searches = [{ id: randomUUID(), state: "wide", mode: "live", start: "together", decisionKey: "edit",
    baseCommit: primary.baseCommit, command: commandDigest(check), criterionId: "c1", armedAt: run.createdAt,
    base: { result: "fail-check", at: run.createdAt, ms: 1 }, widened: true,
    contestants: [{ memberId: primary.memberId, profileId: "primary" }, { memberId: challenger.memberId, profileId: "challenger" }] }];
  await f.manager.createTeamSession({ requestId: primary.sessionId, provider: "demo", title: "Edit", prompt: "Edit" }, primary, primary.cwd);
  f.exitWithoutNativeSession(primary.sessionId);
  f.state.attention.state = "needs-you";
  f.state.attention.prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true,
    acceptsText: false, title: "Run the test?", detail: "node test.cjs",
    options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No", role: "reject" }] };
  f.writeTeam();
  const teams = f.openTeam(), stored = teams["record"](run.id);
  t.after(async () => { await teams.close(); f.close(); });
  await teams["step"](stored);
  assert.deepEqual(stored.run.searches![0]!.contestants.map(member => member.left), ["no-report", "permission"]);
  assert.equal(stored.run.searches![0]!.state, "exhausted");
  assert.equal(f.state.status, "exited");
  await teams["step"](stored);
  assert.equal(stored.run.blockCode, "missing-agent-report");
  assert.equal(stored.run.members.length, 2);
  assert.deepEqual(stored.run.permissionDecisions ?? [], []);
  assert.equal(f.permissionAnswers(), 0);
});
