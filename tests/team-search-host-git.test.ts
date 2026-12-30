import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { configurationModule } from "../packages/host/src/configuration-store.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import { outcomeModule } from "../packages/host/src/outcome-store.js";
import { RepositoryGraphs } from "../packages/host/src/repository-graphs.js";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { decisionKey, registerRouting, settleStart } from "../packages/host/src/routing-store.js";
import type { SearchState } from "../packages/host/src/search-engine.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { TeamConsumer } from "../packages/host/src/team-consumer.js";
import { teamRetentionState } from "../packages/host/src/team-retention.js";
import { searchBackendKey } from "../packages/host/src/team-search-backend.js";
import { createTeamSearchHost } from "../packages/host/src/team-search-host.js";
import { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import { assertTeamPath, CommandStopUnconfirmed, prepareMemberWorkspace, removeVerificationWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { searchSprites } from "./fixtures/search-sprites.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { limitLineup } from "./team-fixture.js";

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
    manager: f.manager,
    currentDate: () => new Date(), limited: () => new Set(), startCandidateIds: () => [],
    stopped: unexpected, prepareChallengers: unexpected,
    operation: (_holder, _kind, perform, complete, _member, _workspace, intent) => {
      assert.equal(operation.pending, false);
      operation.pending = true;
      if (!intent) integrations.push(integrationState(workspace));
      void perform(new AbortController().signal).then(value => {
        operation.pending = false;
        complete(value);
      }).catch(error => events.emit("error", error));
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

test("a Sprite gate cannot fall back to the host when the backend is unavailable", async t => {
  const { f, run, gate, baseCommit, executions, search } = await fixture(t, "live", false, false);
  f.config.sprites = spritesConfigSchema.parse({ tokenPath: join(f.config.stateDir, "token"), members: { projects: [run.projectId] },
    golden: { claudeVersion: "1.0.0" }, pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 } });
  assert.equal(await gate(baseCommit), "abandoned");
  assert.deepEqual(executions(), []);
  assert.equal(search().base, undefined);
});

test("a live capture waits behind an ordinary operation and seals the original member before Git runs", async t => {
  const { f, run, runtime, good, search } = await fixture(t);
  search().contestants.pop();
  f.config.projects[0]!.team!.search = { mode: "live" };
  f.writeTeam();
  const teams = f.openTeam(), stored = teams["record"](run.id);
  teams.searchRuntime.goals = runtime.goals;
  const member = stored.run.members[0]!;
  let release!: () => void;
  teams["operation"](stored, "member", () => new Promise<void>(resolve => { release = resolve; }), () => {});
  const first = stored.pending!.id;
  teams.searchRuntime.onMemberResult(stored, member);
  await delay(200);
  assert.equal(stored.pending?.id, first);
  assert.equal(stored.run.searches![0]!.contestants[0]!.captured, undefined);
  assert.equal(git(good.cwd, "rev-parse", "HEAD"), run.baseCommit);
  assert.ok(git(good.cwd, "status", "--porcelain"));
  release();
  await waitFor(() => stored.pending?.id !== first && Boolean(stored.pending));
  const capture = f.readRecord<Stored>("team", run.id).pending;
  assert.equal(capture?.kind, "result");
  assert.equal(capture?.search?.effect, "capture");
  assert.equal(capture?.source?.memberId, good.memberId);
  await waitFor(() => !stored.pending && stored.run.searches![0]!.state === "resolved");
  assert.equal(stored.run.searches![0]!.winner, good.memberId);
});

test("a measure gate survives restart as one owner-reconcilable intent before final checks", t => restartGate(t, "local"));
test("a restored search with an unconfirmed Sprite deletion retains its checkout until the ledger confirms retirement", t => restartGate(t, "sprite"));

async function restartGate(t: TestContext, backend: "local" | "sprite") {
  const { f, run, root, runtime, search, baseCommit, copies } = await fixture(t, "measure", false, false, dir => ({
    command: process.execPath, args: ["-e", `
      const fs = require("node:fs");
      fs.appendFileSync(process.argv[1], process.cwd() + "\\n");
      setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(0); }, 20);
      setTimeout(() => process.exit(1), 15000);
    `, join(dir, "started"), join(dir, "release")],
  }));
  f.config.projects[0]!.team!.search = { mode: "measure" };
  run.members.pop();
  search().contestants.pop();
  search().holdUntil = new Date(Date.now() + 60_000).toISOString();
  Object.assign(run.tasks[0]!, { status: "integrated", commit: baseCommit });
  Object.assign(search().contestants[0]!, { captured: 1, commit: baseCommit, tree: git(run.workspace, "rev-parse", "HEAD^{tree}") });
  f.writeTeam();
  const service = f.openTeam(), stored = service["record"](run.id);
  service.searchRuntime.goals = runtime.goals;
  const marker = join(root, "started");
  let held = true;
  Object.assign(f.manager.hostLoad, { held: () => held ? "Under load" : undefined });
  service.searchRuntime.onTick(stored);
  await delay(200);
  assert.equal(stored.pending, undefined);
  assert.equal(existsSync(marker), false);
  held = false;
  await waitFor(() => existsSync(marker));
  const interrupted = f.readRecord<Stored>("team", run.id);
  writeFileSync(join(root, "release"), "");
  await waitFor(() => !stored.pending && stored.run.searches![0]!.state === "abandoned");
  await service.close();
  const pending = interrupted.pending;
  assert.equal(pending?.kind, "gate");
  const gate = pending.search;
  assert.equal(gate?.effect, "gate");
  assert.equal(gate.commit, baseCommit);
  assert.equal(gate.id, search().id);
  assert.ok(gate.verificationId);
  const copy = join(root, "verification", gate.verificationId);
  assert.equal(readFileSync(marker, "utf8").trim(), copy);
  assert.deepEqual(copies(), []);
  mkdirSync(copy);
  const sibling = randomUUID();
  mkdirSync(join(root, "verification", sibling));
  const body = { requestId: randomUUID(), revision: run.revision, pendingId: pending.id, headCommit: baseCommit,
    attestation: { boundary: "check-only" as const, processesStopped: true as const, text: "The interrupted command exited." } };
  const seed = 51721;
  t.diagnostic(`gate restart seed=${seed}`);
  let state = seed;
  const faults = [{ id: randomUUID() }, { taskId: "other" }, { baseCommit: "1".repeat(40) }, { memberId: randomUUID() },
    { commit: "2".repeat(40) }, { command: "stale" }, { verificationId: sibling }, { mode: "live" }];
  const invariant = (snapshot: Stored, retained: string[]) => {
    assert.equal(snapshot.pending?.id, pending.id, "operation retained");
    assert.equal(snapshot.run.status, "blocked", "no automatic restart");
    assert.deepEqual(retained.sort(), [sibling, gate.verificationId].sort(), "only the owner can release a checkout");
  };
  while (faults.length) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const corrupt = structuredClone(interrupted);
    Object.assign(corrupt.pending!.search!, faults.splice(state % faults.length, 1)[0]);
    f.writeRecord("team", run.id, corrupt);
    const host = f.openTeam(), record = host["record"](run.id);
    const observe = () => invariant(f.readRecord<Stored>("team", run.id), copies());
    observe();
    await host["step"](record);
    observe();
    await assert.rejects(host.reconcileVerification(run.id, body), { code: "verification-reconciliation-unavailable" });
    observe();
    await host.close();
  }
  const blocked = f.readRecord<Stored>("team", run.id);
  assert.throws(() => invariant({ ...blocked, pending: undefined }, copies()), /operation retained/);
  assert.throws(() => invariant({ ...blocked, run: { ...blocked.run, status: "verifying" } }, copies()), /no automatic restart/);
  assert.throws(() => invariant(blocked, [sibling]), /only the owner can release a checkout/);
  const remote = backend === "sprite" ? await searchSprites(t, f) : undefined;
  if (remote) {
    const key = searchBackendKey(f.config, remote.sprites, interrupted.run);
    assert.match(key!, /^[a-f0-9]{64}$/);
    gate.spriteBackend = interrupted.run.searches![0]!.spriteBackend = key;
    pending.failure = { code: "search-fork-retirement", reason: "Deletion unresolved", at: new Date().toISOString() };
  }
  f.writeRecord("team", run.id, interrupted);
  const restarted = f.openTeam(remote && { sprites: remote.sprites }), restored = restarted["record"](run.id);
  await restarted["step"](restored);
  assert.equal(restored.run.status, "blocked");
  assert.equal(restored.pending?.id, pending.id);
  await assert.rejects(restarted.reconcileVerification(run.id, { ...body, pendingId: randomUUID() }), { code: "verification-reconciliation-operation-changed" });
  await assert.rejects(restarted.reconcileVerification(run.id, { ...body, revision: run.revision + 1 }), { code: "stale-team-revision" });
  const conflict = randomUUID();
  restored.receipts[conflict] = "a".repeat(64);
  await assert.rejects(restarted.reconcileVerification(run.id, { ...body, requestId: conflict }), { code: "request-conflict" });
  invariant(restored, copies());
  if (remote) {
    const ledger = remote.sprites.ledger;
    const denied = async () => {
      await assert.rejects(restarted.reconcileVerification(run.id, body), { code: "verification-reconciliation-unavailable", message: /check Sprite/ });
      invariant(restored, copies());
    };
    await denied();
    const { name } = ledger.begin({ kind: "check", runId: run.id, checkId: pending.id });
    ledger.retire(name, new Date().toISOString());
    await denied();
    ledger.markDeleted(name);
  }
  const checks = f.config.projects[0]!.team!.checks;
  f.config.projects[0]!.team!.checks = [];
  await assert.rejects(restarted.reconcileVerification(run.id, body), { code: "verification-policy-changed" });
  assert.ok(existsSync(copy));
  f.config.projects[0]!.team!.checks = checks;
  await restarted.reconcileVerification(run.id, body);
  assert.equal(restored.pending, undefined);
  assert.equal(restored.run.status, "verifying");
  assert.equal(restored.run.searches![0]!.state, "abandoned");
  assert.deepEqual(restored.run.checks, []);
  assert.deepEqual(copies(), [sibling]);
  assert.equal(readFileSync(marker, "utf8").trim(), copy);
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

test("a challenger that edits a frozen path is refused by name and never becomes a candidate", async t => {
  const { f, run, workspace, search, bad, runtime, receive, integrations, notices } = await fixture(t, "live", true);
  search().state = "wide";
  f.config.projects[0]!.team!.frozen = ["value"];
  const before = integrationState(workspace), result = receive("capture");
  runtime.onMemberResult(f, bad);
  const [receipt] = await result;
  assert.deepEqual({ scope: receipt.scope, commit: receipt.commit }, { scope: "violation", commit: "" });
  assert.equal(search().contestants[1]!.gate?.result, "fail-scope");
  assert.match(notices.at(-1)!, /"value"/);
  assert.equal(integrations.length, 0);
  assert.deepEqual(integrationState(workspace), before);
  assert.equal(run.headCommit, before.head);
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
  assert.equal(search().holdUntil, undefined);
  assert.equal(runtime.beforeFinalChecks(f), true);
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

test("a gate finishes while a hidden process that another parent started during it still runs", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async t => {
  const { root, good, capture, gate, copies } = await fixture(t, "live", false, true, dir => ({
    command: process.execPath, args: ["-e", `
      const fs = require("node:fs"), [go, hidden] = process.argv.slice(1);
      if (fs.readFileSync("value", "utf8") === "base") process.exit(1);
      fs.writeFileSync(go, "");
      const until = Date.now() + 20000;
      const look = () => fs.existsSync(hidden) ? process.exit(0) : Date.now() > until ? process.exit(1) : setTimeout(look, 10);
      look();
    `, join(dir, "go"), join(dir, "hidden")],
  }));
  const commit = await capture(good), hidden = join(root, "hidden");
  const login = spawn("python3", ["-c", `
import ctypes, os, sys, time
while not os.path.exists(sys.argv[1]): time.sleep(0.01)
if os.fork() == 0:
    assert ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) == 0
    with open(sys.argv[2] + ".new", "w") as file: file.write(str(os.getpid()))
    os.rename(sys.argv[2] + ".new", sys.argv[2])
for _ in range(3000):
    if not os.path.exists(sys.argv[1]): break
    time.sleep(0.02)
`, join(root, "go"), hidden], { stdio: "ignore" });
  try {
    await once(login, "spawn");
    assert.equal(await gate(commit, good), "pass");
    assert.throws(() => readlinkSync(`/proc/${readFileSync(hidden, "utf8")}/cwd`), { code: "EACCES" });
    assert.deepEqual(copies(), []);
  } finally {
    login.kill("SIGKILL");
  }
});

async function challengerFixture(t: TestContext, fault?: "failure" | "edit" | "wait" | "prefix" | "prefix-wait") {
  const f = schedulerFixture(), { config } = f;
  const cwd = f.run.workspace, root = dirname(cwd), marker = join(root, "challenger-setup"), release = join(root, "release");
  const check = { command: process.execPath, args: ["gate.js"] };
  writeFileSync(join(cwd, "gate.js"), "process.exit(1)");
  writeFileSync(join(cwd, "value"), "base");
  writeFileSync(join(cwd, ".gitignore"), ".installed\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "Configure a setup-dependent project");
  const base = f.run.baseCommit = f.run.headCommit = git(cwd, "rev-parse", "HEAD");
  f.run.members = [];
  f.run.tasks = [{ id: "edit", revision: 1, title: "Edit", instructions: "Edit value", paths: ["value"], dependsOn: [], status: "pending" }];
  f.run.status = "implementing";
  f.run.parallelism = f.run.parallelismCeiling = 2;
  f.run.lineup = structuredClone(limitLineup);
  f.run.lineup.implementers[1]!.model = "gpt-6-luna";
  config.agents = { codex: { command: "codex", args: [] }, claude: { command: "claude", args: [] } };
  f.run.routing = pinRouting({ mode: "auto", maxExploreShare: 0 }, "autonomous", f.run.lineup, f.run.createdAt);
  if (fault?.startsWith("prefix")) {
    config.teams!.commandPrefix = sameAccountPrefix(root);
    writeFileSync(join(root, "team-command"), '#!/bin/sh\nexport SETUP_PREFIX=1\nexec "$@"\n');
  }
  config.projects[0]!.team = { checks: [check], setup: { command: process.execPath, args: ["-e", `
    const fs = require("node:fs"), path = require("node:path");
    const [marker, release, fault] = process.argv.slice(1);
    if (fault.startsWith("prefix") && !process.env.SETUP_PREFIX) process.exit(2);
    fs.writeFileSync(".installed", fs.readFileSync("value"));
    if (path.basename(path.dirname(process.cwd())) === "members" && fs.existsSync(marker + ".enabled")) {
      fs.writeFileSync(marker, process.cwd());
      if (fault === "failure") process.exit(1);
      if (fault === "edit") fs.writeFileSync("value", "setup changed a tracked file");
      if (fault.endsWith("wait")) {
        setInterval(() => {
          if (!fs.existsSync(release)) return;
          fs.writeFileSync(marker + ".finished", "");
          process.exit();
        }, 20);
        setTimeout(() => process.exit(2), 15000);
      }
    }
  `, marker, release, fault ?? "ok"] } };
  f.writeTeam();
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: f.key });
  store.register(configurationModule());
  store.register(outcomeModule());
  const events = new EventOutbox(store);
  registerRouting(store, events);
  const graphs = new RepositoryGraphs({ command: process.execPath, args: ["-e", `
    const fs = require("node:fs"), path = require("node:path");
    const arg = key => process.argv[process.argv.indexOf(key) + 1];
    const root = arg("--repo"), cache = arg("--cache-dir"), requestedHead = arg("--ref");
    const head = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    fs.mkdirSync(cache, { recursive: true });
    const graphPath = path.join(cache, "graph.json");
    fs.writeFileSync(graphPath, JSON.stringify([head, fs.readFileSync(path.join(root, ".installed"), "utf8")]));
    console.log(JSON.stringify({ status: "ready", head, requestedHead, graphPath }));
  `, "--"], cacheDir: join(root, "graphs"), graphifyCommand: "graphify", timeoutMs: 10000, debounceMs: 0, intervalMs: 60000 },
  config.projects, config.teams!.workspaceDir);
  const options = { graphs, events };
  const teams = f.openTeam(options), runtime = teams.searchRuntime;
  t.after(async () => { writeFileSync(release, ""); await teams.close(); graphs.close(); store.close(); f.close(); });
  const router = new RoutingRecorder({ store, clock: () => 0 });
  teams.useRouter(router);
  teams.useEvidence(store);
  const projects = runtime.searchProjects!;
  for (let i = 0; i < 3; i++) {
    const task = structuredClone(f.run.tasks[0]!);
    const run = { ...f.run, id: randomUUID(), tasks: [task] };
    const profile = router.applyStart({ run, task, publishHeads: false, entryTools: false, objectiveDigest: false,
      codeMode: false, featureMap: undefined, limited: new Set() });
    assert.ok(profile && task.routing?.by === "router");
    store.write(tx => settleStart(tx, decisionKey(run.id, run.revision, tx.index("task", task.id), "start", 1), randomUUID(), profile.id));
  }
  assert.equal(projects.status(f.run.projectId).of, 3);
  const stored = teams["record"](f.run.id), { run } = stored, task = run.tasks[0]!;
  await teams["step"](stored);
  await waitFor(() => !stored.pending);
  const primary = run.members[0]!;
  assert.ok(primary, run.reason);
  assert.equal(task.memberId, primary.memberId);
  assert.equal(run.searches, undefined);
  assert.equal(readFileSync(join(primary.cwd, ".installed"), "utf8"), "base");
  assert.match(primary.prompt, /Repository graph checkpoint: available/);
  assert.equal(runtime.challengerProfiles(run, task).length, 2);

  run.headCommit = advanceIntegration(cwd);
  writeFileSync(marker + ".enabled", "");
  config.projects[0]!.team!.search = { mode: "live", start: "together", share: 0.25 };
  bindSearchGoal(run, runtime, check, { path: "gate.js", mode: "100644", blob: git(cwd, "rev-parse", "HEAD:gate.js") });
  const pins = await runtime.prepareSearchPins(stored, primary, task, config.teams!.commandPrefix, new AbortController().signal);
  const admit = () => runtime.admitTaskSearch(stored, primary, task, { pins });
  const start = () => {
    const result = admit();
    assert.ok(result?.admitted, JSON.stringify(result));
  };
  const search = () => run.searches![0]!;
  const settle = async () => {
    await waitFor(() => search().state !== "admitting" && !search().pending && !stored.pending);
    assert.equal(search().base?.result, "fail-check", run.reason);
    assert.equal(run.searches!.length, 1);
    assert.equal(run.stopReason, undefined);
    assert.equal(task.memberId, primary.memberId);
    assert.equal(task.status, "running");
    const { of, pending, live } = projects.status(run.projectId);
    assert.equal(of + pending, 4);
    assert.equal(live + pending, 1);
  };
  return { f, teams, runtime, stored, run, task, primary, base, start, admit, search, settle, marker, release };
}

test("a challenger uses the primary base, configured prefix, setup and exact graph before launch", async t => {
  const { f, teams, stored, run, primary, base, start, search, settle, marker } = await challengerFixture(t, "prefix");
  start();
  await settle();
  assert.equal(search().state, "wide");
  const challenger = run.members[1]!;
  assert.notEqual(challenger.cwd, primary.cwd);
  assert.equal(readFileSync(marker, "utf8"), challenger.cwd);
  assert.equal(git(challenger.cwd, "rev-parse", "HEAD"), base);
  assert.notEqual(run.headCommit, base);
  assert.equal(readFileSync(join(challenger.cwd, ".installed"), "utf8"), "base");
  assert.notEqual(challenger.modelProfile!.provider, primary.modelProfile!.provider);
  assert.equal(search().contestants[1]?.memberId, challenger.memberId);
  await teams["step"](stored);
  const launch = f.launches.find(item => item.requestId === challenger.sessionId);
  const graph = launch?.prompt.match(/Repository graph checkpoint: available at (.+) for exact checkout head ([a-f0-9]+)/);
  assert.equal(graph?.[2], base, run.reason);
  assert.deepEqual(JSON.parse(readFileSync(graph![1]!, "utf8")), [base, "base"]);
});

for (const fault of ["failure", "edit"] as const) {
  test(`a challenger setup ${fault} leaves the primary alone and the run usable`, async t => {
    const { run, start, settle, marker, search } = await challengerFixture(t, fault);
    start();
    await settle();
    assert.ok(existsSync(readFileSync(marker, "utf8")));
    assert.equal(search().state, "armed");
    assert.equal(run.status, "implementing");
    assert.equal(run.members.length, 1);
    assert.equal(git(run.workspace, "status", "--porcelain"), "");
  });
}

test("search expiry lets a prefixed setup finish and removes the draft before the primary launches", async t => {
  const { f, teams, runtime, stored, run, primary, start, settle, search, marker, release } = await challengerFixture(t, "prefix-wait");
  start();
  await waitFor(() => existsSync(marker));
  search().holdUntil = new Date(0).toISOString();
  runtime.onTick(stored);
  assert.equal(search().endReason, "hold");
  writeFileSync(release, "");
  await waitFor(() => !stored.pending || Boolean(stored.pending.failure));
  assert.equal(run.blockCode, undefined, run.reason);
  await settle();
  assert.ok(existsSync(marker + ".finished"));
  assert.equal(existsSync(readFileSync(marker, "utf8")), false);
  assert.deepEqual(run.members, [primary]);
  await teams["step"](stored);
  assert.deepEqual(f.launches.map(item => item.requestId), [primary.sessionId]);
});

test("a run abort still fences an interrupted prefixed challenger setup and retains its checkout", async t => {
  const { teams, stored, run, start, marker } = await challengerFixture(t, "prefix-wait");
  start();
  await waitFor(() => existsSync(marker));
  teams["commands"].get(run.id)!.abort();
  await waitFor(() => Boolean(stored.pending?.failure));
  assert.equal(stored.pending?.failure?.code, "command-stop-unconfirmed");
  assert.equal(run.status, "blocked");
  assert.equal(run.members.length, 1);
  assert.ok(existsSync(readFileSync(marker, "utf8")));
});

test("a capacity change retains an unused challenger checkout while a process occupies it", async t => {
  const { run, start, settle, marker, release } = await challengerFixture(t, "wait");
  start();
  await waitFor(() => existsSync(marker));
  const cwd = readFileSync(marker, "utf8");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { cwd, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    await once(child, "spawn");
    run.parallelism = 1;
    writeFileSync(release, "");
    await settle();
    assert.equal(run.members.length, 1);
    assert.ok(existsSync(cwd));
  } finally {
    child.kill();
    await exited;
  }
});

for (const change of ["revision", "cancel", "reserve", "worker", "session", "load", "profile", "ready task"] as const) {
  test(`challenger preparation rechecks ${change} before queuing a member`, async t => {
    const { f, run, start, search, settle, marker, release, runtime, stored, task } = await challengerFixture(t, "wait");
    start();
    await waitFor(() => existsSync(marker) || run.members.length > 1);
    assert.equal(stored.pending?.kind, "member");
    if (change === "revision") run.revision++;
    if (change === "cancel") runtime.onHalt(stored, "cancel");
    if (change === "reserve") run.goal!.maxMembers = run.members.length + 7;
    if (change === "worker") run.parallelism = 1;
    if (change === "session") f.config.maxSessions = 1;
    if (change === "load") Object.assign(f.manager.hostLoad, { held: () => "Under load" });
    if (change === "profile") run.lineup!.implementers = [run.members[0]!.modelProfile!];
    if (change === "ready task") run.tasks.push({ ...task, id: "ready", paths: ["other"], criterionRefs: undefined, status: "pending", memberId: undefined });
    writeFileSync(release, "");
    await settle();
    assert.equal(run.members.length, 1);
    assert.equal(search().widened, undefined);
    if (change !== "cancel") assert.equal(existsSync(readFileSync(marker, "utf8")), false);
    if (change === "cancel" || change === "revision") assert.equal(search().endReason, change);
  });
}

for (const reason of ["reserve", "sprite"] as const) {
  test(`a ${reason} restriction prevents challenger setup`, async t => {
    const { f, run, start, admit, settle, marker } = await challengerFixture(t);
    if (reason === "reserve") {
      run.goal!.maxMembers = run.members.length + 7;
      start();
      await settle();
    } else {
      f.config.sprites = spritesConfigSchema.parse({ tokenPath: join(f.config.stateDir, "token"), members: { projects: [run.projectId] },
        pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 } });
      assert.equal(admit(), undefined);
      assert.equal(run.searches, undefined);
    }
    assert.equal(existsSync(marker), false);
    assert.equal(run.members.length, 1);
  });
}
