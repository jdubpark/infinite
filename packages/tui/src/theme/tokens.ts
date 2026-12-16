import {
  Attr,
  DEFAULT_COLOR,
  ansi16,
  createStyle,
  hexToRgb,
  type Color,
  type Style,
} from "../render/cell.js";

export type ThemeName = "paper" | "dark" | "ansi" | "no-color";
export type ThemePreference = "auto" | ThemeName;
export type ThemeColorDepth = "truecolor" | "256" | "16" | "none";

export interface ThemePaletteHex {
  readonly canvas: string;
  readonly rail: string;
  readonly ink: string;
  readonly mutedInk: string;
  readonly rule: string;
  readonly selectedRow: string;
  readonly accent: string;
  readonly working: string;
  readonly needsYou: string;
  readonly needsYouSurface: string;
  readonly inReview: string;
  readonly fault: string;
  readonly codeSurface: string;
  readonly codeInk: string;
  readonly diffAddBg: string;
  readonly diffAddFg: string;
  readonly diffDelBg: string;
  readonly diffDelFg: string;
  readonly diffHunkBg: string;
  readonly diffHunkFg: string;
}

export const WARM_PAPER_HEX: ThemePaletteHex = Object.freeze({
  canvas: "#fafaf6",
  rail: "#eeeee7",
  ink: "#222a27",
  mutedInk: "#59645e",
  rule: "#d5d9d1",
  selectedRow: "#dce3d5",
  accent: "#23654e",
  working: "#307d54",
  needsYou: "#724314",
  needsYouSurface: "#f7e8ce",
  inReview: "#23654e",
  fault: "#9d382a",
  codeSurface: "#eef1e9",
  codeInk: "#334431",
  diffAddBg: "#e3efe4",
  diffAddFg: "#23654e",
  diffDelBg: "#f6e4e1",
  diffDelFg: "#9d382a",
  diffHunkBg: "#eeeee7",
  diffHunkFg: "#59645e",
});

export const FOREST_DARK_HEX: ThemePaletteHex = Object.freeze({
  canvas: "#1b2320",
  rail: "#202923",
  ink: "#e6ebe3",
  mutedInk: "#86938c",
  rule: "#32403a",
  selectedRow: "#2a3b33",
  accent: "#5ac98f",
  working: "#5ac98f",
  needsYou: "#f2b23e",
  needsYouSurface: "#352b1a",
  inReview: "#6aaee6",
  fault: "#e5645a",
  codeSurface: "#202923",
  codeInk: "#e4e9de",
  diffAddBg: "#1e3328",
  diffAddFg: "#5ac98f",
  diffDelBg: "#382221",
  diffDelFg: "#e5645a",
  diffHunkBg: "#23303a",
  diffHunkFg: "#6aaee6",
});

export interface ThemeColors {
  readonly canvas: Color;
  readonly rail: Color;
  readonly ink: Color;
  readonly mutedInk: Color;
  readonly rule: Color;
  readonly selectedRow: Color;
  readonly accent: Color;
  readonly working: Color;
  readonly needsYou: Color;
  readonly needsYouSurface: Color;
  readonly inReview: Color;
  readonly fault: Color;
  readonly codeSurface: Color;
  readonly codeInk: Color;
  readonly diffAddBg: Color;
  readonly diffAddFg: Color;
  readonly diffDelBg: Color;
  readonly diffDelFg: Color;
  readonly diffHunkBg: Color;
  readonly diffHunkFg: Color;
}

export interface ThemeStyles {
  readonly base: Style;
  readonly rail: Style;
  readonly selected: Style;
  readonly muted: Style;
  readonly rule: Style;
  readonly accent: Style;
  readonly working: Style;
  readonly needsYou: Style;
  readonly inReview: Style;
  readonly fault: Style;
  readonly heading: Style;
  readonly code: Style;
  readonly diffAdd: Style;
  readonly diffDel: Style;
  readonly diffHunk: Style;
}

export interface Theme {
  readonly name: ThemeName;
  readonly colorEnabled: boolean;
  readonly colorDepth: ThemeColorDepth;
  readonly selectedMarker: string;
  readonly hex?: ThemePaletteHex;
  readonly colors: ThemeColors;
  readonly styles: ThemeStyles;
}

function buildTruecolorColors(hex: ThemePaletteHex): ThemeColors {
  return {
    canvas: hexToRgb(hex.canvas),
    rail: hexToRgb(hex.rail),
    ink: hexToRgb(hex.ink),
    mutedInk: hexToRgb(hex.mutedInk),
    rule: hexToRgb(hex.rule),
    selectedRow: hexToRgb(hex.selectedRow),
    accent: hexToRgb(hex.accent),
    working: hexToRgb(hex.working),
    needsYou: hexToRgb(hex.needsYou),
    needsYouSurface: hexToRgb(hex.needsYouSurface),
    inReview: hexToRgb(hex.inReview),
    fault: hexToRgb(hex.fault),
    codeSurface: hexToRgb(hex.codeSurface),
    codeInk: hexToRgb(hex.codeInk),
    diffAddBg: hexToRgb(hex.diffAddBg),
    diffAddFg: hexToRgb(hex.diffAddFg),
    diffDelBg: hexToRgb(hex.diffDelBg),
    diffDelFg: hexToRgb(hex.diffDelFg),
    diffHunkBg: hexToRgb(hex.diffHunkBg),
    diffHunkFg: hexToRgb(hex.diffHunkFg),
  };
}

