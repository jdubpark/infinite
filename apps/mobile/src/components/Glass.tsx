import { useEffect, useState, type ReactNode } from "react";
import { Animated, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import { Modal } from "./Modal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { StatusKind } from "../status";
import { fitsInline, theme } from "../theme";
import { Glyph, StatusIcon, type GlyphName } from "./Icon";

export function GlassButton({ glyph, label, onPress, disabled, primary, size = theme.size.iconButton }: {
  glyph: GlyphName; label: string; onPress: () => void; disabled?: boolean; primary?: boolean; size?: number;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [s.target, pressed && (primary ? s.pressed : s.sheetRowPressed), disabled && s.dim]}>
    <View style={[s.iconButton, { width: size, height: size }, primary && s.primary]}>
      <Glyph name={glyph} size={size >= theme.size.target ? theme.icon.tab : theme.icon.action} color={primary ? theme.colors.white : theme.colors.secondaryInk} />
    </View>
  </Pressable>;
}

export function TopBar({ backLabel, onBack, title, right, onLayout }: { onLayout?: (event: LayoutChangeEvent) => void; backLabel?: string; onBack?: () => void; title?: ReactNode; right?: ReactNode }) {
  return <View onLayout={onLayout} style={[s.bar, !!title && s.wrap]}>
    {onBack ? <GlassButton glyph="back" label={`Back to ${backLabel ?? "previous screen"}`} onPress={onBack} /> : null}
    {typeof title === "string" ? <Text accessibilityRole="header" accessibilityLabel={title} style={s.barTitle} numberOfLines={2}>{title}</Text> : title ? <View style={s.barTitleSlot}>{title}</View> : <View style={s.fill} />}
    {right ? <View style={s.barRight}>{right}</View> : null}
  </View>;
}

export function LiveStatus({ online, loading, seen, stale, colors }: {
  online: boolean; loading?: boolean; seen?: string; stale?: boolean; colors?: { live: string; muted: string };
}) {
  const label = online ? "Live" : stale ? seen ? `Offline · ${seen}` : "Offline" : loading || !seen ? "Connecting" : "Checking";
  const offline = !online && Boolean(stale);
  return <View accessible accessibilityLabel={online ? `Up to date${seen ? `, updated ${seen}` : ""}` : offline ? label : "Checking connection"} style={[s.status, offline && s.statusOff]}>
    <View style={[s.statusDot, !online && s.statusDotWaiting, colors && { backgroundColor: online ? colors.live : colors.muted }, offline && s.statusDotOff]} />
    <Text style={[s.statusText, colors && { color: online ? colors.live : colors.muted }, offline && s.statusTextOff]}>{label}</Text>
  </View>;
}

export function Chip({ kind, fraction, icon, label, tone, selected, onPress, accessibilityLabel }: {
  kind?: StatusKind; fraction?: number; icon?: ReactNode; label: string; tone?: "attention" | "error"; selected?: boolean; onPress?: () => void; accessibilityLabel?: string;
}) {
  const body = <>
    {kind ? <StatusIcon kind={kind} fraction={fraction} size={theme.icon.inline} /> : icon}
    <Text style={[s.chipText, tone === "attention" && s.chipTextAttention, tone === "error" && s.chipTextError, selected && s.chipTextSelected]} numberOfLines={1}>{label}</Text>
  </>;
  const style = [s.chip, tone === "attention" && s.chipAttention, tone === "error" && s.chipError, selected && s.chipSelected];
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityState={selected === undefined ? undefined : { selected }} accessibilityLabel={accessibilityLabel ?? label} onPress={onPress}
        style={({ pressed }) => [s.target, pressed && s.pressed]}><View style={style}>{body}</View></Pressable>
    : <View accessible accessibilityLabel={accessibilityLabel ?? label} style={style}>{body}</View>;
}

export type SegmentOption<T extends string> = { value: T; label: string; count?: number; attention?: boolean; glyph?: GlyphName };

export function Segmented<T extends string>({ options, value, onChange, style }: { options: SegmentOption<T>[]; value: T; onChange: (value: T) => void; style?: StyleProp<ViewStyle> }) {
  const { width, fontScale } = useWindowDimensions();
  const compact = options.length >= 3 && !fitsInline(width, fontScale);
  const scrollable = compact && fontScale > 1.2;
  const stackCount = compact && options.some(option => option.count);
  const items = options.map(option => {
    const selected = option.value === value;
    return <Pressable key={option.value} accessibilityRole="tab" accessibilityState={{ selected }} accessibilityLabel={`${option.label}${option.count ? `, ${option.count}${option.attention ? " need you" : ""}` : ""}`}
      onPress={() => onChange(option.value)}
      style={({ pressed }) => [s.segment, compact && s.compact, scrollable && s.segmentScroll, stackCount && s.stacked, selected && s.segmentOn, pressed && s.pressed]}>
      {option.glyph && !compact ? <Glyph name={option.glyph} size={theme.icon.small} color={selected ? theme.colors.forest : theme.colors.mutedInk} /> : null}
      <Text numberOfLines={scrollable ? 1 : undefined} style={[s.segmentText, scrollable && s.segmentScroll, selected && s.segmentTextOn]}>{option.label}</Text>
      {option.count ? <Text style={[s.badge, option.attention && s.badgeAttention]}>{option.count}</Text> : null}
    </Pressable>;
  });
  return <View accessibilityRole="tablist" style={[s.track, style]}>
    {scrollable
      ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={s.fill} contentContainerStyle={s.trackScroll}>{items}</ScrollView>
      : items}
  </View>;
}

export function Sheet({ visible, onClose, title, children }: { visible: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const maxHeight = Math.max(0, height - insets.top - theme.space.inset);
  const [{ rise, translateY }] = useState(() => {
    const value = new Animated.Value(0);
    return { rise: value, translateY: value.interpolate({ inputRange: [0, 1], outputRange: [420, 0] }) };
  });
  useEffect(() => {
    if (visible) Animated.spring(rise, { toValue: 1, useNativeDriver: true, damping: 22, stiffness: 220, mass: 0.8 }).start();
    else rise.setValue(0);
  }, [visible, rise]);
  return <Modal visible={visible} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={onClose}>
    <Pressable accessible={false} style={s.scrim} onPress={onClose} />
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} pointerEvents="box-none" style={[s.sheetFrame, { paddingLeft: insets.left + theme.space.compact, paddingRight: insets.right + theme.space.compact }]}>
      <Animated.View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[s.sheet, { maxHeight, paddingBottom: Math.max(insets.bottom, theme.space.row) + theme.space.compact, transform: [{ translateY }] }]}>
        <View style={s.grabber} />
        <View style={s.sheetHead}>
          <Text style={s.sheetTitle} numberOfLines={2} accessibilityRole="header">{title}</Text>
          <GlassButton glyph="close" label="Close" size={theme.size.iconButton} onPress={onClose} />
        </View>
        {children}
      </Animated.View>
    </KeyboardAvoidingView>
  </Modal>;
}

