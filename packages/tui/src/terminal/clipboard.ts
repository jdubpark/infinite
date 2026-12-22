export const DEFAULT_OSC52_MAX_BYTES = 65_536;

export interface Osc52Options {
  maxBytes?: number;
  selection?: "c" | "p";
  terminator?: "bel" | "st";
  tmuxPassthrough?: boolean;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { text: string; bytes: Buffer; truncated: boolean } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const full = Buffer.from(text, "utf8");
  if (full.byteLength <= limit) {
    return { text, bytes: full, truncated: false };
  }
  if (limit === 0) {
    return { text: "", bytes: Buffer.alloc(0), truncated: text.length > 0 };
  }
  let used = 0;
  let result = "";
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > limit) {
      break;
    }
    result += ch;
    used += size;
  }
  return { text: result, bytes: Buffer.from(result, "utf8"), truncated: true };
}

export function osc52CopySequence(text: string, options: Osc52Options = {}): string {
  const maxBytes = options.maxBytes ?? DEFAULT_OSC52_MAX_BYTES;
  const selection = options.selection ?? "c";
  const terminator = options.terminator === "st" ? "\x1b\\" : "\x07";
  const { bytes } = truncateUtf8Bytes(text, maxBytes);
  const encoded = bytes.toString("base64");
  const core = `\x1b]52;${selection};${encoded}${terminator}`;
  if (!options.tmuxPassthrough) {
    return core;
  }
  const escaped = core.replaceAll("\x1b", "\x1b\x1b");
  return `\x1bPtmux;${escaped}\x1b\\`;
}
