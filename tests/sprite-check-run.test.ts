import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SpriteCheckUnavailable, SpriteChecks, spriteChecksEnabled, type SpriteCheckOpen } from "../packages/host/src/sprites/check-run.js";
import { SPRITE_HOME, SPRITE_PATH, SPRITE_SCRIPT_SHELL, SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import type { TeamCommand } from "../packages/host/src/team-types.js";
import { fixture, image } from "./sprite-launch-fake.js";

const check: TeamCommand = { command: "make", args: ["test"] };

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

async function project(t: TestContext, options = { holdPollMs: 10, holdTimeoutMs: 300 }) {
  const fake = await fixture(t);
  const cwd = mkdtempSync(join(tmpdir(), "sprite-check-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-q");
  writeFileSync(join(cwd, "file"), "one");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "first");
  const a = git(cwd, "rev-parse", "HEAD");
  writeFileSync(join(cwd, "file"), "two");
  git(cwd, "commit", "-qam", "second");
  const b = git(cwd, "rev-parse", "HEAD");
  await fake.host.gate.refresh();
  const guest = { head: "", status: "" };
  const inspect = ({ argv }: { argv: string[] }) => argv.includes("rev-parse") ? guest.head + "\n" : argv.includes("status") ? guest.status : "";
  fake.state.execStdout = inspect;
  const checks = new SpriteChecks({ ...fake.host, config: fake.config, golden: fake.golden }, options);
  const open = (commit: string, extra: Partial<SpriteCheckOpen> = {}) => {
    guest.head = commit;
    return checks.open({
      checkId: "check-" + commit.slice(0, 6) + "-" + Math.random().toString(16).slice(2, 8), runId: "run", projectId: image.projectId, cwd, commit,
      commands: [check], assertPath: () => {}, signal: new AbortController().signal, ...extra,
    });
  };
  const warm = async () => {
    const session = await open(a);
    await session.close();
  };
  const checkRecords = () => fake.host.ledger.records().filter(record => record.owner.kind === "check");
  return { ...fake, cwd, a, b, checks, open, warm, checkRecords, guest, inspect };
}

test("a cold search builds its reusable image from the base and sends the candidate only to the check fork", async t => {
  const { a, b, open, host, calls, streams } = await project(t);
  const session = await open(b, { searchBase: a });
  try {
    assert.equal(session.receipt.golden?.commit, a);
    assert.equal(session.receipt.sourceCommit, b);
    assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
    const bundles = streams.filter(({ command }) => command.argv[0] === "flock");
    assert.ok(bundles.at(-1)!.bytes.toString("ascii", 0, 160).startsWith(`# v2 git bundle\n-${a} golden\n${b} HEAD\n\nPACK`));
    assert.equal((await session.run({ command: check, context: "verification" }, 5000)).status, "passed");
  } finally {
    assert.equal((await session.close()).deleted, true);
  }
  assert.equal(host.ledger.records().some(row => row.golden?.commit === b), false);
});

test("checks run in a Sprite forked from the reused golden at the integrated commit and leave a receipt", async t => {
  const { a, b, open, host, calls, commands, streams, state, sprites, config } = await project(t);
  const first = await open(a);
  assert.equal(first.receipt.sourceCommit, a);
  const unused = await first.close();
  assert.equal(unused.deleted, true);
  assert.equal(unused.outcome, "stopped");
  assert.equal(unused.reason, `The checks stopped in Sprite ${first.name} before every configured command ran.`);

  state.streamOutput = ({ argv }) => argv[0] === "make" ? { stdout: "out\n", stderr: "err\n" } : {};
  const session = await open(b);
  const { name } = session;
  const forks = calls.filter(call => call.url.endsWith("/fork"));
  assert.equal(forks.length, 2);
  assert.deepEqual((forks[1].body as { labels: string[] }).labels, [host.ownerLabel, "infinite-check"]);
  assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
  const bundles = streams.filter(({ command }) => command.argv[0] === "flock");
  assert.ok(bundles.at(-1)!.bytes.toString("ascii", 0, 160).startsWith(`# v2 git bundle\n-${a} golden\n${b} HEAD\n\nPACK`));

  const chunks: string[] = [];
  const result = await session.run({ command: check, context: "verification" }, 5000, (chunk, stream) => chunks.push(stream + ":" + chunk));
  assert.deepEqual(chunks, ["stdout:out\n", "stderr:err\n"]);
  assert.deepEqual(result, { status: "passed", exitCode: 0, output: "out\nerr\n" });
  const [run] = commands.filter(command => command.argv[0] === "make");
  assert.equal(run.user, "agent");
  assert.equal(run.cwd, SPRITE_WORK);
  assert.deepEqual(run.env, { PATH: SPRITE_PATH, HOME: SPRITE_HOME });
  assert.deepEqual(run.argv, ["make", "test"]);
  assert.equal(calls.filter(call => call.method === "PUT" && call.url.includes("/services/")).length, 0);

  const receipt = await session.close();
  const golden = host.ledger.get(receipt.golden!.sprite)!.golden!;
  assert.equal(receipt.runner, "sprite");
  assert.equal(receipt.sprite, name);
  assert.equal(receipt.sourceCommit, b);
  assert.deepEqual(receipt.golden, { sprite: receipt.golden!.sprite, commit: a, checkpoint: golden.checkpoint });
  assert.deepEqual(receipt.toolchain, {
    nodeVersion: config.golden!.nodeVersion, claudeVersion: config.golden!.claudeVersion,
    runtimeDigest: golden.identity!.runtimeDigest, recipeVersion: golden.identity!.recipeVersion,
  });
  assert.deepEqual(receipt.commands, [{
    command: check, status: "passed", exitCode: 0, outputBytes: 8,
    outputDigest: createHash("sha256").update("out\nerr\n").digest("hex"),
  }]);
  assert.equal(receipt.outcome, "passed");
  assert.equal(receipt.deleted, true);
  assert.ok(receipt.finishedAt);
  assert.equal(sprites.has(name), false);
  assert.equal(host.ledger.get(name)?.state, "deleted");
  assert.equal(host.launches.active.has(name), false);
  assert.deepEqual(await session.close(), receipt);
});

test("the npm shell the guest installs reaches the check command environment", async t => {
  const { a, open, state, commands, inspect } = await project(t);
  state.execStdout = command => command.argv.includes("npm-shell") ? "installed" : inspect(command);
  const session = await open(a);
  await session.run({ command: check, phase: "setup", context: "setup" }, 5000);
  assert.deepEqual(commands.find(command => command.argv[0] === "make")!.env,
    { PATH: SPRITE_PATH, HOME: SPRITE_HOME, npm_config_script_shell: SPRITE_SCRIPT_SHELL });
  const receipt = await session.close();
  assert.equal(receipt.commands[0].phase, "setup");
});

test("a failing command reports its exit code and fails the receipt", async t => {
  const { a, open, state } = await project(t);
  state.streamExit = ({ argv }) => argv[0] === "make" ? 3 : 0;
  const session = await open(a);
  const result = await session.run({ command: check, context: "verification" }, 5000);
  assert.deepEqual([result.status, result.exitCode], ["failed", 3]);
  const receipt = await session.close();
  assert.equal(receipt.outcome, "failed");
  assert.equal(receipt.commands[0].exitCode, 3);
});

test("a command that outlives its timeout is interrupted even when kill leaves the socket open, and a dropped socket is lost", async t => {
  const { a, warm, open, state, host, sprites } = await project(t);
  await warm();
  const live = host.gate.status().liveCount;
  for (const [mode, outcome] of [["hang", "timed-out"], ["drop", "lost"]] as const) {
    state.streamExit = ({ argv }) => argv[0] === "make" ? mode : 0;
    const session = await open(a);
    const started = performance.now();
    const result = await session.run({ command: check, context: "verification" }, 200);
    assert.ok(performance.now() - started < 5000);
    assert.deepEqual([result.status, result.exitCode, result.outcome], ["interrupted", null, outcome]);
    assert.ok(result.reason!.includes(session.name));
    assert.ok(result.output.endsWith("\n" + result.reason));
    const again = await session.run({ command: { command: "other", args: [] }, context: "verification" }, 200);
    assert.deepEqual(again, result);
    const receipt = await session.close();
    assert.equal(receipt.outcome, outcome);
    assert.equal(receipt.reason, result.reason);
    assert.equal(receipt.commands.length, 1);
    assert.equal(receipt.commands[0].status, "interrupted");
    assert.equal(receipt.deleted, true);
    assert.equal(sprites.has(session.name), false);
    assert.equal(host.gate.status().liveCount, live);
  }
});

test("aborting the signal during a command stops it", async t => {
  const { a, open, state } = await project(t);
  state.streamExit = ({ argv }) => argv[0] === "make" ? "hang" : 0;
  const controller = new AbortController();
  const session = await open(a, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const result = await session.run({ command: check, context: "verification" }, 60_000);
  assert.equal(result.outcome, "stopped");
  assert.equal((await session.close()).outcome, "stopped");
});

test("a full Sprite budget holds the checks until the wait ends, then reports them unavailable without a record", async t => {
  const { warm, open, config, checkRecords, host } = await project(t);
  await warm();
  config.maxSprites = 1;
  const before = checkRecords().length;
  const started = performance.now();
  await assert.rejects(open(host.ledger.records()[0].golden!.commit), (error: unknown) => {
    assert.ok(error instanceof SpriteCheckUnavailable);
    assert.match(error.message, /^No Sprite was available for the checks within 1 second: /);
    assert.deepEqual(error.receipt.commands, []);
    assert.equal(error.receipt.outcome, "unavailable");
    assert.equal(error.receipt.sprite, undefined);
    assert.ok(error.receipt.finishedAt);
    return true;
  });
  assert.ok(performance.now() - started >= 250);
  assert.equal(checkRecords().length, before);
});

test("a hold that clears within the wait lets the checks run", async t => {
  const { warm, open, config, a, host } = await project(t);
  await warm();
  config.maxSprites = 1;
  setTimeout(() => { config.maxSprites = 32; }, 60);
  const session = await open(a);
  assert.equal(host.ledger.get(session.name)?.state, "live");
  await session.close();
});

test("a golden image lookup that returns after the wait ends reports the checks unavailable and forks nothing", async t => {
  const { warm, open, config, a, calls, checkRecords, golden } = await project(t, { holdPollMs: 10, holdTimeoutMs: 200 });
  await warm();
  config.maxSprites = 1;
  const ensure = golden.ensure.bind(golden);
  let lookups = 0, returned = false;
  let late: Promise<unknown> | undefined;
  golden.ensure = (...args) => {
    const result = ensure(...args);
    if (++lookups !== 2) return result;
    config.maxSprites = 32;
    const slow = new Promise<void>(resolve => setTimeout(resolve, 1000)).then(() => { returned = true; return result; });
    late = slow;
    return slow;
  };
  const forks = () => calls.filter(call => call.url.endsWith("/fork")).length;
  const before = { forks: forks(), records: checkRecords().length };
  await assert.rejects(open(a), (error: unknown) => {
    assert.ok(error instanceof SpriteCheckUnavailable);
    assert.match(error.message, /^No Sprite was available for the checks within 1 second: /);
    assert.deepEqual([error.receipt.outcome, error.receipt.sprite, error.receipt.commands], ["unavailable", undefined, []]);
    assert.ok(error.receipt.finishedAt);
    return true;
  });
  assert.deepEqual([lookups, returned], [2, false]);
  await late;
  assert.deepEqual({ forks: forks(), records: checkRecords().length }, before);
});

test("a host path or a credential in a command is refused before any Sprite is reserved", async t => {
  const { a, open, host, calls } = await project(t);
  for (const bad of [{ command: "cat", args: ["/etc/hosts"] }, { command: "make", args: ["--token=fm2_" + "a".repeat(32)] }]) {
    await assert.rejects(open(a, { commands: [bad] }), (error: unknown) => {
      assert.ok(error instanceof SpriteCheckUnavailable);
      assert.equal(error.receipt.outcome, "unavailable");
      assert.deepEqual(error.receipt.commands, []);
      assert.ok(!JSON.stringify(error).includes("fm2_"));
      return true;
    });
  }
  assert.equal(host.ledger.records().length, 0);
  assert.equal(calls.filter(call => call.method === "POST").length, 0);
});

test("a failed preparation retires the reservation and reports why", async t => {
  const { a, warm, open, state, host, checkRecords, sprites } = await project(t);
  await warm();
  state.forkErrors.push(400);
  await assert.rejects(open(a), (error: unknown) => {
    assert.ok(error instanceof SpriteCheckUnavailable);
    assert.match(error.message, /HTTP 400/);
    assert.equal(error.receipt.outcome, "unavailable");
    return true;
  });
  assert.ok(checkRecords().every(record => record.state === "deleted"));
  assert.equal(host.launches.active.size, 0);
  assert.equal([...sprites.keys()].filter(name => host.ledger.get(name)?.owner.kind === "check").length, 0);
});

test("a Sprite that cannot be deleted stays retiring and the sweep deletes it later", async t => {
  const { a, open, state, host, sprites, config, api } = await project(t);
  const session = await open(a);
  assert.equal((await session.run({ command: check, context: "verification" }, 5000)).status, "passed");
  state.denyDelete = true;
  const receipt = await session.close();
  assert.equal(receipt.deleted, false);
  assert.equal(receipt.outcome, "passed");
  assert.equal(host.ledger.get(session.name)?.state, "retiring");
  assert.equal(sprites.has(session.name), true);
  assert.equal(host.launches.active.has(session.name), false);
  assert.equal(host.gate.status().liveCount, 2);
  state.denyDelete = false;
  await new SpriteSweep(config, host.ledger, api, host.ownerLabel).sweep();
  assert.equal(sprites.has(session.name), false);
  assert.equal(host.ledger.get(session.name)?.state, "deleted");
});

test("a check Sprite whose retirement cannot be saved stays counted until a later sweep deletes it", async t => {
  const { a, open, host, sprites, config, api } = await project(t);
  config.maxSprites = 2;
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel, Date.now, name => host.launches.active.has(name));
  const session = await open(a);
  const { name } = session;
  assert.equal((await session.run({ command: check, context: "verification" }, 5000)).status, "passed");
  await sweep.sweep();
  assert.equal(host.ledger.get(name)?.state, "live");
  assert.equal(sprites.has(name), true);

  const retire = host.ledger.retire.bind(host.ledger);
  host.ledger.retire = (...args) => {
    host.ledger.retire = retire;
    throw new Error("ledger write failed");
  };
  const receipt = await session.close();
  assert.equal(receipt.deleted, false);
  assert.equal(host.ledger.get(name)?.state, "live");
  assert.equal(sprites.has(name), true);
  assert.equal(host.launches.active.has(name), false);
  assert.equal(host.gate.status().liveCount, 2);

  await sweep.sweep();
  assert.equal(sprites.has(name), false);
  assert.equal(host.ledger.get(name)?.state, "deleted");
  assert.equal(host.gate.status().liveCount, 1);

  const next = await open(a);
  assert.equal(host.ledger.get(next.name)?.state, "live");
  assert.equal((await next.close()).deleted, true);
});

test("the sweep retires a check record no batch holds and keeps one in use", async t => {
  const { host, config, api } = await project(t);
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel, Date.now, name => host.launches.active.has(name));
  const left = host.gate.reserve({ kind: "check", checkId: "left" });
  const running = host.gate.reserve({ kind: "check", checkId: "running" });
  const member = host.gate.reserve({ kind: "team-member", runId: "run", memberId: "member" });
  assert.ok(left.admitted && running.admitted && member.admitted);
  host.launches.active.add(running.record.name);
  await sweep.sweep();
  assert.equal(host.ledger.get(left.record.name)?.state, "deleted");
  assert.equal(host.ledger.get(running.record.name)?.state, "creating");
  assert.equal(host.ledger.get(member.record.name)?.state, "creating");
});

