import { useRef, type KeyboardEvent } from "react";
import { AgentMascot, HabitatCapsule, HonestyTag, StateMark, agentName, habitatWords } from "./marks";
import { cost, shortModel } from "./format";
import { agentHealth, allAgents } from "./model";
import { agentTitle, stateWords } from "./Lanes";
import {
  FAMILY_LABEL, HONESTY_LABEL,
  type Agent, type Ghost, type Habitat, type Health, type RoleCode, type Selection, type Swarm, type Unit, type ViewProps,
} from "./types";

export type Axial = { q: number; r: number };
export type HiveCell = { key: string; q: number; r: number } & (
  | { kind: "agent"; agent: Agent; lead: boolean }
  | { kind: "unit"; unit: Unit }
  | { kind: "ghost"; ghost: Ghost }
  | { kind: "hub"; label: string; sub: string }
);
export type HiveCluster = { id: string; title: string; kind: Swarm["kind"]; cells: HiveCell[]; agents: Agent[]; costUsd?: number; unmeasured: number };

const SIZE = 52;
const SQRT3 = Math.sqrt(3);
const CELL_W = SQRT3 * SIZE;
const CELL_H = 2 * SIZE;
const PAD = 10;
const DIRS: [number, number][] = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
const START = 1;
const ROLE_ORDER: RoleCode[] = ["MC", "PM", "IC", "SC", "IM", "IN", "RV", "EV", "DL", "PR", "SO"];
const DASH: Record<Health, string> = { stalled: "7 4", "spinner-only": "2 4", "provider-limit": "10 3 2 3" };

export function hexSpiral(count: number): Axial[] {
  const out: Axial[] = count > 0 ? [{ q: 0, r: 0 }] : [];
  for (let ring = 1; out.length < count; ring += 1) {
    let q = DIRS[START][0] * ring;
    let r = DIRS[START][1] * ring;
    for (let side = 0; side < 6 && out.length < count; side += 1) {
      const [dq, dr] = DIRS[(START + 2 + side) % 6];
      for (let step = 0; step < ring && out.length < count; step += 1) {
        out.push({ q, r });
        q += dq;
        r += dr;
      }
    }
  }
  return out;
}

export function ringsFor(workers: number): number {
  let ring = 1;
  while (3 * ring * (ring + 1) < workers) ring += 1;
  return ring;
}

export function macroCenter(index: number, radius: number): Axial {
  const { q: a, r: b } = hexSpiral(index + 1)[index];
  return { q: a * (2 * radius + 1) + b * radius, r: -a * radius + b * (radius + 1) };
}

const byTopology = (a: Agent, b: Agent) =>
  (a.taskId ?? "").localeCompare(b.taskId ?? "") || ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.id.localeCompare(b.id);

function ring(center: Axial, hub: HiveCell, around: HiveCell[]): HiveCell[] {
  const spots = hexSpiral(around.length + 1);
  return [{ ...hub, q: center.q, r: center.r }, ...around.map((cell, index) => ({ ...cell, q: center.q + spots[index + 1].q, r: center.r + spots[index + 1].r }))];
}

const agentCell = (agent: Agent, lead = false): HiveCell => ({ key: agent.id, kind: "agent", agent, lead, q: 0, r: 0 });
const unitWorkers = (unit: Unit) => [...unit.agents, ...unit.side].sort(byTopology).map(agent => agentCell(agent));

