import type { ClientApi } from "./client-api.js";
import type { QueueDecision } from "./decision-queue.js";
import type { EntryHead } from "./evidence/entry-types.js";
import type { Mission } from "./mission-types.js";
import type { TeamListItem } from "./team-list.js";
import type { TeamRun } from "./team-types.js";
import { roleNames } from "./team-watch.js";
import { syncBoardEntryCache, type BoardEntryCache } from "./team-watch-board.js";
import { appendTuiCells, cleanTuiText, focusKeyOf, promptFromQueueDecision, shortTuiId, tuiCell } from "./tui-helpers.js";
import type {
  TuiEffect,
  TuiInputToken,
  TuiProjectChoice,
  TuiState,
  TuiSwarmBoardState,
  TuiSwarmEntryDetail,
  TuiSwarmFilter,
  TuiSwarmHostData,
  TuiSwarmPane,
  TuiSwarmTeamContextMember,
  TuiTaskFocus,
  TuiTranscriptCell,
} from "./tui-types.js";
import { syncWaveP1State } from "./tui-wave-p1.js";
import type { Session, WorkerState } from "./types.js";
import type { SoloSpriteBudgetStatus, SoloSpriteRecord } from "./wave-p1-types.js";

export const SWARM_PANES: readonly TuiSwarmPane[] = ["roster", "posts", "detail"];
export const SWARM_FILTERS: readonly TuiSwarmFilter[] = ["all", "mentions", "receipts", "needs-you", "sprites"];
const TERMINAL_TEAM_STATUSES = new Set(["merged", "no-change", "cancelled", "ready-for-review"]);
const TERMINAL_MISSION_STATUSES = new Set(["ready-for-review", "cancelled"]);
const SPRITE_LIVE_STATES = new Set(["forking", "online", "warm", "cold", "paused", "held"]);

export type SwarmRowSpan = { text: string; tone: "normal" | "bold" | "muted" | "accent" | "blue" | "good" | "amber" | "danger" | "selected" };

export interface TuiSwarmRosterItem {
  id: string;
  kind: "mission" | "team" | "member" | "solo";
  teamId?: string;
  missionId?: string;
  sessionId?: string;
  title: string;
  role: string;
  model: string;
  status: string;
  habitat: string;
  habitatKind: "infinitebox" | "sprite" | "laptop";
  isSprite: boolean;
  spriteState?: string;
  previewUrl?: string;
  authority: "receipt" | "claim";
  badge: "[host receipt]" | "[agent claim]";
  needsYou: boolean;
  editedFiles: string[];
  checkLines: string[];
  detailLines: string[];
  focusTarget: TuiTaskFocus;
}

export interface TuiSwarmPostItem {
  id: string;
  source: "entry" | "board";
  runId: string;
  entryId?: string;
  seq: number;
  at: string;
  kind: string;
  author: string;
  authority: "receipt" | "claim" | "direction";
  badge: "[host receipt]" | "[agent claim]" | "[owner direction]";
  mentions: string[];
  hasMention: boolean;
  unread: boolean;
  needsYou: boolean;
  isSprite: boolean;
  summary: string;
  editedFiles: string[];
  checkLines: string[];
  previewUrl?: string;
  focusTarget: TuiTaskFocus;
}

export interface TuiSwarmHabitatCounts {
  infiniteBox: number;
  spriteAwake: number;
  spriteSleeping: number;
  spritePaused: number;
  laptop: number;
  summary: string;
}

export interface TuiSwarmModel {
  active: boolean;
  workerCount: number;
  runningWorkers: number;
  claimCount: number;
  receiptCount: number;
  pendingDecisions: number;
  unreadPosts: number;
  habitats: TuiSwarmHabitatCounts;
  roster: TuiSwarmRosterItem[];
  posts: TuiSwarmPostItem[];
}

export function createInitialSwarmBoardState(): TuiSwarmBoardState {
  return { open: false, activePane: "roster", detailSource: "roster", filter: "all", zoomed: false, rosterIndex: 0, postIndex: 0, detailScroll: 0, lastSeenSeqByTeam: {} };
}

function spritePort(previewUrl: string | undefined): string {
  if (!previewUrl) return "8080";
  try { return new URL(previewUrl).port || "8080"; } catch { return /:(\d{2,5})(?:\/|$)/.exec(previewUrl)?.[1] ?? "8080"; }
}

