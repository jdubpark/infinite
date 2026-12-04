import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applySignal, detectLimit, initialAttention, type SignalEvent } from "@infinite/attention";
import { prepareAntigravityMissionMcp } from "../packages/host/src/antigravity-launch.js";
import { assertAntigravityMissionHome } from "../packages/host/src/antigravity-mission-home.js";
import { assertFreshNativeContext } from "../packages/host/src/context-continuation.js";
import { automaticMergeReviewReason, advanceDeliveryReviewLineage, deliveryReviewLineageAtBase } from "../packages/host/src/delivery-review.js";
import { chooseEvaluator } from "../packages/host/src/evaluator-profiles.js";
import { evalHostSchema } from "../packages/host/src/eval-config.js";
import { buildLaunch, missionCoordinatorLaunch, sessionAgentProfile, teamModelLaunch } from "../packages/host/src/launch.js";
import { missionLineupSchema } from "../packages/host/src/mission-types.js";
import { MissionService } from "../packages/host/src/missions.js";
import { missionPromptWithMessageCount, upgradeQueuedAntigravityMissionPrompt } from "../packages/host/src/team-prompts.js";
import { familyOf } from "../packages/host/src/permission-families.js";
import { ProviderLimits } from "../packages/host/src/provider-limits.js";
import { resolveLimitFallback, teamLineupSchema, type TeamLineup, type TeamMember, type TeamModelProfile } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { TranscriptWatch } from "../packages/host/src/transcript-watch.js";
import type { UsageTokens } from "../packages/host/src/usage.js";

