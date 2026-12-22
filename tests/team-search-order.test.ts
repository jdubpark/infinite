import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { commandDigest } from "../packages/host/src/objective-input.js";
import { isOpen } from "../packages/host/src/search-engine.js";
import type { TeamMember, TeamTask } from "../packages/host/src/team-types.js";
import { prepareMemberWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

type Scenario = "winner" | "release" | "empty" | "scope" | "measure";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", env: teamGitEnvironment() }).trim();
}

async function scenario(t: TestContext, kind: Scenario) {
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
  bindSearchGoal(run, teams.searchRuntime, check, { path: "gate.cjs", mode: "100644", blob: git(workspace, "rev-parse", "HEAD:gate.cjs") });
  run.tasks[1]!.criterionRefs = run.tasks[0]!.criterionRefs;
  delete run.tasks[0]!.criterionRefs;
  run.searches = [{ id: randomUUID(), mode, state: "admitting", start: "after-fail", baseCommit: base,
    criterionId: "c1", command: commandDigest(check), decisionKey: second.task.id,
    contestants: [{ memberId: second.member.memberId, profileId: "primary" }] }];
  const search = () => stored.run.searches![0]!;
  const executions = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const report = (member: TeamMember) => f.report(member.sessionId, { requestId: randomUUID(), runId: run.id,
    memberId: member.memberId, revision, report: { kind: "result", summary: member.title } });
  const tick = () => teams["step"](stored);
  async function settled(ready: () => boolean) {
    for (let i = 0; i < 1000; i++) {
      assert.equal(stored.halt, undefined, stored.run.reason);
      if (!stored.pending && ready()) return;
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
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
  assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "running"]);
  writeFileSync(join(first.member.cwd, "first"), "first");
  report(first.member);
  await tick();
  await settled(() => stored.run.tasks[0]!.status === "integrated");
  assert.equal(stored.run.tasks[1]!.status, "running");
  assert.equal(existsSync(join(workspace, "second")), false);
  await tick();
  if (kind === "scope") {
    for (let i = 0; i < 1000 && !stored.pending?.failure; i++) await delay(20);
    assert.equal(stored.pending?.failure?.code, "task-scope-violation");
    assert.equal(stored.run.tasks[1]!.status, "running");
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
}

for (const kind of ["winner", "release", "empty", "scope", "measure"] as const) {
  test(`Search integrates task two once in order and checks the final head (${kind})`, t => scenario(t, kind));
}
