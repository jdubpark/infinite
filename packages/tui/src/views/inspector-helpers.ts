import {
  Attr,
  CellGrid,
  createStyle,
  drawRule,
  drawText,
  fillRect,
  mergeStyle,
  stringWidth,
  truncateWidth,
  wrapWidth,
  type Color,
  type Rect,
  type Style,
} from "../render/cell.js";
import { drawStyledLines, type StyledLine, type StyledLineKind, type StyledSpan } from "../render/markdown.js";
import type { XtermPane } from "../render/xterm-pane.js";
import type { ComposerState } from "../state/composer.js";
import type { EntryHead, SessionSummary, WorkbenchState } from "../state/types.js";
import { formatAgentState, type AgentState, type Theme } from "../theme/tokens.js";
import type { GoalViewData } from "./goal.js";
import type { SwarmViewData } from "./swarm-rows.js";

export type ThemeTokens = Theme;

export const BRIEF_HONESTY_FOOTER =
  "Generated reading of recorded activity and the repository. It is not completion or approval.";

export type BriefCitation = { readonly source: string; readonly line?: number; readonly url?: string };
export type BriefClaimItem = { readonly text: string; readonly citations?: readonly BriefCitation[] };
export type BriefReviewItem = { readonly priority?: string; readonly area: string; readonly why?: string; readonly question?: string; readonly url?: string };
export type BriefGuidanceItem = { readonly basis?: string; readonly text: string };

export interface RepositoryBriefData {
  readonly state?: "ready" | "pending" | "running" | "empty" | "failed" | "unavailable" | "unknown";
  readonly sessionId?: string;
  readonly sessionSummary?: boolean;
  readonly authorRole?: string;
  readonly earlierRevision?: string;
  readonly generatedAt?: string;
  readonly error?: string;
  readonly summary?: string;
  readonly architecture?: readonly BriefClaimItem[];
  readonly review?: readonly BriefReviewItem[];
  readonly changes?: readonly BriefClaimItem[];
  readonly checks?: readonly BriefClaimItem[];
  readonly guidance?: readonly BriefGuidanceItem[];
  readonly unknowns?: readonly string[];
}

export type TeamWaitReasonView = {
  readonly kind: string; readonly summary: string; readonly taskId?: string;
  readonly memberId?: string; readonly since?: string; readonly resetsAt?: string;
};

export type TeamDecisionView = {
  readonly id: string; readonly question: string; readonly options?: readonly string[];
  readonly revision?: number; readonly answer?: string;
  readonly recommendation?: { readonly answers: readonly string[]; readonly reason: string };
};

export type TeamCriterionView = { readonly id: string; readonly statement?: string; readonly provisionalState?: string };

export type TeamTaskView = {
  readonly id: string; readonly title: string; readonly status: string;
  readonly dependsOn?: readonly string[]; readonly criterionIds?: readonly string[];
  readonly memberId?: string; readonly profileId?: string; readonly commit?: string; readonly reviewRounds?: number;
};

export type TeamMemberView = {
  readonly memberId: string; readonly sessionId?: string; readonly role: string; readonly title: string;
  readonly status: string; readonly revision: number; readonly taskId?: string; readonly modelLabel?: string;
  readonly stalledAt?: string; readonly spinnerOnlySince?: string; readonly pendingLimit?: boolean;
  readonly exitConfirmedAt?: string; readonly stoppedReason?: string;
  readonly replacedByMemberId?: string; readonly replacesMemberId?: string;
  readonly usage?: { readonly tokens?: number | null; readonly usd?: number | null; readonly unpriced?: number; readonly measured?: boolean; readonly partial?: boolean };
};

export type TeamEntryDetailView = { readonly entryId: string; readonly body: unknown };
export type TeamControlEventView = { readonly at?: string; readonly text: string };

export type TeamCheckRoundView = {
  readonly revision: number; readonly round?: number; readonly status: string; readonly headCommit?: string;
  readonly exitCode?: number | null; readonly command?: string; readonly startedAt?: string;
  readonly finishedAt?: string; readonly outputTail?: string;
};

