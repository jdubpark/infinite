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
import type { Config, Provider, TeamLaunchScope } from "../../packages/host/src/types.js";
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

export async function launcherFixture(t: TestContext, projectBase?: string) {
  const f = await fixture(t);
  const root = realpathSync(f.dir);
  const workspace = join(root, "workspace"), cwd = join(root, "members", team.memberId);
  mkdirSync(workspace);
  mkdirSync(cwd, { recursive: true });
  const baseCommit = projectBase ?? base;
  const name = await f.build(projectBase);
  f.state.hasBase = true;
  const options: LaunchOptions = {};
  f.config.members = { projects: [projectId], roles: ["implementer"] };
  f.config.connectors = { ...connectors };
  const hostConfig: Config = { ...config, stateDir: join(root, "state"), runDir: join(root, "run"), socketDir: join(root, "socket"),
    projects: [{ ...config.projects[0], path: join(root, "project") }], sprites: f.config };
  mkdirSync(hostConfig.projects[0].path);
  const slots = new Manager({ ...hostConfig, maxSessions: 1 }, f.key);
  slots.projectContexts.setContext(projectId, context.text, 0);
  const state = { ready: true, failCreate: false, events: [] as string[], saves: [] as TeamMember[],
    sessions: [] as TeamLaunchScope[], hosts: [] as Provider[] };
  const sprites = {
    ...f.host, config: f.config, plans: new MemberPlans(f.dir, f.key), operations: new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), options),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
    images: { image: () => state.ready ? { status: "ready", name, user: account } : undefined },
  };
  const member = { ...team, title: "Implement", prompt: "Implement the change", sessionId: "session", cwd, baseCommit, status: "queued" } as TeamMember;
  const stored = { root, run: {
    ...run, workspace, id: team.runId, title: "Build", objective: "Implement", baseCommit, revision: 1, status: "implementing",
    members: [member], tasks: [], parallelism: 1, checks: [], decisions: [], events: [],
  } } as unknown as Stored;
  const noop = () => undefined;
  const services: { sprites?: typeof sprites } = { sprites };
  const launcher = new TeamLauncher({
    options: services, records: new Map([[team.runId, stored]]), config: hostConfig,
    assertRunPath: noop, assertBudget: noop, publicationGate: noop, prefixFor: noop, hasLaunch: () => false,
    limits: { active: () => [], limited: () => new Set() }, currentDate: () => new Date(),
    searchRuntime: { refuseChallengerLaunch: () => false }, permissionRecoveryHistory: () => [],
    startInProject: (_id: string, start: () => Promise<unknown>) => start(), replays: { trusted: noop, header: noop },
    publishHeadsEnabled: () => false, enrich: noop, emitWith: noop, event: (_stored: Stored, text: string) => state.events.push(text),
    save: () => state.saves.push(structuredClone(member)),
    manager: {
      withSpriteSlot: slots.withSpriteSlot.bind(slots),
      list: async () => [], hostLoad: { held: noop }, projectContexts: slots.projectContexts,
      async createTeamSession(...args: Parameters<Manager["createTeamSession"]>) {
        assert.equal(args[2], cwd);
        const header: TeamLaunchScope = args[6] ?? {};
        assert.equal(header.sprite?.name, member.sprite?.name);
        if (header.sprite) assert.equal(sprites.operations.store.get({ kind: "team-member", runId: team.runId, memberId: team.memberId })?.phase, "started");
        else state.hosts.push(args[0].provider);
        if (state.failCreate) throw new Error("API restart");
        state.sessions.push(header);
        return { status: "running" };
      },
    },
  } as unknown as LauncherHost);
  return { f, state, member, stored, sprites, options, slots, services, hostConfig, launch: () => launcher.launch(stored, member) };
}
