export interface DefaultColor {
  readonly kind: "default";
}

export interface Ansi16Color {
  readonly kind: "ansi16";
  readonly index: number;
}

export interface Ansi256Color {
  readonly kind: "ansi256";
  readonly index: number;
}

export interface RgbColor {
  readonly kind: "rgb";
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export type Color = DefaultColor | Ansi16Color | Ansi256Color | RgbColor;

export const DEFAULT_COLOR: DefaultColor = Object.freeze({ kind: "default" });

export function ansi16(index: number): Ansi16Color {
  const clamped = Math.max(0, Math.min(15, Math.trunc(index)));
  return { kind: "ansi16", index: clamped };
}

export function ansi256(index: number): Ansi256Color {
  const clamped = Math.max(0, Math.min(255, Math.trunc(index)));
  return { kind: "ansi256", index: clamped };
}

export function rgb(r: number, g: number, b: number): RgbColor {
  return {
    kind: "rgb",
    r: Math.max(0, Math.min(255, Math.trunc(r))),
    g: Math.max(0, Math.min(255, Math.trunc(g))),
    b: Math.max(0, Math.min(255, Math.trunc(b))),
  };
}

export function hexToRgb(hex: string): RgbColor {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const value = Number.parseInt(match[1], 16);
  return {
    kind: "rgb",
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  };
}

export function colorEquals(a: Color, b: Color): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "default") return true;
  if (a.kind === "ansi16" && b.kind === "ansi16") return a.index === b.index;
  if (a.kind === "ansi256" && b.kind === "ansi256") return a.index === b.index;
  if (a.kind === "rgb" && b.kind === "rgb") {
    return a.r === b.r && a.g === b.g && a.b === b.b;
  }
  return false;
}

export const Attr = {
  None: 0,
  Bold: 1 << 0,
  Dim: 1 << 1,
  Italic: 1 << 2,
  Underline: 1 << 3,
  Inverse: 1 << 4,
  Strikethrough: 1 << 5,
} as const;

export interface Style {
  readonly fg: Color;
  readonly bg: Color;
  readonly attrs: number;
  readonly linkId?: number;
}

export const DEFAULT_STYLE: Style = Object.freeze({
  fg: DEFAULT_COLOR,
  bg: DEFAULT_COLOR,
  attrs: Attr.None,
  linkId: 0,
});

export function createStyle(partial?: Partial<Style>): Style {
  return {
    fg: partial?.fg ?? DEFAULT_COLOR,
    bg: partial?.bg ?? DEFAULT_COLOR,
    attrs: partial?.attrs ?? Attr.None,
    linkId: partial?.linkId ?? 0,
  };
}

export function mergeStyle(base: Style, patch?: Partial<Style>): Style {
  if (!patch) return base;
  return {
    fg: patch.fg ?? base.fg,
    bg: patch.bg ?? base.bg,
    attrs: patch.attrs ?? base.attrs,
    linkId: patch.linkId ?? base.linkId ?? 0,
  };
}

export function styleEquals(a: Style, b: Style): boolean {
  return (
    a.attrs === b.attrs &&
    (a.linkId ?? 0) === (b.linkId ?? 0) &&
    colorEquals(a.fg, b.fg) &&
    colorEquals(a.bg, b.bg)
  );
}

