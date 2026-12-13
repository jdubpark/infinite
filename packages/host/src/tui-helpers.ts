import { randomUUID } from "node:crypto";
import type { QueueDecision } from "./decision-queue.js";
import { summaryMember } from "./team-watch.js";
import { TUI_COMMANDS, filterTasks, matchMentionTargets, parseSlashInput } from "./tui-commands.js";
import { resolveDefaultProjectKey, selectedProjectOf } from "./tui-project-helpers.js";
import { renderSnapshotPlain } from "./tui-render.js";
import { TUI_LAUNCH_MODES } from "./tui-state.js";
import type {
  TuiAuthorityKind,
  TuiEffect,
  TuiLaunchMode,
  TuiOpenPrompt,
  TuiProjectChoice,
  TuiProvider,
  TuiState,
  TuiTaskFilter,
  TuiTaskFocus,
  TuiTaskItem,
  TuiTranscriptCell,
} from "./tui-types.js";

const PROVIDERS = new Set<TuiProvider>(["claude", "codex", "antigravity", "opencode", "grok", "demo"]);
const TASK_FILTERS = new Set<TuiTaskFilter>(["all", "needs-input", "working", "review", "sessions", "ended"]);
const MAX_TRANSCRIPT_CELLS = 250;

export const cleanTuiText = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
export const shortTuiId = (id: string) => cleanTuiText(id).slice(0, 8);

export function isLaunchMode(value: string): value is TuiLaunchMode {
  return (TUI_LAUNCH_MODES as readonly string[]).includes(value);
}

export function isProvider(value: string): value is TuiProvider {
  return PROVIDERS.has(value as TuiProvider);
}

export function isTaskFilter(value: string): value is TuiTaskFilter {
  return TASK_FILTERS.has(value as TuiTaskFilter);
}

export function tuiCell(
  authority: TuiAuthorityKind,
  headline: string,
  lines: string[] = [],
  taskIdentity?: string,
): TuiTranscriptCell {
  return {
    id: randomUUID(),
    at: new Date().toISOString(),
    authority,
    headline: cleanTuiText(headline),
    lines: lines.map(line => cleanTuiText(line)).filter(Boolean),
    ...(taskIdentity ? { taskIdentity } : {}),
  };
}

export function appendTuiCells(state: TuiState, added: readonly TuiTranscriptCell[]): TuiState {
  if (!added.length) return state;
  const transcript = [...state.transcript, ...added].slice(-MAX_TRANSCRIPT_CELLS);
  return { ...state, transcript };
}

function focusFromTaskItem(item: TuiTaskItem): TuiTaskFocus {
  return { kind: item.kind, id: item.id, title: item.title, projectLabel: item.projectLabel };
}

export function resolveExactOrPrefixTaskLookup(state: TuiState, query: string): TuiTaskFocus | null {
  const needle = query.trim().replace(/^@/, "");
  if (!needle) return state.focus;
  const exact = state.snapshot.tasks.find(item => item.id === needle || item.identity === needle);
  if (exact) return focusFromTaskItem(exact);
  const prefixMatches = state.snapshot.tasks.filter(item => item.id.toLowerCase().startsWith(needle.toLowerCase()));
  if (prefixMatches.length === 1) return focusFromTaskItem(prefixMatches[0]!);
  if (prefixMatches.length > 1) {
    throw new Error(
      `Ambiguous ID prefix "${cleanTuiText(needle)}"; matches ${prefixMatches.slice(0, 4).map(item => shortTuiId(item.id)).join(", ")}.`,
    );
  }
  return null;
}

export function resolveTaskLookup(state: TuiState, query: string): TuiTaskFocus | null {
  const byId = resolveExactOrPrefixTaskLookup(state, query);
  if (byId) return byId;
  const needle = query.trim().replace(/^@/, "");
  if (!needle) return state.focus;
  const ranked = matchMentionTargets(state.snapshot, needle);
  if (ranked.length > 0) return focusFromTaskItem(ranked[0]!);
  return null;
}

