import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import {
  TERMINAL_SEQUENCES,
  TerminalSessionGuard,
  type TerminalInputStream,
  type TerminalOutputStream,
  type TerminalProcessEvent,
  type TerminalProcessHooks,
} from "../packages/tui/src/terminal/guard.js";
import {
  OSC11_QUERY_SEQUENCE,
  detectColorDepth,
  parseColorFgBg,
  parseOsc11Response,
  probeTerminalAppearance,
  type ProbeInputStream,
} from "../packages/tui/src/terminal/probe.js";
import {
  osc52CopySequence,
  osc8Hyperlink,
  truncateUtf8Bytes,
} from "../packages/tui/src/terminal/clipboard.js";
import { createInputDecoder } from "../packages/tui/src/input/decoder.js";
import { getKeyHints, resolveInputAction } from "../packages/tui/src/input/keymap.js";
import type { KeyEvent } from "../packages/tui/src/input/types.js";
import {
  ComposerController,
  type DraftStoreAdapter,
  type LocalDraftRecord,
} from "../packages/tui/src/state/composer.js";

function createFakeTerminalStreams(isTTY = true) {
  const writes: string[] = [];
  const rawHistory: boolean[] = [];
  let isRaw = false;

  const stdin: TerminalInputStream = {
    isTTY,
    get isRaw() {
      return isRaw;
    },
    setRawMode(mode: boolean) {
      isRaw = mode;
      rawHistory.push(mode);
    },
  };

  const stdout: TerminalOutputStream = {
    isTTY,
    write(chunk: string) {
      writes.push(chunk);
      return true;
    },
  };

  return { stdin, stdout, writes, rawHistory, getRaw: () => isRaw };
}

function createFakeProcessHooks() {
  const emitter = new EventEmitter();
  const exitCodes: (number | undefined)[] = [];
  const hooks: TerminalProcessHooks = {
    on(event: TerminalProcessEvent, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    off(event: TerminalProcessEvent, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
    },
    exit(code?: number) {
      exitCodes.push(code);
    },
    listenerCount(event: TerminalProcessEvent) {
      return emitter.listenerCount(event);
    },
  };
  return { emitter, hooks, exitCodes };
}

function createFakeTimerHarness() {
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; ms: number }>();

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const id = nextId;
    nextId += 1;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timer: ReturnType<typeof setTimeout>) => {
    scheduled.delete(timer as unknown as number);
  };

  const runNext = () => {
    const first = scheduled.entries().next();
    if (first.done) return false;
    const [id, entry] = first.value;
    scheduled.delete(id);
    entry.fn();
    return true;
  };

  const runAll = () => {
    let count = 0;
    while (runNext()) {
      count += 1;
    }
    return count;
  };

  return {
    setTimeoutFn,
    clearTimeoutFn,
    scheduled,
    runNext,
    runAll,
    pendingCount: () => scheduled.size,
  };
}

function createMemoryDraftStore(initial?: LocalDraftRecord) {
  let current: LocalDraftRecord | undefined = initial ? { ...initial } : undefined;
  const savedHistory: { record: LocalDraftRecord; immediately: boolean }[] = [];
  let clearCount = 0;
  let closeCount = 0;
  let failSaves = false;

  const adapter: DraftStoreAdapter = {
    restore() {
      return current ? { ...current } : undefined;
    },
    save(next: LocalDraftRecord, immediately = false) {
      if (failSaves) return false;
      current = { ...next };
      savedHistory.push({ record: { ...next }, immediately });
      return true;
    },
    clear() {
      current = undefined;
      clearCount += 1;
      return true;
    },
    close() {
      closeCount += 1;
      return true;
    },
  };

  return {
    adapter,
    getCurrent: () => (current ? { ...current } : undefined),
    savedHistory,
    getClearCount: () => clearCount,
    getCloseCount: () => closeCount,
    setFailSaves: (value: boolean) => {
      failSaves = value;
    },
  };
}

function singleKey(sequence: string): KeyEvent {
  const decoder = createInputDecoder();
  const events = decoder.feed(sequence);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, "key");
  return events[0] as KeyEvent;
}