export interface Cell {
  grapheme: string;
  width: 0 | 1 | 2;
  fg: Color;
  bg: Color;
  attrs: number;
  linkId: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type BoxBorderStyle = "single" | "rounded" | "heavy" | "ascii";

export interface DrawBoxOptions {
  readonly style?: Style;
  readonly title?: string;
  readonly titleStyle?: Style;
  readonly border?: BoxBorderStyle;
  readonly fillStyle?: Style;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EMOJI_RE = /\p{Emoji}/u;
const REGIONAL_INDICATOR_PAIR_RE = /^\p{Regional_Indicator}{2}/u;
const ZERO_WIDTH_CLUSTER_RE = /^[\p{Control}\p{Mark}\p{Format}\uFE00-\uFE0F]+$/u;
const CONTROL_CHAR_STRIP_RE = /[\x00-\x1f\x7f-\x9f]/g;
const LINK_SCHEME_RE = /^(?:https?|mailto):/i;
const MAX_LINK_BYTES = 2_048;

const EAST_ASIAN_WIDE_RANGES: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x2e99],
  [0x2e9b, 0x2ef3],
  [0x2f00, 0x2fd5],
  [0x2ff0, 0x2fff],
  [0x3000, 0x303e],
  [0x3041, 0x3096],
  [0x3099, 0x30ff],
  [0x3105, 0x312f],
  [0x3131, 0x318e],
  [0x3190, 0x31e3],
  [0x31ef, 0x321e],
  [0x3220, 0x3247],
  [0x3250, 0x4dbf],
  [0x4e00, 0xa48c],
  [0xa490, 0xa4c6],
  [0xa960, 0xa97c],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe52],
  [0xfe54, 0xfe66],
  [0xfe68, 0xfe6b],
  [0xff01, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x17000, 0x187f7],
  [0x18800, 0x18cd5],
  [0x18d00, 0x18d08],
  [0x1aff0, 0x1aff3],
  [0x1aff5, 0x1affb],
  [0x1affd, 0x1affe],
  [0x1b000, 0x1b122],
  [0x1b132, 0x1b132],
  [0x1b150, 0x1b152],
  [0x1b155, 0x1b155],
  [0x1b164, 0x1b167],
  [0x1b170, 0x1b2fb],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f200, 0x1f202],
  [0x1f210, 0x1f23b],
  [0x1f240, 0x1f248],
  [0x1f250, 0x1f251],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

function isEastAsianWideCodePoint(codePoint: number): boolean {
  let lo = 0;
  let hi = EAST_ASIAN_WIDE_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = EAST_ASIAN_WIDE_RANGES[mid];
    if (codePoint < start) {
      hi = mid - 1;
    } else if (codePoint > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export function segmentGraphemes(text: string): string[] {
  if (text.length === 0) return [];
  const result: string[] = [];
  for (const item of GRAPHEME_SEGMENTER.segment(text)) {
    result.push(item.segment);
  }
  return result;
}

export function graphemeWidth(grapheme: string): 0 | 1 | 2 {
  if (grapheme.length === 0) return 0;
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return 0;
    if (code < 0x7f) return 1;
  }
  if (ZERO_WIDTH_CLUSTER_RE.test(grapheme)) return 0;
  if (grapheme.includes("\u20E3")) return 2;
  if (REGIONAL_INDICATOR_PAIR_RE.test(grapheme)) return 2;
  const hasVs15 = grapheme.includes("\uFE0E");
  const hasVs16 = grapheme.includes("\uFE0F");
  if (!hasVs15) {
    if (hasVs16 && EMOJI_RE.test(grapheme)) return 2;
    if (EMOJI_PRESENTATION_RE.test(grapheme)) return 2;
  }
  const firstCodePoint = grapheme.codePointAt(0);
  if (firstCodePoint !== undefined && isEastAsianWideCodePoint(firstCodePoint)) {
    return 2;
  }
  return 1;
}

export function stringWidth(text: string): number {
  let total = 0;
  for (const item of GRAPHEME_SEGMENTER.segment(text)) {
    total += graphemeWidth(item.segment);
  }
  return total;
}

export function truncateWidth(text: string, maxWidth: number, ellipsis = "…"): string {
  const budget = Math.max(0, Math.trunc(maxWidth));
  if (budget === 0 || text.length === 0) return "";
  if (stringWidth(text) <= budget) return text;
  const ellipsisWidth = stringWidth(ellipsis);
  if (ellipsisWidth >= budget) {
    let out = "";
    let used = 0;
    for (const item of GRAPHEME_SEGMENTER.segment(ellipsis)) {
      const w = graphemeWidth(item.segment);
      if (used + w > budget) break;
      out += item.segment;
      used += w;
    }
    return out;
  }
  const limit = budget - ellipsisWidth;
  let out = "";
  let used = 0;
  for (const item of GRAPHEME_SEGMENTER.segment(text)) {
    const w = graphemeWidth(item.segment);
    if (used + w > limit) break;
    out += item.segment;
    used += w;
  }
  return out + ellipsis;
}

export function wrapWidth(text: string, maxWidth: number): string[] {
  const budget = Math.max(1, Math.trunc(maxWidth));
  const paragraphs = text.split("\n");
  const output: string[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      output.push("");
      continue;
    }
    let currentLine = "";
    let currentWidth = 0;
    const tokens = paragraph.match(/\S+|\s+/g) ?? [];

    for (const token of tokens) {
      const isSpace = /^\s+$/.test(token);
      const tokenW = stringWidth(token);
      if (isSpace) {
        if (currentWidth === 0) {
          if (tokenW <= budget) {
            currentLine += token;
            currentWidth += tokenW;
          }
          continue;
        }
        if (currentWidth + tokenW <= budget) {
          currentLine += token;
          currentWidth += tokenW;
        } else {
          output.push(currentLine.trimEnd());
          currentLine = "";
          currentWidth = 0;
        }
        continue;
      }

      if (currentWidth > 0 && currentWidth + tokenW > budget) {
        output.push(currentLine.trimEnd());
        currentLine = "";
        currentWidth = 0;
      }

      if (tokenW <= budget) {
        currentLine += token;
        currentWidth += tokenW;
      } else {
        for (const item of GRAPHEME_SEGMENTER.segment(token)) {
          const g = item.segment;
          const gw = graphemeWidth(g);
          if (currentWidth > 0 && currentWidth + gw > budget) {
            output.push(currentLine);
            currentLine = "";
            currentWidth = 0;
          }
          if (gw > budget && currentWidth === 0) {
            output.push(g);
            continue;
          }
          currentLine += g;
          currentWidth += gw;
        }
      }
    }

    output.push(currentLine.trimEnd());
  }

  return output;
}

