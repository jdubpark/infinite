import { urgencyOf, type Agent, type Swarm, type SwarmModel, type Unit } from "@infinite/attention/swarm";
import type { SelectedTarget, WorkbenchState } from "../state/types.js";

export interface SwarmTouches {
  readonly sessionId: string;
  readonly observable: boolean;
  readonly complete: boolean;
  readonly files: readonly { readonly path: string; readonly reads: number; readonly edits: number }[];
}

export interface SwarmContext {
  readonly areas: Readonly<Record<string, ReadonlySet<string>>>;
  readonly touches: Readonly<Record<string, SwarmTouches>>;
  readonly problem?: string;
}

export interface SwarmViewData {
  readonly model?: SwarmModel;
  readonly context?: SwarmContext;
}

export interface SwarmRow {
  readonly key: string;
  readonly target: SelectedTarget;
  readonly parent?: string;
  readonly title: string;
  readonly detail: string;
  readonly agents: readonly Agent[];
  readonly unit?: Unit;
  readonly waiting: number;
  readonly note?: string;
  readonly costUsd?: number;
  readonly unmeasured: number;
}

const words = (status: string) => status.replaceAll("-", " ");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const needsYou = (agents: readonly Agent[]) => agents.filter(agent => agent.state === "needs-you").length;

export function projectFilter(state: WorkbenchState): (...repositories: (string | undefined)[]) => boolean {
  const filterId = state.board.projectFilterId;
  const members: readonly (string | undefined)[] = state.projects.find(project => project.id === filterId)?.repoProjectIds ?? [filterId ?? undefined];
  return (...repositories) => !filterId || repositories.some(id => id !== undefined && members.includes(id));
}

export function shownSwarms(state: WorkbenchState, model: SwarmModel): Swarm[] {
  const inProject = projectFilter(state);
  return model.live.flatMap((swarm): Swarm[] => {
    if (swarm.kind === "solo") {
      const loose = swarm.loose.filter(agent => inProject(agent.projectId));
      return loose.length > 0 ? [{ ...swarm, loose }] : [];
    }
    return inProject(...swarm.units.map(unit => unit.projectId), ...(swarm.kind === "mission" ? swarm.repoProjectIds : [])) ? [swarm] : [];
  });
}

function unitRow(unit: Unit, parent?: string): SwarmRow {
  const agents = [...unit.agents, ...unit.side];
  return {
    key: `team:${unit.id}`, target: { kind: "team", ids: [unit.id] }, parent, title: unit.title, detail: words(unit.terminal ?? unit.status), agents, unit,
    waiting: unit.waiting + needsYou(agents), note: unit.waitReasons[0]?.summary ?? unit.blockReason,
    costUsd: unit.costUsd, unmeasured: unit.unmeasured,
  };
}

function rowsOf(swarm: Swarm): SwarmRow[] {
  if (swarm.kind === "team") return swarm.units.map(unit => unitRow(unit));
  if (swarm.kind === "solo") {
    const measured = swarm.loose.flatMap(agent => agent.costUsd ?? []);
    return [{
      key: swarm.loose.length === 1 ? `session:${swarm.loose[0]!.id}` : "solo", target: { kind: "session", ids: swarm.loose.map(agent => agent.id) }, title: "Solo sessions", detail: plural(swarm.loose.length, "session"), agents: swarm.loose, waiting: needsYou(swarm.loose),
      costUsd: measured.length > 0 ? measured.reduce((sum, cost) => sum + cost, 0) : undefined, unmeasured: swarm.loose.reduce((sum, agent) => sum + agent.unmeasured, 0),
    }];
  }
  const key = `mission:${swarm.id}`;
  const units = swarm.units.map(unit => unitRow(unit, key));
  const queued = swarm.ghosts.map(ghost => `${ghost.title} (${ghost.status}${ghost.after.length > 0 ? ` after ${ghost.after.join(", ")}` : ""})`);
  return [{
    key, target: { kind: "mission", ids: [swarm.id] }, title: swarm.title, detail: `mission, ${plural(units.length, "team")}`, agents: swarm.coordinator ? [swarm.coordinator] : [],
    waiting: swarm.waiting - units.reduce((sum, unit) => sum + unit.waiting, 0), note: queued.length > 0 ? `next: ${queued.join(", ")}` : undefined,
    costUsd: swarm.costUsd, unmeasured: swarm.unmeasured,
  }, ...units];
}

export function swarmRows(state: WorkbenchState, model: SwarmModel): SwarmRow[] {
  const inProject = projectFilter(state);
  const live = shownSwarms(state, model).map(rowsOf).map(rows => ({
    rows, urgency: Math.min(...rows.map(({ agents, waiting, unit }) => urgencyOf({ agents, waiting, blocked: unit?.hold === "blocked" }))),
  }));
  const held = model.held.filter(mission => inProject(...mission.repoProjectIds)).map(({ id, title, status, stopReason, waiting, costUsd, unmeasured }) => ({
    rows: [{
      key: `mission:${id}`, target: { kind: "mission", ids: [id] }, title, detail: `mission, ${stopReason === "deadline" ? "stopped at time limit" : words(status)}`,
      agents: [], waiting, costUsd, unmeasured,
    } satisfies SwarmRow],
    urgency: urgencyOf({ agents: [], waiting: status === "needs-input" ? 1 : waiting, blocked: status === "blocked" }),
  }));
  const { snapshot, projectFilterId } = state.board;
  const goals = snapshot.items.filter(({ kind, column, groupId }) =>
    kind === "goal" && ["needs-input", "working"].includes(column) && (!projectFilterId || groupId === projectFilterId)).map(({ id, title, status, detail }) => ({
    rows: [{
      key: `goal:${id}`, target: { kind: "goal", ids: [id] }, title, detail: `goal, ${words(status)}`, note: detail, agents: [], waiting: 0, unmeasured: 0,
    } satisfies SwarmRow],
    urgency: urgencyOf({ agents: [], waiting: status === "needs-input" ? 1 : 0, blocked: status === "blocked" }),
  }));
  return [...live, ...held, ...goals].sort((a, b) => a.urgency - b.urgency).flatMap(({ rows }) => rows);
}

export function quietRuns(state: WorkbenchState, model: SwarmModel): number {
  const inProject = projectFilter(state);
  const older = state.board.projectFilterId ? 0 : model.quietOlder;
  return model.quiet.filter(unit => inProject(unit.projectId)).length + older;
}

export function selectedSwarmRow(state: WorkbenchState, rows: readonly SwarmRow[]): SwarmRow | undefined {
  return rows.find(row => row.key === state.swarm.selectedUnitKey) ?? rows[0];
}
