import {
  Attr,
  CellGrid,
  drawRule,
  drawText,
  fillRect,
  mergeStyle,
  truncateWidth,
  wrapWidth,
  type Rect,
} from "../render/cell.js";
import { splitHorizontal, splitVertical } from "../render/layout.js";
import {
  renderMarkdown,
  type StyledLine,
  type StyledSpan,
} from "../render/markdown.js";
import { currentDeepView } from "../state/store.js";
import type { SessionSubTab, SessionSummary, WorkbenchState } from "../state/types.js";
import { projectFilter } from "./swarm-rows.js";
import {
  applyStaleDim,
  clipSingleLine,
  drawBriefWithHonestyFooter,
  drawDetailNotice,
  drawScrollablePane,
  drawScrolledPane,
  drawSubTabBar,
  formatBytes,
  formatClock,
  formatCompactAge,
  formatStatusBadge,
  makeSpanLine,
  makeTextLine,
  pendingText,
  sanitizeControlChars,
  sanitizeMultiline,
  type InspectorRenderContext,
  type SessionDeliveryReceiptView,
  type SessionDetailData,
  type SessionMetaExtraView,
  type SubTabItem,
  type ThemeTokens,
} from "./inspector-helpers.js";

const SESSION_SUB_TABS: readonly SubTabItem[] = [
  { id: "chat", key: "c", label: "Chat", shortLabel: "Chat" },
  { id: "terminal", key: "t", label: "Terminal", shortLabel: "Term" },
  { id: "files", key: "f", label: "Files", shortLabel: "File" },
  { id: "brief", key: "s", label: "Brief", shortLabel: "Brf" },
];

const TOOL_CALL_LINES = 24;

export function shownSessions(state: WorkbenchState): SessionSummary[] {
  const { sessions } = state, inProject = projectFilter(state);
  return sessions.items.filter(item => {
    if (!inProject(item.projectId)) return false;
    if (sessions.providerFilter && item.provider !== sessions.providerFilter) return false;
    if (sessions.statusFilter && item.status !== sessions.statusFilter) return false;
    if (sessions.locationFilter && (item.executionLocation ?? "cloud") !== sessions.locationFilter) {
      return false;
    }
    return true;
  });
}

export function selectedSession(state: WorkbenchState): SessionSummary | undefined {
  const shown = shownSessions(state);
  return shown.find(item => item.id === state.sessions.selectedSessionId) ?? shown[0];
}

function formatLocationText(
  session: SessionSummary,
  extra: SessionMetaExtraView | undefined,
  nowMs: number,
): string {
  const location = session.executionLocation ?? "cloud";
  const cp = extra?.checkpointCapturedAt
    ? ` · cp ${formatCompactAge(extra.checkpointCapturedAt, nowMs)}`
    : "";
  const cloudReady =
    location === "laptop" && extra?.cloudReady !== undefined
      ? extra.cloudReady
        ? " · cloud ready"
        : " · cloud preparing"
      : "";
  return `${location}${cp}${cloudReady}`;
}

function formatLeaseText(session: SessionSummary): string {
  if (session.controlHolder === undefined) return "lease:unknown";
  return session.controlHolder
    ? `lease:${sanitizeControlChars(session.controlHolder)}`
    : "lease:unclaimed";
}

function renderSessionPreviewPane(
  grid: CellGrid,
  rect: Rect,
  session: SessionSummary | undefined,
  extra: SessionMetaExtraView | undefined,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const lines: StyledLine[] = [];

  if (!session) {
    lines.push(makeTextLine("No session selected.", theme.styles.muted));
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      lines,
      0,
      theme,
    );
    return;
  }

  const statusBadge = formatStatusBadge(session.status, theme);
  lines.push(makeTextLine("SESSION PREVIEW", theme.styles.heading, "heading"));
  lines.push(
    makeTextLine(
      clipSingleLine(session.title || `Session ${session.id.slice(0, 8)}`, innerW),
      mergeStyle(theme.styles.base, { attrs: Attr.Bold }),
    ),
  );
  lines.push(
    makeSpanLine([
      { text: `${sanitizeControlChars(session.id.slice(0, 8))} · ${sanitizeControlChars(session.provider)} · `, style: theme.styles.muted },
      { text: statusBadge.text, style: statusBadge.style },
    ]),
  );
  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine(clipSingleLine(`Project: ${session.projectId}`, innerW), theme.styles.base));
  lines.push(
    makeTextLine(
      clipSingleLine(`Execution: ${formatLocationText(session, extra, ctx.nowMs)}`, innerW),
      theme.styles.base,
    ),
  );
  lines.push(
    makeTextLine(
      clipSingleLine(`Control: ${formatLeaseText(session)}`, innerW),
      session.controlHolder ? theme.styles.working : theme.styles.muted,
    ),
  );
  if (extra?.cwd) {
    lines.push(makeTextLine(clipSingleLine(`CWD: ${extra.cwd}`, innerW), theme.styles.muted));
  }
  lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(
    makeTextLine(
      clipSingleLine("[Enter] Open Session · [Ctrl+G] Attach Native PTY", innerW),
      theme.styles.accent,
    ),
  );

  drawScrollablePane(
    grid,
    { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
    lines,
    0,
    theme,
  );
}

