import { StringDecoder } from "node:string_decoder";
import type {
  InputEvent,
  KeyEvent,
  KeyModifiers,
  KeyName,
  KeyProtocol,
  MouseAction,
  MouseButton,
  MouseEvent,
} from "./types.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_CSI_LENGTH = 64;
const MAX_OSC_LENGTH = 512;

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const CSI_FINAL_KEY_MAP: Record<string, KeyName> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

const SS3_KEY_MAP: Record<string, KeyName> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  M: "enter",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};

const TILDE_KEY_MAP: Record<number, KeyName> = {
  1: "home",
  2: "insert",
  3: "delete",
  4: "end",
  5: "pageup",
  6: "pagedown",
  7: "home",
  8: "end",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
};

const KITTY_FUNCTIONAL_CODEPOINTS: Record<number, KeyName> = {
  57344: "escape",
  57345: "enter",
  57346: "tab",
  57347: "backspace",
  57348: "insert",
  57349: "delete",
  57350: "left",
  57351: "right",
  57352: "up",
  57353: "down",
  57354: "pageup",
  57355: "pagedown",
  57356: "home",
  57357: "end",
  57364: "f1",
  57365: "f2",
  57366: "f3",
  57367: "f4",
  57368: "f5",
  57369: "f6",
  57370: "f7",
  57371: "f8",
  57372: "f9",
  57373: "f10",
  57374: "f11",
  57375: "f12",
  57414: "enter",
};

type DecodedInput<Context> = InputEvent & { pasteStart?: Context };

export interface InputDecoder<Context = never> {
  feed(chunk: string | Buffer, context?: Context): DecodedInput<Context>[];
  flushEscape(): InputEvent[];
  hasPendingEscape(): boolean;
  reset(): void;
}

function createModifiers(overrides: Partial<KeyModifiers> = {}): KeyModifiers {
  return {
    ctrl: overrides.ctrl ?? false,
    alt: overrides.alt ?? false,
    shift: overrides.shift ?? false,
    meta: overrides.meta ?? false,
  };
}

function decodeXtermModifierBits(modParam: number | undefined): KeyModifiers {
  const bits = Math.max(0, (modParam ?? 1) - 1);
  return {
    shift: Boolean(bits & 1),
    alt: Boolean(bits & 2),
    ctrl: Boolean(bits & 4),
    meta: Boolean(bits & (8 | 32)),
  };
}

function buildCodepointKeyEvent(
  codepoint: number,
  modifiers: KeyModifiers,
  protocol: KeyProtocol,
  raw: string,
  shiftedCodepoint?: number,
): KeyEvent | null {
  if (!Number.isInteger(codepoint) || codepoint < 0 || codepoint > 0x10ffff) {
    return null;
  }

  const hasCommandModifier = modifiers.ctrl || modifiers.alt || modifiers.meta;
  const functional = KITTY_FUNCTIONAL_CODEPOINTS[codepoint];
  if (functional) {
    return { type: "key", name: functional, modifiers, protocol, raw };
  }
  if (codepoint === 13) {
    return { type: "key", name: "enter", modifiers, protocol, raw };
  }
  if (codepoint === 9) {
    return { type: "key", name: "tab", modifiers, protocol, raw };
  }
  if (codepoint === 27) {
    return { type: "key", name: "escape", modifiers, protocol, raw };
  }
  if (codepoint === 127 || codepoint === 8) {
    return { type: "key", name: "backspace", modifiers, protocol, raw };
  }
  if (codepoint === 32) {
    return {
      type: "key",
      name: "space",
      ...(hasCommandModifier ? {} : { text: " " }),
      modifiers,
      protocol,
      raw,
    };
  }
  if (codepoint < 32 || (codepoint >= 0xe000 && codepoint <= 0xf8ff)) {
    return null;
  }

  const effectiveCp =
    shiftedCodepoint !== undefined && modifiers.shift && shiftedCodepoint >= 32 && shiftedCodepoint <= 0x10ffff
      ? shiftedCodepoint
      : codepoint;
  const ch = String.fromCodePoint(effectiveCp);

  if (codepoint >= 65 && codepoint <= 90) {
    const normalizedModifiers = { ...modifiers, shift: true };
    const text = hasCommandModifier ? undefined : String.fromCodePoint(codepoint);
    return {
      type: "key",
      name: String.fromCodePoint(codepoint + 32),
      ...(text !== undefined ? { text } : {}),
      modifiers: normalizedModifiers,
      protocol,
      raw,
    };
  }
  if (codepoint >= 97 && codepoint <= 122) {
    const base = String.fromCodePoint(codepoint);
    const text = hasCommandModifier ? undefined : modifiers.shift ? base.toUpperCase() : base;
    return {
      type: "key",
      name: base,
      ...(text !== undefined ? { text } : {}),
      modifiers,
      protocol,
      raw,
    };
  }

  return {
    type: "key",
    name: ch,
    ...(hasCommandModifier ? {} : { text: ch }),
    modifiers,
    protocol,
    raw,
  };
}

