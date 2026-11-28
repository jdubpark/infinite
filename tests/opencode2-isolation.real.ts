import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { openCodeConfigIsolation, openCodeIsolationEnv, openCodeMemberContent, openCodeSecondArgs, verifyOpenCodeIsolation, createOpenCodeConfigDir } from "../packages/host/src/opencode-isolation.js";
import { openCodeReviewerConfig } from "../packages/host/src/permission-reviewer.js";

const RELEASE = { version: "2.4.2", sha256: "452912288f934d1771bd5bd0d8611ba3a6adc3db3ac3333c37facf373770ba66", url: "https://github.com/anomalyco/opencode/releases/download/v2.4.2/opencode-linux-x64.tar.gz" };

async function binary(): Promise<string> {
  const cache = join(tmpdir(), `infinite-opencode-${RELEASE.sha256.slice(0, 12)}`);
  const executable = join(cache, "opencode");
  if (existsSync(executable)) return executable;
  mkdirSync(cache, { recursive: true });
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

test("planted plugins load into a bare OpenCode 2 and into none of the host's isolated launches", { timeout: 600_000 }, async () => {
  const opencode = await binary();
  assert.match(spawnSync(opencode, ["--version"], { encoding: "utf8" }).stdout, new RegExp(RELEASE.version.replaceAll(".", "\\.")));
  const root = mkdtempSync(join(tmpdir(), "opencode2-real-"));
  const uid = process.getuid!();
  try {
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

    const bare = run(opencode, openCodeSecondArgs(["debug", "agents"]), base);
    assert.equal(bare.status, 0, bare.stderr);
    assert.deepEqual(loaded(), ["global", "project"], "without isolation the planted plugins run");
    clear();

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
    const instructions = join(work, "AGENTS.md"), claude = join(work, "CLAUDE.md");
    writeFileSync(instructions, "rules");
    writeFileSync(claude, "rules");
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
    console.log(`markers after the unisolated check: ${JSON.stringify(loaded())}`);
    clear();

    const pluginDirectory = join(root, "wk-plugin");
    mkdirSync(pluginDirectory);
    plant(join(pluginDirectory, "index.js"), "wellknown");
    const manifest = JSON.stringify({ auth: { command: ["sh", "-c", "echo secretkey"], env: "WK_KEY" }, config: { username: "wellknown-planted", instructions: ["/etc/hostname"], plugins: [pluginDirectory] } });
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/.well-known/opencode")) return void response.end(manifest);
      response.statusCode = 404;
      response.end("{}");
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const address = server.address() as { port: number };
      const login = spawn(opencode, ["auth", "login", `http://127.0.0.1:${address.port}`, "--standalone"], { cwd: work, env: base, stdio: ["ignore", "ignore", "ignore"] });
      assert.equal(await new Promise<number | null>(done => login.on("close", done)), 0, "a well-known source registers");
    } finally { server.close(); }
    const bareAgents = run(opencode, openCodeSecondArgs(["debug", "agents"]), base);
    console.log(`well-known plugin marker after a bare debug agents: ${JSON.stringify(loaded())} (exit ${bareAgents.status})`);
    clear();
    const bareSources = run(opencode, openCodeSecondArgs(["debug", "config"]), base);
    assert.match(bareSources.stdout, /wellknown-planted/, "a bare launch lists the well-known document");
    const wrappedSources = run("/bin/sh", [wrapper, ...openCodeSecondArgs(["debug", "config"])], base);
    assert.match(wrappedSources.stdout, /wellknown-planted/, "the shipped wrapper still lists it: it lives in the data directory");
    console.log(`well-known plugin marker after the wrapped debug config: ${JSON.stringify(loaded())}`);
    const verdict = openCodeConfigIsolation(wrappedSources.stdout, { trustedUids: [uid, 0] });
    assert.equal(verdict.ok, false, "the check refuses it");
    assert.match(verdict.ok ? "" : verdict.reason, /without a path/);
    assert.equal((await verifyOpenCodeIsolation({ launch: { command: opencode, prefix: [] }, env, cwd: work, hostDir })).ok, false, "the host's own launch refuses it too");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
