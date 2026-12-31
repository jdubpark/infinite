import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { relayPermissionPlan } from "../packages/host/src/goal-relay-authority.js";
import { intentCheckerPrompt } from "../packages/host/src/intent-prompt.js";
import { Manager } from "../packages/host/src/manager.js";
import { HeadlessPermissionChannel, headlessRequest } from "../packages/host/src/permission-headless.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK, spriteLaunchSpecSchema } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpritesService } from "../packages/host/src/sprites/service.js";
import { MemberImages, MemberPlans } from "../packages/host/src/sprites/member-source.js";
import { memberSpec, spritePlacement, spritePlan, spriteArgv, spriteProfile } from "../packages/host/src/sprites/member-spec.js";
import { headlessResumeProfile } from "../packages/host/src/launch.js";
import { DEFAULT_HOOKS } from "../packages/host/src/config.js";
import { SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { entryCommand, reportCommand } from "../packages/host/src/team-prompt-sections.js";
import { teamContext, teamPrompt } from "../packages/host/src/team-prompts.js";
import type { TeamLineup, TeamMember, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { Provider, Session } from "../packages/host/src/types.js";
import type { ProviderLimit } from "../packages/host/src/provider-limits.js";
import { account, fixture, token } from "./sprite-launch-fake.js";
import { git, setup } from "./fixtures/sprite-collect.js";
import { waitFor } from "./helpers.js";
import { limitLineup } from "./team-fixture.js";
import { config, connectors, context, cwd, launcherFixture, projectId, run, scratchDirectory, team } from "./fixtures/sprite-launcher.js";

test("Sprite placement requires opt-in, a matching role, project, provider and ready connectors", () => {
  const raw = {
    tokenPath: "/fixture/token", connectors, members: { projects: [projectId] },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
  };
  const settings = spritesConfigSchema.parse(raw);
  assert.deepEqual(settings.members?.roles, SPRITE_MEMBER_ROLES);
  const checker = { ...team, role: "intent-checker" } as const;
  assert.equal(spritePlacement(settings, true, run, checker), false);
  const explicit = spritesConfigSchema.parse({ ...raw, members: { ...raw.members, roles: ["intent-checker"],
    setup: { [projectId]: { command: "npm", args: ["ci"] } } } });
  assert.ok(spritePlacement(explicit, true, run, checker));
  const plan = spritePlan({ ...config, sprites: explicit }, run, { cwd, prompt: "Compare the held plan.", scratchDirectory },
    checker, context, { kind: "intent-check" });
  assert.ok(plan);
  assert.equal(plan.setup, undefined, "the read-only intent checker inherits no member setup");
  assert.deepEqual(JSON.parse(memberSpec(plan, account, connectors).spec.env.INFINITE_TEAM_ASSIGNMENT!), checker);
  const delivery = spritesConfigSchema.parse({ ...raw, members: { ...raw.members, roles: ["delivery"] } });
  const relay = { ...run, relayApplied: true } as const;
  assert.ok(spritePlacement(delivery, false, relay, { role: "delivery" }));
  assert.ok(!spritePlacement(delivery, false, run, { role: "delivery" }, true));
  assert.ok(!spritePlacement(settings, false, relay, { role: "delivery" }, true));
  assert.ok(!spritePlacement(delivery, true, relay, { role: "delivery", provider: "antigravity" }));
  for (const role of SPRITE_MEMBER_ROLES) assert.ok(spritePlacement(settings, false, run, { role }));
  assert.ok(!spritePlacement(undefined, true, run, team));
  assert.ok(!spritePlacement({ connectors }, true, run, team));
  assert.ok(!spritePlacement(settings, true, { ...run, projectId: "other" }, team));
  assert.ok(!spritePlacement({ ...settings, members: { projects: [projectId], roles: ["scout"] } }, true, run, team));
  assert.ok(!spritePlacement(settings, true, run, { role: "delivery" }));
  assert.ok(!spritePlacement(settings, true, { ...run, replay: {} as TeamRun["replay"] }, team));
  assert.ok(!spritePlacement({ ...settings, connectors: {} }, true, run, team));
  for (const provider of ["codex", "opencode", "grok", "demo"] as const)
    assert.ok(!spritePlacement(settings, true, run, { ...team, provider }));
  const agy = { ...team, provider: "antigravity" } as const;
  assert.ok(spritePlacement(settings, true, { ...run, provider: "codex" }, agy));
  assert.ok(!spritePlacement(settings, false, run, agy));
  for (const key of ["agyUserInfo", "agyCloudCode"] as const)
    assert.ok(!spritePlacement({ ...settings, connectors: { ...connectors, [key]: undefined } }, true, run, agy));
});

test("A Codex relay only starts the read-only viewer for an approved reviewer or checker", async t => {
  const { stored } = await launcherFixture(t);
  const permissions = { mode: "coordinator", scope: "Inspect the assignment only.", maxDecisions: 2 } as const;
  const settings = spritesConfigSchema.parse({
    tokenPath: "/fixture/token", members: { projects: [projectId], roles: ["reviewer", "intent-checker", "implementer"] },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
    codexReviewer: { binarySha256: "a".repeat(64), accountSha256: "b".repeat(64), wrapper: "standalone" },
  });
  assert.equal(settings.codexReviewer?.wrapper, "standalone");
  assert.deepEqual(spritesConfigSchema.parse({ ...settings, codexReviewer: { ...settings.codexReviewer } }), settings);
  for (const wrapper of ["/bin/sh", "other"])
    assert.throws(() => spritesConfigSchema.parse({ ...settings, codexReviewer: { ...settings.codexReviewer, wrapper } }));
  const relay = { ...stored.run, ...run, permissions, relayApplied: true, baseCommit: "1".repeat(40) } as const;
  const modelProfile = { id: "strong", label: "Reviewer", provider: "codex", tier: "strong", model: "gpt-6.3-astra", effort: "xhigh" } as const;
  const host = { ...config, sprites: settings, agents: { ...config.agents, codex: { command: "/usr/bin/sudo",
    args: ["-n", "-H", "-u", "agent", "--", "/usr/local/libexec/infinite/codex"] } } };
  const member = { modelProfile, cwd, scratchDirectory, provider: "codex", baseCommit: "2".repeat(40) } as const;
  assert.ok(!spritePlacement(settings, false, relay, { role: "implementer", provider: "codex" }));
  for (const role of ["reviewer", "intent-checker"] as const) {
    const assignment = { ...team, role };
    const prompt = role === "intent-checker" ? intentCheckerPrompt("codex", modelProfile)
      : teamPrompt(relay, role, undefined, undefined, "codex", modelProfile);
    const evidence = role === "intent-checker" ? { kind: "intent-check" } : teamContext(relay, undefined, undefined, role);
    const selected = { ...member, role };
    assert.ok(!spritePlacement(settings, true, run, selected, true));
    assert.ok(!spritePlacement({ ...settings, codexReviewer: undefined }, true, relay, selected));
    assert.ok(!spritePlacement({ ...settings, members: undefined }, true, relay, selected, true));
    assert.ok(spritePlacement(settings, false, relay, selected));
    const launch = (candidate: TeamMember["modelProfile"], source: typeof relay | typeof run = relay) =>
      spritePlan(host, source, { ...member, prompt, modelProfile: candidate }, assignment, { ...context, text: "" }, evidence,
        { admit() { throw new Error("Unexpected permission request"); } });
    for (const change of [{ effort: "low" }, { model: "gpt-6" }, { tier: "light" }, { dataUse: "contributor" }] as const)
      assert.throws(() => launch({ ...modelProfile, ...change }));
    assert.throws(() => launch(modelProfile, run));
    const plan = launch(modelProfile);
    assert.ok(plan);
    assert.ok(relayPermissionPlan({ run: relay, relayAuthorityDigest: "a".repeat(64) }, role, plan));
    assert.match(plan.prompt, /Call inspect/);
    assert.match(plan.prompt, /Call report once/);
    assert.match(plan.prompt, /gpt-6\.3-astra/);
    assert.doesNotMatch(plan.prompt, /infinite_team|Codex sandbox guidance|through exec|shell call/);
    const prepared = memberSpec(plan, account, {});
    assert.deepEqual(prepared.spec.gateways, []);
    assert.ok(prepared.spec.argv[1].endsWith("/codex-viewer.js"));
    assert.ok(!spriteLaunchSpecSchema.safeParse({ ...prepared.spec, argv: ["codex", "exec"] }).success);
    assert.ok(!spriteLaunchSpecSchema.safeParse({ ...prepared.spec, gateways: [{ env: "ANTHROPIC_BASE_URL", connector: connectors.claude }] }).success);
    assert.doesNotMatch(JSON.stringify(prepared), /Call inspect|gpt-6|CODEX_HOME|accountSha256|binarySha256|standalone|infinite-agent/);
  }
});

function addDirValues(argv: string[]) {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    if (argv[index].startsWith("--add-dir=")) values.push(argv[index].slice("--add-dir=".length));
    else if (argv[index] === "--add-dir")
      while (index + 1 < argv.length && !argv[index + 1].startsWith("-")) values.push(argv[++index]);
  }
  return values;
}

for (const provider of ["claude", "antigravity"] as const) {
  test(provider + " launches with guest paths, assignment, shared prompt and only its own gateways", () => {
    const prompt = ["Read", cwd, scratchDirectory, reportCommand(), entryCommand()].join(" ");
    const member = { cwd, scratchDirectory, prompt, provider };
    const plan = spritePlan(config, run, member, { ...team, entryTools: true }, context, { cwd, scratchDirectory, nested: [cwd + "/file"] }, {
      admit: input => input.provider === "claude" ? { record: { channel: true }, bootstrap: { socket: "/fixture/socket" } } : undefined,
    });
    assert.ok(plan);
    const prepared = memberSpec(plan, account, connectors);
    const { env, argv, hookToken, gateways } = prepared.spec;
    assert.equal(prepared.spec.scratch, account.home + "/tmp");
    const visible = JSON.stringify({ env, argv, context: prepared.context });
    assert.ok(!visible.includes("/fixture/"));
    assert.ok(!visible.includes(hookToken));
    assert.ok(!visible.includes(token));
    assert.match(hookToken, /^[a-zA-Z0-9_-]{32,}$/);
    assert.notEqual(hookToken, memberSpec(plan, account, connectors).spec.hookToken);
    assert.deepEqual(prepared.context, { cwd: SPRITE_WORK, scratchDirectory: SPRITE_SCRATCH, nested: [SPRITE_WORK + "/file"] });
    assert.ok(argv.at(-1)?.includes("Shared instructions for " + SPRITE_WORK));
    assert.ok(argv.at(-1)?.includes("Read " + SPRITE_WORK + " " + SPRITE_SCRATCH));
    assert.ok(argv.at(-1)?.includes("/usr/local/bin/node /opt/infinite/packages/host/dist/team-report.js"));
    assert.ok(argv.at(-1)?.includes("/usr/local/bin/node /opt/infinite/packages/host/dist/team-entry.js"));
    const binding = { INFINITE_PROJECT_ID: projectId, INFINITE_TEAM_ASSIGNMENT: JSON.stringify(team) };
    if (provider === "claude") {
      assert.equal(argv[0], "claude");
      const mcp = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.infinite_team;
      assert.equal(mcp.command, "/usr/local/bin/node");
      assert.deepEqual(mcp.args, ["/opt/infinite/packages/host/dist/team-mcp.js"]);
      assert.equal(mcp.env.INFINITE_HOOK_URL, "${INFINITE_HOOK_URL}");
      assert.equal(mcp.env.INFINITE_HOOK_TOKEN, "${INFINITE_HOOK_TOKEN}");
      const settings = argv[argv.indexOf("--settings") + 1];
      assert.ok(settings.includes("/usr/local/bin/node /opt/infinite/packages/host/dist/hook-relay.js claude"));
      assert.ok(settings.includes("/usr/local/bin/node /opt/infinite/packages/host/dist/permission-hook.js check 1"));
      assert.deepEqual(env, { ...binding, CLAUDE_CODE_OAUTH_TOKEN: "placeholder", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
      assert.deepEqual(gateways, [{ env: "ANTHROPIC_BASE_URL", connector: connectors.claude }]);
      assert.deepEqual(addDirValues(argv), [SPRITE_SCRATCH]);
      assert.ok(argv[argv.indexOf(SPRITE_SCRATCH) + 1].startsWith("--"));
    } else {
      assert.equal(argv[0], "agy");
      assert.deepEqual(argv.slice(-4, -1), ["--output-format", "stream-json", "--print"]);
      assert.deepEqual(addDirValues(argv), []);
      assert.deepEqual(env, { ...binding, INFINITE_TEAM_ENTRY_TOOLS: "1", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" });
      assert.deepEqual(gateways, [{ env: "CLOUD_CODE_URL", connector: connectors.agyCloudCode },
        { env: "USER_INFO_OVERRIDE_URL", connector: connectors.agyUserInfo, suffix: "/oauth2/v2/userinfo" }]);
    }
    assert.throws(() => memberSpec(plan, account, {}), /connector/);
    assert.throws(() => spritePlan(config, run, member, team, context, { nested: [token] }), /private credentials/);
    const checkPlan = spritePlan(config, run, member, team, context, { checks: [{ command: "/fixture/bin/node", args: ["--test"] }] });
    assert.ok(checkPlan);
    const checked = memberSpec(checkPlan, account, connectors).context;
    assert.deepEqual((checked as { checks?: unknown }).checks, [{ command: "node", args: ["--test"] }]);
    assert.doesNotMatch(JSON.stringify(checked), /\/fixture\/bin/);
  });
}

test("Claude Sprite scouts pin their tools before admission and request REPL only in Code Mode", () => {
  const channel = new HeadlessPermissionChannel({
    key: Buffer.alloc(32), services: {}, sessions: { list: async () => [], meta: () => { throw new Error("No sessions"); } },
  });
  for (const claude of ["off", "scouts"] as const) {
    const plan = spritePlan({ ...config, codeMode: { claude } }, run, { cwd, scratchDirectory, prompt: "Read" },
      { ...team, role: "scout", entryTools: true }, context, {}, channel);
    assert.ok(plan);
    assert.equal(plan.headless?.record.channel, false);
    assert.match(plan.headless?.record.reason ?? "", /dontAsk/);
    assert.equal(plan.headless?.bootstrap, undefined);
    const { argv } = memberSpec(plan, account, connectors).spec;
    const enabled = claude === "scouts";
    assert.equal(plan.codeMode, enabled);
    assert.equal(argv.filter(arg => arg === "--print").length, 1);
    assert.equal(argv[argv.indexOf("--permission-mode") + 1], "dontAsk");
    assert.equal(argv[argv.indexOf("--tools") + 1], enabled ? "Read,Glob,Grep,REPL" : "Read,Glob,Grep");
    assert.equal(argv.includes("REPL"), enabled);
    assert.ok(argv.includes("mcp__infinite_team__report"));
    assert.ok(argv.includes("mcp__infinite_team__entry_post"));
    assert.deepEqual(addDirValues(argv), [SPRITE_SCRATCH]);
    assert.equal(argv[argv.indexOf(SPRITE_SCRATCH) + 1], "--mcp-config");
    assert.equal(argv[argv.indexOf("--setting-sources") + 1], "user");
    const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
    assert.equal(settings.env?.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE, enabled ? "1" : undefined);
    assert.match(JSON.stringify(settings.hooks), /hook-relay/);
    assert.doesNotMatch(JSON.stringify(settings.hooks), /permission-hook/);
    assert.equal(argv.at(-1)?.includes("Working rule for programs"), enabled);
  }
});

test("Antigravity Sprite scouts leave reads and team-report available in print mode", () => {
  const plan = spritePlan({ ...config, codeMode: { claude: "scouts" } }, run,
    { provider: "antigravity", cwd, scratchDirectory, prompt: reportCommand() }, { ...team, role: "scout" }, context, {});
  assert.ok(plan);
  assert.equal(plan.codeMode, false);
  const { argv } = memberSpec(plan, account, connectors).spec;
  assert.equal(argv[0], "agy");
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
  assert.equal(argv.at(-2), "--print");
  assert.ok(!Object.hasOwn(settings, "toolPermission"));
  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.ok(settings.permissions.deny.includes("write_file(*)"));
  assert.ok(!settings.permissions.deny.includes("command(*)"));
  assert.ok(!settings.permissions.deny.includes("read_file(*)"));
  assert.ok(!Object.hasOwn(settings.permissions, "allow"));
  assert.ok(!Object.hasOwn(settings.permissions, "ask"));
  assert.match(argv.at(-1)!, /team-report\.js/);
});

test("Sprite Claude launch and resume trust only the workspace and the guest scratch directory", () => {
  const { profile } = spriteProfile(config, "claude");
  const before = structuredClone(profile);
  for (const channel of [1, false] as const) for (const codeMode of [false, true])
    for (const hooks of [DEFAULT_HOOKS, { ...DEFAULT_HOOKS, claude: false }]) for (const mode of ["launch", "resume"] as const) {
      const argv = spriteArgv("claude", mode === "launch" ? profile : headlessResumeProfile(profile, "native-session"),
        mode === "launch" ? "Read" : "", team, hooks, channel, codeMode);
      const label = JSON.stringify({ channel, codeMode, hooks, mode });
      assert.deepEqual(addDirValues(argv), [SPRITE_SCRATCH], label);
      assert.ok(argv[argv.indexOf(SPRITE_SCRATCH) + 1].startsWith("--"), label);
      argv.forEach((arg, index) => {
        if (arg !== "--settings") return;
        const text = argv[index + 1];
        assert.ok(!("permissions" in JSON.parse(text)), label);
        assert.ok(!text.includes("additionalDirectories"), label);
      });
      assert.deepEqual(JSON.parse(argv[argv.indexOf("--settings") + 1]).attribution, { commit: "", pr: "", sessionUrl: false }, label);
      assert.ok(!JSON.stringify(argv).includes("/fixture/"), label);
      if (mode === "launch") assert.equal(argv.at(-1), "Read", label);
      else assert.equal(argv[argv.indexOf("--resume") + 1], "native-session", label);
      assert.deepEqual(profile, before, label);
    }
});

test("Sprite launches restrict check and setup arguments while preserving guest paths and relative references", () => {
  const previous = { cwd, scratchDirectory: "/fixture/prior" };
  const build = (prompt: string, args: string[]) => {
    const plan = spritePlan(config, { ...run, members: [previous] }, { cwd, scratchDirectory, prompt }, team, context,
      { checks: [{ command: "/srv/infinite-data/bin/node", args }] });
    assert.ok(plan);
    return memberSpec(plan, account, connectors);
  };
  const path = "/srv/infinite-data/shared/check.mjs";
  for (const argument of [path, "--config=" + path, "/tmp/../srv/check", "/usr-local/check", run.workspace + "-other/check"])
    assert.throws(() => build("Read", [argument]), /host path/);
  const member = { cwd, scratchDirectory, prompt: "Read '" + path + "'" };
  assert.equal(spritePlan({ ...config, stateDir: "/srv/infinite-data" }, run, member, team, context, {}), undefined);
  for (const text of ["Read\n" + path, "cc -I" + path, "--config=" + path])
    assert.equal(spritePlan({ ...config, stateDir: "/srv/infinite-data" }, run, { ...member, prompt: text }, team, context, {}), undefined);
  assert.throws(() => spritePlan(config, run, member, team, context, { configuredProject: { setup: { command: "node", args: [path] } } }), /host path/);
  const args = ["/usr/bin/env", "/bin/sh", "/opt/infinite/check", "/tmp/log", "src/check.mjs"];
  const result = build("See https://example.invalid/docs and use " + previous.scratchDirectory + "/check", args);
  assert.deepEqual(result.context, { cwd: SPRITE_WORK, scratchDirectory: SPRITE_SCRATCH, checks: [{ command: "node", args }] });
  assert.ok(result.spec.argv.at(-1)?.includes("use " + SPRITE_SCRATCH + "/check"));
});

test("headless requests scope permission reuse and evidence to the member Sprite", () => {
  function request(name: string) {
    const session = { id: "session", projectId, team, cwd, provider: "claude", runtime: {
      id: "runtime", location: "cloud", transport: "sprite", sprite: { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH },
    } } as Session;
    return headlessRequest(session, { toolName: "Read", toolInput: { file_path: "relative" } }, "id", { title: "Inspect", text: "Read" });
  }
  const first = request("first");
  assert.equal(first.requester.sessionRoot, SPRITE_WORK);
  assert.deepEqual(first.requester.scratchRoots, [SPRITE_SCRATCH]);
  assert.notEqual(first.reuseKey, request("other").reuseKey);
});

test("the launcher translates the owner's project context and preserves routes, redirects and links in the prompt and team context", async t => {
  const { f, hostConfig, slots, member, stored, launch } = await launcherFixture(t);
  const project = hostConfig.projects[0];
  hostConfig.teams = { workspaceDir: dirname(stored.run.workspace) };
  const command = join(hostConfig.stateDir, "bin", "node");
  project.team = { checks: [{ command, args: [join(project.path, "check.js")] }] };
  const objective = "Add POST /api/teams/:id and GET /api/run/:id. Run the check 2>/dev/null. See [doc](/docs/x.md).";
  stored.run.objective = objective;
  const task = { id: "routes", title: "Routes", instructions: "Document /api/teams/:id", paths: ["docs"], dependsOn: [],
    revision: stored.run.revision, status: "running" as const };
  stored.run.tasks.push(task);
  member.taskId = task.id;
  member.prompt = teamPrompt(stored.run, member.role, task);
  member.contextFeedback = `Work in ${member.cwd}. Read ${stored.run.workspace}/README.md.`;
  slots.projectContexts.setContext(projectId, `Use ${command} in ${project.path}. See /docs/x.md and /runner. Redirect 2>/dev/null.`, 1);
  hostConfig.runDir = "/run";
  await launch();
  assert.ok(member.sprite?.name);
  const launchFile = f.streams.find(({ command }) => command.argv.at(-1)?.endsWith("/launch.json"));
  const contextFile = f.streams.find(({ command }) => command.argv.at(-1) === ".git/infinite-team-context.json");
  assert.ok(launchFile && contextFile);
  const prompt = JSON.parse(launchFile.bytes.toString()).argv.at(-1);
  const received = JSON.parse(contextFile.bytes.toString());
  assert.ok(prompt.includes(objective));
  assert.ok(prompt.includes(`Use node in ${SPRITE_WORK}. See /docs/x.md and /runner. Redirect 2>/dev/null.`));
  assert.ok(prompt.includes(SPRITE_SCRATCH));
  assert.equal(received.objective, objective);
  assert.equal(received.tasks[0].instructions, task.instructions);
  assert.equal(received.feedback, `Work in ${SPRITE_WORK}. Read ${SPRITE_WORK}/README.md.`);
  assert.deepEqual(received.configuredProject.checks, [{ command: "node", args: [SPRITE_WORK + "/check.js"] }]);
  assert.ok(!JSON.stringify([prompt, received]).includes(dirname(stored.run.workspace)));
});

for (const source of ["project context", "team context", "member prompt"] as const)
  test(`a residual private path in the ${source} selects the host before saving Sprite placement`, async t => {
    const { f, hostConfig, member, stored, state, slots, launch } = await launcherFixture(t);
    git(member.cwd, "init", "-q");
    const root = dirname(stored.run.workspace);
    const other = join(root, "other");
    mkdirSync(other);
    const link = join(root, "link");
    symlinkSync(other, link);
    if (source === "project context") {
      hostConfig.projects.push({ id: "other", name: "Other", path: link });
      slots.projectContexts.setContext(projectId, `Inspect [file](${other}/README.md).`, 1);
    } else if (source === "team context") {
      hostConfig.teams = { workspaceDir: link };
      member.contextFeedback = `Inspect ${other}/run/members/a read-only.`;
    } else {
      hostConfig.projects[0].team = { checks: [{ command: "node", args: ["/srv/check.js"] }] };
      member.prompt = `Inspect ${hostConfig.socketDir}.`;
    }
    state.ready = false;
    await launch();
    assert.equal(member.status, "running");
    assert.equal(member.sprite, undefined);
    assert.ok(state.saves.length && state.saves.every(saved => !saved.sprite));
    assert.deepEqual(state.hosts, ["claude"]);
    assert.match(state.events.join(" "), /host.*private host path/);
    assert.ok(!state.events.join(" ").includes(root));
    assert.equal(f.calls.some(call => call.url.endsWith("/fork")), false);
    const hostContext = JSON.parse(readFileSync(join(member.cwd, ".git", "infinite-team-context.json"), "utf8"));
    assert.equal(hostContext.scratchDirectory, member.scratchDirectory);
    assert.equal(hostContext.feedback, member.contextFeedback ?? null);
  });

test("the launcher rechecks owner context after a golden hold and refuses credentials before saving placement", async t => {
  const { slots, state, member, launch } = await launcherFixture(t);
  git(member.cwd, "init", "-q");
  slots.projectContexts.setContext(projectId, token, 1);
  await assert.rejects(launch(), /private credentials/);
  assert.equal(member.sprite, undefined);
  assert.equal(member.scratchDirectory, undefined);
  assert.equal(state.sessions.length, 0);
  state.ready = false;
  slots.projectContexts.setContext(projectId, "See [doc](/docs/x.md).", 2);
  await launch();
  assert.equal(state.saves.at(-1)?.sprite?.cwd, SPRITE_WORK);
  slots.projectContexts.setContext(projectId, `Inspect ${homedir()}/private.`, 3);
  await launch();
  assert.equal(member.sprite, undefined);
  assert.deepEqual(state.hosts, ["claude"]);
  assert.match(state.events.join(" "), /private host path/);
});

test("a Claude usage limit stops and collects the Sprite before its Codex replacement starts on the host", async t => {
  const { f, run, member, guest, sprites } = setup(t);
  run.status = "implementing";
  run.provider = "claude";
  run.lineup = structuredClone(limitLineup);
  const [claude, codex] = run.lineup.implementers;
  claude.limitFallback = codex.id;
  member.provider = "claude";
  member.role = "implementer";
  member.taskId = "update";
  member.modelProfile = claude;
  run.tasks.push({ id: member.taskId, title: "Update", instructions: "Update the tracked file.", paths: ["tracked"],
    dependsOn: [], memberId: member.memberId, revision: run.revision, status: "running" });
  f.config.agents = { claude: { command: "claude", args: [] }, codex: { command: "codex", args: [] } };
  f.config.sprites = (await fixture(t)).config;
  f.config.sprites.connectors = connectors;
  f.config.sprites.members = { projects: [run.projectId], roles: ["implementer"] };
  writeFileSync(join(guest, "tracked"), "from Claude");
  f.journal.append("signal", { kind: "provider-limit", limit: "usage", confidence: "corroborated", provider: "claude",
    source: "hook", message: "Usage exhausted" });
  f.writeTeam();
  const options: TeamServiceOptions = { sprites: { ...sprites, config: f.config.sprites } as unknown as SpritesService };
  const service = f.openTeam(options);
  try {
    service.start();
    const saved = await waitFor(async () => f.readRecord<Stored>("team", run.id).run,
      current => current.members[1]?.status === "running" || current.status === "blocked", 15_000);
    const [prior, next] = saved.members;
    assert.equal(next?.status, "running", saved.reason);
    assert.equal(prior.status, "stopped");
    assert.ok(prior.sprite?.collected);
    assert.equal(next.provider, "codex");
    assert.equal(next.sprite, undefined);
    assert.equal(next.cwd, prior.cwd);
    assert.equal(readFileSync(join(next.cwd, "tracked"), "utf8"), "from Claude");
    assert.deepEqual(f.launches.map(request => request.provider), ["codex"]);
    assert.ok(saved.events.some(event => /host.*codex/.test(event.text)));
  } finally { await service.close(); }
});

for (const scenario of ["no service", "no connector", "refresher offline", "same provider"] as const)
  test(`Sprite replacement placement with ${scenario}`, async t => {
    const { f, member, services, state, stored, launch } = await launcherFixture(t);
    git(member.cwd, "init", "-q");
    stored.run.members.unshift({ ...member, memberId: "prior", sessionId: "previous", status: "stopped", provider: "claude",
      sprite: { name: "previous", cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } });
    if (scenario === "no service") delete services.sprites;
    if (scenario === "no connector") delete f.config.connectors.claude;
    if (scenario === "refresher offline") member.provider = "antigravity";
    f.config.members = { projects: ["other"], roles: ["scout"] };
    state.ready = false;
    await launch();
    if (scenario === "same provider") {
      assert.equal(member.status, "queued");
      assert.equal(member.sprite?.cwd, SPRITE_WORK);
      assert.match(stored.run.reason ?? "", /golden/);
      assert.equal(state.sessions.length, 0);
      delete services.sprites;
      await launch();
      assert.equal(state.saves.at(-1)?.sprite, undefined);
    } else assert.ok(state.saves.every(saved => !saved.sprite));
    assert.equal(member.status, "running");
    assert.equal(member.sprite, undefined);
    assert.deepEqual(state.hosts, [member.provider ?? stored.run.provider]);
    assert.match(state.events.join(" "), /replacement.*host/);
  });

test("golden and count holds keep the same queued placement before a reservation", async t => {
  const { f, state, member, stored, launch } = await launcherFixture(t);
  state.ready = false;
  await launch();
  assert.equal(member.status, "queued");
  assert.match(stored.run.reason ?? "", /golden/);
  assert.deepEqual(state.saves[0].sprite, { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH });
  state.ready = true;
  f.config.members = undefined;
  f.config.maxSprites = 1;
  await launch();
  assert.equal(member.status, "queued");
  assert.equal(f.host.gate.status().hold?.cause, "count");
  assert.equal(stored.run.reason, f.host.gate.status().hold?.detail);
  assert.equal(state.sessions.length, 0);
  assert.equal(member.sprite?.name, undefined);
  f.config.maxSprites = 2;
  await launch();
  assert.equal(stored.run.reason, undefined);
  assert.equal(state.sessions.length, 1);
  const launchFile = f.streams.find(({ command }) => command.argv.at(-1)?.endsWith("/launch.json"));
  assert.ok(launchFile);
  const tmp = JSON.parse(launchFile.bytes.toString()).scratch;
  assert.equal(tmp, account.home + "/tmp");
  for (const path of [tmp, SPRITE_SCRATCH])
    assert.ok(f.commands.some(command => command.user === "agent" && command.argv[0] === "install" && command.argv.includes(path)));
});

test("a failed operation raises the launch failure and cannot start a local session", async t => {
  const { f, state, member, launch } = await launcherFixture(t);
  f.state.refuseService = true;
  await assert.rejects(launch(), /Sprite|runner/i);
  assert.ok(member.sprite?.name);
  assert.equal(state.sessions.length, 0);
  await assert.rejects(launch(), /Sprite|runner/i);
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
});

test("reservation is saved before the fork and reopening the launch store reuses the runner", async t => {
  const { f, state, member, sprites, options, slots, launch } = await launcherFixture(t);
  let beforeFork: string | undefined;
  f.state.beforeFork = async name => {
    assert.equal(state.saves.at(-1)?.sprite?.name, name);
    assert.equal(state.sessions.length, 0);
    beforeFork = name;
  };
  state.failCreate = true;
  await assert.rejects(launch(), /API restart/);
  assert.ok(beforeFork);
  assert.equal(member.status, "queued");
  const hostScratch = member.scratchDirectory;
  assert.ok(hostScratch && hostScratch !== SPRITE_SCRATCH);
  member.scratchDirectory = SPRITE_SCRATCH;
  const header = { name: beforeFork, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH, dir: runnerDirectory(team.memberId) };
  state.failCreate = false;
  slots.projectContexts.setContext(projectId, "New instructions", 1);
  sprites.plans = new MemberPlans(f.dir, f.key);
  sprites.operations = new SpriteLaunches(f.reopen(), new SpriteLaunchStore(f.dir, f.key), options);
  state.ready = false;
  await slots.withSpriteSlot("other", async () => {
    await launch();
    assert.equal(member.scratchDirectory, hostScratch);
    assert.equal(member.status, "queued");
    assert.equal(state.sessions.length, 0);
  });
  await launch();
  assert.equal(member.status, "running");
  assert.deepEqual(state.sessions[0].sprite, header);
  assert.equal(state.sessions[0].spritePlan?.context.text, context.text);
  const bootstrap = SpritesService.prototype.workerBootstrap.bind(sprites as unknown as SpritesService);
  await assert.rejects(bootstrap(header, { ...team, runId: "other" }), /assignment mismatch/);
  await assert.rejects(bootstrap({ ...header, dir: "other" }, team), /assignment mismatch/);
  assert.equal(f.calls.some(call => call.url.includes("attenuate")), false);
  const scoped = await bootstrap(header, team);
  assert.equal(scoped.name, beforeFork);
  assert.equal(scoped.token, f.state.workerToken);
  assert.equal(scoped.epoch, 1);
  assert.equal(JSON.stringify(scoped).includes(token), false);
  assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
});

test("concurrent members return immediately and share a pending golden", async t => {
  const { f, member, stored, sprites } = await launcherFixture(t);
  const golden = f.host.ledger.records().find(record => record.golden);
  assert.ok(golden?.golden);
  const ready = { status: "ready" as const, key: "key", name: golden.name, ...golden.golden };
  let release!: (image: typeof ready) => void, starts = 0;
  const build = new Promise<typeof ready>(resolve => { release = resolve; });
  const images = new MemberImages(() => { starts++; return build; });
  const service = sprites as unknown as SpritesService;
  const other = { ...member, memberId: "second" };
  const check = (path: string) => assert.equal(path, member.cwd);
  assert.equal(images.image(service, stored.run, member, check), undefined);
  assert.equal(images.image(service, stored.run, other, check), undefined);
  assert.equal(starts, 1);
  release(ready);
  await build;
  assert.deepEqual(images.image(service, stored.run, other, check), ready);
  assert.equal(starts, 1);
});

test("model names can include a provider namespace without accepting host settings", () => {
  const modelProfile = { id: "model", label: "Model", provider: "claude", model: "family/model", effort: "high" } as const;
  const member = { cwd, prompt: "Read", modelProfile };
  const plan = spritePlan(config, run, member, team, context, {});
  assert.ok(plan);
  const { argv } = memberSpec(plan, account, connectors).spec;
  assert.equal(argv[argv.indexOf("--model") + 1], modelProfile.model);
  assert.throws(() => spritePlan({ ...config, agents: { claude: { command: "claude", args: ["--settings", "/fixture/options"] } } },
    run, member, team, context, {}), /unsupported Sprite argument/);
});

test("one available host slot cannot admit two Sprite forks and a held launch releases it", async t => {
  const { dir, key } = await fixture(t);
  const manager = new Manager({ ...config, stateDir: dir, runDir: dir, maxSessions: 1 }, key);
  let entered!: () => void, release!: () => void;
  const first = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  const blocked = manager.withSpriteSlot("first", async () => {
    entered();
    await pending;
    throw new Error("held");
  });
  await first;
  try {
    await assert.rejects(manager.withSpriteSlot("second", async () => assert.fail("extra fork")), /configured session limit/);
  } finally { release(); }
  await assert.rejects(blocked, /held/);
  assert.equal(await manager.withSpriteSlot("second", async () => "started"), "started");
});

test("configured host check and setup commands reach the Sprite as program names", () => {
  const runtime = "/fixture/runtime/bin/node", setup = "/fixture/runtime/bin/npm";
  const configured = { ...config, projects: [{ id: projectId, path: config.projects[0].path,
    team: { checks: [{ command: runtime, args: ["--test", "scripts/*.test.mjs"] }], setup: { command: setup, args: ["ci"] } } }] } as unknown as typeof config;
  const prompt = `Configured checks: ${runtime} --test scripts/*.test.mjs. Setup: ${setup} ci.`;
  const plan = spritePlan(configured, run, { cwd, scratchDirectory, prompt, provider: "claude" }, team, context,
    { configuredProject: configured.projects[0].team });
  assert.ok(plan);
  assert.deepEqual(plan.setup, { command: "npm", args: ["ci"] });
  assert.match(plan.prompt, /Configured checks: node --test scripts\/\*\.test\.mjs\. Setup: npm ci\./);
  const prepared = memberSpec(plan, account, connectors);
  assert.doesNotMatch(JSON.stringify(prepared), /\/fixture\/runtime/);
});

test("Sprite setup overrides only its project, stays out of host setup and member context, and has guest input checks", () => {
  const raw = {
    tokenPath: "/fixture/token", connectors,
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
    members: { projects: [projectId], setupInputs: ["deps/lock"], setup: {
      [projectId]: { command: "sh", args: ["-ec", "npm ci --ignore-scripts && npm rebuild node-pty --nodedir=/usr/local"] },
      other: { command: "make" },
    } },
  };
  const sprites = spritesConfigSchema.parse(raw);
  assert.deepEqual(sprites.members?.setup?.other.args, []);
  for (const path of ["/fixture/lock", "../lock", ".git/config", "deps/*"])
    assert.ok(!spritesConfigSchema.safeParse({ ...raw, members: { ...raw.members, setupInputs: [path] } }).success);
  const fallback = { command: "make", args: ["host"] };
  const configuredProject = { setup: fallback };
  const plan = () => spritePlan({ ...config, sprites }, run, { cwd, prompt: "Work" }, team, context, { configuredProject });
  const selected = plan();
  assert.ok(selected);
  assert.deepEqual(selected.setup, raw.members.setup[projectId]);
  assert.deepEqual(configuredProject.setup, fallback);
  assert.doesNotMatch(JSON.stringify(memberSpec(selected, account, connectors)), /ignore-scripts|node-pty/);
  for (const arg of [token, "--config=/fixture/private"]) {
    sprites.members!.setup![projectId] = { command: "make", args: [arg] };
    assert.throws(plan, /private credentials|host path/);
  }
  delete sprites.members!.setup![projectId];
  assert.deepEqual(plan()?.setup, fallback);
});

const forkCalls = (calls: { url: string }[]) => calls.filter(call => call.url.endsWith("/fork")).length;

type LaunchFixture = Awaited<ReturnType<typeof launcherFixture>>;

function gateForks(f: { state: { beforeFork: (name: string) => Promise<void> } }) {
  const targets: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  f.state.beforeFork = async name => {
    targets.push(name);
    await gate;
  };
  return { targets, open };
}

async function forkTogether({ f, state, stored, launcher }: LaunchFixture, members: TeamMember[]) {
  const forks = gateForks(f);
  const saved: (string | undefined)[][] = [];
  const gated = f.state.beforeFork;
  f.state.beforeFork = async name => {
    saved.push(state.records.at(-1)!.members.map(member => member.sprite?.name));
    await gated(name);
  };
  let settled = false;
  const markSettled = () => { settled = true; };
  const together = launcher.launchTogether(stored, members);
  void together.then(markSettled, markSettled);
  try {
    await waitFor(async () => forks.targets.length, count => count === members.length || settled ||
      members.some(member => member.sprite?.name && f.host.ledger.get(member.sprite.name)?.state === "retiring"));
    assert.equal(settled, false);
    assert.equal(forks.targets.length, members.length);
    assert.ok(members.every(member => member.status === "queued"));
    assert.equal(new Set(forks.targets).size, members.length);
    saved.forEach((names, index) => assert.ok(names.includes(forks.targets[index]), "the reservation is saved before its fork"));
  } finally {
    forks.open();
    await together;
  }
  assert.deepEqual(members.map(member => member.status), members.map(() => "running"));
  assert.ok(members.every(member => member.sprite?.name));
  assert.equal(new Set(members.map(member => member.sprite?.name)).size, members.length);
  assert.equal(forkCalls(f.calls), members.length);
}

const plannedTask = (stored: Stored, id: string, agentProfileId?: string): TeamTask => ({ id, title: "Task " + id, instructions: "Change module " + id,
  paths: ["src/" + id], status: "pending", dependsOn: [], revision: stored.run.revision, ...(agentProfileId ? { agentProfileId } : {}) });

function switchLineup(primary: "claude" | "codex", fallback: "claude" | "codex"): TeamLineup {
  const model = { claude: "claude-haiku-5-5", codex: "gpt-6-astra" };
  const lineup = structuredClone(limitLineup);
  lineup.implementers = [{ id: "primary", label: "Primary implementer", provider: primary, model: model[primary], effort: "medium", tier: "light", limitFallback: "fallback" }];
  lineup.fallbacks = [{ id: "fallback", label: "Fallback implementer", provider: fallback, model: model[fallback], effort: "medium", tier: "light" }];
  return lineup;
}

function providerLimit(provider: Provider): ProviderLimit {
  const now = Date.now();
  return { provider, detectedAt: new Date(now).toISOString(), expiresAt: new Date(now + 600_000).toISOString(), sessionId: "limited-" + provider, confidence: "corroborated" };
}

function assertPreparedTogether({ state, members, stored }: LaunchFixture) {
  assert.equal(state.operations, 1);
  assert.deepEqual(members.map(member => [member.role, member.status]), stored.run.tasks.map(() => ["implementer", "queued"]));
  assert.equal(new Set(members.map(member => member.cwd)).size, members.length);
  assert.deepEqual(stored.run.tasks.map(task => task.status), stored.run.tasks.map(() => "running"));
  assert.deepEqual(stored.run.tasks.map(task => task.memberId), members.map(member => member.memberId));
}

test("a starting implementer holds the only worker slot", async t => {
  const { f, members, stored, launcher } = await launcherFixture(t, undefined, { members: 2, parallelism: 1, maxSessions: 2 });
  const forks = gateForks(f);
  const together = launcher.launchTogether(stored, members);
  try {
    await waitFor(async () => [members[1].pendingCapacity, forks.targets.length], ([pending, count]) => pending === true && count === 1);
    assert.equal(forks.targets.length, 1);
  } finally { forks.open(); }
  await together;
  assert.equal(members[0].status, "running");
  assert.equal(members[1].status, "queued");
  assert.equal(members[1].pendingCapacity, true);
  assert.equal(forkCalls(f.calls), 1);
});

test("a member refused after the worker check leaves the slot to its sibling", async t => {
  const { f, members, stored, launcher } = await launcherFixture(t, undefined,
    { members: 2, parallelism: 1, maxSessions: 2, fuseRefuses: member => member.memberId === "member" });
  await launcher.launchTogether(stored, members);
  assert.equal(members[0].status, "queued");
  assert.ok(!members[0].pendingCapacity);
  assert.equal(members[0].sprite?.name, undefined);
  assert.equal(members[1].status, "running");
  assert.ok(members[1].sprite?.name);
  assert.equal(forkCalls(f.calls), 1);
});

test("two planned Sprite implementer tasks are prepared in one operation and both fork before either launch finishes", async t => {
  const fixture = await launcherFixture(t, undefined, { members: 0, parallelism: 2, maxSessions: 2, prepare: true });
  const { state, members, stored, launcher } = fixture;
  stored.run.tasks.push(plannedTask(stored, "a"), plannedTask(stored, "b"));
  launcher.prepareImplementers(stored, stored.run.tasks, 2);
  await state.operation;
  assertPreparedTogether(fixture);
  await forkTogether(fixture, [...members]);
});

test("a rejected Sprite fork reports its error after the sibling starts", async t => {
  const fixture = await launcherFixture(t, undefined, { members: 2, parallelism: 2, maxSessions: 2 });
  fixture.f.state.forkErrors.push(422);
  await assert.rejects(forkTogether(fixture, fixture.members), /Sprites API fork returned HTTP 422/);
  assert.deepEqual(fixture.members.map(member => member.status).sort(), ["queued", "running"]);
  assert.equal(forkCalls(fixture.f.calls), 2);
});

test("a Codex limit with a Claude fallback prepares both planned tasks as Sprite members in one operation", async t => {
  const fixture = await launcherFixture(t, undefined, { members: 0, parallelism: 2, maxSessions: 2, prepare: true });
  const { state, members, stored, launcher } = fixture;
  stored.run.lineup = switchLineup("codex", "claude");
  stored.run.tasks.push(plannedTask(stored, "a", "primary"), plannedTask(stored, "b", "primary"));
  state.limits = [providerLimit("codex")];
  launcher.prepareImplementers(stored, stored.run.tasks, 2);
  await state.operation;
  assertPreparedTogether(fixture);
  assert.deepEqual(members.map(member => member.provider), ["claude", "claude"]);
  assert.ok(members.every(member => launcher.launchesOnSprite(stored, member)));
  await forkTogether(fixture, [...members]);
});

test("a Claude limit with a Codex fallback prepares one host implementer per operation", async t => {
  const { state, members, stored, launcher } = await launcherFixture(t, undefined, { members: 0, parallelism: 2, maxSessions: 2, prepare: true });
  stored.run.lineup = switchLineup("claude", "codex");
  stored.run.tasks.push(plannedTask(stored, "a", "primary"), plannedTask(stored, "b", "primary"));
  state.limits = [providerLimit("claude")];
  launcher.prepareImplementers(stored, stored.run.tasks, 2);
  await state.operation;
  assert.equal(state.operations, 1);
  assert.deepEqual(members.map(member => [member.taskId, member.provider]), [["a", "codex"]]);
  assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "pending"]);
  assert.equal(launcher.launchesOnSprite(stored, members[0]), false);
});

for (const [primary, fallback] of [["codex", "claude"], ["claude", "codex"]] as const)
  test(`a ${primary} limit at launch with a ${fallback} fallback starts the member where launchesOnSprite predicted`, async t => {
    const { f, state, members, stored, launcher } = await launcherFixture(t, undefined, { members: 0, prepare: true });
    stored.run.lineup = switchLineup(primary, fallback);
    stored.run.tasks.push(plannedTask(stored, "a", "primary"));
    launcher.prepareImplementers(stored, stored.run.tasks, 1);
    await state.operation;
    const [member] = members;
    assert.equal(member.provider, primary);
    state.limits = [providerLimit(primary)];
    const predicted = launcher.launchesOnSprite(stored, member);
    await launcher.launch(stored, member);
    assert.equal(member.status, "running");
    assert.equal(member.provider, fallback);
    assert.equal(Boolean(member.sprite?.name), predicted);
    assert.equal(predicted, fallback === "claude");
    assert.equal(forkCalls(f.calls), predicted ? 1 : 0);
  });