function buildStyles(
  colors: ThemeColors,
  mode: ThemeName,
): ThemeStyles {
  const inverseSelect = mode === "ansi" || mode === "no-color";
  const warnBg = mode === "paper" ? colors.needsYouSurface : colors.canvas;
  return {
    base: createStyle({ fg: colors.ink, bg: colors.canvas }),
    rail: createStyle({ fg: colors.ink, bg: colors.rail }),
    selected: createStyle({
      fg: colors.ink,
      bg: colors.selectedRow,
      attrs: inverseSelect ? Attr.Inverse : Attr.None,
    }),
    muted: createStyle({
      fg: colors.mutedInk,
      bg: colors.canvas,
      attrs: mode === "ansi" || mode === "no-color" ? Attr.Dim : Attr.None,
    }),
    rule: createStyle({
      fg: colors.rule,
      bg: colors.canvas,
      attrs: mode === "ansi" ? Attr.Dim : Attr.None,
    }),
    accent: createStyle({
      fg: colors.accent,
      bg: colors.canvas,
      attrs: mode === "no-color" ? Attr.Bold : Attr.None,
    }),
    working: createStyle({
      fg: colors.working,
      bg: colors.canvas,
      attrs: mode === "no-color" ? Attr.Bold : Attr.None,
    }),
    needsYou: createStyle({
      fg: colors.needsYou,
      bg: warnBg,
      attrs: Attr.Bold,
    }),
    inReview: createStyle({
      fg: colors.inReview,
      bg: colors.canvas,
    }),
    fault: createStyle({
      fg: colors.fault,
      bg: colors.canvas,
      attrs: Attr.Bold,
    }),
    heading: createStyle({
      fg: colors.accent,
      bg: colors.canvas,
      attrs: Attr.Bold,
    }),
    code: createStyle({
      fg: colors.codeInk,
      bg: colors.codeSurface,
    }),
    diffAdd: createStyle({
      fg: colors.diffAddFg,
      bg: colors.diffAddBg,
      attrs: mode === "no-color" ? Attr.Bold : Attr.None,
    }),
    diffDel: createStyle({
      fg: colors.diffDelFg,
      bg: colors.diffDelBg,
      attrs: mode === "no-color" ? Attr.Dim : Attr.None,
    }),
    diffHunk: createStyle({
      fg: colors.diffHunkFg,
      bg: colors.diffHunkBg,
      attrs: Attr.Bold,
    }),
  };
}

const WARM_PAPER_COLORS = buildTruecolorColors(WARM_PAPER_HEX);
const FOREST_DARK_COLORS = buildTruecolorColors(FOREST_DARK_HEX);

const ANSI_16_COLORS: ThemeColors = {
  canvas: DEFAULT_COLOR,
  rail: DEFAULT_COLOR,
  ink: DEFAULT_COLOR,
  mutedInk: ansi16(8),
  rule: ansi16(8),
  selectedRow: DEFAULT_COLOR,
  accent: ansi16(2),
  working: ansi16(2),
  needsYou: ansi16(3),
  needsYouSurface: DEFAULT_COLOR,
  inReview: ansi16(6),
  fault: ansi16(1),
  codeSurface: DEFAULT_COLOR,
  codeInk: DEFAULT_COLOR,
  diffAddBg: DEFAULT_COLOR,
  diffAddFg: ansi16(2),
  diffDelBg: DEFAULT_COLOR,
  diffDelFg: ansi16(1),
  diffHunkBg: DEFAULT_COLOR,
  diffHunkFg: ansi16(6),
};

const NO_COLOR_COLORS: ThemeColors = {
  canvas: DEFAULT_COLOR,
  rail: DEFAULT_COLOR,
  ink: DEFAULT_COLOR,
  mutedInk: DEFAULT_COLOR,
  rule: DEFAULT_COLOR,
  selectedRow: DEFAULT_COLOR,
  accent: DEFAULT_COLOR,
  working: DEFAULT_COLOR,
  needsYou: DEFAULT_COLOR,
  needsYouSurface: DEFAULT_COLOR,
  inReview: DEFAULT_COLOR,
  fault: DEFAULT_COLOR,
  codeSurface: DEFAULT_COLOR,
  codeInk: DEFAULT_COLOR,
  diffAddBg: DEFAULT_COLOR,
  diffAddFg: DEFAULT_COLOR,
  diffDelBg: DEFAULT_COLOR,
  diffDelFg: DEFAULT_COLOR,
  diffHunkBg: DEFAULT_COLOR,
  diffHunkFg: DEFAULT_COLOR,
};

export const WARM_PAPER_THEME: Theme = Object.freeze({
  name: "paper",
  colorEnabled: true,
  colorDepth: "truecolor",
  selectedMarker: "▸",
  hex: WARM_PAPER_HEX,
  colors: WARM_PAPER_COLORS,
  styles: buildStyles(WARM_PAPER_COLORS, "paper"),
});