const safePreviewUrl = (url: string | undefined) => (url && /^https?:\/\//i.test(url) ? url : undefined);

function spriteHabitatLabel(spriteState: string, previewUrl?: string): string {
  if (spriteState === "forking") return "Sprite forking";
  if (spriteState === "warm" || spriteState === "cold") return "Sprite zzz $0";
  if (spriteState === "paused" || spriteState === "held") return `Sprite ${spriteState}`;
  return `Sprite awake :${spritePort(previewUrl)}`;
}

function sessionHabitat(session?: Session & Partial<WorkerState>, sprite?: SoloSpriteRecord): {
  label: string; kind: "infinitebox" | "sprite" | "laptop"; isSprite: boolean; spriteState?: string; previewUrl?: string;
} {
  const exec = session?.execution?.location === "sprite" ? session.execution : undefined;
  const loc = sprite ? "sprite" : session?.execution?.location ?? session?.executionLocation ?? session?.runtime?.location ?? (session?.workspace ? "laptop" : "cloud");
  if (loc === "sprite") {
    const spriteState = sprite?.state ?? exec?.state ?? (session?.status === "starting" ? "forking" : "online");
    const previewUrl = safePreviewUrl(sprite?.previewUrl ?? exec?.previewUrl ?? session?.spritePreviewUrl);
    return { label: spriteHabitatLabel(spriteState, previewUrl), kind: "sprite", isSprite: true, spriteState, ...(previewUrl ? { previewUrl } : {}) };
  }
  if (loc === "laptop" || loc === "local") {
    const offline = session?.execution?.location === "laptop" && session.execution.state === "offline";
    return { label: offline ? "Laptop offline" : "Laptop", kind: "laptop", isSprite: false };
  }
  return { label: "InfiniteBox", kind: "infinitebox", isSprite: false };
}

const RECEIPT_MEMBER_ROLES = new Set(["implementer", "integrator"]);
const CLAIM_ONLY_ENTRY_ROLES = new Set(["delivery", "evaluator", "reviewer"]);
const CLAIM_ONLY_ENTRY_KINDS = new Set(["report", "handoff", "verdict"]);

function teamChecksSummary(team: TeamRun | TeamListItem) {
  const list = team.checks.filter(c => c.revision === team.revision);
  let passed = 0;
  let nonSetupPassed = 0;
  let failed = 0;
  let running = 0;
  let interrupted = 0;
  const lines: string[] = [];
  for (const c of list) {
    const isStale = Boolean("stale" in c && (c as { stale?: boolean }).stale);
    if (c.status === "passed" && !isStale) {
      passed += 1;
      if (c.phase !== "setup") nonSetupPassed += 1;
    } else if (c.status === "failed") failed += 1;
    else if (c.status === "running") running += 1;
    else if (c.status === "interrupted" || isStale) interrupted += 1;
    const cmd = [c.command.command, ...c.command.args].join(" ");
    const exit = "exitCode" in c && c.exitCode != null ? ` exit ${c.exitCode}` : "";
    const commit = "headCommit" in c && c.headCommit ? ` @ ${String(c.headCommit).slice(0, 7)}` : "";
    const tag = c.status === "running" || isStale ? "[agent claim]" : "[host receipt]";
    lines.push(`${tag} check ${isStale ? `${c.status} (stale)` : c.status}${exit}${commit}: ${cmd}`);
  }
  return { passed, nonSetupPassed, failed, running, interrupted, lines };
}

function hasTeamHostReceipt(team: TeamRun | TeamListItem, checks: ReturnType<typeof teamChecksSummary>): boolean {
  const reviewApproved = team.review?.verdict === "approved" && team.review.revision === team.revision;
  return reviewApproved && checks.nonSetupPassed > 0 && checks.failed === 0 && checks.running === 0 && checks.interrupted === 0;
}

function parseMentions(summary: string, unreadRequired?: readonly string[]): string[] {
  const found = new Set<string>(summary.match(/@[A-Za-z0-9_-]+/g) ?? []);
  for (const req of unreadRequired ?? []) {
    const c = cleanTuiText(req);
    if (c) found.add(c.startsWith("@") ? c : `@${c}`);
  }
  return [...found];
}

function teamEditedFiles(team: TeamRun | TeamListItem, ctxMembers?: readonly TuiSwarmTeamContextMember[], memberId?: string): string[] {
  const files = new Set<string>();
  for (const task of team.tasks) {
    if (memberId && task.memberId && task.memberId !== memberId) continue;
    for (const p of task.changedPaths?.paths ?? []) files.add(p);
    if (!task.changedPaths?.paths.length) for (const p of task.paths ?? []) files.add(p);
  }
  if ("changes" in team && team.changes?.files) for (const f of team.changes.files) files.add(f.path);
  for (const ctx of ctxMembers ?? []) {
    if (memberId && ctx.memberId !== memberId) continue;
    for (const f of ctx.files) if (f.edits > 0) files.add(f.path);
  }
  return [...files].slice(0, 24);
}

function collectEntryDetailLines(detail: TuiSwarmEntryDetail | undefined): { lines: string[]; files: string[] } {
  if (!detail || typeof detail.body !== "object" || detail.body === null) return { lines: [], files: [] };
  const body = detail.body as Record<string, unknown>;
  const lines: string[] = [];
  const files: string[] = [];
  if (typeof body.summary === "string" && body.summary.trim()) lines.push(cleanTuiText(body.summary));
  if (typeof body.text === "string" && body.text.trim()) lines.push(cleanTuiText(body.text));
  if (typeof body.question === "string" && body.question.trim()) lines.push(`Question: ${cleanTuiText(body.question)}`);
  if (typeof body.status === "string") lines.push(`Status: ${cleanTuiText(body.status)}${body.exitCode !== undefined ? ` · exit ${String(body.exitCode)}` : ""}`);
  if (typeof body.report === "object" && body.report !== null) {
    const rep = body.report as Record<string, unknown>;
    if (typeof rep.verdict === "string") lines.push(`Verdict: ${cleanTuiText(rep.verdict)}`);
    if (typeof rep.summary === "string") lines.push(cleanTuiText(rep.summary));
  }
  if (typeof body.changedPaths === "object" && body.changedPaths !== null) {
    const cp = body.changedPaths as { paths?: unknown[] };
    for (const p of cp.paths ?? []) if (cleanTuiText(p)) files.push(cleanTuiText(p));
  }
  if (typeof body.output === "string" && body.output.trim()) {
    for (const ln of body.output.trim().split(/\r?\n/).slice(-6)) lines.push(cleanTuiText(ln));
  }
  return { lines, files };
}

function collectTeams(state: TuiState): (TeamRun | TeamListItem)[] {
  const byId = new Map<string, TeamRun | TeamListItem>();
  for (const team of state.swarm?.teams ?? []) byId.set(team.id, team);
  if (state.snapshot.focusedDetail?.kind === "team") byId.set(state.snapshot.focusedDetail.team.id, state.snapshot.focusedDetail.team);
  return [...byId.values()];
}

function collectMissions(state: TuiState): Mission[] {
  const byId = new Map<string, Mission>();
  for (const mission of state.swarm?.missions ?? []) byId.set(mission.id, mission);
  if (state.snapshot.focusedDetail?.kind === "mission") byId.set(state.snapshot.focusedDetail.mission.id, state.snapshot.focusedDetail.mission);
  return [...byId.values()];
}

function collectEntriesByTeam(state: TuiState): Map<string, EntryHead[]> {
  const map = new Map<string, Map<string, EntryHead>>();
  const add = (runId: string, entries: readonly EntryHead[]) => {
    let bucket = map.get(runId);
    if (!bucket) { bucket = new Map(); map.set(runId, bucket); }
    for (const e of entries) bucket.set(e.entryId, e);
  };
  for (const [runId, entries] of Object.entries(state.swarm?.entriesByTeam ?? {})) add(runId, entries);
  if (state.snapshot.focusedDetail?.kind === "team") add(state.snapshot.focusedDetail.team.id, state.snapshot.focusedDetail.entries);
  const out = new Map<string, EntryHead[]>();
  for (const [runId, bucket] of map) out.set(runId, [...bucket.values()].sort((a, b) => a.seq - b.seq));
  return out;
}

const badgeOf = (authority: "receipt" | "claim"): "[host receipt]" | "[agent claim]" =>
  authority === "receipt" ? "[host receipt]" : "[agent claim]";

export function buildTuiSwarmModel(state: TuiState): TuiSwarmModel {
  const teams = collectTeams(state);
  const missions = collectMissions(state);
  const entriesByTeam = collectEntriesByTeam(state);
  const sessionsById = new Map(state.snapshot.sessions.map(s => [s.id, s]));
  const spritesBySession = new Map<string, SoloSpriteRecord>();
  const spritesByName = new Map<string, SoloSpriteRecord>();
  for (const sp of state.swarm?.sprites ?? []) {
    if (sp.state === "destroyed") continue;
    spritesBySession.set(sp.sessionId, sp);
    if (sp.spriteName) spritesByName.set(sp.spriteName, sp);
  }
  const queueByOrigin = new Map<string, QueueDecision[]>();
  for (const d of state.snapshot.decisionQueue) {
    const list = queueByOrigin.get(d.origin.id) ?? [];
    list.push(d);
    queueByOrigin.set(d.origin.id, list);
  }
  const memberSessionIds = new Set<string>([
    ...missions.flatMap(m => (m.coordinator?.sessionId ? [m.coordinator.sessionId] : [])),
    ...teams.flatMap(t => t.members.map(m => m.sessionId)),
  ]);

  const roster: TuiSwarmRosterItem[] = [];
  const teamIdsCovered = new Set<string>();
  const missionIdsCovered = new Set<string>();
  const spriteUnitSeen = new Set<string>();
  let infiniteBox = 0;
  let spriteAwake = 0;
  let spriteSleeping = 0;
  let spritePaused = 0;
  let laptop = 0;
  let workerCount = 0;
  let runningWorkers = 0;
  let activeUnits = 0;

  const tallyHabitat = (hab: ReturnType<typeof sessionHabitat>, unitKey?: string) => {
    if (hab.kind === "sprite") {
      if (unitKey) { if (spriteUnitSeen.has(unitKey)) return; spriteUnitSeen.add(unitKey); }
      if (hab.spriteState === "warm" || hab.spriteState === "cold") spriteSleeping += 1;
      else if (hab.spriteState === "paused" || hab.spriteState === "held") spritePaused += 1;
      else spriteAwake += 1;
    } else if (hab.kind === "laptop") laptop += 1;
    else infiniteBox += 1;
  };

  for (const mission of missions) {
    missionIdsCovered.add(mission.id);
    if (!TERMINAL_MISSION_STATUSES.has(mission.status)) activeUnits += 1;
    const projectLabel = mission.groupName || mission.repoProjectIds[0] || "mission";
    const openDecisions = mission.decisions.filter(d => !d.answer).length + (queueByOrigin.get(mission.id)?.length ?? 0);
    const missionModel = mission.lineup?.coordinator?.label ?? mission.lineup?.coordinator?.provider ?? "claude";
    const missionAuth: "receipt" | "claim" = mission.result || mission.status === "ready-for-review" ? "claim" : "receipt";
    roster.push({
      id: `mission:${mission.id}`, kind: "mission", missionId: mission.id, title: cleanTuiText(mission.title) || shortTuiId(mission.id),
      role: "Mission", model: missionModel, status: mission.status, habitat: "InfiniteBox", habitatKind: "infinitebox", isSprite: false,
      authority: missionAuth, badge: badgeOf(missionAuth), needsYou: mission.status === "needs-input" || openDecisions > 0,
      editedFiles: [], checkLines: [],
      detailLines: [`Mission ${shortTuiId(mission.id)} · ${mission.status} · rev ${mission.revision}`, ...(mission.objective ? [cleanTuiText(mission.objective)] : [])],
      focusTarget: { kind: "mission", id: mission.id, title: mission.title, projectLabel },
    });
    if (mission.coordinator) {
      const coordSession = sessionsById.get(mission.coordinator.sessionId);
      const hab = sessionHabitat(coordSession, spritesBySession.get(mission.coordinator.sessionId));
      tallyHabitat(hab, coordSession?.id ?? mission.coordinator.sessionId);
      workerCount += 1;
      if (mission.coordinator.status === "running") runningWorkers += 1;
      const coordAuth: "receipt" | "claim" = mission.dispatchSummary ? "claim" : "receipt";
      roster.push({
        id: `member:${mission.id}:${mission.coordinator.memberId}`, kind: "member", missionId: mission.id, sessionId: mission.coordinator.sessionId,
        title: coordSession?.title ? cleanTuiText(coordSession.title) : "Mission Coordinator", role: "Coordinator", model: missionModel,
        status: mission.coordinator.status, habitat: hab.label, habitatKind: hab.kind, isSprite: hab.isSprite,
        ...(hab.spriteState ? { spriteState: hab.spriteState } : {}), ...(hab.previewUrl ? { previewUrl: hab.previewUrl } : {}),
        authority: coordAuth, badge: badgeOf(coordAuth),
        needsYou: coordSession?.attention?.state === "needs-you" || (queueByOrigin.get(mission.coordinator.sessionId)?.length ?? 0) > 0,
        editedFiles: [], checkLines: [],
        detailLines: [`Coordinator ${shortTuiId(mission.coordinator.sessionId)} · ${mission.coordinator.status}`],
        focusTarget: { kind: "session", id: mission.coordinator.sessionId, title: "Mission Coordinator", projectLabel },
      });
    }
  }

  for (const team of teams) {
    teamIdsCovered.add(team.id);
    const liveTeam = !TERMINAL_TEAM_STATUSES.has(team.status);
    if (liveTeam) activeUnits += 1;
    const checks = teamChecksSummary(team);
    const ctxMembers = state.swarm?.contextByTeam[team.id];
    const openTeamDecisions = team.decisions.filter(d => d.revision === team.revision && !d.answer).length + (queueByOrigin.get(team.id)?.length ?? 0);
    const teamVerified = hasTeamHostReceipt(team, checks);
    const teamAuth: "receipt" | "claim" = teamVerified ? "receipt" : "claim";
    const teamPreview = team.members.map(m => sessionsById.get(m.sessionId)).map(s => (s ? sessionHabitat(s, spritesBySession.get(s.id)).previewUrl : undefined)).find(Boolean);
    roster.push({
      id: `team:${team.id}`, kind: "team", teamId: team.id, title: cleanTuiText(team.title) || shortTuiId(team.id),
      role: "Team", model: team.lineup?.coordinator?.label ?? team.provider, status: team.status,
      habitat: "InfiniteBox", habitatKind: "infinitebox", isSprite: false, ...(teamPreview ? { previewUrl: teamPreview } : {}),
      authority: teamAuth, badge: badgeOf(teamAuth), needsYou: team.status === "needs-input" || openTeamDecisions > 0,
      editedFiles: teamEditedFiles(team, ctxMembers), checkLines: checks.lines,
      detailLines: [`Team ${shortTuiId(team.id)} · ${team.status} · rev ${team.revision}`, `Checks: ${checks.passed} passed · ${checks.failed} failed · ${checks.running} running${checks.interrupted ? ` · ${checks.interrupted} interrupted` : ""}`, ...(team.reason ? [`Reason: ${cleanTuiText(team.reason)}`] : [])],
      focusTarget: { kind: "team", id: team.id, title: team.title, projectLabel: team.projectId },
    });
    if (liveTeam) infiniteBox += 1;

    const currentMembers = team.members.filter(m => m.revision === team.revision || m.status === "running" || m.status === "waiting");
    for (const member of currentMembers.length ? currentMembers : team.members) {
      const session = sessionsById.get(member.sessionId);
      const sprite = spritesBySession.get(member.sessionId);
      const hab = sessionHabitat(session, sprite);
      if (liveTeam || member.status === "running" || member.status === "waiting" || hab.isSprite) {
        tallyHabitat(hab, hab.isSprite ? (sprite?.spriteName ?? member.sessionId) : undefined);
      }
      workerCount += 1;
      if (member.status === "running" || member.status === "queued" || member.status === "waiting") runningWorkers += 1;
      const linkedTask = member.taskId ? team.tasks.find(t => t.id === member.taskId) : undefined;
      const verified = member.status === "reported" && RECEIPT_MEMBER_ROLES.has(member.role) && teamVerified && (!linkedTask || linkedTask.status === "integrated");
      const mAuth: "receipt" | "claim" = member.status === "reported" ? (verified ? "receipt" : "claim") : (member.status === "running" || member.status === "queued" || member.status === "stopped") ? "receipt" : "claim";
      const roleLabel = roleNames[member.role] ?? member.role;
      const modelLabel = member.modelProfile?.label ?? member.provider ?? team.provider;
      roster.push({
        id: `member:${team.id}:${member.memberId}`, kind: "member", teamId: team.id, sessionId: member.sessionId,
        title: cleanTuiText(member.title) || roleLabel, role: roleLabel, model: modelLabel, status: member.status,
        habitat: hab.label, habitatKind: hab.kind, isSprite: hab.isSprite,
        ...(hab.spriteState ? { spriteState: hab.spriteState } : {}), ...(hab.previewUrl ? { previewUrl: hab.previewUrl } : {}),
        authority: mAuth, badge: badgeOf(mAuth),
        needsYou: (queueByOrigin.get(member.sessionId)?.length ?? 0) > 0 || session?.attention?.state === "needs-you",
        editedFiles: teamEditedFiles(team, ctxMembers, member.memberId), checkLines: checks.lines,
        detailLines: [`${roleLabel} · ${member.status} · ${modelLabel} · ${hab.label}`, ...(member.taskId ? [`Task: ${member.taskId}${linkedTask ? ` (${linkedTask.status})` : ""}`] : []), ...(session?.attention?.lastMessage ? [cleanTuiText(session.attention.lastMessage)] : [])],
        focusTarget: member.sessionId ? { kind: "session", id: member.sessionId, title: member.title || roleLabel, projectLabel: team.projectId } : { kind: "team", id: team.id, title: team.title, projectLabel: team.projectId },
      });
    }
  }

  for (const item of state.snapshot.board.items) {
    if (item.column === "ended") continue;
    if ((item.kind === "team" && teamIdsCovered.has(item.id)) || (item.kind === "mission" && missionIdsCovered.has(item.id))) continue;
    if (item.kind !== "team" && item.kind !== "mission") continue;
    activeUnits += 1;
    infiniteBox += 1;
    const auth: "receipt" | "claim" = item.column === "review" || item.status === "ready-for-review" || item.status === "merged" ? "claim" : "receipt";
    roster.push({
      id: `${item.kind}:${item.id}`, kind: item.kind, ...(item.kind === "team" ? { teamId: item.id } : { missionId: item.id }),
      title: cleanTuiText(item.title), role: item.kind === "team" ? "Team" : "Mission", model: state.snapshot.defaultTeamProvider ?? "claude",
      status: item.status, habitat: "InfiniteBox", habitatKind: "infinitebox", isSprite: false,
      authority: auth, badge: badgeOf(auth), needsYou: item.column === "needs-input" || (queueByOrigin.get(item.id)?.length ?? 0) > 0,
      editedFiles: [], checkLines: [], detailLines: [`${item.kind} ${shortTuiId(item.id)} · ${item.status}`, cleanTuiText(item.detail)],
      focusTarget: { kind: item.kind, id: item.id, title: item.title, projectLabel: item.projectName },
    });
  }

  const seenSolo = new Set<string>();
  for (const s of state.snapshot.sessions) {
    if (s.archivedAt || s.team || s.managedBy || memberSessionIds.has(s.id)) continue;
    const sp = spritesBySession.get(s.id) ?? (s.spriteName ? spritesByName.get(s.spriteName) : undefined);
    const spActive = Boolean(sp && SPRITE_LIVE_STATES.has(sp.state)) || ((s.executionLocation === "sprite" || s.execution?.location === "sprite") && s.status !== "exited");
    if (s.status !== "running" && s.status !== "starting" && !spActive) continue;
    seenSolo.add(s.id);
    const hab = sessionHabitat(s, sp);
    tallyHabitat(hab, hab.isSprite ? (sp?.spriteName ?? s.spriteName ?? s.id) : undefined);
    if (hab.isSprite) activeUnits += 1;
    workerCount += 1;
    if (s.status === "running" || s.status === "starting") runningWorkers += 1;
    const auth: "receipt" | "claim" = s.attention?.lastMessage && !s.execution?.checkpoint ? "claim" : "receipt";
    roster.push({
      id: `solo:${s.id}`, kind: "solo", sessionId: s.id, title: cleanTuiText(s.title) || `${s.provider} session`,
      role: hab.isSprite ? "Solo Sprite" : "Solo", model: s.model ?? s.provider, status: hab.spriteState ?? s.status,
      habitat: hab.label, habitatKind: hab.kind, isSprite: hab.isSprite,
      ...(hab.spriteState ? { spriteState: hab.spriteState } : {}), ...(hab.previewUrl ? { previewUrl: hab.previewUrl } : {}),
      authority: auth, badge: badgeOf(auth), needsYou: s.attention?.state === "needs-you" || (queueByOrigin.get(s.id)?.length ?? 0) > 0,
      editedFiles: [], checkLines: [],
      detailLines: [`${hab.isSprite ? "Solo Sprite" : "Solo"} ${shortTuiId(s.id)} · ${s.provider} · ${hab.label}`, ...(hab.previewUrl ? [`Preview: ${hab.previewUrl}`] : []), ...(s.attention?.lastMessage ? [cleanTuiText(s.attention.lastMessage)] : [])],
      focusTarget: { kind: "session", id: s.id, title: s.title, projectLabel: s.projectId },
    });
  }

  for (const sp of state.swarm?.sprites ?? []) {
    if (sp.state === "destroyed" || seenSolo.has(sp.sessionId)) continue;
    const previewUrl = safePreviewUrl(sp.previewUrl);
    const habLabel = spriteHabitatLabel(sp.state, previewUrl);
    tallyHabitat({ label: habLabel, kind: "sprite", isSprite: true, spriteState: sp.state, ...(previewUrl ? { previewUrl } : {}) }, sp.spriteName || sp.sessionId);
    activeUnits += 1;
    workerCount += 1;
    if (sp.state === "online" || sp.state === "forking") runningWorkers += 1;
    roster.push({
      id: `solo:${sp.sessionId}`, kind: "solo", sessionId: sp.sessionId, title: cleanTuiText(sp.spriteName) || `Sprite ${shortTuiId(sp.sessionId)}`,
      role: "Solo Sprite", model: sp.provider, status: sp.state, habitat: habLabel, habitatKind: "sprite", isSprite: true,
      spriteState: sp.state, ...(previewUrl ? { previewUrl } : {}), authority: "receipt", badge: "[host receipt]", needsYou: false,
      editedFiles: [], checkLines: [],
      detailLines: [`Solo Sprite ${sp.spriteName} · ${sp.state} · $${sp.estimatedActiveSpendUsd.toFixed(2)}`, ...(previewUrl ? [`Preview: ${previewUrl}`] : [])],
      focusTarget: { kind: "session", id: sp.sessionId, title: sp.spriteName, projectLabel: sp.projectId },
    });
  }

  if (spriteAwake === 0 && spriteSleeping === 0 && state.soloSpriteBudget) {
    spriteAwake = state.soloSpriteBudget.activeSprites;
    spriteSleeping = state.soloSpriteBudget.sleepingSprites;
    if (spriteAwake + spriteSleeping > 0) activeUnits += 1;
  }

  const posts: TuiSwarmPostItem[] = [];
  const lastSeenMap = state.swarmBoard?.lastSeenSeqByTeam ?? {};
  const teamById = new Map(teams.map(t => [t.id, t]));
  for (const [runId, entries] of entriesByTeam) {
    const team = teamById.get(runId);
    const lastSeenSeq = lastSeenMap[runId] ?? 0;
    const checks = team ? teamChecksSummary(team) : { lines: [] as string[] };
    for (const entry of entries) {
      const detail = state.swarm?.entryDetails[`${runId}:${entry.entryId}`];
      const extracted = collectEntryDetailLines(detail);
      const mentions = parseMentions(entry.summary, entry.unreadRequired);
      const author = entry.authorRole ? (roleNames[entry.authorRole] ?? entry.authorRole) : entry.author === "owner" ? "Owner" : "Host";
      const authorMember = entry.authorMemberId && team ? team.members.find(m => m.memberId === entry.authorMemberId) : undefined;
      const authorSession = authorMember ? sessionsById.get(authorMember.sessionId) : undefined;
      const hab = authorSession ? sessionHabitat(authorSession, spritesBySession.get(authorSession.id)) : undefined;
      const forcedClaim = (entry.authorRole && CLAIM_ONLY_ENTRY_ROLES.has(entry.authorRole)) || CLAIM_ONLY_ENTRY_KINDS.has(entry.kind);
      const postAuth = entry.authority === "direction" ? "direction" : !forcedClaim && entry.authority === "receipt" ? "receipt" : "claim";
      posts.push({
        id: `entry:${runId}:${entry.entryId}`, source: "entry", runId, entryId: entry.entryId, seq: entry.seq, at: entry.at,
        kind: entry.kind, author, authority: postAuth,
        badge: postAuth === "receipt" ? "[host receipt]" : postAuth === "direction" ? "[owner direction]" : "[agent claim]",
        mentions, hasMention: mentions.length > 0 || entry.kind === "direction" || entry.kind === "handoff",
        unread: entry.seq > lastSeenSeq, needsYou: entry.kind === "blocker" || mentions.some(m => m.toLowerCase() === "@owner"),
        isSprite: Boolean(hab?.isSprite), summary: cleanTuiText(entry.summary),
        editedFiles: [...new Set([...(entry.paths ?? []), ...extracted.files])],
        checkLines: entry.kind === "check" ? [`${postAuth === "receipt" ? "[host receipt]" : "[agent claim]"} ${cleanTuiText(entry.summary)}`, ...checks.lines] : checks.lines,
        ...(hab?.previewUrl ? { previewUrl: hab.previewUrl } : {}),
        focusTarget: team ? { kind: "team", id: team.id, title: team.title, projectLabel: team.projectId } : { kind: "team", id: runId, title: `Team ${shortTuiId(runId)}`, projectLabel: "team" },
      });
    }
  }

  for (const item of state.snapshot.board.items) {
    if (item.column === "ended") continue;
    const isClaim = item.column === "review";
    const team = item.kind === "team" ? teamById.get(item.id) : undefined;
    const detailText = `${cleanTuiText(item.title)} · ${cleanTuiText(item.detail || item.status)}`;
    const mentions = parseMentions(detailText);
    posts.push({
      id: `board:${item.kind}:${item.id}`, source: "board", runId: item.id, seq: 0, at: item.updatedAt, kind: item.kind,
      author: item.projectName || item.kind, authority: isClaim ? "claim" : "direction",
      badge: isClaim ? "[agent claim]" : "[owner direction]", mentions, hasMention: mentions.length > 0, unread: false,
      needsYou: item.column === "needs-input" || (queueByOrigin.get(item.id)?.length ?? 0) > 0, isSprite: false, summary: detailText,
      editedFiles: team ? teamEditedFiles(team, state.swarm?.contextByTeam[team.id]) : [],
      checkLines: team ? teamChecksSummary(team).lines : [],
      focusTarget: { kind: item.kind, id: item.id, title: item.title, projectLabel: item.projectName },
    });
  }

  posts.sort((a, b) => (a.source !== b.source ? (a.source === "board" ? -1 : 1) : a.seq !== b.seq ? a.seq - b.seq : a.at.localeCompare(b.at)));

  const entryPosts = posts.filter(p => p.source === "entry");
  let claimCount = entryPosts.filter(p => p.authority === "claim").length;
  let receiptCount = entryPosts.filter(p => p.authority === "receipt").length;
  if (entryPosts.length === 0) {
    claimCount += roster.filter(r => r.authority === "claim").length + posts.filter(p => p.source === "board" && p.authority === "claim").length;
  }
  for (const team of teams) {
    if (!(entriesByTeam.get(team.id) ?? []).some(e => e.kind === "check")) {
      const checks = teamChecksSummary(team);
      receiptCount += checks.passed + checks.failed + checks.interrupted;
    }
  }

  const habitatParts: string[] = [];
  if (infiniteBox > 0) habitatParts.push("InfiniteBox");
  if (spriteAwake > 0) habitatParts.push(`Sprite ${spriteAwake} awake`);
  if (spriteSleeping > 0) habitatParts.push(spriteAwake > 0 ? `${spriteSleeping} zzz $0/hr` : `Sprite ${spriteSleeping} zzz $0/hr`);
  if (spritePaused > 0) habitatParts.push(`Sprite ${spritePaused} held`);
  if (laptop > 0) habitatParts.push("Laptop");
  if (!habitatParts.length && state.defaultExecutionLocation === "sprite") habitatParts.push("Sprite");

  const needsInputTasks = state.snapshot.tasks.filter(t => t.needsInput || t.bucket === "needs-input").length;
  const pendingDecisions = Math.max(state.snapshot.decisionQueue.length, needsInputTasks);
  const active = activeUnits > 0 || roster.length > 0 || state.focus?.kind === "team" || state.focus?.kind === "mission" || (state.defaultExecutionLocation === "sprite" && Boolean(state.soloSpriteBudget));

  return {
    active, workerCount, runningWorkers, claimCount, receiptCount, pendingDecisions, unreadPosts: posts.filter(p => p.unread).length,
    habitats: { infiniteBox, spriteAwake, spriteSleeping, spritePaused, laptop, summary: habitatParts.join(" · ") || "InfiniteBox" },
    roster, posts,
  };
}

export function buildLiveSwarmStatusRow(state: TuiState): SwarmRowSpan[] | null {
  const model = buildTuiSwarmModel(state);
  if (!model.active) return null;
  return [
    { text: `Swarm ${model.runningWorkers}/${Math.max(model.workerCount, model.roster.length)}w`, tone: "accent" },
    { text: " · ", tone: "muted" },
    { text: model.habitats.summary, tone: model.habitats.spriteAwake > 0 ? "good" : "normal" },
    { text: " · ", tone: "muted" },
    { text: `${model.claimCount} [claim]`, tone: "blue" },
    { text: " ", tone: "normal" },
    { text: `${model.receiptCount} [receipt]`, tone: "good" },
    { text: " · ", tone: "muted" },
    { text: `${model.pendingDecisions} pending`, tone: model.pendingDecisions > 0 ? "amber" : "muted" },
    { text: " · ", tone: "muted" },
    { text: "Alt+S /swarm · Alt+J next decision", tone: "muted" },
  ];
}

export function filterSwarmModel(model: TuiSwarmModel, filter: TuiSwarmFilter): { roster: TuiSwarmRosterItem[]; posts: TuiSwarmPostItem[] } {
  if (filter === "all") return { roster: model.roster, posts: model.posts };
  if (filter === "mentions") {
    const posts = model.posts.filter(p => p.hasMention);
    const teamIds = new Set(posts.map(p => p.runId));
    return { roster: teamIds.size ? model.roster.filter(r => (r.teamId && teamIds.has(r.teamId)) || r.needsYou) : model.roster, posts };
  }
  if (filter === "receipts") return { roster: model.roster.filter(r => r.authority === "receipt"), posts: model.posts.filter(p => p.authority === "receipt") };
  if (filter === "needs-you") return { roster: model.roster.filter(r => r.needsYou), posts: model.posts.filter(p => p.needsYou) };
  return { roster: model.roster.filter(r => r.isSprite), posts: model.posts.filter(p => p.isSprite) };
}

export function buildSwarmDetailLines(
  state: TuiState,
  board: TuiSwarmBoardState,
  rosterItem: TuiSwarmRosterItem | undefined,
  postItem: TuiSwarmPostItem | undefined,
): string[] {
  const lines: string[] = [];
  const showPost = board.activePane === "posts"
    ? Boolean(postItem)
    : board.activePane === "detail" && board.detailSource === "posts"
      ? Boolean(postItem)
      : !rosterItem && Boolean(postItem);
  if (showPost && postItem) {
    lines.push(`Post: ${postItem.author} · ${postItem.kind} ${postItem.badge}`);
    if (postItem.seq > 0) lines.push(`Seq #${postItem.seq} · ${postItem.at}${postItem.unread ? " · [NEW]" : ""}`);
    if (postItem.mentions.length) lines.push(`Mentions: ${postItem.mentions.join(", ")}`);
    lines.push("", postItem.summary);
    if (postItem.entryId) {
      const extracted = collectEntryDetailLines(state.swarm?.entryDetails[`${postItem.runId}:${postItem.entryId}`]);
      if (extracted.lines.length) lines.push("", "Entry Detail:", ...extracted.lines);
    }
    if (postItem.editedFiles.length) lines.push("", `Edited files (${postItem.editedFiles.length}):`, ...postItem.editedFiles.map(f => `  ${f}`));
    if (postItem.checkLines.length) lines.push("", "Check receipts:", ...postItem.checkLines.map(c => `  ${c}`));
    if (postItem.previewUrl) lines.push("", `Preview (:8080): ${postItem.previewUrl}`);
    return lines;
  }
  if (rosterItem) {
    lines.push(`${rosterItem.role}: ${rosterItem.title}`, `${rosterItem.badge} · ${rosterItem.status} · ${rosterItem.model}`, `Habitat: ${rosterItem.habitat}`);
    if (rosterItem.previewUrl) lines.push(`Preview (:8080): ${rosterItem.previewUrl}`);
    lines.push("", ...rosterItem.detailLines);
    if (rosterItem.editedFiles.length) lines.push("", `Edited files (${rosterItem.editedFiles.length}):`, ...rosterItem.editedFiles.map(f => `  ${f}`));
    if (rosterItem.checkLines.length) lines.push("", "Check receipts:", ...rosterItem.checkLines.map(c => `  ${c}`));
    return lines;
  }
  return ["No item selected.", "Use j/k to navigate Roster or Board Posts, or p to cycle filters."];
}

export function closeSwarmBoardState(state: TuiState): TuiState {
  const board = state.swarmBoard ?? createInitialSwarmBoardState();
  const nextSeen = { ...board.lastSeenSeqByTeam };
  for (const [teamId, entries] of collectEntriesByTeam(state)) {
    const maxSeq = entries.reduce((max, e) => Math.max(max, e.seq), nextSeen[teamId] ?? 0);
    if (maxSeq > 0) nextSeen[teamId] = maxSeq;
  }
  return { ...state, swarmBoard: { ...board, open: false, lastSeenSeqByTeam: nextSeen } };
}

export function toggleSwarmBoardState(state: TuiState, forceOpen?: boolean): { state: TuiState; effects: TuiEffect[] } {
  const current = state.swarmBoard ?? createInitialSwarmBoardState();
  const nextOpen = forceOpen ?? !current.open;
  if (!nextOpen) return { state: { ...closeSwarmBoardState(state), statusNotice: "Closed Swarm board." }, effects: [] };
  return {
    state: { ...state, overlay: { kind: "none" }, swarmBoard: { ...current, open: true, detailScroll: 0 }, statusNotice: "Swarm board opened (Alt+S or q to close)." },
    effects: [{ kind: "swarm-sync" }],
  };
}

type WaitingTarget = { kind: "decision"; key: string; decision: QueueDecision; focus: TuiTaskFocus } | { kind: "task"; key: string; focus: TuiTaskFocus };

export function jumpNextApproval(state: TuiState): { state: TuiState; effect?: TuiEffect } {
  const targets: WaitingTarget[] = [];
  const covered = new Set<string>();
  for (const decision of state.snapshot.decisionQueue) {
    const resolved = promptFromQueueDecision(decision);
    targets.push({ kind: "decision", key: decision.key, decision, focus: resolved.focus });
    covered.add(focusKeyOf(resolved.focus)!);
  }
  for (const task of state.snapshot.tasks) {
    if ((!task.needsInput && task.bucket !== "needs-input") || covered.has(task.identity)) continue;
    targets.push({ kind: "task", key: task.identity, focus: { kind: task.kind, id: task.id, title: task.title, projectLabel: task.projectLabel } });
  }
  const base = state.swarmBoard?.open ? closeSwarmBoardState(state) : state;
  if (!targets.length) return { state: { ...base, statusNotice: "No pending approvals or decisions waiting." } };
  let currentIdx = state.openPrompt ? targets.findIndex(t => t.kind === "decision" && t.key === state.openPrompt!.key) : -1;
  if (currentIdx < 0 && state.focus) {
    const fk = focusKeyOf(state.focus);
    currentIdx = targets.findIndex(t => focusKeyOf(t.focus) === fk);
  }
  const nextIdx = (currentIdx + 1) % targets.length;
  const chosen = targets[nextIdx]!;
  const pos = `(${nextIdx + 1}/${targets.length})`;
  if (chosen.kind === "decision") {
    const resolved = promptFromQueueDecision(chosen.decision);
    const notice = `Approval jump ${pos}: ${resolved.focus.kind} ${shortTuiId(resolved.focus.id)} "${resolved.focus.title}" — type option or answer.`;
    return {
      state: { ...base, overlay: { kind: "none" }, focus: resolved.focus, openPrompt: resolved.prompt, ...(resolved.focus.kind === "session" ? { selectedSessionId: resolved.focus.id } : {}), statusNotice: notice },
      effect: { kind: "focus-decision", decision: chosen.decision, statusNotice: notice },
    };
  }
  const notice = `Approval jump ${pos}: needs-input ${chosen.focus.kind} ${shortTuiId(chosen.focus.id)} "${chosen.focus.title}".`;
  return {
    state: { ...base, overlay: { kind: "none" }, focus: chosen.focus, openPrompt: null, ...(chosen.focus.kind === "session" ? { selectedSessionId: chosen.focus.id } : {}), statusNotice: notice },
    effect: { kind: "focus-task", task: chosen.focus, statusNotice: notice },
  };
}

function cycleArray<T>(items: readonly T[], current: T, delta: number): T {
  const idx = items.indexOf(current);
  return items[(Math.max(0, idx) + delta + items.length) % items.length]!;
}

export function reduceSwarmBoardInput(state: TuiState, token: TuiInputToken): { state: TuiState; effects: TuiEffect[] } | null {
  const board = state.swarmBoard;
  if (!board?.open) return null;
  const key = token.type === "key" ? token.key : null;
  const char = token.type === "text" && !token.pasted ? token.text : "";
  if (key === "ctrl-c" || key === "ctrl-d") return { state, effects: [{ kind: "quit" }] };
  if (key === "ctrl-r") return { state, effects: [{ kind: "refresh" }] };
  if (key === "alt-j") {
    const jumped = jumpNextApproval(state);
    return { state: jumped.state, effects: jumped.effect ? [jumped.effect] : [] };
  }
  if (key === "alt-s" || key === "escape" || char === "q") return toggleSwarmBoardState(state, false);

  const filtered = filterSwarmModel(buildTuiSwarmModel(state), board.filter);
  const rosterIdx = Math.max(0, Math.min(board.rosterIndex, Math.max(0, filtered.roster.length - 1)));
  const postIdx = Math.max(0, Math.min(board.postIndex, Math.max(0, filtered.posts.length - 1)));

  if (key === "tab" || key === "shift-tab" || char === "h" || char === "l" || key === "left" || key === "right") {
    const delta = key === "shift-tab" || char === "h" || key === "left" ? -1 : 1;
    const nextPane = cycleArray(SWARM_PANES, board.activePane, delta);
    const detailSource = nextPane === "roster" || nextPane === "posts"
      ? nextPane
      : board.activePane === "roster" || board.activePane === "posts"
        ? board.activePane
        : board.detailSource;
    return { state: { ...state, swarmBoard: { ...board, activePane: nextPane, detailSource, detailScroll: 0 } }, effects: [] };
  }
  if (char === "p") {
    const nextFilter = cycleArray(SWARM_FILTERS, board.filter, 1);
    return { state: { ...state, swarmBoard: { ...board, filter: nextFilter, rosterIndex: 0, postIndex: 0, detailScroll: 0 }, statusNotice: `Swarm filter: ${nextFilter}` }, effects: [] };
  }
  if (char === "z") {
    const zoomed = !board.zoomed;
    return { state: { ...state, swarmBoard: { ...board, zoomed }, statusNotice: zoomed ? `Zoomed ${board.activePane} pane.` : "3-pane Swarm view." }, effects: [] };
  }
  if (char === "j" || key === "down" || char === "k" || key === "up" || key === "page-up" || key === "page-down") {
    const delta = char === "k" || key === "up" || key === "page-up" ? -1 : 1;
    if (board.activePane === "detail" || key === "page-up" || key === "page-down") {
      const step = key === "page-up" || key === "page-down" ? 5 * delta : delta;
      return { state: { ...state, swarmBoard: { ...board, detailScroll: Math.max(0, board.detailScroll + step) } }, effects: [] };
    }
    if (board.activePane === "roster") {
      const nextIdx = filtered.roster.length ? (rosterIdx + delta + filtered.roster.length) % filtered.roster.length : 0;
      return { state: { ...state, swarmBoard: { ...board, detailSource: "roster", rosterIndex: nextIdx, detailScroll: 0 } }, effects: [] };
    }
    const nextPostIdx = filtered.posts.length ? (postIdx + delta + filtered.posts.length) % filtered.posts.length : 0;
    const nextPost = filtered.posts[nextPostIdx];
    const effects: TuiEffect[] = [];
    if (nextPost?.entryId && !state.swarm?.entryDetails[`${nextPost.runId}:${nextPost.entryId}`]) {
      effects.push({ kind: "swarm-load-detail", runId: nextPost.runId, entryId: nextPost.entryId });
    }
    return { state: { ...state, swarmBoard: { ...board, detailSource: "posts", postIndex: nextPostIdx, detailScroll: 0 } }, effects };
  }
  if (char === "o" || key === "enter") {
    const selectedPost = filtered.posts[postIdx];
    const selectedRoster = filtered.roster[rosterIdx];
    const target = board.activePane === "posts" ? (selectedPost?.focusTarget ?? selectedRoster?.focusTarget) : (selectedRoster?.focusTarget ?? selectedPost?.focusTarget);
    if (!target) return { state: { ...state, statusNotice: "No worker or team selected." }, effects: [] };
    const closed = closeSwarmBoardState(state);
    const notice = `Focused ${target.kind} ${shortTuiId(target.id)} "${cleanTuiText(target.title)}".`;
    return {
      state: { ...closed, focus: target, openPrompt: null, selectedSessionId: target.kind === "session" ? target.id : undefined, statusNotice: notice },
      effects: [{ kind: "focus-task", task: target, statusNotice: notice }],
    };
  }
  return { state, effects: [] };
}

export function sanitizeSwarmUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function redactSensitiveSwarmText(text: string): string {
  const cleanedUrls = text.replace(/\b(?:https?|wss?|git\+https?):\/\/[^\s<>"'`]+/gi, rawMatch => {
    const suffixMatch = /[.,;!?)\]]+$/.exec(rawMatch);
    const suffix = suffixMatch ? suffixMatch[0] : "";
    const core = suffix ? rawMatch.slice(0, rawMatch.length - suffix.length) : rawMatch;
    try {
      const parsed = new URL(core);
      parsed.username = "";
      parsed.password = "";
      parsed.search = "";
      parsed.hash = "";
      return `${parsed.toString()}${suffix}`;
    } catch {
      const stripped = core.replace(/:\/\/[^/@\s]+@/, "://").replace(/[?#].*$/, "");
      return `${stripped}${suffix}`;
    }
  });
  return cleanedUrls
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bxox[baprs]-[A-Za-z0-9-]+/g, "[redacted]")
    .replace(/\b(token|key|secret|password)=[^\s&]+/gi, "$1=[redacted]");
}

