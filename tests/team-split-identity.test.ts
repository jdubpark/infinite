import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hostUsesSplitIdentity, missingTeamExecutionIdentity, profileUsesSplitIdentity, readConfig } from "../packages/host/src/config.js";
import { MainCheckService } from "../packages/host/src/main-check.js";
import { emptyRecord, type MainCheckRecord } from "../packages/host/src/main-check-state.js";
import { Manager } from "../packages/host/src/manager.js";
import { bootId, hostProcesses } from "../packages/host/src/process-census.js";
import { RepoEnrollmentService } from "../packages/host/src/repo-enrollment.js";
import { missingRunExecutionIdentity } from "../packages/host/src/team-creator.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { HandoffPolicy } from "../packages/host/src/handoff-types.js";
import type { TeamProject, TeamReport } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { Config } from "../packages/host/src/types.js";
import { Clock, World, type WorldHooks } from "./fixtures/main-check-world.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { endSessionWorkers, waitFor } from "./helpers.js";
import { rand, type Counts } from "./outcome-sim-script.js";
import { fixture, limitLineup } from "./team-fixture.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
  cwd,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
}).trim();

const isIdentityError = (error: unknown) => error instanceof TeamError && error.code === "team-execution-identity-required" && error.status === 409;

function prefixCommand(receipts: string) {
  return { command: process.execPath, args: [resolve("tests/fixtures/team-agent.mjs"), "--command-prefix", receipts] };
}

