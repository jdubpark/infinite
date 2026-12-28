import {
  Attr,
  CellGrid,
  drawBox,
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
import { insetRect, splitHorizontal, splitVertical } from "../render/layout.js";
import { decisionFrame, resolveEntryReceipt, resolveUncertainReceipt } from "../runtime/decision-frames.js";
import {
  DESTRUCTIVE_CONFIRM_PHRASE,
  activeQueueDecision,
  decisionTargetKey,
  evaluateDecisionEligibility,
  isAcceptOptionRole,
  isDestructiveSessionDecision,
  isTerminalOnlyDecision,
  recommendationAnswers,
  selectableOptions,
} from "../state/decision-queue.js";
import type { QueueDecision, WorkbenchState } from "../state/types.js";
import {
  TERMINAL_TOO_SMALL,
  clampScrollOffset,
  dimStyleIfStale,
  drawnCard,
  drawSplitRow,
  formatClockHHMM,
  formatCompactAge,
  isVisuallyStale,
  requestDetailRows,
  resolveActiveProjectName,
  sanitizeInlineText,
  sanitizeMultilineText,
  type DecisionCard,
  type ViewRenderContext,
} from "./view-types.js";

function resolveDecisionProjectName(decision: QueueDecision, state: WorkbenchState): string {
  const projectId = decision.origin.projectId;
  if (projectId) {
    const match = state.projects.find(project => project.id === projectId);
    if (match) return sanitizeInlineText(match.name);
    return sanitizeInlineText(projectId);
  }
  return resolveActiveProjectName(state);
}

function formatOriginBreadcrumb(decision: QueueDecision, state: WorkbenchState): string {
  const project = resolveDecisionProjectName(decision, state);
  const title = sanitizeInlineText(decision.origin.title);
  if (decision.origin.team) {
    const teamTitle = sanitizeInlineText(decision.origin.team.title);
    const role = sanitizeInlineText(decision.origin.team.role);
    return `${project} › Team "${teamTitle}" (${role}) › ${title}`;
  }
  if (decision.kind === "team") {
    return `${project} › Team "${title}" (r${decision.revision})`;
  }
  if (decision.kind === "mission") {
    return `${project} › Mission "${title}" (r${decision.revision})`;
  }
  return `${project} › Session "${title}"`;
}

function formatDecisionKindLine(decision: QueueDecision): string {
  if (decision.kind === "session") {
    const toolPart = decision.prompt.tool ? ` · ${sanitizeInlineText(decision.prompt.tool.name)}` : "";
    const termPart = decision.terminalOnly ? " · terminal only" : "";
    const destrPart = decision.prompt.destructive ? " · destructive" : "";
    return `Session ${decision.prompt.kind}${toolPart}${termPart}${destrPart}`;
  }
  const mode = decision.decision.answerMode === "multiple"
    ? "multi-select"
    : decision.decision.answerMode === "approval"
      ? "approval"
      : "single choice";
  const heldPart = decision.kind === "team" && decision.held ? " · held" : "";
  return `${decision.kind === "team" ? "Team" : "Mission"} decision · ${mode}${heldPart}`;
}

function renderQueueListPane(
  grid: CellGrid,
  rect: Rect,
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  const { state, theme } = ctx;
  const decisions = state.decisions.decisions;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);

  fillRect(grid, rect, baseStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  const headerText = stale
    ? `DECISIONS (stale · ${formatClockHHMM(state.freshness.lastFreshAt)})`
    : `DECISIONS WAITING (${decisions.length})`;
  drawText(grid, innerX, rect.y, truncateWidth(headerText, innerW), headingStyle, innerW);

  if (rect.height <= 1) return;
  if (decisions.length === 0) {
    drawText(grid, innerX, rect.y + 1, truncateWidth("Queue empty", innerW), mutedStyle, innerW);
    return;
  }

  const listTop = rect.y + 1;
  const listHeight = rect.height - 1;
  const activeIdx = Math.max(0, decisions.findIndex(item => item.key === state.decisions.activeKey));
  const scrollOffset = clampScrollOffset(activeIdx, decisions.length, listHeight);

  const compactBadge = innerW < 30;

  for (let row = 0; row < listHeight; row += 1) {
    const idx = scrollOffset + row;
    const item = decisions[idx];
    if (!item) break;
    const y = listTop + row;
    const isActive = item.key === state.decisions.activeKey || (state.decisions.activeKey === undefined && idx === 0);
    const rowBg = isActive ? dimStyleIfStale(theme.styles.selected, theme, stale) : baseStyle;
    fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, rowBg);

    const marker = isActive ? `${theme.selectedMarker} ` : "  ";
    const age = formatCompactAge(item.since, ctx.nowMs).padEnd(3, " ");
    const sourceBadge = compactBadge
      ? (item.kind === "session" ? "sess" : item.kind === "mission" ? "miss" : "team")
      : item.kind.padEnd(7, " ");
    const destructive = isDestructiveSessionDecision(item);
    const destrTag = destructive ? (theme.colorEnabled ? "▲ " : "[▲] ") : "";
    const termTag = isTerminalOnlyDecision(item) ? "[term] " : "";
    const title = sanitizeInlineText(item.origin.title);

    const prefix = `${marker}${age} ${sourceBadge} `;
    const prefixW = stringWidth(prefix);
    const destrW = stringWidth(destrTag);
    const rowStyle = isActive
      ? mergeStyle(rowBg, { attrs: rowBg.attrs | (stale ? Attr.Dim : Attr.Bold) })
      : rowBg;

    drawText(grid, innerX, y, truncateWidth(prefix, innerW), mergeStyle(rowBg, { fg: theme.colors.mutedInk, attrs: stale ? Attr.Dim : rowBg.attrs }), innerW);
    if (destrTag.length > 0 && prefixW < innerW) {
      const warnTagStyle = dimStyleIfStale(mergeStyle(rowBg, { fg: theme.colors.fault, attrs: Attr.Bold }), theme, stale);
      drawText(grid, innerX + prefixW, y, truncateWidth(destrTag, innerW - prefixW), warnTagStyle, innerW - prefixW);
    }
    const titleX = innerX + prefixW + destrW;
    const titleW = Math.max(0, innerW - prefixW - destrW);
    if (titleW > 0) {
      drawText(grid, titleX, y, truncateWidth(`${termTag}${title}`, titleW), rowStyle, titleW);
    }
  }
}

