import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startHost } from "./helpers.js";

const client = fileURLToPath(new URL("../scripts/cloud-check.py", import.meta.url));

function bindFixtureRunner(home: string, root: string, origin?: string) {
  const marker = "/etc/infinite-check-workspace";
  if (!existsSync(marker)) return;
  const scope = readFileSync(marker, "utf8").trim();
  const directory = join(home, ".config", "infinite", "cloud-check", "workspaces.d");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const originHashes = origin ? [createHash("sha256").update(origin).digest("hex")] : [];
  writeFileSync(join(directory, scope + ".json"), JSON.stringify({ roots: [root], originHashes, runners: ["fixture-runner"] }), { mode: 0o600 });
}

const fixtureSshScript = String.raw`#!/usr/bin/env python3
import os, shlex, sys
args = sys.argv[1:]
alias, command = args[-2], args[-1]
guest_home = "GUEST_HOME_" + alias.replace("-", "_")
if guest_home in os.environ:
    os.environ["HOME"] = os.environ[guest_home]
if os.environ.get("FIXTURE_ANDROID_HOME"):
    os.environ["ANDROID_HOME"] = os.environ["FIXTURE_ANDROID_HOME"]
if os.environ.get("MUTATE_SOURCE"):
    from pathlib import Path
    source = Path(os.environ["MUTATE_SOURCE"])
    mutation = os.environ.get("MUTATION", "contents")
    if mutation == "mode":
        source.chmod(source.stat().st_mode & ~0o200)
    else:
        source.write_text("changed\n")
if os.environ.get("FIXTURE_REVOKE_APPROVAL"):
    import subprocess
    subprocess.run(["git", "config", "--global", "--unset", os.environ["FIXTURE_REVOKE_APPROVAL"]], check=True)
drops = os.environ.get("FIXTURE_DROPPED_CONNECTIONS")
if drops and os.path.getsize(drops):
    os.truncate(drops, os.path.getsize(drops) - 1)
    raise SystemExit(255)
parts = shlex.split(command)
if len(parts) >= 4 and parts[0] == "python3" and parts[1] == "-c":
    # Aliases are distinct test-owned guest namespaces on this single host.
    needle = 'name = "\\0infinite-check-capacity-" + hashlib.sha256(expected.encode("ascii")).hexdigest()'
    namespace = alias + ":" + os.path.dirname(os.path.realpath(__file__))
    replacement = f'name = "\\0infinite-check-capacity-" + hashlib.sha256((expected + ":" + {namespace!r}).encode("ascii")).hexdigest()'
    if parts[2].count(needle) != 1:
        raise SystemExit("test transport could not isolate the embedded guest reservation")
    parts[2] = parts[2].replace(needle, replacement)
    settings = {"FOCUSED_FREE_KIB = 2 * 1024 * 1024": "FOCUSED_FREE_KIB = " + os.environ.get("FIXTURE_FREE_KIB", "0")}
    if os.environ.get("FIXTURE_FOCUSED_SECONDS"):
        settings['"focused": 30 * 60'] = '"focused": ' + os.environ["FIXTURE_FOCUSED_SECONDS"]
        settings["FOCUSED_SLOTS = 2"] = "FOCUSED_SLOTS = 1"
    for setting, fixture in settings.items():
        if parts[2].count(setting) != 1:
            raise SystemExit("test transport could not set " + fixture)
        parts[2] = parts[2].replace(setting, fixture)
os.execvpe(parts[0], parts, os.environ)
`;

function installFixtureSsh(bin: string) {
  writeFileSync(join(bin, "ssh"), fixtureSshScript, { mode: 0o755 });
}

test("a test host recovers if its listener address is taken during startup or restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "host-port-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const occupied = join(dir, "occupied-port");
  const preload = join(dir, "occupy-port.mjs");
  writeFileSync(preload, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { createServer } from 'node:net';
    if (process.argv.includes('serve') && !existsSync(process.env.OCCUPIED_PORT)) {
      const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--config') + 1], 'utf8'));
      const listener = createServer();
      await new Promise(resolve => listener.listen(config.port, '127.0.0.1', resolve));
      writeFileSync(process.env.OCCUPIED_PORT, String(config.port));
      listener.unref();
    }
  `);
  const host = await startHost({ env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, OCCUPIED_PORT: occupied } });
  t.after(() => host.stop());
  assert.ok(Number(readFileSync(occupied, "utf8")) > 0);
  assert.equal((await host.fetchApi("/me")).status, 200);

  await host.stopApi();
  const previous = host.config.port;
  rmSync(occupied);
  const file = join(host.root, "config.json");
  writeFileSync(file, JSON.stringify({ ...host.config, maxSessions: 7 }));
  await host.start();
  assert.equal(Number(readFileSync(occupied, "utf8")), previous);
  assert.notEqual(host.config.port, previous);
  assert.equal(host.origin, `http://127.0.0.1:${host.config.port}`);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).maxSessions, 7);
  assert.equal((await host.fetchApi("/me")).status, 200);
});

test("a healthy test host can take more than one second to answer its readiness probe", async t => {
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    await delay(1400);
    return fetch(...args);
  });
  const host = await startHost();
  t.after(() => host.stop());
  assert.equal((await host.fetchApi("/me")).status, 200);
});