export function SheetRow({ glyph, icon, label, detail, onPress, destructive, selected, disabled }: {
  glyph?: GlyphName; icon?: ReactNode; label: string; detail?: string; onPress: () => void; destructive?: boolean; selected?: boolean; disabled?: boolean;
}) {
  const ink = destructive ? theme.colors.error : theme.colors.ink;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [s.sheetRow, pressed && s.sheetRowPressed, disabled && s.dim]}>
    {icon || glyph ? <View style={s.sheetIcon}>{icon ?? (glyph ? <Glyph name={glyph} size={theme.icon.action} color={ink} /> : null)}</View> : null}
    <View style={s.fill}>
      <Text style={[s.sheetLabel, { color: ink }, selected && s.selectedLabel]}>{label}</Text>
      {detail ? <Text style={s.sheetDetail}>{detail}</Text> : null}
    </View>
    {selected ? <Glyph name="check" size={theme.icon.small} color={theme.colors.forest} /> : null}
  </Pressable>;
}

export function ProgressBar({ done, total, width = theme.size.progressWidth }: { done: number; total: number; width?: number }) {
  const share = total ? Math.min(1, done / total) : 0;
  return <View accessible accessibilityLabel={`${done} of ${total} done`} style={[s.progress, { width }]}>
    <View style={[s.progressFill, { width: Math.max(share ? theme.size.progress : 0, width * share) }]} />
  </View>;
}