export interface TeamInspectorData {
  readonly id: string; readonly title: string; readonly objective?: string; readonly status: string;
  readonly revision: number; readonly projectId?: string; readonly branch?: string;
  readonly linearId?: string; readonly linearUrl?: string; readonly reason?: string;
  readonly waitReasons?: readonly TeamWaitReasonView[];
  readonly decisions?: readonly TeamDecisionView[];
  readonly criteria?: readonly TeamCriterionView[];
  readonly assessmentResult?: string;
  readonly tasks?: readonly TeamTaskView[];
  readonly members?: readonly TeamMemberView[];
  readonly entryDetails?: Readonly<Record<string, TeamEntryDetailView>>;
  readonly memberScreens?: Readonly<Record<string, string>>;
  readonly events?: readonly TeamControlEventView[];
  readonly brief?: RepositoryBriefData;
  readonly collapsedBriefSections?: ReadonlySet<string>;
  readonly checks?: readonly TeamCheckRoundView[];
  readonly usageTotal?: {
    readonly tokens?: number | null; readonly usd?: number | null; readonly unpriced?: number;
    readonly unmeasuredMembers?: number; readonly partialMembers?: number;
  };
  readonly scrollOffset?: number;
}

export type MissionSubtaskMetaView = {
  readonly id: string; readonly title?: string; readonly objective?: string; readonly repoProjectId?: string;
  readonly status?: string; readonly dependsOn?: readonly string[]; readonly teamId?: string;
  readonly finalEvidenceReason?: string;
};

export type MissionDecisionView = {
  readonly id: string; readonly question: string; readonly options?: readonly string[]; readonly answer?: string;
  readonly recommendation?: { readonly answers: readonly string[]; readonly reason: string };
};

export interface MissionInspectorData {
  readonly id: string; readonly title?: string; readonly groupName?: string; readonly objective?: string;
  readonly status?: string; readonly revision?: number; readonly reason?: string;
  readonly repoProjectIds?: readonly string[];
  readonly decisions?: readonly MissionDecisionView[];
  readonly subtasks?: readonly MissionSubtaskMetaView[];
  readonly scrollOffset?: number; readonly rightScrollOffset?: number;
}

export type SessionChatMessageView = {
  readonly id: string; readonly role: "user" | "assistant" | "tool"; readonly text: string;
  readonly toolName?: string; readonly toolInputSummary?: string; readonly ts?: string; readonly seq?: number;
};

export type SessionFileNodeView = { readonly path: string; readonly kind: "file" | "directory" | "symlink" | "other"; readonly size?: number };
export type SessionFilePreviewView = {
  readonly path: string; readonly size?: number; readonly modifiedAt?: string;
  readonly mimeType?: string; readonly text?: string; readonly error?: string;
};

export type SessionDeliveryReceiptView = {
  readonly state: "delivered" | "in-flight" | "uncertain" | "refused";
  readonly deliveredAt?: string | number; readonly requestId?: string; readonly detail?: string;
};

export type SessionMetaExtraView = {
  readonly cwd?: string; readonly checkpointCapturedAt?: string;
  readonly cloudReady?: boolean; readonly executionState?: string; readonly updatedAt?: string;
};

export interface SessionDetailData {
  readonly sessionId: string;
  readonly session?: SessionSummary;
  readonly meta?: SessionMetaExtraView;
  readonly messageSource?: "transcript" | "recording";
  readonly messages?: readonly SessionChatMessageView[];
  readonly olderUnread?: boolean;
  readonly newerUnread?: boolean;
  readonly terminalFallback?: string;
  readonly files?: readonly SessionFileNodeView[];
  readonly fileTotal?: number;
  readonly selectedFilePath?: string | null;
  readonly filePreview?: SessionFilePreviewView | null;
  readonly brief?: RepositoryBriefData;
  readonly collapsedBriefSections?: ReadonlySet<string>;
  readonly deliveryReceipt?: SessionDeliveryReceiptView | null;
  readonly scrollOffset?: number;
}

export type SystemResourceVolumeView = {
  readonly label: string; readonly path?: string;
  readonly totalBytes: number | null; readonly availableBytes: number | null;
  readonly totalInodes: number | null; readonly availableInodes: number | null;
  readonly fullness: number | null;
};

export type SystemResourceSessionRow = {
  readonly sessionId: string; readonly pid: number | null;
  readonly cpuPercent: number | null; readonly rssBytes: number | null;
};

export interface SystemResourcesData {
  readonly capturedAt?: string; readonly uptimeSeconds?: number; readonly cpuPercent?: number | null;
  readonly logicalCpus?: number; readonly loadAverage?: readonly number[] | null;
  readonly memoryTotalBytes?: number | null; readonly memoryAvailableBytes?: number | null;
  readonly swapTotalBytes?: number | null; readonly swapUsedBytes?: number | null;
  readonly netRxBytesPerSec?: number | null; readonly netTxBytesPerSec?: number | null;
  readonly cpuHistory?: readonly number[]; readonly memoryHistory?: readonly number[];
  readonly swapHistory?: readonly number[]; readonly netHistory?: readonly number[];
  readonly volumes?: readonly SystemResourceVolumeView[];
  readonly sessions?: readonly SystemResourceSessionRow[];
  readonly unavailable?: readonly { readonly field: string; readonly reason: string }[];
}

