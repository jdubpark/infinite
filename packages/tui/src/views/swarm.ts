import { AGENT_STATES, STAGES, STAGE_LABEL, STATE_LABEL, STATE_MARK, areaOf, areaOfOwned, usablePath, type Agent, type AgentState } from "@infinite/attention/swarm";
import {
  Attr,
  drawBox,
  drawRule,
  drawText,
  fillRect,
  mergeStyle,
  stringWidth,
  truncateWidth,
  wrapWidth,
  type CellGrid,
  type Rect,
  type Style,
} from "../render/cell.js";
import { insetRect, splitVertical } from "../render/layout.js";
import type { SwarmSubView } from "../state/types.js";
import { formatAgentState } from "../theme/tokens.js";
import { drawDetailNotice, drawScrolledPane, makeTextLine, pendingText, type InspectorRenderContext } from "./inspector-helpers.js";
import { quietRuns, selectedSwarmRow, swarmRows, type SwarmContext, type SwarmRow } from "./swarm-rows.js";
import {
  clampScrollOffset,
  dimStyleIfStale,
  drawSplitRow,
  formatMeasuredCost,
  isVisuallyStale,
  sanitizeInlineText,
} from "./view-types.js";

interface SwarmFrame {
  readonly grid: CellGrid;
  readonly ctx: InspectorRenderContext;
  readonly rows: readonly SwarmRow[] | undefined;
  readonly selected: SwarmRow | undefined;
  readonly waitsOn: string | undefined;
  readonly tone: (style: Style) => Style;
}

const TABS: readonly { readonly id: SwarmSubView; readonly label: string }[] = [
  { id: "lanes", label: "Lanes" },
  { id: "wall", label: "Wall" },
  { id: "areas", label: "Areas" },
];
const LINKS = [
  { kind: "planned", mark: "╌", style: "muted" },
  { kind: "read", mark: "·", style: "base" },
  { kind: "edit", mark: "─", style: "accent" },
  { kind: "integrated", mark: "━", style: "working" },
] as const;
type LinkKind = typeof LINKS[number]["kind"];

function costWords(costUsd: number | undefined, unmeasured: number): string {
  const cost = formatMeasuredCost(costUsd, unmeasured);
  if (cost === "—") return "cost not measured";
  return unmeasured > 0 ? `${cost} (${unmeasured} not measured)` : cost;
}

function agentFlags(agents: readonly Agent[]): string[] {
  return [
    agents.some(agent => agent.stalled) ? "stall" : "",
    agents.some(agent => agent.spinnerOnly) ? "spin" : "",
    agents.some(agent => agent.limited) ? "lim" : "",
  ].filter(Boolean);
}

function stateStyle(state: AgentState, { ctx, tone }: SwarmFrame): Style {
  return tone(formatAgentState(state, ctx.theme).style);
}

function drawHeader(frame: SwarmFrame, rect: Rect): void {
  const { grid, ctx: { state, theme }, rows, tone } = frame;
  const rail = tone(theme.styles.rail);
  const muted = tone(mergeStyle(rail, { fg: theme.colors.mutedInk }));
  const active = tone(mergeStyle(rail, {
    fg: theme.colors.accent,
    attrs: theme.colorEnabled ? Attr.Bold | Attr.Underline : Attr.Bold | Attr.Inverse,
  }));
  fillRect(grid, rect, rail);
  const right = rect.x + rect.width - 1;
  let x = rect.x + 1;
  for (const { id, label } of TABS) {
    x += drawText(grid, x, rect.y, `[${label}]`, state.swarm.subView === id ? active : muted, Math.max(0, right - x)) + 1;
  }
  if (!rows || right <= x) return;
  const tops = rows.filter(row => !rows.some(other => other.key === row.parent));
  const measured = tops.flatMap(row => row.costUsd ?? []);
  const waiting = rows.reduce((sum, row) => sum + row.waiting, 0);
  const text = truncateWidth([
    `agents ${rows.reduce((sum, row) => sum + row.agents.length, 0)}`,
    waiting > 0 ? `${waiting} waiting on ${frame.waitsOn}` : "",
    rows.length > 0 ? costWords(
      measured.length > 0 ? measured.reduce((sum, cost) => sum + cost, 0) : undefined,
      tops.reduce((sum, row) => sum + row.unmeasured, 0),
    ) : "",
  ].filter(Boolean).join(" · "), right - x);
  drawText(grid, right - stringWidth(text), rect.y, text, muted);
}

