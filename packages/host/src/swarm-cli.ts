import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { buildSwarm, type ProviderCapabilities, type SwarmSession } from "@infinite/attention/swarm";
import { answerPinnedMissionDecision, createBoardInputParser, type BoardInputToken } from "./board-cli.js";
import { HttpError, requestSlots, type ClientApi as Api } from "./client-api.js";
import { openCliScreen, raiseSignal } from "./cli-screen.js";
import { runMissionWatch } from "./mission-watch.js";
import { recommendationLine } from "./question-recommendation.js";
import { clean, colorDepth } from "./swarm-canvas.js";
import { boardFrame, homeFrame, noticeFrame, type SwarmAnswerPanel } from "./swarm-render.js";
import {
  boardMember, memberSeats, rosterOrder, swarmBoard, swarmHome,
  type SwarmAnswerable, type SwarmBoard, type SwarmDecision, type SwarmGoalRecord, type SwarmHome, type SwarmMissionRecord, type SwarmRoutineRecord,
  type SwarmSnapshot, type SwarmStop, type SwarmTeamRecord,
} from "./swarm-view.js";
import {
  createBoardEntryCache, LEGACY_REVALIDATE_EVERY_TICKS, LEGACY_TAIL_REVALIDATE_ENTRIES, runTeamWatch, syncBoardEntryCache, teamBoardText,
  type BoardEntryCache, type TeamBoardDetail,
} from "./team-watch-board.js";

type Options = Record<string, string | boolean>;
type Me = { role: string; providerCapabilities?: Record<string, ProviderCapabilities> };
type Key = BoardInputToken | { type: "key"; key: "left" | "right" };
type EntryHead = BoardEntryCache["entries"][number];
type AnswerRequest = { text: string; requestId: string };
type Answer = {
  stopKey: string; title: string; decision: SwarmDecision; role: string; phase: SwarmAnswerPanel["phase"]; draft: string;
  request?: AnswerRequest; sent: boolean; message?: string;
};
type Unconfirmed = { title: string; unsure: boolean };
type BoardView = {
  teamId: string;
  team?: SwarmTeamRecord;
  cache: BoardEntryCache;
  bodies: Map<string, unknown>;
  post?: string;
  member?: string;
  focus: "post" | "member";
};
export type SwarmHandoff = { kind: "mission"; id: string; selected: string } | { kind: "log"; teamId: string; member?: string; home?: true };
export type SwarmRuntime = {
  pollIntervalMs?: number; write?: (chunk: string) => void; raise?: (signal: NodeJS.Signals) => void;
  selected?: string; teamId?: string; member?: string;
};

