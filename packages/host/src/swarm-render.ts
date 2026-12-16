import {
  ROLE_NAME, STAGES, STAGE_LABEL, STATE_LABEL,
  type Agent, type AgentState, type Ghost, type Hold, type RoleCode, type Stage, type SwarmMission, type SwarmModel, type SwarmTeam,
  type TeamSwarm, type Terminal, type Unit,
} from "@infinite/attention/swarm";
import { formatUsd } from "./usage.js";

export type ColorDepth = "none" | "256" | "truecolor";
type Rgb = readonly [number, number, number];
type Span = { text: string; plain?: string; fg?: Rgb; bg?: Rgb; bold?: boolean; dim?: boolean };
type Line = Span[];

type DecisionText = { question?: string };
export type SwarmTeamRecord = Omit<SwarmTeam, "decisions"> & {
  decisions: (SwarmTeam["decisions"][number] & DecisionText)[];
  linear?: { issue?: { identifier?: string } };
};
export type SwarmMissionRecord = Omit<SwarmMission, "decisions"> & {
  decisions: (SwarmMission["decisions"][number] & DecisionText)[];
  reason?: string;
};
export type SwarmGoalRecord = {
  id: string; title: string; status: string; standing?: unknown; activeTeamId?: string; nextCycleAt?: string;
  cycles: readonly unknown[]; reason?: string;
};
export type SwarmRoutineRecord = {
  id: string; status: string; goal: { title: string }; maxOccurrences: number; nextRunAt: string;
  occurrences: readonly { goalId: string; startedAt: string; endedAt?: string }[]; activeGoalId?: string; reason?: string;
};
export type SwarmSnapshot = {
  model: SwarmModel;
  teams: SwarmTeamRecord[];
  missions: SwarmMissionRecord[];
  goals: SwarmGoalRecord[];
  routines: SwarmRoutineRecord[];
  cpuPercent?: number | null;
};

export type SwarmDecision = { owner: "mission" | "team"; ownerId: string; decisionId: string; question: string };
export type SwarmRow = {
  key: string;
  kind: "mission" | "team" | "solo" | "goal" | "routine";
  id: string;
  tag?: string;
  title: string;
  facts: string[];
  lead: Agent[];
  units: Unit[];
  nested: boolean;
  ghosts: Ghost[];
  costUsd?: number;
  unmeasured: number;
  urgency: 0 | 1 | 2;
  note?: string;
  decision?: SwarmDecision;
  open?: { kind: "mission" | "team"; id: string };
};
type Draft = Omit<SwarmRow, "urgency" | "note" | "decision"> & { waiting: number; ask?: SwarmDecision; blocked?: boolean; quiet?: string };

export type SwarmAnswerPanel = { title: string; question: string; options: string[]; recommendation?: string; composer: string; sending: boolean };
export type SwarmFrameOptions = {
  width: number;
  height?: number;
  color: ColorDepth;
  now: number;
  tick?: number;
  animate?: boolean;
  interactive?: boolean;
  selected?: string;
  notice?: string;
  answer?: SwarmAnswerPanel;
};
type Frame = { width: number; color: ColorDepth; tick: number; animate: boolean; interactive: boolean };

const INK: Rgb = [30, 20, 0];
const AMBER: Rgb = [255, 196, 0];
const ROSE: Rgb = [255, 82, 110];
const LEAF: Rgb = [90, 220, 140];
const SLATE: Rgb = [150, 150, 170];
const HONEY: Rgb = [255, 200, 60];
const PETAL: Rgb = [255, 160, 200];

