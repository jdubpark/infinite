import type { Agent, AgentState, RoleCode } from "@infinite/attention/swarm";

export type Scheme = "light" | "dark";
export type ThemeTokens = Record<"paper" | "white" | "ink" | "mutedInk" | "rule" | "forest" | "warningSurface" | "warningInk" | "terminalSurface" | "terminalInk", string>;

export const BEE_INK = "#2b2118";
export const HONEY = "#ffc400";
export const CROWN = "#ffd24a";
export const HONEY_POT = { jar: "#f2a51e", rim: "#c47a12", shine: "#fff3c4" } as const;

export const STATE_COLOR: Record<AgentState, string> = {
  "needs-you": "#ff526e",
  "in-review": "#78aaff",
  working: HONEY,
  waiting: "#9d9db3",
  queued: "#787889",
  reported: "#5adc8c",
  stopped: "#b3a999",
  fault: "#c84646",
};

export const ROLE_COLOR: Record<RoleCode, string> = {
  PM: "#ff8c3c", IC: "#ffd250", SC: "#78dcff", IM: "#a8e05f", IN: "#78ffbe", RV: "#c79bff",
  EV: "#9fb0ff", DL: "#ff8fd0", PR: "#5fd6c8", MC: "#fff1b8", SO: "#e3d3b0",
};

export type SwarmPalette = {
  canvas: string; card: string; cardHot: string; rule: string; ink: string; mutedInk: string; hot: string; reached: string;
  cell: string; cellRim: string; cellHot: string; cellHotRim: string; wing: string; wingRim: string;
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
  const alert = STATE_COLOR["needs-you"];
  if (scheme === "light") return {
    canvas: tokens.paper, card: tokens.white, cardHot: tokens.warningSurface, rule: tokens.rule, ink: tokens.ink, mutedInk: tokens.mutedInk,
    hot: tokens.warningInk, reached: tokens.forest,
    cell: mix(tokens.white, HONEY, 0.14), cellRim: mix(tokens.white, HONEY, 0.5), cellHot: mix(tokens.white, alert, 0.2), cellHotRim: alert,
    wing: "rgba(126,170,214,0.38)", wingRim: "rgba(52,84,120,0.6)",
  };
  const surface = tokens.terminalSurface, ink = tokens.terminalInk;
  return {
    canvas: surface, card: mix(surface, ink, 0.07), cardHot: mix(surface, alert, 0.2), rule: mix(surface, ink, 0.2), ink, mutedInk: mix(ink, surface, 0.3),
    hot: mix(alert, ink, 0.45), reached: STATE_COLOR.reported,
    cell: surface, cellRim: mix(surface, HONEY, 0.4), cellHot: mix(surface, alert, 0.22), cellHotRim: alert,
    wing: "rgba(228,233,222,0.3)", wingRim: "rgba(228,233,222,0.7)",
  };
}

export type BeeEyes = "dot" | "wide" | "sleepy" | "glad" | "cross" | "speck";
export type BeeMouth = "smile" | "gasp" | "flat" | "frown";
export type BeeWings = "flap" | "rest" | "droop";
export type BeeMark = "alert" | "honey" | "doze";
export type BeeLook = { eyes: BeeEyes; mouth: BeeMouth; wings: BeeWings; mark?: BeeMark };

export const BEE_LOOK: Record<AgentState, BeeLook> = {
  "needs-you": { eyes: "wide", mouth: "gasp", wings: "flap", mark: "alert" },
  "in-review": { eyes: "dot", mouth: "flat", wings: "rest" },
  working: { eyes: "dot", mouth: "smile", wings: "flap" },
  waiting: { eyes: "sleepy", mouth: "flat", wings: "rest", mark: "doze" },
  queued: { eyes: "speck", mouth: "flat", wings: "rest" },
  reported: { eyes: "glad", mouth: "smile", wings: "rest", mark: "honey" },
  stopped: { eyes: "sleepy", mouth: "flat", wings: "droop" },
  fault: { eyes: "cross", mouth: "frown", wings: "droop" },
};

export function beeFlaps(agent: Pick<Agent, "state" | "stalled" | "limited">): boolean {
  return BEE_LOOK[agent.state].wings === "flap" && !agent.stalled && !agent.limited;
}

