import { setTimeout as delay } from "node:timers/promises";
import type { ClientApi } from "./client-api.js";
import { openCliScreen } from "./cli-screen.js";
import type { EntryPage } from "./evidence/blackboard.js";
import type { EntryCurrentResponse, EntrySyncResponse, SyncResyncReason } from "./evidence/blackboard-sync.js";
import type { EntryHead, EntryKind } from "./evidence/entry-types.js";
import {
  canAskForBrief,
  clean,
  decisionLines,
  failedTeamBriefRow,
  roleNames,
  short,
  teamHeading,
  teamLogsText,
  teamMonitorText,
  teamSummaryText,
  teamWatchCommand,
  teamWatchFrame,
  teamWatchScreen,
  waitReasonLines,
  wrapText,
  type TeamBriefRow,
  type TeamWatchCommand,
} from "./team-watch.js";
import { chooseTeamBrief, orderedTeamMembers, summaryMember, teamBriefMembers, type TeamBriefStatus } from "@infinite/attention";

export type WatchApi = ClientApi;

export const BOARD_KIND_FILTERS: readonly (EntryKind | "all")[] = [
  "all",
  "check",
  "integration",
  "report",
  "direction",
  "contract",
  "finding",
  "blocker",
  "handoff",
];

export type TeamBoardState = {
  selectedEntryId: string | null;
  detailOpen: boolean;
  kindFilterIndex: number;
  follow: boolean;
};

export type TeamBoardDetail = {
  head: EntryHead;
  body: unknown;
};

export function createTeamBoardState(): TeamBoardState {
  return { selectedEntryId: null, detailOpen: false, kindFilterIndex: 0, follow: true };
}

export function boardKindFilter(state: TeamBoardState): EntryKind | "all" {
  return BOARD_KIND_FILTERS[state.kindFilterIndex % BOARD_KIND_FILTERS.length] ?? "all";
}

export function filterBoardEntries(entries: readonly EntryHead[], state: TeamBoardState): EntryHead[] {
  const kind = boardKindFilter(state);
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  return kind === "all" ? sorted : sorted.filter(entry => entry.kind === kind);
}

export function syncBoardEntries(state: TeamBoardState, entries: readonly EntryHead[]): {
  state: TeamBoardState;
  visible: EntryHead[];
  selected: EntryHead | null;
} {
  const visible = filterBoardEntries(entries, state);
  if (visible.length === 0) {
    return { state: { ...state, selectedEntryId: null }, visible, selected: null };
  }
  const existing = state.selectedEntryId ? visible.find(entry => entry.entryId === state.selectedEntryId) : undefined;
  const selected = state.follow ? visible[visible.length - 1]! : existing ?? visible[visible.length - 1]!;
  return {
    state: selected.entryId === state.selectedEntryId ? state : { ...state, selectedEntryId: selected.entryId },
    visible,
    selected,
  };
}

export function applyBoardCommand(
  state: TeamBoardState,
  command: TeamWatchCommand,
  entries: readonly EntryHead[],
): { state: TeamBoardState; jumpToMemberId?: string; needDetail?: string } {
  const synced = syncBoardEntries(state, entries);
  const { visible, selected } = synced;
  const current = synced.state;
  const index = selected ? visible.findIndex(entry => entry.entryId === selected.entryId) : -1;

  if (command === "up") {
    if (visible.length === 0) return { state: { ...current, follow: false } };
    const nextIndex = index > 0 ? index - 1 : 0;
    const nextId = visible[nextIndex]!.entryId;
    return { state: { ...current, follow: false, selectedEntryId: nextId }, ...(current.detailOpen ? { needDetail: nextId } : {}) };
  }
  if (command === "down") {
    if (visible.length === 0) return { state: current };
    const nextIndex = index >= 0 && index < visible.length - 1 ? index + 1 : visible.length - 1;
    const nextId = visible[nextIndex]!.entryId;
    return { state: { ...current, selectedEntryId: nextId }, ...(current.detailOpen ? { needDetail: nextId } : {}) };
  }
  if (command === "top") {
    const nextId = visible[0]?.entryId ?? null;
    return { state: { ...current, follow: false, selectedEntryId: nextId }, ...(current.detailOpen && nextId ? { needDetail: nextId } : {}) };
  }
  if (command === "bottom") {
    const nextId = visible[visible.length - 1]?.entryId ?? null;
    return { state: { ...current, selectedEntryId: nextId }, ...(current.detailOpen && nextId ? { needDetail: nextId } : {}) };
  }
  if (command === "enter") {
    if (!selected) return { state: current };
    const detailOpen = !current.detailOpen;
    return {
      state: { ...current, detailOpen },
      ...(detailOpen ? { needDetail: selected.entryId } : {}),
    };
  }
  if (command === "prev") {
    const nextFilterIndex = (current.kindFilterIndex + 1) % BOARD_KIND_FILTERS.length;
    const nextSynced = syncBoardEntries({ ...current, kindFilterIndex: nextFilterIndex }, entries);
    return {
      state: nextSynced.state,
      ...(nextSynced.state.detailOpen && nextSynced.selected ? { needDetail: nextSynced.selected.entryId } : {}),
    };
  }
  if (command === "follow") {
    const follow = !current.follow;
    const nextSynced = syncBoardEntries({ ...current, follow }, entries);
    return {
      state: nextSynced.state,
      ...(nextSynced.state.detailOpen && nextSynced.selected ? { needDetail: nextSynced.selected.entryId } : {}),
    };
  }
  if (command === "openMember") {
    if (selected?.authorMemberId) return { state: current, jumpToMemberId: selected.authorMemberId };
    return { state: current };
  }
  return { state: current };
}

function authorityLabel(authority: EntryHead["authority"]): string {
  if (authority === "receipt") return "Host receipt";
  if (authority === "direction") return "Owner direction";
  return "Agent claim";
}

