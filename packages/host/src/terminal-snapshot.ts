import type { Terminal } from "@xterm/headless";
import serialize from "@xterm/addon-serialize";

const TRACKED_PRIVATE_MODES: ReadonlySet<number> = new Set([5, 12, 25, 1005, 1006, 1015]);
const SERIALIZED_PRIVATE_MODES: ReadonlySet<number> = new Set([1, 6, 7, 9, 45, 66, 1000, 1002, 1003, 1004, 1049, 2004]);

export class TerminalSnapshots {
  private readonly serializer = new serialize.SerializeAddon();
  private parser: "ground" | "escape" | "csi" | "osc" | "string" = "ground";
  private sequence = "";
  private stringEscape = false;
  private osc = "";
  private oscTruncated = false;
  private readonly titles = new Map<number, string>();
  private statefulOsc = false;
  private extendedSgr = false;
  private highSurrogate = false;
  private unsupported = new Set<string>();
  private modes = new Map<number, boolean>();
  private cursorStyle = "";

  constructor(private readonly terminal: Terminal) {
    terminal.loadAddon(this.serializer);
  }

  observe(data: string) {
    const len = data.length;
    if (len === 0) {
      this.highSurrogate = false;
      return;
    }
    const last = data.charCodeAt(len - 1);
    this.highSurrogate = last >= 0xd800 && last <= 0xdbff;
    for (let i = 0; i < len; i++) {
      const code = data.charCodeAt(i);
      if (this.parser === "ground" && ((code >= 0x20 && code < 0x7f) || code >= 0xa0)) continue;
      if (code === 0x18 || code === 0x1a) {
        this.parser = "ground";
        this.sequence = "";
        continue;
      }
      if (this.parser === "osc" || this.parser === "string") {
        if (code === 0x9c || (this.stringEscape && code === 0x5c) || (this.parser === "osc" && code === 7)) {
          if (this.parser === "osc") this.finishOsc();
          this.parser = "ground";
          this.stringEscape = false;
        } else {
          const isPair = code >= 0xd800 && code <= 0xdbff && i + 1 < len &&
            data.charCodeAt(i + 1) >= 0xdc00 && data.charCodeAt(i + 1) <= 0xdfff;
          if (this.parser === "osc") {
            if (this.stringEscape) this.statefulOsc = true;
            if (code !== 0x1b) {
              if (this.osc.length >= 4100) this.oscTruncated = true;
              else this.osc += isPair ? data.slice(i, i + 2) : data[i];
            }
          }
          if (isPair) i++;
          this.stringEscape = code === 0x1b;
        }
        continue;
      }
      if (code === 0x1b) {
        this.parser = "escape";
        this.sequence = "";
        continue;
      }
      if (code === 0x9b) { this.parser = "csi"; this.sequence = ""; continue; }
      if (code === 0x9d) { this.parser = "osc"; this.stringEscape = false; this.osc = ""; this.oscTruncated = false; continue; }
      if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
        this.parser = "string"; this.stringEscape = false;
        this.unsupported.add("terminal-string");
        continue;
      }
      if (code < 0x20 || code === 0x7f || this.parser === "ground") continue;
      if (this.parser === "escape" && !this.sequence) {
        if (code === 0x5b) { this.parser = "csi"; continue; }
        if (code === 0x5d) { this.parser = "osc"; this.stringEscape = false; this.osc = ""; this.oscTruncated = false; continue; }
        if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
          this.parser = "string"; this.stringEscape = false;
          this.unsupported.add("terminal-string");
          continue;
        }
      }
      const isPair = code >= 0xd800 && code <= 0xdbff && i + 1 < len &&
        data.charCodeAt(i + 1) >= 0xdc00 && data.charCodeAt(i + 1) <= 0xdfff;
      if (this.sequence.length <= 512) {
        this.sequence += isPair ? data.slice(i, i + 2) : data[i];
        if (this.sequence.length > 513) this.sequence = this.sequence.slice(0, 513);
      }
      if (isPair) i++;
      if (this.sequence.length > 512) this.unsupported.add("oversized-sequence");
      if (this.parser === "csi" && code >= 0x40 && code <= 0x7e) {
        this.csi(this.sequence);
        this.parser = "ground";
      } else if (this.parser === "escape" && code >= 0x30 && code <= 0x7e) {
        if (this.sequence === "c") {
          this.unsupported.clear(); this.modes.clear(); this.cursorStyle = "";
        } else if (this.sequence === "7" || this.sequence === "8" || this.sequence === "H" || this.sequence.length > 1) {
          this.unsupported.add("escape-state");
        }
        this.parser = "ground";
      }
    }
  }

  private finishOsc() {
    const match = /^(\d+);([\s\S]*)$/.exec(this.osc);
    const code = match ? Number(match[1]) : -1;
    const value = match?.[2] ?? "";
    if (!this.oscTruncated && value.length <= 4096 && !/[\x00-\x1f\x7f-\x9f]/.test(value)) {
      if (code === 0 || code === 1 || code === 2) {
        if (code === 0 || code === 1) this.titles.set(1, value);
        if (code === 0 || code === 2) this.titles.set(2, value);
        return;
      }
      if ((code === 4 && /^\d+;\?(?:;\d+;\?)*$/.test(value)) ||
          (code >= 10 && code <= 19 && /^\?(?:;\?)*$/.test(value)) ||
          (code === 9 && !/^\d+;/.test(value))) return;
    }
    this.statefulOsc = true;
  }

  private csi(sequence: string) {
    const final = sequence.at(-1);
    const params = sequence.slice(0, -1);
    if ((final === "h" || final === "l") && /^\?[\d;]+$/.test(params)) {
      const enabled = final === "h";
      for (const rawMode of params.slice(1).split(";")) {
        const mode = Number(rawMode);
        if (TRACKED_PRIVATE_MODES.has(mode)) this.modes.set(mode, enabled);
        else if (mode === 2026) {
          if (enabled) this.unsupported.add("synchronized-output");
          else this.unsupported.delete("synchronized-output");
        } else if (!SERIALIZED_PRIVATE_MODES.has(mode)) {
          this.unsupported.add("unknown-private-mode");
        }
      }
    } else if ((final === "h" || final === "l") && params !== "4") {
      this.unsupported.add("ansi-mode");
    } else if (final === "r" && /^[\d;]*$/.test(params)) {
      if (!params || params === `1;${this.terminal.rows}`) this.unsupported.delete("scroll-region");
      else this.unsupported.add("scroll-region");
    } else if (final === "s" || final === "u" || final === "g" || (final === "m" && params.startsWith(">"))) {
      this.unsupported.add("cursor-or-keyboard-state");
    } else if (final === "m") {
      this.sgr(params);
    } else if (final === "q" && /^\d* $/.test(params)) {
      this.cursorStyle = `\x1b[${sequence}`;
    }
  }

  private sgr(params: string) {
    const attributes = params.split(";");
    for (let i = 0; i < attributes.length; i++) {
      const [rawCode, underlineStyle] = attributes[i].split(":");
      const code = Number(rawCode);
      if (code === 21 || code === 58) {
        this.extendedSgr = true;
      } else if (code === 4 && underlineStyle !== undefined) {
        const style = Number(underlineStyle);
        if (style !== 0 && style !== 1) this.extendedSgr = true;
      } else if ((code === 38 || code === 48) && !attributes[i].includes(":")) {
        const count = attributes[i + 1] === "2" ? 4 : attributes[i + 1] === "5" ? 2 : 0;
        let invalid = !count || i + count >= attributes.length;
        if (!invalid) {
          for (let j = i + 1; j <= i + count; j++) {
            if (!/^\d*$/.test(attributes[j])) {
              invalid = true;
              break;
            }
          }
        }
        if (invalid) {
          this.extendedSgr = true;
          return;
        }
        i += count;
      }
    }
  }

  capture(): string {
    if (this.parser !== "ground" || this.highSurrogate)
      throw new Error("Terminal output ends inside an escape or Unicode sequence");
    if (this.unsupported.size || this.statefulOsc || this.extendedSgr || this.terminal.modes.originMode)
      throw new Error("Terminal state requires full replay");
    let ansi = "\x1bc" + this.serializer.serialize({ scrollback: 200 });
    for (const [mode, enabled] of this.modes) ansi += `\x1b[?${mode}${enabled ? "h" : "l"}`;
    ansi += this.cursorStyle;
    for (const [code, value] of this.titles) ansi += `\x1b]${code};${value}\x07`;
    if (Buffer.byteLength(ansi, "utf8") > 512 * 1024)
      throw new Error("Terminal snapshot exceeds its size limit");
    return ansi;
  }
}