test("cloud dispatch preserves Git layers, worktree bytes, cwd, argv and the check's exit status", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const sub = join(repo, "nested");
  mkdirSync(sub, { recursive: true });
  mkdirSync(bin);
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "private-gitconfig"), PATH: `${bin}:${process.env.PATH}`, FIXTURE_ANDROID_HOME: "/opt/fixture-sdk" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const launch = (...args: string[]) => spawnSync("python3", [client, "--runner", "fixture-runner", "--", ...args], { cwd: sub, env, encoding: "utf8" });
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("commit", "--allow-empty", "-qm", "first");
  const pkg = { name: "cloud-check-fixture", version: "1.0.0", private: true };
  writeFileSync(join(repo, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { "": pkg } }));
  writeFileSync(join(repo, ".gitignore"), ".local/\n");
  writeFileSync(join(sub, "tracked"), "committed\n");
  writeFileSync(join(sub, "removed"), "to remove\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD").trim();
  const branch = git("branch", "--show-current").trim();
  writeFileSync(join(sub, "tracked"), "staged\n");
  git("add", "nested/tracked");
  writeFileSync(join(sub, "tracked"), "working\n");
  rmSync(join(sub, "removed"));
  writeFileSync(join(sub, "odd name"), Buffer.from([0, 255]), { mode: 0o755 });
  symlinkSync("odd name", join(sub, "link"));
  mkdirSync(join(repo, ".local"));
  writeFileSync(join(repo, ".local", "private"), "excluded fixture\n");
  const before = git("status", "--porcelain=v1");

  const unenrolled = launch("touch", "unintended");
  assert.notEqual(unenrolled.status, 0);
  assert.equal(existsSync(join(sub, "unintended")), false);
  bindFixtureRunner(dir, repo);
  execFileSync("python3", [client, "--enroll", "fixture-runner"], { cwd: repo, env });
  installFixtureSsh(bin);
  const linked = join(dir, "linked");
  git("worktree", "add", "-q", "--detach", linked, "HEAD");
  const linkedResult = spawnSync("python3", [client, "--runner", "fixture-runner", "--project-command", "--", "git", "rev-parse", "HEAD"], { cwd: linked, env, encoding: "utf8" });
  assert.equal(linkedResult.status, 0, linkedResult.stdout + linkedResult.stderr);
  assert.match(linkedResult.stdout, new RegExp(head));
  const proof = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const git = (...args) => require('node:child_process').execFileSync('git', args, {encoding:'utf8'}).trim();
    assert.equal(git('rev-parse','HEAD'),process.argv[1]);
    assert.equal(git('branch','--show-current'),process.argv[3]);
    assert.equal(git('rev-parse','--show-prefix'),'nested/');
    assert.equal(git('show','HEAD:nested/tracked'),'committed');
    assert.equal(git('show',':nested/tracked'),'staged');
    assert.equal(fs.readFileSync('tracked','utf8'),'working\\n');
    assert.equal(fs.existsSync('removed'),false);
    assert.equal(fs.existsSync('../.local/private'),false);
    assert.equal(fs.readlinkSync('link'),'odd name');
    assert.deepEqual([...fs.readFileSync('link')],[0,255]);
    assert.ok(fs.statSync('odd name').mode & 0o100);
    assert.equal(process.argv[2], 'literal $value & spaces');
    assert.equal(process.env.ANDROID_HOME, '/opt/fixture-sdk');
    const service = require('node:child_process').spawn('sleep', ['60'], {stdio:'ignore', detached:true});
    service.unref();
    console.log('background pid=' + service.pid);
    console.log('verified remote working tree');
    process.exit(37);
  `;
  const result = launch("node", "-e", proof, head, "literal $value & spaces", branch);
  assert.equal(result.status, 37, result.stdout + result.stderr);
  assert.match(result.stdout, /verified remote working tree/);
  assert.equal(git("status", "--porcelain=v1"), before);
  const pid = /background pid=(\d+)/.exec(result.stdout)?.[1];
  assert.ok(pid);
  const service = spawnSync("ps", ["-p", pid, "-o", "stat="], { encoding: "utf8" });
  assert.ok(service.status === 1 || service.stdout.trim().startsWith("Z"), "background test service survived the check");

  writeFileSync(join(repo, ".nvmrc"), "0.0.1\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ ...pkg, packageManager: "npm@10.9.8" }));
  const wrongVersion = launch("node", "-e", "console.log('check actually ran')");
  assert.notEqual(wrongVersion.status, 0);
  assert.match(wrongVersion.stderr + wrongVersion.stdout, /Node version mismatch/);
  assert.doesNotMatch(wrongVersion.stdout, /check actually ran/);

  writeFileSync(join(repo, ".nvmrc"), process.versions.node);
  const profile = JSON.parse(readFileSync(new URL("../scripts/cloud-check/linux-runner.json", import.meta.url), "utf8"));
  mkdirSync(join(repo, "scripts/cloud-check"), { recursive: true });
  writeFileSync(join(repo, "scripts/cloud-check/linux-runner.json"), JSON.stringify({ ...profile, docker: "0.0.1" }));
  const wrongDocker = launch("node", "-e", "console.log('check actually ran')");
  assert.notEqual(wrongDocker.status, 0);
  assert.match(wrongDocker.stderr + wrongDocker.stdout, /runner docker mismatch/);
  assert.doesNotMatch(wrongDocker.stdout, /check actually ran/);
});

test("portable project enrollment follows the exact Git origin", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "portable-enrollment-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const globalConfig = join(dir, "private-global-config");
  writeFileSync(globalConfig, "");
  const env = {
    ...process.env,
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "home", ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    FIXTURE_ANDROID_HOME: "/opt/fixture-sdk",
  };
  mkdirSync(env.HOME, { recursive: true });
  mkdirSync(join(dir, "bin"));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" });
  const run = (cwd: string, ...args: string[]) => spawnSync("python3", [client, ...args], { cwd, env, encoding: "utf8" });
  const source = join(dir, "source");
  const primary = join(dir, "primary.git");
  const unrelatedRemote = join(dir, "unrelated.git");
  const unrelated = join(dir, "unrelated-clone");
  const clone = join(dir, "clone");
  mkdirSync(source);
  git(source, "init", "-q", "--template=");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(source, "tracked"), "portable project\n");
  git(source, "add", "tracked");
  git(source, "commit", "-qm", "fixture");
  git(source, "clone", "--bare", "-q", source, primary);
  git(source, "remote", "add", "origin", primary);
  git(source, "push", "-q", "-u", "origin", "HEAD");
  execFileSync("git", ["clone", "-q", primary, clone], { env });
  execFileSync("git", ["clone", "--bare", "-q", source, unrelatedRemote], { env });
  execFileSync("git", ["clone", "-q", unrelatedRemote, unrelated], { env });

  bindFixtureRunner(env.HOME, source, primary);
  const enrolled = run(source, "--enroll", "fixture-runner");
  assert.equal(enrolled.status, 0, enrolled.stdout + enrolled.stderr);
  installFixtureSsh(join(dir, "bin"));

  if (existsSync("/etc/infinite-check-workspace")) {
    assert.match(run(clone, "--runner", "fixture-runner", "--project-command", "--", "true").stderr, /directory enrollment/);
    assert.equal(run(clone, "--enroll", "fixture-runner").status, 0);
  }
  const sameOrigin = run(clone, "--runner", "fixture-runner", "--project-command", "--", "node", "-e", "console.log('same origin accepted')");
  assert.equal(sameOrigin.status, 0, sameOrigin.stdout + sameOrigin.stderr);
  assert.match(sameOrigin.stdout, /same origin accepted/);

  const differentOrigin = run(unrelated, "--runner", "fixture-runner", "--project-command", "--", "node", "-e", "console.log('must not run')");
  assert.notEqual(differentOrigin.status, 0);
  assert.doesNotMatch(differentOrigin.stdout, /must not run/);
  assert.match(differentOrigin.stderr + differentOrigin.stdout, /enroll|origin|runner/i);
  assert.equal(readFileSync(globalConfig, "utf8").includes("fixture-runner"), true);

  const localOnly = join(dir, "local-only");
  mkdirSync(localOnly);
  git(localOnly, "init", "-q", "--template=");
  const localEnrollment = run(localOnly, "--enroll", "local-runner");
  assert.equal(localEnrollment.status, 0, localEnrollment.stdout + localEnrollment.stderr);
  assert.equal(git(localOnly, "config", "--local", "--get", "infinite.verifyHost").trim(), "local-runner");
  assert.doesNotMatch(readFileSync(globalConfig, "utf8"), /local-runner/);
});

test("a passing cloud project command is rejected when its source changes in flight", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-stale-source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const globalConfig = join(dir, "private-global-config");
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(globalConfig, "");
  const env = {
    ...process.env,
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "home", ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    PATH: `${bin}:${process.env.PATH}`,
    MUTATE_SOURCE: join(repo, "tracked"),
  };
  mkdirSync(env.HOME, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "tracked"), "before\n");
  git("add", "tracked");
  git("commit", "-qm", "fixture");
  bindFixtureRunner(env.HOME, repo);
  execFileSync("python3", [client, "--enroll", "fixture-runner"], { cwd: repo, env });
  installFixtureSsh(bin);

  const proof = "require('node:assert/strict').equal(require('node:fs').readFileSync('tracked', 'utf8'), 'before\\n'); console.log('cloud command passed')";
  for (const mutation of [undefined, "mode"]) {
    chmodSync(env.MUTATE_SOURCE, 0o644);
    writeFileSync(env.MUTATE_SOURCE, "before\n");
    const result = spawnSync("python3", [client, "--runner", "fixture-runner", "--project-command", "--", "node", "-e", proof], {
      cwd: repo, env: { ...env, MUTATION: mutation }, encoding: "utf8",
    });
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /STALE/);
    assert.match(result.stdout, /cloud command passed/);
    assertStaleReceipt(result.stdout);
    if (mutation === "mode") {
      assert.equal(statSync(env.MUTATE_SOURCE).mode & 0o200, 0);
      assert.equal(git("status", "--porcelain"), "");
    } else {
      assert.equal(readFileSync(env.MUTATE_SOURCE, "utf8"), "changed\n");
    }
  }
});

function assertStaleReceipt(stdout: string) {
  const path = /^RECEIPT (.+)$/m.exec(stdout)?.[1];
  assert.ok(path, stdout);
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.current, false);
  assert.equal(report.comparison, null);
  assert.equal(report.runs.length, 1);
  assert.equal(report.runs[0].exit, 0);
}

test("a remote tip that advances during the last local scan invalidates the receipt", t => {
  const { repo, env } = capacityFixture(t, ["fixture-runner"]);
  const run = spawnSync("python3", ["-c", `import runpy, sys