export function resolveAttachSessionTarget(state: TuiState, arg: string): { sessionId: string; monitorOnly: boolean } {
  const trimmed = arg.trim().replace(/^@/, "");
  if (trimmed) {
    const exact = state.snapshot.sessions.find(item => item.id === trimmed);
    if (exact) return { sessionId: exact.id, monitorOnly: Boolean(exact.managedBy || exact.team) };
    const prefix = state.snapshot.sessions.filter(item => item.id.toLowerCase().startsWith(trimmed.toLowerCase()));
    if (prefix.length === 1) {
      return { sessionId: prefix[0]!.id, monitorOnly: Boolean(prefix[0]!.managedBy || prefix[0]!.team) };
    }
    if (prefix.length > 1) throw new Error(`Session prefix "${cleanTuiText(trimmed)}" is ambiguous.`);
    throw new Error(`Session "${cleanTuiText(trimmed)}" was not found.`);
  }
  const openPrompt = state.openPrompt;
  if (openPrompt?.kind === "session") {
    const promptSession = state.snapshot.sessions.find(item => item.id === openPrompt.sessionId);
    const monitorOnly = openPrompt.terminalOnly
      ? false
      : Boolean(promptSession?.managedBy || promptSession?.team);
    return { sessionId: openPrompt.sessionId, monitorOnly };
  }
  if (state.focus?.kind === "session") {
    const detail = state.snapshot.focusedDetail;
    const managed = detail?.kind === "session" ? Boolean(detail.session.managedBy || detail.session.team) : false;
    return { sessionId: state.focus.id, monitorOnly: managed };
  }
  if (state.snapshot.focusedDetail?.kind === "mission") {
    const coordinatorId = state.snapshot.focusedDetail.mission.coordinator?.sessionId;
    if (coordinatorId) return { sessionId: coordinatorId, monitorOnly: true };
  }
  if (state.snapshot.focusedDetail?.kind === "team") {
    const coordinator = summaryMember(state.snapshot.focusedDetail.team);
    if (coordinator?.sessionId) return { sessionId: String(coordinator.sessionId), monitorOnly: true };
  }
  const running = state.snapshot.sessions.filter(
    item => !item.team && (item.status === "running" || item.status === "starting"),
  );
  if (running.length === 1) return { sessionId: running[0]!.id, monitorOnly: false };
  throw new Error("Focus a session or pass /attach <session-id>.");
}

export function promptFromQueueDecision(decision: QueueDecision): { focus: TuiTaskFocus; prompt: TuiOpenPrompt } {
  if (decision.kind === "mission") {
    return {
      focus: {
        kind: "mission",
        id: decision.origin.id,
        title: cleanTuiText(decision.origin.title) || decision.origin.id,
        projectLabel: cleanTuiText(decision.origin.projectId ?? "workspace"),
      },
      prompt: {
        kind: "mission",
        key: decision.key,
        missionId: decision.origin.id,
        decisionId: decision.decision.id,
        revision: decision.revision,
        title: cleanTuiText(decision.origin.title) || decision.origin.id,
        question: decision.decision.question,
        options: decision.decision.options,
        answerMode: decision.decision.answerMode,
        recommendation: decision.decision.recommendation,
      },
    };
  }
  if (decision.kind === "team") {
    return {
      focus: {
        kind: "team",
        id: decision.origin.id,
        title: cleanTuiText(decision.origin.title) || decision.origin.id,
        projectLabel: cleanTuiText(decision.origin.projectId ?? "project"),
      },
      prompt: {
        kind: "team",
        key: decision.key,
        teamId: decision.origin.id,
        decisionId: decision.decision.id,
        revision: decision.revision,
        title: cleanTuiText(decision.origin.title) || decision.origin.id,
        question: decision.decision.question,
        options: decision.decision.options,
        answerMode: decision.decision.answerMode,
        recommendation: decision.decision.recommendation,
        held: decision.held,
      },
    };
  }
  return {
    focus: {
      kind: "session",
      id: decision.origin.id,
      title: cleanTuiText(decision.origin.title) || decision.origin.id,
      projectLabel: cleanTuiText(decision.origin.projectId ?? decision.origin.team?.title ?? "session"),
    },
    prompt: {
      kind: "session",
      key: decision.key,
      sessionId: decision.origin.id,
      promptId: decision.prompt.id,
      title: cleanTuiText(decision.origin.title) || decision.origin.id,
      question: decision.prompt.title,
      detail: decision.prompt.detail,
      options: decision.prompt.options,
      acceptsText: decision.prompt.acceptsText,
      terminalOnly: Boolean(decision.terminalOnly),
      destructivePattern: decision.prompt.destructive?.pattern,
    },
  };
}

