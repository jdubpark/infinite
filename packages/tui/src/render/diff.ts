import {
  Attr,
  CellGrid,
  DEFAULT_COLOR,
  ansi16,
  ansi256,
  colorEquals,
  sanitizeHyperlinkUrl,
  type Color,
  type RgbColor,
} from "./cell.js";

export type EmitColorDepth = "truecolor" | "256" | "16" | "none";

export interface CursorDirective {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface DiffOptions {
  readonly synchronized?: boolean;
  readonly colorDepth?: EmitColorDepth;
  readonly fullRedraw?: boolean;
  readonly cursor?: CursorDirective;
}

export interface DiffResult {
  readonly output: string;
  readonly changedCells: number;
  readonly fullRedraw: boolean;
}

const ANSI_16_PALETTE: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [205, 49, 49],
  [13, 188, 121],
  [229, 229, 16],
  [36, 114, 200],
  [188, 63, 188],
  [17, 168, 205],
  [229, 229, 229],
  [102, 102, 102],
  [241, 76, 76],
  [35, 209, 139],
  [245, 245, 67],
  [59, 142, 234],
  [214, 112, 214],
  [41, 184, 219],
  [255, 255, 255],
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return dr * dr + dg * dg + db * db;
}

function rgbFromAnsi256(index: number): readonly [number, number, number] {
  if (index < 16) return ANSI_16_PALETTE[index];
  if (index < 232) {
    const offset = index - 16;
    const r = Math.floor(offset / 36);
    const g = Math.floor((offset % 36) / 6);
    const b = offset % 6;
    return [CUBE_LEVELS[r], CUBE_LEVELS[g], CUBE_LEVELS[b]];
  }
  const gray = 8 + (index - 232) * 10;
  return [gray, gray, gray];
}

