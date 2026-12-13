import { detectActiveMention, filterTasks, matchMentionTargets, matchSlashCommands, parseSlashInput } from "./tui-commands.js";
import { createInitialSwarmBoardState, jumpNextApproval, reduceSwarmBoardInput, toggleSwarmBoardState } from "./tui-swarm.js";
import { expandComposerPrompt, foldComposerPaste, popLastComposerChip, recordTuiPasteError } from "./tui-wave-p2.js";
import type {
  TuiComposerState, TuiEffect, TuiHostSnapshot, TuiInputToken, TuiKeyName, TuiLaunchMode,
  TuiOverlayItem, TuiOverlayView, TuiProvider, TuiStashedDraft, TuiState, TuiTaskFilter, TuiTaskFocus, TuiTaskItem,
} from "./tui-types.js";

export const TUI_LAUNCH_MODES: readonly TuiLaunchMode[] = ["mission", "ask", "team", "goal", "session"];
const taskFilters: readonly TuiTaskFilter[] = ["all", "needs-input", "working", "review", "sessions", "ended"];

function emptyComposer(history: string[] = []): TuiComposerState {
  return { text: "", cursor: 0, history, historyIndex: null, savedDraft: "", pinnedContext: null, stashedDraft: null, chips: [] };
}

export function createInitialTuiState(
  snapshot: TuiHostSnapshot,
  options: { selectedProjectKey?: string; launchMode?: TuiLaunchMode; sessionProvider?: TuiProvider } = {},
): TuiState {
  const projects = snapshot.projects;
  return {
    snapshot,
    selectedProjectKey: options.selectedProjectKey ?? projects.find(project => project.boundToCwd)?.key
      ?? projects.find(project => project.primary)?.key ?? projects[0]?.key ?? "",
    launchMode: options.launchMode ?? "mission",
    sessionProvider: options.sessionProvider ?? "claude",
    focus: null,
    openPrompt: null,
    pendingMutation: null,
    pendingRewind: null,
    busyLabel: null,
    statusNotice: "",
    composer: emptyComposer(),
    overlay: { kind: "none" },
    swarmBoard: createInitialSwarmBoardState(),
    transcript: [],
    scrollLinesFromBottom: 0,
  };
}

function pickerFor({ overlay, composer, snapshot }: TuiState) {
  switch (overlay.kind) {
    case "slash": return { ...overlay, items: matchSlashCommands(composer.text) };
    case "mention": return { ...overlay, items: matchMentionTargets(snapshot, overlay.query) };
    case "tasks": return { ...overlay, items: filterTasks(snapshot.tasks, overlay.filter) };
    case "inbox": return { ...overlay, items: snapshot.decisionQueue };
    case "projects": return { ...overlay, items: snapshot.projects };
    case "modes": return { ...overlay, items: TUI_LAUNCH_MODES };
    default: return null;
  }
}

type Picker = NonNullable<ReturnType<typeof pickerFor>>;
type InputResult = { state: TuiState; effects: TuiEffect[] };

function selectedIndex(picker: Picker): number {
  return Math.max(0, Math.min(picker.selectedIndex, picker.items.length - 1));
}

function taskRow(task: TuiTaskItem): Omit<TuiOverlayItem, "selected"> {
  return {
    id: task.identity,
    label: task.title,
    badge: task.status,
    detail: [task.kind, task.id, task.projectLabel, task.detail].filter(Boolean).join(" · "),
  };
}

