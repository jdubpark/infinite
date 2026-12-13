import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { Manager } from "../packages/host/src/manager.js";
import { headlessRequest } from "../packages/host/src/permission-headless.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpritesService } from "../packages/host/src/sprites/service.js";
import { MemberImages, MemberPlans } from "../packages/host/src/sprites/member-source.js";
import { memberSpec, referencesHostWorkspaces, spritePlacement, spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { entryCommand, reportCommand } from "../packages/host/src/team-prompt-sections.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { Session } from "../packages/host/src/types.js";
import { account, fixture, token } from "./sprite-launch-fake.js";
import { config, connectors, context, cwd, launcherFixture, projectId, run, scratchDirectory, team } from "./fixtures/sprite-launcher.js";

test("Sprite placement requires opt-in, a matching role, project, provider and ready connectors", () => {
  const raw = {
    tokenPath: "/fixture/token", connectors, members: { projects: [projectId] },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
  };
  const settings = spritesConfigSchema.parse(raw);
  assert.deepEqual(settings.members?.roles, SPRITE_MEMBER_ROLES);
  assert.ok(!spritesConfigSchema.safeParse({ ...raw, members: { ...raw.members, roles: ["delivery"] } }).success);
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

for (const provider of ["claude", "antigravity"] as const) {
  test(provider + " launches with guest paths, assignment, shared prompt and only its own gateways", () => {
    const prompt = ["Read", cwd, scratchDirectory, reportCommand(), entryCommand()].join(" ");
    const member = { cwd, scratchDirectory, prompt, provider };
    const plan = spritePlan(config, run, member, { ...team, entryTools: true }, context, {
      admit: input => input.provider === "claude" ? { record: { channel: true }, bootstrap: { socket: "/fixture/socket" } } : undefined,
    });
    const prepared = memberSpec(plan, account, connectors, { cwd, scratchDirectory, nested: [cwd + "/file"] });
    const { env, argv, hookToken, gateways } = prepared.spec;
    assert.equal(prepared.spec.scratch, account.home + "/tmp");
    const visible = JSON.stringify({ env, argv, context: prepared.context });
    assert.ok(!visible.includes("/fixture/"));
    assert.ok(!visible.includes(hookToken));
    assert.ok(!visible.includes(token));
    assert.match(hookToken, /^[a-zA-Z0-9_-]{32,}$/);
    assert.notEqual(hookToken, memberSpec(plan, account, connectors, {}).spec.hookToken);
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
    } else {
      assert.equal(argv[0], "agy");
      assert.deepEqual(argv.slice(-4, -1), ["--output-format", "stream-json", "--print"]);
      assert.deepEqual(env, { ...binding, INFINITE_TEAM_ENTRY_TOOLS: "1", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" });
      assert.deepEqual(gateways, [{ env: "CLOUD_CODE_URL", connector: connectors.agyCloudCode },
        { env: "USER_INFO_OVERRIDE_URL", connector: connectors.agyUserInfo, suffix: "/oauth2/v2/userinfo" }]);
    }
    assert.throws(() => memberSpec(plan, account, {}, {}), /connector/);
    assert.throws(() => memberSpec(plan, account, connectors, { nested: [token] }), /private credentials/);
    const checked = memberSpec(plan, account, connectors, { checks: [{ command: "/fixture/bin/node", args: ["--test"] }] }).context;
    assert.deepEqual((checked as { checks?: unknown }).checks, [{ command: "node", args: ["--test"] }]);
    assert.doesNotMatch(JSON.stringify(checked), /\/fixture\/bin/);
  });
}

test("Sprite launches refuse host paths in arguments and prompts but preserve guest paths and relative references", () => {
  const previous = { cwd, scratchDirectory: "/fixture/prior" };
  const build = (prompt: string, args: string[]) => memberSpec(
    spritePlan(config, { ...run, members: [previous] }, { cwd, scratchDirectory, prompt }, team, context),
    account, connectors, { checks: [{ command: "/srv/infinite-data/bin/node", args }] },
  );
  const path = "/srv/infinite-data/shared/check.mjs";
  for (const argument of [path, "--config=" + path, "/tmp/../srv/check", "/usr-local/check", run.workspace + "-other/check"])
    assert.throws(() => build("Read", [argument]), /host path/);
  assert.throws(() => build("Read '" + path + "'", []), /host path/);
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

test("a Sprite member's scratch directory is a host path under the run, mapped to the guest scratch", async t => {
  const { member, stored, launch } = await launcherFixture(t);
  await launch();
  assert.ok(member.sprite?.name);
  assert.equal(dirname(member.scratchDirectory!), join(dirname(realpathSync(stored.run.workspace)), "scratch"));
  assert.notEqual(member.scratchDirectory, SPRITE_SCRATCH);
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
  state.background = { ...context, text: "New instructions", version: 3 };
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
  assert.equal(images.image(service, stored.run, member), undefined);
  assert.equal(images.image(service, stored.run, other), undefined);
  assert.equal(starts, 1);
  release(ready);
  await build;
  assert.deepEqual(images.image(service, stored.run, other), ready);
  assert.equal(starts, 1);
});

test("model names can include a provider namespace without accepting host settings", () => {
  const modelProfile = { id: "model", label: "Model", provider: "claude", model: "family/model", effort: "high" } as const;
  const member = { cwd, prompt: "Read", modelProfile };
  const plan = spritePlan(config, run, member, team, context);
  const { argv } = memberSpec(plan, account, connectors, {}).spec;
  assert.equal(argv[argv.indexOf("--model") + 1], modelProfile.model);
  assert.throws(() => spritePlan({ ...config, agents: { claude: { command: "claude", args: ["--settings", "/fixture/options"] } } },
    run, member, team, context), /unsupported Sprite argument/);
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

test("A member whose assignment names other members' host workspaces stays on the host", () => {
  const root = "/fixture/teams";
  const own = root + "/run/members/b";
  const scratchDirectory = root + "/run/scratch/b";
  assert.equal(referencesHostWorkspaces(root, { cwd: own, scratchDirectory, prompt: `Work in ${own}; scratch ${scratchDirectory}` }), false);
  assert.equal(referencesHostWorkspaces(root, { cwd: own, prompt: "Plan the work.", contextFeedback: `Inspect ${root}/run/members/a read-only.` }), true);
  assert.equal(referencesHostWorkspaces(root, { cwd: own, prompt: `The original integration workspace is preserved at ${root}/run/integration.` }), true);
  assert.equal(referencesHostWorkspaces(undefined, { cwd: own, prompt: `Inspect ${root}/run/members/a.` }), false);
});

test("configured host check and setup commands reach the Sprite as program names", () => {
  const runtime = "/fixture/runtime/bin/node", setup = "/fixture/runtime/bin/npm";
  const configured = { ...config, projects: [{ id: projectId, path: config.projects[0].path,
    team: { checks: [{ command: runtime, args: ["--test", "scripts/*.test.mjs"] }], setup: { command: setup, args: ["ci"] } } }] } as unknown as typeof config;
  const prompt = `Configured checks: ${runtime} --test scripts/*.test.mjs. Setup: ${setup} ci.`;
  const plan = spritePlan(configured, run, { cwd, scratchDirectory, prompt, provider: "claude" }, team, context);
  assert.match(plan.prompt, /Configured checks: node --test scripts\/\*\.test\.mjs\. Setup: npm ci\./);
  const prepared = memberSpec(plan, account, connectors, { checks: [{ command: runtime, args: ["--test"] }] });
  assert.doesNotMatch(JSON.stringify(prepared), /\/fixture\/runtime/);
});
