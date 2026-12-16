import {
  Attr,
  CellGrid,
  drawRule,
  drawText,
  fillRect,
  mergeStyle,
  stringWidth,
  truncateWidth,
  wrapWidth,
  type Rect,
  type Style,
} from "../render/cell.js";
import { splitHorizontal, splitVertical } from "../render/layout.js";
import { recommendationAnswers } from "../state/decision-queue.js";
import { boardItemIdentity, orderedBoardItems } from "../state/store.js";
import type { BoardColumn, BoardItem, QueueDecision, WorkbenchState } from "../state/types.js";
import {
  clampScrollOffset,
  dimStyleIfStale,
  drawSplitRow,
  formatCompactAge,
  formatSevenStageTrack,
  inferStageFromStatus,
  isVisuallyStale,
  resolveActiveProjectName,
  sanitizeInlineText,
  sanitizeMultilineText,
  type BoardItemMeta,
  type ViewRenderContext,
} from "./view-types.js";

type BoardRenderRow =
  | { readonly kind: "header"; readonly column: BoardColumn; readonly label: string; readonly count: number }
  | { readonly kind: "item"; readonly item: BoardItem; readonly identity: string }
  | { readonly kind: "ended-toggle"; readonly count: number; readonly expanded: boolean }
  | { readonly kind: "spacer" };

function matchItemDecisions(item: BoardItem, decisions: readonly QueueDecision[]): QueueDecision[] {
  return decisions.filter(decision => {
    if (decision.origin.id === item.id) {
      if (item.kind === "session" && decision.kind === "session") return true;
      if (item.kind === "team" && decision.kind === "team") return true;
      if (item.kind === "mission" && decision.kind === "mission") return true;
    }
    if (item.kind === "team" && decision.origin.team?.id === item.id) {
      return true;
    }
    return false;
  });
}

function columnGlyph(column: BoardColumn): string {
  switch (column) {
    case "needs-input":
      return "◉";
    case "working":
      return "●";
    case "review":
      return "◎";
    case "ended":
      return "▪";
  }
}

function columnSectionLabel(column: BoardColumn, colorEnabled: boolean): string {
  switch (column) {
    case "needs-input":
      return colorEnabled ? "NEEDS YOU" : "NEEDS YOU [NEEDS YOU]";
    case "working":
      return colorEnabled ? "WORKING" : "WORKING [WORKING]";
    case "review":
      return colorEnabled ? "READY FOR REVIEW" : "READY FOR REVIEW [IN REVIEW]";
    case "ended":
      return colorEnabled ? "ENDED" : "ENDED [STOPPED]";
  }
}

function columnAccentStyle(column: BoardColumn, ctx: ViewRenderContext, stale: boolean): Style {
  const { theme } = ctx;
  const raw = column === "needs-input"
    ? theme.styles.needsYou
    : column === "working"
      ? theme.styles.working
      : column === "review"
        ? theme.styles.inReview
        : theme.styles.muted;
  return dimStyleIfStale(raw, theme, stale);
}

function formatBoardItemMeta(
  item: BoardItem,
  meta: BoardItemMeta | undefined,
  matchingDecisions: readonly QueueDecision[],
  ctx: ViewRenderContext,
  compact: boolean,
): string {
  const parts: string[] = [item.kind];
  if (item.kind === "mission" && item.subtasks && item.subtasks.total > 0) {
    parts.push(`${item.subtasks.done}/${item.subtasks.total}`);
  } else if (item.kind === "team") {
    const activeStage = meta?.activeStage ?? inferStageFromStatus(item.status);
    parts.push(formatSevenStageTrack(activeStage));
    const waitCount = meta?.waitingCount ?? meta?.waitReasons?.length ?? 0;
    if (waitCount > 0) {
      parts.push(`${waitCount}w`);
    }
  } else if (item.kind === "session") {
    const session = ctx.state.sessions.items.find(entry => entry.id === item.id);
    const provider = meta?.provider ?? session?.provider;
    const location = meta?.executionLocation ?? session?.executionLocation;
    if (provider) parts.push(provider);
    if (location && !compact) parts.push(location);
  } else if (item.status) {
    parts.push(item.status);
  }

  const decisionCount = meta?.openDecisionCount ?? matchingDecisions.length;
  if (decisionCount > 0 && !compact) {
    parts.push(decisionCount === 1 ? "1 decision" : `${decisionCount} decisions`);
  }

  const age = formatCompactAge(item.updatedAt, ctx.nowMs);
  if (age.length > 0) parts.push(age);
  return parts.join("  ");
}