export { evaluateFocusSteering as focusedTaskIsSteerable } from "./tui-observe.js";

export function helpCell(): TuiTranscriptCell {
  const shortcuts = [
    "Keys: Enter send/answer/steer · \\+Enter or Alt+Enter newline · Tab cycle mode or complete · Esc back/new task",
    "Drawers: / commands · @ focus · Ctrl+T tasks · Alt+I inbox · Alt+S swarm · Alt+J approval · Ctrl+P project · Ctrl+D quit",
  ];
  const commandLines = TUI_COMMANDS.map(spec => `${spec.usage} — ${spec.summary}`);
  return tuiCell("system-notice", "Interactive CLI reference", [...shortcuts, ...commandLines]);
}

export function tasksSummaryCell(state: TuiState, filter: TuiTaskFilter): TuiTranscriptCell {
  const rows = filterTasks(state.snapshot.tasks, filter);
  if (!rows.length) return tuiCell("system-notice", `Tasks (${filter}): none`);
  return tuiCell(
    "system-notice",
    `Tasks (${filter} · ${rows.length})`,
    rows.slice(0, 20).map(
      item =>
        `[${item.kind} ${shortTuiId(item.id)} · ${item.status}${item.progress ? ` ${item.progress}` : ""}] ${item.title} (${item.projectLabel})`,
    ),
  );
}

export function inboxSummaryCell(state: TuiState): TuiTranscriptCell {
  const decisions = state.snapshot.decisionQueue;
  if (!decisions.length) return tuiCell("system-notice", "Inbox: 0 pending decisions");
  return tuiCell(
    "decision-needed",
    `Inbox (${decisions.length} pending)`,
    decisions.slice(0, 15).map((item, index) => {
      const prompt = item.kind === "session" ? item.prompt.title : item.decision.question;
      return `${index + 1}. [${item.kind} ${shortTuiId(item.origin.id)}] ${item.origin.title}: ${prompt}`;
    }),
  );
}

const LOCK_ALLOWED_COMMANDS = new Set(["retry", "discard", "status", "help", "clear", "quit"]);

export function focusKeyOf(focus: TuiTaskFocus | null | undefined): string | null {
  return focus ? `${focus.kind}:${focus.id}` : null;
}

export function restoreDraftIfEmpty(state: TuiState, draft: string | undefined): TuiState {
  if (!draft || state.composer.text) return state;
  return {
    ...state,
    composer: {
      ...state.composer,
      text: draft,
      cursor: draft.length,
      historyIndex: null,
    },
  };
}

export function effectFromInitialInput(state: TuiState, rawInput: string): TuiEffect {
  const parsed = parseSlashInput(rawInput);
  if (parsed) {
    return { kind: "run-command", name: parsed.spec?.name ?? parsed.rawName, arg: parsed.arg };
  }
  if (rawInput === "?") {
    return { kind: "run-command", name: "help", arg: "" };
  }
  return {
    kind: "submit",
    rawText: rawInput,
    pinnedPrompt: state.openPrompt,
    pinnedFocus: state.focus,
  };
}

export function effectAllowedWhileLocked(effect: TuiEffect): boolean {
  if (
    effect.kind === "quit" ||
    effect.kind === "refresh" ||
    effect.kind === "retry-pending" ||
    effect.kind === "discard-pending"
  ) {
    return true;
  }
  return effect.kind === "run-command" && LOCK_ALLOWED_COMMANDS.has(effect.name);
}