const STATE_LOOK: Record<AgentState, { body: Rgb; ink: Rgb; faces: readonly [string, string] }> = {
  working: { body: AMBER, ink: INK, faces: ["•ᴗ•", "•◡•"] },
  "needs-you": { body: ROSE, ink: INK, faces: ["°o°", "°O°"] },
  "in-review": { body: [120, 170, 255], ink: INK, faces: ["•_•", "•‿•"] },
  waiting: { body: SLATE, ink: INK, faces: ["-_-", "-.-"] },
  queued: { body: [110, 110, 125], ink: INK, faces: ["·_·", "·_·"] },
  reported: { body: LEAF, ink: INK, faces: ["^‿^", "^◡^"] },
  stopped: { body: [70, 70, 84], ink: [190, 190, 205], faces: ["u_u", "u_u"] },
  fault: { body: [200, 70, 70], ink: INK, faces: ["×_×", "×_×"] },
};
const LEGEND: AgentState[] = ["working", "needs-you", "in-review", "waiting", "queued", "reported", "stopped", "fault"];
const ROLE_COLOR: Record<RoleCode, Rgb> = {
  PM: [255, 140, 60], IC: [255, 210, 80], SC: [120, 220, 255], IM: [180, 230, 90], IN: [120, 255, 190], RV: [190, 130, 255],
  EV: [150, 150, 255], DL: [255, 120, 200], PR: [255, 170, 170], MC: [255, 255, 255], SO: [200, 200, 215],
};
const GLYPH: Record<SwarmRow["kind"], string> = { mission: "⬢", team: "⬡", solo: "◇", goal: "◎", routine: "↻" };
const FLOWERS = ["✿", "❀", "✾", "❁"];
const HOLD_WORDS: Record<Hold, string> = { input: "needs input", paused: "paused", blocked: "blocked" };
const TERMINAL_WORDS: Record<Terminal, string> = {
  "review-ready": "review ready", "merge-reported": "merge reported (agent report)", "no-change": "no change", cancelled: "cancelled",
};
const GOAL_OPEN = new Set(["running", "needs-input", "paused", "blocked", "ready-for-review"]);
const ROUTINE_OPEN = new Set(["scheduled", "running", "paused", "blocked"]);
const BEE_CELLS = 9;
const RULE_CELLS = 72;

export const clean = (value: unknown) => String(value ?? "")
  .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
  .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
  .replace(/ {2,}/g, " ")
  .trim();
const words = (status: string) => clean(status).replaceAll("-", " ");
const blank = (count: number): Span => ({ text: " ".repeat(Math.max(0, count)) });

function cellWidth(code: number): number {
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if ((code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)) return 2;
  return 1;
}

function cells(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char.codePointAt(0)!);
  return total;
}

function cut(text: string, room: number): string {
  let used = 0, kept = "";
  for (const char of text) {
    const next = cellWidth(char.codePointAt(0)!);
    if (used + next > room) break;
    used += next;
    kept += char;
  }
  return kept;
}

function tail(text: string, room: number): string {
  const chars = Array.from(text);
  let used = 0, start = chars.length;
  while (start > 0 && used + cellWidth(chars[start - 1]!.codePointAt(0)!) <= room) {
    start -= 1;
    used += cellWidth(chars[start]!.codePointAt(0)!);
  }
  return chars.slice(start).join("");
}

const lineWidth = (line: Line) => line.reduce((sum, span) => sum + cells(span.text), 0);

function clip(line: Line, room: number): Line {
  if (lineWidth(line) <= room) return line;
  if (room <= 0) return [];
  const kept: Line = [];
  let left = room - 1;
  for (const span of line) {
    const size = cells(span.text);
    if (size <= left) { kept.push(span); left -= size; continue; }
    if (left > 0) kept.push({ ...span, text: cut(span.text, left), ...(span.plain === undefined ? {} : { plain: cut(span.plain, left) }) });
    break;
  }
  return [...kept, { text: "…", dim: true }];
}

function ansi256([red, green, blue]: Rgb): number {
  if (red === green && green === blue) return red < 8 ? 16 : red > 248 ? 231 : Math.round(((red - 8) / 247) * 24) + 232;
  const step = (value: number) => Math.round((value / 255) * 5);
  return 16 + 36 * step(red) + 6 * step(green) + step(blue);
}

function paint(line: Line, depth: ColorDepth): string {
  if (depth === "none") return line.map(span => span.plain ?? span.text).join("").trimEnd();
  const shown = [...line];
  while (shown.length && !shown[shown.length - 1]!.bg && shown[shown.length - 1]!.text.trim() === "") shown.pop();
  const tone = (color: Rgb, layer: 38 | 48) => (depth === "truecolor" ? `${layer};2;${color.join(";")}` : `${layer};5;${ansi256(color)}`);
  return shown.map(span => {
    const codes = [span.bold ? "1" : "", span.dim ? "2" : "", span.fg ? tone(span.fg, 38) : "", span.bg ? tone(span.bg, 48) : ""].filter(Boolean);
    return codes.length ? `\x1b[${codes.join(";")}m${span.text}\x1b[0m` : span.text;
  }).join("");
}

