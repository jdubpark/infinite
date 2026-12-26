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
  position?: "top" | "bottom" | "inline";
  offset?: number;
  kind?: "warning" | "error" | "success";
  accessibilityRole?: "alert";
  actions?: ReactNode;
  onDismiss?: () => void;
}) {
  if (!message) return null;
  const inline = position === "inline";
  const ink = kind === "success" ? theme.colors.secondaryInk : kind === "error" ? theme.colors.error : theme.colors.warningInk;
  const content = <View style={[s.surface, inline ? s.strip : s.lifted, inline && !!actions && s.wrap, kind === "success" && s.success]}>
    <Text accessibilityRole={accessibilityRole} accessibilityLiveRegion="polite" numberOfLines={inline ? undefined : 3} style={[s.text, inline && !!actions && s.actionText, { color: ink }]}>{message}</Text>
    {actions || onDismiss ? <View style={[s.actions, inline && s.inlineActions]}>
      {actions}
      {onDismiss ? <Pressable accessibilityRole="button" accessibilityLabel="Dismiss notice" onPress={onDismiss} style={({ pressed }) => [s.dismiss, pressed && s.pressed]}><Glyph name="close" size={theme.icon.small} color={ink} /></Pressable> : null}
    </View> : null}
  </View>;
  if (inline) return content;
  const placement: ViewStyle = position === "top" ? { top: offset } : { bottom: offset };
  return <View pointerEvents="box-none" style={[s.anchor, placement]}>{content}</View>;
}

const s = StyleSheet.create({
  anchor: { position: "absolute", left: theme.space.row, right: theme.space.row, zIndex: 20, alignItems: "stretch" },
  surface: { minHeight: theme.size.iconButton, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, paddingHorizontal: theme.space.row, paddingVertical: theme.space.tight, backgroundColor: theme.colors.warningSurface },
  lifted: { borderRadius: theme.radius.panel, ...theme.lift },
  strip: { paddingHorizontal: theme.space.inset },
  text: { flex: 1, ...theme.type.label },
  wrap: { flexWrap: "wrap" },
  actionText: { flexBasis: theme.size.labelColumn },
  inlineActions: { alignSelf: "flex-end", flexWrap: "wrap", maxWidth: "100%", justifyContent: "flex-end", marginStart: "auto" },
  actions: { flexDirection: "row", alignItems: "center", gap: theme.space.tight },
  success: { backgroundColor: theme.colors.screenSurface },
  dismiss: { minWidth: theme.size.target, minHeight: theme.size.target, alignItems: "center", justifyContent: "center", borderRadius: theme.radius.control },
  pressed: { opacity: 0.6 },
});
