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
} from "../render/cell.js";
import { splitHorizontal, splitVertical } from "../render/layout.js";
import { renderMarkdown, type StyledLine, type StyledSpan } from "../render/markdown.js";
import { boardKindFilterAt, filterTeamEntries } from "../state/store.js";
import type { EntryHead, TeamSubTab } from "../state/types.js";
import {
  applyStaleDim,
  authorityBadge,
  clipSingleLine,
  drawBriefWithHonestyFooter,
  drawLinkText,
  drawScrollablePane,
  drawSubTabBar,
  formatClock,
  formatCompactCount,
  formatHonestMoney,
  formatRoleLabel,
  formatStatusBadge,
  makeSpanLine,
  makeTextLine,
  sanitizeControlChars,
  sanitizeMultiline,
  type InspectorRenderContext,
  type SubTabItem,
  type TeamDecisionView,
  type TeamInspectorData,
  type TeamMemberView,
  type TeamWaitReasonView,
  type ThemeTokens,
} from "./inspector-helpers.js";

const WAIT_REASON_PRIORITY: Readonly<Record<string, number>> = {
  "owner-decision": 0,
  "provider-prompt": 1,
  stalled: 2,
  "spinner-only": 3,
  "provider-limit": 4,
  "worker-slot": 5,
  dependency: 6,
  "integration-order": 7,
  "linear-sync": 8,
};

const TEAM_STAGES: readonly { readonly short: string; readonly label: string }[] = [
  { short: "P", label: "PLAN" },
  { short: "S", label: "SCOUT" },
  { short: "B", label: "BUILD" },
  { short: "I", label: "INTEG" },
  { short: "C", label: "CHECK" },
  { short: "R", label: "REV" },
  { short: "D", label: "SHIP" },
];

const TEAM_SUB_TABS: readonly SubTabItem[] = [
  { id: "board", key: "b", label: "Board", shortLabel: "Brd" },
  { id: "overview", key: "o", label: "Overview", shortLabel: "Ovw" },
  { id: "live", key: "l", label: "Live Agents", shortLabel: "Live" },
  { id: "brief", key: "s", label: "Brief", shortLabel: "Brf" },
  { id: "checks", key: "c", label: "Checks & Usage", shortLabel: "Chk" },
];

export function orderTeamWaitReasonsView(reasons: readonly TeamWaitReasonView[]): TeamWaitReasonView[] {
  return reasons
    .map((reason, index) => ({ reason, index }))
    .sort((left, right) => {
      const a = WAIT_REASON_PRIORITY[sanitizeControlChars(left.reason.kind)] ?? 99;
      const b = WAIT_REASON_PRIORITY[sanitizeControlChars(right.reason.kind)] ?? 99;
      return a - b || left.index - right.index;
    })
    .map(item => item.reason);
}

export function teamStageIndex(status: string): number {
  switch (sanitizeControlChars(status).toLowerCase()) {
    case "planning": return 0;
    case "discovering": return 1;
    case "implementing":
    case "working":
    case "running": return 2;
    case "integrating": return 3;
    case "verifying": return 4;
    case "reviewing":
    case "ready-for-review": return 5;
    case "delivering":
    case "merged": return 6;
    default: return 2;
  }
}

function formatSevenStages(status: string, compact: boolean): string {
  const norm = sanitizeControlChars(status).toLowerCase();
  const doneAll = norm === "merged" || norm === "no-change";
  const activeIdx = teamStageIndex(status);
  return TEAM_STAGES.map((stage, idx) => {
    const token = compact ? stage.short : stage.label;
    if (doneAll || idx < activeIdx) return compact ? token : `✓${token}`;
    if (idx === activeIdx) return compact ? "●" : `●${token}`;
    return compact ? token.toLowerCase() : `·${token}`;
  }).join("·");
}

function openTeamDecisions(team: TeamInspectorData, ctx: InspectorRenderContext): TeamDecisionView[] {
  const direct = (team.decisions ?? []).filter(
    item => !item.answer && (item.revision === undefined || item.revision === team.revision),
  );
  if (direct.length > 0) return direct;
  const fromQueue: TeamDecisionView[] = [];
  for (const item of ctx.state.decisions.decisions) {
    if (item.kind !== "team") continue;
    if (item.origin.id !== team.id && item.origin.team?.id !== team.id) continue;
    fromQueue.push({
      id: item.decision.id,
      question: item.decision.question,
      options: item.decision.options,
      revision: item.revision,
      ...(item.decision.recommendation ? { recommendation: item.decision.recommendation } : {}),
    });
  }
  return fromQueue;
}

