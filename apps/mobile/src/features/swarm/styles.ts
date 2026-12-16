import { StyleSheet, useColorScheme } from "react-native";
import { theme } from "../../theme";
import { ALERT, BANANA, PERCH, PIXEL_INK, mix, swarmPalette, type Scheme, type SwarmPalette } from "./look";

function sheet(palette: SwarmPalette) {
  const crown = palette.scheme === "light" ? mix(BANANA, palette.ink, 0.45) : BANANA;
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: palette.canvas },
    fill: { flex: 1 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingHorizontal: 16, paddingTop: 6, paddingBottom: 4, minHeight: 48 },
    headerLead: { flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 },
    machine: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: palette.ink },
    status: { flexDirection: "row", alignItems: "center", gap: 6, height: 30, maxWidth: 170, paddingHorizontal: 11, borderRadius: theme.radius.capsule,
      backgroundColor: palette.cardHot, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    statusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: palette.hot },
    statusText: { fontSize: 12, fontWeight: "600", color: palette.hot },
    content: { paddingHorizontal: 16, paddingBottom: 28 },
    hero: { flexDirection: "row", alignItems: "flex-end", gap: 14, marginTop: 6 },
    heroText: { flex: 1, minWidth: 0, gap: 3 },
    title: { fontSize: 28, lineHeight: 34, fontWeight: "700", color: palette.ink, letterSpacing: -0.6 },
    boardTitle: { fontSize: 22, lineHeight: 27, fontWeight: "700", color: palette.ink, letterSpacing: -0.3 },
    subtitle: { fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    banner: { marginTop: 10 },
    strip: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 12 },
    pill: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, paddingHorizontal: 10, borderRadius: theme.radius.capsule,
      backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    mark: { fontSize: 13, lineHeight: 17, fontWeight: "700" },
    pillCount: { fontSize: 13, fontWeight: "700", color: palette.ink, fontVariant: ["tabular-nums"] },
    pillLabel: { fontSize: 12, color: palette.mutedInk },
    queue: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 10, paddingHorizontal: 12,
      borderRadius: theme.radius.control, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    queueText: { flex: 1, fontSize: 14, fontWeight: "600", color: palette.ink },
    hotText: { color: palette.hot, fontWeight: "600" },
    liveText: { color: palette.reached },
    heading: { flexDirection: "row", alignItems: "baseline", gap: 7, paddingTop: 20, paddingBottom: 4, minHeight: 44 },
    headingTitle: { fontSize: 13, fontWeight: "700", color: palette.ink },
    headingCount: { flexShrink: 1, fontSize: 13, color: palette.mutedInk },
    card: { marginTop: 10, gap: 8, padding: 12, borderRadius: theme.radius.card, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    cardHot: { backgroundColor: palette.cardHot, borderWidth: 1, borderColor: ALERT },
    pressed: { opacity: 0.72 },
    headMain: { gap: 4 },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
    cardTitle: { flex: 1, fontSize: 16, lineHeight: 21, fontWeight: "600", color: palette.ink },
    detailRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    detail: { flex: 1, fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    cost: { fontSize: 12, fontWeight: "600", color: palette.ink, fontVariant: ["tabular-nums"] },
    asks: { overflow: "hidden", paddingHorizontal: 7, borderRadius: 9, fontSize: 11, lineHeight: 18, fontWeight: "700", color: PIXEL_INK, backgroundColor: ALERT },
    section: { gap: 6 },
    sectionRule: { paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.rule },
    sectionHead: { gap: 4 },
    sectionLine: { flexDirection: "row", alignItems: "center", gap: 8 },
    sectionEnd: { marginLeft: "auto" },
    sectionTitle: { flexShrink: 1, fontSize: 13, fontWeight: "600", color: palette.ink },
    sectionStatus: { flexShrink: 1, fontSize: 12, color: palette.mutedInk },
    branchWord: { fontFamily: theme.mono, fontSize: 11, lineHeight: 16, color: palette.mutedInk },
    branchName: { color: palette.reached, fontWeight: "600" },
    track: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 4, rowGap: 3 },
    step: { fontFamily: theme.mono, fontSize: 11, lineHeight: 18, color: palette.mutedInk },
    stepReached: { color: palette.reached },
    stepActive: { overflow: "hidden", paddingHorizontal: 6, borderRadius: 6, fontWeight: "700", color: PIXEL_INK, backgroundColor: BANANA },
    roster: { gap: 8 },
    perchRow: { flexDirection: "row" },
    perch: { flexDirection: "row", alignItems: "flex-end", gap: PERCH.gap, minHeight: 44 },
    perchArt: { alignItems: "center", justifyContent: "flex-end" },
    perchText: { flex: 1, minWidth: 0, paddingBottom: 3, gap: 1 },
    perchNameRow: { flexDirection: "row", alignItems: "baseline", gap: 3 },
    perchName: { flexShrink: 1, fontSize: 12, lineHeight: 15, fontWeight: "700" },
    crown: { flexShrink: 0, color: crown },
    perchStatus: { fontSize: 11, lineHeight: 14, color: palette.ink },
    perchSeen: { fontSize: 10, lineHeight: 13, color: palette.mutedInk },
    earlier: { opacity: 0.55 },
    bark: { pointerEvents: "none" },
    layer: { position: "absolute", left: 0, top: 0, pointerEvents: "none" },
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
    behind: { marginTop: 12, marginBottom: 6, fontSize: 12, lineHeight: 17, fontWeight: "600", color: palette.hot },
    body: { fontSize: 13, lineHeight: 19, color: palette.ink },
    task: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    taskMain: { flex: 1, minWidth: 0, gap: 1 },
    taskTitle: { fontSize: 14, lineHeight: 19, color: palette.ink },
    taskMeta: { fontSize: 11, lineHeight: 15, color: palette.mutedInk },
    taskOwner: { fontWeight: "700" },
    post: { minHeight: 44, flexDirection: "row", gap: 8, paddingVertical: 7, paddingHorizontal: 6, borderRadius: theme.radius.control },
    postSelected: { backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    postSeq: { width: 30, fontFamily: theme.mono, fontSize: 11, lineHeight: 17, color: palette.mutedInk },
    postMain: { flex: 1, minWidth: 0, gap: 1 },
    postMeta: { fontSize: 11, lineHeight: 15, color: palette.mutedInk },
    postAuthor: { fontWeight: "700", color: palette.ink },
    postText: { fontSize: 13, lineHeight: 18, color: palette.ink },
    struck: { textDecorationLine: "line-through", color: palette.mutedInk },
    message: { marginTop: 4, gap: 8, padding: 12, borderRadius: theme.radius.panel, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    messageLabel: { fontSize: 11, lineHeight: 15, fontWeight: "700", color: palette.mutedInk },
    messageMeta: { fontSize: 12, lineHeight: 17, color: palette.mutedInk },
    output: { fontFamily: theme.mono, fontSize: 11, lineHeight: 16, color: palette.ink },
    link: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 16, paddingHorizontal: 12,
      borderRadius: theme.radius.control, backgroundColor: palette.card, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
  });
}

function build(scheme: Scheme) {
  const palette = swarmPalette(theme.colors, scheme);
  return { palette, s: sheet(palette) };
}

export type SwarmTheme = ReturnType<typeof build>;

const THEMES: Record<Scheme, SwarmTheme> = { light: build("light"), dark: build("dark") };

export function useSwarmTheme(): SwarmTheme {
  return THEMES[useColorScheme() === "dark" ? "dark" : "light"];
}

export const sheetStyles = StyleSheet.create({
  hero: { alignItems: "center", paddingVertical: 10 },
  fact: { flexDirection: "row", gap: 12, paddingHorizontal: 20, paddingVertical: 7 },
  factLabel: { width: 92, fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  factValue: { flex: 1, fontSize: 13, lineHeight: 18, fontWeight: "600", color: theme.colors.ink },
});
