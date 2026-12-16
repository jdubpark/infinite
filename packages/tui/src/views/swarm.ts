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
  type Rect,
  type Style,
} from "../render/cell.js";
import { insetRect, splitVertical } from "../render/layout.js";
import {
  AGENT_STATE_MARKS,
  formatAgentState,
  type AgentState,
} from "../theme/tokens.js";
import type { SwarmSubView } from "../state/types.js";
import {
  SWARM_STAGE_LABELS,
  SWARM_STAGE_ORDER,
  clampScrollOffset,
  dimStyleIfStale,
  formatMeasuredCost,
  inferAgentStateFromStatus,
  inferStageFromStatus,
  isVisuallyStale,
  sanitizeInlineText,
  type SwarmAgentView,
  type SwarmCodeAreaLink,
  type SwarmCodeAreaView,
  type SwarmRenderData,
  type SwarmStageId,
  type SwarmUnitView,
  type ViewRenderContext,
} from "./view-types.js";

const SPARKLINE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

const LEGEND_STATES: readonly { readonly state: AgentState; readonly compact: string }[] = [
  { state: "needs-you", compact: "needs" },
  { state: "in-review", compact: "rev" },
  { state: "working", compact: "work" },
  { state: "waiting", compact: "wait" },
  { state: "queued", compact: "queue" },
  { state: "reported", compact: "rpt" },
  { state: "stopped", compact: "stop" },
  { state: "fault", compact: "fault" },
];

export function renderSparkline(buckets: readonly number[] | undefined, width = 10): string {
  const safeW = Math.max(1, Math.trunc(width));
  if (!buckets || buckets.length === 0) {
    return SPARKLINE_BLOCKS[0].repeat(safeW);
  }
  const tail = buckets.slice(-safeW);
  const maxVal = tail.reduce((acc, v) => Math.max(acc, Number.isFinite(v) ? v : 0), 0);
  const padCount = Math.max(0, safeW - tail.length);
  let out = SPARKLINE_BLOCKS[0].repeat(padCount);
  for (const raw of tail) {
    const value = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (value === 0 || maxVal <= 0) {
      out += SPARKLINE_BLOCKS[0];
    } else {
      const scaled = Math.min(7, Math.max(1, Math.round((value / maxVal) * 7)));
      out += SPARKLINE_BLOCKS[scaled]!;
    }
  }
  return out;
}

function shortModelLabel(model: string | undefined, provider: string): string {
  const source = sanitizeInlineText(model ?? provider);
  const first = source.split(/\s+/)[0] ?? provider;
  return first.toLowerCase().slice(0, 10);
}