export function validatePinnedSubmission(
  currentFocus: TuiTaskFocus | null,
  currentPrompt: TuiOpenPrompt | null,
  pinnedPrompt?: TuiOpenPrompt | null,
  pinnedFocus?: TuiTaskFocus | null,
): TuiOpenPrompt | null {
  if (pinnedFocus !== undefined && focusKeyOf(pinnedFocus) !== focusKeyOf(currentFocus)) {
    throw new Error("The focused task changed before submission. Review the active focus and submit again.");
  }
  if (pinnedPrompt) {
    if (!currentPrompt || currentPrompt.key !== pinnedPrompt.key) {
      throw new Error("The selected prompt changed or was resolved before submission. Review the latest state first.");
    }
    if (
      (pinnedPrompt.kind === "mission" && currentPrompt.kind === "mission" && pinnedPrompt.revision !== currentPrompt.revision) ||
      (pinnedPrompt.kind === "team" && currentPrompt.kind === "team" && pinnedPrompt.revision !== currentPrompt.revision)
    ) {
      throw new Error("The decision revision changed while you were composing. Review the updated prompt before answering.");
    }
    return pinnedPrompt;
  }
  if (pinnedPrompt === null && currentPrompt) {
    throw new Error("A new decision prompt opened on this task before your steer was sent. Review the prompt before submitting.");
  }
  return currentPrompt;
}

export function applyLocalSlashCommand(
  state: TuiState,
  name: string,
  trimmedArg: string,
  commandLabel: string,
  tty: boolean,
): { handled: true; state: TuiState; resetFocus?: boolean } | { handled: false } {
  switch (name) {
    case "clear":
      return {
        handled: true,
        state: { ...state, transcript: [], scrollLinesFromBottom: 0, statusNotice: "Cleared transcript." },
      };
    case "help":
      return { handled: true, state: appendTuiCells(state, [tuiCell("owner-input", commandLabel), helpCell()]) };
    case "discard": {
      if (!state.pendingMutation) {
        return { handled: true, state: { ...state, statusNotice: "No unconfirmed request is active." } };
      }
      const dropped = state.pendingMutation;
      return {
        handled: true,
        state: appendTuiCells(
          { ...state, pendingMutation: null, statusNotice: `Cleared unconfirmed request ${shortTuiId(dropped.requestId)}.` },
          [tuiCell("system-notice", `Cleared local lock for ${dropped.label} (request ${dropped.requestId}). Check /status before resending.`)],
        ),
      };
    }
    case "new": {
      let nextMode = state.launchMode;
      if (trimmedArg) {
        const requested = trimmedArg.toLowerCase();
        if (!isLaunchMode(requested)) {
          throw new Error("Choose a launch mode: mission, ask, team, goal, or session.");
        }
        nextMode = requested;
      }
      return {
        handled: true,
        resetFocus: true,
        state: {
          ...state,
          launchMode: nextMode,
          focus: null,
          openPrompt: null,
          overlay: { kind: "none" },
          statusNotice: `New ${nextMode} composer ready.`,
        },
      };
    }
    case "mode": {
      if (!trimmedArg) {
        if (tty) {
          const selectedIndex = Math.max(0, TUI_LAUNCH_MODES.indexOf(state.launchMode));
          return { handled: true, state: { ...state, overlay: { kind: "modes", selectedIndex } } };
        }
        return {
          handled: true,
          state: appendTuiCells(state, [
            tuiCell("system-notice", `Current launch mode: ${state.launchMode} (options: ${TUI_LAUNCH_MODES.join(", ")})`),
          ]),
        };
      }
      const requested = trimmedArg.toLowerCase();
      if (!isLaunchMode(requested)) {
        throw new Error("Supported modes: mission, ask, team, goal, session.");
      }
      return {
        handled: true,
        resetFocus: true,
        state: { ...state, launchMode: requested, focus: null, openPrompt: null, statusNotice: `Launch mode set to ${requested}.` },
      };
    }
    case "provider": {
      if (!trimmedArg) {
        const teamNote = state.teamProvider ?? `host lineup (${state.snapshot.defaultTeamProvider ?? "none"})`;
        return {
          handled: true,
          state: appendTuiCells(state, [
            tuiCell("owner-input", commandLabel),
            tuiCell("system-notice", `Session provider: ${state.sessionProvider} · Team provider: ${teamNote}`),
          ]),
        };
      }
      const requested = trimmedArg.toLowerCase();
      if (requested === "default" || requested === "lineup") {
        return { handled: true, state: { ...state, teamProvider: undefined, statusNotice: "Team launches now use the host lineup." } };
      }
      if (!isProvider(requested)) {
        throw new Error("Supported providers: claude, codex, antigravity, opencode, grok (or default for host team lineup).");
      }
      return {
        handled: true,
        state: { ...state, sessionProvider: requested, teamProvider: requested, statusNotice: `Provider set to ${requested}.` },
      };
    }
    case "project": {
      if (!trimmedArg) {
        if (tty) {
          const index = Math.max(0, state.snapshot.projects.findIndex(item => item.key === state.selectedProjectKey));
          return { handled: true, state: { ...state, overlay: { kind: "projects", selectedIndex: index } } };
        }
        const current = selectedProjectOf(state);
        return {
          handled: true,
          state: appendTuiCells(state, [
            tuiCell(
              "system-notice",
              `Active project: ${current?.repoName ?? "none"}`,
              state.snapshot.projects.map(item => `${item.key} — ${item.groupName} / ${item.repoName}${item.boundToCwd ? " [cwd]" : ""}`),
            ),
          ]),
        };
      }
      const key = resolveDefaultProjectKey(state.snapshot.projects, trimmedArg);
      const chosen = state.snapshot.projects.find(item => item.key === key);
      return {
        handled: true,
        state: appendTuiCells(
          { ...state, selectedProjectKey: key, statusNotice: `Project set to ${chosen?.repoName ?? key}.` },
          [tuiCell("system-notice", `Switched target project to ${chosen?.groupName ?? key} (${chosen?.checkoutName ?? chosen?.repoName ?? key}).`)],
        ),
      };
    }
    case "tasks": {
      const filterArg = trimmedArg.toLowerCase() || "all";
      if (!isTaskFilter(filterArg)) {
        throw new Error("Filter must be one of: all, needs-input, working, review, sessions, ended.");
      }
      return {
        handled: true,
        state: tty
          ? { ...state, overlay: { kind: "tasks", filter: filterArg, selectedIndex: 0 } }
          : appendTuiCells(state, [tasksSummaryCell(state, filterArg)]),
      };
    }
    case "inbox":
      return {
        handled: true,
        state: tty ? { ...state, overlay: { kind: "inbox", selectedIndex: 0 } } : appendTuiCells(state, [inboxSummaryCell(state)]),
      };
    default:
      return { handled: false };
  }
}

