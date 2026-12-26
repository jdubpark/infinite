import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { theme } from "../theme";
import { Glyph, type GlyphName } from "./Icon";

export function Button({
  title,
  onPress,
  disabled,
  secondary = false,
  destructive = false,
  compact = false,
  glyph,
  busy,
  accessibilityLabel,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
  destructive?: boolean;
  compact?: boolean;
  glyph?: GlyphName;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  const unavailable = disabled || busy;
  const ink = destructive ? theme.colors.error : secondary ? theme.colors.secondaryInk : theme.colors.white;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: unavailable, busy }}
      disabled={unavailable}
      onPress={onPress}
      style={({ pressed }) => [
        s.button,
        compact && s.compact,
        (secondary || destructive) && s.secondary,
        pressed && s.pressed,
        unavailable && !busy && s.dim,
      ]}
    >
      {busy !== undefined || glyph ? <View style={s.busySlot}>
        {busy ? <ActivityIndicator size="small" color={ink} /> : glyph ? <Glyph name={glyph} size={compact ? theme.icon.small : theme.icon.action} color={ink} /> : null}
      </View> : null}
      <Text style={[s.text, compact && s.compactText, { color: ink }]}>{title}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  button: {
    minHeight: theme.size.target,
    minWidth: theme.size.target,
    maxWidth: "100%",
    flexDirection: "row",
    gap: theme.space.compact,
    borderRadius: theme.radius.control,
    paddingHorizontal: theme.space.inset,
    paddingVertical: theme.space.row,
    backgroundColor: theme.colors.forest,
    justifyContent: "center",
    alignItems: "center",
  },
  compact: { paddingHorizontal: theme.space.row, paddingVertical: theme.space.iconGap },
  text: { textAlign: "center", ...theme.type.body, fontWeight: "600", flexShrink: 1 },
  compactText: { ...theme.type.compact },
  secondary: {
    backgroundColor: theme.colors.secondarySurface,
  },
  pressed: { opacity: 0.72 },
  dim: { opacity: 0.45 },
  busySlot: { width: theme.icon.action, height: theme.icon.action, alignItems: "center", justifyContent: "center" },
});
