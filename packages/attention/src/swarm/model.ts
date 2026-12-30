import { approvalOwner, reviewed } from "./approval.js";
import {
  AGENT_STATES, STAGES,
  type Agent, type AgentState, type Ghost, type Hold, type MissionSwarm, type QuietUnit, type RoleCode, type Stage,
  type Swarm, type SwarmInput, type SwarmMember, type SwarmMission, type SwarmModel, type SwarmSession,
  type SwarmTeam, type SwarmTask, type SwarmUsage, type TeamSwarm, type Terminal, type TeamStatus, type Unit,
} from "./types.js";

type Attention = NonNullable<SwarmSession["attention"]>;
type Owner = "coordinator" | "person";

const HOUR_MS = 3_600_000;
const QUIET_WINDOW_MS = 72 * HOUR_MS;
const QUIET_LIMIT = 12;
const LIVE_AGENT_STATES: AgentState[] = ["queued", "working", "waiting", "in-review", "needs-you"];
const HELD_MISSION_STATUSES: SwarmMission["status"][] = ["planning", "working", "needs-input", "paused", "blocked"];

const STAGE_BY_STATUS: Partial<Record<TeamStatus, Stage>> = {
  planning: "plan", discovering: "scout", implementing: "build", integrating: "integrate",
  verifying: "check", reviewing: "review", delivering: "ship",
};
const HOLD_BY_STATUS: Partial<Record<TeamStatus, Hold>> = { "needs-input": "input", paused: "paused", blocked: "blocked" };
const TERMINAL_BY_STATUS: Partial<Record<TeamStatus, Terminal>> = {
  "ready-for-review": "review-ready", merged: "merge-reported", "no-change": "no-change", cancelled: "cancelled",
};
const ROLES = new Map<string, { code: RoleCode; stage?: Stage }>([
  ["project-manager", { code: "PM", stage: "plan" }],
  ["intent-checker", { code: "IC", stage: "plan" }],
  ["scout", { code: "SC", stage: "scout" }],
  ["implementer", { code: "IM", stage: "build" }],
  ["integrator", { code: "IN", stage: "integrate" }],
  ["reviewer", { code: "RV", stage: "review" }],
  ["evaluator", { code: "EV", stage: "review" }],
  ["delivery", { code: "DL", stage: "ship" }],
  ["permission-coordinator", { code: "PR" }],
]);

const WAIT_REASON_ORDER: Record<string, number> = {
  "owner-decision": 0,
  "provider-prompt": 1,
  stalled: 2,
  "spinner-only": 3,
  "provider-limit": 4,
  "worker-slot": 5,
  dependency: 6,
  "integration-order": 7,
  "linear-sync": 8,
};

function orderWaitReasons<T extends { kind: string }>(reasons: readonly T[]): T[] {
  return reasons
    .map((reason, index) => ({ reason, index }))
    .sort((left, right) => {
      const a = WAIT_REASON_ORDER[left.reason.kind] ?? 99;
      const b = WAIT_REASON_ORDER[right.reason.kind] ?? 99;
      return a - b || left.index - right.index;
    })
    .map(item => item.reason);
}

const timeOf = (iso: string | undefined) => (iso === undefined ? 0 : Date.parse(iso) || 0);
const isFault = (attention?: Attention) => attention?.state === "recording-error" || attention?.state === "unavailable";
const unpriced = (usage?: SwarmUsage) => (usage?.pricing?.unknown ?? 0) > 0;
const costOf = (usage?: SwarmUsage) => (unpriced(usage) && usage!.pricing!.unknown >= (usage!.messages ?? 0) ? undefined : usage?.cost);
const unmeasuredIn = (usage: SwarmTeam["usage"], agents: { usage?: SwarmUsage }[]) =>
  (usage?.unmeasuredMembers ?? 0) + Math.max(agents.filter(agent => unpriced(agent.usage)).length, unpriced(usage?.total) ? 1 : 0);

export const takesAnswers = (mission: SwarmMission): boolean =>
  mission.canAnswerPaused === true || ["planning", "working", "needs-input"].includes(mission.status);

function memberState(status: string, attention: Attention | undefined, owner: Owner): AgentState {
  const state = attention?.state;
  if (status === "queued") return "queued";
  if ((status === "running" || status === "waiting") && state === "needs-you") return owner === "coordinator" ? "in-review" : "needs-you";
  if (status === "running" && state === "working") return "working";
  if (status === "running" && (state === "turn-finished" || state === "idle")) return "waiting";
  if (status === "waiting") return "waiting";
  if (status === "reported") return "reported";
  if (status === "stopped") return "stopped";
  if (status === "unavailable" || isFault(attention)) return "fault";
  if (status === "running") return attention ? "waiting" : "working";
  return "waiting";
}

