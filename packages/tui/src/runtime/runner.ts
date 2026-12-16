import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInputDecoder } from "../input/decoder.js";
import { getKeyHints } from "../input/keymap.js";
import type { InputEvent } from "../input/types.js";
import { CellGrid, drawBox, drawRule, drawText, fillRect, truncateWidth } from "../render/cell.js";
import { DoubleBuffer, FrameScheduler, type CursorDirective, type EmitColorDepth } from "../render/diff.js";
import { XtermPane } from "../render/xterm-pane.js";
import { formatUncertainNotice } from "../state/actions.js";
import { ComposerController, type ComposerState, type DraftStoreAdapter } from "../state/composer.js";
import { activeQueueDecision, decisionTargetKey, selectableOptions } from "../state/decision-queue.js";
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
import {
  adaptInputEvent, computeComposerDisplayColumn, selectedBoardItem, type AdaptedRuntimeEffect,
} from "./key-adapter.js";
import {
  filterSlashCommands, planComposerMutation, planSlashExecution, resolveMissingRevision,
} from "./slash.js";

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
  theme: Theme;
  composer: ComposerState;
  composerDisplayColumn: number;
  nowMs: number;
  xtermPanes?: ReadonlyMap<string, XtermPane>;
}

export type WorkbenchScreenRenderer = (
  grid: CellGrid,
  ctx: WorkbenchRenderContext,
) => { cursor?: { x: number; y: number } };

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

function parseThemeEnv(value: string | undefined): ThemePreference {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "paper" || normalized === "dark" || normalized === "ansi" || normalized === "no-color") {
    return normalized;
  }
  return "auto";
}

function sanitizeSingleLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
}

