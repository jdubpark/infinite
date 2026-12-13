import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { ApiError, useApi, type Me } from "../api";
import { useLiveRefresh } from "../live-refresh";
import type { TeamEntryHead, TeamEntryPage } from "../team-inspector/types";
import { clockTime } from "./format";
import { HabitatCapsule } from "./marks";
import { allAgents, safePreviewUrl } from "./model";
import type {
  Agent, FrameAuthority, Selection, SwarmMilestoneFrame, SwarmMilestoneKind, SwarmModel, SwarmSession, SwarmTeam, TeamTouches, Unit,
} from "./types";

export type BoardProps = {
  me: Me;
  fresh: boolean;
  model: SwarmModel;
  teams: SwarmTeam[];
  sessions: SwarmSession[];
  sprites: Agent[];
  onClose(): void;
  onSelect(selection: Selection): void;
  openSession(sessionId: string): void;
  openTeam(teamId: string): void;
};

const POLL_MS = 5_000;
const TEAM_LIMIT = 6;
const ENTRY_CAP = 300;
const PAGE_LIMIT = 4;
const PILL_CAP = 30;
const READ_KEY = "infinite.swarm.board.read";
const SETTLED = new Set(["merged", "cancelled", "no-change", "delivering"]);
const MENTION = /@([a-z0-9][a-z0-9_-]{0,63})/gi;

export const KIND_LABEL: Record<SwarmMilestoneKind, string> = {
  "brief-posted": "brief posted", "sprite-forked": "sprite forked", mention: "mention", "prompt-opened": "prompt opened",
  "account-rotated": "account rotated", "sprite-slept": "sprite slept", "check-receipt": "check receipt", verdict: "verdict",
};
export const AUTHORITY_BADGE: Record<FrameAuthority, string> = { "host-receipt": "[host receipt]", "agent-claim": "[agent claim]", owner: "[owner]" };
const ENTRY_AUTHORITY: Record<TeamEntryHead["authority"], FrameAuthority> = { receipt: "host-receipt", claim: "agent-claim", direction: "owner" };

type PendingSteer = { teamId: string; requestId: string; revision: number; body: string };

function isKind(value: unknown): value is SwarmMilestoneKind {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(KIND_LABEL, value);
}

function isAuthority(value: unknown): value is FrameAuthority {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(AUTHORITY_BADGE, value);
}

export function safeImage(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (url.startsWith("/")) return url.startsWith("//") || url.startsWith("/\\") ? undefined : url;
  return safePreviewUrl(url);
}

export function sanitizeRemoteFrame(frame: SwarmMilestoneFrame): Omit<SwarmMilestoneFrame, "seq"> | undefined {
  if (!frame || typeof frame.id !== "string" || typeof frame.at !== "string" || typeof frame.summary !== "string" || typeof frame.swarmId !== "string") return undefined;
  if (!isKind(frame.kind) || !isAuthority(frame.authority)) return undefined;
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  return {
    id: `remote:${frame.id}`, at: frame.at, kind: frame.kind, swarmId: frame.swarmId, summary: frame.summary,
    authority: frame.kind === "verdict" ? "agent-claim" : frame.authority,
    unitId: text(frame.unitId), memberId: text(frame.memberId), sessionId: text(frame.sessionId),
    mentions: Array.isArray(frame.mentions) ? frame.mentions.filter((item): item is string => typeof item === "string") : undefined,
    previewUrl: safePreviewUrl(text(frame.previewUrl)), screenshotUrl: safeImage(text(frame.screenshotUrl)),
    editedFiles: Array.isArray(frame.editedFiles) ? frame.editedFiles.filter((item): item is string => typeof item === "string") : undefined,
  };
}

export function mentionsIn(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map(match => match[1].toLowerCase()))];
}

