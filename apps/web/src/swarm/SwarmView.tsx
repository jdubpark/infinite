import { useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { names, providerAccounts, useApi, type Me, type QuotaSnapshot } from "../api";
import { useLiveRefresh } from "../live-refresh";
import { Graph } from "./Graph";
import { Hive } from "./Hive";
import { Lanes, agentTitle, holdGlyph, stateWords, terminalGlyph } from "./Lanes";
import { Wall } from "./Wall";
import { SwarmBoardDrawer } from "./SwarmTimelineAndBoard";
import { AgentMascot, HabitatCapsule, HonestyTag, RoleChip, StateMark, mascotTitle } from "./marks";
import { clockTime, cost, elapsed, shortModel, usd } from "./format";
import { allAgents, buildSwarm, findAgent, findUnit, restingSprites } from "./model";
import { createActivity } from "./activity";
import {
  AGENT_STATES, STATE_LABEL, SWARM_VIEWS,
  type AgentState, type Selection, type SwarmHost, type SwarmMission, type SwarmSession, type SwarmTeam, type SwarmViewName, type ViewProps,
} from "./types";
import { missionStateLabel } from "../mission-model";
import "./swarm.css";
import "./views.css";

export type { SwarmViewName } from "./types";
export type SwarmViewProps = {
  me: Me;
  sessions: SwarmSession[];
  teams: SwarmTeam[];
  fresh: boolean;
  stale: boolean;
  seen: string;
  view: SwarmViewName;
  setView(view: SwarmViewName): void;
  openSession(sessionId: string): void;
  openTeam(teamId: string): void;
  openMission(missionId: string): void;
  onCreate?: () => void;
  focus: boolean;
  setFocus(focus: boolean): void;
};

type Resources = { cpu?: { usagePercent: number | null }; memory?: { totalBytes: number; availableBytes: number | null } };

const VIEWS: readonly SwarmViewName[] = SWARM_VIEWS;
const VITALS: AgentState[] = ["needs-you", "in-review", "working", "waiting", "queued"];
const NAV_MARKS = "[data-agent], .sw-hex-unit";
const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable);

function poolPeakUsed(pool: QuotaSnapshot): number | null {
  if (!pool.windows.length) return null;
  return pool.windows.reduce((max, window) => Math.max(max, window.usedPercent), 0);
}

function poolTooltip(pool: QuotaSnapshot): string {
  const details = pool.windows.map(window => `${window.label}: ${Math.round(window.usedPercent)}% used`);
  return [
    `${pool.label} (${pool.provider})`,
    pool.status,
    pool.source,
    ...details,
  ].join(" · ");
}

function shortPoolName(label: string): string {
  return label.length > 14 ? `${label.slice(0, 13)}…` : label;
}