function matchesSubmittedOption(
  submittedText: string,
  optionValue: string,
  multiple: boolean,
): boolean {
  if (submittedText === optionValue) return true;
  if (!multiple) return false;
  return submittedText.split(/\n(?=\d+\.\s+)/).some(entry => {
    if (entry === optionValue) return true;
    const stripped = entry.replace(/^\d+\.\s+/, "");
    return stripped !== entry && stripped === optionValue;
  });
}

function renderActiveDecisionCard(
  grid: CellGrid,
  rect: Rect,
  ctx: ViewRenderContext,
  stale: boolean,
): DecisionCard | undefined {
  const { state, theme } = ctx;
  const decisions = state.decisions.decisions;
  const active = activeQueueDecision(state.decisions) ?? decisions[0];

  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);
  const accentStyle = dimStyleIfStale(theme.styles.accent, theme, stale);
  const warnStyle = dimStyleIfStale(theme.styles.needsYou, theme, stale);
  const faultStyle = dimStyleIfStale(theme.styles.fault, theme, stale);

  fillRect(grid, rect, baseStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  if (!active) {
    drawText(grid, innerX, rect.y, truncateWidth("DECISIONS · No decisions waiting", innerW), headingStyle, innerW);
    if (rect.height >= 2) {
      drawText(
        grid,
        innerX,
        rect.y + 1,
        truncateWidth("Open session prompts, team decisions, and mission decisions appear here oldest first.", innerW),
        mutedStyle,
        innerW,
      );
    }
    if (stale && rect.height >= 3) {
      drawText(
        grid,
        innerX,
        rect.y + 2,
        truncateWidth(`▲ Feed stale since ${formatClockHHMM(state.freshness.lastFreshAt)} · answers locked`, innerW),
        warnStyle,
        innerW,
      );
    }
    return;
  }

  const activeIdx = Math.max(0, decisions.findIndex(item => item.key === active.key));
  const waitAge = formatCompactAge(active.since, ctx.nowMs);
  const sinceClock = state.freshness.lastFreshAt !== null
    ? formatClockHHMM(state.freshness.lastFreshAt)
    : "disconnect";
  const header = stale
    ? `DECISION ${activeIdx + 1} OF ${decisions.length} · ▲ STALE (last ${sinceClock}) · locked`
    : `DECISION ${activeIdx + 1} OF ${decisions.length} · waiting ${waitAge}`;
  let y = rect.y;
  const footerY = rect.y + rect.height - 1;
  const bodyLimitY = rect.height >= 3 ? footerY : rect.y + rect.height;

  drawText(grid, innerX, y, truncateWidth(header, innerW), stale ? warnStyle : headingStyle, innerW);
  y += 1;

  const drawWrapped = (text: string, style: Style, maxLines = 4) => {
    if (y >= bodyLimitY) return [];
    const start = y;
    const lines = wrapWidth(sanitizeMultilineText(text), innerW);
    for (let i = 0; i < Math.min(lines.length, maxLines) && y < bodyLimitY; i += 1) {
      drawText(grid, innerX, y, lines[i]!, style, innerW);
      y += 1;
    }
    return lines.slice(0, y - start);
  };

  drawWrapped(`Origin: ${formatOriginBreadcrumb(active, state)}`, mutedStyle, 1);
  drawWrapped(`Kind:   ${formatDecisionKindLine(active)}`, mutedStyle, 1);

  const targetKey = decisionTargetKey(active.key);
  const mutation = state.mutations.entries[targetKey];
  const eligibility = evaluateDecisionEligibility(active, {
    role: state.role,
    freshness: state.freshness,
    promptAnswersEnabled: state.promptAnswersEnabled,
    targetLocked: Boolean(mutation),
  });

  if (state.decisions.selectionResetNotice && y < bodyLimitY) {
    drawWrapped(`▲ ${state.decisions.selectionResetNotice}`, warnStyle, 2);
  } else if (state.decisions.activeLeft && y < bodyLimitY) {
    drawWrapped("This decision is no longer in the queue.", warnStyle, 1);
  }

  if (state.role === "viewer" && y < bodyLimitY) {
    drawWrapped("Role (viewer): read-only access (cannot answer).", warnStyle, 2);
  } else if (state.role === "controller" && active.kind === "mission" && y < bodyLimitY) {
    drawWrapped("Role (controller): owner only for mission decisions.", warnStyle, 2);
  } else if (active.kind === "session" && !state.promptAnswersEnabled && y < bodyLimitY) {
    drawWrapped("Session prompt answers are disabled on this host.", warnStyle, 2);
  }

  if (y < bodyLimitY) y += 1;

  const rec = recommendationAnswers(active);
  const questionText = active.kind === "session" ? active.prompt.title : active.decision.question;
  const question = drawWrapped(questionText, mergeStyle(baseStyle, { attrs: baseStyle.attrs | (stale ? Attr.Dim : Attr.Bold) }), 4);
  let fits = true;
  if (active.kind === "session" && active.prompt.detail && question.length) {
    const below = Math.min(selectableOptions(active).length, 9) + 1 +
      (rec.length ? 4 : 0) + (isTerminalOnlyDecision(active) ? 3 : 0) + (isDestructiveSessionDecision(active) ? 3 : 0);
    const room = bodyLimitY - y - below;
    const confirming = state.decisions.destructiveConfirm?.decisionKey === active.key;
    const shown = requestDetailRows(active.prompt.detail, innerW, confirming && room > 0 ? Math.max(1, room - 4) : room);
    fits = shown !== undefined;
    if (shown?.rows.length) drawWrapped(shown.rows.join("\n"), mutedStyle, shown.rows.length);
    if (shown?.notice) drawWrapped(shown.notice, warnStyle, 1);
  }

  if (rec.length > 0 && y < bodyLimitY) {
    if (y + 2 < bodyLimitY) y += 1;
    drawWrapped("★ Agent recommendation (not approval):", accentStyle, 1);
    drawWrapped(`  ${rec.join(", ")}`, baseStyle, 2);
    if (active.kind !== "session" && active.decision.recommendation?.reason && y < bodyLimitY) {
      drawWrapped(`  Reason: ${active.decision.recommendation.reason}`, mutedStyle, 2);
    }
  }

  const terminalOnly = isTerminalOnlyDecision(active);
  const destructive = isDestructiveSessionDecision(active);

  if (terminalOnly && y < bodyLimitY) {
    if (y + 1 < bodyLimitY) y += 1;
    drawWrapped("TERMINAL ONLY · Inline submission disabled · [t] Attach Live Terminal", warnStyle, 2);
  }

  if (destructive && y < bodyLimitY) {
    if (y + 1 < bodyLimitY) y += 1;
    const pattern = active.kind === "session" ? (active.prompt.destructive?.pattern ?? "guarded") : "guarded";
    drawWrapped(
      `▲ DESTRUCTIVE PROMPT (${sanitizeInlineText(pattern)}) · Digit keys cannot accept · Press Shift+A and type "${DESTRUCTIVE_CONFIRM_PHRASE}"`,
      faultStyle,
      2,
    );
  }

  const confirm = state.decisions.destructiveConfirm;
  const confirmMatchesActive = Boolean(confirm && confirm.decisionKey === active.key);
  if (confirmMatchesActive && confirm && y + 3 < bodyLimitY) {
    const confirmBoxRect: Rect = {
      x: innerX,
      y,
      width: innerW,
      height: Math.min(4, bodyLimitY - y),
    };
    drawBox(grid, confirmBoxRect, {
      style: faultStyle,
      border: "rounded",
      title: `Confirm destructive: ${sanitizeInlineText(confirm.optionLabel)}`,
      titleStyle: faultStyle,
      fillStyle: baseStyle,
    });
    const confirmInner = insetRect(confirmBoxRect, 1);
    if (confirmInner.height >= 1 && confirmInner.width > 0) {
      const matched = confirm.typed.trim() === DESTRUCTIVE_CONFIRM_PHRASE;
      const badge = matched ? "[Enter submits]" : `[type "${DESTRUCTIVE_CONFIRM_PHRASE}"]`;
      const badgeW = stringWidth(badge);
      const inputW = Math.max(0, confirmInner.width - badgeW - 1);
      drawText(grid, confirmInner.x, confirmInner.y, truncateWidth(`❯ ${confirm.typed}_`, inputW), accentStyle, inputW);
      drawText(
        grid,
        confirmInner.x + confirmInner.width - badgeW,
        confirmInner.y,
        badge,
        matched ? dimStyleIfStale(theme.styles.working, theme, stale) : warnStyle,
        badgeW,
      );
    }
    if (confirmInner.height >= 2 && confirmInner.width > 0) {
      drawText(
        grid,
        confirmInner.x,
        confirmInner.y + 1,
        truncateWidth(`Type "${DESTRUCTIVE_CONFIRM_PHRASE}" + Enter to confirm · Esc cancels`, confirmInner.width),
        mutedStyle,
        confirmInner.width,
      );
    }
    y += confirmBoxRect.height;
  }

  const options = selectableOptions(active);
  const optionRows: string[] = [];
  const recSet = new Set(rec);
  if (options.length > 0 && y < bodyLimitY) {
    if (y + options.length < bodyLimitY) y += 1;
    const submittedText = typeof mutation?.payload.text === "string" ? mutation.payload.text : null;
    const submittedOption = typeof mutation?.payload.option === "number" ? String(mutation.payload.option) : null;

    for (let i = 0; i < Math.min(options.length, 9) && y < bodyLimitY; i += 1) {
      const opt = options[i]!;
      const isSelected = state.decisions.selectedAnswers.includes(opt.value);
      const isSubmitted = Boolean(
        mutation
        && ((submittedOption !== null && opt.value === submittedOption)
          || (submittedText !== null && matchesSubmittedOption(submittedText, opt.value, eligibility.multiple))),
      );
      const isDestructiveAccept = destructive && isAcceptOptionRole(opt.role);
      const isRecommended = recSet.has(opt.value);

      let mark: string;
      if (isSubmitted) {
        mark = "✓";
      } else if (isDestructiveAccept) {
        mark = "▲";
      } else if (eligibility.multiple) {
        mark = isSelected ? "[x]" : "[ ]";
      } else {
        mark = isSelected ? "●" : "○";
      }

      const tags: string[] = [];
      if (isRecommended) tags.push("rec");
      if (isSubmitted) {
        tags.push(mutation?.state === "in-flight" ? "submitted · pending" : "submitted · unconfirmed");
      } else if (isSelected) {
        tags.push("selected");
      } else if (isDestructiveAccept) {
        tags.push(`Shift+A + "${DESTRUCTIVE_CONFIRM_PHRASE}"`);
      }

      const rightBadge = tags.length > 0 ? `[${tags.join(" · ")}]` : "";
      const optionLeft = `[${i + 1}] ${mark} ${sanitizeInlineText(opt.label)}`;

      let optStyle: Style;
      let badgeStyle: Style;
      if (terminalOnly || eligibility.readOnly || stale) {
        optStyle = mutedStyle;
        badgeStyle = mutedStyle;
      } else if (isSubmitted) {
        optStyle = accentStyle;
        badgeStyle = accentStyle;
      } else if (isSelected) {
        optStyle = dimStyleIfStale(theme.styles.selected, theme, stale);
        badgeStyle = mergeStyle(optStyle, { fg: theme.colors.accent, attrs: optStyle.attrs | Attr.Bold });
      } else if (isDestructiveAccept) {
        optStyle = faultStyle;
        badgeStyle = faultStyle;
      } else {
        optStyle = baseStyle;
        badgeStyle = mutedStyle;
      }

      const rowBg = isSelected && !terminalOnly && !eligibility.readOnly && !stale ? optStyle : baseStyle;
      drawSplitRow(
        grid,
        { x: innerX, y, width: innerW, height: 1 },
        y,
        optionLeft,
        optStyle,
        rightBadge,
        badgeStyle,
        rowBg,
        1,
      );
      let row = "";
      for (let x = innerX; x < innerX + innerW; x += 1) row += grid.getCell(x, y)?.grapheme ?? "";
      optionRows.push(row.trimEnd());
      y += 1;
    }
  }

  const card = drawnCard(active, fits ? question : [], optionRows);
  if (rect.height >= 3) {
    let hintLine: string;
    if (card && mutation?.state === "uncertain") {
      const frame = decisionFrame(state, active);
      card.receipt = resolveUncertainReceipt(state, ctx.composer, frame);
      const receipt = resolveEntryReceipt(state, mutation, frame);
      const hint = receipt.kind === "shown" && receipt.retryAllowed && receipt.cancelHere
        ? "[Enter] Retry exact request · [Esc] Cancel"
        : "see the line below";
      hintLine = `▲ Unconfirmed (req ${mutation.requestId.slice(0, 8)}) · ${hint}`;
    } else if (stale) {
      hintLine = `▲ Stale since ${sinceClock} · answers locked   [j/k] Next/Prev   [o] Open source`;
    } else if (mutation?.state === "in-flight") {
      hintLine = `⟳ Submitting (req ${mutation.requestId.slice(0, 8)}) · awaiting host confirmation`;
    } else if (!card) {
      hintLine = TERMINAL_TOO_SMALL;
    } else if (!state.freshness.mutationsAllowed) {
      hintLine = "Feed refreshing · answers paused   [j/k] Next/Prev   [o] Open source";
    } else if (terminalOnly) {
      hintLine = "[t] Attach Live Terminal   [j/k] Next/Prev   [o] Open source";
    } else if (eligibility.readOnly) {
      hintLine = "Read-only role   [j/k] Next/Prev   [o] Open source";
    } else if (confirmMatchesActive) {
      hintLine = `[Enter] Submit "${DESTRUCTIVE_CONFIRM_PHRASE}"   [Esc] Cancel destructive confirmation`;
    } else if (destructive) {
      hintLine = `[Shift+A] Allow destructive ("${DESTRUCTIVE_CONFIRM_PHRASE}")   [1-9] Reject   [Enter] Submit`;
    } else if (state.decisions.selectedAnswers.length > 0) {
      hintLine = "[Enter] Submit selected option   [1-9] Change selection   [r] Pick rec   [c] Custom";
    } else {
      hintLine = "[1-9] Select option   [r] Pick rec   [Enter] Submit   [c] Custom   [o] Open source";
    }
    drawText(grid, innerX, footerY, truncateWidth(hintLine, innerW), stale || mutation?.state === "uncertain" ? warnStyle : mutedStyle, innerW);
  }
  return card;
}