function entryClock(iso: string): string {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed)
    ? short(iso, 16)
    : new Date(parsed).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function overviewLines(lines: string[], team: any): void {
  const tasks = Array.isArray(team?.tasks) ? team.tasks : [];
  const criteria = Array.isArray(team?.goal?.record?.criteria) ? team.goal.record.criteria : [];
  const assessment = team?.assessment;
  const members = Array.isArray(team?.members) ? team.members : [];
  const revision = team?.revision;
  lines.push("", "OVERVIEW");
  if (criteria.length > 0) {
    for (const criterion of criteria) {
      const id = String(criterion.id ?? "");
      const label = id === "c0" && !criterion.statement ? short(team?.goal?.successCriteria || "Primary objective", 90) : short(criterion.statement, 90);
      const linked = tasks.filter((task: any) => Array.isArray(task?.criterionRefs?.criteria) && task.criterionRefs.criteria.includes(id));
      const integrated = linked.filter((task: any) => task?.status === "integrated").length;
      const assessed = Array.isArray(assessment?.criteria) ? assessment.criteria.find((item: any) => item?.id === id)?.state : undefined;
      const provisional = assessed ? ` · provisional: ${clean(assessed)}` : "";
      lines.push(`  ${clean(id)}  ${integrated}/${linked.length} tasks integrated${provisional} · ${label}`);
    }
  } else if (tasks.length > 0) {
    const integrated = tasks.filter((task: any) => task?.status === "integrated").length;
    const provisional = assessment?.result ? ` · provisional: ${clean(assessment.result)}` : "";
    lines.push(`  Tasks: ${integrated} of ${tasks.length} integrated${provisional}`);
  } else {
    lines.push("  No tasks planned yet.");
  }
  const active = members.filter((member: any) => member?.revision === revision && ["queued", "running", "waiting"].includes(member?.status));
  const finished = members.length - active.length;
  const activeText = active.length
    ? active.slice(0, 4).map((member: any) => {
        const flags = [member.stalledAt ? "stalled" : "", member.spinnerOnlySince ? "spinner-only" : ""].filter(Boolean);
        const flagText = flags.length ? ` [${flags.join(", ")}]` : "";
        return `${roleNames[member.role] ?? clean(member.role)} ${clean(member.status)}${member.taskId ? `(${clean(member.taskId)})` : ""}${flagText}`;
      }).join(", ")
    : "none";
  lines.push(`  Roster: Active (${active.length}) ${activeText} · Finished (${finished})`);
}

function detailBodyLines(lines: string[], detail: TeamBoardDetail): void {
  const body = typeof detail.body === "object" && detail.body !== null && !Array.isArray(detail.body)
    ? detail.body as Record<string, unknown>
    : null;
  if (!body) {
    lines.push(`  ${short(JSON.stringify(detail.body), 400)}`);
    return;
  }
  if (typeof body.command === "object" && body.command !== null) {
    const cmd = body.command as { command?: unknown; args?: unknown[] };
    const text = [String(cmd.command ?? ""), ...(Array.isArray(cmd.args) ? cmd.args.map(String) : [])].filter(Boolean).join(" ");
    lines.push(`  Command: ${short(text, 200)}`);
  }
  if (typeof body.status === "string") lines.push(`  Status: ${clean(body.status)}${body.exitCode !== undefined ? ` · exit ${String(body.exitCode)}` : ""}${body.round !== undefined ? ` · round ${String(body.round)}` : ""}`);
  if (typeof body.taskId === "string") lines.push(`  Task: ${clean(body.taskId)}`);
  const commit = typeof body.headCommit === "string" ? body.headCommit : typeof body.commit === "string" ? body.commit : undefined;
  if (commit) lines.push(`  Commit: ${clean(commit)}`);
  const report = typeof body.report === "object" && body.report !== null ? body.report as Record<string, unknown> : null;
  if (report) {
    if (typeof report.verdict === "string") lines.push(`  Verdict: ${clean(report.verdict)}`);
    if (typeof report.summary === "string") lines.push(`  Summary: ${short(report.summary, 400)}`);
    if (typeof report.uiEvidence === "string") lines.push(`  UI evidence: ${short(report.uiEvidence, 300)}`);
    if (Array.isArray(report.acceptance)) {
      for (const item of report.acceptance.slice(0, 6)) {
        const row = item as { criterion?: unknown; verdict?: unknown; evidence?: unknown };
        lines.push(`  Acceptance #${String(row.criterion ?? "?")}: ${clean(row.verdict)} — ${short(row.evidence, 180)}`);
      }
    }
  } else if (typeof body.summary === "string") {
    lines.push(`  Summary: ${short(body.summary, 400)}`);
  }
  if (typeof body.changedPaths === "object" && body.changedPaths !== null) {
    const cp = body.changedPaths as { paths?: unknown[] };
    if (Array.isArray(cp.paths) && cp.paths.length > 0) lines.push(`  Changed: ${cp.paths.slice(0, 8).map(p => clean(p)).join(", ")}`);
  }
  if (typeof body.question === "string") lines.push(`  Question: ${short(body.question, 240)}`);
  if (typeof body.text === "string") lines.push(`  Text: ${short(body.text, 400)}`);
  if (typeof body.output === "string" && body.output.trim()) {
    lines.push("  Output:");
    for (const line of body.output.trim().split(/\r?\n/).slice(-8)) lines.push(`    ${short(line, 240)}`);
  }
}