export function buildOverlayView(state: TuiState): TuiOverlayView | null {
  if (state.overlay.kind === "confirm-cancel") {
    const { target } = state.overlay;
    return {
      title: `Cancel ${target.kind}?`,
      hint: "Y or Enter cancels this task. N or Esc keeps it.",
      items: [{ id: target.id, label: target.title, detail: target.projectLabel, selected: true }],
      emptyText: "",
    };
  }
  const picker = pickerFor(state);
  if (!picker) return null;
  const index = selectedIndex(picker);
  function view(
    title: string, hint: string, emptyText: string, rows: Omit<TuiOverlayItem, "selected">[],
  ): TuiOverlayView {
    return { title, hint, emptyText, items: rows.map((row, i) => ({ ...row, selected: i === index })) };
  }
  switch (picker.kind) {
    case "slash":
      return view("Slash commands", "Tab completes. Enter selects.", "No matching commands.",
        picker.items.map(spec => ({ id: spec.name, label: spec.usage, detail: spec.summary })));
    case "mention":
      return view("Mention a task", "Tab inserts the ID. Enter focuses a standalone mention.",
        "No matching tasks.", picker.items.map(taskRow));
    case "tasks":
      return {
        ...view("Tasks", "Left and Right change the filter. Enter focuses. Press w to watch or attach.",
          "No tasks in this view.", picker.items.map(taskRow)),
        tabs: taskFilters.map(label => ({ label, active: label === picker.filter })),
      };
    case "inbox":
      return view("Inbox", "Enter focuses the decision.", "No pending decisions.",
        picker.items.map(item => ({
          id: item.key, label: item.kind === "session" ? item.prompt.title : item.decision.question,
          detail: item.origin.title, badge: item.kind,
        })));
    case "projects":
      return view("Projects", "Enter selects the project or checkout.", "No projects available.",
        picker.items.map(project => ({
          id: project.key, label: project.repoName, detail: [project.groupName, project.checkoutName].filter(Boolean).join(" · "),
          badge: project.key === state.selectedProjectKey ? "current" : undefined,
        })));
    case "modes":
      return view("Launch mode", "Enter selects the launch mode.", "",
        picker.items.map(mode => ({ id: mode, label: mode, badge: mode === state.launchMode ? "current" : undefined })));
  }
}

function result(state: TuiState, effect?: TuiEffect): InputResult {
  return { state, effects: effect ? [effect] : [] };
}

function closeOverlay(state: TuiState): TuiState {
  return { ...state, overlay: { kind: "none" } };
}

function clearDraft(state: TuiState): TuiState {
  return { ...closeOverlay(state), composer: emptyComposer(state.composer.history) };
}

function changeComposer(state: TuiState, rawComposer: TuiComposerState): TuiState {
  const hasContent = rawComposer.text.trim().length > 0 || (rawComposer.chips?.length ?? 0) > 0;
  const pinnedContext = !hasContent
    ? null
    : (rawComposer.pinnedContext ?? state.composer.pinnedContext ?? { focus: state.focus, openPrompt: state.openPrompt });
  const composer: TuiComposerState = { ...rawComposer, pinnedContext };
  const current = state.overlay;
  if (current.kind !== "slash" && current.kind !== "mention" && current.kind !== "none") {
    return { ...state, composer };
  }
  const input = composer.text.trimStart();
  if (input.startsWith("/") && !/\s/.test(input)) {
    return { ...state, composer, overlay: { kind: "slash", selectedIndex: 0 } };
  }
  const mention = detectActiveMention(composer.text, composer.cursor);
  if (mention) return { ...state, composer, overlay: { kind: "mention", ...mention, selectedIndex: 0 } };
  return { ...state, composer, overlay: { kind: "none" } };
}

function replaceRange(state: TuiState, start: number, end: number, insert: string): TuiState {
  const composer = state.composer;
  if (start === end && !insert) return state;
  const text = composer.text.slice(0, start) + insert + composer.text.slice(end);
  return changeComposer(state, { ...composer, text, cursor: start + insert.length, historyIndex: null, savedDraft: "" });
}

function moveCursor(state: TuiState, cursor: number): TuiState {
  if (cursor === state.composer.cursor) return state;
  return changeComposer(state, { ...state.composer, cursor });
}

function nextChar(text: string, cursor: number): number {
  const code = text.codePointAt(cursor);
  if (code === undefined) return cursor;
  return cursor + (code > 0xffff ? 2 : 1);
}