test("decoder handles Kitty CSI u keys, modifiers, shifted keys, and release filtering", () => {
  const decoder = createInputDecoder();

  const shiftEnter = decoder.feed("\x1b[13;2u");
  assert.equal(shiftEnter.length, 1);
  assert.deepEqual(shiftEnter[0], {
    type: "key",
    name: "enter",
    modifiers: { ctrl: false, alt: false, shift: true, meta: false },
    protocol: "kitty",
    raw: "\x1b[13;2u",
  });

  const altEnter = decoder.feed("\x1b[13;3u");
  assert.equal(altEnter[0]?.type, "key");
  assert.equal((altEnter[0] as KeyEvent).name, "enter");
  assert.equal((altEnter[0] as KeyEvent).modifiers.alt, true);

  const plainEnter = decoder.feed("\x1b[13u");
  assert.equal((plainEnter[0] as KeyEvent).name, "enter");
  assert.equal((plainEnter[0] as KeyEvent).modifiers.shift, false);

  const ctrlK = decoder.feed("\x1b[107;5u");
  assert.equal((ctrlK[0] as KeyEvent).name, "k");
  assert.equal((ctrlK[0] as KeyEvent).modifiers.ctrl, true);
  assert.equal((ctrlK[0] as KeyEvent).text, undefined);

  const ctrlOne = decoder.feed("\x1b[49;5u");
  assert.equal((ctrlOne[0] as KeyEvent).name, "1");
  assert.equal((ctrlOne[0] as KeyEvent).modifiers.ctrl, true);

  const shiftTab = decoder.feed("\x1b[9;2u");
  assert.equal((shiftTab[0] as KeyEvent).name, "tab");
  assert.equal((shiftTab[0] as KeyEvent).modifiers.shift, true);

  const esc = decoder.feed("\x1b[27u");
  assert.equal((esc[0] as KeyEvent).name, "escape");

  const question = decoder.feed("\x1b[47:63;2u");
  assert.equal((question[0] as KeyEvent).name, "?");
  assert.equal((question[0] as KeyEvent).text, "?");

  const releaseFiltered = decoder.feed("\x1b[13;2:3u\x1b[1;2:3A");
  assert.deepEqual(releaseFiltered, []);
});

test("decoder handles xterm modifyOtherKeys and legacy VT/CSI/SS3 navigation keys", () => {
  const decoder = createInputDecoder();

  const mokShiftEnter = decoder.feed("\x1b[27;2;13~");
  assert.equal(mokShiftEnter.length, 1);
  assert.deepEqual(mokShiftEnter[0], {
    type: "key",
    name: "enter",
    modifiers: { ctrl: false, alt: false, shift: true, meta: false },
    protocol: "modifyOtherKeys",
    raw: "\x1b[27;2;13~",
  });

  const mokAltEnter = decoder.feed("\x1b[27;3;13~");
  assert.equal((mokAltEnter[0] as KeyEvent).name, "enter");
  assert.equal((mokAltEnter[0] as KeyEvent).modifiers.alt, true);
  assert.equal((mokAltEnter[0] as KeyEvent).protocol, "modifyOtherKeys");

  const mokCtrl2 = decoder.feed("\x1b[27;5;50~");
  assert.equal((mokCtrl2[0] as KeyEvent).name, "2");
  assert.equal((mokCtrl2[0] as KeyEvent).modifiers.ctrl, true);

  const navStream = "\x1b[A\x1bOB\x1b[C\x1bOD\x1b[5~\x1b[6~\x1b[H\x1b[F\x1bOH\x1bOF\x1b[3~\x1b[Z";
  const navEvents = decoder.feed(navStream);
  const names = navEvents.map(ev => (ev.type === "key" ? ev.name : ev.type));
  assert.deepEqual(names, [
    "up",
    "down",
    "right",
    "left",
    "pageup",
    "pagedown",
    "home",
    "end",
    "home",
    "end",
    "delete",
    "tab",
  ]);
  assert.equal((navEvents[11] as KeyEvent).modifiers.shift, true);
});

test("decoder is chunk-safe across 1-byte splits, UTF-8 buffers, bare Escape flush, and late OSC", () => {
  const decoder = createInputDecoder();

  const combined = "\x1b[13;2u\x1b[<64;12;8M\x1b[I\x1b[O\x1b[200~hello\r\nworld\x1b[201~\x1b]11;rgb:ffff/ffff/ffff\x07\x1bOA";
  const collected = [];
  for (let i = 0; i < combined.length; i += 1) {
    collected.push(...decoder.feed(combined[i]!));
  }
  assert.equal(collected.length, 6);
  assert.equal(collected[0]!.type, "key");
  assert.equal((collected[0] as KeyEvent).name, "enter");
  assert.equal((collected[0] as KeyEvent).modifiers.shift, true);
  assert.equal(collected[1]!.type, "mouse");
  assert.deepEqual(collected[2], { type: "focus", focused: true, raw: "\x1b[I" });
  assert.deepEqual(collected[3], { type: "focus", focused: false, raw: "\x1b[O" });
  assert.equal(collected[4]!.type, "paste");
  if (collected[4]!.type === "paste") {
    assert.equal(collected[4]!.text, "hello\nworld");
  }
  assert.equal((collected[5] as KeyEvent).name, "up");

  const hangulBytes = Buffer.from("한", "utf8");
  assert.deepEqual(decoder.feed(hangulBytes.subarray(0, 2)), []);
  const hangulEvent = decoder.feed(hangulBytes.subarray(2));
  assert.equal(hangulEvent.length, 1);
  assert.equal((hangulEvent[0] as KeyEvent).text, "한");

  assert.deepEqual(decoder.feed("\x1b"), []);
  assert.equal(decoder.hasPendingEscape(), true);
  const flushed = decoder.flushEscape();
  assert.equal(flushed.length, 1);
  assert.equal((flushed[0] as KeyEvent).name, "escape");
  assert.equal(decoder.hasPendingEscape(), false);

  assert.deepEqual(decoder.feed("\x1b"), []);
  const altB = decoder.feed("b");
  assert.equal(altB.length, 1);
  assert.equal((altB[0] as KeyEvent).name, "b");
  assert.equal((altB[0] as KeyEvent).modifiers.alt, true);
});