export function emitNonTtyTuiOutput(
  state: TuiState,
  selectedProject: TuiProjectChoice | undefined,
  initialInput: string,
  json: boolean,
  commandFailed: boolean,
  writeOut: (chunk: string) => void,
  extraJson?: Record<string, unknown>,
): void {
  if (initialInput && commandFailed) {
    process.exitCode = 1;
  }
  if (json) {
    console.log(
      JSON.stringify(
        initialInput
          ? {
              ok: !commandFailed,
              selectedProject: selectedProject ?? null,
              focus: state.focus,
              openPrompt: state.openPrompt,
              pendingMutation: state.pendingMutation,
              transcript: state.transcript,
              snapshot: state.snapshot,
              ...(extraJson ?? {}),
            }
          : { ...state.snapshot, ...(extraJson ?? {}) },
        null,
        2,
      ),
    );
    return;
  }
  const lines: string[] = [];
  if (state.transcript.length > 0 && initialInput) {
    for (const entry of state.transcript) {
      lines.push(`[${entry.authority}] ${entry.headline}`);
      for (const detail of entry.lines) lines.push(`  ${detail}`);
    }
    lines.push("");
  }
  lines.push(renderSnapshotPlain(state.snapshot, state.focus, selectedProject));
  writeOut(`${lines.join("\n")}\n`);
}