export type SystemUsageAccountView = {
  readonly id: string; readonly kind: "metered" | "subscription";
  readonly month?: { readonly usd: number; readonly unpriced: number };
  readonly planUsd?: number;
  readonly balance?: { readonly amount: number; readonly currency: string; readonly asOf?: string; readonly stale?: boolean } | null;
};

export type MeasuredSpend = { readonly usd?: number | null; readonly unpriced?: number; readonly unmeasured?: number; readonly partial?: number };

export interface SystemUsageData {
  readonly monthSpent?: { readonly usd: number; readonly unpriced: number };
  readonly previousSpent?: { readonly usd: number; readonly unpriced: number };
  readonly plansUsd?: number; readonly unmeasuredSessions?: number; readonly partialSessions?: number;
  readonly accounts?: readonly SystemUsageAccountView[];
  readonly daily?: readonly { readonly date: string; readonly usd: number }[];
  readonly projects?: readonly (MeasuredSpend & { readonly name: string })[];
  readonly models?: readonly { readonly name: string; readonly usd: number; readonly unpriced: number }[];
  readonly repairLoops?: {
    readonly total: number; readonly measured: number; readonly unmeasured: number;
    readonly medianTokens: number | null; readonly medianUsd: number | null; readonly ratio?: number;
  };
  readonly interruptedTasks?: {
    readonly total: number; readonly totalTasks?: number; readonly topReason?: string; readonly ratio?: number;
  };
}

export type SystemFusePeriodView = {
  readonly available: boolean; readonly spentUsd?: number; readonly spentUsdLimit?: number;
  readonly listUsd?: number; readonly listUsdLimit?: number; readonly tokens?: number;
  readonly tokensLimit?: number; readonly unmeasuredSessions?: number;
};

export type SystemFuseScopeView = {
  readonly name: string; readonly state: "closed" | "open";
  readonly hourLaunches: number; readonly hourLimit: number;
  readonly day?: SystemFusePeriodView; readonly week?: SystemFusePeriodView;
  readonly tripCause?: string; readonly ownerClose?: boolean;
};

export type SystemHaltScopeView = {
  readonly scope: string; readonly halted: boolean;
  readonly at?: string; readonly by?: string; readonly reason?: string;
};

export interface SystemFuseHaltData {
  readonly fuseReadable?: boolean;
  readonly fuseScopes?: readonly SystemFuseScopeView[];
  readonly quietFuseProjects?: number;
  readonly fuseWriteFailedAt?: string;
  readonly haltReadable?: boolean;
  readonly haltScopes?: readonly SystemHaltScopeView[];
}

export type SystemPermissionLogEntryView = {
  readonly id: string; readonly at: string; readonly workspace: string; readonly project?: string;
  readonly verdict: "allow" | "reject" | "owner"; readonly code?: string; readonly interruptClass?: string;
  readonly tool: string; readonly summary: string; readonly sessionId: string; readonly provider?: string;
  readonly raised: boolean; readonly rejectState?: string; readonly rateFlagged?: boolean;
  readonly durationMs?: number | null; readonly markedWrong?: boolean;
};

export interface SystemPermissionsData {
  readonly agent?: string; readonly policyVersion?: number; readonly ready?: boolean;
  readonly readinessReasons?: readonly string[];
  readonly delegatedWorkspaces?: readonly { readonly name: string; readonly delegated: boolean; readonly direction?: string }[];
  readonly headlessActive?: number; readonly headlessTotal?: number; readonly headlessStatus?: string;
  readonly lastHourDecisions?: number; readonly lastDayDecisions?: number; readonly rateFlagCount?: number;
  readonly log?: readonly SystemPermissionLogEntryView[];
}

export interface SystemUnderstandingData {
  readonly workspaceName?: string;
  readonly revision?: number;
  readonly observedAt?: string;
  readonly coverage?: readonly string[];
  readonly repositories?: readonly UnderstandingRepositoryView[];
  readonly components?: readonly { readonly name: string; readonly description?: string; readonly pinned?: boolean; readonly retired?: boolean }[];
  readonly behaviors?: readonly { readonly title: string; readonly status: string }[];
  readonly behaviorCoverage?: readonly string[];
}

