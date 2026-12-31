import {
  Attr,
  CellGrid,
  drawBox,
  drawRule,
  drawText,
  fillRect,
  graphemeWidth,
  mergeStyle,
  segmentGraphemes,
  stringWidth,
  truncateWidth,
  type Rect,
  type Style,
} from "../render/cell.js";
import {
  insetRect,
  workbenchFrameLayout,
  type WorkbenchFrameLayout,
} from "../render/layout.js";
import { getKeyHints } from "../input/keymap.js";
import { formatUncertainNotice, getUncertainMutations, isClientRefusalStatus } from "../state/actions.js";
import { decisionFrame, isSending, resolveUncertainReceipt, type DrawnDecision, type UncertainReceipt } from "../runtime/decision-frames.js";
import { DECISION_DRIFT_NOTICE } from "../state/decision-queue.js";
import {
  currentDeepView,
  topOverlay,
} from "../state/store.js";
import type { WorkbenchState, WorkspaceId } from "../state/types.js";
import { layoutInlineDecision } from "./palette.js";
import {
  computeComposerScreenColumn,
  formatClockHHMM,
  formatClockHHMMSS,
  isVisuallyStale,
  resolveActiveProjectName,
  sanitizeInlineText,
  type DecisionCard,
  type ViewRenderContext,
} from "./view-types.js";

export interface FrameRenderOutput {
  cursor?: { x: number; y: number };
  decision?: DrawnDecision;
}

interface TopBarTabSpec {
  readonly id: WorkspaceId;
  readonly digit: string;
  readonly fullLabel: string;
  readonly compactLabel: string;
}

const TOP_BAR_TABS: readonly TopBarTabSpec[] = [
  { id: "board", digit: "1", fullLabel: "Board", compactLabel: "Brd" },
  { id: "decisions", digit: "2", fullLabel: "Decisions", compactLabel: "Dec" },
  { id: "swarm", digit: "3", fullLabel: "Swarm", compactLabel: "Swm" },
  { id: "sessions", digit: "4", fullLabel: "Sess", compactLabel: "Ses" },
  { id: "system", digit: "5", fullLabel: "Sys", compactLabel: "Sys" },
];