export function buildSwarmSummaryData(state: TuiState): Record<string, unknown> {
  const model = buildTuiSwarmModel(state);
  return {
    active: model.active, workerCount: model.workerCount, runningWorkers: model.runningWorkers, habitats: model.habitats,
    claims: model.claimCount, receipts: model.receiptCount, pendingDecisions: model.pendingDecisions, unreadPosts: model.unreadPosts,
    roster: model.roster.map(item => {
      const previewUrl = sanitizeSwarmUrl(item.previewUrl);
      return {
        id: item.id,
        kind: item.kind,
        role: item.role,
        title: redactSensitiveSwarmText(item.title),
        model: item.model,
        status: item.status,
        habitat: item.habitat,
        badge: item.badge,
        ...(previewUrl ? { previewUrl } : {}),
      };
    }),
    posts: model.posts.map(post => ({
      id: post.id,
      seq: post.seq,
      author: redactSensitiveSwarmText(post.author),
      kind: post.kind,
      badge: post.badge,
      mentions: post.mentions,
      unread: post.unread,
      summary: redactSensitiveSwarmText(post.summary),
    })),
  };
}

export function buildSwarmJsonOutput(
  state: TuiState,
  selectedProject: TuiProjectChoice | undefined,
  commandFailed: boolean,
  swarmSummary?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: !commandFailed,
    selectedProject: selectedProject
      ? {
          key: selectedProject.key,
          groupId: selectedProject.groupId,
          groupName: selectedProject.groupName,
          repoProjectId: selectedProject.repoProjectId,
          repoName: selectedProject.repoName,
          ...(selectedProject.checkoutId ? { checkoutId: selectedProject.checkoutId } : {}),
          ...(selectedProject.checkoutName ? { checkoutName: selectedProject.checkoutName } : {}),
        }
      : null,
    ...(swarmSummary ?? { swarm: buildSwarmSummaryData(state) }),
  };
}