export function colorDepth(env: Record<string, string | undefined>, tty: boolean): ColorDepth {
  if (!tty || env.NO_COLOR || env.TERM === "dumb") return "none";
  return /^(?:truecolor|24bit)$/i.test(env.COLORTERM ?? "") ? "truecolor" : "256";
}

const duration = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  return minutes < 1 ? "<1m" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};
const until = (iso: string, now: number) => {
  const at = Date.parse(iso);
  return !Number.isFinite(at) ? "unknown" : at <= now ? "due" : `in ${duration(at - now)}`;
};
const ago = (iso: string, now: number) => {
  const at = Date.parse(iso);
  return Number.isFinite(at) ? `${duration(now - at)} ago` : "at an unknown time";
};
const money = (value: number | undefined, unmeasured: number) =>
  unmeasured > 0 ? (value ? `$${formatUsd(value)}+` : "cost not measured") : value === undefined ? "" : `$${formatUsd(value)}`;
const agentName = (agent: Agent) => {
  const title = clean(agent.title);
  return title && title.toLowerCase() !== ROLE_NAME[agent.role].toLowerCase() ? `${ROLE_NAME[agent.role]} (${title})` : ROLE_NAME[agent.role];
};

function settle({ waiting, ask, blocked, quiet, ...row }: Draft, role: string): SwarmRow {
  const agents = [...row.lead, ...row.units.flatMap(unit => [...unit.agents, ...unit.side])];
  const reasons = row.units.flatMap(unit => unit.waitReasons.map(reason => ({
    kind: reason.kind, text: `${row.nested ? `${clean(unit.title)}: ` : ""}${clean(reason.summary)}`,
  })));
  const reason = (...kinds: string[]) => reasons.find(item => item.text && (!kinds.length || kinds.includes(item.kind)))?.text;
  const asking = agents.find(agent => agent.state === "needs-you");
  const faults = agents.filter(agent => agent.state === "fault");
  if (ask) {
    const decision = role === "owner" || (role === "controller" && ask.owner === "team") ? ask : undefined;
    return { ...row, urgency: 0, decision, note: ask.question || "A decision is waiting for an answer." };
  }
  if (waiting > 0) {
    const fallback = asking ? `${agentName(asking)} is waiting for you in its session.` : quiet ?? "Waiting for your input.";
    return { ...row, urgency: 0, note: reason("owner-decision", "provider-prompt") ?? fallback };
  }
  if (faults.length) {
    return { ...row, urgency: 1, note: `Fault: ${agentName(faults[0]!)}${faults.length > 1 ? ` and ${faults.length - 1} more` : ""}` };
  }
  if (blocked || row.units.some(unit => unit.hold === "blocked")) return { ...row, urgency: 1, note: reason() ?? quiet ?? "Blocked." };
  return { ...row, urgency: 2, note: reason() ?? quiet };
}