export function Card({ children, attention, style }: { children: ReactNode; attention?: boolean; style?: StyleProp<ViewStyle> }) {
  return <View style={[s.card, attention && s.cardAttention, style]}>{children}</View>;
}

export function GroupHeader({ kind, title, count, collapsed, onToggle }: { kind?: StatusKind; title: string; count: number; collapsed?: boolean; onToggle?: () => void }) {
  const body = <>
    {kind ? <StatusIcon kind={kind} size={theme.icon.inline} /> : null}
    <Text style={s.groupTitle}>{title}</Text>
    <Text style={s.groupCount}>{count}</Text>
    {onToggle ? <View style={s.groupToggle}><Glyph name={collapsed ? "forward" : "down"} size={theme.icon.inline} color={theme.colors.mutedInk} /></View> : null}
  </>;
  return onToggle
    ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: !collapsed }} accessibilityLabel={`${title}, ${count}`} onPress={onToggle} style={({ pressed }) => [s.group, s.groupButton, pressed && s.pressed]}>{body}</Pressable>
    : <View accessibilityRole="header" style={s.group}>{body}</View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  dim: { opacity: 0.45 },
  pressed: { opacity: 0.65 },
  target: { minWidth: theme.size.target, minHeight: theme.size.target, maxWidth: "100%", alignItems: "center", justifyContent: "center", borderRadius: theme.radius.control },
  iconButton: { borderRadius: theme.radius.control, alignItems: "center", justifyContent: "center" },
  primary: { borderRadius: theme.radius.capsule, backgroundColor: theme.colors.forest },
  wrap: { flexWrap: "wrap" },
  bar: { flexDirection: "row", alignItems: "center", columnGap: theme.space.compact, paddingHorizontal: theme.space.inset, paddingVertical: theme.space.tight, minHeight: theme.size.bar },
  barTitle: { flex: 1, minWidth: theme.size.labelColumn, ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  barTitleSlot: { flex: 1, minWidth: theme.size.labelColumn },
  barRight: { marginLeft: "auto", minWidth: 0, flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  status: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap, minHeight: theme.size.chip, flexShrink: 1 },
  statusOff: { paddingHorizontal: theme.space.compact, borderRadius: theme.radius.control, backgroundColor: theme.colors.warningSurface },
  statusDot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule, backgroundColor: theme.colors.running },
  statusDotWaiting: { backgroundColor: theme.colors.placeholder },
  statusDotOff: { backgroundColor: theme.colors.warningInk },
  statusText: { flexShrink: 1, ...theme.type.label, fontVariant: ["tabular-nums"], fontWeight: "600", color: theme.colors.secondaryInk },
  statusTextOff: { color: theme.colors.warningInk },
  chip: { flexDirection: "row", alignItems: "center", gap: theme.space.tight, minHeight: theme.size.chip, paddingVertical: theme.space.tight, paddingHorizontal: theme.space.compact, borderRadius: theme.radius.capsule,
    backgroundColor: theme.colors.white, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule, maxWidth: "100%" },
  chipAttention: { backgroundColor: theme.colors.warningSurface, borderColor: theme.colors.warningSurface },
  chipError: { borderColor: theme.colors.error },
  chipText: { ...theme.type.label, fontWeight: "500", color: theme.colors.ink, flexShrink: 1 },
  chipTextAttention: { color: theme.colors.warningInk, fontWeight: "600" },
  chipTextError: { color: theme.colors.error },
  chipSelected: { backgroundColor: theme.colors.forest, borderColor: theme.colors.forest },
  chipTextSelected: { color: theme.colors.white, fontWeight: "600" },
  track: { flexDirection: "row", alignItems: "stretch", gap: theme.space.micro, borderBottomColor: theme.colors.rule, borderBottomWidth: StyleSheet.hairlineWidth },
  trackScroll: { flexDirection: "row", alignItems: "stretch", gap: theme.space.micro, minWidth: "100%" },
  segment: { flexGrow: 1, flexShrink: 1, minHeight: theme.size.target, minWidth: theme.size.target, paddingVertical: theme.space.tight, flexDirection: "row", gap: theme.space.tight, alignItems: "center", justifyContent: "center", paddingHorizontal: theme.space.iconGap, borderBottomWidth: theme.stroke.emphasis, borderBottomColor: "transparent" },
  segmentScroll: { flexShrink: 0 },
  compact: { gap: theme.space.tight, paddingHorizontal: theme.space.tight },
  stacked: { flexDirection: "column", justifyContent: "flex-start", gap: theme.space.micro },
  segmentOn: { borderBottomColor: theme.colors.forest },
  segmentText: { textAlign: "center", ...theme.type.compact, fontWeight: "500", color: theme.colors.mutedInk, flexShrink: 1 },
  segmentTextOn: { color: theme.colors.forest, fontWeight: "700" },
  badge: { fontVariant: ["tabular-nums"], minWidth: theme.size.badge, paddingHorizontal: theme.space.tight, borderRadius: theme.radius.capsule, overflow: "hidden", textAlign: "center", ...theme.type.caption, fontWeight: "700",
    color: theme.colors.screenInk, backgroundColor: theme.colors.rule },
  badgeAttention: { color: theme.colors.white, backgroundColor: theme.colors.warningInk },
  scrim: { ...theme.frame.backdrop, backgroundColor: theme.colors.scrim },
  sheetFrame: { flex: 1, justifyContent: "flex-end" },
  sheet: { ...theme.frame.sheet, flexShrink: 1, marginBottom: theme.space.compact, borderRadius: theme.radius.panel, backgroundColor: theme.colors.paper,
    paddingHorizontal: theme.space.row, paddingTop: theme.space.compact, ...theme.lift },
  grabber: { alignSelf: "center", width: theme.size.grabber, height: theme.size.progress, borderRadius: theme.radius.badge, backgroundColor: theme.colors.fieldRule, marginBottom: theme.space.iconGap },
  sheetHead: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, paddingHorizontal: theme.space.compact, paddingBottom: theme.space.iconGap },
  sheetTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink, flexShrink: 1 },
  sheetRow: { flexDirection: "row", alignItems: "center", gap: theme.space.row, minHeight: theme.size.field, paddingVertical: theme.space.compact, paddingHorizontal: theme.space.compact, borderRadius: theme.radius.panel },
  sheetRowPressed: { backgroundColor: theme.colors.secondarySurface },
  sheetIcon: { width: theme.size.iconColumn, alignItems: "center" },
  sheetLabel: { ...theme.type.body, fontWeight: "500" },
  selectedLabel: { color: theme.colors.forest, fontWeight: "700" },
  sheetDetail: { ...theme.type.label, color: theme.colors.mutedInk, marginTop: theme.space.micro },
  progress: { height: theme.size.progress, borderRadius: theme.radius.badge, backgroundColor: theme.colors.rule, overflow: "hidden" },
  progressFill: { height: theme.size.progress, borderRadius: theme.radius.badge, backgroundColor: theme.colors.running },
  card: { borderRadius: theme.radius.panel, backgroundColor: theme.colors.white, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, padding: theme.space.inset, gap: theme.space.compact },
  cardAttention: { backgroundColor: theme.colors.warningSurface, borderColor: theme.colors.warningSurface },
  group: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingTop: theme.space.group, paddingBottom: theme.space.iconGap, minHeight: theme.size.target },
  groupButton: { minHeight: theme.size.target },
  groupTitle: { flexShrink: 1, ...theme.type.compact, fontWeight: "700", color: theme.colors.ink },
  groupCount: { fontVariant: ["tabular-nums"], ...theme.type.label, color: theme.colors.mutedInk },
  groupToggle: { marginLeft: "auto", marginRight: theme.space.tight },
});