export function sanitizeHyperlinkUrl(url: string): string {
  const clean = url.replace(CONTROL_CHAR_STRIP_RE, "").trim();
  return LINK_SCHEME_RE.test(clean) && Buffer.byteLength(clean, "utf8") <= MAX_LINK_BYTES ? clean : "";
}

export class CellGrid {
  readonly width: number;
  readonly height: number;
  private readonly cells: Cell[];
  private readonly links: string[] = [];
  private readonly linkToId = new Map<string, number>();

  constructor(width: number, height: number, defaultStyle: Style = DEFAULT_STYLE) {
    this.width = Math.max(0, Math.trunc(width));
    this.height = Math.max(0, Math.trunc(height));
    const total = this.width * this.height;
    this.cells = new Array<Cell>(total);
    for (let i = 0; i < total; i += 1) {
      this.cells[i] = {
        grapheme: " ",
        width: 1,
        fg: defaultStyle.fg,
        bg: defaultStyle.bg,
        attrs: defaultStyle.attrs,
        linkId: 0,
      };
    }
  }

  registerLink(url: string): number {
    const clean = sanitizeHyperlinkUrl(url);
    if (clean.length === 0) return 0;
    const existing = this.linkToId.get(clean);
    if (existing !== undefined) return existing;
    this.links.push(clean);
    const id = this.links.length;
    this.linkToId.set(clean, id);
    return id;
  }

  getLink(id: number): string | undefined {
    if (id <= 0 || id > this.links.length) return undefined;
    return this.links[id - 1];
  }

  getCell(x: number, y: number): Cell | undefined {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return undefined;
    return this.cells[y * this.width + x];
  }

  private clearOverlappingWide(x: number, y: number): void {
    const idx = y * this.width + x;
    const existing = this.cells[idx];
    if (existing.width === 0 && x > 0) {
      const lead = this.cells[idx - 1];
      lead.grapheme = " ";
      lead.width = 1;
      lead.linkId = 0;
    } else if (existing.width === 2 && x + 1 < this.width) {
      const trail = this.cells[idx + 1];
      trail.grapheme = " ";
      trail.width = 1;
      trail.linkId = 0;
    }
  }

  setCell(x: number, y: number, grapheme: string, width: 0 | 1 | 2, style: Style): void {
    const ix = Math.trunc(x);
    const iy = Math.trunc(y);
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height) return;
    const linkId = style.linkId ?? 0;

