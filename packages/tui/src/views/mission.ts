import {
  Attr,
  CellGrid,
  drawRule,
  drawText,
  fillRect,
  mergeStyle,
  wrapWidth,
  type Rect,
} from "../render/cell.js";
import { splitHorizontal, splitVertical } from "../render/layout.js";
import type { StyledLine } from "../render/markdown.js";
import { formatMissionResyncNotice } from "../state/sync.js";
import type {
  MissionProgressLinkedChild,
  MissionProgressMember,
  MissionProgressSnapshot,
} from "../state/types.js";
import {
  applyStaleDim,
  authorityBadge,
  clipSingleLine,
  drawScrollablePane,
  formatClock,
  formatRoleLabel,
  formatStatusBadge,
  makeSpanLine,
  makeTextLine,
  sanitizeControlChars,
  type InspectorRenderContext,
  type MissionDecisionView,
  type MissionInspectorData,
  type MissionSubtaskMetaView,
  type ThemeTokens,
} from "./inspector-helpers.js";

export type ResolvedMissionChild =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "not-created" }
  | { readonly kind: "missing" }
  | { readonly kind: "mismatched"; readonly reason: string }
  | {
      readonly kind: "linked";
      readonly child: MissionProgressLinkedChild;
      readonly verifiedTeamId: string;
    };

interface MergedSubtask {
  readonly id: string;
  readonly title: string;
  readonly repoProjectId: string;
  readonly status: string;
  readonly objective?: string;
  readonly dependsOn: readonly string[];
  readonly teamId?: string;
  readonly finalEvidenceReason?: string;
  readonly snapshotChild?: MissionProgressSnapshot["subtasks"][number]["child"];
}

function isConfirmedFinished(member: Pick<MissionProgressMember, "recordedStatus" | "exitConfirmedAt">): boolean {
  return (
    member.recordedStatus === "stopped" ||
    (member.recordedStatus === "reported" && Boolean(member.exitConfirmedAt))
  );
}

function isAwaitingExit(member: Pick<MissionProgressMember, "recordedStatus" | "exitConfirmedAt">): boolean {
  return member.recordedStatus === "reported" && !member.exitConfirmedAt;
}

export function countCurrentWatchAssignments(assignments: readonly MissionProgressMember[]): number {
  const active = assignments.filter(m => !isConfirmedFinished(m));
  const activeSlots = new Set(
    active.filter(m => m.taskId !== undefined).map(m => `${m.role}\0${m.taskId}`),
  );
  const finishedSlots = new Set<string>();
  let finishedUnscoped = 0;
  for (const member of assignments) {
    if (!isConfirmedFinished(member)) continue;
    if (member.taskId === undefined) {
      finishedUnscoped += 1;
      continue;
    }
    const slot = `${member.role}\0${member.taskId}`;
    if (!activeSlots.has(slot)) finishedSlots.add(slot);
  }
  return active.length + finishedSlots.size + finishedUnscoped;
}

export function resolveMissionSubtaskChild(
  missionId: string,
  subtask: Pick<MergedSubtask, "id" | "repoProjectId" | "teamId" | "snapshotChild">,
  snapshot: MissionProgressSnapshot | null,
): ResolvedMissionChild {
  if (!snapshot) {
    return { kind: "unavailable", reason: "Mission progress snapshot is unavailable." };
  }
  if (snapshot.mission.id !== missionId) {
    return { kind: "unavailable", reason: "Progress snapshot belongs to a different mission." };
  }
  const snapSubtask = snapshot.subtasks.find(item => item.id === subtask.id);
  const child = snapSubtask?.child ?? subtask.snapshotChild;
  if (!child) {
    if (snapshot.subtasksTruncated) {
      return {
        kind: "unavailable",
        reason: "Subtask progress omitted because the progress snapshot is truncated.",
      };
    }
    return { kind: "unavailable", reason: "Progress snapshot does not include this subtask yet." };
  }
  if (child.kind === "not-created") {
    if (subtask.teamId) {
      return {
        kind: "unavailable",
        reason: "Mission records a subteam, but the latest progress snapshot has not observed it yet.",
      };
    }
    return { kind: "not-created" };
  }
  if (child.kind === "missing") return { kind: "missing" };
  if (child.kind === "mismatched") {
    return { kind: "mismatched", reason: "Linked subteam does not match this mission or project." };
  }
  if (child.missionId !== missionId || child.projectId !== subtask.repoProjectId || !child.runId) {
    return {
      kind: "mismatched",
      reason: "Linked subteam progress does not match this mission or repository.",
    };
  }
  if (subtask.teamId && child.runId !== subtask.teamId) {
    return {
      kind: "mismatched",
      reason: "Linked subteam run does not match the mission subtask record.",
    };
  }
  return { kind: "linked", child, verifiedTeamId: child.runId };
}