export function steerRequestId(teamId: string, revision: number, text: string): string {
  const input = `${teamId}\u0000${revision}\u0000${text}`;
  const words = [[0x811c9dc5, 0x01000193], [0x9e3779b9, 0x5bd1e995], [0x85ebca6b, 0x27d4eb2d], [0xc2b2ae35, 0x165667b1]].map(([seed, prime]) => {
    let hash = seed >>> 0;
    for (let index = 0; index < input.length; index += 1) {
      hash ^= input.charCodeAt(index);
      hash = Math.imul(hash, prime) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  });
  const hex = words.join("");
  const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function entryKind(entry: TeamEntryHead): SwarmMilestoneKind | undefined {
  if (entry.kind === "contract") return "brief-posted";
  if (entry.kind === "check" && entry.authority === "receipt") return "check-receipt";
  if (entry.kind === "report" && (entry.authorRole === "reviewer" || entry.authorRole === "evaluator")) return "verdict";
  if (mentionsIn(entry.summary).length > 0) return "mention";
  return undefined;
}

export function buildFrames(args: { teams: SwarmTeam[]; sessions: SwarmSession[]; entries: Record<string, TeamEntryHead[]>; remote: SwarmMilestoneFrame[] }): SwarmMilestoneFrame[] {
  const frames = new Map<string, Omit<SwarmMilestoneFrame, "seq">>();
  const add = (frame: Omit<SwarmMilestoneFrame, "seq">) => { if (Date.parse(frame.at)) frames.set(frame.id, frame); };
  for (const team of args.teams) {
    const swarmId = team.missionId ?? team.id;
    add({ id: `brief:${team.id}`, at: team.createdAt, kind: "brief-posted", authority: "owner", swarmId, unitId: team.id, summary: `Brief posted · ${team.title}` });
    if (team.review?.revision === team.revision && team.review?.verdict)
      add({ id: `verdict:${team.id}:${team.revision}`, at: team.updatedAt, kind: "verdict", authority: "agent-claim", swarmId, unitId: team.id, summary: `Review ${team.review?.verdict} · ${team.title}` });
    for (const entry of args.entries[team.id] ?? []) {
      const kind = entryKind(entry);
      if (!kind) continue;
      add({ id: `entry:${entry.entryId}`, at: entry.at, kind, authority: ENTRY_AUTHORITY[entry.authority], swarmId, unitId: team.id,
        memberId: entry.authorMemberId, mentions: mentionsIn(entry.summary), summary: entry.summary, editedFiles: entry.paths.length ? entry.paths : undefined });
    }
  }
  for (const session of args.sessions) {
    const execution = session.execution;
    if (execution?.location === "sprite" || session.executionLocation === "sprite") {
      add({ id: `fork:${session.id}`, at: session.createdAt, kind: "sprite-forked", authority: "host-receipt", swarmId: "solo", sessionId: session.id,
        summary: `Sprite forked · ${session.title}`, previewUrl: safePreviewUrl(execution?.location === "sprite" ? execution.previewUrl : session.spritePreviewUrl) });
      if (execution?.location === "sprite" && (execution.state === "warm" || execution.state === "cold") && execution.checkpoint)
        add({ id: `sleep:${session.id}:${execution.checkpoint.id}`, at: execution.checkpoint.capturedAt, kind: "sprite-slept", authority: "host-receipt",
          swarmId: "solo", sessionId: session.id, summary: `Sprite slept · zzz · $0/hr · ${session.title}` });
    }
    const attention = session.attention;
    if (attention?.state === "needs-you" && attention.since)
      add({ id: `prompt:${session.id}:${attention.since}`, at: attention.since, kind: "prompt-opened", authority: "host-receipt",
        swarmId: session.managedBy?.missionId ?? session.team?.runId ?? "solo", sessionId: session.id, summary: `Prompt opened · ${session.title}` });
  }
  for (const frame of args.remote) {
    const clean = sanitizeRemoteFrame(frame);
    if (clean) add(clean);
  }
  return [...frames.values()]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
    .map((frame, seq) => ({ ...frame, seq }));
}

function readMarks(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(READ_KEY) ?? "{}") as Record<string, number>; } catch { return {}; }
}

function Highlighted({ text }: { text: string }) {
  const parts = text.split(/(@[a-z0-9][a-z0-9_-]{0,63})/gi);
  return <>{parts.map((part, index) => index % 2 === 1 ? <mark key={index} className="sw-mention">{part}</mark> : part)}</>;
}

function liveUnits(model: SwarmModel): Unit[] {
  return model.live.flatMap(swarm => swarm.kind === "solo" ? [] : swarm.units).slice(0, TEAM_LIMIT);
}