    if (width === 2) {
      if (ix + 1 >= this.width) {
        this.clearOverlappingWide(ix, iy);
        const cell = this.cells[iy * this.width + ix];
        cell.grapheme = " ";
        cell.width = 1;
        cell.fg = style.fg;
        cell.bg = style.bg;
        cell.attrs = style.attrs;
        cell.linkId = linkId;
        return;
      }
      this.clearOverlappingWide(ix, iy);
      this.clearOverlappingWide(ix + 1, iy);
      const lead = this.cells[iy * this.width + ix];
      lead.grapheme = grapheme;
      lead.width = 2;
      lead.fg = style.fg;
      lead.bg = style.bg;
      lead.attrs = style.attrs;
      lead.linkId = linkId;
      const trail = this.cells[iy * this.width + ix + 1];
      trail.grapheme = "";
      trail.width = 0;
      trail.fg = style.fg;
      trail.bg = style.bg;
      trail.attrs = style.attrs;
      trail.linkId = linkId;
      return;
    }

    if (width === 0) {
      const cell = this.cells[iy * this.width + ix];
      cell.grapheme = "";
      cell.width = 0;
      cell.fg = style.fg;
      cell.bg = style.bg;
      cell.attrs = style.attrs;
      cell.linkId = linkId;
      return;
    }

    this.clearOverlappingWide(ix, iy);
    const cell = this.cells[iy * this.width + ix];
    cell.grapheme = grapheme;
    cell.width = 1;
    cell.fg = style.fg;
    cell.bg = style.bg;
    cell.attrs = style.attrs;
    cell.linkId = linkId;
  }

  clear(style: Style = DEFAULT_STYLE): void {
    this.links.length = 0;
    this.linkToId.clear();
    const total = this.cells.length;
    for (let i = 0; i < total; i += 1) {
      const cell = this.cells[i];
      cell.grapheme = " ";
      cell.width = 1;
      cell.fg = style.fg;
      cell.bg = style.bg;
      cell.attrs = style.attrs;
      cell.linkId = 0;
    }
  }

  copyFrom(source: CellGrid): void {
    if (source.width !== this.width || source.height !== this.height) {
      throw new Error(
        `CellGrid copyFrom dimension mismatch: ${source.width}x${source.height} into ${this.width}x${this.height}`,
      );
    }
    this.links.length = 0;
    this.linkToId.clear();
    for (let i = 0; i < source.links.length; i += 1) {
      const url = source.links[i];
      this.links.push(url);
      this.linkToId.set(url, i + 1);
    }
    const total = this.cells.length;
    for (let i = 0; i < total; i += 1) {
      const src = source.cells[i];
      const dst = this.cells[i];
      dst.grapheme = src.grapheme;
      dst.width = src.width;
      dst.fg = src.fg;
      dst.bg = src.bg;
      dst.attrs = src.attrs;
      dst.linkId = src.linkId;
    }
  }

  clone(): CellGrid {
    const copy = new CellGrid(this.width, this.height);
    copy.copyFrom(this);
    return copy;
  }

  rowText(y: number): string {
    if (y < 0 || y >= this.height) return "";
    let out = "";
    const rowStart = y * this.width;
    for (let x = 0; x < this.width; x += 1) {
      const cell = this.cells[rowStart + x];
      if (cell.width === 0) continue;
      out += cell.grapheme;
    }
    return out;
  }

  toPlainLines(): string[] {
    const lines: string[] = [];
    for (let y = 0; y < this.height; y += 1) {
      lines.push(this.rowText(y));
    }
    return lines;
  }
}