export function hiveClusters(live: Swarm[], sprites: Agent[]): HiveCluster[] {
  const clusters: HiveCluster[] = [];
  let soloSeen = false;
  for (const swarm of live) {
    const base = { id: swarm.id, title: swarm.title, kind: swarm.kind, costUsd: swarm.costUsd, unmeasured: swarm.unmeasured };
    if (swarm.kind === "team") {
      const unit = swarm.units[0];
      const cells = unit ? ring({ q: 0, r: 0 }, { key: unit.id, kind: "unit", unit, q: 0, r: 0 }, unitWorkers(unit)) : [];
      clusters.push({ ...base, cells, agents: allAgents(swarm) });
    } else if (swarm.kind === "mission") {
      const radius = Math.max(ringsFor(swarm.ghosts.length), ...swarm.units.map(unit => ringsFor(unit.agents.length + unit.side.length)));
      const hub: HiveCell = swarm.coordinator ? agentCell(swarm.coordinator, true) : { key: `${swarm.id}:hub`, kind: "hub", label: "mission", sub: "no coordinator", q: 0, r: 0 };
      const ghosts = swarm.ghosts.map((ghost): HiveCell => ({ key: `ghost:${ghost.id}`, kind: "ghost", ghost, q: 0, r: 0 }));
      const cells = ring({ q: 0, r: 0 }, hub, ghosts);
      swarm.units.forEach((unit, index) => {
        cells.push(...ring(macroCenter(index + 1, radius), { key: unit.id, kind: "unit", unit, q: 0, r: 0 }, unitWorkers(unit)));
      });
      clusters.push({ ...base, cells, agents: allAgents(swarm) });
    } else {
      soloSeen = true;
      const loose = [...swarm.loose, ...sprites].sort(byTopology);
      const hub: HiveCell = { key: "solo:hub", kind: "hub", label: "solo", sub: `${loose.length} threads`, q: 0, r: 0 };
      clusters.push({ ...base, title: "Solo", cells: ring({ q: 0, r: 0 }, hub, loose.map(agent => agentCell(agent))), agents: loose });
    }
  }
  if (!soloSeen && sprites.length > 0) {
    const loose = [...sprites].sort(byTopology);
    const hub: HiveCell = { key: "solo:hub", kind: "hub", label: "solo", sub: `${loose.length} threads`, q: 0, r: 0 };
    clusters.push({ id: "solo", title: "Solo", kind: "solo", cells: ring({ q: 0, r: 0 }, hub, loose.map(agent => agentCell(agent))), agents: loose, unmeasured: 0 });
  }
  return clusters;
}

const pixel = ({ q, r }: Axial) => ({ x: SIZE * SQRT3 * (q + r / 2), y: SIZE * 1.5 * r });

function hexPoints(radius: number): string {
  const cx = CELL_W / 2;
  const cy = CELL_H / 2;
  return Array.from({ length: 6 }, (_, index) => {
    const angle = (Math.PI / 180) * (60 * index - 90);
    return `${(cx + radius * Math.cos(angle)).toFixed(2)},${(cy + radius * Math.sin(angle)).toFixed(2)}`;
  }).join(" ");
}

const OUTER = hexPoints(SIZE * 0.92);
const INNER = hexPoints(SIZE * 0.76);
const FOCUS = hexPoints(SIZE * 0.99);

function useChangeTick(value: string): number {
  const memory = useRef({ value, tick: 0 });
  if (memory.current.value !== value) memory.current = { value, tick: memory.current.tick + 1 };
  return memory.current.tick;
}

function authorityWidth(agent: Agent, lead: boolean): number {
  if (lead || agent.role === "MC") return 3;
  if (agent.tier === "strong") return 2.25;
  if (agent.tier === "light") return 1.25;
  return 1.6;
}

function shortHabitat(habitat: Habitat | undefined): string {
  if (!habitat || habitat.kind === "infinitebox") return "";
  if (habitat.kind === "laptop") return habitat.online ? "laptop" : "laptop off";
  return habitat.state === "asleep" ? "sprite zzz" : habitat.state === "forking" ? "sprite fork" : `sprite ${habitat.state}`;
}

function HexShape({ stateClass, width, dash, receipt, claim }: { stateClass: string; width: number; dash?: string; receipt: boolean; claim: boolean }) {
  return <svg className={`sw-hex-shape ${stateClass}`} width={CELL_W} height={CELL_H} viewBox={`0 0 ${CELL_W} ${CELL_H}`} aria-hidden="true" focusable="false">
    <polygon className="sw-hex-focus" points={FOCUS} />
    <polygon className={`sw-hex-hit sw-hex-outer${receipt ? " sw-hex-receipt" : ""}`} points={OUTER}
      strokeWidth={receipt ? 3.5 : width} strokeDasharray={receipt ? undefined : dash} />
    {claim && <polygon className="sw-hex-claim" points={INNER} />}
  </svg>;
}