export function SwarmView(props: SwarmViewProps) {
  const { me, sessions, teams, stale, seen, view, setView, openSession, openTeam, openMission, onCreate, focus, setFocus } = props;
  const api = useApi();
  const root = useRef<HTMLDivElement>(null);
  const [missions, setMissions] = useState<SwarmMission[]>([]);
  const [resources, setResources] = useState<Resources>();
  const [quotaPools, setQuotaPools] = useState<QuotaSnapshot[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [activity] = useState(createActivity);
  const [board, setBoard] = useState(false);
  const alwaysOn = me.machine?.alwaysOn;
  const host = useMemo<SwarmHost>(() => ({ environment: me.environment, alwaysOn }), [me.environment, alwaysOn]);

  useLiveRefresh(async current => {
    const data = await api<{ missions: SwarmMission[] }>("/missions");
    if (current()) setMissions(data.missions);
  }, 1800, me.missions?.enabled ? me : null);
  useLiveRefresh(async current => {
    const data = await api<Resources>("/machine/resources");
    if (current()) setResources(data);
  }, 5000, me);
  useLiveRefresh(async current => {
    try {
      const data = await providerAccounts(api);
      if (current()) setQuotaPools(data.quotaPools);
    } catch {
      if (current()) setQuotaPools([]);
    }
  }, 15000, me);

  const { model, now } = useMemo(() => {
    const now = Date.now();
    const model = buildSwarm({ sessions, teams, missions, providerCapabilities: me.providerCapabilities, host, now });
    activity.record(model.live.flatMap(swarm => allAgents(swarm)), now);
    return { model, now };
  }, [sessions, teams, missions, me.providerCapabilities, host, activity]);
  const sprites = useMemo(() => restingSprites(sessions, model, host), [sessions, model, host]);

  const spriteSessions = useMemo(
    () => sessions.filter(
      session => !session.archivedAt
        && !session.team
        && !session.managedBy
        && (session.executionLocation === "sprite" || session.execution?.location === "sprite")
        && (session.status === "running"
          || session.status === "starting"
          || (session.execution?.location === "sprite"
            && ["forking", "online", "warm", "cold", "paused", "held"].includes(session.execution.state))),
    ),
    [sessions],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isEditable(event.target)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (event.key.toLowerCase() === "f") { setFocus(!focus); return; }
      if (event.key === "Escape") { setSelection(null); return; }
      if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && target && root.current?.contains(target) && target.matches(NAV_MARKS)) {
        const marks = Array.from(root.current.querySelectorAll<HTMLElement>(NAV_MARKS));
        const next = marks[marks.indexOf(target) + (event.key === "ArrowRight" ? 1 : -1)];
        if (next) { event.preventDefault(); next.focus(); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focus, setFocus]);

  const totals = model.totals;
  const spend = cost(totals.costUsd, totals.unmeasured);
  const empty = model.live.length === 0 && model.quiet.length === 0;
  const selectedAgent = selection?.kind === "agent" ? findAgent(model, selection.id) ?? sprites.find(agent => agent.id === selection.id) : undefined;
  const selectedUnit = selection?.kind === "unit" ? findUnit(model, selection.id) : undefined;
  const unitSpend = cost(selectedUnit?.costUsd, selectedUnit?.unmeasured ?? 0);
  const memory = resources?.memory;
  const memoryPercent = memory && memory.availableBytes !== null && memory.totalBytes > 0 ? 100 * (1 - memory.availableBytes / memory.totalBytes) : null;
  const cpuPercent = resources?.cpu?.usagePercent ?? null;
  const limits = (me.providerLimits ?? []).filter(limit => Date.parse(limit.expiresAt) > now);
  const alertPools = quotaPools.filter(pool => {
    const peak = poolPeakUsed(pool);
    return pool.status === "limited" || (peak !== null && peak >= 80);
  });
  const normalPools = quotaPools.filter(pool => !alertPools.includes(pool));
  const shownNormalPools = normalPools.slice(0, 3);
  const hiddenNormalPools = normalPools.slice(3);

  const viewProps: ViewProps = { model, selection, onSelect: setSelection, openSession, openTeam, openMission, activity, now };

  return <div ref={root} className={`swarm${stale ? " sw-stale" : ""}`}>
    <div className="sw-canvas">
      {model.held.length > 0 && <section className="sw-held-missions" aria-label="Missions waiting on you">
        <div className="sw-group-label sw-dim" role="heading" aria-level={2}>Missions waiting on you</div>
        {model.held.map(mission => <div className="sw-held-row" key={mission.id}>
          <span className="sw-unit-sub" title={mission.title}>{mission.title}</span>
          <div className="sw-held-row-meta"><span className="sw-dim">{missionStateLabel(mission)}</span><button type="button" className="sw-link" aria-label={"Open mission: " + mission.title} onClick={() => openMission(mission.id)}>Open mission</button></div>
        </div>)}
      </section>}
      {spriteSessions.length > 0 && view !== "hive" && <section className="sw-solo-sprites" aria-label="Solo Sprite sandboxes" style={{ marginBottom: 18 }}>
        <div className="sw-group-label sw-dim" role="heading" aria-level={2}>Solo Sprites</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          {spriteSessions.map(session => {
            const spriteExec = session.execution?.location === "sprite" ? session.execution : undefined;
            const spriteState = spriteExec?.state ?? (session.status === "starting" ? "forking" : "online");
            const sleeping = spriteState === "warm" || spriteState === "cold" || spriteExec?.idleCostPerHourUsd === 0;
            const rawPreview = spriteExec?.previewUrl ?? session.spritePreviewUrl;
            const previewUrl = rawPreview && /^https?:\/\//i.test(rawPreview) ? rawPreview : undefined;
            const spriteName = spriteExec?.spriteName ?? session.spriteName;
            const markState: AgentState = session.attention?.state === "needs-you"
              ? "needs-you"
              : spriteState === "held" || spriteState === "paused"
                ? "fault"
                : spriteState === "forking"
                  ? "queued"
                  : spriteState === "warm" || spriteState === "cold"
                    ? "waiting"
                    : "working";
            return (
              <article
                key={session.id}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  minWidth: 230,
                  maxWidth: 320,
                  padding: "10px 12px",
                  borderRadius: 14,
                  border: "1px solid var(--sw-rule)",
                  background: "var(--sw-raised)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <StateMark state={markState} size={14} pulse={markState === "working"} title={spriteState} />
                  <span className="sw-title" style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={session.title}>
                    {session.title}
                  </span>
                  <span className="sw-tag">{spriteState}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <span className="sw-dim">{names[session.provider] ?? session.provider}</span>
                  {spriteName && <span className="sw-dim">{spriteName}</span>}
                  {sleeping && <span className="sw-tag">zzz $0/hr</span>}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
                  <button type="button" className="sw-link" onClick={() => openSession(session.id)}>session</button>
                  {previewUrl && (
                    <a className="sw-link" href={previewUrl} target="_blank" rel="noopener noreferrer">
                      :8080 preview
                    </a>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>}
      {empty && spriteSessions.length === 0 ? <div className={`sw-empty${model.held.length > 0 ? " sw-held-empty" : ""}`}>
        <span className="sw-dim">no agents</span>
        {onCreate && <button type="button" className="sw-link" onClick={onCreate}>start a session</button>}
      </div>
        : empty ? (view === "hive" && sprites.length > 0 ? <Hive {...viewProps} sprites={sprites} /> : null)
        : view === "hive" ? <Hive {...viewProps} sprites={sprites} />
        : view === "lanes" ? <Lanes {...viewProps} />
        : view === "wall" ? <Wall {...viewProps} />
        : <Graph {...viewProps} contextAvailable={me.capabilities?.swarmContext === 1} />}
    </div>

    <div className="sw-top">
      <div className="sw-glass sw-capsule sw-vitals" aria-label="vitals">
        {VITALS.map(state => {
          const count = state === "needs-you" ? totals.waitingOnPerson : totals.byState[state];
          const label = state === "needs-you" ? "waiting on a person" : STATE_LABEL[state];
          return <span key={state} className={`sw-vital${count ? "" : " sw-dim"}`} title={label}>
            <StateMark state={state} size={14} title={label} />
            <span className="sw-count sw-num">{count}</span>
          </span>;
        })}
        <span className="sw-vital-divider" aria-hidden="true" />
        <span className={`sw-vital${totals.slots.running ? "" : " sw-dim"}`}>
          <small>slots</small>
          <span className="sw-count sw-num">{totals.slots.running}</span>
          <small>/{totals.slots.limit}</small>
        </span>
        <span className={`sw-vital${totals.costUsd ? "" : " sw-dim"}`}><span className="sw-cost sw-num" title={spend.title}>{spend.text}</span></span>
        <Meter label="cpu" value={cpuPercent} />
        <Meter label="mem" value={memoryPercent} />
        {limits.map(limit => <span key={limit.provider} className="sw-flag">lim {limit.provider}</span>)}
        {alertPools.map(pool => {
          const peak = poolPeakUsed(pool);
          const text = pool.status === "limited"
            ? `lim ${shortPoolName(pool.label)}`
            : `${shortPoolName(pool.label)} ${Math.round(peak ?? 0)}%`;
          return <span key={pool.quotaPoolId} className="sw-flag" title={poolTooltip(pool)}>{text}</span>;
        })}
        {shownNormalPools.map(pool => {
          const peak = poolPeakUsed(pool);
          const text = peak === null ? shortPoolName(pool.label) : `${shortPoolName(pool.label)} ${Math.round(peak)}%`;
          return <span key={pool.quotaPoolId} className="sw-tag" title={poolTooltip(pool)}>{text}</span>;
        })}
        {hiddenNormalPools.length > 0 && (
          <span className="sw-tag" title={hiddenNormalPools.map(poolTooltip).join("\n")}>+{hiddenNormalPools.length} pools</span>
        )}
        <span className="sw-spacer" />
        <span className="sw-status-slot">{stale ? `STALE ${seen ? clockTime(seen) : ""}` : seen ? clockTime(seen) : ""}</span>
      </div>
      <span className="sw-spacer" />
      <div className="sw-glass sw-capsule sw-switch" role="group" aria-label="view">
        {VIEWS.map(name => <button key={name} type="button" aria-pressed={view === name} onClick={() => setView(name)}>{name}</button>)}
      </div>
      <button type="button" className="sw-glass sw-capsule sw-board-toggle" aria-expanded={board}
        onClick={() => setBoard(!board)}>board</button>
      <button type="button" className="sw-glass sw-capsule sw-icon-button" aria-label={focus ? "leave focus" : "focus"} aria-pressed={focus}
        onClick={() => setFocus(!focus)}>
        {focus ? <Minimize2 size={14} strokeWidth={1.75} aria-hidden="true" /> : <Maximize2 size={14} strokeWidth={1.75} aria-hidden="true" />}
      </button>
    </div>

    <div className="sw-bottom">
      <div className="sw-glass sw-legend" aria-label="legend">
        {AGENT_STATES.map(state => <span key={state} className="sw-legend-item">
          <StateMark state={state} size={14} />{STATE_LABEL[state]}
        </span>)}
      </div>
      <div className="sw-glass sw-inspector" aria-live="polite">
        {selectedAgent ? <>
          {view === "hive" && <span className="sw-inspector-fact"><AgentMascot role={selectedAgent.role} family={selectedAgent.family} size={18} title={mascotTitle(selectedAgent.role, selectedAgent.family)} /></span>}
          <span className="sw-inspector-fact sw-fixed"><RoleChip role={selectedAgent.role} /></span>
          <span className="sw-inspector-fact sw-fixed"><small>{shortModel(selectedAgent.model, selectedAgent.provider)}</small></span>
          <span className="sw-inspector-fact" title={agentTitle(selectedAgent)}>
            <StateMark state={selectedAgent.state} size={14} title={stateWords(selectedAgent.state)} />
            {stateWords(selectedAgent.state)}{selectedAgent.since ? ` ${elapsed(selectedAgent.since, now)}` : ""}
          </span>
          {selectedAgent.tool && <span className="sw-inspector-fact" title={selectedAgent.tool}>{selectedAgent.tool}</span>}
          {selectedAgent.stalled && <span className="sw-inspector-fact sw-flag" title="Stalled without substantive activity">stalled</span>}
          {selectedAgent.spinnerOnly && <span className="sw-inspector-fact sw-flag" title="Spinner-only screen without substantive changes">spinner-only</span>}
          {selectedAgent.costUsd !== undefined && <span className="sw-inspector-fact sw-fixed sw-num">{usd(selectedAgent.costUsd)}</span>}
          {view === "hive" && selectedAgent.honesty && <span className="sw-inspector-fact"><HonestyTag honesty={selectedAgent.honesty} /></span>}
          {view === "hive" && selectedAgent.habitat && <span className="sw-inspector-fact"><HabitatCapsule habitat={selectedAgent.habitat} /></span>}
          {selectedAgent.taskId && <span className="sw-inspector-fact" title={selectedAgent.taskId}><small>task</small>{selectedAgent.taskId}</span>}
          <span className="sw-inspector-links">
            {selectedAgent.sessionId && <button type="button" className="sw-link" onClick={() => openSession(selectedAgent.sessionId!)}>session</button>}
            {selectedAgent.unitId && <button type="button" className="sw-link" onClick={() => openTeam(selectedAgent.unitId!)}>team</button>}
          </span>
        </> : selectedUnit ? <>
          <span className="sw-inspector-fact sw-title" title={selectedUnit.title}>{selectedUnit.title}</span>
          <span className="sw-inspector-fact sw-dim">{selectedUnit.status}</span>
          <span className="sw-inspector-fact sw-fixed">r{selectedUnit.revision}</span>
          {selectedUnit.workers && <span className="sw-inspector-fact sw-fixed"><small>slots</small>{selectedUnit.workers.running}/{selectedUnit.workers.limit}</span>}
          <span className="sw-inspector-fact sw-fixed" title="passed / failed / running"><small>checks</small>{selectedUnit.checks.passed}/{selectedUnit.checks.failed}/{selectedUnit.checks.running}</span>
          {(selectedUnit.costUsd !== undefined || selectedUnit.unmeasured > 0) && <span className="sw-inspector-fact sw-fixed sw-num" title={unitSpend.title}>{unitSpend.text}</span>}
          {holdGlyph(selectedUnit.hold)}
          {terminalGlyph(selectedUnit.terminal)}
          {view === "hive" && selectedUnit.receipt && <span className="sw-inspector-fact"><HonestyTag honesty="host-receipt" /></span>}
          {selectedUnit.waitReasons.length > 0 && (
            <span className="sw-inspector-fact" title={selectedUnit.waitReasons.map(reason => reason.summary).join("\n")}>
              <small>wait {selectedUnit.waitReasons.length}</small>
              {selectedUnit.waitReasons[0]!.summary}
            </span>
          )}
          <span className="sw-inspector-links"><button type="button" className="sw-link" onClick={() => openTeam(selectedUnit.id)}>team</button></span>
        </> : selection?.kind === "area" ? (() => {
          const [, project, ...path] = selection.id.split(":");
          return <>
            <span className="sw-inspector-fact" title={path.join(":")}><small>area</small>{path.join(":")}</span>
            <span className="sw-inspector-fact sw-dim">{project}</span>
          </>;
        })() : <span className="sw-inspector-empty">–</span>}
      </div>
    </div>
    {board && <SwarmBoardDrawer me={me} fresh={props.fresh && !stale} model={model} teams={teams} sessions={sessions} sprites={sprites}
      onClose={() => setBoard(false)} onSelect={setSelection} openSession={openSession} openTeam={openTeam} />}
  </div>;
}

function Meter({ label, value }: { label: string; value: number | null }) {
  const text = value === null ? "unavailable" : `${Math.round(value)}%`;
  return <span className={`sw-vital sw-meter-vital${value === null ? " sw-dim" : ""}`} title={`${label} ${text}`}>
    <small>{label}</small>
    <span className="sw-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value ?? undefined} aria-valuetext={text}>
      <span style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }} />
    </span>
  </span>;
}