test("decoder parses SGR mouse press, drag, release, wheel, and modifiers into 0-based cells", () => {
  const decoder = createInputDecoder();

  const events = decoder.feed(
    "\x1b[<0;10;5M\x1b[<32;11;5M\x1b[<0;11;5m\x1b[<64;3;4M\x1b[<65;3;4M\x1b[<20;1;1M",
  );
  assert.equal(events.length, 6);

  const noMods = { ctrl: false, alt: false, shift: false, meta: false };
  assert.deepEqual(events[0], { type: "mouse", action: "press", button: "left", x: 9, y: 4, modifiers: noMods, raw: "\x1b[<0;10;5M" });
  assert.deepEqual(events[1], { type: "mouse", action: "drag", button: "left", x: 10, y: 4, modifiers: noMods, raw: "\x1b[<32;11;5M" });
  assert.deepEqual(events[2], { type: "mouse", action: "release", button: "left", x: 10, y: 4, modifiers: noMods, raw: "\x1b[<0;11;5m" });
  assert.deepEqual(events[3], { type: "mouse", action: "wheel", button: "wheel-up", x: 2, y: 3, modifiers: noMods, raw: "\x1b[<64;3;4M" });
  assert.deepEqual(events[4], { type: "mouse", action: "wheel", button: "wheel-down", x: 2, y: 3, modifiers: noMods, raw: "\x1b[<65;3;4M" });
  assert.equal(events[5]!.type, "mouse");
  if (events[5]!.type === "mouse") {
    assert.equal(events[5]!.modifiers.shift, true);
    assert.equal(events[5]!.modifiers.ctrl, true);
    assert.equal(events[5]!.x, 0);
    assert.equal(events[5]!.y, 0);
  }
});

test("keymap enforces Two-Focus Model, global chords, and double-Ctrl+C quit safety", () => {
  for (const mode of ["navigation", "composer"] as const) {
    assert.deepEqual(resolveInputAction(singleKey("\x0b"), mode), { type: "overlay.open-palette" });
    assert.deepEqual(resolveInputAction(singleKey("\x10"), mode), { type: "overlay.open-palette" });
    assert.deepEqual(resolveInputAction(singleKey("\x1b[49;5u"), mode), { type: "workspace.switch", workspace: "board" });
    assert.deepEqual(resolveInputAction(singleKey("\x1b[53;5u"), mode), { type: "workspace.switch", workspace: "system" });
    assert.deepEqual(resolveInputAction(singleKey("\x02"), mode), { type: "ui.toggle-rail" });
    assert.deepEqual(resolveInputAction(singleKey("\x0f"), mode), { type: "ui.toggle-expand" });
    assert.deepEqual(resolveInputAction(singleKey("\x07"), mode), { type: "terminal.handoff-pty" });
    assert.deepEqual(resolveInputAction(singleKey("\x19"), mode), { type: "terminal.open-pager" });
  }

  assert.deepEqual(resolveInputAction(singleKey("j"), "navigation"), { type: "nav.move", direction: "down" });
  assert.deepEqual(resolveInputAction(singleKey("k"), "navigation"), { type: "nav.move", direction: "up" });
  assert.deepEqual(resolveInputAction(singleKey("h"), "navigation"), { type: "nav.move", direction: "left" });
  assert.deepEqual(resolveInputAction(singleKey("l"), "navigation"), { type: "nav.move", direction: "right" });
  assert.deepEqual(resolveInputAction(singleKey("2"), "navigation"), { type: "workspace.switch", workspace: "decisions" });
  assert.deepEqual(
    resolveInputAction(singleKey("2"), "navigation", { activeWorkspace: "decisions", inDecisionView: true }),
    { type: "decision.select-option", index: 1 },
  );
  assert.deepEqual(
    resolveInputAction(singleKey("1"), "navigation", { activeWorkspace: "decisions", inDeepView: true, inDecisionView: false }),
    { type: "workspace.switch", workspace: "board" },
  );
  assert.deepEqual(
    resolveInputAction(singleKey("5"), "navigation", { activeWorkspace: "decisions", inDeepView: true, inDecisionView: false }),
    { type: "workspace.switch", workspace: "system" },
  );
  assert.equal(
    resolveInputAction(singleKey("6"), "navigation", { activeWorkspace: "decisions", inDeepView: true, inDecisionView: false }),
    null,
  );
  assert.deepEqual(resolveInputAction(singleKey("a"), "navigation"), { type: "action.answer-inline" });
  assert.deepEqual(resolveInputAction(singleKey("A"), "navigation"), { type: "decision.confirm-destructive" });
  assert.deepEqual(resolveInputAction(singleKey("i"), "navigation"), { type: "focus.composer", mode: "insert" });
  assert.deepEqual(resolveInputAction(singleKey("/"), "navigation"), { type: "focus.composer", mode: "slash", initialText: "/" });
  assert.deepEqual(resolveInputAction(singleKey("s"), "navigation"), { type: "focus.composer", mode: "steer" });
  assert.deepEqual(resolveInputAction(singleKey("p"), "navigation"), { type: "view.cycle-filter" });
  assert.deepEqual(resolveInputAction(singleKey("f"), "navigation"), { type: "view.toggle-follow" });
  assert.deepEqual(resolveInputAction(singleKey("o"), "navigation"), { type: "view.open-source" });
  assert.deepEqual(resolveInputAction(singleKey("v"), "navigation"), { type: "view.cycle-subview" });
  assert.deepEqual(resolveInputAction(singleKey("y"), "navigation"), { type: "clipboard.copy" });
  assert.deepEqual(resolveInputAction(singleKey("?"), "navigation"), { type: "overlay.toggle-help" });
  assert.deepEqual(resolveInputAction(singleKey("q"), "navigation"), { type: "app.quit", reason: "key-q" });

  assert.deepEqual(resolveInputAction(singleKey("j"), "composer"), { type: "composer.insert", text: "j" });
  assert.deepEqual(resolveInputAction(singleKey("q"), "composer"), { type: "composer.insert", text: "q" });
  assert.deepEqual(resolveInputAction(singleKey("\x1b[13;2u"), "composer"), { type: "composer.newline" });
  assert.deepEqual(resolveInputAction(singleKey("\x1b[13;3u"), "composer"), { type: "composer.newline" });
  assert.deepEqual(resolveInputAction(singleKey("\n"), "composer"), { type: "composer.newline" });
  assert.deepEqual(resolveInputAction(singleKey("\r"), "composer"), { type: "composer.submit" });
  assert.deepEqual(resolveInputAction(singleKey("\x1b[27u"), "composer"), { type: "focus.navigation" });
  assert.deepEqual(
    resolveInputAction(singleKey("\x05"), "composer", { composerHasCollapsedPaste: false }),
    { type: "composer.move", target: "line-end" },
  );
  assert.deepEqual(
    resolveInputAction(singleKey("\x05"), "composer", { composerHasCollapsedPaste: true }),
    { type: "composer.expand-paste" },
  );
  assert.deepEqual(resolveInputAction(singleKey("\x12"), "composer"), { type: "composer.mark-unsent" });
  assert.deepEqual(resolveInputAction(singleKey("\x18"), "composer"), { type: "composer.discard" });

  const ctrlC = singleKey("\x03");
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { hasOverlay: true }), { type: "overlay.close" });
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { composerHasText: true }), { type: "composer.clear" });
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { composerHasText: false, now: 1000 }), { type: "app.quit-arm", at: 1000 });
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { composerHasText: false, lastCtrlCAt: 1000, now: 2200 }), { type: "app.quit", reason: "double-ctrl-c" });
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { composerHasText: false, lastCtrlCAt: 1000, now: 3000 }), { type: "app.quit-arm", at: 3000 });
  assert.deepEqual(resolveInputAction(ctrlC, "composer", { composerHasText: true, composerUncertain: true, now: 5000 }), { type: "app.quit-arm", at: 5000 });

  assert.deepEqual(getKeyHints("composer", { composerUncertain: true }).map(h => h.key), ["Ctrl+R", "Ctrl+X", "Esc"]);
});

