import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SpriteChecks } from "../packages/host/src/sprites/check-run.js";
import type { SpritesConfig } from "../packages/host/src/sprites/config.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { checkSpriteFailedReason, checkTimeoutReason } from "../packages/host/src/team-consumer.js";
import type { TeamCommand, TeamRun } from "../packages/host/src/team-types.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { fixture } from "./sprite-launch-fake.js";

type Stored = { run: TeamRun; pending?: unknown };
type Internal = { record(id: string): Stored; check(stored: Stored): void };

const internal = (teams: TeamService) => teams as unknown as Internal;
const lint: TeamCommand = { command: "make", args: ["lint"] };
const test_: TeamCommand = { command: "make", args: ["test"] };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function commit(cwd: string) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env }).trim();
  git("commit", "--allow-empty", "-m", "Integrated work");
  return git("rev-parse", "HEAD");
}

async function waitFor(check: () => boolean, message: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

async function setup(t: TestContext, checks: TeamCommand[], projects = ["fixture"]) {
  const fake = await fixture(t);
  await fake.host.gate.refresh();
  const f = schedulerFixture();
  t.after(() => f.close());
  const config = { ...fake.config, members: { projects, roles: ["implementer" as const] } } satisfies SpritesConfig;
  const hold = { holdPollMs: 10, holdTimeoutMs: 300 };
  const sprites = {
    ...fake.host, golden: fake.golden, config, bindMembers: () => undefined,
    checks: new SpriteChecks({ ...fake.host, golden: fake.golden, config }, hold),
  } as unknown as SpritesService;
  const base = f.run.baseCommit;
  const warm = await sprites.checks.open({
    checkId: "warm", runId: f.run.id, projectId: "fixture", cwd: f.run.workspace, commit: base, commands: [{ command: "make", args: ["warm"] }],
    assertPath: () => {}, signal: new AbortController().signal,
  });
  await warm.close();
  const used = new Set(fake.host.ledger.records().map(record => record.name));
  const head = commit(f.run.workspace);
  f.config.projects[0]!.team = { checks };
  f.run.headCommit = head;
  f.run.status = "integrating";
  f.writeTeam();
  const open = (options?: { sprites?: SpritesService }) => {
    const teams = f.openTeam(options);
    return { teams, stored: internal(teams).record(f.run.id) };
  };
  const finish = async (teams: TeamService, stored: Stored) => {
    internal(teams).check(stored);
    await waitFor(() => stored.pending === undefined && stored.run.status !== "verifying", "the check operation finishes");
    await teams.idle();
  };
  const checkpoint = fake.host.ledger.records().find(record => record.golden)!.golden!;
  const checkRecords = () => fake.host.ledger.records().filter(record => record.owner.kind === "check" && !used.has(record.name));
  return { fake, f, sprites, base, head, open, finish, checkpoint, config, checkRecords };
}

test("a configured project runs its checks in a forked Sprite seeded at the integrated commit, records a receipt and deletes the Sprite", { timeout: 120000 }, async t => {
  const { fake, f, sprites, base, head, open, finish, checkpoint, config } = await setup(t, [test_, lint]);
  fake.state.streamOutput = ({ argv }) => argv[0] === "make" ? { stdout: `${argv[1]} ok\n` } : {};
  fake.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? head + "\n" : "";
  const forksBefore = fake.calls.filter(call => call.url.endsWith("/fork")).length;
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);

  const { run } = stored;
  assert.equal(run.status, "reviewing", run.reason);
  assert.deepEqual(run.checks.map(check => [check.command, check.status, check.exitCode]), [[test_, "passed", 0], [lint, "passed", 0]]);
  assert.equal(run.checkReceipts?.length, 1);
  const receipt = run.checkReceipts![0]!;
  assert.ok(run.checks.every(check => check.receiptId === receipt.id));
  assert.equal(receipt.runner, "sprite");
  assert.equal(receipt.sourceCommit, head);
  assert.equal(receipt.revision, run.revision);
  assert.equal(receipt.round, run.round);
  assert.deepEqual(receipt.golden, { sprite: receipt.golden!.sprite, commit: base, checkpoint: checkpoint.checkpoint });
  assert.deepEqual(receipt.toolchain, {
    nodeVersion: config.golden!.nodeVersion, claudeVersion: config.golden!.claudeVersion,
    runtimeDigest: checkpoint.identity!.runtimeDigest, recipeVersion: checkpoint.identity!.recipeVersion,
  });
  assert.deepEqual(receipt.commands.map(item => [item.command, item.status, item.exitCode, item.outputDigest]), [
    [test_, "passed", 0, sha256("test ok\n")], [lint, "passed", 0, sha256("lint ok\n")],
  ]);
  assert.equal(receipt.outcome, "passed");
  assert.equal(receipt.deleted, true);

  assert.equal(fake.calls.filter(call => call.url.endsWith("/fork")).length, forksBefore + 1);
  const bundle = fake.streams.filter(({ command }) => command.argv[0] === "flock").at(-1)!;
  assert.ok(bundle.bytes.toString("ascii", 0, 160).startsWith(`# v2 git bundle\n-${base} golden\n${head} HEAD\n\nPACK`));
  assert.equal(fake.sprites.has(receipt.sprite!), false);
  assert.equal(fake.host.ledger.get(receipt.sprite!)?.state, "deleted");
  assert.equal(fake.host.gate.status().liveCount, 1);
  const texts = run.events.map(event => event.text);
  assert.ok(texts.includes(`Configured checks are running in a fresh Sprite forked from the golden image at checkpoint ${checkpoint.checkpoint}.`));
  assert.ok(texts.every(text => !text.includes("disposable verification workspace")));

  await teams.close();
  const reopened = internal(f.openTeam({ sprites })).record(run.id).run;
  assert.deepEqual(reopened.checkReceipts, run.checkReceipts);
  assert.ok(reopened.checks.every(check => reopened.checkReceipts!.some(item => item.id === check.receiptId)));
});

