import {
  allAgents, ROLE_NAME, STAGES, STAGE_LABEL, STATE_LABEL,
  type Agent, type AgentState, type Ghost, type Hold, type Stage, type Swarm, type SwarmModel, type SwarmSession, type Unit,
} from "@infinite/attention/swarm";
import type { SessionRow } from "../../api/client";
import { age } from "../../status";
import { missionStatusLabel } from "../board/model";
import { money } from "../cost/model";
import { GOAL_LABELS, goalGroup, shortDate, TEAM_LABELS, type ProductGoal } from "../teams/model";
import { beeFlaps } from "./look";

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

export type TrackStep = { stage: Stage; label: string; phase: "reached" | "active" | "todo" };

export function stageTrack(unit: Pick<Unit, "reached" | "active">): TrackStep[] {
  const reached = STAGES.indexOf(unit.reached);
  return STAGES.map((stage, index): TrackStep => ({ stage, label: STAGE_LABEL[stage], phase: stage === unit.active ? "active" : index <= reached ? "reached" : "todo" }));
}

export function stateWords(state: AgentState): string {
  return state === "reported" ? "reported (agent report)" : STATE_LABEL[state];
}

export function beeLabel(agent: Agent): string {
  return [
    ROLE_NAME[agent.role], stateWords(agent.state), agent.title, agent.earlier ? "earlier revision" : "",
    agent.limited ? "provider limit" : "", agent.stalled ? "stalled" : "", agent.spinnerOnly ? "spinner only" : "",
  ].filter(Boolean).join(", ");
}

export type BeeTarget = { kind: "decisions" } | { kind: "session"; id: string };

export function beeTarget(agent: Pick<Agent, "state" | "role" | "sessionId">, decisionQueue: boolean): BeeTarget | undefined {
  if (agent.state === "needs-you" && decisionQueue) return { kind: "decisions" };
  if ((agent.state === "needs-you" || agent.role === "SO") && agent.sessionId) return { kind: "session", id: agent.sessionId };
  return undefined;
}

export type HiveNote = { text: string; hot: boolean };
export type HiveSection = { key: string; title?: string; status?: string; track?: TrackStep[]; trackLabel?: string; bees: Agent[]; note?: HiveNote };
export type Hive = {
  key: string;
  kind: Swarm["kind"];
  id: string;
  title: string;
  detail: string;
  cost?: CostLabel;
  queen?: Agent;
  sections: HiveSection[];
  waiting: number;
  rank: 0 | 1 | 2;
};

const HOLD_LABEL: Record<Hold, string> = { input: TEAM_LABELS["needs-input"], paused: TEAM_LABELS.paused, blocked: TEAM_LABELS.blocked };

function unitSection(unit: Unit, titled: boolean): HiveSection {
  if (!unit.live) return { key: unit.id, title: unit.title, status: TEAM_LABELS[unit.status], bees: [] };
  const bees = [...unit.agents, ...unit.side];
  const text = unit.waitReasons[0]?.summary ?? (unit.hold ? HOLD_LABEL[unit.hold] : undefined);
  const hot = unit.hold === "input" || bees.some(bee => bee.state === "needs-you" || bee.state === "fault");
  return {
    key: unit.id,
    title: titled ? unit.title : undefined,
    track: stageTrack(unit),
    trackLabel: unit.active ? `Stage ${STAGE_LABEL[unit.active]}` : `Reached ${STAGE_LABEL[unit.reached]}`,
    bees,
    note: text ? { text, hot } : undefined,
  };
}

function ghostSection(ghost: Ghost): HiveSection {
  const state = ghost.status === "blocked" ? "Blocked" : "Queued";
  return { key: ghost.id, title: ghost.title, status: ghost.after.length ? `${state} after ${ghost.after.join(", ")}` : state, bees: [] };
}

