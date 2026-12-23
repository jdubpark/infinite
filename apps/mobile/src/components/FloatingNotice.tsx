import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import { Glyph } from "./Icon";
import { theme } from "../theme";

export function FloatingNotice({
  message,
  position = "top",
  offset = 0,
  kind = "warning",
  accessibilityRole = kind === "error" ? "alert" : undefined,
  actions,
  onDismiss,
}: {
  message?: string | null;
  position?: "top" | "bottom";
  offset?: number;
  kind?: "warning" | "error" | "success";
  accessibilityRole?: "alert";
  actions?: ReactNode;
  onDismiss?: () => void;
}) {
  if (!message) return null;
  const placement: ViewStyle = position === "top" ? { top: offset } : { bottom: offset };
  const ink = kind === "success" ? theme.colors.secondaryInk : kind === "error" ? theme.colors.error : theme.colors.warningInk;
  const content = <View style={[s.surface, kind === "success" && s.success]}>
    <Text accessibilityRole={accessibilityRole} accessibilityLiveRegion="polite" numberOfLines={3} style={[s.text, { color: ink }]}>{message}</Text>
    {actions || onDismiss ? <View style={s.actions}>
      {actions}
      {onDismiss ? <Pressable accessibilityRole="button" accessibilityLabel="Dismiss notice" onPress={onDismiss} hitSlop={8} style={({ pressed }) => [s.dismiss, pressed && s.pressed]}><Glyph name="close" size={16} color={ink} /></Pressable> : null}
    </View> : null}
  </View>;
  return <View pointerEvents="box-none" style={[s.anchor, placement]}>{content}</View>;
}

const s = StyleSheet.create({
  anchor: { position: "absolute", left: 12, right: 12, zIndex: 20, alignItems: "stretch" },
  surface: { minHeight: 36, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 12, paddingVertical: 5, borderRadius: 14, backgroundColor: theme.colors.warningSurface, ...theme.lift },
  text: { flex: 1, fontSize: 13, lineHeight: 18 },
  actions: { flexDirection: "row", alignItems: "center", gap: 4 },
  success: { backgroundColor: theme.colors.screenSurface },
  dismiss: { width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 12 },
  pressed: { opacity: 0.6 },
});