export const CELL_W = 58;
export const CELL_H = 66;
const ROW_STEP = CELL_H * 0.75;

export type Comb = { cells: { x: number; y: number }[]; width: number; height: number };

export function combLayout(count: number, width: number): Comb {
  const wide = Math.max(1, Math.floor(width / CELL_W));
  const staggered = wide > 1;
  const narrow = staggered && wide * CELL_W + CELL_W / 2 > width ? wide - 1 : wide;
  const step = staggered ? ROW_STEP : CELL_H;
  const cells: Comb["cells"] = [];
  let row = 0, column = 0, right = 0;
  for (let index = 0; index < count; index++) {
    const odd = staggered && row % 2 === 1;
    const x = column * CELL_W + (odd ? CELL_W / 2 : 0);
    cells.push({ x, y: row * step });
    right = Math.max(right, x + CELL_W);
    column += 1;
    if (column >= (odd ? narrow : wide)) { column = 0; row += 1; }
  }
  const rows = column === 0 ? row : row + 1;
  return { cells, width: right, height: rows === 0 ? 0 : (rows - 1) * step + CELL_H };
}

export function cellPath(x: number, y: number, inset = 1.5): string {
  const left = x + inset, right = x + CELL_W - inset, middle = x + CELL_W / 2;
  const top = y + inset, bottom = y + CELL_H - inset, upper = y + CELL_H / 4 + inset / 2, lower = y + CELL_H * 0.75 - inset / 2;
  return `M${middle} ${top}L${right} ${upper}V${lower}L${middle} ${bottom}L${left} ${lower}V${upper}Z`;
}

export const BODY = { cx: CELL_W / 2, cy: 32, rx: 13.5, ry: 12.5 } as const;
const fixed = (value: number) => Number(value.toFixed(2));

export function stripePath(top: number, bottom: number): string {
  const half = (y: number) => BODY.rx * Math.sqrt(Math.max(0, 1 - ((y - BODY.cy) / BODY.ry) ** 2));
  const upper = half(top), lower = half(bottom);
  const arc = `A${BODY.rx} ${BODY.ry} 0 0 1`;
  return `M${fixed(BODY.cx - upper)} ${top}H${fixed(BODY.cx + upper)}${arc} ${fixed(BODY.cx + lower)} ${bottom}H${fixed(BODY.cx - lower)}${arc} ${fixed(BODY.cx - upper)} ${top}Z`;
}

const WING = { rx: 6, ry: 9.5 } as const;
const WING_POSE = { up: { dx: 12.5, cy: 20.5, tilt: 32 }, droop: { dx: 15.5, cy: 33, tilt: 115 } } as const;

export function wingPath(side: -1 | 1, pose: keyof typeof WING_POSE): string {
  const { dx, cy, tilt } = WING_POSE[pose];
  const cx = BODY.cx + side * dx, angle = side * tilt, turn = angle * Math.PI / 180;
  const ox = WING.ry * Math.sin(turn), oy = WING.ry * Math.cos(turn);
  const arc = `A${WING.rx} ${WING.ry} ${angle} 1 1`;
  return `M${fixed(cx + ox)} ${fixed(cy - oy)}${arc} ${fixed(cx - ox)} ${fixed(cy + oy)}${arc} ${fixed(cx + ox)} ${fixed(cy - oy)}Z`;
}

export const WING_PERIOD_MS = 2800;
const WING_FOLD = 0.55;
const WING_BEATS = 5;
const WING_BEAT = 0.04;

export function wingBeat(phase: 0 | 1): { inputRange: number[]; outputRange: number[] } {
  const start = phase === 0 ? 0.02 : 0.52;
  const inputRange = [0, start], outputRange = [1, 1];
  for (let beat = 0; beat < WING_BEATS; beat++) {
    inputRange.push(fixed(start + WING_BEAT * (beat + 0.5)), fixed(start + WING_BEAT * (beat + 1)));
    outputRange.push(WING_FOLD, 1);
  }
  inputRange.push(1);
  outputRange.push(1);
  return { inputRange, outputRange };
}
