import { StringDecoder } from "node:string_decoder";
import type { TuiInputToken, TuiKeyName } from "./tui-types.js";

const escape = "\x1b";
const pasteStart = "[200~";
const pasteEnd = "\x1b[201~";
export const MAX_BRACKETED_PASTE_BYTES = 512_000;

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

const singleKeys = new Map<string, TuiKeyName>([
  ["\x01", "home"], ["\x05", "end"], ["\x08", "backspace"], ["\x7f", "backspace"],
  ["\r", "enter"], ["\n", "enter"], ["\t", "tab"],
  ["\x03", "ctrl-c"], ["\x04", "ctrl-d"], ["\x0e", "ctrl-n"], ["\x14", "ctrl-t"],
  ["\x10", "ctrl-p"], ["\x0c", "ctrl-l"], ["\x15", "ctrl-u"], ["\x0b", "ctrl-k"],
  ["\x17", "ctrl-w"], ["\x12", "ctrl-r"],
]);

const altKeys = new Map<string, TuiKeyName>([
  ["\r", "newline"], ["\n", "newline"], ["i", "ctrl-i"], ["b", "word-left"], ["f", "word-right"],
  ["s", "alt-s"], ["S", "alt-s"], ["j", "alt-j"], ["J", "alt-j"],
]);

const sequenceKeys = new Map<string, TuiKeyName>([
  ["[13;2u", "newline"], ["[13;3u", "newline"], ["[13;5u", "newline"],
  ["[27;2;13~", "newline"], ["[27;3;13~", "newline"], ["[27;5;13~", "newline"],
  ["[Z", "shift-tab"], ["[105;5u", "ctrl-i"], ["[115;3u", "alt-s"], ["[83;3u", "alt-s"],
  ["[106;3u", "alt-j"], ["[74;3u", "alt-j"], ["[3~", "delete"],
  ["[A", "up"], ["OA", "up"], ["[B", "down"], ["OB", "down"],
  ["[C", "right"], ["OC", "right"], ["[D", "left"], ["OD", "left"],
  ["[1;3D", "word-left"], ["[1;5D", "word-left"], ["[1;3C", "word-right"], ["[1;5C", "word-right"],
  ["[H", "home"], ["OH", "home"], ["[1~", "home"],
  ["[F", "end"], ["OF", "end"], ["[4~", "end"], ["[5~", "page-up"], ["[6~", "page-down"],
]);

const sequencePrefixes = new Set<string>();
for (const sequence of [...sequenceKeys.keys(), pasteStart, pasteEnd.slice(1)]) {
  for (let length = 1; length < sequence.length; length++) sequencePrefixes.add(sequence.slice(0, length));
}

function createInputDecoder() {
  const utf8 = new StringDecoder("utf8");
  let continuations = 0;
  return (chunk: string | Buffer): string => {
    if (typeof chunk === "string") {
      if (!chunk) return "";
      continuations = 0;
      return utf8.end() + chunk;
    }
    let decoded = "";
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (continuations && byte >= 0x80 && byte <= 0xbf) {
        continuations--;
        continue;
      }
      continuations = 0;
      if (byte >= 0xc2 && byte <= 0xdf) continuations = 1;
      else if (byte >= 0xe0 && byte <= 0xef) continuations = 2;
      else if (byte >= 0xf0 && byte <= 0xf4) continuations = 3;
      else if (byte >= 0x80 && byte <= 0x9f) {
        decoded += utf8.write(chunk.subarray(start, i)) + String.fromCharCode(byte);
        start = i + 1;
      }
    }
    return decoded + utf8.write(chunk.subarray(start));
  };
}

export interface TuiInputParser {
  (chunk: string | Buffer): TuiInputToken[];
  flush: () => TuiInputToken[];
  hasPendingEscape: () => boolean;
}