export function teamBoardText(
  team: any,
  entries: readonly EntryHead[],
  boardState: TeamBoardState,
  detail: TeamBoardDetail | null,
  checkedAt = "",
  interactive = false,
  width = 80,
): string {
  const lines = teamHeading(team, "board");
  if (team?.reason) lines.push(`Reason: ${short(team.reason, 400)}`);
  waitReasonLines(lines, team);
  decisionLines(lines, team);
  overviewLines(lines, team);
  const membersById = new Map<string, any>((Array.isArray(team?.members) ? team.members : []).map((m: any) => [m.memberId, m]));
  const synced = syncBoardEntries(boardState, entries);
  const kindLabel = boardKindFilter(synced.state);
  const countLabel = synced.visible.length === entries.length
    ? `${synced.visible.length}`
    : `${synced.visible.length} of ${entries.length}`;
  lines.push("", `BLACKBOARD ENTRIES (${countLabel}) · filter ${kindLabel} · follow ${synced.state.follow ? "on" : "off"}`);
  if (synced.visible.length === 0) {
    lines.push("  No blackboard entries match this filter.");
  } else {
    for (const entry of synced.visible) {
      const marker = synced.selected?.entryId === entry.entryId ? ">" : " ";
      const member = entry.authorMemberId ? membersById.get(entry.authorMemberId) : undefined;
      const author = member
        ? roleNames[member.role] ?? clean(member.role)
        : entry.authorRole
          ? roleNames[entry.authorRole] ?? clean(entry.authorRole)
          : entry.author === "owner" ? "Owner" : "Host";
      const task = entry.taskId ? ` · ${clean(entry.taskId)}` : "";
      const commit = entry.headCommit ? ` · ${clean(entry.headCommit).slice(0, 7)}` : "";
      const stateTag = entry.state !== "active" ? ` · ${clean(entry.state)}` : "";
      lines.push(`${marker} seq ${entry.seq}  ${entryClock(entry.at)}  [${authorityLabel(entry.authority)}]  ${clean(entry.kind)}  ${author}${task}${commit}${stateTag}`);
      lines.push(`  ${short(entry.summary, Math.max(24, width - 4))}`);
    }
  }
  if (synced.state.detailOpen && synced.selected) {
    const sel = synced.selected;
    lines.push("", `ENTRY DETAIL · seq ${sel.seq} · ${clean(sel.entryId)}`);
    lines.push(`  Authority: ${authorityLabel(sel.authority)} · kind: ${clean(sel.kind)} · state: ${clean(sel.state)} · revision: ${sel.revision}`);
    if (sel.headCommit) lines.push(`  Commit: ${clean(sel.headCommit)}`);
    if (sel.supersedes) lines.push(`  Supersedes: ${clean(sel.supersedes)}`);
    if (detail && detail.head.entryId === sel.entryId) detailBodyLines(lines, detail);
    else lines.push("  Loading entry detail...");
  }
  const footer = interactive
    ? `↑↓ entry · enter detail · p filter (${kindLabel}) · f follow (${synced.state.follow ? "on" : "off"}) · o member logs · l logs · s summary · q quit`
    : `Summary: infinite team status ${clean(team?.id)} · Logs: infinite team status ${clean(team?.id)} --logs`;
  lines.push("", checkedAt ? `${clean(checkedAt)} · ${footer}` : footer);
  return lines.join("\n");
}

export function boardFocusOffset(
  text: string,
  rows: number,
  columns: number,
  currentOffset: number,
  detailOpen: boolean,
): number {
  const all = text.split("\n");
  all.pop();
  while (all.length && !all[all.length - 1]!.trim()) all.pop();
  const width = Math.max(1, columns || 80);
  const wrapped = wrapText(all.join("\n"), width);
  const visible = Math.max(1, Math.max(3, rows || 24) - 3);
  const selectedIdx = wrapped.findIndex(line => line.startsWith("> seq "));
  const detailIdx = detailOpen ? wrapped.findIndex(line => line.startsWith("ENTRY DETAIL ")) : -1;
  const focusStart = detailOpen && detailIdx >= 0 ? detailIdx : selectedIdx;
  if (focusStart < 0) return currentOffset;
  const focusEnd = detailOpen && detailIdx >= 0
    ? wrapped.length - 1
    : Math.min(wrapped.length - 1, focusStart + 1);
  if (focusStart < currentOffset) return focusStart;
  if (focusEnd >= currentOffset + visible) {
    return Math.min(focusStart, Math.max(0, focusEnd - visible + 1));
  }
  return currentOffset;
}

function eventLine(event: { type?: string; data?: Record<string, unknown> }) {
  const data = event.data ?? {};
  const label = event.type === "signal" ? String(data.kind ?? "Signal")
    : event.type === "input-result" ? (data.state === "delivered" ? "Input delivered" : "Input")
    : event.type === "lifecycle" ? `${String(data.status ?? "Session updated")}${data.outputTailIncomplete ? " (the recording may be missing the session's last output)" : ""}`
    : String(event.type ?? "Event");
  const detail = data.message ?? data.text ?? data.error;
  return typeof detail === "string" && detail.trim() ? `${label}: ${detail}` : label;
}

async function teamBriefRows(api: WatchApi, team: any, signal: AbortSignal, previous: TeamBriefRow[] = []): Promise<TeamBriefRow[]> {
  return Promise.all(teamBriefMembers(team).map(async member => {
    const sessionId = String(member.sessionId);
    try {
      return { sessionId, status: await api.json<TeamBriefStatus>(`/sessions/${sessionId}/summary?status=1`, undefined, signal) };
    } catch (error) {
      if (signal.aborted) throw error;
      return failedTeamBriefRow(sessionId, clean((error as Error).message), previous);
    }
  }));
}

async function memberLog(api: WatchApi, member: any, signal: AbortSignal) {
  const sessionId = String(member.sessionId);
  const detail = await api.json<{ screen?: string; seq?: number }>(`/sessions/${sessionId}`, undefined, signal);
  const after = Math.max(0, Number(detail?.seq ?? 0) - 80);
  const page = await api.json<{ events?: { at?: string; type?: string; data?: Record<string, unknown> }[] }>(
    `/sessions/${sessionId}/events?after=${after}&types=lifecycle,signal,input-result&limit=80`,
    undefined,
    signal,
  );
  return { screen: detail?.screen, events: (page.events ?? []).map(event => ({ at: event.at, text: eventLine(event) })) };
}

function shiftMember(members: any[], memberId: string, direction: 1 | -1) {
  const index = members.findIndex(member => member?.memberId === memberId);
  if (index < 0) return String(members[0]?.memberId ?? "");
  return String(members[(index + direction + members.length) % members.length]?.memberId ?? "");
}

function preferredMember(team: any, memberId: string, followRunning: boolean) {
  const ordered = orderedTeamMembers(team).filter(member => member?.sessionId);
  const current = ordered.filter(member => member?.revision === team?.revision);
  const pool = current.length ? current : ordered;
  if (!followRunning && memberId) {
    const selected = ordered.find(member => member?.memberId === memberId);
    if (selected) return selected;
  }
  return pool.find(member => member?.status === "running" || member?.status === "waiting") ?? pool[0];
}