function deriveSwarmDataFromState(ctx: ViewRenderContext): SwarmRenderData {
  if (ctx.swarmData) return ctx.swarmData;
  const { state } = ctx;
  const units: SwarmUnitView[] = [];
  const filterId = state.board.projectFilterId;

  const boardItems = filterId
    ? state.board.snapshot.items.filter(item => item.groupId === filterId)
    : state.board.snapshot.items;

  for (const item of boardItems) {
    if (item.kind !== "team" && item.kind !== "mission") continue;
    const identity = `${item.kind}:${item.id}`;
    const meta = ctx.boardMeta?.get(identity);
    const activeStage = meta?.activeStage ?? inferStageFromStatus(item.status) ?? "build";
    const agentState = inferAgentStateFromStatus(item.status, item.column);
    const matchingDecisions = state.decisions.decisions.filter(
      decision => decision.origin.id === item.id || decision.origin.team?.id === item.id,
    );
    const waitReasons = (meta?.waitReasons ?? []).map(summary => ({
      kind: "wait",
      summary,
    }));
    if (waitReasons.length === 0 && matchingDecisions.length > 0) {
      for (const decision of matchingDecisions) {
        const question = decision.kind === "session" ? decision.prompt.title : decision.decision.question;
        waitReasons.push({
          kind: "owner-decision",
          summary: sanitizeInlineText(question),
        });
      }
    }
    const agent: SwarmAgentView = {
      id: `${item.id}:lead`,
      unitKey: identity,
      role: item.kind === "mission" ? "MC" : "IM",
      stage: activeStage,
      state: matchingDecisions.length > 0 ? "needs-you" : agentState,
      title: item.title,
      provider: meta?.provider ?? "claude",
      observable: false,
      unmeasured: true,
      lastActivityAt: item.updatedAt,
    };
    units.push({
      key: identity,
      kind: item.kind,
      id: item.id,
      title: item.title,
      projectName: item.projectName,
      status: item.status,
      revision: meta?.revision,
      activeStage,
      reachedStage: meta?.reachedStage ?? activeStage,
      agents: [agent],
      waitReasons,
      waitingCount: meta?.waitingCount ?? waitReasons.length,
      unmeasured: 1,
      live: item.column !== "ended",
      updatedAt: item.updatedAt,
    });
  }

  const soloAgents: SwarmAgentView[] = state.sessions.items.map(session => {
    const hasPrompt = state.decisions.decisions.some(
      decision => decision.kind === "session" && decision.origin.id === session.id,
    );
    return {
      id: session.id,
      sessionId: session.id,
      unitKey: "solo",
      role: "SO",
      stage: "build",
      state: hasPrompt ? "needs-you" : inferAgentStateFromStatus(session.status),
      title: session.title,
      provider: session.provider,
      observable: session.provider === "claude" || session.provider === "codex",
      unmeasured: true,
    };
  });

  if (soloAgents.length > 0) {
    units.push({
      key: "solo",
      kind: "solo",
      id: "solo",
      title: "solo sessions",
      status: "running",
      activeStage: "build",
      agents: soloAgents,
      waitReasons: [],
      waitingCount: soloAgents.filter(agent => agent.state === "needs-you").length,
      unmeasured: soloAgents.length,
      live: true,
    });
  }

  const areaMap = new Map<string, SwarmCodeAreaLink[]>();
  for (const entry of state.teamView.entries) {
    const linkKind = entry.kind === "integration"
      ? "integrated"
      : entry.kind === "contract"
        ? "planned"
        : "edit";
    for (const rawPath of entry.paths) {
      const cleanPath = sanitizeInlineText(rawPath);
      if (cleanPath.length === 0) continue;
      const slashIdx = cleanPath.lastIndexOf("/");
      const dir = slashIdx > 0 ? cleanPath.slice(0, slashIdx) : ".";
      const list = areaMap.get(dir) ?? [];
      list.push({
        agentId: entry.authorMemberId ?? entry.author,
        agentRole: entry.authorRole ?? entry.author,
        unitTitle: entry.runId.slice(0, 8),
        kind: linkKind,
        observable: entry.authority === "receipt",
      });
      areaMap.set(dir, list);
    }
  }

  const areas: SwarmCodeAreaView[] = [...areaMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, links]) => ({ id, links }));

  return {
    units,
    areas,
    codeGraphOff: areas.length === 0,
  };
}

function filterSwarmUnits(units: readonly SwarmUnitView[], query: string): SwarmUnitView[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return [...units];
  return units.filter(unit => {
    if (unit.title.toLowerCase().includes(normalized)) return true;
    if (unit.status.toLowerCase().includes(normalized)) return true;
    if (unit.projectName?.toLowerCase().includes(normalized)) return true;
    return unit.agents.some(
      agent =>
        agent.title.toLowerCase().includes(normalized)
        || agent.role.toLowerCase().includes(normalized)
        || (agent.tool?.toLowerCase().includes(normalized) ?? false),
    );
  });
}

function unitHasFlag(unit: SwarmUnitView, flag: "stalled" | "spinnerOnly" | "limited"): boolean {
  return unit.agents.some(agent => Boolean(agent[flag]));
}

function formatAgentFlags(agent: SwarmAgentView): string[] {
  const flags: string[] = [];
  if (agent.stalled) flags.push("stall");
  if (agent.spinnerOnly) flags.push("spin");
  if (agent.limited) flags.push("lim");
  if (agent.earlier) flags.push("earlier");
  return flags;
}

function formatUnitFlags(unit: SwarmUnitView): string[] {
  const flags: string[] = [];
  if (unitHasFlag(unit, "stalled")) flags.push("stall");
  if (unitHasFlag(unit, "spinnerOnly")) flags.push("spin");
  if (unitHasFlag(unit, "limited")) flags.push("lim");
  return flags;
}