const PASTE_PILL_RE = /\[Pasted #\d+ · \d+ lines?\]/g;

export function resolveWorkbenchFrameLayout(
  grid: CellGrid,
  ctx: ViewRenderContext,
): WorkbenchFrameLayout {
  const lineCount = Math.max(1, ctx.composer.displayLines.length);
  const composerHeight = Math.min(6, Math.max(3, lineCount + 2));
  const deepView = currentDeepView(ctx.state);
  return workbenchFrameLayout(
    { width: grid.width, height: grid.height },
    {
      railOpen: ctx.state.railVisible,
      isDetailView: deepView !== null,
      composerHeight,
      showReceiptSlot: true,
    },
  );
}

function formatFreshnessBadge(
  state: WorkbenchState,
  compact: boolean,
): { readonly text: string; readonly kind: "connecting" | "live" | "stale" } {
  const clock = formatClockHHMM(state.freshness.lastFreshAt);
  if (isVisuallyStale(state)) {
    if (state.freshness.lastFreshAt === null) {
      return { text: compact ? "▲ stale" : "▲ stale · offline", kind: "stale" };
    }
    return {
      text: compact ? `▲ stale ${clock}` : `▲ stale · last ${clock}`,
      kind: "stale",
    };
  }
  if (state.freshness.phase === "connecting" && state.freshness.lastFreshAt === null) {
    return { text: compact ? "◌ sync" : "◌ sync --:--", kind: "connecting" };
  }
  return { text: `● live ${clock}`, kind: "live" };
}

function renderTopBar(
  grid: CellGrid,
  rect: Rect,
  layout: WorkbenchFrameLayout,
  ctx: ViewRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { state, theme } = ctx;
  const stale = isVisuallyStale(state);
  const railStyle = theme.styles.rail;
  fillRect(grid, rect, railStyle);

  const freshnessSlotWidth = layout.compactTabs
    ? Math.min(14, Math.max(10, Math.floor(rect.width * 0.25)))
    : Math.min(22, Math.max(16, Math.floor(rect.width * 0.22)));
  const freshnessX = Math.max(rect.x, rect.x + rect.width - freshnessSlotWidth);
  const freshness = formatFreshnessBadge(state, layout.compactTabs);
  const freshnessStyle = freshness.kind === "stale"
    ? mergeStyle(railStyle, {
        fg: theme.colors.needsYou,
        attrs: Attr.Bold,
      })
    : freshness.kind === "connecting"
      ? mergeStyle(railStyle, { fg: theme.colors.mutedInk, attrs: theme.styles.muted.attrs })
      : mergeStyle(railStyle, {
          fg: theme.colors.working,
          attrs: theme.colorEnabled ? Attr.None : Attr.Bold,
        });
  const clippedFreshness = truncateWidth(freshness.text, Math.max(0, freshnessSlotWidth - 1));
  const freshDrawX = Math.max(
    freshnessX,
    rect.x + rect.width - 1 - stringWidth(clippedFreshness),
  );
  drawText(grid, freshDrawX, rect.y, clippedFreshness, freshnessStyle, freshnessSlotWidth);

  const leftAreaWidth = Math.max(0, freshnessX - rect.x - 1);
  if (leftAreaWidth <= 0) return;

  const decisionCount = state.decisions.decisions.length;
  const showDecisionCount = !stale && decisionCount > 0;
  const deepView = currentDeepView(state);
  const activeTabId = deepView === null ? state.activeWorkspace : null;

  const renderedTabs = TOP_BAR_TABS.map(tab => {
    const base = layout.compactTabs ? tab.compactLabel : tab.fullLabel;
    const suffix = tab.id === "decisions" && showDecisionCount ? `(${decisionCount})` : "";
    const label = `[${tab.digit}]${base}${suffix}`;
    const isActive = tab.id === activeTabId;
    let style: Style;
    if (isActive) {
      style = mergeStyle(railStyle, {
        fg: theme.colors.accent,
        attrs: theme.colorEnabled ? Attr.Bold | Attr.Underline : Attr.Bold | Attr.Inverse,
      });
    } else if (tab.id === "decisions" && showDecisionCount) {
      style = mergeStyle(railStyle, {
        fg: theme.colors.needsYou,
        attrs: Attr.Bold,
      });
    } else {
      style = mergeStyle(railStyle, { fg: theme.colors.mutedInk, attrs: theme.styles.muted.attrs });
    }
    return { label, style, width: stringWidth(label) };
  });

  const tabsTotalWidth = renderedTabs.reduce((acc, item, index) => acc + item.width + (index > 0 ? 1 : 0), 0);

  const project = resolveActiveProjectName(state);
  const hostName = ctx.host?.hostName ? sanitizeInlineText(ctx.host.hostName) : "";
  const fullIdentity = hostName.length > 0
    ? `◆ infinite · ${hostName} · ${project}`
    : `◆ infinite · ${project}`;
  const compactIdentity = layout.compactTabs ? "◆ inf" : `◆ infinite · ${project}`;

  const identityBudget = Math.max(0, leftAreaWidth - tabsTotalWidth - 2);
  let cursorX = rect.x + 1;
  if (identityBudget >= 5) {
    const identityText = stringWidth(fullIdentity) <= identityBudget ? fullIdentity : compactIdentity;
    const clippedId = truncateWidth(identityText, identityBudget);
    const idStyle = mergeStyle(railStyle, { fg: theme.colors.ink, attrs: Attr.Bold });
    cursorX += drawText(grid, cursorX, rect.y, clippedId, idStyle, identityBudget);
    cursorX += 2;
  }

  const tabsStart = Math.max(cursorX, rect.x + leftAreaWidth - tabsTotalWidth);
  let tabX = tabsStart;
  for (let i = 0; i < renderedTabs.length; i += 1) {
    const tab = renderedTabs[i]!;
    const remaining = rect.x + leftAreaWidth - tabX;
    if (remaining <= 0) break;
    const written = drawText(grid, tabX, rect.y, truncateWidth(tab.label, remaining), tab.style, remaining);
    tabX += written + 1;
  }
}

function renderLeftRailContent(grid: CellGrid, rect: Rect, ctx: ViewRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { state, theme } = ctx;
  const railStyle = theme.styles.rail;
  const mutedOnRail = mergeStyle(railStyle, {
    fg: theme.colors.mutedInk,
    attrs: theme.styles.muted.attrs | Attr.Bold,
  });
  const stale = isVisuallyStale(state);
  let y = rect.y;
  const maxY = rect.y + rect.height;
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0) return;

  const drawRow = (text: string, style: Style) => {
    if (y >= maxY) return;
    drawText(grid, innerX, y, truncateWidth(sanitizeInlineText(text), innerW), style, innerW);
    y += 1;
  };

  drawRow("WORKSPACES", mutedOnRail);
  const visibleProjects = state.projects.filter(project => !project.hidden);
  const projectRows = visibleProjects.slice(0, Math.max(1, Math.min(4, maxY - y - 10)));
  for (const project of projectRows) {
    if (y >= maxY) break;
    const active = state.activeProjectId === project.id;
    const prefix = active ? `${theme.selectedMarker} ` : "  ";
    const suffix = active && innerW >= 18 ? " (bound)" : "";
    const rowStyle = active ? theme.styles.selected : railStyle;
    if (active) {
      fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, rowStyle);
    }
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(`${prefix}${sanitizeInlineText(project.name)}${suffix}`, innerW),
      rowStyle,
      innerW,
    );
    y += 1;
  }

  if (y < maxY) {
    const allActive = state.activeProjectId === null;
    const allStyle = allActive ? theme.styles.selected : mergeStyle(railStyle, { fg: theme.colors.mutedInk });
    if (allActive) {
      fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, allStyle);
    }
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(`${allActive ? `${theme.selectedMarker} ` : "  "}all projects`, innerW),
      allStyle,
      innerW,
    );
    y += 1;
  }

  if (y < maxY) y += 1;

  drawRow("JUMP", mutedOnRail);
  const boardItems = state.board.snapshot.items;
  const activeMissions = boardItems.filter(item => item.kind === "mission" && item.column !== "ended").length;
  const activeTeams = boardItems.filter(item => item.kind === "team" && item.column !== "ended").length;
  const activeSessions = state.sessions.items.length > 0
    ? state.sessions.items.length
    : boardItems.filter(item => item.kind === "session" && item.column !== "ended").length;
  const activeGoals = boardItems.filter(item => item.kind === "goal" && item.column !== "ended").length;
  const decisionCount = state.decisions.decisions.length;

  const jumpEntries: readonly {
    readonly glyph: string;
    readonly label: string;
    readonly countText: string;
    readonly style: Style;
  }[] = [
    {
      glyph: !stale && decisionCount > 0 ? "◉" : "○",
      label: "Decisions",
      countText: stale ? "—" : String(decisionCount),
      style: !stale && decisionCount > 0
        ? mergeStyle(railStyle, { fg: theme.colors.needsYou, attrs: Attr.Bold })
        : railStyle,
    },
    {
      glyph: activeMissions > 0 ? "●" : "○",
      label: "Missions",
      countText: String(activeMissions),
      style: activeMissions > 0 ? mergeStyle(railStyle, { fg: theme.colors.working }) : railStyle,
    },
    {
      glyph: activeTeams > 0 ? "●" : "○",
      label: "Teams",
      countText: String(activeTeams),
      style: activeTeams > 0 ? mergeStyle(railStyle, { fg: theme.colors.working }) : railStyle,
    },
    {
      glyph: activeSessions > 0 ? "●" : "○",
      label: "Sessions",
      countText: String(activeSessions),
      style: activeSessions > 0 ? mergeStyle(railStyle, { fg: theme.colors.working }) : railStyle,
    },
    {
      glyph: activeGoals > 0 ? "●" : "○",
      label: "Goals",
      countText: String(activeGoals),
      style: railStyle,
    },
  ];

  for (const entry of jumpEntries) {
    if (y >= maxY) break;
    const countW = stringWidth(entry.countText);
    const labelW = Math.max(0, innerW - countW - 1);
    drawText(grid, innerX, y, truncateWidth(`${entry.glyph} ${entry.label}`, labelW), entry.style, labelW);
    drawText(
      grid,
      innerX + innerW - countW,
      y,
      entry.countText,
      mergeStyle(railStyle, { fg: theme.colors.mutedInk }),
      countW,
    );
    y += 1;
  }

  if (y < maxY) y += 1;

  drawRow("HOST", mutedOnRail);
  const hostRows: readonly [string, string][] = [
    ["fuse", ctx.host?.fuseLabel ?? "—"],
    ["halt", ctx.host?.haltLabel ?? "—"],
    ["perms", ctx.host?.permsLabel ?? "—"],
  ];
  for (const [key, value] of hostRows) {
    if (y >= maxY) break;
    const prefix = `${key.padEnd(6, " ")} `;
    const valW = Math.max(0, innerW - prefix.length);
    drawText(grid, innerX, y, prefix, mergeStyle(railStyle, { fg: theme.colors.mutedInk }), prefix.length);
    drawText(
      grid,
      innerX + prefix.length,
      y,
      truncateWidth(sanitizeInlineText(value), valW),
      railStyle,
      valW,
    );
    y += 1;
  }
}

