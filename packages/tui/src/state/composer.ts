import { randomUUID } from "node:crypto";
import type { ResolvedInputAction } from "../input/keymap.js";

export type DraftState = "draft" | "uncertain";

export interface LocalDraftRecord {
  text: string;
  state: DraftState;
  requestId?: string;
}

export interface DraftStoreAdapter {
  restore(): LocalDraftRecord | undefined;
  save(next: LocalDraftRecord, immediately?: boolean): boolean;
  clear(): boolean;
  close?(): boolean;
}

export interface PastePill {
  id: number;
  text: string;
  lineCount: number;
  charCount: number;
  collapsed: boolean;
  label: string;
}

export type ComposerTrigger =
  | { kind: "slash"; query: string; startOffset: number; endOffset: number }
  | { kind: "mention"; query: string; startOffset: number; endOffset: number };

export interface ComposerCursor {
  offset: number;
  line: number;
  column: number;
  displayColumn: number;
}

export type ComposerLockState = "editable" | "uncertain";

export interface ComposerState {
  displayText: string;
  displayLines: string[];
  serializedText: string;
  cursor: ComposerCursor;
  pills: PastePill[];
  hasCollapsedPaste: boolean;
  lock: ComposerLockState;
  uncertainRequestId?: string;
  trigger: ComposerTrigger | null;
  isEmpty: boolean;
  dirty: boolean;
}

export type ComposerSubmitResult =
  | { ok: true; text: string; requestId: string }
  | {
      ok: false;
      reason: "empty" | "uncertain-locked" | "too-long" | "persist-failed";
      requestId?: string;
      maxLength?: number;
    };

export interface ComposerOptions {
  store?: DraftStoreAdapter;
  debounceMs?: number;
  collapseLineThreshold?: number;
  collapseCharThreshold?: number;
  maxLength?: number;
  generateRequestId?: () => string;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export const DEFAULT_DRAFT_DEBOUNCE_MS = 200;
export const DEFAULT_PASTE_COLLAPSE_LINES = 6;
export const DEFAULT_PASTE_COLLAPSE_CHARS = 600;
export const DEFAULT_MAX_DRAFT_LENGTH = 32_000;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const UNSAFE_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const MENTION_BOUNDARY_RE = /[\s(\[{]/;

interface AtomicUnit {
  segment: string;
  start: number;
  end: number;
  isPill: boolean;
}

interface LineSpan {
  start: number;
  end: number;
}

function sanitizeDraftText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(UNSAFE_CONTROL_RE, "");
}

function countLogicalLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  return trimmed.split("\n").length;
}

function formatPillLabel(id: number, lineCount: number): string {
  const unit = lineCount === 1 ? "line" : "lines";
  return `[Pasted #${id} · ${lineCount} ${unit}]`;
}

function countGraphemes(text: string): number {
  let count = 0;
  for (const _ of GRAPHEME_SEGMENTER.segment(text)) {
    count += 1;
  }
  return count;
}

function segmentAtomicUnits(text: string, pillsByMarker: ReadonlyMap<string, PastePill>): AtomicUnit[] {
  const units: AtomicUnit[] = [];
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end <= plainStart) return;
    const slice = text.slice(plainStart, end);
    for (const seg of GRAPHEME_SEGMENTER.segment(slice)) {
      const start = plainStart + seg.index;
      units.push({
        segment: seg.segment,
        start,
        end: start + seg.segment.length,
        isPill: false,
      });
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (pillsByMarker.has(ch)) {
      flushPlain(i);
      units.push({ segment: ch, start: i, end: i + 1, isPill: true });
      plainStart = i + 1;
    }
  }
  flushPlain(text.length);
  return units;
}

function isWordUnit(unit: AtomicUnit): boolean {
  if (unit.isPill) return true;
  return WORD_CHAR_RE.test(unit.segment);
}

function isHorizontalWhitespace(unit: AtomicUnit): boolean {
  return !unit.isPill && (unit.segment === " " || unit.segment === "\t");
}

function splitLineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  spans.push({ start, end: text.length });
  return spans;
}

function renderBufferDisplay(text: string, pillsByMarker: ReadonlyMap<string, PastePill>): string {
  if (pillsByMarker.size === 0) return text;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const pill = pillsByMarker.get(ch);
    out += pill ? pill.label : ch;
  }
  return out;
}

function serializeBufferText(text: string, pillsByMarker: ReadonlyMap<string, PastePill>): string {
  if (pillsByMarker.size === 0) return text;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const pill = pillsByMarker.get(ch);
    out += pill ? pill.text : ch;
  }
  return out;
}