export type UnderstandingRepositoryView = {
  readonly id: string; readonly name: string; readonly state: string; readonly omitted: boolean; readonly notes: readonly string[];
  readonly head?: string; readonly generatedAt?: string; readonly summary?: string;
  readonly stale: boolean; readonly fromSession: boolean; readonly coverage: readonly string[];
};

export interface SystemInspectorData {
  readonly resources?: SystemResourcesData;
  readonly usage?: SystemUsageData;
  readonly fuseHalt?: SystemFuseHaltData;
  readonly permissions?: SystemPermissionsData;
  readonly understanding?: SystemUnderstandingData;
  readonly scrollOffset?: number;
}

export interface InspectorDataBundle {
  readonly team?: TeamInspectorData;
  readonly mission?: MissionInspectorData;
  readonly goal?: GoalViewData;
  readonly sessionMetaById?: Readonly<Record<string, SessionMetaExtraView>>;
  readonly sessionDetail?: SessionDetailData;
  readonly system?: SystemInspectorData;
  readonly swarm?: SwarmViewData;
  readonly notice?: string;
}

export type PaneScroll = { offset: number; minOffset: number; maxOffset: number; rows: number };

export interface InspectorRenderContext {
  state: WorkbenchState;
  theme: ThemeTokens;
  composer: ComposerState;
  nowMs: number;
  xtermPanes?: ReadonlyMap<string, XtermPane>;
  inspectorData?: InspectorDataBundle;
  scroll?: PaneScroll;
}

export type SubTabItem = {
  readonly id: string; readonly key: string; readonly label: string;
  readonly shortLabel?: string; readonly badge?: string;
};

const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL_SINGLE_RE = /[\x00-\x1f\x7f-\x9f]/g;
const CONTROL_MULTI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const SPARK_BLOCKS = "▁▂▃▄▅▆▇█";

const ROLE_LABELS: Readonly<Record<string, string>> = {
  "project-manager": "Coordinator",
  "mission-coordinator": "Coordinator",
  "intent-checker": "Intent checker",
  scout: "Scout",
  implementer: "Implementer",
  integrator: "Integrator",
  reviewer: "Reviewer",
  evaluator: "Evaluator",
  judge: "Judge",
  delivery: "Delivery",
};

export function sanitizeControlChars(value: unknown): string {
  return String(value ?? "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_OSC_RE, "")
    .replace(CONTROL_SINGLE_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeMultiline(value: unknown): string {
  return String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_OSC_RE, "")
    .replace(CONTROL_MULTI_RE, "");
}

export function clipSingleLine(value: unknown, maxWidth: number): string {
  return truncateWidth(sanitizeControlChars(value), maxWidth);
}

export function formatClock(isoOrMs: string | number | null | undefined): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === "") return "--:--:--";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return clipSingleLine(isoOrMs, 8) || "--:--:--";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

export function formatCompactAge(isoOrMs: string | number | null | undefined, nowMs: number): string {
  if (isoOrMs === null || isoOrMs === undefined || isoOrMs === "") return "—";
  const ms = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return "—";
  const seconds = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(1)} ${units[idx]!}`;
}

export function formatCompactCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.round(value));
}

export function formatUsdAmount(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return "0.00";
  if (Math.abs(usd) >= 0.01) return usd.toFixed(2);
  return Math.abs(usd) < 0.0001 ? "<0.0001" : usd.toFixed(4);
}

export function formatHonestMoney(
  value: { readonly usd?: number | null; readonly unpriced?: number } | null | undefined,
): string {
  if (!value || value.usd === null || value.usd === undefined || !Number.isFinite(value.usd)) return "—";
  return `${value.unpriced && value.unpriced > 0 ? "≥ " : ""}$${formatUsdAmount(value.usd)}`;
}

export function formatMeasuredSpend({ usd, unpriced, unmeasured, partial }: MeasuredSpend, unit: "session" | "agent"): string {
  const count = (items: number, state: string) => `${items} ${unit}${items === 1 ? "" : "s"} ${state}`;
  const gaps = [...(unmeasured ? [count(unmeasured, "unmeasured")] : []), ...(partial ? [count(partial, "partly measured")] : [])];
  const nothingMeasured = gaps.length > 0 && !usd && !unpriced;
  return [formatHonestMoney({ usd: nothingMeasured ? null : usd, unpriced: unpriced || gaps.length }), ...gaps].join(" · ");
}

export function formatBalance(
  balance: { readonly amount: number; readonly currency: string; readonly asOf?: string; readonly stale?: boolean } | null | undefined,
): string {
  if (!balance || !Number.isFinite(balance.amount)) return "—";
  const stale = balance.stale ? " stale" : "";
  const asOf = balance.asOf ? ` as of ${sanitizeControlChars(balance.asOf)}` : "";
  return `${sanitizeControlChars(balance.currency)} ${balance.amount.toFixed(2)}${stale}${asOf}`;
}

export function formatPercent(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value.toFixed(1)}%`;
}

