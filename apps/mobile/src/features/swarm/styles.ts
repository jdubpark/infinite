import { StyleSheet, useColorScheme } from "react-native";
import { theme } from "../../theme";
import { BEE_INK, CELL_H, CELL_W, HONEY, STATE_COLOR, swarmPalette, type Scheme, type SwarmPalette } from "./look";

function sheet(palette: SwarmPalette) {
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: palette.canvas },
    fill: { flex: 1 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingHorizontal: 16, paddingTop: 6, paddingBottom: 4, minHeight: 48 },
    machine: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: palette.ink },
    content: { paddingHorizontal: 16, paddingBottom: 28 },
    title: { fontSize: 28, lineHeight: 34, fontWeight: "700", color: palette.ink, letterSpacing: -0.6, marginTop: 4 },
    subtitle: { marginTop: 2, fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    banner: { marginTop: 10 },
    strip: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 12 },
    pill: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28, paddingHorizontal: 10, borderRadius: theme.radius.capsule,
      backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    swatch: { width: 12, height: 12, borderRadius: 6, borderWidth: 1, borderColor: BEE_INK },
    pillCount: { fontSize: 13, fontWeight: "700", color: palette.ink, fontVariant: ["tabular-nums"] },
    pillLabel: { fontSize: 12, color: palette.mutedInk },
    queue: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 10, paddingHorizontal: 12,
      borderRadius: theme.radius.control, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    queueText: { flex: 1, fontSize: 14, fontWeight: "600", color: palette.ink },
    hotText: { color: palette.hot, fontWeight: "600" },
    liveText: { color: palette.reached },
    heading: { flexDirection: "row", alignItems: "center", gap: 7, paddingTop: 20, paddingBottom: 4, minHeight: 44 },
    headingTitle: { fontSize: 13, fontWeight: "700", color: palette.ink },
    headingCount: { fontSize: 13, color: palette.mutedInk },
    card: { marginTop: 10, gap: 8, padding: 12, borderRadius: theme.radius.card, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    cardHot: { backgroundColor: palette.cardHot, borderWidth: 1, borderColor: palette.cellHotRim },
    pressed: { opacity: 0.72 },
    head: { flexDirection: "row", alignItems: "center", gap: 8 },
    headMain: { flex: 1, minWidth: 0, gap: 4 },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
    cardTitle: { flex: 1, fontSize: 16, lineHeight: 21, fontWeight: "600", color: palette.ink },
    detailRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    detail: { flex: 1, fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    cost: { fontSize: 12, fontWeight: "600", color: palette.ink, fontVariant: ["tabular-nums"] },
    asks: { overflow: "hidden", paddingHorizontal: 7, borderRadius: 9, fontSize: 11, lineHeight: 18, fontWeight: "700", color: BEE_INK, backgroundColor: STATE_COLOR["needs-you"] },
    section: { gap: 6 },
    sectionRule: { paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.rule },
    sectionHead: { flexDirection: "row", alignItems: "baseline", gap: 8 },
    sectionTitle: { flexShrink: 1, fontSize: 13, fontWeight: "600", color: palette.ink },
    sectionStatus: { flexShrink: 1, fontSize: 12, color: palette.mutedInk },
    track: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 4, rowGap: 3 },
    step: { fontFamily: theme.mono, fontSize: 11, lineHeight: 18, color: palette.mutedInk },
    stepReached: { color: palette.reached },
    stepActive: { overflow: "hidden", paddingHorizontal: 6, borderRadius: 6, fontWeight: "700", color: BEE_INK, backgroundColor: HONEY },
    bee: { position: "absolute", width: CELL_W, height: CELL_H },
    layer: { position: "absolute", left: 0, top: 0, width: CELL_W, height: CELL_H },
    earlier: { opacity: 0.55 },
    chipSlot: { position: "absolute", left: 0, right: 0, top: 44, alignItems: "center" },
    chip: { minWidth: 22, height: 14, paddingHorizontal: 4, borderRadius: 7, alignItems: "center", justifyContent: "center",
      borderWidth: StyleSheet.hairlineWidth, borderColor: BEE_INK },
    chipText: { fontFamily: theme.mono, fontSize: 9, lineHeight: 12, fontWeight: "700", color: BEE_INK, includeFontPadding: false },
    note: { flexDirection: "row", gap: 6 },
    noteMark: { fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    noteText: { flex: 1, fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    row: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    rowIcon: { width: 22, alignItems: "center" },
    rowMain: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { fontSize: 15, fontWeight: "600", color: palette.ink },
    rowDetail: { fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    empty: { paddingVertical: 36, fontSize: 14, lineHeight: 20, color: palette.mutedInk, textAlign: "center" },
    aside: { marginTop: 12, fontSize: 12, lineHeight: 17, color: palette.mutedInk },
  });
}

function build(scheme: Scheme) {
  const palette = swarmPalette(theme.colors, scheme);
  return { scheme, palette, s: sheet(palette) };
}

export type SwarmTheme = ReturnType<typeof build>;

const THEMES: Record<Scheme, SwarmTheme> = { light: build("light"), dark: build("dark") };

export function useSwarmTheme(): SwarmTheme {
  return THEMES[useColorScheme() === "dark" ? "dark" : "light"];
}
