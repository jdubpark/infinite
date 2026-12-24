import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spritesConfigSchema } from "../../packages/host/src/sprites/config.js";
import type { SpritesService } from "../../packages/host/src/sprites/service.js";
import type { TeamMember, TeamRun, TeamTask } from "../../packages/host/src/team-types.js";
import type { Stored, TeamService } from "../../packages/host/src/teams.js";
import { limitLineup } from "../team-fixture.js";
import { schedulerFixture } from "./team-scheduler.js";

export const keyHeader = () => "-".repeat(5) + ["BEGIN", "TEST", "PRIVATE", "KEY"].join(" ") + "-".repeat(5);
export const accessToken = () => "gh" + "p_" + "a".repeat(36);
export const flaggedTaskId = () => ["fix", "sk", "a".repeat(20)].join("-");

type Scheduler = { record(id: string): Stored; step(stored: Stored): Promise<void>; consume(stored: Stored, member: TeamMember): void };
const internal = (teams: TeamService) => teams as unknown as Scheduler;

export interface PlanCredentialOptions {
  taskId?: string;
  instructions?: string;
  objective?: string;
  replan?: { title: string };
}

export function planCredentialRun(options: PlanCredentialOptions = {}) {
  const f = schedulerFixture();
  const taskId = options.taskId ?? "write-pack";
  const instructions = options.instructions ?? "Write the context pack test.";
  f.config.agents.claude = { command: "/fixture/bin/claude", args: ["--print"] };
  (f.manager as unknown as { projectContexts: unknown }).projectContexts = {
    snapshot: () => ({ text: "", version: 1, sources: [], linksVersion: 1, root: f.run.workspace }),
  };
  f.config.projects[0]!.team = { checks: [] };
  const run = f.run;
  run.lineup = structuredClone(limitLineup);
  run.lineup.coordinator = { id: "claude-coordinator", label: "Claude coordinator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" };
  run.parallelism = 1;
  run.parallelismCeiling = 4;
  run.headCommit = run.baseCommit;
  if (options.objective) run.objective = options.objective;
  const planTask = { id: taskId, title: "Write the context pack test", instructions, paths: ["tests/pack.test.ts"], dependsOn: [], agentProfileId: "haiku" };
  const planReport = () => ({ kind: "plan" as const, summary: "Write one test.", tasks: [structuredClone(planTask)] });
  const manager = run.members[0]!;
  manager.status = "stopped";
  manager.provider = "claude";
  manager.modelProfile = run.lineup.coordinator;
  manager.report = planReport();
  if (options.replan) {
    run.revision = 1;
    run.tasks = [];
    run.title = options.replan.title;
    run.titleSource = "brief";
    run.status = "planning";
    run.continuations = [{ revision: 1, requestId: randomUUID(), at: run.createdAt, reason: "A later request.", headCommit: run.baseCommit,
      tasks: [{ ...planTask, revision: 1, status: "pending" } as TeamTask] }];
  } else {
    run.status = "implementing";
    run.tasks = [{ ...planTask, revision: 1, status: "pending" } as TeamTask];
  }
  f.writeTeam();

  const seen: string[] = [];
  const sprites = {
    config: spritesConfigSchema.parse({ tokenPath: join(dirname(f.config.stateDir), "token"), connectors: { claude: "claude-test" },
      members: { projects: [run.projectId], roles: ["implementer", "project-manager"] },
      pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 } }),
    bindMembers: () => undefined,
    images: { image: (_service: unknown, _run: unknown, member: TeamMember) => { seen.push(member.memberId); return { status: "held", reason: "fixture hold" }; } },
  } as unknown as SpritesService;
  const teams = f.openTeam({ sprites });
  const scheduler = internal(teams);
  const stored = scheduler.record(run.id);
  let blocked = false;
  const sample = () => { if (stored.run.status === "blocked") blocked = true; };

  async function advance(until: () => boolean, message: string, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (!until()) {
      if (Date.now() > deadline) assert.fail(message);
      await scheduler.step(stored);
      sample();
      await delay(25);
    }
  }
  const members = (role: TeamMember["role"], revision?: number) => stored.run.members.filter(member => member.role === role && (revision === undefined || member.revision === revision));
  const manager2 = (revision: number) => members("project-manager", revision)[0];
  const implementerSeen = () => seen.filter(id => members("implementer").some(member => member.memberId === id));
  const implementerLaunches = () => {
    const sessions = new Set(members("implementer").map(member => member.sessionId));
    return f.launches.filter(launch => sessions.has(launch.requestId));
  };
  const passedCheck = (member: TeamMember) => seen.includes(member.memberId) ||
    (!member.sprite && stored.run.events.some(event => event.text.includes("private host path")));
  function feedPlan(member: TeamMember) {
    member.status = "stopped";
    member.report = planReport();
    scheduler.consume(stored, member);
  }
  return { f, teams, stored, scheduler, seen, advance, members, manager2, implementerSeen, implementerLaunches, passedCheck, feedPlan,
    wasBlocked: () => blocked, sample, run: (): TeamRun => stored.run };
}

export type PlanCredentialRun = ReturnType<typeof planCredentialRun>;
