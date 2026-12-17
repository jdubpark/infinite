export const DEFAULT_OSC52_MAX_BYTES = 65_536;
export const DEFAULT_OSC8_MAX_URL_BYTES = 2_048;

export interface Osc52Options {
  maxBytes?: number;
  selection?: "c" | "p";
  terminator?: "bel" | "st";
  tmuxPassthrough?: boolean;
}

export interface Osc8Options {
  id?: string;
  terminator?: "st" | "bel";
  maxUrlBytes?: number;
  allowedSchemes?: readonly string[];
}

const DEFAULT_ALLOWED_SCHEMES = ["http:", "https:", "file:", "mailto:"] as const;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const SAFE_PARAM_ID_RE = /[^A-Za-z0-9._:-]/g;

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

export function sanitizeControlBytes(text: string): string {
  return text.replace(CONTROL_CHARS_RE, "");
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

function hasAllowedScheme(url: string, allowedSchemes: readonly string[]): boolean {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:)/.exec(url);
  if (!match) return false;
  const scheme = match[1]!.toLowerCase();
  return allowedSchemes.some(allowed => allowed.toLowerCase() === scheme);
}

export function osc8Hyperlink(url: string, label: string, options: Osc8Options = {}): string {
  const safeLabel = sanitizeControlBytes(label);
  const safeUrl = sanitizeControlBytes(url).trim();
  const maxUrlBytes = options.maxUrlBytes ?? DEFAULT_OSC8_MAX_URL_BYTES;
  const allowedSchemes = options.allowedSchemes ?? DEFAULT_ALLOWED_SCHEMES;

  if (
    safeUrl.length === 0
    || Buffer.byteLength(safeUrl, "utf8") > maxUrlBytes
    || !hasAllowedScheme(safeUrl, allowedSchemes)
  ) {
    return safeLabel;
  }

  const terminator = options.terminator === "bel" ? "\x07" : "\x1b\\";
  const cleanId = options.id ? options.id.replace(SAFE_PARAM_ID_RE, "") : "";
  const params = cleanId ? `id=${cleanId}` : "";
  return `\x1b]8;${params};${safeUrl}${terminator}${safeLabel}\x1b]8;;${terminator}`;
}