function hive(swarm: Swarm, projectName: (id: string) => string): Hive {
  const bees = allAgents(swarm);
  const rank: Hive["rank"] = swarm.waiting > 0 ? 0 : bees.some(bee => bee.state === "fault") ? 1 : 2;
  const base = { key: `${swarm.kind}/${swarm.id}`, kind: swarm.kind, id: swarm.id, cost: costLabel(swarm.costUsd, swarm.unmeasured), waiting: swarm.waiting, rank };
  switch (swarm.kind) {
    case "mission":
      return {
        ...base, title: swarm.title, queen: swarm.coordinator,
        detail: ["Mission", plural(swarm.units.length, "team"), plural(bees.length, "agent")].join(" · "),
        sections: [...swarm.units.map(unit => unitSection(unit, true)), ...swarm.ghosts.map(ghostSection)],
      };
    case "team": {
      const about = swarm.units.flatMap(unit => [projectName(unit.projectId), unit.goalCycle === undefined ? "" : `goal cycle ${unit.goalCycle}`]);
      return {
        ...base, title: swarm.title,
        detail: [...about, plural(bees.length, "agent")].filter(Boolean).join(" · "),
        sections: swarm.units.map(unit => unitSection(unit, false)),
      };
    }
    case "solo":
      return { ...base, title: "Solo sessions", detail: plural(bees.length, "session"), sections: [{ key: "solo", bees: swarm.loose }] };
  }
}

export function buildHives(model: SwarmModel, projectName: (id: string) => string): Hive[] {
  return model.live.map(swarm => hive(swarm, projectName)).sort((a, b) => a.rank - b.rank);
}

export function anyFlapping(model: SwarmModel): boolean {
  return model.live.some(swarm => allAgents(swarm).some(beeFlaps));
}

const STRIP: AgentState[] = ["needs-you", "fault", "in-review", "working", "waiting", "queued", "reported", "stopped"];
const ALWAYS_COUNTED: AgentState[] = ["needs-you", "working"];

export type StateCount = { state: AgentState; label: string; count: number };

export function stateCounts(model: SwarmModel): StateCount[] {
  return STRIP.map(state => ({ state, label: STATE_LABEL[state], count: model.totals.byState[state] }))
    .filter(item => item.count > 0 || ALWAYS_COUNTED.includes(item.state));
}

export function swarmSummary(model: SwarmModel): string {
  const { agents, waitingOnPerson } = model.totals;
  return [plural(agents, "agent"), waitingOnPerson ? `${waitingOnPerson} waiting on you` : ""].filter(Boolean).join(" · ");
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
    key: mission.id, kind: "mission", title: mission.title, detail: missionStatusLabel(mission.status, mission.stopReason),
    tone: "hot", open: { kind: "mission", id: mission.id },
  }));
}

export function quietRows(model: SwarmModel, now: number): SwarmRow[] {
  return model.quiet.map((unit): SwarmRow => ({
    key: unit.id, kind: "team", title: unit.title, detail: [TEAM_LABELS[unit.status], age(unit.lastActivityAt, now)].filter(Boolean).join(" · "),
    tone: unit.hold ? "hot" : "calm", open: { kind: "team", id: unit.id },
  }));
}

function every(minutes: number): string {
  if (minutes % 1440 === 0) return `every ${minutes / 1440} d`;
  if (minutes % 60 === 0) return `every ${minutes / 60} h`;
  return `every ${minutes} min`;
}

export function goalRows(goals: readonly ProductGoal[]): SwarmRow[] {
  return goals.map(goal => ({ goal, group: goalGroup(goal) }))
    .filter(({ group }) => group !== "closed")
    .sort((a, b) => Number(b.group === "attention") - Number(a.group === "attention") || b.goal.updatedAt.localeCompare(a.goal.updatedAt))
    .map(({ goal, group }): SwarmRow => ({
      key: goal.id, kind: "goal", title: goal.title,
      detail: [goal.standing ? `Standing · ${every(goal.standing.cadenceMinutes)}` : "", GOAL_LABELS[goal.status], goal.cycles.length ? plural(goal.cycles.length, "cycle") : ""].filter(Boolean).join(" · "),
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