async function printTeamLogs(api: WatchApi, team: any, signal: AbortSignal) {
  const current = orderedTeamMembers(team).filter(member => member?.revision === team?.revision && member?.sessionId);
  const shown = current.slice(0, 8);
  if (!shown.length) {
    console.log(`${clean(team?.id)} · review logs\n\nNo agents are in this revision.\n`);
    return;
  }
  const recorded = await Promise.all(shown.map(async member => {
    try { return { member, ...(await memberLog(api, member, signal)) }; }
    catch (error) {
      if (signal.aborted) throw error;
      return { member, screen: `Log unavailable: ${clean((error as Error).message)}`, events: [] as { at?: string; text?: string }[] };
    }
  }));
  for (const item of recorded) console.log(`${teamLogsText(team, shown, item.member, item.screen, item.events)}\n`);
  if (current.length > shown.length) console.log(`+ ${current.length - shown.length} more agents. Follow one with infinite team watch ${clean(team?.id)} --logs\n`);
}

export async function askForBrief(api: WatchApi, team: any, rows: TeamBriefRow[], signal: AbortSignal, show: (text: string) => void, checkedAt: string): Promise<TeamBriefRow[]> {
  const chosen = chooseTeamBrief(rows, summaryMember(team)?.sessionId);
  if (!chosen || !canAskForBrief(team, rows)) return rows;
  const card = teamSummaryText(team, rows, checkedAt, true, Date.now()).split("\n");
  const footer = card.pop() ?? "";
  show([...card, "", "Refreshing the Brief. This can take a few minutes.", "", footer].join("\n"));
  try {
    const summary = await api.json<TeamBriefStatus["summary"]>(`/sessions/${chosen.sessionId}/summary?after=0`, undefined, signal, undefined, undefined, 180000);
    const ready = Boolean(summary?.repository?.brief?.summary || summary?.text);
    const next: TeamBriefRow = { sessionId: chosen.sessionId, status: { state: ready ? "ready" : "empty", summary, ...(ready ? {} : { error: "No recorded chat is available for a repository brief." }) } };
    return [...rows.filter(row => row.sessionId !== chosen.sessionId), next];
  } catch (error) {
    if (signal.aborted) throw error;
    return [...rows.filter(row => row.sessionId !== chosen.sessionId), { sessionId: chosen.sessionId, status: { state: "failed", error: clean((error as Error).message) } }];
  }
}

const BOARD_PAGE_LIMIT = 100;
const MAX_SYNC_PAGES = 100;
const MAX_RETAINED_BOARD_ENTRIES = 600;
const CURRENT_REVALIDATE_BATCH = 100;
const MAX_SYNC_RECOVERY_ATTEMPTS = 2;
export const LEGACY_REVALIDATE_EVERY_TICKS = 5;
export const LEGACY_TAIL_REVALIDATE_ENTRIES = 100;

export type BoardInFlightSync = {
  cursor: string;
  isInitial: boolean;
  visibilityGeneration: string;
  staged: EntryHead[];
  resyncPreviousIds?: string[];
  invalidated?: boolean;
};

export type BoardEntryCache = {
  entries: EntryHead[];
  checkpoint: string | null;
  legacyCursor: number;
  legacyTicks?: number;
  syncSupported: boolean;
  visibilityGeneration?: string;
  deleted?: boolean;
  syncPending?: boolean;
  error?: string;
  changedIds?: ReadonlySet<string>;
  inFlight?: BoardInFlightSync;
};

export function createBoardEntryCache(): BoardEntryCache {
  return { entries: [], checkpoint: null, legacyCursor: 0, legacyTicks: 0, syncSupported: true };
}

const isValidBoardCursor = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function isSyncUnsupportedError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return status === 405 || (status === 404 && code !== "team-not-found");
}

export function isTeamNotFoundError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return status === 404 && (code === "team-not-found" || code === undefined);
}

function isSyncLimitError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return status === 413 && code === "sync-limit";
}

function validSyncPage(page: unknown, teamId: string): page is EntrySyncResponse {
  if (!page || typeof page !== "object") return false;
  const p = page as Partial<EntrySyncResponse>;
  return p.version === 1
    && p.runId === teamId
    && typeof p.visibilityGeneration === "string"
    && Array.isArray(p.changes)
    && Boolean(p.resync);
}

type SyncPassResult =
  | { kind: "ok"; entries: Map<string, EntryHead>; checkpoint: string; visibilityGeneration: string; isInitial: boolean }
  | { kind: "incomplete"; inFlight: BoardInFlightSync }
  | { kind: "resync"; reason: SyncResyncReason }
  | { kind: "mismatch" }
  | { kind: "unsupported" };

