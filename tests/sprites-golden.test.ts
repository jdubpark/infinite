import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GoldenSprites, goldenKey } from "../packages/host/src/sprites/golden.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { CODEX_EXEC_ARGV, SPRITE_CODEX, SPRITE_HOME, SPRITE_PATH, SPRITE_SCRIPT_SHELL, SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { MemberImages } from "../packages/host/src/sprites/member-source.js";
import type { TeamCommand } from "../packages/host/src/team-types.js";
import { commit, git, setup } from "./fixtures/sprite-collect.js";
import { fixture, image, publicOnly, request, token } from "./sprite-launch-fake.js";

test("a release without Git sends only runtime files and pinned native dependencies and invalidates the image on a host upgrade", async t => {
  const { installation, streams, build, host, calls } = await fixture(t);
  assert.equal(existsSync(join(installation, ".git")), false);
  const pkg = join(installation, "packages/host");
  const runner = join(pkg, "dist/sprites/runner.js");
  for (const path of [".npmrc", "packages/host/.env", "packages/host/dist/.env", "packages/host/dist/runner.js.map"])
    writeFileSync(join(installation, path), token);
  const first = await build();
  const { command, bytes } = streams[0];
  assert.equal(command.user, "root");
  assert.ok(command.argv.includes(createHash("sha256").update(bytes).digest("hex")));
  const archive = (args: string[]) => execFileSync("tar", args, { input: bytes, encoding: "utf8" });
  const files = archive(["-tzf", "-"]).trim().split("\n");
  for (const path of ["dist/sprites/runner.js", "dist/team-entry.js", "dist/team-report.js", "package.json", "node_modules/zod/index.js"])
    assert.ok(files.includes("packages/host/" + path));
  const contents = archive(["-xzOf", "-"]);
  publicOnly(contents);
  assert.ok(!contents.includes(installation));
  const pins = JSON.parse(archive(["-xzOf", "-", "native/package-lock.json"])).packages;
  const lock = JSON.parse(readFileSync(join(installation, "package-lock.json"), "utf8")).packages;
  assert.deepEqual(Object.keys(pins).sort(), ["", "node_modules/node-addon-api", "node_modules/node-pty"]);
  for (const name of ["node_modules/node-pty", "node_modules/node-addon-api"]) {
    assert.equal(pins[name].version, lock[name].version);
    assert.equal(pins[name].integrity, lock[name].integrity);
  }
  writeFileSync(runner, "export const upgraded = true;");
  const next = await new GoldenSprites(host, installation).ensure(image, () => Readable.from(["bundle"]));
  assert.equal(next.status, "ready");
  assert.notEqual(next.name, first);
  symlinkSync(join(installation, ".npmrc"), join(pkg, "dist/other.js"));
  await assert.rejects(new GoldenSprites(host, installation).ensure(image, () => assert.fail()), /runtime archive/);
  assert.equal(calls.filter(call => call.method === "POST" && call.url === "/v1/sprites").length, 2);
});

test("the Sprite rejects a mismatched digest before unpacking or checkpointing the runtime", async t => {
  const { build, state, dir, streams, calls, reopen } = await fixture(t);
  const destination = join(dir, "unpacked");
  state.streamExit = ({ user, argv: [file, ...args] }, bytes) => {
    assert.equal(user, "root");
    const digest = createHash("sha256").update(bytes).digest("hex");
    assert.equal(args.at(-2), digest);
    const result = spawnSync(file, [...args.slice(0, -2), "0".repeat(64), destination], { input: bytes, cwd: dir });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    return result.status;
  };
  await assert.rejects(build(), /runtime verification failed with exit status 1/);
  assert.equal(existsSync(destination), false);
  assert.equal(streams.length, 1);
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a runtime update before first use or after preparation blocks a build or cached fork until restart", async t => {
  const { host, installation, golden, config, calls, dir, key } = await fixture(t);
  const file = join(installation, "packages/host/dist/sprites/runner.js");
  const change = () => writeFileSync(file, readFileSync(file, "utf8") + "\n");
  await host.gate.refresh();
  change();
  await assert.rejects(golden.ensure(image, () => assert.fail()), /restart the host/);
  assert.equal(host.ledger.records().length, 0);
  const restarted = new GoldenSprites(host, installation, config.golden);
  const built = await restarted.ensure(image, () => Readable.from(["bundle"]));
  assert.equal(built.status, "ready");
  change();
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key), {
    assertRuntime: source => restarted.assertCurrent(source),
  });
  const result = await launches.launch(request(built.name));
  assert.equal(result.status, "failed");
  assert.match(result.reason, /restart the host/);
  assert.ok(!calls.some(call => call.url.endsWith("/fork")));
  await assert.rejects(new GoldenSprites(host, installation, config.golden).assertCurrent(built.name), /runtime compatibility/);
});