test("composer handles grapheme editing, multi-line vertical cursor, and readline shortcuts", () => {
  const composer = new ComposerController();
  composer.insertText("hi 👋🏽 한글");
  assert.equal(composer.getState().cursor.column, 7);

  composer.moveLeft();
  composer.moveLeft();
  composer.moveLeft();
  composer.backspace();
  assert.equal(composer.getSerializedText(), "hi  한글");

  composer.clear();
  composer.insertText("a👨‍👩‍👧‍👦b");
  assert.equal(composer.getState().cursor.column, 3);
  composer.moveLeft();
  composer.backspace();
  assert.equal(composer.getSerializedText(), "ab");

  composer.clear();
  composer.insertText("alpha beta gamma");
  composer.insertNewline();
  composer.insertText("mid");
  composer.insertNewline();
  composer.insertText("delta epsilon zeta");

  composer.moveLineStart();
  assert.equal(composer.getState().cursor.line, 2);
  assert.equal(composer.getState().cursor.column, 0);

  composer.moveLineEnd();
  assert.equal(composer.getState().cursor.column, 18);

  composer.moveUp();
  assert.equal(composer.getState().cursor.line, 1);
  assert.equal(composer.getState().cursor.column, 3);

  composer.moveUp();
  assert.equal(composer.getState().cursor.line, 0);
  assert.equal(composer.getState().cursor.column, 16);

  composer.moveWordLeft();
  assert.equal(composer.getState().cursor.column, 11);
  composer.moveWordLeft();
  assert.equal(composer.getState().cursor.column, 6);
  composer.moveWordRight();
  assert.equal(composer.getState().cursor.column, 10);

  composer.moveDown();
  composer.moveLineEnd();
  composer.insertText(" word1 word2");
  composer.deleteWordBackward();
  assert.equal(composer.getState().displayLines[1], "mid word1 ");

  composer.deleteToLineStart();
  assert.equal(composer.getState().displayLines[1], "");

  composer.moveLineStart();
  composer.insertText("abc");
  composer.moveLineStart();
  composer.deleteForward();
  assert.equal(composer.getState().displayLines[1], "bc");
});

