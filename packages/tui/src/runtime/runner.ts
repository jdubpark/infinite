import { randomUUID } from "node:crypto";
import { createInputDecoder } from "../input/decoder.js";
import type { InputEvent } from "../input/types.js";
import type { CellGrid } from "../render/cell.js";
import { DoubleBuffer, FrameScheduler, type CursorDirective, type EmitColorDepth } from "../render/diff.js";
import { workbenchFrameLayout } from "../render/layout.js";
import { XtermPane } from "../render/xterm-pane.js";
import { ComposerController, type ComposerState, type DraftStoreAdapter } from "../state/composer.js";
import { activeQueueDecision, answerRevision, DECISION_DRIFT_NOTICE, decisionTargetKey } from "../state/decision-queue.js";
import {
  boardItemIdentity, canPerformMutation, createInitialWorkbenchState, currentDeepView,
  deriveSyncContext, orderedBoardItems, reduceWorkbench, topOverlay,
} from "../state/store.js";
import { LiveSyncEngine } from "../state/sync.js";
import type {
  DeepView, DeviceRole, FreshnessState, MutationEntry, OverlayState,
  ProjectGroupSummary, PtyHandoffRequest, SessionSummary, WorkbenchAction,
  WorkbenchApi, WorkbenchState, WorkspaceId,
} from "../state/types.js";
import { osc52CopySequence } from "../terminal/clipboard.js";
import {
  TerminalSessionGuard, type TerminalInputStream, type TerminalOutputStream, type TerminalProcessHooks,
} from "../terminal/guard.js";
import {
  detectColorDepth, probeTerminalAppearance, type ProbeInputStream, type ProbeOutputStream,
} from "../terminal/probe.js";
import { resolveTheme, type Theme, type ThemePreference } from "../theme/tokens.js";
import type { FrameRenderOutput } from "../views/frame.js";
import { haltProblems, type InspectorDataBundle, type PaneScroll } from "../views/inspector-helpers.js";
import { TEAM_BOARD_SPLIT_WIDTH } from "../views/team.js";
import type { BoardItemMeta, HostStatusSummary, SwarmRenderData, ViewRenderContext } from "../views/view-types.js";
import { createWorkbenchScreenRenderer } from "../views/workbench-screen.js";
import { DecisionFrames, resolveUncertainReceipt, type DecisionFrame, type DrawnDecision } from "./decision-frames.js";
import { DetailLoader, type TeamBriefRules } from "./detail-loader.js";
import { mapSession } from "./detail-mapping.js";
import {
  adaptInputEvent, selectedBoardItem, type AdaptedRuntimeEffect,
} from "./key-adapter.js";
import { PaneScroller } from "./pane-scroll.js";
import {
  activeComposerScopeKey,
  defaultOpenPager,
  extractCopyableText,
  extractPagerDocument,
  formatExitReceipt,
  formatRunnerClock,
  parseThemeEnv,
  readErrorText,
  readHttpErrorStatus,
  resolvePaletteSelectionOutcome,
  resolvePickerCompletionText,
  resolveTeamMemberSessionId,
} from "./runner-helpers.js";
import {
  planComposerMutation, planSlashExecution, resolveMissingRevision,
} from "./slash.js";

export { formatExitReceipt, resolveTeamMemberSessionId } from "./runner-helpers.js";

export interface WorkbenchInputStream extends TerminalInputStream, ProbeInputStream {
  setEncoding?(encoding: BufferEncoding): void;
}

export interface WorkbenchOutputStream extends TerminalOutputStream, ProbeOutputStream {
  columns?: number;
  rows?: number;
  on?(event: "resize", listener: () => void): void;
  off?(event: "resize", listener: () => void): void;
}

export interface WorkbenchRenderContext {
  state: WorkbenchState;
  needsDecisionNotice?: (frame: DrawnDecision) => boolean;
  theme: Theme;
  composer: ComposerState;
  nowMs: number;
  xtermPanes?: ReadonlyMap<string, XtermPane>;
  host?: HostStatusSummary;
  inspectorData?: InspectorDataBundle;
  scroll?: PaneScroll;
  boardMeta?: ReadonlyMap<string, BoardItemMeta>;
  boardPreviewOpen?: boolean;
  swarmData?: SwarmRenderData;
  mentionFiles?: readonly string[];
  receiptText?: string | null;
}

export type WorkbenchScreenRenderer = (
  grid: CellGrid,
  ctx: WorkbenchRenderContext,
) => FrameRenderOutput;

export interface XtermPreviewHandlers {
  onSnapshot: (ansi: string, cols?: number, rows?: number) => void;
  onOutput: (chunk: string) => void;
  onError?: (error: Error) => void;
}

export interface XtermPreviewSource {
  subscribe(sessionId: string, handlers: XtermPreviewHandlers, signal: AbortSignal): void | Promise<void>;
}

export interface WorkbenchRunnerOptions {
  api: WorkbenchApi;
  initialWorkspace?: WorkspaceId;
  initialDeepView?: DeepView;
  role?: DeviceRole;
  promptAnswersEnabled?: boolean;
  activeProjectId?: string | null;
  projects?: ProjectGroupSummary[];
  hostLabel?: string;
  themePreference?: ThemePreference;
  mouse?: boolean;
  renderer?: WorkbenchScreenRenderer;
  stdin?: WorkbenchInputStream;
  stdout?: WorkbenchOutputStream;
  env?: Record<string, string | undefined>;
  processHooks?: TerminalProcessHooks;
  draftStoreFactory?: (scopeKey: string) => DraftStoreAdapter | undefined;
  teamBriefs?: TeamBriefRules;
  onPtyHandoff?: (request: PtyHandoffRequest) => Promise<void>;
  onOpenPager?: (content: { title: string; text: string }) => Promise<void>;
  onTeamPull?: (teamId: string) => Promise<string | void>;
  previewSource?: XtermPreviewSource;
  probeAppearance?: boolean;
  probeTimeoutMs?: number;
  escapeFlushMs?: number;
  frameIntervalMs?: number;
  now?: () => number;
  generateId?: () => string;
  signal?: AbortSignal;
  syncEnabled?: boolean;
  installSignalHandlers?: boolean;
  onStateChange?: (state: WorkbenchState) => void;
}

