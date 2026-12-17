import {
  Attr,
  CellGrid,
  DEFAULT_COLOR,
  ansi16,
  ansi256,
  colorEquals,
  graphemeWidth,
  rgb,
  segmentGraphemes,
  type Color,
} from "../render/cell.js";

export interface VirtualCell {
  grapheme: string;
  width: 0 | 1 | 2;
  fg: Color;
  bg: Color;
  attrs: number;
  linkUrl: string;
}

type ParserState = "ground" | "esc" | "csi" | "osc" | "osc-esc";

export class VirtualTerminal {
  private _width: number;
  private _height: number;
  private cells: VirtualCell[] = [];
  private parser: ParserState = "ground";
  private csiParams = "";
  private oscBuffer = "";
  private textBuffer = "";
  private pendingHighSurrogate = "";

  cursorX = 0;
  cursorY = 0;
  cursorVisible = true;
  currentFg: Color = DEFAULT_COLOR;
  currentBg: Color = DEFAULT_COLOR;
  currentAttrs = 0;
  currentLinkUrl = "";

  syncActive = false;
  syncFramesCount = 0;
  unbalancedSyncCount = 0;
  bytesReceived = 0;
  cupCount = 0;
  sgrCount = 0;
  osc8Count = 0;
  readonly privateModes = new Map<number, boolean>();

  constructor(width: number, height: number) {
    this._width = Math.max(0, Math.trunc(width));
    this._height = Math.max(0, Math.trunc(height));
    this.allocate();
  }

  get width(): number {
    return this._width;
  }

  get height(): number {
    return this._height;
  }

  private allocate(): void {
    const total = this._width * this._height;
    this.cells = new Array<VirtualCell>(total);
    for (let i = 0; i < total; i += 1) {
      this.cells[i] = {
        grapheme: " ",
        width: 1,
        fg: DEFAULT_COLOR,
        bg: DEFAULT_COLOR,
        attrs: 0,
        linkUrl: "",
      };
    }
  }

  reset(): void {
    this.allocate();
    this.parser = "ground";
    this.csiParams = "";
    this.oscBuffer = "";
    this.textBuffer = "";
    this.pendingHighSurrogate = "";
    this.cursorX = 0;
    this.cursorY = 0;
    this.cursorVisible = true;
    this.currentFg = DEFAULT_COLOR;
    this.currentBg = DEFAULT_COLOR;
    this.currentAttrs = 0;
    this.currentLinkUrl = "";
    this.syncActive = false;
    this.syncFramesCount = 0;
    this.unbalancedSyncCount = 0;
    this.bytesReceived = 0;
    this.cupCount = 0;
    this.sgrCount = 0;
    this.osc8Count = 0;
    this.privateModes.clear();
  }

  resize(width: number, height: number): void {
    this._width = Math.max(0, Math.trunc(width));
    this._height = Math.max(0, Math.trunc(height));
    this.allocate();
    this.cursorX = Math.min(this.cursorX, Math.max(0, this._width - 1));
    this.cursorY = Math.min(this.cursorY, Math.max(0, this._height - 1));
  }

  getCell(x: number, y: number): VirtualCell | undefined {
    if (x < 0 || y < 0 || x >= this._width || y >= this._height) return undefined;
    return this.cells[y * this._width + x];
  }

  line(y: number): string {
    if (y < 0 || y >= this._height) return "";
    let out = "";
    const rowStart = y * this._width;
    for (let x = 0; x < this._width; x += 1) {
      const cell = this.cells[rowStart + x];
      if (cell.width === 0) continue;
      out += cell.grapheme;
    }
    return out;
  }

  lines(): string[] {
    const out: string[] = [];
    for (let y = 0; y < this._height; y += 1) {
      out.push(this.line(y));
    }
    return out;
  }

  text(): string {
    return this.lines().join("\n");
  }

  private clearOverlappingWide(x: number, y: number): void {
    if (x < 0 || y < 0 || x >= this._width || y >= this._height) return;
    const idx = y * this._width + x;
    const existing = this.cells[idx];
    if (existing.width === 0 && x > 0) {
      const lead = this.cells[idx - 1];
      lead.grapheme = " ";
      lead.width = 1;
      lead.linkUrl = "";
    } else if (existing.width === 2 && x + 1 < this._width) {
      const trail = this.cells[idx + 1];
      trail.grapheme = " ";
      trail.width = 1;
      trail.linkUrl = "";
    }
  }