test("composer collapses large pastes into pills, expands on Ctrl+E, and serializes verbatim", () => {
  const composer = new ComposerController({ generateRequestId: () => "11111111-1111-4111-8111-111111111111" });

  const sixLines = ["1", "2", "3", "4", "5", "6"].join("\n");
  assert.equal(composer.paste(sixLines), null);
  assert.equal(composer.getState().hasCollapsedPaste, false);
  assert.equal(composer.getDisplayText(), sixLines);

  composer.clear();
  const sixHundredChars = "a".repeat(600);
  assert.equal(composer.paste(sixHundredChars), null);
  assert.equal(composer.getState().hasCollapsedPaste, false);

  composer.clear();
  composer.insertText("Review:\n");
  const sevenLines = ["L1", "L2", "L3", "L4", "L5", "L6", "L7"].join("\n");
  const pill1 = composer.paste(sevenLines);
  assert.ok(pill1 && typeof pill1 === "object");
  assert.equal(pill1.id, 1);
  assert.equal(pill1.lineCount, 7);
  assert.equal(pill1.label, "[Pasted #1 · 7 lines]");

  composer.insertText(" ");
  const longLine = "z".repeat(601);
  const pill2 = composer.paste(longLine);
  assert.ok(pill2 && typeof pill2 === "object");
  assert.equal(pill2.id, 2);
  assert.equal(pill2.lineCount, 1);
  assert.equal(pill2.label, "[Pasted #2 · 1 line]");

  assert.equal(
    composer.getDisplayText(),
    "Review:\n[Pasted #1 · 7 lines] [Pasted #2 · 1 line]",
  );
  assert.equal(composer.getSerializedText(), `Review:\n${sevenLines} ${longLine}`);

  const submitted = composer.submit();
  assert.equal(submitted.ok, true);
  if (submitted.ok) {
    assert.equal(submitted.text, `Review:\n${sevenLines} ${longLine}`);
    assert.equal(submitted.requestId, "11111111-1111-4111-8111-111111111111");
  }

  composer.markUnsentAfterReview();
  assert.equal(composer.expandPaste(1), true);
  assert.equal(composer.getDisplayText(), `Review:\n${sevenLines} [Pasted #2 · 1 line]`);
  assert.equal(composer.getState().hasCollapsedPaste, true);

  assert.equal(composer.expandPaste(), true);
  assert.equal(composer.getDisplayText(), `Review:\n${sevenLines} ${longLine}`);
  assert.equal(composer.getState().hasCollapsedPaste, false);
});

test("composer extracts / slash-command and @ mention triggers accurately", () => {
  const composer = new ComposerController();

  composer.insertText("/dec");
  assert.deepEqual(composer.getTrigger(), {
    kind: "slash",
    query: "dec",
    startOffset: 0,
    endOffset: 4,
  });
  assert.equal(composer.applyTriggerCompletion("/decisions "), true);
  assert.equal(composer.getSerializedText(), "/decisions ");
  assert.equal(composer.getTrigger(), null);

  composer.insertText("@file:src/in");
  assert.deepEqual(composer.getTrigger(), {
    kind: "mention",
    query: "file:src/in",
    startOffset: 11,
    endOffset: 23,
  });
  assert.equal(composer.applyTriggerCompletion("@file:src/index.ts "), true);
  assert.equal(composer.getSerializedText(), "/decisions @file:src/index.ts ");

  composer.clear();
  composer.insertText("hello /board");
  assert.equal(composer.getTrigger(), null);

  composer.clear();
  composer.insertText("line1\n/board");
  assert.equal(composer.getTrigger(), null);

  composer.clear();
  composer.insertText("contact dev@example.com");
  assert.equal(composer.getTrigger(), null);

  composer.clear();
  composer.insertText("line1\n@team:core");
  assert.deepEqual(composer.getTrigger(), {
    kind: "mention",
    query: "team:core",
    startOffset: 6,
    endOffset: 16,
  });
});