function resolveTeamData(ctx: InspectorRenderContext): TeamInspectorData {
  if (ctx.inspectorData?.team) return ctx.inspectorData.team;
  const teamId = ctx.state.teamView.teamId ?? "unknown";
  const fromBoard = ctx.state.board.snapshot.items.find(item => item.kind === "team" && item.id === teamId);
  return {
    id: teamId,
    title: fromBoard?.title ?? `Team ${teamId.slice(0, 8)}`,
    status: fromBoard?.status ?? "working",
    revision: 1,
    projectId: fromBoard?.projectName,
  };
}

function isMemberActive(member: TeamMemberView, revision: number): boolean {
  if (member.revision !== revision) return false;
  if (["queued", "running", "waiting", "unavailable"].includes(member.status)) return true;
  return member.status === "reported" && !member.exitConfirmedAt;
}

function memberFlagsText(member: TeamMemberView): string {
  const flags: string[] = [];
  if (member.stalledAt) flags.push("stalled");
  if (member.spinnerOnlySince) flags.push("spinner-only");
  if (member.pendingLimit) flags.push("lim");
  return flags.length > 0 ? ` [${flags.join(" · ")}]` : "";
}

function drawTeamHeaderBand(grid: CellGrid, rect: Rect, team: TeamInspectorData, ctx: InspectorRenderContext): number {
  const { theme } = ctx;
  const stale = ctx.state.freshness.visuallyStale;
  const base = applyStaleDim(theme.styles.base, stale);
  const muted = applyStaleDim(theme.styles.muted, stale);
  const innerW = Math.max(1, rect.width - 2);
  let y = rect.y;
  const maxY = rect.y + rect.height;

  if (y < maxY) {
    const idText = rect.width < 90 ? team.id.slice(0, 8) : team.id;
    const statusBadge = formatStatusBadge(team.status, theme);
    let cx = rect.x + 1;
    const rightEdge = rect.x + rect.width - 1;
    cx += drawText(grid, cx, y, `TEAM ${sanitizeControlChars(idText)}`, applyStaleDim(theme.styles.heading, stale), rightEdge - cx);
    cx += drawText(grid, cx, y, " · ", muted, rightEdge - cx);
    cx += drawText(grid, cx, y, statusBadge.text, applyStaleDim(statusBadge.style, stale), rightEdge - cx);
    cx += drawText(grid, cx, y, ` · r${team.revision}`, muted, rightEdge - cx);
    if (team.branch) cx += drawText(grid, cx, y, ` · ${clipSingleLine(team.branch, 28)}`, muted, rightEdge - cx);
    if (team.linearUrl && rightEdge - cx >= 6) {
      cx += drawText(grid, cx, y, " · ", muted, rightEdge - cx);
      drawLinkText(grid, cx, y, team.linearId ? sanitizeControlChars(team.linearId) : "Linear", team.linearUrl, applyStaleDim(theme.styles.accent, stale), rightEdge - cx);
    }
    y += 1;
  }

  if (y < maxY) {
    const stageStr = formatSevenStages(team.status, rect.width < 104);
    const stageW = stringWidth(stageStr);
    const titleBudget = Math.max(8, innerW - stageW - 3);
    const title = clipSingleLine(team.title || team.objective || "Team run", titleBudget);
    drawText(grid, rect.x + 1, y, title, mergeStyle(base, { attrs: base.attrs | Attr.Bold }), titleBudget);
    const stageX = rect.x + rect.width - 1 - stageW;
    if (stageX > rect.x + 1 + stringWidth(title)) {
      drawText(grid, stageX, y, stageStr, applyStaleDim(theme.styles.accent, stale), stageW);
    }
    y += 1;
  }

  const orderedWaits = orderTeamWaitReasonsView(team.waitReasons ?? []);
  if (orderedWaits.length > 0 && y < maxY && rect.height >= 10) {
    const maxWaitRows = rect.height >= 26 ? Math.min(2, orderedWaits.length) : 1;
    fillRect(grid, { x: rect.x, y, width: rect.width, height: maxWaitRows }, theme.styles.needsYou);
    for (let i = 0; i < maxWaitRows; i += 1) {
      const wait = orderedWaits[i]!;
      const prefix = i === 0 ? `WAIT REASONS (${orderedWaits.length}): ` : "  ";
      drawText(grid, rect.x + 1, y + i, clipSingleLine(`${prefix}[${sanitizeControlChars(wait.kind)}] ${sanitizeControlChars(wait.summary)}`, innerW), theme.styles.needsYou, innerW);
    }
    y += maxWaitRows;
  }

  const decisions = openTeamDecisions(team, ctx);
  if (decisions.length > 0 && y < maxY && rect.height >= 11) {
    fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, theme.styles.needsYou);
    const top = decisions[0]!;
    const rec = top.recommendation?.answers?.length ? ` · ★ ${sanitizeControlChars(top.recommendation.answers[0])}` : "";
    const hint = rect.width < 76 ? "[a] Answer" : "[a] Answer inline";
    const hintW = stringWidth(hint);
    const leftBudget = Math.max(8, innerW - hintW - 2);
    drawText(grid, rect.x + 1, y, clipSingleLine(`DECISIONS FOR YOU (${decisions.length}): ${sanitizeControlChars(top.question)}${rec}`, leftBudget), theme.styles.needsYou, leftBudget);
    const hintX = rect.x + rect.width - 1 - hintW;
    if (hintX > rect.x + 1) drawText(grid, hintX, y, hint, mergeStyle(theme.styles.needsYou, { attrs: Attr.Bold }), hintW);
    y += 1;
  }

  if (y < maxY) {
    drawSubTabBar(grid, { x: rect.x, y, width: rect.width, height: 1 }, TEAM_SUB_TABS, ctx.state.teamView.tab, theme);
    y += 1;
  }

  return y - rect.y;
}