function coordinatorState(status: "running" | "waiting" | "stopped", session?: SwarmSession): AgentState {
  if (status === "stopped") return "stopped";
  const attention = session?.attention;
  if (!attention) return status === "running" ? "working" : "waiting";
  if (attention.state === "needs-you") return reviewed(attention.prompt) ? "in-review" : "needs-you";
  if (isFault(attention)) return "fault";
  if (attention.state === "working") return "working";
  return "waiting";
}

function soloState(session: SwarmSession): AgentState {
  if (session.status === "starting") return "queued";
  const attention = session.attention;
  if (attention?.state === "needs-you") return reviewed(attention.prompt) ? "in-review" : "needs-you";
  if (attention?.state === "working") return "working";
  if (isFault(attention)) return "fault";
  return "waiting";
}

function isProviderObservable(provider: string, capabilities: SwarmInput["providerCapabilities"]): boolean {
  if (capabilities === undefined) return provider.length > 0;
  return capabilities[provider]?.observesToolInputs === true;
}

function lastActivity(team: SwarmTeam): string {
  if (team.lastActivityAt && timeOf(team.lastActivityAt) > 0) return team.lastActivityAt;
  let latest = timeOf(team.createdAt);
  for (const member of team.members)
    latest = Math.max(latest, timeOf(member.startedAt), timeOf(member.lastActivityAt), timeOf(member.reportedAt));
  return new Date(latest).toISOString();
}

const stageIndex = (stage: Stage | undefined) => (stage === undefined ? STAGES.length : STAGES.indexOf(stage));

function sessionAgent(args: {
  id: string; swarmId: string; unitId?: string; projectId?: string; role: RoleCode; stage?: Stage; state: AgentState; earlier: boolean;
  session?: SwarmSession; title: string; provider: string; providerCapabilities?: SwarmInput["providerCapabilities"];
  model?: string; tier?: "light" | "strong"; taskId?: string; usage?: SwarmUsage;
}): Agent {
  const attention = args.session?.attention;
  const costUsd = costOf(args.usage);
  return {
    id: args.id,
    sessionId: args.session?.id,
    swarmId: args.swarmId,
    unitId: args.unitId,
    projectId: args.projectId,
    role: args.role,
    stage: args.stage,
    state: args.state,
    earlier: args.earlier,
    limited: Boolean(attention?.limit),
    stalled: false,
    spinnerOnly: Boolean(attention?.spinnerOnlySince),
    observable: isProviderObservable(args.provider, args.providerCapabilities),
    title: args.title,
    provider: args.provider,
    model: args.model,
    tier: args.tier,
    taskId: args.taskId,
    tool: attention?.lastTool?.tool,
    lastActivityAt: attention?.lastActivityAt,
    since: attention?.since,
    costUsd,
    unmeasured: costUsd === undefined || unpriced(args.usage) ? 1 : 0,
  };
}

function memberAgent(
  team: SwarmTeam,
  member: SwarmMember,
  role: { code: RoleCode; stage?: Stage },
  swarmId: string,
  sessions: Map<string, SwarmSession>,
  providerCapabilities?: SwarmInput["providerCapabilities"],
): Agent {
  const session = sessions.get(member.sessionId);
  const attention = session?.attention;
  const owner: Owner = attention?.state === "needs-you" ? approvalOwner(team, member.sessionId, attention.prompt) : "person";
  const agent = sessionAgent({
    id: member.memberId, swarmId, unitId: team.id, projectId: team.projectId, role: role.code, stage: role.stage,
    state: memberState(member.status, attention, owner), earlier: member.revision !== team.revision, session,
    title: member.title, provider: member.provider ?? team.provider, providerCapabilities, model: member.modelProfile?.label,
    tier: member.modelProfile?.tier, taskId: member.taskId, usage: member.usage,
  });
  return {
    ...agent,
    sessionId: member.sessionId,
    limited: Boolean(member.pendingLimit) || agent.limited,
    stalled: Boolean(member.stalledAt),
    spinnerOnly: Boolean(member.spinnerOnlySince || attention?.spinnerOnlySince),
    lastActivityAt: attention?.lastActivityAt ?? member.lastActivityAt,
  };
}

