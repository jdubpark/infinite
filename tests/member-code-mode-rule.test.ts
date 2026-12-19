import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProgramInstructions, memberLaunchPrompt, type CodeModeLevel } from "../packages/host/src/code-mode.js";
import { type ConfigComponents, configId, memberConfiguration, promptVersion, readGuidanceDigest, renderedPrompts } from "../packages/host/src/config-identity.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { memberCodeModeExpected, scoutCodeModeEnabled } from "../packages/host/src/launch.js";
import { Manager } from "../packages/host/src/manager.js";
import { HeadlessPermissionChannel } from "../packages/host/src/permission-headless.js";
import { startFrame, type RouterStart } from "../packages/host/src/routing-auto.js";
import type { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import type { TeamAssignment, TeamLineup, TeamModelProfile, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import type { AgentProfile, Config } from "../packages/host/src/types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { fixture, mixedLineup } from "./team-fixture.js";

const PROMPT = "Member prompt: change one file.\n\nReport when the check passes.";
const claudeLight: TeamModelProfile = { id: "haiku-medium", label: "Claude implementer", provider: "claude", model: "claude-haiku-5-5", effort: "medium", tier: "light" };

test("only a Claude member whose launch asks for Code Mode reads the rule for programs", () => {
  assert.equal(memberLaunchPrompt(PROMPT, "claude", true), `${PROMPT}\n\n${claudeProgramInstructions}`);
  assert.equal(memberLaunchPrompt(PROMPT, "claude", false), PROMPT);
  for (const provider of ["codex", "opencode", "grok"] as const) assert.equal(memberLaunchPrompt(PROMPT, provider, true), PROMPT, provider);
  assert.match(claudeProgramInstructions, /mcp__infinite_team__report/);
  assert.match(claudeProgramInstructions, /A rejected call is final inside a program too/);
});

test("a Claude member's prompt version differs with Code Mode, and every other version stays the same", () => {
  const roles = ["project-manager", "scout", "implementer", "integrator", "reviewer", "delivery", "intent-checker"] as const;
  for (const role of roles) {
    const plain = promptVersion(role, "claude", undefined, true, true, false);
    assert.equal(promptVersion(role, "claude", undefined, true, true, false, false), plain, `${role}: off is the version without the argument`);
    assert.notEqual(promptVersion(role, "claude", undefined, true, true, false, true), plain, `${role}: on is another version`);
    for (const provider of ["codex", "opencode"] as const)
      assert.equal(promptVersion(role, provider, undefined, true, true, false, true), promptVersion(role, provider, undefined, true, true, false), `${role} ${provider}`);
  }
  const off = renderedPrompts("implementer", "claude", undefined, true), on = renderedPrompts("implementer", "claude", undefined, true, false, false, true);
  assert.deepEqual(on, off.map(text => `${text}\n\n${claudeProgramInstructions}`));
});

test("a member's configuration identity differs with the mode its launch recorded, for a Claude member only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "member-code-mode-"));
  try {
    execFileSync("git", ["init", "-q", "--template="], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "empty"], { cwd: dir });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    const live = new AbortController().signal;
    const read = (provider: "claude" | "codex", codeMode?: boolean) =>
      memberConfiguration({ workspace: dir, baseCommit: head, role: "implementer", provider, publishHeads: true, ...(codeMode === undefined ? {} : { codeMode }) }, live);
    const [absent, off, on] = [await read("claude"), await read("claude", false), await read("claude", true)];
    assert.ok(absent && off && on);
    assert.deepEqual(off, absent, "a launch without Code Mode keeps the identity it had before the mode existed");
    assert.equal(on.promptVersion, promptVersion("implementer", "claude", undefined, true, false, false, true));
    assert.notEqual(on.promptVersion, absent.promptVersion);
    assert.notEqual(on.configId, absent.configId);
    assert.deepEqual({ ...on, promptVersion: absent.promptVersion, configId: absent.configId }, absent, "only the prompt version and the id it feeds differ");
    assert.deepEqual(await read("codex", true), await read("codex"), "another provider's identity does not read the mode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("implementer routing estimates Code Mode from the level and the Claude launch profile", () => {
  const config = (level: CodeModeLevel | undefined, claude: AgentProfile | undefined): Pick<Config, "agents" | "codeMode"> =>
    ({ agents: { ...(claude ? { claude } : {}) } as Config["agents"], ...(level ? { codeMode: { claude: level } } : {}) });
  const interactive = { command: "claude", args: [] }, headless = { command: "claude", args: ["-p"] };
  const viaSudo = { command: "/usr/bin/sudo", args: ["-n", "-u", "agent", "--", "claude", "--print"] };
  const cases: Array<[string, AgentProfile | undefined, CodeModeLevel | undefined, boolean]> = [
    ["no level", interactive, undefined, false], ["off", interactive, "off", false],
    ["scouts level, interactive implementer", interactive, "scouts", false],
    ["scouts level, headless implementer", headless, "scouts", false],
    ["headless level, interactive launch", interactive, "headless", false], ["all, interactive launch", interactive, "all", true],
    ["off, headless launch", headless, "off", false], ["headless level, headless launch", headless, "headless", true],
    ["all, headless launch", headless, "all", true], ["all, headless launch through sudo", viaSudo, "all", true],
    ["all, headless launch that skips permissions", { command: "claude", args: ["-p", "--dangerously-skip-permissions"] }, "all", false],
    ["all, headless launch outside the default permission mode", { command: "claude", args: ["-p", "--permission-mode", "dontAsk"] }, "all", false],
    ["all, no Claude profile", undefined, "all", false],
  ];
  for (const [name, profile, level, expected] of cases) assert.equal(memberCodeModeExpected(config(level, profile)), expected, name);
});

test("pinned Claude scouts qualify for headless Code Mode without a permission channel", () => {
  assert.equal(scoutCodeModeEnabled("scouts", "claude"), true);
  assert.equal(scoutCodeModeEnabled("headless", "claude"), true);
  assert.equal(scoutCodeModeEnabled("off", "claude"), false);
  assert.equal(scoutCodeModeEnabled("scouts", "claude", false), false);
  assert.equal(scoutCodeModeEnabled("scouts", "claude", true, "eval"), false);
  assert.equal(scoutCodeModeEnabled("scouts", "codex"), false);
});

test("routing scores a Claude candidate at the prompt version of the mode a new member would start in", () => {
  const lineup: TeamLineup = { ...mixedLineup, implementers: [claudeLight, mixedLineup.implementers[1]!] };
  const run = { id: "run-1", revision: 1, projectId: "rehearsal", lineup, routing: pinRouting(undefined, "autonomous", lineup), tasks: [], members: [], events: [] } as unknown as TeamRun;
  const task = { id: "task-a", title: "task-a", instructions: "do it", paths: ["packages/host/src/a.ts"], dependsOn: [], revision: 1, status: "pending" } as unknown as TeamTask;
  const versions = (codeMode: boolean) => new Map([...startFrame({ run, task, publishHeads: false, entryTools: false, objectiveDigest: false, codeMode, featureMap: undefined, limited: new Set() })
    .versions.values()].map(({ profile, version }) => [profile.id, version]));
  const on = versions(true), off = versions(false);
  assert.equal(off.get("haiku-medium"), promptVersion("implementer", "claude", claudeLight, false, false));
  assert.equal(on.get("haiku-medium"), promptVersion("implementer", "claude", claudeLight, false, false, false, true));
  assert.notEqual(on.get("haiku-medium"), off.get("haiku-medium"));
  assert.ok(off.get("astra-xhigh"));
  assert.equal(on.get("astra-xhigh"), off.get("astra-xhigh"));
});

test("a Claude member records the configuration of the mode its launch recorded", async () => {
  const versions: string[] = [];
  for (const codeMode of [true, false]) {
    const f = schedulerFixture();
    const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
    try {
      const memberId = randomUUID();
      f.run.members = [{ ...f.run.members[0]!, memberId, sessionId: randomUUID(), role: "implementer", title: "Implementer: a", taskId: "a",
        provider: "claude", modelProfile: claudeLight, status: "queued", cursor: 0, prompt: "Write a.txt" }];
      f.run.lineup = mixedLineup; f.run.status = "implementing"; f.run.parallelism = 2;
      f.run.tasks = [{ id: "a", title: "Write a", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [], status: "running", memberId }];
      f.writeTeam();
      const start = f.manager.createTeamSession;
      f.manager.createTeamSession = (async (...args: Parameters<typeof start>) => ({ ...(await start(...args)), ...(codeMode ? { codeMode: true } : {}) })) as typeof start;
      const teams = f.openTeam({ events: new EventOutbox(store) });
      const scheduler = teams as unknown as { record(id: string): unknown; step(stored: unknown): Promise<void> };
      await scheduler.step(scheduler.record(f.run.id));
      const configured = () => store.events({ runId: f.run.id, after: 0, limit: 500 }).events.filter(event => event.kind === "member.configured");
      await waitFor(configured, found => found.length === 1, 60000);
      await teams.idle();
      const guidance = await readGuidanceDigest(f.run.workspace, f.run.baseCommit, undefined, new AbortController().signal);
      assert.ok(guidance !== undefined, "the fixture's guidance reads");
      const version = promptVersion("implementer", "claude", claudeLight, true, false, false, codeMode);
      const components: ConfigComponents = { profile: { provider: "claude", model: claudeLight.model, effort: "medium" },
        promptVersion: version, guidance, knowledge: "none", routing: "off", shape: "team" };
      assert.deepEqual(configured()[0]!.data, { v: 1, configId: configId(components), provider: "claude", model: claudeLight.model, effort: "medium",
        promptVersion: version, guidance, knowledge: "none", routing: "off", shape: "team" }, `Code Mode ${codeMode}`);
      versions.push(version);
    } finally { store.close(); f.close(); }
  }
  assert.equal(versions[1], promptVersion("implementer", "claude", claudeLight, true), "a launch without Code Mode keeps the version it had");
  assert.notEqual(versions[0], versions[1]);
});

test("a routed start reads the mode a new Claude member would start in", async () => {
  const lineup: TeamLineup = { ...mixedLineup, implementers: [claudeLight, mixedLineup.implementers[1]!] };
  for (const [level, expected] of [["all", true], ["off", false], ["scouts", false]] as const) {
    const f = schedulerFixture();
    try {
      f.config.agents.claude = { command: "claude", args: [] };
      f.config.codeMode = { claude: level };
      f.run.members = []; f.run.lineup = lineup; f.run.status = "implementing"; f.run.parallelism = 1; f.run.headCommit = f.run.baseCommit;
      f.run.routing = pinRouting(undefined, "autonomous", lineup);
      f.run.tasks = [{ id: "a", title: "Write a", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [], status: "pending", agentProfileId: claudeLight.id }];
      f.writeTeam();
      const teams = f.openTeam();
      const starts: boolean[] = [];
      teams.useRouter({ recordStart: (input: RouterStart) => { starts.push(input.codeMode); } } as unknown as RoutingRecorder);
      const scheduler = teams as unknown as { record(id: string): unknown; step(stored: unknown): Promise<void> };
      await scheduler.step(scheduler.record(f.run.id));
      assert.deepEqual(starts, [expected], `level ${level}`);
    } finally {
      f.close();
    }
  }
});

async function launchMember(level: CodeModeLevel | undefined, provider: "claude" | "codex", role: TeamAssignment["role"] | null = "implementer", nativeArgs?: string[]) {
  const root = mkdtempSync(join(tmpdir(), "infinite-member-rule-"));
  const log = join(root, "launch.json");
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), mode: process.env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE ?? null, context: process.env.INFINITE_TEAM_CONTEXT_PATH }));
setTimeout(() => process.exit(0), 300);
`);
  const host = await fixture("success", undefined, level ? { codeMode: { claude: level } } : {}, { noServer: true });
  try {
    const config = host.host.config;
    config.agents[provider] = { command: process.execPath, args: [agent] };
    const key = readFileSync(config.keyFile);
    const manager = new Manager(config, key);
    manager.useHeadlessChannel(new HeadlessPermissionChannel({ key, sessions: manager, services: {} }));
    const cwd = join(config.teams!.workspaceDir, randomUUID(), "integration");
    mkdirSync(cwd, { recursive: true });
    const assignment = { runId: randomUUID(), memberId: randomUUID(), revision: 1, taskId: "a" };
    const scope = role === "scout" ? { teamContextPath: join(cwd, "scout-context.json") } : {};
    const request = { requestId: randomUUID(), projectId: "rehearsal", provider, title: "Member", prompt: PROMPT, ...(nativeArgs ? { nativeArgs } : {}) };
    const session = role === null ? await manager.create(request, "owner")
      : await manager.createTeamSession(request, { ...assignment, role }, cwd, undefined, undefined, false, scope);
    await waitFor(() => existsSync(log), Boolean, 60000);
    const launch = JSON.parse(readFileSync(log, "utf8")) as { args: string[]; mode: string | null; context?: string };
    assert.equal(launch.context, scope.teamContextPath);
    const settingsMode = launch.args.flatMap((arg, index) => arg === "--settings"
      ? [(JSON.parse(launch.args[index + 1]!) as { env?: Record<string, string> }).env?.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE ?? null] : []);
    return { session, mode: launch.mode, settingsMode, args: launch.args, prompts: launch.args.filter(arg => arg.includes("Member prompt:")) };
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("the scouts level requests Code Mode only for the pinned Claude scout in the worker process", { timeout: 120000 }, async () => {
  const scout = await launchMember("scouts", "claude", "scout");
  assert.equal(scout.session.codeMode, true);
  assert.equal(scout.session.headless?.channel, false);
  assert.match(scout.session.headless?.reason ?? "", /dontAsk/);
  assert.equal(scout.mode, "1");
  assert.deepEqual(scout.settingsMode, ["1"]);
  assert.equal(scout.args[scout.args.indexOf("--tools") + 1], "Read,Glob,Grep,REPL");
  assert.deepEqual(scout.prompts, [`${PROMPT}\n\n${claudeProgramInstructions}`]);
  assert.equal(scout.session.initialPrompt, PROMPT);
  for (const role of ["implementer", null] as const) {
    const other = await launchMember("scouts", "claude", role);
    assert.equal(other.session.codeMode, false);
    assert.equal(other.mode, null);
    assert.ok(other.settingsMode.every(value => value === null));
    assert.ok(!other.args.includes("--tools"));
    assert.equal(other.prompts.length, 1);
    assert.ok(!other.prompts[0].includes(claudeProgramInstructions));
  }
});

test("a Claude member launched with Code Mode on is started with its prompt and the rule, and its record says so", { timeout: 120000 }, async () => {
  const { session, mode, settingsMode, prompts } = await launchMember("all", "claude");
  assert.equal(session.codeMode, true);
  assert.equal(mode, "1", "the launch asked for Code Mode");
  assert.deepEqual(settingsMode, ["1"], "and asked in its one settings argument, which a sudo prefix passes on");
  assert.deepEqual(prompts, [`${PROMPT}\n\n${claudeProgramInstructions}`]);
  assert.equal(session.initialPrompt, PROMPT, "the session record keeps the prompt the team gave");
});

test("the owner's own Claude session in Code Mode is started with the owner's prompt and no rule", { timeout: 120000 }, async () => {
  const { session, mode, settingsMode, prompts } = await launchMember("all", "claude", null);
  assert.equal(session.team, undefined);
  assert.equal(session.codeMode, true);
  assert.equal(mode, "1");
  assert.deepEqual(settingsMode, ["1"]);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes(PROMPT));
  assert.ok(!prompts[0]!.includes("Working rule for programs"), `the rule is for team members, and the owner's session read: ${prompts[0]!.slice(-400)}`);
});