export function renderSessionsView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  fillRect(grid, rect, theme.styles.base);

  const stale = ctx.state.freshness.visuallyStale;
  const innerW = Math.max(1, rect.width - 2);
  const filtered = shownSessions(ctx.state);
  const total = ctx.state.sessions.items.length;
  const { providerFilter, statusFilter, locationFilter } = ctx.state.sessions;

  const filterParts = [
    ctx.state.activeProjectId ? `project:${sanitizeControlChars(ctx.state.activeProjectId)}` : "all projects",
    providerFilter ? `provider:${sanitizeControlChars(providerFilter)}` : "",
    statusFilter ? `status:${sanitizeControlChars(statusFilter)}` : "",
    locationFilter ? `loc:${locationFilter}` : "",
  ].filter(Boolean);
  const headerText = `SESSIONS (${filtered.length}/${total}) · ${filterParts.join(" · ")}`;
  drawText(
    grid,
    rect.x + 1,
    rect.y,
    clipSingleLine(headerText, innerW),
    applyStaleDim(theme.styles.heading, stale),
    innerW,
  );
  if (rect.height <= 1) return;

  drawRule(grid, rect.x, rect.y + 1, rect.width, theme.styles.rule, "horizontal");
  if (rect.height <= 2) return;

  const bodyRect: Rect = {
    x: rect.x,
    y: rect.y + 2,
    width: rect.width,
    height: rect.height - 2,
  };

  let listRect: Rect = bodyRect;
  let previewRect: Rect | null = null;
  if (bodyRect.width >= 110) {
    const [left, right] = splitHorizontal(
      bodyRect,
      [
        { kind: "ratio", value: 0.62, min: 40 },
        { kind: "ratio", value: 0.38, min: 30 },
      ],
      1,
    );
    listRect = left;
    previewRect = right;
    drawRule(
      grid,
      listRect.x + listRect.width,
      bodyRect.y,
      bodyRect.height,
      theme.styles.rule,
      "vertical",
    );
  }

  const selected = selectedSession(ctx.state);
  const metaMap = ctx.inspectorData?.sessionMetaById;

  const listInnerW = Math.max(1, listRect.width - 2);
  const rows: StyledLine[] = [];
  if (filtered.length === 0) {
    rows.push(makeTextLine("No sessions match the active filters.", theme.styles.muted));
  } else {
    for (const item of filtered) {
      const isSel = selected?.id === item.id;
      const rowBg = isSel ? theme.colors.selectedRow : undefined;
      const baseStyle = isSel ? theme.styles.selected : theme.styles.base;
      const mutedStyle = isSel ? theme.styles.selected : theme.styles.muted;
      const badge = formatStatusBadge(item.status, theme);
      const id8 = sanitizeControlChars(item.id).slice(0, 8);
      const marker = isSel ? theme.selectedMarker : " ";
      const title = sanitizeControlChars(item.title) || `Session ${id8}`;
      const extra = metaMap?.[item.id];
      const compactRow = listInnerW < 76;
      const locText = formatLocationText(item, extra, ctx.nowMs);
      const leaseText = formatLeaseText(item);

      const titleMax = Math.max(8, listInnerW - 14);
      rows.push(
        makeSpanLine(
          [
            { text: `${marker} `, style: baseStyle },
            {
              text: truncateWidth(title, titleMax),
              style: mergeStyle(baseStyle, { attrs: baseStyle.attrs | Attr.Bold }),
            },
            { text: `  ${id8}`, style: mutedStyle },
          ],
          "list",
          rowBg,
        ),
      );

      if (compactRow) {
        rows.push(
          makeSpanLine(
            [
              { text: `  ${sanitizeControlChars(item.provider)} · `, style: mutedStyle },
              {
                text: badge.text,
                style: isSel ? mergeStyle(badge.style, { bg: theme.colors.selectedRow }) : badge.style,
              },
            ],
            "list",
            rowBg,
          ),
        );
        rows.push(
          makeTextLine(
            clipSingleLine(`  ${locText} · ${leaseText}`, listInnerW),
            mutedStyle,
            "list",
            rowBg,
          ),
        );
      } else {
        rows.push(
          makeSpanLine(
            [
              { text: `  ${sanitizeControlChars(item.provider)} · `, style: mutedStyle },
              {
                text: badge.text,
                style: isSel ? mergeStyle(badge.style, { bg: theme.colors.selectedRow }) : badge.style,
              },
              { text: ` · ${locText} · ${leaseText}`, style: mutedStyle },
            ],
            "list",
            rowBg,
          ),
        );
      }
    }
  }

  const rowsPerSession = listInnerW < 76 ? 3 : 2;
  const selectedIdx = selected ? filtered.findIndex(item => item.id === selected.id) : -1;
  const autoScroll =
    selectedIdx >= 0
      ? Math.max(0, selectedIdx * rowsPerSession - Math.max(0, listRect.height - rowsPerSession))
      : 0;

  drawScrollablePane(
    grid,
    { x: listRect.x + 1, y: listRect.y, width: listInnerW, height: listRect.height },
    rows,
    autoScroll,
    theme,
  );

  if (previewRect) {
    renderSessionPreviewPane(
      grid,
      previewRect,
      selected,
      selected ? metaMap?.[selected.id] : undefined,
      ctx,
    );
  }
}

