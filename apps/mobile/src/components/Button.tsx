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
      {busy || glyph ? <View style={s.busySlot}>
        {busy ? <ActivityIndicator size="small" color={ink} /> : glyph ? <Glyph name={glyph} size={compact ? 16 : 18} color={ink} /> : null}
      </View> : null}
      <Text style={[s.text, compact && s.compactText, { color: ink }]}>{title}</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  button: {
    minHeight: 48,
    minWidth: 48,
    maxWidth: "100%",
    flexDirection: "row",
    gap: 7,
    borderRadius: theme.radius.message,
    paddingHorizontal: theme.space.controlX,
    paddingVertical: 11,
    backgroundColor: theme.colors.forest,
    justifyContent: "center",
    alignItems: "center",
  },
  compact: { paddingHorizontal: 12, paddingVertical: 6 },
  text: { textAlign: "center", fontSize: 16, fontWeight: "600", flexShrink: 1 },
  compactText: { fontSize: 14 },
  secondary: {
    backgroundColor: theme.colors.secondarySurface,
  },
  pressed: { opacity: 0.72 },
  dim: { opacity: 0.45 },
  busySlot: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
});
