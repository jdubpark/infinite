import { Platform } from "react-native";
import { breakpoint, icon, radius, space, stroke, touchTarget } from "./layout";

export { breakpoint, fitsInline, icon, radius, readingWidth, space, stroke, tabMetrics } from "./layout";

export const colors = {
  canvas: "#eeeee7",
  paper: "#fafaf6",
  ink: "#222a27",
  mutedInk: "#59645e",
  rule: "#d5d9d1",
  forest: "#23654e",
  white: "#ffffff",
  fieldRule: "#bcc6b9",
  placeholder: "#687469",
  focus: "#518d75",
  selectedRow: "#dce3d5",
  secondarySurface: "#edf0e7",
  secondaryInk: "#35533c",
  screenSurface: "#eef1e9",
  screenInk: "#334431",
  running: "#307d54",
  warningSurface: "#f7e8ce",
  warningInk: "#724314",
  error: "#9d382a",
  terminalSurface: "#202923",
  terminalInk: "#e4e9de",
  glass: "rgba(252,252,249,0.86)",
  glassRim: "rgba(34,42,39,0.10)",
  scrim: "rgba(24,30,27,0.28)",
} as const;

export const mono = Platform.OS === "ios" ? "Menlo" : "monospace";

const ios = Platform.OS === "ios";
export const type = {
  caption: { fontSize: 12, lineHeight: 16 },
  label: { fontSize: 13, lineHeight: 18 },
  compact: { fontSize: ios ? 15 : 14, lineHeight: 20 },
  body: { fontSize: ios ? 17 : 16, lineHeight: ios ? 22 : 24 },
  heading: { fontSize: ios ? 20 : 18, lineHeight: ios ? 25 : 24 },
  title: { fontSize: ios ? 22 : 20, lineHeight: ios ? 28 : 24 },
  screen: { fontSize: ios ? 28 : 24, lineHeight: ios ? 34 : 32 },
  large: { fontSize: 34, lineHeight: ios ? 41 : 44 },
} as const;

export const size = {
  dot: icon.dot,
  check: icon.action,
  badge: 20,
  chip: 28,
  smallButton: 32,
  iconButton: 40,
  target: touchTarget,
  field: 52,
  bar: 56,
  row: 64,
  tallRow: 3 * type.compact.lineHeight + space.row,
  avatarSmall: 24,
  avatarMedium: 32,
  avatar: 40,
  iconColumn: icon.action + space.compact,
  compactColumn: 64,
  keyColumn: 80,
  labelColumn: 112,
  numericField: 88,
  speakerColumn: 88,
  chartHeight: 56,
  sparklineWidth: 56,
  summaryMin: 160,
  figureMin: 136,
  progressShort: 40,
  progressWidth: 56,
  grabber: 36,
  progress: 4,
  statusMax: 176,
  preview: 320,
  recordMax: 16 * type.caption.lineHeight + space.inset,
  sourcePreview: 10 * type.caption.lineHeight + space.group,
  shortEditor: 2 * type.body.lineHeight + 2 * space.row,
  editorMin: 4 * type.body.lineHeight + 2 * space.compact,
  editorMax: 6 * type.body.lineHeight + 2 * space.row,
} as const;

export function avatarMetrics(diameter: number) {
  const initials = diameter <= size.avatarSmall ? type.caption
    : diameter <= size.avatarMedium ? type.label
    : diameter <= size.avatar ? type.compact
    : diameter <= size.avatar + space.inset ? type.heading : type.screen;
  const dot = Math.max(size.dot, Math.round(diameter / 4));
  return { initials, dot };
}

const frame = {
  reading: { alignSelf: "center", width: "100%", maxWidth: breakpoint.large },
  sheet: { alignSelf: "center", width: "100%", maxWidth: breakpoint.medium },
  backdrop: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
} as const;

export const lift = { boxShadow: "0 6px 18px rgba(24,30,27,0.14)" } as const;

export const theme = { colors, mono, radius, space, type, icon, size, stroke, breakpoint, frame, lift } as const;
