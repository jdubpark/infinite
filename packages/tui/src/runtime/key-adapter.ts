import type { SwarmModel } from "@infinite/attention/swarm";
import { segmentGraphemes } from "../render/cell.js";
import {
  resolveInputAction,
  type KeymapContext,
  type KeymapWorkspaceId,
  type ResolvedInputAction,
} from "../input/keymap.js";
import type { InputEvent, KeyEvent, MouseEvent } from "../input/types.js";
import type { ComposerState } from "../state/composer.js";
import { activeQueueDecision, isDestructiveSessionDecision, isTerminalOnlyDecision } from "../state/decision-queue.js";
import { currentDeepView, orderedBoardItems, topOverlay } from "../state/store.js";
import type {
  DecisionKeyInput,
  OverlayState,
  PtyHandoffRequest,
  SelectedTarget,
  SessionSubTab,
  SystemSubTab,
  TeamSubTab,
  WorkbenchAction,
  WorkbenchState,
} from "../state/types.js";
import { selectedSession } from "../views/sessions.js";
import { swarmRows } from "../views/swarm-rows.js";

const SPECIAL_KEY_TO_DOM: Readonly<Record<string, string>> = {
  enter: "Enter",
  escape: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  tab: "Tab",
  space: " ",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  insert: "Insert",
};

const TEAM_SUB_TABS: readonly TeamSubTab[] = ["board", "overview", "live", "brief", "checks"];
const SESSION_SUB_TABS: readonly SessionSubTab[] = ["chat", "terminal", "files", "brief"];
const SYSTEM_SUB_TABS: readonly SystemSubTab[] = ["resources", "usage", "fuse", "permissions", "understanding"];

type PaneScrollEffect = { kind: "pane-scroll"; direction: -1 | 1; step: "line" | "page" | "edge"; otherwise?: WorkbenchAction };

export type AdaptedRuntimeEffect =
  | { kind: "store"; action: WorkbenchAction }
  | { kind: "composer"; action: ResolvedInputAction }
  | { kind: "focus-composer"; mode: "insert" | "slash" | "steer"; initialText?: string }
  | { kind: "terminal-focus"; focused: boolean }
  | { kind: "handoff-pty"; request?: PtyHandoffRequest }
  | { kind: "open-pager" }
  | { kind: "copy" }
  | { kind: "open-selected" }
  | { kind: "open-source" }
  | { kind: "answer-inline" }
  | { kind: "custom-answer" }
  | { kind: "withdraw-entry" }
  | { kind: "brief-refresh" }
  | PaneScrollEffect
  | { kind: "team-member-step"; offset: -1 | 1 }
  | { kind: "sessions-move"; offset: -1 | 1 }
  | { kind: "swarm-move"; offset: -1 | 1 }
  | { kind: "goal-move"; offset: -1 | 1 }
  | { kind: "palette-select"; query: string; selectedIndex: number }
  | { kind: "picker-accept"; overlay: Extract<OverlayState, { kind: "slash" | "mention" }> }
  | { kind: "confirm-submit"; overlay: Extract<OverlayState, { kind: "confirm" }> }
  | { kind: "mouse"; event: MouseEvent }
  | { kind: "quit-arm"; at: number }
  | { kind: "quit"; reason: "double-ctrl-c" | "key-q" };

export interface AdaptInputOptions {
  now: number;
  lastCtrlCAt?: number | null;
  ctrlCQuitWindowMs?: number;
  sessionStatus?: string;
  needsControl?: boolean;
  hasControlLease?: boolean;
  unseen?: boolean;
}

export function keyEventToDecisionKeyInput(event: KeyEvent): DecisionKeyInput {
  const mapped = SPECIAL_KEY_TO_DOM[event.name];
  const key = mapped ?? (event.text !== undefined && event.text.length > 0 ? event.text : event.name);
  return {
    key,
    altKey: event.modifiers.alt,
    ctrlKey: event.modifiers.ctrl,
    metaKey: event.modifiers.meta,
    shiftKey: event.modifiers.shift,
  };
}