main = runpy.run_path(sys.argv.pop(1))["main"]
g = main.__globals__
scan = g["local_snapshot_matches"]
def advance(*args):
    g["advertised_tip"] = lambda *_: "0" * 40
    return scan(*args)
g.update(local_snapshot_matches=advance, advertised_tip=lambda root, *_: g["git"](root, "rev-parse", "HEAD").decode().strip())
sys.exit(main())`, client, "--require-tip", "origin", "main", "--project-command", "--", "true"],
    { cwd: repo, env, encoding: "utf8", timeout: 30000 });
  assert.equal(run.status, 3, run.stdout + run.stderr);
  assertStaleReceipt(run.stdout);
});

test("a replay sends the same complete archive from the start on both transfers", () => {
  execFileSync("python3", ["-c", `import hashlib, os, runpy, sys, tempfile
launcher = runpy.run_path(sys.argv[1])
with tempfile.TemporaryFile() as archive:
    digest = launcher["outer_archive"]({"input": os.urandom(200000)}, archive)
    receiver = """
import hashlib, sys
data = sys.stdin.buffer
print("INFINITE-CHECK-READY-v3", flush=True)
length = int.from_bytes(data.read(8), "big")
assert length > 200000 and hashlib.sha256(data.read(length)).hexdigest() == sys.argv[1]
print('CLOUD-CHECK-RECEIPT {"envelope":"test","exit":0}', flush=True)
"""
    for _ in range(2):
        receipt = {}
        assert launcher["dispatch"]([sys.executable, "-c", receiver, digest], archive, "test", receipt) == 0
        assert receipt["envelope"] == "test"