export function renderSparkline(values: readonly number[], width: number): string {
  const target = Math.max(0, Math.trunc(width));
  if (target === 0) return "";
  if (values.length === 0) return "—";
  const slice = values.length > target ? values.slice(values.length - target) : values;
  const max = Math.max(0, ...slice.filter(v => Number.isFinite(v)));
  return slice
    .map(raw => {
      const v = Number.isFinite(raw) ? Math.max(0, raw) : 0;
      const idx = max > 0 ? Math.max(0, Math.min(7, Math.floor((v / max) * 7))) : 0;
      return SPARK_BLOCKS[idx]!;
    })
    .join("");
}

export function renderProgressBar(ratio: number | null | undefined, width: number): string {
  const safeW = Math.max(2, Math.trunc(width));
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "░".repeat(safeW);
  const filled = Math.round(Math.max(0, Math.min(1, ratio)) * safeW);
  return "█".repeat(filled) + "░".repeat(Math.max(0, safeW - filled));
}

export function authorityBadge(
  authority: EntryHead["authority"],
  theme: Theme,
): { readonly text: string; readonly style: Style; readonly wordLabel: string } {
  if (authority === "receipt") {
    return {
      text: "[RECEIPT]",
      style: mergeStyle(theme.styles.working, { attrs: theme.styles.working.attrs | Attr.Bold }),
      wordLabel: "Host receipt",
    };
  }
  if (authority === "direction") {
    return { text: "[OWNER]", style: theme.styles.needsYou, wordLabel: "Owner direction" };
  }
  return { text: "[CLAIM]", style: theme.styles.muted, wordLabel: "Agent claim" };
}

export function formatRoleLabel(role: string | undefined): string {
  if (!role) return "Host";
  const clean = sanitizeControlChars(role);
  return ROLE_LABELS[clean] ?? clean;
}

export function mapStatusToAgentState(status: string): AgentState {
  const norm = sanitizeControlChars(status).toLowerCase();
  if (
    ["running", "working", "planning", "discovering", "implementing", "integrating", "verifying", "delivering", "active"].includes(norm)
  ) {
    return "working";
  }
  if (norm === "needs-input" || norm === "needs-you" || norm === "escalated") return "needs-you";
  if (norm === "ready-for-review" || norm === "reviewing" || norm === "in-review") return "in-review";
  if (norm === "waiting" || norm === "paused") return "waiting";
  if (norm === "queued" || norm === "pending") return "queued";
  if (["reported", "done", "integrated", "merged", "complete", "passed", "pass"].includes(norm)) return "reported";
  if (["blocked", "failed", "fail", "error", "fault", "unavailable", "mismatched"].includes(norm)) return "fault";
  return "stopped";
}

export function formatStatusBadge(status: string, theme: Theme): { readonly text: string; readonly style: Style } {
  const formatted = formatAgentState(mapStatusToAgentState(status), theme);
  const cleanStatus = sanitizeControlChars(status) || "stopped";
  const text = theme.colorEnabled
    ? `${formatted.glyph} ${cleanStatus}`
    : `${formatted.glyph} [${cleanStatus.toUpperCase()}]`;
  return { text, style: formatted.style };
}

export function applyStaleDim(style: Style, visuallyStale: boolean): Style {
  return visuallyStale ? mergeStyle(style, { attrs: style.attrs | Attr.Dim }) : style;
}

export function makeTextLine(
  text: string,
  style: Style,
  kind: StyledLineKind = "paragraph",
  fillBg?: Color,
): StyledLine {
  return { spans: text.length > 0 ? [{ text, style }] : [], kind, ...(fillBg ? { fillBg } : {}) };
}

export function makeSpanLine(
  spans: readonly StyledSpan[],
  kind: StyledLineKind = "paragraph",
  fillBg?: Color,
): StyledLine {
  return { spans, kind, ...(fillBg ? { fillBg } : {}) };
}

export function drawLinkText(
  grid: CellGrid,
  x: number,
  y: number,
  label: string,
  url: string | undefined,
  style: Style,
  maxWidth: number,
): number {
  const cleanLabel = clipSingleLine(label, maxWidth);
  if (!cleanLabel) return 0;
  const linkId = url ? grid.registerLink(url) : 0;
  const finalStyle = linkId > 0 ? mergeStyle(style, { linkId, attrs: style.attrs | Attr.Underline }) : style;
  return drawText(grid, x, y, cleanLabel, finalStyle, maxWidth);
}