test("the owner's own native arguments stay exact in Code Mode, and the request goes ahead of them", { timeout: 120000 }, async () => {
  const typed = ["--model", "opus", "--", "attach the logs"];
  const { session, mode, args } = await launchMember("all", "claude", null, typed);
  assert.equal(session.codeMode, true);
  assert.equal(mode, "1");
  assert.deepEqual(args, ["--settings", JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } }), ...typed],
    "nothing follows the owner's `--`, where Claude Code would read it as prompt text");
  assert.deepEqual((await launchMember("off", "claude", null, typed)).args, typed, "with the switch off a native launch keeps its exact arguments");
});

test("with the switch off a Claude member is started with its prompt byte for byte", { timeout: 120000 }, async () => {
  for (const level of ["off", undefined] as const) {
    const { session, mode, settingsMode, prompts } = await launchMember(level, "claude");
    assert.notEqual(session.codeMode, true, String(level));
    assert.equal(mode, null, String(level));
    assert.ok(settingsMode.every(value => value === null), String(level));
    assert.deepEqual(prompts, [PROMPT], String(level));
  }
});

test("Code Mode on changes nothing for a Codex member or for a coordinator that never starts in Code Mode", { timeout: 120000 }, async () => {
  const codex = await launchMember("all", "codex");
  assert.notEqual(codex.session.codeMode, true);
  assert.deepEqual(codex.prompts, [PROMPT]);
  const coordinator = await launchMember("all", "claude", "mission-coordinator");
  assert.notEqual(coordinator.session.codeMode, true);
  assert.equal(coordinator.mode, null);
  assert.ok(coordinator.settingsMode.every(value => value === null));
  assert.deepEqual(coordinator.prompts, [PROMPT]);
});
