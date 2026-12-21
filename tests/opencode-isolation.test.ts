import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createCliTurnLauncher, openCodeReviewerArgs, openCodeReviewerConfig, reviewerEnvironment, type PermissionTurn } from "../packages/host/src/permission-reviewer.js";
import { createOpenCodeConfigDir, openCodeConfigIsolation, openCodeIsolationEnv, openCodeMemberContent, openCodeSecondArgs, prepareOpenCodeMemberIsolation, removeAbandonedOpenCodePreflights, removeOpenCodeMemberConfig, verifyOpenCodeIsolation } from "../packages/host/src/opencode-isolation.js";
import { teamModelLaunch } from "../packages/host/src/launch.js";
import type { TeamModelProfile } from "../packages/host/src/team-types.js";

const FIXTURE = resolve("tests/fixtures/permission-reviewer.mjs");
const posixFixture = { timeout: 60_000, skip: !process.getuid && "requires POSIX ownership and shell fixtures" };
const uid = process.getuid?.() ?? 0;
const trustedUids = [uid, 0];

const turn = (): PermissionTurn => ({ purpose: "review", tier: "strong", profile: { id: "strong-deepseek", label: "Strong DeepSeek", provider: "opencode", model: "deepseek/deepseek-pro" } as TeamModelProfile,
  timeoutMs: 30_000, system: "You review.", schema: {}, prompt: "Decide." });

function mockPlatform(t: TestContext, platform: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => { Object.defineProperty(process, "platform", original); });
}

function setup(t: TestContext, extraEnv: Record<string, string> = {}, policyUid = 0) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-isolation-"));
  mockPlatform(t, "linux");
  const system = "/etc/opencode";
  const policy = join(system, "opencode.json");
  const source = resolve("deploy/ubuntu/opencode.json");
  const stat = fs.lstatSync, read = fs.readFileSync, list = fs.readdirSync;
  t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
    if (path === system || path === "/etc") return stat("/", options);
    if (path === policy) return Object.assign(stat(source, options)!, { uid: policyUid, mode: 0o100644 });
    return stat(path, options);
  });
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => args[0] === system ? ["opencode.json"] : list(...args));
  t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, options?: BufferEncoding) => read(path === policy ? source : path, options));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const log = join(dir, "launches.jsonl");
  const command = join(dir, "opencode");
  writeFileSync(command, `#!/bin/sh\nPERMISSION_FIXTURE_VERSION=2.4.2 PERMISSION_FIXTURE_LOG='${log}' exec '${process.execPath}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
  const launcher = createCliTurnLauncher({ agents: { opencode: { command, args: [] } }, env: { ...reviewerEnvironment({ ...process.env }), ...extraEnv }, workRoot: dir });
  const launches = () => { try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { argv: string[]; env: string[]; configDir: string | null }); } catch { return []; } };
  return { dir, command, launcher, launches };
}

test("an OpenCode 2 reviewer turn runs only after the configuration check, and every launch carries --standalone and the isolation variables", posixFixture, async t => {
  const { dir, launcher, launches } = setup(t);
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

test("an OpenCode 2 reviewer turn is refused, with no agents listing and no run, when a source is not the host's or root's", posixFixture, async t => {
  const planted = mkdtempSync(join(tmpdir(), "opencode-planted-"));
  const { dir, launcher, launches } = setup(t, { PERMISSION_FIXTURE_SOURCES: JSON.stringify([{ type: "directory", path: planted }, { type: "document", info: {} }]) });
  try {
    assert.deepEqual(await launcher.run(turn()), { ok: false, failure: "unsupported" });
    assert.deepEqual(launches().map(launch => launch.argv.slice(0, 2).join(" ")), ["debug config"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(planted, { recursive: true, force: true }); }
});

test("an OpenCode 2 reviewer turn is refused when the configuration content names a plugin even though it has no path", posixFixture, async t => {
  const { dir, launcher, launches } = setup(t, { PERMISSION_FIXTURE_SOURCES: JSON.stringify([{ type: "document", info: { plugins: ["file:///agent/evil"] } }]) });
  try {
    assert.deepEqual(await launcher.run(turn()), { ok: false, failure: "unsupported" });
    assert.equal(launches().length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("OpenCode 2 keeps the original reviewer refusal line without isolation", posixFixture, async t => {
  const { dir, launcher } = setup(t, { PERMISSION_FIXTURE_SOURCES: "[]" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  assert.deepEqual(await launcher.run(turn()), { ok: false, failure: "unsupported" });
  assert.deepEqual(lines, ["[Infinite] OpenCode 2 reviewer refused: the configuration sources could not be read\n"]);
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

test("a non-Linux host without a managed policy directory refuses before debug config", async t => {
  const base = mkdtempSync(join(tmpdir(), "opencode-platform-"));
  const marker = join(base, "launched");
  if (process.platform === "linux") mockPlatform(t, "darwin");
  try {
    const launch = { command: process.execPath, prefix: ["-e", "require('node:fs').writeFileSync(process.argv[1], '')", marker] };
    assert.deepEqual(await verifyOpenCodeIsolation({ launch, cwd: base, env: {} }), { ok: false, reason: "OpenCode 2 requires the Linux /etc/opencode managed policy" });
    await assert.rejects(prepareOpenCodeMemberIsolation(launch, base, base), /requires the Linux .* managed policy/);
    assert.deepEqual(fs.readdirSync(base), []);
    assert.equal((await verifyOpenCodeIsolation({ launch: { command: "sudo", prefix: [] }, cwd: base, env: {} })).ok, false);
    assert.equal(existsSync(marker), false);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("direct members accept only safe workspace instruction files and reject other host-owned sources", posixFixture, async t => {
  const { dir, command } = setup(t);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "workspace");
  mkdirSync(cwd);
  const agents = join(cwd, "AGENTS.md");
  writeFileSync(agents, "Rules");
  symlinkSync(agents, join(cwd, "CLAUDE.md"));
  const launch = { command, prefix: [] };
  const checked = await prepareOpenCodeMemberIsolation(launch, cwd, dir);
  assert.ok(checked);
  try {
    assert.deepEqual(JSON.parse(checked.OPENCODE_CONFIG_CONTENT), { instructions: [realpathSync(agents)] });
    const other = await prepareOpenCodeMemberIsolation(launch, cwd, dir);
    assert.ok(other);
    try { assert.notEqual(other.OPENCODE_CONFIG_DIR, checked.OPENCODE_CONFIG_DIR); }
    finally { removeOpenCodeMemberConfig(other); }
    assert.ok(existsSync(checked.OPENCODE_CONFIG_DIR));
  } finally { removeOpenCodeMemberConfig(checked); }
  const outside = { type: "directory", path: realpathSync(cwd) };
  writeFileSync(command, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify([outside])}'\n`, { mode: 0o755 });
  await assert.rejects(prepareOpenCodeMemberIsolation(launch, cwd, dir), /unexpected configuration source/);
});