export function swarmRows(snapshot: SwarmSnapshot, now: number, role = "owner"): SwarmRow[] {
  const { model } = snapshot;
  const teams = new Map(snapshot.teams.map(team => [team.id, team]));
  const missions = new Map(snapshot.missions.map(mission => [mission.id, mission]));
  const goals = new Map(snapshot.goals.map(goal => [goal.id, goal]));
  const standalone = new Map(model.live.flatMap(swarm => (swarm.kind === "team" ? [[swarm.id, swarm] as const] : [])));
  const claimed = new Set<string>();
  const claim = (teamId: string | undefined) => {
    const swarm = teamId === undefined || claimed.has(teamId) ? undefined : standalone.get(teamId);
    if (swarm) claimed.add(swarm.id);
    return swarm;
  };
  const missionAsk = (id: string): SwarmDecision | undefined => {
    const open = missions.get(id)?.decisions.find(decision => decision.answer === undefined);
    return open ? { owner: "mission", ownerId: id, decisionId: open.id, question: clean(open.question) } : undefined;
  };
  const teamParts = (swarm: TeamSwarm | undefined) => {
    const unit = swarm?.units[0];
    const team = unit && unit.waiting > 0 ? teams.get(unit.id) : undefined;
    const open = team ? team.decisions.find(decision => decision.revision === team.revision && decision.answer === undefined) : undefined;
    const ask: SwarmDecision | undefined = team && open ? { owner: "team", ownerId: team.id, decisionId: open.id, question: clean(open.question) } : undefined;
    return {
      lead: [] as Agent[], units: unit ? [unit] : [], nested: false, ghosts: [] as Ghost[], costUsd: unit?.costUsd, unmeasured: unit?.unmeasured ?? 0,
      waiting: swarm?.waiting ?? 0, ask, open: unit ? { kind: "team" as const, id: unit.id } : undefined,
    };
  };

  const goalRows = snapshot.goals.filter(goal => goal.standing !== undefined && GOAL_OPEN.has(goal.status)).map(goal => {
    const swarm = claim(goal.activeTeamId);
    const parts = teamParts(swarm);
    return settle({
      ...parts, key: `goal:${goal.id}`, kind: "goal", id: goal.id, title: clean(goal.title),
      facts: [
        "standing", ...(goal.status === "running" ? [] : [words(goal.status)]), ...(goal.cycles.length ? [`cycle ${goal.cycles.length}`] : []),
        ...(!swarm && goal.nextCycleAt ? [`next ${until(goal.nextCycleAt, now)}`] : []),
      ],
      waiting: parts.waiting + (!swarm && goal.status === "needs-input" ? 1 : 0),
      blocked: goal.status === "blocked", quiet: goal.status === "running" ? undefined : clean(goal.reason) || undefined,
    }, role);
  });
  const routineRows = snapshot.routines.filter(routine => ROUTINE_OPEN.has(routine.status)).map(routine => {
    const parts = teamParts(claim(routine.activeGoalId === undefined ? undefined : goals.get(routine.activeGoalId)?.activeTeamId));
    const last = routine.occurrences.at(-1);
    const asleep = routine.status === "scheduled";
    return settle({
      ...parts, key: `routine:${routine.id}`, kind: "routine", id: routine.id, title: clean(routine.goal.title),
      facts: [
        ...(asleep ? [] : [words(routine.status)]), `run ${routine.occurrences.length}/${routine.maxOccurrences}`,
        ...(asleep ? [`next ${until(routine.nextRunAt, now)}`] : []),
        ...(last ? [last.endedAt ? `last ended ${ago(last.endedAt, now)}` : `started ${ago(last.startedAt, now)}`] : []),
        ...(asleep ? ["zzz"] : []),
      ],
      blocked: routine.status === "blocked", quiet: asleep || routine.status === "running" ? undefined : clean(routine.reason) || undefined,
    }, role);
  });
  const liveRows = model.live.flatMap((swarm): SwarmRow[] => {
    if (swarm.kind === "mission") {
      return [settle({
        key: `mission:${swarm.id}`, kind: "mission", id: swarm.id, title: clean(swarm.title), facts: [], lead: swarm.coordinator ? [swarm.coordinator] : [],
        units: swarm.units, nested: true, ghosts: swarm.ghosts, costUsd: swarm.costUsd, unmeasured: swarm.unmeasured, waiting: swarm.waiting,
        ask: missionAsk(swarm.id), open: { kind: "mission", id: swarm.id },
      }, role)];
    }
    if (swarm.kind === "solo") {
      return [settle({
        key: "solo", kind: "solo", id: "solo", title: "solo sessions", facts: [], lead: swarm.loose, units: [], nested: false, ghosts: [],
        costUsd: swarm.costUsd, unmeasured: swarm.unmeasured, waiting: swarm.waiting,
      }, role)];
    }
    if (claimed.has(swarm.id)) return [];
    const unit = swarm.units[0]!;
    return [settle({
      ...teamParts(swarm), key: `team:${swarm.id}`, kind: "team", id: swarm.id, title: clean(swarm.title),
      tag: clean(teams.get(swarm.id)?.linear?.issue?.identifier) || undefined,
      facts: [...(unit.goalCycle ? [`cycle ${unit.goalCycle}`] : []), ...(unit.hold ? [HOLD_WORDS[unit.hold]] : [])],
    }, role)];
  });
  const heldRows = model.held.map(held => settle({
    key: `mission:${held.id}`, kind: "mission", id: held.id, title: clean(held.title),
    facts: [held.stopReason === "deadline" ? "stopped at time limit" : words(held.status)], lead: [], units: [], nested: true, ghosts: [], unmeasured: 0,
    waiting: held.status === "needs-input" ? 1 : 0, ask: missionAsk(held.id), blocked: held.status === "blocked",
    quiet: clean(missions.get(held.id)?.reason) || undefined, open: { kind: "mission", id: held.id },
  }, role));
  return [...liveRows, ...heldRows, ...goalRows, ...routineRows].sort((left, right) => left.urgency - right.urgency);
}