function styleForAgentState(state: AgentState, ctx: ViewRenderContext, stale: boolean): Style {
  const formatted = formatAgentState(state, ctx.theme);
  return dimStyleIfStale(formatted.style, ctx.theme, stale);
}

function renderSwarmHeader(
  grid: CellGrid,
  rect: Rect,
  data: SwarmRenderData,
  units: readonly SwarmUnitView[],
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  const { state, theme } = ctx;
  const railStyle = dimStyleIfStale(theme.styles.rail, theme, stale);
  fillRect(grid, rect, railStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0) return;

  const tabs: readonly { id: SwarmSubView; label: string }[] = [
    { id: "lanes", label: "Lanes" },
    { id: "wall", label: "Wall" },
    { id: "areas", label: "Areas" },
  ];

  let x = innerX;
  for (const tab of tabs) {
    const active = state.swarm.subView === tab.id;
    const text = `[${tab.label}]`;
    const tabStyle = active
      ? dimStyleIfStale(
          mergeStyle(railStyle, {
            fg: theme.colors.accent,
            attrs: theme.colorEnabled ? Attr.Bold | Attr.Underline : Attr.Bold | Attr.Inverse,
          }),
          theme,
          stale,
        )
      : dimStyleIfStale(mergeStyle(railStyle, { fg: theme.colors.mutedInk }), theme, stale);
    const w = drawText(grid, x, rect.y, text, tabStyle, Math.max(0, innerX + innerW - x));
    x += w + 1;
  }

  const liveUnits = units.filter(unit => unit.live);
  const liveAgents = liveUnits.flatMap(unit => unit.agents);
  const needsCount = liveAgents.filter(agent => agent.state === "needs-you").length;
  let totalCost = 0;
  let hasMeasured = false;
  let unmeasuredCount = 0;
  for (const unit of liveUnits) {
    if (unit.costUsd !== undefined && Number.isFinite(unit.costUsd)) {
      totalCost += unit.costUsd;
      hasMeasured = true;
    }
    unmeasuredCount += unit.unmeasured ?? 0;
  }
  const costLabel = formatMeasuredCost(hasMeasured ? totalCost : undefined, unmeasuredCount);

  const rightParts: string[] = [];
  if (state.swarm.filterQuery.trim().length > 0) {
    rightParts.push(`filter:${sanitizeInlineText(state.swarm.filterQuery)}`);
  }
  if (data.contextStale) {
    rightParts.push("context stale");
  }
  if (state.swarm.subView === "areas" && data.codeGraphOff) {
    rightParts.push("code graph off");
  }
  rightParts.push(`agents ${liveAgents.length}`);
  if (needsCount > 0) rightParts.push(`needs ${needsCount}`);
  rightParts.push(costLabel);
  const rightText = rightParts.join(" · ");
  const remaining = Math.max(0, innerX + innerW - x - 1);
  if (remaining > 0) {
    const clipped = truncateWidth(rightText, remaining);
    const rw = stringWidth(clipped);
    drawText(
      grid,
      innerX + innerW - rw,
      rect.y,
      clipped,
      dimStyleIfStale(mergeStyle(railStyle, { fg: theme.colors.mutedInk }), theme, stale),
      rw,
    );
  }
}