export function isDecisionSurfaceActive(state: WorkbenchState): boolean {
  const overlay = topOverlay(state);
  if (overlay?.kind === "decision-inline") {
    return true;
  }
  if (overlay !== null) {
    return false;
  }
  return currentDeepView(state) === null && state.activeWorkspace === "decisions";
}

export function buildKeymapContext(
  state: WorkbenchState,
  composer: ComposerState,
  options: { now?: number; lastCtrlCAt?: number | null; ctrlCQuitWindowMs?: number } = {},
): KeymapContext {
  const deep = currentDeepView(state);
  const activeDecision = activeQueueDecision(state.decisions);
  const inDecisionView = isDecisionSurfaceActive(state) && Boolean(activeDecision);
  const hasNativeTerminalTarget =
    deep?.kind === "session"
    || (deep?.kind === "team" && Boolean(state.teamView.selectedMemberId))
    || (inDecisionView && activeDecision?.kind === "session");

  return {
    hasOverlay: state.overlays.length > 0,
    composerHasText: !composer.isEmpty,
    composerUncertain: composer.lock === "uncertain",
    composerHasCollapsedPaste: composer.hasCollapsedPaste,
    lastCtrlCAt: options.lastCtrlCAt ?? null,
    now: options.now,
    ctrlCQuitWindowMs: options.ctrlCQuitWindowMs,
    activeWorkspace: state.activeWorkspace as KeymapWorkspaceId,
    inDeepView: deep !== null,
    inDecisionView,
    isDestructiveDecision: isDestructiveSessionDecision(activeDecision),
    hasNativeTerminalTarget,
    hasPagerContent: deep !== null || state.activeWorkspace === "decisions" || state.activeWorkspace === "board",
  };
}

function cycleItem<T>(items: readonly T[], current: T, offset: 1 | -1): T {
  const idx = items.indexOf(current);
  const base = idx < 0 ? 0 : idx;
  return items[(base + offset + items.length) % items.length]!;
}

function isPlainKey(event: KeyEvent): boolean {
  return !event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.meta;
}

function isCtrlKey(event: KeyEvent, name: string): boolean {
  return event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.shift && !event.modifiers.meta && event.name === name;
}

function decisionKeyEffect(input: DecisionKeyInput, options: AdaptInputOptions): AdaptedRuntimeEffect {
  return {
    kind: "store",
    action: {
      type: "decision-key",
      input,
      now: options.now,
      ...(options.sessionStatus !== undefined ? { sessionStatus: options.sessionStatus } : {}),
      ...(options.needsControl !== undefined ? { needsControl: options.needsControl } : {}),
      ...(options.hasControlLease !== undefined ? { hasControlLease: options.hasControlLease } : {}),
      ...(options.unseen ? { unseen: true } : {}),
    },
  };
}

function adaptDestructiveConfirmEvent(event: InputEvent, options: AdaptInputOptions): AdaptedRuntimeEffect[] {
  if (event.type === "focus") {
    return [{ kind: "terminal-focus", focused: event.focused }];
  }
  if (event.type !== "key") {
    return [];
  }
  if (isCtrlKey(event, "c")) {
    return [decisionKeyEffect({ key: "Escape" }, options)];
  }
  return [decisionKeyEffect(keyEventToDecisionKeyInput(event), options)];
}

function adaptConfirmOverlay(
  overlay: Extract<OverlayState, { kind: "confirm" }>,
  event: InputEvent,
): AdaptedRuntimeEffect[] {
  if (event.type === "focus") {
    return [{ kind: "terminal-focus", focused: event.focused }];
  }
  if (event.type !== "key") {
    return [];
  }
  if ((event.name === "escape" && isPlainKey(event)) || isCtrlKey(event, "c")) {
    return [{ kind: "store", action: { type: "pop-overlay" } }];
  }
  if (event.name === "enter" && isPlainKey(event)) {
    return [{ kind: "confirm-submit", overlay }];
  }
  if (event.name === "backspace" && isPlainKey(event)) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, typedPhrase: overlay.typedPhrase.slice(0, -1) },
        },
      },
    ];
  }
  if (isPlainKey(event) && event.text && event.text.length > 0 && overlay.confirmPhrase) {
    const nextPhrase = (overlay.typedPhrase + event.text).slice(0, 64);
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, typedPhrase: nextPhrase },
        },
      },
    ];
  }
  return [];
}

