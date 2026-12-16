import type { FocusMode, InputEvent, KeyEvent, MouseEvent } from "./types.js";

export type KeymapWorkspaceId = "board" | "decisions" | "swarm" | "sessions" | "system";

export interface KeymapContext {
  hasOverlay?: boolean;
  composerHasText?: boolean;
  composerUncertain?: boolean;
  composerHasCollapsedPaste?: boolean;
  lastCtrlCAt?: number | null;
  now?: number;
  ctrlCQuitWindowMs?: number;
  activeWorkspace?: KeymapWorkspaceId;
  inDeepView?: boolean;
  inDecisionView?: boolean;
  isDestructiveDecision?: boolean;
  hasNativeTerminalTarget?: boolean;
  hasPagerContent?: boolean;
}

export type ComposerMoveTarget =
  | "left"
  | "right"
  | "up"
  | "down"
  | "line-start"
  | "line-end"
  | "word-left"
  | "word-right";

export type ResolvedInputAction =
  | { type: "overlay.open-palette" }
  | { type: "overlay.toggle-help" }
  | { type: "overlay.close" }
  | { type: "workspace.switch"; workspace: KeymapWorkspaceId }
  | { type: "ui.toggle-rail" }
  | { type: "ui.toggle-expand" }
  | { type: "ui.scroll"; direction: "up" | "down" | "left" | "right"; x: number; y: number }
  | { type: "ui.mouse"; event: MouseEvent }
  | { type: "terminal.focus"; focused: boolean }
  | { type: "terminal.handoff-pty" }
  | { type: "terminal.open-pager" }
  | { type: "app.quit-arm"; at: number }
  | { type: "app.quit"; reason: "double-ctrl-c" | "key-q" }
  | { type: "nav.move"; direction: "up" | "down" | "left" | "right" }
  | { type: "nav.page"; direction: "up" | "down" }
  | { type: "nav.jump"; edge: "start" | "end" }
  | { type: "nav.open" }
  | { type: "nav.toggle" }
  | { type: "nav.back" }
  | { type: "focus.composer"; mode: "insert" | "slash" | "steer"; initialText?: string }
  | { type: "focus.navigation" }
  | { type: "action.answer-inline" }
  | { type: "action.select-recommendation" }
  | { type: "action.custom-answer" }
  | { type: "action.withdraw-entry" }
  | { type: "decision.select-option"; index: number }
  | { type: "decision.confirm-destructive" }
  | { type: "view.cycle-filter" }
  | { type: "view.toggle-follow" }
  | { type: "view.open-source" }
  | { type: "view.cycle-subview" }
  | { type: "view.toggle-child-entries" }
  | { type: "clipboard.copy" }
  | { type: "composer.cycle-mode" }
  | { type: "composer.insert"; text: string }
  | { type: "composer.paste"; text: string }
  | { type: "composer.newline" }
  | { type: "composer.submit" }
  | { type: "composer.backspace" }
  | { type: "composer.delete" }
  | { type: "composer.delete-word-backward" }
  | { type: "composer.delete-to-line-start" }
  | { type: "composer.move"; target: ComposerMoveTarget }
  | { type: "composer.expand-paste" }
  | { type: "composer.clear" }
  | { type: "composer.mark-unsent" }
  | { type: "composer.discard" }
  | { type: "composer.tab" };

export interface KeyHint {
  key: string;
  label: string;
}

export const DEFAULT_CTRL_C_QUIT_WINDOW_MS = 1500;

const WORKSPACE_BY_DIGIT: Record<string, KeymapWorkspaceId> = {
  "1": "board",
  "2": "decisions",
  "3": "swarm",
  "4": "sessions",
  "5": "system",
};

function isPlain(event: KeyEvent): boolean {
  return !event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.meta;
}

function isCtrlOnly(event: KeyEvent): boolean {
  return event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.shift && !event.modifiers.meta;
}

function isAltOnly(event: KeyEvent): boolean {
  return event.modifiers.alt && !event.modifiers.ctrl && !event.modifiers.meta;
}

