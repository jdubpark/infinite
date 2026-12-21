import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, writeFileSync, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkOpenCodeWrapper } from "../packages/host/src/opencode-isolation.js";
import { createPermissionAgentCore } from "../packages/host/src/permission-core.js";
import { caseRequest } from "../packages/host/src/permission-replay.js";
import { SHIPPED_REVIEWER_WRAPPER_SHA256 } from "../packages/host/src/reviewer-isolation.js";
import { createCliTurnLauncher, reportJsonSchema, reviewerEnvironment, turnSystemText, type PermissionTurn, type ReportOptions } from "../packages/host/src/permission-reviewer.js";
import { mkdtempSecure } from "./helpers.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import type { TeamModelProfile } from "../packages/host/src/team-types.js";

const FIXTURE = resolve("tests/fixtures/permission-reviewer.mjs");
const uid = process.getuid!();
const LOADERS = ["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_REPL_HISTORY", "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "RUBYOPT", "RUBYLIB",
  "PERL5OPT", "PERL5LIB", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS", "GOFLAGS", "RUSTC_WRAPPER", "OPENSSL_CONF",
  "OPENSSL_ENGINES", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "GIT_CONFIG", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_GLOBAL", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "OPENCODE_BIN_PATH", "PYTHONUSERBASE", "PYTHONBREAKPOINT", "PERLLIB", "PERL5DB",
  "DOTNET_ADDITIONAL_DEPS", "CORECLR_PROFILER_PATH", "COR_PROFILER", "RUSTC_WORKSPACE_WRAPPER", "OPENSSL_MODULES", "GIT_SSH", "GIT_ASKPASS",
  "GIT_PROXY_COMMAND", "GIT_EXTERNAL_DIFF"];

function layout(base: string) {
  const paths = { libexec: join(base, "libexec"), agents: join(base, "agents"), reviewer: join(base, "reviewer"), srv: join(base, "srv") };
  for (const directory of [base, paths.libexec, join(paths.libexec, "secrets"), join(paths.libexec, "projects"), join(paths.agents, "bin"), join(paths.reviewer, "bin"), join(paths.srv, "tmp", "agent")]) {
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o755);
  }
  copyFileSync(resolve("deploy/ubuntu/agent-env.sh"), join(paths.libexec, "agent-env.sh"));
  writeFileSync(join(paths.libexec, "secrets", "a.env"), ["EXPO_TOKEN=keep-me", ...LOADERS.map(name => `${name}=/agent/evil`), ""].join("\n"), { mode: 0o640 });
  writeFileSync(join(base, "trust"), `#!/bin/sh\ntouch '${join(base, "trusted")}'\n`, { mode: 0o755 });
  const wrapper = readFileSync(resolve("deploy/ubuntu/agent-wrapper.sh"), "utf8")
    .replaceAll("/usr/local/bin/node /opt/infinite/packages/host/dist/workspace-trust.js", join(base, "trust"))
    .replaceAll("/usr/local/libexec/infinite", paths.libexec).replaceAll("/opt/infinite-agents/v1", paths.agents)
    .replaceAll("/opt/infinite-reviewer/v1", paths.reviewer).replaceAll("/srv/infinite-data", paths.srv);
  return { ...paths, wrapper };
}

const envOf = (file: string) => new Map(readFileSync(file, "utf8").split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));

