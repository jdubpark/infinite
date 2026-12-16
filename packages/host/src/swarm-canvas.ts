import type { PixelGrid, Rgb } from "@infinite/attention/swarm";

export type ColorDepth = "none" | "256" | "truecolor";
export type Style = { fg?: Rgb; bg?: Rgb; bold?: boolean; dim?: boolean; underline?: boolean; inverse?: boolean };
export type Span = Style & { text: string };
export type Cell = Style & { ch: string };
export type Canvas = { width: number; rows: Cell[][] };

const HIDDEN = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
export const printable = (value: string) => value.replace(HIDDEN, "").replace(CONTROL, " ");
export const clean = (value: unknown) => printable(String(value ?? "")).replace(/ {2,}/g, " ").trim();

const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615],
  [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce],
  [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0xa4cf], [0xa960, 0xa97c], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f], [0xff01, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x18cff], [0x1aff0, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f265], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb], [0x1f900, 0x1faff],
  [0x20000, 0x3fffd],
];
const JOINED = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const EMOJI_STYLE = 0xfe0f;
type Glyph = { text: string; width: number };

function glyphs(text: string): Glyph[] {
  const out: Glyph[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const joined = code >= 0x300 && JOINED.test(char);
    const last = out.at(-1);
    if (joined && last) {
      last.text += char;
      if (code === EMOJI_STYLE && last.width === 1) last.width = 2;
    } else out.push({ text: char, width: joined ? 0 : code >= 0x1100 && WIDE.some(([from, to]) => code >= from && code <= to) ? 2 : 1 });
  }
  return out;
}

export const cells = (text: string) => glyphs(text).reduce((sum, glyph) => sum + glyph.width, 0);

export function cut(text: string, room: number): string {
  let used = 0, kept = "";
  for (const glyph of glyphs(text)) {
    if (used + glyph.width > room) break;
    used += glyph.width;
    kept += glyph.text;
  }
  return kept;
}

export function tail(text: string, room: number): string {
  const all = glyphs(text);
  let used = 0, start = all.length;
  while (start > 0 && used + all[start - 1]!.width <= room) {
    start -= 1;
    used += all[start]!.width;
  }
  return all.slice(start).map(glyph => glyph.text).join("");
}

export function wrap(text: string, width: number, limit: number): string[] {
  const room = Math.max(1, width);
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    const next = current ? `${current} ${word}` : word;
    if (!current || cells(next) <= room) { current = next; continue; }
    lines.push(current);
    current = word;
  }
  if (current) lines.push(current);
  return lines.length > limit ? [...lines.slice(0, limit - 1), `${cut(lines[limit - 1]!, Math.max(0, room - 2))} …`] : lines;
}

export const spanWidth = (spans: readonly Span[]) => spans.reduce((sum, span) => sum + cells(span.text), 0);

export function createCanvas(width: number): Canvas {
  return { width: Math.max(1, Math.floor(width) || 80), rows: [] };
}

function rowAt(canvas: Canvas, y: number): Cell[] {
  while (canvas.rows.length <= y) canvas.rows.push([]);
  return canvas.rows[y]!;
}

export function put(canvas: Canvas, x: number, y: number, text: string, style: Style = {}, end = canvas.width): number {
  const limit = Math.min(end, canvas.width);
  if (x >= limit || !text) return x;
  const row = rowAt(canvas, y);
  const shown = x + cells(text) <= limit ? text : `${cut(text, limit - x - 1)}…`;
  let at = x;
  for (const glyph of glyphs(shown)) {
    if (glyph.width === 0) continue;
    if (at >= 0) {
      row[at] = { ...style, ch: glyph.text };
      if (glyph.width === 2) row[at + 1] = { ...style, ch: "" };
    }
    at += glyph.width;
  }
  return at;
}

export function write(canvas: Canvas, x: number, y: number, spans: readonly Span[], end = canvas.width): number {
  let at = x;
  for (const { text, ...style } of spans) {
    if (at >= Math.min(end, canvas.width)) break;
    at = put(canvas, at, y, text, style, end);
  }
  return at;
}

export function sprite(canvas: Canvas, x: number, y: number, grid: PixelGrid): void {
  for (let top = 0; top < grid.length; top += 2) {
    const row = rowAt(canvas, y + top / 2);
    const upper = grid[top]!, lower = grid[top + 1];
    for (let column = 0; column < upper.length; column += 1) {
      const at = x + column;
      if (at < 0 || at >= canvas.width) continue;
      const above = upper[column] ?? null, below = lower?.[column] ?? null;
      if (above && below) row[at] = { ch: "▀", fg: above, bg: below };
      else if (above) row[at] = { ch: "▀", fg: above };
      else if (below) row[at] = { ch: "▄", fg: below };
    }
  }
}

function ansi256([red, green, blue]: Rgb): number {
  if (red === green && green === blue) return red < 8 ? 16 : red > 248 ? 231 : Math.round(((red - 8) / 247) * 24) + 232;
  const step = (value: number) => Math.round((value / 255) * 5);
  return 16 + 36 * step(red) + 6 * step(green) + step(blue);
}

function codes(cell: Style, depth: ColorDepth): string {
  const tone = (color: Rgb, layer: 38 | 48) => (depth === "truecolor" ? `${layer};2;${color.join(";")}` : `${layer};5;${ansi256(color)}`);
  return [
    cell.bold ? "1" : "", cell.dim ? "2" : "", cell.underline ? "4" : "", cell.inverse ? "7" : "",
    cell.fg ? tone(cell.fg, 38) : "", cell.bg ? tone(cell.bg, 48) : "",
  ].filter(Boolean).join(";");
}

const empty = (cell: Cell | undefined) => !cell || (cell.ch.trim() === "" && !cell.bg && !cell.inverse && !cell.underline);

export function paint(rows: readonly (Cell[] | undefined)[], depth: ColorDepth): string[] {
  return Array.from(rows, (row = []) => {
    let last = row.length;
    while (last > 0 && empty(row[last - 1])) last -= 1;
    let out = "", open = "", run = "";
    const flush = () => {
      if (run) out += open ? `\x1b[${open}m${run}\x1b[0m` : run;
      run = "";
    };
    for (let x = 0; x < last; x += 1) {
      const cell = row[x];
      if (cell && cell.ch === "") continue;
      const next = cell && depth !== "none" ? codes(cell, depth) : "";
      if (next !== open) { flush(); open = next; }
      run += cell ? cell.ch : " ";
    }
    flush();
    return out;
  });
}

export function colorDepth(env: Record<string, string | undefined>, tty: boolean): ColorDepth {
  if (!tty || env.NO_COLOR || env.TERM === "dumb") return "none";
  return /^(?:truecolor|24bit)$/i.test(env.COLORTERM ?? "") ? "truecolor" : "256";
}
