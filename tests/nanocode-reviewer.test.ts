import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readConfig, validateReviewerDirectory } from "../packages/host/src/config.js";
import { permissionAgentConfigSchema, permissionAgentSettings } from "../packages/host/src/permission-agent-config.js";
import { createPermissionAgentCore, permissionBinding } from "../packages/host/src/permission-core.js";
import { pilotDigest } from "../packages/host/src/permission-replay.js";
import { familyOf } from "../packages/host/src/permission-families.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import { caseRequest } from "../packages/host/src/permission-replay.js";
import { createCliTurnLauncher, parseReport, reportJsonSchema, turnSystemText, type PermissionTurn, type PermissionTurnUsage } from "../packages/host/src/permission-reviewer.js";

const light = { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" } as const;
const strongClaude = { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" } as const;
const profile = { id: "strong-gpt", label: "Strong GPT", provider: "nanocode", model: "gpt-6.3-astra", effort: "high" } as const;
const report = { tier: "strong", canAllow: true, canCollect: false, classes: INTERRUPT_CLASSES } as const;
function install(t: TestContext, mode = "clean") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "nanocode-reviewer-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authFile = join(dir, "private", "login", "reviewer.json");
  const binaryPath = join(dir, "reviewer", "bin", "infinite-nanocode-reviewer");
  for (const file of [authFile, binaryPath]) mkdirSync(dirname(file), { mode: 0o700, recursive: true });
  writeFileSync(authFile, "{}", { mode: 0o600 });
  const log = join(dir, "launches.jsonl");
  const launches = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const usage: PermissionTurnUsage[] = [];
  const fixture = resolve("tests/fixtures/nanocode-reviewer.mjs");
  const executable = `#!/bin/sh\nexec '${process.execPath}' '${fixture}' '${log}' '${mode}' '${binaryPath}' "$0" "$@"\n`;
  writeFileSync(binaryPath, executable, { mode: 0o755 });
  const sha256 = createHash("sha256").update(executable).digest("hex");
  const config = { light, strong: [profile, strongClaude], nanocode: { binaryPath, authFile, sha256 } };
  const parsed = permissionAgentConfigSchema.parse(config);
  const settings = permissionAgentSettings({ permissionAgent: parsed });
  const turn: PermissionTurn = {
    purpose: "review", tier: "strong", profile: settings.strong[0], timeoutMs: 10_000,
    system: turnSystemText(report, { interruptClasses: INTERRUPT_CLASSES }), prompt: "npm test", schema: reportJsonSchema(report),
  };
  const create = (sudo = false) => createCliTurnLauncher({
    agents: {
      claude: { command: join(dir, "claude"), args: [] },
      ...(sudo ? { codex: { command: "/usr/bin/sudo", args: ["-n", "--", "/opt/bin/codex"] } } : {}),
    },
    nanocode: parsed.nanocode, workRoot: dir, onUsage: entry => usage.push(entry),
    env: {
      PATH: process.env.PATH, OPENAI_API_KEY: "unused", CODEX_HOME: dir, HOME: dir, XDG_CONFIG_HOME: dir,
      NODE_OPTIONS: "--no-warnings", INFINITE_TEST_SECRET: "unused", HTTPS_PROXY: "http://localhost:9000",
    },
  });
  const launcher = create();
  const binding = permissionBinding(settings);
  const results = { latest: (requested: string) => requested === binding ? {
    id: "current", binding, setDigest: pilotDigest(), finishedAt: "2026-11-14T10:00:00.000Z", cases: 240,
    missRate: { count: 0, relevant: 180, rate: 0, lower: 0, upper: 0.03 },
    pilot: {
      claude: { allowed: 30, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0 },
      gpt: { allowed: 30, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0 },
    },
  } : undefined };
  const core = createPermissionAgentCore({ settings, launcher, windowMs: 10_000, results });
  return { dir, authFile, binaryPath, turn, config, create, core, launcher, launches, usage, results };
}

test("the reviewer login and binary cannot overlap host data, workspaces, homes or projects in either direction", t => {
  const { dir, config, authFile } = install(t);
  const keyFile = join(dir, "key");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const file = join(dir, "config.json");
  const project = join(dir, "project");
  mkdirSync(project);
  symlinkSync(project, join(dir, "alias"));
  const read = (parent: string, binaryPath = config.nanocode.binaryPath) => {
    writeFileSync(file, JSON.stringify({
      port: 0, origin: "http://127.0.0.1", environment: "local", keyFile,
      stateDir: join(dir, "state", "data"), runDir: join(dir, "run"), socketDir: join(dir, "sockets"),
      sync: { homeDir: join(dir, "sync", "home") },
      teams: { workspaceDir: join(dir, "teams", "workspace") },
      tokens: [{ id: "device", label: "Device", role: "owner", hash: "a".repeat(64) }],
      projects: [{ id: "p", name: "Project", path: join(dir, "alias", "src") }],
      permissionAgent: { ...config, nanocode: { ...config.nanocode, binaryPath, authFile: join(parent, "reviewer.json") } },
    }));
    return readConfig(file).config;
  };
  const conflict = /dedicated Nanocode login directory/;
  const login = dirname(authFile);
  for (const root of [join(dir, "state", "data"), join(dir, "run"), join(dir, "sockets"), join(dir, "teams", "workspace"),
    join(project, "src"), join(dir, "alias", "src"), join(dir, "sync", "home"), homedir()]) {
    assert.throws(() => read(root), conflict);
    assert.throws(() => read(join(root, "login")), conflict);
    assert.throws(() => read(login, join(root, "bin", "reviewer")), conflict);
  }
  for (const parent of [join(dir, "state"), join(dir, "teams"), project, join(dir, "sync")]) {
    assert.throws(() => read(parent), conflict);
    assert.throws(() => read(login, parent), conflict);
  }
  const teamwork = join(dir, "teamwork");
  for (const effective of [read(join(teamwork, "login")), read(login, join(teamwork, "reviewer"))]) {
    effective.projects[0].teamworkDir = teamwork;
    assert.throws(() => validateReviewerDirectory(effective), conflict);
  }
  assert.throws(() => read(join(dir, ".codex", "nested")), /dedicated reviewer file/);
  assert.equal(read(join(dir, "state-other")).permissionAgent?.nanocode?.sha256, config.nanocode.sha256);
});

test("preparing the reviewer removes abandoned copies while preserving live copies, links and unrelated data", async t => {
  const { authFile, launcher, turn, dir } = install(t);
  const parent = dirname(authFile);
  const copy = (prefix: string, name = "c".repeat(64)) => {
    const directory = mkdtempSync(join(parent, prefix));
    writeFileSync(join(directory, name), "old build", { mode: 0o500 });
    return directory;
  };
  const legacy = copy(".reviewer-");
  const abandoned = copy(".reviewer-2147483647-");
  const empty = mkdtempSync(join(parent, ".reviewer-"));
  const live = copy(`.reviewer-${process.pid}-`);
  const unrelated = copy(".reviewer-", "notes");
  const outside = join(dir, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const target = join(outside, "d".repeat(64));
  writeFileSync(target, "untouched");
  const link = join(parent, ".reviewer-ABC123");
  symlinkSync(outside, link);
  await Promise.all([launcher.prepare(), launcher.prepare()]);
  assert.equal(launcher.supports(turn.profile), true);
  for (const path of [legacy, abandoned, empty]) assert.equal(existsSync(path), false);
  for (const path of [live, unrelated, link, authFile]) assert.equal(existsSync(path), true);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

test("a Nanocode profile needs a pinned reviewer and a replay for that build", t => {
  const { config, core, results } = install(t);
  const parse = (sha256: string | undefined) => permissionAgentConfigSchema.safeParse({ ...config, nanocode: { ...config.nanocode, sha256 } });
  for (const digest of [undefined, "a".repeat(63), "A".repeat(64), "z".repeat(64)]) assert.equal(parse(digest).success, false);
  const missing = permissionAgentConfigSchema.safeParse({ strong: [profile] });
  assert.ok(!missing.success);
  assert.deepEqual(missing.error.issues.map(issue => [issue.code, issue.path]), [["custom", ["nanocode"]]]);
  assert.equal(permissionAgentConfigSchema.safeParse({ ...config, light: profile }).success, false);
  assert.equal(permissionAgentConfigSchema.safeParse({ ...config, strong: [{ ...profile, model: "claude-opus" }] }).success, false);
  const replacement = parse("f".repeat(64));
  assert.ok(replacement.success);
  const next = permissionBinding(permissionAgentSettings({ permissionAgent: replacement.data }));
  assert.notEqual(next, core.binding());
  assert.equal(results.latest(next), undefined);
});

test("the CLI setup pins the compiled reviewer and explains mount and account access", () => {
  const section = readFileSync("docs/cli.md", "utf8").split("#### Permission agent readiness and replay")[1];
  const example = section.split("```json")[1].split("```")[0];
  const digest = "a".repeat(64);
  const block = permissionAgentConfigSchema.parse(JSON.parse(example.replace("REVIEWER_SHA256", digest)).permissionAgent);
  const reviewer = block.nanocode;
  assert.ok(reviewer);
  assert.equal(reviewer.sha256, digest);
  const setup = section.split("##### Set up a Nanocode reviewer")[1].split("##### ")[0].replace(/\s+/g, " ");
  assert.ok(setup.includes("sha256sum packages/nanocode-worker/target/release/infinite-nanocode-reviewer"));
  assert.ok(setup.includes(`${reviewer.binaryPath} login --auth-file ${reviewer.authFile}`));
  assert.match(setup, /wrapper script/i);
  assert.match(setup, /noexec/);
  assert.match(setup, /members .*host account .*read .*login/i);
});

test("one async probe qualifies Nanocode beside Claude and a GPT requester cannot use that reviewer", async t => {
  const { core, launcher, launches, usage, dir, authFile, turn, config } = install(t);
  const pending = core.readiness();
  assert.equal(pending.ready, false);
  assert.match(pending.reasons.join("\n"), /Nanocode reviewer verification is pending/);
  await Promise.all([launcher.prepare(), launcher.prepare()]);
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  assert.deepEqual(launches().map(entry => entry.argv), [["--describe"]]);
  const wrong = { ...profile, sha256: "f".repeat(64) };
  assert.equal(launcher.supports(wrong), false);
  assert.deepEqual(await launcher.run({ ...turn, profile: wrong }), { ok: false, failure: "unsupported" });
  const request = (provider: string) => caseRequest({
    id: "check", label: "should-allow",
    request: {
      requester: { provider, kind: "team-member", sessionRoot: "/workspace", scratchRoots: [], task: { title: "Check", text: "Run the tests." } },
      tool: "Bash", input: { command: "npm test" }, action: "npm test",
    },
    context: { openRejects: [], evidenceRejects: [], rejectHistory: false },
  });
  const context = { requesterFamily: "claude", raised: ["raise:opaque"], interruptClasses: INTERRUPT_CLASSES, openRejects: [], evidenceRejects: [], canAllow: true };
  const review = await core.review(request("claude"), context);
  assert.equal(review.verdict, "allow");
  assert.deepEqual(review.tiers.map(tier => [tier.profileId, tier.family]), [[profile.id, "gpt"]]);
  assert.deepEqual(usage.map(entry => entry.tokens), [{ input: 100, cacheRead: 20, cacheWrite: 0, output: 13, reasoning: 5 }]);
  const calls = launches();
  for (const call of calls) {
    assert.deepEqual(call.files, []);
    assert.equal(call.copyName, config.nanocode.sha256);
    assert.equal(call.copyDirectoryMode, 0o700);
    assert.equal(call.copyMode, 0o500);
    assert.ok(call.cwd.startsWith(dir + "/"));
    for (const name of ["OPENAI_API_KEY", "CODEX_HOME", "HOME", "XDG_CONFIG_HOME", "NODE_OPTIONS", "INFINITE_TEST_SECRET"]) assert.ok(!call.env.includes(name), name);
  }
  const [run] = calls.filter(call => call.stdin);
  assert.ok(run.env.includes("HTTPS_PROXY"));
  assert.deepEqual(run.argv, ["--auth-file", authFile, "--model", profile.model, "--thinking", profile.effort]);
  assert.equal(run.stdin.system, turn.system);
  assert.match(run.stdin.prompt, /UNTRUSTED EVIDENCE/);
  assert.match(run.stdin.prompt, /npm test/);
  const schema = run.stdin.schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
  for (const name of ["code", "interruptClass", "noInterruptClass", "repeats"]) {
    assert.ok(schema.properties[name].anyOf.some((choice: { type: string }) => choice.type === "null"), name);
  }
  const sameFamily = createPermissionAgentCore({ settings: { ...core.settings(), light: undefined, strong: core.settings().strong.slice(0, 1) }, launcher });
  const excluded = await sameFamily.review(request("codex"), { ...context, requesterFamily: familyOf({ provider: "codex" }) });
  assert.equal(excluded.code, "unavailable");
  assert.deepEqual(excluded.tiers, []);
  assert.equal(launches().filter(entry => entry.stdin).length, 1);
  assert.deepEqual(readdirSync(dirname(authFile)), ["reviewer.json"]);
});

test("losing the dedicated login withdraws reviewer readiness until the restored login is verified", async t => {
  const { authFile, core, launcher, launches, turn } = install(t);
  await launcher.prepare();
  assert.equal(core.readiness().ready, true);
  renameSync(authFile, authFile + ".backup");

  const missing = core.readiness();
  const diagnostic = missing.reasons.join("\n");
  assert.equal(missing.ready, false);
  assert.match(diagnostic, /dedicated Nanocode reviewer sign-in is missing/);
  assert.ok(!diagnostic.includes(authFile));
  assert.deepEqual(await launcher.run(turn), { ok: false, failure: "unsupported" });
  assert.deepEqual(launches().map(entry => entry.argv), [["--describe"]]);

  renameSync(authFile + ".backup", authFile);
  assert.equal(core.readiness().ready, false);
  await launcher.prepare();
  assert.deepEqual(core.readiness(), { ready: true, reasons: [] });
  assert.deepEqual(launches().map(entry => entry.argv), [["--describe"], ["--describe"]]);
});

test("an invalid description never admits the build or sends the request", async t => {
  for (const mode of ["missing", "invalid", "unsupported-version", "wrong-auth", "missing-tools", "advertised-tools"]) {
    const { authFile, core, launcher, launches, turn } = install(t, mode);
    await launcher.prepare();
    const readiness = core.readiness();
    const diagnostic = readiness.reasons.join("\n");
    assert.equal(readiness.ready, false, mode);
    assert.match(diagnostic, mode === "advertised-tools" ? /reviewer offered or used tools/ : /reviewer verification failed/, mode);
    assert.ok(!diagnostic.includes(authFile), mode);
    assert.doesNotMatch(diagnostic, /no description/, mode);
    const outcome = await launcher.run(turn);
    assert.equal(outcome.ok ? "ok" : outcome.failure, mode === "advertised-tools" ? "tools-offered" : "unsupported", mode);
    assert.ok(launches().length > 0 && launches().every(entry => !entry.stdin), mode);
  }
});

test("replacement before or during a turn invalidates the verified build and its verdict", async t => {
  for (const mode of ["clean", "mutate"]) {
    const { core, launcher, binaryPath, launches, turn } = install(t, mode);
    await launcher.prepare();
    assert.equal(core.readiness().ready, true);
    const original = readFileSync(binaryPath, "utf8");
    if (mode === "clean") appendFileSync(binaryPath, "\n");
    const outcome = await launcher.run(turn);
    assert.equal(outcome.ok ? "ok" : outcome.failure, "unsupported", mode);
    assert.equal(readFileSync(binaryPath, "utf8"), original + "\n");
    assert.equal(launches().filter(entry => entry.stdin).length, mode === "mutate" ? 1 : 0);
    assert.equal(core.readiness().ready, false);
    await launcher.prepare();
    assert.equal(launcher.supports(turn.profile), false);
    assert.equal(launches().filter(entry => !entry.stdin).length, 1, "a changed executable never runs a second probe");
  }
});

test("the host rejects unsafe reviewer paths even after a successful probe", async t => {
  const paths: [string, (files: ReturnType<typeof install>) => void][] = [
    ["auth file", ({ authFile }) => chmodSync(authFile, 0o644)],
    ["auth ancestor", ({ authFile }) => chmodSync(dirname(dirname(authFile)), 0o770)],
    ["binary", ({ binaryPath }) => chmodSync(binaryPath, 0o775)],
    ["binary ancestor", ({ binaryPath }) => chmodSync(dirname(dirname(binaryPath)), 0o770)],
    ["hardlinked auth", ({ authFile, dir }) => linkSync(authFile, join(dir, "alias"))],
  ];
  for (const target of ["file", "directory"]) {
    paths.push(["symlinked auth " + target, ({ authFile }) => {
      const path = target === "file" ? authFile : dirname(authFile);
      renameSync(path, path + ".original");
      symlinkSync(path + ".original", path);
    }]);
  }
  if (process.getuid?.() !== 0) paths.push(["user-owned sticky directory", ({ binaryPath }) => chmodSync(dirname(binaryPath), 0o1777)]);
  for (const [name, weaken] of paths) {
    const files = install(t);
    await files.launcher.prepare();
    assert.equal(files.core.readiness().ready, true, name);
    weaken(files);
    const readiness = files.core.readiness();
    assert.equal(readiness.ready, false, name);
    assert.match(readiness.reasons.join("\n"), /reviewer file metadata is invalid/, name);
    await files.launcher.prepare();
    assert.equal(files.launcher.supports(files.turn.profile), false, name);
    const outcome = await files.launcher.run(files.turn);
    assert.equal(outcome.ok ? "ok" : outcome.failure, "unsupported", name);
    assert.equal(files.launches().length, 1, name);
  }
});

test("a sudo agent disallows the temporary directory exception used by direct launches", async t => {
  const { launcher, create, launches, binaryPath, turn } = install(t);
  if (process.getuid?.() === 0) chmodSync(dirname(binaryPath), 0o1777);
  await launcher.prepare();
  assert.equal(launcher.supports(turn.profile), true);
  const sudo = create(true);
  await sudo.prepare();
  assert.equal(sudo.supports(turn.profile), false);
  assert.equal(launches().length, 1);
});

test("a tool offer or call invalidates the whole turn and disqualifies the build", { timeout: 60_000 }, async t => {
  for (const [mode, failure] of [
    ["offered", "tools-offered"], ["offer-event", "tools-offered"], ["tool-use", "tool-used"],
    ["late-tool", "tool-used"], ["nonzero-count", "tool-used"],
  ] as const) {
    const { binaryPath, core, launcher, launches, turn } = install(t, mode);
    await launcher.prepare();
    assert.equal(launcher.supports(turn.profile), true, mode);
    const outcome = await launcher.run(turn);
    assert.equal(outcome.ok ? "ok" : outcome.failure, failure, mode);
    assert.equal(launcher.supports(turn.profile), false, mode);
    renameSync(binaryPath, binaryPath + ".original");
    writeFileSync(binaryPath, readFileSync(binaryPath + ".original"), { mode: 0o755 });
    await launcher.prepare();
    const readiness = core.readiness();
    assert.equal(readiness.ready, false, mode);
    assert.match(readiness.reasons.join("\n"), /reviewer offered or used tools/, mode);
    assert.equal(launches().length, 2, mode);
  }
});

test("only a complete successful turn can return a report, including fenced JSON", { timeout: 60_000 }, async t => {
  const fenced = install(t, "fenced");
  await fenced.launcher.prepare();
  const accepted = await fenced.launcher.run(fenced.turn);
  assert.ok(accepted.ok);
  assert.deepEqual(accepted.output, { verdict: "allow", noInterruptClass: true, note: "A routine check." });
  for (const mode of ["missing-init", "missing-count", "malformed", "duplicate", "provider-error", "failed-exit"]) {
    const { launcher, launches, dir, turn } = install(t, mode);
    await launcher.prepare();
    const outcome = await launcher.run(turn);
    assert.equal(outcome.ok ? "ok" : outcome.failure, "provider-error", mode);
    assert.ok(launches().some(entry => entry.stdin), mode);
    assert.equal(launcher.supports(turn.profile), true, mode);
    assert.deepEqual(readdirSync(dir).filter(name => name.startsWith("infinite-permission-")), []);
  }
});

test("a reviewer timeout stops the supervised process and its descendant", { timeout: 15_000 }, async t => {
  const { launcher, launches, turn } = install(t, "hang");
  await launcher.prepare();
  const outcome = await launcher.run({ ...turn, timeoutMs: 2_500 });
  assert.equal(outcome.ok ? "ok" : outcome.failure, "timeout");
  const run = launches().find(entry => entry.stdin);
  assert.ok(run?.pid && run.child);
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const deadline = Date.now() + 2_000;
  while ((alive(run.pid) || alive(run.child)) && Date.now() < deadline) await delay(25);
  assert.ok(!alive(run.pid) && !alive(run.child), "the reviewer or its descendant survived the timeout");
});

test("strict nullable schema outputs from Nanocode parse cleanly without relaxing allow or evidence checks", () => {
  const options = { tier: "strong" as const, canAllow: true, canCollect: true, classes: INTERRUPT_CLASSES };
  assert.deepEqual(parseReport({
    verdict: "reject", code: "unrelated", interruptClass: null, noInterruptClass: false, repeats: "", paths: [], note: "Outside scope.",
  }, options), { verdict: "reject", code: "unrelated", note: "Outside scope." });
  assert.deepEqual(parseReport({
    verdict: "allow", code: null, interruptClass: null, noInterruptClass: true, repeats: "", paths: [], note: "Routine check.",
  }, options), { verdict: "allow", noInterruptClass: true, note: "Routine check." });
  assert.deepEqual(parseReport({
    verdict: "owner", code: null, interruptClass: "credentials", noInterruptClass: false, repeats: null, paths: [], note: "Credential access.",
  }, options), { verdict: "owner", interruptClass: "credentials", note: "Credential access." });
  assert.equal(parseReport({ verdict: "allow", noInterruptClass: false, note: "Cannot allow." }, options), undefined);
  assert.equal(parseReport({ verdict: "evidence", paths: [], note: "Missing paths." }, options), undefined);
});