function drawMarks(frame: SwarmFrame, x: number, y: number, agents: readonly Agent[], width: number, row: Style): void {
  const { grid, ctx: { theme } } = frame;
  const shown = agents.length > width ? agents.slice(0, width - 1) : agents;
  shown.forEach((agent, index) => {
    drawText(grid, x + index, y, STATE_MARK[agent.state].mark, mergeStyle(stateStyle(agent.state, frame), { bg: row.bg }), 1);
  });
  if (shown.length < agents.length) drawText(grid, x + shown.length, y, "+", mergeStyle(row, { fg: theme.colors.mutedInk }), 1);
}

function drawLanes(frame: SwarmFrame, rect: Rect, rows: readonly SwarmRow[], quiet: number): void {
  const { grid, ctx: { theme }, selected, tone } = frame;
  const base = tone(theme.styles.base);
  const muted = tone(theme.styles.muted);
  const heading = tone(theme.styles.heading);
  const x = rect.x + 1;
  const width = Math.max(0, rect.width - 2);
  const compact = width < 100;
  const stageWidth = compact ? 3 : 7;
  const rightWidth = compact ? Math.min(18, Math.max(12, Math.floor(width * 0.26))) : 28;
  const titleWidth = Math.max(10, width - stageWidth * STAGES.length - rightWidth - 2);
  const stagesX = x + titleWidth + 1;
  const rightX = stagesX + stageWidth * STAGES.length + 1;
  const rightSpace = Math.max(0, x + width - rightX);

  drawText(grid, x, rect.y, "UNIT", heading, titleWidth);
  STAGES.forEach((stage, index) => {
    const label = STAGE_LABEL[stage].toUpperCase();
    drawText(grid, stagesX + index * stageWidth, rect.y, compact ? label.slice(0, 2) : label, heading, stageWidth);
  });
  drawText(grid, rightX, rect.y, truncateWidth("WAITS / COST", rightSpace), heading, rightSpace);
  drawRule(grid, x, rect.y + 1, width, tone(theme.styles.rule), "horizontal");

  const top = rect.y + 2;
  const space = Math.max(0, rect.height - 2);
  const visible = quiet > 0 ? Math.max(1, space - 1) : space;
  const offset = clampScrollOffset(selected ? rows.indexOf(selected) : 0, rows.length, visible);
  const shown = rows.slice(offset, offset + visible);
  shown.forEach((row, index) => {
    const y = top + index;
    const isSelected = row === selected;
    const style = isSelected ? tone(theme.styles.selected) : base;
    fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, style);
    const unstaged = row.agents.filter(agent => !agent.stage);
    const marksWidth = Math.min(unstaged.length, Math.floor(titleWidth / 2));
    const title = `${isSelected ? theme.selectedMarker : " "} ${row.parent ? "  " : ""}${sanitizeInlineText(row.title)}`;
    const titleSpace = titleWidth - (marksWidth > 0 ? marksWidth + 1 : 0);
    const drawn = drawText(grid, x, y, truncateWidth(title, titleSpace), isSelected ? mergeStyle(style, { attrs: style.attrs | Attr.Bold }) : style, titleSpace);
    if (marksWidth > 0) drawMarks(frame, x + drawn + 1, y, unstaged, marksWidth, style);
    STAGES.forEach((stage, column) => {
      const agents = row.agents.filter(agent => agent.stage === stage);
      const cell = stagesX + column * stageWidth;
      if (agents.length > 0) drawMarks(frame, cell, y, agents, stageWidth - 1, style);
      else if (row.unit?.active === stage) drawText(grid, cell, y, "-", mergeStyle(style, { fg: theme.colors.mutedInk }), 1);
    });
    const flags = agentFlags(row.agents);
    const facts = [
      row.waiting > 0 ? `${row.waiting} wait${row.waiting === 1 ? "" : "s"}` : "",
      formatMeasuredCost(row.costUsd, row.unmeasured),
      ...flags,
      row.unit?.active || (!row.unit && row.agents.length > 0) ? "" : row.detail.replace(/^mission, /, ""),
    ].filter(Boolean).join(" ");
    const hot = row.waiting > 0 || flags.length > 0;
    drawText(grid, rightX, y, truncateWidth(facts, rightSpace), hot
      ? tone(mergeStyle(style, { fg: theme.colors.needsYou, attrs: Attr.Bold }))
      : mergeStyle(style, { fg: theme.colors.mutedInk }), rightSpace);
  });
  const below = rows.length === 0 ? ["No active swarms recorded."] : [];
  if (quiet > 0) below.push(`${STATE_MARK.stopped.mark} Quiet (${quiet} ${quiet === 1 ? "run" : "runs"} collapsed)`);
  below.slice(0, space - shown.length).forEach((text, index) => drawText(grid, x, top + shown.length + index, truncateWidth(text, width), muted, width));
}