function previousChar(text: string, cursor: number): number {
  if (cursor >= 2 && text.codePointAt(cursor - 2)! > 0xffff) return cursor - 2;
  return Math.max(0, cursor - 1);
}

function previousWord(text: string, cursor: number): number {
  while (cursor > 0 && /\s/.test(text[cursor - 1])) cursor--;
  while (cursor > 0 && !/\s/.test(text[cursor - 1])) cursor--;
  return cursor;
}

function nextWord(text: string, cursor: number): number {
  while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
  while (cursor < text.length && !/\s/.test(text[cursor])) cursor++;
  return cursor;
}

function lineStart(text: string, cursor: number): number {
  return cursor > 0 ? text.lastIndexOf("\n", cursor - 1) + 1 : 0;
}

function lineEnd(text: string, cursor: number): number {
  const end = text.indexOf("\n", cursor);
  return end === -1 ? text.length : end;
}

function moveInHistory(state: TuiState, direction: -1 | 1): TuiState {
  const { history, historyIndex, text, savedDraft, chips } = state.composer;
  const index = (historyIndex ?? history.length) + direction;
  if (index < 0 || index > history.length) return state;
  if (index === history.length) {
    return changeComposer(state, { ...emptyComposer(history), text: savedDraft, cursor: savedDraft.length, chips: chips ?? [] });
  }
  const entry = history[index];
  return changeComposer(state, {
    text: entry, cursor: entry.length, history, historyIndex: index, savedDraft: historyIndex === null ? text : savedDraft, chips: chips ?? [],
  });
}

function verticalMove(state: TuiState, direction: -1 | 1): TuiState {
  const { text, cursor } = state.composer;
  const start = lineStart(text, cursor);
  const end = lineEnd(text, cursor);
  if ((direction < 0 && start === 0) || (direction > 0 && end === text.length)) {
    return moveInHistory(state, direction);
  }
  const targetStart = direction < 0 ? lineStart(text, start - 1) : end + 1;
  const targetEnd = direction < 0 ? start - 1 : lineEnd(text, targetStart);
  let target = targetStart;
  for (let pos = start; pos < cursor && target < targetEnd; pos = nextChar(text, pos)) {
    target = nextChar(text, target);
  }
  return moveCursor(state, target);
}

function submit(state: TuiState, raw: string, effect: TuiEffect): InputResult {
  const previous = state.composer.history;
  const history = previous.at(-1) === raw ? previous : [...previous.slice(-99), raw];
  return result({ ...closeOverlay(state), composer: emptyComposer(history), scrollLinesFromBottom: 0 }, effect);
}

const PROSE_SLASH_COMMANDS = new Set([
  "session", "mission", "team", "goal", "ask", "steer", "queue", "answer", "signal", "side", "btw",
]);
const CHIP_ERROR_MESSAGE = "Attached paste/quote chips apply only to prompt commands. Clear chips or send a prompt first.";

function slashAcceptsChips(name: string, arg: string): boolean {
  if (!PROSE_SLASH_COMMANDS.has(name)) return false;
  const sub = arg.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (name === "side" || name === "btw") return Boolean(sub && sub !== "show" && sub !== "promote");
  if (name === "queue") return Boolean(sub && sub !== "list" && sub !== "rm" && sub !== "promote");
  return true;
}