test("steering during the golden image lookup reserves and forks nothing", async t => {
  const { a, warm, open, api, calls, checkRecords, host } = await project(t);
  await warm();
  const listCheckpoints = api.listCheckpoints.bind(api);
  let reach!: () => void, release!: () => void;
  const reached = new Promise<void>(resolve => { reach = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  api.listCheckpoints = async (...args) => {
    reach();
    await gate;
    return listCheckpoints(...args);
  };
  t.after(() => { api.listCheckpoints = listCheckpoints; });
  const forks = () => calls.filter(call => call.url.endsWith("/fork")).length;
  const before = { forks: forks(), records: checkRecords().length, live: host.gate.status().liveCount };
  const controller = new AbortController();
  const opening = open(a, { signal: controller.signal });
  await reached;
  controller.abort();
  release();
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof SpriteCheckUnavailable);
    assert.deepEqual([error.receipt.outcome, error.receipt.sprite, error.receipt.commands], ["stopped", undefined, []]);
    return true;
  });
  assert.deepEqual({ forks: forks(), records: checkRecords().length, live: host.gate.status().liveCount }, before);
});

test("recover retires a check record the host left behind and keeps one that is in use", async t => {
  const { checks, host } = await project(t);
  const left = host.gate.reserve({ kind: "check", checkId: "left" });
  const running = host.gate.reserve({ kind: "check", checkId: "running" });
  const member = host.gate.reserve({ kind: "team-member", runId: "run", memberId: "member" });
  assert.ok(left.admitted && running.admitted && member.admitted);
  host.ledger.markLive(left.record.name);
  host.launches.active.add(running.record.name);
  checks.recover();
  assert.equal(host.ledger.get(left.record.name)?.state, "retiring");
  assert.equal(host.ledger.get(running.record.name)?.state, "creating");
  assert.equal(host.ledger.get(member.record.name)?.state, "creating");
});