test("members bundle their assigned project base through the prefix with no lockfile and rerun only configured setup", async t => {
  const { run, member, base } = setup(t);
  const { host, golden, config, dir, commands, state } = await fixture(t);
  const service = { ...host, config, golden };
  await host.gate.refresh();
  writeFileSync(join(member.cwd, "tracked"), "replacement");
  const later = commit(member.cwd);
  const prefix = { command: "/bin/sh", args: ["-ec", 'touch "$1"; shift; exec "$@"', "prefix", join(dir, "prefix")] };
  const images = new MemberImages();
  const guest = join(dir, "checkout");
  const shell = join(dir, "tools/bin/sh");
  mkdirSync(guest);
  git(guest, "init", "-q");
  state.streamExit = ({ user, argv: [file, ...args], cwd }, bytes) => {
    if (user === "root") return 0;
    assert.equal(cwd, SPRITE_WORK);
    execFileSync(file, args, { cwd: guest, input: bytes, stdio: "pipe" });
    return 0;
  };
  state.execStdout = ({ argv: [file, ...args], cwd }) => {
    if (cwd !== SPRITE_WORK || args.at(-1) !== SPRITE_SCRIPT_SHELL) return "";
    return execFileSync(file, [...args.slice(0, -1), shell], { cwd: guest, encoding: "utf8" });
  };
  state.execExit = ({ argv: [file, ...args], cwd }) => {
    if (cwd !== SPRITE_WORK || args.at(-1) === SPRITE_SCRIPT_SHELL) return 0;
    const result = spawnSync(file, args, { cwd: guest, timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return result.status!;
  };
  async function ready(command?: TeamCommand) {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const result = images.image(service, run, member, cwd => assert.equal(cwd, member.cwd), prefix, command);
      if (result) {
        assert.equal(result.status, "ready");
        assert.equal(result.commit, base);
        return result;
      }
      await delay(10);
    }
    assert.fail("The image did not settle");
  }
  const plain = await ready();
  assert.equal(git(guest, "rev-parse", "HEAD"), base);
  assert.equal(git(member.cwd, "rev-parse", "HEAD"), later);
  assert.ok(existsSync(join(dir, "prefix")));
  assert.equal(readFileSync(join(guest, "tracked"), "utf8"), "original");
  assert.ok(!existsSync(join(guest, "package-lock.json")));
  assert.ok(!existsSync(shell));
  assert.ok(!commands.some(cmd => cmd.cwd === SPRITE_WORK && cmd.argv[0] === "npm"));
  const command = { command: "sh", args: ["-ec", 'printf %s "$1" > ignored', "prepare", "two words"] };
  const prepared = await ready(command);
  assert.notEqual(prepared.key, plain.key);
  assert.deepEqual(await ready(command), prepared);
  const steps = commands.filter(cmd => cmd.argv[0] === command.command);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].user, "agent");
  assert.equal(steps[0].cwd, SPRITE_WORK);
  assert.deepEqual(steps[0].argv, ["sh", ...command.args]);
  assert.deepEqual(steps[0].env, { HOME: SPRITE_HOME, PATH: SPRITE_PATH });
  assert.equal(readFileSync(join(guest, "ignored"), "utf8"), "two words");
  await assert.rejects(ready({ command: "touch", args: ["untracked"] }), /project checkout check failed/);
  assert.equal(host.ledger.records().at(-1)?.state, "retiring");
});

