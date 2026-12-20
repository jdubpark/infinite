import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { scoutLaunch } from "../packages/host/src/launch.js";

test("Claude scouts replace profile permissions and preserve the fixture, model and budgets", () => {
  const fixture = ["tests/fixtures/team-agent.mjs", "success", "receipts"];
  const selection = ["--model", "model", "--effort=high", "--max-turns", "8", "--max-budget-usd=1"];
  const profile = { command: process.execPath, args: [
    "-p", ...fixture, "--print=false", "-p=true", "--permission-mode", "acceptEdits", "--settings={}",
    "--agents", "{}", "--plugin-dir", "plugins", "--permission-prompt-tool=other",
    "--allowedTools", "Bash", "Edit", "--allowed-tools=Write", "--disallowedTools", "Read",
    "--disallowed-tools=Grep", "--tools", "Bash", "Write", "--mcp-config", "a.json", "b.json",
    "--strict-mcp-config=false", "--disable-slash-commands=false", ...selection,
  ] };
  const { args } = scoutLaunch("claude", profile);
  assert.deepEqual(args, [
    ...fixture, ...selection, "--print", "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep",
    "--allowedTools", "Read", "Glob", "Grep", "mcp__infinite_team__report", "--strict-mcp-config", "--disable-slash-commands",
  ]);
  assert.ok(profile.args.includes("acceptEdits"));
});

test("Claude scout REPL and entry tools have independent grants after the sudo boundary", () => {
  const prefix = ["-n", "-H", "-u", "agent", "--", "claude"];
  for (const codeMode of [false, true]) for (const entryTools of [false, true]) {
    const profile = { command: "/usr/bin/sudo", args: [...prefix, "--print", "--tools=Write", "--allowedTools=Bash"] };
    const { command, args } = scoutLaunch("claude", profile, { codeMode, entryTools });
    assert.equal(command, profile.command);
    assert.deepEqual(args.slice(0, prefix.length), prefix);
    assert.equal(args[args.indexOf("--tools") + 1], codeMode ? "Read,Glob,Grep,REPL" : "Read,Glob,Grep");
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--strict-mcp-config"));
    assert.ok(allowed.includes("mcp__infinite_team__report"));
    assert.equal(allowed.includes("REPL"), codeMode);
    for (const name of ["entry_post", "entry_list", "entry_get"])
      assert.equal(allowed.includes("mcp__infinite_team__" + name), entryTools);
    assert.ok(!allowed.includes("Bash") && !allowed.includes("Write"));
  }
});

test("Claude scouts reject permission bypass and existing conversations before launch", () => {
  for (const flag of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions=true",
    "--session-id", "--resume=previous", "-r", "-rprevious", "--continue", "-c", "-cprevious"]) {
    assert.throws(() => scoutLaunch("claude", { command: "claude", args: ["--allowedTools", "Read", flag] }), /cannot configure/, flag);
  }
});

test("Codex scouts pin read-only access without approval prompts and preserve the model and sudo prefix", () => {
  const prefix = ["-n", "-u", "agent", "--", "codex", "exec", "--model", "model"];
  const effort = ["-c", 'model_reasoning_effort="high"', "--config=features.example=false"];
  for (const selection of [
    ["--sandbox", "workspace-write"], ["--sandbox=workspace-write"], ["-s", "workspace-write"], ["-sworkspace-write"],
    ["-s=workspace-write"], ["-c", 'sandbox_mode="workspace-write"'], ["--config", "sandbox_mode = 'workspace-write'"],
    ["--config=sandbox_mode=workspace-write"], ["-csandbox_mode=workspace-write"], ["-c=sandbox_mode=workspace-write"],
    ["--ask-for-approval", "on-request"], ["--ask-for-approval=on-request"], ["-a", "on-request"],
    ["-aon-request"], ["-a=on-request"], ["-c", 'approval_policy="on-request"'],
    ["--config", " 'approval_policy' = 'on-request'"], ['--config="approval_policy"="on-request"'],
    ["-capproval_policy=on-request"], ["-c=approval_policy=on-request"],
  ]) {
    const { args } = scoutLaunch("codex", { command: "sudo", args: [...prefix, ...selection, ...effort, "-s", "read-only", "-a", "untrusted"] });
    assert.deepEqual(args, [...prefix, ...effort, "--sandbox", "read-only", "-c", 'approval_policy="never"'], selection.join(" "));
  }
});

