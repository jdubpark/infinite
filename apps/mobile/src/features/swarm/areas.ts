import type { Agent, SwarmModel, Unit } from "@infinite/attention/swarm";
import { furOrder, toMonkey, type Monkey, type SwarmTeamRow } from "./model";

export type CodeMap =
  | { state: "ready"; lane: string; head: string; builtAt: string;
      areas: { id: string; files: number; symbols: number }[];
      links: { source: string; target: string; weight: number }[];
      truncated: { areas: boolean; links: boolean } }
  | { state: "disabled" }
  | { state: "unavailable"; reason: "none-built" | "too-large" };
export type FileTouch = { path: string; reads: number; edits: number; lastAt: string };
export type SessionTouches = { sessionId: string; observable: boolean; complete: boolean; graphQueries: number; files: FileTouch[]; truncated: boolean };
export type TeamTouches = { teamId: string; revision: number; members: (SessionTouches & { memberId: string })[] };

export const TOUCH_KINDS = ["edit", "read", "planned", "integrated"] as const;
export type TouchKind = typeof TOUCH_KINDS[number];
export const TOUCH_WORD: Record<TouchKind, string> = { edit: "edited", read: "read", planned: "planned", integrated: "integrated" };

export type AreaAgent = { monkey: Monkey; touches: Partial<Record<TouchKind, number>> };
export type AreaRow = { id: string; projectId: string; path: string; files?: number; symbols?: number; agents: AreaAgent[]; weight: number; hot: boolean };
export type MapState = "ready" | "off" | "none-built" | "too-large" | "unread";
export type AreaProject = { id: string; name: string; map: MapState; byPath: ReadonlyMap<string, AreaRow>; rows: AreaRow[]; more: number };
export type CodeAreas = { projects: AreaProject[]; touching: number; unobserved: number };
export type AreaLink = { id: string; path: string; weight: number; agents: number };
export type AreaFocus = { id: string; projectId: string; project: string; path: string; files?: number; symbols?: number; agents: AreaAgent[]; links: AreaLink[] };

export type AreaInput = {
  model: SwarmModel;
  teams: readonly SwarmTeamRow[];
  maps: Readonly<Record<string, CodeMap | undefined>>;
  touches: Readonly<Record<string, SessionTouches | undefined>>;
  projectName: (id: string) => string;
  now: number;
  limit?: number;
};

export const AREA_LIMIT = 30;
const LINK_LIMIT = 8;

export const areaId = (projectId: string, path: string) => `${projectId}:${path}`;

export function areaOf(path: string, areas: ReadonlySet<string> | undefined): string {
  const dirs = path.split("/").slice(0, -1);
  if (!areas) return dirs.slice(0, 2).join("/") || ".";
  for (let depth = dirs.length; depth >= 1; depth--) {
    const candidate = dirs.slice(0, depth).join("/");
    if (areas.has(candidate)) return candidate;
  }
  return ".";
}

export function areaOfOwned(path: string, areas: ReadonlySet<string> | undefined): string {
  const clean = path.replace(/\/+$/, "");
  if (areas) return areaOf(`${clean}/_`, areas);
  const isFile = /\.[A-Za-z0-9]{1,8}$/.test(clean.split("/").pop() ?? "");
  return areaOf(isFile ? clean : `${clean}/_`, undefined);
}

const usablePath = (path: string) => path.length > 0 && !path.startsWith("/") && !path.split("/").includes("..") && !path.includes("\0");

type Placed = { agent: Agent; unit?: Unit };

function placed(model: SwarmModel): Placed[] {
  const seen = new Set<string>();
  const list: Placed[] = [];
  const put = (agent: Agent, unit?: Unit) => {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    list.push({ agent, unit });
  };
  for (const swarm of model.live) {
    if (swarm.kind === "solo") { for (const agent of swarm.loose) put(agent); continue; }
    if (swarm.kind === "mission" && swarm.coordinator) put(swarm.coordinator);
    for (const unit of swarm.units) if (unit.live) for (const agent of [...unit.agents, ...unit.side]) put(agent, unit);
  }
  return list;
}

