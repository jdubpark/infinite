import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { buildSwarm, type ProviderCapabilities, type SwarmSession } from "@infinite/attention/swarm";
import { answerPinnedMissionDecision, createBoardInputParser } from "./board-cli.js";
import type { ClientApi as Api, ClientConfig } from "./client-api.js";
import { runMissionWatch } from "./mission-watch.js";
import { recommendationLine } from "./question-recommendation.js";
import {
  clean, colorDepth, swarmFrame, swarmRows,
  type SwarmAnswerPanel, type SwarmDecision, type SwarmGoalRecord, type SwarmMissionRecord, type SwarmRoutineRecord, type SwarmRow,
  type SwarmSnapshot, type SwarmTeamRecord,
} from "./swarm-render.js";
import { handleTeamClientCommand } from "./team-cli.js";

type Options = Record<string, string | boolean>;
type Me = { role: string; providerCapabilities?: Record<string, ProviderCapabilities> };
type OpenedRow = SwarmRow & { open: NonNullable<SwarmRow["open"]> };
type Pin = SwarmDecision & { rowKey: string; revision: number };
type DecisionRecord = {
  revision: number;
  decisions: { id: string; question: string; options: string[]; answer?: string; recommendation?: Parameters<typeof recommendationLine>[0] }[];
};
export type SwarmRuntime = { pollIntervalMs?: number; write?: (chunk: string) => void; selected?: string };

const REVIEW_NOTICE = "The selected decision changed. Review the latest state before answering.";
const FRAME_MS = 250;
const decisionPath = (decision: SwarmDecision) => `/${decision.owner === "mission" ? "missions" : "teams"}/${encodeURIComponent(decision.ownerId)}`;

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

