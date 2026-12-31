import { spawn } from "node:child_process";
import { goalFacts, type GoalRecord } from "@infinite/attention";
import { activeQueueDecision } from "../state/decision-queue.js";
import { currentDeepView, topOverlay } from "../state/store.js";
import type { OverlayState, SelectedTarget, WorkbenchState, WorkspaceId } from "../state/types.js";
import type { ThemePreference } from "../theme/tokens.js";
import type {
  TeamCheckRoundView,
  TeamDecisionView,
  TeamInspectorData,
  TeamMemberView,
  TeamTaskView,
  TeamWaitReasonView,
} from "../views/inspector-helpers.js";
import {
  buildCommandPaletteEntries,
  buildMentionPaletteEntries,
  buildSlashPaletteEntries,
  filterPaletteEntries,
} from "../views/palette.js";
import { selectedSession } from "../views/sessions.js";
import { sanitizeMultilineText, type ViewRenderContext } from "../views/view-types.js";
import { selectedBoardItem } from "./key-adapter.js";

export type PaletteSelectionOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "disabled"; readonly message: string }
  | { readonly kind: "workspace"; readonly workspace: WorkspaceId }
  | { readonly kind: "slash"; readonly command: string }
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "open"; readonly itemKind: SelectedTarget["kind"]; readonly id: string };

export function parseThemeEnv(value: string | undefined): ThemePreference {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "paper" || normalized === "dark" || normalized === "ansi" || normalized === "no-color") {
    return normalized;
  }
  return "auto";
}

export function sanitizeSingleLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
}