function submitDraft(state: TuiState): InputResult {
  const { text, cursor, pinnedContext, chips = [] } = state.composer;
  const trimmed = text.trim();
  if (!trimmed && chips.length === 0) return result(state);
  const pin = pinnedContext ?? { focus: state.focus, openPrompt: state.openPrompt };
  const parsed = parseSlashInput(trimmed);
  if (parsed) {
    const name = parsed.spec?.name ?? parsed.rawName;
    if (chips.length > 0 && !slashAcceptsChips(name, parsed.arg)) {
      return result(recordTuiPasteError(state, CHIP_ERROR_MESSAGE));
    }
    return submit(state, trimmed, {
      kind: "run-command",
      name,
      arg: parsed.arg,
      ...(chips.length > 0 ? { chips } : {}),
      ...(name === "answer" ? { pinnedPrompt: pin.openPrompt, pinnedFocus: pin.focus } : {}),
    });
  }
  if (state.overlay.kind === "none" && text[cursor - 1] === "\\") {
    return result(replaceRange(state, cursor - 1, cursor, "\n"));
  }
  if (trimmed === "?" && chips.length === 0) return submit(state, trimmed, { kind: "run-command", name: "help", arg: "" });
  const rawText = expandComposerPrompt(trimmed, chips);
  return submit(state, rawText, {
    kind: "submit",
    rawText,
    pinnedPrompt: pin.openPrompt,
    pinnedFocus: pin.focus,
  });
}

function newTask(state: TuiState, mode: TuiLaunchMode): TuiState {
  return { ...closeOverlay(state), launchMode: mode, focus: null, openPrompt: null, statusNotice: "New task mode." };
}

function focusOf({ kind, id, title, projectLabel }: TuiTaskItem): TuiTaskFocus {
  return { kind, id, title, projectLabel };
}

function cycle<T>(values: readonly T[], current: T, delta: number): T {
  return values[(values.indexOf(current) + delta + values.length) % values.length];
}

function chooseItem(state: TuiState, picker: Picker, key: "enter" | "tab" | "watch"): InputResult {
  const index = selectedIndex(picker);
  switch (picker.kind) {
    case "slash": {
      const spec = picker.items[index];
      if (!spec) return key === "enter" ? submitDraft(state) : result(state);
      const command = "/" + spec.name;
      if (key === "tab" || spec.takesArg === "required") {
        return result(replaceRange(state, 0, state.composer.text.length, command + (spec.takesArg === "none" ? "" : " ")));
      }
      const chips = state.composer.chips ?? [];
      if (chips.length > 0 && !slashAcceptsChips(spec.name, "")) {
        return result(recordTuiPasteError(state, CHIP_ERROR_MESSAGE));
      }
      return submit(state, command, {
        kind: "run-command",
        name: spec.name,
        arg: "",
        ...(chips.length > 0 ? { chips } : {}),
      });
    }
    case "mention": {
      const task = picker.items[index];
      if (!task) return key === "enter" ? submitDraft(state) : result(state);
      const { text } = state.composer;
      if (key === "enter" && !text.slice(0, picker.tokenStart).trim() && !text.slice(picker.tokenEnd).trim()) {
        return result(clearDraft(state), { kind: "focus-task", task: focusOf(task) });
      }
      return result(replaceRange(state, picker.tokenStart, picker.tokenEnd, task.id + " "));
    }
    case "tasks": {
      const task = picker.items[index];
      if (!task) return result(state);
      const target = focusOf(task);
      if (key !== "watch") return result(closeOverlay(state), { kind: "focus-task", task: target });
      if (task.kind === "session") return result(closeOverlay(state), { kind: "open-attach", sessionId: task.id });
      return result(closeOverlay(state), { kind: "open-watch", target, mode: "watch" });
    }
    case "inbox": {
      const decision = picker.items[index];
      return decision ? result(closeOverlay(state), { kind: "focus-decision", decision }) : result(state);
    }
    case "projects": {
      const choice = picker.items[index];
      return choice ? result(closeOverlay(state), { kind: "select-project", project: choice }) : result(state);
    }
    case "modes": return result(newTask(state, picker.items[index]));
  }
}

