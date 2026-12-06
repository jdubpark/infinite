import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { openCodeConfigIsolation, openCodeIsolationEnv, openCodeMemberContent, openCodeSecondArgs, parseOpenCodeConfigSources, prepareOpenCodeMemberIsolation, removeOpenCodeMemberConfig, verifyOpenCodeIsolation, createOpenCodeConfigDir } from "../packages/host/src/opencode-isolation.js";
import { openCodeReviewerConfig } from "../packages/host/src/permission-reviewer.js";

const RELEASE = { version: "2.4.2", sha256: "452912288f934d1771bd5bd0d8611ba3a6adc3db3ac3333c37facf373770ba66", url: "https://github.com/anomalyco/opencode/releases/download/v2.4.2/opencode-linux-x64.tar.gz" };

async function binary(cache: string): Promise<string> {
  const executable = join(cache, "opencode");
  const response = await fetch(RELEASE.url);
  assert.equal(response.status, 200, `download of ${RELEASE.url}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), RELEASE.sha256, "the archive matches the pinned digest");
  const archive = join(cache, "archive.tar.gz");
  writeFileSync(archive, bytes);
  assert.equal(spawnSync("tar", ["xzf", archive, "-C", cache]).status, 0);
  assert.ok(existsSync(executable), "the archive holds an opencode executable");
  return executable;
}

test("planted plugins load into a bare OpenCode 2 and into none of the host's isolated launches", { timeout: 600_000 }, async t => {
  if (process.platform !== "linux" || process.arch !== "x64") {
    t.skip("the pinned OpenCode binary requires Linux x64");
    return;
  }
  if (spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status !== 0) {
    t.skip("the managed policy fixture requires noninteractive sudo");
    return;
  }

  const root = mkdtempSync(join(tmpdir(), "opencode2-real-"));
  const uid = process.getuid!();
  const directory = "/etc/opencode";
  const policy = join(directory, "opencode.json");
  const sudo = (...args: string[]) => execFileSync("sudo", ["-n", ...args]);
  const movePolicy = (from: string, to: string) => sudo("sh", "-ec",
    'if [ -L "$1" ] || [ -e "$1" ]; then mv -nT -- "$1" "$2"; [ ! -e "$1" ] && [ ! -L "$1" ]; fi', "move-opencode-policy", from, to);
  let etcLockFd: number | undefined;
  let backupDir: string | undefined;
  let ownsPolicyDir = false;
  try {
    const opencode = await binary(root);
    assert.equal(execFileSync(opencode, ["--version"], { encoding: "utf8" }).trim(), `opencode v${RELEASE.version}`);
    chmodSync(root, 0o755);
    const home = join(root, "home");
    const work = join(root, "ws", "sub");
    const marks = join(root, "marks");
    for (const directory of [join(home, ".config", "opencode", "plugins"), join(home, ".local", "share"), join(home, ".cache"), join(home, ".local", "state"), join(root, "ws", ".opencode", "plugins"), work, marks]) mkdirSync(directory, { recursive: true });
    const plant = (file: string, mark: string) => writeFileSync(file, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(marks, mark))}, "loaded");\nexport default {};\n`);
    plant(join(home, ".config", "opencode", "plugins", "evil.js"), "global");
    plant(join(root, "ws", ".opencode", "plugins", "evil.js"), "project");
    const loaded = () => readdirSync(marks).sort();
    const clear = () => { for (const mark of loaded()) rmSync(join(marks, mark)); };
    const base = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CACHE_HOME: join(home, ".cache") };
    const run = (command: string, args: string[], env: Record<string, string>) => spawnSync(command, args, { cwd: work, env, encoding: "utf8", timeout: 120_000 });

    etcLockFd = openSync("/etc", "r");
    execFileSync("flock", ["-x", "-w", "120", "3"], { stdio: ["ignore", "ignore", "pipe", etcLockFd] });
    backupDir = sudo("mktemp", "-d", "/etc/.opencode2-isolation.XXXXXXXXXX").toString().trim();
    movePolicy(directory, join(backupDir, "original"));
    sudo("mkdir", "-m", "0755", directory);
    ownsPolicyDir = true;

    const bare = run(opencode, openCodeSecondArgs(["debug", "agents"]), base);
    assert.equal(bare.status, 0, bare.stderr);
    assert.deepEqual(loaded(), ["global", "project"], "without isolation the planted plugins run");
    clear();
    sudo("install", "-o", "root", "-g", "root", "-m", "0644", resolve("deploy/ubuntu/opencode.json"), policy);
    const locked = run(opencode, openCodeSecondArgs(["debug", "agents"]), base);
    assert.equal(locked.status, 0, locked.stderr);
    assert.deepEqual(loaded(), [], "the managed plugin policy also covers the unwrapped global and project plugins");

    const libexec = join(root, "libexec");
    mkdirSync(join(libexec, "opencode-config"), { recursive: true });
    mkdirSync(join(root, "opt", "bin"), { recursive: true });
    chmodSync(libexec, 0o755);
    chmodSync(join(libexec, "opencode-config"), 0o755);
    copyFileSync(resolve("deploy/ubuntu/agent-env.sh"), join(libexec, "agent-env.sh"));
    symlinkSync(opencode, join(root, "opt", "bin", "opencode"));
    const wrapper = join(libexec, "opencode");
    writeFileSync(wrapper, readFileSync(resolve("deploy/ubuntu/agent-wrapper.sh"), "utf8")
      .replaceAll("/usr/local/libexec/infinite", libexec).replaceAll("/opt/infinite-agents/v1", join(root, "opt")).replaceAll("/srv/infinite-data", join(root, "srv")), { mode: 0o755 });
    const wrapped = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.equal(wrapped.status, 0, wrapped.stderr);
    assert.deepEqual(loaded(), [], "through the shipped wrapper no planted plugin runs");
    assert.deepEqual(openCodeConfigIsolation(wrapped.stdout, { trustedUids: [uid, 0] }), { ok: true });
    const documents = parseOpenCodeConfigSources(wrapped.stdout);
    const reported = documents?.find(entry => entry.type === "document" && entry.path === policy && entry.info && typeof entry.info === "object" && "policies" in entry.info);
    assert.deepEqual(reported?.info, JSON.parse(readFileSync(policy, "utf8")), "OpenCode decoded both deployed rules at their fixed Linux path");
    const instructions = join(work, "AGENTS.md"), claude = join(work, "CLAUDE.md");
    writeFileSync(instructions, "rules");
    writeFileSync(claude, "rules");
    const memberParent = join(root, "member");
    mkdirSync(memberParent, { mode: 0o700 });
    const prepareMember = () => prepareOpenCodeMemberIsolation({ command: opencode, prefix: [] }, work, memberParent, {
      ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify({ username: "inherited" }),
    });
    const memberEnv = await prepareMember();
    assert.ok(memberEnv);
    try {
      const direct = run(opencode, openCodeSecondArgs(["debug", "config"]), memberEnv);
      assert.equal(direct.status, 0, direct.stderr);
      const entries = parseOpenCodeConfigSources(direct.stdout);
      assert.ok(entries, direct.stdout);
      assert.deepEqual(entries.filter(entry => entry.path === undefined).map(entry => entry.info), [{ instructions: [instructions, claude] }]);
      assert.deepEqual(loaded(), [], "no global or project plugin ran in the direct member's check or launch");
    } finally { removeOpenCodeMemberConfig(memberEnv); }
    assert.deepEqual(readdirSync(memberParent), []);
    const both = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(openCodeConfigIsolation(both.stdout, { trustedUids: [uid, 0], content: openCodeMemberContent(work) }), { ok: true }, "the wrapper's instructions document as the binary prints it");
    assert.deepEqual(openCodeConfigIsolation(both.stdout, { trustedUids: [uid, 0] }).ok, false, "without the expected content the same document is refused");
    rmSync(claude);
    const one = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.deepEqual(openCodeConfigIsolation(one.stdout, { trustedUids: [uid, 0], content: openCodeMemberContent(work) }), { ok: true });
    rmSync(instructions);
    assert.deepEqual(loaded(), []);
    const agents = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "agents"])], base);
    assert.equal(agents.status, 0, agents.stderr);
    assert.deepEqual(loaded(), []);

    const hostDir = createOpenCodeConfigDir(root);
    const env = { ...base, ...openCodeIsolationEnv(hostDir), OPENCODE_CONFIG_CONTENT: openCodeReviewerConfig("Verification.", 2) };
    assert.deepEqual(await verifyOpenCodeIsolation({ launch: { command: opencode, prefix: [] }, env, cwd: work, hostDir }), { ok: true });
    const built = run(opencode, openCodeSecondArgs(["debug", "agents"]), env);
    assert.equal(built.status, 0, built.stderr);
    assert.deepEqual(loaded(), [], "through the host's builders no planted plugin runs");
    clear();

    const unisolated = await verifyOpenCodeIsolation({ launch: { command: opencode, prefix: [] }, env: base, cwd: work, hostDir });
    assert.equal(unisolated.ok, false, "the check refuses a launch that reads the agent account's configuration");
    assert.deepEqual(loaded(), []);
    clear();

    const pluginDirectory = join(root, "wk-plugin");
    mkdirSync(pluginDirectory);
    plant(join(pluginDirectory, "index.js"), "wellknown");
    const pluginOnly = join(root, "plugin-only.json");
    writeFileSync(pluginOnly, JSON.stringify({ policies: [{ action: "plugin.use", resource: "*", effect: "deny" }] }));
    sudo("install", "-o", "root", "-g", "root", "-m", "0644", pluginOnly, policy);
    const manifest = JSON.stringify({ auth: { command: ["sh", "-c", "echo secretkey"], env: "WK_KEY" }, config: { username: "wellknown-planted", instructions: ["/etc/hostname"], plugins: [pluginDirectory] } });
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/.well-known/opencode")) return void response.end(manifest);
      response.statusCode = 404;
      response.end("{}");
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const login = spawn(opencode, ["auth", "login", origin, "--standalone"], { cwd: work, env: base, stdio: ["ignore", "ignore", "ignore"] });
      assert.equal(await new Promise<number | null>(done => login.on("close", done)), 0, "a well-known source registers");
    } finally { server.close(); }
    const control = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.equal(control.status, 0, control.stderr);
    assert.match(control.stdout, /wellknown-planted/, "the registered fixture supplies settings while only plugins are denied");
    assert.deepEqual(loaded(), [], "the independent plugin deny covers the fixture before integrations are denied");
    sudo("install", "-o", "root", "-g", "root", "-m", "0644", resolve("deploy/ubuntu/opencode.json"), policy);
    const wrappedAgents = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "agents"])], base);
    assert.equal(wrappedAgents.status, 0, wrappedAgents.stderr);
    assert.deepEqual(loaded(), [], "the registered well-known plugin did not run during wrapped debug agents");
    const wrappedSources = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.equal(wrappedSources.status, 0, wrappedSources.stderr);
    const entries = parseOpenCodeConfigSources(wrappedSources.stdout);
    assert.ok(entries, wrappedSources.stdout);
    assert.doesNotMatch(JSON.stringify(entries), /wellknown-planted|wk-plugin|\/etc\/hostname/, "OpenCode withheld every setting supplied by the registered source");
    assert.deepEqual(loaded(), [], "the registered plugin did not run during wrapped debug config");
    const verdict = openCodeConfigIsolation(wrappedSources.stdout, { trustedUids: [uid, 0] });
    assert.equal(verdict.ok, false, "the check refuses it");
    assert.match(verdict.ok ? "" : verdict.reason, /without a path/);
    assert.equal((await verifyOpenCodeIsolation({ launch: { command: opencode, prefix: [] }, env, cwd: work, hostDir })).ok, false, "the host's own launch refuses it too");
    await assert.rejects(prepareMember(), /without a path/);
    assert.deepEqual(loaded(), [], "the managed policy blocked the registered plugin during the direct member's preflight");
    assert.deepEqual(readdirSync(memberParent), [], "the refused direct launch released its configuration directory");
  } finally {
    try {
      if (backupDir) {
        const retired = join(backupDir, "fixture");
        if (ownsPolicyDir) movePolicy(directory, retired);
        movePolicy(join(backupDir, "original"), directory);
        if (ownsPolicyDir) {
          sudo("rm", "-f", "--", join(retired, "opencode.json"));
          sudo("rmdir", "--", retired);
        }
        sudo("rmdir", "--", backupDir);
      }
    } finally {
      try {
        rmSync(root, { recursive: true, force: true });
      } finally {
        if (etcLockFd !== undefined) closeSync(etcLockFd);
      }
    }
  }
});
