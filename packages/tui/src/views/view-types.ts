import {
  Attr,
  CellGrid,
  drawText,
  fillRect,
  mergeStyle,
  segmentGraphemes,
  stringWidth,
  truncateWidth,
  type Rect,
  type Style,
} from "../render/cell.js";
import type { XtermPane } from "../render/xterm-pane.js";
import type { ComposerState } from "../state/composer.js";
import type { WorkbenchState } from "../state/types.js";
import {
  formatAgentState,
  type AgentState,
  type Theme,
} from "../theme/tokens.js";

export type ThemeTokens = Theme;

export type SwarmStageId = "plan" | "scout" | "build" | "integrate" | "check" | "review" | "ship";

export const SWARM_STAGE_ORDER: readonly SwarmStageId[] = [
  "plan",
  "scout",
  "build",
  "integrate",
  "check",
  "review",
  "ship",
];

export const SWARM_STAGE_LABELS: Readonly<Record<SwarmStageId, { readonly full: string; readonly compact: string }>> = {
  plan: { full: "PLAN", compact: "P" },
  scout: { full: "SCOUT", compact: "S" },
  build: { full: "BUILD", compact: "B" },
  integrate: { full: "INTEG", compact: "I" },
  check: { full: "CHECK", compact: "C" },
  review: { full: "REV", compact: "R" },
  ship: { full: "SHIP", compact: "D" },
};

export interface HostStatusSummary {
  readonly hostName?: string;
  readonly executionLocation?: "cloud" | "laptop";
  readonly fuseLabel?: string;
  readonly haltLabel?: string;
  readonly permsLabel?: string;
}

export interface BoardItemMeta {
  readonly revision?: number;
  readonly activeStage?: SwarmStageId;
  readonly reachedStage?: SwarmStageId;
  readonly waitReasons?: readonly string[];
  readonly waitingCount?: number;
  readonly provider?: string;
  readonly executionLocation?: "cloud" | "laptop";
  readonly openDecisionCount?: number;
}

export interface SwarmWaitReasonView {
  readonly kind: string;
  readonly summary: string;
  readonly memberId?: string;
  readonly taskId?: string;
  readonly since?: string;
}

export interface SwarmAgentView {
  readonly id: string;
  readonly sessionId?: string;
  readonly unitKey?: string;
  readonly role: string;
  readonly stage?: SwarmStageId;
  readonly state: AgentState;
  readonly title: string;
  readonly provider: string;
  readonly model?: string;
  readonly tool?: string;
  readonly stalled?: boolean;
  readonly spinnerOnly?: boolean;
  readonly limited?: boolean;
  readonly earlier?: boolean;
  readonly observable?: boolean;
  readonly costUsd?: number;
  readonly unmeasured?: boolean;
  readonly sparklineBuckets?: readonly number[];
  readonly lastActivityAt?: string;
}

export interface SwarmUnitView {
  readonly key: string;
  readonly kind: "team" | "mission" | "solo";
  readonly id: string;
  readonly title: string;
  readonly projectName?: string;
  readonly status: string;
  readonly revision?: number;
  readonly activeStage?: SwarmStageId;
  readonly reachedStage?: SwarmStageId;
  readonly agents: readonly SwarmAgentView[];
  readonly waitReasons: readonly SwarmWaitReasonView[];
  readonly waitingCount?: number;
  readonly costUsd?: number;
  readonly unmeasured?: number;
  readonly live: boolean;
  readonly updatedAt?: string;
}

export type SwarmAreaLinkKind = "planned" | "read" | "edit" | "integrated";

export interface SwarmCodeAreaLink {
  readonly agentId: string;
  readonly agentRole: string;
  readonly unitTitle: string;
  readonly kind: SwarmAreaLinkKind;
  readonly observable: boolean;
}

export interface SwarmCodeAreaView {
  readonly id: string;
  readonly projectName?: string;
  readonly files?: number;
  readonly symbols?: number;
  readonly links: readonly SwarmCodeAreaLink[];
}

