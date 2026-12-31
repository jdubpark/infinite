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
import { insetRect } from "../render/layout.js";
import {
  DESTRUCTIVE_CONFIRM_PHRASE,
  decisionTargetKey,
  evaluateDecisionEligibility,
  isAcceptOptionRole,
  isDestructiveSessionDecision,
  isTerminalOnlyDecision,
  recommendationAnswers,
  selectableOptions,
} from "../state/decision-queue.js";
import { currentDeepView, topOverlay } from "../state/store.js";
import type { DeviceRole, OverlayState, WorkbenchState } from "../state/types.js";
import {
  TERMINAL_TOO_SMALL,
  clampScrollOffset,
  dimStyleIfStale,
  drawnCard,
  formatClockHHMM,
  formatCompactAge,
  isVisuallyStale,
  requestDetailRows,
  sanitizeInlineText,
  sanitizeMultilineText,
  type DecisionCard,
  type ViewRenderContext,
} from "./view-types.js";

export type SlashCommandCategory = "navigation" | "create" | "control" | "settings";

export interface SlashCommandSpec {
  readonly name: string;
  readonly syntax: string;
  readonly category: SlashCommandCategory;
  readonly description: string;
  readonly minRole: DeviceRole;
  readonly requiresFresh?: boolean;
}

export interface PaletteEntry {
  readonly id: string;
  readonly kind: "command" | "workspace" | "action" | "project" | "session" | "team" | "mission" | "goal" | "theme" | "file";
  readonly label: string;
  readonly syntax?: string;
  readonly description: string;
  readonly shortcut?: string;
  readonly category: string;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
  readonly insertText?: string;
}

const SLASH_COMMANDS: readonly SlashCommandSpec[] = Object.freeze([
  { name: "/board", syntax: "/board", category: "navigation", description: "Switch to Board workspace", minRole: "viewer" },
  { name: "/decisions", syntax: "/decisions", category: "navigation", description: "Switch to Unified Decision Queue", minRole: "viewer" },
  { name: "/swarm", syntax: "/swarm [lanes|wall|areas]", category: "navigation", description: "Switch to Swarm live view", minRole: "viewer" },
  { name: "/sessions", syntax: "/sessions", category: "navigation", description: "Switch to Sessions workspace", minRole: "viewer" },
  { name: "/system", syntax: "/system", category: "navigation", description: "Switch to System workspace", minRole: "viewer" },
  { name: "/usage", syntax: "/usage", category: "navigation", description: "Open System Usage & Cost tab", minRole: "viewer" },
  { name: "/resources", syntax: "/resources", category: "navigation", description: "Open System Resources tab", minRole: "viewer" },
  { name: "/permissions", syntax: "/permissions", category: "navigation", description: "Open Owner Permissions log", minRole: "owner" },
  { name: "/understand", syntax: "/understand", category: "navigation", description: "Open Workspace Understanding tab", minRole: "viewer" },
  { name: "/mission", syntax: "/mission <objective>", category: "create", description: "Start a new Mission in active project", minRole: "owner", requiresFresh: true },
  { name: "/team", syntax: "/team <objective>", category: "create", description: "Start a new Team run in active project", minRole: "owner", requiresFresh: true },
  { name: "/claude", syntax: "/claude [prompt]", category: "create", description: "Launch a Claude Code session", minRole: "owner", requiresFresh: true },
  { name: "/codex", syntax: "/codex [prompt]", category: "create", description: "Launch a Codex session", minRole: "owner", requiresFresh: true },
  { name: "/opencode", syntax: "/opencode [prompt]", category: "create", description: "Launch an OpenCode session", minRole: "owner", requiresFresh: true },
  { name: "/grok", syntax: "/grok [prompt]", category: "create", description: "Launch a Grok session", minRole: "owner", requiresFresh: true },
  { name: "/antigravity", syntax: "/antigravity [prompt]", category: "create", description: "Launch an Antigravity session", minRole: "owner", requiresFresh: true },
  { name: "/attach", syntax: "/attach [session-id]", category: "create", description: "Hand off TTY to full live PTY", minRole: "viewer" },
  { name: "/local-ui", syntax: "/local-ui [session-id]", category: "create", description: "Open native provider local UI", minRole: "viewer" },
  { name: "/resume", syntax: "/resume [id]", category: "control", description: "Resume a paused team, mission, goal, or session", minRole: "owner", requiresFresh: true },
  { name: "/steer", syntax: "/steer <direction>", category: "control", description: "Send steering direction to active target", minRole: "controller", requiresFresh: true },
  { name: "/pause", syntax: "/pause", category: "control", description: "Pause active team, mission, or goal", minRole: "owner", requiresFresh: true },
  { name: "/continue", syntax: "/continue", category: "control", description: "Continue active team run", minRole: "owner", requiresFresh: true },
  { name: "/cancel", syntax: "/cancel", category: "control", description: "Cancel active team, mission, or goal", minRole: "owner", requiresFresh: true },
  { name: "/extend", syntax: "/extend <minutes>", category: "control", description: "Extend mission deadline", minRole: "owner", requiresFresh: true },
  { name: "/pull", syntax: "/pull", category: "control", description: "Pull latest branch changes for team", minRole: "owner", requiresFresh: true },
  { name: "/brief", syntax: "/brief [refresh]", category: "control", description: "Open or refresh Jevcode repository brief", minRole: "viewer" },
  { name: "/halt", syntax: "/halt [engage|release]", category: "control", description: "Engage or release host or project halt", minRole: "owner", requiresFresh: true },
  { name: "/fuse", syntax: "/fuse [close]", category: "control", description: "Inspect spend fuse or close tripped fuse", minRole: "owner", requiresFresh: true },
  { name: "/theme", syntax: "/theme auto|paper|dark|ansi", category: "settings", description: "Switch TUI color theme", minRole: "viewer" },
  { name: "/mouse", syntax: "/mouse on|off", category: "settings", description: "Toggle SGR mouse capture", minRole: "viewer" },
  { name: "/pager", syntax: "/pager", category: "settings", description: "Open active transcript or entry in $PAGER", minRole: "viewer" },
  { name: "/copy", syntax: "/copy", category: "settings", description: "Copy active content or ID via OSC 52", minRole: "viewer" },
  { name: "/keys", syntax: "/keys", category: "settings", description: "Toggle contextual keybinding cheat sheet", minRole: "viewer" },
  { name: "/quit", syntax: "/quit", category: "settings", description: "Detach cleanly from the workbench", minRole: "viewer" },
]);