function resolveActiveSession(ctx: InspectorRenderContext): { readonly id: string; readonly known?: SessionSummary } {
  const deep = currentDeepView(ctx.state);
  const targetId =
    (deep?.kind === "session" ? deep.sessionId : null) ??
    ctx.inspectorData?.sessionDetail?.sessionId ??
    ctx.state.sessions.selectedSessionId ??
    ctx.state.sessions.items[0]?.id ??
    "unknown";
  const detail = ctx.inspectorData?.sessionDetail;
  const loaded = detail?.sessionId === targetId ? detail.session : undefined;
  return { id: targetId, known: loaded ?? ctx.state.sessions.items.find(item => item.id === targetId) };
}

function resolveDeliveryReceipt(
  sessionId: string,
  detail: SessionDetailData | undefined,
  ctx: InspectorRenderContext,
): SessionDeliveryReceiptView | null {
  if (detail?.deliveryReceipt) return detail.deliveryReceipt;
  if (ctx.composer.lock === "uncertain") {
    return {
      state: "uncertain",
      requestId: ctx.composer.uncertainRequestId,
    };
  }
  const pending = Object.values(ctx.state.mutations.entries).find(entry =>
    entry.targetKey.includes(sessionId),
  );
  if (pending) {
    return {
      state: pending.state === "uncertain" ? "uncertain" : "in-flight",
      requestId: pending.requestId,
      detail: pending.lastError,
    };
  }
  const receipt = ctx.state.mutations.lastReceipt;
  if (receipt && receipt.targetKey.includes(sessionId)) {
    return {
      state: "delivered",
      deliveredAt: receipt.completedAt,
      requestId: receipt.requestId,
    };
  }
  return null;
}

function formatDeliveryReceiptText(receipt: SessionDeliveryReceiptView): string {
  if (receipt.state === "delivered") {
    const clock = formatClock(receipt.deliveredAt);
    return `Delivered to terminal ${clock} · agent execution unconfirmed`;
  }
  if (receipt.state === "uncertain") {
    const req = receipt.requestId ? ` (req ${sanitizeControlChars(receipt.requestId).slice(0, 8)})` : "";
    return `Delivery unconfirmed${req} · Ctrl+R mark unsent · Ctrl+X discard`;
  }
  if (receipt.state === "in-flight") {
    const req = receipt.requestId ? ` (req ${sanitizeControlChars(receipt.requestId).slice(0, 8)})` : "";
    return `Sending to terminal${req} · awaiting delivery receipt`;
  }
  return `Delivery refused: ${sanitizeControlChars(receipt.detail || "request rejected")}`;
}