export function buildSwarmSummaryCells(state: TuiState, commandLabel: string): TuiTranscriptCell[] {
  const model = buildTuiSwarmModel(state);
  const headline = `Swarm Board · ${model.runningWorkers}/${Math.max(model.workerCount, model.roster.length)} workers · ${model.habitats.summary} · ${model.claimCount} [claim] · ${model.receiptCount} [receipt] · ${model.pendingDecisions} pending`;
  const lines: string[] = [];
  if (!model.roster.length && !model.posts.length) {
    lines.push("No active teams, missions, or solo Sprites.");
  } else {
    lines.push("Roster:");
    for (const item of model.roster.slice(0, 15)) {
      lines.push(`  ${item.role} ${item.title} (${item.model}) · ${item.habitat} ${item.badge}${item.previewUrl ? ` · ${item.previewUrl}` : ""}`);
    }
    if (model.posts.length) {
      lines.push("Board Posts:");
      for (const post of model.posts.slice(0, 15)) lines.push(`  ${post.seq ? `#${post.seq} ` : ""}${post.badge} ${post.author}: ${post.summary}`);
    }
  }
  return [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines)];
}

export async function syncSwarmHostData(
  api: ClientApi, state: TuiState, entryCaches: Map<string, BoardEntryCache>, signal?: AbortSignal,
): Promise<{ swarm: TuiSwarmHostData; soloSpriteBudget?: SoloSpriteBudgetStatus }> {
  const eff = signal ?? new AbortController().signal;
  const [teamsReply, missionsReply, spritesReply] = await Promise.all([
    api.json<{ teams?: (TeamRun | TeamListItem)[] }>("/teams?view=list", undefined, eff).catch(() => null),
    api.json<{ missions?: Mission[] }>("/missions", undefined, eff).catch(() => null),
    api.json<{ sprites?: SoloSpriteRecord[]; budget?: SoloSpriteBudgetStatus }>("/solo-sprites", undefined, eff).catch(() => null),
  ]);
  const prev = state.swarm;
  const teams = Array.isArray(teamsReply?.teams) ? teamsReply.teams : (prev?.teams ?? []);
  const missions = Array.isArray(missionsReply?.missions) ? missionsReply.missions : (prev?.missions ?? []);
  const sprites = Array.isArray(spritesReply?.sprites) ? spritesReply.sprites : (prev?.sprites ?? []);

  const targetIds: string[] = [];
  if (state.focus?.kind === "team") targetIds.push(state.focus.id);
  for (const t of teams) if ((!TERMINAL_TEAM_STATUSES.has(t.status) || state.swarmBoard?.open) && !targetIds.includes(t.id)) targetIds.push(t.id);
  for (const item of state.snapshot.board.items) if (item.kind === "team" && item.column !== "ended" && !targetIds.includes(item.id)) targetIds.push(item.id);

  const entriesByTeam: Record<string, EntryHead[]> = { ...(prev?.entriesByTeam ?? {}) };
  const contextByTeam: Record<string, TuiSwarmTeamContextMember[]> = { ...(prev?.contextByTeam ?? {}) };
  await Promise.all(
    targetIds.slice(0, 6).map(async teamId => {
      const prior = entryCaches.get(teamId) ?? { entries: [], cursor: 0, ticks: 0 };
      const nextCache = await syncBoardEntryCache(api, encodeURIComponent(teamId), prior, eff).catch(() => null);
      if (nextCache) { entryCaches.set(teamId, nextCache); entriesByTeam[teamId] = nextCache.entries; }
      if (state.swarmBoard?.open) {
        const ctxReply = await api.json<{ members?: TuiSwarmTeamContextMember[] }>(`/teams/${encodeURIComponent(teamId)}/context`, undefined, eff).catch(() => null);
        if (ctxReply?.members) contextByTeam[teamId] = ctxReply.members;
      }
    }),
  );
  const entryDetails: Record<string, TuiSwarmEntryDetail> = { ...(prev?.entryDetails ?? {}) };
  let swarm: TuiSwarmHostData = { teams, missions, sprites, entriesByTeam, contextByTeam, entryDetails, lastSyncedAt: new Date().toISOString() };
  if (state.swarmBoard?.open) {
    const filtered = filterSwarmModel(buildTuiSwarmModel({ ...state, swarm }), state.swarmBoard.filter);
    const postIdx = Math.max(0, Math.min(state.swarmBoard.postIndex, Math.max(0, filtered.posts.length - 1)));
    const selectedPost = filtered.posts[postIdx];
    if (selectedPost?.entryId) {
      const detailKey = `${selectedPost.runId}:${selectedPost.entryId}`;
      if (!entryDetails[detailKey]) {
        const detail = await api.json<{ head: EntryHead; body: unknown }>(`/teams/${encodeURIComponent(selectedPost.runId)}/entries/${encodeURIComponent(selectedPost.entryId)}`, undefined, eff).catch(() => null);
        if (detail) {
          entryDetails[detailKey] = { runId: selectedPost.runId, entryId: selectedPost.entryId, head: detail.head, body: detail.body };
          swarm = { ...swarm, entryDetails };
        }
      }
    }
  }
  return {
    swarm,
    ...(spritesReply?.budget ? { soloSpriteBudget: spritesReply.budget } : {}),
  };
}