const claude = { id: "opus", label: "Claude Opus", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" } as const satisfies TeamModelProfile;
const codex = { id: "astra", label: "Codex Astra", provider: "codex", model: "gpt-6-astra", effort: "high", tier: "strong" } as const satisfies TeamModelProfile;
const neon = { id: "neon", label: "Gemini Neon", provider: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh", tier: "strong" } as const satisfies TeamModelProfile;
const routedClaude = { ...neon, id: "routed-claude", label: "Claude through Antigravity", model: "claude-opus-4-6-thinking", effort: "high" } as const satisfies TeamModelProfile;
const baseLineup: TeamLineup = { coordinator: claude, integrator: claude, reviewer: codex, implementers: [codex] };
const relay = fileURLToPath(new URL("../packages/host/src/hook-relay.ts", import.meta.url));
const enabled = { claude: true, codex: true };

test("Mission preflight refuses inherited Antigravity configuration before launch", () => {
  const home = mkdtempSync(join(tmpdir(), "infinite-agy-mission-home-"));
  const env = { HOME: home };
  const config = join(home, ".gemini", "config"), cli = join(home, ".gemini", "antigravity-cli");
  const agents = join(home, ".agents"), projects = join(config, "projects"), plugins = join(agents, "plugins");
  try {
    for (const dir of [cli, projects, plugins]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(cli, "settings.json"), "{}");
    writeFileSync(join(cli, "hooks.json"), JSON.stringify({ "infinite-transcript": { Stop: [] } }));
    writeFileSync(join(config, "config.json"), "{}");
    const legacySettings = join(home, ".gemini", "settings.json");
    writeFileSync(legacySettings, JSON.stringify({ hooks: {}, mcpServers: {} }));
    assert.doesNotThrow(() => assertAntigravityMissionHome(env));

    for (const [file, value] of [
      [legacySettings, { permissions: { allow: ["command(*)"] } }],
      [legacySettings, { trustedWorkspaces: [home] }],
      [legacySettings, { allowNonWorkspaceAccess: true }],
      [join(cli, "settings.json"), { permissions: { allow: ["write_file(*)"] } }],
      [join(cli, "hooks.json"), { other: { Stop: [] } }],
      [join(config, "config.json"), { plugins: { enabled: true } }],
      [join(projects, "project.json"), {}],
      [join(agents, "hooks.json"), {}],
      [join(agents, "mcp_config.json"), {}],
      [join(agents, "plugins.json"), {}],
      [join(agents, "settings.json"), {}],
      [join(plugins, "extension.json"), {}],
    ] as const) {
      writeFileSync(file, JSON.stringify(value));
      assert.throws(() => assertAntigravityMissionHome(env), /provider account/, file);
      rmSync(file);
    }
    const emptyFile = join(home, "empty.json");
    writeFileSync(emptyFile, "{}");
    symlinkSync(emptyFile, join(cli, "settings.json"));
    assert.throws(() => assertAntigravityMissionHome(env), /provider account/);
    rmSync(join(cli, "settings.json"));
    rmSync(plugins, { recursive: true });
    symlinkSync(projects, plugins, "dir");
    assert.throws(() => assertAntigravityMissionHome(env), /provider account/);
    rmSync(plugins);
    assert.doesNotThrow(() => assertAntigravityMissionHome(env));
    for (const key of ["ANTIGRAVITY_LOG_DIR", "GEMINI_CLI_HOME"])
      assert.throws(() => assertAntigravityMissionHome({ ...env, [key]: home }), /directory overrides/, key);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity team launches pin the selected model and effort after the executable", () => {
  const prefix = ["-n", "-H", "-u", "infinite-agent", "--", "/usr/local/bin/agy"];
  const chosen = teamModelLaunch({ command: "/usr/bin/sudo", args: prefix }, neon);
  assert.deepEqual(chosen.args, [...prefix, "--model", "gemini-4-neon-xhigh", "--effort", "xhigh"]);
  const hooks = { url: "http://127.0.0.1:9/hook", token: "fixture-token" };
  const launch = buildLaunch("antigravity", chosen, "Implement this task", hooks, relay, enabled, true, neon);
  assert.equal(launch.command, "/usr/bin/sudo");
  assert.deepEqual(launch.args.slice(0, chosen.args.length), chosen.args);
  assert.deepEqual(launch.args.slice(-4), ["--output-format", "stream-json", "--print", "Implement this task"]);
  assert.throws(() => buildLaunch("antigravity", chosen, "Implement this task", null, relay, enabled, true, neon), /authenticated report channel/i);

  for (const args of [["--model=other-model"], ["--effort", "low"], ["--mode", "fast"]]) {
    assert.throws(() => teamModelLaunch({ command: "agy", args }, neon), /model and effort/i);
  }
});

test("Antigravity Mission launch keeps its sudo boundary and rejects competing controls", () => {
  const prefix = ["-n", "-H", "-u", "infinite-agent", "--", "/usr/local/bin/agy"];
  const repo = "/home/dev/projects/example";
  const chosen = teamModelLaunch({ command: "/usr/bin/sudo", args: prefix }, neon);
  const cwd = "/home/dev/missions/workspace";
  const mission = missionCoordinatorLaunch("antigravity", chosen, [repo], cwd);
  assert.deepEqual(mission.args.slice(0, prefix.length), prefix);
  assert.equal(mission.args[prefix.length], "--infinite-mission-home-check");
  assert.equal(mission.args.includes("--mode"), false);
  assert.ok(mission.args.includes("--disable-slash-commands"));
  const settings = JSON.parse(mission.args[mission.args.indexOf("--settings") + 1]);
  assert.deepEqual(settings.permissions, {
    allow: ["mcp(infinite-team_infinite_team/mission_report)", `read_file(${repo})`],
    ask: [],
    deny: ["write_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"],
  });
  assert.deepEqual(settings.trustedWorkspaces, [cwd]);
  assert.equal(settings.toolPermission, "request-review");

  for (const args of [["--mode=default"], ["--settings", "{}"], ["--dangerously-skip-permissions"], ["--disable-slash-commands"], ["--sandbox"], ["--resume=prior-session"]]) {
    assert.throws(() => missionCoordinatorLaunch("antigravity", { command: "agy", args }, [repo]), /Mission coordinator|Native conversation/i, args.join(" "));
  }
  assert.throws(() => missionCoordinatorLaunch("antigravity", { command: "/usr/bin/sudo", args: ["-n", "/usr/local/bin/agy"] }, [repo]), /boundary/i);
  assert.throws(() => missionCoordinatorLaunch("antigravity", { command: "/usr/bin/sudo", args: ["-n", "--", "/usr/local/bin/other"] }, [repo]), /agy|Antigravity/i);
});

test("Antigravity Mission hooks confine reads and the generated MCP command sends the assigned report", { timeout: 25_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "infinite-antigravity-mcp-")));
  const report = { kind: "result", summary: "The repositories are ready for review." };
  const assignment = { missionId: randomUUID(), memberId: randomUUID(), revision: 2 };
  let posted: { path?: string; method?: string; authorization?: string; body: string } | undefined;
  const server = createServer(async (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += chunk;
    posted = { path: request.url, method: request.method, authorization: request.headers.authorization, body };
    response.writeHead(204).end();
  });
  try {
    const repo = join(root, "repo"), inside = join(repo, "inside.txt"), outside = join(root, "outside.txt");
    const link = join(repo, "outside-link");
    mkdirSync(repo);
    writeFileSync(inside, "Repository evidence");
    writeFileSync(outside, "Outside evidence");
    symlinkSync(outside, link);
    const home = join(root, "provider-home"), globalConfig = join(home, ".gemini", "config");
    mkdirSync(globalConfig, { recursive: true });
    assert.doesNotThrow(() => assertAntigravityMissionHome({ HOME: home }));
    writeFileSync(join(globalConfig, "mcp_config.json"), JSON.stringify({ mcpServers: { infinite_team: { command: "other" } } }));
    assert.throws(() => assertAntigravityMissionHome({ HOME: home }), /global MCP servers/i);

    prepareAntigravityMissionMcp(root, [repo]);
    const agents = join(root, ".agents"), plugin = join(agents, "plugins", "infinite-team");
    assert.deepEqual(JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8")), { name: "infinite-team" });
    const hooks = readFileSync(join(plugin, "hooks.json"), "utf8");
    const mcpConfig = readFileSync(join(plugin, "mcp_config.json"), "utf8");
    for (const [name, contents] of [["hooks.json", hooks], ["mcp_config.json", mcpConfig]]) {
      const file = join(agents, name);
      writeFileSync(file, contents, { mode: 0o640 });
      chmodSync(file, 0o640);
    }
    prepareAntigravityMissionMcp(root, [repo]);
    assert.equal(existsSync(join(agents, "hooks.json")), false);
    assert.equal(existsSync(join(agents, "mcp_config.json")), false);
    const hookConfig = JSON.parse(hooks);
    const guard = hookConfig.infinite_mission.PreToolUse[0].hooks[0].command;
    for (const [name, args, decision] of [
      ["read_file", { Path: inside }, "allow"],
      ["read_file", { Path: link }, "deny"],
      ["write_file", { Path: inside }, "deny"],
      ["mcp_infinite-team_infinite_team_mission_report", {}, "allow"],
      ["call_mcp_tool", { ServerName: "infinite-team_infinite_team", ToolName: "mission_report" }, "allow"],
      ["call_mcp_tool", { ServerName: "infinite_team", ToolName: "mission_report" }, "deny"],
      ["call_mcp_tool", { ServerName: "infinite-team_infinite_team", ToolName: "report" }, "deny"],
    ] as const) {
      const probe = spawnSync(guard, {
        shell: true, timeout: 5000, encoding: "utf8", cwd: root,
        input: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name, args } }),
      });
      assert.equal(probe.status, 0, probe.stderr);
      assert.equal(JSON.parse(probe.stdout).decision, decision, name);
    }

    await once(server.listen(0, "127.0.0.1"), "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const servers = JSON.parse(mcpConfig).mcpServers;
    assert.deepEqual(Object.keys(servers), ["infinite_team"]);
    assert.deepEqual(servers.infinite_team.enabledTools, ["mission_report"]);
    assert.deepEqual(servers.infinite_team.tools, { mission_report: { eager: true } });
    const { command, args, env } = servers.infinite_team;
    const frames = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mission_report", arguments: { report } } },
    ].map(frame => JSON.stringify(frame) + "\n").join("");

    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(command, args, {
        cwd: root, timeout: 15_000, encoding: "utf8",
        env: {
          INFINITE_HOOK_URL: `http://127.0.0.1:${address.port}/hook`,
          INFINITE_HOOK_TOKEN: "fixture-token",
          INFINITE_MISSION_ASSIGNMENT: JSON.stringify(assignment),
          ...env,
        },
      }, (error, stdout, stderr) => error ? reject(new Error(stderr, { cause: error })) : resolve(stdout));
      child.stdin?.end(frames);
    });
    const [, tools, receipt] = output.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(tools.result.tools.map((tool: { name: string }) => tool.name), ["mission_report"]);
    assert.ok(posted);
    assert.equal(posted.path, "/hook/mission-report");
    assert.equal(posted.method, "POST");
    assert.equal(posted.authorization, "Bearer fixture-token");
    const envelope = JSON.parse(posted.body);
    assert.deepEqual(envelope, { ...assignment, report, requestId: receipt.result.structuredContent.requestId });
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity native launches cannot select another conversation", () => {
  for (const args of [
    ["--conversation=prior-session"], ["--continue"], ["-rprior-session"],
    ["--model", neon.model, "--resume", "prior-session"],
  ]) assert.throws(() => assertFreshNativeContext("antigravity", args), /infinite resume SESSION_ID/, args.join(" "));
  assert.doesNotThrow(() => assertFreshNativeContext("antigravity", ["--model", neon.model, "Explain how resume works"]));
  assert.doesNotThrow(() => assertFreshNativeContext("antigravity", ["--", "--conversation=example"]));
});