test("a command that exits is inspected before it returns: a changed working copy fails the receipt and keeps the exit status", async t => {
  const { b, open, guest, commands } = await project(t);
  const runs = () => commands.filter(command => command.argv[0] === "make").length;
  const clean = await open(b);
  assert.deepEqual(await clean.run({ command: check, phase: "setup", context: "setup" }, 5000), { status: "passed", exitCode: 0, output: "" });
  await clean.close();

  for (const [context, change, code, reason] of [
    ["setup", () => { guest.status = " M file\n"; }, "setup-changed-files", "Setup changed files in the check Sprite's working copy."],
    ["verification", () => { guest.head = "c".repeat(40); }, "verification-changed-files", "The check Sprite's HEAD changed during verification."],
  ] as const) {
    guest.status = "";
    const session = await open(b);
    change();
    const result = await session.run({ command: check, context }, 5000);
    assert.deepEqual(result, { status: "passed", exitCode: 0, output: "", changed: { code, reason } });
    const started = runs();
    const again = await session.run({ command: check, context }, 5000);
    assert.deepEqual([again.status, again.reason, runs()], ["interrupted", reason, started]);
    const receipt = await session.close();
    assert.deepEqual(receipt.commands.map(item => [item.status, item.exitCode]), [["passed", 0]]);
    assert.deepEqual([receipt.outcome, receipt.reason], ["failed", reason]);
  }
});