function mergeMissionSubtasks(
  snapshot: MissionProgressSnapshot | null,
  metaSubtasks: readonly MissionSubtaskMetaView[] | undefined,
): MergedSubtask[] {
  const metaById = new Map((metaSubtasks ?? []).map(item => [item.id, item]));
  const result: MergedSubtask[] = [];
  const seen = new Set<string>();

  for (const snap of snapshot?.subtasks ?? []) {
    seen.add(snap.id);
    const meta = metaById.get(snap.id);
    result.push({
      id: snap.id,
      title: meta?.title || snap.title,
      repoProjectId: meta?.repoProjectId || snap.repoProjectId,
      status: meta?.status || snap.status,
      objective: meta?.objective,
      dependsOn: meta?.dependsOn ?? [],
      teamId: meta?.teamId,
      finalEvidenceReason: meta?.finalEvidenceReason,
      snapshotChild: snap.child,
    });
  }

  for (const meta of metaSubtasks ?? []) {
    if (seen.has(meta.id)) continue;
    result.push({
      id: meta.id,
      title: meta.title || meta.id,
      repoProjectId: meta.repoProjectId || "unknown",
      status: meta.status || "queued",
      objective: meta.objective,
      dependsOn: meta.dependsOn ?? [],
      teamId: meta.teamId,
      finalEvidenceReason: meta.finalEvidenceReason,
    });
  }

  return result;
}

function resolveMissionDecisions(
  missionId: string,
  meta: MissionInspectorData | undefined,
  ctx: InspectorRenderContext,
): MissionDecisionView[] {
  const direct = (meta?.decisions ?? []).filter(d => !d.answer);
  if (direct.length > 0) return direct;
  const fromQueue: MissionDecisionView[] = [];
  for (const item of ctx.state.decisions.decisions) {
    if (item.kind !== "mission" || item.origin.id !== missionId) continue;
    fromQueue.push({
      id: item.decision.id,
      question: item.decision.question,
      options: item.decision.options,
      ...(item.decision.recommendation ? { recommendation: item.decision.recommendation } : {}),
    });
  }
  return fromQueue;
}