function editComposer(state: TuiState, key: TuiKeyName): TuiState {
  const { text, cursor } = state.composer;
  switch (key) {
    case "newline": return replaceRange(state, cursor, cursor, "\n");
    case "left": return moveCursor(state, previousChar(text, cursor));
    case "right": return moveCursor(state, nextChar(text, cursor));
    case "word-left": return moveCursor(state, previousWord(text, cursor));
    case "word-right": return moveCursor(state, nextWord(text, cursor));
    case "home": return moveCursor(state, lineStart(text, cursor));
    case "end": return moveCursor(state, lineEnd(text, cursor));
    case "up": return verticalMove(state, -1);
    case "down": return verticalMove(state, 1);
    case "backspace": return replaceRange(state, previousChar(text, cursor), cursor, "");
    case "delete": return replaceRange(state, cursor, nextChar(text, cursor), "");
    case "ctrl-u": return replaceRange(state, lineStart(text, cursor), cursor, "");
    case "ctrl-k": return replaceRange(state, cursor, lineEnd(text, cursor), "");
    case "ctrl-w": return replaceRange(state, previousWord(text, cursor), cursor, "");
    default: return state;
  }
}

function globalShortcut(state: TuiState, key: TuiKeyName): InputResult | null {
  const { overlay, composer } = state;
  const hasDraft = Boolean(composer.text || composer.chips?.length);
  switch (key) {
    case "ctrl-c":
      if (!hasDraft && overlay.kind === "none") return result(state, { kind: "quit" });
      return result({ ...clearDraft(state), statusNotice: "Cleared draft. Press Ctrl+C again or Ctrl+D to exit." });
    case "ctrl-d": return composer.text ? result(editComposer(state, "delete")) : result(state, { kind: "quit" });
    case "ctrl-n": return result(newTask(state, state.launchMode));
    case "ctrl-t":
      if (overlay.kind === "tasks") return result(closeOverlay(state));
      return result({ ...state, overlay: { kind: "tasks", filter: "all", selectedIndex: 0 } });
    case "ctrl-i":
      if (overlay.kind === "inbox") return result(closeOverlay(state));
      return result({ ...state, overlay: { kind: "inbox", selectedIndex: 0 } });
    case "ctrl-p": {
      if (overlay.kind === "projects") return result(closeOverlay(state));
      const index = state.snapshot.projects.findIndex(project => project.key === state.selectedProjectKey);
      return result({ ...state, overlay: { kind: "projects", selectedIndex: Math.max(0, index) } });
    }
    case "ctrl-r": return result(state, { kind: "refresh" });
    case "ctrl-l": return result({ ...state, scrollLinesFromBottom: 0 });
    case "alt-s": return toggleSwarmBoardState(state);
    case "alt-j": {
      const jumped = jumpNextApproval(state);
      return { state: jumped.state, effects: jumped.effect ? [jumped.effect] : [] };
    }
    default: return null;
  }
}

function handlePicker(state: TuiState, token: TuiInputToken): InputResult | null {
  const overlay = state.overlay;
  if (overlay.kind === "none" || overlay.kind === "confirm-cancel") return null;
  const key = token.type === "key" ? token.key : null;
  const isPalette = overlay.kind === "slash" || overlay.kind === "mention";
  if (overlay.kind === "tasks" && (key === "left" || key === "right" || key === "tab" || key === "shift-tab")) {
    const delta = key === "left" || key === "shift-tab" ? -1 : 1;
    return result({ ...state, overlay: { ...overlay, filter: cycle(taskFilters, overlay.filter, delta), selectedIndex: 0 } });
  }
  const watch = overlay.kind === "tasks" && token.type === "text" && !token.pasted && token.text === "w";
  if (key === "up" || key === "down" || key === "enter" || (key === "tab" && isPalette) || watch) {
    const picker = pickerFor(state)!;
    if (key === "up" || key === "down") {
      const size = picker.items.length;
      const index = size ? (selectedIndex(picker) + (key === "up" ? -1 : 1) + size) % size : 0;
      return result({ ...state, overlay: { ...overlay, selectedIndex: index } });
    }
    if (watch) return chooseItem(state, picker, "watch");
    return chooseItem(state, picker, key === "tab" ? "tab" : "enter");
  }
  return isPalette ? null : result(state);
}