test("composer debounces draft saves at 200ms and enforces read-only uncertain lock until Ctrl+R or Ctrl+X", () => {
  const timers = createFakeTimerHarness();
  const memoryStore = createMemoryDraftStore();
  let seq = 0;
  const composer = new ComposerController({
    store: memoryStore.adapter,
    debounceMs: 200,
    generateRequestId: () => `22222222-2222-4222-8222-22222222220${++seq}`,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  composer.insertText("hello");
  composer.insertText(" world");
  assert.equal(memoryStore.savedHistory.length, 0);
  assert.equal(timers.pendingCount(), 1);
  assert.equal([...timers.scheduled.values()][0]!.ms, 200);

  timers.runAll();
  assert.equal(memoryStore.savedHistory.length, 1);
  assert.deepEqual(memoryStore.getCurrent(), { text: "hello world", state: "draft" });

  const submitted = composer.submit();
  assert.equal(submitted.ok, true);
  assert.equal(composer.getState().lock, "uncertain");
  assert.deepEqual(memoryStore.getCurrent(), {
    text: "hello world",
    state: "uncertain",
    requestId: "22222222-2222-4222-8222-222222222201",
  });

  assert.equal(composer.insertText(" more"), false);
  assert.equal(composer.paste("pasted"), false);
  assert.equal(composer.backspace(), false);
  assert.equal(composer.deleteForward(), false);
  assert.equal(composer.deleteWordBackward(), false);
  assert.equal(composer.deleteToLineStart(), false);
  assert.equal(composer.clear(), false);
  assert.deepEqual(composer.submit(), {
    ok: false,
    reason: "uncertain-locked",
    requestId: "22222222-2222-4222-8222-222222222201",
  });
  assert.equal(composer.getSerializedText(), "hello world");

  const reloaded = new ComposerController({ store: memoryStore.adapter });
  assert.equal(reloaded.getState().lock, "uncertain");
  assert.equal(reloaded.getState().uncertainRequestId, "22222222-2222-4222-8222-222222222201");
  assert.equal(reloaded.insertText("blocked"), false);

  assert.equal(reloaded.markUnsentAfterReview(), true);
  assert.equal(reloaded.getState().lock, "editable");
  assert.equal(reloaded.insertText("!"), true);
  assert.equal(reloaded.getSerializedText(), "hello world!");

  const retrySubmit = reloaded.submit();
  assert.equal(retrySubmit.ok, true);
  assert.equal(reloaded.getState().lock, "uncertain");

  assert.equal(reloaded.discard(), true);
  assert.equal(reloaded.getState().lock, "editable");
  assert.equal(reloaded.getSerializedText(), "");
  assert.equal(memoryStore.getCurrent(), undefined);

  reloaded.insertText("final message");
  const finalSubmit = reloaded.submit();
  assert.equal(finalSubmit.ok, true);
  if (finalSubmit.ok) {
    assert.equal(reloaded.confirmDelivered(finalSubmit.requestId), true);
  }
  assert.equal(reloaded.getSerializedText(), "");
  assert.equal(reloaded.getState().lock, "editable");
});

test("TerminalSessionGuard manages enter, idempotent leave, suspendForChild, errors, and signals", async () => {
  const nonTty = createFakeTerminalStreams(false);
  const nonTtyGuard = new TerminalSessionGuard({
    stdin: nonTty.stdin,
    stdout: nonTty.stdout,
    installSignalHandlers: false,
  });
  assert.equal(nonTtyGuard.enter(), false);
  assert.deepEqual(nonTty.writes, []);

  const streams = createFakeTerminalStreams(true);
  const proc = createFakeProcessHooks();
  const events: string[] = [];

  const guard = new TerminalSessionGuard({
    stdin: streams.stdin,
    stdout: streams.stdout,
    processHooks: proc.hooks,
    onBeforeSuspend: () => events.push("before-suspend"),
    onAfterResume: () => events.push("after-resume"),
  });

  assert.equal(guard.enter(), true);
  assert.equal(guard.enter(), false);
  assert.equal(guard.active, true);
  assert.equal(streams.getRaw(), true);
  assert.equal(streams.writes.length, 1);

  const enterSeq = streams.writes[0]!;
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.enterAltScreen));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.hideCursor));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.kittyKeyboardPush));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.modifyOtherKeysEnable));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.bracketedPasteEnable));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.sgrMouseEnable));
  assert.ok(enterSeq.includes(TERMINAL_SEQUENCES.focusReportingEnable));

  guard.setMouseEnabled(false);
  assert.equal(guard.modes.mouse, false);
  assert.equal(streams.writes[streams.writes.length - 1], TERMINAL_SEQUENCES.sgrMouseDisable);
  guard.setMouseEnabled(true);
  assert.equal(guard.modes.mouse, true);

  const childResult = await guard.suspendForChild(async () => {
    assert.equal(guard.suspended, true);
    assert.equal(guard.active, false);
    assert.equal(streams.getRaw(), false);
    const suspendSeq = streams.writes[streams.writes.length - 1]!;
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.focusReportingDisable));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.sgrMouseDisable));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.bracketedPasteDisable));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.modifyOtherKeysDisable));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.kittyKeyboardPop));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.showCursor));
    assert.ok(suspendSeq.includes(TERMINAL_SEQUENCES.leaveAltScreen));

    proc.emitter.emit("SIGINT");
    assert.deepEqual(proc.exitCodes, []);
    return "child-ok";
  });

  assert.equal(childResult, "child-ok");
  assert.equal(guard.suspended, false);
  assert.equal(guard.active, true);
  assert.equal(streams.getRaw(), true);
  assert.deepEqual(events, ["before-suspend", "after-resume"]);

  await assert.rejects(
    guard.suspendForChild(async () => {
      assert.equal(streams.getRaw(), false);
      throw new Error("pager failed");
    }),
    /pager failed/,
  );
  assert.equal(guard.active, true);
  assert.equal(streams.getRaw(), true);

  proc.emitter.emit("SIGTERM");
  assert.equal(guard.active, false);
  assert.equal(streams.getRaw(), false);
  assert.deepEqual(proc.exitCodes, [143]);
  assert.equal(proc.emitter.listenerCount("SIGTERM"), 0);

  const writeCountAfterTerm = streams.writes.length;
  assert.equal(guard.leave(), false);
  assert.equal(streams.writes.length, writeCountAfterTerm);

  assert.equal(guard.enter(), true);
  proc.emitter.emit("uncaughtException", new Error("boom"));
  assert.equal(guard.active, false);
  assert.equal(streams.getRaw(), false);
  assert.deepEqual(proc.exitCodes, [143, 1]);

  assert.equal(guard.enter(), true);
  assert.equal(guard.leave("Detached cleanly."), true);
  assert.equal(streams.writes[streams.writes.length - 1], "Detached cleanly.\n");
});