`, client], { timeout: 10000 });
});

test("revoking approval for a .npmrc staged for deletion blocks transfer or invalidates the run", t => {
  const { repo, env } = capacityFixture(t, ["fixture-runner", "replay-runner"]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const origin = git("config", "--get", "remote.origin.url").trim();
  const key = `infiniteProject.${createHash("sha256").update(origin).digest("hex")}.npmConfig`;
  const contents = "save-exact=true\n";
  const approval = createHash("sha256").update(contents).digest("hex") + " .npmrc";
  writeFileSync(join(repo, ".npmrc"), contents);
  git("add", ".npmrc");
  git("commit", "-qm", "package settings");
  git("rm", "-q", ".npmrc");
  const args = [client, "--runner", "fixture-runner", "--project-command"];
  git("config", "--global", key, approval);
  const blocked = spawnSync("python3", [...args, "--", "true"], {
    cwd: repo, env: { ...env, FIXTURE_REVOKE_APPROVAL: key }, encoding: "utf8",
  });
  assert.equal(blocked.status, 3, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /STALE configuration approvals or repository identity changed before transfer/);
  assert.doesNotMatch(blocked.stdout, /^RUNNER |^RECEIPT /m);

  assert.ok(env.GIT_CONFIG_GLOBAL);
  const revoke = ["git", "config", "--file", env.GIT_CONFIG_GLOBAL, "--unset", key];
  for (const replay of [[], ["--also-on", "replay-runner"]]) {
    git("config", "--global", key, approval);
    const revoked = spawnSync("python3", [...args, ...replay, "--", ...revoke], { cwd: repo, env, encoding: "utf8" });
    assert.equal(revoked.status, 3, revoked.stdout + revoked.stderr);
    assert.match(revoked.stderr, replay.length ? /STALE configuration approvals/ : /STALE/);
    assertStaleReceipt(revoked.stdout);
  }

  git("config", "--global", key, approval);
  const corrupt = ["git", "config", "--file", env.GIT_CONFIG_GLOBAL, key, "not-a-valid-approval"];
  const corrupted = spawnSync("python3", [...args, "--also-on", "replay-runner", "--", ...corrupt], { cwd: repo, env, encoding: "utf8" });
  assert.equal(corrupted.status, 3, corrupted.stdout + corrupted.stderr);
  assert.match(corrupted.stderr, /STALE invalid owner-approved configuration input/);
  assertStaleReceipt(corrupted.stdout);
});

test("a change to the launcher's external runner profile invalidates a passing command", t => {
  const { dir, repo, env } = capacityFixture(t, ["fixture-runner"]);
  const launcher = join(dir, "cloud-check.py");
  const runtime = join(dir, "cloud-check");
  cpSync(client, launcher);
  cpSync(new URL("../scripts/cloud-check", import.meta.url), runtime, { recursive: true });
  const profile = join(runtime, "linux-runner.json");
  const replacement = join(dir, "replacement.json");
  writeFileSync(replacement, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), docker: "0.0.1" }));
  const result = spawnSync("python3", [launcher, "--runner", "fixture-runner", "--project-command", "--", "cp", replacement, profile], {
    cwd: repo, env, encoding: "utf8",
  });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stderr, /STALE/);
  assertStaleReceipt(result.stdout);
});

test("a conflicting workspace or unconfirmed guest receives no checkout bytes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-admission-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "workspace-a", "repository");
  const other = join(dir, "workspace-b");
  const config = join(dir, "config", "infinite", "cloud-check", "workspaces.d");
  const bin = join(dir, "bin");
  const contact = join(dir, "received");
  for (const path of [repo, other, config, bin]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const env = { ...process.env, INFINITE_CLOUD_CHECK: "", HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", PATH: `${bin}:${process.env.PATH}`, CONTACT: contact };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  const launch = (...args: string[]) => spawnSync("python3", [client, ...args, "--project-command", "--", "true"], { cwd: repo, env, encoding: "utf8" });
  const origin = join(dir, "origin-a.git");
  const foreignOrigin = join(dir, "origin-b.git");
  const homeScope = existsSync("/etc/infinite-check-workspace") ? readFileSync("/etc/infinite-check-workspace", "utf8").trim() : "scope-a";
  for (const [scope, root, url, alias] of [[homeScope, join(dir, "workspace-a"), origin, "runner-a"], ["scope-b", other, foreignOrigin, "runner-b"]]) {
    const manifest = { roots: [root], originHashes: [createHash("sha256").update(url).digest("hex")], runners: [alias] };
    writeFileSync(join(config, scope + ".json"), JSON.stringify(manifest), { mode: 0o600 });
  }
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "private-project-input"), "fixture source bytes\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  git("remote", "add", "origin", origin);
  writeFileSync(join(bin, "ssh"), `#!/usr/bin/env python3
import os, select, sys
ready, _, _ = select.select([0], [], [], 0.5)
with open(os.environ["CONTACT"], "wb") as receipt:
    receipt.write(os.read(0, 64) if ready else b"")
print("guest rejected workspace", flush=True)
`, { mode: 0o755 });
  assert.notEqual(launch("--runner", "runner-b").status, 0);
  assert.equal(existsSync(contact), false);
  git("remote", "set-url", "origin", foreignOrigin);
  assert.notEqual(launch("--runner", "runner-a").status, 0);
  assert.equal(existsSync(contact), false);
  git("remote", "set-url", "origin", origin);
  const rejected = launch("--runner", "runner-a");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /handshake/);
  assert.equal(readFileSync(contact).length, 0);

  rmSync(contact);
  const example = ".env.development-example";
  const approved = "TEST_TOKEN=\n";
  writeFileSync(join(repo, example), approved);
  git("add", example);
  git("commit", "-qm", "distributed example");
  const originHash = createHash("sha256").update(origin).digest("hex");
  git("config", "--global", "--add", `infiniteProject.${originHash}.envExample`, createHash("sha256").update(approved).digest("hex") + " " + example);
  assert.match(launch("--runner", "runner-a").stderr, /handshake/);
  rmSync(contact);
  writeFileSync(join(repo, example), "TEST_TOKEN=unapproved-fixture\n");
  assert.match(launch("--runner", "runner-a").stderr, /configuration/);
  assert.equal(existsSync(contact), false);
  git("add", example);
  writeFileSync(join(repo, example), approved);
  assert.match(launch("--runner", "runner-a").stderr, /configuration/);
  git("commit", "-qm", "changed example");
  git("add", example);
  assert.match(launch("--runner", "runner-a").stderr, /configuration/);
  assert.equal(existsSync(contact), false);

  git("commit", "-qm", "restore approved example");
  const settings = "save-exact=true\n";
  writeFileSync(join(repo, ".npmrc"), settings);
  git("add", ".npmrc");
  git("commit", "-qm", "package settings");
  assert.match(launch("--runner", "runner-a").stderr, /private input/);
  git("config", "--global", "--add", `infiniteProject.${originHash}.npmConfig`, createHash("sha256").update(settings).digest("hex") + " .npmrc");
  assert.match(launch("--runner", "runner-a").stderr, /handshake/);
  rmSync(contact);
  writeFileSync(join(repo, ".npmrc"), settings + "changed=true\n");
  assert.match(launch("--runner", "runner-a").stderr, /configuration/);
  assert.equal(existsSync(contact), false);
});

test("nested npm cannot reuse a cloud job from a different repository", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nested-cloud-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proof = join(dir, "unintended-command");
  const marker = join(dir, "executor");
  writeFileSync(marker, "infinite-cloud-check-v1\n");
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", INFINITE_CLOUD_CHECK: marker, npm_lifecycle_event: "test" };
  execFileSync("git", ["init", "-q", "--template="], { cwd: dir, env });
  const shell = fileURLToPath(new URL("../scripts/cloud-npm.sh", import.meta.url));
  const result = spawnSync("sh", [shell, "touch", proof], { cwd: dir, env, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(proof), false);
});

async function eventually(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 20000;
  while (!predicate() && Date.now() < deadline) await delay(50);
  assert.ok(predicate(), message);
}

function capacityFixture(t: TestContext, runners: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-capacity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const config = join(dir, "config", "infinite", "cloud-check", "workspaces.d");
  for (const path of [repo, bin, config]) mkdirSync(path, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state"),
    GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
    PATH: `${bin}:${process.env.PATH}`,
  };
  for (const runner of runners) {
    const home = join(dir, `guest-${runner}`);
    mkdirSync(home, { mode: 0o700 });
    env[`GUEST_HOME_${runner.replaceAll("-", "_")}`] = home;
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "tracked"), "fixture\n");
  git("add", "."); git("commit", "-qm", "fixture");
  const origin = "https://example.invalid/capacity-fixture.git";
  git("remote", "add", "origin", origin);
  const marker = "/etc/infinite-check-workspace";
  if (existsSync(marker)) {
    const scope = readFileSync(marker, "utf8").trim();
    writeFileSync(join(config, scope + ".json"), JSON.stringify({
      roots: [repo], originHashes: [createHash("sha256").update(origin).digest("hex")], runners,
    }), { mode: 0o600 });
  } else {
    execFileSync("python3", [client, ...runners.flatMap(runner => ["--enroll", runner])], { cwd: repo, env });
  }
  installFixtureSsh(bin);
  return { dir, repo, env };
}

async function holdStandingFullSlot(t: TestContext, dir: string, env: NodeJS.ProcessEnv) {
  const site = join(dir, "site");
  mkdirSync(site);
  writeFileSync(join(site, "sitecustomize.py"), `import socket
