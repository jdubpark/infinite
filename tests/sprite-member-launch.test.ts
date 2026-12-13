import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Manager } from "../packages/host/src/manager.js";
import { headlessRequest } from "../packages/host/src/permission-headless.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLaunches, type LaunchOptions } from "../packages/host/src/sprites/launch-operation.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpritesService } from "../packages/host/src/sprites/service.js";
import { MemberImages, MemberPlans } from "../packages/host/src/sprites/member-source.js";
import { memberSpec, referencesHostWorkspaces, spritePlacement, spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_MEMBER_ROLES, SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { TeamLauncher, type LauncherHost } from "../packages/host/src/team-launcher.js";
import { entryCommand, reportCommand } from "../packages/host/src/team-prompt-sections.js";
import type { TeamAssignment, TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Session, TeamLaunchScope } from "../packages/host/src/types.js";
import { account, base, fixture, token } from "./sprite-launch-fake.js";

const connectors = { claude: "claude-test", agyCloudCode: "cloud-test", agyUserInfo: "info-test" };
const projectId = "repo";
const workspace = "/fixture/checkout";
const cwd = workspace + "/member";
const scratchDirectory = "/fixture/scratch";
const team = { runId: "run", memberId: "member", role: "implementer", revision: 1 } as const satisfies TeamAssignment;
const run = { provider: "claude", projectId, workspace } as const;
const context = { text: "Shared instructions for " + cwd, version: 2, sources: [], linksVersion: 1, root: workspace };
const config = {
  agents: { claude: { command: "/fixture/bin/claude", args: ["--print"] }, antigravity: { command: "/fixture/bin/agy", args: [] } },
  projects: [{ id: projectId, path: workspace }], maxSessions: 5,
  attention: { hooks: { claude: true, codex: false } },
} as unknown as Config;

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

async function launcherFixture(t: TestContext) {
  const f = await fixture(t);
  const name = await f.build();
  f.state.hasBase = true;
  const options: LaunchOptions = {};
  f.config.members = { projects: [projectId], roles: ["implementer"] };
  f.config.connectors = connectors;
  const state = { ready: true, failCreate: false, background: context, saves: [] as TeamMember[], sessions: [] as TeamLaunchScope[] };
  const sprites = {
    ...f.host, config: f.config, plans: new MemberPlans(f.dir, f.key), operations: new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), options),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
    images: { image: () => state.ready ? { status: "ready", name, user: account } : undefined },
  };
  const member = { ...team, title: "Implement", prompt: "Implement the change", sessionId: "session", cwd, baseCommit: base, status: "queued" } as TeamMember;
  const hostWorkspace = join(f.dir, "run", "checkout");
  mkdirSync(hostWorkspace, { recursive: true });
  const stored = { root: workspace, run: {
    ...run, workspace: hostWorkspace, id: team.runId, title: "Build", objective: "Implement", baseCommit: base, revision: 1, status: "implementing",
    members: [member], tasks: [], parallelism: 1, checks: [], decisions: [], events: [],
  } } as unknown as Stored;
  const noop = () => undefined;
  const launcher = new TeamLauncher({
    options: { sprites }, records: new Map([[team.runId, stored]]), config: { ...config, sprites: f.config },
    assertRunPath: noop, assertBudget: noop, publicationGate: noop, prefixFor: noop, hasLaunch: () => false,
    limits: { active: () => [], limited: () => new Set() }, currentDate: () => new Date(),
    searchRuntime: { refuseChallengerLaunch: () => false }, permissionRecoveryHistory: () => [],
    startInProject: (_id: string, start: () => Promise<unknown>) => start(), replays: { trusted: noop },
    publishHeadsEnabled: () => false, enrich: noop, emitWith: noop, event: noop,
    save: () => state.saves.push(structuredClone(member)),
    manager: {
      withSpriteSlot: (_id: string, start: () => Promise<unknown>) => start(),
      list: async () => [], hostLoad: { held: noop }, projectContexts: { snapshot: () => state.background },
      async createTeamSession(...args: unknown[]) {
        assert.equal(args[2], cwd);
        const header = args[6] as TeamLaunchScope;
        assert.ok(header.sprite);
        assert.equal(sprites.operations.store.get({ kind: "team-member", runId: team.runId, memberId: team.memberId })?.phase, "started");
        if (state.failCreate) throw new Error("API restart");
        state.sessions.push(header);
        return { status: "running" };
      },
    },
  } as unknown as LauncherHost);
  return { f, state, member, stored, sprites, options, hostWorkspace, launch: () => launcher.launch(stored, member) };
}

test("a Sprite member's scratch directory is a host path under the run, mapped to the guest scratch", async t => {
  const { member, hostWorkspace, launch } = await launcherFixture(t);
  await launch();
  assert.ok(member.sprite?.name);
  assert.equal(dirname(member.scratchDirectory!), join(dirname(realpathSync(hostWorkspace)), "scratch"));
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
  const { f, state, member, sprites, options, launch } = await launcherFixture(t);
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
  const header = { name: beforeFork, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH, dir: runnerDirectory(team.memberId) };
  state.failCreate = false;
  state.background = { ...context, text: "New instructions", version: 3 };
  sprites.plans = new MemberPlans(f.dir, f.key);
  sprites.operations = new SpriteLaunches(f.reopen(), new SpriteLaunchStore(f.dir, f.key), options);
  state.ready = false;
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