const ROLE_RANK: Readonly<Record<DeviceRole, number>> = {
  viewer: 0,
  controller: 1,
  owner: 2,
};

function checkRoleAndFreshness(
  role: DeviceRole,
  minRole: DeviceRole,
  requiresFresh: boolean,
  mutationsAllowed: boolean,
): { disabled: boolean; reason?: string } {
  if (ROLE_RANK[role] < ROLE_RANK[minRole]) {
    if (minRole === "owner") {
      return { disabled: true, reason: role === "viewer" ? "owner only (viewer read-only)" : "owner only" };
    }
    return { disabled: true, reason: "viewer read-only" };
  }
  if (requiresFresh && !mutationsAllowed) {
    return { disabled: true, reason: "feed stale" };
  }
  return { disabled: false };
}

function fuzzyScore(haystack: string, needle: string): number {
  const target = haystack.toLowerCase();
  const query = needle.toLowerCase();
  if (query.length === 0) return 1;
  if (target === query) return 1000;
  if (target.startsWith(query)) return 750 - (target.length - query.length);
  const substringIndex = target.indexOf(query);
  if (substringIndex >= 0) {
    const boundary = substringIndex === 0 || /[\s/._:-]/.test(target[substringIndex - 1] ?? "");
    return (boundary ? 550 : 400) - substringIndex;
  }
  let q = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < target.length && q < query.length; i += 1) {
    if (target[i] === query[q]) {
      q += 1;
      streak += 1;
      score += 12 + streak * 4;
      if (i === 0 || /[\s/._:-]/.test(target[i - 1] ?? "")) {
        score += 10;
      }
    } else {
      streak = 0;
    }
  }
  return q === query.length ? score : -1;
}