export const FOREST_DARK_THEME: Theme = Object.freeze({
  name: "dark",
  colorEnabled: true,
  colorDepth: "truecolor",
  selectedMarker: "▸",
  hex: FOREST_DARK_HEX,
  colors: FOREST_DARK_COLORS,
  styles: buildStyles(FOREST_DARK_COLORS, "dark"),
});

export const ANSI_16_THEME: Theme = Object.freeze({
  name: "ansi",
  colorEnabled: true,
  colorDepth: "16",
  selectedMarker: "▸",
  colors: ANSI_16_COLORS,
  styles: buildStyles(ANSI_16_COLORS, "ansi"),
});

export const NO_COLOR_THEME: Theme = Object.freeze({
  name: "no-color",
  colorEnabled: false,
  colorDepth: "none",
  selectedMarker: ">",
  colors: NO_COLOR_COLORS,
  styles: buildStyles(NO_COLOR_COLORS, "no-color"),
});

export const THEMES: Readonly<Record<ThemeName, Theme>> = Object.freeze({
  paper: WARM_PAPER_THEME,
  dark: FOREST_DARK_THEME,
  ansi: ANSI_16_THEME,
  "no-color": NO_COLOR_THEME,
});

export interface ResolveThemeOptions {
  readonly appearance?: "light" | "dark";
  readonly colorDepth?: ThemeColorDepth;
  readonly noColor?: boolean;
}

export function resolveTheme(
  preference: ThemePreference = "auto",
  options?: ResolveThemeOptions,
): Theme {
  if (options?.noColor || options?.colorDepth === "none" || preference === "no-color") {
    return NO_COLOR_THEME;
  }
  if (preference === "ansi" || options?.colorDepth === "16") {
    return ANSI_16_THEME;
  }
  if (preference === "paper") return WARM_PAPER_THEME;
  if (preference === "dark") return FOREST_DARK_THEME;
  return options?.appearance === "light" ? WARM_PAPER_THEME : FOREST_DARK_THEME;
}

export type AgentState =
  | "working"
  | "waiting"
  | "needs-you"
  | "in-review"
  | "queued"
  | "reported"
  | "stopped"
  | "fault";

export type AgentStateColorRole = "working" | "mutedInk" | "needsYou" | "inReview" | "ink" | "fault";

export interface AgentStateMark {
  readonly state: AgentState;
  readonly glyph: string;
  readonly label: string;
  readonly noColorTag: string;
  readonly colorRole: AgentStateColorRole;
}

export const AGENT_STATE_MARKS: Readonly<Record<AgentState, AgentStateMark>> = Object.freeze({
  working: Object.freeze({
    state: "working",
    glyph: "●",
    label: "working",
    noColorTag: "[WORKING]",
    colorRole: "working",
  }),
  waiting: Object.freeze({
    state: "waiting",
    glyph: "◐",
    label: "waiting",
    noColorTag: "[WAITING]",
    colorRole: "mutedInk",
  }),
  "needs-you": Object.freeze({
    state: "needs-you",
    glyph: "◉",
    label: "needs you",
    noColorTag: "[NEEDS YOU]",
    colorRole: "needsYou",
  }),
  "in-review": Object.freeze({
    state: "in-review",
    glyph: "◎",
    label: "in review",
    noColorTag: "[IN REVIEW]",
    colorRole: "inReview",
  }),
  queued: Object.freeze({
    state: "queued",
    glyph: "◌",
    label: "queued",
    noColorTag: "[QUEUED]",
    colorRole: "mutedInk",
  }),
  reported: Object.freeze({
    state: "reported",
    glyph: "○",
    label: "reported",
    noColorTag: "[REPORTED]",
    colorRole: "ink",
  }),
  stopped: Object.freeze({
    state: "stopped",
    glyph: "▪",
    label: "stopped",
    noColorTag: "[STOPPED]",
    colorRole: "mutedInk",
  }),
  fault: Object.freeze({
    state: "fault",
    glyph: "◆",
    label: "fault",
    noColorTag: "[FAULT]",
    colorRole: "fault",
  }),
});

export function formatAgentState(
  state: AgentState,
  theme: Theme,
): { readonly text: string; readonly style: Style; readonly mark: AgentStateMark } {
  const mark = AGENT_STATE_MARKS[state];
  const text = theme.colorEnabled
    ? `${mark.glyph} ${mark.label}`
    : `${mark.glyph} ${mark.noColorTag}`;

  let style: Style;
  switch (mark.colorRole) {
    case "working":
      style = theme.styles.working;
      break;
    case "needsYou":
      style = theme.styles.needsYou;
      break;
    case "inReview":
      style = theme.styles.inReview;
      break;
    case "fault":
      style = theme.styles.fault;
      break;
    case "ink":
      style = theme.styles.base;
      break;
    case "mutedInk":
      style = theme.styles.muted;
      break;
  }

  return { text, style, mark };
}

export { Attr, DEFAULT_COLOR, ansi16, hexToRgb, type Color, type Style } from "../render/cell.js";