export interface SwarmRenderData {
  readonly units: readonly SwarmUnitView[];
  readonly areas?: readonly SwarmCodeAreaView[];
  readonly codeGraphOff?: boolean;
  readonly contextStale?: boolean;
}

export interface ViewRenderContext {
  state: WorkbenchState;
  theme: ThemeTokens;
  composer: ComposerState;
  composerDisplayColumn: number;
  nowMs: number;
  xtermPanes?: ReadonlyMap<string, XtermPane>;
  host?: HostStatusSummary;
  boardMeta?: ReadonlyMap<string, BoardItemMeta>;
  boardPreviewOpen?: boolean;
  swarmData?: SwarmRenderData;
  mentionFiles?: readonly string[];
  receiptText?: string | null;
}

const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const ALL_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

export function sanitizeMultilineText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n").replace(CONTROL_CHARS_RE, "");
}

export function sanitizeInlineText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(ALL_CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatCompactAge(
  isoOrMs: string | number | null | undefined,
  nowMs: number,
): string {
  if (isoOrMs === null || isoOrMs === undefined) return "";
  const timestamp = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(timestamp)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatClockHHMM(msOrIso: number | string | null | undefined): string {
  if (msOrIso === null || msOrIso === undefined) return "--:--";
  const timestamp = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(timestamp)) return "--:--";
  const date = new Date(timestamp);
  return `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;
}

export function formatClockHHMMSS(msOrIso: number | string | null | undefined): string {
  if (msOrIso === null || msOrIso === undefined) return "--:--:--";
  const timestamp = typeof msOrIso === "number" ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(timestamp)) return "--:--:--";
  const date = new Date(timestamp);
  return `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}:${padTwo(date.getSeconds())}`;
}

export function formatUsdFigure(value: number): string {
  if (value >= 100) return `$${Math.round(value)}`;
  if (value >= 10) return `$${value.toFixed(1)}`;
  return `$${value.toFixed(2)}`;
}

export function formatMeasuredCost(costUsd: number | undefined, unmeasured = 0): string {
  if (costUsd === undefined || !Number.isFinite(costUsd)) {
    return "—";
  }
  if (unmeasured > 0) {
    return costUsd > 0 ? `${formatUsdFigure(costUsd)}+` : "—";
  }
  return formatUsdFigure(costUsd);
}

export function isVisuallyStale(state: WorkbenchState): boolean {
  return state.freshness.phase === "stale" || state.freshness.visuallyStale;
}

export function dimStyleIfStale(style: Style, theme: ThemeTokens, stale: boolean): Style {
  if (!stale) return style;
  return mergeStyle(style, {
    fg: theme.colors.mutedInk,
    attrs: (style.attrs & ~Attr.Bold) | Attr.Dim,
  });
}

export function formatStatusPill(
  state: AgentState,
  theme: ThemeTokens,
  stale = false,
): { readonly text: string; readonly style: Style; readonly glyph: string; readonly label: string } {
  const formatted = formatAgentState(state, theme);
  return {
    text: formatted.text,
    style: dimStyleIfStale(formatted.style, theme, stale),
    glyph: formatted.mark.glyph,
    label: formatted.mark.label,
  };
}

export function inferStageFromStatus(status: string): SwarmStageId | undefined {
  const normalized = status.toLowerCase();
  if (normalized === "planning" || normalized === "plan") return "plan";
  if (normalized === "discovering" || normalized === "scout") return "scout";
  if (normalized === "implementing" || normalized === "running" || normalized === "working" || normalized === "build") {
    return "build";
  }
  if (normalized === "integrating" || normalized === "integrate") return "integrate";
  if (normalized === "verifying" || normalized === "checking" || normalized === "check") return "check";
  if (normalized === "reviewing" || normalized === "ready-for-review" || normalized === "review") return "review";
  if (normalized === "delivering" || normalized === "merged" || normalized === "ship") return "ship";
  return undefined;
}

export function inferAgentStateFromStatus(status: string, column?: string): AgentState {
  if (column === "needs-input") return "needs-you";
  if (column === "review") return "in-review";
  if (column === "ended") return "stopped";
  const normalized = status.toLowerCase();
  if (normalized === "needs-input" || normalized === "needs-you" || normalized === "awaiting-input") return "needs-you";
  if (normalized === "in-review" || normalized === "ready-for-review" || normalized === "reviewing") return "in-review";
  if (normalized === "queued" || normalized === "pending") return "queued";
  if (normalized === "waiting" || normalized === "paused" || normalized === "idle") return "waiting";
  if (normalized === "reported") return "reported";
  if (normalized === "fault" || normalized === "failed" || normalized === "error" || normalized === "blocked") {
    return "fault";
  }
  if (normalized === "stopped" || normalized === "cancelled" || normalized === "merged" || normalized === "done" || normalized === "no-change") {
    return "stopped";
  }
  return "working";
}

export function formatSevenStageTrack(activeStage: SwarmStageId | undefined): string {
  return SWARM_STAGE_ORDER.map(stage => {
    if (stage === activeStage) return "●";
    return SWARM_STAGE_LABELS[stage].compact;
  }).join("·");
}

export function resolveActiveProjectName(state: WorkbenchState): string {
  if (!state.activeProjectId) return "all projects";
  const match = state.projects.find(project => project.id === state.activeProjectId);
  return sanitizeInlineText(match?.name ?? state.activeProjectId);
}

export function computeComposerScreenColumn(
  composer: ComposerState,
  fallbackDisplayColumn = 0,
): number {
  const line = composer.displayLines[composer.cursor.line] ?? "";
  if (line.length === 0) return 0;
  if (composer.cursor.displayColumn > 0) {
    const graphemes = segmentGraphemes(line);
    const prefix = graphemes.slice(0, composer.cursor.displayColumn).join("");
    return stringWidth(prefix);
  }
  if (fallbackDisplayColumn > 0) {
    return Math.min(stringWidth(line), Math.max(0, Math.trunc(fallbackDisplayColumn)));
  }
  return 0;
}

export function drawPaddedLine(
  grid: CellGrid,
  x: number,
  y: number,
  width: number,
  text: string,
  style: Style,
): void {
  if (width <= 0 || y < 0 || y >= grid.height) return;
  fillRect(grid, { x, y, width, height: 1 }, style);
  const clean = sanitizeInlineText(text);
  if (clean.length === 0) return;
  drawText(grid, x, y, truncateWidth(clean, width), style, width);
}

export function drawSplitRow(
  grid: CellGrid,
  rect: Rect,
  y: number,
  leftText: string,
  leftStyle: Style,
  rightText: string,
  rightStyle: Style,
  bgStyle: Style,
  minGap = 1,
): void {
  if (rect.width <= 0 || y < 0 || y >= grid.height) return;
  fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, bgStyle);
  const cleanRight = sanitizeInlineText(rightText);
  const cleanLeft = sanitizeInlineText(leftText);
  const rightBudget = Math.min(rect.width, stringWidth(cleanRight));
  const clippedRight = rightBudget > 0 ? truncateWidth(cleanRight, rightBudget) : "";
  const actualRightWidth = stringWidth(clippedRight);
  const leftBudget = Math.max(0, rect.width - actualRightWidth - (actualRightWidth > 0 ? minGap : 0));

  if (leftBudget > 0 && cleanLeft.length > 0) {
    drawText(grid, rect.x, y, truncateWidth(cleanLeft, leftBudget), leftStyle, leftBudget);
  }
  if (actualRightWidth > 0) {
    const rx = rect.x + rect.width - actualRightWidth;
    drawText(grid, rx, y, clippedRight, rightStyle, actualRightWidth);
  }
}

export function clampScrollOffset(selectedIndex: number, totalItems: number, viewportRows: number): number {
  if (viewportRows <= 0 || totalItems <= viewportRows) return 0;
  const clampedSelected = Math.max(0, Math.min(totalItems - 1, selectedIndex));
  const half = Math.floor(viewportRows / 2);
  const desired = clampedSelected - half;
  return Math.max(0, Math.min(totalItems - viewportRows, desired));
}