const LOCK_ALLOWED_COMMANDS = new Set(["retry", "discard", "status", "help", "clear", "quit"]);

function restoreStashedComposer(baseState: TuiState, stashed: TuiStashedDraft | null | undefined): TuiState {
  const closed = closeOverlay(baseState);
  if (!stashed || (!stashed.text && !(stashed.chips?.length))) {
    return { ...closed, composer: emptyComposer(closed.composer.history) };
  }
  return {
    ...closed,
    composer: {
      text: stashed.text,
      cursor: stashed.cursor,
      history: closed.composer.history,
      historyIndex: null,
      savedDraft: "",
      pinnedContext: stashed.pinnedContext,
      stashedDraft: null,
      chips: stashed.chips ?? [],
    },
  };
}

function reduceLockedInput(state: TuiState, token: TuiInputToken): InputResult {
  if (token.type === "paste-error") {
    return result(recordTuiPasteError(state, token.message));
  }
  const { overlay, composer, pendingMutation } = state;
  const key = token.type === "key" ? token.key : null;
  if (key === "ctrl-c" || key === "ctrl-d") return result(state, { kind: "quit" });
  if (pendingMutation?.phase === "submitting") {
    return result({ ...state, statusNotice: "Request is in flight; waiting for host confirmation." });
  }
  const stashed = composer.stashedDraft ?? null;
  const isSlashDraft = stashed !== null || composer.text.trimStart().startsWith("/");
  if (key === "ctrl-r") return result(state, { kind: "refresh" });
  if (key === "escape") {
    if (overlay.kind !== "none") return result(closeOverlay(state));
    if (isSlashDraft) return result(restoreStashedComposer(state, stashed));
    return result(state, { kind: "discard-pending" });
  }
  if (token.type === "text") {
    if (isSlashDraft) {
      const nextText = composer.text.slice(0, composer.cursor) + token.text + composer.text.slice(composer.cursor);
      if (!nextText.trimStart().startsWith("/")) {
        return result({
          ...state,
          statusNotice: "An unconfirmed request locks the composer. Press Enter to retry, Esc to discard, or run /status or /discard.",
        });
      }
      return result(replaceRange(state, composer.cursor, composer.cursor, token.text));
    }
    if (token.text.trimStart().startsWith("/")) {
      const nextStash: TuiStashedDraft = {
        text: composer.text,
        cursor: composer.cursor,
        pinnedContext: composer.pinnedContext ?? null,
        chips: composer.chips ?? [],
      };
      return result(
        changeComposer(state, {
          ...composer,
          text: token.text,
          cursor: token.text.length,
          historyIndex: null,
          savedDraft: "",
          pinnedContext: null,
          stashedDraft: nextStash,
          chips: [],
        }),
      );
    }
    return result({
      ...state,
      statusNotice: "An unconfirmed request locks the composer. Press Enter to retry, Esc to discard, or run /status or /discard.",
    });
  }
  if (isSlashDraft) {
    const guardCommand = (candidate: InputResult): InputResult => {
      if (candidate.effects.length === 0) {
        return stashed !== candidate.state.composer.stashedDraft
          ? { ...candidate, state: { ...candidate.state, composer: { ...candidate.state.composer, stashedDraft: stashed } } }
          : candidate;
      }
      const effect = candidate.effects[0]!;
      if (effect.kind === "run-command" && LOCK_ALLOWED_COMMANDS.has(effect.name)) {
        return { state: restoreStashedComposer(candidate.state, stashed), effects: candidate.effects };
      }
      return result({
        ...closeOverlay(state),
        statusNotice: "An unconfirmed request is locked. Allowed commands: /retry, /discard, /status, /help, /clear, /quit.",
      });
    };
    const picked = handlePicker(state, token);
    if (picked) return guardCommand(picked);
    if (token.key === "enter") return guardCommand(submitDraft(state));
    const edited = editComposer(state, token.key);
    if (!edited.composer.text && stashed !== null) {
      return result(restoreStashedComposer(edited, stashed));
    }
    return result({ ...edited, composer: { ...edited.composer, stashedDraft: stashed } });
  }
  if (key === "enter") {
    if (!composer.text) return result(state, { kind: "retry-pending" });
    return result({
      ...state,
      statusNotice: "Buffered draft is paused while an unconfirmed request is locked. Run /retry or /discard.",
    });
  }
  return result({
    ...state,
    statusNotice: "An unconfirmed request locks the composer. Press Enter to retry, Esc to discard, or run /status or /discard.",
  });
}