function buildBoardRows(state: WorkbenchState): {
  rows: BoardRenderRow[];
  selectedRowIndex: number;
  selectedItem: BoardItem | null;
} {
  const filterId = state.board.projectFilterId;
  const filtered = filterId
    ? state.board.snapshot.items.filter(item => item.groupId === filterId)
    : state.board.snapshot.items;

  const byColumn: Record<BoardColumn, BoardItem[]> = {
    "needs-input": [],
    working: [],
    review: [],
    ended: [],
  };
  for (const item of filtered) {
    byColumn[item.column].push(item);
  }

  const rows: BoardRenderRow[] = [];
  const activeColumns: readonly BoardColumn[] = ["needs-input", "working", "review"];
  for (const col of activeColumns) {
    const group = byColumn[col];
    if (group.length === 0) continue;
    if (rows.length > 0) rows.push({ kind: "spacer" });
    rows.push({ kind: "header", column: col, label: columnSectionLabel(col, true), count: group.length });
    for (const item of group) {
      rows.push({ kind: "item", item, identity: boardItemIdentity(item) ?? `${item.kind}:${item.id}` });
    }
  }

  const endedItems = byColumn.ended;
  if (endedItems.length > 0) {
    if (rows.length > 0) rows.push({ kind: "spacer" });
    rows.push({ kind: "ended-toggle", count: endedItems.length, expanded: state.board.showEnded });
    if (state.board.showEnded) {
      for (const item of endedItems) {
        rows.push({ kind: "item", item, identity: boardItemIdentity(item) ?? `${item.kind}:${item.id}` });
      }
    }
  }

  const ordered = orderedBoardItems(state.board.snapshot, {
    showEnded: state.board.showEnded,
    projectFilterId: state.board.projectFilterId,
  });
  const selectedItem =
    (state.board.selectedIdentity
      ? ordered.find(item => boardItemIdentity(item) === state.board.selectedIdentity)
      : undefined)
    ?? ordered[state.board.selectedIndex]
    ?? ordered[0]
    ?? null;
  const selectedIdentity = selectedItem ? boardItemIdentity(selectedItem) : null;
  const selectedRowIndex = selectedIdentity
    ? rows.findIndex(row => row.kind === "item" && row.identity === selectedIdentity)
    : -1;

  return { rows, selectedRowIndex, selectedItem };
}