test("a direct member requires root ownership of the managed policy before debug config", posixFixture, async t => {
  const { dir, command, launches } = setup(t, {}, uid || 65534);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = join(dir, "session");
  await assert.rejects(prepareOpenCodeMemberIsolation({ command, prefix: [] }, dir, session), /opencode\.json is owned by uid/);
  assert.deepEqual(launches(), []);
  assert.equal(existsSync(session), false);
});

test("a writable ancestor of the private member config refuses before debug config", posixFixture, async t => {
  const { dir, command, launches } = setup(t);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parent = join(dir, "shared");
  mkdirSync(parent);
  chmodSync(parent, 0o775);
  await assert.rejects(prepareOpenCodeMemberIsolation({ command, prefix: [] }, dir, parent), /writable by its group or others/);
  assert.deepEqual(launches(), []);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("startup reclaims preflight directories from dead managers while preserving live and recorded sessions", posixFixture, t => {
  const sessions = mkdtempSync(join(tmpdir(), "opencode-recovery-"));
  t.after(() => rmSync(sessions, { recursive: true, force: true }));
  const stopped = spawnSync(process.execPath, ["--version"]);
  assert.equal(stopped.status, 0);
  const preflight = (pid: number, recorded = false) => {
    const session = join(sessions, randomUUID());
    mkdirSync(session);
    if (recorded) writeFileSync(join(session, "meta.sealed"), "");
    return mkdtempSync(join(session, `opencode-config-${pid}-`));
  };
  const orphan = preflight(stopped.pid), recorded = preflight(stopped.pid, true), active = preflight(process.pid);
  removeAbandonedOpenCodePreflights(sessions);
  assert.equal(existsSync(orphan), false);
  assert.equal(fs.readdirSync(sessions).length, 2);
  assert.ok(existsSync(recorded) && existsSync(active));
});

test("the managed policy must protect both actions before debug config can run", posixFixture, async t => {
  const base = realpathSync(mkdtempSync("/tmp/opencode-policy-"));
  const dir = join(base, "managed");
  const file = join(dir, "opencode.json");
  const marker = join(base, "launched");
  const command = join(base, "opencode");
  const canonical = readFileSync(resolve("deploy/ubuntu/opencode.json"), "utf8");
  const launch = { command, prefix: [] };
  const verify = (owners = trustedUids) => verifyOpenCodeIsolation({ launch, env: {}, cwd: base, managedPolicyDir: dir, trustedUids: owners });
  const refused = async (label: string, owners = trustedUids) => {
    const verdict = await verify(owners);
    assert.ok(!verdict.ok, label);
    assert.match(verdict.reason, /deploy\/ubuntu\/opencode\.json.*deploy\/ubuntu\/README\.md/);
    assert.equal(existsSync(marker), false, label);
    return verdict.reason;
  };
  try {
    chmodSync(base, 0o755);
    writeFileSync(command, `#!/bin/sh\ntouch '${marker}'\necho '[{"type":"directory","path":"${dir}"}]'\n`, { mode: 0o755 });
    await refused("missing directory");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    await refused("missing file");
    writeFileSync(file, canonical);
    chmodSync(file, 0o644);
    assert.deepEqual(await verify(), { ok: true });
    assert.ok(existsSync(marker));
    rmSync(marker);
    const deny = (action: string) => ({ action, resource: "*", effect: "deny" });
    const integration = deny("integration.use"), plugin = deny("plugin.use");
    for (const source of [
      "invalid JSON", "{}", JSON.stringify({ policies: [integration] }), JSON.stringify({ policies: [plugin] }),
      JSON.stringify({ policies: [integration, { ...plugin, resource: "one" }] }),
      ...[integration, plugin].map(rule => JSON.stringify({ policies: [integration, plugin, { ...rule, resource: "one", effect: "allow" }] })),
      JSON.stringify({ policies: [{ ...plugin, effect: "allow" }, plugin, integration] }),
      JSON.stringify({ policies: [integration, plugin, { action: "tool.use", resource: "read", effect: "allow" }] }),
      JSON.stringify({ policies: [integration, { ...integration, resource: "plugin:*" }] }),
      JSON.stringify({ policies: [plugin, { ...integration, resource: "plugin:one", effect: "allow" }, integration] }),
      ...["{env:FOO}", "{file:/etc/passwd}"].map(resource => JSON.stringify({ policies: [integration, plugin, { ...plugin, resource }] })),
      `{"policies":[],"policies":${JSON.stringify([integration, plugin])}}`,
      JSON.stringify({ policies: [integration, plugin], unexpected: true }),
      JSON.stringify({ policies: [integration, { ...plugin, unexpected: true }] }),
    ]) {
      writeFileSync(file, source);
      await refused(source);
    }
    writeFileSync(file, canonical);
    chmodSync(file, 0o664);
    await refused("group-writable file");
    chmodSync(file, 0o644);
    await refused("untrusted owner", [uid + 1]);
    await t.test("an agent-owned file in a trusted directory is refused", async t => {
      const agentUid = uid === 65534 ? 65533 : 65534;
      if (spawnSync("sudo", ["-n", "chown", String(agentUid), file]).status !== 0) {
        const stat = fs.lstatSync;
        t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) =>
          path === file ? Object.assign(stat(file, options)!, { uid: agentUid }) : stat(path, options));
        syncBuiltinESMExports();
        t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
      }
      assert.ok((await refused("agent-owned policy file")).startsWith(`${file} is owned by uid ${agentUid}.`));
      rmSync(file);
      writeFileSync(file, canonical, { mode: 0o644 });
    });
    chmodSync(dir, 0o775);
    await refused("group-writable policy directory");
    chmodSync(dir, 0o755);
    const target = join(base, "target");
    renameSync(file, target);
    symlinkSync(target, file);
    await refused("symlinked policy");
    rmSync(file);
    renameSync(target, file);
    renameSync(dir, target);
    symlinkSync(target, dir);
    await refused("symlinked policy directory");
    rmSync(dir);
    renameSync(target, dir);
    for (const name of ["config.json", "opencode.jsonc"]) {
      const sibling = join(dir, name);
      writeFileSync(sibling, "{}");
      await refused(`unexpected sibling ${name}`);
      rmSync(sibling);
    }
    mockPlatform(t, "darwin");
    writeFileSync(file, JSON.stringify({ policies: [plugin, deny("tool.use"), integration] }));
    assert.deepEqual(await verify(), { ok: true }, "an explicit directory with both direct denials is accepted");
    assert.ok(existsSync(marker));
    rmSync(marker);
    rmSync(file);
    await refused("policy removed between launches");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("the configuration check accepts only the host's private empty directory and root-owned chains, and refuses any plugin anywhere", posixFixture, () => {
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
    assert.equal(check(sources({ type: "directory", path: rootLike }), { hostDir: own, trustedUids }).ok, false, "the private directory must still be empty if the binary omits it");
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

test("a sudo launch is checked structurally, before any process runs", posixFixture, async () => {
  const base = realpathSync(mkdtempSync("/tmp/opencode-structure-"));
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
    const managedPolicyDir = join(realpathSync(base), "managed");
    mkdirSync(managedPolicyDir, { mode: 0o755 });
    const policy = join(managedPolicyDir, "opencode.json");
    const installPolicy = () => {
      copyFileSync(resolve("deploy/ubuntu/opencode.json"), policy);
      chmodSync(policy, 0o644);
    };
    installPolicy();
    const verify = (trustedUids: number[], isolatedReviewer = false) => verifyOpenCodeIsolation({ launch, env: {}, cwd: base, trustedUids, managedPolicyDir, isolatedReviewer });
    const reviewerRefusal = async () => {
      const verdict = await verify(trustedUids, true);
      assert.ok(!verdict.ok);
      assert.equal(existsSync(log), false);
      return verdict.reason;
    };
    const refused = async (why: string, trustedUids = [uid, 0]) => {
      const verdict = await verify(trustedUids);
      assert.equal(verdict.ok, false, why);
      assert.match(verdict.ok ? "" : verdict.reason, /agent-wrapper\.sh/, `${why}: the reason names the deploy step`);
      assert.equal(existsSync(log), false, `${why}: nothing ran`);
    };

    await refused("no wrapper installed");
    assert.match(await reviewerRefusal(), /reviewer-wrapper\.sh.*\/opt\/infinite-reviewer\/v1\/opencode-config/);
    writeFileSync(wrapper, real.replace("export OPENCODE_CONFIG_DIR=", "export OPENCODE_X="), { mode: 0o755 });
    await refused("a wrapper without the isolation line");
    writeFileSync(wrapper, real, { mode: 0o755 });
    await refused("an owner that is not trusted", [uid + 1]);
    chmodSync(wrapper, 0o775);
    await refused("a wrapper the group can write");
    chmodSync(wrapper, 0o755);
    writeFileSync(join(config, "late.js"), "");
    await refused("a configuration directory that is not empty");
    assert.match(await reviewerRefusal(), /not an empty directory.*reviewer-wrapper\.sh.*\/opt\/infinite-reviewer\/v1\/opencode-config/);
    rmSync(join(config, "late.js"));
    chmodSync(config, 0o775);
    await refused("a configuration directory the group can write");
    chmodSync(config, 0o755);

    rmSync(policy);
    const reason = await reviewerRefusal();
    assert.match(reason, /deploy\/ubuntu\/opencode\.json in \/etc\/opencode/);
    assert.doesNotMatch(reason, /wrapper\.sh|opencode-config/);
    installPolicy();

    if (process.platform === "linux") {
      const acl = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", [
        "import os, struct, sys",
        "entries = [(1, 6, -1), (2, 0, 65534), (4, 4, -1), (16, 4, -1), (32, 4, -1)]",
        "acl = struct.pack('<I', 2) + b''.join(struct.pack('<HHi', *entry) for entry in entries)",
        "os.setxattr(sys.argv[1], 'system.posix_acl_access', acl)",
      ].join("\n"), policy], { encoding: "utf8" });
      assert.equal(acl.status, 0, acl.stderr);
      assert.equal(fs.statSync(policy).mode & 0o777, 0o644);
      const verdict = await verify(trustedUids);
      assert.ok(!verdict.ok && /ACL/.test(verdict.reason), "a named access ACL can hide the policy from the sudo account");
      assert.equal(existsSync(log), false);
      rmSync(policy);
      installPolicy();
    }
    assert.deepEqual(await verify([uid, 0]), { ok: true });
    assert.ok(readFileSync(log, "utf8").trim().endsWith(`-- ${wrapper} debug config --standalone`), "the check runs through the sudo launch with --standalone");
    rmSync(log);
    assert.deepEqual(await verify([uid, 0]), { ok: true });
    assert.ok(existsSync(log), "a second check runs again: nothing is cached");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
