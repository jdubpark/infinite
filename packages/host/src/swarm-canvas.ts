import type { PixelGrid, Rgb } from "@infinite/attention/swarm";

export type ColorDepth = "none" | "256" | "truecolor";
export type Style = { fg?: Rgb; bg?: Rgb; bold?: boolean; dim?: boolean; underline?: boolean; inverse?: boolean };
export type Span = Style & { text: string };
export type Cell = Style & { ch: string };
export type Canvas = { width: number; rows: Cell[][] };

export const clean = (value: unknown) => String(value ?? "")
  .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
  .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ")
  .replace(/ {2,}/g, " ")
  .trim();

function cellWidth(code: number): number {
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || (code >= 0xfe00 && code <= 0xfe0f)) return 0;
  if ((code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)) return 2;
  return 1;
}

export function cells(text: string): number {
  let total = 0;
  for (const char of text) total += cellWidth(char.codePointAt(0)!);
  return total;
}

export function cut(text: string, room: number): string {
  let used = 0, kept = "";
  for (const char of text) {
    const next = cellWidth(char.codePointAt(0)!);
    if (used + next > room) break;
    used += next;
    kept += char;
  }
  return kept;
}

export function tail(text: string, room: number): string {
  const chars = Array.from(text);
  let used = 0, start = chars.length;
  while (start > 0 && used + cellWidth(chars[start - 1]!.codePointAt(0)!) <= room) {
    start -= 1;
    used += cellWidth(chars[start]!.codePointAt(0)!);
  }
  return chars.slice(start).join("");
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
  for (const char of shown) {
    const size = cellWidth(char.codePointAt(0)!);
    if (size === 0) {
      const before = row[at - 1];
      if (before?.ch) before.ch += char;
      continue;
    }
    if (at >= 0) {
      row[at] = { ...style, ch: char };
      if (size === 2) row[at + 1] = { ...style, ch: "" };
    }
    at += size;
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

export function paint(rows: readonly Cell[][], depth: ColorDepth): string[] {
  return rows.map(row => {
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