export function createTuiInputParser(): TuiInputParser {
  const decode = createInputDecoder();
  let pendingEscape = false;
  let sequencePrefix: string | null = null;
  let inOsc = false;
  let oscEscape = false;
  let inPaste = false;
  let pasteBuffer = "";
  let pasteBytes = 0;
  let pasteOverflowed = false;
  let pasteEndPrefix = "";
  let afterCr = false;

  const parse = ((chunk: string | Buffer): TuiInputToken[] => {
    const decoded = decode(chunk);
    if (!decoded && !pendingEscape && !pasteEndPrefix) return [];
    const lead = pendingEscape ? escape : "";
    pendingEscape = false;
    const source = lead + pasteEndPrefix + decoded;
    pasteEndPrefix = "";
    const tokens: TuiInputToken[] = [];
    let text = "";
    function flushText() {
      if (text) tokens.push({ type: "text", text, pasted: false });
      text = "";
    }
    function flushPaste() {
      if (pasteBuffer) tokens.push({ type: "text", text: pasteBuffer, pasted: true });
      pasteBuffer = "";
      pasteBytes = 0;
    }
    function appendPasteGlyph(glyph: string, byteCost: number) {
      if (pasteOverflowed) return;
      if (pasteBytes + byteCost > MAX_BRACKETED_PASTE_BYTES) {
        pasteOverflowed = true;
        pasteBuffer = "";
        pasteBytes = 0;
        tokens.push({
          type: "paste-error",
          message: `Bracketed paste exceeded ${MAX_BRACKETED_PASTE_BYTES} UTF-8 bytes; overflow discarded.`,
        });
        return;
      }
      pasteBuffer += glyph;
      pasteBytes += byteCost;
    }
    function emitKey(key: TuiKeyName) {
      flushText();
      tokens.push({ type: "key", key });
    }

    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (afterCr) {
        afterCr = false;
        if (char === "\n") continue;
      }
      if (inPaste) {
        if (char === escape) {
          if (source.startsWith(pasteEnd, i)) {
            if (!pasteOverflowed) flushPaste();
            pasteBuffer = "";
            pasteBytes = 0;
            pasteOverflowed = false;
            inPaste = false;
            afterCr = false;
            i += pasteEnd.length - 1;
          } else if (source.length - i < pasteEnd.length && pasteEnd.startsWith(source.slice(i))) {
            pasteEndPrefix = source.slice(i);
            break;
          }
        } else if (pasteOverflowed) {
          const nextEsc = source.indexOf(escape, i);
          if (nextEsc === -1) break;
          i = nextEsc - 1;
        } else if (char === "\r" || char === "\n") {
          appendPasteGlyph("\n", 1);
          afterCr = char === "\r";
        } else if (char === "\t") {
          appendPasteGlyph("\t", 1);
        } else {
          const codePoint = source.codePointAt(i)!;
          const unitLen = codePoint > 0xffff ? 2 : 1;
          const glyph = source.slice(i, i + unitLen);
          if (unitLen === 2) i += 1;
          if (codePoint >= 0x20 && (codePoint < 0x7f || codePoint > 0x9f)) {
            appendPasteGlyph(glyph, utf8CodePointBytes(codePoint));
          }
        }
        continue;
      }
      if (inOsc) {
        if (char === "\x07" || char === "\x9c" || (oscEscape && char === "\\")) inOsc = false;
        oscEscape = char === escape;
        continue;
      }
      if (sequencePrefix !== null) {
        if (char >= " " && char <= "?") {
          const prefix: string = sequencePrefix + char;
          sequencePrefix = sequencePrefixes.has(prefix) ? prefix : "";
          continue;
        }
        const sequence: string = sequencePrefix + char;
        sequencePrefix = null;
        if (char >= "@" && char <= "~") {
          if (sequence === pasteStart) {
            flushText();
            inPaste = true;
            pasteBuffer = "";
            pasteBytes = 0;
            pasteOverflowed = false;
          } else {
            const key = sequenceKeys.get(sequence);
            if (key) emitKey(key);
          }
          continue;
        }
      }
      if (char === "\x9b") {
        sequencePrefix = "";
        continue;
      }
      if (char === "\x9d") {
        inOsc = true;
        oscEscape = false;
        continue;
      }
      if (char === escape) {
        if (i === source.length - 1) {
          flushText();
          pendingEscape = true;
          break;
        }
        const next = source[i + 1];
        if (next === "[" || next === "O") {
          sequencePrefix = next;
          i++;
        } else if (next === "]") {
          inOsc = true;
          oscEscape = false;
          i++;
        } else {
          const key = altKeys.get(next);
          emitKey(key ?? "escape");
          if (key) {
            afterCr = next === "\r";
            i++;
          }
        }
        continue;
      }
      const key = singleKeys.get(char);
      if (key) {
        emitKey(key);
        afterCr = char === "\r";
      } else if (char >= " " && (char < "\x7f" || char > "\x9f")) {
        text += char;
      }
    }
    flushText();
    return tokens;
  }) as TuiInputParser;

  parse.flush = () => {
    if (!pendingEscape) return [];
    pendingEscape = false;
    return [{ type: "key", key: "escape" }];
  };
  parse.hasPendingEscape = () => pendingEscape;
  return parse;
}

export function parseTuiInputChunk(chunk: string | Buffer): TuiInputToken[] {
  const parser = createTuiInputParser();
  return [...parser(chunk), ...parser.flush()];
}