export function contextPlan(model: SwarmModel): { projects: string[]; teams: string[]; sessions: string[] } {
  const projects = new Set<string>();
  const teams = new Set<string>();
  const sessions = new Set<string>();
  for (const swarm of model.live) {
    if (swarm.kind === "solo") {
      for (const agent of swarm.loose) {
        sessions.add(agent.sessionId ?? agent.id);
        if (agent.projectId) projects.add(agent.projectId);
      }
      continue;
    }
    if (swarm.kind === "mission" && swarm.coordinator?.sessionId) sessions.add(swarm.coordinator.sessionId);
    for (const unit of swarm.units) {
      if (!unit.live) continue;
      projects.add(unit.projectId);
      teams.add(unit.id);
    }
  }
  return { projects: [...projects].sort(), teams: [...teams].sort(), sessions: [...sessions].sort() };
}

export function nextBatch<T>(items: readonly T[], offset: number, size: number): { batch: T[]; offset: number } {
  if (items.length <= size) return { batch: [...items], offset: 0 };
  const start = offset % items.length;
  return { batch: Array.from({ length: size }, (_, index) => items[(start + index) % items.length]!), offset: (start + size) % items.length };
}

export function teamTouches(teams: readonly (TeamTouches | undefined)[]): Record<string, SessionTouches> {
  const all: Record<string, SessionTouches> = {};
  for (const team of teams) for (const member of team?.members ?? []) all[member.sessionId] = member;
  return all;
}

const readyMap = (maps: AreaInput["maps"], projectId: string) => {
  const map = maps[projectId];
  return map?.state === "ready" ? map : undefined;
};

function mapState(map: CodeMap | undefined): MapState {
  if (!map) return "unread";
  if (map.state === "ready") return "ready";
  if (map.state === "disabled") return "off";
  return map.reason;
}

type Building = { row: AreaRow; byAgent: Map<string, AreaAgent> };

export function codeAreas(input: AreaInput): CodeAreas {
  const { model, maps, touches, now } = input;
  const order = furOrder(input.teams);
  const limit = input.limit ?? AREA_LIMIT;
  const areaSets = new Map<string, ReadonlySet<string> | undefined>();
  const areaSet = (projectId: string) => {
    if (!areaSets.has(projectId)) areaSets.set(projectId, readyMap(maps, projectId) ? new Set(readyMap(maps, projectId)!.areas.map(area => area.id)) : undefined);
    return areaSets.get(projectId);
  };
  const building = new Map<string, Building>();
  const touchingAgents = new Set<string>();
  let unobserved = 0;
  const touch = (kind: TouchKind, agent: Agent, path: string, weight: number) => {
    if (!agent.projectId || !usablePath(path) || weight <= 0) return;
    const areaPath = kind === "planned" ? areaOfOwned(path, areaSet(agent.projectId)) : areaOf(path, areaSet(agent.projectId));
    const id = areaId(agent.projectId, areaPath);
    let entry = building.get(id);
    if (!entry) {
      const known = readyMap(maps, agent.projectId)?.areas.find(area => area.id === areaPath);
      entry = { row: { id, projectId: agent.projectId, path: areaPath, files: known?.files, symbols: known?.symbols, agents: [], weight: 0, hot: false }, byAgent: new Map() };
      building.set(id, entry);
    }
    let member = entry.byAgent.get(agent.id);
    if (!member) {
      member = { monkey: toMonkey(agent, order, now), touches: {} };
      entry.byAgent.set(agent.id, member);
      entry.row.agents.push(member);
    }
    member.touches[kind] = (member.touches[kind] ?? 0) + weight;
    entry.row.weight += weight;
    entry.row.hot ||= agent.state === "needs-you" || agent.state === "fault";
    touchingAgents.add(agent.id);
  };
  for (const { agent, unit } of placed(model)) {
    for (const task of unit?.tasks.filter(item => item.memberId === agent.id) ?? []) {
      for (const path of task.paths) touch("planned", agent, path, 1);
      for (const path of task.changedPaths?.paths ?? []) touch("integrated", agent, path, 1);
    }
    const observed = touches[agent.sessionId ?? agent.id];
    if (!agent.observable || observed?.observable !== true) { unobserved++; continue; }
    for (const file of observed.files) {
      touch("read", agent, file.path, file.reads);
      touch("edit", agent, file.path, file.edits);
    }
  }
  const projectIds = new Set<string>(contextPlan(model).projects);
  for (const entry of building.values()) projectIds.add(entry.row.projectId);
  const byScore = (a: AreaRow, b: AreaRow) => Number(b.hot) - Number(a.hot) || b.agents.length - a.agents.length || b.weight - a.weight || a.path.localeCompare(b.path);
  const projects = [...projectIds].filter(Boolean).map((id): AreaProject => {
    const rows = [...building.values()].map(entry => entry.row).filter(row => row.projectId === id).sort(byScore);
    for (const row of rows) row.agents.sort((a, b) => total(b) - total(a) || a.monkey.name.localeCompare(b.monkey.name));
    const byPath = new Map(rows.map(row => [row.path, row]));
    return { id, name: input.projectName(id), map: mapState(maps[id]), byPath, rows: rows.slice(0, limit), more: Math.max(0, rows.length - limit) };
  }).sort((a, b) => agentsIn(b) - agentsIn(a) || a.name.localeCompare(b.name));
  return { projects, touching: touchingAgents.size, unobserved };
}

