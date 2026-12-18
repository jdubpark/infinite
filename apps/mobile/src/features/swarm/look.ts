import {
  MONKEY_COLORS, MONKEY_FURS, monkeyFur, monkeyPixels, STATE_MARK,
  type AgentState, type MonkeyKind, type MonkeySize, type PixelGrid, type Rgb,
} from "@infinite/attention/swarm";

export type Scheme = "light" | "dark";
export type ThemeTokens = Record<"paper" | "white" | "ink" | "mutedInk" | "rule" | "forest" | "warningSurface" | "warningInk" | "terminalSurface" | "terminalInk", string>;

export const rgbHex = (color: Rgb): string => `#${color.map(channel => channel.toString(16).padStart(2, "0")).join("")}`;
export const BANANA = rgbHex(MONKEY_COLORS.banana);
export const ALERT = rgbHex(MONKEY_COLORS.alert);
export const PIXEL_INK = rgbHex(MONKEY_COLORS.eye);

export type SwarmPalette = {
  scheme: Scheme; canvas: string; card: string; cardHot: string; seatHot: string; rule: string; ink: string; mutedInk: string; hot: string; reached: string;
};

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function mix(from: string, to: string, amount: number): string {
  const [r, g, b] = channels(from), [r2, g2, b2] = channels(to);
  const blend = (a: number, z: number) => Math.round(a + (z - a) * amount).toString(16).padStart(2, "0");
  return `#${blend(r, r2)}${blend(g, g2)}${blend(b, b2)}`;
}

export function swarmPalette(tokens: ThemeTokens, scheme: Scheme): SwarmPalette {
  if (scheme === "light") return {
    scheme, canvas: tokens.paper, card: tokens.white, cardHot: tokens.warningSurface, seatHot: mix(tokens.white, ALERT, 0.12), rule: tokens.rule, ink: tokens.ink, mutedInk: tokens.mutedInk,
    hot: tokens.warningInk, reached: tokens.forest,
  };
  const surface = tokens.terminalSurface, ink = tokens.terminalInk;
  return {
    scheme, canvas: surface, card: mix(surface, ink, 0.07), cardHot: mix(surface, ALERT, 0.2), seatHot: mix(surface, ALERT, 0.16), rule: mix(surface, ink, 0.2), ink, mutedInk: mix(ink, surface, 0.3),
    hot: mix(ALERT, ink, 0.45), reached: rgbHex(STATE_MARK.working.color),
  };
}

export function markColor(state: AgentState, palette: Pick<SwarmPalette, "scheme" | "ink">): string {
  return mix(rgbHex(STATE_MARK[state].color), palette.ink, palette.scheme === "light" ? 0.4 : 0.15);
}

export function furInk(fur: number, palette: Pick<SwarmPalette, "scheme" | "ink">): string {
  return mix(rgbHex(monkeyFur(fur)), palette.ink, palette.scheme === "light" ? 0.55 : 0.4);
}

export type PixelRun = { x: number; y: number; width: number; height: number; fill: string };

export function pixelRuns(grid: PixelGrid): PixelRun[] {
  const runs: PixelRun[] = [];
  let above = new Map<string, PixelRun>();
  grid.forEach((row, y) => {
    const line: PixelRun[] = [];
    let open: PixelRun | undefined;
    row.forEach((cell, x) => {
      const fill = cell ? rgbHex(cell) : undefined;
      if (open && fill === open.fill) { open.width += 1; return; }
      open = fill ? { x, y, width: 1, height: 1, fill } : undefined;
      if (open) line.push(open);
    });
    const here = new Map<string, PixelRun>();
    for (const run of line) {
      const key = `${run.x}/${run.width}/${run.fill}`, tall = above.get(key);
      if (tall) tall.height += 1;
      else runs.push(run);
      here.set(key, tall ?? run);
    }
    above = here;
  });
  return runs;
}

export type PixelPath = { fill: string; d: string };

export function pixelPaths(runs: readonly PixelRun[]): PixelPath[] {
  const paths = new Map<string, string>();
  for (const run of runs) paths.set(run.fill, `${paths.get(run.fill) ?? ""}M${run.x} ${run.y}h${run.width}v${run.height}h${-run.width}z`);
  return [...paths].map(([fill, d]) => ({ fill, d }));
}

export type Sprite = { runs: PixelRun[]; columns: number; rows: number };
const SPRITES = new Map<string, Sprite>();

export function monkeySprite(kind: MonkeyKind, fur: number, state: AgentState, frame = 0, size: MonkeySize = "large"): Sprite {
  const tint = ((fur % MONKEY_FURS.length) + MONKEY_FURS.length) % MONKEY_FURS.length, phase = ((frame % 4) + 4) % 4;
  const key = `${size}/${kind}/${tint}/${state}/${phase}`;
  let sprite = SPRITES.get(key);
  if (!sprite) {
    const grid = monkeyPixels(kind, monkeyFur(tint), state, phase, size);
    sprite = { runs: pixelRuns(grid), columns: Math.max(...grid.map(row => row.length)), rows: grid.length };
    SPRITES.set(key, sprite);
  }
  return sprite;
}

const BLINKS = new Map<AgentState, boolean>();

export function spriteBlinks(state: AgentState): boolean {
  let blinks = BLINKS.get(state);
  if (blinks === undefined) {
    const still = JSON.stringify(monkeyPixels("member", monkeyFur(0), state, 0));
    blinks = [1, 2, 3].some(frame => JSON.stringify(monkeyPixels("member", monkeyFur(0), state, frame)) !== still);
    BLINKS.set(state, blinks);
  }
  return blinks;
}

const MINI = monkeySprite("orchestrator", 0, "working", 0, "mini");
export const SEAT = { columns: MINI.columns, rows: MINI.rows, pixel: 4, gap: 6, text: 56, glyph: 7, crown: 13, pad: 6 } as const;
export const seatWidth = (pixel: number = SEAT.pixel) => SEAT.columns * pixel + SEAT.gap + SEAT.text + SEAT.pad;

const seatsPerRow = (width: number, pixel: number) => Math.max(1, Math.floor(width / seatWidth(pixel)));
export const seatSpan = (width: number, pixel: number = SEAT.pixel) => Math.max(1, Math.floor(width / seatsPerRow(width, pixel) / pixel)) * pixel;
export const nameRoom = (span: number, pixel: number, crowned: boolean) => span - SEAT.columns * pixel - SEAT.gap - SEAT.pad - (crowned ? SEAT.crown : 0);
export const nameFits = (name: string, room: number) => name.length * SEAT.glyph <= room;

export function seatRows<T>(items: readonly T[], width: number, pixel: number = SEAT.pixel): T[][] {
  const perRow = seatsPerRow(width, pixel);
  const rows: T[][] = [];
  for (let start = 0; start < items.length; start += perRow) rows.push(items.slice(start, start + perRow));
  return rows;
}
