import {
  ROLE_NAME, STATE_LABEL, findUnit,
  type Agent, type Ghost, type Hold, type MonkeyKind, type SwarmMission, type SwarmModel, type SwarmTask, type SwarmTeam, type SwarmWaitReason,
  type Terminal, type Unit,
} from "@infinite/attention/swarm";
import type { EntryHead } from "./evidence/entry-types.js";
import type { DecisionRecommendation } from "./question-recommendation.js";
import { clean } from "./swarm-canvas.js";
import { formatUsd } from "./usage.js";

type DecisionText = { question?: string };
export type SwarmTeamRecord = Omit<SwarmTeam, "decisions"> & {
  decisions: (SwarmTeam["decisions"][number] & DecisionText)[];
  branch?: string;
  objective?: string;
  delivery?: { baseBranch?: string };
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
export type SwarmAnswerable = {
  kind: string;
  origin: { id: string };
  revision?: number;
  decision?: { id: string; question?: string; options?: string[]; recommendation?: DecisionRecommendation };
};
export type SwarmSnapshot = {
  model: SwarmModel;
  teams: SwarmTeamRecord[];
  missions: SwarmMissionRecord[];
  goals: SwarmGoalRecord[];
  routines: SwarmRoutineRecord[] | null;
  cpuPercent?: number | null;
  answerable?: readonly SwarmAnswerable[];
};

export type Monkey = { key: string; agent: Agent; kind: MonkeyKind; fur: number; name: string; task: string; status: string; age: string; seen: string };
export type QuietGroup = { state: typeof QUIET_STATES[number]; monkeys: Monkey[] };
export type SwarmRoster = { seats: Monkey[]; quiet: QuietGroup[] };
export type SwarmDecision = {
  owner: "mission" | "team"; ownerId: string; decisionId: string; revision: number; question: string; options: string[];
  recommendation?: DecisionRecommendation;
};
export type SwarmStop = {
  key: string;
  kind: "mission" | "team" | "solo" | "standing";
  id: string;
  title: string;
  urgency: 0 | 1 | 2;
  note?: string;
  decision?: SwarmDecision;
  open?: { kind: "mission" | "team"; id: string };
};
export type SwarmBranch = SwarmStop & { unit: Unit; branch?: string; monkeys: Monkey[]; facts: string[]; rest: string; cost: string };
export type SwarmTree =
  | { kind: "mission"; stop: SwarmStop; coordinator?: Monkey; branches: SwarmBranch[]; ghosts: Ghost[]; facts: string[]; cost: string }
  | { kind: "team"; branch: SwarmBranch }
  | { kind: "solo"; stop: SwarmStop; monkeys: Monkey[]; cost: string };
export type StandingRow = { glyph: string; title: string; facts: string[]; note?: string; hot: boolean };
export type SwarmHome = { trees: SwarmTree[]; standing: StandingRow[]; stops: SwarmStop[] };

export type BoardEntry = Pick<EntryHead, "entryId" | "seq" | "at" | "kind" | "author" | "authorMemberId" | "authorRole" | "summary" | "state">;
export type BoardTask = {
  id: string; title: string; label: string; tone: "integrated" | "active" | "idle" | "blocked";
  owner?: { name: string; fur?: number; status?: string };
};
export type BoardPost = { entryId: string; seq: number; time: string; author: string; fur?: number; kind: string; summary: string; state: BoardEntry["state"] };
export type SwarmBoard = {
  stop: SwarmStop;
  unit?: Unit;
  title: string;
  branch?: string;
  objective: string;
  facts: string[];
  rest: string;
  cost: string;
  hero?: Monkey;
  monkeys: Monkey[];
  tasks: BoardTask[];
  progress: string;
  roster: string;
  posts: BoardPost[];
};

const QUIET_STATES = ["reported", "stopped"] as const;
const ROLE_LEAD = /^[a-z][a-z-]*: +/;

export const boardMember = (board: SwarmBoard, member: string | undefined): Monkey | undefined =>
  board.monkeys.find(monkey => monkey.key === member) ?? rosterOrder(board.monkeys)[0];

export function rosterOf(monkeys: readonly Monkey[]): SwarmRoster {
  return {
    seats: monkeys.filter(monkey => !QUIET_STATES.some(state => state === monkey.agent.state)),
    quiet: QUIET_STATES.map(state => ({ state, monkeys: monkeys.filter(monkey => monkey.agent.state === state) })).filter(group => group.monkeys.length > 0),
  };
}

export function rosterOrder(monkeys: readonly Monkey[]): Monkey[] {
  const { seats, quiet } = rosterOf(monkeys);
  return [...seats, ...quiet.flatMap(group => group.monkeys)];
}

export const memberSeats = (stop: SwarmStop | undefined): Monkey[] =>
  (stop && "monkeys" in stop ? rosterOf((stop as SwarmBranch).monkeys).seats : []);

const HOLD_WORDS: Record<Hold, string> = { input: "needs input", paused: "paused", blocked: "blocked" };
const TERMINAL_WORDS: Record<Terminal, string> = {
  "review-ready": "review ready", "merge-reported": "merge reported (agent report)", "no-change": "no change", cancelled: "cancelled",
};
const CLOSED_WORDS: Partial<Record<SwarmTeam["status"], string>> = {
  "ready-for-review": TERMINAL_WORDS["review-ready"], merged: TERMINAL_WORDS["merge-reported"], "no-change": TERMINAL_WORDS["no-change"],
  cancelled: TERMINAL_WORDS.cancelled,
};
const TASK_LOOK: Record<SwarmTask["status"], Pick<BoardTask, "label" | "tone">> = {
  pending: { label: "to do", tone: "idle" }, running: { label: "in progress", tone: "active" }, waiting: { label: "waiting", tone: "idle" },
  integrated: { label: "integrated", tone: "integrated" }, blocked: { label: "blocked", tone: "blocked" },
};
const GOAL_OPEN = new Set(["running", "needs-input", "paused", "blocked", "ready-for-review"]);
const ROUTINE_OPEN = new Set(["scheduled", "running", "paused", "blocked"]);
const STANDING_STOP: SwarmStop = { key: "standing", kind: "standing", id: "standing", title: "Standing goals and routines", urgency: 2 };

const words = (status: string) => clean(status).replaceAll("-", " ");
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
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
const clock = (iso: string) => {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? [at.getHours(), at.getMinutes()].map(part => String(part).padStart(2, "0")).join(":") : "--:--";
};
export const money = (value: number | undefined, unmeasured: number) =>
  unmeasured > 0 ? (value ? `$${formatUsd(value)}+` : "cost not measured") : value === undefined ? "" : `$${formatUsd(value)}`;

function ageOf(agent: Agent, now: number): string {
  const at = agent.lastActivityAt ? Date.parse(agent.lastActivityAt) : Number.NaN;
  if (!Number.isFinite(at)) return "";
  return now - at < 60_000 ? "now" : duration(now - at);
}

function toMonkey(agent: Agent, fur: number, now: number): Monkey {
  const name = clean(agent.title) || ROLE_NAME[agent.role];
  const age = ageOf(agent, now);
  return {
    key: agent.id, agent, kind: agent.role === "MC" || agent.role === "PM" ? "orchestrator" : "member", fur: agent.role === "MC" ? 0 : fur,
    name, task: (agent.role !== "SO" && name.replace(ROLE_LEAD, "")) || name, status: STATE_LABEL[agent.state],
    age, seen: age === "" ? "" : age === "now" ? "active now" : `active ${age} ago`,
  };
}

const agentName = (agent: Agent) => {
  const title = clean(agent.title);
  return title && title.toLowerCase() !== ROLE_NAME[agent.role].toLowerCase() ? `${ROLE_NAME[agent.role]} (${title})` : ROLE_NAME[agent.role];
};

type Concern = {
  agents: readonly Agent[]; ask?: string; decision?: SwarmDecision; waiting: number; reasons: readonly SwarmWaitReason[]; blocked: boolean; quiet?: string; held?: string;
};
type Asks = (owner: SwarmDecision["owner"], ownerId: string) => SwarmDecision | undefined;

function asksOf(snapshot: SwarmSnapshot): Asks {
  return (owner, ownerId) => {
    for (const item of snapshot.answerable ?? []) {
      if (item.kind !== owner || item.origin.id !== ownerId || !item.decision || item.revision === undefined) continue;
      const { id, question, options, recommendation } = item.decision;
      return { owner, ownerId, decisionId: id, revision: item.revision, question: clean(question), options: options ?? [], recommendation };
    }
    return undefined;
  };
}

function settle({ agents, ask, decision, waiting, reasons, blocked, quiet, held }: Concern, role: string): Pick<SwarmStop, "urgency" | "note" | "decision"> {
  const reason = (...kinds: string[]) => {
    const found = reasons.find(item => clean(item.summary) && (!kinds.length || kinds.includes(item.kind)));
    return found ? clean(found.summary) : undefined;
  };
  const asking = agents.find(agent => agent.state === "needs-you");
  const faults = agents.filter(agent => agent.state === "fault");
  if (ask !== undefined || decision) {
    const mine = decision && (role === "owner" || (role === "controller" && decision.owner === "team")) ? decision : undefined;
    return { urgency: 0, decision: mine, note: held || decision?.question || ask || "A decision is waiting for an answer." };
  }
  if (waiting > 0 || asking) {
    const fallback = asking ? `${agentName(asking)} is waiting for you in its session.` : quiet ?? "Waiting for your input.";
    return { urgency: 0, note: held ?? reason("owner-decision", "provider-prompt") ?? fallback };
  }
  if (faults.length) return { urgency: 1, note: `Fault: ${agentName(faults[0]!)}${faults.length > 1 ? ` and ${faults.length - 1} more` : ""}` };
  if (blocked) return { urgency: 1, note: held ?? reason() ?? quiet ?? "Blocked." };
  return { urgency: 2, note: held ?? reason() ?? quiet };
}

function branchOf(unit: Unit, team: SwarmTeamRecord | undefined, order: ReadonlyMap<string, number>, now: number, role: string, asks: Asks): SwarmBranch {
  const agents = [...unit.agents, ...unit.side];
  const open = team && unit.waiting > 0 ? team.decisions.find(decision => decision.revision === team.revision && !decision.answer) : undefined;
  const stopped = unit.hold === "blocked" || unit.hold === "paused";
  const settled = settle({
    agents, ask: open && clean(open.question), decision: asks("team", unit.id), waiting: unit.waiting, reasons: unit.waitReasons, blocked: unit.hold === "blocked",
    held: stopped ? clean(unit.reason) || undefined : undefined,
  }, role);
  const hold = unit.hold ? HOLD_WORDS[unit.hold] : "";
  const unseated = settled.urgency === 0 && !agents.some(agent => agent.state === "needs-you");
  const rest = unit.terminal ? TERMINAL_WORDS[unit.terminal] : stopped && unseated ? `${hold} · ${STATE_LABEL["needs-you"]}` : hold;
  return {
    key: `team:${unit.id}`, kind: "team", id: unit.id, title: clean(unit.title), open: { kind: "team", id: unit.id }, ...settled,
    unit, branch: clean(team?.branch) || undefined, monkeys: agents.map((agent, index) => toMonkey(agent, order.get(agent.id) ?? index, now)),
    facts: [clean(team?.linear?.issue?.identifier), unit.goalCycle ? `cycle ${unit.goalCycle}` : ""].filter(Boolean), rest,
    cost: money(unit.costUsd, unit.unmeasured),
  };
}

const treeStops = (tree: SwarmTree): SwarmStop[] => (tree.kind === "mission" ? [tree.stop, ...tree.branches] : tree.kind === "team" ? [tree.branch] : [tree.stop]);

export function swarmHome(snapshot: SwarmSnapshot, now: number, role = "owner"): SwarmHome {
  const { model } = snapshot;
  const teams = new Map(snapshot.teams.map(team => [team.id, team]));
  const missions = new Map(snapshot.missions.map(mission => [mission.id, mission]));
  const goals = new Map(snapshot.goals.map(goal => [goal.id, goal]));
  const order = new Map<string, number>();
  for (const team of snapshot.teams) team.members.forEach((member, index) => order.set(member.memberId, index));
  const asks = asksOf(snapshot);
  const missionStop = (id: string, title: string, concern: Omit<Concern, "ask" | "decision" | "reasons">): SwarmStop => {
    const open = missions.get(id)?.decisions.find(decision => !decision.answer);
    return {
      key: `mission:${id}`, kind: "mission", id, title: clean(title), open: { kind: "mission", id },
      ...settle({ ...concern, ask: open && clean(open.question), decision: asks("mission", id), reasons: [] }, role),
    };
  };
  const heldMissions = new Map(model.held.map(held => [held.id, held]));
  const heldFact = (held: SwarmModel["held"][number]) => (held.stopReason === "deadline" ? "stopped at time limit" : words(held.status));
  const heldConcern = (held: SwarmModel["held"][number]) => ({
    waiting: held.status === "needs-input" ? 1 : 0, blocked: held.status === "blocked", quiet: clean(missions.get(held.id)?.reason) || undefined,
  });
  const trees: SwarmTree[] = model.live.map((swarm): SwarmTree => {
    if (swarm.kind === "mission") {
      const lead = swarm.coordinator;
      const held = heldMissions.get(swarm.id);
      return {
        kind: "mission", coordinator: lead && toMonkey(lead, 0, now), ghosts: swarm.ghosts, cost: money(swarm.costUsd, swarm.unmeasured),
        facts: [...(held ? [heldFact(held)] : []), plural(swarm.units.length, "team")],
        branches: swarm.units.map(unit => branchOf(unit, teams.get(unit.id), order, now, role, asks)),
        stop: missionStop(swarm.id, swarm.title, { agents: lead ? [lead] : [], ...(held ? heldConcern(held) : { waiting: 0, blocked: false }) }),
      };
    }
    if (swarm.kind === "solo") {
      return {
        kind: "solo", cost: money(swarm.costUsd, swarm.unmeasured), monkeys: swarm.loose.map((agent, index) => toMonkey(agent, index, now)),
        stop: { key: "solo", kind: "solo", id: "solo", title: "Solo sessions", ...settle({ agents: swarm.loose, waiting: 0, reasons: [], blocked: false }, role) },
      };
    }
    return { kind: "team", branch: branchOf(swarm.units[0]!, teams.get(swarm.id), order, now, role, asks) };
  });
  const shown = new Set(model.live.map(swarm => swarm.id));
  for (const held of model.held) {
    if (shown.has(held.id)) continue;
    trees.push({
      kind: "mission", branches: [], ghosts: [], cost: "", facts: [heldFact(held)],
      stop: missionStop(held.id, held.title, { agents: [], ...heldConcern(held) }),
    });
  }
  const urgency = (tree: SwarmTree) => Math.min(...treeStops(tree).map(stop => stop.urgency));
  trees.sort((left, right) => urgency(left) - urgency(right));

  const live = new Map(model.live.flatMap(swarm => (swarm.kind === "team" ? [[swarm.id, clean(swarm.title)] as const] : [])));
  const running = (teamId: string | undefined) => (teamId !== undefined && live.has(teamId) ? [`running ${live.get(teamId)}`] : []);
  const standing: StandingRow[] = [
    ...snapshot.goals.filter(goal => goal.standing !== undefined && GOAL_OPEN.has(goal.status)).map((goal): StandingRow => ({
      glyph: "◎", title: clean(goal.title), hot: goal.status === "needs-input" || goal.status === "blocked",
      facts: [
        "standing", ...(goal.status === "running" ? [] : [words(goal.status)]), ...(goal.cycles.length ? [`cycle ${goal.cycles.length}`] : []),
        ...running(goal.activeTeamId), ...(goal.nextCycleAt && !running(goal.activeTeamId).length ? [`next ${until(goal.nextCycleAt, now)}`] : []),
      ],
      note: goal.status === "running" ? undefined : clean(goal.reason) || undefined,
    })),
    ...(snapshot.routines ?? []).filter(routine => ROUTINE_OPEN.has(routine.status)).map((routine): StandingRow => {
      const last = routine.occurrences.at(-1);
      const asleep = routine.status === "scheduled";
      return {
        glyph: "↻", title: clean(routine.goal.title), hot: routine.status === "blocked",
        facts: [
          ...(asleep ? [] : [words(routine.status)]), `run ${routine.occurrences.length}/${routine.maxOccurrences}`,
          ...running(routine.activeGoalId === undefined ? undefined : goals.get(routine.activeGoalId)?.activeTeamId),
          ...(asleep ? [`next ${until(routine.nextRunAt, now)}`] : []),
          ...(last ? [last.endedAt ? `last ended ${ago(last.endedAt, now)}` : `started ${ago(last.startedAt, now)}`] : []),
        ],
        note: asleep || routine.status === "running" ? undefined : clean(routine.reason) || undefined,
      };
    }),
    ...(snapshot.routines === null ? [{ glyph: "↻", title: "Routines", facts: ["not shared by this host over this connection"], hot: false }] : []),
  ];
  return { trees, standing, stops: [...trees.flatMap(treeStops), ...(standing.length ? [STANDING_STOP] : [])] };
}

export function swarmBoard(snapshot: SwarmSnapshot, home: SwarmHome, team: SwarmTeamRecord, entries: readonly BoardEntry[], now: number, role = "owner"): SwarmBoard {
  const key = `team:${team.id}`;
  const order = new Map(team.members.map((member, index) => [member.memberId, index] as const));
  const listed = home.stops.find((stop): stop is SwarmBranch => stop.key === key && "unit" in stop);
  const unit = listed?.unit ?? findUnit(snapshot.model, team.id);
  const branch = listed ?? (unit ? branchOf(unit, team, order, now, role, asksOf(snapshot)) : undefined);
  const monkeys = branch?.monkeys ?? [];
  const byId = new Map(monkeys.map(monkey => [monkey.key, monkey] as const));
  const memberName = (memberId: string | undefined) => {
    const member = memberId === undefined ? undefined : team.members.find(item => item.memberId === memberId);
    return member ? clean(member.title) || words(member.role) : undefined;
  };
  const waiting = monkeys.filter(monkey => monkey.agent.state === "waiting" || monkey.agent.state === "queued").length;
  const base = clean(team.delivery?.baseBranch);
  return {
    stop: branch ?? { key, kind: "team", id: team.id, title: clean(team.title), urgency: 2 },
    unit, title: clean(team.title), branch: clean(team.branch) || undefined, objective: clean(team.objective),
    facts: branch?.facts ?? [], rest: branch ? branch.rest : CLOSED_WORDS[team.status] ?? words(team.status), cost: branch?.cost ?? "",
    hero: monkeys.find(monkey => monkey.kind === "orchestrator"), monkeys,
    tasks: team.tasks.map((task): BoardTask => {
      const monkey = task.memberId === undefined ? undefined : byId.get(task.memberId);
      const name = monkey?.name ?? memberName(task.memberId);
      const fur = monkey?.fur ?? (task.memberId === undefined ? undefined : order.get(task.memberId));
      return { id: task.id, title: clean(task.title) || clean(task.id), ...TASK_LOOK[task.status], owner: name ? { name, fur, status: monkey?.status } : undefined };
    }),
    progress: `${team.tasks.filter(task => task.status === "integrated").length} of ${plural(team.tasks.length, "task")} integrated`,
    roster: [
      `${plural(monkeys.length, "member")}, ${waiting} waiting`,
      base ? `on the trunk ${base}` : team.baseCommit ? `from base ${clean(team.baseCommit).slice(0, 7)}` : "",
    ].filter(Boolean).join(" · "),
    posts: [...entries].sort((left, right) => left.seq - right.seq).map((entry): BoardPost => ({
      entryId: entry.entryId, seq: entry.seq, time: clock(entry.at), kind: clean(entry.kind), summary: clean(entry.summary), state: entry.state,
      author: memberName(entry.authorMemberId) ?? (entry.authorRole ? words(entry.authorRole) : entry.author === "owner" ? "owner" : "host"),
      fur: entry.authorMemberId === undefined ? undefined : order.get(entry.authorMemberId),
    })),
  };
}
