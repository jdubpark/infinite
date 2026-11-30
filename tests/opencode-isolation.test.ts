import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCliTurnLauncher, openCodeReviewerArgs, openCodeReviewerConfig, reviewerEnvironment, type PermissionTurn } from "../packages/host/src/permission-reviewer.js";
import { createOpenCodeConfigDir, openCodeConfigIsolation, openCodeIsolationEnv, openCodeMemberContent, openCodeSecondArgs, verifyOpenCodeIsolation } from "../packages/host/src/opencode-isolation.js";
import { teamModelLaunch } from "../packages/host/src/launch.js";
import type { TeamModelProfile } from "../packages/host/src/team-types.js";

const FIXTURE = resolve("tests/fixtures/permission-reviewer.mjs");
const uid = process.getuid!();
const trustedUids = [uid, 0];

const turn = (): PermissionTurn => ({ purpose: "review", tier: "strong", profile: { id: "strong-deepseek", label: "Strong DeepSeek", provider: "opencode", model: "deepseek/deepseek-pro" } as TeamModelProfile,
  timeoutMs: 30_000, system: "You review.", schema: {}, prompt: "Decide." });

function setup(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-isolation-"));
  const log = join(dir, "launches.jsonl");
  const command = join(dir, "opencode");
  writeFileSync(command, `#!/bin/sh\nPERMISSION_FIXTURE_VERSION=2.4.2 PERMISSION_FIXTURE_LOG='${log}' exec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
  const launcher = createCliTurnLauncher({ agents: { opencode: { command, args: [] } }, env: { ...reviewerEnvironment({ ...process.env }), ...extraEnv }, workRoot: dir });
  const launches = () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { argv: string[]; env: string[]; configDir: string | null }); } catch { return []; } };
  return { dir, launcher, launches };
}

test("an OpenCode 2 reviewer turn runs only after the configuration check, and every launch carries --standalone and the isolation variables", { timeout: 60_000 }, async () => {
  const { dir, launcher, launches } = setup();
  try {
    const outcome = await launcher.run(turn());
    assert.equal(outcome.ok, true);
    const argvs = launches().map(launch => launch.argv);
    assert.deepEqual(argvs.map(argv => argv.slice(0, argv.indexOf("--standalone")).join(" ")), ["debug config", "debug agents", "run"]);
    for (const launch of launches()) {
      assert.ok(launch.argv.includes("--standalone"), `${launch.argv.join(" ")} carries --standalone`);
      assert.ok(launch.configDir?.startsWith(realpathSync(dir)) || launch.configDir?.startsWith(dir), "the configuration directory is the host's own");
      for (const name of ["OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_DISABLE_CLAUDE_CODE"]) assert.ok(launch.env.includes(name), `${name} reaches ${launch.argv[0]}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an OpenCode 2 reviewer turn is refused, with no agents listing and no run, when a source is not the host's or root's", { timeout: 60_000 }, async () => {
  const planted = mkdtempSync(join(tmpdir(), "opencode-planted-"));
  const { dir, launcher, launches } = setup({ PERMISSION_FIXTURE_SOURCES: JSON.stringify([{ type: "directory", path: planted }, { type: "document", info: {} }]) });
  try {
    assert.deepEqual(await launcher.run(turn()), { ok: false, failure: "unsupported" });
    assert.deepEqual(launches().map(launch => launch.argv.slice(0, 2).join(" ")), ["debug config"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(planted, { recursive: true, force: true }); }
});

test("an OpenCode 2 reviewer turn is refused when the configuration content names a plugin even though it has no path", { timeout: 60_000 }, async () => {
  const { dir, launcher, launches } = setup({ PERMISSION_FIXTURE_SOURCES: JSON.stringify([{ type: "document", info: { plugins: ["file:///agent/evil"] } }]) });
  try {
    assert.deepEqual(await launcher.run(turn()), { ok: false, failure: "unsupported" });
    assert.equal(launches().length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every version 2 builder puts --standalone in the launch", () => {
  assert.deepEqual(openCodeIsolationEnv("/config"), { OPENCODE_CONFIG_DIR: "/config", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" });
  assert.deepEqual(openCodeSecondArgs(["run"], ["--standalone", "--format", "json"]), ["run", "--standalone", "--format", "json"]);
  assert.ok(openCodeReviewerArgs({ profile: { id: "x", label: "X", provider: "opencode", model: "a/b" } as TeamModelProfile, prompt: "p" }, 2).includes("--standalone"));
  const scout = { id: "scout", label: "Scout", provider: "opencode", model: "example/scout" } as TeamModelProfile;
  const wrapper = ["-n", "-H", "-u", "infinite-agent", "--", "/usr/local/libexec/infinite/opencode"];
  assert.ok(teamModelLaunch({ command: "/usr/bin/sudo", args: wrapper }, scout, 2).args.includes("--standalone"));
  assert.ok(!teamModelLaunch({ command: "/usr/bin/sudo", args: wrapper }, scout, 1).args.includes("--standalone"));
  assert.ok(!/"plugins?"/.test(openCodeReviewerConfig("s", 2)));
});

test("the configuration check accepts only the host's private empty directory and root-owned chains, and refuses any plugin anywhere", () => {
  const base = mkdtempSync(join(tmpdir(), "opencode-trust-"));
  try {
    const own = createOpenCodeConfigDir(base);
    const sources = (...entries: unknown[]) => `log line\n${JSON.stringify(entries, null, 2)}\n`;
    const check = (stdout: string, extra: Parameters<typeof openCodeConfigIsolation>[1] = {}) => openCodeConfigIsolation(stdout, { trustedUids: [], ...extra });
    assert.equal(check(sources({ type: "directory", path: own }, { type: "document", info: { instructions: ["a"], plugins: [] } }), { hostDir: own, content: [{ plugins: [], instructions: ["a"] }] }).ok, true, "key order does not matter");
    assert.equal(check(sources({ type: "directory", path: own }), { hostDir: own, trustedUids: [] }).ok, true, "the host's own directory needs no trusted uid");
    assert.equal(check(sources({ type: "directory", path: own })).ok, false, "a directory the host did not create, owned by an untrusted uid");

    const rootLike = join(base, "managed");
    mkdirSync(rootLike, { mode: 0o755 });
    chmodSync(rootLike, 0o755);
    chmodSync(base, 0o755);
    assert.equal(check(sources({ type: "directory", path: rootLike }), { trustedUids }).ok, true, "a directory owned by a trusted uid with no group or other write bit");
    chmodSync(rootLike, 0o775);
    assert.equal(check(sources({ type: "directory", path: rootLike }), { trustedUids }).ok, false, "group-writable");
    chmodSync(rootLike, 0o755);
    chmodSync(base, 0o777);
    assert.equal(check(sources({ type: "directory", path: rootLike }), { trustedUids }).ok, false, "a writable ancestor");
    chmodSync(base, 0o755);

    writeFileSync(join(own, "late.js"), "");
    assert.equal(check(sources({ type: "directory", path: own }), { hostDir: own }).ok, false, "the host directory is not empty");
    rmSync(join(own, "late.js"));
    chmodSync(own, 0o755);
    assert.equal(check(sources({ type: "directory", path: own }), { hostDir: own }).ok, false, "the host directory is readable by others");
    chmodSync(own, 0o700);

    assert.equal(check(sources({ type: "document", info: { plugins: ["x"] } }), { hostDir: own }).ok, false, "a plugin in a document without a path");
    assert.equal(check(sources({ type: "document", info: { plugin: "x" } }), { hostDir: own }).ok, false, "the legacy key");
    assert.equal(check(sources({ type: "directory", path: join(base, "absent") }), { hostDir: own }).ok, false, "a path that cannot be inspected");
    assert.equal(check(sources({ type: "file", path: own }), { hostDir: own }).ok, false, "an unknown entry type");
    const host = { instructions: ["/work/AGENTS.md"] };
    assert.equal(check(sources({ type: "directory", path: own }, { type: "document", info: { username: "w", instructions: ["/etc/hostname"] } }), { hostDir: own, content: [host] }).ok, false, "a well-known document the host did not pass");
    assert.equal(check(sources({ type: "document", integrationID: "https://example.test", info: host }), { hostDir: own, content: [host] }).ok, false, "an integration key on an otherwise equal document");
    assert.equal(check(sources({ type: "document", info: host }, { type: "document", info: host }), { hostDir: own, content: [host] }).ok, false, "two documents without a path");
    assert.equal(check(sources({ type: "document", info: host }), { hostDir: own }).ok, false, "no document without a path is expected");
    assert.equal(check(sources({ type: "document", info: host }), { hostDir: own, content: [host] }).ok, true);
    assert.equal(check(sources({ type: "document", info: { instructions: ["/work/AGENTS.md", "/work/CLAUDE.md"] } }), { hostDir: own, content: openCodeMemberContent("/work") }).ok, true, "the wrapper's instructions document");
    assert.equal(check(sources({ type: "document", info: { instructions: ["/etc/hostname"] } }), { hostDir: own, content: openCodeMemberContent("/work") }).ok, false);
    assert.equal(check("not json", { hostDir: own }).ok, false);
    assert.equal(check("[]", { hostDir: own }).ok, false, "no sources is not a verdict");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("a sudo launch is checked structurally, before any process runs", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "opencode-structure-"));
  try {
    chmodSync(base, 0o755);
    const libexec = join(base, "libexec");
    const config = join(libexec, "opencode-config");
    mkdirSync(config, { recursive: true });
    for (const directory of [libexec, config]) chmodSync(directory, 0o755);
    const wrapper = join(libexec, "opencode");
    const real = readFileSync(resolve("deploy/ubuntu/agent-wrapper.sh"), "utf8").replaceAll("/usr/local/libexec/infinite", libexec);
    const log = join(base, "sudo.log");
    const sudo = join(base, "sudo");
    writeFileSync(sudo, `#!/bin/sh\necho "$@" >> '${log}'\ncat '${join(base, "sources.json")}'\n`, { mode: 0o755 });
    writeFileSync(join(base, "sources.json"), JSON.stringify([{ type: "directory", path: config }]));
    const launch = { command: sudo, prefix: ["-n", "-H", "-u", "infinite-agent", "--", wrapper] };
    const verify = (trustedUids: number[]) => verifyOpenCodeIsolation({ launch, env: {}, cwd: base, trustedUids });
    const refused = async (why: string, trustedUids = [uid, 0]) => {
      const verdict = await verify(trustedUids);
      assert.equal(verdict.ok, false, why);
      assert.match(verdict.ok ? "" : verdict.reason, /agent-wrapper\.sh/, `${why}: the reason names the deploy step`);
      assert.equal(existsSync(log), false, `${why}: nothing ran`);
    };

    await refused("no wrapper installed");
    writeFileSync(wrapper, real.replace("export OPENCODE_CONFIG_DIR=", "export OPENCODE_X="), { mode: 0o755 });
    await refused("a wrapper without the isolation line");
    writeFileSync(wrapper, real, { mode: 0o755 });
    await refused("an owner that is not trusted", [uid + 1]);
    chmodSync(wrapper, 0o775);
    await refused("a wrapper the group can write");
    chmodSync(wrapper, 0o755);
    writeFileSync(join(config, "late.js"), "");
    await refused("a configuration directory that is not empty");
    rmSync(join(config, "late.js"));
    chmodSync(config, 0o775);
    await refused("a configuration directory the group can write");
    chmodSync(config, 0o755);

    assert.deepEqual(await verify([uid, 0]), { ok: true });
    assert.ok(readFileSync(log, "utf8").trim().endsWith(`-- ${wrapper} debug config --standalone`), "the check runs through the sudo launch with --standalone");
    rmSync(log);
    assert.deepEqual(await verify([uid, 0]), { ok: true });
    assert.ok(existsSync(log), "a second check runs again: nothing is cached");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