export interface WorkbenchRunResult {
  exitReason: "quit" | "double-ctrl-c" | "signal" | "abort";
  receipt: string;
  finalState: WorkbenchState;
  framesRendered: number;
}

const DEFAULT_ESCAPE_FLUSH_MS = 25;
const DEFAULT_FRAME_INTERVAL_MS = 16;

export function createStreamXtermPreviewSource(api: WorkbenchApi): XtermPreviewSource {
  return {
    async subscribe(sessionId, handlers, signal) {
      try {
        const response = await api.request(`/sessions/${encodeURIComponent(sessionId)}/stream?after=0&snapshot=1`, undefined, signal, { Accept: "application/x-ndjson" }, "GET");
        if (!response.body) return;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > 4 * 1024 * 1024) throw new Error("Terminal preview frame limit exceeded.");
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (line) {
              const page = JSON.parse(line) as { snapshot?: { ansi?: string; cols?: number; rows?: number }; events?: { type?: string; data?: { text?: unknown } }[] };
              if (page.snapshot && typeof page.snapshot.ansi === "string") handlers.onSnapshot(page.snapshot.ansi, page.snapshot.cols, page.snapshot.rows);
              for (const event of page.events ?? []) if (event.type === "output" && typeof event.data?.text === "string") handlers.onOutput(event.data.text);
            }
            nl = buffer.indexOf("\n");
          }
        }
      } catch (error) {
        if (!signal.aborted) handlers.onError?.(error instanceof Error ? error : new Error("Terminal preview stream failed."));
      }
    },
  };
}