function renderLeftRail(
  grid: CellGrid,
  layout: WorkbenchFrameLayout,
  ctx: ViewRenderContext,
): void {
  if (!layout.rail) return;
  fillRect(grid, layout.rail, ctx.theme.styles.rail);
  renderLeftRailContent(grid, layout.rail, ctx);
  drawRule(
    grid,
    layout.rail.x + layout.rail.width,
    layout.rail.y,
    layout.rail.height,
    ctx.theme.styles.rule,
    "vertical",
  );
}

function renderRailOverlay(
  grid: CellGrid,
  layout: WorkbenchFrameLayout,
  ctx: ViewRenderContext,
): void {
  if (!layout.railOverlay) return;
  drawBox(grid, layout.railOverlay, {
    style: ctx.theme.styles.accent,
    title: "Rail",
    titleStyle: ctx.theme.styles.heading,
    fillStyle: ctx.theme.styles.rail,
  });
  renderLeftRailContent(grid, insetRect(layout.railOverlay, 1), ctx);
}

function formatUncertainReceipt(state: WorkbenchState, receipt: UncertainReceipt): string {
  if (receipt.kind === "elsewhere") return formatUncertainNotice(receipt.entry, true);
  const id = receipt.kind === "draft" ? receipt.requestId : receipt.entry.requestId;
  const held = getUncertainMutations(state.mutations).find(entry => entry.requestId === id);
  const refusal = isClientRefusalStatus(held?.lastStatus) ? `retry refused: ${sanitizeInlineText(held?.lastError ?? "")} · ` : "";
  const prefix = `Delivery unconfirmed${id ? ` (req ${id.slice(0, 8)})` : ""} · ${refusal}`;
  if (receipt.kind === "other") return prefix + `check its result before sending again${receipt.releaseHere ? " · Ctrl+X in the composer releases it" : ""}`;
  if (receipt.kind === "draft") {
    const hint = receipt.composerFocused
      ? `${receipt.retryHere ? "Enter retries · " : ""}Ctrl+R mark unsent · Ctrl+X discard`
      : "focus the composer to mark unsent or discard";
    return prefix + `${receipt.elsewhere ? "not the request shown here" : "read-only lock"} · ${hint}`;
  }
  if (receipt.kind === "orphan") {
    const discard = receipt.discardHere ? "Esc discards after review" : "discard it on the Decisions page";
    return prefix + `its request left the queue · ${discard}`;
  }
  if (receipt.kind === "return") return prefix + "Esc returns to the request";
  if (receipt.kind === "enlarge") return prefix + "enlarge the terminal to retry · Esc cancels after review";
  if (receipt.kind === "shown") {
    const retry = receipt.retryAllowed ? "Enter retries exact request" : "retry locked until the feed refreshes";
    const cancel = receipt.cancelHere ? "Esc cancels after review" : "cancel on the Decisions page";
    return prefix + `${retry} · ${cancel}`;
  }
  return prefix + "open its request on the Decisions page to retry or cancel";
}