function formatClock(nowMs: number): string {
  const date = new Date(nowMs);
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

export function formatExitReceipt(state: WorkbenchState): string {
  const deep = currentDeepView(state);
  if (deep?.kind === "team") return sanitizeSingleLine(`Detached from team ${deep.teamId}. Reopen: infinite team watch ${deep.teamId}`);
  if (deep?.kind === "mission") return sanitizeSingleLine(`Detached from mission ${deep.missionId}. Reopen: infinite mission watch ${deep.missionId}`);
  if (deep?.kind === "session") return sanitizeSingleLine(`Detached from session ${deep.sessionId}. Reopen: infinite open session ${deep.sessionId}`);
  if (state.activeWorkspace === "decisions") return "Closed Infinite decisions. Reopen: infinite decisions";
  if (state.activeWorkspace === "swarm") return "Closed Infinite swarm. Reopen: infinite swarm";
  if (state.activeWorkspace === "sessions") return "Closed Infinite sessions. Reopen: infinite open sessions";
  if (state.activeWorkspace === "system") return "Closed Infinite system. Reopen: infinite open system";
  return "Closed Infinite board. Reopen: infinite board";
}

export function renderFallbackWorkbenchScreen(
  grid: CellGrid,
  ctx: WorkbenchRenderContext,
): { cursor?: { x: number; y: number } } {
  const { state, theme, composer, composerDisplayColumn, nowMs, xtermPanes } = ctx;
  const w = grid.width;
  const h = grid.height;
  if (w === 0 || h === 0) return {};
  grid.clear(theme.styles.base);

  const freshnessLabel = state.freshness.visuallyStale
    ? `▲ stale ${state.freshness.lastFreshAt ? formatClock(state.freshness.lastFreshAt) : ""}`.trim()
    : state.freshness.phase === "live" ? `● live ${formatClock(nowMs)}` : "◐ sync";
  const tabs = `[1]Board [2]Decisions(${state.decisions.decisions.length}) [3]Swarm [4]Sess [5]Sys`;
  fillRect(grid, { x: 0, y: 0, width: w, height: 1 }, theme.styles.rail);
  drawText(grid, 1, 0, truncateWidth(`◆ infinite · ${tabs}`, Math.max(0, w - freshnessLabel.length - 2)), theme.styles.heading);
  drawText(
    grid,
    Math.max(1, w - freshnessLabel.length - 1),
    0,
    freshnessLabel,
    state.freshness.visuallyStale ? theme.styles.fault : theme.styles.accent,
  );

  const footerY = Math.max(1, h - 1);
  const composerBoxHeight = h >= 8 ? 3 : 1;
  const composerTopY = Math.max(1, footerY - composerBoxHeight);
  const statusY = Math.max(1, composerTopY - 1);
  const bodyHeight = Math.max(0, statusY - 1);

  if (bodyHeight > 0) {
    let row = 1;
    const writeLine = (text: string, style = theme.styles.base) => {
      if (row < 1 + bodyHeight) drawText(grid, 1, row++, truncateWidth(text, Math.max(0, w - 2)), style, Math.max(0, w - 2));
    };
    const deep = currentDeepView(state);
    const overlay = topOverlay(state);
    if (overlay?.kind === "confirm") {
      writeLine(`CONFIRM: ${overlay.title}`, theme.styles.needsYou);
      writeLine(overlay.message);
      if (overlay.confirmPhrase) writeLine(`Type "${overlay.confirmPhrase}": ${overlay.typedPhrase}`, theme.styles.accent);
    } else if (overlay?.kind === "palette") {
      writeLine(`COMMAND PALETTE > ${overlay.query}`, theme.styles.heading);
      filterSlashCommands(overlay.query, state.role, state.freshness).slice(0, Math.max(1, bodyHeight - 2)).forEach((item, idx) => {
        const sel = idx === overlay.selectedIndex;
        writeLine(`${sel ? theme.selectedMarker : " "} ${item.syntax}  ${item.eligible ? item.description : `(${item.disabledReason})`}`, sel ? theme.styles.selected : theme.styles.base);
      });
    } else if (overlay?.kind === "help") {
      writeLine("KEYBINDINGS (? or Esc to close)", theme.styles.heading);
      writeLine("Ctrl+K palette · Ctrl+1..5 workspaces · Ctrl+B rail · Ctrl+G PTY · Ctrl+Y pager · q quit", theme.styles.muted);
    } else if (deep?.kind === "team") {
      writeLine(`TEAM ${deep.teamId} · tab:${state.teamView.tab}`, theme.styles.heading);
      const pane = state.teamView.tab === "live" && state.teamView.selectedMemberId ? xtermPanes?.get(state.teamView.selectedMemberId) : undefined;
      if (pane) pane.blit(grid, { x: 1, y: row, width: Math.max(0, w - 2), height: Math.max(0, 1 + bodyHeight - row) }, { defaultStyle: theme.styles.base });
      else for (const entry of state.teamView.entries.slice(-Math.max(1, bodyHeight - 1))) writeLine(`${entry.entryId === state.teamView.selectedEntryId ? theme.selectedMarker : " "} #${entry.seq} [${entry.authority}] ${entry.kind} ${entry.summary}`);
    } else if (deep?.kind === "mission") {
      writeLine(`MISSION ${deep.missionId}`, theme.styles.heading);
      (state.missionView.snapshot?.subtasks ?? []).forEach((sub, idx) => writeLine(`${idx === state.missionView.selectedSubtaskIndex ? theme.selectedMarker : " "} ${sub.title} [${sub.status}] ${sub.repoProjectId}`));
    } else if (deep?.kind === "session") {
      writeLine(`SESSION ${deep.sessionId} · tab:${state.sessions.activeTab}`, theme.styles.heading);
      const pane = state.sessions.activeTab === "terminal" ? xtermPanes?.get(deep.sessionId) : undefined;
      if (pane) pane.blit(grid, { x: 1, y: row, width: Math.max(0, w - 2), height: Math.max(0, 1 + bodyHeight - row) }, { defaultStyle: theme.styles.base });
    } else if (state.activeWorkspace === "decisions") {
      const active = activeQueueDecision(state.decisions);
      writeLine(`DECISIONS WAITING (${state.decisions.decisions.length})`, theme.styles.heading);
      if (!active) writeLine("No waiting decisions.", theme.styles.muted);
      else {
        writeLine(`${active.kind}: ${active.kind === "session" ? active.prompt.title : active.decision.question}`);
        selectableOptions(active).forEach((opt, idx) => writeLine(`  [${idx + 1}] ${state.decisions.selectedAnswers.includes(opt.value) ? "●" : "○"} ${opt.label}`));
        if (state.decisions.destructiveConfirm) writeLine(`DESTRUCTIVE CONFIRM (${state.decisions.destructiveConfirm.pattern}): type "allow" -> ${state.decisions.destructiveConfirm.typed}`, theme.styles.fault);
      }
    } else if (state.activeWorkspace === "board") {
      const items = orderedBoardItems(state.board.snapshot, { showEnded: state.board.showEnded, projectFilterId: state.board.projectFilterId });
      writeLine(`BOARD (${items.length}) · mode:${state.board.composerMode}`, theme.styles.heading);
      items.forEach((item, idx) => writeLine(`${idx === state.board.selectedIndex ? theme.selectedMarker : " "} [${item.column}] ${item.title} (${item.kind})`, idx === state.board.selectedIndex ? theme.styles.selected : theme.styles.base));
    } else writeLine(state.activeWorkspace.toUpperCase(), theme.styles.heading);
  }

  const uncertain = Object.values(state.mutations.entries).find(entry => entry.state === "uncertain");
  const statusLine = state.statusMessage ?? (uncertain ? formatUncertainNotice(uncertain) : "");
  if (statusLine && statusY < footerY) drawText(grid, 1, statusY, truncateWidth(statusLine, Math.max(0, w - 2)), theme.styles.muted);

  let cursor: { x: number; y: number } | undefined;
  const activeLine = composer.displayLines[composer.cursor.line] ?? "";
  if (composerBoxHeight === 3) {
    drawBox(grid, { x: 0, y: composerTopY, width: w, height: 3 }, {
      border: "rounded",
      style: state.focus === "composer" ? theme.styles.accent : theme.styles.rule,
      title: composer.lock === "uncertain" ? "Composer (locked: unconfirmed)" : `Composer (${state.board.composerMode})`,
      titleStyle: theme.styles.muted,
    });
    drawText(grid, 2, composerTopY + 1, `❯ ${truncateWidth(activeLine, Math.max(0, w - 6))}`, theme.styles.base, Math.max(0, w - 4));
    if (state.focus === "composer") cursor = { x: Math.min(Math.max(0, w - 2), 4 + composerDisplayColumn), y: composerTopY + 1 };
  } else if (composerTopY < footerY) {
    drawRule(grid, 0, composerTopY, w, theme.styles.rule, "horizontal");
    drawText(grid, 1, composerTopY, `❯ ${truncateWidth(activeLine, Math.max(0, w - 4))}`, theme.styles.base, Math.max(0, w - 2));
    if (state.focus === "composer") cursor = { x: Math.min(Math.max(0, w - 1), 3 + composerDisplayColumn), y: composerTopY };
  }

  const hints = getKeyHints(state.focus, {
    composerUncertain: composer.lock === "uncertain",
    composerHasCollapsedPaste: composer.hasCollapsedPaste,
  }).map(item => `${item.key} ${item.label}`).join(" · ");
  drawText(grid, 1, footerY, truncateWidth(`${state.role} · ${hints}`, Math.max(0, w - 2)), theme.styles.muted);
  return cursor ? { cursor } : {};
}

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

function readHttpErrorStatus(error: unknown): number | undefined {
  const status = typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

function readErrorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" && error ? error : "Request failed without confirmation.";
}

function defaultOpenPager(content: { title: string; text: string }, env: Record<string, string | undefined>): Promise<void> {
  return new Promise<void>((resolve) => {
    const parts = (env.PAGER ?? "").trim().split(/\s+/).filter(Boolean);
    const child = spawn(parts[0] ?? "less", parts.length ? parts.slice(1) : ["-R"], { stdio: ["pipe", "inherit", "inherit"] });
    child.once("error", () => resolve());
    child.once("close", () => resolve());
    try { child.stdin?.end(`${content.title}\n\n${content.text}\n`); } catch { resolve(); }
  });
}

function activeComposerScopeKey(state: WorkbenchState): string {
  const overlay = topOverlay(state);
  if (overlay?.kind === "decision-inline") return `decision:${overlay.decisionKey}`;
  const deep = currentDeepView(state);
  if (deep?.kind === "session") return `session:${deep.sessionId}`;
  if (deep?.kind === "team") return `team:${deep.teamId}`;
  if (deep?.kind === "mission") return `mission:${deep.missionId}`;
  if (state.activeWorkspace === "decisions") return `decision:${state.decisions.activeKey ?? "queue"}`;
  return `board:${state.activeProjectId ?? "default"}`;
}

function extractCopyableText(state: WorkbenchState): string | null {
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
  if (state.activeWorkspace === "decisions") {
    const active = activeQueueDecision(state.decisions);
    return active ? (active.kind === "session" ? active.prompt.title : active.decision.question) : null;
  }
  if (state.activeWorkspace === "board") {
    const item = selectedBoardItem(state);
    return item ? `${item.title} (${item.id})` : null;
  }
  return state.activeWorkspace === "sessions" ? state.sessions.selectedSessionId : null;
}

function extractPagerDocument(state: WorkbenchState): { title: string; text: string } {
  const deep = currentDeepView(state);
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

export async function runWorkbenchLoop(options: WorkbenchRunnerOptions): Promise<WorkbenchRunResult> {
  const stdin: WorkbenchInputStream = options.stdin ?? (process.stdin as WorkbenchInputStream);
  const stdout: WorkbenchOutputStream = options.stdout ?? (process.stdout as WorkbenchOutputStream);
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const generateId = options.generateId ?? randomUUID;
  const renderer = options.renderer ?? renderFallbackWorkbenchScreen;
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
  let exitReason: WorkbenchRunResult["exitReason"] = "quit";
  let escapeTimer: ReturnType<typeof setTimeout> | undefined;
  const loopAbort = new AbortController();
  const dispatchedAttempts = new Map<string, string>();
  const composerRequestTargets = new Map<string, string>();
  const xtermPanes = new Map<string, XtermPane>();
  const previewState: { sessionId: string | null; abort: AbortController | null } = { sessionId: null, abort: null };
  const previewSource = options.previewSource ?? createStreamXtermPreviewSource(options.api);

  let composerScopeKey = activeComposerScopeKey(state);
  let composer = new ComposerController({ store: options.draftStoreFactory?.(composerScopeKey), generateRequestId: generateId });

  const currentCols = () => Math.max(20, Math.trunc(stdout.columns || 80));
  const currentRows = () => Math.max(6, Math.trunc(stdout.rows || 24));
  const buffer = new DoubleBuffer(currentCols(), currentRows());

  const paintFrame = () => {
    if (exited || suspended) return;
    const w = currentCols(), h = currentRows();
    if (buffer.width !== w || buffer.height !== h) buffer.resize(w, h);
    const composerState = composer.getState();
    const rendered = renderer(buffer.back, {
      state,
      theme,
      composer: composerState,
      composerDisplayColumn: computeComposerDisplayColumn(composerState),
      nowMs: now(),
      xtermPanes,
    });
    const cursor: CursorDirective = rendered.cursor
      ? { x: rendered.cursor.x, y: rendered.cursor.y, visible: true }
      : { x: 0, y: 0, visible: false };
    const diff = buffer.commit({ synchronized: true, colorDepth: theme.colorDepth, cursor });
    if (diff.output.length > 0) {
      try { stdout.write(diff.output); framesRendered += 1; } catch { return; }
    }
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

  const decoder = createInputDecoder();
  const onStdinData = (chunk: Buffer | string) => {
    if (exited || suspended) return;
    clearEscapeTimer();
    const events = decoder.feed(chunk);
    for (const event of events) {
      processInputEvent(event);
      if (exited) break;
    }
    if (!exited && decoder.hasPendingEscape()) {
      escapeTimer = setTimeout(() => {
        escapeTimer = undefined;
        if (exited || suspended) return;
        for (const flushed of decoder.flushEscape()) {
          processInputEvent(flushed);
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
      clearEscapeTimer();
      stdin.off("data", onStdinData);
      decoder.reset();
    },
    onAfterResume: () => {
      buffer.invalidate();
      buffer.resize(currentCols(), currentRows());
      suspended = false;
      stdin.on("data", onStdinData);
      stdin.resume?.();
      scheduler.requestFrame();
      scheduler.flushNow();
    },
  });

  const refreshSessions = async () => {
    try {
      const result = await options.api.json<{ sessions?: SessionSummary[] }>("/sessions", undefined, loopAbort.signal);
      if (Array.isArray(result?.sessions)) dispatch({ type: "sessions-snapshot", items: result.sessions });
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
      onSseUpdate: update => { if (update.topic === "sessions") void refreshSessions(); scheduler.requestFrame(); },
    },
  });

  const switchComposerScopeIfNeeded = () => {
    const nextScope = activeComposerScopeKey(state);
    if (nextScope === composerScopeKey) return;
    composer.dispose();
    composerScopeKey = nextScope;
    composer = new ComposerController({ store: options.draftStoreFactory?.(nextScope), generateRequestId: generateId });
  };

  const syncXtermPreviewSubscription = () => {
    const deep = currentDeepView(state);
    const desired = deep?.kind === "session" && state.sessions.activeTab === "terminal"
      ? deep.sessionId
      : deep?.kind === "team" && state.teamView.tab === "live" && state.teamView.selectedMemberId
        ? state.teamView.selectedMemberId : null;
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
      dispatchedAttempts.delete(entry.targetKey);
      if (composerRequestTargets.delete(entry.requestId)) composer.confirmDelivered(entry.requestId);
      dispatch({ type: "mutation-resolve", targetKey: entry.targetKey, requestId: entry.requestId, now: now(), result });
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
        setStatus(entry.path.endsWith("/input") ? `Delivered to terminal ${formatClock(now())} · agent execution unconfirmed` : "Answer submitted.");
      } else setStatus(`Confirmed (${entry.requestId.slice(0, 8)}).`);
      scheduler.requestFrame();
    }).catch((error) => {
      if (exited || loopAbort.signal.aborted) return;
      const status = readHttpErrorStatus(error);
      dispatch({ type: "mutation-fail", targetKey: entry.targetKey, requestId: entry.requestId, now: now(), message: readErrorText(error), ...(status !== undefined ? { status } : {}) });
      if (status !== undefined && status >= 400 && status < 500 && composerRequestTargets.delete(entry.requestId)) composer.confirmRefused(entry.requestId);
      scheduler.requestFrame();
    });
  };

  const dispatch = (action: WorkbenchAction) => {
    const prev = state;
    state = reduceWorkbench(state, action, generateId);
    if (state === prev) return;
    options.onStateChange?.(state);
    switchComposerScopeIfNeeded();
    if (syncEngine) {
      const nextSyncContext = deriveSyncContext(state);
      const nextSig = JSON.stringify(nextSyncContext);
      if (nextSig !== lastSyncContextSig) {
        lastSyncContextSig = nextSig;
        syncEngine.setContext(nextSyncContext);
      }
    }
    syncXtermPreviewSubscription();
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
      const path = plan.targetKind === "session" ? `/sessions/${encodeURIComponent(plan.targetId)}/summary?after=0` : `/teams/${encodeURIComponent(plan.targetId)}`;
      setStatus(`Refreshing ${plan.targetKind} Brief...`);
      void options.api.json(path, undefined, loopAbort.signal).then(() => setStatus("Brief refreshed."), err => setStatus(readErrorText(err)));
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

  const handleComposerSubmit = () => {
    const composerState = composer.getState();
    if (composerState.lock === "uncertain") {
      const held = Object.values(state.mutations.entries).find(e => e.state === "uncertain" && e.requestId === composerState.uncertainRequestId);
      if (held) dispatch({ type: "mutation-retry", targetKey: held.targetKey, now: now() });
      else setStatus("Draft send is unconfirmed. Press Ctrl+R to mark unsent or Ctrl+X to discard.");
      return;
    }
    const rawText = composer.getSerializedText().trim();
    if (!rawText) return;
    if (rawText.startsWith("/")) { composer.clear(); syncComposerTriggerOverlay(); runSlashInput(rawText); return; }
    const submitted = composer.submit();
    if (!submitted.ok) { setStatus(`Cannot submit draft (${submitted.reason}).`); return; }
    const planned = planComposerMutation(state, submitted.text, submitted.requestId, now());
    if (!planned.ok) { composer.confirmRefused(submitted.requestId); setStatus(planned.message); return; }
    composerRequestTargets.set(submitted.requestId, planned.mutation.targetKey);
    const releaseUnstartedSubmit = (targetKey: string, requestId: string) => {
      if (state.mutations.entries[targetKey]?.requestId !== requestId) {
        composerRequestTargets.delete(requestId);
        composer.confirmRefused(requestId);
      }
    };
    if (planned.needsRevision) {
      void resolveMissingRevision(options.api, planned.needsRevision.targetKind, planned.needsRevision.id, loopAbort.signal).then(
        revision => {
          if (exited) return;
          dispatch({ type: "mutation-begin", mutation: { ...planned.mutation, revision } });
          releaseUnstartedSubmit(planned.mutation.targetKey, submitted.requestId);
        },
        err => {
          if (exited) return;
          composerRequestTargets.delete(submitted.requestId);
          composer.confirmRefused(submitted.requestId);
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
      void options.api.json("/fuse/close", body, loopAbort.signal, undefined, "POST").then(() => setStatus("Spend fuse close requested."), err => setStatus(readErrorText(err)));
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
          const uncertain = state.mutations.entries[key]?.state === "uncertain";
          if (uncertain && effect.action.type === "pop-view" && state.overlays.length === 0 && state.activeWorkspace === "decisions") {
            dispatch({ type: "mutation-discard", targetKey: key });
            return;
          }
          if (uncertain && effect.action.type === "decision-key" && effect.action.input.key === "Enter") {
            dispatch({ type: "mutation-retry", targetKey: key, now: now() });
            return;
          }
        }
        dispatch(effect.action);
        if (effect.action.type === "navigate-workspace" && effect.action.workspace === "sessions") void refreshSessions();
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
          if (effect.action.type === "composer.mark-unsent") composer.markUnsentAfterReview(); else composer.discard();
          if (reqId) {
            const targetKey = composerRequestTargets.get(reqId);
            composerRequestTargets.delete(reqId);
            if (targetKey) dispatch({ type: "mutation-discard", targetKey });
          }
          syncComposerTriggerOverlay();
          dispatch({ type: "set-status-message", message: effect.action.type === "composer.mark-unsent" ? "Draft marked unsent after review." : "Draft discarded." });
          return;
        }
        composer.applyAction(effect.action);
        syncComposerTriggerOverlay();
        return;
      }
      case "picker-accept": {
        if (effect.overlay.kind === "slash") {
          const matches = filterSlashCommands(effect.overlay.query, state.role, state.freshness);
          const picked = matches[Math.min(effect.overlay.selectedIndex, Math.max(0, matches.length - 1))];
          if (picked) composer.applyTriggerCompletion(`/${picked.name} `);
        } else {
          const q = effect.overlay.query.toLowerCase();
          const candidates = [...state.projects.map(p => `@project:${p.id}`), ...state.sessions.items.map(s => `@session:${s.id}`)]
            .filter(item => !q || item.toLowerCase().includes(q));
          const picked = candidates[Math.min(effect.overlay.selectedIndex, Math.max(0, candidates.length - 1))];
          if (picked) composer.applyTriggerCompletion(`${picked} `);
        }
        dispatch({ type: "pop-overlay" });
        return;
      }
      case "palette-select": {
        const matches = filterSlashCommands(effect.query, state.role, state.freshness);
        const picked = matches[Math.min(effect.selectedIndex, Math.max(0, matches.length - 1))];
        dispatch({ type: "pop-overlay" });
        if (!picked) return;
        if (!picked.eligible) dispatch({ type: "set-status-message", message: picked.disabledReason ?? "Command unavailable." });
        else runSlashInput(`/${picked.name}`);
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
        dispatch({ type: "push-overlay", overlay: { kind: "decision-inline", decisionKey: matched.key, targetKind: target.kind, targetId: target.id } });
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
      case "brief-refresh": runSlashInput("/brief refresh"); return;
      case "team-member-step": {
        const members = [...new Set(state.teamView.entries.map(e => e.authorMemberId).filter((v): v is string => Boolean(v)))];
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
        const req = effect.request
          ?? (deep?.kind === "session" ? { sessionId: deep.sessionId, reason: "attach" as const }
          : deep?.kind === "team" && state.teamView.selectedMemberId ? { sessionId: state.teamView.selectedMemberId, reason: "attach" as const }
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

  const processInputEvent = (event: InputEvent): void => {
    for (const effect of adaptInputEvent(event, state, composer.getState(), { now: now(), lastCtrlCAt })) {
      applyEffect(effect);
      if (exited) break;
    }
  };

  const onExternalAbort = () => requestExit("abort");
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  guard.enter();
  stdin.setEncoding?.("utf8");
  stdin.on("data", onStdinData);
  stdin.resume?.();
  stdout.on?.("resize", onResize);

  syncEngine?.start();
  syncXtermPreviewSubscription();
  scheduler.requestFrame();
  scheduler.flushNow();

  try {
    await exitPromise;
  } finally {
    clearEscapeTimer();
    options.signal?.removeEventListener("abort", onExternalAbort);
    syncEngine?.stop();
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
  }

  return { exitReason, receipt: formatExitReceipt(state), finalState: state, framesRendered };
}