  private writeGrapheme(grapheme: string): void {
    if (this._width === 0 || this._height === 0) return;
    const w = graphemeWidth(grapheme);
    if (w === 0) return;
    if (this.cursorY < 0 || this.cursorY >= this._height) return;
    if (this.cursorX < 0 || this.cursorX >= this._width) return;

    if (w === 2) {
      if (this.cursorX + 1 >= this._width) {
        this.clearOverlappingWide(this.cursorX, this.cursorY);
        const cell = this.cells[this.cursorY * this._width + this.cursorX];
        cell.grapheme = " ";
        cell.width = 1;
        cell.fg = this.currentFg;
        cell.bg = this.currentBg;
        cell.attrs = this.currentAttrs;
        cell.linkUrl = this.currentLinkUrl;
        this.cursorX = this._width;
        return;
      }
      this.clearOverlappingWide(this.cursorX, this.cursorY);
      this.clearOverlappingWide(this.cursorX + 1, this.cursorY);
      const lead = this.cells[this.cursorY * this._width + this.cursorX];
      lead.grapheme = grapheme;
      lead.width = 2;
      lead.fg = this.currentFg;
      lead.bg = this.currentBg;
      lead.attrs = this.currentAttrs;
      lead.linkUrl = this.currentLinkUrl;
      const trail = this.cells[this.cursorY * this._width + this.cursorX + 1];
      trail.grapheme = "";
      trail.width = 0;
      trail.fg = this.currentFg;
      trail.bg = this.currentBg;
      trail.attrs = this.currentAttrs;
      trail.linkUrl = this.currentLinkUrl;
      this.cursorX += 2;
      return;
    }

    this.clearOverlappingWide(this.cursorX, this.cursorY);
    const cell = this.cells[this.cursorY * this._width + this.cursorX];
    cell.grapheme = grapheme;
    cell.width = 1;
    cell.fg = this.currentFg;
    cell.bg = this.currentBg;
    cell.attrs = this.currentAttrs;
    cell.linkUrl = this.currentLinkUrl;
    this.cursorX += 1;
  }

  private flushText(): void {
    if (this.textBuffer.length === 0) return;
    const content = this.textBuffer;
    this.textBuffer = "";
    for (const g of segmentGraphemes(content)) {
      this.writeGrapheme(g);
    }
  }

  private clearCellAt(x: number, y: number): void {
    const cell = this.cells[y * this._width + x];
    cell.grapheme = " ";
    cell.width = 1;
    cell.fg = this.currentFg;
    cell.bg = this.currentBg;
    cell.attrs = this.currentAttrs;
    cell.linkUrl = "";
  }

  private applySgr(raw: string): void {
    this.sgrCount += 1;
    const tokens = raw.length === 0 ? ["0"] : raw.split(";");
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes(":")) {
        const sub = token.split(":").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
        if ((sub[0] === 38 || sub[0] === 48) && sub[1] === 2) {
          const offset = sub.length >= 6 ? 3 : 2;
          const color = rgb(sub[offset] ?? 0, sub[offset + 1] ?? 0, sub[offset + 2] ?? 0);
          if (sub[0] === 38) this.currentFg = color;
          else this.currentBg = color;
        } else if ((sub[0] === 38 || sub[0] === 48) && sub[1] === 5 && sub.length >= 3) {
          const color = ansi256(sub[2]);
          if (sub[0] === 38) this.currentFg = color;
          else this.currentBg = color;
        }
        continue;
      }

      const code = token === "" ? 0 : Number.parseInt(token, 10);
      if (Number.isNaN(code)) continue;