export function formatSessionDeliveryReceipt(
  ctx: InspectorRenderContext,
): { readonly state: SessionDeliveryReceiptView["state"]; readonly text: string } | null {
  const session = resolveActiveSession(ctx);
  const detail =
    ctx.inspectorData?.sessionDetail?.sessionId === session.id
      ? ctx.inspectorData.sessionDetail
      : undefined;
  const receipt = resolveDeliveryReceipt(session.id, detail, ctx);
  if (!receipt) return null;
  return { state: receipt.state, text: formatDeliveryReceiptText(receipt) };
}

function drawDeliveryReceiptSlot(
  grid: CellGrid,
  rect: Rect,
  receipt: SessionDeliveryReceiptView | null,
  theme: ThemeTokens,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const innerW = Math.max(1, rect.width - 2);
  let text: string;
  let barStyle = theme.styles.rail;
  let textStyle = mergeStyle(theme.styles.rail, { fg: theme.colors.mutedInk });

  if (!receipt) {
    text = "Receipt slot · ready · delivery never confirms agent execution";
  } else {
    text = formatDeliveryReceiptText(receipt);
    if (receipt.state === "delivered") {
      textStyle = mergeStyle(theme.styles.rail, { fg: theme.colors.accent });
    } else if (receipt.state === "uncertain") {
      barStyle = theme.styles.needsYou;
      textStyle = theme.styles.needsYou;
    } else if (receipt.state === "in-flight") {
      textStyle = mergeStyle(theme.styles.rail, { fg: theme.colors.inReview });
    } else {
      textStyle = mergeStyle(theme.styles.rail, { fg: theme.colors.fault, attrs: Attr.Bold });
    }
  }

  fillRect(grid, { x: rect.x, y: rect.y, width: rect.width, height: 1 }, barStyle);
  drawText(grid, rect.x + 1, rect.y, clipSingleLine(text, innerW), textStyle, innerW);
}

function renderSessionChatTab(
  grid: CellGrid,
  rect: Rect,
  detail: SessionDetailData | undefined,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const messages = detail?.messages;
  if (!messages) {
    drawText(grid, rect.x + 1, rect.y, pendingText(ctx), theme.styles.muted, innerW);
    return;
  }
  const source = detail.messageSource ?? "recording";

  const sourceBadge = source === "transcript" ? "[TRANSCRIPT]" : "[RECORDING]";
  const sourceDesc =
    source === "transcript"
      ? "Structured transcript"
      : "Recorded host event log";
  const badgeStyle =
    source === "transcript"
      ? mergeStyle(theme.styles.working, { attrs: theme.styles.working.attrs | Attr.Bold })
      : theme.styles.needsYou;
  let cx = rect.x + 1;
  const rightEdge = rect.x + rect.width - 1;
  cx += drawText(grid, cx, rect.y, sourceBadge, badgeStyle, rightEdge - cx);
  drawText(
    grid,
    cx,
    rect.y,
    clipSingleLine(` ${sourceDesc} · ${messages.length} messages · Ctrl+O tool calls`, Math.max(0, rightEdge - cx)),
    theme.styles.muted,
    Math.max(0, rightEdge - cx),
  );
  if (rect.height <= 1) return;

  const bodyRect: Rect = {
    x: rect.x + 1,
    y: rect.y + 1,
    width: innerW,
    height: rect.height - 1,
  };

  const lines: StyledLine[] = [];
  if (messages.length === 0) {
    const text = detail.newerUnread ? "Reading the recording…"
      : detail.olderUnread ? "No message in the part of this conversation that is loaded. The Terminal tab shows the output."
      : "No chat messages recorded yet for this session.";
    lines.push(makeTextLine(text, theme.styles.muted));
  } else {
    if (detail.olderUnread) lines.push(makeTextLine("Earlier messages may exist. They are not loaded here.", theme.styles.muted));
    for (const msg of messages) {
      if (msg.role === "tool") {
        const cleanBody = sanitizeMultiline(msg.text);
        const bodyLines = cleanBody.length > 0 ? cleanBody.split("\n") : [];
        const lineCount = Math.max(1, bodyLines.length);
        const toolName = sanitizeControlChars(msg.toolName || "Tool");
        const arg = msg.toolInputSummary ? `(${sanitizeControlChars(msg.toolInputSummary)})` : "";
        const expanded = ctx.state.sessions.toolsExpanded;
        const unit = lineCount === 1 ? "line" : "lines";

        lines.push(
          makeSpanLine(
            [
              { text: "● ", style: theme.styles.accent },
              {
                text: `${toolName}${arg}`,
                style: mergeStyle(theme.styles.base, { attrs: Attr.Bold }),
              },
              ...(expanded ? [{ text: " · Ctrl+O collapse", style: theme.styles.muted }] : []),
            ],
            "list",
          ),
        );
        if (!expanded) {
          lines.push(
            makeTextLine(
              `  ⎿ ${lineCount} ${unit} · Ctrl+O expand`,
              theme.styles.muted,
            ),
          );
        } else {
          lines.push(makeTextLine(`  ⎿ ${lineCount} ${unit}`, theme.styles.muted));
          const rendered = renderMarkdown(cleanBody, Math.max(4, innerW - 4), theme);
          for (const rLine of rendered.slice(0, TOOL_CALL_LINES)) {
            const indented: StyledSpan[] = [
              { text: "    ", style: theme.styles.code },
              ...rLine.spans,
            ];
            lines.push(
              makeSpanLine(
                indented,
                rLine.kind,
                rLine.fillBg ?? theme.colors.codeSurface,
              ),
            );
          }
          const left = rendered.length - TOOL_CALL_LINES;
          if (left > 0) lines.push(makeTextLine(`    ${left} more ${left === 1 ? "line is" : "lines are"} not shown.`, theme.styles.needsYou));
        }
        lines.push(makeTextLine("", theme.styles.base, "blank"));
        continue;
      }

      const roleTitle = msg.role === "user" ? "You" : "Assistant";
      const roleStyle =
        msg.role === "user"
          ? mergeStyle(theme.styles.accent, { attrs: Attr.Bold })
          : mergeStyle(theme.styles.inReview, { attrs: Attr.Bold });
      const ts = msg.ts ? ` · ${formatClock(msg.ts)}` : "";
      lines.push(
        makeSpanLine(
          [
            { text: roleTitle, style: roleStyle },
            { text: ts, style: theme.styles.muted },
          ],
          "heading",
        ),
      );
      lines.push(...renderMarkdown(sanitizeMultiline(msg.text), Math.max(1, innerW - 1), theme));
      lines.push(makeTextLine("", theme.styles.base, "blank"));
    }
    if (detail.newerUnread) lines.push(makeTextLine("Newer messages are still loading.", theme.styles.needsYou));
  }

  drawScrolledPane(grid, bodyRect, lines, ctx);
}