function drawHidden({ grid, ctx: { theme }, tone }: SwarmFrame, x: number, y: number, width: number, above: number, below: number, unit: string, note = ""): void {
  const text = [note, above > 0 ? `${above} ${unit} above` : "", below > 0 ? `${below} ${unit} below` : ""].filter(Boolean).join(" · ");
  if (text) drawText(grid, x, y, truncateWidth(`${text} · Page Up / Page Down `, width), tone(theme.styles.needsYou), width);
}

function drawWall(frame: SwarmFrame, rect: Rect, rows: readonly SwarmRow[]): void {
  const { grid, ctx, selected, tone } = frame;
  const { theme } = ctx;
  const base = tone(theme.styles.base);
  const muted = tone(theme.styles.muted);
  const width = Math.max(0, rect.width - 2);
  const tiles = rows.flatMap(row => row.agents.map(agent => ({ row, agent })));
  if (tiles.length === 0) {
    drawText(grid, rect.x + 1, rect.y, truncateWidth("No live agents in Wall view.", width), muted, width);
    return;
  }
  const columns = Math.max(1, Math.floor((width + 1) / 32));
  const tileWidth = Math.floor((width + 1) / columns) - 1;
  const tileHeight = 5;
  const lines = Math.ceil(tiles.length / columns);
  if (rect.height < tileHeight) return;
  const visible = Math.max(1, Math.floor((rect.height - (lines * tileHeight > rect.height ? 1 : 0)) / tileHeight));
  const start = clampScrollOffset(Math.floor(Math.max(0, tiles.findIndex(tile => tile.row === selected)) / columns), lines, visible);
  const maxOffset = Math.max(0, lines - visible) - start, scrolled = Math.max(-start, Math.min(maxOffset, ctx.scroll?.offset ?? 0));
  if (ctx.scroll) Object.assign(ctx.scroll, { offset: scrolled, minOffset: -start, maxOffset, rows: visible });
  const offset = (start + scrolled) * columns, end = offset + visible * columns;
  if (rect.height > visible * tileHeight) drawHidden(frame, rect.x + 1, rect.y + rect.height - 1, width, offset, tiles.length - end, "agents");
  tiles.slice(offset, end).forEach(({ row, agent }, index) => {
    const tile = {
      x: rect.x + 1 + (index % columns) * (tileWidth + 1), y: rect.y + Math.floor(index / columns) * tileHeight, width: tileWidth, height: tileHeight,
    };
    const isSelected = row === selected;
    const name = [agent.role, agent.provider, agent.model].filter(Boolean).join(" · ");
    drawBox(grid, tile, {
      style: tone(isSelected ? theme.styles.accent : theme.styles.rule),
      border: "single",
      title: `${isSelected ? theme.selectedMarker : ""}${sanitizeInlineText(name)}`,
      titleStyle: isSelected ? tone(theme.styles.heading) : muted,
      fillStyle: base,
    });
    const inner = insetRect(tile, 1);
    const flags = [...agentFlags([agent]), agent.earlier ? "earlier" : ""].filter(Boolean).join(" ");
    drawSplitRow(grid, inner, inner.y, formatAgentState(agent.state, theme).text, stateStyle(agent.state, frame), flags, tone(theme.styles.needsYou), base);
    drawSplitRow(grid, inner, inner.y + 1, agent.title, base, agent.costUsd === undefined ? "not measured" : formatMeasuredCost(agent.costUsd, agent.unmeasured), muted, base);
    drawSplitRow(grid, inner, inner.y + 2, `tool: ${agent.tool ?? "—"}`, agent.tool ? base : muted, agent.stage ? STAGE_LABEL[agent.stage] : "", muted, base);
  });
}