      if (code === 0) {
        this.currentFg = DEFAULT_COLOR;
        this.currentBg = DEFAULT_COLOR;
        this.currentAttrs = 0;
      } else if (code === 1) {
        this.currentAttrs |= Attr.Bold;
      } else if (code === 2) {
        this.currentAttrs |= Attr.Dim;
      } else if (code === 3) {
        this.currentAttrs |= Attr.Italic;
      } else if (code === 4) {
        this.currentAttrs |= Attr.Underline;
      } else if (code === 7) {
        this.currentAttrs |= Attr.Inverse;
      } else if (code === 9) {
        this.currentAttrs |= Attr.Strikethrough;
      } else if (code === 22) {
        this.currentAttrs &= ~(Attr.Bold | Attr.Dim);
      } else if (code === 23) {
        this.currentAttrs &= ~Attr.Italic;
      } else if (code === 24) {
        this.currentAttrs &= ~Attr.Underline;
      } else if (code === 27) {
        this.currentAttrs &= ~Attr.Inverse;
      } else if (code === 29) {
        this.currentAttrs &= ~Attr.Strikethrough;
      } else if (code >= 30 && code <= 37) {
        this.currentFg = ansi16(code - 30);
      } else if (code === 39) {
        this.currentFg = DEFAULT_COLOR;
      } else if (code >= 40 && code <= 47) {
        this.currentBg = ansi16(code - 40);
      } else if (code === 49) {
        this.currentBg = DEFAULT_COLOR;
      } else if (code >= 90 && code <= 97) {
        this.currentFg = ansi16(code - 90 + 8);
      } else if (code >= 100 && code <= 107) {
        this.currentBg = ansi16(code - 100 + 8);
      } else if (code === 38 || code === 48) {
        const mode = Number.parseInt(tokens[i + 1] ?? "", 10);
        if (mode === 5 && i + 2 < tokens.length) {
          const idx = Number.parseInt(tokens[i + 2], 10);
          if (!Number.isNaN(idx)) {
            const color = ansi256(idx);
            if (code === 38) this.currentFg = color;
            else this.currentBg = color;
          }
          i += 2;
        } else if (mode === 2 && i + 4 < tokens.length) {
          const r = Number.parseInt(tokens[i + 2], 10);
          const g = Number.parseInt(tokens[i + 3], 10);
          const b = Number.parseInt(tokens[i + 4], 10);
          if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
            const color = rgb(r, g, b);
            if (code === 38) this.currentFg = color;
            else this.currentBg = color;
          }
          i += 4;
        }
      }
    }
  }

  private applyCsi(params: string, finalByte: string): void {
    if ((finalByte === "h" || finalByte === "l") && params.startsWith("?")) {
      const enabled = finalByte === "h";
      for (const rawMode of params.slice(1).split(";")) {
        const mode = Number.parseInt(rawMode, 10);
        if (Number.isNaN(mode)) continue;
        this.privateModes.set(mode, enabled);
        if (mode === 2026) {
          if (enabled) {
            if (this.syncActive) this.unbalancedSyncCount += 1;
            this.syncActive = true;
          } else {
            if (this.syncActive) {
              this.syncActive = false;
              this.syncFramesCount += 1;
            } else {
              this.unbalancedSyncCount += 1;
            }
          }
        } else if (mode === 25) {
          this.cursorVisible = enabled;
        }
      }
      return;
    }

    if (finalByte === "m") {
      this.applySgr(params);
      return;
    }

    if (finalByte === "H" || finalByte === "f") {
      this.cupCount += 1;
      const parts = params.split(";");
      const row = Math.max(1, Number.parseInt(parts[0] || "1", 10) || 1);
      const col = Math.max(1, Number.parseInt(parts[1] || "1", 10) || 1);
      this.cursorY = Math.min(Math.max(0, this._height - 1), row - 1);
      this.cursorX = Math.min(Math.max(0, this._width - 1), col - 1);
      return;
    }

    const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
    if (finalByte === "A") {
      this.cursorY = Math.max(0, this.cursorY - n);
    } else if (finalByte === "B") {
      this.cursorY = Math.min(Math.max(0, this._height - 1), this.cursorY + n);
    } else if (finalByte === "C") {
      this.cursorX = Math.min(Math.max(0, this._width - 1), this.cursorX + n);
    } else if (finalByte === "D") {
      this.cursorX = Math.max(0, this.cursorX - n);
    } else if (finalByte === "G") {
      this.cursorX = Math.min(Math.max(0, this._width - 1), n - 1);
    } else if (finalByte === "d") {
      this.cursorY = Math.min(Math.max(0, this._height - 1), n - 1);
    } else if (finalByte === "J") {
      const mode = Number.parseInt(params || "0", 10) || 0;
      if (mode === 2) {
        for (let y = 0; y < this._height; y += 1) {
          for (let x = 0; x < this._width; x += 1) {
            this.clearCellAt(x, y);
          }
        }
      } else if (mode === 0) {
        for (let y = this.cursorY; y < this._height; y += 1) {
          const startX = y === this.cursorY ? this.cursorX : 0;
          for (let x = startX; x < this._width; x += 1) {
            this.clearCellAt(x, y);
          }
        }
      }
    } else if (finalByte === "K") {
      const mode = Number.parseInt(params || "0", 10) || 0;
      if (this.cursorY >= 0 && this.cursorY < this._height) {
        const startX = mode === 2 ? 0 : this.cursorX;
        const endX = mode === 1 ? this.cursorX + 1 : this._width;
        for (let x = Math.max(0, startX); x < Math.min(this._width, endX); x += 1) {
          this.clearCellAt(x, this.cursorY);
        }
      }
    }
  }

  private applyOsc(payload: string): void {
    if (!payload.startsWith("8;")) return;
    const secondSemi = payload.indexOf(";", 2);
    if (secondSemi === -1) return;
    this.osc8Count += 1;
    this.currentLinkUrl = payload.slice(secondSemi + 1);
  }

  feed(chunk: string): void {
    if (chunk.length === 0) return;
    this.bytesReceived += Buffer.byteLength(chunk, "utf8");
    const input = this.pendingHighSurrogate + chunk;
    this.pendingHighSurrogate = "";
    let len = input.length;

    if (len > 0) {
      const lastCode = input.charCodeAt(len - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        this.pendingHighSurrogate = input[len - 1];
        len -= 1;
      }
    }

    for (let i = 0; i < len; i += 1) {
      const ch = input[i];
      const code = input.charCodeAt(i);

      if (this.parser === "ground") {
        if (code === 0x1b) {
          this.flushText();
          this.parser = "esc";
          continue;
        }
        if (code === 0x0d) {
          this.flushText();
          this.cursorX = 0;
          continue;
        }
        if (code === 0x0a) {
          this.flushText();
          this.cursorY = Math.min(Math.max(0, this._height - 1), this.cursorY + 1);
          continue;
        }
        if (code === 0x08) {
          this.flushText();
          this.cursorX = Math.max(0, this.cursorX - 1);
          continue;
        }
        if (code < 0x20 || code === 0x7f) {
          this.flushText();
          continue;
        }
        this.textBuffer += ch;
        continue;
      }

      if (this.parser === "esc") {
        if (ch === "[") {
          this.parser = "csi";
          this.csiParams = "";
        } else if (ch === "]") {
          this.parser = "osc";
          this.oscBuffer = "";
        } else if (ch === "c") {
          this.allocate();
          this.cursorX = 0;
          this.cursorY = 0;
          this.currentFg = DEFAULT_COLOR;
          this.currentBg = DEFAULT_COLOR;
          this.currentAttrs = 0;
          this.currentLinkUrl = "";
          this.parser = "ground";
        } else {
          this.parser = "ground";
        }
        continue;
      }

      if (this.parser === "csi") {
        if (code >= 0x40 && code <= 0x7e) {
          this.applyCsi(this.csiParams, ch);
          this.csiParams = "";
          this.parser = "ground";
        } else {
          this.csiParams += ch;
        }
        continue;
      }

      if (this.parser === "osc") {
        if (code === 0x07) {
          this.applyOsc(this.oscBuffer);
          this.oscBuffer = "";
          this.parser = "ground";
        } else if (code === 0x1b) {
          this.parser = "osc-esc";
        } else {
          this.oscBuffer += ch;
        }
        continue;
      }

      if (this.parser === "osc-esc") {
        if (ch === "\\") {
          this.applyOsc(this.oscBuffer);
          this.oscBuffer = "";
          this.parser = "ground";
        } else {
          this.oscBuffer += "\x1b" + ch;
          this.parser = "osc";
        }
      }
    }

    if (this.parser === "ground") {
      this.flushText();
    }
  }

  diffAgainstGrid(grid: CellGrid, options?: { readonly ignoreColors?: boolean }): string[] {
    const mismatches: string[] = [];
    if (grid.width !== this._width || grid.height !== this._height) {
      mismatches.push(
        `size mismatch: grid=${grid.width}x${grid.height} terminal=${this._width}x${this._height}`,
      );
      return mismatches;
    }

    for (let y = 0; y < this._height; y += 1) {
      for (let x = 0; x < this._width; x += 1) {
        const expected = grid.getCell(x, y)!;
        const actual = this.getCell(x, y)!;
        const expectedLink = expected.linkId === 0 ? "" : grid.getLink(expected.linkId) ?? "";

        if (actual.grapheme !== expected.grapheme || actual.width !== expected.width) {
          mismatches.push(
            `(${x},${y}) glyph mismatch: expected=${JSON.stringify(expected.grapheme)}(w=${expected.width}) actual=${JSON.stringify(actual.grapheme)}(w=${actual.width})`,
          );
          if (mismatches.length >= 20) return mismatches;
          continue;
        }
        if (actual.attrs !== expected.attrs) {
          mismatches.push(
            `(${x},${y}) attrs mismatch: expected=${expected.attrs} actual=${actual.attrs}`,
          );
          if (mismatches.length >= 20) return mismatches;
          continue;
        }
        if (!options?.ignoreColors) {
          if (!colorEquals(actual.fg, expected.fg) || !colorEquals(actual.bg, expected.bg)) {
            mismatches.push(
              `(${x},${y}) color mismatch: expected fg=${JSON.stringify(expected.fg)} bg=${JSON.stringify(expected.bg)} actual fg=${JSON.stringify(actual.fg)} bg=${JSON.stringify(actual.bg)}`,
            );
            if (mismatches.length >= 20) return mismatches;
            continue;
          }
        }
        if (actual.linkUrl !== expectedLink) {
          mismatches.push(
            `(${x},${y}) link mismatch: expected=${JSON.stringify(expectedLink)} actual=${JSON.stringify(actual.linkUrl)}`,
          );
          if (mismatches.length >= 20) return mismatches;
        }
      }
    }

    return mismatches;
  }
}
