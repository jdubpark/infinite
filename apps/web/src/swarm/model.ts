import { approvalOwner } from "./approval";
import {
  AGENT_STATES, STAGES,
  type Agent, type AgentState, type Ghost, type Habitat, type Health, type Hold, type MissionSwarm, type ModelFamily, type QuietUnit,
  type RoleCode, type Stage, type Swarm, type SwarmHost, type SwarmInput, type SwarmMember, type SwarmMission, type SwarmModel,
  type SwarmSession, type SwarmTeam, type SwarmTask, type TeamSwarm, type Terminal, type TeamStatus, type Unit,
} from "./types";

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

export function modelFamily(provider: string, model?: string): ModelFamily {
  const text = `${provider} ${model ?? ""}`.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(text)) return "claude";
  if (/codex|astra|gpt|sol\b|luna/.test(text)) return "codex";
  if (/gemini|antigravity|neon|hydrogen|carbon/.test(text)) return "gemini";
  if (/opencode|muse|deepseek/.test(text)) return "opencode";
  if (/grok/.test(text)) return "grok";
  return "other";
}

export function safePreviewUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.username || url.password) return undefined;
    const host = url.hostname.toLowerCase();
    const spriteHost = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(sprites\.app|sprites\.dev|fly\.dev)$/.test(host);
    const testHost = host === "127.0.0.1" || host === "localhost" || host === "[::1]"
      || /^192\.0\.2\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(host);
    if (url.protocol === "https:" && (spriteHost || testHost)) return raw;
    return url.protocol === "http:" && testHost ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function habitatOf(session: SwarmSession | undefined, host?: SwarmHost): Habitat {
  const execution = session?.execution;
  if (execution?.location === "sprite" || session?.executionLocation === "sprite") {
    const sprite = execution?.location === "sprite" ? execution : undefined;
    const raw = sprite?.state ?? (session?.status === "starting" ? "forking" : "online");
    const state = raw === "forking" ? "forking" : raw === "warm" || raw === "cold" ? "asleep" : raw === "online" ? "awake" : "held";
    return { kind: "sprite", state, spriteName: sprite?.spriteName ?? session?.spriteName,
      previewUrl: state === "awake" ? safePreviewUrl(sprite?.previewUrl ?? session?.spritePreviewUrl) : undefined };
  }
  if (execution?.location === "laptop" || session?.executionLocation === "laptop")
    return { kind: "laptop", online: execution ? execution.state === "online" : true, alwaysOn: host?.alwaysOn !== false };
  if (host?.environment === "local") return { kind: "laptop", online: true, alwaysOn: host.alwaysOn === true };
  return { kind: "infinitebox" };
}

export function agentHealth(agent: Pick<Agent, "stalled" | "spinnerOnly" | "limited">): Health[] {
  return [agent.stalled ? "stalled" : "", agent.spinnerOnly ? "spinner-only" : "", agent.limited ? "provider-limit" : ""]
    .filter((value): value is Health => value !== "");
}

export type ReceiptCheck = { status: string; phase?: string; stale?: boolean };

export function hostReceipt(reviewApproved: boolean, checks: readonly ReceiptCheck[]): boolean {
  const blocking = checks.some(check => Boolean(check.stale) || check.status === "failed" || check.status === "running" || check.status === "interrupted");
  const passed = checks.some(check => !check.stale && check.status === "passed" && check.phase !== "setup");
  return reviewApproved && passed && !blocking;
}

const RECEIPT_ROLES = new Set<RoleCode>(["IM", "IN"]);
const isFault = (attention?: Attention) => attention?.state === "recording-error" || attention?.state === "unavailable";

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
  if (attention.state === "needs-you") return "needs-you";
  if (isFault(attention)) return "fault";
  if (attention.state === "working") return "working";
  return "waiting";
}