function adaptPaletteOverlay(
  overlay: Extract<OverlayState, { kind: "palette" }>,
  event: InputEvent,
): AdaptedRuntimeEffect[] {
  if (event.type === "focus") {
    return [{ kind: "terminal-focus", focused: event.focused }];
  }
  if (event.type === "paste") {
    const cleaned = event.text.replace(/[\r\n]+/g, " ").trim();
    if (!cleaned) return [];
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, query: (overlay.query + cleaned).slice(0, 120), selectedIndex: 0 },
        },
      },
    ];
  }
  if (event.type !== "key") {
    return [];
  }
  if ((event.name === "escape" && isPlainKey(event)) || isCtrlKey(event, "c") || isCtrlKey(event, "k") || isCtrlKey(event, "p")) {
    return [{ kind: "store", action: { type: "pop-overlay" } }];
  }
  if (event.name === "enter" && isPlainKey(event)) {
    return [{ kind: "palette-select", query: overlay.query, selectedIndex: overlay.selectedIndex }];
  }
  if ((event.name === "up" && isPlainKey(event)) || isCtrlKey(event, "u")) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, selectedIndex: Math.max(0, overlay.selectedIndex - 1) },
        },
      },
    ];
  }
  if ((event.name === "down" && isPlainKey(event)) || isCtrlKey(event, "n")) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, selectedIndex: overlay.selectedIndex + 1 },
        },
      },
    ];
  }
  if (event.name === "backspace" && isPlainKey(event)) {
    const graphemes = segmentGraphemes(overlay.query);
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, query: graphemes.slice(0, -1).join(""), selectedIndex: 0 },
        },
      },
    ];
  }
  if (isPlainKey(event) && event.text && event.text.length > 0) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, query: (overlay.query + event.text).slice(0, 120), selectedIndex: 0 },
        },
      },
    ];
  }
  return [];
}

function adaptHelpOverlay(event: InputEvent): AdaptedRuntimeEffect[] {
  if (event.type === "focus") {
    return [{ kind: "terminal-focus", focused: event.focused }];
  }
  if (event.type !== "key") {
    return [];
  }
  if (
    isCtrlKey(event, "c")
    || (isPlainKey(event) && (event.name === "escape" || event.name === "?" || event.name === "q" || event.name === "enter"))
  ) {
    return [{ kind: "store", action: { type: "pop-overlay" } }];
  }
  return [];
}

function adaptDecisionInlineOverlay(
  overlay: Extract<OverlayState, { kind: "decision-inline" }>,
  decisions: WorkbenchState["decisions"]["decisions"],
  event: InputEvent,
  options: AdaptInputOptions,
): AdaptedRuntimeEffect[] {
  if (event.type === "focus") {
    return [{ kind: "terminal-focus", focused: event.focused }];
  }
  if (event.type !== "key") {
    return [];
  }
  if (isCtrlKey(event, "c") || (event.name === "escape" && isPlainKey(event))) {
    return [{ kind: "store", action: { type: "pop-overlay" } }];
  }
  if (isPlainKey(event) && !event.modifiers.shift && event.name === "c") {
    return [{ kind: "custom-answer" }];
  }
  if (isPlainKey(event) && !event.modifiers.shift && event.name === "o") {
    return [{ kind: "open-source" }];
  }
  if (isPlainKey(event) && !event.modifiers.shift && event.name === "t") {
    if (overlay.targetKind !== "session") return [];
    const reason = isTerminalOnlyDecision(decisions.find(item => item.key === overlay.decisionKey)) ? "terminal-only" : "attach";
    return [{ kind: "handoff-pty", request: { sessionId: overlay.targetId, reason } }];
  }
  return [decisionKeyEffect(keyEventToDecisionKeyInput(event), options)];
}

