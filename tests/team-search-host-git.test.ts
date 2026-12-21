import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { SearchState } from "../packages/host/src/search-engine.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { TeamConsumer } from "../packages/host/src/team-consumer.js";
import { teamRetentionState } from "../packages/host/src/team-retention.js";
import { createTeamSearchHost } from "../packages/host/src/team-search-host.js";
import { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import { assertTeamPath, CommandStopUnconfirmed, prepareMemberWorkspace, removeVerificationWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

function unexpected(): never {
  assert.fail("The search fixture reached a service outside its assignment.");
}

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

async function fixture(t: TestContext, mode: SearchState["mode"] = "live", integrate = false, arm = mode === "live", configured?: (root: string) => TeamCommand, nowMs = Date.now) {
  const f = schedulerFixture();
  const { run, config } = f;
  const { workspace } = run;
  const root = dirname(workspace);
  const log = join(root, "executions");
  const check = configured?.(root) ?? { command: process.execPath, args: ["-e", `
    const fs = require("node:fs");
    const git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
    fs.appendFileSync(process.argv[1], git("rev-parse", "HEAD") + "\\n");
    process.exit(!git("remote") && fs.readFileSync("value", "utf8") === "correct" ? 0 : 1);
  `, log] };
  config.projects[0]!.team = { checks: [check] };
  writeFileSync(join(workspace, "value"), "base");
  writeFileSync(join(workspace, "gate"), "pinned");
  git(workspace, "add", "value", "gate");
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
    decisionKey: task.id, baseCommit, criterionId: "c1", contestants: run.members.map(m => ({ memberId: m.memberId, profileId: "worker" })) }];
  const search = () => run.searches![0]!;
  const events = new EventEmitter();
  const receive = (name: string) => once(events, name, { signal: AbortSignal.timeout(30_000) });
  const integrations: ReturnType<typeof integrationState>[] = [];
  const operation = { pending: false, releases: 0 };
  const notices: string[] = [];
  const host = createTeamSearchHost({
    config, memberWork: new SpriteMemberWork(), closed: false, nowMs, prefixFor: () => config.teams?.commandPrefix,
    get manager(): never { return unexpected(); },
    currentDate: () => new Date(), limited: () => new Set(), startCandidateIds: () => [],
    stopped: unexpected, pauseRun: unexpected, newMember: unexpected,
    operation: (_holder, _kind, perform, complete) => {
      integrations.push(integrationState(workspace));
      void perform(new AbortController().signal).then(complete).catch(error => events.emit("error", error));
    },
    recordIntegrated: (_holder, member, _task, data) => events.emit("integrated", member.memberId, data),
    activeWorkerCount: () => 0, freeSessionSlots: () => 0, requiredChecks: () => config.projects[0]!.team?.checks,
    assertRunPath: (_holder, path) => { assertTeamPath(root, path); return config.teams!.workspaceDir; },
    enqueue: (_id, work) => Promise.resolve().then(work), block: (_holder, error) => events.emit("error", error),
    save: () => { if (search().endReason === "block") events.emit("gate", "abandoned"); },
    event: (_holder, text) => notices.push(text), isHalted: () => false, isPending: () => operation.pending, onReleaseResult: () => { operation.releases++; },
    runtime: (): TeamSearchRuntime => runtime,
  });
  const runtime = new class extends TeamSearchRuntime {
    override onMemberCaptured(...args: Parameters<TeamSearchRuntime["onMemberCaptured"]>) {
      super.onMemberCaptured(...args);
      events.emit("capture", args[2]);
    }
    override onGateCompleted(...args: Parameters<TeamSearchRuntime["onGateCompleted"]>) {
      if (integrate || !args[2].memberId) super.onGateCompleted(...args);
      events.emit("gate", args[2].outcome);
    }
  }(integrate ? host : { ...host, runCheckCommand: () => {} });
  const goal = bindSearchGoal(run, runtime, check, { path: "gate", mode: "100644", blob: git(workspace, "rev-parse", "HEAD:gate") });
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
  if (arm) assert.equal(await gate(baseCommit), "fail");
  return { f, run, host, runtime, goal, check, root, workspace, baseCommit, search, good, bad, capture, gate, copies, executions, receive, integrations, notices, operation };
}