const STALE_NOTICE = "This decision was answered or changed elsewhere.";
const ROLE_NOTICE = "This key can no longer answer the decision.";
const UNSURE_NOTE = "The answer sent earlier was not confirmed. Check the decision before answering again.";
const GONE_NOTICE = "This team is not on the host.";
const PICK_NOTICE = "Select a team member with ←→ to open its log.";
const ENTER_SCREEN = "\x1b[?2004h\x1b[?1049h\x1b[?25l";
const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l\x1b[?2004l";
const FRAME_MS = 400;
const BODY_LIMIT = 100;
const REFRESH_READS = 6;
const SIDE_ARROWS = /\x1b[[O]([CD])/g;
const teamPath = (teamId: string) => `/teams/${encodeURIComponent(teamId)}`;
const statusOf = (error: unknown) => (error as { status?: unknown } | undefined)?.status;
const codeOf = (error: unknown) => (error as { code?: unknown } | undefined)?.code;
const failureOf = (error: unknown) => clean((error as Error | undefined)?.message).replace(/\.$/, "");
const decisionKey = ({ owner, ownerId, decisionId }: SwarmDecision) => `${owner}/${ownerId}/${decisionId}`;
const boardView = (teamId: string, member?: string): BoardView => ({
  teamId, cache: createBoardEntryCache(), bodies: new Map(), member, focus: member ? "member" : "post",
});

function refreshReads(api: Api): Api {
  const slots = requestSlots(REFRESH_READS);
  return { request: api.request, json: <T>(path: string, body?: unknown, signal?: AbortSignal) => slots(() => api.json<T>(path, body, signal), signal) };
}

export async function readSwarmModel(api: Api, who: Me | Promise<Me>, signal?: AbortSignal, now = Date.now()): Promise<Pick<SwarmSnapshot, "model" | "teams" | "missions">> {
  const [me, sessions, teams, missions] = await Promise.all([
    who,
    api.json<{ sessions: SwarmSession[] }>("/sessions", undefined, signal).then(value => value.sessions),
    api.json<{ teams: SwarmTeamRecord[] }>("/teams?view=list", undefined, signal).then(value => value.teams),
    api.json<{ missions: SwarmMissionRecord[] }>("/missions", undefined, signal).then(value => value.missions),
  ]);
  return { model: buildSwarm({ sessions, teams, missions, providerCapabilities: me.providerCapabilities, role: me.role, now }), teams, missions };
}

export async function readSwarm(api: Api, who: Me | Promise<Me>, signal?: AbortSignal, now = Date.now(), decisions = false): Promise<SwarmSnapshot> {
  const [{ model, teams, missions }, goals, routines, cpuPercent] = await Promise.all([
    readSwarmModel(api, who, signal, now),
    api.json<{ goals: SwarmGoalRecord[] }>("/goals", undefined, signal).then(value => value.goals),
    api.json<{ routines: SwarmRoutineRecord[] }>("/routines", undefined, signal).then(value => value.routines,
      error => (error instanceof HttpError && (error.status === 403 || error.status === 404) ? null : Promise.reject(error))),
    api.json<{ cpu?: { usagePercent: number | null } }>("/machine/resources", undefined, signal).then(value => value.cpu?.usagePercent ?? null, () => undefined),
  ]);
  const asked = decisions && (teams.some(team => team.decisions.some(item => item.revision === team.revision && !item.answer))
    || missions.some(mission => mission.decisions.some(item => !item.answer)));
  const answerable = asked ? (await api.json<{ decisions: SwarmAnswerable[] }>("/decision-queue", undefined, signal)).decisions : [];
  return { model, teams, missions, goals, routines, cpuPercent, answerable };
}

function detailLines(head: EntryHead, body: unknown): string[] {
  const text = teamBoardText({}, [head], { selectedEntryId: head.entryId, detailOpen: true, kindFilterIndex: 0, follow: false }, { head, body }, "", false, 200).split("\n");
  const start = text.findIndex(line => line.startsWith("ENTRY DETAIL"));
  const lines = start < 0 ? [] : text.slice(start + 1, -2).map(line => line.trim()).filter(Boolean);
  return lines.some(line => /^(?:Summary|Text|Question):/.test(line)) ? lines : [head.summary, ...lines];
}

function shownEntry(view: BoardView): EntryHead | undefined {
  const { entries } = view.cache;
  const chosen = view.post === undefined ? undefined : entries.find(entry => entry.entryId === view.post);
  if (!chosen) view.post = undefined;
  return chosen ?? entries.at(-1);
}

async function readBoard(api: Api, view: BoardView, signal: AbortSignal): Promise<void> {
  const [team, cache] = await Promise.all([
    api.json<SwarmTeamRecord>(teamPath(view.teamId), undefined, signal),
    syncBoardEntryCache(api, view.teamId, view.cache, signal),
  ]);
  view.team = team;
  view.cache = cache;
  if (cache.deleted) {
    view.bodies.clear();
    view.post = undefined;
    return;
  }
  const head = shownEntry(view);
  if (!head) return;
  const known = view.bodies.has(head.entryId);
  const legacyOld = !cache.syncSupported
    && cache.entries.indexOf(head) < cache.entries.length - LEGACY_TAIL_REVALIDATE_ENTRIES
    && (cache.legacyTicks ?? 0) % LEGACY_REVALIDATE_EVERY_TICKS === 0;
  let body = view.bodies.get(head.entryId);
  if (!known || legacyOld) {
    try {
      const detail = await api.json<TeamBoardDetail>(`${teamPath(view.teamId)}/entries/${encodeURIComponent(head.entryId)}`, undefined, signal);
      body = detail.body;
      if (detail.head?.entryId === head.entryId) view.cache = { ...cache, entries: cache.entries.map(entry => (entry === head ? detail.head : entry)) };
    } catch (error) {
      if (signal.aborted) throw error;
      if (!known) return;
    }
  }
  view.bodies.delete(head.entryId);
  view.bodies.set(head.entryId, body);
  const oldest = view.bodies.size > BODY_LIMIT ? view.bodies.keys().next().value : undefined;
  if (oldest !== undefined) view.bodies.delete(oldest);
}

async function sendAnswer(api: Api, decision: SwarmDecision, request: AnswerRequest, verify: boolean, stillSelected: () => boolean): Promise<"answered" | "stale"> {
  const { ownerId, decisionId, revision } = decision;
  if (decision.owner === "mission") {
    if (verify) return answerPinnedMissionDecision(api, { missionId: ownerId, decisionId, revision }, request.text, stillSelected, request.requestId);
    await api.json(`/missions/${ownerId}/answer/${decisionId}`, { requestId: request.requestId, revision, text: request.text });
    return "answered";
  }
  if (verify) {
    const latest = await api.json<{ decisions: { id: string; answer?: string }[] }>(teamPath(ownerId));
    if (!stillSelected()) return "stale";
    const open = latest.decisions.find(item => item.id === decisionId);
    if (!open || open.answer) return "stale";
  }
  await api.json(`${teamPath(ownerId)}/decisions/${encodeURIComponent(decisionId)}/answer`, { requestId: request.requestId, revision, text: request.text });
  return "answered";
}

export async function swarmScreen(api: Api, options: Options, runtime: SwarmRuntime = {}): Promise<SwarmHandoff | undefined> {
  const writeOut = runtime.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const abort = new AbortController();
  const reads = refreshReads(api);
  const tty = Boolean(process.stdout.isTTY && process.stdin.isTTY && !options["--json"]);
  let me = await reads.json<Me>("/me", undefined, abort.signal);
  let view = runtime.teamId ? boardView(runtime.teamId, runtime.member) : undefined;
  if (!tty) {
    const now = Date.now();
    if (view) await readBoard(reads, view, abort.signal);
    if (options["--json"] && view) writeOut(`${JSON.stringify({ team: view.team, entries: view.cache.entries }, null, 2)}\n`);
    else {
      const snapshot = await readSwarm(reads, me, abort.signal, now);
      const home = swarmHome(snapshot, now, me.role);
      const plain = { width: process.stdout.columns || 80, color: "none" as const, now };
      if (options["--json"]) writeOut(`${JSON.stringify({ model: snapshot.model, goals: snapshot.goals, routines: snapshot.routines }, null, 2)}\n`);
      else if (view?.team) {
        const head = shownEntry(view);
        const message = head && view.bodies.has(head.entryId) ? { entryId: head.entryId, lines: detailLines(head, view.bodies.get(head.entryId)) } : undefined;
        writeOut(`${boardFrame(swarmBoard(snapshot, home, view.team, view.cache.entries, now, me.role), { ...plain, message }).join("\n")}\n`);
      } else writeOut(`${homeFrame(snapshot, home, plain).join("\n")}\n`);
    }
    return undefined;
  }

  const color = colorDepth(process.env, true);
  let snapshot: SwarmSnapshot | undefined;
  let home: SwarmHome = { trees: [], standing: [], stops: [] };
  let board: SwarmBoard | undefined;
  let selected = runtime.selected, index = 0, tick = 0, notice = "", painted = "", active = true, stale = false;
  let picked = view ? undefined : runtime.member;
  let wake = new AbortController();
  let handoff: SwarmHandoff | undefined;
  let answer = undefined as Answer | undefined;
  let failure = undefined as { error: unknown } | undefined;
  const unconfirmed = new Map<string, Unconfirmed>();

  const quit = () => { active = false; abort.abort(); };
  const fail = (error: unknown) => { failure ??= { error }; quit(); };
  const refreshSoon = () => { stale = true; wake.abort(); };
  const warn = () => {
    for (const { title } of unconfirmed.values()) writeOut(`The answer for ${clean(title)} was sent but not confirmed. Check the decision before answering again.\n`);
  };
  const focusStop = (): SwarmStop | undefined => (view ? board?.stop : home.stops[index]);
  const close = (current: Answer, message: string) => {
    const unsure = unconfirmed.get(decisionKey(current.decision))?.unsure;
    Object.assign(current, { phase: "closed", message: unsure ? `${message} ${UNSURE_NOTE}` : message, request: undefined });
  };
  const rebuild = () => {
    if (!snapshot) return;
    const now = Date.now();
    home = swarmHome(snapshot, now, me.role);
    const kept = home.stops.findIndex(stop => stop.key === selected);
    index = kept >= 0 ? kept : Math.min(index, Math.max(0, home.stops.length - 1));
    selected = home.stops[index]?.key;
    if (!memberSeats(home.stops[index]).some(monkey => monkey.key === picked)) picked = undefined;
    const current = view;
    const team = current && (current.team ?? snapshot.teams.find(item => item.id === current.teamId));
    board = current && team ? swarmBoard(snapshot, home, team, current.cache.entries, now, me.role) : undefined;
    if (current && board) current.member = boardMember(board, current.member)?.key;
    if (answer?.phase !== "editing") return;
    const stop = focusStop(), pinned = answer.decision;
    if (stop?.key === answer.stopKey && stop.decision?.decisionId === pinned.decisionId && stop.decision.revision === pinned.revision) return;
    close(answer, me.role === answer.role ? STALE_NOTICE : ROLE_NOTICE);
  };
  const paint = () => {
    if (!active) return;
    const width = process.stdout.columns || 80;
    const shared = {
      width, height: process.stdout.rows || 24, color, now: Date.now(), tick, animate: true, interactive: true, notice,
      answer: answer && {
        title: answer.title, question: answer.decision.question, options: answer.decision.options, composer: answer.draft, phase: answer.phase, message: answer.message,
        recommendation: answer.decision.recommendation && recommendationLine(answer.decision.recommendation),
      },
    };
    let lines: string[];
    if (!snapshot || (view && !board)) lines = noticeFrame(notice || "Reading the swarm from the host…", width);
    else if (view && board) {
      const head = shownEntry(view);
      const message = head && view.bodies.has(head.entryId) ? { entryId: head.entryId, lines: detailLines(head, view.bodies.get(head.entryId)) } : undefined;
      lines = boardFrame(board, { ...shared, post: head?.entryId, member: view.member, focus: view.focus, message });
    } else lines = homeFrame(snapshot, home, { ...shared, selected, member: picked });
    const text = lines.join("\x1b[K\n");
    if (text === painted) return;
    painted = text;
    writeOut(`\x1b[H${text}\x1b[K\x1b[J`);
  };
  const move = (key: "up" | "down" | "left" | "right") => {
    notice = "";
    const step = key === "up" || key === "left" ? -1 : 1;
    const side = key === "left" || key === "right";
    const current = view;
    if (!current && side) {
      const seats = memberSeats(home.stops[index]);
      const at = seats.findIndex(monkey => monkey.key === picked);
      picked = seats[at < 0 ? (step > 0 ? 0 : seats.length - 1) : (at + step + seats.length) % seats.length]?.key;
    } else if (!current) {
      index = Math.min(Math.max(0, home.stops.length - 1), Math.max(0, index + step));
      selected = home.stops[index]?.key;
      picked = undefined;
    } else if (side) {
      const monkeys = rosterOrder(board?.monkeys ?? []);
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
      if (!current.bodies.has(entries[next]!.entryId)) refreshSoon();
    }
  };
  const open = () => {
    const stop = view ? undefined : home.stops[index];
    if (!stop) return;
    if (stop.open?.kind === "mission") { handoff = { kind: "mission", id: stop.open.id, selected: stop.key }; quit(); }
    else if (stop.open) {
      view = boardView(stop.open.id, picked);
      notice = "";
      rebuild();
      refreshSoon();
    } else notice = stop.kind === "solo" ? "Follow a solo session with infinite monitor SESSION_ID." : "A running goal or routine appears above as its own team.";
  };
  const beginAnswer = (draft: string) => {
    const stop = focusStop();
    if (!stop?.decision) { notice = view ? "This team has no decision you can answer here." : "The selected row has no decision you can answer here."; return; }
    answer = { stopKey: stop.key, title: stop.title, decision: stop.decision, role: me.role, phase: "editing", draft, sent: false };
    notice = "";
  };
  const guarded = (current: Answer): Api => ({
    request: api.request,
    json: <T>(path: string, body?: unknown, signal?: AbortSignal) => {
      if (body === undefined) return api.json<T>(path, undefined, signal ?? abort.signal);
      if (!active) return Promise.reject<T>(new Error("The swarm view closed before the answer was sent."));
      const key = decisionKey(current.decision);
      current.sent = true;
      unconfirmed.set(key, unconfirmed.get(key) ?? { title: current.title, unsure: false });
      return api.json<T>(path, body);
    },
  });
  const send = async (current: Answer) => {
    const retry = current.phase === "uncertain";
    if (!retry) {
      const text = current.draft.trim();
      if (!text) { notice = "Type an answer before pressing Enter."; paint(); return; }
      current.request = { text, requestId: randomUUID() };
    }
    const request = current.request!;
    const key = decisionKey(current.decision);
    Object.assign(current, { phase: "sending", sent: false, message: undefined });
    notice = "";
    paint();
    try {
      const result = await sendAnswer(guarded(current), current.decision, request, !retry, () => active && answer === current && focusStop()?.key === current.stopKey);
      if (result === "answered") unconfirmed.delete(key);
      if (!active || answer !== current) return;
      if (result === "stale") close(current, STALE_NOTICE);
      else { answer = undefined; notice = "Answer submitted."; refreshSoon(); }
    } catch (error) {
      const status = statusOf(error);
      const lost = status === 413 && codeOf(error) === "response-too-large";
      const refused = typeof status === "number" && status >= 400 && status < 500 && status !== 408 && !lost;
      const unsent = status === 429 ? (codeOf(error) === "busy" ? "The relay is busy. Nothing was sent" : "The host is busy. Nothing was recorded")
        : status === 413 && current.sent && !lost ? "The answer is too large. Nothing was recorded" : undefined;
      const pending = current.sent ? unconfirmed.get(key) : undefined;
      if (pending && refused && !pending.unsure) unconfirmed.delete(key);
      else if (pending && !refused) pending.unsure = true;
      if (!active || answer !== current) return;
      const message = failureOf(error);
      if (status === 401 || status === 403) close(current, `${message}.`);
      else if (unsent && retry) Object.assign(current, { phase: "uncertain", message: `${unsent} by this retry. Press Enter to retry the same answer, or Esc to stop.` });
      else if (unsent) {
        Object.assign(current, { phase: "editing", request: undefined });
        notice = `${unsent}. Press Enter to try again.`;
      } else if (status === 404 || status === 410 || (current.sent && refused)) close(current, STALE_NOTICE);
      else if (!current.sent) {
        Object.assign(current, { phase: "editing", request: undefined });
        notice = `The decision could not be checked: ${message}. Nothing was sent. Press Enter to try again.`;
      } else Object.assign(current, { phase: "uncertain", message: `Answer not confirmed: ${message}. Press Enter to retry the same answer, or Esc to stop.` });
    }
    paint();
  };
  const answerKey = (current: Answer, token: Key) => {
    if (current.phase === "sending") notice = "Answer submission is in progress.";
    else if (current.phase === "uncertain") { if (token.type === "key" && token.key === "enter") void send(current).catch(fail); }
    else if (current.phase === "closed") return;
    else if (token.type === "text") { current.draft += token.text; notice = ""; }
    else if (token.key === "enter") void send(current).catch(fail);
    else if (token.key === "backspace") { current.draft = Array.from(current.draft).slice(0, -1).join(""); notice = ""; }
    else notice = "Press Esc to cancel the answer before moving.";
  };
  const escape = () => {
    const current = answer;
    if (current?.phase === "sending") { notice = "Answer submission is in progress."; return; }
    if (current) {
      const unsure = unconfirmed.get(decisionKey(current.decision))?.unsure;
      answer = undefined;
      notice = current.phase === "editing" ? "Answer cancelled."
        : unsure ? `The answer for ${clean(current.title)} was not confirmed. Check the decision before answering again.` : "";
      if (current.phase !== "editing") refreshSoon();
    } else if (view) {
      selected = `team:${view.teamId}`;
      view = undefined;
      notice = "";
      rebuild();
    }
  };
  const parse = createBoardInputParser();
  const keysOf = (text: string): Key[] => {
    if (answer) return parse(text);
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
    if (String(data) === "\x1b") { escape(); paint(); return; }
    for (const token of keysOf(String(data))) {
      if (token.type === "key" && token.key === "interrupt") { quit(); return; }
      if (answer) answerKey(answer, token);
      else if (token.type === "text") {
        const [first, ...rest] = token.pasted ? [] : Array.from(token.text);
        if (first === "q") { quit(); return; }
        const stop = first !== "l" || view ? undefined : home.stops[index];
        if (first === "l" && view && board) { handoff = { kind: "log", teamId: view.teamId, member: view.member }; quit(); return; }
        if (stop && memberSeats(stop).some(monkey => monkey.key === picked)) { handoff = { kind: "log", teamId: stop.id, member: picked, home: true }; quit(); return; }
        if (first === "l" && snapshot && !view) notice = PICK_NOTICE;
        if (first === "a") beginAnswer(rest.join(""));
      } else if (token.key === "enter") open();
      else if (token.key === "up" || token.key === "down" || token.key === "left" || token.key === "right") move(token.key);
      paint();
    }
  };
  const onResize = () => { painted = ""; paint(); };
  const onTick = () => {
    try { tick += 1; paint(); } catch (error) { fail(error); }
  };

  let animation: ReturnType<typeof setInterval> | undefined;
  let leave = () => {};
  try {
    leave = openCliScreen({
      write: writeOut, enter: ENTER_SCREEN, leave: LEAVE_SCREEN, onData, onResize, onStop: quit, onError: fail, afterRestore: warn, raise: runtime.raise,
    });
    animation = setInterval(onTick, FRAME_MS);
    while (active) {
      stale = false;
      const current = view;
      const who = reads.json<Me>("/me", undefined, abort.signal);
      const [role, seen, shown] = await Promise.allSettled([
        who, readSwarm(reads, who, abort.signal, Date.now(), true), current ? readBoard(reads, current, abort.signal) : undefined,
      ]);
      if (abort.signal.aborted) break;
      if (role.status === "fulfilled") me = role.value;
      if (seen.status === "fulfilled") snapshot = seen.value;
      const lost = current !== undefined && current === view && shown.status === "rejected" && [404, 410].includes(statusOf(shown.reason) as number);
      if (lost) {
        selected = `team:${current.teamId}`;
        view = undefined;
      }
      rebuild();
      const failed = seen.status === "rejected" ? seen : shown.status === "rejected" && !lost ? shown : undefined;
      if (lost) notice = GONE_NOTICE;
      else if (failed) notice = `Update failed: ${failureOf(failed.reason)}. Showing the last received swarm.`;
      else if (notice.startsWith("Update failed: ")) notice = "";
      paint();
      if (stale) continue;
      wake = new AbortController();
      try { await delay(runtime.pollIntervalMs ?? 2000, undefined, { signal: AbortSignal.any([abort.signal, wake.signal]) }); } catch { if (abort.signal.aborted) break; }
    }
  } catch (error) {
    fail(error);
  } finally {
    active = false;
    clearInterval(animation);
    try { leave(); } catch (error) { failure ??= { error }; }
  }
  if (failure) throw failure.error;
  return handoff;
}

export async function handleSwarmClientCommand(
  positional: string[], options: Options, api: Api, runtime: Pick<SwarmRuntime, "pollIntervalMs" | "write" | "raise"> = {},
): Promise<boolean> {
  if (positional.length > 1) throw new Error("Usage: infinite swarm [TEAM_ID] [--json]");
  let ended = false;
  const raise = (signal: NodeJS.Signals) => { ended = true; (runtime.raise ?? raiseSignal)(signal); };
  let next: SwarmRuntime = { ...runtime, raise, teamId: positional[0] };
  for (;;) {
    const handoff = await swarmScreen(api, options, next);
    if (!handoff || ended) return true;
    if (handoff.kind === "mission") {
      await runMissionWatch(api, handoff.id);
      next = { ...runtime, raise, selected: handoff.selected };
    } else {
      await runTeamWatch({
        subcommand: "watch", id: handoff.teamId, api,
        options: { json: false, logs: true, board: false, memberId: handoff.member, pollIntervalMs: runtime.pollIntervalMs, onOut: runtime.write, raise },
      });
      if (ended) return true;
      next = handoff.home
        ? { ...runtime, raise, selected: `team:${handoff.teamId}`, member: handoff.member }
        : { ...runtime, raise, teamId: handoff.teamId, member: handoff.member };
    }
  }
}