export function drawText(
  grid: CellGrid,
  x: number,
  y: number,
  text: string,
  style: Style,
  maxWidth?: number,
): number {
  const iy = Math.trunc(y);
  if (iy < 0 || iy >= grid.height || text.length === 0) return 0;
  const startX = Math.trunc(x);
  const clipRight =
    maxWidth === undefined
      ? grid.width
      : Math.min(grid.width, startX + Math.max(0, Math.trunc(maxWidth)));
  let cursor = startX;

  for (const item of GRAPHEME_SEGMENTER.segment(text)) {
    const g = item.segment;
    const w = graphemeWidth(g);
    if (w === 0) continue;
    if (cursor + w <= 0) {
      cursor += w;
      continue;
    }
    if (cursor < 0 && w === 2) {
      grid.setCell(0, iy, " ", 1, style);
      cursor += 2;
      continue;
    }
    if (cursor + w > clipRight) break;
    grid.setCell(cursor, iy, g, w, style);
    cursor += w;
  }

  return Math.max(0, cursor - startX);
}

export function fillRect(
  grid: CellGrid,
  rect: Rect,
  style: Style,
  char = " ",
): void {
  const x0 = Math.max(0, Math.trunc(rect.x));
  const y0 = Math.max(0, Math.trunc(rect.y));
  const x1 = Math.min(grid.width, Math.trunc(rect.x + rect.width));
  const y1 = Math.min(grid.height, Math.trunc(rect.y + rect.height));
  if (x0 >= x1 || y0 >= y1) return;
  const fillGrapheme = segmentGraphemes(char)[0] ?? " ";
  const fillW = graphemeWidth(fillGrapheme) === 2 ? 1 : graphemeWidth(fillGrapheme) || 1;
  const glyph = graphemeWidth(fillGrapheme) === 1 ? fillGrapheme : " ";

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      grid.setCell(x, y, glyph, fillW as 1, style);
    }
  }
}

const BOX_CHARS: Record<
  BoxBorderStyle,
  { tl: string; tr: string; bl: string; br: string; h: string; v: string }
> = {
  single: { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│" },
  rounded: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" },
  heavy: { tl: "┏", tr: "┓", bl: "┗", br: "┛", h: "━", v: "┃" },
  ascii: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" },
};

export function drawBox(grid: CellGrid, rect: Rect, options?: DrawBoxOptions): void {
  const x = Math.trunc(rect.x);
  const y = Math.trunc(rect.y);
  const w = Math.trunc(rect.width);
  const h = Math.trunc(rect.height);
  if (w < 2 || h < 2) return;

  const borderStyle = options?.style ?? DEFAULT_STYLE;
  const chars = BOX_CHARS[options?.border ?? "single"];

  if (options?.fillStyle) {
    fillRect(grid, rect, options.fillStyle);
  }

  grid.setCell(x, y, chars.tl, 1, borderStyle);
  grid.setCell(x + w - 1, y, chars.tr, 1, borderStyle);
  grid.setCell(x, y + h - 1, chars.bl, 1, borderStyle);
  grid.setCell(x + w - 1, y + h - 1, chars.br, 1, borderStyle);

  for (let col = x + 1; col < x + w - 1; col += 1) {
    grid.setCell(col, y, chars.h, 1, borderStyle);
    grid.setCell(col, y + h - 1, chars.h, 1, borderStyle);
  }

  for (let row = y + 1; row < y + h - 1; row += 1) {
    grid.setCell(x, row, chars.v, 1, borderStyle);
    grid.setCell(x + w - 1, row, chars.v, 1, borderStyle);
  }

  if (options?.title && w >= 6) {
    const titleMax = w - 5;
    const clipped = truncateWidth(options.title, titleMax);
    const label = ` ${clipped} `;
    drawText(grid, x + 2, y, label, options.titleStyle ?? borderStyle, w - 3);
  }
}

export function drawRule(
  grid: CellGrid,
  x: number,
  y: number,
  length: number,
  style: Style,
  orientation: "horizontal" | "vertical" = "horizontal",
  char?: string,
): void {
  const len = Math.max(0, Math.trunc(length));
  if (len === 0) return;
  const glyph = char ?? (orientation === "horizontal" ? "─" : "│");
  const ix = Math.trunc(x);
  const iy = Math.trunc(y);

  if (orientation === "horizontal") {
    for (let i = 0; i < len; i += 1) {
      grid.setCell(ix + i, iy, glyph, 1, style);
    }
  } else {
    for (let i = 0; i < len; i += 1) {
      grid.setCell(ix, iy + i, glyph, 1, style);
    }
  }
}