function bee(agent: Agent, index: number, frame: Frame): Line {
  const look = STATE_LOOK[agent.state];
  const lively = agent.state === "working" || agent.state === "needs-you";
  const flap = lively && (!frame.animate || (frame.tick + index) % 2 === 1);
  const [left, right] = agent.state === "fault" ? ["⌄", "⌄"] : flap ? ["ε", "з"] : ["ʚ", "ɞ"];
  const face = look.faces[frame.animate && frame.color !== "none" ? (frame.tick >> 1) % 2 : 0]!;
  const mark: Span = agent.state === "needs-you" ? { text: !frame.animate || frame.tick % 4 < 2 ? "! " : "  ", fg: ROSE, bold: true }
    : agent.state === "reported" ? { text: "🍯", fg: HONEY } : blank(2);
  return [
    { text: agent.role, fg: ROLE_COLOR[agent.role], ...(agent.earlier ? { dim: true } : { bold: true }) },
    { text: left, dim: true }, { text: face, fg: look.ink, bg: look.body, bold: true }, { text: right, dim: true }, mark,
  ];
}

function beeLines(agents: Agent[], indent: number, frame: Frame, offset: number): Line[] {
  const perLine = Math.max(1, Math.floor((frame.width - indent + 1) / (BEE_CELLS + 1)));
  const lines: Line[] = [];
  for (let start = 0; start < agents.length; start += perLine) {
    lines.push([blank(indent), ...agents.slice(start, start + perLine).flatMap((agent, at) => [...(at ? [blank(1)] : []), ...bee(agent, offset + start + at, frame)])]);
  }
  return lines;
}

function track(unit: Unit, compact: boolean): Line {
  const at = STAGES.indexOf(unit.active ?? unit.reached);
  const reached = STAGES.indexOf(unit.reached);
  const here = (stage: Stage): Span => {
    const label = STAGE_LABEL[stage];
    return unit.active
      ? { text: ` ${label} `, plain: `[${label}]`, fg: INK, bg: AMBER, bold: true }
      : { text: ` ${label} `, plain: `(${label})`, fg: INK, bg: unit.hold === "input" ? ROSE : SLATE, bold: true };
  };
  if (compact) return [here(STAGES[at]!), { text: ` ${at + 1}/${STAGES.length}`, dim: true }];
  return STAGES.flatMap((stage, index): Line => [
    ...(index ? [{ text: "·", dim: true }] : []),
    index === at ? here(stage) : index <= reached ? { text: STAGE_LABEL[stage], fg: LEAF } : { text: STAGE_LABEL[stage], dim: true },
  ]);
}

function tailOf(unit: Unit | undefined, cost: string, compact: boolean): Line {
  const line: Line = unit?.live ? track(unit, compact) : [];
  if (cost) line.push(...(line.length ? [blank(2)] : []), { text: cost, dim: true });
  return line;
}

function headline(lead: Line, unit: Unit | undefined, cost: string, indent: number, width: number): Line[] {
  const full = tailOf(unit, cost, false);
  if (!full.length) return [lead];
  const room = width - lineWidth(full) - 2;
  if (room >= Math.min(lineWidth(lead), 20)) return [[...clip(lead, room), blank(2), ...full]];
  return [lead, [blank(indent), ...(lineWidth(full) + indent <= width ? full : tailOf(unit, cost, true))]];
}

function noteLine(row: SwarmRow, frame: Frame): Line {
  const hot = row.urgency < 2;
  const note: Line = [blank(3), { text: `▸ ${row.note}`, ...(hot ? { fg: ROSE, bold: true } : { dim: true }) }];
  const keys = frame.interactive && hot ? [row.decision ? "[a] answer" : "", row.open ? "[enter] open" : ""].filter(Boolean).join("  ") : "";
  const room = frame.width - cells(keys) - 2;
  return keys && room >= 16 ? [...clip(note, room), blank(2), { text: keys, dim: true }] : note;
}

