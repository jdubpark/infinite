import { setTimeout as delay } from "node:timers/promises";
import { runBoard } from "./board-cli.js";
import type { ClientApi, ClientConfig } from "./client-api.js";
import type { ProductGoal } from "./goal-types.js";
import { runMissionWatch } from "./mission-watch.js";
import { pullTeamBranch } from "./team-pull.js";
import { runTeamWatch, type BoardEntryCache } from "./team-watch-board.js";
import { applyAccountSlashCommand } from "./tui-accounts.js";
import {
  executePendingMutation, fetchTuiHostSnapshot, parseSessionLaunchArgs, prepareHaltCommand,
  prepareLaunchMutation, prepareLifecycleMutation, preparePromptAnswerMutation, prepareSignalMutation,
  prepareSteerMutation, resolveDefaultProjectKey, runAccountsQuery, runDigestQuery, runUsageQuery, selectedProjectOf,
} from "./tui-actions.js";
import {
  appendTuiCells, applyLocalSlashCommand, cleanTuiText, effectAllowedWhileLocked, effectFromInitialInput,
  emitNonTtyTuiOutput, focusKeyOf, focusedTaskIsSteerable, inboxSummaryCell, promptFromQueueDecision,
  resolveAttachSessionTarget, resolveExactOrPrefixTaskLookup, resolveTaskLookup, restoreDraftIfEmpty,
  shortTuiId, tasksSummaryCell, tuiCell, validatePinnedSubmission,
} from "./tui-helpers.js";
import { createTuiInputParser } from "./tui-input.js";
import { createObserverMemory, deriveOpenPrompt, formatFocusedStatusCells, observeHostSnapshot } from "./tui-observe.js";
import { sameProjectTarget } from "./tui-project-helpers.js";
import { renderTuiFrame } from "./tui-render.js";
import { buildOverlayView, createInitialTuiState, reduceTuiInput } from "./tui-state.js";
import { buildSwarmJsonOutput, executeSwarmSlashCommand, loadSwarmEntryDetail, syncBackgroundTuiState } from "./tui-swarm.js";
import type { TuiEffect, TuiOpenPrompt, TuiPendingMutation, TuiTaskFocus } from "./tui-types.js";
import { enrichSessionLaunchMutation, handleWaveP1SlashCommand, parseWaveP1SessionArgs } from "./tui-wave-p1.js";
import { expandComposerPrompt, expandSlashProseArg, formatWaveP2MutationOutcome, planWaveP2SlashCommand } from "./tui-wave-p2.js";
import type { ComposerQuoteChip } from "./wave-p2-types.js";

export interface InteractiveTuiRuntime {
  input?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
  output?: NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };
  tty?: boolean;
  color?: boolean;
  pollIntervalMs?: number;
  escapeTimeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  attachSession?: (sessionId: string, monitorOnly: boolean, signal?: AbortSignal) => Promise<void>;
}