export function filterPaletteEntries(
  entries: readonly PaletteEntry[],
  query: string,
): PaletteEntry[] {
  const normalized = query.trim();
  if (normalized.length === 0) return [...entries];
  const scored: { entry: PaletteEntry; score: number; index: number }[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const labelScore = fuzzyScore(entry.label, normalized);
    const syntaxScore = entry.syntax ? fuzzyScore(entry.syntax, normalized) : -1;
    const descScore = fuzzyScore(entry.description, normalized);
    const catScore = fuzzyScore(entry.category, normalized);
    const best = Math.max(labelScore * 2, syntaxScore * 2, descScore, catScore);
    if (best > 0) {
      scored.push({ entry, score: best, index: i });
    }
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map(item => item.entry);
}

export function buildSlashPaletteEntries(ctx: ViewRenderContext): PaletteEntry[] {
  const { state } = ctx;
  return SLASH_COMMANDS.map(cmd => {
    const gate = checkRoleAndFreshness(
      state.role,
      cmd.minRole,
      Boolean(cmd.requiresFresh),
      state.freshness.mutationsAllowed,
    );
    return {
      id: `slash:${cmd.name}`,
      kind: "command",
      label: cmd.name,
      syntax: cmd.syntax,
      description: cmd.description,
      category: cmd.category,
      disabled: gate.disabled,
      disabledReason: gate.reason,
      insertText: `${cmd.name} `,
    };
  });
}

export function buildMentionPaletteEntries(
  ctx: ViewRenderContext,
  scope?: "project" | "session" | "team" | "file",
): PaletteEntry[] {
  const { state } = ctx;
  const entries: PaletteEntry[] = [];

  if (!scope || scope === "project") {
    for (const project of state.projects) {
      if (project.hidden) continue;
      const name = sanitizeInlineText(project.name);
      entries.push({
        id: `mention:project:${project.id}`,
        kind: "project",
        label: `@project:${name}`,
        description: `Project group (${project.id.slice(0, 8)})`,
        category: "project",
        insertText: `@project:${name} `,
      });
    }
  }

  if (!scope || scope === "team") {
    for (const item of state.board.snapshot.items) {
      if (item.kind !== "team") continue;
      const title = sanitizeInlineText(item.title);
      entries.push({
        id: `mention:team:${item.id}`,
        kind: "team",
        label: `@team:${title}`,
        description: `${item.projectName} · ${item.status} (${item.id.slice(0, 8)})`,
        category: "team",
        insertText: `@team:${item.id.slice(0, 8)} `,
      });
    }
  }

  if (!scope || scope === "session") {
    const seen = new Set<string>();
    for (const session of state.sessions.items) {
      seen.add(session.id);
      const title = sanitizeInlineText(session.title);
      entries.push({
        id: `mention:session:${session.id}`,
        kind: "session",
        label: `@session:${title}`,
        description: `${session.provider} · ${session.status} (${session.id.slice(0, 8)})`,
        category: "session",
        insertText: `@session:${session.id.slice(0, 8)} `,
      });
    }
    for (const item of state.board.snapshot.items) {
      if (item.kind !== "session" || seen.has(item.id)) continue;
      const title = sanitizeInlineText(item.title);
      entries.push({
        id: `mention:session:${item.id}`,
        kind: "session",
        label: `@session:${title}`,
        description: `${item.projectName} · ${item.status} (${item.id.slice(0, 8)})`,
        category: "session",
        insertText: `@session:${item.id.slice(0, 8)} `,
      });
    }
  }

  if (!scope || scope === "file") {
    for (const filePath of ctx.mentionFiles ?? []) {
      const clean = sanitizeInlineText(filePath);
      if (clean.length === 0) continue;
      entries.push({
        id: `mention:file:${clean}`,
        kind: "file",
        label: `@file:${clean}`,
        description: "Repository file reference",
        category: "file",
        insertText: `@file:${clean} `,
      });
    }
  }

  return entries;
}

export function buildCommandPaletteEntries(ctx: ViewRenderContext): PaletteEntry[] {
  const { state } = ctx;
  const entries: PaletteEntry[] = [
    { id: "ws:board", kind: "workspace", label: "Go to Board", description: "Home view with Needs You, Working, and Review", shortcut: "Ctrl+1", category: "workspace" },
    { id: "ws:decisions", kind: "workspace", label: "Go to Decisions", description: "Unified Decision Queue (oldest first)", shortcut: "Ctrl+2", category: "workspace" },
    { id: "ws:swarm", kind: "workspace", label: "Go to Swarm", description: "Live Lanes, Wall, and Code Areas", shortcut: "Ctrl+3", category: "workspace" },
    { id: "ws:sessions", kind: "workspace", label: "Go to Sessions", description: "Sessions list, Chat, and Terminal preview", shortcut: "Ctrl+4", category: "workspace" },
    { id: "ws:system", kind: "workspace", label: "Go to System", description: "Resources, Usage, Fuse/Halt, Permissions, Understanding", shortcut: "Ctrl+5", category: "workspace" },
  ];

  for (const cmd of buildSlashPaletteEntries(ctx)) {
    entries.push(cmd);
  }

  for (const project of state.projects) {
    if (project.hidden) continue;
    entries.push({
      id: `project:${project.id}`,
      kind: "project",
      label: `Scope project: ${sanitizeInlineText(project.name)}`,
      description: state.activeProjectId === project.id ? "Currently active workspace" : "Filter workbench to project",
      category: "project",
    });
  }

  for (const item of state.board.snapshot.items.slice(0, 12)) {
    entries.push({
      id: `open:${item.kind}:${item.id}`,
      kind: item.kind,
      label: `Open ${item.kind}: ${sanitizeInlineText(item.title)}`,
      description: `${item.projectName} · ${item.status}`,
      category: item.kind,
    });
  }

  entries.push(
    { id: "theme:paper", kind: "theme", label: "Theme: Warm Paper Light", description: "Use Warm Paper Light palette", category: "theme" },
    { id: "theme:dark", kind: "theme", label: "Theme: Forest Instrument Dark", description: "Use Forest Instrument Dark palette", category: "theme" },
    { id: "theme:ansi", kind: "theme", label: "Theme: ANSI 16", description: "Use 16-color terminal fallback", category: "theme" },
  );

  return entries;
}

function centerRect(bounds: Rect, desiredW: number, desiredH: number): Rect {
  const width = Math.max(10, Math.min(bounds.width, desiredW));
  const height = Math.max(6, Math.min(bounds.height, desiredH));
  const x = bounds.x + Math.floor((bounds.width - width) / 2);
  const y = bounds.y + Math.floor((bounds.height - height) / 2);
  return { x, y, width, height };
}

function bottomAnchoredRect(bounds: Rect, desiredW: number, desiredH: number): Rect {
  const width = Math.max(16, Math.min(bounds.width - 2, desiredW));
  const height = Math.max(5, Math.min(bounds.height, desiredH));
  const x = bounds.x + Math.max(0, Math.min(2, Math.floor((bounds.width - width) / 2)));
  const y = bounds.y + Math.max(0, bounds.height - height);
  return { x, y, width, height };
}

function renderPaletteListRows(
  grid: CellGrid,
  inner: Rect,
  entries: readonly PaletteEntry[],
  selectedIndex: number,
  ctx: ViewRenderContext,
  emptyLabel: string,
): void {
  const { theme } = ctx;
  if (inner.width <= 0 || inner.height <= 0) return;

  if (entries.length === 0) {
    drawText(grid, inner.x, inner.y, truncateWidth(emptyLabel, inner.width), theme.styles.muted, inner.width);
    return;
  }

  const clampedSelected = Math.max(0, Math.min(entries.length - 1, selectedIndex));
  const scrollOffset = clampScrollOffset(clampedSelected, entries.length, inner.height);

  for (let row = 0; row < inner.height; row += 1) {
    const idx = scrollOffset + row;
    if (idx >= entries.length) break;
    const entry = entries[idx]!;
    const y = inner.y + row;
    const isSelected = idx === clampedSelected;
    const rowBg = isSelected ? theme.styles.selected : theme.styles.base;
    fillRect(grid, { x: inner.x, y, width: inner.width, height: 1 }, rowBg);

    const marker = isSelected ? `${theme.selectedMarker} ` : "  ";
    const rightTag = entry.disabled
      ? `[${entry.disabledReason ?? "disabled"}]`
      : entry.shortcut
        ? `[${entry.shortcut}]`
        : entry.category;
    const rightStyle = entry.disabled
      ? mergeStyle(rowBg, { fg: theme.colors.needsYou, attrs: theme.styles.muted.attrs })
      : mergeStyle(rowBg, { fg: theme.colors.mutedInk, attrs: theme.styles.muted.attrs });

    const rightW = Math.min(Math.floor(inner.width * 0.45), stringWidth(rightTag));
    const clippedRight = rightW > 0 ? truncateWidth(rightTag, rightW) : "";
    const actualRightW = stringWidth(clippedRight);
    const leftBudget = Math.max(0, inner.width - actualRightW - (actualRightW > 0 ? 1 : 0));

    const primaryLabel = entry.syntax ?? entry.label;
    const leftText = `${marker}${primaryLabel} · ${entry.description}`;
    const labelStyle = entry.disabled
      ? mergeStyle(rowBg, { fg: theme.colors.mutedInk, attrs: Attr.Dim })
      : isSelected
        ? mergeStyle(rowBg, { attrs: rowBg.attrs | Attr.Bold })
        : rowBg;

    drawText(grid, inner.x, y, truncateWidth(sanitizeInlineText(leftText), leftBudget), labelStyle, leftBudget);
    if (actualRightW > 0) {
      drawText(grid, inner.x + inner.width - actualRightW, y, clippedRight, rightStyle, actualRightW);
    }
  }
}

function renderCommandPaletteOverlay(
  grid: CellGrid,
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "palette" }>,
  ctx: ViewRenderContext,
): void {
  const { theme } = ctx;
  const allEntries = buildCommandPaletteEntries(ctx);
  const filtered = filterPaletteEntries(allEntries, overlay.query);
  const box = centerRect(bounds, Math.min(82, bounds.width - 2), Math.min(18, bounds.height - 2));

  drawBox(grid, box, {
    style: theme.styles.accent,
    border: "rounded",
    title: "Command Palette (Ctrl+K)",
    titleStyle: theme.styles.heading,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(box, 1);
  if (inner.width <= 0 || inner.height <= 0) return;

  const countText = `${filtered.length}/${allEntries.length}`;
  const countW = stringWidth(countText);
  const queryBudget = Math.max(0, inner.width - countW - 1);
  const queryLine = `❯ ${sanitizeInlineText(overlay.query)}_`;
  drawText(grid, inner.x, inner.y, truncateWidth(queryLine, queryBudget), theme.styles.accent, queryBudget);
  drawText(grid, inner.x + inner.width - countW, inner.y, countText, theme.styles.muted, countW);

  if (inner.height >= 3) {
    drawRule(grid, inner.x, inner.y + 1, inner.width, theme.styles.rule, "horizontal");
  }

  const listTop = inner.y + (inner.height >= 3 ? 2 : 1);
  const footerRows = inner.height >= 5 ? 1 : 0;
  const listHeight = Math.max(0, inner.y + inner.height - listTop - footerRows);
  renderPaletteListRows(
    grid,
    { x: inner.x, y: listTop, width: inner.width, height: listHeight },
    filtered,
    overlay.selectedIndex,
    ctx,
    `No matches for "${sanitizeInlineText(overlay.query)}"`,
  );

  if (footerRows > 0) {
    const hintY = inner.y + inner.height - 1;
    drawText(
      grid,
      inner.x,
      hintY,
      truncateWidth("↑↓ move · Enter run · disabled items show role or feed reason · Esc close", inner.width),
      theme.styles.muted,
      inner.width,
    );
  }
}

function renderSlashOverlay(
  grid: CellGrid,
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "slash" }>,
  ctx: ViewRenderContext,
): void {
  const { theme } = ctx;
  const allEntries = buildSlashPaletteEntries(ctx);
  const filtered = filterPaletteEntries(allEntries, overlay.query);
  const desiredH = Math.min(12, Math.max(5, Math.min(filtered.length, 8) + 3));
  const box = bottomAnchoredRect(bounds, Math.min(76, bounds.width - 2), desiredH);

  drawBox(grid, box, {
    style: theme.styles.accent,
    border: "rounded",
    title: `Slash Commands · /${sanitizeInlineText(overlay.query)}`,
    titleStyle: theme.styles.heading,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(box, 1);
  if (inner.width <= 0 || inner.height <= 0) return;

  const footerRows = inner.height >= 3 ? 1 : 0;
  const listRect: Rect = {
    x: inner.x,
    y: inner.y,
    width: inner.width,
    height: Math.max(0, inner.height - footerRows),
  };
  renderPaletteListRows(
    grid,
    listRect,
    filtered,
    overlay.selectedIndex,
    ctx,
    `No slash command matches "/${sanitizeInlineText(overlay.query)}"`,
  );

  if (footerRows > 0) {
    drawText(
      grid,
      inner.x,
      inner.y + inner.height - 1,
      truncateWidth("Tab complete · Enter run · Esc dismiss", inner.width),
      theme.styles.muted,
      inner.width,
    );
  }
}

function renderMentionOverlay(
  grid: CellGrid,
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "mention" }>,
  ctx: ViewRenderContext,
): void {
  const { theme } = ctx;
  const allEntries = buildMentionPaletteEntries(ctx, overlay.scope);
  const filtered = filterPaletteEntries(allEntries, overlay.query);
  const desiredH = Math.min(12, Math.max(5, Math.min(filtered.length, 8) + 3));
  const box = bottomAnchoredRect(bounds, Math.min(76, bounds.width - 2), desiredH);
  const scopeTag = overlay.scope ? ` (${overlay.scope})` : "";

  drawBox(grid, box, {
    style: theme.styles.accent,
    border: "rounded",
    title: `References${scopeTag} · @${sanitizeInlineText(overlay.query)}`,
    titleStyle: theme.styles.heading,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(box, 1);
  if (inner.width <= 0 || inner.height <= 0) return;

  const footerRows = inner.height >= 3 ? 1 : 0;
  const listRect: Rect = {
    x: inner.x,
    y: inner.y,
    width: inner.width,
    height: Math.max(0, inner.height - footerRows),
  };
  renderPaletteListRows(
    grid,
    listRect,
    filtered,
    overlay.selectedIndex,
    ctx,
    overlay.scope === "file"
      ? "No indexed files loaded for active project"
      : `No references match "@${sanitizeInlineText(overlay.query)}"`,
  );

  if (footerRows > 0) {
    drawText(
      grid,
      inner.x,
      inner.y + inner.height - 1,
      truncateWidth("Enter insert reference · @project: @session: @team: @file: · Esc close", inner.width),
      theme.styles.muted,
      inner.width,
    );
  }
}

export function layoutInlineDecision(
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "decision-inline" }>,
  ctx: ViewRenderContext,
): { card?: DecisionCard; draw: (grid: CellGrid) => void } {
  const { state, theme } = ctx;
  const stale = isVisuallyStale(state);
  const box = centerRect(bounds, Math.min(80, bounds.width - 2), Math.min(18, bounds.height - 2));
  const decision = state.decisions.decisions.find(item => item.key === overlay.decisionKey);

  const inner = insetRect(box, 1);
  const rows: { y: number; text: string; style: Style }[] = [];
  const draw = (grid: CellGrid) => {
    drawBox(grid, box, {
      style: dimStyleIfStale(theme.styles.needsYou, theme, stale),
      border: "rounded",
      title: decision
        ? `Inline Decision · waiting ${formatCompactAge(decision.since, ctx.nowMs)}`
        : "Inline Decision",
      titleStyle: dimStyleIfStale(theme.styles.needsYou, theme, stale),
      fillStyle: theme.styles.base,
    });
    for (const row of rows) drawText(grid, inner.x, row.y, row.text, row.style, inner.width);
  };
  if (!decision) {
    const text = truncateWidth("This decision is no longer in the queue. Press Esc to close.", inner.width);
    rows.push({ y: inner.y, text, style: theme.styles.muted });
    return { draw };
  }

  let y = inner.y;
  const maxY = inner.y + inner.height - 1;
  const baseStyle = dimStyleIfStale(theme.styles.base, theme, stale);
  const mutedStyle = dimStyleIfStale(theme.styles.muted, theme, stale);
  const warnStyle = dimStyleIfStale(theme.styles.needsYou, theme, stale);

  const addWrapped = (text: string, style: Style, maxLines = 3) => {
    const lines = wrapWidth(sanitizeMultilineText(text), inner.width).slice(0, Math.min(maxLines, maxY - y));
    for (const line of lines) rows.push({ y: y++, text: line, style });
    return lines;
  };

  addWrapped(`Origin: ${decision.kind} · ${sanitizeInlineText(decision.origin.title)}`, mutedStyle, 1);

  if (stale) {
    addWrapped(`▲ Feed stale since ${formatClockHHMM(state.freshness.lastFreshAt)} · submission locked`, warnStyle, 1);
  }

  const targetKey = decisionTargetKey(decision.key);
  const pendingMutation = state.mutations.entries[targetKey];
  const eligibility = evaluateDecisionEligibility(decision, {
    role: state.role,
    freshness: state.freshness,
    promptAnswersEnabled: state.promptAnswersEnabled,
    targetLocked: Boolean(pendingMutation),
  });

  if (eligibility.readOnly && eligibility.reason) {
    addWrapped(eligibility.reason, warnStyle, 1);
  }

  const question = decision.kind === "session" ? decision.prompt.title : decision.decision.question;
  const questionLines = addWrapped(question, mergeStyle(baseStyle, { attrs: baseStyle.attrs | Attr.Bold }), 3);

  const rec = recommendationAnswers(decision);
  let fits = true;
  if (decision.kind === "session" && decision.prompt.detail && questionLines.length) {
    const below = Math.min(selectableOptions(decision).length, 9) + (rec.length ? 2 : 0) +
      (isTerminalOnlyDecision(decision) || isDestructiveSessionDecision(decision) ? 2 : 0);
    const room = maxY - y - below;
    const shown = requestDetailRows(decision.prompt.detail, inner.width, state.decisions.destructiveConfirm && room > 0 ? Math.max(1, room - 1) : room);
    fits = shown !== undefined;
    if (shown?.rows.length) addWrapped(shown.rows.join("\n"), mutedStyle, shown.rows.length);
    if (shown?.notice) addWrapped(shown.notice, warnStyle, 1);
  }
  if (rec.length > 0 && y < maxY) {
    addWrapped(`★ Agent recommendation (not approval): ${rec.join(", ")}`, dimStyleIfStale(theme.styles.accent, theme, stale), 2);
  }

  if (isTerminalOnlyDecision(decision) && y < maxY) {
    addWrapped("TERMINAL ONLY · [t] Attach Live Terminal to answer", warnStyle, 1);
  } else if (isDestructiveSessionDecision(decision) && y < maxY) {
    addWrapped(
      `▲ DESTRUCTIVE · Digit keys blocked for accept · Shift+A + "${DESTRUCTIVE_CONFIRM_PHRASE}"`,
      dimStyleIfStale(theme.styles.fault, theme, stale),
      1,
    );
    const confirm = state.decisions.destructiveConfirm;
    if (confirm && confirm.decisionKey === decision.key && y < maxY) {
      const ready = confirm.typed.trim() === DESTRUCTIVE_CONFIRM_PHRASE ? " [Enter submits]" : "";
      addWrapped(
        `Confirm "${DESTRUCTIVE_CONFIRM_PHRASE}": ❯ ${sanitizeInlineText(confirm.typed)}_${ready}`,
        dimStyleIfStale(theme.styles.accent, theme, stale),
        1,
      );
    }
  }

  const options = selectableOptions(decision);
  const optionStart = rows.length;
  for (let i = 0; i < Math.min(options.length, 9) && y < maxY; i += 1) {
    const opt = options[i]!;
    const selected = state.decisions.selectedAnswers.includes(opt.value);
    const destructiveAccept = eligibility.destructive && isAcceptOptionRole(opt.role);
    const marker = destructiveAccept ? "▲" : selected ? "●" : "○";
    const statusTag = pendingMutation
      ? pendingMutation.state === "in-flight"
        ? " [submitting]"
        : " [unconfirmed]"
      : selected
        ? " [selected]"
        : "";
    const rowStyle = selected && !stale ? theme.styles.selected : baseStyle;
    const text = `[${i + 1}] ${marker} ${sanitizeInlineText(opt.label)}${statusTag}`;
    rows.push({ y: y++, text: truncateWidth(text, inner.width), style: rowStyle });
  }

  const card = drawnCard(decision, fits ? questionLines : [], rows.slice(optionStart).map(row => row.text));
  const footerHint = !card
    ? TERMINAL_TOO_SMALL
    : isTerminalOnlyDecision(decision)
      ? "[t] Attach Live Terminal · [Esc] Close"
      : "[1-9] Select · [r] Pick rec · [Enter] Submit · [Esc] Close";
  rows.push({ y: maxY, text: truncateWidth(footerHint, inner.width), style: mutedStyle });
  return card ? { card, draw } : { draw };
}

function renderConfirmOverlay(
  grid: CellGrid,
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "confirm" }>,
  ctx: ViewRenderContext,
): void {
  const { theme } = ctx;
  const hasPhrase = Boolean(overlay.confirmPhrase && overlay.confirmPhrase.length > 0);
  const box = centerRect(bounds, Math.min(68, bounds.width - 2), hasPhrase ? 12 : 9);

  drawBox(grid, box, {
    style: theme.styles.fault,
    border: "rounded",
    title: `▲ ${sanitizeInlineText(overlay.title)}`,
    titleStyle: theme.styles.fault,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(box, 1);
  if (inner.width <= 0 || inner.height <= 0) return;

  let y = inner.y;
  const maxY = inner.y + inner.height - 1;
  const lines = wrapWidth(sanitizeMultilineText(overlay.message), inner.width);
  const maxMsgLines = Math.max(1, maxY - y - (hasPhrase ? 4 : 1));
  for (let i = 0; i < Math.min(lines.length, maxMsgLines) && y < maxY; i += 1) {
    drawText(grid, inner.x, y, lines[i]!, theme.styles.base, inner.width);
    y += 1;
  }

  if (hasPhrase && overlay.confirmPhrase) {
    if (y < maxY) y += 1;
    if (y < maxY) {
      drawText(
        grid,
        inner.x,
        y,
        truncateWidth(`Type "${overlay.confirmPhrase}" and press Enter to confirm:`, inner.width),
        theme.styles.needsYou,
        inner.width,
      );
      y += 1;
    }
    if (y < maxY) {
      const matched = overlay.typedPhrase.trim() === overlay.confirmPhrase;
      const badge = matched ? "[ready]" : "[required]";
      const badgeW = stringWidth(badge);
      const inputBudget = Math.max(0, inner.width - badgeW - 1);
      const inputLine = `❯ ${sanitizeInlineText(overlay.typedPhrase)}_`;
      drawText(grid, inner.x, y, truncateWidth(inputLine, inputBudget), theme.styles.accent, inputBudget);
      drawText(
        grid,
        inner.x + inner.width - badgeW,
        y,
        badge,
        matched ? theme.styles.working : theme.styles.muted,
        badgeW,
      );
    }
  }

  const footerText = hasPhrase
    ? `[Enter] Submit "${overlay.confirmPhrase}"   [Esc] Cancel`
    : "[Enter] Confirm   [Esc] Cancel";
  drawText(grid, inner.x, maxY, truncateWidth(footerText, inner.width), theme.styles.muted, inner.width);
}

function contextualHelpRows(state: WorkbenchState, context?: string): readonly [string, string][] {
  const active = context ?? (currentDeepView(state)?.kind ?? state.activeWorkspace);
  if (active === "decisions") {
    return [
      ["j / k / ↑ / ↓", "Move through oldest-first decision queue"],
      ["1..9", "Select option (two-step: never auto-submits)"],
      ["r", "Highlight agent recommendation (does not submit)"],
      ["Enter", "Submit highlighted choice with pinned requestId"],
      ["Shift+A", "Confirm destructive session prompt (type \"allow\")"],
      ["t", "Attach the live terminal of the request"],
    ];
  }
  if (active === "swarm") {
    return [
      ["v", "Cycle Swarm sub-views (Lanes / Wall / Code Areas)"],
      ["j / k / ↑ / ↓", "Select a run, a mission, a goal or the solo sessions"],
      ["Page Up / Page Down", "Scroll Wall and Code Areas"],
      ["Enter / a", "Open the selected row / answer its open decision"],
    ];
  }
  if (active === "team") {
    return [
      ["b / o / l / s / c", "Switch Board, Overview, Live Agents, Brief, Checks"],
      ["p / f / w", "Cycle kind filter, toggle follow, withdraw entry"],
      ["a / Ctrl+G", "Answer decision inline / attach live member PTY"],
    ];
  }
  if (active === "mission") {
    return [
      ["j / k / Enter", "Select subtask / open verified child Team Inspector"],
      ["e / a", "Toggle child Blackboard entries / answer decision"],
    ];
  }
  if (active === "goal") {
    return [
      ["j / k / Enter / a", "Select cycle / open its team / answer its decision"],
      ["Page Up / Page Down", "Scroll the goal (Ctrl+Y: the whole text)"],
    ];
  }
  if (active === "sessions" || active === "session") {
    return [
      ["c / t / f / s", "Switch Chat, Terminal preview, Files, Brief"],
      ["Ctrl+G / Ctrl+]", "Attach full PTY or --local-ui / return to workbench"],
    ];
  }
  return [
    ["j / k / Enter", "Select Board item / open Inspector"],
    ["a / Space", "Answer inline / toggle Ended group"],
    ["Shift+Tab", "Cycle composer mode (Mission / Team / Session)"],
  ];
}

function renderHelpOverlay(
  grid: CellGrid,
  bounds: Rect,
  overlay: Extract<OverlayState, { kind: "help" }>,
  ctx: ViewRenderContext,
): void {
  const { state, theme } = ctx;
  const box = centerRect(bounds, Math.min(76, bounds.width - 2), Math.min(20, bounds.height - 2));

  drawBox(grid, box, {
    style: theme.styles.accent,
    border: "rounded",
    title: "Keybinding Cheat Sheet (?)",
    titleStyle: theme.styles.heading,
    fillStyle: theme.styles.base,
  });

  const inner = insetRect(box, 1);
  if (inner.width <= 0 || inner.height <= 0) return;

  const sections: readonly { title: string; rows: readonly [string, string][] }[] = [
    {
      title: "GLOBAL",
      rows: [
        ["Ctrl+K / Ctrl+P", "Open fuzzy Command Palette"],
        ["Ctrl+1 .. Ctrl+5", "Switch Board, Decisions, Swarm, Sessions, System"],
        ["Ctrl+B / Ctrl+O", "Toggle Left Rail / expand tool calls or detail"],
        ["Ctrl+G / Ctrl+Y", "Attach live PTY / open active text in $PAGER"],
        ["Ctrl+C (x2) / q", "Clear overlay or composer / quit cleanly"],
      ],
    },
    {
      title: "FOCUS & COMPOSER",
      rows: [
        ["i / / / s / Esc", "Enter composer / slash menu / steer / return nav"],
        ["Enter / Shift+Enter", "Submit prompt / insert newline (or Ctrl+J)"],
        ["Ctrl+E / Ctrl+R / Ctrl+X", "Expand paste pill / mark unsent / discard locked draft"],
      ],
    },
    {
      title: `CURRENT VIEW (${(overlay.context ?? currentDeepView(state)?.kind ?? state.activeWorkspace).toUpperCase()})`,
      rows: contextualHelpRows(state, overlay.context),
    },
  ];

  let y = inner.y;
  const maxY = inner.y + inner.height - 1;
  const keyColW = Math.min(24, Math.max(14, Math.floor(inner.width * 0.34)));

  for (const section of sections) {
    if (y >= maxY) break;
    drawText(grid, inner.x, y, truncateWidth(section.title, inner.width), theme.styles.heading, inner.width);
    y += 1;
    for (const [key, desc] of section.rows) {
      if (y >= maxY) break;
      drawText(grid, inner.x, y, truncateWidth(key, keyColW), theme.styles.accent, keyColW);
      const descW = Math.max(0, inner.width - keyColW - 1);
      drawText(grid, inner.x + keyColW + 1, y, truncateWidth(desc, descW), theme.styles.base, descW);
      y += 1;
    }
  }

  drawText(grid, inner.x, maxY, truncateWidth("Press Esc or ? to close", inner.width), theme.styles.muted, inner.width);
}

export function renderOverlay(grid: CellGrid, rect: Rect, ctx: ViewRenderContext, inline?: ReturnType<typeof layoutInlineDecision>): void {
  const overlay = topOverlay(ctx.state);
  if (!overlay || rect.width <= 0 || rect.height <= 0) return;

  switch (overlay.kind) {
    case "palette":
      renderCommandPaletteOverlay(grid, rect, overlay, ctx);
      break;
    case "slash":
      renderSlashOverlay(grid, rect, overlay, ctx);
      break;
    case "mention":
      renderMentionOverlay(grid, rect, overlay, ctx);
      break;
    case "decision-inline":
      (inline ?? layoutInlineDecision(rect, overlay, ctx)).draw(grid);
      break;
    case "confirm":
      renderConfirmOverlay(grid, rect, overlay, ctx);
      break;
    case "help":
      renderHelpOverlay(grid, rect, overlay, ctx);
      break;
  }
}