function renderSessionTerminalTab(
  grid: CellGrid,
  rect: Rect,
  sessionId: string,
  detail: SessionDetailData | undefined,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);

  fillRect(grid, { x: rect.x, y: rect.y, width: rect.width, height: 1 }, theme.styles.needsYou);
  const banner =
    rect.width < 88
      ? "MONITOR-ONLY · no input lease · [Ctrl+G] Attach"
      : "MONITOR-ONLY PREVIEW · viewing never claims an input lease or resizes terminal · [Ctrl+G] Attach";
  drawText(grid, rect.x + 1, rect.y, clipSingleLine(banner, innerW), theme.styles.needsYou, innerW);
  if (rect.height <= 1) return;

  const termRect: Rect = {
    x: rect.x + 1,
    y: rect.y + 1,
    width: innerW,
    height: rect.height - 1,
  };

  const pane =
    ctx.xtermPanes?.get(sessionId) ??
    ctx.xtermPanes?.get(`session:${sessionId}`);
  if (pane) {
    pane.blit(grid, termRect, {
      defaultStyle: theme.styles.code,
      showCursor: true,
    });
    return;
  }

  fillRect(grid, termRect, theme.styles.code);
  const fallback =
    detail?.terminalFallback ??
    "Waiting for monitor-only terminal snapshot...";
  const fallbackLines = sanitizeMultiline(fallback).split("\n").slice(-termRect.height);
  fallbackLines.forEach((line, idx) => {
    drawText(
      grid,
      termRect.x,
      termRect.y + idx,
      truncateWidth(line, termRect.width),
      theme.styles.code,
      termRect.width,
    );
  });
}