function resolveReceiptSlotContent(ctx: ViewRenderContext, uncertain?: UncertainReceipt): { text: string; style: Style } | null {
  const { state, theme } = ctx;
  if (isSending(state, ctx.composer)) return { text: `Sending (req ${ctx.composer.uncertainRequestId?.slice(0, 8)}) · waiting for the host to answer`, style: theme.styles.inReview };
  if (uncertain) return { text: `▲ ${formatUncertainReceipt(state, uncertain)}`, style: theme.styles.needsYou };
  if (state.statusMessage && state.statusMessage.trim().length > 0) {
    const lower = state.statusMessage.toLowerCase();
    const isFault = lower.includes("error") || lower.includes("failed") || lower.includes("rejected");
    const isWarn = lower.includes("stale") || lower.includes("locked") || lower.includes("cannot") || lower.includes("destructive") || lower.includes("unconfirmed");
    return {
      text: sanitizeInlineText(state.statusMessage),
      style: isFault ? theme.styles.fault : isWarn ? theme.styles.needsYou : theme.styles.muted,
    };
  }
  if (state.mutations.lastErrorMessage) {
    return {
      text: sanitizeInlineText(state.mutations.lastErrorMessage),
      style: theme.styles.fault,
    };
  }
  if (ctx.receiptText && ctx.receiptText.trim().length > 0) {
    const cleanReceipt = sanitizeInlineText(ctx.receiptText);
    const lowerReceipt = cleanReceipt.toLowerCase();
    const style = lowerReceipt.startsWith("delivery refused")
      ? theme.styles.fault
      : lowerReceipt.startsWith("delivery unconfirmed")
        ? theme.styles.needsYou
        : lowerReceipt.startsWith("sending to terminal")
          ? theme.styles.inReview
          : theme.styles.accent;
    return {
      text: cleanReceipt,
      style,
    };
  }
  if (state.mutations.lastReceipt) {
    const receipt = state.mutations.lastReceipt;
    const at = formatClockHHMMSS(receipt.completedAt);
    return {
      text: `Delivered (${receipt.kind}) ${at} · agent execution unconfirmed`,
      style: theme.styles.accent,
    };
  }
  if (isVisuallyStale(state)) {
    const since = state.freshness.lastFreshAt !== null
      ? formatClockHHMM(state.freshness.lastFreshAt)
      : "disconnect";
    return {
      text: `▲ Feed stale since ${since} · mutations locked until refreshed`,
      style: theme.styles.needsYou,
    };
  }
  return null;
}