test("a Sprite lost during a check blocks the run with the Sprite reason and frees the reservation", { timeout: 120000 }, async t => {
  const { fake, sprites, open, finish, checkRecords } = await setup(t, [test_]);
  const live = fake.host.gate.status().liveCount;
  fake.state.streamExit = ({ argv }) => argv[0] === "make" ? "drop" : 0;
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);

  const { run } = stored;
  assert.equal(run.status, "blocked");
  assert.equal(run.reason, checkSpriteFailedReason);
  assert.equal(run.blockCode, "check-sprite-failed");
  assert.equal(run.checks.length, 1);
  const [check] = run.checks;
  assert.equal(check!.status, "interrupted");
  assert.match(check!.output, /The check Sprite .+ was lost before the command finished\.$/);
  const receipt = run.checkReceipts!.find(item => item.id === check!.receiptId)!;
  assert.equal(receipt.outcome, "lost");
  assert.equal(receipt.deleted, true);
  assert.deepEqual(checkRecords().map(record => record.state), ["deleted"]);
  assert.equal(fake.sprites.has(receipt.sprite!), false);
  assert.equal(fake.host.gate.status().liveCount, live);
});

test("a Sprite lost while its working copy is inspected blocks the run as a lost Sprite and keeps the exit status", { timeout: 120000 }, async t => {
  const { fake, f, sprites, head, open, finish, checkRecords } = await setup(t, [test_, lint]);
  const live = fake.host.gate.status().liveCount;
  let forked = "";
  fake.state.onFork = name => { forked = name; };
  fake.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? head + "\n" : "";
  fake.state.streamExit = ({ argv }) => {
    if (argv[0] === "make") fake.sprites.delete(forked);
    return 0;
  };
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);

  const { run } = stored;
  assert.deepEqual([run.status, run.blockCode, run.reason], ["blocked", "check-sprite-failed", checkSpriteFailedReason]);
  assert.deepEqual(run.checks.map(check => [check.command, check.status, check.exitCode]), [[test_, "interrupted", 0]]);
  assert.match(run.checks[0]!.output, /was lost while its working copy was inspected after the command exited with status 0\.$/);
  const receipt = run.checkReceipts!.find(item => item.id === run.checks[0]!.receiptId)!;
  assert.deepEqual(receipt.commands.map(item => [item.command, item.status, item.exitCode]), [[test_, "interrupted", 0]]);
  assert.deepEqual([receipt.outcome, receipt.deleted], ["lost", true]);
  assert.deepEqual(checkRecords().map(record => record.state), ["deleted"]);
  assert.equal(fake.host.gate.status().liveCount, live);
  assert.deepEqual(f.readRecord<Stored>("team", run.id).run.checkReceipts, run.checkReceipts);
});

