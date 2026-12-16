import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { buildSwarm, type ProviderCapabilities, type SwarmSession } from "@infinite/attention/swarm";
import { answerPinnedMissionDecision, createBoardInputParser, type BoardInputToken } from "./board-cli.js";
import type { ClientApi as Api } from "./client-api.js";
import { runMissionWatch } from "./mission-watch.js";
import { recommendationLine } from "./question-recommendation.js";
import { clean, colorDepth } from "./swarm-canvas.js";
import { boardFrame, homeFrame, type SwarmAnswerPanel } from "./swarm-render.js";
import {
  swarmBoard, swarmHome,
  type SwarmBoard, type SwarmDecision, type SwarmGoalRecord, type SwarmHome, type SwarmMissionRecord, type SwarmRoutineRecord, type SwarmSnapshot,
  type SwarmStop, type SwarmTeamRecord,
} from "./swarm-view.js";
import { runTeamWatch, syncBoardEntryCache, teamBoardText, type BoardEntryCache, type TeamBoardDetail } from "./team-watch-board.js";

type Options = Record<string, string | boolean>;
type Me = { role: string; providerCapabilities?: Record<string, ProviderCapabilities> };
type Pin = SwarmDecision & { stopKey: string; revision: number };
type DecisionRecord = {
  revision: number;
  decisions: { id: string; question: string; options: string[]; answer?: string; recommendation?: Parameters<typeof recommendationLine>[0] }[];
};
type Key = BoardInputToken | { type: "key"; key: "left" | "right" };
type BoardView = {
  teamId: string;
  team?: SwarmTeamRecord;
  cache: BoardEntryCache;
  details: Map<string, string[]>;
  post?: string;
  member?: string;
  focus: "post" | "member";
};
export type SwarmHandoff = { kind: "mission"; id: string; selected: string } | { kind: "log"; teamId: string; member?: string };
export type SwarmRuntime = { pollIntervalMs?: number; write?: (chunk: string) => void; selected?: string; teamId?: string; member?: string };