test("split-identity detection covers explicit flags and privilege-switching launchers without false positives", () => {
  for (const command of ["sudo", "/usr/bin/sudo", "/usr/bin/SUDO", "doas", "/usr/local/bin/doas", "su", "/bin/su", "pkexec", "/usr/bin/pkexec", "run0", "/usr/bin/run0"]) {
    assert.equal(profileUsesSplitIdentity({ command, args: [] }), true, command);
    assert.equal(profileUsesSplitIdentity({ command, args: [], splitIdentity: false }), true, `${command} ignores splitIdentity:false`);
  }
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["FOO=1", "/usr/local/bin/doas", "-u", "agent", "codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["--", "sudo", "-n", "-u", "agent", "--", "claude"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["--", "FOO=1", "/usr/bin/sudo", "-u", "agent", "codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "FOO=1", "/usr/local/bin/doas", "-u", "agent", "codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "'/usr/bin/sudo' -u agent codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", 'FOO="a b" pkexec --user agent codex'] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-iS", "sudo -u agent codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "'unterminated"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "$WRAPPER -u agent codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "FOO=1\u00a0sudo -u agent codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-S", "-u HOME pkexec --user agent codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-u", "sudo", "node", "agent.mjs"] }), false);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["-uFOO", "-C/tmp", "NODE_ENV=test", "codex"] }), false);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/bin/env", args: ["NODE_ENV=test", "codex"] }), false);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/local/bin/codex", args: [], appServerCommand: "/usr/local/bin/doas", appServerArgs: ["-u", "agent", "codex"] }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/local/libexec/infinite/run-agent", args: ["codex"], splitIdentity: true }), true);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/local/libexec/infinite/run-agent", args: ["codex"] }), false);
  assert.equal(profileUsesSplitIdentity({ command: "/usr/local/bin/subagent", args: [] }), false);
  assert.equal(profileUsesSplitIdentity(undefined), false);

  const customConfig: Pick<Config, "agents" | "teams"> = {
    agents: {
      claude: { command: "/usr/local/libexec/infinite/run-agent", args: ["claude"], splitIdentity: true },
      codex: { command: "codex", args: [] },
    },
    teams: { workspaceDir: "/srv/infinite/teams" },
  };
  assert.equal(hostUsesSplitIdentity(customConfig), true);
  assert.equal(hostUsesSplitIdentity(customConfig, ["claude"]), true);
  assert.equal(hostUsesSplitIdentity(customConfig, ["codex"]), false);
  assert.equal(missingTeamExecutionIdentity(customConfig, ["claude"]), true);
  assert.equal(missingTeamExecutionIdentity(customConfig, ["codex"]), false);
  assert.equal(missingTeamExecutionIdentity(customConfig, ["claude"], { command: "/usr/local/libexec/infinite/team-command", args: [] }), false);

  const teamWideConfig: Pick<Config, "agents" | "teams"> = {
    agents: { codex: { command: "codex", args: [] } },
    teams: { workspaceDir: "/srv/infinite/teams", splitIdentity: true },
  };
  assert.equal(hostUsesSplitIdentity(teamWideConfig, ["codex"]), true);
  assert.equal(missingTeamExecutionIdentity(teamWideConfig, ["codex"]), true);
  assert.equal(missingTeamExecutionIdentity({ ...teamWideConfig, teams: { ...teamWideConfig.teams!, commandPrefix: { command: "/usr/local/libexec/infinite/team-command", args: [] } } }, ["codex"]), false);

  const root = mkdtempSync(join(tmpdir(), "infinite-split-config-"));
  try {
    const stateDir = join(root, "state"), runDir = join(root, "run"), projectDir = join(root, "project"), teamsDir = join(root, "teams");
    mkdirSync(stateDir); mkdirSync(runDir); mkdirSync(projectDir); mkdirSync(teamsDir);
    const keyFile = join(root, "key");
    writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
    const configFile = join(root, "config.json");
    writeFileSync(configFile, JSON.stringify({
      port: 0,
      origin: "http://127.0.0.1",
      stateDir,
      runDir,
      keyFile,
      environment: "local",
      tokens: [{ id: "owner", label: "Owner", role: "owner", hash: "a".repeat(64) }],
      projects: [{ id: "sample", name: "Sample", path: projectDir }],
      agents: { codex: { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true } },
      teams: { workspaceDir: teamsDir, splitIdentity: true },
    }));
    const loaded = readConfig(configFile).config;
    assert.equal(loaded.agents.codex?.splitIdentity, true);
    assert.equal(loaded.teams?.splitIdentity, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("team start and handoff refuse non-sudo split-identity launchers without teams.commandPrefix and succeed with it", async () => {
  const f = await fixture("none", undefined, {}, { noServer: true });
  try {
    const binDir = join(f.host.root, "launchers");
    mkdirSync(binDir, { mode: 0o755 });
    const customLauncher = join(binDir, "custom-agent-wrapper");
    const doasLauncher = join(binDir, "doas");
    const script = `#!/bin/sh\nexec '${process.execPath}' '${resolve("tests/fixtures/team-agent.mjs")}' --scenario success "$@"\n`;
    writeFileSync(customLauncher, script, { mode: 0o755 });
    writeFileSync(doasLauncher, script, { mode: 0o755 });
    chmodSync(customLauncher, 0o755);
    chmodSync(doasLauncher, 0o755);

    const baseProject = f.host.config.projects[0]!;
    const workspaceDir = f.host.config.teams!.workspaceDir;
    const withoutPrefix = { workspaceDir, publishHeads: false };
    const teams = await f.openTeamService({ start: false });

    f.host.config.teams = withoutPrefix;
    f.host.config.agents.codex = { command: customLauncher, args: [], splitIdentity: true };
    await assert.rejects(
      () => teams.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Custom split start", objective: "Verify refusal", parallelism: 1 }),
      isIdentityError,
    );
    assert.equal(existsSync(workspaceDir) ? readdirSync(workspaceDir).length : 0, 0);

    f.host.config.agents.codex = { command: doasLauncher, args: [] };
    await assert.rejects(
      () => teams.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Doas split start", objective: "Verify refusal", parallelism: 1 }),
      isIdentityError,
    );

    const handoffPolicy: HandoffPolicy = {
      sourceSessionId: randomUUID(),
      projectId: baseProject.id,
      path: realpathSync(baseProject.path),
      userRequest: "Handoff work",
      lineup: structuredClone(limitLineup),
      project: structuredClone(baseProject.team!),
      workspaceDir,
      maxMinutes: 60,
      maxMembers: 16,
      parallelism: 2,
    };
    f.host.config.agents.claude = { command: customLauncher, args: [], splitIdentity: true };
    f.host.config.agents.opencode = { command: customLauncher, args: [] };
    assert.throws(() => teams.assertHandoffPolicy(handoffPolicy), isIdentityError);
    await assert.rejects(
      async () => teams.createForHandoff(
        { requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Handoff refusal", objective: "Verify handoff refusal", parallelism: 1 },
        { sourceSessionId: handoffPolicy.sourceSessionId, checkpointHead: git(baseProject.path, "rev-parse", "HEAD"), deadlineAt: new Date(Date.now() + 60_000).toISOString(), maxMembers: 16, project: structuredClone(baseProject.team!) },
        handoffPolicy,
      ),
      isIdentityError,
    );

    f.host.config.agents.codex = { command: customLauncher, args: [] };
    f.host.config.teams = { workspaceDir, publishHeads: false, splitIdentity: true };
    await assert.rejects(
      () => teams.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Host flag split start", objective: "Verify refusal", parallelism: 1 }),
      isIdentityError,
    );

    const receipts = join(f.host.root, "split-prefix-receipts");
    mkdirSync(receipts, { mode: 0o700 });
    f.host.config.agents.codex = { command: customLauncher, args: [], splitIdentity: true };
    f.host.config.teams = { workspaceDir, publishHeads: false, commandPrefix: prefixCommand(receipts) };
    const started = await teams.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Custom split allowed", objective: "Run with prefix", parallelism: 1 });
    await waitFor(async () => teams.get(started.id), view => view.baseCommit.length > 0, 10_000);
    const commands = readFileSync(join(receipts, "commands.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(commands.some(entry => entry.command === "git"), "workspace preparation executed git through teams.commandPrefix");

    f.host.config.agents.codex = { command: doasLauncher, args: [] };
    const doasStarted = await teams.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "codex", title: "Doas split allowed", objective: "Run doas with prefix", parallelism: 1 });
    await waitFor(async () => teams.get(doasStarted.id), view => view.baseCommit.length > 0, 10_000);

    const prefixedHandoff: HandoffPolicy = { ...handoffPolicy, commandPrefix: prefixCommand(receipts) };
    assert.doesNotThrow(() => teams.assertHandoffPolicy(prefixedHandoff));

    const judgeOnlyLineup = {
      coordinator: { id: "c", label: "C", provider: "codex" as const, model: "gpt-6-astra", effort: "high" as const, tier: "strong" as const },
      implementers: [{ id: "i", label: "I", provider: "codex" as const, model: "gpt-6-astra", effort: "medium" as const, tier: "light" as const }],
      integrator: { id: "g", label: "G", provider: "codex" as const, model: "gpt-6-astra", effort: "high" as const, tier: "strong" as const },
      reviewer: { id: "r", label: "R", provider: "codex" as const, model: "gpt-6-astra", effort: "high" as const, tier: "strong" as const },
      judge: { id: "j", label: "J", provider: "claude" as const, model: "claude-opus-5-5", effort: "high" as const, tier: "strong" as const },
    };
    f.host.config.teams = withoutPrefix;
    f.host.config.agents.codex = { command: customLauncher, args: [] };
    f.host.config.agents.claude = { command: doasLauncher, args: [] };
    assert.doesNotThrow(() => teams.assertHandoffPolicy({ ...handoffPolicy, lineup: judgeOnlyLineup }));
    assert.throws(() => teams.assertHandoffPolicy({ ...handoffPolicy, lineup: judgeOnlyLineup }, "claude"), isIdentityError);
    assert.equal(missingRunExecutionIdentity(f.host.config, { provider: "codex", lineup: judgeOnlyLineup, members: [] }), false);

    baseProject.team!.handoff = "auto";
    f.host.config.teams = { ...withoutPrefix, lineup: judgeOnlyLineup };
    const key = readFileSync(f.host.config.keyFile);
    const managerWithoutPrefix = new Manager(f.host.config, key);
    const blockedSource = await managerWithoutPrefix.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "claude", title: "Split source", prompt: "Inspect project" });
    assert.equal(blockedSource.handoff?.policy, undefined);
    assert.match(blockedSource.handoff?.reason ?? "", /command prefix/);

    f.host.config.teams = { ...withoutPrefix, lineup: judgeOnlyLineup, commandPrefix: prefixCommand(receipts) };
    const managerWithPrefix = new Manager(f.host.config, key);
    const allowedSource = await managerWithPrefix.create({ requestId: randomUUID(), projectId: baseProject.id, provider: "claude", title: "Split source prefixed", prompt: "Inspect project" });
    assert.ok(allowedSource.handoff?.policy, "handoff policy is issued once teams.commandPrefix is configured");
    await endSessionWorkers(f.host.config);
  } finally {
    await f.close();
  }
});

test("resumed, continued, steered, answered, and restarted runs refuse split-identity execution without teams.commandPrefix", async () => {
  const f = schedulerFixture();
  try {
    const receipts = join(f.config.stateDir, "..", "prefix-receipts");
    mkdirSync(receipts, { mode: 0o700 });
    f.config.agents.codex = { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true };
    f.run.provider = "codex";
    f.run.members[0]!.provider = "codex";
    f.run.members[0]!.status = "stopped";
    f.run.status = "paused";
    f.run.headCommit = f.run.baseCommit;
    f.writeTeam({ prepared: true });

    const withoutPrefix = f.openTeam();
    await assert.rejects(() => withoutPrefix.resume(f.run.id, { requestId: randomUUID(), revision: 1 }), isIdentityError);
    assert.equal(withoutPrefix.get(f.run.id).status, "paused");
    assert.equal(withoutPrefix.get(f.run.id).revision, 1);

    await assert.rejects(() => withoutPrefix.steer(f.run.id, { requestId: randomUUID(), revision: 1, text: "Update plan" }), isIdentityError);
    assert.equal(withoutPrefix.get(f.run.id).revision, 1);
    assert.equal(withoutPrefix.get(f.run.id).steering.length, 0);

    f.writeTeam({ prepared: true, ownerHalt: { haltId: "halt-1", reason: "Owner paused" } });
    const haltTeam = f.openTeam();
    const outcomes = await haltTeam.haltResume("halt-1", () => undefined, false);
    assert.equal(outcomes[0]?.result, "refused");
    assert.match(outcomes[0]?.reason ?? "", /command prefix/);
    assert.equal(haltTeam.get(f.run.id).status, "paused");

    const decisionId = randomUUID();
    f.run.status = "needs-input";
    f.run.members[0]!.status = "waiting";
    f.run.decisions = [{ id: decisionId, memberId: f.run.members[0]!.memberId, revision: 1, question: "Proceed?", options: ["yes", "no"], createdAt: new Date().toISOString() }];
    f.writeTeam({ prepared: true });
    const answerTeam = f.openTeam();
    await assert.rejects(() => answerTeam.answer(f.run.id, decisionId, { requestId: randomUUID(), revision: 1, text: "yes" }), isIdentityError);
    assert.equal(answerTeam.get(f.run.id).decisions[0]?.answer, undefined);

    f.run.status = "blocked";
    f.run.blockCode = "repair-limit";
    f.run.reason = "Reached repair limit.";
    f.run.decisions = [];
    f.run.members[0]!.status = "stopped";
    f.writeTeam({ prepared: true });
    const continueBlocked = f.openTeam();
    assert.equal(continueBlocked.get(f.run.id).continuable, false);
    await assert.rejects(() => continueBlocked.continueRun(f.run.id, { requestId: randomUUID(), revision: 1 }), isIdentityError);
    assert.equal(continueBlocked.get(f.run.id).status, "blocked");
    assert.equal(continueBlocked.get(f.run.id).revision, 1);

    f.config.teams!.commandPrefix = prefixCommand(receipts);
    const continueAllowed = f.openTeam();
    assert.equal(continueAllowed.get(f.run.id).continuable, true);
    const continued = await continueAllowed.continueRun(f.run.id, { requestId: randomUUID(), revision: 1 });
    assert.equal(continued.status, "planning");
    assert.equal(continued.revision, 2);
    const prefixCommands = readFileSync(join(receipts, "commands.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(prefixCommands.some(entry => entry.command === "git"), "continueRun checked workspace through teams.commandPrefix");

    delete f.config.teams!.commandPrefix;
    f.config.agents.codex = { command: "/usr/local/bin/doas", args: ["-u", "agent", "codex"] };
    f.run.status = "paused";
    f.run.blockCode = undefined;
    f.run.reason = undefined;
    f.run.revision = 1;
    f.writeTeam({ prepared: true });
    const doasRefused = f.openTeam();
    await assert.rejects(() => doasRefused.resume(f.run.id, { requestId: randomUUID(), revision: 1 }), isIdentityError);

    f.config.teams!.commandPrefix = prefixCommand(receipts);
    const doasAllowed = f.openTeam();
    const resumed = await doasAllowed.resume(f.run.id, { requestId: randomUUID(), revision: 1 });
    assert.equal(resumed.status, "planning");
    assert.equal(resumed.revision, 2);

    delete f.config.teams!.commandPrefix;
    f.run.status = "planning";
    f.run.revision = 2;
    f.run.members = [{
      runId: f.run.id,
      memberId: randomUUID(),
      revision: 2,
      role: "project-manager",
      provider: "codex",
      sessionId: randomUUID(),
      title: "Queued coordinator",
      status: "queued",
      cwd: f.run.workspace,
      baseCommit: f.run.baseCommit,
      prompt: "Plan the work",
      cursor: 0,
      stopRequestId: randomUUID(),
    }];
    f.writeTeam({ prepared: true });
    const restarted = f.openTeam();
    restarted.start();
    await waitFor(async () => restarted.get(f.run.id), view => view.status === "blocked" && view.members.every(member => member.status === "stopped"), 5_000);
    await restarted.close();
    const afterRestart = restarted.get(f.run.id);
    assert.equal(afterRestart.status, "blocked");
    assert.equal(afterRestart.blockCode, "team-execution-identity-required");
    assert.equal(afterRestart.resumable, false);
    assert.equal(f.launches.length, 0);
    await assert.rejects(() => restarted.resume(f.run.id, { requestId: randomUUID(), revision: 2 }), isIdentityError);

    f.config.teams!.commandPrefix = prefixCommand(receipts);
    const recovered = f.openTeam();
    assert.equal(recovered.get(f.run.id).resumable, true);
    const afterRestore = await recovered.resume(f.run.id, { requestId: randomUUID(), revision: 2 });
    assert.equal(afterRestore.status, "planning");
    assert.equal(afterRestore.revision, 3);

    delete f.config.teams!.commandPrefix;
    f.run.status = "blocked";
    f.run.revision = 3;
    f.run.headCommit = f.run.baseCommit;
    f.run.members = [];
    let leftoverCensusCalls = 0;
    f.writeTeam({
      prepared: true,
      leftover: { operation: "op-1", notedAt: new Date().toISOString(), witness: { boot: "boot-1", processes: [], sessions: [], groups: [] } },
    });
    const leftoverTeam = f.openTeam({
      processes: { ...hostProcesses, census: async () => { leftoverCensusCalls += 1; return { ok: true, findings: [] }; } },
    });
    await assert.rejects(() => leftoverTeam.processesEnded(f.run.id, { requestId: randomUUID() }), isIdentityError);
    assert.equal(leftoverCensusCalls, 0, "processesEnded refuses without running an unprefixed census");
    assert.ok(leftoverTeam.get(f.run.id).leftoverProcesses, "leftover record stays intact when prefix is missing");

    f.run.status = "ready-for-review";
    f.run.revision = 3;
    f.run.headCommit = f.run.baseCommit;
    f.run.members = [];
    f.writeTeam({ prepared: true });
    const bundleRefused = f.openTeam();
    await assert.rejects(() => bundleRefused.bundle(f.run.id), isIdentityError);
    await assert.rejects(() => bundleRefused.removeRun(f.run.id), isIdentityError);
    await assert.rejects(() => bundleRefused.reconcileDelivery(f.run.id, { requestId: randomUUID(), revision: 3, text: "Retry delivery" }), isIdentityError);

    f.config.teams!.commandPrefix = prefixCommand(receipts);
    const bundleAllowed = f.openTeam();
    const bundled = await bundleAllowed.bundle(f.run.id);
    assert.equal(bundled.head, f.run.baseCommit);

    assert.equal(missingRunExecutionIdentity(f.config, { ...f.run, replay: { trialId: "t1", jobId: "j1", purpose: "replay" } }), false);
  } finally {
    await f.close();
  }
});

test("recoverable pending read workspace survives a missing-prefix restart and recovers once teams.commandPrefix returns", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const receipts = join(f.config.stateDir, "..", "read-prefix-receipts");
  mkdirSync(receipts, { mode: 0o700 });
  f.config.projects[0]!.team = { checks: [] };
  f.config.teams!.stallMinutes = 60;
  f.config.teams!.commandPrefix = prefixCommand(receipts);
  f.config.agents.codex = { command: "/usr/local/bin/doas", args: ["-u", "agent", "codex"] };
  f.run.provider = "codex";
  f.run.members[0]!.provider = "codex";
  f.run.headCommit = f.run.baseCommit;
  f.writeTeam();

  const first = f.openTeam();
  const host = first as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  const stored = host.record(f.run.id);
  const readRequest: TeamReport = { kind: "read", summary: "Inspect", phases: [{ id: "p1", steps: [{ id: "s1", title: "Read", instructions: "Read files.", output: "findings" }] }] };
  const readResult: TeamReport = { kind: "read-result", output: "findings", partial: false, summary: "Done.", evidence: [{ source: "README.md", observation: "Checked." }] };
  f.report(stored.run.members[0]!.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: stored.run.members[0]!.memberId, revision: 1, report: readRequest });
  let sent = false;
  const interrupted = await waitFor(async () => {
    await host.step(stored);
    const scout = stored.run.members.find(member => member.role === "scout" && member.status === "running");
    if (scout && !sent) {
      f.report(scout.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: scout.memberId, revision: 1, report: readResult });
      sent = true;
    }
    if (sent && stored.pending?.kind === "result" && stored.pending.source?.role === "scout")
      return f.readRecord<Stored>("team", f.run.id);
    return undefined;
  }, Boolean);
  assert.ok(interrupted?.pending);
  await first.close();
  await first.idle();

  delete interrupted.pending.recording;
  f.writeRecord("team", f.run.id, interrupted);
  delete f.config.teams!.commandPrefix;
  let unprefixedCensus = 0;
  const withoutPrefix = f.openTeam({
    processes: { ...hostProcesses, census: async () => { unprefixedCensus += 1; return { ok: true, findings: [] }; } },
  });
  const missingHost = withoutPrefix as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  await missingHost.step(missingHost.record(f.run.id));
  await withoutPrefix.close();
  assert.equal(unprefixedCensus, 0, "restart without prefix skips unprefixed read census");
  const preserved = f.readRecord<Stored>("team", f.run.id);
  assert.ok(preserved.pending, "pending read operation is preserved while prefix is missing");
  assert.notEqual(preserved.run.status, "blocked", "recoverable read run is not permanently blocked before prefix repair");

  f.config.teams!.commandPrefix = prefixCommand(receipts);
  let prefixedCensus = 0;
  const restored = f.openTeam({
    processes: { ...hostProcesses, census: async (_witness, _dir, prefix) => { assert.ok(prefix); prefixedCensus += 1; return { ok: true, findings: [] }; } },
  });
  const restoredHost = restored as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  const finished = await waitFor(async () => {
    await restoredHost.step(restoredHost.record(f.run.id));
    return restored.get(f.run.id);
  }, view => view.reads?.requests[0]?.status === "ended", 10_000);
  await restored.close();
  await restored.idle();
  assert.equal(prefixedCensus, 1, "restart after prefix repair runs prefixed census");
  assert.equal(finished.reads?.requests[0]?.status, "ended", "read request ends cleanly once prefix returns");
  assert.equal(finished.reads?.requests[0]?.phases[0]?.steps[0]?.status, "complete", "read step completes cleanly once prefix returns");
  assert.notEqual(finished.pendingOperation?.id, interrupted.pending.id, "interrupted pending operation was replaced and cleared");
});

test("repository enrollment reports missing teams.commandPrefix and refuses writes for non-sudo split-identity launchers", async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-split-enroll-"));
  try {
    const projectPath = join(root, "project"), stateDir = join(root, "state"), runDir = join(root, "runs"), receipts = join(root, "receipts");
    mkdirSync(projectPath); mkdirSync(stateDir); mkdirSync(runDir); mkdirSync(receipts);
    git(projectPath, "init", "--initial-branch=main");
    writeFileSync(join(projectPath, "tracked.txt"), "committed\n");
    git(projectPath, "add", "tracked.txt");
    git(projectPath, "-c", "user.name=Example", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Initial fixture");
    const key = randomBytes(32);
    const makeConfig = (overrides: { agents?: Config["agents"]; teams?: Config["teams"] }): Config => ({
      port: 0,
      origin: "http://localhost",
      stateDir,
      runDir,
      keyFile: join(root, "key"),
      tokens: [],
      projects: [{ id: "example", name: "Example", path: projectPath }],
      agents: overrides.agents ?? {},
      environment: "cloud",
      enableDemo: false,
      maxSessions: 1,
      teams: overrides.teams ?? { workspaceDir: join(root, "team-workspaces") },
    });
    const request = () => ({ requestId: randomUUID(), revision: 0, team: { checks: [{ command: "node", args: ["-v"] }] } });

    const cases: Array<{ name: string; config: Config }> = [
      { name: "custom splitIdentity", config: makeConfig({ agents: { codex: { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true } } }) },
      { name: "doas", config: makeConfig({ agents: { claude: { command: "/usr/local/bin/doas", args: ["-u", "agent", "claude"] } } }) },
      { name: "run0", config: makeConfig({ agents: { claude: { command: "/usr/bin/run0", args: ["--user=agent", "claude"] } } }) },
      { name: "teams.splitIdentity", config: makeConfig({ agents: { codex: { command: "codex", args: [] } }, teams: { workspaceDir: join(root, "team-workspaces"), splitIdentity: true } }) },
    ];
    for (const item of cases) {
      const service = new RepoEnrollmentService(item.config, key);
      assert.deepEqual(service.get("example").hostSetup, { ready: false, missing: ["teams.commandPrefix"] }, item.name);
      await assert.rejects(() => service.put("example", request()), isIdentityError, item.name);
    }

    const withPrefix = new RepoEnrollmentService(makeConfig({
      agents: { codex: { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true } },
      teams: { workspaceDir: join(root, "team-workspaces"), commandPrefix: prefixCommand(receipts) },
    }), key);
    assert.deepEqual(withPrefix.get("example").hostSetup, { ready: true, missing: [] });
    const saved = await withPrefix.put("example", request());
    assert.equal(saved.revision, 1);
    const commands = readFileSync(join(receipts, "commands.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(commands.some(entry => entry.command === "git"), "repo enrollment ran git through teams.commandPrefix");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("main-check waits on execution-identity for non-sudo split-identity launchers without teams.commandPrefix", async () => {
  const ROOT = "/srv/main-check-split-identity";
  const T0 = Date.parse("2026-11-20T08:00:00.000Z");
  const HEAD = "b".repeat(40);
  const TEAM = { checks: [{ command: "npm", args: ["test"] }] } satisfies TeamProject;
  const hooks = (world: () => World): WorldHooks => ({
    write: (projectId, record) => { world().records.set(projectId, JSON.stringify(record)); },
    census: () => undefined,
    remove: () => undefined,
    prepare: mirror => /\/mirrors\/([a-z0-9-]+)\.git$/.exec(mirror)![1]!,
    command: () => undefined,
    limit: () => undefined,
    natureOf: () => ({ nature: { kind: "pass" }, planLength: 1 }),
    otherHead: head => head,
  });

  const cases: Array<{ name: string; agents: Config["agents"]; teams: Config["teams"]; expectedWaiting: string | undefined }> = [
    { name: "custom splitIdentity without prefix", agents: { codex: { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true } }, teams: { workspaceDir: `${ROOT}/teams` }, expectedWaiting: "execution-identity" },
    { name: "doas without prefix", agents: { claude: { command: "/usr/local/bin/doas", args: ["-u", "agent", "claude"] } }, teams: { workspaceDir: `${ROOT}/teams` }, expectedWaiting: "execution-identity" },
    { name: "pkexec without prefix", agents: { claude: { command: "/usr/bin/pkexec", args: ["--user", "agent", "claude"] } }, teams: { workspaceDir: `${ROOT}/teams` }, expectedWaiting: "execution-identity" },
    { name: "teams.splitIdentity without prefix", agents: { codex: { command: "codex", args: [] } }, teams: { workspaceDir: `${ROOT}/teams`, splitIdentity: true }, expectedWaiting: "execution-identity" },
    { name: "custom splitIdentity with prefix", agents: { codex: { command: "/usr/local/libexec/infinite/run-codex", args: [], splitIdentity: true } }, teams: { workspaceDir: `${ROOT}/teams`, commandPrefix: { command: "/usr/local/libexec/infinite/team-command", args: [] } }, expectedWaiting: undefined },
  ];

  for (const item of cases) {
    let world!: World;
    const counts: Counts = {};
    world = new World(new Clock(T0), rand(1), counts, hooks(() => world));
    const config = {
      stateDir: `${ROOT}/state`,
      projects: [{ id: "alpha", name: "Alpha", path: `${ROOT}/projects/alpha`, source: { mode: "github", repository: "example/alpha", baseBranch: "main" }, team: { ...structuredClone(TEAM), mainCheck: { minutes: 1 } } }],
      agents: item.agents,
      teams: item.teams,
    } as unknown as Config;
    const initial: MainCheckRecord = { ...emptyRecord(), observed: { head: HEAD, at: new Date(T0 - 60_000).toISOString() } };
    world.records.set("alpha", JSON.stringify(initial));
    const ports = world.ports({ id: 1, stopped: false });
    const service = new MainCheckService({ config, key: Buffer.alloc(32, 7), mirrorPath: id => `${ROOT}/mirrors/${id}.git`, halt: ports.halt, hostLoad: ports.hostLoad, ports });
    await service.start();
    for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve));
    const record = JSON.parse(world.records.get("alpha")!) as MainCheckRecord;
    assert.equal(record.waiting, item.expectedWaiting, item.name);
    if (item.expectedWaiting) assert.equal(record.running, undefined, item.name);
    else assert.ok(record.running, item.name);
  }

  let world!: World;
  let censusCalls = 0;
  let removeCalls = 0;
  const counts: Counts = {};
  world = new World(new Clock(T0), rand(1), counts, {
    ...hooks(() => world),
    census: () => { censusCalls += 1; return undefined; },
    remove: () => { removeCalls += 1; return undefined; },
  });
  const retiringConfig = {
    stateDir: `${ROOT}/state`,
    projects: [{ id: "alpha", name: "Alpha", path: `${ROOT}/projects/alpha`, source: { mode: "github", repository: "example/alpha", baseBranch: "main" }, team: { ...structuredClone(TEAM), mainCheck: { minutes: 1 } } }],
    agents: { claude: { command: "/usr/local/bin/doas", args: ["-u", "agent", "claude"] } },
    teams: { workspaceDir: `${ROOT}/teams` },
  } as unknown as Config;
  const retiringRecord: MainCheckRecord = {
    ...emptyRecord(),
    observed: { head: HEAD, at: new Date(T0 - 60_000).toISOString() },
    retiring: [{ directory: "alpha-old", root: `${ROOT}/teams`, witness: { boot: "boot-1", processes: [], sessions: [], groups: [] } }],
  };
  world.records.set("alpha", JSON.stringify(retiringRecord));
  const ports = world.ports({ id: 1, stopped: false });
  const service = new MainCheckService({ config: retiringConfig, key: Buffer.alloc(32, 7), mirrorPath: id => `${ROOT}/mirrors/${id}.git`, halt: ports.halt, hostLoad: ports.hostLoad, ports });
  await service.start();
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve));
  const after = JSON.parse(world.records.get("alpha")!) as MainCheckRecord;
  assert.equal(after.retiring?.length, 1, "retiring workspace is preserved while split-identity commandPrefix is missing");
  assert.equal(censusCalls, 0, "main-check retirement skips incomplete unprefixed census");
  assert.equal(removeCalls, 0, "main-check retirement does not remove workspace as API account");
});

test("witnessed obsolete permission-review result keeps its witness across missing-prefix restarts until prefixed census clears it", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const receipts = join(f.config.stateDir, "..", "perm-prefix-receipts");
  mkdirSync(receipts, { mode: 0o700 });
  f.config.agents.codex = { command: "/usr/local/bin/doas", args: ["-u", "agent", "codex"] };
  f.run.provider = "codex";
  f.run.members[0]!.provider = "codex";
  f.run.headCommit = f.run.baseCommit;
  const coordinatorId = randomUUID(), coordinatorSession = randomUUID(), decisionId = randomUUID(), pendingId = randomUUID();
  f.run.members.push({
    ...f.run.members[0]!,
    memberId: coordinatorId,
    role: "permission-coordinator",
    title: "Permission coordinator",
    sessionId: coordinatorSession,
    status: "stopped",
    report: { kind: "permission-decision", decisionId, verdict: "approve-once", summary: "Safe." },
  });
  f.run.permissionDecisions = [{
    id: decisionId,
    revision: 1,
    policyHash: "policy-1",
    targetMemberId: f.run.members[0]!.memberId,
    targetSessionId: f.run.members[0]!.sessionId,
    targetCwd: f.run.workspace,
    promptId: 1,
    promptHash: "ph-1",
    evidenceHash: "eh-1",
    authorityHash: "auth-1",
    prompt: { id: 1, kind: "permission", title: "Allow tool?", options: [{ index: 1, label: "Allow" }], acceptsText: false, source: "hook" },
    option: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    coordinatorMemberId: coordinatorId,
    coordinatorSessionId: coordinatorSession,
    answerRequestId: randomUUID(),
    status: "reviewing",
  }];
  f.writeTeam({
    pending: {
      id: pendingId,
      revision: 1,
      kind: "result",
      source: { memberId: coordinatorId, role: "permission-coordinator", workspace: "integration", cwd: f.run.workspace, baseCommit: f.run.baseCommit, headCommit: f.run.headCommit },
      witness: { boot: bootId(), processes: [{ pid: 999999, start: "1" }], groups: [], sessions: [] },
    },
  });
  delete f.config.teams!.commandPrefix;

  let unprefixedCensus = 0;
  const firstRestart = f.openTeam({
    processes: { ...hostProcesses, census: async () => { unprefixedCensus += 1; return { ok: true, findings: [] }; } },
  });
  const firstHost = firstRestart as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  await firstHost.step(firstHost.record(f.run.id));
  await firstRestart.close();
  assert.equal(unprefixedCensus, 0);
  const afterFirst = f.readRecord<Stored>("team", f.run.id);
  assert.equal(afterFirst.run.permissionDecisions?.[0]?.status, "stale");
  assert.equal(afterFirst.pending?.id, pendingId);

  f.config.teams!.commandPrefix = prefixCommand(receipts);
  let phase: "running" | "in-use" | "ended" = "running";
  let prefixedCensus = 0;
  const secondRestart = f.openTeam({
    processes: {
      ...hostProcesses,
      table: async () => ({ boot: bootId(), rows: [] }),
      census: async (_witness, _dir, prefix) => {
        assert.ok(prefix);
        prefixedCensus += 1;
        if (phase === "running") return { ok: true, findings: [{ pid: 999999, reason: "recorded-process" }] };
        if (phase === "in-use") return { ok: true, findings: [{ pid: 999998, reason: "working-directory" }] };
        return { ok: true, findings: [] };
      },
    },
  });
  const secondHost = secondRestart as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
  assert.equal(secondHost.record(f.run.id).pending?.id, pendingId, "second restart retains pending witness until prefixed census clears it");
  await secondHost.step(secondHost.record(f.run.id));
  assert.equal(secondHost.record(f.run.id).pending?.id, pendingId, "live process keeps pending witness fenced");
  phase = "in-use";
  await waitFor(async () => {
    await secondHost.step(secondHost.record(f.run.id));
    return secondHost.record(f.run.id).census?.state === "in-use";
  }, Boolean, 5_000);
  assert.equal(secondHost.record(f.run.id).pending?.id, pendingId, "in-use checkout keeps pending witness fenced");
  phase = "ended";
  await waitFor(async () => {
    await secondHost.step(secondHost.record(f.run.id));
    return secondHost.record(f.run.id).pending === undefined;
  }, Boolean, 5_000);
  assert.equal(secondHost.record(f.run.id).run.status, "planning");
  assert.ok(prefixedCensus >= 3);
  await secondRestart.close();
  await secondRestart.idle();
});