function renderReceiptSlot(grid: CellGrid, rect: Rect | null, ctx: ViewRenderContext, uncertain?: UncertainReceipt, notice?: string): void {
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  fillRect(grid, rect, ctx.theme.styles.base);
  const content = resolveReceiptSlotContent(ctx, uncertain);
  if (!content || (notice && content.text === DECISION_DRIFT_NOTICE)) return;
  const avail = Math.max(0, rect.width - 2);
  drawText(grid, rect.x + 1, rect.y, truncateWidth(content.text, avail), content.style, avail);
}

function resolveComposerTitle(ctx: ViewRenderContext): string {
  const { state, composer } = ctx;
  if (isSending(state, composer)) return "READ-ONLY LOCK (sending)";
  if (composer.lock === "uncertain") {
    if (state.focus !== "composer") return "READ-ONLY LOCK (uncertain send)";
    return "READ-ONLY LOCK (uncertain send) · Ctrl+R mark unsent · Ctrl+X discard";
  }
  const project = resolveActiveProjectName(state);
  const deep = currentDeepView(state);
  let base: string;
  if (deep?.kind === "team") {
    base = `Steer Team · ${deep.teamId.slice(0, 8)} (/ commands · @ ref)`;
  } else if (deep?.kind === "mission") {
    base = `Steer Mission · ${deep.missionId.slice(0, 8)} (/ commands · @ ref)`;
  } else if (deep?.kind === "goal") {
    base = `Steer Goal · ${deep.goalId.slice(0, 8)} (/ commands · @ ref)`;
  } else if (deep?.kind === "session") {
    base = `Session · ${deep.sessionId.slice(0, 8)} (Enter send · Shift+Enter newline)`;
  } else if (state.activeWorkspace === "board") {
    const modeLabel = state.board.composerMode === "mission"
      ? "Mission"
      : state.board.composerMode === "team"
        ? "Team"
        : "Session";
    base = `Start ${modeLabel} · ${project} (Shift+Tab: Mission / Team / Session · @ to reference)`;
  } else if (state.activeWorkspace === "decisions") {
    base = `Decisions · ${project} (/ commands · Ctrl+K palette)`;
  } else {
    base = `Command · ${project} (/ commands · @ to reference)`;
  }

  const badges: string[] = [];
  if (state.role === "viewer") badges.push("viewer read-only");
  if (!state.freshness.mutationsAllowed) badges.push("locked");
  if (composer.hasCollapsedPaste) badges.push("Ctrl+E expand paste");
  return badges.length > 0 ? `${base} [${badges.join(" · ")}]` : base;
}