function renderLanesSubView(
  grid: CellGrid,
  rect: Rect,
  units: readonly SwarmUnitView[],
  selectedKey: string | null,
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  const { theme } = ctx;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);
  fillRect(grid, rect, baseStyle);

  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  const compactStages = innerW < 80;
  const stageColW = compactStages ? 3 : 6;
  const stagesTotalW = stageColW * SWARM_STAGE_ORDER.length;
  const rightColW = compactStages
    ? Math.min(18, Math.max(12, Math.floor(innerW * 0.26)))
    : Math.min(28, Math.max(15, Math.floor(innerW * 0.2)));
  const titleColW = Math.max(10, innerW - stagesTotalW - rightColW - 2);
  const stagesStartX = innerX + titleColW + 1;
  const rightStartX = stagesStartX + stagesTotalW + 1;

  drawText(grid, innerX, rect.y, truncateWidth("UNIT", titleColW), headingStyle, titleColW);
  for (let i = 0; i < SWARM_STAGE_ORDER.length; i += 1) {
    const stage = SWARM_STAGE_ORDER[i]!;
    const label = compactStages ? SWARM_STAGE_LABELS[stage].compact : SWARM_STAGE_LABELS[stage].full;
    drawText(grid, stagesStartX + i * stageColW, rect.y, label.padEnd(stageColW, " "), headingStyle, stageColW);
  }
  if (rightStartX < innerX + innerW) {
    const avail = innerX + innerW - rightStartX;
    drawText(grid, rightStartX, rect.y, truncateWidth("WAITS / COST", avail), headingStyle, avail);
  }

  if (rect.height <= 1) return;
  drawRule(grid, innerX, rect.y + 1, innerW, dimStyleIfStale(theme.styles.rule, theme, stale), "horizontal");
  if (rect.height <= 2) return;

  const liveUnits = units.filter(unit => unit.live);
  const quietUnits = units.filter(unit => !unit.live);
  const bodyTop = rect.y + 2;
  const bodyRows = rect.height - 2;

  if (liveUnits.length === 0 && quietUnits.length === 0) {
    drawText(grid, innerX, bodyTop, truncateWidth("No active swarms recorded.", innerW), mutedStyle, innerW);
    return;
  }

  const selectedIdx = Math.max(0, liveUnits.findIndex(unit => unit.key === selectedKey));
  const maxLiveRows = quietUnits.length > 0 ? Math.max(1, bodyRows - 1) : bodyRows;
  const scrollOffset = clampScrollOffset(selectedIdx, liveUnits.length, maxLiveRows);

  let rowCursor = 0;
  for (let i = 0; i < maxLiveRows && scrollOffset + i < liveUnits.length; i += 1) {
    const unit = liveUnits[scrollOffset + i]!;
    const y = bodyTop + rowCursor;
    rowCursor += 1;
    const isSelected = unit.key === selectedKey;
    const rowBg = isSelected ? dimStyleIfStale(theme.styles.selected, theme, stale) : baseStyle;
    fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, rowBg);

    const marker = isSelected ? `${theme.selectedMarker} ` : "  ";
    const titleStyle = isSelected
      ? mergeStyle(rowBg, { attrs: rowBg.attrs | (stale ? Attr.Dim : Attr.Bold) })
      : rowBg;
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(`${marker}${sanitizeInlineText(unit.title)}`, titleColW),
      titleStyle,
      titleColW,
    );

    const agentsByStage = new Map<SwarmStageId, SwarmAgentView[]>();
    for (const agent of unit.agents) {
      const stage = agent.stage ?? unit.activeStage ?? "build";
      const list = agentsByStage.get(stage) ?? [];
      list.push(agent);
      agentsByStage.set(stage, list);
    }

    for (let s = 0; s < SWARM_STAGE_ORDER.length; s += 1) {
      const stage = SWARM_STAGE_ORDER[s]!;
      const colX = stagesStartX + s * stageColW;
      const stageAgents = agentsByStage.get(stage) ?? [];
      if (stageAgents.length === 0) {
        const dot = unit.activeStage === stage ? "·" : " ";
        drawText(grid, colX, y, dot, mergeStyle(rowBg, { fg: theme.colors.mutedInk, attrs: stale ? Attr.Dim : rowBg.attrs }), stageColW);
        continue;
      }
      let gx = colX;
      const maxMarks = Math.max(1, stageColW - 1);
      for (let a = 0; a < Math.min(stageAgents.length, maxMarks); a += 1) {
        const agent = stageAgents[a]!;
        const mark = AGENT_STATE_MARKS[agent.state];
        const markStyle = mergeStyle(styleForAgentState(agent.state, ctx, stale), { bg: rowBg.bg });
        drawText(grid, gx, y, mark.glyph, markStyle, 1);
        gx += 1;
      }
      if (stageAgents.length > maxMarks && gx < colX + stageColW) {
        drawText(grid, gx, y, "+", mergeStyle(rowBg, { fg: theme.colors.mutedInk }), 1);
      }
    }

    if (rightStartX < innerX + innerW) {
      const rightAvail = innerX + innerW - rightStartX;
      const waitCount = unit.waitingCount ?? unit.waitReasons.length;
      const parts: string[] = [];
      if (waitCount > 0) {
        parts.push(waitCount === 1 ? "1 wait" : `${waitCount} waits`);
      }
      for (const flag of formatUnitFlags(unit)) {
        parts.push(flag);
      }
      parts.push(formatMeasuredCost(unit.costUsd, unit.unmeasured ?? 0));
      const rightStr = parts.join(" ");
      const hasWarning = waitCount > 0 || unitHasFlag(unit, "stalled") || unitHasFlag(unit, "spinnerOnly");
      const rightStyle = hasWarning
        ? dimStyleIfStale(mergeStyle(rowBg, { fg: theme.colors.needsYou, attrs: Attr.Bold }), theme, stale)
        : mergeStyle(rowBg, { fg: theme.colors.mutedInk, attrs: stale ? Attr.Dim : rowBg.attrs });
      drawText(grid, rightStartX, y, truncateWidth(rightStr, rightAvail), rightStyle, rightAvail);
    }
  }

  if (quietUnits.length > 0 && rowCursor < bodyRows) {
    drawText(
      grid,
      innerX,
      bodyTop + rowCursor,
      truncateWidth(`▪ Quiet (${quietUnits.length} settled runs collapsed)`, innerW),
      mutedStyle,
      innerW,
    );
  }
}

