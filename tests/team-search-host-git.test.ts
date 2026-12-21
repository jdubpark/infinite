import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { SearchState } from "../packages/host/src/search-engine.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { TeamConsumer, type ConsumerHost } from "../packages/host/src/team-consumer.js";
import { teamRetentionState } from "../packages/host/src/team-retention.js";
import { createTeamSearchHost, type TeamSearchServiceAdapter } from "../packages/host/src/team-search-host.js";
import { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import { assertTeamPath, CommandStopUnconfirmed, prepareMemberWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", env: teamGitEnvironment() }).trim();
}

function integrationState(cwd: string) {
  return {
    head: git(cwd, "rev-parse", "HEAD"),
    refs: git(cwd, "show-ref"),
    index: readFileSync(join(cwd, ".git", "index")),
    files: git(cwd, "status", "--porcelain"),
    value: readFileSync(join(cwd, "value"), "utf8"),
  };
}

async function fixture(t: TestContext, mode: SearchState["mode"] = "live") {
  const f = schedulerFixture();
  const { run, config } = f;
  const { workspace } = run;
  const root = dirname(workspace);
  const log = join(root, "executions");
  const check = { command: process.execPath, args: ["-e", `
    const fs = require("node:fs");
    const git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
    fs.appendFileSync(process.argv[1], git("rev-parse", "HEAD") + "\\n");
    process.exit(!git("remote") && fs.readFileSync("value", "utf8") === "correct" ? 0 : 1);
  `, log] };
  writeFileSync(join(workspace, "value"), "base");
  git(workspace, "add", "value");
  git(workspace, "commit", "-qm", "Base");
  const baseCommit = run.baseCommit = run.headCommit = git(workspace, "rev-parse", "HEAD");
  const task = { id: "edit", revision: run.revision, title: "Edit", instructions: "Edit value", paths: ["value"], dependsOn: [], status: "running" as const };
  run.tasks = [task];
  run.status = "implementing";
  async function member(value: string): Promise<TeamMember> {
    const cwd = await prepareMemberWorkspace(workspace, randomUUID(), baseCommit);
    writeFileSync(join(cwd, "value"), value);
    return { ...run.members[0]!, role: "implementer", taskId: task.id, memberId: randomUUID(), sessionId: randomUUID(),
      baseCommit, cwd, status: "stopped", report: { kind: "result", summary: "Edited value." } };
  }
  const good = await member("correct"), bad = await member("wrong");
  run.members = [good, bad];
  run.tasks[0]!.memberId = good.memberId;
  run.searches = [{ id: randomUUID(), mode, start: "after-fail", state: "admitting", command: commandDigest(check),
    decisionKey: task.id, baseCommit, criterionId: "value", contestants: run.members.map(m => ({ memberId: m.memberId, profileId: "worker" })) }];
  const search = () => run.searches![0]!;
  const events = new EventEmitter();
  const receive = (name: string) => once(events, name, { signal: AbortSignal.timeout(15_000) });
  const host = createTeamSearchHost({
    config, memberWork: new SpriteMemberWork(), closed: false, nowMs: Date.now, prefixFor: () => undefined,
    activeWorkerCount: () => 0, freeSessionSlots: () => 0, requiredChecks: () => undefined,
    assertRunPath: (_holder, path) => assertTeamPath(root, path),
    enqueue: async (_id, work) => work(), block: (_holder, error) => events.emit("error", error),
    save: () => { if (search().state === "abandoned") events.emit("gate", "abandoned"); },
    event: () => {}, isHalted: () => false, isPending: () => false, onReleaseResult: () => {},
    runtime: () => runtime,
  } as TeamSearchServiceAdapter);
  const runtime = new class extends TeamSearchRuntime {
    override onMemberCaptured(...args: Parameters<TeamSearchRuntime["onMemberCaptured"]>) {
      super.onMemberCaptured(...args);
      events.emit("capture", args[2]);
    }
    override onGateCompleted(...args: Parameters<TeamSearchRuntime["onGateCompleted"]>) {
      if (!args[2].memberId) super.onGateCompleted(...args);
      events.emit("gate", args[2].outcome);
    }
  }(host);
  t.after(() => { host.close?.(); f.close(); });

  async function capture(m: TeamMember) {
    const result = receive("capture");
    runtime.onMemberResult(f, m);
    const [receipt] = await result;
    assert.equal(receipt.scope, "ok");
    assert.equal(receipt.empty, false);
    assert.equal(receipt.tree, git(m.cwd, "rev-parse", receipt.commit + "^{tree}"));
    return receipt.commit as string;
  }
  async function gate(commit: string, m?: TeamMember, command: TeamCommand = check, state: SearchState = search()) {
    const result = receive("gate");
    host.runCheckCommand(f, state, command, commit, m?.memberId);
    return (await result)[0];
  }
  const copies = () => readdirSync(join(root, "verification"));
  const executions = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  if (mode === "live") assert.equal(await gate(baseCommit), "fail");
  return { f, run, host, runtime, check, root, workspace, baseCommit, search, good, bad, capture, gate, copies, executions };
}

test("the host checks captured member commits before integration and removes settled verification copies", async t => {
  const { workspace, baseCommit, good, bad, gate, capture, executions, copies } = await fixture(t);
  const before = integrationState(workspace);
  const valid = await capture(good), invalid = await capture(bad);
  for (const commit of [valid, invalid]) {
    assert.notEqual(spawnSync("git", ["cat-file", "-e", commit], { cwd: workspace }).status, 0);
  }
  const outcomes = [await gate(valid, good), await gate(invalid, bad)];
  assert.deepEqual(integrationState(workspace), before);
  assert.deepEqual({ outcomes, executed: executions(), remaining: copies().length },
    { outcomes: ["pass", "fail"], executed: [baseCommit, valid, invalid], remaining: 0 });
});

function advanceIntegration(workspace: string) {
  writeFileSync(join(workspace, "other"), "another task");
  git(workspace, "add", "other");
  git(workspace, "commit", "-qm", "Integrate another task");
  return git(workspace, "rev-parse", "HEAD");
}

function moveResult(member: TeamMember) {
  git(member.cwd, "update-ref", "refs/heads/infinite-result", member.baseCommit);
  git(member.cwd, "reflog", "expire", "--expire=now", "--all");
  git(member.cwd, "prune", "--expire=now");
}

test("a later integration and a moved result ref cannot replace the original candidate", async t => {
  const { workspace, run, baseCommit, good, capture, gate, copies, executions } = await fixture(t);
  const commit = await capture(good);
  run.headCommit = advanceIntegration(workspace);
  moveResult(good);
  const before = integrationState(workspace);
  assert.equal(await gate(commit, good), "pass");
  assert.deepEqual(executions(), [baseCommit, commit]);
  assert.deepEqual(integrationState(workspace), before);
  assert.deepEqual(copies(), []);
});

test("measurement checks the original member tree even when integration cherry-picked onto a new parent", async t => {
  const { workspace, run, runtime, good, baseCommit, search, gate, executions, copies } = await fixture(t, "measure");
  run.headCommit = advanceIntegration(workspace);
  let integration: Promise<void> | undefined;
  const consumer = new TeamConsumer({
    searchRuntime: runtime, prefixFor: () => undefined,
    operation: (_stored, _kind, perform, complete) => { integration = perform(new AbortController().signal).then(complete); },
    emitWith: () => {}, captureIntegrated: () => {}, event: () => {},
    retentionNow: () => run.updatedAt, retentionState: stored => teamRetentionState(stored, () => run.updatedAt),
  } as ConsumerHost);
  consumer.consume({ run, prepared: true, fingerprint: "fixture", receipts: {} }, good);
  await integration;
  const commit = run.tasks[0]!.commit;
  assert.ok(commit);
  assert.equal(search().contestants[0]!.tree, git(good.cwd, "rev-parse", commit + "^{tree}"));
  assert.notEqual(search().contestants[0]!.tree, git(workspace, "rev-parse", "HEAD^{tree}"));
  moveResult(good);
  const before = integrationState(workspace);
  assert.equal(await gate(baseCommit), "fail");
  assert.equal(await gate(search().contestants[0]!.commit!, good), "pass");
  assert.deepEqual(executions(), [baseCommit, commit]);
  assert.deepEqual(integrationState(workspace), before);
  assert.deepEqual(copies(), []);
});

for (const fault of ["missing object", "wrong tree", "extra parent", "wrong member", "stale revision", "wrong workspace"]) {
  test(`the host abandons a candidate with ${fault} before setup and records no check failure`, async t => {
    const { f, workspace, root, baseCommit, good, bad, search, capture, gate, copies, executions, check } = await fixture(t);
    const captured = await capture(good);
    if (fault === "wrong member") await capture(bad);
    const contestant = search().contestants[0]!;
    const marker = join(root, "setup");
    f.config.projects[0]!.team = { checks: [check], setup: { command: process.execPath,
      args: ["-e", 'require("node:fs").writeFileSync(process.argv[1], "started")', marker] } };
    if (fault === "missing object") {
      git(workspace, "fetch", "-q", "--no-tags", "--", good.cwd, captured + ":refs/heads/cached");
      unlinkSync(join(good.cwd, ".git", "objects", captured.slice(0, 2), captured.slice(2)));
    }
    if (fault === "wrong tree") contestant.tree = git(workspace, "rev-parse", "HEAD^{tree}");
    if (fault === "extra parent") {
      contestant.commit = git(good.cwd, "commit-tree", contestant.tree!, "-p", baseCommit, "-p", captured, "-m", "Merge");
      git(good.cwd, "update-ref", "refs/heads/merge", contestant.commit);
    }
    if (fault === "stale revision") good.revision++;
    if (fault === "wrong workspace") good.cwd = workspace;
    const before = integrationState(workspace);
    assert.equal(await gate(contestant.commit!, fault === "wrong member" ? bad : good), "abandoned");
    assert.equal(search().contestants[0]!.gate, undefined);
    assert.equal(search().widened, undefined);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(executions(), [baseCommit]);
    assert.deepEqual(integrationState(workspace), before);
    assert.deepEqual(copies(), []);
  });
}

test("the host removes a partial clone and a checkout whose setup failed", async t => {
  const { f, workspace, root, baseCommit, good, capture, search, gate, check, copies, executions } = await fixture(t);
  const commit = await capture(good);
  const marker = join(root, "setup");
  f.config.projects[0]!.team = { checks: [check], setup: { command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync(process.argv[1], require("node:child_process").execSync("git rev-parse HEAD")); process.exit(7)', marker] } };
  assert.equal(await gate(commit, good), "setup-failed");
  assert.equal(readFileSync(marker, "utf8").trim(), commit);
  assert.deepEqual(copies(), []);
  const detached = git(workspace, "commit-tree", "HEAD^{tree}", "-m", "Unreferenced");
  search().baseCommit = detached;
  assert.equal(await gate(detached), "setup-failed");
  assert.deepEqual(copies(), []);
  assert.deepEqual(executions(), [baseCommit]);
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail("The gate did not reach its expected state.");
}

test("stopping a gate removes its checkout after exit and lets a sibling gate finish", async t => {
  const { f, run, host, root, baseCommit, search, good, capture, gate, copies } = await fixture(t);
  const commit = await capture(good);
  const sibling = { ...search(), id: randomUUID(), state: "admitting" as const, base: undefined };
  run.searches!.push(sibling);
  const marker = join(root, "running");
  const hold = { command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => process.exit(1), 15000)', marker] };
  host.runCheckCommand(f, search(), hold, commit, good.memberId);
  await waitFor(() => existsSync(marker));
  const pid = Number(readFileSync(marker, "utf8"));
  const other = gate(baseCommit, undefined, { command: process.execPath, args: ["-e", "process.exit(0)"] }, sibling);
  host.stopOperations(f, search());
  assert.equal(await other, "pass");
  await waitFor(() => copies().length === 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("an interrupted setup exits before cleanup and never starts the check", async t => {
  const { f, root, good, baseCommit, capture, gate, check, copies, executions } = await fixture(t);
  const commit = await capture(good);
  const marker = join(root, "setup");
  f.config.teams!.checkMinutes = 1 / 60;
  f.config.projects[0]!.team = { checks: [check], setup: { command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 15000)', marker] } };
  assert.equal(await gate(commit, good), "timeout");
  const pid = Number(readFileSync(marker, "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.deepEqual(executions(), [baseCommit]);
  assert.deepEqual(copies(), []);
});

test("a command that leaves a process using its checkout cannot pass or lose that directory", async t => {
  const { root, good, capture, gate, copies } = await fixture(t);
  const commit = await capture(good);
  const release = join(root, "release"), done = join(root, "done");
  const child = `
    const fs = require("node:fs");
    setInterval(() => { if (fs.existsSync(process.argv[1])) { fs.writeFileSync(process.argv[2], process.cwd()); process.exit(); } }, 20);
    setTimeout(() => process.exit(), 15000);
  `;
  const command = { command: process.execPath, args: ["-e",
    'require("node:child_process").spawn(process.execPath, ["-e", ...process.argv.slice(1)], { stdio: "ignore" }).unref()', child, release, done] };
  try {
    await assert.rejects(gate(commit, good, command), CommandStopUnconfirmed);
    assert.equal(copies().length, 1);
  } finally {
    writeFileSync(release, "");
    await waitFor(() => existsSync(done));
  }
  assert.equal(readFileSync(done, "utf8"), join(root, "verification", copies()[0]!));
});