function resolveGlobalKey(event: KeyEvent, context: KeymapContext): ResolvedInputAction | null {
  if (isCtrlOnly(event)) {
    if (event.name === "k" || event.name === "p") {
      return { type: "overlay.open-palette" };
    }
    const workspace = WORKSPACE_BY_DIGIT[event.name];
    if (workspace) {
      return { type: "workspace.switch", workspace };
    }
    if (event.name === "b") {
      return { type: "ui.toggle-rail" };
    }
    if (event.name === "o") {
      return { type: "ui.toggle-expand" };
    }
    if (event.name === "g") {
      return { type: "terminal.handoff-pty" };
    }
    if (event.name === "y") {
      return { type: "terminal.open-pager" };
    }
    if (event.name === "c") {
      if (context.hasOverlay) {
        return { type: "overlay.close" };
      }
      if (context.composerHasText && !context.composerUncertain) {
        return { type: "composer.clear" };
      }
      const now = context.now ?? Date.now();
      const windowMs = context.ctrlCQuitWindowMs ?? DEFAULT_CTRL_C_QUIT_WINDOW_MS;
      const last = context.lastCtrlCAt;
      if (typeof last === "number" && now - last >= 0 && now - last <= windowMs) {
        return { type: "app.quit", reason: "double-ctrl-c" };
      }
      return { type: "app.quit-arm", at: now };
    }
  }
  return null;
}

function resolveNavigationKey(event: KeyEvent, context: KeymapContext): ResolvedInputAction | null {
  if (event.name === "tab" && event.modifiers.shift && !event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.meta) {
    return { type: "composer.cycle-mode" };
  }
  if (!isPlain(event)) {
    return null;
  }
  if (event.name === "escape") {
    return context.hasOverlay ? { type: "overlay.close" } : { type: "nav.back" };
  }
  if (event.name === "a" && event.modifiers.shift) {
    return { type: "decision.confirm-destructive" };
  }
  if (event.name === "?") {
    return { type: "overlay.toggle-help" };
  }
  if (event.modifiers.shift) {
    return null;
  }

  if (event.name === "j" || event.name === "down") return { type: "nav.move", direction: "down" };
  if (event.name === "k" || event.name === "up") return { type: "nav.move", direction: "up" };
  if (event.name === "h" || event.name === "left") return { type: "nav.move", direction: "left" };
  if (event.name === "l" || event.name === "right") return { type: "nav.move", direction: "right" };
  if (event.name === "pageup") return { type: "nav.page", direction: "up" };
  if (event.name === "pagedown") return { type: "nav.page", direction: "down" };
  if (event.name === "home") return { type: "nav.jump", edge: "start" };
  if (event.name === "end") return { type: "nav.jump", edge: "end" };
  if (event.name === "enter") return { type: "nav.open" };
  if (event.name === "space") return { type: "nav.toggle" };

  if (event.name.length === 1 && event.name >= "1" && event.name <= "9") {
    if (context.inDecisionView || context.activeWorkspace === "decisions") {
      return { type: "decision.select-option", index: Number(event.name) - 1 };
    }
    const workspace = WORKSPACE_BY_DIGIT[event.name];
    if (workspace) {
      return { type: "workspace.switch", workspace };
    }
    return null;
  }

  switch (event.name) {
    case "a":
      return { type: "action.answer-inline" };
    case "i":
      return { type: "focus.composer", mode: "insert" };
    case "/":
      return { type: "focus.composer", mode: "slash", initialText: "/" };
    case "s":
      return { type: "focus.composer", mode: "steer" };
    case "p":
      return { type: "view.cycle-filter" };
    case "f":
      return { type: "view.toggle-follow" };
    case "o":
      return { type: "view.open-source" };
    case "v":
      return { type: "view.cycle-subview" };
    case "y":
      return { type: "clipboard.copy" };
    case "r":
      return { type: "action.select-recommendation" };
    case "t":
      return { type: "terminal.handoff-pty" };
    case "c":
      return { type: "action.custom-answer" };
    case "e":
      return { type: "view.toggle-child-entries" };
    case "w":
      return { type: "action.withdraw-entry" };
    case "q":
      return { type: "app.quit", reason: "key-q" };
    default:
      return null;
  }
}