function reachedStage(team: SwarmTeam, members: SwarmMember[], active: Stage | undefined): Stage {
  const currentIds = new Set(members.filter(member => member.revision === team.revision).map(member => member.memberId));
  const hasRole = (role: string) => members.some(member => member.revision === team.revision && member.role === role);
  const taskHere = (task: SwarmTask) => task.memberId !== undefined && currentIds.has(task.memberId);
  const evidence: Stage[] = ["plan"];
  if (team.discovery?.revision === team.revision) evidence.push("scout");
  if (team.tasks.some(task => task.memberId !== undefined ? currentIds.has(task.memberId) : task.status !== "pending")) evidence.push("build");
  if (hasRole("integrator") || team.tasks.some(task => task.status === "integrated" && (task.memberId === undefined || taskHere(task)))) evidence.push("integrate");
  if (team.checks.some(check => check.revision === team.revision)) evidence.push("check");
  if (team.review?.revision === team.revision || hasRole("reviewer")) evidence.push("review");
  if (hasRole("delivery") || team.pullRequest !== undefined || team.deliveryReceipt !== undefined) evidence.push("ship");
  const furthest = Math.max(...evidence.map(stage => STAGES.indexOf(stage)), active ? STAGES.indexOf(active) : 0);
  return STAGES[furthest];
}

function buildUnit(args: {
  team: SwarmTeam; swarmId: string; sessions: Map<string, SwarmSession>; managed: boolean; dependsOn: string[];
  providerCapabilities?: SwarmInput["providerCapabilities"];
}): Unit {
  const { team, swarmId, sessions, managed, dependsOn, providerCapabilities } = args;
  const shown = team.members.filter(member => member.revision === team.revision || member.status === "running" || member.status === "waiting");
  const agents: Agent[] = [];
  const side: Agent[] = [];
  for (const member of shown) {
    const role = ROLES.get(member.role);
    if (!role) continue;
    const agent = memberAgent(team, member, role, swarmId, sessions, providerCapabilities);
    (role.code === "PR" ? side : agents).push(agent);
  }
  const byStage = (a: Agent, b: Agent) => stageIndex(a.stage) - stageIndex(b.stage);
  agents.sort(byStage);

  const terminal = TERMINAL_BY_STATUS[team.status];
  const working = STAGE_BY_STATUS[team.status] !== undefined || team.status === "needs-input" || team.status === "paused";
  const ownerWait = team.missionId === undefined && team.goal === undefined && team.status === "blocked";
  const live = !terminal && (working || ownerWait || [...agents, ...side].some(agent => LIVE_AGENT_STATES.includes(agent.state)));
  const active = STAGE_BY_STATUS[team.status];
  const openDecisions = team.status === "paused" && team.held === false ? 0 : team.decisions.filter(decision => decision.revision === team.revision && decision.answer === undefined).length;
  const asked = openDecisions > 0 || [...agents, ...side].some(agent => agent.state === "needs-you");
  const waiting = managed ? 0 : openDecisions + (ownerWait && !asked ? 1 : 0);
  const blockReason = team.status === "blocked" ? team.reason?.trim() : undefined;
  const hold = HOLD_BY_STATUS[team.status] ?? (waiting > 0 ? "input" : undefined);
  const currentChecks = team.checks.filter(check => check.revision === team.revision);

  const base = {
    id: team.id,
    swarmId,
    title: team.title,
    projectId: team.projectId,
    status: team.status,
    revision: team.revision,
    reached: reachedStage(team, team.members, active),
    checks: {
      passed: currentChecks.filter(check => check.status === "passed").length,
      failed: currentChecks.filter(check => check.status === "failed").length,
      running: currentChecks.filter(check => check.status === "running").length,
    },
    workers: team.workers ? { running: team.workers.running, limit: team.workers.limit } : undefined,
    agents: live ? agents : [],
    side: live ? side : [],
    dependsOn,
    waiting,
    costUsd: team.usage?.total.cost,
    unmeasured: unmeasuredIn(team.usage, team.members),
    goalCycle: team.goal?.cycle,
    createdAt: team.createdAt,
    lastActivityAt: lastActivity(team),
    baseCommit: team.baseCommit,
    headCommit: team.headCommit,
    tasks: team.tasks,
    waitReasons: orderWaitReasons(team.waitReasons ?? []),
    ...(blockReason ? { blockReason } : {}),
  };

  if (live) {
    return { ...base, live: true, active, hold };
  }
  if (terminal !== undefined) {
    return { ...base, live: false, terminal };
  }
  return { ...base, live: false, hold: hold ?? "blocked" };
}

function unitWaiting(units: Unit[]): number {
  return units.reduce((sum, unit) => sum + unit.waiting, 0);
}

