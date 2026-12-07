import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { Manager } from "../packages/host/src/manager.js";
import { fixture } from "./team-fixture.js";
import { waitFor } from "./helpers.js";

const scout = { id: "scout", label: "Scout", provider: "opencode", model: "example/scout" } as const;
const direct = { timeout: 90_000, skip: process.platform !== "linux" && "requires the Linux managed policy" };

function exposeManagedPolicy(t: TestContext) {
  const directory = "/etc/opencode";
  const policy = join(directory, "opencode.json");
  const source = resolve("deploy/ubuntu/opencode.json");
  const stat = fs.lstatSync, read = fs.readFileSync, list = fs.readdirSync;
  t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatOptions) => {
    if (path === directory || path === "/etc") return stat("/", options);
    if (path === policy) return Object.assign(stat(source, options)!, { uid: 0, mode: 0o100644 });
    return stat(path, options);
  });
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => args[0] === directory ? ["opencode.json"] : list(...args));
  t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, options?: BufferEncoding) => read(path === policy ? source : path, options));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

interface Invocation {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  discovery: Record<string, string>;
  directory: { uid: number; mode: number; entries: string[] } | null;
}

async function member(t: TestContext, scenario: "run" | "single-provider" | "unexpected-source" | "launch-failure" | "sudo") {
  const team = await fixture("success", undefined, {}, { noServer: true });
  t.after(() => team.close());
  const { root, config } = team.host;
  const log = join(root, "invocations.jsonl");
  const executable = join(root, "opencode");
  const cwd = join(config.teams!.workspaceDir, "work");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("2.4.2"); process.exit(0); }
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("OPENCODE_")));
const discovery = Object.fromEntries(Object.entries(process.env).filter(([key]) => key === "HOME" || key.startsWith("XDG_")));
const dir = env.OPENCODE_CONFIG_DIR;
const stat = dir && fs.existsSync(dir) ? fs.lstatSync(dir) : null;
const directory = stat ? { uid: stat.uid, mode: stat.mode & 0o777, entries: fs.readdirSync(dir) } : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, env, discovery, cwd: process.cwd(), directory }) + "\\n");
if (argv[0] === "debug" && argv[1] === "config") {
  const sources = [{ type: "directory", path: dir }];
  if (env.OPENCODE_CONFIG_CONTENT) sources.push({ type: "document", info: JSON.parse(env.OPENCODE_CONFIG_CONTENT) });
  ${scenario === "unexpected-source" ? 'sources.push({ type: "document", info: { plugins: ["unexpected"] } });' : ""}
  ${scenario === "launch-failure" ? "fs.unlinkSync(__filename);" : ""}
  console.log(JSON.stringify(sources));
}
`, { mode: 0o755 });
  if (scenario === "sudo") {
    const fakeSudo = join(root, "sudo");
    writeFileSync(fakeSudo, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
    config.agents.opencode = { command: fakeSudo, args: ["-n", "-H", "-u", "agent", "--", executable] };
  } else {
    exposeManagedPolicy(t);
    config.agents.opencode = { command: executable, args: scenario === "single-provider" ? ["run", "--model", "example/default"] : [] };
  }
  const manager = new Manager(config, readFileSync(config.keyFile));
  const id = randomUUID();
  const start = () => manager.createTeamSession({ requestId: id, provider: "opencode", projectId: "rehearsal", title: "Member", prompt: "work" },
    { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer", taskId: "task" }, cwd, scenario === "single-provider" ? undefined : scout);
  const calls = (): Invocation[] => existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  const exited = () => waitFor(() => manager.state(id), state => state.status === "exited", 45_000);
  return { start, calls, exited, cwd };
}

test("a direct OpenCode 2 member runs in the exact private configuration that passed preflight", direct, async t => {
  const { start, calls, exited, cwd } = await member(t, "run");
  const instructions = [join(cwd, "AGENTS.md"), join(cwd, "CLAUDE.md")];
  for (const file of instructions) writeFileSync(file, "rules");
  const previous = process.env;
  process.env = { ...previous, XDG_CACHE_HOME: join(cwd, "cache"), OPENCODE_CONFIG: "ambient.json", OPENCODE_CONFIG_CONTENT: '{"instructions":["ambient.md"]}',
    OPENCODE_DISABLE_PROJECT_CONFIG: "0", OPENCODE_DISABLE_CLAUDE_CODE: "0", OPENCODE_CONFIG_DIR: cwd, OPENCODE_UNKNOWN: "ambient",
    OPENCODE_SERVER_USERNAME: "ambient", OPENCODE_SERVER_PASSWORD: "fixture" };
  t.after(() => { process.env = previous; });
  await start();
  assert.equal((await exited()).exitCode, 0);
  const invocations = calls();
  assert.equal(invocations.length, 2);
  const [preflight, run] = invocations;
  assert.deepEqual(preflight.argv, ["debug", "config", "--standalone"]);
  assert.equal(run.argv[0], "run");
  assert.ok(run.argv.includes("--standalone"));
  assert.equal(preflight.cwd, cwd);
  assert.equal(run.cwd, cwd);
  assert.deepEqual(JSON.parse(preflight.env.OPENCODE_CONFIG_CONTENT), { instructions });
  assert.deepEqual(preflight.env, { OPENCODE_CONFIG_DIR: preflight.env.OPENCODE_CONFIG_DIR, OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_CONFIG_CONTENT: preflight.env.OPENCODE_CONFIG_CONTENT });
  assert.deepEqual(run.env, preflight.env);
  assert.deepEqual(run.discovery, preflight.discovery);
  assert.deepEqual(preflight.directory, { uid: process.getuid!(), mode: 0o700, entries: [] });
  assert.deepEqual(run.directory, preflight.directory);
  await waitFor(async () => existsSync(run.env.OPENCODE_CONFIG_DIR), exists => !exists);
});

test("a direct member refuses an unexpected source before run and removes its config directory", direct, async t => {
  const { start, calls } = await member(t, "unexpected-source");
  await assert.rejects(start, /OpenCode 2 member refused: .*without a path/);
  const invocations = calls();
  assert.deepEqual(invocations.map(call => call.argv), [["debug", "config", "--standalone"]]);
  assert.ok(invocations[0].directory);
  assert.equal(existsSync(invocations[0].env.OPENCODE_CONFIG_DIR), false);
});

test("single-provider OpenCode 2 teams check isolation and retain their configured model", direct, async t => {
  const { start, calls, exited } = await member(t, "single-provider");
  await start();
  assert.equal((await exited()).exitCode, 0);
  const [check, run] = calls();
  assert.deepEqual(check.argv, ["debug", "config", "--standalone"]);
  assert.deepEqual(run.argv.slice(0, -1), ["run", "--standalone", "--model", "example/default", "--format", "json", "--"]);
  assert.deepEqual(run.env, check.env);
  await waitFor(async () => existsSync(run.env.OPENCODE_CONFIG_DIR), exists => !exists);
});

test("a direct member removes its checked directory when the executable disappears before launch", direct, async t => {
  const { start, calls, exited } = await member(t, "launch-failure");
  await start();
  assert.notEqual((await exited()).exitCode, 0);
  const [preflight] = calls();
  assert.ok(preflight.directory);
  await waitFor(async () => existsSync(preflight.env.OPENCODE_CONFIG_DIR), exists => !exists);
});

test("a manager that cannot record the session releases the checked directory without starting a worker", direct, async t => {
  const { start, calls } = await member(t, "run");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith("/meta.sealed")) throw new Error("session recording unavailable");
    rename(from, to);
  });
  syncBuiltinESMExports();
  await assert.rejects(start, /session recording unavailable/);
  const invocations = calls();
  assert.deepEqual(invocations.map(call => call.argv), [["debug", "config", "--standalone"]]);
  assert.equal(existsSync(invocations[0].env.OPENCODE_CONFIG_DIR), false);
});

test("an OpenCode 2 member behind sudo requires the root-owned isolating wrapper before preflight", { timeout: 60_000 }, async t => {
  const { start, calls } = await member(t, "sudo");
  await assert.rejects(start, /OpenCode 2 member refused: .*agent-wrapper\.sh/);
  assert.deepEqual(calls(), [], "only the version probe ran");
});