bind = socket.socket.bind
def isolated(self, address):
    if isinstance(address, str) and address.startswith("\\0infinite-check-capacity-"):
        address += ":${createHash("sha256").update(dir).digest("hex").slice(0, 6)}"
    return bind(self, address)
socket.socket.bind = isolated
`);
  env.PYTHONPATH = site;
  const marker = "/etc/infinite-check-workspace";
  const scope = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "-";
  const holder = spawn("python3", ["-c", `import hashlib, socket, sys
slot = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
slot.bind("\\0infinite-check-capacity-" + hashlib.sha256(sys.argv[1].encode("ascii")).hexdigest())
print("held", flush=True)
sys.stdin.read()`, scope], { env, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => { holder.kill("SIGKILL"); });
  let output = "";
  holder.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  await eventually(() => output.includes("held"), "the test did not hold its own standing reservation");
}

test("focused checks run beside a full check, wait in arrival order, and pass a caller that died", { timeout: 90000 }, async t => {
  const { dir, repo, env } = capacityFixture(t, ["runner-shared"]);
  const ran = join(dir, "ran");
  writeFileSync(ran, "");
  const started = () => readFileSync(ran, "utf8").trim().split("\n").filter(Boolean);
  const check = (name: string, slot: "full" | "focused") => {
    const release = join(dir, `release-${name}`);
    const child = spawn("python3", [client, "--runner", "runner-shared", "--slot", slot, "--project-command", "--", "node", "-e",
      `const fs=require('node:fs'); fs.appendFileSync(process.argv[1], process.argv[2]+'\\n'); setInterval(() => { if (fs.existsSync(process.argv[3])) process.exit(0); }, 50)`,
      ran, name, release], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
    const job = {
      child, output: "",
      closed: new Promise<number | null>(resolve => child.once("close", resolve)),
      finish: () => { writeFileSync(release, ""); return job.closed; },
    };
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { job.output += chunk; });
    return job;
  };

  const full = check("full", "full"), first = check("first", "focused"), second = check("second", "focused");
  await eventually(() => started().length === 3, "a full check and two focused checks did not run together");

  const third = check("third", "focused");
  await eventually(() => third.output.includes("Runner runner-shared is busy; checkout not sent"), "a third focused check was not held");
  const dead = check("dead", "focused");
  await eventually(() => dead.output.includes("Waiting in line: 1 ahead for runner-shared"), "the next caller did not wait its turn");
  const last = check("last", "focused");
  await eventually(() => last.output.includes("Waiting in line: 2 ahead for runner-shared"), "the last caller did not wait its turn");
  assert.doesNotMatch(last.output, /Dispatch to/);
  dead.child.kill("SIGKILL");
  await dead.closed;

  assert.equal(await first.finish(), 0, first.output);
  await eventually(() => started().includes("third"), "the first caller in line did not get the free slot");
  assert.equal(started().includes("last"), false);
  assert.equal(await second.finish(), 0, second.output);
  await eventually(() => started().includes("last"), "a dead caller kept its place in line");
  for (const job of [third, last, full]) assert.equal(await job.finish(), 0, job.output);
});

test("a dropped connection is retried before any checkout is sent, and a job past its limit frees the slot", { timeout: 120000 }, t => {
  const { dir, repo, env } = capacityFixture(t, ["runner-shared"]);
  const drops = join(dir, "drops");
  writeFileSync(drops, "xx");
  const run = (extra: NodeJS.ProcessEnv, ...command: string[]) => spawnSync("python3", [client, "--runner", "runner-shared", "--slot", "focused", "--project-command", "--", ...command],
    { cwd: repo, env: { ...env, ...extra }, encoding: "utf8", timeout: 30000 });
  const reached = run({ FIXTURE_DROPPED_CONNECTIONS: drops }, "node", "-e", "process.exit(19)");
  assert.equal(reached.status, 19, reached.stderr);
  assert.match(reached.stderr, /was not reached \(attempt 2 of 5\); checkout not sent/);

  const ran = join(dir, "ran");
  const lost = run({}, "node", "-e", "require('node:fs').appendFileSync(process.argv[1], 'x'); process.exit(255)", ran);
  assert.notEqual(lost.status, 0);
  assert.equal(readFileSync(ran, "utf8"), "x", lost.stderr);
  assert.doesNotMatch(lost.stderr, /was not reached/);

  const crowded = spawnSync("python3", [client, "--runner", "runner-shared", "--slot", "focused", "--project-command", "--", "true"],
    { cwd: repo, env: { ...env, FIXTURE_FREE_KIB: String(2 ** 40) }, encoding: "utf8", timeout: 4000 });
  assert.match(crowded.stderr, /Runner runner-shared is busy; checkout not sent/);

  const limit = { FIXTURE_FOCUSED_SECONDS: "10" };
  const latePid = join(dir, "late-pid");
  const late = run(limit, "node", "-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", latePid);
  assert.equal(late.status, 124, late.stdout + late.stderr);
  assert.match(late.stderr, /the focused job passed its 10 second limit/);
  assert.throws(() => process.kill(Number(readFileSync(latePid, "utf8")), 0), { code: "ESRCH" });
  assert.equal(run(limit, "true").status, 0, "the stopped job kept the only focused slot");
});

test("only commands that run the complete suite take the full slot", () => {
  const cases: Array<[string | string[], "full" | "focused"]> = [
    ["npm run check", "full"], ["npm test", "full"], ["npm run -s check -- --flag", "full"], ["npm --silent test", "full"],
    ["sh -c set -e\nnpm run check > log 2>&1; tail log", "full"], ["sh -c npm run typecheck && npm test", "full"],
    ["node scripts/run-tests.mjs --concurrency=4", "full"], ["npx tsx --test tests/*.test.ts", "full"],
    ["npm --prefix . run check", "full"], ["node --test " + Array.from({ length: 21 }, (_, index) => `tests/case-${index}.test.ts`).join(" "), "full"],
    ["npm -w packages/host run typecheck", "focused"],
    ["npm run check:size", "focused"], ["npm run typecheck", "focused"], ["npm run build", "focused"],
    ["node scripts/run-tests.mjs --team-check-stop", "focused"], ["node --import tsx --test tests/check.test.ts", "focused"],
    ["node scripts/run-tests.mjs --workspace-pool-gc", "focused"], ["node scripts/run-tests.mjs --team-typo", "full"],
    ["node scripts/run-tests.mjs --team-check-stop-extra", "full"],
    ["node scripts/run-tests.mjs --team-check-stop=off", "full"],
    ["node scripts/run-tests.mjs --concurrency=2 --workspace-pool-gc", "focused"],
    [["sh", "-c", "node scripts/run-tests.mjs", "--workspace-pool-gc"], "full"],
    [["node", "scripts/run-tests.mjs", "--team-leftovers"], "focused"],
    ["npx tsx --test tests/teams-*.test.ts", "focused"],
  ];
  const module = fileURLToPath(new URL("../scripts/cloud-check/line.py", import.meta.url));
  const kinds = JSON.parse(execFileSync("python3", ["-c", `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("line", sys.argv[1])