function buildCompactAssignmentLines(
  assignments: readonly MissionProgressMember[],
  showDetail: boolean,
  width: number,
  theme: ThemeTokens,
): StyledLine[] {
  const active = assignments.filter(item => !isConfirmedFinished(item));
  const finished = assignments.filter(item => isConfirmedFinished(item));
  const lines: StyledLine[] = [];

  const latestActiveBySlot = new Map<string, MissionProgressMember>();
  for (const member of active) {
    if (!member.taskId) continue;
    const key = `${member.role}\0${member.taskId}`;
    const prev = latestActiveBySlot.get(key);
    if (!prev) {
      latestActiveBySlot.set(key, member);
      continue;
    }
    const prevAwait = isAwaitingExit(prev);
    const curAwait = isAwaitingExit(member);
    if ((prevAwait && !curAwait) || (prevAwait === curAwait && member.revision >= prev.revision)) {
      latestActiveBySlot.set(key, member);
    }
  }

  const linkedFinished = new Set<string>();
  const priorByActive = new Map<string, MissionProgressMember[]>();
  for (const member of finished) {
    if (!member.taskId) continue;
    const target = latestActiveBySlot.get(`${member.role}\0${member.taskId}`);
    if (!target) continue;
    linkedFinished.add(member.memberId);
    const list = priorByActive.get(target.memberId) ?? [];
    list.push(member);
    priorByActive.set(target.memberId, list);
  }

  for (const member of active) {
    const task = member.taskId ? ` · ${sanitizeControlChars(member.taskId)}` : "";
    const recorded = isAwaitingExit(member)
      ? "reported (awaiting exit)"
      : sanitizeControlChars(member.recordedStatus);
    const worker = sanitizeControlChars(member.workerStatus);
    const badge = formatStatusBadge(member.recordedStatus, theme);
    lines.push(
      makeSpanLine(
        [
          { text: "  ", style: theme.styles.base },
          { text: badge.text, style: badge.style },
          { text: ` ${formatRoleLabel(member.role)}${task}`, style: theme.styles.base },
          { text: ` · rec:${recorded} · wrk:${worker} · r${member.revision}`, style: theme.styles.muted },
        ],
        "list",
      ),
    );
    const priors = (priorByActive.get(member.memberId) ?? []).sort((a, b) => a.revision - b.revision);
    for (const prior of priors) {
      lines.push(
        makeTextLine(
          clipSingleLine(
            `    earlier attempt: recorded:${sanitizeControlChars(prior.recordedStatus)} · r${prior.revision}`,
            width,
          ),
          theme.styles.muted,
        ),
      );
    }
  }

  const remainingFinished = finished.filter(item => !linkedFinished.has(item.memberId));
  if (remainingFinished.length > 0) {
    if (showDetail) {
      lines.push(makeTextLine(`  ▾ Finished (${remainingFinished.length})`, theme.styles.muted, "heading"));
      for (const member of remainingFinished) {
        const task = member.taskId ? ` · ${sanitizeControlChars(member.taskId)}` : "";
        const row = `    ${formatRoleLabel(member.role)}${task} · recorded:${sanitizeControlChars(member.recordedStatus)} · worker:${sanitizeControlChars(member.workerStatus)} · r${member.revision}`;
        lines.push(makeTextLine(clipSingleLine(row, width), theme.styles.muted));
      }
    } else {
      lines.push(
        makeTextLine(
          `  ▸ Finished (${remainingFinished.length}) · toggle detail to expand`,
          theme.styles.muted,
        ),
      );
    }
  }

  if (lines.length === 0) {
    lines.push(makeTextLine("  No current child assignments.", theme.styles.muted));
  }

  return lines;
}