function extractTriggerAt(
  buffer: string,
  cursorOffset: number,
  pillsByMarker: ReadonlyMap<string, PastePill>,
): ComposerTrigger | null {
  if (cursorOffset <= 0) return null;

  if (buffer[0] === "/") {
    const prefix = buffer.slice(0, cursorOffset);
    let validSlash = true;
    for (let i = 1; i < prefix.length; i += 1) {
      const ch = prefix[i]!;
      if (/\s/.test(ch) || pillsByMarker.has(ch)) {
        validSlash = false;
        break;
      }
    }
    if (validSlash) {
      return {
        kind: "slash",
        query: prefix.slice(1),
        startOffset: 0,
        endOffset: cursorOffset,
      };
    }
  }

  const lineStart = buffer.lastIndexOf("\n", cursorOffset - 1) + 1;
  for (let idx = cursorOffset - 1; idx >= lineStart; idx -= 1) {
    const ch = buffer[idx]!;
    if (/\s/.test(ch) || pillsByMarker.has(ch)) {
      return null;
    }
    if (ch === "@") {
      const validBoundary = idx === lineStart || MENTION_BOUNDARY_RE.test(buffer[idx - 1]!);
      if (!validBoundary) {
        return null;
      }
      return {
        kind: "mention",
        query: buffer.slice(idx + 1, cursorOffset),
        startOffset: idx,
        endOffset: cursorOffset,
      };
    }
  }

  return null;
}

export class ComposerController {
  private readonly store?: DraftStoreAdapter;
  private readonly debounceMs: number;
  private readonly collapseLineThreshold: number;
  private readonly collapseCharThreshold: number;
  private readonly maxLength: number;
  private readonly generateRequestId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;

  private buffer = "";
  private cursorOffset = 0;
  private preferredColumn: number | null = null;
  private readonly pillsByMarker = new Map<string, PastePill>();
  private readonly pillsById = new Map<number, PastePill>();
  private nextPillId = 1;
  private nextMarkerCode = 0xe100;
  private lock: ComposerLockState = "editable";
  private uncertainRequestId?: string;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  constructor(options: ComposerOptions = {}) {
    this.store = options.store;
    this.debounceMs = options.debounceMs ?? DEFAULT_DRAFT_DEBOUNCE_MS;
    this.collapseLineThreshold = options.collapseLineThreshold ?? DEFAULT_PASTE_COLLAPSE_LINES;
    this.collapseCharThreshold = options.collapseCharThreshold ?? DEFAULT_PASTE_COLLAPSE_CHARS;
    this.maxLength = options.maxLength ?? DEFAULT_MAX_DRAFT_LENGTH;
    this.generateRequestId = options.generateRequestId ?? randomUUID;
    this.setTimer = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimeoutFn ?? (timer => clearTimeout(timer));

    this.restoreFromStore();
  }

  restoreFromStore(): boolean {
    if (!this.store) return false;
    const restored = this.store.restore();
    if (!restored) return false;
    this.cancelScheduledSave();
    this.pillsByMarker.clear();
    this.pillsById.clear();
    this.nextPillId = 1;
    this.nextMarkerCode = 0xe100;
    this.buffer = sanitizeDraftText(restored.text);
    this.cursorOffset = this.buffer.length;
    this.preferredColumn = null;
    this.lock = restored.state === "uncertain" ? "uncertain" : "editable";
    this.uncertainRequestId = restored.state === "uncertain" ? restored.requestId : undefined;
    this.dirty = false;
    return true;
  }

  getState(): ComposerState {
    const displayText = renderBufferDisplay(this.buffer, this.pillsByMarker);
    const serializedText = serializeBufferText(this.buffer, this.pillsByMarker);
    const cursor = this.computeCursor();
    const pills = [...this.pillsById.values()].map(pill => ({ ...pill }));
    const hasCollapsedPaste = this.pillsByMarker.size > 0;
    return {
      displayText,
      displayLines: displayText.split("\n"),
      serializedText,
      cursor,
      pills,
      hasCollapsedPaste,
      lock: this.lock,
      ...(this.uncertainRequestId !== undefined ? { uncertainRequestId: this.uncertainRequestId } : {}),
      trigger: this.getTrigger(),
      isEmpty: serializedText.length === 0,
      dirty: this.dirty,
    };
  }

