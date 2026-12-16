import type { AgentState } from "./types.js";

export type Rgb = readonly [number, number, number];
export type PixelGrid = (Rgb | null)[][];
export type MonkeyKind = "member" | "orchestrator";

const MEMBER = [
  "....BBB.....",
  "..BBBBBBB...",
  ".BBFFBFFBB..",
  "FBFEFFFEFBF.",
  "FBFHFFFHFBF.",
  ".BBFFFFFBB..",
  "..BFFMFFB...",
  "..BBFFFBB..T",
  "..DBLLLBD.T.",
  "..D.BBB.DTT.",
];
const ORCHESTRATOR = [
  "......BBB........",
  "....BBBBBBB......",
  "...BBFFBFFBB.....",
  "..FBFEFFFEFBF....",
  "..FBFHFFFHFBF....",
  "...BBFFFFFBB.....",
  "BB..BFFMFFB..BB..",
  "BBB.DBBFBBD.BBB..",
  ".BBBBBLLLBBBBB...",
  "..DBBBLLLBBBD..T.",
  "....BB...BB...T..",
  "...DDD...DDD.TT..",
];

export const MONKEY_FURS: readonly Rgb[] = [
  [226, 150, 52], [86, 140, 230], [222, 74, 96], [238, 128, 54], [150, 92, 220], [60, 180, 200], [120, 190, 90],
];
export const MONKEY_COLORS = {
  skin: [246, 206, 160], eye: [40, 26, 20], highlight: [255, 255, 255], mouth: [190, 110, 90],
  alert: [240, 70, 90], banana: [255, 220, 60], sleep: [170, 170, 190], review: [120, 170, 255],
  bark: [[128, 84, 46], [112, 72, 40], [146, 98, 56]], leaf: [[80, 180, 90], [110, 205, 100], [60, 150, 75]],
} as const satisfies Record<string, Rgb | readonly Rgb[]>;

export const STATE_MARK: Record<AgentState, { mark: string; color: Rgb }> = {
  working: { mark: "●", color: [110, 210, 120] },
  waiting: { mark: "○", color: [170, 170, 185] },
  queued: { mark: "·", color: [130, 130, 140] },
  "needs-you": { mark: "◆", color: MONKEY_COLORS.alert },
  "in-review": { mark: "◐", color: MONKEY_COLORS.review },
  reported: { mark: "✓", color: [110, 210, 120] },
  stopped: { mark: "■", color: [130, 130, 140] },
  fault: { mark: "✕", color: MONKEY_COLORS.alert },
};

const BADGES: Partial<Record<AgentState, { color: Rgb; cells: [number, number][]; blink?: true }>> = {
  "needs-you": { color: MONKEY_COLORS.alert, cells: [[0, -1], [1, -1], [2, -1]], blink: true },
  waiting: { color: MONKEY_COLORS.sleep, cells: [[0, -3], [0, -2], [0, -1], [1, -2], [2, -3], [2, -2], [2, -1]] },
  queued: { color: MONKEY_COLORS.sleep, cells: [[1, -3], [1, -2], [1, -1]] },
  reported: { color: MONKEY_COLORS.banana, cells: [[0, -1], [1, -2], [2, -2], [2, -3]] },
  "in-review": { color: MONKEY_COLORS.review, cells: [[0, -2], [1, -3], [1, -1], [2, -2]] },
};

const channel = (value: number) => Math.max(0, Math.min(255, Math.round(value)));
const scale = (c: Rgb, k: number): Rgb => [channel(c[0] * k), channel(c[1] * k), channel(c[2] * k)];

export function monkeyFur(index: number): Rgb {
  return MONKEY_FURS[((index % MONKEY_FURS.length) + MONKEY_FURS.length) % MONKEY_FURS.length];
}

export function monkeyPixels(kind: MonkeyKind, fur: Rgb, state: AgentState, frame = 0): PixelGrid {
  const resting = state === "waiting" || state === "queued" || state === "stopped";
  const broken = state === "fault";
  const palette: Record<string, Rgb> = {
    B: fur, D: scale(fur, 0.62), T: scale(fur, 0.62), L: scale(fur, 1.35),
    F: MONKEY_COLORS.skin, M: MONKEY_COLORS.mouth,
    E: broken ? MONKEY_COLORS.alert : resting ? MONKEY_COLORS.skin : MONKEY_COLORS.eye,
    H: broken ? MONKEY_COLORS.alert : resting ? MONKEY_COLORS.eye : MONKEY_COLORS.highlight,
  };
  const grid: PixelGrid = (kind === "orchestrator" ? ORCHESTRATOR : MEMBER).map(row => [...row].map(ch => palette[ch] ?? null));
  const badge = BADGES[state];
  if (badge && !(badge.blink && frame % 4 >= 2))
    for (const [y, dx] of badge.cells) grid[y][grid[y].length + dx] = badge.color;
  return grid;
}
