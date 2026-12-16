import test from "node:test";
import assert from "node:assert/strict";
import { buildLaunch, CLAUDE_TEAM_SETTINGS, missionCoordinatorLaunch, permissionCoordinatorLaunch } from "../packages/host/src/launch.js";
import { spriteArgv } from "../packages/host/src/sprites/member-spec.js";
import type { TeamAssignment } from "../packages/host/src/team-types.js";

const hooks = { url: "http://127.0.0.1:4321/hook", token: "tok" };
const relay = "/opt/infinite/packages/host/dist/hook-relay.js";
const enabled = { claude: true, codex: true };
const off = { claude: false, codex: false };
const claude = { command: "claude", args: ["-p"] };
const attribution = { commit: "", pr: "" };

const settingsOf = (args: string[]) => args.flatMap((arg, index) => arg === "--settings" ? [JSON.parse(args[index + 1])] : []);
const launch = (profile = claude, options: { hooks?: typeof enabled; team?: boolean; entryTools?: boolean; channel?: number | false; codeMode?: boolean } = {}) =>
  buildLaunch("claude", profile, "Do the task", hooks, relay, options.hooks ?? enabled, options.team ?? true, undefined, undefined, undefined,
    options.entryTools, options.channel ?? false, false, options.codeMode ?? false).args;

test("a Claude team launch allows the host's team tools right before the MCP config, with the prompt last", () => {
  for (const entryTools of [false, true]) {
    const args = launch(claude, { entryTools });
    const rule = args.indexOf("mcp__infinite_team");
    assert.equal(args[rule - 1], "--allowedTools");
    assert.equal(args[rule + 1], "--mcp-config");
    assert.equal(args.at(-1), "Do the task");
    assert.equal(args.filter(arg => arg === "mcp__infinite_team").length, 1);
  }
});

test("launches that are not Claude team members get no team rule and no attribution setting", () => {
  const plain = launch(claude, { team: false });
  assert.ok(!plain.includes("mcp__infinite_team"));
  assert.ok(settingsOf(plain).every(settings => !("attribution" in settings)));
  assert.ok(settingsOf(launch(claude, { team: false, channel: 3 })).every(settings => !("attribution" in settings)));
  const codex = buildLaunch("codex", { command: "codex", args: [] }, "Do the task", hooks, relay, enabled, true).args;
  assert.ok(!codex.includes("--allowedTools"));
  assert.ok(!codex.includes("--settings"));
});

test("every settings layer the host writes for a Claude team launch turns off attribution", () => {
  const cases: [string, string[]][] = [
    ["hook settings", launch(claude, { channel: false })],
    ["permission channel settings", launch(claude, { channel: 3 })],
    ["code mode settings", launch(claude, { hooks: off, codeMode: true })],
    ["settings with no hooks and no code mode", launch(claude, { hooks: off })],
  ];
  for (const [name, args] of cases) {
    const layers = settingsOf(args);
    assert.equal(layers.length, 1, name);
    assert.deepEqual(layers[0].attribution, attribution, name);
  }
  assert.deepEqual(CLAUDE_TEAM_SETTINGS, { attribution });
  assert.deepEqual(settingsOf(launch(claude, { hooks: off, codeMode: true }))[0].env, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" });
  assert.equal(typeof settingsOf(launch(claude, { channel: 3 }))[0].hooks, "object");
});

test("a team profile with its own --settings keeps it as the only settings flag when the host writes none", () => {
  for (const own of [["--settings", '{"model":"opus"}'], ['--settings={"model":"opus"}']]) {
    const args = launch({ command: "claude", args: ["-p", ...own] }, { hooks: off });
    assert.equal(args.filter(arg => arg === "--settings" || arg.startsWith("--settings=")).length, 1);
    assert.ok(own.every(arg => args.includes(arg)));
  }
});

const team = { role: "implementer", runId: "run", memberId: "member", revision: 1 } as unknown as TeamAssignment;

test("a Sprite Claude member gets the team tool rule and the attribution setting", () => {
  const args = spriteArgv("claude", claude, "Do the task", team, hooks as never, 2, false);
  assert.equal(args[args.indexOf("mcp__infinite_team") - 1], "--allowedTools");
  assert.ok(settingsOf(args).every(settings => settings.attribution && JSON.stringify(settings.attribution) === JSON.stringify(attribution)));
  assert.ok(settingsOf(args).length > 0);
});

test("coordinators keep their own restrictions next to the team tool rule", () => {
  const permission = launch(permissionCoordinatorLaunch("claude", { command: "claude", args: ["--model", "sonnet"] }));
  assert.ok(permission.includes("mcp__infinite_team__report"));
  assert.equal(permission[permission.indexOf("--tools") + 1], "");
  assert.equal(permission[permission.indexOf("--permission-mode") + 1], "dontAsk");
  assert.ok(permission.includes("--strict-mcp-config"));
  assert.equal(permission.at(-1), "Do the task");

  const mission = launch(missionCoordinatorLaunch("claude", { command: "claude", args: [] }));
  assert.equal(mission[mission.indexOf("--tools") + 1], "Read,Glob,Grep");
  assert.ok(mission.includes("mcp__infinite_team__mission_report"));
  assert.ok(!mission.includes("mcp__infinite_team__report"));
});