line = importlib.util.module_from_spec(spec)
spec.loader.exec_module(line)
print(json.dumps([line.slot_kind("npm", command if isinstance(command, list) else [command]) for command in json.loads(sys.argv[2])] + [line.slot_kind("compose", [])]))`,
    module, JSON.stringify(cases.map(([command]) => command))], { encoding: "utf8" }));
  assert.deepEqual(kinds, [...cases.map(([, kind]) => kind), "full"]);
});

function dispatchSchedule(t: TestContext, options: {
  wait?: number;
  refuseA?: boolean;
  aQueuedAt?: number;
  bReadyAt?: number;
  bQueuedUntil?: number;
  probeSeconds?: number;
}) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-busy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = fileURLToPath(new URL("../scripts/cloud-check/", import.meta.url));
  return JSON.parse(execFileSync("python3", ["-c", `import contextlib, io, json, os, sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
import line
root, options = Path(sys.argv[2]), json.loads(sys.argv[3])
line.CAPACITY_WAIT_SECONDS = options.get("wait", line.CAPACITY_WAIT_SECONDS)
now = 0
def sleep(seconds):
    global now
    assert seconds > 0
    now += seconds
probes = {"a": []}
if "bReadyAt" in options:
    probes["b"] = []
queue_checks = []
waiter = line.Place(root / "b") if "bQueuedUntil" in options else None
places = {name: line.Place(root / name) for name in probes}
if "aQueuedAt" in options:
    places["a"].ahead = lambda: int(now == options["aQueuedAt"])
if waiter:
    ahead = places["b"].ahead
    def check_queue():
        queue_checks.append(now)
        if now >= options["bQueuedUntil"]:
            waiter.leave()
        return ahead()
    places["b"].ahead = check_queue
def attempt(runner, receipt, admitted):
    global now
    probes[runner].append(now)
    if "probeSeconds" in options:
        for place in places.values():
            assert line.is_waiting(place.path)
            os.utime(place.path, (0, 0))
        now += options["probeSeconds"]
    if runner == "a" and options.get("refuseA"):
        raise ConnectionRefusedError()
    if runner == "b" and now >= options["bReadyAt"]:
        admitted()
        return 0
output = io.StringIO()
with patch("time.monotonic", lambda: now), patch("time.sleep", sleep), contextlib.redirect_stderr(output):
    try:
        winner, code, receipt = line.dispatch_in_order([(name, name) for name in probes], places, "a" * 64, attempt)
        result = {"winner": winner, "code": code, "receipt": receipt}
    except TimeoutError as error:
        result = {"timeout": str(error)}
