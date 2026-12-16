export type ColorDepth = "truecolor" | "256" | "16" | "none";

export type TerminalAppearance = "light" | "dark";

export interface Osc11Color {
  r: number;
  g: number;
  b: number;
  luminance: number;
  appearance: TerminalAppearance;
}

export interface ProbeInputStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): void;
  on(event: "data", listener: (chunk: Buffer | string) => void): void;
  off(event: "data", listener: (chunk: Buffer | string) => void): void;
  resume?(): void;
  pause?(): void;
}

export interface ProbeOutputStream {
  isTTY?: boolean;
  write(chunk: string): boolean | void;
}

export interface ProbeTerminalAppearanceOptions {
  stdin?: ProbeInputStream;
  stdout?: ProbeOutputStream;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  fallback?: TerminalAppearance;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface TerminalAppearanceProbeResult {
  appearance: TerminalAppearance;
  source: "osc11" | "env" | "timeout" | "skipped";
  colorDepth: ColorDepth;
  color: Osc11Color | null;
}

export const OSC11_QUERY_SEQUENCE = "\x1b]11;?\x07";
export const DEFAULT_OSC11_TIMEOUT_MS = 60;

const LIGHT_LUMINANCE_THRESHOLD = 0.179;
const TRUECOLOR_TERM_PROGRAMS = new Set([
  "iterm.app",
  "wezterm",
  "ghostty",
  "vscode",
  "hyper",
  "warpterminal",
  "alacritty",
  "rio",
]);

function srgbChannelToLinear(value: number): number {
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rNorm: number, gNorm: number, bNorm: number): number {
  const r = srgbChannelToLinear(rNorm);
  const g = srgbChannelToLinear(gNorm);
  const b = srgbChannelToLinear(bNorm);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function normalizeHexChannel(hex: string): number {
  const max = (1 << (hex.length * 4)) - 1;
  return Number.parseInt(hex, 16) / max;
}

export function detectColorDepth(
  env: Record<string, string | undefined> = process.env,
  options: { isTTY?: boolean } = {},
): ColorDepth {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return "none";
  }
  if (env.FORCE_COLOR === "0") {
    return "none";
  }
  if (options.isTTY === false) {
    return "none";
  }
  const term = (env.TERM ?? "").trim().toLowerCase();
  if (term === "dumb") {
    return "none";
  }
  const colorterm = (env.COLORTERM ?? "").trim().toLowerCase();
  if (colorterm === "truecolor" || colorterm === "24bit") {
    return "truecolor";
  }
  const termProgram = (env.TERM_PROGRAM ?? "").trim().toLowerCase();
  if (
    env.WT_SESSION
    || TRUECOLOR_TERM_PROGRAMS.has(termProgram)
    || term.includes("truecolor")
    || term.includes("direct")
    || term.includes("kitty")
    || term.includes("ghostty")
    || term.includes("wezterm")
    || term.includes("alacritty")
  ) {
    return "truecolor";
  }
  if (term.includes("256color") || term.includes("256") || termProgram === "apple_terminal") {
    return "256";
  }
  if (term.length > 0 || options.isTTY === true) {
    return "16";
  }
  return "none";
}

export function parseColorFgBg(colorFgBg: string | undefined): TerminalAppearance | null {
  if (!colorFgBg) return null;
  const parts = colorFgBg.split(";").map(part => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const bg = Number.parseInt(parts[parts.length - 1]!, 10);
  if (!Number.isFinite(bg) || bg < 0) return null;
  if (bg === 7 || bg === 15) return "light";
  if (bg <= 6 || bg === 8) return "dark";
  return bg >= 15 ? "light" : "dark";
}

export function parseOsc11Response(chunk: string): Osc11Color | null {
  const rgbMatch = /\x1b\]11;rgba?:([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})\/([0-9a-fA-F]{1,4})(?:\/[0-9a-fA-F]{1,4})?(?:\x07|\x1b\\)/.exec(chunk);
  if (rgbMatch) {
    const rNorm = normalizeHexChannel(rgbMatch[1]!);
    const gNorm = normalizeHexChannel(rgbMatch[2]!);
    const bNorm = normalizeHexChannel(rgbMatch[3]!);
    const luminance = relativeLuminance(rNorm, gNorm, bNorm);
    return {
      r: Math.round(rNorm * 255),
      g: Math.round(gNorm * 255),
      b: Math.round(bNorm * 255),
      luminance,
      appearance: luminance >= LIGHT_LUMINANCE_THRESHOLD ? "light" : "dark",
    };
  }

  const hexMatch = /\x1b\]11;#([0-9a-fA-F]{6}|[0-9a-fA-F]{12})(?:\x07|\x1b\\)/.exec(chunk);
  if (hexMatch) {
    const raw = hexMatch[1]!;
    const width = raw.length / 3;
    const rNorm = normalizeHexChannel(raw.slice(0, width));
    const gNorm = normalizeHexChannel(raw.slice(width, width * 2));
    const bNorm = normalizeHexChannel(raw.slice(width * 2, width * 3));
    const luminance = relativeLuminance(rNorm, gNorm, bNorm);
    return {
      r: Math.round(rNorm * 255),
      g: Math.round(gNorm * 255),
      b: Math.round(bNorm * 255),
      luminance,
      appearance: luminance >= LIGHT_LUMINANCE_THRESHOLD ? "light" : "dark",
    };
  }

  return null;
}

export async function probeTerminalAppearance(
  options: ProbeTerminalAppearanceOptions = {},
): Promise<TerminalAppearanceProbeResult> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OSC11_TIMEOUT_MS;
  const fallback = options.fallback ?? "dark";
  const setTimer = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimeoutFn ?? (timer => clearTimeout(timer));

  const isTTY = Boolean(stdin.isTTY) && Boolean(stdout.isTTY);
  const colorDepth = detectColorDepth(env, { isTTY: Boolean(stdout.isTTY) });
  const envHint = parseColorFgBg(env.COLORFGBG);
  const term = (env.TERM ?? "").trim().toLowerCase();

  if (!isTTY || term === "dumb") {
    return {
      appearance: envHint ?? fallback,
      source: envHint ? "env" : "skipped",
      colorDepth,
      color: null,
    };
  }

  const wasRaw = Boolean(stdin.isRaw);
  let setRawHere = false;

  return await new Promise<TerminalAppearanceProbeResult>(resolve => {
    let settled = false;
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: TerminalAppearanceProbeResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      stdin.off("data", onData);
      if (setRawHere) {
        try {
          stdin.setRawMode?.(false);
        } catch {
          setRawHere = false;
        }
      }
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buffer.length > 4096) {
        buffer = buffer.slice(-4096);
      }
      const parsed = parseOsc11Response(buffer);
      if (parsed) {
        finish({
          appearance: parsed.appearance,
          source: "osc11",
          colorDepth,
          color: parsed,
        });
      }
    };

    if (!wasRaw && typeof stdin.setRawMode === "function") {
      try {
        stdin.setRawMode(true);
        setRawHere = true;
      } catch {
        setRawHere = false;
      }
    }

    stdin.on("data", onData);
    stdin.resume?.();

    timer = setTimer(() => {
      finish({
        appearance: envHint ?? fallback,
        source: envHint ? "env" : "timeout",
        colorDepth,
        color: null,
      });
    }, Math.max(0, timeoutMs));
    if (timer && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }

    try {
      stdout.write(OSC11_QUERY_SEQUENCE);
    } catch {
      finish({
        appearance: envHint ?? fallback,
        source: envHint ? "env" : "skipped",
        colorDepth,
        color: null,
      });
    }
  });
}