test("probe detects color depth, computes OSC 11 luminance, times out cleanly, and skips non-TTY", async () => {
  assert.equal(detectColorDepth({ NO_COLOR: "1", COLORTERM: "truecolor", TERM: "xterm-256color" }), "none");
  assert.equal(detectColorDepth({ COLORTERM: "truecolor", TERM: "xterm-256color" }), "truecolor");
  assert.equal(detectColorDepth({ COLORTERM: "24bit" }), "truecolor");
  assert.equal(detectColorDepth({ TERM: "xterm-256color" }), "256");
  assert.equal(detectColorDepth({ TERM: "xterm" }), "16");
  assert.equal(detectColorDepth({ TERM: "dumb" }), "none");
  assert.equal(detectColorDepth({ COLORTERM: "truecolor" }, { isTTY: false }), "none");

  assert.equal(parseColorFgBg("0;15"), "light");
  assert.equal(parseColorFgBg("15;0"), "dark");

  const warmPaper = parseOsc11Response("\x1b]11;rgb:fafa/fafa/f6f6\x07");
  assert.ok(warmPaper);
  assert.equal(warmPaper.appearance, "light");
  assert.ok(warmPaper.luminance > 0.9);
  assert.equal(warmPaper.r, 250);

  const forestDark = parseOsc11Response("\x1b]11;rgb:1b1b/2323/2020\x1b\\");
  assert.ok(forestDark);
  assert.equal(forestDark.appearance, "dark");
  assert.ok(forestDark.luminance < 0.05);

  const shortHex = parseOsc11Response("\x1b]11;rgb:fa/fa/f6\x07");
  assert.ok(shortHex);
  assert.equal(shortHex.appearance, "light");

  const hashHex = parseOsc11Response("\x1b]11;#1b2320\x07");
  assert.ok(hashHex);
  assert.equal(hashHex.appearance, "dark");

  const nonTtyWrites: string[] = [];
  const emitterNonTty = new EventEmitter();
  const nonTtyStdin: ProbeInputStream = {
    isTTY: false,
    on(event, listener) {
      emitterNonTty.on(event, listener);
    },
    off(event, listener) {
      emitterNonTty.off(event, listener);
    },
  };
  const skipped = await probeTerminalAppearance({
    stdin: nonTtyStdin,
    stdout: { isTTY: false, write: chunk => { nonTtyWrites.push(chunk); return true; } },
    env: { TERM: "xterm-256color" },
  });
  assert.equal(skipped.source, "skipped");
  assert.equal(skipped.appearance, "dark");
  assert.deepEqual(nonTtyWrites, []);

  const ttyEmitter = new EventEmitter();
  const ttyWrites: string[] = [];
  const rawCalls: boolean[] = [];
  const ttyStdin: ProbeInputStream = {
    isTTY: true,
    isRaw: false,
    setRawMode(mode) {
      rawCalls.push(mode);
    },
    on(event, listener) {
      ttyEmitter.on(event, listener);
    },
    off(event, listener) {
      ttyEmitter.off(event, listener);
    },
  };

  const probePromise = probeTerminalAppearance({
    stdin: ttyStdin,
    stdout: { isTTY: true, write: chunk => { ttyWrites.push(chunk); return true; } },
    env: { COLORTERM: "truecolor", TERM: "xterm-256color" },
    timeoutMs: 60,
  });
  assert.deepEqual(ttyWrites, [OSC11_QUERY_SEQUENCE]);
  ttyEmitter.emit("data", Buffer.from("\x1b]11;rgb:fafa/fa"));
  ttyEmitter.emit("data", Buffer.from("fa/f6f6\x07"));
  const probed = await probePromise;
  assert.equal(probed.source, "osc11");
  assert.equal(probed.appearance, "light");
  assert.equal(probed.colorDepth, "truecolor");
  assert.deepEqual(rawCalls, [true, false]);
  assert.equal(ttyEmitter.listenerCount("data"), 0);

  const timeoutTimers = createFakeTimerHarness();
  const timeoutPromise = probeTerminalAppearance({
    stdin: ttyStdin,
    stdout: { isTTY: true, write: () => true },
    env: { TERM: "xterm-256color" },
    timeoutMs: 60,
    setTimeoutFn: timeoutTimers.setTimeoutFn,
    clearTimeoutFn: timeoutTimers.clearTimeoutFn,
  });
  assert.equal(timeoutTimers.pendingCount(), 1);
  assert.equal([...timeoutTimers.scheduled.values()][0]!.ms, 60);
  timeoutTimers.runAll();
  const timedOut = await timeoutPromise;
  assert.equal(timedOut.source, "timeout");
  assert.equal(timedOut.appearance, "dark");
  assert.equal(ttyEmitter.listenerCount("data"), 0);
});