function decodeSgrMouse(params: string, final: "M" | "m", raw: string): MouseEvent | null {
  const match = /^<(\d+);(\d+);(\d+)$/.exec(params);
  if (!match) return null;
  const cb = Number.parseInt(match[1]!, 10);
  const cx = Number.parseInt(match[2]!, 10);
  const cy = Number.parseInt(match[3]!, 10);
  if (!Number.isFinite(cb) || !Number.isFinite(cx) || !Number.isFinite(cy)) {
    return null;
  }

  const modifiers: KeyModifiers = {
    shift: Boolean(cb & 4),
    alt: Boolean(cb & 8),
    ctrl: Boolean(cb & 16),
    meta: false,
  };
  const isMotion = Boolean(cb & 32);
  const isWheel = Boolean(cb & 64);
  const lowBits = cb & 3;

  let button: MouseButton;
  let action: MouseAction;

  if (isWheel) {
    action = "wheel";
    button =
      lowBits === 0
        ? "wheel-up"
        : lowBits === 1
          ? "wheel-down"
          : lowBits === 2
            ? "wheel-left"
            : "wheel-right";
  } else {
    button = lowBits === 0 ? "left" : lowBits === 1 ? "middle" : lowBits === 2 ? "right" : "none";
    if (final === "m") {
      action = "release";
    } else if (isMotion) {
      action = button === "none" ? "move" : "drag";
    } else {
      action = "press";
    }
  }

  return {
    type: "mouse",
    action,
    button,
    x: Math.max(0, cx - 1),
    y: Math.max(0, cy - 1),
    modifiers,
    raw,
  };
}

function decodeKittyCsiU(params: string, raw: string): KeyEvent | null {
  const match = /^(\d+)(?::(\d*))?(?::(\d*))?(?:;(\d*)(?::(\d+))?)?(?:;([0-9:]+))?$/.exec(params);
  if (!match) return null;
  const codepoint = Number.parseInt(match[1]!, 10);
  const shiftedCodepoint = match[2] ? Number.parseInt(match[2], 10) : undefined;
  const modValue = match[4] ? Number.parseInt(match[4], 10) : 1;
  const eventType = match[5] ? Number.parseInt(match[5], 10) : 1;
  if (eventType === 3) {
    return null;
  }
  const modifiers = decodeXtermModifierBits(modValue);
  return buildCodepointKeyEvent(codepoint, modifiers, "kitty", raw, shiftedCodepoint);
}