function rowBlock(row: SwarmRow, frame: Frame): Line[] {
  const own = row.nested ? undefined : row.units[0];
  const lead: Line = [{ text: GLYPH[row.kind], fg: AMBER }, blank(1)];
  if (row.tag) lead.push({ text: row.tag, bold: true }, blank(1), { text: row.title });
  else lead.push({ text: row.title, bold: true });
  if (row.facts.length) lead.push({ text: `  ${row.facts.join(" · ")}`, dim: true });
  const lines = headline(lead, own, money(row.costUsd, row.unmeasured), 3, frame.width);
  let drawn = 0;
  const bees = (agents: Agent[], indent: number) => {
    lines.push(...beeLines(agents, indent, frame, drawn));
    drawn += agents.length;
  };
  bees(row.lead, 3);
  if (own) bees([...own.agents, ...own.side], 3);
  if (row.nested) {
    for (const unit of row.units) {
      const resting = unit.terminal ? TERMINAL_WORDS[unit.terminal] : unit.hold ? HOLD_WORDS[unit.hold] : "";
      const head: Line = [blank(3), { text: GLYPH.team, fg: AMBER }, { text: ` ${clean(unit.title)}` }, ...(resting ? [{ text: `  ${resting}`, dim: true }] : [])];
      lines.push(...headline(head, unit, money(unit.costUsd, unit.unmeasured), 6, frame.width));
      bees([...unit.agents, ...unit.side], 6);
    }
  }
  for (const ghost of row.ghosts) {
    const after = ghost.after.length ? ` after ${ghost.after.map(clean).join(", ")}` : "";
    lines.push([{ text: `   ◌ ${clean(ghost.title)}  ${ghost.status}${after}`, dim: true }]);
  }
  if (row.note) lines.push(noteLine(row, frame));
  return lines;
}

function flow(items: Line[], gap: number, width: number): Line[] {
  const lines: Line[] = [];
  let current: Line = [];
  for (const item of items) {
    if (current.length && lineWidth(current) + gap + lineWidth(item) > width) {
      lines.push(current);
      current = [];
    }
    current = current.length ? [...current, blank(gap), ...item] : [...item];
  }
  if (current.length) lines.push(current);
  return lines;
}

function wrap(text: string, width: number, limit: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    const next = current ? `${current} ${word}` : word;
    if (!current || cells(next) <= width) { current = next; continue; }
    lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  return lines.length > limit ? [...lines.slice(0, limit - 1), `${cut(lines[limit - 1]!, Math.max(0, width - 2))} …`] : lines;
}

function header(now: number, frame: Frame): Line {
  const date = new Date(now);
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, "0")).join(":");
  const line: Line = [{ text: " ⬢ infinite swarm", fg: AMBER, bold: true }, { text: `  ${clock}`, dim: true }];
  if (!frame.animate) return line;
  const size = 18, flyer = frame.tick % size, flower = (flyer + 6) % size;
  return [...line, blank(3), ...Array.from({ length: size }, (_, at): Span => (
    at === flyer ? { text: "·", fg: AMBER } : at === flower ? { text: FLOWERS[(frame.tick >> 2) % FLOWERS.length]!, fg: PETAL } : blank(1)
  ))];
}