export async function swarmScreen(api: Api, options: Options, runtime: SwarmRuntime = {}): Promise<OpenedRow | undefined> {
  const writeOut = runtime.write ?? ((chunk: string) => { process.stdout.write(chunk); });
  const abort = new AbortController();
  const tty = Boolean(process.stdout.isTTY && process.stdin.isTTY && !options["--json"]);
  const me = await api.json<Me>("/me", undefined, abort.signal);
  if (!tty) {
    const now = Date.now();
    const snapshot = await readSwarm(api, me, abort.signal, now);
    if (options["--json"]) writeOut(`${JSON.stringify({ model: snapshot.model, goals: snapshot.goals, routines: snapshot.routines }, null, 2)}\n`);
    else writeOut(`${swarmFrame(snapshot, swarmRows(snapshot, now, me.role), { width: process.stdout.columns || 80, color: "none", now }).join("\n")}\n`);
    return undefined;
  }

  const color = colorDepth(process.env, true);
  let snapshot: SwarmSnapshot | undefined;
  let rows: SwarmRow[] = [];
  let selected = runtime.selected, index = 0, tick = 0, notice = "", painted = "", active = true;
  let opened: OpenedRow | undefined;
  let answer: { pin: Pin; panel: Pick<SwarmAnswerPanel, "title" | "question" | "options" | "recommendation"> } | undefined;
  let preparing = false, inFlight = false, composer = "";
  let pending: { pin: Pin; text: string; requestId: string } | undefined;

  const stop = () => { active = false; abort.abort(); };
  const clearAnswer = (message: string) => {
    answer = undefined; preparing = false; pending = undefined; composer = ""; notice = message;
  };
  const paint = () => {
    if (!active) return;
    const text = snapshot
      ? swarmFrame(snapshot, rows, {
        width: process.stdout.columns || 80, height: process.stdout.rows || 24, color, now: Date.now(), tick, animate: true, interactive: true,
        selected, notice, answer: answer && { ...answer.panel, composer, sending: inFlight },
      }).join("\x1b[K\n")
      : clean(notice) || "Reading the swarm from the host…";
    if (text === painted) return;
    painted = text;
    writeOut(`\x1b[H${text}\x1b[K\x1b[J`);
  };
  const apply = (next: SwarmSnapshot) => {
    snapshot = next;
    rows = swarmRows(next, Date.now(), me.role);
    const kept = rows.findIndex(row => row.key === selected);
    index = kept >= 0 ? kept : Math.min(index, Math.max(0, rows.length - 1));
    selected = rows[index]?.key;
    const row = rows[index];
    if (answer && !inFlight && (row?.key !== answer.pin.rowKey || row?.decision?.decisionId !== answer.pin.decisionId)) clearAnswer(REVIEW_NOTICE);
  };
  const beginAnswer = async () => {
    const row = rows[index];
    const decision = row?.decision;
    if (!row || !decision) { notice = "The selected row has no decision to answer here."; paint(); return; }
    preparing = true; composer = ""; pending = undefined; notice = "Loading the selected decision…";
    paint();
    try {
      const record = await api.json<DecisionRecord>(decisionPath(decision), undefined, abort.signal);
      const open = record.decisions.find(item => item.id === decision.decisionId);
      if (selected !== row.key) clearAnswer(REVIEW_NOTICE);
      else if (!open || open.answer !== undefined) clearAnswer("The selected decision is no longer open. Review the latest state.");
      else {
        preparing = false; notice = "";
        answer = {
          pin: { ...decision, rowKey: row.key, revision: record.revision },
          panel: { title: row.title, question: open.question, options: open.options ?? [], recommendation: open.recommendation && recommendationLine(open.recommendation) },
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
      const row = rows[index];
      if (!row) return;
      if (row.open) { opened = { ...row, open: row.open }; stop(); return; }
      const session = row.lead.length === 1 ? row.lead[0]!.sessionId : undefined;
      notice = row.kind === "solo" ? `Follow a solo session with infinite monitor ${session ?? "SESSION_ID"}.`
        : row.kind === "routine" ? `No run of this routine is active. Inspect it with infinite routine status ${row.id}.`
          : "No team is running for this standing goal right now.";
      return;
    }
    const text = composer.trim();
    if (!text) { notice = "Type an answer before pressing Enter."; return; }
    if (!pending || pending.pin !== current.pin || pending.text !== text) pending = { pin: current.pin, text, requestId: randomUUID() };
    const request = pending;
    const stillPinned = () => answer === current && selected === current.pin.rowKey;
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
  };
  const parse = createBoardInputParser();
  const onData = (data: string | Buffer) => {
    if (String(data) === "\u001b") {
      if (answer && !inFlight) { clearAnswer("Answer cancelled."); paint(); }
      return;
    }
    for (const token of parse(data)) {
      if (token.type === "key" && token.key === "interrupt") { stop(); return; }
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
        } else if (!token.pasted && !preparing && token.text === "q") { stop(); return; }
        else if (!token.pasted && !preparing && token.text === "a") void beginAnswer();
        continue;
      }
      if (token.key === "backspace") {
        if (!answer) continue;
        composer = Array.from(composer).slice(0, -1).join("");
        if (pending && pending.text !== composer.trim()) pending = undefined;
      } else if (answer || preparing) notice = "Press Esc to cancel the answer before moving.";
      else {
        index = Math.min(Math.max(0, rows.length - 1), Math.max(0, index + (token.key === "up" ? -1 : 1)));
        selected = rows[index]?.key;
        notice = "";
      }
      paint();
    }
  };
  const onResize = () => { painted = ""; paint(); };

  writeOut("\x1b[?2004h\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true); process.stdin.setEncoding("utf8"); process.stdin.resume();
  process.stdin.on("data", onData); process.stdout.on("resize", onResize);
  process.once("SIGINT", stop);
  const animation = setInterval(() => { tick += 1; paint(); }, FRAME_MS);
  try {
    do {
      try {
        apply(await readSwarm(api, me, abort.signal));
        if (notice.startsWith("Update failed: ")) notice = "";
      } catch (error) {
        if (abort.signal.aborted) break;
        notice = `Update failed: ${clean((error as Error).message).replace(/\.$/, "")}. Showing the last received swarm.`;
      }
      paint();
      try { await delay(runtime.pollIntervalMs ?? 2000, undefined, { signal: abort.signal }); } catch { break; }
    } while (active);
  } finally {
    clearInterval(animation);
    process.off("SIGINT", stop);
    process.stdin.off("data", onData); process.stdout.off("resize", onResize);
    process.stdin.setRawMode(false); process.stdin.pause();
    writeOut("\x1b[?25h\x1b[?1049l\x1b[?2004l");
  }
  return opened;
}

export async function handleSwarmClientCommand(positional: string[], options: Options, config: ClientConfig, api: Api, configPath: string): Promise<boolean> {
  if (positional.length) throw new Error("Usage: infinite swarm [--json]");
  for (let selected: string | undefined; ;) {
    const row = await swarmScreen(api, options, { selected });
    if (!row) return true;
    selected = row.key;
    if (row.open.kind === "mission") await runMissionWatch(api, row.open.id);
    else await handleTeamClientCommand("team", ["watch", row.open.id], {}, config, api, configPath, ["team", "watch", row.open.id]);
  }
}