export function renderDecisionsView(grid: CellGrid, rect: Rect, ctx: ViewRenderContext): DecisionCard | undefined {
  if (rect.width <= 0 || rect.height <= 0) return;
  const stale = isVisuallyStale(ctx.state);

  if (rect.width >= 74) {
    const [leftRect, rightRect] = splitHorizontal(
      rect,
      [
        { kind: "ratio", value: 0.34, min: 24, max: 36 },
        { kind: "fill", min: 36 },
      ],
      1,
    );
    renderQueueListPane(grid, leftRect!, ctx, stale);
    drawRule(
      grid,
      leftRect!.x + leftRect!.width,
      rect.y,
      rect.height,
      dimStyleIfStale(ctx.theme.styles.rule, ctx.theme, stale),
      "vertical",
    );
    return renderActiveDecisionCard(grid, rightRect!, ctx, stale);
  }

  if (rect.height >= 10) {
    const topHeight = Math.min(4, Math.max(2, Math.min(ctx.state.decisions.decisions.length + 1, 4)));
    const [topRect, bottomRect] = splitVertical(
      rect,
      [{ kind: "fixed", value: topHeight }, { kind: "fill", min: 5 }],
      1,
    );
    renderQueueListPane(grid, topRect!, ctx, stale);
    drawRule(
      grid,
      rect.x,
      topRect!.y + topRect!.height,
      rect.width,
      dimStyleIfStale(ctx.theme.styles.rule, ctx.theme, stale),
      "horizontal",
    );
    return renderActiveDecisionCard(grid, bottomRect!, ctx, stale);
  }

  return renderActiveDecisionCard(grid, rect, ctx, stale);
}
