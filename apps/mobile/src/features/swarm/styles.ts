import { StyleSheet, useColorScheme } from "react-native";
import { theme } from "../../theme";
import { SEAT, swarmPalette, type Scheme, type SwarmPalette } from "./look";

function sheet(palette: SwarmPalette) {
  const rule = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule };
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: palette.canvas },
    fill: { flex: 1 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, paddingHorizontal: 16, paddingTop: 6, paddingBottom: 4, minHeight: 48 },
    headerLead: { flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 },
    machine: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: palette.ink },
    status: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 30, paddingVertical: 4, maxWidth: 170, paddingHorizontal: 11, borderRadius: theme.radius.capsule,
      backgroundColor: palette.cardHot, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    statusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: palette.hot },
    statusText: { flexShrink: 1, fontSize: 13, fontWeight: "600", color: palette.hot },
    content: { paddingHorizontal: 16, paddingBottom: 28 },
    toolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" },
    inline: { flexDirection: "row", alignItems: "center", gap: 6 },
    iconButton: { width: 48, height: 48, justifyContent: "center", alignItems: "center" },
    summary: { gap: 4, marginTop: 4 },
    summaryText: { flexGrow: 1, flexBasis: 160 },
    title: { fontSize: 28, lineHeight: 34, fontWeight: "700", color: palette.ink, letterSpacing: -0.5 },
    boardTitle: { fontSize: 22, lineHeight: 27, fontWeight: "700", color: palette.ink, letterSpacing: -0.3 },
    subtitle: { fontSize: 15, lineHeight: 21, color: palette.mutedInk, flexShrink: 1 },
    banner: { marginTop: 8 },
    queue: { minHeight: 48, minWidth: 48, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 6 },
    queueText: { fontSize: 15, fontWeight: "600", color: palette.ink, flexShrink: 1 },
    hotText: { color: palette.hot, fontWeight: "600" },
    liveText: { color: palette.reached },
    heading: { flexDirection: "row", alignItems: "baseline", gap: 8, paddingTop: 20, paddingBottom: 6, minHeight: 44 },
    postsHeader: { minHeight: 48, marginTop: 8, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    disclosure: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 8 },
    headingTitle: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: palette.ink },
    headingCount: { flexShrink: 1, fontSize: 13, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    card: { paddingVertical: 12, ...rule },
    pressed: { opacity: 0.72 },
    headMain: { gap: 4, minHeight: 48, justifyContent: "center" },
    titleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
    cardTitle: { flex: 1, fontSize: 16, lineHeight: 21, fontWeight: "600", color: palette.ink },
    detailRow: { flexDirection: "row", alignItems: "center", gap: 8 },
    detail: { flex: 1, fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    cost: { fontSize: 13, lineHeight: 18, fontWeight: "600", color: palette.ink, fontVariant: ["tabular-nums"] },
    asks: { fontSize: 14, fontWeight: "600", color: palette.hot },
    section: { gap: 2 },
    sectionRule: { marginTop: 6 },
    teamLink: { minHeight: 48, justifyContent: "center" },
    sectionLine: { flexDirection: "row", alignItems: "center", gap: 8 },
    sectionEnd: { marginLeft: "auto" },
    sectionTitle: { flexShrink: 1, fontSize: 15, lineHeight: 21, fontWeight: "600", color: palette.ink },
    sectionStatus: { flexShrink: 1, fontSize: 13, color: palette.mutedInk },
    seatRow: { flexDirection: "row" },
    seat: { flexDirection: "row", alignItems: "center", gap: SEAT.gap, minHeight: 48, paddingRight: SEAT.pad },
    seatName: { flexShrink: 1, fontSize: 15, lineHeight: 21, fontWeight: "500", color: palette.ink },
    earlier: { color: palette.mutedInk },
    foldedText: { flexShrink: 1, fontSize: 14, lineHeight: 19, color: palette.mutedInk },
    machineLine: { flexDirection: "row", flexWrap: "wrap", columnGap: 10, rowGap: 2, marginTop: 8 },
    machinePart: { fontSize: 13, lineHeight: 18, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    viewChoice: { minHeight: 48, minWidth: 48, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8 },
    viewLabel: { flexShrink: 1, fontSize: 15, fontWeight: "600", color: palette.ink },
    stops: { flexDirection: "row", flexGrow: 1, gap: 4, paddingVertical: 8, ...rule },
    stop: { minWidth: 48, minHeight: 48, paddingHorizontal: 4, flexGrow: 1, alignItems: "center", justifyContent: "center", gap: 3 },
    stopEmpty: { opacity: 0.55 },
    stopLabel: { fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    stopCount: { fontSize: 15, lineHeight: 19, fontWeight: "600", color: palette.ink, fontVariant: ["tabular-nums"] },
    lane: { paddingVertical: 10, gap: 4, ...rule },
    dots: { flexDirection: "row", alignItems: "center", gap: 3 },
    dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: palette.rule },
    dotReached: { backgroundColor: palette.reached },
    dotActive: { width: 14, backgroundColor: palette.ink },
    areaRow: { minHeight: 56, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    heat: { width: 22, height: 22, alignItems: "center", justifyContent: "center" },
    areaPath: { fontFamily: theme.mono, fontSize: 13, lineHeight: 18, color: palette.ink },
    faces: { flexDirection: "row", alignItems: "center", gap: 3 },
    more: { fontSize: 11, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    legend: { flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 4, marginTop: 4 },
    note: { flexDirection: "row", gap: 6 },
    noteText: { flex: 1, fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    row: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    rowIcon: { width: 22, alignItems: "center" },
    rowMain: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { fontSize: 15, fontWeight: "600", color: palette.ink },
    rowDetail: { fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    empty: { paddingVertical: 36, fontSize: 14, lineHeight: 20, color: palette.mutedInk, textAlign: "center" },
    aside: { marginTop: 12, fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    behind: { marginTop: 12, marginBottom: 6, fontSize: 13, lineHeight: 18, fontWeight: "600", color: palette.hot },
    body: { fontSize: 15, lineHeight: 22, color: palette.ink },
    task: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 },
    taskMain: { flex: 1, minWidth: 0, gap: 2 },
    taskTitle: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: palette.ink },
    taskOwner: { fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    post: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8, ...rule },
    postSelected: { borderBottomWidth: 0 },
    postMain: { flex: 1, minWidth: 0, gap: 2 },
    postMeta: { flexShrink: 1, fontSize: 13, lineHeight: 18, color: palette.mutedInk },
    postText: { fontSize: 15, lineHeight: 21, color: palette.ink },
    struck: { textDecorationLine: "line-through", color: palette.mutedInk },
    message: { gap: 8, paddingBottom: 16, ...rule },
    messageLabel: { fontSize: 13, lineHeight: 18, fontWeight: "600", color: palette.mutedInk },
    output: { fontFamily: theme.mono, fontSize: 13, lineHeight: 19, color: palette.ink },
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
  fact: { gap: 3, paddingHorizontal: 20, paddingVertical: 7 },
  factLabel: { fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  factValue: { fontSize: 15, lineHeight: 21, fontWeight: "500", color: theme.colors.ink },
  section: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 4, fontSize: 13, lineHeight: 18, fontWeight: "600", color: theme.colors.mutedInk },
  scroll: { flexGrow: 0 },
});