function drawStyledComposerLine(
  grid: CellGrid,
  x: number,
  y: number,
  maxWidth: number,
  lineText: string,
  scrollX: number,
  baseStyle: Style,
  pillStyle: Style,
): void {
  if (maxWidth <= 0 || lineText.length === 0) return;

  const pillRanges: { start: number; end: number }[] = [];
  PASTE_PILL_RE.lastIndex = 0;
  let match: RegExpExecArray | null = PASTE_PILL_RE.exec(lineText);
  while (match !== null) {
    pillRanges.push({ start: match.index, end: match.index + match[0].length });
    match = PASTE_PILL_RE.exec(lineText);
  }

  let charIndex = 0;
  let col = 0;
  let drawX = x;
  const rightEdge = x + maxWidth;

  for (const grapheme of segmentGraphemes(lineText)) {
    const gw = graphemeWidth(grapheme);
    const inPill = pillRanges.some(range => charIndex >= range.start && charIndex < range.end);
    charIndex += grapheme.length;
    if (gw === 0) continue;

    if (col + gw <= scrollX) {
      col += gw;
      continue;
    }
    if (col < scrollX && gw === 2) {
      if (drawX < rightEdge) {
        grid.setCell(drawX, y, " ", 1, inPill ? pillStyle : baseStyle);
        drawX += 1;
      }
      col += 2;
      continue;
    }
    if (drawX + gw > rightEdge) break;
    grid.setCell(drawX, y, grapheme, gw, inPill ? pillStyle : baseStyle);
    drawX += gw;
    col += gw;
  }
}