test("clipboard builds bounded OSC 52 sequences and sanitizes OSC 8 hyperlinks", () => {
  const simple = osc52CopySequence("hello");
  assert.equal(simple, `\x1b]52;c;${Buffer.from("hello").toString("base64")}\x07`);

  const truncated = truncateUtf8Bytes("한글abc", 5);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text, "한");
  assert.equal(truncated.bytes.byteLength, 3);

  const bounded = osc52CopySequence("한글abc", { maxBytes: 5 });
  assert.equal(bounded, `\x1b]52;c;${Buffer.from("한").toString("base64")}\x07`);

  const tmuxSeq = osc52CopySequence("hi", { tmuxPassthrough: true });
  assert.ok(tmuxSeq.startsWith("\x1bPtmux;\x1b\x1b]52;c;"));
  assert.ok(tmuxSeq.endsWith("\x1b\\"));

  const cleanLink = osc8Hyperlink("https://linear.app/team/INF-42", "INF-42", { id: "issue-42" });
  assert.equal(cleanLink, "\x1b]8;id=issue-42;https://linear.app/team/INF-42\x1b\\INF-42\x1b]8;;\x1b\\");

  const injected = osc8Hyperlink(
    "https://example.com/path\x1b]52;c;YWJj\x07\n",
    "Click\x1b[31mHere\x9c",
    { id: "bad;id=\x1b" },
  );
  assert.equal(
    injected,
    "\x1b]8;id=badid;https://example.com/path]52;c;YWJj\x1b\\Click[31mHere\x1b]8;;\x1b\\",
  );
  assert.equal(injected.includes("\x07"), false);
  assert.equal(injected.includes("\x9c"), false);
  assert.equal(injected.includes("\n"), false);

  const rejectedScheme = osc8Hyperlink("javascript:alert(1)", "Safe\x1bLabel");
  assert.equal(rejectedScheme, "SafeLabel");

  const oversized = osc8Hyperlink(`https://example.com/${"a".repeat(3000)}`, "TooLong");
  assert.equal(oversized, "TooLong");
});

test("decoder, keymap, and composer integrate end-to-end with real encrypted localDraftStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "infinite-tui-draft-"));
  const configFile = join(dir, "config.json");
  const reports: string[] = [];
  const identity = {
    origin: "https://host.example.test",
    token: "test-device-token-secret-value",
    sessionId: "sess-1",
    projectId: "proj-1",
  };

  try {
    const store1 = localDraftStore(configFile, identity, msg => reports.push(msg));
    const decoder = createInputDecoder();
    const composer = new ComposerController({
      store: store1,
      generateRequestId: () => "33333333-3333-4333-8333-333333333333",
    });

    const pastedBlock = ["l1", "l2", "l3", "l4", "l5", "l6", "l7"].join("\r\n");
    const wire = `line one\x1b[13;2u\x1b[200~${pastedBlock}\x1b[201~\r`;
    let submitResult: unknown;
    for (const event of decoder.feed(wire)) {
      const state = composer.getState();
      const action = resolveInputAction(event, "composer", {
        composerHasText: !state.isEmpty,
        composerUncertain: state.lock === "uncertain",
        composerHasCollapsedPaste: state.hasCollapsedPaste,
      });
      assert.ok(action);
      const outcome = composer.applyAction(action);
      if (action.type === "composer.submit") {
        submitResult = outcome;
      }
    }

    assert.deepEqual(submitResult, {
      ok: true,
      text: "line one\nl1\nl2\nl3\nl4\nl5\nl6\nl7",
      requestId: "33333333-3333-4333-8333-333333333333",
    });
    assert.equal(composer.getState().lock, "uncertain");
    composer.dispose();

    const store2 = localDraftStore(configFile, identity, msg => reports.push(msg));
    const recovered = new ComposerController({ store: store2 });
    assert.equal(recovered.getState().lock, "uncertain");
    assert.equal(recovered.getState().uncertainRequestId, "33333333-3333-4333-8333-333333333333");
    assert.equal(recovered.getSerializedText(), "line one\nl1\nl2\nl3\nl4\nl5\nl6\nl7");
    assert.equal(recovered.insertText("blocked"), false);

    const unlockAction = resolveInputAction(singleKey("\x12"), "composer", {
      composerUncertain: true,
      composerHasText: true,
    });
    assert.deepEqual(unlockAction, { type: "composer.mark-unsent" });
    assert.equal(recovered.applyAction(unlockAction!), true);
    assert.equal(recovered.getState().lock, "editable");

    const discardAction = resolveInputAction(singleKey("\x18"), "composer", {
      composerHasText: true,
    });
    assert.deepEqual(discardAction, { type: "composer.discard" });
    assert.equal(recovered.applyAction(discardAction!), true);
    assert.equal(recovered.getSerializedText(), "");
    recovered.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