function decodeCsiSequence(params: string, final: string, raw: string): InputEvent | null {
  if (params === "" && final === "I") {
    return { type: "focus", focused: true, raw };
  }
  if (params === "" && final === "O") {
    return { type: "focus", focused: false, raw };
  }
  if (params.startsWith("<") && (final === "M" || final === "m")) {
    return decodeSgrMouse(params, final, raw);
  }
  if (final === "u") {
    return decodeKittyCsiU(params, raw);
  }
  if (final === "~") {
    const mok = /^27;(\d+);(\d+)$/.exec(params);
    if (mok) {
      const modValue = Number.parseInt(mok[1]!, 10);
      const codepoint = Number.parseInt(mok[2]!, 10);
      const modifiers = decodeXtermModifierBits(modValue);
      return buildCodepointKeyEvent(codepoint, modifiers, "modifyOtherKeys", raw);
    }
    const tilde = /^(\d+)(?:;(\d+)(?::(\d+))?)?$/.exec(params);
    if (!tilde) return null;
    const keyCode = Number.parseInt(tilde[1]!, 10);
    const modValue = tilde[2] ? Number.parseInt(tilde[2], 10) : 1;
    const eventType = tilde[3] ? Number.parseInt(tilde[3], 10) : 1;
    if (eventType === 3) return null;
    const name = TILDE_KEY_MAP[keyCode];
    if (!name) return null;
    const protocol: KeyProtocol = tilde[3] ? "kitty" : "legacy";
    return {
      type: "key",
      name,
      modifiers: decodeXtermModifierBits(modValue),
      protocol,
      raw,
    };
  }
  if (final === "Z") {
    const backTab = /^(?:1;(\d+)(?::(\d+))?)?$/.exec(params);
    if (!backTab) return null;
    const eventType = backTab[2] ? Number.parseInt(backTab[2], 10) : 1;
    if (eventType === 3) return null;
    const modifiers = decodeXtermModifierBits(backTab[1] ? Number.parseInt(backTab[1], 10) : 1);
    modifiers.shift = true;
    return {
      type: "key",
      name: "tab",
      modifiers,
      protocol: backTab[2] ? "kitty" : "legacy",
      raw,
    };
  }
  const named = CSI_FINAL_KEY_MAP[final];
  if (named) {
    const modMatch = /^(?:1;(\d+)(?::(\d+))?)?$/.exec(params);
    if (!modMatch) return null;
    const modValue = modMatch[1] ? Number.parseInt(modMatch[1], 10) : 1;
    const eventType = modMatch[2] ? Number.parseInt(modMatch[2], 10) : 1;
    if (eventType === 3) return null;
    return {
      type: "key",
      name: named,
      modifiers: decodeXtermModifierBits(modValue),
      protocol: modMatch[2] ? "kitty" : "legacy",
      raw,
    };
  }
  return null;
}