function codeAreas(rows: readonly SwarmRow[], context: SwarmContext | undefined) {
  const areas = new Map<string, Record<LinkKind, Map<string, string>>>();
  const silent: string[] = [], unread: string[] = [];
  for (const { unit, title, agents } of rows) {
    for (const agent of agents) {
      if (!agent.projectId) continue;
      const name = sanitizeInlineText(`${agent.role} ${agent.title}${unit ? ` (${title})` : ""}`);
      const mapped = context?.areas[agent.projectId];
      const link = (kind: LinkKind, path: string) => {
        if (!usablePath(path)) return;
        const area = `${agent.projectId} › ${kind === "planned" ? areaOfOwned(path, mapped) : areaOf(path, mapped)}`;
        const links = areas.get(area) ?? { planned: new Map(), read: new Map(), edit: new Map(), integrated: new Map() };
        links[kind].set(agent.id, name);
        areas.set(area, links);
      };
      for (const task of unit?.tasks.filter(item => item.memberId === agent.id) ?? []) {
        for (const path of task.paths) link("planned", path);
        for (const path of task.changedPaths?.paths ?? []) link("integrated", path);
      }
      const observed = context?.touches[agent.sessionId ?? agent.id];
      if (!observed?.complete) unread.push(name);
      else if (!observed.observable) silent.push(name);
      for (const file of observed?.files ?? []) {
        if (file.reads > 0) link("read", file.path);
        if (file.edits > 0) link("edit", file.path);
      }
    }
  }
  const touching = (links: Record<LinkKind, Map<string, string>>) => new Set(LINKS.flatMap(({ kind }) => [...links[kind].keys()])).size;
  return { areas: [...areas].sort((a, b) => touching(b[1]) - touching(a[1]) || a[0].localeCompare(b[0])), silent, unread };
}

function drawAreas(frame: SwarmFrame, rect: Rect, rows: readonly SwarmRow[]): void {
  const { grid, ctx, tone } = frame;
  const { theme } = ctx;
  const context = ctx.inspectorData?.swarm?.context, { areas, silent, unread } = codeAreas(rows, context);
  const x = rect.x + 1;
  const width = Math.max(0, rect.width - 2);
  const muted = tone(theme.styles.muted);
  const warning = tone(theme.styles.needsYou);
  const lines = [
    ...(context?.problem ? [{ text: `Could not read every source: ${sanitizeInlineText(context.problem)}`, style: warning }] : []),
    ...(unread.length > 0 ? [{ text: `not fully read: ${unread.length} · ${unread.join(", ")}`, style: warning }] : []),
    ...(silent.length > 0 ? [{ text: `no signal: ${silent.length} · ${silent.join(", ")}`, style: warning }] : []),
    ...(areas.length + unread.length === 0 ? [{ text: "No planned or observed file activity yet.", style: muted }] : []),
    ...areas.flatMap(([area, links]) => [
      { text: sanitizeInlineText(area), style: tone(theme.styles.heading) },
      ...LINKS.filter(({ kind }) => links[kind].size > 0).map(({ kind, mark, style }) => ({
        text: `  ${mark} ${`${kind}:`.padEnd(12)}${[...links[kind].values()].join(", ")}`, style: tone(theme.styles[style]),
      })),
    ]),
  ].flatMap(({ text, style }) => wrapWidth(text, width - 1).map(part => makeTextLine(part, style)));
  drawText(grid, x, rect.y, truncateWidth(`Links: ${LINKS.map(({ kind, mark }) => `${mark} ${kind}`).join("   ")}`, width), muted, width);
  drawRule(grid, x, rect.y + 1, width, tone(theme.styles.rule), "horizontal");
  const pane = { x, y: rect.y + 2, width, height: Math.max(0, rect.height - 2) };
  drawScrolledPane(grid, pane, lines, ctx);
  const above = ctx.scroll?.offset ?? 0;
  drawHidden(frame, x, rect.y + 1, width, above, lines.length - above - pane.height, "lines", above > 0 && unread.length > 0 ? `${unread.length} not fully read` : "");
}