export function drawSubTabBar(
  grid: CellGrid,
  rect: Rect,
  tabs: readonly SubTabItem[],
  activeId: string,
  theme: Theme,
  rightHint?: string,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  fillRect(grid, { x: rect.x, y: rect.y, width: rect.width, height: 1 }, theme.styles.rail);
  const compact = rect.width < 76;
  const hintText = rightHint ? sanitizeControlChars(rightHint) : "";
  const hintW = hintText ? Math.min(Math.floor(rect.width / 3), stringWidth(hintText) + 1) : 0;
  const tabLimit = rect.x + Math.max(0, rect.width - hintW);

  let cursorX = rect.x + 1;
  for (const tab of tabs) {
    if (cursorX >= tabLimit) break;
    const isActive = tab.id === activeId;
    const baseLabel = compact && tab.shortLabel ? tab.shortLabel : tab.label;
    const badgePart = tab.badge ? `(${sanitizeControlChars(tab.badge)})` : "";
    const text = `[${tab.key}]${baseLabel}${badgePart}`;
    const decorated = isActive && !theme.colorEnabled ? `*${text}*` : text;
    const style = isActive
      ? createStyle({
          fg: theme.colors.accent,
          bg: theme.colors.selectedRow,
          attrs: theme.colorEnabled ? Attr.Bold | Attr.Underline : Attr.Bold | Attr.Inverse,
        })
      : mergeStyle(theme.styles.rail, { fg: theme.colors.mutedInk });
    cursorX += drawText(grid, cursorX, rect.y, ` ${decorated} `, style, tabLimit - cursorX) + 1;
  }

  if (hintText && hintW > 2) {
    const clipped = truncateWidth(hintText, hintW - 1);
    const drawX = rect.x + rect.width - stringWidth(clipped) - 1;
    if (drawX > cursorX) {
      drawText(grid, drawX, rect.y, clipped, mergeStyle(theme.styles.rail, { fg: theme.colors.mutedInk }), hintW);
    }
  }
}

export function drawScrollablePane(
  grid: CellGrid,
  rect: Rect,
  lines: readonly StyledLine[],
  scrollOffset: number,
  theme: Theme,
  showScrollbar = true,
): { readonly maxOffset: number; readonly clampedOffset: number } {
  if (rect.width <= 0 || rect.height <= 0) return { maxOffset: 0, clampedOffset: 0 };
  const maxOffset = Math.max(0, lines.length - rect.height);
  const clampedOffset = Math.max(0, Math.min(maxOffset, Math.trunc(scrollOffset)));
  const needsBar = showScrollbar && maxOffset > 0 && rect.width >= 8;
  const contentRect: Rect = needsBar ? { x: rect.x, y: rect.y, width: rect.width - 1, height: rect.height } : rect;

  drawStyledLines(grid, contentRect, lines, clampedOffset);

  if (needsBar) {
    const barX = rect.x + rect.width - 1;
    drawRule(grid, barX, rect.y, rect.height, theme.styles.rule, "vertical", "│");
    const thumbSize = Math.max(1, Math.round((rect.height / lines.length) * rect.height));
    const thumbStart = maxOffset > 0 ? Math.round((clampedOffset / maxOffset) * Math.max(0, rect.height - thumbSize)) : 0;
    const thumbStyle = mergeStyle(theme.styles.accent, { attrs: Attr.Bold });
    for (let i = 0; i < thumbSize; i += 1) {
      const y = rect.y + thumbStart + i;
      if (y < rect.y + rect.height) grid.setCell(barX, y, "┃", 1, thumbStyle);
    }
  }

  return { maxOffset, clampedOffset };
}

export function haltProblems(result: unknown): string[] {
  const answer = (result ?? {}) as Partial<Record<"failed" | "notResumed", { kind: string; title: string; reason?: string; result?: string }[]>>;
  const say = (items: typeof answer.failed, verb: string) => (items ?? []).map(({ kind, title, reason }) => `Not ${verb}: ${kind} ${title}.${reason ? ` ${reason}` : ""}`);
  return [...say(answer.failed, "paused"), ...say(answer.notResumed?.filter(item => item.result ? item.result !== "kept" : !item.reason?.includes("kept this paused")), "resumed")];
}

