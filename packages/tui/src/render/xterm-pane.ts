import headless from "@xterm/headless";
import type { IBufferCell, Terminal } from "@xterm/headless";
import {
  Attr,
  CellGrid,
  DEFAULT_STYLE,
  ansi16,
  ansi256,
  createStyle,
  fillRect,
  mergeStyle,
  rgb,
  type Color,
  type Rect,
  type Style,
} from "./cell.js";

export interface XtermPaneOptions {
  readonly cols: number;
  readonly rows: number;
  readonly scrollback?: number;
}

export interface XtermBlitOptions {
  readonly scrollOffset?: number;
  readonly defaultStyle?: Style;
  readonly showCursor?: boolean;
  readonly cursorStyle?: Style;
}

function extractFgColor(cell: IBufferCell, fallback: Color): Color {
  if (cell.isFgDefault()) return fallback;
  if (cell.isFgRGB()) {
    const value = cell.getFgColor();
    return rgb((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
  }
  if (cell.isFgPalette()) {
    const index = cell.getFgColor();
    return index < 16 ? ansi16(index) : ansi256(index);
  }
  return fallback;
}

function extractBgColor(cell: IBufferCell, fallback: Color): Color {
  if (cell.isBgDefault()) return fallback;
  if (cell.isBgRGB()) {
    const value = cell.getBgColor();
    return rgb((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff);
  }
  if (cell.isBgPalette()) {
    const index = cell.getBgColor();
    return index < 16 ? ansi16(index) : ansi256(index);
  }
  return fallback;
}

function extractAttrs(cell: IBufferCell): number {
  let attrs = Attr.None;
  if (cell.isBold()) attrs |= Attr.Bold;
  if (cell.isDim()) attrs |= Attr.Dim;
  if (cell.isItalic()) attrs |= Attr.Italic;
  if (cell.isUnderline()) attrs |= Attr.Underline;
  if (cell.isInverse()) attrs |= Attr.Inverse;
  if (cell.isStrikethrough()) attrs |= Attr.Strikethrough;
  return attrs;
}

export class XtermPane {
  private readonly terminal: Terminal;
  private disposed = false;

  constructor(options: XtermPaneOptions) {
    const cols = Math.max(1, Math.trunc(options.cols));
    const rows = Math.max(1, Math.trunc(options.rows));
    const scrollback = Math.max(0, Math.trunc(options.scrollback ?? 1000));
    this.terminal = new headless.Terminal({
      cols,
      rows,
      scrollback,
      allowProposedApi: true,
    });
  }

  get cols(): number {
    return this.terminal.cols;
  }

  get rows(): number {
    return this.terminal.rows;
  }

  get cursor(): { readonly x: number; readonly y: number } {
    const active = this.terminal.buffer.active;
    return { x: active.cursorX, y: active.cursorY };
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) return;
    const nextCols = Math.max(1, Math.trunc(cols));
    const nextRows = Math.max(1, Math.trunc(rows));
    if (nextCols === this.terminal.cols && nextRows === this.terminal.rows) return;
    this.terminal.resize(nextCols, nextRows);
  }

  reset(): void {
    if (this.disposed) return;
    this.terminal.reset();
  }

  async write(chunk: string): Promise<void> {
    if (this.disposed || chunk.length === 0) return;
    await new Promise<void>((resolve) => {
      this.terminal.write(chunk, resolve);
    });
  }

  async writeSnapshot(snapshot: string, cols?: number, rows?: number): Promise<void> {
    if (this.disposed) return;
    if (cols !== undefined && rows !== undefined) {
      this.resize(cols, rows);
    }
    this.terminal.reset();
    await this.write(snapshot);
  }

  blit(grid: CellGrid, rect: Rect, options?: XtermBlitOptions): void {
    if (this.disposed || rect.width <= 0 || rect.height <= 0) return;
    const baseStyle = options?.defaultStyle ?? DEFAULT_STYLE;
    fillRect(grid, rect, baseStyle);

    const buffer = this.terminal.buffer.active;
    const scrollOffset = Math.max(0, Math.trunc(options?.scrollOffset ?? 0));
    const startLine = Math.max(0, buffer.baseY - scrollOffset);
    const maxRows = Math.min(rect.height, this.terminal.rows);
    const maxCols = Math.min(rect.width, this.terminal.cols);
    const scratch = buffer.getNullCell();

    for (let r = 0; r < maxRows; r += 1) {
      const line = buffer.getLine(startLine + r);
      if (!line) continue;
      const targetY = rect.y + r;
      if (targetY < 0 || targetY >= grid.height) continue;

      for (let c = 0; c < maxCols; c += 1) {
        const cell = line.getCell(c, scratch);
        if (!cell) continue;
        const cellWidth = cell.getWidth();
        if (cellWidth === 0) continue;

        const fg = extractFgColor(cell, baseStyle.fg);
        const bg = extractBgColor(cell, baseStyle.bg);
        const attrs = extractAttrs(cell);
        const style = createStyle({ fg, bg, attrs, linkId: 0 });
        const raw = cell.isInvisible() ? " " : cell.getChars();
        const glyph = raw.length > 0 ? raw : " ";
        const targetX = rect.x + c;

        if (cellWidth === 2 && c + 1 >= maxCols) {
          grid.setCell(targetX, targetY, " ", 1, style);
        } else {
          grid.setCell(targetX, targetY, glyph, cellWidth === 2 ? 2 : 1, style);
        }
      }
    }

    if (options?.showCursor && scrollOffset === 0) {
      const cx = buffer.cursorX;
      const cy = buffer.cursorY;
      if (cx >= 0 && cx < maxCols && cy >= 0 && cy < maxRows) {
        const gx = rect.x + cx;
        const gy = rect.y + cy;
        const current = grid.getCell(gx, gy);
        if (current) {
          const style = options.cursorStyle ?? mergeStyle(
            createStyle({ fg: current.fg, bg: current.bg, attrs: current.attrs }),
            { attrs: current.attrs | Attr.Inverse },
          );
          const glyph = current.width === 0 ? " " : current.grapheme;
          const width = current.width === 2 && cx + 1 < maxCols ? 2 : 1;
          grid.setCell(gx, gy, glyph, width, style);
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
  }
}