test("a check that changes the Sprite's working copy blocks the run with the changed-files reason and leaves a failed receipt", { timeout: 120000 }, async t => {
  const { fake, f, sprites, head, open, checkRecords } = await setup(t, [test_, lint]);
  fake.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? head + "\n" : argv.includes("status") ? "?? output.log\n" : "";
  const { teams, stored } = open({ sprites });
  internal(teams).check(stored);
  await waitFor(() => stored.run.status === "blocked", "the check operation blocks the run");
  await teams.idle();

  const { run } = stored;
  const reason = "Verification changed files in the check Sprite's working copy.";
  assert.deepEqual([run.blockCode, run.reason], ["verification-changed-files", reason]);
  assert.deepEqual(run.checks.map(check => [check.command, check.status, check.exitCode]), [[test_, "passed", 0]]);
  assert.equal(run.checkReceipts?.length, 1);
  const [receipt] = run.checkReceipts!;
  assert.equal(receipt!.id, run.checks[0]!.receiptId);
  assert.deepEqual(receipt!.commands.map(item => [item.command, item.status, item.exitCode]), [[test_, "passed", 0]]);
  assert.deepEqual([receipt!.outcome, receipt!.reason, receipt!.deleted], ["failed", reason, true]);
  assert.deepEqual(checkRecords().map(record => record.state), ["deleted"]);
  assert.deepEqual(f.readRecord<Stored>("team", run.id).run.checkReceipts, run.checkReceipts);
});

test("a check that outlives teams.checkMinutes stops the Sprite and blocks the run with the timeout reason", { timeout: 120000 }, async t => {
  const { fake, f, sprites, open, finish, checkRecords } = await setup(t, [test_]);
  const live = fake.host.gate.status().liveCount;
  f.config.teams = { ...f.config.teams!, checkMinutes: 0.01 };
  fake.state.streamExit = ({ argv }) => argv[0] === "make" ? "hang" : 0;
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);

  const { run } = stored;
  assert.equal(run.status, "blocked");
  assert.equal(run.reason, checkTimeoutReason);
  assert.equal(run.checks[0]!.status, "interrupted");
  const receipt = run.checkReceipts![0]!;
  assert.equal(receipt.outcome, "timed-out");
  assert.equal(receipt.deleted, true);
  assert.deepEqual(checkRecords().map(record => record.state), ["deleted"]);
  assert.equal(fake.host.gate.status().liveCount, live);
});

test("a check that names a host path is reported as not started, never runs on the host and keeps its unavailable receipt", { timeout: 120000 }, async t => {
  const hostPath: TeamCommand = { command: "make", args: ["/etc/hosts"] };
  const { fake, f, sprites, open, finish, checkRecords } = await setup(t, [hostPath]);
  const entries = () => readdirSync(join(f.config.teams!.workspaceDir!, f.run.id));
  const before = entries();
  const posts = fake.calls.filter(call => call.method === "POST").length;
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);

  const { run } = stored;
  assert.equal(run.status, "blocked");
  assert.equal(run.reason, checkSpriteFailedReason);
  assert.deepEqual(entries(), before);
  assert.equal(run.checks.length, 1);
  const [check] = run.checks;
  assert.equal(check!.status, "interrupted");
  assert.equal(check!.exitCode, null);
  assert.ok(check!.output.startsWith("The check did not start: "));
  assert.equal(run.checkReceipts?.length, 1);
  assert.equal(run.checkReceipts![0]!.id, check!.receiptId);
  assert.equal(run.checkReceipts![0]!.outcome, "unavailable");
  assert.equal(checkRecords().length, 0);
  assert.equal(fake.calls.filter(call => call.method === "POST").length, posts);
  assert.ok(run.events.every(event => !event.text.includes("disposable verification workspace")));
});