function renderComposer(
  grid: CellGrid,
  rect: Rect,
  ctx: ViewRenderContext,
): { x: number; y: number } | undefined {
  if (rect.width < 4 || rect.height <= 0) return undefined;
  const { state, theme, composer } = ctx;
  const locked = composer.lock === "uncertain";
  const focused = state.focus === "composer";

  if (rect.height < 3) {
    fillRect(grid, rect, theme.styles.base);
    const prefix = locked ? "⊘ " : "❯ ";
    drawText(grid, rect.x + 1, rect.y, prefix, locked ? theme.styles.needsYou : theme.styles.accent, 2);
    const activeLine = composer.displayLines[composer.cursor.line] ?? "";
    const avail = Math.max(0, rect.width - 4);
    const screenCol = computeComposerScreenColumn(composer);
    const scrollX = avail > 0 && screenCol >= avail ? screenCol - avail + 1 : 0;
    drawStyledComposerLine(
      grid,
      rect.x + 3,
      rect.y,
      avail,
      activeLine,
      scrollX,
      locked ? theme.styles.muted : theme.styles.base,
      theme.styles.code,
    );
    if (focused && canShowComposerCursor(state)) {
      return {
        x: Math.min(rect.x + rect.width - 1, rect.x + 3 + Math.max(0, screenCol - scrollX)),
        y: rect.y,
      };
    }
    return undefined;
  }

  const borderStyle = locked
    ? theme.styles.needsYou
    : focused
      ? theme.styles.accent
      : theme.styles.rule;
  const titleStyle = locked
    ? theme.styles.needsYou
    : focused
      ? theme.styles.heading
      : theme.styles.muted;

  drawBox(grid, rect, {
    style: borderStyle,
    border: "rounded",
    title: resolveComposerTitle(ctx),
    titleStyle,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(rect, 1);
  if (inner.width < 3 || inner.height <= 0) return undefined;

  const lines = composer.displayLines.length > 0 ? composer.displayLines : [""];
  const cursorLine = Math.max(0, Math.min(lines.length - 1, composer.cursor.line));
  const scrollY = cursorLine >= inner.height ? cursorLine - inner.height + 1 : 0;
  const contentX = inner.x + 2;
  const contentWidth = Math.max(0, inner.width - 2);
  const screenCol = computeComposerScreenColumn(composer);
  const activeScrollX = contentWidth > 0 && screenCol >= contentWidth ? screenCol - contentWidth + 1 : 0;

  const pillStyle = theme.colorEnabled
    ? mergeStyle(theme.styles.code, { attrs: Attr.Bold })
    : mergeStyle(theme.styles.base, { attrs: Attr.Inverse });

  for (let row = 0; row < inner.height; row += 1) {
    const lineIndex = scrollY + row;
    if (lineIndex >= lines.length) break;
    const drawY = inner.y + row;
    const prefix = lineIndex === 0 ? (locked ? "⊘ " : "❯ ") : "  ";
    const prefixStyle = locked ? theme.styles.needsYou : focused ? theme.styles.accent : theme.styles.muted;
    drawText(grid, inner.x, drawY, prefix, prefixStyle, 2);

    const lineText = lines[lineIndex] ?? "";
    if (composer.isEmpty && lineIndex === 0 && !locked) {
      const placeholder = state.role === "viewer"
        ? "Viewer mode (read-only) · / for navigation commands"
        : focused
          ? "Type prompt, /command, or @reference..."
          : "Press i to compose · / commands · Ctrl+K palette";
      drawText(grid, contentX, drawY, truncateWidth(placeholder, contentWidth), theme.styles.muted, contentWidth);
      continue;
    }

    const rowScrollX = lineIndex === cursorLine ? activeScrollX : 0;
    const textStyle = locked ? theme.styles.muted : theme.styles.base;
    drawStyledComposerLine(grid, contentX, drawY, contentWidth, lineText, rowScrollX, textStyle, pillStyle);
  }

  if (focused && canShowComposerCursor(state)) {
    const relY = cursorLine - scrollY;
    if (relY >= 0 && relY < inner.height) {
      const cursorX = Math.min(
        inner.x + inner.width - 1,
        contentX + Math.max(0, screenCol - activeScrollX),
      );
      return { x: cursorX, y: inner.y + relY };
    }
  }
  return undefined;
}

function canShowComposerCursor(state: WorkbenchState): boolean {
  const overlay = topOverlay(state);
  if (!overlay) return true;
  return overlay.kind === "slash" || overlay.kind === "mention";
}

function contextualFooterHints(ctx: ViewRenderContext, shown?: DecisionCard): string {
  const { state, composer } = ctx;
  const overlay = topOverlay(state);
  if (overlay) {
    if (overlay.kind === "confirm") {
      return overlay.confirmPhrase
        ? `type "${overlay.confirmPhrase}" + Enter confirm · Esc cancel`
        : "Enter confirm · Esc cancel";
    }
    if (overlay.kind === "help") {
      return "Esc or ? close help";
    }
    if (overlay.kind === "decision-inline") {
      return shown ? "1-9 select · r rec · Enter submit · Esc close" : "Esc close";
    }
    return "↑↓ select · Enter pick · Esc close";
  }

  if (state.focus === "composer") {
    if (isSending(state, composer)) return "Esc navigate";
    const hints = getKeyHints("composer", {
      composerUncertain: composer.lock === "uncertain",
      composerHasCollapsedPaste: composer.hasCollapsedPaste,
    });
    return hints.map(hint => `${hint.key} ${hint.label}`).join(" · ");
  }

  const deep = currentDeepView(state);
  if (deep?.kind === "team") {
    return "b/o/l/s/c tabs · a answer · Ctrl+G attach · Esc back · ? keys";
  }
  if (deep?.kind === "mission") {
    return "j/k subtask · e entries · Enter open team · Esc back · ? keys";
  }
  if (deep?.kind === "goal") {
    return "j/k cycle · Enter open team · s steer · Esc back · ? keys";
  }
  if (deep?.kind === "session") {
    return "c/t/f/s tabs · i compose · Ctrl+G attach · Esc back · ? keys";
  }

  if (state.activeWorkspace === "decisions") {
    return shown || state.decisions.decisions.length === 0
      ? "1-9 select · r rec · Enter submit · Shift+A destructive · t term · ? keys · q quit"
      : "j/k select decision · o open source · ? keys · q quit";
  }
  if (state.activeWorkspace === "swarm") {
    return "v view · j/k select · Enter open · / commands · Ctrl+K palette · ? keys · q quit";
  }
  return "/ commands · Ctrl+K palette · ? keys · q quit";
}

function renderFooter(grid: CellGrid, rect: Rect, ctx: ViewRenderContext, shown?: DecisionCard, notice?: string): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { state, theme } = ctx;
  const railStyle = theme.styles.rail;
  fillRect(grid, rect, railStyle);

  const location = ctx.host?.executionLocation ?? "cloud";
  const stale = isVisuallyStale(state);
  const waitingCount = state.decisions.decisions.length;
  const waitingLabel = stale ? "queue stale" : `${waitingCount} waiting`;
  const leftText = `${state.role} · ${location} · ${waitingLabel}`;
  const hintsText = contextualFooterHints(ctx, shown);
  const combined = notice ?? `${leftText} · ${hintsText}`;

  const mutedOnRail = mergeStyle(railStyle, { fg: theme.colors.mutedInk, attrs: theme.styles.muted.attrs });
  const avail = Math.max(0, rect.width - 2);
  drawText(grid, rect.x + 1, rect.y, truncateWidth(combined, avail), notice ? theme.styles.needsYou : mutedOnRail, avail);
}

export function renderWorkbenchFrame(
  grid: CellGrid,
  ctx: ViewRenderContext,
  renderMain: (grid: CellGrid, rect: Rect, ctx: ViewRenderContext) => DecisionCard | void,
  renderOverlay?: (grid: CellGrid, rect: Rect, ctx: ViewRenderContext, inline?: ReturnType<typeof layoutInlineDecision>) => void,
  needsNotice?: (frame: DrawnDecision) => boolean,
): FrameRenderOutput {
  grid.clear(ctx.theme.styles.base);
  const layout = resolveWorkbenchFrameLayout(grid, ctx);

  renderTopBar(grid, layout.topBar, layout, ctx);
  renderLeftRail(grid, layout, ctx);

  const overlay = topOverlay(ctx.state);
  const main = layout.body.width > 0 && layout.body.height > 0 ? renderMain(grid, layout.body, ctx) : undefined;
  renderRailOverlay(grid, layout, ctx);

  const bounds: Rect = {
    x: 0,
    y: layout.topBar.height,
    width: grid.width,
    height: Math.max(0, layout.composer.y - layout.topBar.height),
  };
  const inline = renderOverlay && overlay?.kind === "decision-inline" && bounds.width > 0 && bounds.height > 0
    ? layoutInlineDecision(bounds, overlay, ctx)
    : undefined;
  const card = overlay ? inline?.card : main || undefined;
  const result: FrameRenderOutput = {};
  if (card) {
    const request = decisionFrame(ctx.state, card.decision, overlay?.kind === "decision-inline" ? overlay : undefined);
    result.decision = { ...request, content: card.content };
  }
  const notice = result.decision && needsNotice?.(result.decision)
    ? (layout.footer.width < 34 ? "Request changed" : DECISION_DRIFT_NOTICE)
    : undefined;
  const receipt = card?.receipt ?? resolveUncertainReceipt(ctx.state, ctx.composer, result.decision);
  renderReceiptSlot(grid, layout.receiptSlot, ctx, receipt, notice);
  const cursor = renderComposer(grid, layout.composer, ctx);
  if (cursor) result.cursor = cursor;
  renderFooter(grid, layout.footer, ctx, card, notice);
  if (renderOverlay && overlay && bounds.width > 0 && bounds.height > 0) renderOverlay(grid, bounds, ctx, inline);
  return result;
}