for (const [fault, command, reason] of [
  ["missing command", { command: "infinite-missing-base-command", args: [] }, "base-setup"],
  ["signalled command", { command: process.execPath, args: ["-e", "process.kill(process.pid)"] }, "base-setup"],
  ["changed checkout", { command: process.execPath, args: ["-e", 'require("node:fs").writeFileSync("value", "edited")'] }, "base-setup"],
  ["timeout with edits", { command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync("value", "edited"); setTimeout(() => {}, 15000)'] }, "base-timeout"],
] satisfies [string, TeamCommand, string][]) {
  test(`a base gate cannot arm a live search after a ${fault}`, async t => {
    const { f, baseCommit, search, gate, copies } = await fixture(t, "live", false, false, () => command);
    f.config.teams!.checkMinutes = 2 / 60;
    await gate(baseCommit, undefined, command);
    assert.deepEqual([search().state, search().endReason, search().armedAt], ["abandoned", reason, undefined]);
    assert.deepEqual(copies(), []);
  });
}

for (const [kind, command, expected] of [
  ["missing command", { command: "infinite-missing-base-command", args: [] }, "setup-failed"],
  ["non-executable file", { command: "./gate", args: [] }, "setup-failed"],
  ["signalled command", { command: process.execPath, args: ["-e", "process.kill(process.pid)"] }, "setup-failed"],
  ["failed check", { command: process.execPath, args: ["-e", "process.exit(1)"] }, "fail"],
] satisfies [string, TeamCommand, string][]) {
  test(`a prefixed base gate distinguishes a ${kind}`, async t => {
    const { f, root, baseCommit, gate, copies, search } = await fixture(t, "live", false, false, () => command);
    f.config.teams!.commandPrefix = sameAccountPrefix(root);
    assert.equal(await gate(baseCommit), expected);
    assert.equal(search().state, expected === "fail" ? "armed" : "abandoned");
    assert.equal(search().endReason, expected === "fail" ? undefined : "base-setup");
    assert.deepEqual(copies(), []);
  });
}

test("resuming a search with a removed check returns its final disposition", async t => {
  const { f, search, runtime } = await fixture(t, "live", false, false);
  f.config.projects[0]!.team!.checks = [];
  const result = runtime.dispatchEvent(f, search().id, { kind: "resume" });
  assert.equal(result?.state, "abandoned");
  assert.equal(result, search());
});

test("steering stops earlier search work even after the revision advances", async t => {
  const { f, run, search, host, bad } = await fixture(t);
  const calls: string[] = [];
  const runtime = new TeamSearchRuntime({
    ...host, stopOperations: () => calls.push("stop"), stopMember: (_, m) => calls.push(m.memberId),
    cancelChallengerLaunch: (_, _s, launch) => calls.push("cancel " + launch),
    releaseChampion: unexpected, integrateWinner: unexpected, captureCandidate: unexpected, runCheckCommand: unexpected,
  });
  Object.assign(search(), { state: "wide", widened: true, pending: ["late"], launches: 1 });
  run.revision++;
  runtime.onHalt(f, "steer");
  assert.equal(search().endReason, "steer");
  assert.deepEqual(calls, ["stop", bad.memberId, "cancel 1"]);
  assert.deepEqual(runtime.widenedHistory(run.projectId), ["none"]);
  run.tasks = [];
  const late = { ...bad, memberId: randomUUID() };
  run.members.push(late);
  const receipt = { kind: "started" as const, launch: 1, challengers: [{ memberId: late.memberId, profileId: "late" }] };
  runtime.dispatchEvent(f, search().id, receipt);
  runtime.dispatchEvent(f, search().id, receipt);
  assert.deepEqual(calls, ["stop", bad.memberId, "cancel 1", late.memberId]);
  assert.equal(search().pending, undefined);
});

test("a gate receipt cannot integrate an old candidate into a replacement task with the same ID", async t => {
  const { f, run, search, host, good, capture } = await fixture(t);
  await capture(good);
  let stopped = 0;
  const runtime = new TeamSearchRuntime({
    ...host, stopOperations: () => { stopped++; }, stopMember: () => {},
    releaseChampion: unexpected, integrateWinner: unexpected,
  });
  run.revision++;
  run.tasks = [{ ...run.tasks[0]!, revision: run.revision }];
  runtime.onGateCompleted(f, search().id, { memberId: good.memberId, outcome: "pass", ms: 1 });
  assert.equal(search().state, "abandoned");
  assert.equal(search().endReason, "revision");
  assert.equal(stopped, 1);
});

for (const outcome of ["pass", "fail"] as const) for (const steer of [true, false]) {
  test(`a deferred search ${outcome} verdict ${steer ? "expires after steering" : "applies to the original task"}`, async t => {
    const { f, run, runtime, search, good, capture, workspace, integrations, receive, operation } = await fixture(t);
    search().contestants.pop();
    await capture(good);
    const before = integrationState(workspace);
    operation.pending = true;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    runtime.dispatchEvent(f, search().id, { kind: "gated", memberId: good.memberId, outcome, ms: 1 });
    assert.equal(search().state, outcome === "pass" ? "resolved" : "exhausted");
    assert.equal(integrations.length + operation.releases, 0);
    operation.pending = false;
    if (steer) {
      run.revision++;
      runtime.onHalt(f, "steer");
      run.tasks = [{ ...run.tasks[0]!, revision: run.revision }];
    }
    t.mock.timers.runAll();
    t.mock.timers.reset();
    await Promise.resolve();
    if (integrations.length) await receive("integrated");
    assert.equal(operation.releases, !steer && outcome === "fail" ? 1 : 0);
    assert.equal(integrations.length, !steer && outcome === "pass" ? 1 : 0);
    if (!steer && outcome === "pass") assert.equal(integrationState(workspace).value, "correct");
    else assert.deepEqual(integrationState(workspace), before);
  });
}

test("resume checks the required command before starting a capture or a queued gate", async t => {
  const { f, host, search, bad, capture } = await fixture(t);
  await capture(bad);
  search().contestants[0]!.resultAt = new Date().toISOString();
  f.config.projects[0]!.team!.checks = [];
  const calls: string[] = [];
  const runtime = new TeamSearchRuntime({
    ...host, captureCandidate: unexpected, startChallengers: unexpected, runCheckCommand: unexpected,
    stopOperations: () => calls.push("stop"), releaseChampion: () => calls.push("release"),
  });
  const result = runtime.dispatchEvent(f, search().id, { kind: "resume" });
  assert.equal(result?.state, "abandoned");
  assert.deepEqual(calls, ["stop", "release"]);
});

test("a shorter search limit stops a slow base command before it can arm challengers", async t => {
  const { f, baseCommit, search, gate, copies } = await fixture(t, "live", false, false, () => ({
    command: process.execPath, args: ["-e", "setTimeout(() => process.exit(1), 4000)"],
  }));
  f.config.projects[0]!.team!.search = { mode: "live", gateMinutes: 1 / 60 };
  f.config.teams!.checkMinutes = 1;
  assert.equal(await gate(baseCommit), "timeout");
  assert.equal(search().endReason, "base-timeout");
  assert.deepEqual(copies(), []);
});

test("a base gate skips setup and the command when checkout consumes the preparation window", async t => {
  let started = false;
  const start = Date.now();
  const clock = () => {
    if (started) return start + 20 * 60_000;
    started = true;
    return start;
  };
  const { f, root, baseCommit, gate, copies, search, executions } = await fixture(t, "live", false, false, undefined, clock);
  const marker = join(root, "prepared");
  f.config.projects[0]!.team!.setup = { command: process.execPath, args: ["-e",
    'require("node:fs").writeFileSync(process.argv[1], "ran")', marker] };
  assert.equal(await gate(baseCommit), "timeout");
  assert.equal(search().endReason, "base-timeout");
  assert.equal(existsSync(marker), false);
  assert.deepEqual(executions(), []);
  assert.deepEqual(copies(), []);
});

test("a failed challenger leaves integration untouched until the engine selects the passing result", async t => {
  const { workspace, search, good, bad, capture, copies, receive, integrations } = await fixture(t, "live", true);
  search().state = "wide";
  const before = integrationState(workspace);
  const failed = receive("gate");
  await capture(bad);
  assert.equal((await failed)[0], "fail");
  assert.equal(search().contestants[1]!.gate?.result, "fail-check");
  assert.equal(integrations.length, 0);
  assert.deepEqual(integrationState(workspace), before);
  const integrated = receive("integrated");
  const commit = await capture(good);
  const [winner, data] = await integrated;
  assert.equal(search().state, "resolved");
  assert.equal(search().winner, good.memberId);
  assert.equal(winner, good.memberId);
  assert.equal(data.commit, commit);
  assert.deepEqual(integrations, [before]);
  assert.equal(git(workspace, "rev-parse", "HEAD"), data.head);
  assert.equal(readFileSync(join(workspace, "value"), "utf8"), "correct");
  assert.deepEqual(copies(), []);
});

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
  const { workspace, run, baseCommit, good, capture, gate, copies, executions, goal, check } = await fixture(t);
  const commit = await capture(good);
  goal.objectiveRecord = applyOwnerOps(goal.objectiveRecord, { version: goal.objectiveRecord.version, ops: [{ op: "criterion.retire", id: "c1" }] },
    { configured: [check], requestId: randomUUID(), at: run.updatedAt });
  run.headCommit = advanceIntegration(workspace);
  moveResult(good);
  const before = integrationState(workspace);
  assert.equal(await gate(commit, good), "pass");
  assert.deepEqual(executions(), [baseCommit, commit]);
  assert.deepEqual(integrationState(workspace), before);
  assert.deepEqual(copies(), []);
});