function renderSessionFilesTab(
  grid: CellGrid,
  rect: Rect,
  session: SessionSummary | undefined,
  detail: SessionDetailData | undefined,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);

  if (session?.executionLocation === "laptop") {
    const noticeLines: StyledLine[] = [
      makeTextLine("HYBRID LAPTOP SESSION · FILE PREVIEW UNAVAILABLE", theme.styles.needsYou, "heading", theme.colors.needsYouSurface),
      makeTextLine("", theme.styles.base, "blank"),
      ...wrapWidth(
        "File preview is disabled for hybrid laptop sessions because workspace files live on the laptop host rather than the cloud host.",
        innerW,
      ).map(part => makeTextLine(part, theme.styles.base)),
      makeTextLine("", theme.styles.base, "blank"),
      makeTextLine(
        clipSingleLine("Use [t] Monitor Terminal or [Ctrl+G] Attach to inspect files on the laptop.", innerW),
        theme.styles.muted,
      ),
    ];
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      noticeLines,
      0,
      theme,
    );
    return;
  }

  let treeRect: Rect;
  let previewRect: Rect;
  if (rect.width >= 110) {
    const [left, right] = splitHorizontal(
      rect,
      [
        { kind: "ratio", value: 0.36, min: 24 },
        { kind: "ratio", value: 0.64, min: 36 },
      ],
      1,
    );
    treeRect = left;
    previewRect = right;
    drawRule(grid, treeRect.x + treeRect.width, rect.y, rect.height, theme.styles.rule, "vertical");
  } else {
    const [top, bottom] = splitVertical(
      rect,
      [
        { kind: "ratio", value: 0.42, min: 3 },
        { kind: "ratio", value: 0.58, min: 3 },
      ],
      1,
    );
    treeRect = top;
    previewRect = bottom;
    drawRule(grid, rect.x, treeRect.y + treeRect.height, rect.width, theme.styles.rule, "horizontal");
  }

  const files = detail?.files ?? [];
  const selectedPath = detail?.selectedFilePath ?? detail?.filePreview?.path ?? files[0]?.path ?? null;
  const treeInnerW = Math.max(1, treeRect.width - 2);
  const total = detail?.fileTotal ?? files.length;
  const count = detail?.files ? ` (${files.length}${total > files.length ? ` of ${total}` : ""})` : "";
  const treeLines: StyledLine[] = [makeTextLine(`FILES${count}`, theme.styles.heading, "heading")];
  if (files.length === 0) {
    treeLines.push(makeTextLine(`  ${detail?.files ? "The host lists no files for this project." : pendingText(ctx)}`, theme.styles.muted));
  } else {
    for (const node of files) {
      const isSel = node.path === selectedPath;
      const marker = isSel ? theme.selectedMarker : " ";
      const glyph = node.kind === "directory" ? "▸" : "·";
      const sizePart = ` (${node.kind === "file" ? formatBytes(node.size) : node.kind})`;
      treeLines.push(
        makeTextLine(
          clipSingleLine(`${marker} ${glyph} ${node.path}${sizePart}`, treeInnerW),
          isSel ? theme.styles.selected : theme.styles.base,
          "list",
          isSel ? theme.colors.selectedRow : undefined,
        ),
      );
    }
  }
  drawScrolledPane(grid, { x: treeRect.x + 1, y: treeRect.y, width: treeInnerW, height: treeRect.height }, treeLines, ctx);

  const preview = detail?.filePreview;
  const prevInnerW = Math.max(1, previewRect.width - 2);
  const prevLines: StyledLine[] = [];
  if (!preview) {
    prevLines.push(makeTextLine("Select a file for bounded preview (up to 1 MiB text).", theme.styles.muted));
  } else {
    const metaParts = [
      sanitizeControlChars(preview.path),
      preview.size !== undefined ? formatBytes(preview.size) : "",
      preview.mimeType ? sanitizeControlChars(preview.mimeType) : "",
    ].filter(Boolean);
    prevLines.push(makeTextLine(clipSingleLine(metaParts.join(" · "), prevInnerW), theme.styles.heading, "heading"));
    if (preview.error) {
      prevLines.push(makeTextLine(clipSingleLine(preview.error, prevInnerW), theme.styles.fault));
    } else if (preview.text !== undefined) {
      const contentLines = sanitizeMultiline(preview.text).split("\n").slice(0, 200);
      contentLines.forEach((line, idx) => {
        const gutter = `${String(idx + 1).padStart(3, " ")} `;
        prevLines.push(
          makeSpanLine(
            [
              { text: gutter, style: theme.styles.muted },
              {
                text: truncateWidth(line, Math.max(1, prevInnerW - gutter.length)),
                style: theme.styles.code,
              },
            ],
            "code",
            theme.colors.codeSurface,
          ),
        );
      });
    } else {
      prevLines.push(makeTextLine("Binary or non-text file has no text preview.", theme.styles.muted));
    }
  }
  drawScrollablePane(
    grid,
    { x: previewRect.x + 1, y: previewRect.y, width: prevInnerW, height: previewRect.height },
    prevLines,
    detail?.scrollOffset ?? 0,
    theme,
  );
}

