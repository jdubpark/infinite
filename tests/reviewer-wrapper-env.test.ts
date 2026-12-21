import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, type PathLike } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const STRONG: ReportOptions = { tier: "strong", canAllow: true, canCollect: false, classes: [...INTERRUPT_CLASSES] };
const strongClaude: TeamModelProfile = { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" };
const turn: PermissionTurn = {
  purpose: "review", tier: "strong", profile: strongClaude, timeoutMs: 30_000, schema: reportJsonSchema(STRONG),
  system: turnSystemText(STRONG, { interruptClasses: [...INTERRUPT_CLASSES] }),
  prompt: `<<<UNTRUSTED EVIDENCE ab12>>>\n${JSON.stringify({ request: { tool: "Bash", action: "npm test" } })}\n<<<END UNTRUSTED EVIDENCE ab12>>>`,
};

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
    const installPath = (path: PathLike) => typeof path === "string" && (path === "/opt" || path.startsWith("/opt/")) ? join(base, path) : path;
    let foreignOwner: string | undefined;
    t.mock.method(fs, "lstatSync", (path: PathLike) => {
      const stat = lstatSync(installPath(path));
      if (stat.uid === uid) stat.uid = 0;
      if (path === foreignOwner) stat.uid = 1001;
      return stat;
    });
    t.mock.method(fs, "readlinkSync", (path: PathLike) => readlinkSync(installPath(path)));

    const cli = `#!/bin/sh\nPERMISSION_FIXTURE_LOG='${log}' exec '${process.execPath}' '${FIXTURE}' "$@"\n`;
    writeFileSync(join(base, "sudo"), `#!/bin/sh
set -eu
echo "$@" >> '${sudoLog}'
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
    assert.ok(readFileSync(sudoLog, "utf8").includes(`INFINITE_REVIEWER=1 -- ${wrapper} --print`), "sudo receives the reviewer assignment");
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