function renderBoardList(
  grid: CellGrid,
  rect: Rect,
  rows: readonly BoardRenderRow[],
  selectedRowIndex: number,
  selectedIdentity: string | null,
  ctx: ViewRenderContext,
): void {
  const { state, theme } = ctx;
  const stale = isVisuallyStale(state);
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);

  fillRect(grid, rect, baseStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  if (rows.length === 0) {
    const project = resolveActiveProjectName(state);
    drawText(
      grid,
      innerX,
      rect.y,
      truncateWidth(`No work recorded in ${project}.`, innerW),
      mutedStyle,
      innerW,
    );
    if (rect.height >= 2) {
      drawText(
        grid,
        innerX,
        rect.y + 1,
        truncateWidth("Press i to compose a Mission, Team, or Session, or Ctrl+K for the palette.", innerW),
        mutedStyle,
        innerW,
      );
    }
    return;
  }

  const scrollOffset = selectedRowIndex >= 0
    ? clampScrollOffset(selectedRowIndex, rows.length, rect.height)
    : 0;
  const compactRow = innerW < 58;

  for (let rowIdx = 0; rowIdx < rect.height; rowIdx += 1) {
    const entry = rows[scrollOffset + rowIdx];
    if (!entry) break;
    const y = rect.y + rowIdx;
    if (entry.kind === "spacer") continue;

    if (entry.kind === "header") {
      const label = `${columnSectionLabel(entry.column, theme.colorEnabled)} (${entry.count})`;
      const headerStyle = mergeStyle(columnAccentStyle(entry.column, ctx, stale), {
        bg: theme.colors.canvas,
        attrs: stale ? Attr.Dim : Attr.Bold,
      });
      drawText(grid, innerX, y, truncateWidth(label, innerW), headerStyle, innerW);
      continue;
    }

    if (entry.kind === "ended-toggle") {
      const arrow = entry.expanded ? "▾" : "▸";
      const label = entry.expanded
        ? `${arrow} ▪ Ended (${entry.count} shown · press Space to collapse)`
        : `${arrow} ▪ Ended (${entry.count} collapsed · press Space)`;
      drawText(grid, innerX, y, truncateWidth(label, innerW), mutedStyle, innerW);
      continue;
    }

    const isSelected = entry.identity === selectedIdentity;
    const rowBg = isSelected ? dimStyleIfStale(theme.styles.selected, theme, stale) : baseStyle;
    const marker = isSelected ? `${theme.selectedMarker} ` : "  ";
    const glyph = columnGlyph(entry.item.column);
    const title = sanitizeInlineText(entry.item.title);
    const meta = ctx.boardMeta?.get(entry.identity);
    const matchingDecisions = matchItemDecisions(entry.item, state.decisions.decisions);
    const rightMeta = formatBoardItemMeta(entry.item, meta, matchingDecisions, ctx, compactRow);

    const leftText = `${marker}${glyph} ${title}`;
    const titleStyle = isSelected
      ? mergeStyle(rowBg, { attrs: rowBg.attrs | (stale ? Attr.Dim : Attr.Bold) })
      : rowBg;
    const metaStyle = mergeStyle(rowBg, {
      fg: entry.item.column === "needs-input" && !stale ? theme.colors.needsYou : theme.colors.mutedInk,
      attrs: stale ? Attr.Dim : rowBg.attrs,
    });

    drawSplitRow(
      grid,
      { x: innerX, y, width: innerW, height: 1 },
      y,
      leftText,
      titleStyle,
      rightMeta,
      metaStyle,
      rowBg,
      2,
    );

    if (isSelected) {
      grid.setCell(rect.x, y, " ", 1, rowBg);
      if (rect.x + rect.width - 1 >= innerX + innerW) {
        grid.setCell(rect.x + rect.width - 1, y, " ", 1, rowBg);
      }
    }
  }
}