test("measurement checks the original member tree even when integration cherry-picked onto a new parent", async t => {
  const { f, workspace, run, runtime, good, baseCommit, search, gate, executions, copies } = await fixture(t, "measure");
  run.headCommit = advanceIntegration(workspace);
  let integration: Promise<void> | undefined;
  const consumer = new TeamConsumer({
    config: f.config, closed: false, records: new Map(), router: undefined, options: undefined,
    replays: { consume: unexpected }, intentChecks: { consume: unexpected, hold: unexpected },
    verdicts: { consume: unexpected, holdNoChange: unexpected },
    diag: { warnUnexpected: unexpected, warnEnrichSkip: unexpected },
    save: unexpected, enqueue: unexpected, block: unexpected, assertBudget: unexpected, assertRunPath: unexpected,
    startInProject: unexpected, consumePermissionCoordinator: unexpected, applyProjectManagerCapacity: unexpected,
    emit: unexpected, routerInput: unexpected, newMember: unexpected, linkReplacement: unexpected, prepareMember: unexpected,
    assertDelivery: unexpected, queueDeliveryRetryAfterEvidence: unexpected, memberProfile: unexpected, captureApproved: unexpected,
    flushOutbox: unexpected, replaceCheck: unexpected, noteLeftover: unexpected,
    searchRuntime: runtime, prefixFor: () => undefined,
    operation: (_stored, _kind, perform, complete) => { integration = perform(new AbortController().signal).then(complete); },
    emitWith: () => {}, captureIntegrated: () => {}, event: () => {},
    retentionNow: () => run.updatedAt, retentionState: stored => teamRetentionState(stored, () => run.updatedAt),
  });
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

for (const fault of ["missing object", "wrong tree", "extra parent", "wrong member", "stale revision", "wrong workspace", "mode-only pin drift", "stale criterion version", "unavailable goal version", "unconfigured check", "substituted command"]) {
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
    if (fault === "mode-only pin drift") {
      git(good.cwd, "update-index", "--chmod=+x", "gate");
      contestant.tree = git(good.cwd, "write-tree");
      contestant.commit = git(good.cwd, "commit-tree", contestant.tree, "-p", baseCommit, "-m", "Change gate mode");
      git(good.cwd, "update-ref", `refs/infinite/results/${contestant.commit}`, contestant.commit);
      assert.equal(git(good.cwd, "rev-parse", contestant.commit + ":gate"), git(workspace, "rev-parse", baseCommit + ":gate"));
    }
    if (fault === "stale criterion version") f.run.tasks[0]!.criterionRefs!.objectiveVersion++;
    if (fault === "unavailable goal version") f.run.tasks[0]!.criterionRefs!.objectiveVersion = ++f.run.goal!.record!.version;
    if (fault === "unconfigured check") f.config.projects[0]!.team!.checks = [];
    if (fault === "stale revision") good.revision++;
    if (fault === "wrong workspace") good.cwd = workspace;
    const before = integrationState(workspace);
    const command = fault === "substituted command" ? { command: process.execPath, args: ["-e", "process.exit(0)"] } : check;
    assert.equal(await gate(contestant.commit!, fault === "wrong member" ? bad : good, command), "abandoned");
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
  for (let i = 0; i < 1_250; i++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail("The gate did not reach its expected state.");
}

function sameAccountPrefix(root: string): TeamCommand {
  const launcher = join(root, "team-command");
  const command = join(root, "sudo");
  const write = (file: string, script: string) => writeFileSync(file, "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
  write(command, '[ "$1" = "-n" ] && [ "$2" = "--" ] || exit 64\nshift 2\nexec "$@"');
  write(launcher, 'exec "$@"');
  const census = fileURLToPath(new URL("../packages/host/src/process-census.ts", import.meta.url));
  const args = [process.execPath, "--import", import.meta.resolve("tsx"), census];
  write(join(root, "process-census"), "exec " + args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" "));
  return { command, args: ["-n", "--", launcher] };
}

test("verification cleanup refuses a different configured root", async t => {
  const { root, workspace, copies } = await fixture(t);
  const target = join(root, "verification", randomUUID());
  mkdirSync(target);
  await assert.rejects(removeVerificationWorkspace(root, target, undefined, workspace), { code: "team-root-unsafe" });
  assert.equal(copies().length, 1);
});

for (const prefixed of [false, true]) {
  test(`stopping a gate removes its checkout after exit and lets a sibling gate finish (prefix ${prefixed})`, async t => {
    const { f, run, host, root, baseCommit, search, good, capture, gate, copies, check } = await fixture(t, "live", false, true, dir => ({
      command: process.execPath, args: ["-e", `
        const fs = require("node:fs");
        if (fs.readFileSync("value", "utf8") === "base") process.exit(fs.existsSync(process.argv[1]) ? 0 : 1);
        fs.writeFileSync(process.argv[1], String(process.pid));
        setTimeout(() => process.exit(1), 15000);
      `, join(dir, "running")],
    }));
    const commit = await capture(good);
    if (prefixed) f.config.teams!.commandPrefix = sameAccountPrefix(root);
    const sibling = { ...search(), id: randomUUID(), state: "admitting" as const, base: undefined };
    run.searches!.push(sibling);
    const marker = join(root, "running");
    host.runCheckCommand(f, search(), check, commit, good.memberId);
    await waitFor(() => existsSync(marker));
    const pid = Number(readFileSync(marker, "utf8"));
    const other = gate(baseCommit, undefined, check, sibling);
    host.stopOperations(f, search());
    assert.equal(await other, "pass");
    await waitFor(() => copies().length === 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });

  test(`an interrupted setup exits before cleanup and never starts the check (prefix ${prefixed})`, async t => {
    const { f, root, good, baseCommit, capture, gate, check, copies, executions } = await fixture(t);
    const commit = await capture(good);
    const marker = join(root, "setup");
    if (prefixed) f.config.teams!.commandPrefix = sameAccountPrefix(root);
    f.config.teams!.checkMinutes = 1 / 60;
    f.config.projects[0]!.team = { checks: [check], setup: { command: process.execPath, args: ["-e",
      'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 15000)', marker] } };
    assert.equal(await gate(commit, good), "timeout");
    const pid = Number(readFileSync(marker, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(executions(), [baseCommit]);
    assert.deepEqual(copies(), []);
  });
}

test("a command that leaves a process using its checkout cannot pass or lose that directory", async t => {
  const child = `
    const fs = require("node:fs");
    setInterval(() => { if (fs.existsSync(process.argv[1])) { fs.writeFileSync(process.argv[2], process.cwd()); process.exit(); } }, 20);
    setTimeout(() => process.exit(), 15000);
  `;
  const { root, good, capture, gate, copies, notices } = await fixture(t, "live", false, true, dir => ({
    command: process.execPath, args: ["-e", `
      if (require("node:fs").readFileSync("value", "utf8") === "base") process.exit(1);
      require("node:child_process").spawn(process.execPath, ["-e", ...process.argv.slice(1)], { stdio: "ignore" }).unref();
    `, child, join(dir, "release"), join(dir, "done")],
  }));
  const commit = await capture(good);
  const release = join(root, "release"), done = join(root, "done");
  try {
    await assert.rejects(gate(commit, good), CommandStopUnconfirmed);
    assert.equal(copies().length, 1);
    assert.ok(notices.some(text => text.includes(`verification/${copies()[0]} because process `) && !text.includes(root)));
  } finally {
    writeFileSync(release, "");
    await waitFor(() => existsSync(done));
  }
  assert.equal(readFileSync(done, "utf8"), join(root, "verification", copies()[0]!));
});
