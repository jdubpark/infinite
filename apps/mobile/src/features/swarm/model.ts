import {
  allAgents, ROLE_NAME, STAGES, STAGE_LABEL, STATE_LABEL,
  type Agent, type AgentState, type Ghost, type Hold, type MonkeyKind, type RoleCode, type Stage, type Swarm, type SwarmModel, type SwarmSession, type SwarmTeam, type Unit,
} from "@infinite/attention/swarm";
import type { SessionRow } from "../../api/client";
import { age } from "../../status";
import { missionStatusLabel } from "../board/model";
import { money } from "../cost/model";
import { cyclesRun, every, GOAL_LABELS, goalGroup, shortDate, TEAM_LABELS, type ProductGoal } from "../teams/model";
import type { SwarmView } from "./freshness";
import { nameFits } from "./look";

export type SwarmTeamRow = SwarmTeam & { branch?: string };

export type SwarmRoutine = {
  id: string;
  status: "scheduled" | "running" | "paused" | "blocked" | "completed" | "cancelled" | "expired";
  goal: { title: string };
  intervalMinutes: number;
  maxOccurrences: number;
  nextRunAt: string;
  occurrences: { goalId: string; startedAt: string; endedAt?: string }[];
  activeGoalId?: string;
  reason?: string;
};

