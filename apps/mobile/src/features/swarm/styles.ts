import { StyleSheet, useColorScheme } from "react-native";
import { theme } from "../../theme";
import { SEAT, swarmPalette, type Scheme, type SwarmPalette } from "./look";

function sheet(palette: SwarmPalette) {
  const rule = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule };
  return StyleSheet.create({
    safe: { flex: 1, backgroundColor: palette.canvas },
    fill: { flex: 1 },
    header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.row, paddingHorizontal: theme.space.inset, paddingTop: theme.space.iconGap, paddingBottom: theme.space.tight, minHeight: theme.size.target },
    headerLead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, flexShrink: 1 },
    machine: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: palette.ink },
    status: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap, minHeight: theme.size.chip, paddingVertical: theme.space.tight, maxWidth: theme.size.statusMax, paddingHorizontal: theme.space.row, borderRadius: theme.radius.capsule,
      backgroundColor: palette.cardHot, borderWidth: StyleSheet.hairlineWidth, borderColor: palette.rule },
    statusDot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule, backgroundColor: palette.hot },
    statusText: { flexShrink: 1, ...theme.type.label, fontWeight: "600", color: palette.hot },
    content: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.roomy },
    toolbar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, flexWrap: "wrap" },
    inline: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
    iconButton: { width: theme.size.target, height: theme.size.target, justifyContent: "center", alignItems: "center" },
    summary: { gap: theme.space.tight, marginTop: theme.space.tight },
    summaryText: { flexGrow: 1, flexBasis: theme.size.summaryMin },
    title: { ...theme.type.screen, fontWeight: "700", color: palette.ink },
    boardTitle: { ...theme.type.title, fontWeight: "700", color: palette.ink },
    subtitle: { ...theme.type.compact, color: palette.mutedInk, flexShrink: 1 },
    banner: { marginTop: theme.space.compact },
    queue: { minHeight: theme.size.target, minWidth: theme.size.target, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
    queueText: { ...theme.type.compact, fontWeight: "600", color: palette.ink, flexShrink: 1 },
    hotText: { color: palette.hot, fontWeight: "600" },
    liveText: { color: palette.reached },
    heading: { flexDirection: "row", alignItems: "baseline", gap: theme.space.compact, paddingTop: theme.space.group, paddingBottom: theme.space.iconGap, minHeight: theme.size.target },
    postsHeader: { minHeight: theme.size.target, marginTop: theme.space.compact, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact },
    disclosure: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact },
    headingTitle: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: palette.ink },
    headingCount: { flexShrink: 1, ...theme.type.label, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    card: { paddingVertical: theme.space.row, ...rule },
    pressed: { opacity: 0.72 },
    headMain: { gap: theme.space.tight, minHeight: theme.size.target, justifyContent: "center" },
    titleRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
    cardTitle: { flex: 1, ...theme.type.body, fontWeight: "600", color: palette.ink },
    detailRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
    detail: { flex: 1, ...theme.type.label, color: palette.mutedInk },
    cost: { ...theme.type.label, fontVariant: ["tabular-nums"], color: palette.mutedInk },
    asks: { ...theme.type.compact, fontWeight: "600", color: palette.hot },
    section: { gap: theme.space.micro },
    sectionRule: { marginTop: theme.space.iconGap },
    teamLink: { minHeight: theme.size.target, justifyContent: "center" },
    sectionLine: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
    sectionEnd: { marginLeft: "auto" },
    sectionTitle: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: palette.ink },
    sectionStatus: { flexShrink: 1, ...theme.type.label, color: palette.mutedInk },
    seatRow: { flexDirection: "row" },
    seat: { flexDirection: "row", alignItems: "center", gap: SEAT.gap, minHeight: theme.size.target, paddingRight: SEAT.pad },
    seatName: { flexShrink: 1, ...theme.type.compact, fontWeight: "500", color: palette.ink },
    earlier: { color: palette.mutedInk },
    foldedText: { flexShrink: 1, ...theme.type.compact, color: palette.mutedInk },
    machineLine: { flexDirection: "row", flexWrap: "wrap", columnGap: theme.space.compact, rowGap: theme.space.micro, marginTop: theme.space.compact },
    machinePart: { ...theme.type.label, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    viewChoice: { minHeight: theme.size.target, minWidth: theme.size.target, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingHorizontal: theme.space.compact },
    viewLabel: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: palette.ink },
    stops: { flexDirection: "row", flexGrow: 1, gap: theme.space.tight, paddingVertical: theme.space.compact, ...rule },
    stop: { minWidth: theme.size.target, minHeight: theme.size.target, paddingHorizontal: theme.space.tight, flexGrow: 1, alignItems: "center", justifyContent: "center", gap: theme.space.tight },
    stopEmpty: { opacity: 0.55 },
    stopLabel: { ...theme.type.label, color: palette.mutedInk },
    stopCount: { ...theme.type.compact, fontWeight: "600", color: palette.ink, fontVariant: ["tabular-nums"] },
    lane: { paddingVertical: theme.space.row, gap: theme.space.tight, ...rule },
    dots: { flexDirection: "row", alignItems: "center", gap: theme.space.tight },
    dot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule, backgroundColor: palette.rule },
    dotReached: { backgroundColor: palette.reached },
    dotActive: { width: theme.size.dot * 2, backgroundColor: palette.ink },
    areaRow: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    heat: { width: theme.icon.tab, height: theme.icon.tab, alignItems: "center", justifyContent: "center" },
    areaPath: { fontFamily: theme.mono, ...theme.type.label, color: palette.ink },
    faces: { flexDirection: "row", alignItems: "center", gap: theme.space.tight },
    more: { ...theme.type.caption, color: palette.mutedInk, fontVariant: ["tabular-nums"] },
    legend: { flexDirection: "row", flexWrap: "wrap", columnGap: theme.space.row, rowGap: theme.space.tight, marginTop: theme.space.tight },
    note: { flexDirection: "row", gap: theme.space.iconGap },
    noteText: { flex: 1, ...theme.type.label, color: palette.mutedInk },
    row: { minHeight: theme.size.field, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: palette.rule },
    rowIcon: { width: theme.icon.tab, alignItems: "center" },
    rowMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
    rowTitle: { ...theme.type.compact, fontWeight: "600", color: palette.ink },
    rowDetail: { ...theme.type.label, color: palette.mutedInk },
    empty: { paddingVertical: theme.space.block, ...theme.type.compact, color: palette.mutedInk, textAlign: "center" },
    aside: { marginTop: theme.space.row, ...theme.type.label, color: palette.mutedInk },
    behind: { marginTop: theme.space.row, marginBottom: theme.space.iconGap, ...theme.type.label, fontWeight: "600", color: palette.hot },
    body: { ...theme.type.compact, color: palette.ink },
    task: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.iconGap },
    taskMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
    taskTitle: { ...theme.type.compact, fontWeight: "600", color: palette.ink },
    taskOwner: { ...theme.type.label, color: palette.mutedInk },
    post: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, ...rule },
    postSelected: { borderBottomWidth: 0 },
    postMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
    postMeta: { flexShrink: 1, ...theme.type.label, color: palette.mutedInk },
    postText: { ...theme.type.compact, color: palette.ink },
    struck: { textDecorationLine: "line-through", color: palette.mutedInk },
    message: { gap: theme.space.compact, paddingBottom: theme.space.inset, ...rule },
    messageLabel: { ...theme.type.label, fontWeight: "600", color: palette.mutedInk },
    output: { fontFamily: theme.mono, ...theme.type.label, color: palette.ink },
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
  fact: { gap: theme.space.tight, paddingHorizontal: theme.space.group, paddingVertical: theme.space.compact },
  factLabel: { ...theme.type.label, color: theme.colors.mutedInk },
  factValue: { ...theme.type.compact, fontWeight: "500", color: theme.colors.ink },
  section: { paddingHorizontal: theme.space.group, paddingTop: theme.space.inset, paddingBottom: theme.space.tight, ...theme.type.label, fontWeight: "600", color: theme.colors.mutedInk },
  scroll: { flexGrow: 0 },
});