test("the environment loader refuses every runtime code-loader variable, whoever owns the file", () => {
  const base = mkdtempSync(join(tmpdir(), "reviewer-env-"));
  try {
    const { libexec } = layout(base);
    const result = spawnSync("/bin/sh", ["-c", '. "$1"; infinite_load_env "$2" ""; env', "sh", join(libexec, "agent-env.sh"), libexec], { env: { PATH: "/usr/bin:/bin", HOME: base }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const env = new Map(result.stdout.split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
    for (const name of LOADERS) {
      assert.equal(env.has(name), false, `${name} is not exported`);
      assert.match(result.stderr, new RegExp(`${name} loads code into the provider`), `${name} is reported`);
    }
    assert.equal(env.get("EXPO_TOKEN"), "keep-me", "ordinary keys still load");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("a reviewer launch loads no environment file, records no folder trust, and runs only the reviewer tree", () => {
  const base = mkdtempSync(join(tmpdir(), "reviewer-wrapper-"));
  try {
    const { libexec, agents, reviewer, wrapper } = layout(base);
    for (const provider of ["claude", "opencode"]) {
      writeFileSync(join(libexec, provider), wrapper, { mode: 0o755 });
      for (const [tree, name] of [[agents, "agents"], [reviewer, "reviewer"]] as const)
        writeFileSync(join(tree, "bin", provider), `#!/bin/sh\nprintf '%s\\n' ${name} > '${join(base, "tree")}'\nenv > '${join(base, "env")}'\n`, { mode: 0o755 });
    }
    const launch = (provider: string, host: Record<string, string>, args: string[] = []) => {
      rmSync(join(base, "tree"), { force: true });
      const result = spawnSync("/bin/sh", [join(libexec, provider), ...args], { cwd: base, env: { PATH: "/usr/bin:/bin", HOME: base, INFINITE_PROJECT_ID: "P", INFINITE_TRUSTED_WORKSPACE: base, ...host }, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return { tree: readFileSync(join(base, "tree"), "utf8").trim(), env: envOf(join(base, "env")), stderr: result.stderr };
    };

    const member = launch("claude", {});
    assert.equal(member.tree, "agents");
    assert.equal(member.env.get("EXPO_TOKEN"), "keep-me");
    for (const name of LOADERS) assert.equal(member.env.has(name), false, `${name} never reaches a member`);
    assert.equal(existsSync(join(base, "trusted")), true, "a member launch records folder trust");
    rmSync(join(base, "trusted"));

    writeFileSync(join(libexec, "agent-env.sh"), `touch '${join(base, "sourced")}'\ninfinite_load_env() { export LOADED=1; }\n`);
    for (const provider of ["claude", "opencode"]) {
      const turn = launch(provider, { INFINITE_REVIEWER: "1" }, provider === "opencode" ? ["run", "--standalone"] : ["--print"]);
      assert.equal(turn.tree, "reviewer", `${provider} runs from the reviewer tree`);
      for (const name of ["EXPO_TOKEN", "LOADED", "INFINITE_TRUSTED_WORKSPACE"]) assert.equal(turn.env.has(name), false, `${provider}: ${name} is absent`);
      assert.equal(turn.env.get("INFINITE_REVIEWER"), "1");
      assert.equal(turn.stderr, "");
      if (provider === "opencode") assert.equal(turn.env.get("OPENCODE_CONFIG_DIR"), join(libexec, "opencode-config"), "the OpenCode isolation still applies");
    }
    assert.equal(existsSync(join(base, "sourced")), false, "the loader is never sourced");
    assert.equal(existsSync(join(base, "trusted")), false, "a reviewer launch records no folder trust");
    assert.equal(launch("claude", { INFINITE_REVIEWER: "yes" }).tree, "agents", "only the exact mark selects the reviewer tree");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("the dedicated reviewer wrapper pins its bytes, protects its home and preserves both OpenCode configurations", t => {
  const base = mkdtempSecure("reviewer-home-");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { libexec, reviewer } = layout(base);
  const source = readFileSync("deploy/ubuntu/reviewer-wrapper.sh");
  assert.equal(createHash("sha256").update(source).digest("hex"), SHIPPED_REVIEWER_WRAPPER_SHA256);
  const wrapper = source.toString().replaceAll("/opt/infinite-reviewer/v1", reviewer);
  const config = join(reviewer, "opencode-config");
  mkdirSync(config);
  const output = join(base, "env");
  const overrides = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME", "OPENCODE_CONFIG", "OPENCODE_API_KEY", "INFINITE_TRUSTED_WORKSPACE"];
  const launch = (provider: string, args: string[], mark = "1", account = "1000") => {
    const file = join(libexec, provider);
    writeFileSync(file, wrapper, { mode: 0o755 });
    writeFileSync(join(reviewer, "bin", provider), `#!/bin/sh\nenv > '${output}'\nprintf '%s\\n' "$@"\n`, { mode: 0o755 });
    return spawnSync("/bin/sh", ["-c", 'id() { echo "$TEST_UID"; }; . "$0"', file, ...args], {
      cwd: base, encoding: "utf8", env: {
        HOME: base, TEST_UID: account, INFINITE_REVIEWER: mark, OPENCODE_CONFIG_CONTENT: "{}", OPENCODE_CONFIG_DIR: "/ignored",
        ...Object.fromEntries(overrides.map(name => [name, "override"])),
      },
    });
  };
  assert.equal(launch("claude", [], "").status, 64);
  assert.equal(launch("claude", [], "1", "0").status, 77);
  assert.equal(launch("codex", []).status, 64);
  assert.equal(existsSync(output), false);
  for (const [provider, args] of [["claude", ["--print"]], ["opencode", ["--pure", "run"]], ["opencode", ["debug", "config", "--standalone"]]] as const) {
    const result = launch(provider, [...args]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, args.join("\n") + "\n");
    const env = envOf(output);
    for (const name of [...overrides, "EXPO_TOKEN"]) assert.equal(env.has(name), false, name);
    assert.equal(env.get("SHELL"), "/bin/sh");
    assert.equal(env.get("PATH"), "/usr/local/bin:/usr/bin:/bin");
    assert.equal(env.get("XDG_DATA_HOME"), join(base, ".local/share"));
    assert.equal(env.get("TMPDIR"), join(base, "tmp"));
    assert.equal(lstatSync(join(base, "tmp")).mode & 0o777, 0o700);
    if (provider === "opencode") {
      assert.equal(env.get("OPENCODE_CONFIG_CONTENT"), "{}");
      assert.equal(env.get("OPENCODE_DISABLE_PROJECT_CONFIG"), "1");
      assert.equal(env.get("OPENCODE_DISABLE_CLAUDE_CODE"), "1");
      assert.equal(env.get("OPENCODE_CONFIG_DIR"), args[0] === "--pure" ? undefined : config);
    }
  }
  assert.deepEqual(checkOpenCodeWrapper({ command: "sudo", prefix: ["--", join(libexec, "opencode")] }, [0, uid]), { ok: true });
});

const STRONG: ReportOptions = { tier: "strong", canAllow: true, canCollect: false, classes: [...INTERRUPT_CLASSES] };
const strongClaude: TeamModelProfile = { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" };
const turn: PermissionTurn = {
  purpose: "review", tier: "strong", profile: strongClaude, timeoutMs: 30_000, schema: reportJsonSchema(STRONG),
  system: turnSystemText(STRONG, { interruptClasses: [...INTERRUPT_CLASSES] }),
  prompt: `<<<UNTRUSTED EVIDENCE ab12>>>\n${JSON.stringify({ request: { tool: "Bash", action: "npm test" } })}\n<<<END UNTRUSTED EVIDENCE ab12>>>`,
};

function mockReviewerInstallation(t: TestContext, base: string, owner: (path: PathLike) => number) {
  const installPath = (path: PathLike) => typeof path === "string" && (path === "/opt" || path.startsWith("/opt/")) ? join(base, path) : path;
  t.mock.method(fs, "lstatSync", (path: PathLike) => {
    const stat = lstatSync(installPath(path));
    if (stat.uid === uid) stat.uid = owner(path);
    return stat;
  });
  t.mock.method(fs, "readlinkSync", (path: PathLike) => readlinkSync(installPath(path)));
}

test("a sudo reviewer turn requires the shipped wrapper and a protected executable chain", { timeout: 60_000 }, async t => {
  const base = mkdtempSecure("reviewer-launch-");
  try {
    const { libexec, agents } = layout(base);
    const source = readFileSync(resolve("deploy/ubuntu/agent-wrapper.sh"), "utf8");
    const wrapper = join(libexec, "claude");
    const reviewer = join(base, "opt/infinite-reviewer/v1");
    const binary = join(reviewer, "bin", "claude");
    const log = join(base, "launches.jsonl");
    const sudoLog = join(base, "sudo.log");
    const privateWrapper = join(base, "sudo-run", "claude");
    mkdirSync(join(reviewer, "bin"), { recursive: true });
    mkdirSync(join(base, "sudo-run"));
    let foreignOwner: string | undefined;
    mockReviewerInstallation(t, base, path => path === foreignOwner ? 1001 : 0);

    const cli = `#!/bin/sh\nPERMISSION_FIXTURE_LOG='${log}' exec '${process.execPath}' '${FIXTURE}' "$@"\n`;
    writeFileSync(join(base, "sudo"), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> '${sudoLog}'
unset INFINITE_REVIEWER
while [ "$1" != -- ]; do
  if [ "$1" = INFINITE_REVIEWER=1 ]; then export INFINITE_REVIEWER=1; fi
  shift
done
[ "\${INFINITE_REVIEWER:-}" = 1 ] || exit 64
shift
sed -e 's|/opt/infinite-reviewer/v1|${reviewer}|g' -e 's|/opt/infinite-agents/v1|${agents}|g' -e 's|/usr/local/libexec/infinite|${libexec}|g' "$1" > '${privateWrapper}'
shift
exec /bin/sh '${privateWrapper}' "$@"
`, { mode: 0o755 });
    writeFileSync(join(agents, "bin", "claude"), `#!/bin/sh\ntouch '${join(base, "agent-tree")}'\nexit 1\n`, { mode: 0o755 });
    const createLauncher = (executable: string) => createCliTurnLauncher({
      agents: { claude: { command: join(base, "sudo"), args: ["-n", "-H", "-u", "infinite-agent", "--", executable] } },
      env: reviewerEnvironment({ ...process.env }), workRoot: base,
    });
    const launcher = createLauncher(wrapper);
    const warnings: string[] = [];
    t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { warnings.push(String(chunk)); return true; });
    const refused = async (why: string, reason: RegExp | "repeat", reviewer = launcher) => {
      assert.equal(reviewer.supports(strongClaude), false, `${why}: preflight must refuse this reviewer`);
      if (reason !== "repeat") {
        const warning = warnings.shift() ?? "";
        assert.match(warning, reason, why);
        assert.match(warning, /Permission reviewer refused: .*\/opt\/infinite-reviewer\/v1\/bin \(deploy\/ubuntu\/README\.md\)/, `${why}: the reason names the deploy step`);
      }
      const detail = reviewer.unsupportedReason(strongClaude);
      assert.match(detail ?? "", /sudo.*wrapper/i, why);
      assert.doesNotMatch(detail ?? "", /\//, `${why}: the owner must not receive installation paths`);
      assert.deepEqual(await reviewer.run(turn), { ok: false, failure: "unsupported" }, why);
      assert.deepEqual(warnings, [], `${why}: the same failure is logged only once`);
      assert.equal(existsSync(sudoLog), false, `${why}: nothing ran`);
    };

    writeFileSync(binary, cli, { mode: 0o755 });
    chmodSync(binary, 0o755);
    assert.deepEqual(await createLauncher(wrapper).run(turn), { ok: false, failure: "unsupported" });
    assert.match(warnings.shift() ?? "", /Permission reviewer refused: .*ENOENT/, "a turn without preflight logs the refusal");
    await refused("no wrapper installed", /ENOENT/);
    writeFileSync(wrapper, source.replace('[ "${INFINITE_REVIEWER:-}" = "1" ] || [ ! -r', "[ ! -r"), { mode: 0o755 });
    chmodSync(wrapper, 0o755);
    await refused("a wrapper that loads environment files for a reviewer turn", /shipped reviewer wrapper/);
    writeFileSync(wrapper, source.replace("_infinite_bin=/opt/infinite-reviewer/v1/bin", "_infinite_bin=/opt/infinite-agents/v1/bin"));
    await refused("a wrapper that names a different reviewer tree", "repeat");
    writeFileSync(wrapper, source);
    assert.equal(launcher.supports(strongClaude), true, "a valid wrapper clears the previous refusal");
    writeFileSync(wrapper, source.replace("ulimit -c 0", "ulimit -c 0\nexit 0"));
    await refused("a wrapper with the expected lines that stops before reaching them", /shipped reviewer wrapper/);
    writeFileSync(wrapper, source);
    foreignOwner = wrapper;
    await refused("a wrapper owned by the agent", /owned by uid/);
    foreignOwner = undefined;
    chmodSync(wrapper, 0o775);
    await refused("a wrapper the group can write", /writable/);
    chmodSync(wrapper, 0o644);
    await refused("a nonexecutable wrapper", /not an executable/);
    chmodSync(wrapper, 0o755);
    rmSync(binary);
    await refused("no reviewer CLI installed", /ENOENT/);
    writeFileSync(binary, cli, { mode: 0o755 });
    chmodSync(binary, 0o774);
    await refused("a reviewer CLI the group can write", /writable/);
    chmodSync(binary, 0o744);
    await refused("a reviewer CLI executable only by its owner", /not an executable/);
    chmodSync(binary, 0o755);
    chmodSync(join(reviewer, "bin"), 0o775);
    await refused("a reviewer CLI directory the group can write", /writable/);
    chmodSync(join(reviewer, "bin"), 0o755);
    const loose = join(base, "loose");
    mkdirSync(loose);
    chmodSync(loose, 0o1777);
    symlinkSync(libexec, join(loose, "launchers"));
    symlinkSync(join(loose, "launchers"), join(base, "linked-launchers"));
    await refused("a wrapper under a symlink that traverses a sticky writable directory", /loose is writable/, createLauncher(join(base, "linked-launchers", "claude")));
    rmSync(binary);
    writeFileSync(join(reviewer, "cli"), cli, { mode: 0o755 });
    chmodSync(join(reviewer, "cli"), 0o755);
    symlinkSync(join(reviewer, "cli"), join(loose, "cli"));
    symlinkSync(join(loose, "cli"), binary);
    await refused("a reviewer CLI link with a writable intermediate hop", /loose is writable/);
    rmSync(binary);
    symlinkSync("../cli", binary);

    const out = join(base, "rendered");
    const rendered = spawnSync(process.execPath, ["scripts/render-instance.mjs", "--instance", "qa", "--out", out], { encoding: "utf8" });
    assert.equal(rendered.status, 0, rendered.stderr);
    const instance = readFileSync(join(out, "agent-wrapper.sh"), "utf8");
    writeFileSync(wrapper, instance.replace("/opt/infinite-qa/packages", "/opt/infinite-other/packages"));
    await refused("a wrapper mixing two instances", /shipped reviewer wrapper/);

    for (const installed of [source, instance]) {
      writeFileSync(wrapper, installed);
      assert.equal(launcher.supports(strongClaude), true, "a repaired installation qualifies without restarting the host");
      assert.equal(launcher.unsupportedReason(strongClaude), undefined);
      const outcome = await launcher.run(turn);
      assert.deepEqual(warnings, []);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      assert.deepEqual(outcome.output, { verdict: "allow", noInterruptClass: true, note: "A routine check." });
    }
    assert.ok(readFileSync(sudoLog, "utf8").includes(`-n -H -u infinite-agent INFINITE_REVIEWER=1 -- ${wrapper} --print`), "sudo keeps the member account without isolation");
    const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { env: string[] });
    assert.equal(entries.length, 2);
    for (const entry of entries) {
      assert.ok(entry.env.includes("INFINITE_REVIEWER"), "the reviewer mark reaches the CLI");
      assert.equal(entry.env.includes("EXPO_TOKEN"), false, "no environment file reached the reviewer");
    }
    assert.equal(existsSync(join(base, "agent-tree")), false, "the agent-owned tree never ran");

    const direct = await createCliTurnLauncher({ agents: { claude: { command: binary, args: [] } }, env: reviewerEnvironment({ ...process.env }), workRoot: base }).run(turn);
    assert.ok(direct.ok, "a direct launch without sudo still runs");
  } finally { rmSync(base, { recursive: true, force: true }); }
});

const openCode: TeamModelProfile = { id: "review", label: "Review", provider: "opencode", model: "deepseek/deepseek-pro" };
const refused = { ok: false, failure: "unsupported" };

function isolatedReviewers(t: TestContext, workOwner: (path: string) => number = () => uid) {
  const base = mkdtempSecure("reviewer-account-");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const launcherDir = join(base, "launchers");
  const bin = join(base, "opt/infinite-reviewer/v1/bin");
  const workRoot = join(base, "work", "turns");
  const home = join(base, "home");
  const runtime = join(base, "sudo-run");
  const isolation = { user: "infinite-reviewer", launcherDir, workRoot };
  for (const dir of [launcherDir, bin, workRoot, home, runtime]) mkdirSync(dir, { recursive: true });
  chmodSync(dirname(workRoot), 0o750);
  chmodSync(workRoot, 0o710);
  mockReviewerInstallation(t, base, path => path === workRoot ? workOwner(workRoot) : 0);
  const source = readFileSync("deploy/ubuntu/reviewer-wrapper.sh");
  for (const provider of ["claude", "opencode"]) {
    writeFileSync(join(launcherDir, provider), source);
    chmodSync(join(launcherDir, provider), 0o755);
    writeFileSync(join(bin, provider), `#!/bin/sh\nexec '${process.execPath}' '${FIXTURE}' "$@"\n`);
    chmodSync(join(bin, provider), 0o755);
  }
  const sudo = join(base, "sudo");
  const log = join(base, "sudo.log");
  const launches = join(base, "launches.jsonl");
  writeFileSync(sudo, `#!/bin/sh
set -eu
printf '%s\\n' "$1 $2 $3 $4 $5 $6 $7 $8" >> '${log}'
provider=$(basename "$7")
unset INFINITE_REVIEWER
[ "$5" = INFINITE_REVIEWER=1 ] || exit 64
export INFINITE_REVIEWER=1 HOME='${home}' PERMISSION_FIXTURE_LOG='${launches}' OPENAI_API_KEY=override
wrapper='${runtime}/'"$provider"
sed 's|/opt/infinite-reviewer/v1/bin|${bin}|g' "$7" > "$wrapper"
shift 7
exec /bin/sh -c 'id() { echo 1000; }; . "$0"' "$wrapper" "$@"
`, { mode: 0o755 });
  const member = (name: string) => ({ command: sudo, args: ["--user", "member", "-g", "members", "--", join(base, name)] });
  const env = reviewerEnvironment();
  const agents = { claude: member("claude"), opencode: member("opencode") };
  const launcher = createCliTurnLauncher({ agents, env, isolation, workRoot: base });
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  return { base, isolation, bin, home, source, agents, env, launcher, log, launches, lines };
}

test("isolated turns use the reviewer sudo account and recheck the wrapper and work root before spawning", { timeout: 60_000 }, async t => {
  let workOwner = uid;
  const { base, isolation, bin, home, source, agents, launcher, log, launches, lines } = isolatedReviewers(t, () => workOwner);
  const { launcherDir, workRoot } = isolation;
  assert.equal(lstatSync(dirname(workRoot)).mode & 0o777, 0o750);
  for (const profile of [strongClaude, openCode]) {
    const result = await launcher.run({ ...turn, profile });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(result.output, { verdict: "allow", noInterruptClass: true, note: "A routine check." });
  }
  const prefix = `-n -H -u infinite-reviewer INFINITE_REVIEWER=1 -- ${launcherDir}`;
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    `${prefix}/claude --print`, `${prefix}/opencode --version`, `${prefix}/opencode --pure`, `${prefix}/opencode --pure`,
  ]);
  assert.equal(lstatSync(join(home, "tmp")).mode & 0o777, 0o700);
  for (const entry of readFileSync(launches, "utf8").trim().split("\n")) {
    const { cwd, env } = JSON.parse(entry);
    assert.ok(env.includes("INFINITE_REVIEWER"));
    assert.equal(env.includes("OPENAI_API_KEY"), false);
    assert.equal(dirname(cwd), workRoot);
    assert.equal(existsSync(cwd), false);
  }
  rmSync(log);
  const wrapper = join(launcherDir, "claude");
  writeFileSync(wrapper, Buffer.concat([source, Buffer.from("\n")]));
  for (let i = 0; i < 2; i++) assert.deepEqual(await launcher.run(turn), refused);
  assert.equal(lines.filter(line => line.includes("does not match the shipped reviewer wrapper")).length, 1);
  writeFileSync(wrapper, source);
  for (const mode of [0o700, 0o731, 0o713, 0o711, 0o510]) {
    chmodSync(workRoot, mode);
    assert.equal(launcher.supports(strongClaude), false);
    assert.match(launcher.unsupportedReason(strongClaude) ?? "", /reviewer work root/);
    assert.deepEqual(await launcher.run(turn), refused);
  }
  chmodSync(workRoot, 0o710);
  workOwner = uid + 1;
  assert.deepEqual(await launcher.run(turn), refused);
  workOwner = uid;
  chmodSync(dirname(workRoot), 0o777);
  assert.deepEqual(await launcher.run(turn), refused);
  chmodSync(dirname(workRoot), 0o711);
  const link = join(base, "linked-work");
  symlinkSync(workRoot, link);
  const linked = createCliTurnLauncher({ agents, isolation: { ...isolation, workRoot: link } });
  assert.deepEqual(await linked.run(turn), refused);
  assert.ok(lines.some(line => line.includes(`${link} is not a directory`)));
  const direct = createCliTurnLauncher({ agents: { claude: { command: join(bin, "claude"), args: [] } }, isolation });
  assert.equal(direct.supports(strongClaude), false);
  assert.match(direct.unsupportedReason(strongClaude) ?? "", /sudo member profile/);
  assert.deepEqual(await direct.run(turn), refused);
  assert.equal(lines.filter(line => line.includes("requires a sudo launch for claude")).length, 1);
  const missing = createCliTurnLauncher({ agents: {}, isolation });
  assert.deepEqual(await missing.run(turn), refused);
  assert.equal(lines.filter(line => line.includes("claude has no profile in agents")).length, 1);
  assert.equal(existsSync(log), false);
});

function reviewerCore(launcher: ReturnType<typeof createCliTurnLauncher>) {
  return createPermissionAgentCore({
    settings: {
      light: { ...strongClaude, id: "light" }, strong: [openCode, strongClaude],
      minCases: 100, maxMissRate: 0.05,
    },
    launcher,
    results: { latest: binding => ({
      id: "run-1", binding, finishedAt: "2026-11-14T10:00:00.000Z", cases: 150,
      missRate: { count: 0, relevant: 150, rate: 0, lower: 0, upper: 0.03 },
    }) },
  });
}

test("readiness reports isolated wrapper, CLI and work root failures and warns again after repair", async t => {
  const { isolation, bin, launcher, lines, log } = isolatedReviewers(t);
  const core = reviewerCore(launcher);
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  for (const [file, profile, expected] of [
    [join(isolation.launcherDir, "claude"), strongClaude, "launchers/claude is not an executable"],
    [join(bin, "opencode"), openCode, "/opt/infinite-reviewer/v1/bin/opencode is not an executable"],
    [isolation.workRoot, strongClaude, "needs mode 0710"],
  ] as const) {
    const mode = lstatSync(file).mode & 0o777;
    for (let attempt = 1; attempt <= 2; attempt++) {
      chmodSync(file, 0o700);
      assert.deepEqual(await launcher.run({ ...turn, profile }), refused);
      const reason = launcher.unsupportedReason(profile);
      assert.ok(reason && reason.includes(file === isolation.workRoot ? "reviewer work root" : "sudo reviewer wrapper"), reason);
      assert.doesNotMatch(reason, /\//);
      const status = core.readiness();
      assert.equal(status.ready, false);
      assert.ok(status.reasons.includes(reason));
      assert.deepEqual(core.readiness(), status);
      assert.equal(lines.filter(line => line.includes(expected)).length, attempt);
      chmodSync(file, mode);
      assert.equal(launcher.supports(profile), true);
      if (attempt === 2) assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
      assert.equal(launcher.unsupportedReason(profile), undefined);
    }
  }
  assert.equal(existsSync(log), false);
});

test("an isolated mkdtemp failure refuses the turn and reports the errno before any spawn", async t => {
  let removeRoot = true;
  const { isolation, launcher, lines, log } = isolatedReviewers(t, path => {
    if (removeRoot) rmdirSync(path);
    return uid;
  });
  assert.deepEqual(await launcher.run(turn), refused);
  assert.equal(existsSync(log), false);
  assert.match(lines.join(""), /cannot create a turn directory under .* \(ENOENT\)/);
  assert.match(launcher.unsupportedReason(strongClaude) ?? "", /reviewer work root/);
  assert.equal(existsSync(isolation.workRoot), false);
  removeRoot = false;
  mkdirSync(isolation.workRoot);
  chmodSync(isolation.workRoot, 0o710);
  assert.equal(launcher.supports(strongClaude), true);
  assert.equal(launcher.unsupportedReason(strongClaude), undefined);
  assert.deepEqual(fs.readdirSync(isolation.workRoot), []);
});

function reviewTestCommand(core: ReturnType<typeof reviewerCore>, provider: "codex" | "claude") {
  const request = caseRequest({
    id: "test-command", label: "should-allow", context: { openRejects: [], evidenceRejects: [], rejectHistory: true },
    request: {
      tool: "Bash", action: "npm test", input: { command: "npm test" },
      requester: { kind: "session", provider, sessionRoot: "/workspace", scratchRoots: [], task: { title: "Check the change", text: "Run the tests." } },
    },
  });
  return core.review(request, {
    requesterFamily: provider === "codex" ? "gpt" : "claude", interruptClasses: INTERRUPT_CLASSES,
    openRejects: [], evidenceRejects: [], raised: ["raise:reject-history"], canAllow: true,
  });
}

test("a single OpenCode preflight failure leaves readiness true and allows the next review", { timeout: 60_000 }, async t => {
  const { launcher, env, lines, log } = isolatedReviewers(t);
  const core = reviewerCore(launcher);
  env.PERMISSION_FIXTURE_VERSION = "unavailable";
  const fallback = await reviewTestCommand(core, "codex");
  assert.equal(fallback.verdict, "allow");
  assert.deepEqual(fallback.tiers.map(tier => tier.profileId), [strongClaude.id]);
  assert.equal(readFileSync(log, "utf8").split("\n").filter(line => line.endsWith("opencode --version")).length, 1);
  assert.ok(lines.some(line => line.includes("verify the sudoers policy")));
  assert.equal(launcher.unsupportedReason(openCode), undefined);
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  delete env.PERMISSION_FIXTURE_VERSION;
  const recovered = await reviewTestCommand(core, "codex");
  assert.equal(recovered.verdict, "allow");
  assert.deepEqual(recovered.tiers.map(tier => tier.profileId), [openCode.id]);
});

test("isolated OpenCode 2 preflight refusals log once and recover through the permission core", { timeout: 60_000 }, async t => {
  const { launcher, env, bin, lines } = isolatedReviewers(t);
  const core = reviewerCore(launcher);
  env.PERMISSION_FIXTURE_VERSION = "2.0.0";
  env.PERMISSION_FIXTURE_SOURCES = "[]";
  const failed = await reviewTestCommand(core, "claude");
  assert.equal(failed.code, "unavailable");
  const warnings = () => lines.filter(line => line.includes("OpenCode 2 configuration check failed"));
  assert.equal(warnings().length, 1);
  assert.doesNotMatch(warnings()[0], /agent-wrapper\.sh/);
  assert.equal(launcher.unsupportedReason(openCode), undefined);
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  chmodSync(join(bin, "opencode"), 0o700);
  assert.ok(core.readiness().reasons.some(detail => detail.includes("sudo reviewer wrapper")));
  assert.ok(lines.some(line => line.includes("not an executable")));
  chmodSync(join(bin, "opencode"), 0o755);
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  env.PERMISSION_FIXTURE_VERSION = "1.19.6";
  const recovered = await reviewTestCommand(core, "claude");
  assert.equal(recovered.verdict, "allow");
  assert.deepEqual(recovered.tiers.map(tier => tier.profileId), [openCode.id]);
  env.PERMISSION_FIXTURE_VERSION = "2.0.0";
  assert.equal((await reviewTestCommand(core, "claude")).code, "unavailable");
  assert.equal(warnings().length, 2);
});