function resolveComposerKey(event: KeyEvent, context: KeymapContext): ResolvedInputAction | null {
  if (event.name === "escape" && isPlain(event)) {
    return context.hasOverlay ? { type: "overlay.close" } : { type: "focus.navigation" };
  }
  if (event.name === "tab" && event.modifiers.shift && !event.modifiers.ctrl && !event.modifiers.alt && !event.modifiers.meta) {
    return { type: "composer.cycle-mode" };
  }
  if (event.name === "enter") {
    if (event.modifiers.shift || event.modifiers.alt) {
      return { type: "composer.newline" };
    }
    if (isPlain(event)) {
      return { type: "composer.submit" };
    }
    return null;
  }

  if (isCtrlOnly(event)) {
    switch (event.name) {
      case "j":
        return { type: "composer.newline" };
      case "a":
        return { type: "composer.move", target: "line-start" };
      case "e":
        return context.composerHasCollapsedPaste
          ? { type: "composer.expand-paste" }
          : { type: "composer.move", target: "line-end" };
      case "w":
        return { type: "composer.delete-word-backward" };
      case "u":
        return { type: "composer.delete-to-line-start" };
      case "r":
        return { type: "composer.mark-unsent" };
      case "x":
        return { type: "composer.discard" };
      default:
        return null;
    }
  }

  if (isAltOnly(event) && !event.modifiers.shift) {
    switch (event.name) {
      case "b":
      case "left":
        return { type: "composer.move", target: "word-left" };
      case "f":
      case "right":
        return { type: "composer.move", target: "word-right" };
      case "backspace":
        return { type: "composer.delete-word-backward" };
      default:
        return null;
    }
  }

  if (!isPlain(event)) {
    return null;
  }

  switch (event.name) {
    case "left":
      return { type: "composer.move", target: "left" };
    case "right":
      return { type: "composer.move", target: "right" };
    case "up":
      return { type: "composer.move", target: "up" };
    case "down":
      return { type: "composer.move", target: "down" };
    case "home":
      return { type: "composer.move", target: "line-start" };
    case "end":
      return { type: "composer.move", target: "line-end" };
    case "backspace":
      return { type: "composer.backspace" };
    case "delete":
      return { type: "composer.delete" };
    case "tab":
      return { type: "composer.tab" };
    default:
      if (event.text !== undefined && event.text.length > 0) {
        return { type: "composer.insert", text: event.text };
      }
      return null;
  }
}

export function resolveInputAction(
  event: InputEvent,
  focusMode: FocusMode,
  context: KeymapContext = {},
): ResolvedInputAction | null {
  if (event.type === "focus") {
    return { type: "terminal.focus", focused: event.focused };
  }
  if (event.type === "paste") {
    return { type: "composer.paste", text: event.text };
  }
  if (event.type === "mouse") {
    if (event.action === "wheel") {
      const direction =
        event.button === "wheel-up"
          ? "up"
          : event.button === "wheel-down"
            ? "down"
            : event.button === "wheel-left"
              ? "left"
              : "right";
      return { type: "ui.scroll", direction, x: event.x, y: event.y };
    }
    return { type: "ui.mouse", event };
  }

  const globalAction = resolveGlobalKey(event, context);
  if (globalAction) {
    return globalAction;
  }
  if (focusMode === "composer") {
    return resolveComposerKey(event, context);
  }
  return resolveNavigationKey(event, context);
}

export function getKeyHints(focusMode: FocusMode, context: KeymapContext = {}): KeyHint[] {
  if (focusMode === "composer") {
    if (context.composerUncertain) {
      return [
        { key: "Ctrl+R", label: "mark unsent" },
        { key: "Ctrl+X", label: "discard" },
        { key: "Esc", label: "navigate" },
      ];
    }
    const hints: KeyHint[] = [
      { key: "Enter", label: "send" },
      { key: "Shift+Enter", label: "newline" },
      { key: "Esc", label: "navigate" },
    ];
    if (context.composerHasCollapsedPaste) {
      hints.splice(2, 0, { key: "Ctrl+E", label: "expand paste" });
    }
    hints.push({ key: "Ctrl+K", label: "palette" });
    return hints;
  }

  return [
    { key: "/", label: "commands" },
    { key: "Ctrl+K", label: "palette" },
    { key: "?", label: "keys" },
    { key: "q", label: "quit" },
  ];
}