function renderBoardPreview(
  grid: CellGrid,
  rect: Rect,
  selectedItem: BoardItem | null,
  ctx: ViewRenderContext,
): void {
  const { state, theme } = ctx;
  const stale = isVisuallyStale(state);
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);
  const warnStyle = dimStyleIfStale(theme.styles.needsYou, theme, stale);
  const accentStyle = dimStyleIfStale(theme.styles.accent, theme, stale);

  fillRect(grid, rect, baseStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  if (!selectedItem) {
    drawText(grid, innerX, rect.y, truncateWidth("PREVIEW · No item selected", innerW), mutedStyle, innerW);
    return;
  }

  const identity = boardItemIdentity(selectedItem) ?? `${selectedItem.kind}:${selectedItem.id}`;
  const meta = ctx.boardMeta?.get(identity);
  const matchingDecisions = matchItemDecisions(selectedItem, state.decisions.decisions);
  const openDecision = matchingDecisions[0];
  const revTag = meta?.revision !== undefined ? ` · r${meta.revision}` : "";
  const header = `PREVIEW · ${sanitizeInlineText(selectedItem.title)} (${selectedItem.kind}${revTag} · ${selectedItem.status})`;

  let y = rect.y;
  const maxY = rect.y + rect.height - 1;
  drawText(grid, innerX, y, truncateWidth(header, innerW), headingStyle, innerW);
  y += 1;

  const drawWrapped = (text: string, style: Style, maxLines = 2) => {
    const lines = wrapWidth(sanitizeMultilineText(text), innerW);
    for (let i = 0; i < Math.min(lines.length, maxLines) && y < maxY; i += 1) {
      drawText(grid, innerX, y, lines[i]!, style, innerW);
      y += 1;
    }
  };

  if (openDecision && y < maxY) {
    const age = formatCompactAge(openDecision.since, ctx.nowMs);
    const question = openDecision.kind === "session"
      ? openDecision.prompt.title
      : openDecision.decision.question;
    drawWrapped(`Open decision (waiting ${age}): ${sanitizeInlineText(question)}`, warnStyle, 2);
    const rec = recommendationAnswers(openDecision);
    if (rec.length > 0 && y < maxY) {
      drawWrapped(`★ Agent recommendation (not approval): ${rec.join(", ")}`, accentStyle, 2);
    }
  }

  const waitReasons = meta?.waitReasons ?? [];
  if (waitReasons.length > 0 && y < maxY) {
    const label = waitReasons.length === 1
      ? `Wait reason: ${sanitizeInlineText(waitReasons[0]!)}`
      : `Wait reasons (${waitReasons.length}): ${sanitizeInlineText(waitReasons[0]!)}`;
    drawWrapped(label, warnStyle, 2);
  } else if (selectedItem.detail && selectedItem.detail.trim().length > 0 && y < maxY) {
    drawWrapped(selectedItem.detail, baseStyle, 2);
  }

  if (selectedItem.kind === "mission" && selectedItem.subtasks && y < maxY) {
    const { done, running, total } = selectedItem.subtasks;
    drawWrapped(`Subtasks: ${done}/${total} integrated · ${running} running`, mutedStyle, 1);
  } else if (selectedItem.kind === "team" && y < maxY) {
    const stage = meta?.activeStage ?? inferStageFromStatus(selectedItem.status);
    drawWrapped(`Stages: ${formatSevenStageTrack(stage)} · project ${sanitizeInlineText(selectedItem.projectName)}`, mutedStyle, 1);
  }

  const hints: string[] = [];
  if (openDecision) hints.push("[a] Answer inline");
  const openTarget = selectedItem.kind === "mission"
    ? "Mission"
    : selectedItem.kind === "team"
      ? "Team"
      : selectedItem.kind === "session"
        ? "Session"
        : "Item";
  hints.push(`[Enter] Open ${openTarget}`);
  if (state.role !== "viewer") hints.push("[s] Steer");
  const hintLine = hints.join("   ");

  if (rect.height >= 2) {
    drawText(grid, innerX, maxY, truncateWidth(hintLine, innerW), mutedStyle, innerW);
  } else if (y === rect.y) {
    const used = stringWidth(header);
    if (used + 2 < innerW) {
      drawText(grid, innerX + used + 2, rect.y, truncateWidth(hintLine, innerW - used - 2), mutedStyle, innerW - used - 2);
    }
  }
}

export function renderBoardView(grid: CellGrid, rect: Rect, ctx: ViewRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { rows, selectedRowIndex, selectedItem } = buildBoardRows(ctx.state);
  const selectedIdentity = selectedItem ? boardItemIdentity(selectedItem) : null;

  const showPreview = ctx.boardPreviewOpen === true
    || (ctx.boardPreviewOpen !== false && grid.width >= 110);

  if (!showPreview) {
    renderBoardList(grid, rect, rows, selectedRowIndex, selectedIdentity, ctx);
    return;
  }

  if (grid.width >= 150 && rect.width >= 76) {
    const [listRect, previewRect] = splitHorizontal(
      rect,
      [
        { kind: "ratio", value: 0.56, min: 36 },
        { kind: "ratio", value: 0.44, min: 30 },
      ],
      1,
    );
    renderBoardList(grid, listRect!, rows, selectedRowIndex, selectedIdentity, ctx);
    drawRule(
      grid,
      listRect!.x + listRect!.width,
      rect.y,
      rect.height,
      ctx.theme.styles.rule,
      "vertical",
    );
    renderBoardPreview(grid, previewRect!, selectedItem, ctx);
    return;
  }

  if (rect.height >= 10) {
    const previewH = Math.min(8, Math.max(5, Math.floor(rect.height * 0.34)));
    const [listRect, previewRect] = splitVertical(
      rect,
      [{ kind: "fill", min: 4 }, { kind: "fixed", value: previewH }],
      1,
    );
    renderBoardList(grid, listRect!, rows, selectedRowIndex, selectedIdentity, ctx);
    drawRule(
      grid,
      rect.x,
      listRect!.y + listRect!.height,
      rect.width,
      ctx.theme.styles.rule,
      "horizontal",
    );
    renderBoardPreview(grid, previewRect!, selectedItem, ctx);
    return;
  }

  renderBoardList(grid, rect, rows, selectedRowIndex, selectedIdentity, ctx);
}
