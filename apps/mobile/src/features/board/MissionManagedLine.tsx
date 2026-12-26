import { Pressable, StyleSheet, Text, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import { useRouter } from "expo-router";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";

export const MISSION_MANAGED_TEXT = "Managed by the mission coordinator. Open mission to steer.";

export function MissionManagedLine({ missionId, machine, style, onLayout }: {
  missionId: string; machine: string; style?: StyleProp<ViewStyle>; onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const router = useRouter();
  return <Pressable accessibilityRole="button" accessibilityLabel={MISSION_MANAGED_TEXT} onLayout={onLayout}
    onPress={() => router.push({ pathname: "/mission/[id]", params: { id: missionId, machine } })}
    style={({ pressed }) => [s.line, style, pressed && s.pressed]}>
    <Glyph name="people" size={theme.icon.small} color={theme.colors.secondaryInk} />
    <Text style={s.text}>{MISSION_MANAGED_TEXT}</Text>
    <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
  </Pressable>;
}

const s = StyleSheet.create({
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.compact,
    minHeight: theme.size.target,
    paddingVertical: theme.space.compact,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    backgroundColor: theme.colors.glass,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.glassRim,
    ...theme.lift,
  },
  pressed: { opacity: 0.7 },
  text: { flex: 1, ...theme.type.label, color: theme.colors.secondaryInk },
});