export function drawScrolledPane(grid: CellGrid, rect: Rect, lines: readonly StyledLine[], ctx: InspectorRenderContext): void {
  const { maxOffset, clampedOffset } = drawScrollablePane(grid, rect, lines, ctx.scroll?.offset ?? 0, ctx.theme);
  if (ctx.scroll) Object.assign(ctx.scroll, { offset: clampedOffset, maxOffset, rows: rect.height });
}

export function pendingText(ctx: InspectorRenderContext): string {
  return ctx.inspectorData?.notice ? "Not loaded." : "Loading…";
}

export function drawDetailNotice(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): Rect {
  const notice = ctx.inspectorData?.notice;
  if (!notice || rect.height < 2) return rect;
  const width = Math.max(1, rect.width - 2);
  const rows = wrapWidth(sanitizeControlChars(notice), width).slice(0, Math.min(3, rect.height - 1));
  fillRect(grid, { ...rect, height: rows.length }, ctx.theme.styles.needsYou);
  rows.forEach((row, index) => drawText(grid, rect.x + 1, rect.y + index, row, ctx.theme.styles.needsYou, width));
  return { ...rect, y: rect.y + rows.length, height: rect.height - rows.length };
}

export function renderBriefSectionsToLines(
  brief: RepositoryBriefData,
  width: number,
  theme: Theme,
  collapsedSections?: ReadonlySet<string>,
  nowMs?: number,
): StyledLine[] {
  const safeW = Math.max(8, width);
  const lines: StyledLine[] = [];
  const label = brief.sessionSummary ? "SESSION SUMMARY" : "BRIEF";
  const rolePart = brief.authorRole ? ` · ${formatRoleLabel(brief.authorRole)}` : "";
  const timePart = brief.generatedAt
    ? ` · ${formatClock(brief.generatedAt)}${nowMs !== undefined ? ` (${formatCompactAge(brief.generatedAt, nowMs)})` : ""}`
    : "";
  const statePart = brief.state && brief.state !== "ready" ? ` · ${sanitizeControlChars(brief.state)}` : "";
  lines.push(makeTextLine(clipSingleLine(`${label}${rolePart}${timePart}${statePart}`, safeW), theme.styles.heading, "heading"));
  const notice = (text: string | undefined) => {
    if (text) for (const part of wrapWidth(sanitizeControlChars(text), safeW)) lines.push(makeTextLine(part, theme.styles.needsYou));
  };
  notice(brief.earlierRevision);

  const hasContent = Boolean(
    brief.summary?.trim() || brief.architecture?.length || brief.review?.length ||
      brief.changes?.length || brief.checks?.length || brief.guidance?.length || brief.unknowns?.length,
  );
  if (!hasContent) {
    if (brief.state === "pending" || brief.state === "running") {
      lines.push(makeTextLine("Understanding is writing the Brief.", theme.styles.muted));
    } else {
      if (brief.error) notice(brief.error);
      else lines.push(makeTextLine("No Brief yet.", theme.styles.muted));
      if (!brief.state || brief.state === "empty" || brief.state === "failed") {
        lines.push(makeTextLine("Press [r] to refresh the Brief.", theme.styles.accent));
      }
    }
    return lines;
  }

  if (brief.state === "pending" || brief.state === "running") {
    lines.push(makeTextLine("Understanding is updating this Brief.", theme.styles.needsYou));
  }
  notice(brief.error);

  const addSection = (key: string, title: string, itemCount: number, renderBody: () => void) => {
    const collapsed = collapsedSections?.has(key) ?? false;
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(
      makeTextLine(
        clipSingleLine(`${collapsed ? "▸" : "▾"} ${title}${itemCount > 0 ? ` (${itemCount})` : ""}`, safeW),
        theme.styles.heading,
        "heading",
      ),
    );
    if (!collapsed) renderBody();
  };

  const pushBullets = (items: readonly string[], style: Style) => {
    for (const text of items) {
      wrapWidth(sanitizeControlChars(text), Math.max(4, safeW - 2)).forEach((part, idx) => {
        lines.push(makeTextLine(`${idx === 0 ? "• " : "  "}${part}`, style, "list"));
      });
    }
  };

  if (brief.summary?.trim()) {
    addSection("summary", "Summary", 0, () => {
      for (const part of wrapWidth(sanitizeControlChars(brief.summary), safeW)) {
        lines.push(makeTextLine(part, theme.styles.base));
      }
    });
  }

  if (brief.architecture?.length) {
    addSection("architecture", "System Shape", brief.architecture.length, () => {
      for (const item of brief.architecture!) {
        wrapWidth(sanitizeControlChars(item.text), Math.max(4, safeW - 2)).forEach((part, idx) => {
          lines.push(makeSpanLine([{ text: idx === 0 ? "• " : "  ", style: theme.styles.accent }, { text: part, style: theme.styles.base }], "list"));
        });
        if (item.citations?.length) {
          const citeSpans: StyledSpan[] = [{ text: "  ", style: theme.styles.muted }];
          for (const cite of item.citations.slice(0, 3)) {
            const ref = `${sanitizeControlChars(cite.source)}${cite.line !== undefined ? `:${cite.line}` : ""}`;
            citeSpans.push({
              text: `[${ref}] `,
              style: mergeStyle(theme.styles.accent, { attrs: Attr.Underline }),
              ...(cite.url ? { linkUrl: cite.url } : {}),
            });
          }
          lines.push(makeSpanLine(citeSpans, "list"));
        }
      }
    });
  }

  if (brief.review?.length) {
    addSection("review", "Review First", brief.review.length, () => {
      brief.review!.forEach((item, idx) => {
        const prio = item.priority ? `[${sanitizeControlChars(item.priority)}] ` : "";
        lines.push(
          makeSpanLine(
            [
              { text: `${idx + 1}. `, style: theme.styles.accent },
              {
                text: `${prio}${sanitizeControlChars(item.area)}`,
                style: item.url
                  ? mergeStyle(theme.styles.heading, { attrs: Attr.Bold | Attr.Underline })
                  : mergeStyle(theme.styles.base, { attrs: Attr.Bold }),
                ...(item.url ? { linkUrl: item.url } : {}),
              },
            ],
            "list",
          ),
        );
        if (item.why) {
          for (const part of wrapWidth(sanitizeControlChars(item.why), Math.max(4, safeW - 3))) {
            lines.push(makeTextLine(`   ${part}`, theme.styles.muted));
          }
        }
        if (item.question) {
          for (const part of wrapWidth(`Ask: ${sanitizeControlChars(item.question)}`, Math.max(4, safeW - 3))) {
            lines.push(makeTextLine(`   ${part}`, theme.styles.needsYou));
          }
        }
      });
    });
  }

  if (brief.changes?.length) {
    addSection("changes", "What Changed", brief.changes.length, () => pushBullets(brief.changes!.map(i => i.text), theme.styles.base));
  }
  if (brief.checks?.length) {
    addSection("checks", "Check Evidence", brief.checks.length, () => pushBullets(brief.checks!.map(i => i.text), theme.styles.working));
  }
  if (brief.guidance?.length) {
    addSection("guidance", "Guidance for Agents", brief.guidance.length, () =>
      pushBullets(brief.guidance!.map(i => `${i.basis ? `[${sanitizeControlChars(i.basis)}] ` : ""}${i.text}`), theme.styles.base),
    );
  }
  if (brief.unknowns?.length) {
    addSection("unknowns", "Gaps & Unknowns", brief.unknowns.length, () => pushBullets(brief.unknowns!, theme.styles.muted));
  }

  return lines;
}