function renderWallSubView(
  grid: CellGrid,
  rect: Rect,
  units: readonly SwarmUnitView[],
  selectedKey: string | null,
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  const { theme } = ctx;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  fillRect(grid, rect, baseStyle);

  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW < 18 || rect.height < 5) return;

  const agents = units.filter(unit => unit.live).flatMap(unit =>
    unit.agents.map(agent => ({ unit, agent })),
  );
  if (agents.length === 0) {
    drawText(grid, innerX, rect.y, truncateWidth("No live agents in Wall view.", innerW), mutedStyle, innerW);
    return;
  }

  const tileWidth = innerW >= 112 ? 30 : innerW >= 56 ? 26 : innerW;
  const tileHeight = 5;
  const gapX = 1;
  const gapY = 0;
  const cols = Math.max(1, Math.floor((innerW + gapX) / (tileWidth + gapX)));
  const rowsVisible = Math.max(1, Math.floor((rect.height + gapY) / (tileHeight + gapY)));

  const selectedIdx = Math.max(
    0,
    agents.findIndex(item => item.agent.id === selectedKey || item.unit.key === selectedKey),
  );
  const selectedRow = Math.floor(selectedIdx / cols);
  const totalTileRows = Math.ceil(agents.length / cols);
  const rowScroll = clampScrollOffset(selectedRow, totalTileRows, rowsVisible);

  for (let r = 0; r < rowsVisible; r += 1) {
    const tileRow = rowScroll + r;
    if (tileRow >= totalTileRows) break;
    const tileY = rect.y + r * (tileHeight + gapY);
    if (tileY + tileHeight > rect.y + rect.height) break;

    for (let c = 0; c < cols; c += 1) {
      const idx = tileRow * cols + c;
      if (idx >= agents.length) break;
      const { unit, agent } = agents[idx]!;
      const tileX = innerX + c * (tileWidth + gapX);
      if (tileX + tileWidth > innerX + innerW) break;

      const isSelected = agent.id === selectedKey || unit.key === selectedKey;
      const borderStyle = isSelected
        ? dimStyleIfStale(theme.styles.accent, theme, stale)
        : dimStyleIfStale(theme.styles.rule, theme, stale);
      const modelShort = shortModelLabel(agent.model, agent.provider);
      const titlePrefix = isSelected ? `${theme.selectedMarker}` : "";
      const tileTitle = `${titlePrefix}${sanitizeInlineText(agent.role)} · ${modelShort}`;

      drawBox(grid, { x: tileX, y: tileY, width: tileWidth, height: tileHeight }, {
        style: borderStyle,
        border: "single",
        title: tileTitle,
        titleStyle: isSelected ? dimStyleIfStale(theme.styles.heading, theme, stale) : mutedStyle,
        fillStyle: baseStyle,
      });

      const inner = insetRect({ x: tileX, y: tileY, width: tileWidth, height: tileHeight }, 1);
      if (inner.width <= 0 || inner.height < 3) continue;

      const stateFmt = formatAgentState(agent.state, theme);
      const stateStyle = dimStyleIfStale(stateFmt.style, theme, stale);
      const flags = formatAgentFlags(agent);
      const flagText = flags.join(" ");
      const flagW = stringWidth(flagText);
      const stateBudget = Math.max(0, inner.width - (flagW > 0 ? flagW + 1 : 0));
      drawText(grid, inner.x, inner.y, truncateWidth(stateFmt.text, stateBudget), stateStyle, stateBudget);
      if (flagW > 0 && flagW < inner.width) {
        drawText(
          grid,
          inner.x + inner.width - flagW,
          inner.y,
          flagText,
          dimStyleIfStale(theme.styles.needsYou, theme, stale),
          flagW,
        );
      }

      const costText = formatMeasuredCost(agent.costUsd, agent.unmeasured ? 1 : 0);
      const costW = stringWidth(costText);
      const sparkW = Math.max(6, Math.min(12, inner.width - costW - 2));
      const spark = renderSparkline(agent.sparklineBuckets, sparkW);
      drawText(
        grid,
        inner.x,
        inner.y + 1,
        spark,
        dimStyleIfStale(theme.styles.accent, theme, stale),
        sparkW,
      );
      drawText(
        grid,
        inner.x + inner.width - costW,
        inner.y + 1,
        costText,
        mutedStyle,
        costW,
      );

      const toolText = agent.tool && agent.tool.trim().length > 0
        ? sanitizeInlineText(agent.tool)
        : "—";
      const toolLabel = `tool: ${toolText}`;
      drawText(
        grid,
        inner.x,
        inner.y + 2,
        truncateWidth(toolLabel, inner.width),
        agent.tool ? baseStyle : mutedStyle,
        inner.width,
      );
    }
  }
}