test("the Infinite checkout installs its npm shell and uses it for configured setup", async t => {
  const { host, golden, dir, key, commands, streams, state } = await fixture(t);
  const checkout = join(dir, "checkout");
  const script = "scripts/cloud-check/npm-shell.sh";
  const target = join(dir, "tools/bin/sh");
  mkdirSync(join(checkout, "scripts/cloud-check"), { recursive: true });
  for (const file of [script, "package.json", "package-lock.json"])
    copyFileSync(new URL("../" + file, import.meta.url), join(checkout, file));
  git(checkout, "init", "-q");
  const head = commit(checkout);
  state.execStdout = ({ argv: [file, ...args], cwd }) => {
    if (file !== "/bin/sh" || cwd !== SPRITE_WORK || args.at(-1) !== SPRITE_SCRIPT_SHELL) return "";
    return execFileSync(file, [...args.slice(0, -1), target], { cwd: checkout, encoding: "utf8" });
  };
  await host.gate.refresh();
  const result = await golden.ensure({ projectId: "infinite", commit: head, setup: { command: "npm", args: ["ci"] }, setupDigest: "a".repeat(64) },
    () => Readable.from([execFileSync("git", ["bundle", "create", "-", "HEAD"], { cwd: checkout })]));
  assert.equal(result.status, "ready");
  assert.deepEqual(readFileSync(target), readFileSync(join(checkout, script)));
  assert.equal(realpathSync(join(dir, "tools/t")), realpathSync(checkout));
  const steps = commands.filter(cmd => cmd.argv[0] === "npm" && cmd.cwd === SPRITE_WORK);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].user, "agent");
  assert.deepEqual(steps[0].argv, ["npm", "ci"]);
  assert.deepEqual(steps[0].env, { HOME: SPRITE_HOME, PATH: SPRITE_PATH, npm_config_script_shell: SPRITE_SCRIPT_SHELL });
  state.execExit = ({ argv: [file, ...args] }) => file === "/usr/bin/test" ? spawnSync(file, [args[0], target]).status! : 0;
  const launch = request(result.name);
  launch.seed.baseCommit = head;
  const launches = new SpriteLaunches(host, new SpriteLaunchStore(dir, key));
  assert.equal((await launches.launch(launch)).status, "started");
  const written = streams.find(({ command }) => command.argv.at(-1)?.endsWith("/launch.json"));
  assert.ok(written);
  assert.equal(JSON.parse(written.bytes.toString()).env.npm_config_script_shell, SPRITE_SCRIPT_SHELL);
});

test("a setup command with a private path or credential never reserves a Sprite", async t => {
  const { host, golden, calls } = await fixture(t);
  await host.gate.refresh();
  const before = calls.length;
  for (const arg of ["--config=/fixture/private", token]) {
    const input = { ...image, setup: { command: "make", args: [arg] }, setupDigest: "a".repeat(64) };
    await assert.rejects(golden.ensure(input, () => assert.fail("unexpected bundle")), /host path|private credentials/);
  }
  assert.equal(calls.length, before);
  assert.deepEqual(host.ledger.records(), []);
});

test("project setup failure reports only the step and exit status and retires the golden", async t => {
  const { host, golden, state, calls, reopen } = await fixture(t);
  await host.gate.refresh();
  state.execExit = command => command.argv[0] === "make" ? 18 : 0;
  const input = { ...image, setup: { command: "make", args: ["prepare"] }, setupDigest: "a".repeat(64) };
  await assert.rejects(golden.ensure(input, () => Readable.from(["bundle"])), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Sprite golden project setup failed with exit status 18");
    publicOnly(error.stack);
    return true;
  });
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a failed host publish stops the golden before the dependency probe and checkpoint", async t => {
  const { build, commands, calls, state } = await fixture(t);
  state.execExit = command => command.argv.some(arg => arg.includes("check_permissions /opt/infinite")) ? 1 : 0;
  await assert.rejects(build(), /host publish failed with exit status 1/);
  const publish = commands.at(-1)!;
  assert.equal(publish.user, "root");
  assert.ok(!commands.some(cmd => cmd.argv.includes("--no-global-search-paths")));
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
});