function adaptPickerOverlay(
  overlay: Extract<OverlayState, { kind: "slash" | "mention" }>,
  event: InputEvent,
): AdaptedRuntimeEffect[] | null {
  if (event.type !== "key") {
    return null;
  }
  if (event.name === "escape" && isPlainKey(event)) {
    return [{ kind: "store", action: { type: "pop-overlay" } }];
  }
  if (event.name === "up" && isPlainKey(event)) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, selectedIndex: Math.max(0, overlay.selectedIndex - 1) },
        },
      },
    ];
  }
  if (event.name === "down" && isPlainKey(event)) {
    return [
      {
        kind: "store",
        action: {
          type: "update-overlay",
          overlay: { ...overlay, selectedIndex: overlay.selectedIndex + 1 },
        },
      },
    ];
  }
  if (event.name === "tab" && isPlainKey(event) && !event.modifiers.shift) {
    return [{ kind: "picker-accept", overlay }];
  }
  if (overlay.kind === "mention" && event.name === "enter" && isPlainKey(event) && !event.modifiers.shift) {
    return [{ kind: "picker-accept", overlay }];
  }
  return null;
}

function adaptSubTabShortcut(state: WorkbenchState, event: KeyEvent): AdaptedRuntimeEffect[] | null {
  if (state.focus !== "navigation" || !isPlainKey(event) || event.modifiers.shift) {
    return null;
  }
  const deep = currentDeepView(state);
  if (deep?.kind === "team") {
    if (event.name === "b") return [{ kind: "store", action: { type: "team-set-tab", tab: "board" } }];
    if (event.name === "c") return [{ kind: "store", action: { type: "team-set-tab", tab: "checks" } }];
    if (event.name === "s") return [{ kind: "store", action: { type: "team-set-tab", tab: "brief" } }];
    if (event.name === "r" && state.teamView.tab === "brief") return [{ kind: "brief-refresh" }];
    if (event.name === "tab") {
      return [{ kind: "store", action: { type: "team-set-tab", tab: cycleItem(TEAM_SUB_TABS, state.teamView.tab, 1) } }];
    }
    return null;
  }
  if (deep?.kind === "session") {
    if (event.name === "c") return [{ kind: "store", action: { type: "sessions-set-tab", tab: "chat" } }];
    if (event.name === "f") return [{ kind: "store", action: { type: "sessions-set-tab", tab: "files" } }];
    if (event.name === "t" && state.sessions.activeTab !== "terminal") {
      return [{ kind: "store", action: { type: "sessions-set-tab", tab: "terminal" } }];
    }
    if (event.name === "s") return [{ kind: "store", action: { type: "sessions-set-tab", tab: "brief" } }];
    if (event.name === "r" && state.sessions.activeTab === "brief") return [{ kind: "brief-refresh" }];
    if (event.name === "tab") {
      return [{ kind: "store", action: { type: "sessions-set-tab", tab: cycleItem(SESSION_SUB_TABS, state.sessions.activeTab, 1) } }];
    }
    return null;
  }
  if (deep === null && state.activeWorkspace === "system") {
    if (event.name === "r") return [{ kind: "store", action: { type: "system-set-tab", tab: "resources" } }];
    if (event.name === "u") return [{ kind: "store", action: { type: "system-set-tab", tab: "usage" } }];
    if (event.name === "f") return [{ kind: "store", action: { type: "system-set-tab", tab: "fuse" } }];
    if (event.name === "p" && state.system.tab !== "permissions") return [{ kind: "store", action: { type: "system-set-tab", tab: "permissions" } }];
    if (event.name === "tab") {
      return [{ kind: "store", action: { type: "system-set-tab", tab: cycleItem(SYSTEM_SUB_TABS, state.system.tab, 1) } }];
    }
    return null;
  }
  return null;
}