function renderAreasSubView(
  grid: CellGrid,
  rect: Rect,
  data: SwarmRenderData,
  units: readonly SwarmUnitView[],
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  const { theme } = ctx;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);
  const accentStyle = dimStyleIfStale(theme.styles.accent, theme, stale);
  const workingStyle = dimStyleIfStale(theme.styles.working, theme, stale);
  const warnStyle = dimStyleIfStale(theme.styles.needsYou, theme, stale);

  fillRect(grid, rect, baseStyle);
  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0 || rect.height <= 0) return;

  const allAgents = units.flatMap(unit => unit.agents);
  const noSignalAgents = allAgents.filter(agent => agent.observable === false);
  const noSignalSuffix = noSignalAgents.length > 0 ? ` · no signal: ${noSignalAgents.length}` : "";
  const linkLegend = `Links: ╌ planned   · read   ─ edit   ━ integrated${noSignalSuffix}`;
  drawText(grid, innerX, rect.y, truncateWidth(linkLegend, innerW), mutedStyle, innerW);

  if (rect.height <= 1) return;
  drawRule(grid, innerX, rect.y + 1, innerW, dimStyleIfStale(theme.styles.rule, theme, stale), "horizontal");
  if (rect.height <= 2) return;

  let y = rect.y + 2;
  const maxY = rect.y + rect.height;
  const areas = data.areas ?? [];

  if (areas.length === 0) {
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(
        data.codeGraphOff
          ? "Code graph off · no touched directory areas recorded yet."
          : "No touched directory areas recorded yet.",
        innerW,
      ),
      mutedStyle,
      innerW,
    );
    y += 1;
    if (noSignalAgents.length > 0 && y < maxY) {
      const names = noSignalAgents.map(agent => `${agent.role}:${sanitizeInlineText(agent.title)}`).join(", ");
      drawText(
        grid,
        innerX,
        y,
        truncateWidth(`no signal (hooks off or unobserved): ${names}`, innerW),
        warnStyle,
        innerW,
      );
    }
    return;
  }

  for (const area of areas) {
    if (y >= maxY) break;
    const metaSuffix = area.files !== undefined ? ` (${area.files} files)` : "";
    const projPrefix = area.projectName ? `${sanitizeInlineText(area.projectName)} › ` : "";
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(`${projPrefix}${sanitizeInlineText(area.id)}${metaSuffix}`, innerW),
      headingStyle,
      innerW,
    );
    y += 1;

    const planned = area.links.filter(link => link.kind === "planned");
    const reads = area.links.filter(link => link.kind === "read");
    const edits = area.links.filter(link => link.kind === "edit");
    const integrated = area.links.filter(link => link.kind === "integrated");

    const formatGroup = (links: readonly SwarmCodeAreaLink[]) =>
      links
        .map(link => `${sanitizeInlineText(link.agentRole)}(${sanitizeInlineText(link.unitTitle)})${link.observable ? "" : " [no signal]"}`)
        .join(", ");

    if (planned.length > 0 && y < maxY) {
      drawText(grid, innerX + 2, y, truncateWidth(`╌ planned:    ${formatGroup(planned)}`, innerW - 2), mutedStyle, innerW - 2);
      y += 1;
    }
    if (reads.length > 0 && y < maxY) {
      drawText(grid, innerX + 2, y, truncateWidth(`· read:       ${formatGroup(reads)}`, innerW - 2), baseStyle, innerW - 2);
      y += 1;
    }
    if (edits.length > 0 && y < maxY) {
      drawText(grid, innerX + 2, y, truncateWidth(`─ edit:       ${formatGroup(edits)}`, innerW - 2), accentStyle, innerW - 2);
      y += 1;
    }
    if (integrated.length > 0 && y < maxY) {
      drawText(grid, innerX + 2, y, truncateWidth(`━ integrated: ${formatGroup(integrated)}`, innerW - 2), workingStyle, innerW - 2);
      y += 1;
    }
  }

  if (noSignalAgents.length > 0 && y < maxY) {
    const summary = noSignalAgents
      .map(agent => `${sanitizeInlineText(agent.role)} ${sanitizeInlineText(agent.title)}`)
      .join(", ");
    drawText(
      grid,
      innerX,
      y,
      truncateWidth(`no signal: ${summary}`, innerW),
      warnStyle,
      innerW,
    );
  }
}