const total = (agent: AreaAgent) => TOUCH_KINDS.reduce((sum, kind) => sum + (agent.touches[kind] ?? 0), 0);
const agentsIn = (project: AreaProject) => new Set([...project.byPath.values()].flatMap(row => row.agents.map(agent => agent.monkey.key))).size;

export function areaFocus(areas: CodeAreas, maps: AreaInput["maps"], id: string): AreaFocus | undefined {
  const project = areas.projects.find(item => id.startsWith(`${item.id}:`));
  if (!project) return undefined;
  const path = id.slice(project.id.length + 1);
  const row = project.byPath.get(path);
  const map = readyMap(maps, project.id);
  const known = map?.areas.find(area => area.id === path);
  if (!row && !known) return undefined;
  const weights = new Map<string, number>();
  for (const link of map?.links ?? []) {
    const other = link.source === path ? link.target : link.target === path ? link.source : undefined;
    if (other === undefined || other === path) continue;
    weights.set(other, (weights.get(other) ?? 0) + link.weight);
  }
  const links = [...weights].map(([other, weight]): AreaLink => ({
    id: areaId(project.id, other), path: other, weight, agents: project.byPath.get(other)?.agents.length ?? 0,
  })).sort((a, b) => b.agents - a.agents || b.weight - a.weight || a.path.localeCompare(b.path)).slice(0, LINK_LIMIT);
  return {
    id, projectId: project.id, project: project.name, path,
    files: row?.files ?? known?.files, symbols: row?.symbols ?? known?.symbols, agents: row?.agents ?? [], links,
  };
}

export function touchWords(touches: AreaAgent["touches"]): string {
  return TOUCH_KINDS.flatMap(kind => touches[kind] ? [`${TOUCH_WORD[kind]} ${touches[kind]}`] : []).join(" · ");
}

export function rowKinds(row: Pick<AreaRow, "agents">): TouchKind[] {
  return TOUCH_KINDS.filter(kind => row.agents.some(agent => agent.touches[kind]));
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function rowDetail(row: AreaRow): string {
  return [plural(row.agents.length, "agent"), rowKinds(row).map(kind => TOUCH_WORD[kind]).join(", "), row.symbols === undefined ? "" : plural(row.symbols, "symbol")].filter(Boolean).join(" · ");
}

export const MAP_NOTE: Record<Exclude<MapState, "ready">, string> = {
  off: "The code map is off for this project.",
  "none-built": "No code map is built for this project yet.",
  "too-large": "This project is too large for a code map.",
  unread: "",
};

export function areasLine(areas: CodeAreas): string {
  const rows = areas.projects.reduce((sum, project) => sum + project.rows.length + project.more, 0);
  if (!rows) return "No planned or observed file activity yet.";
  return `${plural(rows, "code area")} touched by ${plural(areas.touching, "agent")}`;
}

export function areaStatus(areas: CodeAreas, reading: boolean) {
  const pending = "Reading code context…";
  return {
    heading: reading ? pending : areasLine(areas),
    emptyProject: reading ? undefined : "No touched areas in this project yet.",
    emptyFocus: reading ? pending : "No agent touches this area",
  };
}