export function formatRunnerClock(nowMs: number): string {
  const date = new Date(nowMs);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

export function formatExitReceipt(state: WorkbenchState): string {
  const deep = currentDeepView(state);
  if (deep?.kind === "team") return sanitizeSingleLine(`Detached from team ${deep.teamId}. Reopen: infinite team watch ${deep.teamId}`);
  if (deep?.kind === "mission") return sanitizeSingleLine(`Detached from mission ${deep.missionId}. Reopen: infinite mission watch ${deep.missionId}`);
  if (deep?.kind === "goal") return sanitizeSingleLine(`Closed goal ${deep.goalId}. Read it with: infinite goal status ${deep.goalId}`);
  if (deep?.kind === "session") return sanitizeSingleLine(`Detached from session ${deep.sessionId}. Reopen: infinite open session ${deep.sessionId}`);
  if (state.activeWorkspace === "decisions") return "Closed Infinite decisions. Reopen: infinite decisions";
  if (state.activeWorkspace === "swarm") return "Closed Infinite swarm. Reopen: infinite swarm";
  if (state.activeWorkspace === "sessions") return "Closed Infinite sessions. Reopen: infinite open sessions";
  if (state.activeWorkspace === "system") return "Closed Infinite system. Reopen: infinite open system";
  return "Closed Infinite board. Reopen: infinite board";
}

export function readHttpErrorStatus(error: unknown): number | undefined {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

export function readErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" && error ? error : "Request failed without confirmation.";
}

export function defaultOpenPager(content: { title: string; text: string }, env: Record<string, string | undefined>): Promise<void> {
  return new Promise<void>((resolve) => {
    const parts = (env.PAGER ?? "").trim().split(/\s+/).filter(Boolean);
    const child = spawn(parts[0] ?? "less", parts.length ? parts.slice(1) : ["-R"], { stdio: ["pipe", "inherit", "inherit"] });
    child.once("error", () => resolve());
    child.once("close", () => resolve());
    try { child.stdin?.end(`${content.title}\n\n${content.text}\n`); } catch { resolve(); }
  });
}

export function activeComposerScopeKey(state: WorkbenchState): string {
  const overlay = topOverlay(state);
  if (overlay?.kind === "decision-inline") return `decision:${overlay.decisionKey}`;
  const deep = currentDeepView(state);
  if (deep?.kind === "session") return `session:${deep.sessionId}`;
  if (deep?.kind === "team") return `team:${deep.teamId}`;
  if (deep?.kind === "mission") return `mission:${deep.missionId}`;
  if (deep?.kind === "goal") return `goal:${deep.goalId}`;
  if (state.activeWorkspace === "decisions") return `decision:${state.decisions.activeKey ?? "queue"}`;
  return `board:${state.activeProjectId ?? "default"}`;
}

export function extractCopyableText(state: WorkbenchState): string | null {
  const deep = currentDeepView(state);
  if (deep?.kind === "team") {
    const entry = state.teamView.entries.find(item => item.entryId === state.teamView.selectedEntryId);
    return entry ? `#${entry.seq} ${entry.kind}: ${entry.summary}` : deep.teamId;
  }
  if (deep?.kind === "mission") {
    const subtask = state.missionView.snapshot?.subtasks[state.missionView.selectedSubtaskIndex];
    return subtask ? `${subtask.title} (${subtask.id})` : deep.missionId;
  }
  if (deep?.kind === "session") return deep.sessionId;
  if (deep?.kind === "goal") return deep.goalId;
  if (state.activeWorkspace === "decisions") {
    const active = activeQueueDecision(state.decisions);
    return active ? (active.kind === "session" ? active.prompt.title : active.decision.question) : null;
  }
  if (state.activeWorkspace === "board") {
    const item = selectedBoardItem(state);
    return item ? `${item.title} (${item.id})` : null;
  }
  return state.activeWorkspace === "sessions" ? selectedSession(state)?.id ?? null : null;
}

export function extractPagerDocument(state: WorkbenchState, goal?: GoalRecord): { title: string; text: string } {
  const deep = currentDeepView(state);
  if (deep?.kind === "goal") {
    const text = goal && [goal.objective, ...goalFacts(goal), ...goal.cycles.flatMap(({ cycle, reason }) => reason ? [`Cycle ${cycle}: ${reason}`] : [])].join("\n\n");
    return { title: `Goal ${deep.goalId}`, text: sanitizeMultilineText(text ?? "The goal is not loaded.") };
  }
  if (deep?.kind === "team") {
    return { title: `Team ${deep.teamId}`, text: state.teamView.entries.map(e => `#${e.seq} [${e.authority}] ${e.kind} ${e.summary}`).join("\n") || "No entries recorded." };
  }
  if (deep?.kind === "mission") {
    return { title: `Mission ${deep.missionId}`, text: (state.missionView.snapshot?.subtasks ?? []).map(s => `${s.title} [${s.status}] ${s.repoProjectId}`).join("\n") || "No mission details yet." };
  }
  if (deep?.kind === "session") return { title: `Session ${deep.sessionId}`, text: `Session ${deep.sessionId} (${state.sessions.activeTab})` };
  if (state.activeWorkspace === "decisions") {
    return {
      title: "Decision Queue",
      text: state.decisions.decisions.map(d => `${d.kind} ${d.origin.title}: ${d.kind === "session" ? d.prompt.title : d.decision.question}`).join("\n") || "No waiting decisions.",
    };
  }
  return { title: "Infinite Board", text: state.board.snapshot.items.map(i => `[${i.column}] ${i.kind} ${i.title} (${i.id})`).join("\n") || "No items." };
}

function isTeamMemberActive(member: TeamMemberView, revision: number): boolean {
  if (member.revision !== revision) return false;
  if (["queued", "running", "waiting", "unavailable"].includes(member.status)) return true;
  return member.status === "reported" && !member.exitConfirmedAt;
}

export function resolveTeamMemberSessionId(
  team: TeamInspectorData | undefined,
  selectedMemberId: string | null,
): string | null {
  const members = team?.members ?? [];
  if (members.length === 0) return null;
  if (selectedMemberId) {
    const byMember = members.find(member => member.memberId === selectedMemberId);
    if (byMember) return byMember.sessionId ?? null;
    const bySession = members.find(member => member.sessionId === selectedMemberId);
    if (bySession) return bySession.sessionId ?? null;
    return null;
  }
  const active = members.find(member => isTeamMemberActive(member, team!.revision));
  return (active ?? members[0])?.sessionId ?? null;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord).filter(row => row !== null) : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function mapUsageTotals(raw: unknown, incomplete: boolean) {
  const usage = asRecord(raw);
  const measured = usage !== null && (!incomplete || Boolean(usage.messages));
  if (!measured) return { measured };
  const tokens = Object.values(asRecord(usage.tokens) ?? {}).reduce<number>((sum, count) => sum + (asNumber(count) ?? 0), 0);
  return { measured, tokens, usd: asNumber(usage.cost), unpriced: asNumber(asRecord(usage.pricing)?.unknown) };
}

export function mapRawTeamToInspectorData(raw: unknown, fallbackId: string): TeamInspectorData | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = asString(rec.id) ?? fallbackId;
  const revision = asNumber(rec.revision);
  const status = asString(rec.status);
  const hasMembers = Array.isArray(rec.members);
  if (revision === undefined && !status && !hasMembers) return null;

  const members: TeamMemberView[] = [];
  if (Array.isArray(rec.members)) {
    for (const item of rec.members) {
      const m = asRecord(item);
      if (!m) continue;
      const memberId = asString(m.memberId);
      if (!memberId) continue;
      const modelProfile = asRecord(m.modelProfile);
      const partial = asRecord(m.usage)?.coverage === "partial";
      members.push({
        memberId,
        ...(asString(m.sessionId) ? { sessionId: asString(m.sessionId) } : {}),
        role: asString(m.role) ?? "member",
        title: asString(m.title) ?? memberId,
        status: asString(m.status) ?? "running",
        revision: asNumber(m.revision) ?? (revision ?? 1),
        ...(asString(m.taskId) ? { taskId: asString(m.taskId) } : {}),
        ...(asString(modelProfile?.label) ? { modelLabel: asString(modelProfile?.label) } : {}),
        ...(asString(m.stalledAt) ? { stalledAt: asString(m.stalledAt) } : {}),
        ...(asString(m.spinnerOnlySince) ? { spinnerOnlySince: asString(m.spinnerOnlySince) } : {}),
        ...(typeof m.pendingLimit === "boolean" ? { pendingLimit: m.pendingLimit } : {}),
        ...(asString(m.exitConfirmedAt) ? { exitConfirmedAt: asString(m.exitConfirmedAt) } : {}),
        ...(asString(m.stoppedReason) ? { stoppedReason: asString(m.stoppedReason) } : {}),
        ...(asString(m.replacedByMemberId) ? { replacedByMemberId: asString(m.replacedByMemberId) } : {}),
        ...(asString(m.replacesMemberId) ? { replacesMemberId: asString(m.replacesMemberId) } : {}),
        usage: { ...mapUsageTotals(m.usage, partial), partial },
      });
    }
  }

  const tasks: TeamTaskView[] = [];
  if (Array.isArray(rec.tasks)) {
    for (const item of rec.tasks) {
      const t = asRecord(item);
      if (!t || !asString(t.id)) continue;
      tasks.push({
        id: asString(t.id)!,
        title: asString(t.title) ?? asString(t.id)!,
        status: asString(t.status) ?? "queued",
        ...(Array.isArray(t.dependsOn) ? { dependsOn: t.dependsOn.filter((v): v is string => typeof v === "string") } : {}),
        criterionIds: asRecord(t.criterionRefs)?.criteria as string[] | undefined,
        ...(asString(t.memberId) ? { memberId: asString(t.memberId) } : {}),
        ...(asString(t.profileId) ? { profileId: asString(t.profileId) } : {}),
        ...(asString(t.commit) ? { commit: asString(t.commit) } : {}),
      });
    }
  }

  const waitReasons: TeamWaitReasonView[] = [];
  if (Array.isArray(rec.waitReasons)) {
    for (const item of rec.waitReasons) {
      const w = asRecord(item);
      if (!w || !asString(w.kind) || !asString(w.summary)) continue;
      waitReasons.push({
        kind: asString(w.kind)!,
        summary: asString(w.summary)!,
        ...(asString(w.taskId) ? { taskId: asString(w.taskId) } : {}),
        ...(asString(w.memberId) ? { memberId: asString(w.memberId) } : {}),
        ...(asString(w.since) ? { since: asString(w.since) } : {}),
        ...(asString(w.resetsAt) ? { resetsAt: asString(w.resetsAt) } : {}),
      });
    }
  }

  const decisions: TeamDecisionView[] = [];
  if (Array.isArray(rec.decisions)) {
    for (const item of rec.decisions) {
      const d = asRecord(item);
      if (!d || !asString(d.id) || !asString(d.question)) continue;
      const recommendation = asRecord(d.recommendation);
      decisions.push({
        id: asString(d.id)!,
        question: asString(d.question)!,
        ...(Array.isArray(d.options) ? { options: d.options.filter((v): v is string => typeof v === "string") } : {}),
        ...(asNumber(d.revision) !== undefined ? { revision: asNumber(d.revision) } : {}),
        ...(asString(d.answer) ? { answer: asString(d.answer) } : {}),
        ...(recommendation && Array.isArray(recommendation.answers) && asString(recommendation.reason)
          ? {
              recommendation: {
                answers: recommendation.answers.filter((v): v is string => typeof v === "string"),
                reason: asString(recommendation.reason)!,
              },
            }
          : {}),
      });
    }
  }

  const checks: TeamCheckRoundView[] = [];
  if (Array.isArray(rec.checks)) {
    for (const item of rec.checks) {
      const c = asRecord(item);
      if (!c) continue;
      const command = asRecord(c.command);
      checks.push({
        revision: asNumber(c.revision) ?? (revision ?? 1),
        ...(asNumber(c.round) !== undefined ? { round: asNumber(c.round) } : {}),
        status: asString(c.status) ?? "running",
        ...(asString(c.headCommit) ? { headCommit: asString(c.headCommit) } : {}),
        ...(typeof c.exitCode === "number" || c.exitCode === null ? { exitCode: c.exitCode } : {}),
        ...(command ? { command: [command.command, ...(Array.isArray(command.args) ? command.args : [])].join(" ") } : {}),
        ...(asString(c.startedAt) ? { startedAt: asString(c.startedAt) } : {}),
        ...(asString(c.finishedAt) ? { finishedAt: asString(c.finishedAt) } : {}),
        ...(asString(c.output) ? { outputTail: asString(c.output) } : {}),
      });
    }
  }

  const issue = asRecord(asRecord(rec.linear)?.issue), goal = asRecord(rec.goal), assessment = asRecord(rec.assessment), usage = asRecord(rec.usage);
  const verdicts = new Map(asRows(assessment?.criteria).map(row => [row.id, asString(row.state)]));
  const unmeasuredMembers = asNumber(usage?.unmeasuredMembers) ?? 0, partialMembers = asNumber(usage?.partialMembers) ?? 0;
  return {
    id,
    title: asString(rec.title) ?? `Team ${id.slice(0, 8)}`,
    ...(asString(rec.objective) ? { objective: asString(rec.objective) } : {}),
    status: status ?? "",
    revision: revision ?? 1,
    ...(asString(rec.projectId) ? { projectId: asString(rec.projectId) } : {}),
    ...(asString(rec.branch) ? { branch: asString(rec.branch) } : {}),
    ...(asString(issue?.identifier) ? { linearId: asString(issue?.identifier) } : {}),
    ...(asString(issue?.url) ? { linearUrl: asString(issue?.url) } : {}),
    ...(asString(rec.reason) ? { reason: asString(rec.reason) } : {}),
    criteria: asRows(asRecord(goal?.record)?.criteria).map(row => ({
      id: String(row.id), statement: asString(row.statement) ?? asString(goal?.successCriteria), provisionalState: verdicts.get(row.id),
    })),
    assessmentResult: asString(assessment?.result),
    ...(usage ? { usageTotal: { ...mapUsageTotals(usage.total, unmeasuredMembers + partialMembers > 0), unmeasuredMembers, partialMembers } } : {}),
    events: asRows(rec.events).map(event => ({ at: asString(event.at), text: asString(event.text) ?? "" })),
    waitReasons,
    decisions,
    tasks,
    members,
    checks,
  };
}