function renderLegendRow(grid: CellGrid, rect: Rect, ctx: ViewRenderContext, stale: boolean): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const railStyle = dimStyleIfStale(theme.styles.rail, theme, stale);
  fillRect(grid, rect, railStyle);

  const compact = rect.width < 92;
  let x = rect.x + 1;
  const rightEdge = rect.x + rect.width - 1;

  for (const item of LEGEND_STATES) {
    if (x >= rightEdge) break;
    const mark = AGENT_STATE_MARKS[item.state];
    const word = compact ? item.compact : mark.label;
    const token = `${mark.glyph} ${word}`;
    const remaining = rightEdge - x;
    if (stringWidth(token) > remaining) break;
    const st = mergeStyle(styleForAgentState(item.state, ctx, stale), { bg: railStyle.bg });
    const written = drawText(grid, x, rect.y, token, st, remaining);
    x += written + (compact ? 1 : 2);
  }
}

function renderInspectorStrip(
  grid: CellGrid,
  rect: Rect,
  units: readonly SwarmUnitView[],
  selectedKey: string | null,
  ctx: ViewRenderContext,
  stale: boolean,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const headingStyle = dimStyleIfStale(theme.styles.heading, theme, stale);
  const warnStyle = dimStyleIfStale(theme.styles.needsYou, theme, stale);

  fillRect(grid, rect, baseStyle);
  drawRule(grid, rect.x, rect.y, rect.width, dimStyleIfStale(theme.styles.rule, theme, stale), "horizontal");
  if (rect.height <= 1) return;

  const innerX = rect.x + 1;
  const innerW = Math.max(0, rect.width - 2);
  if (innerW === 0) return;

  let selectedAgent: { unit: SwarmUnitView; agent: SwarmAgentView } | undefined;
  let selectedUnit = units.find(unit => unit.key === selectedKey);
  if (!selectedUnit && selectedKey) {
    for (const unit of units) {
      const found = unit.agents.find(agent => agent.id === selectedKey);
      if (found) {
        selectedAgent = { unit, agent: found };
        break;
      }
    }
  }
  if (!selectedUnit && !selectedAgent) {
    selectedUnit = units.find(unit => unit.live) ?? units[0];
  }

  const line1Y = rect.y + 1;
  if (selectedAgent) {
    const { agent, unit } = selectedAgent;
    const stateText = formatAgentState(agent.state, theme).text;
    const flags = formatAgentFlags(agent);
    if (agent.observable === false) flags.push("no signal");
    const flagPart = flags.length > 0 ? ` · ${flags.join(" ")}` : "";
    const toolPart = agent.tool ? ` · tool: ${sanitizeInlineText(agent.tool)}` : "";
    const text = `INSPECT · ${sanitizeInlineText(agent.role)} ${sanitizeInlineText(agent.title)} (${sanitizeInlineText(unit.title)}) · ${stateText}${toolPart}${flagPart}`;
    drawText(grid, innerX, line1Y, truncateWidth(text, innerW), flags.length > 0 ? warnStyle : headingStyle, innerW);
  } else if (selectedUnit) {
    const waitCount = selectedUnit.waitingCount ?? selectedUnit.waitReasons.length;
    const topWait = selectedUnit.waitReasons[0]?.summary;
    const waitPart = waitCount > 0
      ? ` · wait ${waitCount}${topWait ? `: ${sanitizeInlineText(topWait)}` : ""}`
      : " · no active waits";
    const costPart = ` · ${formatMeasuredCost(selectedUnit.costUsd, selectedUnit.unmeasured ?? 0)}`;
    const flags = formatUnitFlags(selectedUnit);
    const flagPart = flags.length > 0 ? ` · ${flags.join(" ")}` : "";
    const text = `INSPECT · ${sanitizeInlineText(selectedUnit.title)} (${selectedUnit.status})${waitPart}${flagPart}${costPart}`;
    drawText(grid, innerX, line1Y, truncateWidth(text, innerW), waitCount > 0 || flags.length > 0 ? warnStyle : headingStyle, innerW);
  } else {
    drawText(grid, innerX, line1Y, truncateWidth("INSPECT · No live swarms active", innerW), mutedStyle, innerW);
  }

  if (rect.height >= 3) {
    const openHint = selectedUnit?.kind === "mission"
      ? "[Enter] Open Mission"
      : selectedUnit?.kind === "solo" || selectedAgent?.unit.kind === "solo"
        ? "[Enter] Open Session"
        : "[Enter] Open Team";
    const hintText = `${openHint}   [v] Switch Lanes / Wall / Areas   [j/k] Select`;
    drawText(grid, innerX, rect.y + 2, truncateWidth(hintText, innerW), mutedStyle, innerW);
  }
}