type CellProps = { selection: Selection; onSelect(selection: Selection): void; openSession(id: string): void; openTeam(id: string): void };

function AgentHex({ agent, lead, selection, onSelect, openSession }: CellProps & { agent: Agent; lead: boolean }) {
  const health = agentHealth(agent);
  const tick = useChangeTick(`${agent.state}|${agent.honesty ?? ""}|${health.join(",")}`);
  const selected = selection?.kind === "agent" && selection.id === agent.id;
  const open = () => { if (agent.sessionId) openSession(agent.sessionId); };
  const habitat = shortHabitat(agent.habitat);
  const label = [agentName(agent), `${FAMILY_LABEL[agent.family ?? "other"]} ${shortModel(agent.model, agent.provider)}`,
    agent.habitat ? habitatWords(agent.habitat) : ""].filter(Boolean).join(", ");
  const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Enter" && agent.sessionId) { event.preventDefault(); open(); } };
  return <button type="button" className={`sw-hex sw-hex-agent${selected ? " sw-hex-selected" : ""}${agent.earlier ? " sw-hex-earlier" : ""}`}
    data-agent={agent.id} aria-label={label} aria-pressed={selected} title={agentTitle(agent)}
    onClick={() => onSelect({ kind: "agent", id: agent.id })} onDoubleClick={open} onKeyDown={onKeyDown}>
    <HexShape stateClass={`sw-mark-${agent.state}`} width={authorityWidth(agent, lead)} dash={health[0] ? DASH[health[0]] : undefined}
      receipt={agent.honesty === "host-receipt"} claim={agent.honesty === "agent-claim"} />
    <span key={tick} className={`sw-hex-body${tick ? " sw-hex-changed" : ""}`}>
      <AgentMascot role={agent.role} family={agent.family} size={lead ? 26 : 22} />
      <span className="sw-hex-line"><span className="sw-hex-role">{agent.role}</span><StateMark state={agent.state} size={11} title={stateWords(agent.state)} /></span>
      <span className="sw-hex-line sw-dim">{habitat || shortModel(agent.model, agent.provider)}</span>
      {agent.honesty ? <HonestyTag honesty={agent.honesty} />
        : health.length > 0 ? <span className="sw-hex-health">{health.join(" ")}</span> : null}
    </span>
  </button>;
}

function UnitHex({ unit, selection, onSelect, openTeam }: CellProps & { unit: Unit }) {
  const receipt = unit.receipt === true;
  const tick = useChangeTick(`${unit.status}|${receipt}`);
  const selected = selection?.kind === "unit" && selection.id === unit.id;
  const checks = `${unit.checks.passed}/${unit.checks.failed}/${unit.checks.running}`;
  const label = [`Team ${unit.title}`, unit.status, `checks passed ${unit.checks.passed}, failed ${unit.checks.failed}, running ${unit.checks.running}`,
    receipt ? HONESTY_LABEL["host-receipt"] : ""].filter(Boolean).join(", ");
  return <button type="button" className={`sw-hex sw-hex-unit${selected ? " sw-hex-selected" : ""}`} data-unit={unit.id}
    aria-label={label} aria-pressed={selected} title={unit.title}
    onClick={() => onSelect({ kind: "unit", id: unit.id })} onDoubleClick={() => openTeam(unit.id)}
    onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); openTeam(unit.id); } }}>
    <HexShape stateClass="sw-hex-team" width={3} receipt={receipt} claim={false} />
    <span key={tick} className={`sw-hex-body${tick ? " sw-hex-changed" : ""}`}>
      <span className="sw-hex-title">{unit.title}</span>
      <span className="sw-hex-line sw-dim">{unit.status}</span>
      <span className="sw-hex-line sw-dim" title="passed / failed / running">{checks}</span>
      {receipt && <HonestyTag honesty="host-receipt" />}
    </span>
  </button>;
}