test("a Sprite lost while its working copy is inspected is a lost check that keeps the observed exit status", async t => {
  const { a, warm, open, state, host, sprites } = await project(t);
  await warm();
  const live = host.gate.status().liveCount;
  let forked = "";
  state.onFork = name => { forked = name; };
  state.streamExit = ({ argv }) => {
    if (argv[0] === "make") sprites.delete(forked);
    return 0;
  };
  const session = await open(a);
  const result = await session.run({ command: check, context: "verification" }, 5000);
  const reason = `The check Sprite ${session.name} was lost while its working copy was inspected after the command exited with status 0.`;
  assert.deepEqual(result, { status: "interrupted", exitCode: 0, output: "\n" + reason, outcome: "lost", reason });
  const receipt = await session.close();
  assert.deepEqual(receipt.commands.map(item => [item.status, item.exitCode]), [["interrupted", 0]]);
  assert.deepEqual([receipt.outcome, receipt.reason, receipt.deleted], ["lost", reason, true]);
  assert.equal(host.ledger.get(session.name)?.state, "deleted");
  assert.equal(host.gate.status().liveCount, live);
});

test("Sprite checks apply only to a golden project that is enabled for members and is not a replay", () => {
  const golden = { claudeVersion: "2.1.325", nodeVersion: "22.23.1" };
  const members = { projects: ["one"], roles: [] };
  assert.equal(spriteChecksEnabled({ golden, members }, { projectId: "one" }), true);
  assert.equal(spriteChecksEnabled(undefined, { projectId: "one" }), false);
  assert.equal(spriteChecksEnabled({ members }, { projectId: "one" }), false);
  assert.equal(spriteChecksEnabled({ golden }, { projectId: "one" }), false);
  assert.equal(spriteChecksEnabled({ golden, members }, { projectId: "two" }), false);
  assert.equal(spriteChecksEnabled({ golden, members }, { projectId: "one", replay: {} as never }), false);
});