export async function syncBackgroundTuiState(
  api: ClientApi, state: TuiState, entryCaches: Map<string, BoardEntryCache>, signal?: AbortSignal,
): Promise<Partial<TuiState>> {
  const [p1Patch, swarmPatch] = await Promise.all([
    syncWaveP1State(api, state, signal).catch(() => ({})),
    syncSwarmHostData(api, state, entryCaches, signal).catch(() => undefined),
  ]);
  return {
    ...p1Patch,
    ...(swarmPatch ? { swarm: swarmPatch.swarm, ...(swarmPatch.soloSpriteBudget && !state.soloSpriteBudget ? { soloSpriteBudget: swarmPatch.soloSpriteBudget } : {}) } : {}),
  };
}

export async function loadSwarmEntryDetail(
  api: ClientApi, state: TuiState, runId: string, entryId: string, signal?: AbortSignal,
): Promise<TuiState> {
  const key = `${runId}:${entryId}`;
  if (state.swarm?.entryDetails[key]) return state;
  const detail = await api.json<{ head: EntryHead; body: unknown }>(`/teams/${encodeURIComponent(runId)}/entries/${encodeURIComponent(entryId)}`, undefined, signal).catch(() => null);
  if (!detail) return state;
  const prevSwarm: TuiSwarmHostData = state.swarm ?? { teams: [], missions: [], sprites: [], entriesByTeam: {}, contextByTeam: {}, entryDetails: {} };
  return { ...state, swarm: { ...prevSwarm, entryDetails: { ...prevSwarm.entryDetails, [key]: { runId, entryId, head: detail.head, body: detail.body } } } };
}

