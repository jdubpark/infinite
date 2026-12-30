import { STAGES, type Stage } from "@infinite/attention/swarm";
import {
  Attr,
  CellGrid,
  drawText,
  fillRect,
  graphemeWidth,
  mergeStyle,
  segmentGraphemes,
  stringWidth,
  truncateWidth,
  type Rect,
  type Style,
  wrapWidth,
} from "../render/cell.js";
import type { XtermPane } from "../render/xterm-pane.js";
import type { UncertainReceipt } from "../runtime/decision-frames.js";
import type { ComposerState } from "../state/composer.js";
import type { QueueDecision, WorkbenchState } from "../state/types.js";
import type { Theme } from "../theme/tokens.js";

export type ThemeTokens = Theme;

const STAGE_LETTER: Readonly<Record<Stage, string>> = { plan: "P", scout: "S", build: "B", integrate: "I", check: "C", review: "R", ship: "D" };

export interface HostStatusSummary {
  readonly hostName?: string;
  readonly executionLocation?: "cloud" | "laptop";
  readonly fuseLabel?: string;
  readonly haltLabel?: string;
  readonly permsLabel?: string;
}

export interface BoardItemMeta {
  readonly revision?: number;
  readonly activeStage?: Stage;
  readonly reachedStage?: Stage;
  readonly waitReasons?: readonly string[];
  readonly waitingCount?: number;
  readonly provider?: string;
  readonly executionLocation?: "cloud" | "laptop";
  readonly openDecisionCount?: number;
}

export interface ViewRenderContext {
  state: WorkbenchState;
  theme: ThemeTokens;
  composer: ComposerState;
  nowMs: number;
  xtermPanes?: ReadonlyMap<string, XtermPane>;
  host?: HostStatusSummary;
  boardMeta?: ReadonlyMap<string, BoardItemMeta>;
  boardPreviewOpen?: boolean;
  mentionFiles?: readonly string[];
  receiptText?: string | null;
}

export interface DecisionCard {
  decision: QueueDecision;
  content: string;
  receipt?: UncertainReceipt;
}

export const TERMINAL_TOO_SMALL = "The terminal is too small to show this request.";

export function requestDetailRows(detail: string, width: number, room: number): { rows: string[]; notice?: string } | undefined {
  if (room < 1) return;
  const lines = wrapWidth(sanitizeMultilineText(detail), width);
  if (lines.length <= room) return { rows: lines };
  const rows = lines.slice(0, room - 1);
  return { rows, notice: `▲ ${lines.length - rows.length} more lines · [t] Read all in the terminal` };
}

export function drawnCard(decision: QueueDecision, question: string[], optionRows: string[]): DecisionCard | undefined {
  if (!question.length) return;
  const visible = (text: string) => segmentGraphemes(text).filter(g => graphemeWidth(g) > 0).join("");
  return { decision, content: JSON.stringify([question.map(visible), optionRows.map(visible)]) };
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

export function inferStageFromStatus(status: string): Stage | undefined {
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

export function formatSevenStageTrack(activeStage: Stage | undefined): string {
  return STAGES.map(stage => stage === activeStage ? "●" : STAGE_LETTER[stage]).join("·");
}

export function resolveActiveProjectName(state: WorkbenchState): string {
  if (!state.activeProjectId) return "all projects";
  const match = state.projects.find(project => project.id === state.activeProjectId);
  return sanitizeInlineText(match?.name ?? state.activeProjectId);
}

export function computeComposerScreenColumn(composer: ComposerState): number {
  const line = composer.displayLines[composer.cursor.line] ?? "";
  if (composer.cursor.displayColumn <= 0) return 0;
  return stringWidth(segmentGraphemes(line).slice(0, composer.cursor.displayColumn).join(""));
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