test("a refused check command keeps its credential out of the saved check history and the next member's launch context", { timeout: 120000 }, async t => {
  const marker = "fm2_" + "q".repeat(32);
  const redacted = { command: "make", args: ["/etc/hosts", "[redacted]"] };
  const { f, sprites, open, finish } = await setup(t, [{ command: "make", args: ["/etc/hosts", "--token=" + marker] }]);
  const { teams, stored } = open({ sprites });
  await finish(teams, stored);
  assert.equal(stored.run.reason, checkSpriteFailedReason);
  assert.deepEqual(stored.run.checks.map(check => check.command), [redacted]);
  assert.ok(!JSON.stringify(f.readRecord("team", f.run.id)).includes(marker));

  const launched = f.launches.length;
  await teams.steer(f.run.id, { requestId: randomUUID(), revision: stored.run.revision, text: "Replace the refused check command." });
  teams.start();
  await waitFor(() => f.launches.length > launched, "the project manager for the steered revision launches");
  const { requestId, prompt } = f.launches[launched]!;
  const manager = stored.run.members.find(member => member.sessionId === requestId)!;
  assert.deepEqual([manager.role, manager.revision], ["project-manager", 2]);
  const context = readFileSync(join(manager.cwd, ".git", "infinite-team-context.json"), "utf8");
  await teams.close();
  assert.ok(!prompt.includes(marker));
  assert.ok(!context.includes(marker));
  assert.ok(prompt.includes(JSON.stringify({ setup: null, checks: [redacted] })));
  const { configuredProject, checks } = JSON.parse(context) as { configuredProject: { checks: TeamCommand[] }; checks: TeamRun["checks"] };
  assert.deepEqual(configuredProject.checks, [redacted]);
  assert.deepEqual(checks.map(check => check.command), [redacted]);
});

for (const [name, variant] of [["a host without Sprites", "none"], ["a Sprites config that does not list the project", "other"]] as const) {
  test(`${name} runs the checks on the host and records no receipt`, { timeout: 120000 }, async t => {
    const hostCheck: TeamCommand = { command: process.execPath, args: ["-e", "0"] };
    const { fake, sprites, open, finish } = await setup(t, [hostCheck], variant === "other" ? ["other"] : ["fixture"]);
    const calls = fake.calls.length;
    const { teams, stored } = open(variant === "none" ? undefined : { sprites });
    await finish(teams, stored);

    const { run } = stored;
    assert.equal(run.status, "reviewing", run.reason);
    assert.deepEqual(run.checks.map(check => check.status), ["passed"]);
    assert.equal(run.checks[0]!.receiptId, undefined);
    assert.equal(run.checkReceipts, undefined);
    assert.ok(run.events.some(event => event.text.startsWith("Configured checks are running in a disposable verification workspace: ")));
    assert.equal(fake.calls.length, calls);
  });
}

test("a receipt left open by a host restart is closed as stopped on load", { timeout: 120000 }, async t => {
  const { f } = await setup(t, [test_]);
  const open = { id: "open-receipt", runner: "sprite" as const, sourceCommit: f.run.headCommit!, toolchain: { nodeVersion: "22.0.0", claudeVersion: "2.0.0" },
    startedAt: new Date().toISOString(), commands: [], revision: f.run.revision, round: f.run.round };
  const done = { ...open, id: "done-receipt", finishedAt: open.startedAt, outcome: "passed" as const, deleted: true };
  f.run.checkReceipts = [open, done];
  f.writeTeam();
  const run = internal(f.openTeam()).record(f.run.id).run;
  const [closed, kept] = run.checkReceipts!;
  assert.equal(closed!.outcome, "stopped");
  assert.equal(closed!.reason, "The host restarted while the checks were running.");
  assert.ok(closed!.finishedAt);
  assert.deepEqual(kept, done);
});
