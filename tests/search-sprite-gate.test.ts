import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { runSpriteSearchGate } from "../packages/host/src/search-sprite-gate.js";
import { SpriteChecks } from "../packages/host/src/sprites/check-run.js";
import { teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { fixture } from "./sprite-launch-fake.js";

type Input = Parameters<typeof runSpriteSearchGate>[0];
const setup = { command: "make", args: ["setup"] };
const check = { command: "make", args: ["check"] };

async function project(t: TestContext) {
  const fake = await fixture(t);
  const f = schedulerFixture();
  t.after(() => f.close());
  const { run } = f;
  const { workspace: cwd, baseCommit } = run;
  await fake.host.gate.refresh();
  const checks = new SpriteChecks({ ...fake.host, config: fake.config, golden: fake.golden });
  const guest = { head: baseCommit, status: "" };
  fake.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? guest.head : argv.includes("status") ? guest.status : "";
  const gate = (extra: Partial<Input> = {}) => runSpriteSearchGate({
    sprites: { checks }, run, cwd, baseCommit, commit: baseCommit, verificationId: randomUUID(), check,
    assertPath: path => assert.equal(path, cwd), signal: new AbortController().signal, preparing: new AbortController().signal,
    expired: () => false, endPreparation() {}, gateMs: 10_000, setupMs: 10_000, stillPinned: () => true, ...extra,
  });
  const steps = () => fake.commands.filter(c => c.argv[0] === "make").map(c => c.argv[1]);
  return { ...fake, checks, cwd, baseCommit, gate, steps, guest };
}

test("a cold candidate uses the trusted base image and a separate fork from the base check", async t => {
  const { cwd, baseCommit, gate, guest, steps, state, sprites, host } = await project(t);
  const git = (...args: string[]) => execFileSync("git", teamGitArgs(cwd, args), { cwd, env: teamGitEnvironment(), encoding: "utf8" }).trim();
  git("commit", "--allow-empty", "-qm", "Candidate");
  const commit = guest.head = git("rev-parse", "HEAD");
  const verificationId = randomUUID();
  const preparation = new AbortController();
  state.streamOutput = ({ argv }) => argv[0] === "make" ? { stdout: "guest output", stderr: "guest error" } : {};
  const candidate = await gate({ commit, verificationId, setup, imageSetup: { command: "make", args: ["image"] },
    preparing: preparation.signal, endPreparation: () => preparation.abort() });
  assert.deepEqual([candidate.stage, candidate.outcome], ["command", "pass"]);
  assert.ok(preparation.signal.aborted);
  const { receipt } = candidate;
  assert.equal(receipt?.id, verificationId);
  assert.equal(receipt.sourceCommit, commit);
  assert.equal(receipt.golden?.commit, baseCommit);
  assert.deepEqual(receipt.commands.map(row => [row.phase, row.command, row.status]), [["setup", setup, "passed"], [undefined, check, "passed"]]);
  assert.ok(!JSON.stringify(candidate).includes("guest output"));
  assert.equal(receipt.deleted, true);
  assert.equal(sprites.has(receipt.sprite!), false);
  guest.head = baseCommit;
  state.streamExit = ({ argv }) => argv[0] === "make" ? 3 : 0;
  const base = await gate({ imageSetup: { command: "make", args: ["image"] } });
  assert.deepEqual([base.stage, base.outcome, base.receipt?.outcome], ["command", "fail", "failed"]);
  assert.notEqual(base.receipt?.sprite, receipt.sprite);
  assert.equal(base.receipt?.golden?.sprite, receipt.golden?.sprite);
  assert.equal(base.receipt?.deleted, true);
  assert.equal(host.gate.status().liveCount, 1);
  assert.deepEqual(steps(), ["image", "setup", "check", "check"]);
});

test("failed or dirty setup and stale pins prevent the criterion from running", async t => {
  const { gate, guest, steps, state } = await project(t);
  for (const fault of ["failed", "dirty", "stale"]) {
    let pinned = true;
    state.streamExit = ({ argv }) => {
      if (argv[1] !== "setup") return 0;
      if (fault === "stale") pinned = false;
      if (fault === "dirty") guest.status = "?? extra\n";
      return fault === "failed" ? 1 : 0;
    };
    const result = await gate({ setup, stillPinned: () => pinned });
    assert.equal(result.stage, fault === "stale" ? "pins" : "setup");
    assert.equal(result.outcome, "setup-failed");
    assert.equal(result.receipt?.deleted, true);
    guest.status = "";
  }
  assert.deepEqual(steps(), ["setup", "setup", "setup"]);
});

test("neither a changed checkout, lost fork nor a launch or signal exit counts as a check miss", async t => {
  const { gate, state, guest } = await project(t);
  for (const [exit, dirty] of [[0, true], [1, true], ["drop", false], [125, false], [126, false], [127, false], [143, false]] as const) {
    guest.status = dirty ? " M tracked\n" : "";
    state.streamExit = ({ argv }) => argv[0] === "make" ? exit : 0;
    const result = await gate();
    assert.equal(result.outcome, "setup-failed", String(exit));
    assert.equal(result.receipt?.deleted, true);
    assert.equal(result.receipt?.outcome, exit === "drop" ? "lost" : "failed");
  }
});

test("unavailable and cancelled preparations cannot start a command or strand a fork", async t => {
  const { gate, state, steps, host } = await project(t);
  const refused = await gate({ check: { command: "cat", args: ["/etc/hosts"] } });
  assert.deepEqual([refused.stage, refused.outcome, refused.receipt?.outcome], ["setup", "setup-failed", "unavailable"]);
  assert.equal(host.ledger.records().length, 0);
  const deadline = new AbortController();
  state.beforeFork = async () => deadline.abort();
  const expired = await gate({ preparing: deadline.signal, setup });
  assert.deepEqual([expired.stage, expired.outcome, expired.receipt?.deleted], ["setup", "timeout", true]);
  assert.deepEqual(steps(), []);
  assert.equal(host.gate.status().liveCount, 1);
});

test("setup and verification have separate deadlines and both honor cancellation", { timeout: 30_000 }, async t => {
  const { gate, state, steps } = await project(t);
  for (const stage of ["setup", "command"] as const) {
    for (const cancel of [false, true]) {
      const controller = new AbortController();
      state.streamExit = ({ argv }) => {
        if (argv[0] !== "make" || argv[1] !== (stage === "setup" ? "setup" : "check")) return 0;
        if (cancel) controller.abort();
        return "hang";
      };
      const result = await gate({ setup, setupMs: stage === "setup" ? 250 : 10_000, gateMs: stage === "command" ? 250 : 10_000,
        ...(stage === "setup" ? { preparing: controller.signal } : { signal: controller.signal }) });
      assert.deepEqual([result.stage, result.outcome, result.receipt?.deleted], [stage, "timeout", true]);
    }
  }
  assert.deepEqual(steps(), ["setup", "setup", "setup", "check", "setup", "check"]);
});

test("a mismatched result, inconsistent receipt or unconfirmed retirement invalidates the gate", async t => {
  const { gate, state, checks } = await project(t);
  const open = checks.open.bind(checks);
  for (const fault of ["result", "receipt", "digest", "identity", "close", "retirement"]) {
    state.denyDelete = fault === "retirement";
    checks.open = async input => {
      const session = await open(input);
      const run = session.run.bind(session);
      const close = session.close.bind(session);
      session.run = async (...args) => {
        const result = await run(...args);
        if (fault === "result") result.status = "failed";
        return result;
      };
      session.close = async () => {
        const receipt = await close();
        if (fault === "receipt") receipt.commands[0]!.exitCode = 1;
        if (fault === "digest") receipt.commands[0]!.outputDigest = "a".repeat(64);
        if (fault === "identity") receipt.sourceCommit = "b".repeat(40);
        if (fault === "close") throw new Error("No final receipt");
        return receipt;
      };
      return session;
    };
    const result = await gate();
    assert.equal(result.outcome, "setup-failed", fault);
    if (fault === "close" || fault === "retirement") assert.equal(result.cleanupUnconfirmed, true);
    if (fault === "retirement") assert.equal(result.receipt?.deleted, false);
  }
});