export function renderSwarmView(grid: CellGrid, rect: Rect, ctx: ViewRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const stale = isVisuallyStale(ctx.state);
  const data = deriveSwarmDataFromState(ctx);
  const units = filterSwarmUnits(data.units, ctx.state.swarm.filterQuery);
  const selectedKey = ctx.state.swarm.selectedUnitKey ?? units.find(unit => unit.live)?.key ?? units[0]?.key ?? null;

  const inspectorH = rect.height >= 8 ? 3 : rect.height >= 5 ? 2 : 0;
  const legendH = rect.height >= 4 ? 1 : 0;
  const headerH = 1;

  const [headerRect, canvasRect, legendRect, inspectorRect] = splitVertical(rect, [
    { kind: "fixed", value: headerH },
    { kind: "fill", min: 1 },
    { kind: "fixed", value: legendH },
    { kind: "fixed", value: inspectorH },
  ]);

  renderSwarmHeader(grid, headerRect!, data, units, ctx, stale);

  if (canvasRect!.height > 0) {
    if (ctx.state.swarm.subView === "wall") {
      renderWallSubView(grid, canvasRect!, units, selectedKey, ctx, stale);
    } else if (ctx.state.swarm.subView === "areas") {
      renderAreasSubView(grid, canvasRect!, data, units, ctx, stale);
    } else {
      renderLanesSubView(grid, canvasRect!, units, selectedKey, ctx, stale);
    }
  }

  if (legendRect!.height > 0) {
    renderLegendRow(grid, legendRect!, ctx, stale);
  }
  if (inspectorRect!.height > 0) {
    renderInspectorStrip(grid, inspectorRect!, units, selectedKey, ctx, stale);
  }
}