test("Antigravity's selected model determines review independence", () => {
  const routedGpt = { ...neon, model: codex.model };
  assert.deepEqual([claude, codex, neon, routedClaude, routedGpt].map(familyOf), ["claude", "gpt", "gemini", "claude", "gpt"]);
  assert.equal(familyOf({ provider: "antigravity" }), undefined);
  assert.equal(familyOf({ provider: "antigravity", model: "auto" }), undefined);

  const lineup: TeamLineup = { ...baseLineup, evaluators: [routedClaude, neon, codex] };
  const cycle = { authors: [], reviewers: [], managers: [] };
  assert.deepEqual(chooseEvaluator(lineup, cycle, new Set()),
    { profile: neon, family: "gemini", sharedFamily: false, alsoReviewed: false });
  assert.deepEqual(chooseEvaluator(lineup, cycle, new Set(["antigravity"])),
    { profile: codex, family: "gpt", sharedFamily: false, alsoReviewed: false });

  const base = "1".repeat(40), head = "2".repeat(40);
  const lineage = advanceDeliveryReviewLineage(deliveryReviewLineageAtBase(base), {
    headBefore: base, headAfter: head, contributorFamilies: ["claude", "gpt"],
  });
  const review = { verdict: "approved", summary: "Reviewed the checked head.", revision: 1 } as const;
  const reviewer: TeamMember = {
    memberId: "reviewer", runId: "run", sessionId: "session", role: "reviewer", provider: "antigravity",
    revision: 1, status: "stopped", title: "Review", cwd: "members/reviewer", baseCommit: head, prompt: "", cursor: 0,
    stopRequestId: "stop", report: { kind: "review", verdict: "approved", summary: review.summary },
  };
  const gate = (modelProfile: TeamModelProfile) => automaticMergeReviewReason({
    run: { headCommit: head, checkHead: head, revision: 1, round: 0, review },
    lineage, approval: { reviewerMemberId: reviewer.memberId, headCommit: head, revision: 1, round: 0 },
    members: [{ ...reviewer, modelProfile }],
  });
  assert.equal(gate(routedClaude), "reviewer-family-required");
  assert.equal(gate(routedGpt), "reviewer-family-required");
  assert.equal(gate(neon), undefined);
});