export function drawBriefWithHonestyFooter(
  grid: CellGrid,
  rect: Rect,
  brief: RepositoryBriefData | undefined,
  ctx: InspectorRenderContext,
  collapsedSections?: ReadonlySet<string>,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const footerWrapped = wrapWidth(BRIEF_HONESTY_FOOTER, innerW).slice(0, Math.min(2, rect.height));
  const footerRows = footerWrapped.length;
  const ruleRows = rect.height > footerRows + 1 ? 1 : 0;
  const bodyHeight = Math.max(0, rect.height - footerRows - ruleRows);

  if (bodyHeight > 0) {
    const bodyLines = brief ? renderBriefSectionsToLines(brief, innerW - 1, theme, collapsedSections, ctx.nowMs) : [makeTextLine(pendingText(ctx), theme.styles.muted)];
    drawScrolledPane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: bodyHeight }, bodyLines, ctx);
  }

  const ruleY = rect.y + bodyHeight;
  if (ruleRows === 1) drawRule(grid, rect.x, ruleY, rect.width, theme.styles.rule, "horizontal");

  const footerY = ruleY + ruleRows;
  fillRect(grid, { x: rect.x, y: footerY, width: rect.width, height: footerRows }, theme.styles.rail);
  const footerStyle = mergeStyle(theme.styles.rail, { fg: theme.colors.mutedInk, attrs: Attr.Italic });
  for (let i = 0; i < footerRows; i += 1) {
    drawText(grid, rect.x + 1, footerY + i, footerWrapped[i]!, footerStyle, innerW);
  }
}
