import type { ReactNode } from "react";
import {
  FAMILY_LABEL, HONESTY_LABEL, ROLE_NAME, STATE_LABEL,
  type AgentState, type Habitat, type Honesty, type ModelFamily, type RoleCode,
} from "./types";

export function StateMark({ state, size = 14, pulse = false, title }: { state: AgentState; size?: number; pulse?: boolean; title?: string }) {
  const label = title ?? STATE_LABEL[state];
  return <svg className={`sw-mark sw-mark-${state}${pulse && state === "working" ? " sw-pulse" : ""}`} width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={label}>
    <title>{label}</title>
    {state === "working" && <><circle className="sw-mark-ring" cx="8" cy="8" r="7" /><circle cx="8" cy="8" r="4.5" fill="currentColor" /></>}
    {state === "waiting" && <><circle cx="8" cy="8" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 3.25a4.75 4.75 0 0 0 0 9.5z" fill="currentColor" /></>}
    {state === "needs-you" && <><circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="8" cy="8" r="4.25" fill="currentColor" /><path className="sw-mark-cut" d="M8 5.4v3M8 10.3v.3" strokeWidth="1.4" strokeLinecap="round" /></>}
    {state === "in-review" && <><circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.5" /><circle cx="8" cy="8" r="3" fill="currentColor" /></>}
    {state === "queued" && <circle cx="8" cy="8" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.2 2.2" />}
    {state === "reported" && <circle cx="8" cy="8" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" />}
    {state === "stopped" && <rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor" />}
    {state === "fault" && <path d="M8 2.5 13.5 8 8 13.5 2.5 8z" fill="currentColor" />}
  </svg>;
}

export function RoleChip({ role }: { role: RoleCode }) {
  return <abbr className="sw-role" title={ROLE_NAME[role]}>{role}</abbr>;
}

export function agentName(agent: { role: RoleCode; state: AgentState; tool?: string; earlier?: boolean; limited?: boolean; stalled?: boolean; spinnerOnly?: boolean; honesty?: Honesty }) {
  return [ROLE_NAME[agent.role], STATE_LABEL[agent.state], agent.tool ? `tool ${agent.tool}` : "", agent.earlier ? "earlier revision" : "",
    agent.limited ? "provider limit" : "", agent.stalled ? "stalled" : "", agent.spinnerOnly ? "spinner-only" : "",
    agent.honesty ? HONESTY_LABEL[agent.honesty] : ""].filter(Boolean).join(", ");
}

function headShape(family: ModelFamily): ReactNode {
  switch (family) {
    case "claude": return <><circle cx="16" cy="14.5" r="7.5" /><path d="M16 1.5l1.1 2.4 2.4 1.1-2.4 1.1L16 8.5l-1.1-2.4-2.4-1.1 2.4-1.1z" /></>;
    case "codex": return <><rect x="8.5" y="7" width="15" height="15" rx="2.5" /><rect x="15" y="3" width="2" height="4" /></>;
    case "gemini": return <><circle cx="12.5" cy="14.5" r="6.5" /><circle cx="19.5" cy="14.5" r="6.5" /></>;
    case "opencode": return <path d="M16 6l7 4v9l-7 4-7-4v-9z" />;
    case "grok": return <path d="M16 5.5l8.5 9-8.5 9-8.5-9z" />;
    case "other": return <rect x="8.5" y="7.5" width="15" height="14" rx="5" />;
  }
}

function roleBadge(role: RoleCode): ReactNode {
  switch (role) {
    case "PM": return <path d="M12.5 24.5h7v6h-7z" />;
    case "IC": return <path d="M16 24l3.5 3.5-3.5 3.5-3.5-3.5z" />;
    case "SC": return <circle cx="16" cy="27.5" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.6" />;
    case "IM": return <path d="M11.5 25h9v2h-9zM11.5 28.5h9v2h-9z" />;
    case "IN": return <path d="M11.5 24.5h5.5V30h-5.5zM15 26h5.5v5.5H15z" fill="none" stroke="currentColor" strokeWidth="1.3" />;
    case "RV": return <path d="M12 27.5l2.8 2.8 5.7-5.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />;
    case "EV": return <path d="M16 24l4.5 7h-9z" />;
    case "DL": return <path d="M11.5 26.5h5V24l4.5 3.5-4.5 3.5v-2.5h-5z" />;
    case "PR": return <path d="M16 24l4.2 1.4v2.4c0 1.8-1.8 3.1-4.2 4-2.4-.9-4.2-2.2-4.2-4v-2.4z" />;
    case "MC": return <path d="M11.5 31v-6l2.5 2.4 2-3.4 2 3.4 2.5-2.4v6z" />;
    case "SO": return <circle cx="16" cy="27.5" r="2.4" />;
  }
}

export function AgentMascot({ role, family = "other", size = 24, title }: { role: RoleCode; family?: ModelFamily; size?: number; title?: string }) {
  const a11y = title ? { role: "img" as const, "aria-label": title } : { "aria-hidden": true as const };
  return <svg className={`sw-mascot sw-fam-${family}`} width={size} height={size} viewBox="0 0 32 32" focusable="false" {...a11y}>
    {title && <title>{title}</title>}
    <g className="sw-mascot-head">{headShape(family)}</g>
    <circle className="sw-mascot-eye" cx="13" cy="14.5" r="1.4" />
    <circle className="sw-mascot-eye" cx="19" cy="14.5" r="1.4" />
    <g className="sw-mascot-role">{roleBadge(role)}</g>
  </svg>;
}

export function mascotTitle(role: RoleCode, family: ModelFamily = "other"): string {
  return `${ROLE_NAME[role]}, ${FAMILY_LABEL[family]}`;
}

export function HonestyTag({ honesty }: { honesty: Honesty }) {
  return <span className={`sw-honesty sw-honesty-${honesty}`}>{HONESTY_LABEL[honesty]}</span>;
}

export function habitatWords(habitat: Habitat): string {
  switch (habitat.kind) {
    case "infinitebox": return "InfiniteBox";
    case "sprite": return habitat.state === "asleep" ? "Sprite 2 · zzz · $0/hr" : `Sprite 2 · ${habitat.state}`;
    case "laptop": return ["Laptop", habitat.online ? "" : "offline", habitat.alwaysOn ? "" : "sleeps"].filter(Boolean).join(" · ");
  }
}

export function HabitatCapsule({ habitat, link = true }: { habitat: Habitat; link?: boolean }) {
  const dashed = habitat.kind === "laptop" && (!habitat.alwaysOn || !habitat.online);
  const classes = ["sw-habitat", `sw-habitat-${habitat.kind}`, dashed ? "sw-habitat-dashed" : "", habitat.kind === "sprite" ? `sw-habitat-${habitat.state}` : ""];
  return <span className={classes.filter(Boolean).join(" ")} title={habitat.kind === "sprite" && habitat.spriteName ? habitat.spriteName : undefined}>
    <svg className="sw-habitat-glyph" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
      {habitat.kind === "infinitebox" && <rect x="1" y="1" width="8" height="8" rx="1.5" />}
      {habitat.kind === "sprite" && <path d="M5 .8l4 2.3v4.6L5 10 1 7.7V3.1z" />}
      {habitat.kind === "laptop" && <path d="M2 2h6v4.5H2zM.5 7.5h9V9h-9z" />}
    </svg>
    <span>{habitatWords(habitat)}</span>
    {link && habitat.kind === "sprite" && habitat.previewUrl && <a className="sw-habitat-link" href={habitat.previewUrl} target="_blank" rel="noopener noreferrer">:8080</a>}
  </span>;
}