function soloState(session: SwarmSession): AgentState {
  if (session.status === "starting") return "queued";
  const attention = session.attention;
  if (attention?.state === "needs-you") return "needs-you";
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
  model?: string; tier?: "light" | "strong"; taskId?: string; costUsd?: number; host?: SwarmHost;
}): Agent {
  const attention = args.session?.attention;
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
    costUsd: args.costUsd,
    family: modelFamily(args.provider, args.model),
    habitat: habitatOf(args.session, args.host),
  };
}

function memberAgent(
  team: SwarmTeam,
  member: SwarmMember,
  role: { code: RoleCode; stage?: Stage },
  swarmId: string,
  sessions: Map<string, SwarmSession>,
  providerCapabilities?: SwarmInput["providerCapabilities"],
  host?: SwarmHost,
): Agent {
  const session = sessions.get(member.sessionId);
  const attention = session?.attention;
  const owner: Owner = attention?.state === "needs-you" ? approvalOwner(team, member.sessionId, attention.prompt) : "person";
  const agent = sessionAgent({
    id: member.memberId, swarmId, unitId: team.id, projectId: team.projectId, role: role.code, stage: role.stage,
    state: memberState(member.status, attention, owner), earlier: member.revision !== team.revision, session,
    title: member.title, provider: member.provider ?? team.provider, providerCapabilities, model: member.modelProfile?.label,
    tier: member.modelProfile?.tier, taskId: member.taskId, costUsd: member.usage?.cost, host,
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
  providerCapabilities?: SwarmInput["providerCapabilities"]; host?: SwarmHost;
}): Unit {
  const { team, swarmId, sessions, managed, dependsOn, providerCapabilities, host } = args;
  const shown = team.members.filter(member => member.revision === team.revision || member.status === "running" || member.status === "waiting");
  const agents: Agent[] = [];
  const side: Agent[] = [];
  for (const member of shown) {
    const role = ROLES.get(member.role);
    if (!role) continue;
    const agent = memberAgent(team, member, role, swarmId, sessions, providerCapabilities, host);
    (role.code === "PR" ? side : agents).push(agent);
  }
  const byStage = (a: Agent, b: Agent) => stageIndex(a.stage) - stageIndex(b.stage);
  agents.sort(byStage);

  const terminal = TERMINAL_BY_STATUS[team.status];
  const working = STAGE_BY_STATUS[team.status] !== undefined || team.status === "needs-input" || team.status === "paused";
  const live = !terminal && (working || [...agents, ...side].some(agent => LIVE_AGENT_STATES.includes(agent.state)));
  const active = STAGE_BY_STATUS[team.status];
  const openDecisions = team.decisions.filter(decision => decision.revision === team.revision && decision.answer === undefined).length;
  const waiting = managed ? 0 : openDecisions;
  const hold = HOLD_BY_STATUS[team.status] ?? (waiting > 0 ? "input" : undefined);
  const currentChecks = team.checks.filter(check => check.revision === team.revision);
  const checks = {
    passed: currentChecks.filter(check => check.status === "passed" && !(check as ReceiptCheck).stale).length,
    failed: currentChecks.filter(check => check.status === "failed").length,
    running: currentChecks.filter(check => check.status === "running").length,
  };
  const receipt = hostReceipt(team.review?.revision === team.revision && team.review?.verdict === "approved", currentChecks);
  for (const agent of agents) if (agent.state === "reported") agent.honesty = receipt && RECEIPT_ROLES.has(agent.role) ? "host-receipt" : "agent-claim";

  const base = {
    id: team.id,
    swarmId,
    title: team.title,
    projectId: team.projectId,
    status: team.status,
    revision: team.revision,
    reached: reachedStage(team, team.members, active),
    checks,
    workers: team.workers ? { running: team.workers.running, limit: team.workers.limit } : undefined,
    agents: live ? agents : [],
    side: live ? side : [],
    dependsOn,
    waiting,
    costUsd: team.usage?.total.cost,
    unmeasured: team.usage?.unmeasuredMembers ?? 0,
    goalCycle: team.goal?.cycle,
    createdAt: team.createdAt,
    lastActivityAt: lastActivity(team),
    baseCommit: team.baseCommit,
    headCommit: team.headCommit,
    tasks: team.tasks,
    waitReasons: orderWaitReasons(team.waitReasons ?? []),
    objective: team.objective,
    receipt,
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
      return buildUnit({ team, swarmId: mission.id, sessions, managed: true, dependsOn, providerCapabilities: input.providerCapabilities, host: input.host });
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
        costUsd: coordinatorSession?.usage?.cost, host: input.host,
      }),
      sessionId: mission.coordinator.sessionId,
    } : undefined;
    const swarm: MissionSwarm = {
      id: mission.id, kind: "mission", title: mission.title,
      live: (coordinator !== undefined && mission.coordinator?.status !== "stopped") || units.some(unit => unit.live),
      coordinator, units, ghosts,
      waiting: 0, costUsd: mission.usage?.total.cost, createdAt: mission.createdAt,
      unmeasured: mission.usage?.unmeasuredMembers ?? units.reduce((sum, unit) => sum + unit.unmeasured, 0),
    };
    const openMissionDecisions = mission.decisions.filter(decision => decision.answer === undefined).length;
    swarm.waiting = waitingOn(swarm, openMissionDecisions);
    built.push(swarm);
  }

  for (const team of input.teams) {
    if (team.missionId !== undefined && missions.has(team.missionId)) continue;
    const unit = buildUnit({ team, swarmId: team.id, sessions, managed: false, dependsOn: [], providerCapabilities: input.providerCapabilities, host: input.host });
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
      title: session.title, provider: session.provider, providerCapabilities: input.providerCapabilities, costUsd: session.usage?.cost,
      host: input.host,
    }));
  if (loose.length > 0) {
    built.push({
      id: "solo", kind: "solo", title: "solo", live: true, loose,
      waiting: loose.filter(agent => agent.state === "needs-you").length,
      costUsd: loose.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0),
      unmeasured: loose.filter(agent => agent.costUsd === undefined).length,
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
    .map(({ id, title, status, stopReason }) => ({ id, title, status, ...(stopReason ? { stopReason } : {}) }));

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
    totals: {
      byState,
      agents: agentCount,
      waitingOnPerson: live.reduce((sum, swarm) => sum + swarm.waiting, 0),
      slots: {
        running: units.reduce((sum, unit) => sum + (unit.workers?.running ?? 0), 0),
        limit: units.reduce((sum, unit) => sum + (unit.workers?.limit ?? 0), 0),
      },
      costUsd: live.reduce((sum, swarm) => sum + (swarm.costUsd ?? 0), 0),
      unmeasured: live.reduce((sum, swarm) => sum + swarm.unmeasured, 0),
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

export function restingSprites(sessions: SwarmSession[], model: SwarmModel, host?: SwarmHost): Agent[] {
  const shown = new Set(model.live.flatMap(swarm => allAgents(swarm).map(agent => agent.sessionId ?? agent.id)));
  return sessions
    .filter(session => !session.archivedAt && !session.team && !session.managedBy && !shown.has(session.id)
      && session.execution?.location === "sprite" && ["forking", "warm", "cold", "paused", "held"].includes(session.execution.state))
    .map(session => {
      const habitat = habitatOf(session, host);
      const asleep = habitat.kind === "sprite" && habitat.state === "asleep";
      return sessionAgent({
        id: session.id, swarmId: "solo", projectId: session.projectId, role: "SO", earlier: false, session,
        state: session.attention?.state === "needs-you" ? "needs-you" : habitat.kind === "sprite" && habitat.state === "forking" ? "queued" : asleep ? "waiting" : "fault",
        title: session.title, provider: session.provider, costUsd: session.usage?.cost, host,
      });
    });
}

export function findAgent(model: SwarmModel, id: string): Agent | undefined {
  for (const swarm of model.live) for (const agent of allAgents(swarm)) if (agent.id === id) return agent;
  return undefined;
}

export function findUnit(model: SwarmModel, id: string): Unit | undefined {
  for (const swarm of model.live) if (swarm.kind !== "solo") for (const unit of swarm.units) if (unit.id === id) return unit;
  return model.quiet.find(unit => unit.id === id);
}