export async function runInteractiveTui(
  api: ClientApi,
  config: ClientConfig,
  configPath: string,
  options: Record<string, string | boolean>,
  positional: readonly string[] = [],
  runtime: InteractiveTuiRuntime = {},
): Promise<boolean> {
  const input = runtime.input ?? process.stdin;
  const output = runtime.output ?? process.stdout;
  const json = Boolean(options["--json"]);
  const tty = json ? false : (runtime.tty ?? Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function"));
  const color = runtime.color ?? Boolean(tty && !process.env.NO_COLOR);
  const pollIntervalMs = runtime.pollIntervalMs ?? 1800;
  const escapeTimeoutMs = runtime.escapeTimeoutMs ?? 25;
  const cwd = runtime.cwd ?? process.cwd();
  const explicitProject = options["--project"] === undefined ? undefined : String(options["--project"]);

  const abort = new AbortController();
  const onExternalAbort = () => abort.abort();
  if (runtime.signal) {
    if (runtime.signal.aborted) abort.abort();
    else runtime.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const observerMemory = createObserverMemory();
  const teamEntryCaches = new Map<string, BoardEntryCache>();
  const initialSnapshot = await fetchTuiHostSnapshot(
    api,
    config,
    configPath,
    null,
    undefined,
    abort.signal,
    cwd,
    teamEntryCaches,
  );
  const selectedProjectKey = resolveDefaultProjectKey(initialSnapshot.projects, explicitProject, config.projectId);
  let state = createInitialTuiState(initialSnapshot, { selectedProjectKey });
  if (options["--sprite"]) state = { ...state, defaultExecutionLocation: "sprite" };
  else if (options["--cloud"]) state = { ...state, defaultExecutionLocation: "cloud" };
  const initialObserved = observeHostSnapshot(observerMemory, initialSnapshot, null);
  state = appendTuiCells(state, initialObserved);

  let active = true;
  let suspended = false;
  let terminalEntered = false;
  let mutationInFlight = false;
  let commandFailed = false;
  let nonTtySwarmJson: Record<string, unknown> | undefined;
  let syncGeneration = 0;
  let wakePoll = new AbortController();
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;

  const clearEscapeTimer = () => {
    if (escapeTimer !== undefined) {
      clearTimeout(escapeTimer);
      escapeTimer = undefined;
    }
  };

  const writeOut = (chunk: string) => {
    output.write(chunk);
  };

  const enterTerminalMode = () => {
    if (!tty || terminalEntered) return;
    writeOut("\x1b[?1049h\x1b[?2004h");
    input.setRawMode?.(true);
    if ("setEncoding" in input && typeof input.setEncoding === "function") {
      input.setEncoding("utf8");
    }
    if ("resume" in input && typeof input.resume === "function") {
      input.resume();
    }
    terminalEntered = true;
  };

  const leaveTerminalMode = () => {
    if (!tty || !terminalEntered) return;
    clearEscapeTimer();
    input.setRawMode?.(false);
    if ("pause" in input && typeof input.pause === "function") {
      input.pause();
    }
    writeOut("\x1b[?2004l\x1b[?25h\x1b[0m\x1b[?1049l");
    terminalEntered = false;
  };

  const paint = () => {
    if (!tty || suspended || !active) return;
    const overlayView = buildOverlayView(state);
    const frame = renderTuiFrame(state, overlayView, {
      columns: output.columns || 80,
      rows: output.rows || 24,
      color,
      synchronized: color,
    });
    if (state.scrollLinesFromBottom > frame.maxScrollLines) {
      state = { ...state, scrollLinesFromBottom: frame.maxScrollLines };
    }
    writeOut(frame.ansi);
  };

  const syncSnapshot = async () => {
    const myGen = ++syncGeneration;
    const focusAtStart = state.focus;
    const focusKeyAtStart = focusKeyOf(focusAtStart);
    const nextSnapshot = await fetchTuiHostSnapshot(
      api,
      config,
      configPath,
      focusAtStart,
      state.snapshot,
      abort.signal,
      cwd,
      teamEntryCaches,
    );
    if (myGen !== syncGeneration || focusKeyOf(state.focus) !== focusKeyAtStart) {
      return;
    }
    const nextPrompt = deriveOpenPrompt(nextSnapshot, state.focus, state.openPrompt);
    const nextCells = observeHostSnapshot(observerMemory, nextSnapshot, state.focus, undefined, nextPrompt);
    let nextProjectKey = state.selectedProjectKey;
    let lostProjectNotice: string | undefined;
    if (nextProjectKey) {
      const previousChoice = selectedProjectOf(state);
      const nextChoice = nextSnapshot.projects.find(item => item.key === nextProjectKey);
      if (!sameProjectTarget(previousChoice, nextChoice)) {
        nextProjectKey = "";
        lostProjectNotice = "Selected project changed or is no longer available. Choose a project with /project or Ctrl+P.";
      }
    }
    const nextNotice = nextSnapshot.pollError ?? lostProjectNotice;
    state = appendTuiCells(
      {
        ...state,
        snapshot: nextSnapshot,
        selectedProjectKey: nextProjectKey,
        ...(lostProjectNotice ? { pendingRewind: null } : {}),
        openPrompt: nextPrompt,
        ...(nextNotice ? { statusNotice: nextNotice } : {}),
      },
      nextCells,
    );
    const bgPatch = await syncBackgroundTuiState(api, state, teamEntryCaches, abort.signal).catch(() => ({}));
    if (myGen === syncGeneration && Object.keys(bgPatch).length > 0) state = { ...state, ...bgPatch };
  };

  const runMutation = async (mutation: TuiPendingMutation) => {
    syncGeneration += 1;
    mutationInFlight = true;
    state = {
      ...state,
      pendingMutation: { ...mutation, phase: "submitting" },
      busyLabel: `Submitting ${mutation.label}…`,
      statusNotice: "",
    };
    paint();
    try {
      const outcome = await executePendingMutation(api, mutation, abort.signal);
      syncGeneration += 1;
      if (outcome.kind === "confirmed") {
        const waveP2 = mutation.waveP2Format ? formatWaveP2MutationOutcome(mutation, outcome.result) : undefined;
        state = appendTuiCells(
          {
            ...state,
            pendingMutation: null,
            ...(mutation.waveP2Format === "rewind" ? { pendingRewind: null } : {}),
            busyLabel: null,
            statusNotice: waveP2?.statusNotice ?? "",
            ...(outcome.focus ? { focus: outcome.focus, openPrompt: null, ...(outcome.focus.kind === "session" ? { selectedSessionId: outcome.focus.id } : {}) } : { openPrompt: null }),
          },
          [waveP2?.cell ?? outcome.cell],
        );
        await syncSnapshot().catch(() => {});
        paint();
        return;
      }
      commandFailed = true;
      if (outcome.kind === "refused") {
        const nextState = restoreDraftIfEmpty(
          {
            ...state,
            pendingMutation: null,
            ...(mutation.waveP2Format === "rewind" ? { pendingRewind: null } : {}),
            busyLabel: null,
            statusNotice: outcome.message,
          },
          outcome.restoreDraft,
        );
        state = appendTuiCells(nextState, [outcome.cell]);
        await syncSnapshot().catch(() => {});
        paint();
        return;
      }
      state = appendTuiCells(
        {
          ...state,
          pendingMutation: { ...outcome.mutation, phase: "uncertain" },
          busyLabel: null,
          statusNotice: outcome.message,
        },
        [tuiCell("error", outcome.message)],
      );
      paint();
    } finally {
      mutationInFlight = false;
    }
  };

  const withSuspendedTerminal = async (task: () => Promise<void>) => {
    if (!tty) {
      throw new Error("Interactive terminal views require a live TTY.");
    }
    suspended = true;
    clearEscapeTimer();
    input.off("data", onData);
    output.off("resize", paint);
    leaveTerminalMode();
    try {
      await task();
    } finally {
      if (active && !abort.signal.aborted) {
        enterTerminalMode();
        input.on("data", onData);
        output.on("resize", paint);
        suspended = false;
        await syncSnapshot().catch(() => {});
        paint();
      }
    }
  };

  const openWatchSurface = async (target: TuiTaskFocus, mode: "watch" | "logs" | "board") => {
    if (target.kind === "session") {
      if (!tty || !runtime.attachSession) {
        throw new Error("Live terminal attachment requires an interactive TTY.");
      }
      await withSuspendedTerminal(async () => {
        await runtime.attachSession!(target.id, true, abort.signal);
      });
      return;
    }
    if (!tty) {
      await syncSnapshot();
      if (state.snapshot.focusedDetail) {
        state = appendTuiCells(state, formatFocusedStatusCells(state.snapshot.focusedDetail));
      }
      return;
    }
    if (target.kind === "mission") {
      if (mode !== "watch") {
        state = appendTuiCells(state, [
          tuiCell("system-notice", "Use /watch on a mission (subteam logs and boards are accessible by focusing a subteam)."),
        ]);
        paint();
        return;
      }
      await withSuspendedTerminal(async () => {
        await runMissionWatch(api, target.id, { signal: abort.signal });
      });
      return;
    }
    if (target.kind === "team") {
      await withSuspendedTerminal(async () => {
        await runTeamWatch({
          subcommand: "watch",
          id: target.id,
          options: { json: false, logs: mode === "logs", board: mode === "board", signal: abort.signal },
          api,
        });
      });
      return;
    }
    const cachedGoal =
      state.snapshot.focusedDetail?.kind === "goal" && state.snapshot.focusedDetail.goal.id === target.id
        ? state.snapshot.focusedDetail.goal
        : await api.json<ProductGoal>(`/goals/${encodeURIComponent(target.id)}`, undefined, abort.signal);
    const activeTeamId = cachedGoal.activeTeamId;
    if (!activeTeamId) {
      state = appendTuiCells(state, [
        tuiCell("system-notice", `Goal ${shortTuiId(target.id)} has no active cycle team to watch right now. Use /status for goal details.`),
      ]);
      paint();
      return;
    }
    await withSuspendedTerminal(async () => {
      await runTeamWatch({
        subcommand: "watch",
        id: activeTeamId,
        options: { json: false, logs: mode === "logs", board: mode === "board", signal: abort.signal },
        api,
      });
    });
  };

  const handleSlashCommand = async (
    name: string,
    arg: string,
    pinnedPrompt?: TuiOpenPrompt | null,
    pinnedFocus?: TuiTaskFocus | null,
    chips?: readonly ComposerQuoteChip[],
  ) => {
    const trimmedArg = arg.trim();
    const commandLabel = `/${name}${trimmedArg ? ` ${trimmedArg}` : ""}`;
    const localResult = applyLocalSlashCommand(state, name, trimmedArg, commandLabel, tty);
    if (localResult.handled) {
      if (localResult.resetFocus) syncGeneration += 1;
      state = localResult.resetFocus
        ? { ...localResult.state, selectedSessionId: undefined, activeThread: null, followUps: undefined, followUpsPausedReason: undefined, pendingRewind: null }
        : name === "project" && localResult.state.selectedProjectKey !== state.selectedProjectKey
          ? { ...localResult.state, pendingRewind: null }
          : localResult.state;
      paint();
      return;
    }
    const p1Arg = (name === "steer" || name === "queue") ? expandSlashProseArg(name, trimmedArg, chips) : trimmedArg;
    const p1Result = await handleWaveP1SlashCommand(api, state, name, p1Arg, commandLabel, abort.signal);
    if (p1Result.handled) {
      syncGeneration += 1;
      state = p1Result.state;
      paint();
      if (p1Result.refreshSnapshot) { await syncSnapshot().catch(() => {}); paint(); }
      return;
    }
    const p2Plan = await planWaveP2SlashCommand(api, state, name, trimmedArg, commandLabel, abort.signal, {
      tty, json, forPendingQueue: true, ...(chips?.length ? { chips } : {}),
    });
    if (p2Plan.handled) {
      if (p2Plan.kind === "mutation") {
        state = appendTuiCells(
          p2Plan.clearPendingRewind ? { ...state, pendingRewind: null } : state,
          [tuiCell("owner-input", commandLabel)],
        );
        await runMutation(p2Plan.mutation);
        return;
      }
      syncGeneration += 1;
      state = p2Plan.state;
      paint();
      if (p2Plan.refreshSnapshot) { await syncSnapshot().catch(() => {}); paint(); }
      return;
    }

    switch (name) {
      case "quit": {
        active = false;
        abort.abort();
        wakePoll.abort();
        return;
      }
      case "retry": {
        if (!state.pendingMutation) {
          state = { ...state, statusNotice: "No unconfirmed request is waiting to retry." };
          paint();
          return;
        }
        await runMutation(state.pendingMutation);
        return;
      }
      case "focus": {
        if (!trimmedArg) throw new Error("Usage: /focus <id-or-title>");
        const target = resolveTaskLookup(state, trimmedArg);
        if (!target) throw new Error(`No task matched "${cleanTuiText(trimmedArg)}".`);
        syncGeneration += 1;
        state = appendTuiCells(
          { ...state, focus: target, openPrompt: null, pendingRewind: null, selectedSessionId: target.kind === "session" ? target.id : undefined, statusNotice: `Focused ${target.kind} ${shortTuiId(target.id)}.` },
          [tuiCell("owner-input", commandLabel)],
        );
        await syncSnapshot();
        paint();
        return;
      }
      case "status": {
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        state = { ...state, busyLabel: "Refreshing status…" };
        paint();
        try {
          await syncSnapshot();
        } finally {
          state = { ...state, busyLabel: null };
        }
        if (state.snapshot.focusedDetail) {
          state = appendTuiCells(state, formatFocusedStatusCells(state.snapshot.focusedDetail));
        } else {
          state = appendTuiCells(state, [tasksSummaryCell(state, "all"), inboxSummaryCell(state)]);
        }
        paint();
        return;
      }
      case "mission":
      case "ask":
      case "team":
      case "goal": {
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareLaunchMutation(api, state, expandSlashProseArg(name, trimmedArg, chips), { mode: name, restoreDraft: commandLabel });
        await runMutation(mutation);
        return;
      }
      case "session": {
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const p1 = parseWaveP1SessionArgs(trimmedArg);
        const parsed = parseSessionLaunchArgs(p1.remainingArg);
        const sessionPrompt = chips?.length ? expandComposerPrompt(parsed.prompt, chips) : parsed.prompt;
        const rawMutation = await prepareLaunchMutation(api, state, sessionPrompt, {
          mode: "session",
          ...(parsed.provider ? { provider: parsed.provider } : {}),
          ...(parsed.accountId ? { accountId: parsed.accountId } : {}),
          ...(parsed.instanceId ? { instanceId: parsed.instanceId } : {}),
          restoreDraft: commandLabel,
        });
        await runMutation(enrichSessionLaunchMutation(rawMutation, state, p1));
        return;
      }
      case "answer": {
        const answerText = expandSlashProseArg(name, trimmedArg, chips);
        if (!answerText) throw new Error("Usage: /answer <option-# or text>");
        const currentPrompt = state.openPrompt ?? deriveOpenPrompt(state.snapshot, state.focus, state.openPrompt);
        const prompt = validatePinnedSubmission(state.focus, currentPrompt, pinnedPrompt, pinnedFocus);
        if (!prompt) {
          throw new Error("The focused task has no open question or prompt. Check /inbox for pending decisions.");
        }
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await preparePromptAnswerMutation(api, prompt, answerText, commandLabel);
        await runMutation(mutation);
        return;
      }
      case "steer": {
        const steerText = expandSlashProseArg(name, trimmedArg, chips);
        if (!steerText) throw new Error("Usage: /steer <direction>");
        const focus = state.focus;
        if (!focus) throw new Error("Focus a mission, team, goal, or session before running /steer.");
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareSteerMutation(api, focus, steerText, commandLabel);
        await runMutation(mutation);
        return;
      }
      case "pause":
      case "resume": {
        const target = trimmedArg ? resolveExactOrPrefixTaskLookup(state, trimmedArg) : state.focus;
        if (!target) {
          throw new Error(
            trimmedArg
              ? `No task matched exact ID or unique prefix "${cleanTuiText(trimmedArg)}".`
              : `Focus a task or pass /${name} <exact-id-or-prefix>.`,
          );
        }
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareLifecycleMutation(api, target, name);
        await runMutation(mutation);
        return;
      }
      case "cancel": {
        const parts = trimmedArg.split(/\s+/).filter(Boolean);
        const confirmedFlag = parts.includes("--yes");
        const query = parts.filter(part => part !== "--yes").join(" ");
        const target = query ? resolveExactOrPrefixTaskLookup(state, query) : state.focus;
        if (!target) {
          throw new Error(
            query
              ? `No task matched exact ID or unique prefix "${cleanTuiText(query)}".`
              : "Focus a task or pass /cancel <exact-id-or-prefix>.",
          );
        }
        if (!tty && !confirmedFlag) {
          throw new Error("Non-interactive /cancel requires --yes and an exact ID or unique ID prefix.");
        }
        if (tty && !confirmedFlag) {
          state = { ...state, overlay: { kind: "confirm-cancel", target } };
          paint();
          return;
        }
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareLifecycleMutation(api, target, "cancel");
        await runMutation(mutation);
        return;
      }
      case "continue": {
        const focus = state.focus;
        if (!focus) throw new Error("Focus a blocked team run before running /continue.");
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareLifecycleMutation(api, focus, "continue", trimmedArg);
        await runMutation(mutation);
        return;
      }
      case "extend": {
        const focus = state.focus;
        if (!focus) throw new Error("Focus a mission or goal before running /extend <minutes|Nh|Nm>.");
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = await prepareLifecycleMutation(api, focus, "extend", trimmedArg);
        await runMutation(mutation);
        return;
      }
      case "watch":
      case "logs": {
        if (!state.focus) throw new Error(`Focus a task first, then run /${name}.`);
        await openWatchSurface(state.focus, name);
        return;
      }
      case "swarm": {
        const res = await executeSwarmSlashCommand(api, state, trimmedArg, commandLabel, { tty, json }, teamEntryCaches, abort.signal);
        state = res.state;
        if (res.jsonSummary) nonTtySwarmJson = res.jsonSummary;
        paint();
        return;
      }
      case "board": {
        if (state.focus && (state.focus.kind === "team" || state.focus.kind === "goal")) {
          await openWatchSurface(state.focus, "board");
          return;
        }
        if (!tty) {
          state = appendTuiCells(state, [tasksSummaryCell(state, "all")]);
          return;
        }
        const project = selectedProjectOf(state);
        await withSuspendedTerminal(async () => {
          await runBoard(api, config, configPath, project ? { "--project": project.groupId } : {}, { signal: abort.signal });
        });
        return;
      }
      case "attach": {
        if (!tty || !runtime.attachSession) {
          throw new Error("Live terminal attachment requires an interactive TTY.");
        }
        const resolved = resolveAttachSessionTarget(state, trimmedArg);
        await withSuspendedTerminal(async () => {
          await runtime.attachSession!(resolved.sessionId, resolved.monitorOnly, abort.signal);
        });
        return;
      }
      case "pull": {
        const targetId = trimmedArg || (state.focus?.kind === "team" ? state.focus.id : "");
        if (!targetId) throw new Error("Focus a ready-for-review team or pass /pull <team-id>.");
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        state = { ...state, busyLabel: `Pulling team ${shortTuiId(targetId)}…` };
        paint();
        try {
          const pulled = await pullTeamBranch(api, config, configPath, targetId, cwd);
          const summary = pulled.upToDate
            ? `Local branch ${cleanTuiText(pulled.branch)} already contains ${cleanTuiText(pulled.head).slice(0, 12)}`
            : `Pulled local branch ${cleanTuiText(pulled.branch)} at ${cleanTuiText(pulled.head).slice(0, 12)}`;
          state = appendTuiCells(
            { ...state, busyLabel: null },
            [tuiCell("system-notice", summary, [`Switch locally with: git switch ${cleanTuiText(pulled.branch)}`])],
          );
        } finally {
          state = { ...state, busyLabel: null };
        }
        paint();
        return;
      }
      case "signal": {
        const project = selectedProjectOf(state);
        if (!project) throw new Error("Select an enrolled project before recording a signal.");
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const mutation = prepareSignalMutation(project.checkoutId ?? project.repoProjectId, expandSlashProseArg(name, trimmedArg, chips), commandLabel);
        await runMutation(mutation);
        return;
      }
      case "halt": {
        const project = selectedProjectOf(state);
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const plan = await prepareHaltCommand(
          api,
          project ? (project.checkoutId ?? project.repoProjectId) : undefined,
          trimmedArg,
          commandLabel,
        );
        if (plan.kind === "read") {
          state = appendTuiCells(state, [plan.cell]);
          paint();
          return;
        }
        await runMutation(plan.mutation);
        return;
      }
      case "digest": {
        const hours = trimmedArg ? Number(trimmedArg) : 24;
        if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
          throw new Error("Usage: /digest [1..168]");
        }
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const digestCells = await runDigestQuery(api, hours);
        state = appendTuiCells(state, digestCells);
        paint();
        return;
      }
      case "usage": {
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const usageCell = await runUsageQuery(api, state.snapshot.providerAccounts);
        state = appendTuiCells(state, [usageCell]);
        paint();
        return;
      }
      case "accounts": {
        state = appendTuiCells(state, [tuiCell("owner-input", commandLabel)]);
        const accountsResult = await runAccountsQuery(api, trimmedArg);
        state = appendTuiCells(
          {
            ...state,
            snapshot: {
              ...state.snapshot,
              providerAccounts: accountsResult.providerAccounts,
              quotaPools: accountsResult.providerAccounts.quotaPools,
            },
          },
          [accountsResult.cell],
        );
        paint();
        return;
      }
      case "account": {
        state = applyAccountSlashCommand(state, trimmedArg, commandLabel);
        paint();
        return;
      }
      default: {
        throw new Error(`Unknown command "/${cleanTuiText(name)}". Run /help to list available commands.`);
      }
    }
  };

  const handleNaturalSubmit = async (
    rawText: string,
    pinnedPrompt?: TuiOpenPrompt | null,
    pinnedFocus?: TuiTaskFocus | null,
  ) => {
    const currentPrompt = state.openPrompt ?? deriveOpenPrompt(state.snapshot, state.focus, state.openPrompt);
    const prompt = validatePinnedSubmission(state.focus, currentPrompt, pinnedPrompt, pinnedFocus);
    if (prompt) {
      const promptTarget = prompt.kind === "mission" ? prompt.missionId : prompt.kind === "team" ? prompt.teamId : prompt.sessionId;
      state = appendTuiCells(state, [tuiCell("owner-input", `[answer ${prompt.kind} ${shortTuiId(promptTarget)}] ${rawText}`)]);
      const mutation = await preparePromptAnswerMutation(api, prompt, rawText);
      await runMutation(mutation);
      return;
    }
    const focus = state.focus;
    if (focus) {
      const check = focusedTaskIsSteerable(state);
      if (!check.ok) {
        commandFailed = true;
        state = appendTuiCells(
          restoreDraftIfEmpty({ ...state, statusNotice: check.reason }, rawText),
          [tuiCell("owner-input", rawText), tuiCell("system-notice", check.reason)],
        );
        paint();
        return;
      }
      state = appendTuiCells(state, [tuiCell("owner-input", `[steer ${focus.kind} ${shortTuiId(focus.id)}] ${rawText}`)]);
      const mutation = await prepareSteerMutation(api, focus, rawText);
      await runMutation(mutation);
      return;
    }
    const project = selectedProjectOf(state);
    const targetName = project
      ? state.launchMode === "mission" || state.launchMode === "ask"
        ? project.groupName
        : (project.checkoutName ?? project.repoName)
      : "workspace";
    state = appendTuiCells(state, [tuiCell("owner-input", `[new ${state.launchMode} · ${targetName}] ${rawText}`)]);
    const rawMutation = await prepareLaunchMutation(api, state, rawText);
    const mutation = state.launchMode === "session" ? enrichSessionLaunchMutation(rawMutation, state) : rawMutation;
    await runMutation(mutation);
  };

  let effectQueue = Promise.resolve();

  const applyEffect = async (effect: TuiEffect) => {
    if ((state.pendingMutation !== null || mutationInFlight) && !effectAllowedWhileLocked(effect)) {
      commandFailed = true;
      const notice = "An unconfirmed request is locked. Resolve it with Enter (/retry), Esc (/discard), or /status first.";
      state = appendTuiCells({ ...state, statusNotice: notice }, [tuiCell("error", notice)]);
      paint();
      return;
    }
    const draftToRestore =
      effect.kind === "submit"
        ? effect.rawText
        : effect.kind === "run-command" &&
            ["mission", "ask", "team", "goal", "session", "answer", "steer", "signal", "halt"].includes(effect.name)
          ? `/${effect.name}${effect.arg ? ` ${effect.arg}` : ""}`
          : undefined;
    try {
      switch (effect.kind) {
        case "quit": {
          active = false;
          abort.abort();
          wakePoll.abort();
          return;
        }
        case "refresh": {
          state = { ...state, busyLabel: "Refreshing…" };
          paint();
          try {
            await syncSnapshot();
          } finally {
            state = { ...state, busyLabel: null };
          }
          state = { ...state, statusNotice: "Refreshed." };
          paint();
          return;
        }
        case "select-project": {
          const chosen = state.snapshot.projects.find(item => item.key === effect.project.key);
          if (!sameProjectTarget(effect.project, chosen)) {
            commandFailed = true;
            const notice = "Selected project changed before selection applied. Choose a project with /project or Ctrl+P.";
            state = appendTuiCells(
              { ...state, selectedProjectKey: "", pendingRewind: null, statusNotice: notice },
              [tuiCell("error", notice)],
            );
            paint();
            return;
          }
          state = {
            ...state,
            selectedProjectKey: chosen!.key,
            ...(chosen!.key !== state.selectedProjectKey ? { pendingRewind: null } : {}),
            statusNotice: `Project set to ${chosen!.repoName}.`,
          };
          paint();
          return;
        }
        case "focus-task": {
          syncGeneration += 1;
          state = appendTuiCells(
            { ...state, focus: effect.task, openPrompt: null, pendingRewind: null, selectedSessionId: effect.task.kind === "session" ? effect.task.id : undefined, statusNotice: effect.statusNotice ?? `Focused ${effect.task.kind} ${shortTuiId(effect.task.id)}.` },
            [tuiCell("system-notice", `Focused ${effect.task.kind} ${shortTuiId(effect.task.id)} "${effect.task.title}" (${effect.task.projectLabel}).`)],
          );
          paint();
          await syncSnapshot();
          paint();
          return;
        }
        case "focus-decision": {
          syncGeneration += 1;
          const resolved = promptFromQueueDecision(effect.decision);
          state = appendTuiCells(
            {
              ...state,
              focus: resolved.focus,
              openPrompt: resolved.prompt,
              ...(resolved.focus.kind === "session" ? { selectedSessionId: resolved.focus.id } : {}),
              statusNotice: effect.statusNotice ?? "Type an option number or answer and press Enter.",
            },
            [
              tuiCell(
                "decision-needed",
                `${resolved.focus.kind} ${shortTuiId(resolved.focus.id)} "${resolved.focus.title}": ${resolved.prompt.question}`,
                resolved.prompt.kind === "session"
                  ? resolved.prompt.options.map((opt, idx) => `${idx + 1}. ${opt.label}`)
                  : resolved.prompt.options.map((opt, idx) => `${idx + 1}. ${opt}`),
              ),
            ],
          );
          paint();
          await syncSnapshot();
          paint();
          return;
        }
        case "swarm-sync": {
          await syncSnapshot().catch(() => {});
          paint();
          return;
        }
        case "swarm-load-detail": {
          state = await loadSwarmEntryDetail(api, state, effect.runId, effect.entryId, abort.signal);
          paint();
          return;
        }
        case "retry-pending": {
          if (state.pendingMutation) await runMutation(state.pendingMutation);
          return;
        }
        case "discard-pending": {
          await handleSlashCommand("discard", "");
          return;
        }
        case "confirm-cancel-task": {
          const mutation = await prepareLifecycleMutation(api, effect.target, "cancel");
          await runMutation(mutation);
          return;
        }
        case "open-watch": {
          await openWatchSurface(effect.target, effect.mode);
          return;
        }
        case "open-board": {
          await handleSlashCommand("board", "");
          return;
        }
        case "open-attach": {
          if (!tty || !runtime.attachSession) {
            throw new Error("Live terminal attachment requires an interactive TTY.");
          }
          await withSuspendedTerminal(async () => {
            await runtime.attachSession!(effect.sessionId, Boolean(effect.monitorOnly), abort.signal);
          });
          return;
        }
        case "run-command": {
          await handleSlashCommand(effect.name, effect.arg, effect.pinnedPrompt, effect.pinnedFocus, effect.chips);
          return;
        }
        case "submit": {
          await handleNaturalSubmit(effect.rawText, effect.pinnedPrompt, effect.pinnedFocus);
          return;
        }
      }
    } catch (error) {
      if (abort.signal.aborted && !active) return;
      commandFailed = true;
      const message = cleanTuiText((error as Error).message) || "Operation failed.";
      state = appendTuiCells(
        restoreDraftIfEmpty({ ...state, busyLabel: null, statusNotice: message }, draftToRestore),
        [tuiCell("error", message)],
      );
      paint();
    }
  };

  const enqueueEffects = (effects: readonly TuiEffect[]) => {
    for (const effect of effects) {
      effectQueue = effectQueue.then(() => applyEffect(effect));
    }
  };

  const parseChunk = createTuiInputParser();

  const processTokens = (tokens: ReturnType<typeof parseChunk>) => {
    const collected: TuiEffect[] = [];
    const prevFocusKey = focusKeyOf(state.focus);
    for (const token of tokens) {
      const next = reduceTuiInput(state, token);
      state = next.state;
      collected.push(...next.effects);
    }
    if (focusKeyOf(state.focus) !== prevFocusKey) {
      syncGeneration += 1;
    }
    paint();
    if (collected.length) enqueueEffects(collected);
  };

  const onData = (chunk: string | Buffer) => {
    if (suspended || !active) return;
    clearEscapeTimer();
    const tokens = parseChunk(chunk);
    if (tokens.length) processTokens(tokens);
    if (parseChunk.hasPendingEscape()) {
      escapeTimer = setTimeout(() => {
        escapeTimer = undefined;
        if (suspended || !active) return;
        const flushed = parseChunk.flush();
        if (flushed.length) processTokens(flushed);
      }, escapeTimeoutMs);
      escapeTimer.unref?.();
    }
  };

  const initialInput = positional.join(" ").trim();

  if (!tty) {
    if (initialInput) {
      await applyEffect(effectFromInitialInput(state, initialInput));
    }
    if (json && (nonTtySwarmJson || /^\/(?:swarm|hive)(?:\s|$)/i.test(initialInput))) {
      if (initialInput && commandFailed) process.exitCode = 1;
      console.log(JSON.stringify(buildSwarmJsonOutput(state, selectedProjectOf(state), commandFailed, nonTtySwarmJson), null, 2));
      return true;
    }
    emitNonTtyTuiOutput(state, selectedProjectOf(state), initialInput, json, commandFailed, writeOut, nonTtySwarmJson);
    return true;
  }

  const onSigint = () => {
    active = false;
    abort.abort();
    wakePoll.abort();
  };

  process.on("SIGTERM", onSigint);
  try {
    enterTerminalMode();
    input.on("data", onData);
    output.on("resize", paint);
    paint();

    if (initialInput) {
      enqueueEffects([effectFromInitialInput(state, initialInput)]);
      await effectQueue;
    }

    while (active && !abort.signal.aborted) {
      wakePoll = new AbortController();
      const sleepSignal = AbortSignal.any([abort.signal, wakePoll.signal]);
      try {
        await delay(pollIntervalMs, undefined, { signal: sleepSignal });
      } catch {
        if (abort.signal.aborted || !active) break;
      }
      if (!active || abort.signal.aborted) break;
      if (suspended || state.busyLabel || mutationInFlight) continue;
      try {
        await syncSnapshot();
        paint();
      } catch (error) {
        if (abort.signal.aborted || !active) break;
        state = { ...state, statusNotice: `Refresh failed: ${cleanTuiText((error as Error).message)}` };
        paint();
      }
    }
    await effectQueue;
  } finally {
    clearEscapeTimer();
    process.off("SIGTERM", onSigint);
    runtime.signal?.removeEventListener("abort", onExternalAbort);
    input.off("data", onData);
    output.off("resize", paint);
    leaveTerminalMode();
  }
  return true;
}