function paneScrollEffect(resolved: ResolvedInputAction, state: WorkbenchState): PaneScrollEffect | null {
  const deep = currentDeepView(state);
  const board = deep?.kind === "team" && deep.tab === "board";
  const long = deep?.kind === "team" ? deep.tab !== "board" && deep.tab !== "live"
    : deep?.kind === "session" ? deep.tab !== "terminal" : deep === null && state.activeWorkspace === "system";
  const rows = deep?.kind === "goal" || (deep === null && state.activeWorkspace === "swarm" && state.swarm.subView !== "lanes");
  if (resolved.type === "nav.page" && (long || board || rows)) {
    const direction = resolved.direction === "up" ? -1 : 1;
    return { kind: "pane-scroll", direction, step: "page", ...(board ? { otherwise: { type: "team-entry-move", offset: direction } } : {}) };
  }
  if ((long || rows) && resolved.type === "nav.jump") return { kind: "pane-scroll", direction: resolved.edge === "start" ? -1 : 1, step: "edge" };
  if (long && (resolved.type === "nav.move" || resolved.type === "ui.scroll") && (resolved.direction === "up" || resolved.direction === "down")) {
    return { kind: "pane-scroll", direction: resolved.direction === "up" ? -1 : 1, step: "line" };
  }
  return null;
}