function drawLegend(frame: SwarmFrame, rect: Rect): void {
  const { grid, ctx: { theme }, rows, tone } = frame;
  const rail = tone(theme.styles.rail);
  fillRect(grid, rect, rail);
  const right = rect.x + rect.width - 1;
  let x = rect.x + 1;
  const narrow = rect.width < 84;
  for (const state of AGENT_STATES) {
    if (narrow && rows && !rows.some(row => row.agents.some(agent => agent.state === state))) continue;
    const text = truncateWidth(`${STATE_MARK[state].mark}${narrow ? "" : " "}${STATE_LABEL[state]}`, Math.max(0, right - x));
    x += drawText(grid, x, rect.y, text, mergeStyle(stateStyle(state, frame), { bg: rail.bg })) + 1;
  }
}

function drawInspector(frame: SwarmFrame, rect: Rect): void {
  const { grid, ctx, rows, selected, tone } = frame;
  const { theme } = ctx;
  fillRect(grid, rect, tone(theme.styles.base));
  drawRule(grid, rect.x, rect.y, rect.width, tone(theme.styles.rule), "horizontal");
  const width = Math.max(1, rect.width - 2);
  const flags = agentFlags(selected?.agents ?? []);
  const unit = selected?.unit;
  const facts = selected ? [
    `INSPECT · ${selected.title} (${selected.detail})`,
    selected.waiting > 0 ? `${selected.waiting} waiting on ${frame.waitsOn}` : "",
    selected.note ?? "",
    unit?.active ? `stage ${STAGE_LABEL[unit.active]}` : unit ? `reached ${STAGE_LABEL[unit.reached]}` : "",
    ...flags,
    selected.target.kind === "goal" ? "" : costWords(selected.costUsd, selected.unmeasured),
  ] : [`INSPECT · ${rows ? "No live swarms active" : pendingText(ctx)}`];
  const hot = (selected?.waiting ?? 0) > 0 || flags.length > 0;
  const lines = wrapWidth(sanitizeInlineText(facts.filter(Boolean).join(" · ")), width);
  const room = Math.max(1, rect.height - 2);
  const shown = lines.length > room ? [...lines.slice(0, room - 1), truncateWidth(lines.slice(room - 1).join(" "), width)] : lines;
  shown.forEach((text, index) => drawText(grid, rect.x + 1, rect.y + 1 + index, text, tone(hot ? theme.styles.needsYou : theme.styles.heading), width));
  if (rect.height < 3) return;
  const opens = selected && (selected.target.ids.length > 1 ? "Sessions List" : { team: "Team", mission: "Mission", goal: "Goal", session: "Session" }[selected.target.kind]);
  const hint = `${opens ? `[Enter] Open ${opens}   ` : ""}[v] Switch Lanes / Wall / Areas   [j/k] Select`;
  drawText(grid, rect.x + 1, rect.y + rect.height - 1, truncateWidth(hint, width), tone(theme.styles.muted), width);
}

export function renderSwarmView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { state, theme } = ctx;
  const stale = isVisuallyStale(state);
  const tone = (style: Style) => dimStyleIfStale(style, theme, stale);
  const model = ctx.inspectorData?.swarm?.model;
  const rows = model && swarmRows(state, model);
  const frame: SwarmFrame = { grid, ctx, rows, selected: rows && selectedSwarmRow(state, rows), waitsOn: model?.waitsOn, tone };
  const body = drawDetailNotice(grid, rect, ctx);
  const [header, canvas, legend, inspector] = splitVertical(body, [
    { kind: "fixed", value: 1 },
    { kind: "fill", min: 1 },
    { kind: "fixed", value: body.height >= 4 ? 1 : 0 },
    { kind: "fixed", value: body.height >= 14 ? 4 : body.height >= 8 ? 3 : body.height >= 5 ? 2 : 0 },
  ]);
  drawHeader(frame, header!);
  fillRect(grid, canvas!, tone(theme.styles.base));
  if (!rows) drawText(grid, canvas!.x + 1, canvas!.y, pendingText(ctx), tone(theme.styles.muted), canvas!.width - 2);
  else if (state.swarm.subView === "wall") drawWall(frame, canvas!, rows);
  else if (state.swarm.subView === "areas") drawAreas(frame, canvas!, rows);
  else drawLanes(frame, canvas!, rows, quietRuns(state, model));
  if (legend!.height > 0) drawLegend(frame, legend!);
  if (inspector!.height > 0) drawInspector(frame, inspector!);
}