export function resolvePaletteSelectionOutcome(
  ctx: ViewRenderContext,
  query: string,
  selectedIndex: number,
): PaletteSelectionOutcome {
  const matches = filterPaletteEntries(buildCommandPaletteEntries(ctx), query);
  const picked = matches[Math.min(Math.max(0, selectedIndex), Math.max(0, matches.length - 1))];
  if (!picked) return { kind: "none" };
  if (picked.disabled) {
    return { kind: "disabled", message: picked.disabledReason ?? "Command unavailable." };
  }
  if (picked.id.startsWith("ws:")) {
    const ws = picked.id.slice(3) as WorkspaceId;
    return { kind: "workspace", workspace: ws };
  }
  if (picked.id.startsWith("slash:")) {
    return { kind: "slash", command: picked.label };
  }
  if (picked.id.startsWith("project:")) {
    return { kind: "project", projectId: picked.id.slice("project:".length) };
  }
  if (picked.id.startsWith("theme:")) {
    return { kind: "slash", command: `/theme ${picked.id.slice("theme:".length)}` };
  }
  if (picked.id.startsWith("open:")) {
    const rest = picked.id.slice("open:".length);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const itemKind = rest.slice(0, sep);
      const id = rest.slice(sep + 1);
      if ((itemKind === "team" || itemKind === "mission" || itemKind === "goal" || itemKind === "session") && id) {
        return { kind: "open", itemKind, id };
      }
    }
  }
  return { kind: "none" };
}

export function resolvePickerCompletionText(
  ctx: ViewRenderContext,
  overlay: Extract<OverlayState, { kind: "slash" | "mention" }>,
): string | null {
  const entries = overlay.kind === "slash"
    ? buildSlashPaletteEntries(ctx)
    : buildMentionPaletteEntries(ctx, overlay.scope);
  const matches = filterPaletteEntries(entries, overlay.query);
  const picked = matches[Math.min(Math.max(0, overlay.selectedIndex), Math.max(0, matches.length - 1))];
  if (!picked) return null;
  return picked.insertText ?? `${picked.label} `;
}