export function mapResolvedActionToEffects(
  resolved: ResolvedInputAction,
  state: WorkbenchState,
  event: InputEvent,
  options: AdaptInputOptions,
): AdaptedRuntimeEffect[] {
  const deep = currentDeepView(state);
  const inDecisions = deep === null && state.activeWorkspace === "decisions";
  const scroll = paneScrollEffect(resolved, state);
  if (scroll) return [scroll];

  switch (resolved.type) {
    case "terminal.focus":
      return [{ kind: "terminal-focus", focused: resolved.focused }];
    case "overlay.open-palette": {
      const top = topOverlay(state);
      if (top?.kind === "palette") {
        return [{ kind: "store", action: { type: "pop-overlay" } }];
      }
      return [{ kind: "store", action: { type: "push-overlay", overlay: { kind: "palette", query: "", selectedIndex: 0 } } }];
    }
    case "overlay.toggle-help": {
      const top = topOverlay(state);
      if (top?.kind === "help") {
        return [{ kind: "store", action: { type: "pop-overlay" } }];
      }
      const context = deep ? deep.kind : state.activeWorkspace;
      return [{ kind: "store", action: { type: "push-overlay", overlay: { kind: "help", context } } }];
    }
    case "overlay.close":
      return [{ kind: "store", action: { type: "pop-overlay" } }];
    case "workspace.switch":
      return [{ kind: "store", action: { type: "navigate-workspace", workspace: resolved.workspace } }];
    case "ui.toggle-rail":
      return [{ kind: "store", action: { type: "toggle-rail" } }];
    case "ui.toggle-expand":
      if (deep?.kind === "team") return [{ kind: "store", action: { type: "team-toggle-detail" } }];
      if (deep?.kind === "mission") return [{ kind: "store", action: { type: "mission-toggle-detail" } }];
      if (deep?.kind === "session" && deep.tab === "chat") return [{ kind: "store", action: { type: "sessions-toggle-tools" } }];
      return [];
    case "ui.scroll": {
      const offset: -1 | 1 = resolved.direction === "up" ? -1 : 1;
      if (deep?.kind === "team") return [{ kind: "store", action: { type: "team-entry-move", offset } }];
      if (deep?.kind === "mission") return [{ kind: "store", action: { type: "mission-move-subtask", offset } }];
      if (deep?.kind === "goal") return [{ kind: "goal-move", offset }];
      if (inDecisions) {
        return [decisionKeyEffect({ key: offset === -1 ? "ArrowUp" : "ArrowDown" }, options)];
      }
      if (state.activeWorkspace === "board" && deep === null) {
        return [{ kind: "store", action: { type: "board-move", offset } }];
      }
      if (state.activeWorkspace === "sessions" && deep === null) {
        return [{ kind: "sessions-move", offset }];
      }
      if (state.activeWorkspace === "swarm" && deep === null) {
        return [{ kind: "swarm-move", offset }];
      }
      return [];
    }
    case "ui.mouse":
      return [{ kind: "mouse", event: resolved.event }];
    case "terminal.handoff-pty": {
      if (inDecisions && event.type === "key" && event.name === "t") {
        const active = activeQueueDecision(state.decisions);
        if (active?.kind === "session") {
          return [decisionKeyEffect(keyEventToDecisionKeyInput(event), options)];
        }
      }
      return [{ kind: "handoff-pty" }];
    }
    case "terminal.open-pager":
      return [{ kind: "open-pager" }];
    case "app.quit-arm":
      return [{ kind: "quit-arm", at: resolved.at }];
    case "app.quit":
      return [{ kind: "quit", reason: resolved.reason }];
    case "nav.move": {
      const verticalOffset: -1 | 1 | null =
        resolved.direction === "up" ? -1 : resolved.direction === "down" ? 1 : null;
      const horizontalOffset: -1 | 1 | null =
        resolved.direction === "left" ? -1 : resolved.direction === "right" ? 1 : null;

      if (deep?.kind === "team") {
        if (horizontalOffset !== null) {
          if (state.teamView.tab === "live") {
            return [{ kind: "team-member-step", offset: horizontalOffset }];
          }
          return [
            {
              kind: "store",
              action: { type: "team-set-tab", tab: cycleItem(TEAM_SUB_TABS, state.teamView.tab, horizontalOffset) },
            },
          ];
        }
        if (verticalOffset !== null) {
          return [{ kind: "store", action: { type: "team-entry-move", offset: verticalOffset } }];
        }
        return [];
      }
      if (deep?.kind === "mission") {
        if (verticalOffset !== null) {
          return [{ kind: "store", action: { type: "mission-move-subtask", offset: verticalOffset } }];
        }
        return [];
      }
      if (deep?.kind === "session") {
        if (horizontalOffset !== null) {
          return [
            {
              kind: "store",
              action: { type: "sessions-set-tab", tab: cycleItem(SESSION_SUB_TABS, state.sessions.activeTab, horizontalOffset) },
            },
          ];
        }
        return [];
      }
      if (deep?.kind === "goal") return verticalOffset === null ? [] : [{ kind: "goal-move", offset: verticalOffset }];
      if (inDecisions && verticalOffset !== null) {
        return [decisionKeyEffect({ key: verticalOffset === -1 ? "ArrowUp" : "ArrowDown" }, options)];
      }
      if (state.activeWorkspace === "board" && verticalOffset !== null) {
        return [{ kind: "store", action: { type: "board-move", offset: verticalOffset } }];
      }
      if (state.activeWorkspace === "sessions" && verticalOffset !== null) {
        return [{ kind: "sessions-move", offset: verticalOffset }];
      }
      if (state.activeWorkspace === "swarm") {
        if (verticalOffset !== null) return [{ kind: "swarm-move", offset: verticalOffset }];
        if (horizontalOffset !== null) return [{ kind: "store", action: { type: "swarm-cycle-subview" } }];
      }
      if (state.activeWorkspace === "system" && horizontalOffset !== null) {
        return [
          {
            kind: "store",
            action: { type: "system-set-tab", tab: cycleItem(SYSTEM_SUB_TABS, state.system.tab, horizontalOffset) },
          },
        ];
      }
      return [];
    }
    case "nav.page": {
      const offset: -1 | 1 = resolved.direction === "up" ? -1 : 1;
      if (deep?.kind === "team") return [{ kind: "store", action: { type: "team-entry-move", offset } }];
      if (deep?.kind === "mission") return [{ kind: "store", action: { type: "mission-move-subtask", offset } }];
      if (state.activeWorkspace === "board" && deep === null) return [{ kind: "store", action: { type: "board-move", offset } }];
      return [];
    }
    case "nav.jump": {
      if (deep?.kind === "team") {
        return [{ kind: "store", action: { type: "team-entry-move", offset: resolved.edge === "start" ? "top" : "bottom" } }];
      }
      return [];
    }
    case "nav.open": {
      if (inDecisions) {
        return [decisionKeyEffect({ key: "Enter" }, options)];
      }
      return [{ kind: "open-selected" }];
    }
    case "nav.toggle": {
      if (deep === null && state.activeWorkspace === "board") {
        return [{ kind: "store", action: { type: "board-toggle-ended" } }];
      }
      if (deep?.kind === "team") {
        return [{ kind: "store", action: { type: "team-toggle-finished" } }];
      }
      return [];
    }
    case "nav.back":
      return [{ kind: "store", action: { type: "pop-view" } }];
    case "focus.composer":
      return [{ kind: "focus-composer", mode: resolved.mode, ...(resolved.initialText !== undefined ? { initialText: resolved.initialText } : {}) }];
    case "focus.navigation":
      return [{ kind: "store", action: { type: "set-focus-area", focus: "navigation" } }];
    case "action.answer-inline":
      return [{ kind: "answer-inline" }];
    case "action.select-recommendation":
      if (inDecisions) {
        return [decisionKeyEffect({ key: "r" }, options)];
      }
      return [];
    case "action.custom-answer":
      return [{ kind: "custom-answer" }];
    case "action.withdraw-entry":
      return [{ kind: "withdraw-entry" }];
    case "decision.select-option":
      return [decisionKeyEffect({ key: String(resolved.index + 1) }, options)];
    case "decision.confirm-destructive":
      return isDecisionSurfaceActive(state) ? [decisionKeyEffect({ key: "A", shiftKey: true }, options)] : [];
    case "view.cycle-filter":
      if (deep?.kind === "team") return [{ kind: "store", action: { type: "team-cycle-kind-filter" } }];
      if (deep === null && state.activeWorkspace === "system" && state.system.tab === "permissions") {
        const nextFilter =
          state.system.permissionsFilter === "all"
            ? "rejected"
            : state.system.permissionsFilter === "rejected"
              ? "raised"
              : "all";
        return [{ kind: "store", action: { type: "system-set-permissions-filter", filter: nextFilter } }];
      }
      return [];
    case "view.toggle-follow":
      if (deep?.kind === "team") return [{ kind: "store", action: { type: "team-toggle-follow" } }];
      if (deep?.kind === "mission") return [{ kind: "store", action: { type: "mission-toggle-follow" } }];
      return [];
    case "view.open-source":
      return [{ kind: "open-source" }];
    case "view.cycle-subview":
      if (deep === null && state.activeWorkspace === "swarm") {
        return [{ kind: "store", action: { type: "swarm-cycle-subview" } }];
      }
      if (deep?.kind === "team") {
        return [{ kind: "store", action: { type: "team-set-tab", tab: cycleItem(TEAM_SUB_TABS, state.teamView.tab, 1) } }];
      }
      if (deep?.kind === "session") {
        return [{ kind: "store", action: { type: "sessions-set-tab", tab: cycleItem(SESSION_SUB_TABS, state.sessions.activeTab, 1) } }];
      }
      if (deep === null && state.activeWorkspace === "system") {
        return [{ kind: "store", action: { type: "system-set-tab", tab: cycleItem(SYSTEM_SUB_TABS, state.system.tab, 1) } }];
      }
      return [];
    case "view.toggle-child-entries":
      if (deep?.kind === "mission") return [{ kind: "store", action: { type: "mission-toggle-entries" } }];
      return [];
    case "clipboard.copy":
      return [{ kind: "copy" }];
    case "composer.cycle-mode":
      return [{ kind: "store", action: { type: "board-cycle-composer-mode" } }];
    case "composer.paste":
      if (state.focus !== "composer") {
        return [
          { kind: "store", action: { type: "set-focus-area", focus: "composer" } },
          { kind: "composer", action: resolved },
        ];
      }
      return [{ kind: "composer", action: resolved }];
    case "composer.insert":
    case "composer.newline":
    case "composer.submit":
    case "composer.backspace":
    case "composer.delete":
    case "composer.delete-word-backward":
    case "composer.delete-to-line-start":
    case "composer.move":
    case "composer.expand-paste":
    case "composer.clear":
    case "composer.mark-unsent":
    case "composer.discard":
    case "composer.tab":
      return [{ kind: "composer", action: resolved }];
  }
}