export async function runWorkbenchLoop(options: WorkbenchRunnerOptions): Promise<WorkbenchRunResult> {
  const stdin: WorkbenchInputStream = options.stdin ?? (process.stdin as WorkbenchInputStream);
  const stdout: WorkbenchOutputStream = options.stdout ?? (process.stdout as WorkbenchOutputStream);
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const generateId = options.generateId ?? randomUUID;
  const renderer = options.renderer ?? createWorkbenchScreenRenderer();
  const escapeFlushMs = options.escapeFlushMs ?? DEFAULT_ESCAPE_FLUSH_MS;
  const frameIntervalMs = options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS;

  let themePreference: ThemePreference = options.themePreference ?? parseThemeEnv(env.INFINITE_THEME);
  let probeAppearance: "light" | "dark" = "dark";
  let probeColorDepth: EmitColorDepth = detectColorDepth(env, { isTTY: Boolean(stdout.isTTY) });

  if (options.probeAppearance !== false) {
    const probe = await probeTerminalAppearance({ stdin, stdout, env, timeoutMs: options.probeTimeoutMs });
    probeAppearance = probe.appearance;
    probeColorDepth = probe.colorDepth;
  }

  let state = createInitialWorkbenchState({
    initialWorkspace: options.initialWorkspace,
    initialDeepView: options.initialDeepView,
    role: options.role,
    promptAnswersEnabled: options.promptAnswersEnabled,
    activeProjectId: options.activeProjectId,
    projects: options.projects,
    focused: true,
  });

  if (options.signal?.aborted) {
    stdin.pause?.();
    return { exitReason: "abort", receipt: formatExitReceipt(state), finalState: state, framesRendered: 0 };
  }

  const resolveCurrentTheme = (): Theme => resolveTheme(themePreference, {
    appearance: probeAppearance,
    colorDepth: probeColorDepth,
    noColor: env.NO_COLOR !== undefined && env.NO_COLOR !== "",
  });
  let theme = resolveCurrentTheme();
  let mouseEnabled = options.mouse ?? true;
  let lastCtrlCAt: number | null = null;
  let suspended = false;
  let exited = false;
  let framesRendered = 0;
  const decisionFrames = new DecisionFrames();
  let exitReason: WorkbenchRunResult["exitReason"] = "quit";
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  const loopAbort = new AbortController();
  const dispatchedAttempts = new Map<string, string>();
  const submittedDrafts = new Map<string, ComposerController>();
  let briefNotice: string | null = null;
  const xtermPanes = new Map<string, XtermPane>();
  const previewState: { sessionId: string | null; abort: AbortController | null } = { sessionId: null, abort: null };
  const previewSource = options.previewSource ?? createStreamXtermPreviewSource(options.api);
  const paneScroller = new PaneScroller();
  const details = new DetailLoader(options.api, () => scheduler.requestFrame(), options.teamBriefs);

  const openComposer = (scopeKey: string) => new ComposerController({ store: options.draftStoreFactory?.(scopeKey), generateRequestId: generateId });
  let composerScopeKey = activeComposerScopeKey(state);
  let composer = openComposer(composerScopeKey);

  const currentCols = () => Math.max(20, Math.trunc(stdout.columns || 80));
  const currentRows = () => Math.max(6, Math.trunc(stdout.rows || 24));
  const buffer = new DoubleBuffer(currentCols(), currentRows());

  const buildCurrentRenderContext = (): WorkbenchRenderContext => {
    const composerState = composer.getState();
    return {
      state,
      needsDecisionNotice: decisionFrames.needsNotice,
      theme,
      composer: composerState,
      nowMs: now(),
      xtermPanes,
      ...(options.hostLabel ? { host: { hostName: options.hostLabel } } : {}),
      inspectorData: details.data(state),
    };
  };

  const paintFrame = () => {
    if (exited || suspended) return;
    const w = currentCols(), h = currentRows();
    if (buffer.width !== w || buffer.height !== h) buffer.resize(w, h);
    const { body } = workbenchFrameLayout({ width: w, height: h }, { railOpen: state.railVisible });
    if (syncEngine) details.show(state, state.teamView.detailOpen || body.width >= TEAM_BOARD_SPLIT_WIDTH);
    syncXtermPreviewSubscription();
    const ctx = { ...buildCurrentRenderContext(), scroll: paneScroller.forFrame(state) };
    const rendered = renderer(buffer.back, ctx);
    const cursor: CursorDirective = rendered.cursor
      ? { x: rendered.cursor.x, y: rendered.cursor.y, visible: true }
      : { x: 0, y: 0, visible: false };
    const diff = buffer.commit({ synchronized: true, colorDepth: theme.colorDepth, cursor });
    if (diff.output.length > 0) {
      try { stdout.write(diff.output); framesRendered += 1; } catch { buffer.invalidate(); return; }
    }
    decisionFrames.paint(rendered.decision, ctx.state);
  };

  const scheduler = new FrameScheduler(paintFrame, { frameIntervalMs, now });
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });

  const requestExit = (reason: WorkbenchRunResult["exitReason"]) => {
    if (exited) return;
    exited = true;
    exitReason = reason;
    loopAbort.abort();
    resolveExit();
  };

  const clearEscapeTimer = () => {
    if (escapeTimer !== undefined) { clearTimeout(escapeTimer); escapeTimer = undefined; }
  };

  const decoder = createInputDecoder<DecisionFrame>();
  const onStdinData = (chunk: Buffer | string) => {
    if (exited || suspended) return;
    clearEscapeTimer();
    const origin = decisionFrames.painted;
    const events = decoder.feed(chunk, origin);
    for (const event of events) {
      processInputEvent(event, event.type === "paste" ? event.pasteStart : origin);
      if (exited) break;
    }
    if (!exited && decoder.hasPendingEscape()) {
      escapeTimer = setTimeout(() => {
        escapeTimer = undefined;
        if (exited || suspended) return;
        for (const flushed of decoder.flushEscape()) {
          processInputEvent(flushed, origin);
          if (exited) break;
        }
        if (!exited && !suspended) { scheduler.requestFrame(); scheduler.flushNow(); }
      }, escapeFlushMs);
      if (typeof escapeTimer === "object" && "unref" in escapeTimer && typeof escapeTimer.unref === "function") escapeTimer.unref();
    }
    if (!exited && !suspended && events.length > 0) {
      scheduler.requestFrame();
      scheduler.flushNow();
    }
  };

  const onResize = () => {
    if (exited || suspended) return;
    buffer.resize(currentCols(), currentRows());
    scheduler.requestFrame();
    scheduler.flushNow();
  };

  const guard = new TerminalSessionGuard({
    stdin,
    stdout,
    processHooks: options.processHooks,
    mouse: mouseEnabled,
    installSignalHandlers: options.installSignalHandlers ?? true,
    exitOnSignal: false,
    onSignal: () => requestExit("signal"),
    onBeforeSuspend: () => {
      suspended = true;
      details.suspend(true);
      clearEscapeTimer();
      stdin.off("data", onStdinData);
      decoder.reset();
    },
    onAfterResume: () => {
      buffer.invalidate();
      buffer.resize(currentCols(), currentRows());
      suspended = false;
      details.suspend(false);
      stdin.on("data", onStdinData);
      stdin.resume?.();
      scheduler.requestFrame();
      scheduler.flushNow();
    },
  });

  const refreshSessions = async () => {
    if (options.syncEnabled === false) return;
    try {
      const result = await options.api.json<{ sessions?: SessionSummary[] }>("/sessions", undefined, loopAbort.signal);
      if (!exited && Array.isArray(result?.sessions)) dispatch({ type: "sessions-snapshot", items: result.sessions.map(mapSession) });
    } catch { return; }
  };

  let lastSyncContextSig = JSON.stringify(deriveSyncContext(state));
  const syncEngine = options.syncEnabled === false ? null : new LiveSyncEngine({
    api: options.api,
    context: deriveSyncContext(state),
    now,
    callbacks: {
      onFreshness: (nextFreshness: FreshnessState) => { state = { ...state, freshness: nextFreshness }; options.onStateChange?.(state); scheduler.requestFrame(); },
      onDecisions: queue => dispatch({ type: "decision-queue-snapshot", queue }),
      onBoard: board => dispatch({ type: "board-snapshot", board }),
      onMissionProgress: (_missionId, page) => dispatch({ type: "mission-progress-received", page }),
      onTeamEntries: (teamId, cache) => dispatch({ type: "team-entries-synced", teamId, entries: cache.entries, cursor: cache.cursor, ticks: cache.ticks }),
      onResources: resources => dispatch({ type: "system-resources-snapshot", resources }),
      onSseUpdate: update => { if (update.topic === "sessions") void refreshSessions(); details.live(update); scheduler.requestFrame(); },
    },
  });

  const switchComposerScopeIfNeeded = () => {
    const nextScope = activeComposerScopeKey(state);
    if (nextScope === composerScopeKey) return;
    composer.dispose();
    composerScopeKey = nextScope;
    composer = openComposer(nextScope);
    const held = composer.getState().uncertainRequestId;
    if (held && submittedDrafts.has(held)) submittedDrafts.set(held, composer);
    if (briefNotice && state.statusMessage === briefNotice) setStatus(null);
  };

  const settleDraft = (requestId: string, outcome: "confirmDelivered" | "confirmRefused") => {
    const owner = submittedDrafts.get(requestId);
    if (!owner) return;
    submittedDrafts.delete(requestId);
    owner[outcome](requestId);
    if (owner !== composer) owner.dispose();
  };

  const syncXtermPreviewSubscription = () => {
    const deep = currentDeepView(state);
    let desired: string | null = null;
    if (deep?.kind === "session" && state.sessions.activeTab === "terminal") {
      desired = deep.sessionId;
    } else if (deep?.kind === "team" && state.teamView.tab === "live") {
      desired = resolveTeamMemberSessionId(details.data(state).team, state.teamView.selectedMemberId);
    }
    if (desired === previewState.sessionId) return;
    previewState.abort?.abort();
    previewState.abort = null;
    previewState.sessionId = desired;
    if (!desired) return;
    let pane = xtermPanes.get(desired);
    if (!pane) { pane = new XtermPane({ cols: Math.max(40, currentCols() - 4), rows: Math.max(10, currentRows() - 8) }); xtermPanes.set(desired, pane); }
    const targetPane = pane, subAbort = new AbortController();
    previewState.abort = subAbort;
    void previewSource.subscribe(desired, {
      onSnapshot: (ansi, cols, rows) => { void targetPane.writeSnapshot(ansi, cols, rows).then(() => scheduler.requestFrame()); },
      onOutput: chunk => { void targetPane.write(chunk).then(() => scheduler.requestFrame()); },
      onError: error => setStatus(`Terminal preview: ${error.message}`),
    }, subAbort.signal);
  };

  const dispatchMutationNetwork = (entry: MutationEntry) => {
    const attemptSig = `${entry.requestId}:${entry.attemptCount}`;
    if (dispatchedAttempts.get(entry.targetKey) === attemptSig) return;
    dispatchedAttempts.set(entry.targetKey, attemptSig);
    void options.api.json(entry.path, entry.payload, loopAbort.signal, undefined, entry.method).then((result) => {
      if (exited) return;
      if (entry.path.startsWith("/sessions/")) {
        const receipt = result as { state?: unknown; result?: unknown } | undefined;
        if (receipt?.state === "uncertain") throw new Error("Delivery is uncertain. Check the terminal before you answer again.");
        const unsettled = receipt?.result === "changed" ? "The request changed before your answer landed. Nothing was selected."
          : receipt?.result === "still-open" ? "The request is still open. Check the terminal."
          : receipt?.result === "refused" ? "The agent did not accept the answer. Check the terminal." : null;
        if (unsettled) throw Object.assign(new Error(unsettled), { status: 409 });
      }
      dispatchedAttempts.delete(entry.targetKey);
      settleDraft(entry.requestId, "confirmDelivered");
      dispatch({ type: "mutation-resolve", targetKey: entry.targetKey, requestId: entry.requestId, now: now(), result });
      details.clear();
      const problems = entry.kind === "halt" ? haltProblems(result).length : 0;
      if (entry.kind === "decision-answer" || entry.kind === "session-answer") {
        if (entry.targetKey.startsWith("decision:")) {
          const decisionKey = entry.targetKey.slice(9);
          dispatch({ type: "decision-mark-answered", decisionKey });
          const overlay = topOverlay(state);
          if (overlay?.kind === "decision-inline" && overlay.decisionKey === decisionKey) {
            dispatch({ type: "pop-overlay" });
            if (state.focus === "composer") dispatch({ type: "set-focus-area", focus: "navigation" });
          }
        }
        setStatus(entry.path.endsWith("/input") ? `Delivered to terminal ${formatRunnerClock(now())} · agent execution unconfirmed` : "Answer submitted.");
      } else setStatus(`Confirmed (${entry.requestId.slice(0, 8)}).${problems ? ` ${problems} did not follow the halt change. System, Fuse & Halt lists them.` : ""}`);
      scheduler.requestFrame();
    }).catch((error) => {
      if (exited || loopAbort.signal.aborted) return;
      const status = readHttpErrorStatus(error);
      dispatch({ type: "mutation-fail", targetKey: entry.targetKey, requestId: entry.requestId, now: now(), message: readErrorText(error), ...(status !== undefined ? { status } : {}) });
      if (status !== undefined && status >= 400 && status < 500) settleDraft(entry.requestId, "confirmRefused");
      scheduler.requestFrame();
    });
  };

  const dispatch = (action: WorkbenchAction) => {
    const prev = state;
    const prevDeep = currentDeepView(prev);
    state = reduceWorkbench(state, action, generateId);
    if (state === prev) return;
    if (state.decisions.decisions !== prev.decisions.decisions) decisionFrames.retain(state.decisions.decisions);
    if (action.type === "decision-key" && action.unseen && state.decisions === prev.decisions && state.statusMessage === DECISION_DRIFT_NOTICE) {
      decisionFrames.refuse(state);
    }
    options.onStateChange?.(state);
    switchComposerScopeIfNeeded();
    const nextDeep = currentDeepView(state);
    const enteredSessions =
      (nextDeep === null && state.activeWorkspace === "sessions" && (prevDeep !== null || prev.activeWorkspace !== "sessions"))
      || (nextDeep?.kind === "session" && (prevDeep?.kind !== "session" || prevDeep.sessionId !== nextDeep.sessionId));
    if (enteredSessions) void refreshSessions();
    if (syncEngine) {
      const nextSyncContext = deriveSyncContext(state);
      const nextSig = JSON.stringify(nextSyncContext);
      if (nextSig !== lastSyncContextSig) {
        lastSyncContextSig = nextSig;
        syncEngine.setContext(nextSyncContext);
      }
    }
    for (const entry of Object.values(state.mutations.entries)) {
      if (entry.state === "in-flight") dispatchMutationNetwork(entry);
    }
    if (state.pendingPtyHandoff) {
      const handoff = state.pendingPtyHandoff;
      state = reduceWorkbench(state, { type: "clear-pty-handoff" }, generateId);
      void runPtyHandoff(handoff);
    }
    scheduler.requestFrame();
  };

  const setStatus = (message: string | null) => dispatch({ type: "set-status-message", message });

  const syncComposerTriggerOverlay = () => {
    const trigger = composer.getTrigger();
    const top = topOverlay(state);
    if (state.focus !== "composer" || !trigger) {
      if (top?.kind === "slash" || top?.kind === "mention") dispatch({ type: "pop-overlay" });
      return;
    }
    if (top?.kind === trigger.kind) {
      if (top.query !== trigger.query) dispatch({ type: "update-overlay", overlay: { kind: trigger.kind, query: trigger.query, selectedIndex: 0 } });
    } else if (top === null) {
      dispatch({ type: "push-overlay", overlay: { kind: trigger.kind, query: trigger.query, selectedIndex: 0 } });
    }
  };

  const runPtyHandoff = async (request: PtyHandoffRequest) => {
    if (!options.onPtyHandoff) { setStatus(`Attach handler unavailable for session ${request.sessionId}.`); return; }
    try {
      await guard.suspendForChild(() => options.onPtyHandoff!(request));
      setStatus(`Returned from session ${request.sessionId.slice(0, 8)}.`);
    } catch (error) { setStatus(readErrorText(error)); }
  };

  const runPager = async () => {
    const doc = extractPagerDocument(state);
    try {
      await guard.suspendForChild(() => options.onOpenPager ? options.onOpenPager(doc) : defaultOpenPager(doc, env));
    } catch (error) { setStatus(readErrorText(error)); }
  };

  const copyTextToClipboard = (explicitText?: string) => {
    const text = explicitText ?? extractCopyableText(state);
    if (!text) { setStatus("Nothing selected to copy."); return; }
    try {
      stdout.write(osc52CopySequence(text, { tmuxPassthrough: Boolean(env.TMUX) }));
      setStatus("Copied to clipboard.");
    } catch { setStatus("Could not write clipboard sequence."); }
  };

  const runSlashInput = (rawInput: string) => {
    const plan = planSlashExecution(rawInput, state);
    if (plan.kind === "noop") return;
    if (plan.kind === "error") { setStatus(plan.message); return; }
    if (plan.kind === "actions") {
      for (const action of plan.actions) dispatch(action);
      if (plan.statusMessage) setStatus(plan.statusMessage);
      return;
    }
    if (plan.kind === "confirm") { dispatch({ type: "push-overlay", overlay: plan.overlay }); return; }
    if (plan.kind === "theme") { themePreference = plan.preference; theme = resolveCurrentTheme(); buffer.invalidate(); setStatus(`Theme set to ${theme.name}.`); return; }
    if (plan.kind === "mouse") { mouseEnabled = plan.enabled === "toggle" ? !mouseEnabled : plan.enabled; guard.setMouseEnabled(mouseEnabled); setStatus(`Mouse capture ${mouseEnabled ? "enabled" : "disabled"}.`); return; }
    if (plan.kind === "pager") { void runPager(); return; }
    if (plan.kind === "copy") { copyTextToClipboard(plan.text); return; }
    if (plan.kind === "handoff") { void runPtyHandoff(plan.request); return; }
    if (plan.kind === "quit") { requestExit("quit"); return; }
    if (plan.kind === "pull") {
      if (options.onTeamPull) void options.onTeamPull(plan.teamId).then(msg => setStatus(msg || `Pulled team ${plan.teamId.slice(0, 8)}.`), err => setStatus(readErrorText(err)));
      else setStatus(`Run: infinite team pull ${plan.teamId}`);
      return;
    }
    if (plan.kind === "brief-refresh") {
      const asked = composerScopeKey;
      const notify = (text: string) => { briefNotice = text; setStatus(text); };
      notify("Asking the host for a new Brief. This can take a few minutes.");
      void details.refreshBrief(state, loopAbort.signal).catch(readErrorText).then(text => { if (!exited && composerScopeKey === asked) notify(text); });
      return;
    }
    if (plan.needsRevision) {
      if (plan.statusMessage) setStatus(plan.statusMessage);
      void resolveMissingRevision(options.api, plan.needsRevision.targetKind, plan.needsRevision.id, loopAbort.signal).then(
        revision => dispatch({ type: "mutation-begin", mutation: { ...plan.mutation, revision, now: now() } }),
        err => setStatus(readErrorText(err)),
      );
      return;
    }
    dispatch({ type: "mutation-begin", mutation: { ...plan.mutation, now: now() } });
  };

  const retryMutation = (entry: MutationEntry) => {
    if (!decisionFrames.canRetry(state, entry)) {
      decisionFrames.refuse(state);
      setStatus(DECISION_DRIFT_NOTICE);
      return;
    }
    dispatch({ type: "mutation-retry", targetKey: entry.targetKey, now: now() });
  };

  const handleComposerSubmit = () => {
    if (decisionFrames.holdEnter(composerScopeKey)) return;
    const composerState = composer.getState();
    if (composerState.lock === "uncertain") {
      const held = Object.values(state.mutations.entries).find(e => e.state === "uncertain" && e.requestId === composerState.uncertainRequestId);
      if (held) retryMutation(held);
      else setStatus("Draft send is unconfirmed. Press Ctrl+R to mark unsent or Ctrl+X to discard.");
      return;
    }
    const rawText = composer.getSerializedText().trim();
    if (!rawText) return;
    if (rawText.startsWith("/")) { composer.clear(); syncComposerTriggerOverlay(); runSlashInput(rawText); return; }
    const submitted = composer.submit();
    if (!submitted.ok) { setStatus(`Cannot submit draft (${submitted.reason}).`); return; }
    const planned = planComposerMutation(state, submitted.text, submitted.requestId, now());
    if (!planned.ok || !decisionFrames.canSubmit(state, planned.mutation.targetKey, submitted.text)) {
      composer.confirmRefused(submitted.requestId);
      if (!planned.ok && planned.overlay) dispatch({ type: "update-overlay", overlay: planned.overlay });
      if (planned.ok || planned.overlay) decisionFrames.refuse(state, submitted.text);
      setStatus(planned.ok ? DECISION_DRIFT_NOTICE : planned.message);
      return;
    }
    submittedDrafts.set(submitted.requestId, composer);
    const releaseUnstartedSubmit = (targetKey: string, requestId: string) => {
      if (state.mutations.entries[targetKey]?.requestId !== requestId) settleDraft(requestId, "confirmRefused");
    };
    if (planned.needsRevision) {
      void resolveMissingRevision(options.api, planned.needsRevision.targetKind, planned.needsRevision.id, loopAbort.signal).then(
        revision => {
          if (exited || !submittedDrafts.has(submitted.requestId)) return;
          dispatch({ type: "mutation-begin", mutation: { ...planned.mutation, revision } });
          releaseUnstartedSubmit(planned.mutation.targetKey, submitted.requestId);
        },
        err => {
          if (exited || !submittedDrafts.has(submitted.requestId)) return;
          settleDraft(submitted.requestId, "confirmRefused");
          setStatus(readErrorText(err));
        },
      );
      return;
    }
    dispatch({ type: "mutation-begin", mutation: planned.mutation });
    releaseUnstartedSubmit(planned.mutation.targetKey, submitted.requestId);
  };

  const handleConfirmOverlaySubmit = (overlay: Extract<OverlayState, { kind: "confirm" }>) => {
    if (overlay.confirmPhrase && overlay.typedPhrase.trim() !== overlay.confirmPhrase) { setStatus(`Type "${overlay.confirmPhrase}" and press Enter to confirm.`); return; }
    dispatch({ type: "pop-overlay" });
    const payload = overlay.payload ?? {};
    if (overlay.actionTag === "fuse-close") {
      const gate = canPerformMutation(state, "fuse");
      if (!gate.allowed) { setStatus(gate.reason ?? "Fuse close blocked."); return; }
      const body = payload.scope === "project" && typeof payload.projectId === "string" ? { scope: "project", projectId: payload.projectId } : { scope: "host" };
      void options.api.json("/fuse/close", body, loopAbort.signal, undefined, "POST").then(() => { details.clear(); setStatus("Spend fuse close requested."); }, err => setStatus(readErrorText(err)));
      return;
    }
    if (overlay.actionTag === "halt-engage" || overlay.actionTag === "halt-release") {
      dispatch({ type: "mutation-begin", mutation: { targetKey: overlay.targetKey ?? overlay.id, kind: "halt", path: overlay.actionTag === "halt-engage" ? "/halt" : "/halt/release", method: "POST", payload, now: now() } });
      return;
    }
    if (overlay.actionTag === "team-cancel" || overlay.actionTag === "mission-cancel") {
      const targetKind = overlay.actionTag === "team-cancel" ? "team" : "mission", id = String(payload.id ?? "");
      if (!id) return;
      const path = targetKind === "team" ? `/teams/${encodeURIComponent(id)}/cancel` : `/missions/${encodeURIComponent(id)}/cancel`;
      const kind = targetKind === "team" ? "team-control" : "mission-control";
      const sendCancel = (revision: number) => dispatch({ type: "mutation-begin", mutation: { targetKey: `${targetKind}-cancel:${id}`, kind, path, method: "POST", revision, payload: {}, now: now() } });
      if (typeof payload.revision === "number") sendCancel(payload.revision);
      else void resolveMissingRevision(options.api, targetKind, id, loopAbort.signal).then(sendCancel, err => setStatus(readErrorText(err)));
      return;
    }
    if (overlay.actionTag === "entry-withdraw") {
      const teamId = String(payload.teamId ?? ""), entryId = String(payload.entryId ?? "");
      if (teamId && entryId) dispatch({ type: "mutation-begin", mutation: { targetKey: `entry-withdraw:${teamId}:${entryId}`, kind: "entry-withdraw", path: `/teams/${encodeURIComponent(teamId)}/entries/${encodeURIComponent(entryId)}/withdraw`, method: "POST", payload: {}, now: now() } });
    }
  };

  const applyEffect = (effect: AdaptedRuntimeEffect): void => {
    switch (effect.kind) {
      case "terminal-focus":
        if (syncEngine) { if (effect.focused) syncEngine.handleFocus(); else syncEngine.handleBlur(); }
        else dispatch({ type: "freshness-event", event: { type: effect.focused ? "focus" : "blur", now: now() } });
        return;
      case "store": {
        const activeDecision = activeQueueDecision(state.decisions);
        if (activeDecision) {
          const key = decisionTargetKey(activeDecision.key);
          const entry = state.mutations.entries[key];
          if (entry?.state === "uncertain" && effect.action.type === "pop-view" && state.overlays.length === 0
            && state.activeWorkspace === "decisions" && currentDeepView(state) === null) {
            dispatch({ type: "mutation-discard", targetKey: key });
            return;
          }
          if (effect.action.type === "decision-key" && effect.action.input.key === "Enter") {
            if (decisionFrames.holdEnter(key)) return;
            if (entry?.state === "uncertain") { retryMutation(entry); return; }
          }
        }
        if (effect.action.type === "pop-view") {
          const receipt = resolveUncertainReceipt(state, composer.getState(), decisionFrames.painted);
          if (receipt?.kind === "orphan" && receipt.discardHere) {
            dispatch({ type: "mutation-discard", targetKey: receipt.entry.targetKey });
            return;
          }
        }
        dispatch(effect.action);
        return;
      }
      case "focus-composer":
        dispatch({ type: "set-focus-area", focus: "composer" });
        if (effect.initialText) { composer.insertText(effect.initialText); syncComposerTriggerOverlay(); }
        return;
      case "composer": {
        if (effect.action.type === "composer.submit") { handleComposerSubmit(); return; }
        if (effect.action.type === "composer.mark-unsent" || effect.action.type === "composer.discard") {
          const reqId = composer.getState().uncertainRequestId;
          const sent = Object.values(state.mutations.entries).find(entry => entry.requestId === reqId);
          if (sent?.state === "in-flight") { setStatus("The host has not answered yet. This message stays locked until it does."); return; }
          if (effect.action.type === "composer.mark-unsent") composer.markUnsentAfterReview(); else composer.discard();
          if (reqId) submittedDrafts.delete(reqId);
          if (sent) dispatch({ type: "mutation-discard", targetKey: sent.targetKey });
          syncComposerTriggerOverlay();
          dispatch({ type: "set-status-message", message: effect.action.type === "composer.mark-unsent" ? "Draft marked unsent after review." : "Draft discarded." });
          return;
        }
        composer.applyAction(effect.action);
        syncComposerTriggerOverlay();
        return;
      }
      case "picker-accept": {
        const viewCtx: ViewRenderContext = buildCurrentRenderContext();
        const completion = resolvePickerCompletionText(viewCtx, effect.overlay);
        if (completion) composer.applyTriggerCompletion(completion);
        dispatch({ type: "pop-overlay" });
        return;
      }
      case "palette-select": {
        const viewCtx: ViewRenderContext = buildCurrentRenderContext();
        const outcome = resolvePaletteSelectionOutcome(viewCtx, effect.query, effect.selectedIndex);
        dispatch({ type: "pop-overlay" });
        if (outcome.kind === "disabled") { setStatus(outcome.message); return; }
        if (outcome.kind === "workspace") { dispatch({ type: "navigate-workspace", workspace: outcome.workspace }); return; }
        if (outcome.kind === "slash") { runSlashInput(outcome.command); return; }
        if (outcome.kind === "project") { dispatch({ type: "set-active-project", projectId: outcome.projectId }); return; }
        if (outcome.kind === "open") {
          if (outcome.itemKind === "team") dispatch({ type: "push-deep-view", view: { kind: "team", teamId: outcome.id, tab: "board" } });
          else if (outcome.itemKind === "mission") dispatch({ type: "push-deep-view", view: { kind: "mission", missionId: outcome.id } });
          else dispatch({ type: "push-deep-view", view: { kind: "session", sessionId: outcome.id, tab: "chat" } });
        }
        return;
      }
      case "confirm-submit": handleConfirmOverlaySubmit(effect.overlay); return;
      case "open-selected": {
        const deep = currentDeepView(state);
        if (deep?.kind === "team") { dispatch({ type: "team-toggle-detail" }); return; }
        if (deep?.kind === "mission") {
          const sub = state.missionView.snapshot?.subtasks[state.missionView.selectedSubtaskIndex];
          if (sub?.child.kind === "linked" && sub.child.missionId === deep.missionId && sub.child.projectId === sub.repoProjectId) {
            dispatch({ type: "push-deep-view", view: { kind: "team", teamId: sub.child.runId, tab: "board" } });
          } else dispatch({ type: "mission-toggle-detail" });
          return;
        }
        if (state.activeWorkspace === "board") {
          const item = selectedBoardItem(state);
          if (item?.kind === "team") dispatch({ type: "push-deep-view", view: { kind: "team", teamId: item.id, tab: "board" } });
          else if (item?.kind === "mission") dispatch({ type: "push-deep-view", view: { kind: "mission", missionId: item.id } });
          else if (item?.kind === "session") dispatch({ type: "push-deep-view", view: { kind: "session", sessionId: item.id, tab: "chat" } });
        } else if (state.activeWorkspace === "sessions" && state.sessions.selectedSessionId) {
          dispatch({ type: "push-deep-view", view: { kind: "session", sessionId: state.sessions.selectedSessionId, tab: "chat" } });
        }
        return;
      }
      case "open-source": {
        const deep = currentDeepView(state);
        if (deep?.kind === "team" && state.teamView.tab === "board") {
          const entry = state.teamView.entries.find(e => e.entryId === state.teamView.selectedEntryId);
          if (entry?.authorMemberId) {
            dispatch({ type: "team-select-member", memberId: entry.authorMemberId });
            dispatch({ type: "team-set-tab", tab: "live" });
          } else dispatch({ type: "team-set-tab", tab: "overview" });
          return;
        }
        const active = activeQueueDecision(state.decisions);
        if (!active) return;
        if (topOverlay(state)?.kind === "decision-inline") dispatch({ type: "pop-overlay" });
        if (active.kind === "team") dispatch({ type: "push-deep-view", view: { kind: "team", teamId: active.origin.id, tab: "board" } });
        else if (active.kind === "mission") dispatch({ type: "push-deep-view", view: { kind: "mission", missionId: active.origin.id } });
        else dispatch({ type: "push-deep-view", view: { kind: "session", sessionId: active.origin.id, tab: "chat" } });
        return;
      }
      case "answer-inline": {
        const deep = currentDeepView(state);
        const target = deep?.kind === "team" ? { kind: "team" as const, id: deep.teamId }
          : deep?.kind === "mission" ? { kind: "mission" as const, id: deep.missionId }
          : deep?.kind === "session" ? { kind: "session" as const, id: deep.sessionId }
          : (() => { const item = selectedBoardItem(state); return item && item.kind !== "goal" ? { kind: item.kind, id: item.id } : null; })();
        if (!target) return;
        const matched = state.decisions.decisions.find(d => d.kind === target.kind && d.origin.id === target.id);
        if (!matched) { dispatch({ type: "set-status-message", message: "No open decision for the selected item." }); return; }
        state = { ...state, decisions: { ...state.decisions, activeKey: matched.key, selectedAnswers: [], destructiveConfirm: null } };
        dispatch({ type: "push-overlay", overlay: { kind: "decision-inline", decisionKey: matched.key, targetKind: target.kind, targetId: target.id, revision: answerRevision(matched) } });
        return;
      }
      case "custom-answer": dispatch({ type: "set-focus-area", focus: "composer" }); return;
      case "withdraw-entry": {
        const deep = currentDeepView(state);
        if (deep?.kind !== "team" || !state.teamView.selectedEntryId) return;
        const gate = canPerformMutation(state, "entry-withdraw");
        if (!gate.allowed) { setStatus(gate.reason ?? "Withdraw blocked."); return; }
        dispatch({ type: "push-overlay", overlay: { kind: "confirm", id: `withdraw:${deep.teamId}:${state.teamView.selectedEntryId}`, title: "Withdraw Blackboard Entry", message: `Withdraw entry ${state.teamView.selectedEntryId.slice(0, 8)}? Press Enter to confirm or Esc to cancel.`, typedPhrase: "", actionTag: "entry-withdraw", payload: { teamId: deep.teamId, entryId: state.teamView.selectedEntryId } } });
        return;
      }
      case "pane-scroll":
        if (!paneScroller.move(state, effect.direction, effect.step) && effect.otherwise) dispatch(effect.otherwise);
        return;
      case "brief-refresh": runSlashInput("/brief refresh"); return;
      case "team-member-step": {
        const loadedMembers = details.data(state).team?.members?.map(m => m.memberId) ?? [];
        const members = loadedMembers.length > 0
          ? loadedMembers
          : [...new Set(state.teamView.entries.map(e => e.authorMemberId).filter((v): v is string => Boolean(v)))];
        if (!members.length) return;
        const idx = state.teamView.selectedMemberId ? members.indexOf(state.teamView.selectedMemberId) : 0;
        dispatch({ type: "team-select-member", memberId: members[(Math.max(0, idx) + effect.offset + members.length) % members.length]! });
        return;
      }
      case "sessions-move": {
        const items = state.sessions.items;
        if (!items.length) return;
        const idx = items.findIndex(item => item.id === state.sessions.selectedSessionId);
        dispatch({ type: "sessions-select", sessionId: items[Math.max(0, Math.min(items.length - 1, (idx < 0 ? 0 : idx) + effect.offset))]!.id });
        return;
      }
      case "swarm-move": {
        const units = orderedBoardItems(state.board.snapshot, { showEnded: false }).map(item => boardItemIdentity(item)).filter((v): v is string => Boolean(v));
        if (!units.length) return;
        const idx = state.swarm.selectedUnitKey ? units.indexOf(state.swarm.selectedUnitKey) : 0;
        dispatch({ type: "swarm-select-unit", unitKey: units[Math.max(0, Math.min(units.length - 1, (idx < 0 ? 0 : idx) + effect.offset))]! });
        return;
      }
      case "handoff-pty": {
        const deep = currentDeepView(state);
        const teamSessionId = deep?.kind === "team"
          ? resolveTeamMemberSessionId(details.data(state).team, state.teamView.selectedMemberId)
          : null;
        const req = effect.request
          ?? (deep?.kind === "session" ? { sessionId: deep.sessionId, reason: "attach" as const }
          : teamSessionId ? { sessionId: teamSessionId, reason: "attach" as const }
          : state.activeWorkspace === "sessions" && state.sessions.selectedSessionId ? { sessionId: state.sessions.selectedSessionId, reason: "attach" as const }
          : null);
        if (req) void runPtyHandoff(req);
        else setStatus("No session selected for PTY handoff.");
        return;
      }
      case "open-pager": void runPager(); return;
      case "copy": copyTextToClipboard(); return;
      case "mouse":
        if (effect.event.action === "press" && effect.event.button === "left" && effect.event.y === 0) {
          const x = effect.event.x;
          if (x >= 13 && x <= 21) dispatch({ type: "navigate-workspace", workspace: "board" });
          else if (x >= 22 && x <= 37) dispatch({ type: "navigate-workspace", workspace: "decisions" });
          else if (x >= 38 && x <= 46) dispatch({ type: "navigate-workspace", workspace: "swarm" });
          else if (x >= 47 && x <= 54) dispatch({ type: "navigate-workspace", workspace: "sessions" });
          else if (x >= 55 && x <= 62) dispatch({ type: "navigate-workspace", workspace: "system" });
        }
        return;
      case "quit-arm": lastCtrlCAt = effect.at; setStatus("Press Ctrl+C again to quit."); return;
      case "quit": requestExit(effect.reason === "double-ctrl-c" ? "double-ctrl-c" : "quit"); return;
    }
  };

  const processInputEvent = (event: InputEvent, origin?: DecisionFrame): void => {
    const editing = composer;
    const before = editing.getState();
    const previousStatus = state.statusMessage;
    const unseen = decisionFrames.unseen(state, true);
    for (const effect of adaptInputEvent(event, state, before, { now: now(), lastCtrlCAt, unseen })) {
      applyEffect(effect);
      if (exited) break;
    }
    if (editing === composer && composerScopeKey.startsWith("decision:")) {
      decisionFrames.edit(composerScopeKey, before.serializedText, composer.getSerializedText(), origin);
    }
    if (event.type === "key" && decisionFrames.acknowledgeNotice(origin)
      && previousStatus === DECISION_DRIFT_NOTICE && state.statusMessage === previousStatus) setStatus(null);
  };

  const onExternalAbort = () => requestExit("abort");
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  guard.enter();
  stdin.setEncoding?.("utf8");
  stdin.on("data", onStdinData);
  stdin.resume?.();
  stdout.on?.("resize", onResize);

  syncEngine?.start();
  const initialDeep = currentDeepView(state);
  if (state.activeWorkspace === "sessions" || initialDeep?.kind === "session") {
    void refreshSessions();
  }
  scheduler.requestFrame();
  scheduler.flushNow();

  try {
    await exitPromise;
  } finally {
    clearEscapeTimer();
    options.signal?.removeEventListener("abort", onExternalAbort);
    syncEngine?.stop();
    details.clear();
    previewState.abort?.abort();
    previewState.abort = null;
    for (const pane of xtermPanes.values()) pane.dispose();
    xtermPanes.clear();
    scheduler.dispose();
    composer.dispose();
    stdin.off("data", onStdinData);
    stdout.off?.("resize", onResize);
    guard.leave(formatExitReceipt(state));
    stdin.pause?.();
    (stdin as { unref?: () => void }).unref?.();
  }

  return { exitReason, receipt: formatExitReceipt(state), finalState: state, framesRendered };
}
