import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createCliTurnLauncher } from "../packages/host/src/permission-reviewer.js";

function mockManagedPolicy(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: "linux" });
  const system = "/etc/opencode";
  const policy = join(system, "opencode.json");
  const source = resolve("deploy/ubuntu/opencode.json");
  const stat = fs.lstatSync, read = fs.readFileSync, list = fs.readdirSync;
  t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
    if (path === system || path === "/etc") return stat("/", options);
    if (path === policy) return Object.assign(stat(source, options)!, { uid: 0, mode: 0o100644 });
    return stat(path, options);
  });
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => args[0] === system ? ["opencode.json"] : list(...args));
  t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, options?: BufferEncoding) => read(path === policy ? source : path, options));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", original);
  });
}

function install() {
  const root = mkdtempSync(join(tmpdir(), "opencode-wrapper-"));
  const libexec = join(root, "libexec");
  const bin = join(root, "opt", "bin");
  mkdirSync(join(libexec, "projects"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  copyFileSync(resolve("deploy/ubuntu/agent-env.sh"), join(libexec, "agent-env.sh"));
  const source = readFileSync(resolve("deploy/ubuntu/agent-wrapper.sh"), "utf8")
    .replaceAll("/opt/infinite-reviewer/v1", join(root, "reviewer"))
    .replaceAll("/usr/local/libexec/infinite", libexec).replaceAll("/opt/infinite-agents/v1", join(root, "opt")).replaceAll("/srv/infinite-data", join(root, "srv"));
  const wrapper = join(libexec, "opencode");
  writeFileSync(wrapper, source, { mode: 0o755 });
  const out = join(root, "env.out");
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nenv > '${out}'\nprintf '%s\\n' "$@" > '${out}.args'\n`, { mode: 0o755 });
  writeFileSync(join(libexec, "projects", "P.env"), [
    "OPENCODE_CONFIG=/agent/evil.json", "OPENCODE_CONFIG_DIR=/agent/config", "OPENCODE_DISABLE_PROJECT_CONFIG=0", "OPENCODE_X=1", "OPENCODE_API_KEY=file-key", "EXPO_TOKEN=keep-me", "",
  ].join("\n"), { mode: 0o640 });
  const launch = (args: string[], cwd: string, host: Record<string, string> = {}) => {
    const result = spawnSync("/bin/sh", [wrapper, ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, INFINITE_PROJECT_ID: "P", ...host }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const env = new Map(readFileSync(out, "utf8").split("\n").filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
    return { env, libexec };
  };
  return { root, launch, wrapper, libexec, out };
}

test("OpenCode selects the reviewer binary for the version, isolation and tool checks, and the turn", async t => {
  mockManagedPolicy(t);
  const { root, wrapper, libexec, out } = install();
  try {
    const fixture = resolve("tests/fixtures/permission-reviewer.mjs");
    const bin = join(root, "reviewer", "bin");
    const log = join(root, "reviewer-calls");
    mkdirSync(bin, { recursive: true });
    const installed = readFileSync(wrapper, "utf8");
    writeFileSync(wrapper, installed.replace(`OPENCODE_CONFIG_DIR=${libexec}/opencode-config`, 'OPENCODE_CONFIG_DIR="$PWD/opencode-config"'));
    writeFileSync(join(libexec, "agent-env.sh"), `touch '${join(root, "loader-read")}'\ninfinite_load_env() { :; }\n`);
    writeFileSync(join(bin, "opencode"), `#!/bin/sh
printf '%s %s %s\\n' "$INFINITE_REVIEWER" "$1" "$2" >> '${log}'
PERMISSION_FIXTURE_VERSION=2.0.0 exec '${process.execPath}' '${fixture}' "$@"
`, { mode: 0o755 });
    const launcher = createCliTurnLauncher({
      agents: { opencode: { command: wrapper, args: [] } },
      env: { HOME: root, INFINITE_REVIEWER: "0" }, workRoot: root,
    });
    const outcome = await launcher.run({
      purpose: "review", tier: "strong", profile: { id: "review", label: "Review", provider: "opencode", model: "example/review" },
      timeoutMs: 20_000, prompt: "Check the request.", schema: {}, system: "Review the request.",
    });
    assert.equal(existsSync(out), false, "no subprocess used the member binary");
    assert.equal(existsSync(join(root, "loader-read")), false, "no subprocess sourced the loader");
    assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"), ["1 --version ", "1 debug config", "1 debug agents", "1 run --standalone"]);
    assert.ok(outcome.ok, JSON.stringify(outcome));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the wrapper isolates every version 2 launch from the agent account and from environment files", () => {
  const { root, launch } = install();
  try {
    const work = join(root, "work");
    mkdirSync(work);
    writeFileSync(join(work, "AGENTS.md"), "rules");
    const { env, libexec } = launch(["run", "--standalone", "--model", "a/b"], work, { OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_SERVER_USERNAME: "infinite" });
    assert.equal(env.get("OPENCODE_CONFIG_DIR"), join(libexec, "opencode-config"));
    assert.equal(env.get("OPENCODE_DISABLE_PROJECT_CONFIG"), "1");
    assert.equal(env.get("OPENCODE_DISABLE_CLAUDE_CODE"), "1");
    for (const name of ["OPENCODE_CONFIG", "OPENCODE_X", "OPENCODE_API_KEY"]) assert.equal(env.has(name), false, `${name} from an environment file is removed`);
    assert.equal(env.get("EXPO_TOKEN"), "keep-me", "other environment file keys still work");
    assert.deepEqual([env.get("OPENCODE_SERVER_PASSWORD"), env.get("OPENCODE_SERVER_USERNAME")], ["pw", "infinite"]);
    assert.deepEqual(JSON.parse(env.get("OPENCODE_CONFIG_CONTENT") ?? "null"), { instructions: [join(work, "AGENTS.md")] }, "workspace instructions are passed as text and no plugin entry");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the wrapper keeps the host's configuration content, names no instructions without files, and skips paths it cannot quote", () => {
  const { root, launch } = install();
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const reviewer = JSON.stringify({ agents: { review: { mode: "primary" } } });
    assert.equal(launch(["debug", "agents", "--standalone"], work, { OPENCODE_CONFIG_CONTENT: reviewer }).env.get("OPENCODE_CONFIG_CONTENT"), reviewer);
    assert.equal(launch(["run", "--standalone"], work).env.has("OPENCODE_CONFIG_CONTENT"), false);
    const odd = join(root, "odd dir");
    mkdirSync(odd);
    writeFileSync(join(odd, "AGENTS.md"), "x");
    assert.equal(launch(["run", "--standalone"], odd).env.has("OPENCODE_CONFIG_CONTENT"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a launch without --standalone is left as it was", () => {
  const { root, launch } = install();
  try {
    const work = join(root, "work");
    mkdirSync(work);
    const { env } = launch(["--pure", "run", "--model", "a/b"], work);
    assert.equal(env.get("OPENCODE_CONFIG_DIR"), "/agent/config");
    assert.equal(env.get("OPENCODE_DISABLE_PROJECT_CONFIG"), "0");
    assert.equal(env.has("OPENCODE_DISABLE_CLAUDE_CODE"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
