import { cycleText, foldedCycles, goalFacts, metricLines, type GoalRecord, type MetricReadings } from "@infinite/attention";
import { fillRect, stringWidth, truncateWidth, wrapWidth, type CellGrid, type Rect } from "../render/cell.js";
import type { StyledLine } from "../render/markdown.js";
import { canPerformMutation, currentDeepView } from "../state/store.js";
import type { WorkbenchAction, WorkbenchState } from "../state/types.js";
import {
  applyStaleDim, clipSingleLine, drawDetailNotice, drawScrollablePane, formatClock, formatCompactAge, formatStatusBadge, makeSpanLine, makeTextLine,
  pendingText, sanitizeControlChars, type InspectorRenderContext,
} from "./inspector-helpers.js";

export interface GoalViewData { readonly record?: GoalRecord; readonly metrics?: MetricReadings }

const newestFirst = (goal: GoalRecord) => [...goal.cycles].reverse();

export function chooseCycle(state: WorkbenchState, goal: GoalRecord | undefined, offset: -1 | 0 | 1): WorkbenchAction | undefined {
  const deep = currentDeepView(state), cycles = goal ? newestFirst(goal) : [];
  if (deep?.kind !== "goal" || cycles.length === 0) return undefined;
  const at = Math.max(0, cycles.findIndex(cycle => cycle.teamId === deep.cycleTeamId)) + offset;
  const { teamId } = cycles[Math.max(0, Math.min(cycles.length - 1, at))]!;
  return teamId === deep.cycleTeamId ? undefined : { type: "goal-select-cycle", teamId };
}

function controlLine({ state, nowMs }: InspectorRenderContext, { status, standing, deadlineAt }: GoalRecord): string | undefined {
  if (["cancelled", "achieved"].includes(status)) return undefined;
  const live = ["running", "needs-input"].includes(status), control = canPerformMutation(state, "goal-control");
  const keys = [
    ...(live && canPerformMutation(state, "goal-steer").allowed ? ["s steer"] : []),
    ...(live && control.allowed ? ["/pause"] : []),
    ...(status === "paused" && control.allowed && (standing || nowMs < Date.parse(deadlineAt)) ? ["/resume"] : []),
    ...(control.allowed ? ["/cancel"] : []),
  ];
  return keys.length > 0 ? `You can use: ${keys.join(" · ")}` : control.reason;
}

export function renderGoalView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  const { state, theme, nowMs } = ctx, { base, muted, heading, selected } = theme.styles, deep = currentDeepView(state);
  if (rect.width <= 0 || rect.height <= 0 || deep?.kind !== "goal") return;
  fillRect(grid, rect, base);
  const { record, metrics } = ctx.inspectorData?.goal ?? {}, listed = state.board.snapshot.items.find(item => item.kind === "goal" && item.id === deep.goalId);
  const body = drawDetailNotice(grid, rect, ctx), width = Math.max(1, body.width - 2), status = record?.status ?? listed?.status, title = record?.title ?? listed?.title;
  const lines: StyledLine[] = [];
  const say = (text: string, style = base, indent = "", most = Infinity) => {
    const room = Math.max(4, width - indent.length - 1), parts = wrapWidth(sanitizeControlChars(text), room);
    if (parts.length > most) parts.splice(most - 1, parts.length, truncateWidth(parts.slice(most - 1).join(" "), room));
    for (const part of parts) lines.push(makeTextLine(`${indent}${part}`, style));
  };
  const when = (iso: string) => `${formatClock(iso).slice(0, 5)} (${Date.parse(iso) > nowMs ? `in ${formatCompactAge(nowMs, Date.parse(iso))}` : `${formatCompactAge(iso, nowMs)} ago`})`;
  const badge = status === undefined ? undefined : formatStatusBadge(status, theme);
  lines.push(makeSpanLine([
    { text: `GOAL ${deep.goalId.slice(0, 8)}`, style: applyStaleDim(heading, state.freshness.visuallyStale) }, ...(badge ? [{ text: " · ", style: muted }, badge] : []),
    ...(record ? [{ text: ` · r${record.revision} · ${cycleText(record)}`, style: muted }] : []),
  ]));
  if (title && !record?.objective.startsWith(title)) say(title, heading);
  let end = 0;
  if (!record) say(pendingText(ctx), muted);
  else {
    say(record.objective, base, "", 4);
    for (const fact of goalFacts(record, when)) say(fact, muted, "", 3);
    const controls = controlLine(ctx, record);
    if (controls) say(controls, theme.styles.accent);
    say("");
    say(record.cycles.length > 0 ? `CYCLES (${record.cycles.length}), newest first` : "No cycle has started.", heading);
    for (const { cycle, teamId, status: result, brief, startedAt, startedFrom, reason } of newestFirst(record)) {
      const chosen = teamId === deep.cycleTeamId, style = chosen ? selected : base, mark = formatStatusBadge(result, theme);
      const prefix = `${chosen ? theme.selectedMarker : " "} ${cycle}  `;
      const facts = ["", brief?.title ?? `team ${teamId.slice(0, 8)}`, `${formatCompactAge(startedAt, nowMs)} ago`, ...(startedFrom === undefined ? [] : [`from cycle ${startedFrom}`])].join(" · ");
      lines.push(makeSpanLine([
        { text: prefix, style }, { text: mark.text, style: chosen ? selected : mark.style },
        { text: ` ${clipSingleLine(facts, width - 2 - stringWidth(prefix + mark.text))}`, style },
      ], "list", chosen ? theme.colors.selectedRow : undefined));
      if (reason) say(reason, muted, "       ", 1);
      if (chosen) end = lines.length;
    }
    if (foldedCycles(record)) say(`${foldedCycles(record)} earlier cycles are summarized`, muted, "  ");
    say("");
    for (const line of metrics ? metricLines(metrics) : [`Metric values: ${pendingText(ctx)}`]) say(line.trim(), base, line.startsWith(" ") ? "  " : "");
  }
  const start = Math.max(0, end - body.height);
  const { clampedOffset, maxOffset } = drawScrollablePane(grid, { ...body, x: body.x + 1, width }, lines, start + (ctx.scroll?.offset ?? 0), theme);
  if (ctx.scroll) Object.assign(ctx.scroll, { offset: clampedOffset - start, minOffset: -start, maxOffset: maxOffset - start, rows: body.height });
}