function renderMissionLeftPane(
  grid: CellGrid,
  rect: Rect,
  missionId: string,
  meta: MissionInspectorData | undefined,
  subtasks: readonly MergedSubtask[],
  selectedIndex: number,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const mv = ctx.state.missionView;
  const snapshot = mv.snapshot;
  const innerW = Math.max(1, rect.width - 2);
  const lines: StyledLine[] = [];

  const coord = snapshot?.mission.coordinator;
  const recordedStatus = coord?.recordedStatus ?? "not-started";
  const workerStatus = coord?.workerStatus ?? "not-sampled";
  const coordBadge = formatStatusBadge(recordedStatus, theme);
  lines.push(
    makeSpanLine(
      [
        { text: "COORDINATOR ", style: theme.styles.heading },
        { text: coordBadge.text, style: coordBadge.style },
      ],
      "heading",
    ),
  );
  lines.push(
    makeSpanLine(
      [
        { text: `  recorded:${sanitizeControlChars(recordedStatus)}`, style: theme.styles.base },
        { text: ` · worker:${sanitizeControlChars(workerStatus)}`, style: theme.styles.muted },
      ],
    ),
  );

  const compactPane = rect.height <= 10;
  const objective = meta?.objective;
  if (objective) {
    if (compactPane && !mv.showDetail) {
      lines.push(makeTextLine(clipSingleLine(objective, innerW), theme.styles.muted));
    } else {
      const objLines = wrapWidth(sanitizeControlChars(objective), innerW).slice(0, mv.showDetail ? 6 : 2);
      for (const part of objLines) {
        lines.push(makeTextLine(part, theme.styles.muted));
      }
    }
  }

  const decisions = resolveMissionDecisions(missionId, meta, ctx);
  if (decisions.length > 0) {
    if (!compactPane) lines.push(makeTextLine("", theme.styles.base, "blank"));
    if (compactPane) {
      const top = decisions[0]!;
      lines.push(
        makeTextLine(
          clipSingleLine(`DECISIONS (${decisions.length}): ${top.question} [a]`, innerW),
          theme.styles.needsYou,
          "heading",
          theme.colors.needsYouSurface,
        ),
      );
    } else {
      lines.push(
        makeTextLine(
          clipSingleLine(`DECISIONS FOR YOU (${decisions.length}) · [a] Answer inline`, innerW),
          theme.styles.needsYou,
          "heading",
          theme.colors.needsYouSurface,
        ),
      );
      for (const decision of decisions.slice(0, 2)) {
        lines.push(
          makeTextLine(clipSingleLine(`  • ${decision.question}`, innerW), theme.styles.base, "list"),
        );
        if (decision.recommendation?.answers?.length) {
          lines.push(
            makeTextLine(
              clipSingleLine(
                `    ★ ${decision.recommendation.answers[0]} — ${decision.recommendation.reason}`,
                innerW,
              ),
              theme.styles.accent,
            ),
          );
        }
      }
    }
  }

  if (!compactPane) lines.push(makeTextLine("", theme.styles.base, "blank"));
  lines.push(makeTextLine(`SUBTASK DAG (${subtasks.length})`, theme.styles.heading, "heading"));

  if (subtasks.length === 0) {
    lines.push(makeTextLine("  No subtasks dispatched yet.", theme.styles.muted));
  } else {
    subtasks.forEach((subtask, idx) => {
      const isSel = idx === selectedIndex;
      const rowBg = isSel ? theme.colors.selectedRow : undefined;
      const rowStyle = isSel ? theme.styles.selected : theme.styles.base;
      const resolved = resolveMissionSubtaskChild(missionId, subtask, snapshot);
      const badge = formatStatusBadge(subtask.status, theme);
      const childSummary =
        resolved.kind === "linked"
          ? `${sanitizeControlChars(resolved.child.status)} · ${countCurrentWatchAssignments(resolved.child.assignments)} assigned`
          : resolved.kind === "unavailable"
            ? "progress unavailable"
            : resolved.kind;
      const marker = isSel ? theme.selectedMarker : " ";
      const childStyle =
        resolved.kind === "mismatched" || resolved.kind === "missing"
          ? theme.styles.fault
          : isSel
            ? theme.styles.selected
            : theme.styles.muted;

      lines.push(
        makeSpanLine(
          [
            { text: `${marker} ${idx + 1}. `, style: rowStyle },
            {
              text: badge.text,
              style: isSel ? mergeStyle(badge.style, { bg: theme.colors.selectedRow }) : badge.style,
            },
            { text: ` ${sanitizeControlChars(subtask.title)}`, style: mergeStyle(rowStyle, { attrs: rowStyle.attrs | Attr.Bold }) },
          ],
          "list",
          rowBg,
        ),
      );

      const depsText =
        subtask.dependsOn.length > 0 ? `↳ deps:${subtask.dependsOn.join(",")} · ` : "";
      lines.push(
        makeSpanLine(
          [
            { text: `    ${depsText}${sanitizeControlChars(subtask.repoProjectId)} · `, style: isSel ? theme.styles.selected : theme.styles.muted },
            {
              text: childSummary,
              style: isSel ? mergeStyle(childStyle, { bg: theme.colors.selectedRow }) : childStyle,
            },
          ],
          "list",
          rowBg,
        ),
      );
    });
  }

  drawScrollablePane(
    grid,
    { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
    lines,
    meta?.scrollOffset ?? 0,
    theme,
  );
}

function renderMissionRightPane(
  grid: CellGrid,
  rect: Rect,
  missionId: string,
  meta: MissionInspectorData | undefined,
  selected: MergedSubtask | undefined,
  ctx: InspectorRenderContext,
): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  const mv = ctx.state.missionView;
  const innerW = Math.max(1, rect.width - 2);
  const lines: StyledLine[] = [];

  if (!selected) {
    lines.push(makeTextLine("Select a subtask to inspect assignments, checks, and child entries.", theme.styles.muted));
    drawScrollablePane(
      grid,
      { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
      lines,
      0,
      theme,
    );
    return;
  }

  const resolved = resolveMissionSubtaskChild(missionId, selected, mv.snapshot);
  const verifiedTeamId = resolved.kind === "linked" ? resolved.verifiedTeamId : undefined;
  const statusBadge = formatStatusBadge(selected.status, theme);

  lines.push(
    makeSpanLine(
      [
        { text: "SUBTASK ", style: theme.styles.heading },
        { text: sanitizeControlChars(selected.title), style: mergeStyle(theme.styles.base, { attrs: Attr.Bold }) },
        { text: " ", style: theme.styles.base },
        { text: statusBadge.text, style: statusBadge.style },
      ],
      "heading",
    ),
  );
  const repoLine = `Repo: ${sanitizeControlChars(selected.repoProjectId)}${selected.dependsOn.length ? ` · deps: ${selected.dependsOn.join(", ")}` : ""}${verifiedTeamId ? ` · team ${sanitizeControlChars(verifiedTeamId).slice(0, 12)}` : ""}`;
  lines.push(makeTextLine(clipSingleLine(repoLine, innerW), theme.styles.muted));

  if (verifiedTeamId) {
    lines.push(
      makeTextLine(
        clipSingleLine("[Enter] Open Child Team · [e] Toggle Child Blackboard", innerW),
        theme.styles.accent,
      ),
    );
  } else {
    const unavailableNote =
      resolved.kind === "mismatched" || resolved.kind === "unavailable"
        ? `${resolved.kind}: ${resolved.reason}`
        : resolved.kind === "missing"
          ? "Child subteam record is missing on host."
          : "Child subteam not created yet.";
    lines.push(
      makeTextLine(
        clipSingleLine(unavailableNote, innerW),
        resolved.kind === "mismatched" || resolved.kind === "missing"
          ? theme.styles.fault
          : theme.styles.muted,
      ),
    );
  }

  if (mv.showDetail && selected.objective) {
    for (const part of wrapWidth(`Objective: ${sanitizeControlChars(selected.objective)}`, innerW)) {
      lines.push(makeTextLine(part, theme.styles.base));
    }
  }

  if (resolved.kind === "linked") {
    const { child } = resolved;
    lines.push(makeTextLine("", theme.styles.base, "blank"));
    lines.push(
      makeTextLine(
        `ASSIGNMENTS · child ${sanitizeControlChars(child.status)} · r${child.revision}`,
        theme.styles.heading,
        "heading",
      ),
    );
    lines.push(...buildCompactAssignmentLines(child.assignments, mv.showDetail, innerW, theme));

    if (child.checks.length > 0) {
      lines.push(makeTextLine("", theme.styles.base, "blank"));
      lines.push(makeTextLine(`CHECKS (${child.checks.length})`, theme.styles.heading, "heading"));
      const shownChecks = mv.showDetail ? child.checks : child.checks.slice(-3);
      for (const check of shownChecks) {
        const cBadge = formatStatusBadge(check.status, theme);
        const commit = check.headCommit ? ` ${sanitizeControlChars(check.headCommit).slice(0, 8)}` : "";
        const exit = check.exitCode !== undefined && check.exitCode !== null ? ` exit:${check.exitCode}` : "";
        const round = check.round !== undefined ? ` round:${check.round}` : "";
        lines.push(
          makeSpanLine(
            [
              { text: "  ", style: theme.styles.base },
              { text: cBadge.text, style: cBadge.style },
              { text: ` r${check.revision}${round}${commit}${exit}`, style: theme.styles.muted },
            ],
            "list",
          ),
        );
      }
    }
  } else if (selected.finalEvidenceReason) {
    lines.push(
      makeTextLine(
        clipSingleLine(`Final evidence: ${selected.finalEvidenceReason}`, innerW),
        theme.styles.muted,
      ),
    );
  }

  lines.push(makeTextLine("", theme.styles.base, "blank"));
  const entriesTitle = `CHILD BLACKBOARD ENTRIES [e:${mv.showEntries ? "on" : "off"}]`;
  lines.push(makeTextLine(entriesTitle, theme.styles.heading, "heading"));

  if (!mv.showEntries) {
    lines.push(makeTextLine("  Hidden. Press [e] to show child blackboard entries.", theme.styles.muted));
  } else if (!verifiedTeamId) {
    if (resolved.kind === "mismatched") {
      lines.push(makeTextLine(clipSingleLine(`  Blackboard entries suppressed: ${resolved.reason}`, innerW), theme.styles.fault));
    } else if (resolved.kind === "unavailable") {
      lines.push(makeTextLine(clipSingleLine(`  Blackboard entries unavailable: ${resolved.reason}`, innerW), theme.styles.muted));
    } else if (resolved.kind === "missing") {
      lines.push(makeTextLine("  Blackboard entries unavailable: linked subteam record is missing.", theme.styles.fault));
    } else {
      lines.push(makeTextLine("  No child team is linked to this subtask.", theme.styles.muted));
    }
  } else {
    const cache = mv.childEntriesByTeam[verifiedTeamId];
    if (!cache) {
      lines.push(makeTextLine("  Loading child blackboard entries...", theme.styles.muted));
    } else if (cache.entries.length === 0) {
      lines.push(makeTextLine("  No blackboard entries recorded for this subteam.", theme.styles.muted));
    } else {
      for (const entry of cache.entries.slice(-10)) {
        const badge = authorityBadge(entry.authority, theme);
        const taskPart = entry.taskId ? ` ${sanitizeControlChars(entry.taskId)}` : "";
        const stateTag = entry.state !== "active" ? ` [${sanitizeControlChars(entry.state)}]` : "";
        lines.push(
          makeSpanLine(
            [
              { text: `  #${entry.seq} ${formatClock(entry.at)} `, style: theme.styles.muted },
              { text: badge.text, style: badge.style },
              {
                text: ` ${sanitizeControlChars(entry.kind)} ${formatRoleLabel(entry.authorRole ?? entry.author)}${taskPart}${stateTag}`,
                style: theme.styles.base,
              },
            ],
            "list",
          ),
        );
        lines.push(
          makeTextLine(clipSingleLine(`    ${entry.summary}`, innerW), theme.styles.muted),
        );
      }
      if (cache.more) {
        lines.push(makeTextLine(`  More entries available (cursor ${cache.cursor}).`, theme.styles.muted));
      }
    }
  }

  drawScrollablePane(
    grid,
    { x: rect.x + 1, y: rect.y, width: innerW, height: rect.height },
    lines,
    meta?.rightScrollOffset ?? 0,
    theme,
  );
}

export function renderMissionView(grid: CellGrid, rect: Rect, ctx: InspectorRenderContext): void {
  if (rect.width <= 0 || rect.height <= 0) return;
  const { theme } = ctx;
  fillRect(grid, rect, theme.styles.base);

  const mv = ctx.state.missionView;
  const meta = ctx.inspectorData?.mission;
  const missionId = mv.missionId ?? meta?.id ?? mv.snapshot?.mission.id ?? "unknown";
  const fromBoard = ctx.state.board.snapshot.items.find(
    item => item.kind === "mission" && item.id === missionId,
  );
  const title = meta?.title ?? mv.snapshot?.mission.title ?? fromBoard?.title ?? `Mission ${missionId.slice(0, 8)}`;
  const status = meta?.status ?? mv.snapshot?.mission.status ?? fromBoard?.status ?? "planning";
  const revision = meta?.revision ?? mv.snapshot?.mission.revision ?? 1;
  const subtasks = mergeMissionSubtasks(mv.snapshot, meta?.subtasks);
  const doneCount = subtasks.filter(s => s.status === "done").length;

  const stale = ctx.state.freshness.visuallyStale;
  const muted = applyStaleDim(theme.styles.muted, stale);
  const innerW = Math.max(1, rect.width - 2);
  let y = rect.y;
  const maxY = rect.y + rect.height;

  if (y < maxY) {
    const idLabel = rect.width < 90 ? missionId.slice(0, 8) : missionId;
    const statusBadge = formatStatusBadge(status, theme);
    let cursorX = rect.x + 1;
    const rightEdge = rect.x + rect.width - 1;
    cursorX += drawText(
      grid,
      cursorX,
      y,
      `MISSION ${sanitizeControlChars(idLabel)}`,
      applyStaleDim(theme.styles.heading, stale),
      rightEdge - cursorX,
    );
    cursorX += drawText(grid, cursorX, y, " · ", muted, rightEdge - cursorX);
    cursorX += drawText(
      grid,
      cursorX,
      y,
      statusBadge.text,
      applyStaleDim(statusBadge.style, stale),
      rightEdge - cursorX,
    );
    cursorX += drawText(
      grid,
      cursorX,
      y,
      ` · r${revision} · ${doneCount}/${subtasks.length} done`,
      muted,
      rightEdge - cursorX,
    );
    if (meta?.groupName && rightEdge - cursorX > 4) {
      drawText(
        grid,
        cursorX,
        y,
        ` · ${sanitizeControlChars(meta.groupName)}`,
        muted,
        rightEdge - cursorX,
      );
    }
    y += 1;
  }

  if (y < maxY) {
    const repoSuffix =
      meta?.repoProjectIds?.length ? ` · repos: ${meta.repoProjectIds.join(", ")}` : "";
    drawText(
      grid,
      rect.x + 1,
      y,
      clipSingleLine(`${title}${repoSuffix}`, innerW),
      mergeStyle(applyStaleDim(theme.styles.base, stale), { attrs: Attr.Bold }),
      innerW,
    );
    y += 1;
  }

  const resyncBanner = formatMissionResyncNotice(mv.lastResyncReason, mv.resyncCount);
  if (resyncBanner && y < maxY) {
    const wrapped = wrapWidth(resyncBanner, innerW).slice(0, Math.min(2, maxY - y));
    fillRect(
      grid,
      { x: rect.x, y, width: rect.width, height: wrapped.length },
      theme.styles.needsYou,
    );
    for (let i = 0; i < wrapped.length; i += 1) {
      drawText(grid, rect.x + 1, y + i, wrapped[i]!, theme.styles.needsYou, innerW);
    }
    y += wrapped.length;
  }

  if (y < maxY) {
    drawRule(grid, rect.x, y, rect.width, theme.styles.rule, "horizontal");
    y += 1;
  }

  const bodyRect: Rect = {
    x: rect.x,
    y,
    width: rect.width,
    height: Math.max(0, maxY - y),
  };
  if (bodyRect.height <= 0) return;

  const selectedIndex = subtasks.length
    ? Math.min(Math.max(0, mv.selectedSubtaskIndex), subtasks.length - 1)
    : 0;
  const selected = subtasks[selectedIndex];

  let leftRect: Rect;
  let rightRect: Rect;
  if (bodyRect.width >= 110) {
    const [left, right] = splitHorizontal(
      bodyRect,
      [
        { kind: "ratio", value: 0.46, min: 30 },
        { kind: "ratio", value: 0.54, min: 30 },
      ],
      1,
    );
    leftRect = left;
    rightRect = right;
    drawRule(
      grid,
      leftRect.x + leftRect.width,
      bodyRect.y,
      bodyRect.height,
      theme.styles.rule,
      "vertical",
    );
  } else {
    const [top, bottom] = splitVertical(
      bodyRect,
      [
        { kind: "ratio", value: 0.48, min: 3 },
        { kind: "ratio", value: 0.52, min: 3 },
      ],
      1,
    );
    leftRect = top;
    rightRect = bottom;
    drawRule(
      grid,
      bodyRect.x,
      leftRect.y + leftRect.height,
      bodyRect.width,
      theme.styles.rule,
      "horizontal",
    );
  }

  renderMissionLeftPane(grid, leftRect, missionId, meta, subtasks, selectedIndex, ctx);
  renderMissionRightPane(grid, rightRect, missionId, meta, selected, ctx);
}