function waitingOn(swarm: Swarm, missionDecisions: number): number {
  const needsYou = allAgents(swarm).filter(agent => agent.state === "needs-you").length;
  switch (swarm.kind) {
    case "mission":
      return needsYou + unitWaiting(swarm.units) + missionDecisions;
    case "team":
      return needsYou + unitWaiting(swarm.units);
    case "solo":
      return needsYou;
  }
}

export function urgencyOf({ agents, waiting, blocked }: { agents: readonly Agent[]; waiting: number; blocked: boolean }): 0 | 1 | 2 {
  if (waiting > 0 || agents.some(agent => agent.state === "needs-you")) return 0;
  return blocked || agents.some(agent => agent.state === "fault") ? 1 : 2;
}

export function buildSwarm(input: SwarmInput): SwarmModel {
  const sessions = new Map(input.sessions.map(session => [session.id, session]));
  const teamsById = new Map(input.teams.map(team => [team.id, team]));
  const missions = new Map(input.missions.map(mission => [mission.id, mission]));
  const memberSessions = new Set([
    ...input.teams.flatMap(team => team.members.map(member => member.sessionId)),
    ...input.missions.flatMap(mission => mission.coordinator ? [mission.coordinator.sessionId] : []),
  ]);
  const built: Swarm[] = [];

  for (const mission of input.missions) {
    const subtaskTeams = mission.subtasks.flatMap(subtask => subtask.teamId ? [subtask.teamId] : []);
    const ordered = [
      ...subtaskTeams.filter(id => teamsById.get(id)?.missionId === mission.id),
      ...input.teams.filter(team => team.missionId === mission.id && !subtaskTeams.includes(team.id)).map(team => team.id),
    ];
    const units = [...new Set(ordered)].map(id => {
      const team = teamsById.get(id) as SwarmTeam;
      const dependsOn = mission.subtasks
        .filter(subtask => subtask.teamId === team.id)
        .flatMap(subtask => subtask.dependsOn)
        .flatMap(dep => mission.subtasks.find(subtask => subtask.id === dep)?.teamId ?? []);
      return buildUnit({ team, swarmId: mission.id, sessions, managed: true, dependsOn, providerCapabilities: input.providerCapabilities });
    });
    const titles = new Map(mission.subtasks.map(subtask => [subtask.id, subtask.title]));
    const ghosts: Ghost[] = mission.subtasks.flatMap(subtask => {
      if (subtask.teamId && teamsById.has(subtask.teamId)) return [];
      if (subtask.status !== "queued" && subtask.status !== "blocked") return [];
      return [{ id: subtask.id, title: subtask.title, after: subtask.dependsOn.flatMap(dep => titles.get(dep) ?? []), status: subtask.status }];
    });
    const coordinatorSession = mission.coordinator ? sessions.get(mission.coordinator.sessionId) : undefined;
    const coordinator = mission.coordinator ? {
      ...sessionAgent({
        id: mission.coordinator.sessionId, swarmId: mission.id, role: "MC",
        state: coordinatorState(mission.coordinator.status, coordinatorSession), earlier: false,
        session: coordinatorSession, title: coordinatorSession?.title ?? "Mission coordinator",
        provider: coordinatorSession?.provider ?? mission.lineup?.coordinator.provider ?? "",
        providerCapabilities: input.providerCapabilities,
        model: mission.lineup?.coordinator.label, tier: mission.lineup?.coordinator.tier,
        usage: coordinatorSession?.usage,
      }),
      sessionId: mission.coordinator.sessionId,
    } : undefined;
    const swarm: MissionSwarm = {
      id: mission.id, kind: "mission", title: mission.title, repoProjectIds: mission.repoProjectIds ?? [],
      live: (coordinator !== undefined && mission.coordinator?.status !== "stopped") || units.some(unit => unit.live),
      coordinator, units, ghosts,
      waiting: 0, costUsd: mission.usage?.total.cost, createdAt: mission.createdAt,
      unmeasured: mission.usage ? unmeasuredIn(mission.usage, [coordinatorSession ?? {}, ...units.flatMap(unit => teamsById.get(unit.id)?.members ?? [])])
        : units.reduce((sum, unit) => sum + unit.unmeasured, 0),
    };
    const openMissionDecisions = takesAnswers(mission) ? mission.decisions.filter(decision => decision.answer === undefined).length : 0;
    swarm.waiting = waitingOn(swarm, openMissionDecisions);
    built.push(swarm);
  }

  for (const team of input.teams) {
    if (team.missionId !== undefined && missions.has(team.missionId)) continue;
    const unit = buildUnit({ team, swarmId: team.id, sessions, managed: team.missionId !== undefined, dependsOn: [], providerCapabilities: input.providerCapabilities });
    const swarm: TeamSwarm = {
      id: team.id, kind: "team", title: team.title, live: unit.live, units: [unit],
      waiting: 0, costUsd: team.usage?.total.cost, createdAt: team.createdAt,
      unmeasured: unit.unmeasured,
    };
    swarm.waiting = waitingOn(swarm, 0);
    built.push(swarm);
  }

  const loose = input.sessions
    .filter(session => (session.status === "running" || session.status === "starting") && !session.archivedAt && !session.managedBy && !memberSessions.has(session.id))
    .map(session => sessionAgent({
      id: session.id, swarmId: "solo", projectId: session.projectId, role: "SO", state: soloState(session), earlier: false, session,
      title: session.title, provider: session.provider, providerCapabilities: input.providerCapabilities, usage: session.usage,
    }));
  if (loose.length > 0) {
    built.push({
      id: "solo", kind: "solo", title: "solo", live: true, loose,
      waiting: loose.filter(agent => agent.state === "needs-you").length,
      costUsd: loose.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0),
      unmeasured: loose.reduce((sum, agent) => sum + agent.unmeasured, 0),
      createdAt: new Date(input.now).toISOString(),
    });
  }

  const rank = (swarm: Swarm) => (swarm.kind === "solo" ? 1 : 0);
  const live = built
    .filter(swarm => swarm.live)
    .sort((a, b) => rank(a) - rank(b) || timeOf(b.createdAt) - timeOf(a.createdAt) || a.id.localeCompare(b.id));
  const missionSwarms = new Map(built.filter(swarm => swarm.kind === "mission").map(swarm => [swarm.id, swarm]));
  const held = input.missions
    .filter(mission => HELD_MISSION_STATUSES.includes(mission.status) && missionSwarms.get(mission.id)?.live === false)
    .sort((a, b) => timeOf(b.createdAt) - timeOf(a.createdAt) || a.id.localeCompare(b.id))
    .map(({ id, title, status, stopReason, repoProjectIds = [] }) => {
      const { waiting, costUsd, unmeasured } = missionSwarms.get(id) as MissionSwarm;
      return { id, title, status, repoProjectIds, waiting, costUsd, unmeasured, ...(stopReason ? { stopReason } : {}) };
    });
  const shown = [...live, ...held];

  const cutoff = input.now - QUIET_WINDOW_MS;
  const quietAll = built
    .flatMap(swarm => (!swarm.live ? swarm.units : []))
    .filter((unit): unit is QuietUnit => !unit.live);
  const quiet = quietAll
    .filter(unit => timeOf(unit.lastActivityAt) >= cutoff)
    .sort((a, b) => timeOf(b.lastActivityAt) - timeOf(a.lastActivityAt) || a.id.localeCompare(b.id))
    .slice(0, QUIET_LIMIT);

  const byState = Object.fromEntries(AGENT_STATES.map(state => [state, 0])) as Record<AgentState, number>;
  let agentCount = 0;
  for (const swarm of live) for (const agent of allAgents(swarm)) {
    byState[agent.state] += 1;
    agentCount += 1;
  }
  const units = live.flatMap(swarm => swarm.kind === "solo" ? [] : swarm.units);

  return {
    live,
    held,
    quiet,
    quietOlder: quietAll.length - quiet.length,
    waitsOn: input.role === undefined || input.role === "owner" ? "you" : "the owner",
    totals: {
      byState,
      agents: agentCount,
      waitingOnPerson: shown.reduce((sum, swarm) => sum + swarm.waiting, 0),
      slots: {
        running: units.reduce((sum, unit) => sum + (unit.workers?.running ?? 0), 0),
        limit: units.reduce((sum, unit) => sum + (unit.workers?.limit ?? 0), 0),
      },
      costUsd: shown.reduce((sum, swarm) => sum + (swarm.costUsd ?? 0), 0),
      unmeasured: shown.reduce((sum, swarm) => sum + swarm.unmeasured, 0),
    },
  };
}

export function allAgents(swarm: Swarm): Agent[] {
  switch (swarm.kind) {
    case "mission":
      return [...(swarm.coordinator ? [swarm.coordinator] : []), ...swarm.units.flatMap(unit => [...unit.agents, ...unit.side])];
    case "team":
      return swarm.units.flatMap(unit => [...unit.agents, ...unit.side]);
    case "solo":
      return swarm.loose;
  }
}

export function findUnit(model: SwarmModel, id: string): Unit | undefined {
  for (const swarm of model.live) if (swarm.kind !== "solo") for (const unit of swarm.units) if (unit.id === id) return unit;
  return model.quiet.find(unit => unit.id === id);
}