async function runSyncPass(
  api: Pick<WatchApi, "json">,
  teamId: string,
  start: { checkpoint?: string | null; inFlight?: BoardInFlightSync },
  committedEntries: readonly EntryHead[],
  signal: AbortSignal,
): Promise<SyncPassResult> {
  const encodedId = encodeURIComponent(teamId);
  const path = `/teams/${encodedId}/entries/sync`;
  const resuming = start.inFlight;
  const firstBody = resuming
    ? { cursor: resuming.cursor, limit: BOARD_PAGE_LIMIT }
    : { ...(start.checkpoint ? { checkpoint: start.checkpoint } : {}), limit: BOARD_PAGE_LIMIT };
  let page: EntrySyncResponse;
  try {
    page = await api.json<EntrySyncResponse>(path, firstBody, signal);
  } catch (error) {
    if (isSyncUnsupportedError(error)) return { kind: "unsupported" };
    throw error;
  }
  if (!page || page.version !== 1 || !Array.isArray(page.changes) || !page.resync) {
    return { kind: "unsupported" };
  }
  if (!validSyncPage(page, teamId)) return { kind: "mismatch" };
  if (page.resync.required && page.resync.reason !== "initial") {
    return { kind: "resync", reason: page.resync.reason };
  }
  const isInitial = resuming
    ? resuming.isInitial
    : start.checkpoint === null || start.checkpoint === undefined || (page.resync.required && page.resync.reason === "initial");
  const expectedVisGen = resuming ? resuming.visibilityGeneration : page.visibilityGeneration;
  if (page.visibilityGeneration !== expectedVisGen) return { kind: "mismatch" };
  const stagedMap = new Map<string, EntryHead>();
  for (const entry of resuming ? resuming.staged : isInitial ? [] : committedEntries) {
    stagedMap.set(entry.entryId, entry);
  }
  for (const change of page.changes) {
    if (change.type === "upsert") stagedMap.set(change.entryId, change.head);
    else stagedMap.delete(change.entryId);
  }
  let hops = 1;
  for (;;) {
    if (!page.more) {
      if (!page.checkpoint) return { kind: "mismatch" };
      return { kind: "ok", entries: stagedMap, checkpoint: page.checkpoint, visibilityGeneration: expectedVisGen, isInitial };
    }
    if (!page.nextCursor) return { kind: "mismatch" };
    if (hops >= MAX_SYNC_PAGES || signal.aborted) {
      return {
        kind: "incomplete",
        inFlight: {
          cursor: page.nextCursor,
          isInitial,
          visibilityGeneration: expectedVisGen,
          staged: [...stagedMap.values()],
          ...(resuming?.resyncPreviousIds ? { resyncPreviousIds: resuming.resyncPreviousIds } : {}),
          ...(resuming?.invalidated ? { invalidated: true } : {}),
        },
      };
    }
    page = await api.json<EntrySyncResponse>(path, { cursor: page.nextCursor, limit: BOARD_PAGE_LIMIT }, signal);
    hops += 1;
    if (!validSyncPage(page, teamId)) return { kind: "mismatch" };
    if (page.resync.required && page.resync.reason !== "initial") {
      return { kind: "resync", reason: page.resync.reason };
    }
    if (page.visibilityGeneration !== expectedVisGen) return { kind: "mismatch" };
    for (const change of page.changes) {
      if (change.type === "upsert") stagedMap.set(change.entryId, change.head);
      else stagedMap.delete(change.entryId);
    }
  }
}

async function revalidateEntryIds(
  api: Pick<WatchApi, "json">,
  teamId: string,
  ids: readonly string[],
  expectedVisGen: string,
  signal: AbortSignal,
): Promise<{ kind: "ok"; results: EntryCurrentResponse["results"] } | { kind: "mismatch" }> {
  if (ids.length === 0) return { kind: "ok", results: [] };
  const path = `/teams/${encodeURIComponent(teamId)}/entries/current`;
  const results: EntryCurrentResponse["results"] = [];
  const queue: string[][] = [];
  for (let i = 0; i < ids.length; i += CURRENT_REVALIDATE_BATCH) {
    queue.push(ids.slice(i, i + CURRENT_REVALIDATE_BATCH));
  }
  while (queue.length > 0) {
    if (signal.aborted) return { kind: "mismatch" };
    const batch = queue.shift()!;
    try {
      const response = await api.json<EntryCurrentResponse>(path, { entryIds: batch }, signal);
      if (!response || response.version !== 1 || response.runId !== teamId || !Array.isArray(response.results)) {
        return { kind: "mismatch" };
      }
      if (response.visibilityGeneration !== expectedVisGen) return { kind: "mismatch" };
      if (response.results.length !== batch.length) return { kind: "mismatch" };
      for (let i = 0; i < batch.length; i += 1) {
        if (response.results[i]?.entryId !== batch[i]) return { kind: "mismatch" };
      }
      results.push(...response.results);
    } catch (error) {
      if (isSyncLimitError(error) && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, mid), batch.slice(mid));
        continue;
      }
      throw error;
    }
  }
  return { kind: "ok", results };
}

function diffEntryIds(previousById: ReadonlyMap<string, EntryHead>, nextMap: ReadonlyMap<string, EntryHead>): Set<string> {
  const changedIds = new Set<string>();
  for (const [entryId, head] of nextMap) {
    const prev = previousById.get(entryId);
    if (!prev || prev.state !== head.state || prev.summary !== head.summary || prev.supersedes !== head.supersedes) {
      changedIds.add(entryId);
    }
  }
  for (const entryId of previousById.keys()) {
    if (!nextMap.has(entryId)) changedIds.add(entryId);
  }
  return changedIds;
}

async function finishBoardRecovery(
  api: Pick<WatchApi, "json">,
  teamId: string,
  previousById: ReadonlyMap<string, EntryHead>,
  previousIds: readonly string[],
  fresh: Extract<SyncPassResult, { kind: "ok" }>,
  signal: AbortSignal,
): Promise<{ kind: "ok"; cache: BoardEntryCache } | { kind: "mismatch" }> {
  const nextMap = new Map(fresh.entries);
  const unseenIds = previousIds.filter(entryId => !nextMap.has(entryId));
  if (unseenIds.length > 0) {
    const revalidated = await revalidateEntryIds(api, teamId, unseenIds, fresh.visibilityGeneration, signal);
    if (revalidated.kind !== "ok") return { kind: "mismatch" };
    for (const item of revalidated.results) {
      if (item.type === "upsert") nextMap.set(item.entryId, item.head);
      else nextMap.delete(item.entryId);
    }
  }
  const changedIds = diffEntryIds(previousById, nextMap);
  const entries = [...nextMap.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_BOARD_ENTRIES);
  const legacyCursor = entries.length > 0 ? entries[entries.length - 1]!.seq : 0;
  return {
    kind: "ok",
    cache: {
      entries,
      checkpoint: fresh.checkpoint,
      legacyCursor,
      syncSupported: true,
      visibilityGeneration: fresh.visibilityGeneration,
      changedIds,
    },
  };
}