export function SwarmBoardDrawer({ me, fresh, model, teams, sessions, sprites, onClose, onSelect, openSession, openTeam }: BoardProps) {
  const api = useApi();
  const scrubId = useId();
  const steerId = useId();
  const units = useMemo(() => liveUnits(model), [model]);
  const ids = units.map(unit => unit.id).join(",");
  const [teamId, setTeamId] = useState<string | null>(null);
  const [entries, setEntries] = useState<Record<string, TeamEntryHead[]>>({});
  const [contexts, setContexts] = useState<Record<string, TeamTouches>>({});
  const [remote, setRemote] = useState<SwarmMilestoneFrame[]>([]);
  const [scrub, setScrub] = useState<number | null>(null);
  const [baseline] = useState(readMarks);
  const [target, setTarget] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const pending = useRef<PendingSteer | null>(null);
  const inFlight = useRef(false);
  const cursors = useRef<Record<string, number>>({});
  const timelineOff = useRef(false);
  const contextOff = useRef(new Set<string>());
  const latest = useRef<Record<string, number>>({});

  const activeId = teamId && teams.some(team => team.id === teamId) ? teamId : units[0]?.id ?? null;
  const team = teams.find(item => item.id === activeId);
  const unit = units.find(item => item.id === activeId);

  useLiveRefresh(async current => {
    for (const id of ids.split(",").filter(Boolean)) {
      try {
        let cursor = cursors.current[id] ?? 0;
        const incoming: TeamEntryHead[] = [];
        for (let page = 0; page < PAGE_LIMIT; page += 1) {
          const data = await api<TeamEntryPage>(`/teams/${id}/entries?limit=50${cursor > 0 ? `&since=${cursor}` : ""}`);
          incoming.push(...data.entries);
          cursor = Math.max(cursor, data.cursor);
          if (!data.more) break;
        }
        if (!current()) return;
        cursors.current[id] = cursor;
        if (incoming.length) setEntries(previous => {
          const merged = new Map((previous[id] ?? []).map(entry => [entry.entryId, entry]));
          for (const entry of incoming) merged.set(entry.entryId, entry);
          return { ...previous, [id]: [...merged.values()].sort((a, b) => a.seq - b.seq).slice(-ENTRY_CAP) };
        });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
      }
    }
    if (!timelineOff.current) {
      try {
        const data = await api<{ frames?: SwarmMilestoneFrame[] } | SwarmMilestoneFrame[]>("/swarm/timeline");
        if (current()) setRemote(Array.isArray(data) ? data : data.frames ?? []);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 403)) timelineOff.current = true;
      }
    }
    if (activeId && me.capabilities?.swarmContext === 1 && !contextOff.current.has(activeId)) {
      try {
        const data = await api<TeamTouches>(`/teams/${activeId}/context`);
        if (current()) setContexts(previous => ({ ...previous, [activeId]: data }));
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 403)) contextOff.current.add(activeId);
      }
    }
  }, POLL_MS, `${ids}|${activeId ?? ""}`);

  useEffect(() => {
    for (const [id, list] of Object.entries(entries)) latest.current[id] = list[list.length - 1]?.seq ?? 0;
  }, [entries]);
  useEffect(() => () => {
    try { localStorage.setItem(READ_KEY, JSON.stringify({ ...readMarks(), ...latest.current })); } catch { return; }
  }, []);

  const frames = useMemo(() => buildFrames({ teams, sessions, entries, remote }), [teams, sessions, entries, remote]);
  const index = scrub === null ? frames.length - 1 : Math.min(scrub, frames.length - 1);
  const frame = index >= 0 ? frames[index] : undefined;
  const cutoff = scrub === null || !frame ? Infinity : Date.parse(frame.at);
  const frameText = frame ? `${KIND_LABEL[frame.kind]}, ${clockTime(frame.at)}, ${AUTHORITY_BADGE[frame.authority]}, ${frame.summary}` : "no milestones";
  const agents = useMemo(() => [...model.live.flatMap(swarm => allAgents(swarm)), ...sprites], [model, sprites]);

  const scrubTo = (value: number) => {
    const next = frames[value];
    setScrub(value >= frames.length - 1 ? null : value);
    if (!next) return;
    if (next.unitId && units.some(item => item.id === next.unitId)) setTeamId(next.unitId);
    const agent = agents.find(item => item.id === next.memberId || (next.sessionId !== undefined && item.sessionId === next.sessionId));
    if (agent) onSelect({ kind: "agent", id: agent.id });
    else if (next.unitId) onSelect({ kind: "unit", id: next.unitId });
  };

  const pills = useMemo(() => {
    const out = new Map<string, { path: string; sessionId?: string }>();
    for (const task of team?.tasks ?? []) for (const path of task.changedPaths?.paths ?? []) out.set(path, { path });
    const context = activeId ? contexts[activeId] : undefined;
    for (const member of context?.members ?? []) for (const file of member.files) if (file.edits > 0 && !out.has(file.path))
      out.set(file.path, { path: file.path, sessionId: member.sessionId });
    for (const item of frames) if (item.unitId === activeId && Date.parse(item.at) <= cutoff) for (const path of item.editedFiles ?? []) if (!out.has(path)) out.set(path, { path });
    return [...out.values()].slice(0, PILL_CAP);
  }, [team, contexts, activeId, frames, cutoff]);

  const shots = frames.filter(item => Date.parse(item.at) <= cutoff && (safeImage(item.screenshotUrl) || safePreviewUrl(item.previewUrl)));
  const previews = agents.filter(agent => agent.habitat?.kind === "sprite" && agent.habitat.previewUrl);
  const posts = (activeId ? entries[activeId] ?? [] : []).filter(entry => Date.parse(entry.at) <= cutoff);
  const lastRead = activeId ? baseline[activeId] ?? 0 : 0;
  const firstNew = posts.findIndex(entry => entry.seq > lastRead);
  const members = (team?.members ?? []).filter(member => member.revision === team?.revision && ["running", "waiting", "queued"].includes(member.status));
  const activeTarget = members.some(member => member.memberId === target) ? target : "";
  const blocked = !team ? "Pick a team run."
    : me.role === "viewer" ? "This device can view the board. An owner or controller can steer."
      : !fresh ? "The host feed is not current. Steering resumes when it refreshes."
        : team.missionId ? "This run is managed by its mission. Steer from the mission page."
          : team.goal ? "This run belongs to a goal. Steer from the goal page."
            : team.deliveryReceipt !== undefined ? "Delivery has started. Reconcile it from the team page."
              : SETTLED.has(team.status) ? "This run is settled. Its board stays readable." : "";

  async function steer(event: FormEvent) {
    event.preventDefault();
    if (!team || blocked || !text.trim() || inFlight.current) return;
    const body = `${activeTarget ? `@${activeTarget} ` : ""}${text.trim()}`;
    const held = pending.current;
    const request = held && held.teamId === team.id && held.body === body
      ? held
      : { teamId: team.id, requestId: steerRequestId(team.id, team.revision, body), revision: team.revision, body };
    pending.current = request;
    inFlight.current = true;
    setBusy(true);
    setNotice("");
    try {
      const result = await api<{ revision?: number }>(`/teams/${request.teamId}/steer`, { requestId: request.requestId, revision: request.revision, text: request.body });
      pending.current = null;
      setText("");
      setNotice(`Direction recorded${result.revision ? ` at revision ${result.revision}` : ""}.`);
    } catch (error) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
      if (refused) pending.current = null;
      setNotice(error instanceof ApiError && error.code === "stale-team-revision"
        ? "The run moved to a new revision. Refresh before steering again."
        : refused ? (error as Error).message
          : `${(error as Error).message} Delivery is unconfirmed. Sending the same text again reuses request ${request.requestId.slice(0, 8)}.`);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <aside className="sw-glass sw-drawer" aria-label="Swarm overview and board">
    <header className="sw-drawer-head">
      <span className="sw-title">Overview and board</span>
      <span className="sw-spacer" />
      <button type="button" className="sw-icon-button sw-drawer-close" aria-label="Close board" onClick={onClose}><X size={14} aria-hidden="true" /></button>
    </header>

    <div className="sw-scrub">
      <label htmlFor={scrubId} className="sw-dim">Timeline</label>
      <input id={scrubId} type="range" className="sw-range" min={0} max={Math.max(0, frames.length - 1)} step={1} value={Math.max(0, index)}
        aria-valuetext={frameText} disabled={frames.length === 0} onChange={event => scrubTo(Number(event.target.value))} />
      <button type="button" className="sw-link" aria-pressed={scrub === null} onClick={() => setScrub(null)}>Live</button>
    </div>
    <p className="sw-frame" aria-live="polite">
      {frame ? <><span className={`sw-badge sw-badge-${frame.authority}`}>{AUTHORITY_BADGE[frame.authority]}</span>
        <span className="sw-dim">{clockTime(frame.at)} · {KIND_LABEL[frame.kind]}</span> <Highlighted text={frame.summary} /></>
        : <span className="sw-dim">No milestones recorded yet.</span>}
    </p>

    {units.length > 1 && <label className="sw-drawer-field"><span className="sw-dim">Team run</span>
      <select value={activeId ?? ""} onChange={event => setTeamId(event.target.value)}>
        {units.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
    </label>}
    {team && <section className="sw-drawer-section" aria-label="Objective">
      <h3 className="sw-drawer-h">Objective</h3>
      <p className="sw-objective" title={team.objective ?? unit?.objective ?? team.title}>{team.objective ?? unit?.objective ?? team.title}</p>
      <button type="button" className="sw-link" onClick={() => openTeam(team.id)}>Open team</button>
    </section>}

    <section className="sw-drawer-section" aria-label="Edited files">
      <h3 className="sw-drawer-h">Edited files</h3>
      {pills.length ? <div className="sw-pills">{pills.map(pill => <button key={pill.path} type="button" className="sw-pill" title={pill.path}
        onClick={() => pill.sessionId ? openSession(pill.sessionId) : team && openTeam(team.id)}>{pill.path.split("/").pop()}</button>)}</div>
        : <p className="sw-dim">No edited files reported.</p>}
    </section>

    <section className="sw-drawer-section" aria-label="Screenshots and previews">
      <h3 className="sw-drawer-h">Screenshots</h3>
      {shots.length || previews.length ? <div className="sw-strip">
        {previews.map(agent => agent.habitat && <div key={agent.id} className="sw-shot sw-shot-preview"><span className="sw-shot-title">{agent.title}</span><HabitatCapsule habitat={agent.habitat} /></div>)}
        {shots.slice(-12).map(item => {
          const image = safeImage(item.screenshotUrl);
          return <figure key={item.id} className="sw-shot">
            {image ? <img src={image} alt={item.summary} loading="lazy" width={160} height={100} />
              : <a className="sw-link" href={safePreviewUrl(item.previewUrl)} target="_blank" rel="noopener noreferrer">:8080 preview</a>}
            <figcaption className="sw-dim">{clockTime(item.at)} · {item.summary}</figcaption>
          </figure>;
        })}
      </div> : <p className="sw-dim">No captures yet.</p>}
    </section>

    <section className="sw-drawer-section sw-board" aria-label="Board">
      <h3 className="sw-drawer-h">Board</h3>
      <ol className="sw-posts">
        {posts.map((entry, position) => <li key={entry.entryId} className={`sw-post${mentionsIn(entry.summary).length ? " sw-post-mention" : ""}`}>
          {position === firstNew && <div className="sw-new" role="separator" aria-label="New posts">New</div>}
          <div className="sw-post-head">
            <span className={`sw-badge sw-badge-${ENTRY_AUTHORITY[entry.authority]}`}>{AUTHORITY_BADGE[ENTRY_AUTHORITY[entry.authority]]}</span>
            <span className="sw-dim">{entry.authorRole ?? entry.author}{entry.authorMemberId ? ` ${entry.authorMemberId}` : ""}</span>
            <span className="sw-spacer" />
            <span className="sw-dim">#{entry.seq} {clockTime(entry.at)}</span>
          </div>
          <p className="sw-post-body"><Highlighted text={entry.summary} /></p>
        </li>)}
        {posts.length === 0 && <li className="sw-dim">No posts{scrub === null ? "" : " before this point"}.</li>}
      </ol>
      <form className="sw-steer" onSubmit={event => void steer(event)}>
        <label htmlFor={steerId} className="sw-dim">Steer {activeTarget ? `@${activeTarget}` : "the team"}</label>
        <div className="sw-steer-row">
          <select aria-label="Mention a worker" value={activeTarget} onChange={event => setTarget(event.target.value)} disabled={Boolean(blocked) || busy}>
            <option value="">whole team</option>
            {members.map(member => <option key={member.memberId} value={member.memberId}>@{member.memberId} · {member.role}</option>)}
          </select>
        </div>
        <textarea id={steerId} rows={2} maxLength={7900} value={text} onChange={event => setText(event.target.value)} disabled={Boolean(blocked) || busy}
          placeholder={blocked || "Give a direction to the team or one worker"} />
        <div className="sw-steer-row">
          <span className="sw-dim sw-steer-note" role="status">{notice || blocked}</span>
          <button type="submit" className="sw-link" disabled={Boolean(blocked) || busy || !text.trim()}>Send</button>
        </div>
      </form>
    </section>
  </aside>;
}