export function reduceTuiInput(state: TuiState, token: TuiInputToken): InputResult {
  if (token.type === "paste-error") {
    return result(recordTuiPasteError(state, token.message));
  }
  const { overlay, composer } = state;
  const key = token.type === "key" ? token.key : null;
  if (state.pendingMutation !== null) {
    if (key === "page-up" || key === "page-down") {
      const delta = key === "page-up" ? 10 : -10;
      return result({ ...state, scrollLinesFromBottom: Math.max(0, state.scrollLinesFromBottom + delta) });
    }
    return reduceLockedInput(state, token);
  }
  const boardResult = reduceSwarmBoardInput(state, token);
  if (boardResult) return boardResult;
  if (key === "page-up" || key === "page-down") {
    const delta = key === "page-up" ? 10 : -10;
    return result({ ...state, scrollLinesFromBottom: Math.max(0, state.scrollLinesFromBottom + delta) });
  }
  if (key) {
    const shortcut = globalShortcut(state, key);
    if (shortcut) return shortcut;
  }
  if (overlay.kind === "confirm-cancel") {
    const answer = token.type === "text" && !token.pasted ? token.text.toLowerCase() : "";
    if (answer === "y" || key === "enter") return result(closeOverlay(state), { kind: "confirm-cancel-task", target: overlay.target });
    if (answer === "n" || key === "escape") return result({ ...closeOverlay(state), statusNotice: "Cancel aborted." });
    return result(state);
  }
  if (key === "escape") {
    if (overlay.kind !== "none") return result(closeOverlay(state));
    if (composer.text || composer.chips?.length) {
      const cleared = clearDraft(state);
      return result(!composer.text && composer.chips?.length ? { ...cleared, statusNotice: "Cleared attachment chips." } : cleared);
    }
    if (state.focus) return result({ ...state, focus: null, openPrompt: null, statusNotice: "Switched to new-task composer." });
    return result(state);
  }
  const picked = handlePicker(state, token);
  if (picked) return picked;
  if (token.type === "text") {
    if (token.pasted) {
      const folded = foldComposerPaste(composer, token.text);
      if (folded.rejected) {
        return result(recordTuiPasteError(state, folded.statusNotice ?? "Paste rejected: attachment size limit exceeded."));
      }
      if (folded.folded) {
        return result({
          ...changeComposer(state, folded.composer),
          ...(folded.statusNotice ? { statusNotice: folded.statusNotice } : {}),
        });
      }
    }
    return result(replaceRange(state, composer.cursor, composer.cursor, token.text));
  }
  if (token.key === "enter") return submitDraft(state);
  if (key === "backspace" && !composer.text && (composer.chips?.length ?? 0) > 0 && overlay.kind === "none") {
    const popped = popLastComposerChip(composer);
    return result({
      ...changeComposer(state, popped.composer),
      ...(popped.removed ? { statusNotice: `Removed attachment chip [${popped.removed.label}].` } : {}),
    });
  }
  if ((key === "tab" || key === "shift-tab") && !composer.text && !(composer.chips?.length) && overlay.kind === "none") {
    return result(newTask(state, cycle(TUI_LAUNCH_MODES, state.launchMode, key === "tab" ? 1 : -1)));
  }
  return result(editComposer(state, token.key));
}