function renderEntryDetailLines(
  entry: EntryHead,
  allEntries: readonly EntryHead[],
  detailBody: unknown,
  width: number,
  theme: ThemeTokens,
  role: string,
): StyledLine[] {
  const safeW = Math.max(8, width);
  const badge = authorityBadge(entry.authority, theme);
  const lines: StyledLine[] = [
    makeSpanLine(
      [
        { text: `ENTRY #${entry.seq} `, style: theme.styles.heading },
        { text: badge.text, style: badge.style },
        { text: ` ${sanitizeControlChars(entry.kind)}`, style: theme.styles.accent },
        { text: ` · ${sanitizeControlChars(entry.state)} · r${entry.revision}`, style: theme.styles.muted },
      ],
      "heading",
    ),
    makeTextLine(clipSingleLine(`Authority: ${badge.wordLabel} · Author: ${formatRoleLabel(entry.authorRole ?? entry.author)} · ${formatClock(entry.at)}`, safeW), theme.styles.muted),
  ];

  if (entry.headCommit || entry.taskId) {
    const parts = [
      entry.taskId ? `Task: ${sanitizeControlChars(entry.taskId)}` : "",
      entry.headCommit ? `Commit: ${sanitizeControlChars(entry.headCommit).slice(0, 12)}` : "",
    ].filter(Boolean);
    lines.push(makeTextLine(clipSingleLine(parts.join(" · "), safeW), theme.styles.muted));
  }

  const supersededBy = allEntries
    .filter(item => item.supersedes === entry.entryId)
    .map(item => `#${item.seq}(${sanitizeControlChars(item.entryId).slice(0, 8)})`);
  if (entry.supersedes || supersededBy.length > 0) {
    const chain = [
      entry.supersedes ? `Supersedes: ${sanitizeControlChars(entry.supersedes)}` : "",
      supersededBy.length > 0 ? `Superseded by: ${supersededBy.join(", ")}` : "",
    ].filter(Boolean);
    lines.push(makeTextLine(clipSingleLine(chain.join(" · "), safeW), theme.styles.needsYou));
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"));

  const body =
    typeof detailBody === "object" && detailBody !== null && !Array.isArray(detailBody)
      ? (detailBody as Record<string, unknown>)
      : null;

  if (!body) {
    lines.push(...renderMarkdown(sanitizeMultiline(detailBody !== undefined && detailBody !== null ? String(detailBody) : entry.summary), safeW, theme));
  } else {
    let cmdText = "";
    if (typeof body.command === "object" && body.command !== null) {
      const cmd = body.command as { command?: unknown; args?: unknown[] };
      cmdText = [sanitizeControlChars(cmd.command), ...(Array.isArray(cmd.args) ? cmd.args.map(arg => sanitizeControlChars(arg)) : [])].filter(Boolean).join(" ");
    } else if (typeof body.command === "string") {
      cmdText = sanitizeControlChars(body.command);
    }
    if (cmdText) {
      lines.push(makeSpanLine([{ text: "Command: ", style: theme.styles.muted }, { text: clipSingleLine(cmdText, Math.max(4, safeW - 9)), style: theme.styles.code }], "code", theme.colors.codeSurface));
    }

    if (typeof body.status === "string" || body.exitCode !== undefined || body.round !== undefined) {
      const parts = [
        typeof body.status === "string" ? `Status: ${sanitizeControlChars(body.status)}` : "",
        body.exitCode !== undefined && body.exitCode !== null ? `exit ${String(body.exitCode)}` : "",
        body.round !== undefined ? `round ${String(body.round)}` : "",
      ].filter(Boolean);
      const statusStyle =
        body.exitCode === 0 || body.status === "passed"
          ? theme.styles.working
          : body.exitCode !== undefined && body.exitCode !== 0
            ? theme.styles.fault
            : theme.styles.base;
      lines.push(makeTextLine(clipSingleLine(parts.join(" · "), safeW), statusStyle));
    }

    const report = typeof body.report === "object" && body.report !== null ? (body.report as Record<string, unknown>) : null;
    if (report) {
      if (typeof report.verdict === "string") {
        lines.push(makeTextLine(`Verdict: ${sanitizeControlChars(report.verdict)}`, report.verdict === "approved" ? theme.styles.working : theme.styles.needsYou));
      }
      if (typeof report.summary === "string") lines.push(...renderMarkdown(sanitizeMultiline(report.summary), safeW, theme));
      if (typeof report.uiEvidence === "string") lines.push(makeTextLine(clipSingleLine(`UI evidence: ${report.uiEvidence}`, safeW), theme.styles.muted));
      if (Array.isArray(report.acceptance) && report.acceptance.length > 0) {
        lines.push(makeTextLine("Acceptance Criteria", theme.styles.heading, "heading"));
        for (const item of report.acceptance) {
          const row = item as { criterion?: unknown; verdict?: unknown; evidence?: unknown };
          const verdict = sanitizeControlChars(row.verdict || "unknown");
          const verdictStyle =
            verdict === "pass" || verdict === "met"
              ? theme.styles.working
              : verdict === "fail" || verdict === "unmet"
                ? theme.styles.fault
                : theme.styles.needsYou;
          lines.push(
            makeSpanLine(
              [
                { text: `#${sanitizeControlChars(row.criterion ?? "?")} `, style: theme.styles.muted },
                { text: `[${verdict.toUpperCase()}] `, style: verdictStyle },
                { text: sanitizeControlChars(row.evidence), style: theme.styles.base },
              ],
              "list",
            ),
          );
        }
      }
    } else if (typeof body.summary === "string") {
      lines.push(...renderMarkdown(sanitizeMultiline(body.summary), safeW, theme));
    }

    if (typeof body.text === "string") lines.push(...renderMarkdown(sanitizeMultiline(body.text), safeW, theme));
    if (typeof body.question === "string") lines.push(makeTextLine(clipSingleLine(`Question: ${body.question}`, safeW), theme.styles.needsYou));

    const changedPathsRaw =
      typeof body.changedPaths === "object" && body.changedPaths !== null
        ? (body.changedPaths as { paths?: unknown[] }).paths
        : undefined;
    const paths = (Array.isArray(changedPathsRaw) && changedPathsRaw.length > 0 ? changedPathsRaw : entry.paths)
      .map(p => sanitizeControlChars(p))
      .filter(Boolean);
    if (paths.length > 0) {
      lines.push(makeTextLine(`Changed Paths (${paths.length})`, theme.styles.heading, "heading"));
      for (const p of paths.slice(0, 12)) {
        lines.push(makeTextLine(clipSingleLine(`  ${p}`, safeW), theme.styles.code, "code", theme.colors.codeSurface));
      }
    }

    if (typeof body.output === "string" && body.output.trim().length > 0) {
      lines.push(makeTextLine("Command / Check Output", theme.styles.heading, "heading"));
      for (const outLine of sanitizeMultiline(body.output).trim().split("\n").slice(-16)) {
        lines.push(makeTextLine(clipSingleLine(outLine, safeW), theme.styles.code, "code", theme.colors.codeSurface));
      }
    }
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  const withdrawHint = role === "owner" ? "[w] Withdraw entry" : "Withdraw (owner only)";
  lines.push(makeTextLine(clipSingleLine(`${withdrawHint} · [o] Author live screen`, safeW), theme.styles.muted));
  return lines;
}

function renderTeamBoardTab(grid: CellGrid, rect: Rect, team: TeamInspectorData, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const tv = ctx.state.teamView;
  const entries = tv.entries;
  const visible = filterTeamEntries(entries, tv.kindFilterIndex);
  const kindFilter = boardKindFilterAt(tv.kindFilterIndex);
  const selected = visible.find(item => item.entryId === tv.selectedEntryId) ?? (visible.length > 0 ? visible[visible.length - 1] : null);
  const countText = visible.length === entries.length ? `${visible.length}` : `${visible.length}/${entries.length}`;

  drawText(
    grid,
    rect.x + 1,
    rect.y,
    clipSingleLine(`BLACKBOARD (${countText}) · filter:${kindFilter} [p] · follow:${tv.follow ? "on" : "off"} [f]`, Math.max(1, rect.width - 2)),
    theme.styles.muted,
    Math.max(1, rect.width - 2),
  );
  if (rect.height <= 1) return;

  const contentRect: Rect = { x: rect.x, y: rect.y + 1, width: rect.width, height: rect.height - 1 };
  let tableRect: Rect = contentRect;
  let detailRect: Rect | null = null;

  if (contentRect.width >= 110) {
    const [left, right] = splitHorizontal(contentRect, [{ kind: "ratio", value: 0.48, min: 30 }, { kind: "ratio", value: 0.52, min: 30 }], 1);
    tableRect = left;
    detailRect = right;
    drawRule(grid, tableRect.x + tableRect.width, contentRect.y, contentRect.height, theme.styles.rule, "vertical");
  } else if (tv.detailOpen) {
    if (contentRect.height >= 12) {
      const [top, bottom] = splitVertical(contentRect, [{ kind: "ratio", value: 0.42, min: 4 }, { kind: "ratio", value: 0.58, min: 5 }], 1);
      tableRect = top;
      detailRect = bottom;
      drawRule(grid, contentRect.x, tableRect.y + tableRect.height, contentRect.width, theme.styles.rule, "horizontal");
    } else {
      tableRect = { x: contentRect.x, y: contentRect.y, width: 0, height: 0 };
      detailRect = contentRect;
    }
  }

  if (tableRect.width > 0 && tableRect.height > 0) {
    const membersById = new Map((team.members ?? []).map(m => [m.memberId, m]));
    const rows: StyledLine[] = [];
    if (visible.length === 0) {
      rows.push(makeTextLine("No blackboard entries match this filter.", theme.styles.muted));
    } else {
      for (const entry of visible) {
        const isSel = selected?.entryId === entry.entryId;
        const rowBg = isSel ? theme.colors.selectedRow : undefined;
        const rowBase = isSel ? theme.styles.selected : theme.styles.base;
        const badge = authorityBadge(entry.authority, theme);
        const member = entry.authorMemberId ? membersById.get(entry.authorMemberId) : undefined;
        const author = formatRoleLabel(member?.role ?? entry.authorRole ?? entry.author);
        const taskPart = entry.taskId ? ` ${sanitizeControlChars(entry.taskId)}` : "";
        const commitPart = entry.headCommit ? ` ${sanitizeControlChars(entry.headCommit).slice(0, 7)}` : "";
        const stateTag = entry.state !== "active" ? ` [${sanitizeControlChars(entry.state)}]` : "";
        rows.push(
          makeSpanLine(
            [
              { text: `${isSel ? theme.selectedMarker : " "} #${entry.seq} ${formatClock(entry.at)} `, style: rowBase },
              { text: badge.text, style: isSel ? mergeStyle(badge.style, { bg: theme.colors.selectedRow }) : badge.style },
              { text: ` ${sanitizeControlChars(entry.kind)} ${author}${taskPart}${commitPart}${stateTag}`, style: rowBase },
            ],
            "paragraph",
            rowBg,
          ),
        );
        rows.push(makeTextLine(`   ${clipSingleLine(entry.summary, Math.max(4, tableRect.width - 5))}`, isSel ? theme.styles.selected : theme.styles.muted, "paragraph", rowBg));
      }
    }
    const selectedIdx = selected ? visible.findIndex(item => item.entryId === selected.entryId) : -1;
    const autoScroll = selectedIdx >= 0 ? Math.max(0, selectedIdx * 2 - Math.max(0, tableRect.height - 2)) : 0;
    drawScrollablePane(grid, { x: tableRect.x + 1, y: tableRect.y, width: Math.max(1, tableRect.width - 2), height: tableRect.height }, rows, team.scrollOffset ?? autoScroll, theme);
  }

  if (detailRect && detailRect.width > 0 && detailRect.height > 0) {
    const innerW = Math.max(1, detailRect.width - 2);
    const detailLines = selected
      ? renderEntryDetailLines(selected, entries, team.entryDetails?.[selected.entryId]?.body, innerW, theme, ctx.state.role)
      : [makeTextLine("Select a blackboard entry to inspect details.", theme.styles.muted)];
    drawScrollablePane(grid, { x: detailRect.x + 1, y: detailRect.y, width: innerW, height: detailRect.height }, detailLines, team.detailScrollOffset ?? 0, theme);
  }
}

function renderTeamOverviewTab(grid: CellGrid, rect: Rect, team: TeamInspectorData, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const tasks = team.tasks ?? [];
  const criteria = team.criteria ?? [];
  const members = team.members ?? [];
  const lines: StyledLine[] = [makeTextLine("INTEGRATED OUTCOMES vs PROVISIONAL VERDICTS", theme.styles.heading, "heading")];

  if (criteria.length > 0) {
    for (const c of criteria) {
      const linked = tasks.filter(t => t.criterionIds?.includes(c.id));
      const integrated = linked.filter(t => t.status === "integrated").length;
      const headSpans: StyledSpan[] = [
        { text: `• ${sanitizeControlChars(c.id)} `, style: theme.styles.accent },
        { text: `${integrated}/${linked.length} integrated`, style: theme.styles.working },
      ];
      if (c.statement) headSpans.push({ text: ` · ${sanitizeControlChars(c.statement)}`, style: theme.styles.muted });
      lines.push(makeSpanLine(headSpans, "list"));
      if (c.provisionalState) {
        lines.push(
          makeTextLine(
            clipSingleLine(`  provisional evaluator: ${sanitizeControlChars(c.provisionalState)} (not approval)`, innerW),
            theme.styles.needsYou,
            "list",
          ),
        );
      }
    }
  } else {
    const integrated = tasks.filter(t => t.status === "integrated").length;
    lines.push(makeTextLine(`Integrated tasks: ${integrated}/${tasks.length}`, theme.styles.working));
    if (team.assessmentResult) {
      lines.push(
        makeTextLine(
          clipSingleLine(`  provisional evaluator: ${sanitizeControlChars(team.assessmentResult)} (not approval)`, innerW),
          theme.styles.needsYou,
        ),
      );
    }
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"), makeTextLine(`TASKS & DEPENDENCIES (${tasks.length})`, theme.styles.heading, "heading"));
  if (tasks.length === 0) {
    lines.push(makeTextLine("  No tasks planned yet.", theme.styles.muted));
  } else {
    for (const task of tasks) {
      const badge = formatStatusBadge(task.status, theme);
      const deps = task.dependsOn?.length ? ` deps:[${task.dependsOn.join(",")}]` : "";
      const commit = task.commit ? ` ${sanitizeControlChars(task.commit).slice(0, 7)}` : "";
      const profile = task.profileId ? ` · ${sanitizeControlChars(task.profileId)}` : "";
      lines.push(
        makeSpanLine(
          [
            { text: "  ", style: theme.styles.base },
            { text: badge.text, style: badge.style },
            { text: ` ${sanitizeControlChars(task.id)} `, style: theme.styles.accent },
            { text: sanitizeControlChars(task.title), style: theme.styles.base },
            { text: `${deps}${profile}${commit}`, style: theme.styles.muted },
          ],
          "list",
        ),
      );
    }
  }

  const active = members.filter(m => isMemberActive(m, team.revision));
  const finished = members.filter(m => !isMemberActive(m, team.revision));
  lines.push(makeTextLine("", theme.styles.base, "blank"), makeTextLine(`ACTIVE ROSTER (${active.length})`, theme.styles.heading, "heading"));
  if (active.length === 0) {
    lines.push(makeTextLine("  No active agents in current revision.", theme.styles.muted));
  } else {
    for (const m of active) {
      const badge = formatStatusBadge(m.status, theme);
      const flags = memberFlagsText(m).trim();
      const task = m.taskId ? sanitizeControlChars(m.taskId) : "";
      const repl = m.replacesMemberId ? `replaces ${sanitizeControlChars(m.replacesMemberId).slice(0, 8)}` : "";
      lines.push(
        makeSpanLine(
          [
            { text: "  ", style: theme.styles.base },
            { text: badge.text, style: badge.style },
            { text: ` ${formatRoleLabel(m.role)} `, style: theme.styles.accent },
            { text: sanitizeControlChars(m.title), style: theme.styles.base },
          ],
          "list",
        ),
      );
      const subParts = [task, repl].filter(Boolean).join(" · ");
      if (flags || subParts) {
        lines.push(
          makeSpanLine(
            [
              { text: "    ", style: theme.styles.muted },
              ...(flags ? [{ text: flags, style: theme.styles.needsYou }] : []),
              ...(flags && subParts ? [{ text: " · ", style: theme.styles.muted }] : []),
              ...(subParts ? [{ text: subParts, style: theme.styles.muted }] : []),
            ],
            "list",
          ),
        );
      }
    }
  }

  if (finished.length > 0) {
    const showFinished = ctx.state.teamView.showFinishedMembers;
    lines.push(
      makeTextLine(
        `${showFinished ? "▾" : "▸"} Finished (${finished.length})${showFinished ? " · [Space] collapse" : " · [Space] expand"}`,
        theme.styles.muted,
        "heading",
      ),
    );
    if (showFinished) {
      for (const m of finished) {
        const badge = formatStatusBadge(m.status, theme);
        const flags = memberFlagsText(m);
        const reason = m.stoppedReason ? ` · ${sanitizeControlChars(m.stoppedReason)}` : "";
        const repl = m.replacedByMemberId ? ` → ${sanitizeControlChars(m.replacedByMemberId).slice(0, 8)}` : "";
        lines.push(
          makeSpanLine(
            [
              { text: "    ", style: theme.styles.muted },
              { text: badge.text, style: badge.style },
              { text: ` ${formatRoleLabel(m.role)} r${m.revision} ${sanitizeControlChars(m.title)}`, style: theme.styles.muted },
              ...(flags ? [{ text: flags, style: theme.styles.needsYou }] : []),
              ...(reason || repl ? [{ text: `${reason}${repl}`, style: theme.styles.muted }] : []),
            ],
            "list",
          ),
        );
      }
    }
  }

  drawScrollablePane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, team.scrollOffset ?? 0, theme);
}

function renderTeamLiveAgentsTab(grid: CellGrid, rect: Rect, team: TeamInspectorData, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const members = team.members ?? [];
  const selected =
    members.find(m => m.memberId === ctx.state.teamView.selectedMemberId) ??
    members.find(m => isMemberActive(m, team.revision)) ??
    members[0] ??
    null;
  let y = rect.y;
  const maxY = rect.y + rect.height;
  const innerW = Math.max(1, rect.width - 2);

  fillRect(grid, { x: rect.x, y, width: rect.width, height: 1 }, theme.styles.rail);
  if (members.length === 0) {
    drawText(grid, rect.x + 1, y, "No agent sessions recorded for this team.", theme.styles.muted, innerW);
    return;
  }

  let cx = rect.x + 1;
  const rightEdge = rect.x + rect.width - 1;
  for (const m of members) {
    if (cx >= rightEdge) break;
    const isSel = selected?.memberId === m.memberId;
    const label = `${formatRoleLabel(m.role)}:${sanitizeControlChars(m.status)}`;
    const chipStyle = isSel
      ? mergeStyle(theme.styles.selected, { fg: theme.colors.accent, attrs: theme.styles.selected.attrs | Attr.Bold })
      : mergeStyle(theme.styles.rail, { fg: theme.colors.mutedInk });
    cx += drawText(grid, cx, y, isSel ? `[${label}]` : ` ${label} `, chipStyle, rightEdge - cx) + 1;
  }
  y += 1;
  if (!selected || y >= maxY) return;

  const badge = formatStatusBadge(selected.status, theme);
  const metaText = `${formatRoleLabel(selected.role)} · ${badge.text} · ${sanitizeControlChars(selected.title)}${selected.taskId ? ` · ${sanitizeControlChars(selected.taskId)}` : ""}${memberFlagsText(selected)} · [←/→] agent · [t] Attach`;
  drawText(grid, rect.x + 1, y, clipSingleLine(metaText, innerW), theme.styles.base, innerW);
  y += 1;
  if (y >= maxY) return;

  const remainingHeight = maxY - y;
  const eventsHeight = remainingHeight >= 8 ? Math.min(5, Math.max(3, Math.floor(remainingHeight * 0.3))) : 0;
  const screenHeight = Math.max(1, remainingHeight - eventsHeight - (eventsHeight > 0 ? 1 : 0));
  const screenRect: Rect = { x: rect.x + 1, y, width: innerW, height: screenHeight };
  const pane =
    (selected.sessionId ? ctx.xtermPanes?.get(selected.sessionId) : undefined) ??
    ctx.xtermPanes?.get(`team-member:${selected.memberId}`) ??
    ctx.xtermPanes?.get(selected.memberId);

  if (pane) {
    pane.blit(grid, screenRect, { defaultStyle: theme.styles.code, showCursor: false });
  } else {
    fillRect(grid, screenRect, theme.styles.code);
    const fallback =
      (selected.sessionId ? team.memberScreens?.[selected.sessionId] : undefined) ??
      team.memberScreens?.[selected.memberId] ??
      "No live terminal screen captured for this agent.";
    sanitizeMultiline(fallback)
      .split("\n")
      .slice(-screenHeight)
      .forEach((line, idx) => drawText(grid, screenRect.x, screenRect.y + idx, truncateWidth(line, screenRect.width), theme.styles.code, screenRect.width));
  }

  if (eventsHeight > 0) {
    const ruleY = y + screenHeight;
    drawRule(grid, rect.x, ruleY, rect.width, theme.styles.rule, "horizontal");
    const eventsY = ruleY + 1;
    drawText(grid, rect.x + 1, eventsY, "RECENT CONTROL EVENTS", theme.styles.heading, innerW);
    const events =
      (selected.sessionId ? team.memberEvents?.[selected.sessionId] : undefined) ??
      team.memberEvents?.[selected.memberId] ??
      [];
    const evRows: StyledLine[] =
      events.length === 0
        ? [makeTextLine("  No recent control events.", theme.styles.muted)]
        : events.slice(-(eventsHeight - 1)).map(ev => makeTextLine(clipSingleLine(`  ${formatClock(ev.at)}  ${ev.text}`, innerW), theme.styles.muted));
    drawScrollablePane(grid, { x: rect.x + 1, y: eventsY + 1, width: innerW, height: Math.max(0, eventsHeight - 1) }, evRows, 0, theme, false);
  }
}

function renderTeamChecksTab(grid: CellGrid, rect: Rect, team: TeamInspectorData, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const innerW = Math.max(1, rect.width - 2);
  const checks = team.checks ?? [];
  const members = team.members ?? [];
  const lines: StyledLine[] = [makeTextLine(`VERIFICATION CHECKS (${checks.length})`, theme.styles.heading, "heading")];

  if (checks.length === 0) {
    lines.push(makeTextLine("  No verification check rounds recorded yet.", theme.styles.muted));
  } else {
    for (const check of checks) {
      const badge = formatStatusBadge(check.status, theme);
      const round = check.round !== undefined ? ` round:${check.round}` : "";
      const commit = check.headCommit ? ` ${sanitizeControlChars(check.headCommit).slice(0, 8)}` : "";
      const exit = check.exitCode !== undefined && check.exitCode !== null ? ` exit:${check.exitCode}` : "";
      const cmd = check.command ? ` · ${sanitizeControlChars(check.command)}` : "";
      lines.push(
        makeSpanLine(
          [
            { text: "  ", style: theme.styles.base },
            { text: badge.text, style: badge.style },
            { text: ` r${check.revision}${round}${commit}${exit}`, style: theme.styles.base },
            ...(cmd ? [{ text: cmd, style: theme.styles.muted }] : []),
          ],
          "list",
        ),
      );
      if (check.outputTail) {
        for (const tailLine of sanitizeMultiline(check.outputTail).trim().split("\n").slice(-3)) {
          for (const wrapped of wrapWidth(tailLine, Math.max(4, innerW - 4))) {
            lines.push(makeTextLine(`    ${wrapped}`, theme.styles.code, "code", theme.colors.codeSurface));
          }
        }
      }
    }
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"), makeTextLine("PER-MEMBER USAGE", theme.styles.heading, "heading"));
  const totalSummary = team.usageTotal
    ? `Total: ${formatCompactCount(team.usageTotal.tokens)} tok · ${formatHonestMoney(team.usageTotal)}${team.usageTotal.unmeasuredMembers ? ` (${team.usageTotal.unmeasuredMembers} unmeasured)` : ""}`
    : "Measured usage per agent (unmeasured shown as —)";
  lines.push(makeTextLine(clipSingleLine(`  ${totalSummary}`, innerW), theme.styles.muted));

  if (members.length === 0) {
    lines.push(makeTextLine("  No member usage recorded.", theme.styles.muted));
  } else {
    for (const m of members) {
      const tok = formatCompactCount(m.usage?.tokens);
      const cost = m.usage?.measured === false ? "—" : formatHonestMoney(m.usage);
      const model = m.modelLabel ? ` (${sanitizeControlChars(m.modelLabel)})` : "";
      lines.push(makeTextLine(clipSingleLine(`  ${formatRoleLabel(m.role)}${model} · ${sanitizeControlChars(m.title)} · ${tok} tok · ${cost}`, innerW), theme.styles.base));
    }
  }

  drawScrollablePane(grid, { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height }, lines, team.scrollOffset ?? 0, theme);
}

export function renderTeamView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  fillRect(grid, rect, ctx.theme.styles.base);
  const team = resolveTeamData(ctx);
  const headerRows = drawTeamHeaderBand(grid, rect, team, ctx);
  const bodyRect: Rect = { x: rect.x, y: rect.y + headerRows, width: rect.width, height: Math.max(0, rect.height - headerRows) };
  if (bodyRect.height <= 0) return;

  const tab: TeamSubTab = ctx.state.teamView.tab;
  if (tab === "board") renderTeamBoardTab(grid, bodyRect, team, ctx);
  else if (tab === "overview") renderTeamOverviewTab(grid, bodyRect, team, ctx);
  else if (tab === "live") renderTeamLiveAgentsTab(grid, bodyRect, team, ctx);
  else if (tab === "brief") {
    drawBriefWithHonestyFooter(grid, bodyRect, team.brief, ctx.theme, {
      collapsedSections: team.collapsedBriefSections,
      scrollOffset: team.scrollOffset,
      nowMs: ctx.nowMs,
    });
  } else renderTeamChecksTab(grid, bodyRect, team, ctx);
}