print(json.dumps({**result, **probes, "now": now, "queueChecks": queue_checks, "log": output.getvalue()}))`,
    scripts, dir, JSON.stringify(options)], { encoding: "utf8", timeout: 10000 }));
}

test("each busy runner backs off to a four-second retry cap", t => {
  const result = dispatchSchedule(t, { bReadyAt: 600 });
  assert.equal(result.winner, "b");
  assert.equal(result.code, 0);
  assert.deepEqual(result.a, result.b);
  assert.equal(result.b[0], 0);
  assert.equal(result.b.length, 153);
  const intervals = result.b.slice(1).map((time: number, i: number) => time - result.b[i]);
  assert.deepEqual(intervals.slice(0, 2), [1, 2]);
  assert.ok(intervals.slice(2).every((seconds: number) => seconds === 4));
  assert.equal(result.b.at(-1), 603);
});

test("the launcher checks a local queue every second without resetting another runner's busy backoff", t => {
  const result = dispatchSchedule(t, { bReadyAt: 0, bQueuedUntil: 10 });
  assert.deepEqual(result.a, [0, 1, 3, 7]);
  assert.deepEqual(result.queueChecks, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(result.b, [10]);
  assert.equal(result.winner, "b");
});

test("a refused connection leaves the next runner free to accept immediately", t => {
  const result = dispatchSchedule(t, { refuseA: true, bReadyAt: 0 });
  assert.deepEqual(result.a, [0]);
  assert.deepEqual(result.b, [0]);
  assert.equal(result.winner, "b");
  assert.equal(result.now, 0);
});

test("a runner that refuses five consecutive connections returns exit 255", t => {
  const result = dispatchSchedule(t, { refuseA: true });
  assert.deepEqual(result.a, [0, 1, 3, 7, 15]);
  assert.deepEqual([result.winner, result.code, result.receipt], ["a", 255, {}]);
});

test("after five refusals the launcher keeps trying the remaining runner on its own schedule", t => {
  const result = dispatchSchedule(t, { refuseA: true, bReadyAt: 19 });
  assert.deepEqual(result.a, [0, 1, 3, 7, 15]);
  assert.deepEqual(result.b, [0, 1, 3, 7, 11, 15, 19]);
  assert.equal(result.winner, "b");
});

test("a returning caller ahead in line cannot shorten a connection retry", t => {
  const result = dispatchSchedule(t, { refuseA: true, aQueuedAt: 11, bReadyAt: 19 });
  assert.deepEqual(result.a, [0, 1, 3, 7, 15]);
  assert.equal(result.winner, "b");
});

test("busy and refused probes stop at the capacity deadline without a late dispatch", t => {
  for (const refuseA of [false, true]) {
    const result = dispatchSchedule(t, { wait: 5, refuseA });
    assert.equal(result.timeout, "workspace runner pool remained busy until the capacity wait expired");
    assert.equal(result.now, 5);
    assert.deepEqual(result.a, [0, 1, 3]);
    assert.equal(result.log.match(/Dispatch to a/g)?.length, 3);
  }
});

test("slow probes keep every place live and cannot start another dispatch at the deadline", t => {
  const result = dispatchSchedule(t, { wait: 6, bReadyAt: 10, probeSeconds: 2 });
  assert.equal(result.timeout, "workspace runner pool remained busy until the capacity wait expired");
  assert.deepEqual(result.a, [0, 4]);
  assert.deepEqual(result.b, [2]);
  assert.equal(result.now, 6);
});

test("a stalled caller is passed, and the controller reads the launcher's own capacity wait", t => {
  const dir = mkdtempSync(join(tmpdir(), "cloud-line-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
  const observed = JSON.parse(execFileSync("python3", ["-c", `import contextlib, hashlib, importlib.util, io, json, os, sys
from pathlib import Path
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module
scripts, state = Path(sys.argv[1]), Path(sys.argv[2])
os.environ["XDG_STATE_HOME"] = str(state)
line = load("line", scripts / "cloud-check" / "line.py")
controller = load("controller", scripts / "cloud-revision.py")
first, second = line.Place(state / "line"), line.Place(state / "line")
counts = [second.ahead()]
os.utime(first.path, (0, 0))
counts.append(second.ahead())
first.refresh()
counts.append(second.ahead())
line.CAPACITY_WAIT_SECONDS, line.CAPACITY_POLL_SECONDS = 1.5, 0.2
answers = iter([None, ConnectionRefusedError()])
def attempt(transport, receipt, admitted):
    answer = next(answers, None)
    if answer:
        raise answer
output = io.StringIO()
with contextlib.redirect_stderr(output):
    try:
        os.utime(first.path, (0, 0))
        line.dispatch_in_order([("runner-a", [])], {"runner-a": second}, "a" * 64, attempt)
    except TimeoutError as error:
        print("cloud-check: " + str(error), file=sys.stderr)
    third = line.Place(state / "line")
    first.refresh()
    try:
        line.dispatch_in_order([("runner-a", [])], {"runner-a": third}, "a" * 64, attempt)
    except TimeoutError as error:
        print("cloud-check: " + str(error), file=sys.stderr)
text = output.getvalue()
end = text.index("expired\\n") + len("expired\\n")
def confirmed(value, runner):
    path = state / "launcher.log"
    path.write_text(value)
    path.chmod(0o600)
    data = value.encode()
    job = {"launcherExit": 2, "runner": runner, "profileSha256": "profile", "sha": "a" * 40, "outputBytes": len(data),
        "commandSha256": hashlib.sha256(json.dumps(["true"], separators=(",", ":")).encode()).hexdigest(), "outputSha256": hashlib.sha256(data).hexdigest()}
    config = {"runners": ["runner-a", "runner-b"], "profileSha256": "profile", "workspace": "fixture", "command": ["true"], "mode": "npm"}
    return controller.confirmed_capacity_wait(state / "launcher.json", job, config)