function quantizeRgbToAnsi16(r: number, g: number, b: number): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ANSI_16_PALETTE.length; i += 1) {
    const [pr, pg, pb] = ANSI_16_PALETTE[i];
    const dist = colorDistSq(r, g, b, pr, pg, pb);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function nearestCubeChannel(v: number): number {
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < CUBE_LEVELS.length; i += 1) {
    const diff = Math.abs(v - CUBE_LEVELS[i]);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

function quantizeRgbToAnsi256(c: RgbColor): number {
  const cr = nearestCubeChannel(c.r);
  const cg = nearestCubeChannel(c.g);
  const cb = nearestCubeChannel(c.b);
  const cubeIdx = 16 + 36 * cr + 6 * cg + cb;
  const cubeDist = colorDistSq(c.r, c.g, c.b, CUBE_LEVELS[cr], CUBE_LEVELS[cg], CUBE_LEVELS[cb]);

  const avg = Math.round((c.r + c.g + c.b) / 3);
  const grayStep = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const grayVal = 8 + grayStep * 10;
  const grayIdx = 232 + grayStep;
  const grayDist = colorDistSq(c.r, c.g, c.b, grayVal, grayVal, grayVal);

  return grayDist < cubeDist ? grayIdx : cubeIdx;
}

function normalizeColor(color: Color, depth: EmitColorDepth): Color {
  if (depth === "none" || color.kind === "default") return DEFAULT_COLOR;
  if (depth === "truecolor") return color;
  if (depth === "256") {
    if (color.kind === "rgb") return ansi256(quantizeRgbToAnsi256(color));
    return color;
  }
  if (color.kind === "ansi16") return color;
  if (color.kind === "ansi256") {
    const [r, g, b] = rgbFromAnsi256(color.index);
    return ansi16(quantizeRgbToAnsi16(r, g, b));
  }
  return ansi16(quantizeRgbToAnsi16(color.r, color.g, color.b));
}

function appendColorSgr(params: string[], color: Color, isBackground: boolean): void {
  if (color.kind === "default") {
    params.push(isBackground ? "49" : "39");
    return;
  }
  if (color.kind === "ansi16") {
    if (color.index < 8) {
      params.push(String((isBackground ? 40 : 30) + color.index));
    } else {
      params.push(String((isBackground ? 100 : 90) + (color.index - 8)));
    }
    return;
  }
  if (color.kind === "ansi256") {
    params.push(isBackground ? "48" : "38", "5", String(color.index));
    return;
  }
  params.push(isBackground ? "48" : "38", "2", String(color.r), String(color.g), String(color.b));
}

function emitSgrDelta(
  curFg: Color,
  curBg: Color,
  curAttrs: number,
  nextFg: Color,
  nextBg: Color,
  nextAttrs: number,
): string {
  const fgSame = colorEquals(curFg, nextFg);
  const bgSame = colorEquals(curBg, nextBg);
  if (fgSame && bgSame && curAttrs === nextAttrs) return "";

  if (nextAttrs === 0 && nextFg.kind === "default" && nextBg.kind === "default") {
    return "\x1b[0m";
  }

  const params: string[] = [];

  const curBold = (curAttrs & Attr.Bold) !== 0;
  const curDim = (curAttrs & Attr.Dim) !== 0;
  const nextBold = (nextAttrs & Attr.Bold) !== 0;
  const nextDim = (nextAttrs & Attr.Dim) !== 0;

  if ((curBold && !nextBold) || (curDim && !nextDim)) {
    params.push("22");
    if (nextBold) params.push("1");
    if (nextDim) params.push("2");
  } else {
    if (!curBold && nextBold) params.push("1");
    if (!curDim && nextDim) params.push("2");
  }

  const curItalic = (curAttrs & Attr.Italic) !== 0;
  const nextItalic = (nextAttrs & Attr.Italic) !== 0;
  if (curItalic !== nextItalic) params.push(nextItalic ? "3" : "23");

  const curUnderline = (curAttrs & Attr.Underline) !== 0;
  const nextUnderline = (nextAttrs & Attr.Underline) !== 0;
  if (curUnderline !== nextUnderline) params.push(nextUnderline ? "4" : "24");

  const curInverse = (curAttrs & Attr.Inverse) !== 0;
  const nextInverse = (nextAttrs & Attr.Inverse) !== 0;
  if (curInverse !== nextInverse) params.push(nextInverse ? "7" : "27");

  const curStrike = (curAttrs & Attr.Strikethrough) !== 0;
  const nextStrike = (nextAttrs & Attr.Strikethrough) !== 0;
  if (curStrike !== nextStrike) params.push(nextStrike ? "9" : "29");

  if (!fgSame) appendColorSgr(params, nextFg, false);
  if (!bgSame) appendColorSgr(params, nextBg, true);

  if (params.length === 0) return "";
  return `\x1b[${params.join(";")}m`;
}

function resolvedLink(grid: CellGrid, linkId: number): string {
  if (linkId === 0) return "";
  const raw = grid.getLink(linkId);
  return raw ? sanitizeHyperlinkUrl(raw) : "";
}

export function diffFramesDetailed(
  front: CellGrid | null,
  back: CellGrid,
  options?: DiffOptions,
): DiffResult {
  const synchronized = options?.synchronized ?? true;
  const colorDepth = options?.colorDepth ?? "truecolor";
  const fullRedraw =
    options?.fullRedraw === true ||
    front === null ||
    front.width !== back.width ||
    front.height !== back.height;

  const chunks: string[] = [];
  let changedCells = 0;
  let cursorX = -1;
  let cursorY = -1;
  let curFg: Color = DEFAULT_COLOR;
  let curBg: Color = DEFAULT_COLOR;
  let curAttrs = 0;
  let curLink = "";

  if (fullRedraw && back.width > 0 && back.height > 0) {
    chunks.push("\x1b[0m");
  }

  for (let y = 0; y < back.height; y += 1) {
    let lastEmittedWideAt = -2;
    for (let x = 0; x < back.width; x += 1) {
      const next = back.getCell(x, y)!;
      const nextFg = normalizeColor(next.fg, colorDepth);
      const nextBg = normalizeColor(next.bg, colorDepth);
      const nextLink = resolvedLink(back, next.linkId);

      let dirty = fullRedraw;
      if (!dirty && front !== null) {
        const prev = front.getCell(x, y)!;
        const prevFg = normalizeColor(prev.fg, colorDepth);
        const prevBg = normalizeColor(prev.bg, colorDepth);
        const prevLink = resolvedLink(front, prev.linkId);
        dirty =
          prev.grapheme !== next.grapheme ||
          prev.width !== next.width ||
          prev.attrs !== next.attrs ||
          !colorEquals(prevFg, nextFg) ||
          !colorEquals(prevBg, nextBg) ||
          prevLink !== nextLink;
      }

      if (!dirty) continue;

      let emitX = x;
      let emitCell = next;
      let emitFg = nextFg;
      let emitBg = nextBg;
      let emitLink = nextLink;

      if (next.width === 0) {
        if (lastEmittedWideAt === x - 1) continue;
        if (x === 0) continue;
        const lead = back.getCell(x - 1, y)!;
        if (lead.width !== 2) continue;
        emitX = x - 1;
        emitCell = lead;
        emitFg = normalizeColor(lead.fg, colorDepth);
        emitBg = normalizeColor(lead.bg, colorDepth);
        emitLink = resolvedLink(back, lead.linkId);
      }

      if (cursorY !== y || cursorX !== emitX) {
        chunks.push(`\x1b[${y + 1};${emitX + 1}H`);
        cursorX = emitX;
        cursorY = y;
      }

      if (emitLink !== curLink) {
        chunks.push(`\x1b]8;;${emitLink}\x1b\\`);
        curLink = emitLink;
      }

      const sgr = emitSgrDelta(curFg, curBg, curAttrs, emitFg, emitBg, emitCell.attrs);
      if (sgr.length > 0) {
        chunks.push(sgr);
        curFg = emitFg;
        curBg = emitBg;
        curAttrs = emitCell.attrs;
      }

      const glyph = emitCell.grapheme.length > 0 ? emitCell.grapheme : " ";
      chunks.push(glyph);
      cursorX += emitCell.width === 2 ? 2 : 1;
      if (emitCell.width === 2) {
        lastEmittedWideAt = emitX;
      }
      changedCells += 1;
    }
  }

  if (curLink !== "") {
    chunks.push("\x1b]8;;\x1b\\");
  }
  if (curAttrs !== 0 || curFg.kind !== "default" || curBg.kind !== "default") {
    chunks.push("\x1b[0m");
  }

  if (options?.cursor) {
    if (options.cursor.visible) {
      const cx = Math.max(0, Math.min(Math.max(0, back.width - 1), Math.trunc(options.cursor.x)));
      const cy = Math.max(0, Math.min(Math.max(0, back.height - 1), Math.trunc(options.cursor.y)));
      chunks.push(`\x1b[${cy + 1};${cx + 1}H\x1b[?25h`);
    } else if (changedCells > 0 || fullRedraw) {
      chunks.push("\x1b[?25l");
    }
  }

  if (chunks.length === 0) {
    return { output: "", changedCells: 0, fullRedraw };
  }

  const body = chunks.join("");
  const output = synchronized ? `\x1b[?2026h${body}\x1b[?2026l` : body;
  return { output, changedCells, fullRedraw };
}

export function diffFrames(
  front: CellGrid | null,
  back: CellGrid,
  options?: DiffOptions,
): string {
  return diffFramesDetailed(front, back, options).output;
}

export class DoubleBuffer {
  private frontGrid: CellGrid | null = null;
  private backGrid: CellGrid;

  constructor(width: number, height: number) {
    this.backGrid = new CellGrid(width, height);
  }

  get front(): CellGrid | null {
    return this.frontGrid;
  }

  get back(): CellGrid {
    return this.backGrid;
  }

  get width(): number {
    return this.backGrid.width;
  }

  get height(): number {
    return this.backGrid.height;
  }

  resize(width: number, height: number): void {
    const w = Math.max(0, Math.trunc(width));
    const h = Math.max(0, Math.trunc(height));
    if (w === this.backGrid.width && h === this.backGrid.height) return;
    this.backGrid = new CellGrid(w, h);
    this.frontGrid = null;
  }

  invalidate(): void {
    this.frontGrid = null;
  }

  commit(options?: DiffOptions): DiffResult {
    const result = diffFramesDetailed(this.frontGrid, this.backGrid, options);
    if (this.frontGrid === null) {
      this.frontGrid = this.backGrid.clone();
    } else {
      this.frontGrid.copyFrom(this.backGrid);
    }
    return result;
  }
}

export interface FrameSchedulerOptions {
  readonly frameIntervalMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export class FrameScheduler {
  private readonly onRender: () => void;
  private readonly frameIntervalMs: number;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private pendingTimer: unknown = null;
  private dirty = false;
  private disposed = false;
  private lastRenderAt = -Infinity;

  constructor(onRender: () => void, options?: FrameSchedulerOptions) {
    this.onRender = onRender;
    this.frameIntervalMs = Math.max(1, options?.frameIntervalMs ?? 16);
    this.now = options?.now ?? (() => Date.now());
    this.setTimer = options?.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimer = options?.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  requestFrame(): void {
    if (this.disposed) return;
    this.dirty = true;
    if (this.pendingTimer !== null) return;
    const elapsed = this.now() - this.lastRenderAt;
    const delay = elapsed >= this.frameIntervalMs ? 0 : Math.ceil(this.frameIntervalMs - elapsed);
    this.pendingTimer = this.setTimer(() => {
      this.pendingTimer = null;
      if (this.disposed || !this.dirty) return;
      this.dirty = false;
      this.lastRenderAt = this.now();
      this.onRender();
    }, delay);
  }

  flushNow(): void {
    if (this.disposed || !this.dirty) return;
    if (this.pendingTimer !== null) {
      this.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.dirty = false;
    this.lastRenderAt = this.now();
    this.onRender();
  }

  isPending(): boolean {
    return this.pendingTimer !== null;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  dispose(): void {
    if (this.pendingTimer !== null) {
      this.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.dirty = false;
    this.disposed = true;
  }
}