export async function executeSwarmSlashCommand(
  api: ClientApi, state: TuiState, trimmedArg: string, commandLabel: string,
  options: { tty: boolean; json: boolean }, entryCaches: Map<string, BoardEntryCache>, signal?: AbortSignal,
): Promise<{ state: TuiState; jsonSummary?: Record<string, unknown> }> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const wantJson = options.json || tokens.includes("--json");
  const sub = tokens.find(t => t !== "--json")?.toLowerCase() ?? "";
  const filterArg = sub === "mentions" || sub === "receipts" || sub === "needs-you" || sub === "sprites" ? (sub as TuiSwarmFilter) : undefined;
  const syncState = options.tty && !wantJson && (sub === "board" || !(state.swarmBoard?.open))
    ? { ...state, swarmBoard: { ...(state.swarmBoard ?? createInitialSwarmBoardState()), ...(filterArg ? { filter: filterArg } : {}), open: true } }
    : state;
  const synced = await syncSwarmHostData(api, syncState, entryCaches, signal).catch(() => undefined);
  const nextState = synced ? { ...state, swarm: synced.swarm, ...(synced.soloSpriteBudget ? { soloSpriteBudget: synced.soloSpriteBudget } : {}) } : state;
  if (!options.tty || wantJson) {
    const jsonSummary = { swarm: buildSwarmSummaryData(nextState) };
    if (!options.tty && wantJson) {
      return { state: nextState, jsonSummary };
    }
    const cells = wantJson && options.tty
      ? [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", "Swarm JSON summary", [JSON.stringify(jsonSummary.swarm)])]
      : buildSwarmSummaryCells(nextState, commandLabel);
    return { state: appendTuiCells(nextState, cells), jsonSummary };
  }
  const toggled = toggleSwarmBoardState(nextState, sub === "board" ? true : undefined);
  let boardState = toggled.state;
  if (sub === "mentions" || sub === "receipts" || sub === "needs-you" || sub === "sprites") {
    boardState = { ...boardState, swarmBoard: { ...(boardState.swarmBoard ?? createInitialSwarmBoardState()), filter: sub } };
  }
  return { state: boardState };
}