function footer(snapshot: SwarmSnapshot, frame: Frame, answer: SwarmAnswerPanel | undefined, brief: boolean): Line[] {
  const { totals } = snapshot.model;
  const rule: Line = [{ text: "─".repeat(Math.min(frame.width, RULE_CELLS)), dim: true }];
  const counts = LEGEND.filter(state => totals.byState[state] > 0).map((state): Line => [
    { text: STATE_LOOK[state].faces[0], fg: STATE_LOOK[state].ink, bg: STATE_LOOK[state].body, bold: true },
    { text: ` ${totals.byState[state]} ${STATE_LABEL[state]}` },
  ]);
  const vitals: Line[] = [
    ...(totals.waitingOnPerson > 0 ? [[{ text: `${totals.waitingOnPerson} waiting on you`, fg: ROSE, bold: true }]] : []),
    [{ text: "cpu ", dim: true }, { text: snapshot.cpuPercent == null ? "–" : `${Math.round(snapshot.cpuPercent)}%` }],
    totals.unmeasured > 0 && !totals.costUsd ? [{ text: "cost not measured", dim: true }]
      : [{ text: "cost ", dim: true }, { text: money(totals.costUsd, totals.unmeasured) }, ...(totals.unmeasured > 0 ? [{ text: ` (${totals.unmeasured} not measured)`, dim: true }] : [])],
  ];
  const lines = brief ? [] : [rule, ...flow(counts, 3, frame.width), ...flow(vitals, 3, frame.width)];
  if (answer) {
    lines.push(rule, [{ text: `Answer for ${clean(answer.title)}`, bold: true }]);
    for (const text of wrap(clean(answer.question) || "This decision has no question text.", frame.width, 4)) lines.push([{ text }]);
    answer.options.slice(0, 4).forEach((option, at) => lines.push([{ text: `  ${at + 1}. ${clean(option)}` }]));
    if (answer.recommendation) for (const text of wrap(clean(answer.recommendation), frame.width, 2)) lines.push([{ text, dim: true }]);
    lines.push([{ text: "❯ ", fg: AMBER, bold: true }, { text: tail(answer.composer, Math.max(1, frame.width - 3)) }, { text: answer.sending ? "" : "▏", fg: AMBER }]);
    lines.push([{ text: answer.sending ? "Sending the answer…" : "enter send · esc cancel", dim: true }]);
  } else if (frame.interactive) {
    lines.push([{ text: "↑↓ select · enter open · a answer · q quit", dim: true }]);
  }
  return lines;
}

function viewport(blocks: Line[][], selected: number, room: number): Line[] {
  const lines = blocks.flat();
  if (lines.length <= room) return lines;
  const starts: number[] = [];
  let total = 0;
  for (const block of blocks) { starts.push(total); total += block.length; }
  const from = starts[selected] ?? 0, to = from + (blocks[selected]?.length ?? 0);
  let top = 0, content = room;
  for (let pass = 0; pass < 4; pass += 1) {
    const above = top > 0 ? 1 : 0;
    content = Math.max(1, room - above - (top + room - above < lines.length ? 1 : 0));
    if (to > top + content) top = Math.min(from, to - content);
    else if (from < top) top = from;
    else break;
  }
  const end = Math.min(lines.length, top + content);
  const hidden = (count: number, arrow: string): Line => [{ text: `  ${arrow} ${count} more ${count === 1 ? "line" : "lines"}`, dim: true }];
  return [...(top > 0 ? [hidden(top, "↑")] : []), ...lines.slice(top, end), ...(end < lines.length ? [hidden(lines.length - end, "↓")] : [])].slice(0, Math.max(1, room));
}

export function swarmFrame(snapshot: SwarmSnapshot, rows: SwarmRow[], options: SwarmFrameOptions): string[] {
  const width = Math.max(1, Math.floor(options.width) || 80);
  const frame: Frame = { width, color: options.color, tick: options.tick ?? 0, animate: Boolean(options.animate), interactive: Boolean(options.interactive) };
  const gutter = frame.interactive ? 2 : 0;
  const inner: Frame = { ...frame, width: Math.max(1, width - gutter) };
  const blocks = rows.map((row): Line[] => {
    const mark: Line = !gutter ? [] : row.key === options.selected ? [{ text: "▌", fg: AMBER }, blank(1)] : [blank(2)];
    return [...rowBlock(row, inner).map(line => [...mark, ...clip(line, inner.width)]), []];
  });
  const top: Line[] = [header(options.now, frame), options.notice ? [{ text: clean(options.notice), fg: AMBER }] : []];
  const status = footer(snapshot, frame, options.answer, false);
  const tight = options.answer !== undefined && options.height !== undefined && top.length + status.length + 4 > options.height;
  const bottom = tight ? footer(snapshot, frame, options.answer, true) : status;
  const idle: Line[] = [[{ text: "No agents, standing goals or routines are active on this host.", dim: true }], []];
  const body = rows.length === 0 ? idle : options.height === undefined ? blocks.flat()
    : viewport(blocks, Math.max(0, rows.findIndex(row => row.key === options.selected)), Math.max(1, options.height - top.length - bottom.length));
  const all = [...top, ...body, ...bottom];
  const keep = options.height === undefined ? all.length : Math.max(1, Math.floor(options.height));
  const shown = all.length <= keep ? all : [...all.slice(0, Math.max(0, keep - bottom.length)), ...bottom.slice(-keep)];
  return shown.map(line => paint(clip(line, width), frame.color));
}