export function swarmSessions(rows: readonly SessionRow[]): SwarmSession[] {
  return rows.map(row => ({ ...row, projectId: row.projectId ?? "" }));
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export type CostLabel = { text: string; spoken: string };

export function costLabel(costUsd: number | undefined, unmeasured: number): CostLabel | undefined {
  if (costUsd === undefined && unmeasured <= 0) return undefined;
  const view = money({ usd: costUsd ?? 0, unpriced: 0, unmeasured });
  if (view.none) return { text: view.text, spoken: "cost not measured" };
  return view.atLeast ? { text: `≥ ${view.text}`, spoken: `at least ${view.text}` } : { text: view.text, spoken: view.text };
}

export const STAGE_TITLE: Record<Stage, string> = {
  plan: "Plan", scout: "Scout", build: "Build", integrate: "Integrate", check: "Check", review: "Review", ship: "Ship",
};

export type TrackStep = { stage: Stage; label: string; phase: "reached" | "active" | "todo" };

export function stageTrack(unit: Pick<Unit, "reached" | "active">): TrackStep[] {
  const reached = STAGES.indexOf(unit.reached);
  return STAGES.map((stage, index): TrackStep => ({ stage, label: STAGE_LABEL[stage], phase: stage === unit.active ? "active" : index <= reached ? "reached" : "todo" }));
}

export const trackLabel = (unit: Pick<Unit, "reached" | "active">) => unit.active ? `Stage ${STAGE_LABEL[unit.active]}` : `Reached ${STAGE_LABEL[unit.reached]}`;

export type Monkey = { key: string; agent: Agent; kind: MonkeyKind; fur: number; name: string; status: string; seen: string };
export type FurOrder = ReadonlyMap<string, number>;

export function furOrder(teams: readonly Pick<SwarmTeam, "members">[]): FurOrder {
  const order = new Map<string, number>();
  for (const team of teams) team.members.forEach((member, index) => order.set(member.memberId, index));
  return order;
}

function idFur(id: string): number {
  let sum = 0;
  for (const char of id) sum = (sum + char.charCodeAt(0)) % 9973;
  return sum;
}

export function seenWord(agent: Pick<Agent, "lastActivityAt">, now: number): string {
  if (!agent.lastActivityAt) return "";
  const elapsed = age(agent.lastActivityAt, now);
  return elapsed === "now" ? "active now" : elapsed ? `active ${elapsed} ago` : "";
}

export function toMonkey(agent: Agent, order: FurOrder, now: number): Monkey {
  const orchestrator = agent.role === "MC" || agent.role === "PM";
  return {
    key: agent.id, agent, kind: orchestrator ? "orchestrator" : "member",
    fur: agent.role === "MC" ? 0 : order.get(agent.id) ?? idFur(agent.id),
    name: agent.title.trim() || ROLE_NAME[agent.role], status: STATE_LABEL[agent.state], seen: seenWord(agent, now),
  };
}

export function seatName(monkey: Pick<Monkey, "name" | "kind" | "agent">, room: number): string {
  if (nameFits(monkey.name, room)) return monkey.name;
  if (monkey.kind === "orchestrator") return monkey.agent.role;
  const numbered = /^[a-z][a-z-]*\s+(\d+)$/.exec(monkey.name);
  return numbered ? `${monkey.agent.role} ${numbered[1]}` : monkey.name;
}

export function monkeyLabel(monkey: Monkey): string {
  const { agent } = monkey;
  return [
    monkey.name, ROLE_NAME[agent.role], monkey.status, agent.earlier ? "earlier revision" : "",
    agent.limited ? "provider limit" : "", agent.stalled ? "stalled" : "", monkey.seen,
  ].filter(Boolean).join(", ");
}

export type Fact = { label: string; value: string };

export function monkeyFacts(monkey: Monkey): Fact[] {
  const { agent } = monkey;
  const flags = [agent.earlier ? "earlier revision" : "", agent.limited ? "provider limit" : "", agent.stalled ? "stalled" : "", agent.spinnerOnly ? "spinner only" : ""].filter(Boolean);
  return [
    { label: "Role", value: ROLE_NAME[agent.role] },
    { label: "Status", value: [monkey.status, ...flags].join(" · ") },
    { label: "Title", value: agent.title },
    { label: "Model", value: [agent.model, agent.provider].filter(Boolean).join(" · ") },
    { label: "Cost", value: agent.costUsd === undefined ? "not measured" : costLabel(agent.costUsd, agent.unmeasured)?.text ?? "" },
    { label: "Last activity", value: monkey.seen },
  ].filter(fact => fact.value);
}

export type MonkeyTarget = { kind: "decisions" } | { kind: "session"; id: string };

export function monkeyTarget(agent: Pick<Agent, "state" | "sessionId">, decisionQueue: boolean): MonkeyTarget | undefined {
  if (agent.state !== "needs-you") return undefined;
  if (decisionQueue) return { kind: "decisions" };
  return agent.sessionId ? { kind: "session", id: agent.sessionId } : undefined;
}

const FOLDED_STATES = ["reported", "stopped"] as const satisfies readonly AgentState[];
type FoldedState = typeof FOLDED_STATES[number];

export type Folded = { count: number; states: { state: FoldedState; count: number }[]; roles: { role: RoleCode; count: number }[]; monkeys: Monkey[] };
export type Seating = { seats: Monkey[]; folded?: Folded };

const folds = (monkey: Monkey) => FOLDED_STATES.some(state => state === monkey.agent.state);

export function seating(monkeys: readonly Monkey[]): Seating {
  const active = monkeys.filter(monkey => !folds(monkey));
  const seats = [...active.filter(monkey => monkey.agent.state === "needs-you"), ...active.filter(monkey => monkey.agent.state !== "needs-you")];
  const resting = FOLDED_STATES.flatMap(state => monkeys.filter(monkey => monkey.agent.state === state));
  if (!resting.length) return { seats };
  const roles = new Map<RoleCode, number>();
  for (const monkey of resting) roles.set(monkey.agent.role, (roles.get(monkey.agent.role) ?? 0) + 1);
  return {
    seats,
    folded: {
      count: resting.length,
      states: FOLDED_STATES.map(state => ({ state, count: resting.filter(monkey => monkey.agent.state === state).length })).filter(item => item.count > 0),
      roles: [...roles].map(([role, count]) => ({ role, count })).sort((a, b) => b.count - a.count || a.role.localeCompare(b.role)),
      monkeys: resting,
    },
  };
}

export function foldedLine(folded: Pick<Folded, "states">, separator = " · "): string {
  return folded.states.map(item => `${item.count} ${STATE_LABEL[item.state]}`).join(separator);
}

export function foldedLabel(folded: Folded, open: boolean): string {
  const roles = folded.roles.map(item => `${item.count} ${ROLE_NAME[item.role].toLowerCase()}`).join(", ");
  return `${foldedLine(folded, ", ")}. ${roles}. ${open ? "Hide them" : "Show them"}`;
}

export type TreeNote = { text: string; hot: boolean; icon: "needs-you" | "waiting" };
export type Branch = { key: string; teamId?: string; title?: string; branch?: string; status?: string; track?: TrackStep[]; trackLabel?: string; monkeys: Monkey[]; note?: TreeNote };
export type Tree = {
  key: string;
  kind: Swarm["kind"];
  id: string;
  title: string;
  subtitle: string;
  detail: string;
  cost?: CostLabel;
  boss?: Monkey;
  branches: Branch[];
  waiting: number;
  rank: 0 | 1 | 2;
};
export type TreeContext = { teams: readonly SwarmTeamRow[]; projectName: (id: string) => string; now: number; unread?: ReadonlySet<string> };

const HOLD_LABEL: Record<Hold, string> = { input: TEAM_LABELS["needs-input"], paused: TEAM_LABELS.paused, blocked: TEAM_LABELS.blocked };

export function unitNote(unit: Unit): TreeNote | undefined {
  const text = unit.waitReasons[0]?.summary ?? unit.blockReason ?? (unit.hold ? HOLD_LABEL[unit.hold] : undefined);
  if (!text) return undefined;
  const asks = unit.hold === "input" || unit.waiting > 0;
  return { text, icon: asks ? "needs-you" : "waiting", hot: asks || [...unit.agents, ...unit.side].some(agent => agent.state === "needs-you" || agent.state === "fault") };
}

export function unitMonkeys(unit: Unit, order: FurOrder, now: number): Monkey[] {
  return [...unit.agents, ...unit.side].map(agent => toMonkey(agent, order, now));
}

export function buildTrees(model: SwarmModel, context: TreeContext): Tree[] {
  const order = furOrder(context.teams);
  const branchOf = new Map(context.teams.map(team => [team.id, team.branch]));
  const stage = (unit: Unit) => unit.active ? STAGE_TITLE[unit.active] : trackLabel(unit);
  const unitBranch = (unit: Unit, titled: boolean): Branch => unit.live ? {
    key: unit.id, teamId: unit.id, title: titled ? unit.title : undefined, branch: branchOf.get(unit.id)?.trim() || undefined,
    track: stageTrack(unit), trackLabel: stage(unit), monkeys: unitMonkeys(unit, order, context.now), note: unitNote(unit),
  } : { key: unit.id, teamId: unit.id, title: unit.title, status: TEAM_LABELS[unit.status], monkeys: [] };
  const ghostBranch = (ghost: Ghost): Branch => {
    const state = ghost.status === "blocked" ? "Blocked" : "Queued";
    return { key: ghost.id, title: ghost.title, status: ghost.after.length ? `${state} after ${ghost.after.join(", ")}` : state, monkeys: [] };
  };
  const tree = (swarm: Swarm): Tree => {
    const agents = allAgents(swarm);
    const rank: Tree["rank"] = swarm.waiting > 0 ? 0 : agents.some(agent => agent.state === "fault") ? 1 : 2;
    const base = { key: `${swarm.kind}/${swarm.id}`, kind: swarm.kind, id: swarm.id, cost: costLabel(swarm.costUsd, swarm.unmeasured), waiting: swarm.waiting, rank };
    switch (swarm.kind) {
      case "mission": {
        const unread = context.unread?.has(swarm.id) ?? false;
        return {
          ...base, title: swarm.title, cost: unread ? undefined : base.cost,
          boss: swarm.coordinator ? toMonkey(swarm.coordinator, order, context.now) : undefined,
          subtitle: unread ? "Details unavailable" : "",
          detail: [unread ? "Details unavailable" : "Mission", plural(swarm.units.length, "team"), plural(agents.length, "agent")].join(" · "),
          branches: [...swarm.units.map(unit => unitBranch(unit, true)), ...swarm.ghosts.map(ghostBranch)],
        };
      }
      case "team": {
        const about = swarm.units.flatMap(unit => [context.projectName(unit.projectId), unit.goalCycle === undefined ? "" : `goal cycle ${unit.goalCycle}`, unit.live ? stage(unit) : ""]).filter(Boolean);
        return {
          ...base, title: swarm.title,
          subtitle: about.join(" · "),
          detail: [...about, plural(agents.length, "agent")].join(" · "),
          branches: swarm.units.map(unit => unitBranch(unit, false)),
        };
      }
      case "solo":
        return { ...base, title: "Solo sessions", subtitle: "", detail: plural(agents.length, "session"), branches: [{ key: "solo", monkeys: swarm.loose.map(agent => toMonkey(agent, order, context.now)) }] };
    }
  };
  return model.live.map(tree).sort((a, b) => a.rank - b.rank);
}

export const treeMonkeys = (tree: Tree): Monkey[] => [...(tree.boss ? [tree.boss] : []), ...tree.branches.flatMap(branch => branch.monkeys)];

const STRIP: AgentState[] = ["needs-you", "fault", "in-review", "working", "waiting", "queued", "reported", "stopped"];
const ALWAYS_COUNTED: AgentState[] = ["needs-you", "working"];

export type StateCount = { state: AgentState; label: string; count: number };

export function stateCounts(model: SwarmModel): StateCount[] {
  return STRIP.map(state => ({ state, label: STATE_LABEL[state], count: model.totals.byState[state] }))
    .filter(item => item.count > 0 || ALWAYS_COUNTED.includes(item.state));
}

export function swarmSummary(model: SwarmModel): string {
  const { agents, waitingOnPerson } = model.totals;
  return [plural(agents, "agent"), waitingOnPerson ? `${waitingOnPerson} waiting on ${model.waitsOn}` : ""].filter(Boolean).join(" · ");
}

export const showsTotals = (view: SwarmView): boolean => view === "current" || view === "last-known";

export function heroLine(view: SwarmView, model: SwarmModel): string {
  switch (view) {
    case "reading": return "Reading the swarm…";
    case "missing": return "Some data is unavailable.";
    case "last-known": return `${swarmSummary(model)} · last known`;
    case "current": return swarmSummary(model);
  }
}

export function emptyLine(view: SwarmView): string | undefined {
  switch (view) {
    case "reading": return undefined;
    case "missing": return "Agents may be running on this machine.";
    case "last-known": return "No agents in the last known data.";
    case "current": return "No agents are running on this machine.";
  }
}

export type RowTone = "hot" | "live" | "calm";
export type SwarmRow = {
  key: string;
  kind: "mission" | "team" | "goal" | "routine";
  title: string;
  detail: string;
  tone: RowTone;
  open?: { kind: "mission" | "team" | "goal"; id: string };
};

export function heldRows(model: SwarmModel): SwarmRow[] {
  return model.held.map((mission): SwarmRow => ({
    key: mission.id, kind: "mission", title: mission.title,
    detail: [missionStatusLabel(mission.status, mission.stopReason), mission.waiting ? `${mission.waiting} waiting on ${model.waitsOn}` : "", costLabel(mission.costUsd, mission.unmeasured)?.spoken].filter(Boolean).join(" · "),
    tone: "hot", open: { kind: "mission", id: mission.id },
  }));
}

export function quietRows(model: SwarmModel, now: number): SwarmRow[] {
  return model.quiet.map((unit): SwarmRow => ({
    key: unit.id, kind: "team", title: unit.title, detail: [TEAM_LABELS[unit.status], age(unit.lastActivityAt, now)].filter(Boolean).join(" · "),
    tone: unit.hold ? "hot" : "calm", open: { kind: "team", id: unit.id },
  }));
}

export function goalRows(goals: readonly ProductGoal[]): SwarmRow[] {
  return goals.map(goal => ({ goal, group: goalGroup(goal) }))
    .filter(({ group }) => group !== "closed")
    .sort((a, b) => Number(b.group === "attention") - Number(a.group === "attention") || b.goal.updatedAt.localeCompare(a.goal.updatedAt))
    .map(({ goal, group }): SwarmRow => ({
      key: goal.id, kind: "goal", title: goal.title,
      detail: [goal.standing ? `Standing · ${every(goal.standing.cadenceMinutes)}` : "", GOAL_LABELS[goal.status], goal.cycles.length ? plural(cyclesRun(goal), "cycle") : ""].filter(Boolean).join(" · "),
      tone: group === "attention" ? "hot" : group === "active" ? "live" : "calm",
      open: { kind: "goal", id: goal.id },
    }));
}

const ROUTINE_TONE = { blocked: "hot", running: "live", scheduled: "calm", paused: "calm" } as const;
const ROUTINE_ORDER: RowTone[] = ["hot", "live", "calm"];

export function routineRows(routines: readonly SwarmRoutine[], formatTime: (iso: string) => string = shortDate): SwarmRow[] {
  return routines.flatMap(routine => {
    const { status } = routine;
    if (status === "completed" || status === "cancelled" || status === "expired") return [];
    const started = `${routine.occurrences.length} of ${routine.maxOccurrences} runs started`;
    const pace = every(routine.intervalMinutes);
    const detail = status === "blocked" ? ["Blocked", routine.reason ?? "", started]
      : status === "scheduled" ? ["Scheduled", pace, `next ${formatTime(routine.nextRunAt)}`, started]
        : [status === "running" ? "Running" : "Paused", pace, started];
    const goalId = routine.activeGoalId ?? routine.occurrences[routine.occurrences.length - 1]?.goalId;
    const row: SwarmRow = {
      key: routine.id, kind: "routine", title: routine.goal.title, detail: detail.filter(Boolean).join(" · "), tone: ROUTINE_TONE[status],
      open: goalId ? { kind: "goal", id: goalId } : undefined,
    };
    return [{ row, nextRunAt: routine.nextRunAt }];
  }).sort((a, b) => ROUTINE_ORDER.indexOf(a.row.tone) - ROUTINE_ORDER.indexOf(b.row.tone) || a.nextRunAt.localeCompare(b.nextRunAt))
    .map(item => item.row);
}