async function syncBoardEntryCacheLegacy(
  api: Pick<WatchApi, "json">, teamId: string, cache: BoardEntryCache, signal: AbortSignal, legacyIncludeLimit = true,
): Promise<BoardEntryCache> {
  const merged = new Map<string, EntryHead>();
  const previousById = new Map<string, EntryHead>();
  for (const entry of cache.entries) {
    merged.set(entry.entryId, entry);
    previousById.set(entry.entryId, entry);
  }
  let nextSince = cache.legacyCursor;
  let finalCursor = cache.legacyCursor;
  const fetchPagesFrom = async (startSince: number, maxPages: number) => {
    let cursor = startSince;
    for (let hops = 0; hops < maxPages && !signal.aborted; hops += 1) {
      const query = legacyIncludeLimit
        ? (cursor > 0 ? `?since=${cursor}&limit=${BOARD_PAGE_LIMIT}` : `?limit=${BOARD_PAGE_LIMIT}`)
        : (cursor > 0 ? `?since=${cursor}` : "");
      const page = await api.json<EntryPage>(`/teams/${encodeURIComponent(teamId)}/entries${query}`, undefined, signal);
      const pageEntries = Array.isArray(page?.entries) ? page.entries : [];
      for (const entry of pageEntries) merged.set(entry.entryId, entry);
      const validCursor = isValidBoardCursor(page?.cursor);
      if (validCursor && page.cursor > finalCursor) finalCursor = page.cursor;
      if (!page?.more || pageEntries.length === 0 || !validCursor || page.cursor <= cursor) break;
      cursor = page.cursor;
    }
  };
  await fetchPagesFrom(nextSince, MAX_SYNC_PAGES);
  const nextTicks = (cache.legacyTicks ?? 0) + 1;
  if (cache.entries.length > 0 && nextTicks % LEGACY_REVALIDATE_EVERY_TICKS === 0 && !signal.aborted) {
    const tail = [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-LEGACY_TAIL_REVALIDATE_ENTRIES);
    const tailStart = tail.length > 0 ? Math.max(0, tail[0]!.seq - 1) : 0;
    await fetchPagesFrom(tailStart, 4);
  }
  const changedIds = diffEntryIds(previousById, merged);
  const entries = [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_BOARD_ENTRIES);
  return { entries, checkpoint: null, legacyCursor: finalCursor, legacyTicks: nextTicks, syncSupported: false, changedIds };
}

export async function syncBoardEntryCache(
  api: Pick<WatchApi, "json">, teamId: string, cache: BoardEntryCache, signal: AbortSignal, options?: { legacyIncludeLimit?: boolean },
): Promise<BoardEntryCache> {
  const legacyIncludeLimit = options?.legacyIncludeLimit ?? true;
  if (!cache.syncSupported) return syncBoardEntryCacheLegacy(api, teamId, cache, signal, legacyIncludeLimit);
  const previousById = new Map(cache.entries.map(entry => [entry.entryId, entry]));
  const deletedCache = (): BoardEntryCache => ({
    entries: [], checkpoint: null, legacyCursor: 0, syncSupported: true, deleted: true, changedIds: new Set(previousById.keys()),
  });
  const invalidatedErrorCache = (detail?: string): BoardEntryCache => ({
    entries: [], checkpoint: null, legacyCursor: 0, syncSupported: true,
    error: detail
      ? `Blackboard visibility changed and resync failed (${clean(detail)}); entries withheld until sync recovers.`
      : "Blackboard visibility changed and resync could not complete; entries withheld until sync recovers.",
    changedIds: new Set(previousById.keys()),
  });
  const catchSyncError = (error: unknown, isInvalidated: boolean): BoardEntryCache => {
    if (signal.aborted) throw error;
    if (isTeamNotFoundError(error)) return deletedCache();
    if (isInvalidated) return invalidatedErrorCache((error as Error).message);
    throw error;
  };
  let pass: SyncPassResult;
  try {
    pass = await runSyncPass(api, teamId, cache.inFlight ? { inFlight: cache.inFlight } : { checkpoint: cache.checkpoint }, cache.entries, signal);
  } catch (error) { return catchSyncError(error, Boolean(cache.inFlight?.invalidated)); }
  if (pass.kind === "unsupported") return syncBoardEntryCacheLegacy(api, teamId, { ...cache, syncSupported: false, inFlight: undefined }, signal, legacyIncludeLimit);
  if (pass.kind === "incomplete") {
    return cache.inFlight?.invalidated
      ? { entries: [], checkpoint: null, legacyCursor: 0, syncSupported: true, syncPending: true, inFlight: { ...pass.inFlight, invalidated: true } }
      : { ...cache, inFlight: pass.inFlight };
  }
  if (pass.kind === "ok") {
    if (cache.inFlight?.resyncPreviousIds) {
      try {
        const recovered = await finishBoardRecovery(api, teamId, previousById, cache.inFlight.resyncPreviousIds, pass, signal);
        if (recovered.kind === "ok") return recovered.cache;
      } catch (error) { return catchSyncError(error, Boolean(cache.inFlight.invalidated)); }
    } else {
      const changedIds = diffEntryIds(previousById, pass.entries);
      const entries = [...pass.entries.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_BOARD_ENTRIES);
      const legacyCursor = entries.length > 0 ? entries[entries.length - 1]!.seq : cache.legacyCursor;
      return { entries, checkpoint: pass.checkpoint, legacyCursor, syncSupported: true, visibilityGeneration: pass.visibilityGeneration, changedIds };
    }
  }
  if (pass.kind === "resync" && pass.reason === "run-deleted") return deletedCache();
  const invalidated = Boolean(cache.inFlight?.invalidated) || pass.kind === "mismatch"
    || (pass.kind === "resync" && (pass.reason === "visibility-changed" || pass.reason === "policy-changed"));
  const previousIds = cache.inFlight?.resyncPreviousIds ?? [...previousById.keys()];
  for (let attempt = 0; attempt < MAX_SYNC_RECOVERY_ATTEMPTS && !signal.aborted; attempt += 1) {
    try {
      const fresh = await runSyncPass(api, teamId, { checkpoint: null }, [], signal);
      if (fresh.kind === "resync" && fresh.reason === "run-deleted") return deletedCache();
      if (fresh.kind === "incomplete") {
        const inFlight = { ...fresh.inFlight, resyncPreviousIds: previousIds, ...(invalidated ? { invalidated: true } : {}) };
        return invalidated
          ? { entries: [], checkpoint: null, legacyCursor: 0, syncSupported: true, syncPending: true, changedIds: new Set(previousById.keys()), inFlight }
          : { ...cache, inFlight };
      }
      if (fresh.kind !== "ok") continue;
      const recovered = await finishBoardRecovery(api, teamId, previousById, previousIds, fresh, signal);
      if (recovered.kind === "ok") return recovered.cache;
    } catch (error) { return catchSyncError(error, invalidated); }
  }
  if (invalidated) return invalidatedErrorCache();
  const { inFlight: _dropped, ...cleanCache } = cache;
  return { ...cleanCache, error: "Blackboard resync could not complete; retrying." };
}