function trailingPasteEndPrefixLength(text: string): number {
  const maxCheck = Math.min(text.length, PASTE_END.length - 1);
  for (let len = maxCheck; len >= 1; len -= 1) {
    if (text.endsWith(PASTE_END.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function decodeControlChar(ch: string): KeyEvent | null {
  const code = ch.charCodeAt(0);
  if (code === 0x00) {
    return { type: "key", name: "space", modifiers: createModifiers({ ctrl: true }), protocol: "legacy", raw: ch };
  }
  if (code === 0x08 || code === 0x7f) {
    return { type: "key", name: "backspace", modifiers: createModifiers(), protocol: "legacy", raw: ch };
  }
  if (code === 0x09) {
    return { type: "key", name: "tab", modifiers: createModifiers(), protocol: "legacy", raw: ch };
  }
  if (code === 0x0a) {
    return { type: "key", name: "j", modifiers: createModifiers({ ctrl: true }), protocol: "legacy", raw: ch };
  }
  if (code === 0x0d) {
    return { type: "key", name: "enter", modifiers: createModifiers(), protocol: "legacy", raw: ch };
  }
  if (code === 0x1d) {
    return { type: "key", name: "]", modifiers: createModifiers({ ctrl: true }), protocol: "legacy", raw: ch };
  }
  if (code >= 0x01 && code <= 0x1a) {
    return {
      type: "key",
      name: String.fromCharCode(code + 96),
      modifiers: createModifiers({ ctrl: true }),
      protocol: "legacy",
      raw: ch,
    };
  }
  return null;
}

function decodeAltPrefixed(source: string, index: number): { event: KeyEvent | null; consumed: number } {
  const next = source[index + 1]!;
  const code = next.charCodeAt(0);
  if (next === "\r" || next === "\n") {
    return {
      event: {
        type: "key",
        name: "enter",
        modifiers: createModifiers({ alt: true }),
        protocol: "legacy",
        raw: source.slice(index, index + 2),
      },
      consumed: 2,
    };
  }
  if (code === 0x7f || code === 0x08) {
    return {
      event: {
        type: "key",
        name: "backspace",
        modifiers: createModifiers({ alt: true }),
        protocol: "legacy",
        raw: source.slice(index, index + 2),
      },
      consumed: 2,
    };
  }
  if (next === "\t") {
    return {
      event: {
        type: "key",
        name: "tab",
        modifiers: createModifiers({ alt: true }),
        protocol: "legacy",
        raw: source.slice(index, index + 2),
      },
      consumed: 2,
    };
  }
  if (code >= 0x01 && code <= 0x1a) {
    return {
      event: {
        type: "key",
        name: String.fromCharCode(code + 96),
        modifiers: createModifiers({ alt: true, ctrl: true }),
        protocol: "legacy",
        raw: source.slice(index, index + 2),
      },
      consumed: 2,
    };
  }
  if (code >= 0x20) {
    const rest = source.slice(index + 1);
    let grapheme = next;
    for (const seg of GRAPHEME_SEGMENTER.segment(rest)) {
      grapheme = seg.segment;
      break;
    }
    const raw = source.slice(index, index + 1 + grapheme.length);
    if (grapheme === " ") {
      return {
        event: {
          type: "key",
          name: "space",
          modifiers: createModifiers({ alt: true }),
          protocol: "legacy",
          raw,
        },
        consumed: raw.length,
      };
    }
    if (grapheme.length === 1 && code >= 65 && code <= 90) {
      return {
        event: {
          type: "key",
          name: grapheme.toLowerCase(),
          modifiers: createModifiers({ alt: true, shift: true }),
          protocol: "legacy",
          raw,
        },
        consumed: raw.length,
      };
    }
    return {
      event: {
        type: "key",
        name: grapheme,
        modifiers: createModifiers({ alt: true }),
        protocol: "legacy",
        raw,
      },
      consumed: raw.length,
    };
  }
  return { event: null, consumed: 2 };
}

function decodePrintableGrapheme(grapheme: string): KeyEvent {
  if (grapheme === " ") {
    return {
      type: "key",
      name: "space",
      text: " ",
      modifiers: createModifiers(),
      protocol: "legacy",
      raw: grapheme,
    };
  }
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 65 && code <= 90) {
      return {
        type: "key",
        name: grapheme.toLowerCase(),
        text: grapheme,
        modifiers: createModifiers({ shift: true }),
        protocol: "legacy",
        raw: grapheme,
      };
    }
  }
  return {
    type: "key",
    name: grapheme,
    text: grapheme,
    modifiers: createModifiers(),
    protocol: "legacy",
    raw: grapheme,
  };
}

export function createInputDecoder<Context = never>(): InputDecoder<Context> {
  let utf8Decoder = new StringDecoder("utf8");
  let pending = "";
  let escapeStart: Context | undefined;
  let inPaste = false;
  let pasteBuffer = "";

  return {
    feed(chunk: string | Buffer, context?: Context): DecodedInput<Context>[] {
      const incoming = typeof chunk === "string" ? chunk : utf8Decoder.write(chunk);
      if (incoming.length === 0) {
        return [];
      }
      const pendingLength = pending.length;
      const source = pending + incoming;
      pending = "";
      const events: DecodedInput<Context>[] = [];

      let i = 0;
      while (i < source.length) {
        if (inPaste) {
          const endIndex = source.indexOf(PASTE_END, i);
          if (endIndex !== -1) {
            pasteBuffer += source.slice(i, endIndex);
            const normalized = pasteBuffer.replace(/\r\n?/g, "\n");
            events.push({
              type: "paste",
              text: normalized,
              raw: PASTE_START + pasteBuffer + PASTE_END,
              ...(escapeStart === undefined ? {} : { pasteStart: escapeStart }),
            });
            pasteBuffer = "";
            inPaste = false;
            i = endIndex + PASTE_END.length;
            continue;
          }
          const slice = source.slice(i);
          const prefixLen = trailingPasteEndPrefixLength(slice);
          if (prefixLen > 0) {
            pasteBuffer += slice.slice(0, slice.length - prefixLen);
            pending = slice.slice(slice.length - prefixLen);
          } else {
            pasteBuffer += slice;
          }
          break;
        }

        const ch = source[i]!;
        if (ch === "\x1b") {
          if (i >= pendingLength) escapeStart = context;
          if (i === source.length - 1) {
            pending = "\x1b";
            break;
          }
          const next = source[i + 1]!;
          if (next === "[") {
            let j = i + 2;
            while (j < source.length) {
              const c = source.charCodeAt(j);
              if (c >= 0x30 && c <= 0x3f) {
                j += 1;
                continue;
              }
              break;
            }
            while (j < source.length) {
              const c = source.charCodeAt(j);
              if (c >= 0x20 && c <= 0x2f) {
                j += 1;
                continue;
              }
              break;
            }
            if (j >= source.length) {
              if (source.length - i <= MAX_CSI_LENGTH) {
                pending = source.slice(i);
              }
              break;
            }
            const finalCode = source.charCodeAt(j);
            if (finalCode < 0x40 || finalCode > 0x7e) {
              i = j;
              continue;
            }
            const raw = source.slice(i, j + 1);
            if (raw === PASTE_START) {
              inPaste = true;
              pasteBuffer = "";
              i = j + 1;
              continue;
            }
            if (raw === PASTE_END) {
              i = j + 1;
              continue;
            }
            const params = source.slice(i + 2, j);
            const final = source[j]!;
            const decoded = decodeCsiSequence(params, final, raw);
            if (decoded) {
              events.push(decoded);
            }
            i = j + 1;
            continue;
          }

          if (next === "O") {
            if (i + 2 >= source.length) {
              pending = source.slice(i);
              break;
            }
            const codeChar = source[i + 2]!;
            const name = SS3_KEY_MAP[codeChar];
            if (name) {
              events.push({
                type: "key",
                name,
                modifiers: createModifiers(),
                protocol: "legacy",
                raw: source.slice(i, i + 3),
              });
            }
            i += 3;
            continue;
          }

          if (next === "]") {
            let j = i + 2;
            let closedAt = -1;
            while (j < source.length) {
              if (source[j] === "\x07") {
                closedAt = j + 1;
                break;
              }
              if (source[j] === "\x1b") {
                if (j + 1 >= source.length) {
                  break;
                }
                if (source[j + 1] === "\\") {
                  closedAt = j + 2;
                  break;
                }
              }
              j += 1;
            }
            if (closedAt === -1) {
              if (source.length - i <= MAX_OSC_LENGTH) {
                pending = source.slice(i);
              }
              break;
            }
            i = closedAt;
            continue;
          }

          if (next === "\x1b") {
            events.push({
              type: "key",
              name: "escape",
              modifiers: createModifiers(),
              protocol: "legacy",
              raw: "\x1b",
            });
            i += 1;
            continue;
          }

          const altResult = decodeAltPrefixed(source, i);
          if (altResult.event) {
            events.push(altResult.event);
          }
          i += altResult.consumed;
          continue;
        }

        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) {
          const controlEvent = decodeControlChar(ch);
          if (controlEvent) {
            events.push(controlEvent);
          }
          i += 1;
          continue;
        }

        let runEnd = i + 1;
        while (runEnd < source.length) {
          const c = source.charCodeAt(runEnd);
          if (c < 0x20 || c === 0x7f) break;
          runEnd += 1;
        }
        const run = source.slice(i, runEnd);
        for (const seg of GRAPHEME_SEGMENTER.segment(run)) {
          events.push(decodePrintableGrapheme(seg.segment));
        }
        i = runEnd;
      }

      if (!inPaste && !pending) escapeStart = undefined;
      return events;
    },

    flushEscape(): InputEvent[] {
      if (!inPaste && pending === "\x1b") {
        pending = "";
        escapeStart = undefined;
        return [
          {
            type: "key",
            name: "escape",
            modifiers: createModifiers(),
            protocol: "legacy",
            raw: "\x1b",
          },
        ];
      }
      return [];
    },

    hasPendingEscape(): boolean {
      return !inPaste && pending === "\x1b";
    },

    reset(): void {
      utf8Decoder = new StringDecoder("utf8");
      pending = "";
      escapeStart = undefined;
      inPaste = false;
      pasteBuffer = "";
    },
  };
}
