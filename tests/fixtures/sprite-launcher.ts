import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Manager } from "../../packages/host/src/manager.js";
import { SpriteLaunches, type LaunchOptions } from "../../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { MemberPlans } from "../../packages/host/src/sprites/member-source.js";
import { TeamLauncher, type LauncherHost } from "../../packages/host/src/team-launcher.js";
import type { TeamAssignment, TeamMember } from "../../packages/host/src/team-types.js";
import type { Stored } from "../../packages/host/src/teams.js";
import type { Config, TeamLaunchScope } from "../../packages/host/src/types.js";
import { account, base, fixture } from "../sprite-launch-fake.js";

export const connectors = { claude: "claude-test", agyCloudCode: "cloud-test", agyUserInfo: "info-test" };
export const projectId = "repo";
const workspace = "/fixture/checkout";
export const cwd = workspace + "/member";
export const scratchDirectory = "/fixture/scratch";
export const team = { runId: "run", memberId: "member", role: "implementer", revision: 1 } as const satisfies TeamAssignment;
export const run = { provider: "claude", projectId, workspace } as const;
export const context = { text: "Shared instructions for " + cwd, version: 2, sources: [], linksVersion: 1, root: workspace };
export const config = {
  agents: { claude: { command: "/fixture/bin/claude", args: ["--print"] }, antigravity: { command: "/fixture/bin/agy", args: [] } },
  projects: [{ id: projectId, path: workspace }], maxSessions: 5,
  attention: { hooks: { claude: true, codex: false } },
} as unknown as Config;

export async function launcherFixture(t: TestContext) {
  const f = await fixture(t);
  const root = realpathSync(f.dir);
  const workspace = join(root, "workspace"), cwd = join(root, "members", team.memberId);
  mkdirSync(workspace);
  mkdirSync(cwd, { recursive: true });
  const name = await f.build();
  f.state.hasBase = true;
  const options: LaunchOptions = {};
  f.config.members = { projects: [projectId], roles: ["implementer"] };
  f.config.connectors = connectors;
  const slots = new Manager({ ...config, stateDir: root, runDir: root, maxSessions: 1 }, f.key);
  const state = { ready: true, failCreate: false, background: context, saves: [] as TeamMember[], sessions: [] as TeamLaunchScope[] };
  const sprites = {
    ...f.host, config: f.config, plans: new MemberPlans(f.dir, f.key), operations: new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), options),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
    images: { image: () => state.ready ? { status: "ready", name, user: account } : undefined },
  };
  const member = { ...team, title: "Implement", prompt: "Implement the change", sessionId: "session", cwd, baseCommit: base, status: "queued" } as TeamMember;
  const stored = { root, run: {
    ...run, workspace, id: team.runId, title: "Build", objective: "Implement", baseCommit: base, revision: 1, status: "implementing",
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
      withSpriteSlot: slots.withSpriteSlot.bind(slots),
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
  return { f, state, member, stored, sprites, options, slots, launch: () => launcher.launch(stored, member) };
}