print(json.dumps({"counts": counts, "headOfLine": text[:end], "behind": text[end:],
    "confirmed": [confirmed(text[:end], "runner-a"), confirmed(text[end:], "runner-a"),
                  confirmed(text[:end], "runner-b"), confirmed("Task output\\n" + text[:end], "runner-a")]}))`,
    scripts, dir], { encoding: "utf8" }));
  assert.deepEqual(observed.counts, [1, 0, 1]);
  assert.match(observed.headOfLine, /is busy; checkout not sent\n[^]*was not reached \(attempt 1 of 5\); checkout not sent\n/);
  assert.match(observed.behind, /^Waiting in line: 1 ahead for runner-a\n/);
  assert.deepEqual(observed.confirmed, [true, true, false, false]);
});

test("implicit dispatch rotates on a real busy reservation, waits cancelably, and releases after disconnect", { timeout: 60000 }, async (t) => {
  const { dir, repo, env } = capacityFixture(t, ["runner-busy", "runner-free"]);
  const hasStandingRunner = existsSync("/etc/infinite-cloud-runner") ||
    (process.platform === "linux" && existsSync("/etc/infinite") && existsSync("/etc/systemd/system/infinite.service"));
  if (hasStandingRunner) await holdStandingFullSlot(t, dir, env);
  const started = join(dir, "started");
  const disconnectedPid = join(dir, "detached-pid");
  const hold = spawn("python3", [client, "--runner", "runner-busy", "--project-command", "--", "node", "-e",
    `require('node:fs').writeFileSync(process.argv[1], 'started'); setTimeout(() => console.log('held guest released'), 60000)`, started],
  { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (hold.exitCode === null) hold.kill("SIGTERM"); });
  const holdClosed = new Promise<number | null>(resolve => hold.once("close", code => resolve(code)));
  let holdOutput = "";
  hold.stdout.setEncoding("utf8").on("data", chunk => { holdOutput += chunk; });
  hold.stderr.setEncoding("utf8").on("data", chunk => { holdOutput += chunk; });
  await eventually(() => existsSync(started), "first command did not start on runner-busy");

  const waiting = spawn("python3", [client, "--runner", "runner-busy", "--project-command", "--", "true"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (waiting.exitCode === null) waiting.kill("SIGTERM"); });
  const waitingClosed = new Promise<number | null>(resolve => waiting.once("close", code => resolve(code)));
  let waitOutput = "";
  waiting.stdout.setEncoding("utf8").on("data", chunk => { waitOutput += chunk; });
  waiting.stderr.setEncoding("utf8").on("data", chunk => { waitOutput += chunk; });
  await eventually(() => waitOutput.includes("Runner runner-busy is busy; checkout not sent"), "explicit busy runner did not enter capacity wait");
  waiting.kill("SIGINT");
  const waitingExit = await waitingClosed;
  assert.equal(waitingExit, 130, waitOutput);

  const rotated = spawnSync("python3", [client, "--project-command", "--", "node", "-e", "console.log('free guest ran'); process.exit(19)"], { cwd: repo, env, encoding: "utf8", timeout: 25000 });
  assert.equal(rotated.status, 19, rotated.stdout + rotated.stderr);
  if (hasStandingRunner) assert.match(rotated.stderr, /Runner standing is busy; checkout not sent/);
  assert.match(rotated.stderr, /Runner runner-busy is busy; checkout not sent/);
  assert.match(rotated.stdout, /RUNNER runner-free exit=19/);
  assert.match(rotated.stdout, /free guest ran/);
  hold.kill("SIGINT");
  const holdExit = await holdClosed;
  assert.equal(holdExit, 130, holdOutput);

  const disconnect = spawn("python3", [client, "--runner", "runner-free", "--project-command", "--", "node", "-e",
    `const {spawn}=require('node:child_process'); const fs=require('node:fs'); const child=spawn('sleep',['60'],{detached:true,stdio:'ignore'}); child.unref(); fs.writeFileSync(process.argv[1], String(child.pid)); setInterval(()=>{},1000)`, disconnectedPid],
  { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (disconnect.exitCode === null) disconnect.kill("SIGTERM"); });
  const disconnectClosed = new Promise<number | null>(resolve => disconnect.once("close", code => resolve(code)));
  await eventually(() => existsSync(disconnectedPid), "disconnect command did not start its child");
  const pid = Number(readFileSync(disconnectedPid, "utf8"));
  disconnect.kill("SIGTERM");
  await disconnectClosed;
  await eventually(() => {
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] === "Z"; }
    catch { return true; }
  }, "contained child survived controller disconnect");
});

test("a fresh non-Node project runs pinned Compose against its working checkout", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "portable-compose-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "project");
  const bin = join(dir, "bin");
  mkdirSync(join(repo, ".infinite"), { recursive: true });
  mkdirSync(bin);
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), PATH: `${bin}:${process.env.PATH}` };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env });
  const run = () => spawnSync("python3", [client, "--runner", "fixture-runner"], { cwd: repo, env, encoding: "utf8" });
  const platform = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  const image = "busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
  writeFileSync(join(repo, ".infinite", "check.json"), JSON.stringify({ version: 1, composeFile: "compose.json", service: "test", platform }));
  writeFileSync(join(repo, "compose.json"), JSON.stringify({ services: { test: {
    image, platform, working_dir: "/checkout", volumes: [".:/checkout:ro"],
    command: ["sh", "verify.sh"], network_mode: "none",
  } } }));
  writeFileSync(join(repo, "verify.sh"), 'set -eu\n[ "$(cat input)" = "$(cat expected)" ] || exit 17\nprintf "fixture-result=%s\\n" "$(cat input)"\n');
  writeFileSync(join(repo, "input"), "committed");
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", ".");
  git("commit", "-qm", "new project");
  writeFileSync(join(repo, "input"), "staged");
  git("add", "input");
  writeFileSync(join(repo, "input"), "working");
  writeFileSync(join(repo, "expected"), "working");
  bindFixtureRunner(dir, repo);
  execFileSync("python3", [client, "--enroll", "fixture-runner"], { cwd: repo, env });
  installFixtureSsh(bin);
  const passed = run();
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /^fixture-result=working$/m);
  const path = /^RECEIPT (.+)$/m.exec(passed.stdout)?.[1];
  assert.ok(path);
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.current, true);
  assert.equal(report.worktreeChanges, 2);
  assert.equal(report.runs[0].receipt.stdout, createHash("sha256").update("fixture-result=working\n").digest("hex"));
  writeFileSync(join(repo, "expected"), "different");
  const failed = run();
  assert.equal(failed.status, 17, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /RESULT FAIL exit=17/);
});

test("an EAS cloud build runs only package build scripts directly, and nothing else leaves the cloud runner", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eas-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { PATH: process.env.PATH ?? "", HOME: dir };
  const wrapper = fileURLToPath(new URL("../scripts/cloud-npm.sh", import.meta.url));
  const run = (env: Record<string, string>) => spawnSync("/bin/sh", [wrapper, "printf 'built %s\\n' \"$0\"", "x"], { cwd: dir, env: { ...base, ...env }, encoding: "utf8" });
  const eas = { EAS_BUILD: "true", EAS_BUILD_RUNNER: "eas-build", EAS_BUILD_GIT_COMMIT_HASH: "abc123" };

  const built = run({ ...eas, npm_lifecycle_event: "build" });
  assert.equal(built.status, 0, built.stderr);
  assert.match(built.stdout, /EAS BUILD event=build commit=abc123/);
  assert.match(built.stdout, /built build/);

  const check = run({ ...eas, npm_lifecycle_event: "check" });
  assert.equal(check.status, 2);
  assert.match(check.stderr, /an EAS cloud build may run only package build scripts/);
  assert.doesNotMatch(check.stdout, /built/);

  for (const env of [{ EAS_BUILD: "true", EAS_BUILD_RUNNER: "local-build-plugin" }, { EAS_BUILD_RUNNER: "eas-build" }, {}]) {
    const local = run({ ...env, npm_lifecycle_event: "build" });
    assert.notEqual(local.status, 0);
    assert.doesNotMatch(local.stdout, /built|EAS BUILD/);
  }
});
