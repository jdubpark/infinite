import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { Manager } from "../../packages/host/src/manager.js";
import { SpriteLaunches, type LaunchOptions } from "../../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { MemberPlans } from "../../packages/host/src/sprites/member-source.js";
import type { ProviderLimit } from "../../packages/host/src/provider-limits.js";
import { appendRunEvent } from "../../packages/host/src/run-events.js";
import { TeamLauncher, type LauncherHost } from "../../packages/host/src/team-launcher.js";
import type { TeamAssignment, TeamMember, TeamRun } from "../../packages/host/src/team-types.js";
import type { Stored } from "../../packages/host/src/teams.js";
import type { Config, Provider, TeamLaunchScope } from "../../packages/host/src/types.js";
import { account, base, fixture } from "../sprite-launch-fake.js";
import { commit, git } from "./sprite-collect.js";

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

interface LauncherOptions {
  members?: number;
  parallelism?: number;
  maxSessions?: number;
  fuseRefuses?: (member: TeamMember) => boolean;
  prepare?: true;
  agents?: string;
}

export async function launcherFixture(t: TestContext, projectBase?: string, launcherOptions: LauncherOptions = {}) {
  const f = await fixture(t);
  const root = realpathSync(f.dir);
  const workspace = join(root, "workspace"), cwd = join(root, "members", team.memberId);
  mkdirSync(workspace);
  mkdirSync(cwd, { recursive: true });
  let head = projectBase;
  if (launcherOptions.prepare) {
    git(workspace, "init", "-q");
    writeFileSync(join(workspace, "tracked"), "original");
    if (launcherOptions.agents !== undefined) writeFileSync(join(workspace, "AGENTS.md"), launcherOptions.agents);
    head = commit(workspace);
  }
  const baseCommit = head ?? base;
  const name = await f.build(head);
  f.state.hasBase = true;
  const options: LaunchOptions = {};
  f.config.members = { projects: [projectId], roles: ["implementer"] };
  f.config.connectors = { ...connectors };
  const hostConfig: Config = { ...config, stateDir: join(root, "state"), runDir: join(root, "run"), socketDir: join(root, "socket"),
    projects: [{ ...config.projects[0], path: join(root, "project"), ...(launcherOptions.prepare ? { team: { checks: [] } } : {}) }], sprites: f.config };
  mkdirSync(hostConfig.projects[0].path);
  const slots = new Manager({ ...hostConfig, maxSessions: launcherOptions.maxSessions ?? 1 }, f.key);
  slots.projectContexts.setContext(projectId, context.text, 0);
  const state = { ready: true, failCreate: false, events: [] as string[], saves: [] as TeamMember[],
    records: [] as TeamRun[], operations: 0, operation: undefined as Promise<void> | undefined,
    sessions: [] as TeamLaunchScope[], sessionSaves: [] as { memberId: string; saved: TeamMember | undefined; live: TeamMember["contextPack"]; header: TeamLaunchScope }[], emitted: [] as { kind: string; keyParts: readonly (string | number)[]; ids: object; data: Record<string, unknown> }[], hosts: [] as Provider[], limits: [] as ProviderLimit[], beforeHost: async (_member: TeamMember) => {} };
  const sprites = {
    ...f.host, config: f.config, plans: new MemberPlans(f.dir, f.key), operations: new SpriteLaunches(f.host, new SpriteLaunchStore(f.dir, f.key), options),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
    images: { image: () => state.ready ? { status: "ready", name, user: account } : undefined },
  };
  const member = { ...team, title: "Implement", prompt: "Implement the change", sessionId: "session", cwd, baseCommit, status: "queued" } as TeamMember;
  const members = launcherOptions.members === 0 ? [] : [member];
  for (let index = 2; index <= (launcherOptions.members ?? 1); index++) {
    const memberId = "member-" + index;
    const memberCwd = join(root, "members", memberId);
    mkdirSync(memberCwd, { recursive: true });
    members.push({ ...member, memberId, sessionId: "session-" + index, cwd: memberCwd } as TeamMember);
  }
  const stored = { root, run: {
    ...run, workspace, id: team.runId, title: "Build", objective: "Implement", baseCommit, revision: 1, status: "implementing",
    members, tasks: [], ...(launcherOptions.prepare ? { headCommit: baseCommit } : {}), parallelism: launcherOptions.parallelism ?? 1, checks: [], decisions: [], events: [],
  } } as unknown as Stored;
  const noop = () => undefined;
  const refuses = launcherOptions.fuseRefuses;
  const fuse = refuses ? { check: () => ({ kind: "check" }), admit: (launch: { launchId: string }) => ({ kind: "admit", launchId: launch.launchId }), release: noop } : undefined;
  const fuseWait = (_stored: Stored, result: { kind: string; launchId?: string }) =>
    result.kind === "admit" && members.some(other => other.sessionId === result.launchId && refuses?.(other) === true);
  const save = (saved: Stored) => {
    state.saves.push(structuredClone(member));
    state.records.push(structuredClone(saved.run));
  };
  const operation = <T>(target: Stored, _kind: string, perform: (signal: AbortSignal) => Promise<T>, complete: (result: T) => void) => {
    if (target.pending) throw new Error("Another workspace operation is running");
    target.pending = { kind: "member" } as unknown as Stored["pending"];
    state.operations++;
    state.operation = (async () => {
      try {
        const result = await perform(new AbortController().signal);
        delete target.pending;
        complete(result);
        save(target);
      } finally { delete target.pending; }
    })();
  };
  const services: { sprites?: typeof sprites } = { sprites };
  const launcher = new TeamLauncher({
    options: services, records: new Map([[team.runId, stored]]), config: hostConfig,
    assertRunPath: noop, assertBudget: noop, publicationGate: noop, prefixFor: noop, hasLaunch: () => false,
    limits: { active: () => state.limits, limited: () => new Set(state.limits.map(limit => limit.provider)) }, currentDate: () => new Date(),
    searchRuntime: { refuseChallengerLaunch: () => false, admitTaskSearch: noop }, permissionRecoveryHistory: () => [],
    startInProject: (_id: string, start: () => Promise<unknown>) => start(), replays: { trusted: noop, header: noop },
    publishHeadsEnabled: () => false, enrich: noop,
    emitWith: (_stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: object, build: () => Record<string, unknown>) => { state.emitted.push({ kind, keyParts, ids, data: build() }); },
    event: (target: Stored, text: string) => { state.events.push(text); appendRunEvent(target.run, text); },
    fuse, fuseWait,
    ...(launcherOptions.prepare ? { operation, noteLeftover: noop } : {}),
    save,
    manager: {
      withSpriteSlot: slots.withSpriteSlot.bind(slots),
      list: async () => [], hostLoad: { held: noop }, projectContexts: slots.projectContexts,
      async createTeamSession(...args: Parameters<Manager["createTeamSession"]>) {
        const target = members.find(other => other.memberId === args[1].memberId);
        assert.ok(target);
        assert.equal(args[2], target.cwd);
        const header: TeamLaunchScope = args[6] ?? {};
        state.sessionSaves.push({ memberId: target.memberId, saved: structuredClone(state.records.at(-1)?.members.find(other => other.memberId === target.memberId)), live: structuredClone(target.contextPack), header });
        assert.equal(header.sprite?.name, target.sprite?.name);
        if (header.sprite) assert.equal(sprites.operations.store.get({ kind: "team-member", runId: team.runId, memberId: target.memberId })?.phase, "started");
        else {
          await state.beforeHost(target);
          state.hosts.push(args[0].provider);
        }
        if (state.failCreate) throw new Error("API restart");
        state.sessions.push(header);
        return { status: "running" };
      },
    },
  } as unknown as LauncherHost);
  return { f, state, member, members, launcher, stored, sprites, options, slots, services, hostConfig, launch: () => launcher.launch(stored, member) };
}