test("Codex scouts reject conflicting permissions even when a later sandbox selection is safe", () => {
  for (const forbidden of [
    ["--dangerously-bypass-approvals-and-sandbox"], ["--yolo"], ["--sandbox=danger-full-access"],
    ["--full-auto"], ["--full-auto=true"], ["--approve-for-me"], ["--approve-for-me=true"], ["--not-so-yolo"], ["--not-so-yolo=true"], ["-c", 'default_permissions=":workspace"'],
    ["--config", ' "default_permissions" = ":read-only"'], ["--config=default_permissions=:workspace"],
    ["-c'default_permissions'=:workspace"],
    ["-s", "danger-full-access"], ["-sdanger-full-access"], ["-c", 'sandbox_mode="danger-full-access"'],
    ["--config", "'sandbox_mode' = 'danger-full-access'"], ["--config=sandbox_mode=danger-full-access"],
  ]) assert.throws(() => scoutLaunch("codex", { command: "codex", args: [...forbidden, "-sread-only"] }), /cannot configure/, forbidden.join(" "));
});

test("Codex scouts reject missing and flag-like approval values", () => {
  for (const args of [
    ["--ask-for-approval"], ["--ask-for-approval="], ["--ask-for-approval", "--full-auto"], ["-a", ""],
    ["-a--yolo"], ["-a", "--sandbox", "workspace-write"], ["-c", "approval_policy="],
    ["--config", 'approval_policy=" "'], ["--config=approval_policy=--full-auto"], ["-capproval_policy='-a'"],
  ]) assert.throws(() => scoutLaunch("codex", { command: "codex", args }), /requires a value/, args.join(" "));
});

test("Antigravity scouts deny writes, unsandboxed calls and URL access without forcing interactive review", () => {
  const { args } = scoutLaunch("antigravity", { command: "agy", args: [
    "--settings", "other.json", "--disable-slash-commands=false", "--settings={}", "--model", "model", "--disable-slash-commands",
  ] });
  assert.deepEqual(args.slice(0, -1), ["--model", "model", "--disable-slash-commands", "--settings"]);
  const settings = JSON.parse(args.at(-1)!);
  assert.ok(!Object.hasOwn(settings, "toolPermission"));
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.equal(settings.statusLine.enabled, false);
  assert.equal(settings.title.enabled, false);
  assert.deepEqual(settings.permissions, {
    deny: ["write_file(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"],
  });
  for (const flag of ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--yolo", "--sandbox",
    "--resume=previous", "-r", "--continue", "-c"])
    assert.throws(() => scoutLaunch("antigravity", { command: "agy", args: [flag] }), /cannot configure/, flag);
});

test("scouts refuse ambiguous sudo profiles and option terminators that would hide the pins", () => {
  for (const provider of ["claude", "codex", "antigravity"] as const) {
    for (const args of [["-n", provider], ["-E", "--", provider], ["-n", "--"]])
      assert.throws(() => scoutLaunch(provider, { command: "sudo", args }), /sudo/);
    assert.throws(() => scoutLaunch(provider, { command: "sudo", args: ["-n", "--", provider, "--"] }), /option parsing/);
  }
});

test("OpenCode scouts keep the configured launch unchanged", () => {
  const profile = { command: "opencode", args: ["run", "--format", "json"] };
  assert.deepEqual(scoutLaunch("opencode", structuredClone(profile), { codeMode: true, entryTools: true }), profile);
});

test("infinite code-mode reads and updates only the host switch without a vault key", t => {
  const root = mkdtempSync(join(tmpdir(), "scout-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "config.json");
  const config = {
    port: 4780, origin: "https://example.invalid", environment: "cloud",
    stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "missing-key"),
    tokens: [{ id: "owner", label: "Owner", role: "owner", hash: "a".repeat(64) }],
    projects: [{ id: "sample", name: "Sample", path: root }],
  };
  writeFileSync(file, JSON.stringify(config));
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), resolve("packages/host/src/cli.ts"), ...args,
  ], { encoding: "utf8" });
  const run = (...args: string[]) => cli("code-mode", ...args, "--config", file);
  const inspect = run();
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.equal(inspect.stdout.trim(), "claude: off");
  const update = run("claude", "scouts");
  assert.equal(update.status, 0, update.stderr);
  assert.equal(update.stdout.trim(), `Set codeMode.claude to scouts in ${file}. Restart the host to apply.`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const saved = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(saved), { ...config, codeMode: { claude: "scouts" } });
  const current = run();
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.stdout.trim(), "claude: scouts");
  const invalid = run("claude", "sometimes");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /off\|scouts\|headless\|all/);
  assert.equal(readFileSync(file, "utf8"), saved);
  const disable = cli("--config", file, "code-mode", "claude", "off");
  assert.equal(disable.status, 0, disable.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { ...config, codeMode: { claude: "off" } });
  assert.ok(!existsSync(config.stateDir));
  const broken = JSON.stringify({ ...config, port: -1 });
  writeFileSync(file, broken);
  assert.equal(run("claude", "all").status, 1);
  assert.equal(readFileSync(file, "utf8"), broken);
});