test("a strong Antigravity coordinator enables Missions", async () => {
  const coordinatorLineup = { ...baseLineup, coordinator: neon };
  const lineup = missionLineupSchema.parse(coordinatorLineup);
  assert.deepEqual(lineup.coordinator, neon);
  const at = "2026-12-02T12:00:00Z", oldTool = "mcp_infinite_team_mission_report";
  const objective = `Check the documentation for ${oldTool}.`;
  const { prompt } = missionPromptWithMessageCount({
    id: randomUUID(), groupId: "example", groupName: "Example", repoProjectIds: [], title: "Inspect reporting", objective,
    maxSubtasks: 1, maxMinutes: 10, deadlineAt: at, createdAt: at, updatedAt: at, revision: 1, status: "planning",
    lineup, subtasks: [], decisions: [], steering: [], events: [],
  }, [], [], 1, "antigravity", neon, { openChildDecisions: [], waiting: 0 });
  const reportAction = "via mcp_infinite-team_infinite_team_mission_report";
  assert.ok(prompt.includes(reportAction));
  const oldPrompt = prompt.replace(reportAction, `for this attempt by calling ${oldTool}`);
  assert.equal(upgradeQueuedAntigravityMissionPrompt(oldPrompt), prompt);
  assert.ok(prompt.includes(objective));
  assert.equal(upgradeQueuedAntigravityMissionPrompt(prompt), undefined);
  const light = missionLineupSchema.safeParse({ ...coordinatorLineup, coordinator: { ...neon, tier: "light" } });
  assert.ok(!light.success && light.error.issues.some(issue => issue.path.join(".") === "coordinator.tier"));

  const root = mkdtempSync(join(tmpdir(), "infinite-antigravity-mission-"));
  const config: Config = {
    port: 0, origin: "http://127.0.0.1", environment: "local", enableDemo: false, maxSessions: 4,
    keyFile: join(root, "key"), stateDir: join(root, "state"), runDir: join(root, "run"), tokens: [], projects: [],
    agents: { antigravity: { command: "agy", args: [] } },
    teams: { workspaceDir: join(root, "teams"), lineup },
  };
  const service = new MissionService(config, Buffer.alloc(32, 1), {} as never,
    { useMissionReservations() {}, useMissionReviews() {} } as never,
    { get() { throw new Error("Unexpected group lookup"); } });
  try {
    assert.equal(service.enabled(), true);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity eval sessions use their isolated agent profile", () => {
  const production = { command: "agy", args: [] };
  const isolated = { command: "/usr/bin/sudo", args: ["-n", "-u", "infinite-eval", "--", "agy"] };
  const config = {
    agents: { antigravity: production },
    eval: evalHostSchema.parse({
      member: { prefix: { command: "env", args: [] }, root: "/srv/eval", agents: { antigravity: isolated } },
    }),
  };
  assert.deepEqual(sessionAgentProfile(config, "antigravity", "eval"), isolated);
  assert.deepEqual(sessionAgentProfile(config, "antigravity", "production"), production);
  assert.throws(() => sessionAgentProfile({ agents: config.agents }, "antigravity", "eval"), { code: "eval-identity-missing" });
});

test("the eval wrapper refuses Mission assignments and the production preflight flag", () => {
  const home = mkdtempSync(join(tmpdir(), "infinite-eval-wrapper-"));
  try {
    const wrapper = join(home, "agy");
    symlinkSync(fileURLToPath(new URL("../deploy/ubuntu/eval-wrapper.sh", import.meta.url)), wrapper);
    for (const [args, env] of [
      [[], { INFINITE_MISSION_ASSIGNMENT: "{}" }],
      [["--model", neon.model, "--infinite-mission-home-check"], {}],
    ] as const) {
      const result = spawnSync("/bin/sh", [wrapper, ...args], { env: { HOME: home, ...env }, encoding: "utf8" });
      assert.equal(result.status, 64);
      assert.match(result.stderr, /production agent wrapper/);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a confirmed Antigravity quota limit persists and allows a different provider to take the assignment", async () => {
  const now = new Date("2026-11-20T10:00:00.000Z");
  const quota = detectLimit(["API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h39m52s."], "antigravity", now);
  assert.equal(detectLimit(["API error (attempt 3): RESOURCE_EXHAUSTED (code 429): Service temporarily unavailable."], "antigravity", now), null);
  assert.equal(detectLimit(["RESOURCE_EXHAUSTED: You exceeded your current quota."], "antigravity", now)?.limit, "usage");
  assert.ok(quota);
  assert.equal(quota.limit, "usage");
  const resetsAt = "2026-11-20T12:39:52.000Z";
  assert.equal(quota.resetsAt, resetsAt);

  const lineup = teamLineupSchema.parse({ ...baseLineup, implementers: [{ ...neon, limitFallback: claude.id }] });
  const root = mkdtempSync(join(tmpdir(), "infinite-antigravity-limit-"));
  const file = join(root, "limits.sealed"), key = Buffer.alloc(32, 1);
  const since = now.toISOString();
  const observation: SignalEvent = {
    type: "signal", seq: 1, at: since,
    data: { kind: "provider-limit", provider: "antigravity", source: "protocol", confidence: "corroborated", ...quota },
  };
  const status = applySignal(initialAttention(since, true), observation);
  try {
    const limits = new ProviderLimits(file, key);
    await limits.reconcile({
      events: (_id, after) => ({ events: after ? [] : [observation], cursor: 1, more: false }),
    }, [{ id: "antigravity-session", provider: "antigravity", attention: status }], now);

    const reloaded = new ProviderLimits(file, key);
    assert.deepEqual([...reloaded.limited(now)], ["antigravity"]);
    assert.equal(resolveLimitFallback(lineup, neon.id, reloaded.limited(now))?.id, claude.id);
    assert.equal(reloaded.limited(new Date(resetsAt)).has("antigravity"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standalone Antigravity transcripts report only the usage fields their completed steps contain", () => {
  const nativeId = randomUUID(), path = `antigravity:${nativeId}`;
  const response = {
    type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", step_index: 1,
    created_at: "2026-12-02T12:00:00Z", model: "gemini-4-hydrogen-high", content: "Review complete.", tool_calls: [],
  };
  const counted = { ...response, step_index: 2, input_tokens: 10, output_tokens: 2, cache_read_tokens: 5 };
  const measured = { input: 10, output: 2, reasoning: 0, cacheRead: 5, cacheWrite: 0 };
  for (const [rows, expectedTokens, coverage] of [
    [[response], [], { coverage: "none", reason: "no-usage-fields" }],
    [[counted], [measured], { coverage: "complete" }],
    [[response, counted], [measured], { coverage: "partial", reason: "no-usage-fields" }],
    [[{ ...response, input_tokens: -1 }, counted], [measured], { coverage: "partial", reason: "row-dropped" }],
  ] as const) {
    const tokens: UsageTokens[] = [];
    const watch = new TranscriptWatch({ provider: "antigravity", onUsage: record => tokens.push(record.tokens) });
    const start = watch.hook({ subagent: false, turnEnd: true, transcript: { provider: "antigravity", path, nativeId } });
    assert.ok(start);
    const text = rows.map(row => JSON.stringify(row) + "\n").join("");
    watch.post({ path, offset: 0, text, drain: start.drain });
    watch.post({ path, offset: Buffer.byteLength(text), end: true, drain: start.drain });
    assert.deepEqual(watch.finish(true), { provider: "antigravity", records: expectedTokens.length, ...coverage });
    assert.deepEqual(tokens, expectedTokens);
  }
});