test("the golden permission check rejects world-writable and build-user-owned directories", async t => {
  const { build, commands, dir } = await fixture(t);
  await build();
  const publish = commands.find(cmd => cmd.argv[3]?.includes("check_permissions /opt/infinite"));
  assert.ok(publish);
  const definition = publish.argv[3].match(/check_permissions\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(definition);
  const inspect = (path: string) => spawnSync("/bin/sh", [
    "-eu", "-c", definition + '\ncheck_permissions "$1" -maxdepth 0', "permissions", path,
  ], { encoding: "utf8" });
  const root = inspect("/");
  assert.equal(root.status, 0, root.stderr);
  assert.equal(lstatSync("/tmp").uid, 0);
  assert.equal(lstatSync("/tmp").mode & 0o6002, 0o002);
  assert.equal(inspect("/tmp").status, 1);
  assert.notEqual(lstatSync(dir).uid, 0);
  assert.equal(inspect(dir).status, 1);
});

test("a failed agent lockdown keeps the image out of the checkpoint list and reports only the step and exit status", async t => {
  const { build, host, reopen, calls, state } = await fixture(t);
  state.execExit = command => command.argv.some(arg => arg.endsWith("/sandbox.js")) ? 7 : 0;
  await assert.rejects(build(), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /management API lockdown failed with exit status 7/);
    publicOnly(error.stack);
    return true;
  });
  assert.equal(calls.some(call => call.url.endsWith("/checkpoint")), false);
  assert.equal(host.launches.active.size, 0);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a canceled build releases its reservation to cleanup and does not open a bundle", async t => {
  const { host, state, reopen, golden } = await fixture(t);
  await host.gate.refresh();
  const controller = new AbortController();
  state.execExit = () => { controller.abort(new Error(token)); return 0; };
  let opened = false;
  await assert.rejects(golden.ensure(image, () => {
    opened = true;
    return Readable.from([]);
  }, controller.signal), error => {
    assert.ok(error instanceof Error);
    publicOnly(error.stack);
    return true;
  });
  assert.equal(opened, false);
  assert.equal(host.launches.active.size, 0);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("the host leaves an unowned cached golden in the ledger and refuses to mutate or replace it", async t => {
  const { build, host, calls, sprites, reopen, golden } = await fixture(t);
  const name = await build();
  sprites.get(name)!.labels = [];
  const prior = calls.length;
  await assert.rejects(golden.ensure(image, () => assert.fail("unexpected bundle")), /owner label/);
  assert.ok(calls.slice(prior).every(call => call.method === "GET"));
  assert.deepEqual(reopen().ledger.records().map(record => [record.name, record.state]), [[name, "live"]]);
  assert.equal(host.launches.active.size, 0);
});

test("a transient stop failure retries without repeating the checkpoint or enabling auto idle", async t => {
  const { build, state, calls, api } = await fixture(t);
  state.stopErrors.push(503, 429);
  const name = await build();
  const source = await api.getSprite(name);
  assert.equal(source?.status, "stopped");
  assert.equal(source.autoIdle, false);
  assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
  assert.deepEqual(calls.filter(call => call.url.endsWith("/stop")).map(call => call.body), Array(3).fill({ cold: true }));
});

test("the host cannot activate a checkpoint when the stop stream ends before confirmation", async t => {
  const { build, state, reopen } = await fixture(t);
  state.stopEvent = { type: "sprite_status", status: "stopping", data: token };
  await assert.rejects(build(), /golden stop failed/);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

test("a warm stop event cannot confirm a cold golden stop", async t => {
  const { build, state, reopen } = await fixture(t);
  state.stopEvent = { type: "sprite_stopped", status: "warm_stopped" };
  await assert.rejects(build(), /golden stop failed/);
  assert.deepEqual(reopen().ledger.records().map(record => record.state), ["retiring"]);
});

const codexVersion = "0.177.1";
const withoutCodexKey = "a2d4382266fc4269dafd25c8c6f2c881fe055d61627350a34ff2006876fac427";

test("a configured Codex version installs the CLI as the agent user after the Claude steps and before agy", async t => {
  const { host, installation, config, commands } = await fixture(t);
  await host.gate.refresh();
  const golden = new GoldenSprites(host, installation, { ...config.golden!, codexVersion });
  const result = await golden.ensure({ ...image, agy: { version: "1.5.30", installer: ["install-agy", "{version}"] } }, () => Readable.from(["golden-bundle"]));
  assert.equal(result.status, "ready");
  const at = (match: (argv: string[]) => boolean) => commands.findIndex(command => match(command.argv));
  const claude = at(argv => argv.includes("claude") && argv.includes(image.claudeVersion) && argv[0] === "/bin/sh");
  const install = at(argv => argv.includes("@openai/codex@" + codexVersion));
  const check = at(argv => argv.includes(SPRITE_CODEX) && argv.includes(codexVersion));
  const agy = at(argv => argv[0] === "install-agy");
  assert.ok(claude >= 0 && claude < install && install < check && check < agy);
  assert.deepEqual(commands[install].argv, ["npm", "install", "-g", "--prefix", SPRITE_HOME + "/.local", "@openai/codex@" + codexVersion]);
  assert.equal(commands[install].user, "agent");
  assert.equal(commands[check].user, "agent");
  assert.equal(commands[check].argv.at(-2), SPRITE_CODEX);
  assert.equal(commands[check].argv.at(-1), codexVersion);
  assert.deepEqual(CODEX_EXEC_ARGV, [SPRITE_CODEX, "exec-server", "--listen", "stdio"]);
  assert.equal(SPRITE_CODEX, SPRITE_HOME + "/.local/bin/codex");
});

test("without a Codex version the build mentions no Codex install", async t => {
  const { build, commands } = await fixture(t);
  await build();
  const text = JSON.stringify(commands);
  assert.ok(!text.includes("@openai/codex"));
  assert.ok(!text.includes(SPRITE_CODEX));
});

test("the Codex version changes the golden key and an unset version keeps the earlier key", () => {
  const pinned = { ...image, runtimeDigest: "a".repeat(64) };
  assert.equal(goldenKey(pinned), withoutCodexKey);
  const withCodex = goldenKey({ ...pinned, codexVersion });
  assert.notEqual(withCodex, withoutCodexKey);
  assert.notEqual(goldenKey({ ...pinned, codexVersion: "0.177.2" }), withCodex);
  assert.throws(() => goldenKey({ ...pinned, codexVersion: "latest" }));
});