function StaticHex({ title, sub, ghost }: { title: string; sub: string; ghost: boolean }) {
  return <div className={`sw-hex sw-hex-static${ghost ? " sw-hex-ghost" : ""}`} role="img" aria-label={`${title}, ${sub}`}>
    <HexShape stateClass="sw-hex-team" width={1.25} dash={ghost ? "4 4" : undefined} receipt={false} claim={false} />
    <span className="sw-hex-body"><span className="sw-hex-title">{title}</span><span className="sw-hex-line sw-dim">{sub}</span></span>
  </div>;
}

function habitats(agents: Agent[]): Habitat[] {
  const seen = new Map<string, Habitat>();
  for (const agent of agents) {
    if (!agent.habitat) continue;
    const key = agent.habitat.kind === "sprite" ? `sprite:${agent.id}` : habitatWords(agent.habitat);
    if (agent.habitat.kind === "sprite" && agent.habitat.state === "asleep") continue;
    if (!seen.has(key)) seen.set(key, agent.habitat);
  }
  return [...seen.values()].slice(0, 6);
}

function HiveSection({ cluster, ...props }: CellProps & { cluster: HiveCluster }) {
  const points = cluster.cells.map(cell => ({ cell, ...pixel(cell) }));
  const minX = Math.min(...points.map(point => point.x)) - CELL_W / 2;
  const maxX = Math.max(...points.map(point => point.x)) + CELL_W / 2;
  const minY = Math.min(...points.map(point => point.y)) - CELL_H / 2;
  const maxY = Math.max(...points.map(point => point.y)) + CELL_H / 2;
  const spend = cost(cluster.costUsd, cluster.unmeasured);
  const resting = cluster.agents.filter(agent => agent.habitat?.kind === "sprite" && agent.habitat.state === "asleep").length;
  return <section className="sw-hive-swarm" aria-label={cluster.title}>
    <header className="sw-swarm-head">
      <span className="sw-title">{cluster.title}</span>
      <span className="sw-dim sw-swarm-kind">{cluster.kind}</span>
      <span className="sw-hive-habitats">
        {habitats(cluster.agents).map((habitat, index) => <HabitatCapsule key={index} habitat={habitat} />)}
        {resting > 0 && <HabitatCapsule habitat={{ kind: "sprite", state: "asleep" }} link={false} />}
      </span>
      <span className="sw-spacer" />
      <span className="sw-count sw-dim">{cluster.agents.length} {cluster.agents.length === 1 ? "agent" : "agents"}</span>
      <span className="sw-cost sw-num" title={spend.title}>{spend.text}</span>
    </header>
    <div className="sw-hive-stage" style={{ width: maxX - minX + 2 * PAD, height: maxY - minY + 2 * PAD }}>
      {points.map(({ cell, x, y }) => <div key={cell.key} className="sw-hex-cell"
        style={{ left: x - minX - CELL_W / 2 + PAD, top: y - minY - CELL_H / 2 + PAD, width: CELL_W, height: CELL_H }}>
        {cell.kind === "agent" ? <AgentHex agent={cell.agent} lead={cell.lead} {...props} />
          : cell.kind === "unit" ? <UnitHex unit={cell.unit} {...props} />
            : cell.kind === "ghost" ? <StaticHex title={cell.ghost.title} sub={cell.ghost.status} ghost />
              : <StaticHex title={cell.label} sub={cell.sub} ghost={false} />}
      </div>)}
    </div>
  </section>;
}

export function Hive(props: ViewProps & { sprites: Agent[] }) {
  const { model, sprites, selection, onSelect, openSession, openTeam } = props;
  const clusters = hiveClusters(model.live, sprites);
  return <div className="sw-hive">
    <p className="sw-hive-key sw-dim">
      <span><span className="sw-key-swatch sw-key-claim" aria-hidden="true" />{HONESTY_LABEL["agent-claim"]} reported by the agent, not yet reviewed and checked</span>
      <span><span className="sw-key-swatch sw-key-receipt" aria-hidden="true" />{HONESTY_LABEL["host-receipt"]} independent review and passing checks recorded by the host</span>
    </p>
    {clusters.map(cluster => <HiveSection key={cluster.id} cluster={cluster} selection={selection} onSelect={onSelect} openSession={openSession} openTeam={openTeam} />)}
    {clusters.length === 0 && <div className="sw-none-live sw-dim">no live agents</div>}
  </div>;
}