export interface SessionDetailRenderOptions {
  readonly suppressReceiptSlot?: boolean;
}

export function renderSessionDetailView(
  grid: CellGrid,
  rect: Rect,
  ctx: InspectorRenderContext,
  options?: SessionDetailRenderOptions,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  fillRect(grid, rect, theme.styles.base);

  const session = resolveActiveSession(ctx), { known } = session;
  const detail =
    ctx.inspectorData?.sessionDetail?.sessionId === session.id
      ? ctx.inspectorData.sessionDetail
      : undefined;
  const extra = detail?.meta ?? ctx.inspectorData?.sessionMetaById?.[session.id];
  const stale = ctx.state.freshness.visuallyStale;
  const innerW = Math.max(1, rect.width - 2);
  let y = rect.y;
  const receiptHeight = !options?.suppressReceiptSlot && rect.height >= 4 ? 1 : 0;
  const contentBottom = rect.y + rect.height - receiptHeight;

  if (y < contentBottom) {
    const id8 = sanitizeControlChars(session.id).slice(0, 8);
    const title = sanitizeControlChars(known?.title) || `Session ${id8}`;
    const badge = known ? formatStatusBadge(known.status, theme) : null;
    const rightEdge = rect.x + rect.width - 1;
    let cx = rect.x + 1;
    const titleMax = Math.max(10, innerW - 28);
    cx += drawText(
      grid,
      cx,
      y,
      truncateWidth(title, titleMax),
      mergeStyle(applyStaleDim(theme.styles.base, stale), { attrs: Attr.Bold }),
      rightEdge - cx,
    );
    cx += drawText(
      grid,
      cx,
      y,
      known ? ` · ${id8} · ${sanitizeControlChars(known.provider)} · ` : ` · ${id8}`,
      applyStaleDim(theme.styles.muted, stale),
      rightEdge - cx,
    );
    if (badge) drawText(grid, cx, y, badge.text, applyStaleDim(badge.style, stale), rightEdge - cx);
    y += 1;
  }

  if (y < contentBottom) {
    const facts = known
      ? `project ${sanitizeControlChars(known.projectId)} · ${formatLocationText(known, extra, ctx.nowMs)} · ${formatLeaseText(known)}`
      : `Session details: ${pendingText(ctx)}`;
    const metaLine = `${facts} · [Ctrl+G] Attach PTY`;
    drawText(
      grid,
      rect.x + 1,
      y,
      clipSingleLine(metaLine, innerW),
      applyStaleDim(theme.styles.muted, stale),
      innerW,
    );
    y += 1;
  }

  const deep = currentDeepView(ctx.state);
  const activeTab: SessionSubTab =
    deep?.kind === "session" ? deep.tab : ctx.state.sessions.activeTab;

  if (y < contentBottom) {
    drawSubTabBar(
      grid,
      { x: rect.x, y, width: rect.width, height: 1 },
      SESSION_SUB_TABS,
      activeTab,
      theme,
    );
    y += 1;
  }

  const bodyRect = drawDetailNotice(grid, { x: rect.x, y, width: rect.width, height: Math.max(0, contentBottom - y) }, ctx);

  if (bodyRect.height > 0) {
    switch (activeTab) {
      case "chat":
        renderSessionChatTab(grid, bodyRect, detail, ctx);
        break;
      case "terminal":
        renderSessionTerminalTab(grid, bodyRect, session.id, detail, ctx);
        break;
      case "files":
        renderSessionFilesTab(grid, bodyRect, known, detail, ctx);
        break;
      case "brief":
        drawBriefWithHonestyFooter(grid, bodyRect, detail?.brief, ctx, detail?.collapsedBriefSections);
        break;
    }
  }

  if (receiptHeight > 0) {
    const receipt = resolveDeliveryReceipt(session.id, detail, ctx);
    drawDeliveryReceiptSlot(
      grid,
      { x: rect.x, y: contentBottom, width: rect.width, height: 1 },
      receipt,
      theme,
    );
  }
}