const REVIEW_NOTICE = "The selected decision changed. Review the latest state before answering.";
const FRAME_MS = 400;
const DETAIL_LIMIT = 100;
const SIDE_ARROWS = /\x1b[[O]([CD])/g;
const teamPath = (teamId: string) => `/teams/${encodeURIComponent(teamId)}`;
const decisionPath = (decision: SwarmDecision) => (decision.owner === "mission" ? `/missions/${encodeURIComponent(decision.ownerId)}` : teamPath(decision.ownerId));
const boardView = (teamId: string, member?: string): BoardView => ({ teamId, cache: { entries: [], cursor: 0, ticks: 0 }, details: new Map(), member, focus: member ? "member" : "post" });

export async function readSwarm(api: Api, me: Me, signal?: AbortSignal, now = Date.now()): Promise<SwarmSnapshot> {
  const [sessions, teams, missions, goals, routines, cpuPercent] = await Promise.all([
    api.json<{ sessions: SwarmSession[] }>("/sessions", undefined, signal).then(value => value.sessions),
    api.json<{ teams: SwarmTeamRecord[] }>("/teams?view=list", undefined, signal).then(value => value.teams),
    api.json<{ missions: SwarmMissionRecord[] }>("/missions", undefined, signal).then(value => value.missions),
    api.json<{ goals: SwarmGoalRecord[] }>("/goals", undefined, signal).then(value => value.goals),
    api.json<{ routines: SwarmRoutineRecord[] }>("/routines", undefined, signal).then(value => value.routines),
    api.json<{ cpu?: { usagePercent: number | null } }>("/machine/resources", undefined, signal).then(value => value.cpu?.usagePercent ?? null, () => undefined),
  ]);
  return { model: buildSwarm({ sessions, teams, missions, providerCapabilities: me.providerCapabilities, now }), teams, missions, goals, routines, cpuPercent };
}

function detailLines(detail: TeamBoardDetail): string[] {
  const { head } = detail;
  const text = teamBoardText({}, [head], { selectedEntryId: head.entryId, detailOpen: true, kindFilterIndex: 0, follow: false }, detail, "", false, 200).split("\n");
  const start = text.findIndex(line => line.startsWith("ENTRY DETAIL"));
  const lines = start < 0 ? [] : text.slice(start + 1, -2).map(line => line.trim()).filter(Boolean);
  return lines.some(line => /^(?:Summary|Text|Question):/.test(line)) ? lines : [head.summary, ...lines];
}

async function readBoard(api: Api, view: BoardView, signal: AbortSignal): Promise<void> {
  const [team, cache] = await Promise.all([
    api.json<SwarmTeamRecord>(teamPath(view.teamId), undefined, signal),
    syncBoardEntryCache(api, view.teamId, view.cache, signal),
  ]);
  view.team = team;
  view.cache = cache;
  const entryId = view.post ?? cache.entries.at(-1)?.entryId;
  if (!entryId || view.details.has(entryId)) return;
  try {
    view.details.set(entryId, detailLines(await api.json<TeamBoardDetail>(`${teamPath(view.teamId)}/entries/${encodeURIComponent(entryId)}`, undefined, signal)));
  } catch (error) {
    if (signal.aborted) throw error;
  }
  const oldest = view.details.size > DETAIL_LIMIT ? view.details.keys().next().value : undefined;
  if (oldest !== undefined) view.details.delete(oldest);
}

async function sendAnswer(api: Api, pin: Pin, text: string, stillSelected: () => boolean, requestId: string): Promise<"answered" | "stale"> {
  if (pin.owner === "mission") {
    return answerPinnedMissionDecision(api, { missionId: pin.ownerId, decisionId: pin.decisionId, revision: pin.revision }, text, stillSelected, requestId);
  }
  const latest = await api.json<DecisionRecord>(decisionPath(pin));
  if (!stillSelected()) return "stale";
  const decision = latest.decisions.find(item => item.id === pin.decisionId);
  if (!decision || decision.answer !== undefined) return "stale";
  await api.json(`${decisionPath(pin)}/decisions/${encodeURIComponent(pin.decisionId)}/answer`, { requestId, revision: pin.revision, text });
  return "answered";
}

export async function swarmScreen(api: Api, options: Options, runtime: SwarmRuntime = {}): Promise<SwarmHandoff | undefined> {
  const writeOut = runtime.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const abort = new AbortController();
  const tty = Boolean(process.stdout.isTTY && process.stdin.isTTY && !options["--json"]);
  const me = await api.json<Me>("/me", undefined, abort.signal);
  let view = runtime.teamId ? boardView(runtime.teamId, runtime.member) : undefined;
  if (!tty) {
    const now = Date.now();
    if (view) await readBoard(api, view, abort.signal);
    if (options["--json"] && view) writeOut(`${JSON.stringify({ team: view.team, entries: view.cache.entries }, null, 2)}\n`);
    else {
      const snapshot = await readSwarm(api, me, abort.signal, now);
      const home = swarmHome(snapshot, now, me.role);
      const plain = { width: process.stdout.columns || 80, color: "none" as const, now };
      if (options["--json"]) writeOut(`${JSON.stringify({ model: snapshot.model, goals: snapshot.goals, routines: snapshot.routines }, null, 2)}\n`);
      else if (view?.team) {
        const board = swarmBoard(snapshot, home, view.team, view.cache.entries, now, me.role);
        writeOut(`${boardFrame(board, { ...plain, message: view.details.get(view.cache.entries.at(-1)?.entryId ?? "") }).join("\n")}\n`);
      } else writeOut(`${homeFrame(snapshot, home, plain).join("\n")}\n`);
    }
    return undefined;
  }

  const color = colorDepth(process.env, true);
  let snapshot: SwarmSnapshot | undefined;
  let home: SwarmHome = { trees: [], standing: [], stops: [] };
  let board: SwarmBoard | undefined;
  let selected = runtime.selected, index = 0, tick = 0, notice = "", painted = "", active = true, stale = false;
  let wake = new AbortController();
  let handoff: SwarmHandoff | undefined;
  let answer: { pin: Pin; panel: Pick<SwarmAnswerPanel, "title" | "question" | "options" | "recommendation"> } | undefined;
  let preparing = false, inFlight = false, composer = "";
  let pending: { pin: Pin; text: string; requestId: string } | undefined;

  const quit = () => { active = false; abort.abort(); };
  const refreshSoon = () => { stale = true; wake.abort(); };
  const focusStop = (): SwarmStop | undefined => (view ? board?.stop : home.stops[index]);
  const clearAnswer = (message: string) => {
    answer = undefined; preparing = false; pending = undefined; composer = ""; notice = message;
  };
  const rebuild = () => {
    if (!snapshot) return;
    const now = Date.now();
    home = swarmHome(snapshot, now, me.role);
    const kept = home.stops.findIndex(stop => stop.key === selected);
    index = kept >= 0 ? kept : Math.min(index, Math.max(0, home.stops.length - 1));
    selected = home.stops[index]?.key;
    const current = view;
    const team = current && (current.team ?? snapshot.teams.find(item => item.id === current.teamId));
    board = current && team ? swarmBoard(snapshot, home, team, current.cache.entries, now, me.role) : undefined;
    const stop = focusStop();
    if (answer && !inFlight && (stop?.key !== answer.pin.stopKey || stop?.decision?.decisionId !== answer.pin.decisionId)) clearAnswer(REVIEW_NOTICE);
  };
  const paint = () => {
    if (!active) return;
    const shared = {
      width: process.stdout.columns || 80, height: process.stdout.rows || 24, color, now: Date.now(), tick, animate: true, interactive: true, notice,
      answer: answer && { ...answer.panel, composer, sending: inFlight },
    };
    const lines = !snapshot || (view && !board) ? [clean(notice) || "Reading the swarm from the host…"]
      : view && board ? boardFrame(board, {
        ...shared, post: view.post, member: view.member, focus: view.focus, message: view.details.get(view.post ?? view.cache.entries.at(-1)?.entryId ?? ""),
      })
        : homeFrame(snapshot, home, { ...shared, selected });
    const text = lines.join("\x1b[K\n");
    if (text === painted) return;
    painted = text;
    writeOut(`\x1b[H${text}\x1b[K\x1b[J`);
  };
  const openBoard = (teamId: string) => {
    view = boardView(teamId);
    notice = "";
    rebuild();
    refreshSoon();
  };
  const move = (key: "up" | "down" | "left" | "right") => {
    notice = "";
    const step = key === "up" || key === "left" ? -1 : 1;
    const side = key === "left" || key === "right";
    const current = view;
    if (!current) {
      if (side) return;
      index = Math.min(Math.max(0, home.stops.length - 1), Math.max(0, index + step));
      selected = home.stops[index]?.key;
    } else if (side) {
      const monkeys = board?.monkeys ?? [];
      if (!monkeys.length) return;
      const at = Math.max(0, monkeys.findIndex(monkey => monkey.key === current.member));
      current.member = monkeys[(at + step + monkeys.length) % monkeys.length]!.key;
      current.focus = "member";
    } else {
      const { entries } = current.cache;
      if (!entries.length) return;
      const found = entries.findIndex(entry => entry.entryId === current.post);
      const next = Math.min(entries.length - 1, Math.max(0, (found >= 0 ? found : entries.length - 1) + step));
      current.post = next === entries.length - 1 ? undefined : entries[next]!.entryId;
      current.focus = "post";
      if (!current.details.has(entries[next]!.entryId)) refreshSoon();
    }
  };
  const beginAnswer = async () => {
    const stop = focusStop();
    const decision = stop?.decision;
    if (!stop || !decision) { notice = view ? "This team has no open decision to answer here." : "The selected row has no decision to answer here."; paint(); return; }
    preparing = true; composer = ""; pending = undefined; notice = "Loading the selected decision…";
    paint();
    try {
      const record = await api.json<DecisionRecord>(decisionPath(decision), undefined, abort.signal);
      const open = record.decisions.find(item => item.id === decision.decisionId);
      if (focusStop()?.key !== stop.key) clearAnswer(REVIEW_NOTICE);
      else if (!open || open.answer !== undefined) clearAnswer("The selected decision is no longer open. Review the latest state.");
      else {
        preparing = false; notice = "";
        answer = {
          pin: { ...decision, stopKey: stop.key, revision: record.revision },
          panel: { title: stop.title, question: open.question, options: open.options ?? [], recommendation: open.recommendation && recommendationLine(open.recommendation) },
        };
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      clearAnswer((error as Error).message);
    }
    paint();
  };
  const submit = async () => {
    if (preparing || inFlight) return;
    const current = answer;
    if (!current) {
      const stop = view ? undefined : home.stops[index];
      if (!stop) return;
      if (stop.open?.kind === "mission") { handoff = { kind: "mission", id: stop.open.id, selected: stop.key }; quit(); }
      else if (stop.open) openBoard(stop.open.id);
      else notice = stop.kind === "solo" ? "Follow a solo session with infinite monitor SESSION_ID." : "A running goal or routine appears above as its own team.";
      return;
    }
    const text = composer.trim();
    if (!text) { notice = "Type an answer before pressing Enter."; return; }
    if (!pending || pending.pin !== current.pin || pending.text !== text) pending = { pin: current.pin, text, requestId: randomUUID() };
    const request = pending;
    const stillPinned = () => answer === current && focusStop()?.key === current.pin.stopKey;
    inFlight = true;
    paint();
    let result: "answered" | "stale";
    try {
      result = await sendAnswer(api, request.pin, request.text, stillPinned, request.requestId);
    } catch (error) {
      if (answer === current) {
        const status = (error as { status?: unknown })?.status;
        const message = clean((error as Error).message).replace(/\.$/, "");
        if (typeof status === "number" && status >= 400 && status < 500) clearAnswer(status === 401 || status === 403 ? `${message}.` : REVIEW_NOTICE);
        else notice = `Answer not confirmed: ${message}. Press Enter to retry the same answer.`;
      }
      return;
    } finally {
      inFlight = false;
    }
    if (answer !== current) { if (pending === request) pending = undefined; return; }
    clearAnswer(result === "stale" ? REVIEW_NOTICE : "Answer submitted.");
    refreshSoon();
  };
  const parse = createBoardInputParser();
  const keysOf = (text: string): Key[] => {
    if (answer || preparing) return parse(text);
    const keys: Key[] = [];
    let from = 0;
    for (const match of text.matchAll(SIDE_ARROWS)) {
      if (match.index > from) keys.push(...parse(text.slice(from, match.index)));
      keys.push({ type: "key", key: match[1] === "C" ? "right" : "left" });
      from = match.index + match[0].length;
    }
    return from < text.length ? [...keys, ...parse(text.slice(from))] : keys;
  };
  const onData = (data: string | Buffer) => {
    if (String(data) === "\x1b") {
      if (preparing || inFlight) return;
      if (answer) clearAnswer("Answer cancelled.");
      else if (view) {
        selected = `team:${view.teamId}`;
        view = undefined;
        notice = "";
        rebuild();
      }
      paint();
      return;
    }
    for (const token of keysOf(String(data))) {
      if (token.type === "key" && token.key === "interrupt") { quit(); return; }
      if (token.type === "key" && token.key === "enter") {
        void submit().catch(error => { notice = (error as Error).message; }).then(paint);
        continue;
      }
      if (token.type === "key" && token.key === "tab") continue;
      if (inFlight) { notice = "Answer submission is in progress."; paint(); continue; }
      if (token.type === "text") {
        if (answer) {
          composer += token.text;
          if (pending && pending.text !== composer.trim()) pending = undefined;
          notice = "";
          paint();
        } else if (token.pasted || preparing) continue;
        else if (token.text === "q") { quit(); return; }
        else if (token.text === "a") void beginAnswer();
        else if (token.text === "l" && view) { handoff = { kind: "log", teamId: view.teamId, member: view.member }; quit(); return; }
        continue;
      }
      if (token.key === "backspace") {
        if (!answer) continue;
        composer = Array.from(composer).slice(0, -1).join("");
        if (pending && pending.text !== composer.trim()) pending = undefined;
      } else if (answer || preparing) notice = "Press Esc to cancel the answer before moving.";
      else if (token.key === "up" || token.key === "down" || token.key === "left" || token.key === "right") move(token.key);
      paint();
    }
  };
  const onResize = () => { painted = ""; paint(); };

  writeOut("\x1b[?2004h\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true); process.stdin.setEncoding("utf8"); process.stdin.resume();
  process.stdin.on("data", onData); process.stdout.on("resize", onResize);
  process.once("SIGINT", quit);
  const animation = setInterval(() => { tick += 1; paint(); }, FRAME_MS);
  try {
    do {
      stale = false;
      try {
        const current = view;
        const [next] = await Promise.all([readSwarm(api, me, abort.signal), current ? readBoard(api, current, abort.signal) : undefined]);
        snapshot = next;
        rebuild();
        if (notice.startsWith("Update failed: ")) notice = "";
      } catch (error) {
        if (abort.signal.aborted) break;
        notice = `Update failed: ${clean((error as Error).message).replace(/\.$/, "")}. Showing the last received swarm.`;
      }
      paint();
      if (stale) continue;
      wake = new AbortController();
      try { await delay(runtime.pollIntervalMs ?? 2000, undefined, { signal: AbortSignal.any([abort.signal, wake.signal]) }); } catch { if (abort.signal.aborted) break; }
    } while (active);
  } finally {
    clearInterval(animation);
    process.off("SIGINT", quit);
    process.stdin.off("data", onData); process.stdout.off("resize", onResize);
    process.stdin.setRawMode(false); process.stdin.pause();
    writeOut("\x1b[?25h\x1b[?1049l\x1b[?2004l");
  }
  return handoff;
}

export async function handleSwarmClientCommand(positional: string[], options: Options, api: Api): Promise<boolean> {
  if (positional.length > 1) throw new Error("Usage: infinite swarm [TEAM_ID] [--json]");
  let runtime: SwarmRuntime = { teamId: positional[0] };
  for (;;) {
    const handoff = await swarmScreen(api, options, runtime);
    if (!handoff) return true;
    if (handoff.kind === "mission") {
      await runMissionWatch(api, handoff.id);
      runtime = { selected: handoff.selected };
    } else {
      await runTeamWatch({ subcommand: "watch", id: handoff.teamId, options: { json: false, logs: true, board: false }, api });
      runtime = { teamId: handoff.teamId, member: handoff.member };
    }
  }
}