export async function runTeamWatch({
  subcommand,
  id,
  options,
  api,
}: {
  subcommand: "status" | "watch";
  id: string | undefined;
  options: {
    json: boolean; logs: boolean; board: boolean; memberId?: string; pollIntervalMs?: number; onOut?: (chunk: string) => void;
    raise?: (signal: NodeJS.Signals) => void; signal?: AbortSignal;
  };
  api: WatchApi;
}): Promise<boolean> {
  const writeOut = options.onOut ?? ((chunk: string) => { process.stdout.write(chunk); });
  const abort = new AbortController(), stop = () => abort.abort();
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener("abort", stop, { once: true });
  const { json, logs, board } = options;
  const tty = subcommand === "watch" && Boolean(process.stdout.isTTY) && !json;
  const interactive = tty && Boolean(process.stdin.isTTY && process.stdin.setRawMode);
  let mode: "summary" | "logs" | "board" = board ? "board" : logs ? "logs" : "summary";
  let memberId = options.memberId ?? "";
  let previous: string | null = null;
  let pending: ReturnType<typeof teamWatchCommand> = null;
  let pendingMemberId = "";
  let keepBoardFocus = board;
  let wake = new AbortController();
  let card = "";
  let notice = "";
  let status = "";
  let briefRows: TeamBriefRow[] = [];
  let boardState = createTeamBoardState();
  let boardCache: BoardEntryCache = createBoardEntryCache();
  let boardEntries: EntryHead[] = [];
  const detailCache = new Map<string, TeamBoardDetail>();
  let lastTeam: any = null;
  let view = "";
  let offset = 0;
  let page = 1;
  const paint = () => {
    if (!card) return;
    const screen = teamWatchScreen(card, { rows: process.stdout.rows || 24, columns: process.stdout.columns || 80, offset, color: !process.env.NO_COLOR, status: notice || status });
    offset = screen.offset;
    page = screen.page;
    writeOut(screen.frame);
  };
  const scrolls: Partial<Record<TeamWatchCommand, () => number>> = {
    up: () => offset - 1, down: () => offset + 1, pageUp: () => offset - page, pageDown: () => offset + page,
    top: () => 0, bottom: () => Number.MAX_SAFE_INTEGER,
  };
  const clock = () => tty ? new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  const show = (text: string, fixedStatus = "") => {
    const output = fixedStatus ? `${text}\n${fixedStatus}` : text;
    if (subcommand !== "watch") console.log(`${process.stdout.isTTY ? wrapText(output, process.stdout.columns || 80).join("\n") : output}\n`);
    else if (!tty) {
      const frame = teamWatchFrame(previous, output, false);
      if (frame) writeOut(frame);
      previous = output;
    } else {
      const key = `${mode}/${mode === "logs" ? memberId : ""}`;
      if (key !== view) { view = key; offset = 0; }
      if (mode === "board" && keepBoardFocus) {
        offset = boardFocusOffset(text, process.stdout.rows || 24, process.stdout.columns || 80, offset, boardState.detailOpen);
      }
      card = text;
      notice = "";
      status = fixedStatus;
      paint();
    }
  };
  const boardCommands = new Set<TeamWatchCommand>(["up", "down", "top", "bottom", "enter", "prev", "follow", "openMember"]);
  const onData = (data: string | Buffer) => {
    const command = teamWatchCommand(String(data));
    if (command === "detach") { stop(); return; }
    if (!command) return;
    if (mode === "board" && boardCommands.has(command) && lastTeam) {
      const result = applyBoardCommand(boardState, command, boardEntries);
      boardState = result.state;
      if (result.jumpToMemberId) {
        pending = "openMember";
        pendingMemberId = result.jumpToMemberId;
        wake.abort();
        return;
      }
      keepBoardFocus = true;
      const selected = boardState.selectedEntryId ? detailCache.get(boardState.selectedEntryId) ?? null : null;
      show(teamBoardText(lastTeam, boardEntries, boardState, selected, clock(), interactive, process.stdout.columns || 80));
      if (result.needDetail && !detailCache.has(result.needDetail)) wake.abort();
      return;
    }
    const scroll = scrolls[command];
    if (scroll) {
      keepBoardFocus = false;
      offset = scroll();
      paint();
      return;
    }
    pending = command;
    wake.abort();
  };
  let crashed = undefined as { error: unknown } | undefined;
  const close = openCliScreen({
    write: writeOut, enter: tty ? "\x1b[?1049h\x1b[?25l" : undefined, leave: "\x1b[?25h\x1b[?1049l",
    onData: interactive ? onData : undefined, onResize: tty ? paint : undefined,
    onStop: stop, onError: error => { crashed ??= { error }; stop(); }, raise: options.raise,
  });
  try {
    do {
      try {
        const teams = id ? [await api.json<any>(`/teams/${id}`, undefined, abort.signal)] : (await api.json<{ teams: any[] }>("/teams", undefined, abort.signal)).teams;
        if (json) {
          const text = JSON.stringify(id ? teams[0] : teams, null, subcommand === "watch" ? undefined : 2);
          if (subcommand !== "watch" || text !== previous) console.log(text);
          previous = text;
        } else if (!id) {
          for (const team of teams) console.log(`${teamMonitorText(team)}\n`);
          if (teams.length) console.log("Open one team for its Brief: infinite team status ID\n");
        } else {
          const team = teams[0];
          lastTeam = team;
          const action = pending;
          pending = null;
          if (action === "logs") mode = "logs";
          else if (action === "summary") mode = "summary";
          else if (action === "board") {
            mode = "board";
            keepBoardFocus = true;
          } else if (action === "openMember") {
            mode = "logs";
            if (pendingMemberId) memberId = pendingMemberId;
            pendingMemberId = "";
          } else if (action === "next" || action === "prev") {
            mode = "logs";
            const ordered = orderedTeamMembers(team).filter(member => member?.sessionId);
            const known = ordered.some(member => member?.memberId === memberId);
            memberId = known ? shiftMember(ordered, memberId, action === "next" ? 1 : -1) : String(ordered[0]?.memberId ?? "");
          }
          if (subcommand === "status" && logs) await printTeamLogs(api, team, abort.signal);
          else if (mode === "board") {
            boardCache = await syncBoardEntryCache(api, String(team.id), boardCache, abort.signal);
            if (boardCache.deleted) {
              boardEntries = [];
              boardState = createTeamBoardState();
              detailCache.clear();
              lastTeam = null;
              card = "";
              notice = "";
              status = "";
              if (!pending) show(`This team is not on the host.\n\n${interactive ? "q quit" : "Ctrl+C detaches"}`);
              continue;
            }
            boardEntries = boardCache.entries;
            if ((boardCache.error || boardCache.syncPending) && boardEntries.length === 0) detailCache.clear();
            if (pending) continue;
            const synced = syncBoardEntries(boardState, boardEntries);
            boardState = synced.state;
            if (boardState.follow) keepBoardFocus = true;
            let detail: TeamBoardDetail | null = null;
            if (boardState.detailOpen && synced.selected) {
              detail = detailCache.get(synced.selected.entryId) ?? null;
              if (!detail || boardCache.changedIds?.has(synced.selected.entryId)) {
                detail = await api.json<TeamBoardDetail>(`/teams/${team.id}/entries/${synced.selected.entryId}`, undefined, abort.signal);
                detailCache.set(synced.selected.entryId, detail);
                if (detailCache.size > 100) {
                  const oldest = detailCache.keys().next().value;
                  if (oldest !== undefined) detailCache.delete(oldest);
                }
              } else if (
                detail.head.state !== synced.selected.state ||
                detail.head.supersedes !== synced.selected.supersedes ||
                detail.head.summary !== synced.selected.summary
              ) {
                detail = { ...detail, head: synced.selected };
                detailCache.set(synced.selected.entryId, detail);
              }
            }
            const boardNotice = boardCache.error ?? (boardCache.syncPending ? "Resyncing blackboard after visibility change..." : "");
            if (!pending) show(teamBoardText(team, boardEntries, boardState, detail, clock(), interactive, process.stdout.columns || 80), boardNotice);
          } else if (mode === "logs") {
            const member = preferredMember(team, memberId, !interactive);
            if (member?.memberId) memberId = String(member.memberId);
            if (!member) {
              if (!pending) show(`${clean(team?.id)} · review logs\n\nNo agent session is available.\n\n${interactive ? "b board · s summary · q quit" : "Summary: infinite team status " + clean(team?.id)}`);
            } else {
              const recorded = await memberLog(api, member, abort.signal);
              if (!pending) show(teamLogsText(team, orderedTeamMembers(team).filter(item => item?.sessionId), member, recorded.screen, recorded.events, clock(), interactive, process.stdout.columns || 80));
            }
          } else {
            let rows = await teamBriefRows(api, team, abort.signal, briefRows);
            briefRows = rows;
            if (action === "ask" && interactive) rows = await askForBrief(api, team, rows, abort.signal, show, clock());
            const chosen = chooseTeamBrief(rows, summaryMember(team)?.sessionId);
            const failed = rows.find(row => row.fetchError);
            const briefInProgress = chosen && (chosen.status.state === "pending" || chosen.status.state === "running");
            const hasBrief = Boolean(chosen?.status.summary?.repository?.brief?.summary || chosen?.status.summary?.text);
            const progress = briefInProgress ? hasBrief ? "Understanding is updating this Brief." : "Understanding is writing the Brief." : "";
            const failureStatus = failed ? `Summary refresh failed: ${failed.fetchError}` : "";
            if (!pending) show(teamSummaryText(team, rows, clock(), interactive, interactive ? Date.now() : undefined, tty), failureStatus || (tty ? progress : ""));
          }
        }
      } catch (error) {
        if (abort.signal.aborted || subcommand !== "watch") throw error;
        if (id && isTeamNotFoundError(error)) {
          boardEntries = [];
          boardCache = createBoardEntryCache();
          boardState = createTeamBoardState();
          detailCache.clear();
          lastTeam = null;
          card = "";
          notice = "";
          status = "";
          show(`This team is not on the host.\n\n${interactive ? "q quit" : "Ctrl+C detaches"}`);
        } else {
          const failure = `Update failed: ${clean((error as Error).message)}`;
          if (mode === "board" && (boardCache.inFlight?.invalidated || boardCache.syncPending)) {
            boardEntries = []; boardCache = { ...createBoardEntryCache(), error: failure }; detailCache.clear(); card = "";
          }
          if (tty && card) { notice = `${failure}. Showing the last received card.`; status = ""; paint(); }
          else show(`${failure}\n\n${interactive ? "q quit" : "Ctrl+C detaches"}`);
        }
      }
      if (subcommand !== "watch") break;
      if (wake.signal.aborted) wake = new AbortController();
      else {
        try { await delay(options.pollIntervalMs ?? 2000, undefined, { signal: AbortSignal.any([abort.signal, wake.signal]) }); }
        catch { if (abort.signal.aborted) break; }
        if (wake.signal.aborted) wake = new AbortController();
      }
    } while (!abort.signal.aborted);
  } catch (error) { if (!abort.signal.aborted) throw error; }
  finally { options.signal?.removeEventListener("abort", stop); close(); }
  if (crashed) throw crashed.error;
  return true;
}