export function adaptInputEvent(
  event: InputEvent,
  state: WorkbenchState,
  composer: ComposerState,
  options: AdaptInputOptions,
): AdaptedRuntimeEffect[] {
  if (state.decisions.destructiveConfirm !== null) {
    return adaptDestructiveConfirmEvent(event, options);
  }

  const overlay = topOverlay(state);
  if (overlay) {
    if (overlay.kind === "confirm") return adaptConfirmOverlay(overlay, event);
    if (overlay.kind === "palette") return adaptPaletteOverlay(overlay, event);
    if (overlay.kind === "help") return adaptHelpOverlay(event);
    if (overlay.kind === "decision-inline") {
      if (state.focus === "composer") {
        if (event.type === "key" && event.name === "escape" && isPlainKey(event)) {
          return [{ kind: "store", action: { type: "set-focus-area", focus: "navigation" } }];
        }
        if (event.type === "key" && isCtrlKey(event, "c")) {
          return [
            { kind: "store", action: { type: "pop-overlay" } },
            { kind: "store", action: { type: "set-focus-area", focus: "navigation" } },
          ];
        }
      } else {
        return adaptDecisionInlineOverlay(overlay, state.decisions.decisions, event, options);
      }
    }
    if (overlay.kind === "slash" || overlay.kind === "mention") {
      const handled = adaptPickerOverlay(overlay, event);
      if (handled !== null) return handled;
    }
  }

  if (event.type === "key") {
    const subTabEffects = adaptSubTabShortcut(state, event);
    if (subTabEffects !== null) {
      return subTabEffects;
    }
  }

  const context = buildKeymapContext(state, composer, {
    now: options.now,
    lastCtrlCAt: options.lastCtrlCAt,
    ctrlCQuitWindowMs: options.ctrlCQuitWindowMs,
  });
  const resolved = resolveInputAction(event, state.focus, context);
  if (!resolved) {
    return [];
  }
  return mapResolvedActionToEffects(resolved, state, event, options);
}

export function selectedBoardItem(state: WorkbenchState) {
  const items = orderedBoardItems(state.board.snapshot, {
    showEnded: state.board.showEnded,
    projectFilterId: state.board.projectFilterId,
  });
  return items[state.board.selectedIndex];
}

export function selectedTarget(state: WorkbenchState, swarm: SwarmModel | undefined): SelectedTarget | undefined {
  const deep = currentDeepView(state);
  if (deep?.kind === "team") return { kind: "team", ids: [deep.teamId] };
  if (deep?.kind === "mission") return { kind: "mission", ids: [deep.missionId] };
  if (deep?.kind === "session") return { kind: "session", ids: [deep.sessionId] };
  if (deep?.kind === "goal") return deep.cycleTeamId ? { kind: "team", ids: [deep.cycleTeamId] } : undefined;
  if (state.activeWorkspace === "swarm") return swarm && swarmRows(state, swarm).find(row => row.key === state.swarm.selectedUnitKey)?.target;
  if (state.activeWorkspace === "sessions") {
    const session = selectedSession(state);
    return session && { kind: "session", ids: [session.id] };
  }
  const item = state.activeWorkspace === "board" ? selectedBoardItem(state) : undefined;
  return item && { kind: item.kind, ids: [item.id] };
}