  getSerializedText(): string {
    return serializeBufferText(this.buffer, this.pillsByMarker);
  }

  getDisplayText(): string {
    return renderBufferDisplay(this.buffer, this.pillsByMarker);
  }

  getTrigger(): ComposerTrigger | null {
    if (this.lock === "uncertain") return null;
    return extractTriggerAt(this.buffer, this.cursorOffset, this.pillsByMarker);
  }

  insertText(raw: string): boolean {
    if (this.lock === "uncertain") return false;
    const text = sanitizeDraftText(raw);
    if (text.length === 0) return false;
    this.buffer = this.buffer.slice(0, this.cursorOffset) + text + this.buffer.slice(this.cursorOffset);
    this.cursorOffset += text.length;
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  insertNewline(): boolean {
    return this.insertText("\n");
  }

  paste(raw: string): PastePill | null | false {
    if (this.lock === "uncertain") return false;
    const normalized = sanitizeDraftText(raw);
    if (normalized.length === 0) return null;

    const lineCount = countLogicalLines(normalized);
    const charCount = normalized.length;
    if (lineCount > this.collapseLineThreshold || charCount > this.collapseCharThreshold) {
      const id = this.nextPillId;
      this.nextPillId += 1;
      const marker = this.allocateMarker();
      const pill: PastePill = {
        id,
        text: normalized,
        lineCount,
        charCount,
        collapsed: true,
        label: formatPillLabel(id, lineCount),
      };
      this.pillsByMarker.set(marker, pill);
      this.pillsById.set(id, pill);
      this.buffer = this.buffer.slice(0, this.cursorOffset) + marker + this.buffer.slice(this.cursorOffset);
      this.cursorOffset += marker.length;
      this.preferredColumn = null;
      this.scheduleDraftSave();
      return { ...pill };
    }

    this.insertText(normalized);
    return null;
  }

  expandPaste(pillId?: number): boolean {
    if (this.lock === "uncertain") return false;
    if (this.pillsByMarker.size === 0) return false;

    const target = this.findCollapsibleMarker(pillId);
    if (!target) return false;

    const { marker, pill, index } = target;
    this.pillsByMarker.delete(marker);
    pill.collapsed = false;
    this.buffer = this.buffer.slice(0, index) + pill.text + this.buffer.slice(index + marker.length);
    if (this.cursorOffset > index) {
      this.cursorOffset += pill.text.length - marker.length;
    }
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  backspace(): boolean {
    if (this.lock === "uncertain") return false;
    if (this.cursorOffset === 0) return false;
    const units = segmentAtomicUnits(this.buffer.slice(0, this.cursorOffset), this.pillsByMarker);
    const last = units[units.length - 1];
    if (!last) return false;
    this.removeRange(last.start, last.end);
    this.cursorOffset = last.start;
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  deleteForward(): boolean {
    if (this.lock === "uncertain") return false;
    if (this.cursorOffset >= this.buffer.length) return false;
    const units = segmentAtomicUnits(this.buffer.slice(this.cursorOffset), this.pillsByMarker);
    const first = units[0];
    if (!first) return false;
    this.removeRange(this.cursorOffset + first.start, this.cursorOffset + first.end);
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  deleteWordBackward(): boolean {
    if (this.lock === "uncertain") return false;
    if (this.cursorOffset === 0) return false;
    const units = segmentAtomicUnits(this.buffer.slice(0, this.cursorOffset), this.pillsByMarker);
    if (units.length === 0) return false;

    let idx = units.length - 1;
    if (units[idx]!.segment === "\n") {
      this.removeRange(units[idx]!.start, this.cursorOffset);
      this.cursorOffset = units[idx]!.start;
      this.preferredColumn = null;
      this.scheduleDraftSave();
      return true;
    }

    while (idx >= 0 && isHorizontalWhitespace(units[idx]!)) {
      idx -= 1;
    }
    if (idx >= 0 && units[idx]!.segment !== "\n") {
      while (idx >= 0 && !isHorizontalWhitespace(units[idx]!) && units[idx]!.segment !== "\n") {
        idx -= 1;
      }
    }

    const deleteFrom = idx + 1 < units.length ? units[idx + 1]!.start : 0;
    if (deleteFrom === this.cursorOffset) return false;
    this.removeRange(deleteFrom, this.cursorOffset);
    this.cursorOffset = deleteFrom;
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  deleteToLineStart(): boolean {
    if (this.lock === "uncertain") return false;
    const lineStart = this.buffer.lastIndexOf("\n", this.cursorOffset - 1) + 1;
    if (this.cursorOffset <= lineStart) return false;
    this.removeRange(lineStart, this.cursorOffset);
    this.cursorOffset = lineStart;
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  moveLeft(): boolean {
    if (this.cursorOffset === 0) return false;
    const units = segmentAtomicUnits(this.buffer.slice(0, this.cursorOffset), this.pillsByMarker);
    const last = units[units.length - 1];
    if (!last) return false;
    this.cursorOffset = last.start;
    this.preferredColumn = null;
    return true;
  }

  moveRight(): boolean {
    if (this.cursorOffset >= this.buffer.length) return false;
    const units = segmentAtomicUnits(this.buffer.slice(this.cursorOffset), this.pillsByMarker);
    const first = units[0];
    if (!first) return false;
    this.cursorOffset += first.end;
    this.preferredColumn = null;
    return true;
  }

  moveLineStart(): boolean {
    const lineStart = this.buffer.lastIndexOf("\n", this.cursorOffset - 1) + 1;
    const changed = this.cursorOffset !== lineStart;
    this.cursorOffset = lineStart;
    this.preferredColumn = null;
    return changed;
  }

  moveLineEnd(): boolean {
    const nextNl = this.buffer.indexOf("\n", this.cursorOffset);
    const lineEnd = nextNl === -1 ? this.buffer.length : nextNl;
    const changed = this.cursorOffset !== lineEnd;
    this.cursorOffset = lineEnd;
    this.preferredColumn = null;
    return changed;
  }

  moveUp(): boolean {
    const spans = splitLineSpans(this.buffer);
    const cursor = this.computeCursor();
    if (cursor.line === 0) return false;
    const targetCol = this.preferredColumn ?? cursor.column;
    this.preferredColumn = targetCol;
    const targetSpan = spans[cursor.line - 1]!;
    this.cursorOffset = this.offsetAtColumn(targetSpan, targetCol);
    return true;
  }

  moveDown(): boolean {
    const spans = splitLineSpans(this.buffer);
    const cursor = this.computeCursor();
    if (cursor.line >= spans.length - 1) return false;
    const targetCol = this.preferredColumn ?? cursor.column;
    this.preferredColumn = targetCol;
    const targetSpan = spans[cursor.line + 1]!;
    this.cursorOffset = this.offsetAtColumn(targetSpan, targetCol);
    return true;
  }

  moveWordLeft(): boolean {
    if (this.cursorOffset === 0) return false;
    const units = segmentAtomicUnits(this.buffer.slice(0, this.cursorOffset), this.pillsByMarker);
    let idx = units.length - 1;
    while (idx >= 0 && !isWordUnit(units[idx]!)) {
      idx -= 1;
    }
    while (idx >= 0 && isWordUnit(units[idx]!)) {
      idx -= 1;
    }
    const targetOffset = idx + 1 < units.length ? units[idx + 1]!.start : 0;
    const changed = targetOffset !== this.cursorOffset;
    this.cursorOffset = targetOffset;
    this.preferredColumn = null;
    return changed;
  }

  moveWordRight(): boolean {
    if (this.cursorOffset >= this.buffer.length) return false;
    const units = segmentAtomicUnits(this.buffer.slice(this.cursorOffset), this.pillsByMarker);
    let idx = 0;
    while (idx < units.length && !isWordUnit(units[idx]!)) {
      idx += 1;
    }
    while (idx < units.length && isWordUnit(units[idx]!)) {
      idx += 1;
    }
    const delta = idx > 0 ? units[idx - 1]!.end : 0;
    const targetOffset = this.cursorOffset + delta;
    const changed = targetOffset !== this.cursorOffset;
    this.cursorOffset = targetOffset;
    this.preferredColumn = null;
    return changed;
  }

  applyTriggerCompletion(replacement: string): boolean {
    if (this.lock === "uncertain") return false;
    const trigger = this.getTrigger();
    if (!trigger) return false;
    const clean = sanitizeDraftText(replacement);
    this.removeRange(trigger.startOffset, trigger.endOffset);
    this.buffer =
      this.buffer.slice(0, trigger.startOffset) + clean + this.buffer.slice(trigger.startOffset);
    this.cursorOffset = trigger.startOffset + clean.length;
    this.preferredColumn = null;
    this.scheduleDraftSave();
    return true;
  }

  clear(): boolean {
    if (this.lock === "uncertain") return false;
    if (this.buffer.length === 0 && this.pillsById.size === 0) return false;
    this.buffer = "";
    this.cursorOffset = 0;
    this.preferredColumn = null;
    this.pillsByMarker.clear();
    this.pillsById.clear();
    this.nextPillId = 1;
    this.nextMarkerCode = 0xe100;
    this.scheduleDraftSave();
    return true;
  }

  submit(): ComposerSubmitResult {
    if (this.lock === "uncertain") {
      return {
        ok: false,
        reason: "uncertain-locked",
        ...(this.uncertainRequestId !== undefined ? { requestId: this.uncertainRequestId } : {}),
      };
    }
    const text = this.getSerializedText();
    if (text.trim().length === 0) {
      return { ok: false, reason: "empty" };
    }
    if (text.length > this.maxLength) {
      return { ok: false, reason: "too-long", maxLength: this.maxLength };
    }
    const requestId = this.generateRequestId();
    this.cancelScheduledSave();
    if (this.store) {
      const saved = this.store.save({ text, state: "uncertain", requestId }, true);
      if (!saved) {
        return { ok: false, reason: "persist-failed" };
      }
    }
    this.lock = "uncertain";
    this.uncertainRequestId = requestId;
    this.dirty = false;
    return { ok: true, text, requestId };
  }

  confirmDelivered(requestId?: string): boolean {
    if (requestId && this.uncertainRequestId && requestId !== this.uncertainRequestId) {
      return false;
    }
    this.cancelScheduledSave();
    this.buffer = "";
    this.cursorOffset = 0;
    this.preferredColumn = null;
    this.pillsByMarker.clear();
    this.pillsById.clear();
    this.nextPillId = 1;
    this.nextMarkerCode = 0xe100;
    this.lock = "editable";
    this.uncertainRequestId = undefined;
    this.dirty = false;
    this.store?.clear();
    return true;
  }

  confirmRefused(requestId?: string): boolean {
    if (this.lock !== "uncertain") return false;
    if (requestId && this.uncertainRequestId && requestId !== this.uncertainRequestId) {
      return false;
    }
    this.lock = "editable";
    this.uncertainRequestId = undefined;
    this.flushDraft();
    return true;
  }

  markUnsentAfterReview(): boolean {
    if (this.lock !== "uncertain") return false;
    this.lock = "editable";
    this.uncertainRequestId = undefined;
    this.flushDraft();
    return true;
  }

  discard(): boolean {
    this.cancelScheduledSave();
    const hadContent = this.buffer.length > 0 || this.lock === "uncertain" || this.pillsById.size > 0;
    this.buffer = "";
    this.cursorOffset = 0;
    this.preferredColumn = null;
    this.pillsByMarker.clear();
    this.pillsById.clear();
    this.nextPillId = 1;
    this.nextMarkerCode = 0xe100;
    this.lock = "editable";
    this.uncertainRequestId = undefined;
    this.dirty = false;
    this.store?.clear();
    return hadContent;
  }

  flushDraft(): boolean {
    this.cancelScheduledSave();
    this.dirty = false;
    if (!this.store) return true;
    const text = this.getSerializedText();
    if (this.lock === "uncertain") {
      return this.store.save(
        {
          text,
          state: "uncertain",
          ...(this.uncertainRequestId !== undefined ? { requestId: this.uncertainRequestId } : {}),
        },
        true,
      );
    }
    if (text.length === 0) {
      return this.store.clear();
    }
    return this.store.save({ text, state: "draft" }, true);
  }

  applyAction(action: ResolvedInputAction): ComposerSubmitResult | boolean | PastePill | null {
    switch (action.type) {
      case "composer.insert":
        return this.insertText(action.text);
      case "composer.paste":
        return this.paste(action.text);
      case "composer.newline":
        return this.insertNewline();
      case "composer.backspace":
        return this.backspace();
      case "composer.delete":
        return this.deleteForward();
      case "composer.delete-word-backward":
        return this.deleteWordBackward();
      case "composer.delete-to-line-start":
        return this.deleteToLineStart();
      case "composer.expand-paste":
        return this.expandPaste();
      case "composer.clear":
        return this.clear();
      case "composer.mark-unsent":
        return this.markUnsentAfterReview();
      case "composer.discard":
        return this.discard();
      case "composer.submit":
        return this.submit();
      case "composer.move":
        switch (action.target) {
          case "left":
            return this.moveLeft();
          case "right":
            return this.moveRight();
          case "up":
            return this.moveUp();
          case "down":
            return this.moveDown();
          case "line-start":
            return this.moveLineStart();
          case "line-end":
            return this.moveLineEnd();
          case "word-left":
            return this.moveWordLeft();
          case "word-right":
            return this.moveWordRight();
        }
      default:
        return false;
    }
  }

  dispose(): void {
    if (this.dirty || this.saveTimer !== undefined) {
      this.flushDraft();
    }
    this.store?.close?.();
  }

  private allocateMarker(): string {
    while (this.nextMarkerCode <= 0xf8ff) {
      const candidate = String.fromCharCode(this.nextMarkerCode);
      this.nextMarkerCode += 1;
      if (!this.pillsByMarker.has(candidate) && !this.buffer.includes(candidate)) {
        return candidate;
      }
    }
    throw new Error("Exhausted paste pill markers");
  }

  private findCollapsibleMarker(
    pillId?: number,
  ): { marker: string; pill: PastePill; index: number } | null {
    if (pillId !== undefined) {
      for (const [marker, pill] of this.pillsByMarker) {
        if (pill.id === pillId) {
          const index = this.buffer.indexOf(marker);
          if (index !== -1) return { marker, pill, index };
        }
      }
      return null;
    }

    if (this.cursorOffset > 0) {
      const before = this.buffer[this.cursorOffset - 1]!;
      const pill = this.pillsByMarker.get(before);
      if (pill) {
        return { marker: before, pill, index: this.cursorOffset - 1 };
      }
    }
    if (this.cursorOffset < this.buffer.length) {
      const at = this.buffer[this.cursorOffset]!;
      const pill = this.pillsByMarker.get(at);
      if (pill) {
        return { marker: at, pill, index: this.cursorOffset };
      }
    }

    let latest: { marker: string; pill: PastePill; index: number } | null = null;
    for (const [marker, pill] of this.pillsByMarker) {
      const index = this.buffer.indexOf(marker);
      if (index !== -1 && (!latest || pill.id > latest.pill.id)) {
        latest = { marker, pill, index };
      }
    }
    return latest;
  }

  private removeRange(start: number, end: number): void {
    if (end <= start) return;
    const removed = this.buffer.slice(start, end);
    for (let i = 0; i < removed.length; i += 1) {
      const ch = removed[i]!;
      const pill = this.pillsByMarker.get(ch);
      if (pill) {
        this.pillsByMarker.delete(ch);
        this.pillsById.delete(pill.id);
      }
    }
    this.buffer = this.buffer.slice(0, start) + this.buffer.slice(end);
  }

  private computeCursor(): ComposerCursor {
    const spans = splitLineSpans(this.buffer);
    let lineIndex = 0;
    for (let i = 0; i < spans.length; i += 1) {
      const span = spans[i]!;
      if (this.cursorOffset >= span.start && this.cursorOffset <= span.end) {
        lineIndex = i;
        break;
      }
    }
    const lineSpan = spans[lineIndex]!;
    const beforeCursor = this.buffer.slice(lineSpan.start, this.cursorOffset);
    const units = segmentAtomicUnits(beforeCursor, this.pillsByMarker);
    let displayColumn = 0;
    for (const unit of units) {
      if (unit.isPill) {
        const pill = this.pillsByMarker.get(unit.segment);
        displayColumn += pill ? countGraphemes(pill.label) : 1;
      } else {
        displayColumn += 1;
      }
    }
    return {
      offset: this.cursorOffset,
      line: lineIndex,
      column: units.length,
      displayColumn,
    };
  }

  private offsetAtColumn(span: LineSpan, column: number): number {
    const lineText = this.buffer.slice(span.start, span.end);
    const units = segmentAtomicUnits(lineText, this.pillsByMarker);
    if (column <= 0) return span.start;
    if (column >= units.length) return span.end;
    return span.start + units[column]!.start;
  }

  private scheduleDraftSave(): void {
    this.dirty = true;
    if (!this.store) return;
    this.cancelScheduledSave();
    this.saveTimer = this.setTimer(() => {
      this.saveTimer = undefined;
      this.flushDraft();
    }, this.debounceMs);
    if (
      this.saveTimer
      && typeof this.saveTimer === "object"
      && "unref" in this.saveTimer
      && typeof this.saveTimer.unref === "function"
    ) {
      this.saveTimer.unref();
    }
  }

  private cancelScheduledSave(): void {
    if (this.saveTimer !== undefined) {
      this.clearTimer(this.saveTimer);
      this.saveTimer = undefined;
    }
  }
}
