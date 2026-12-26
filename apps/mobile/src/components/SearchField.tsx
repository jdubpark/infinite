import { StyleSheet, TextInput, View } from "react-native";
import { theme } from "../theme";
import { GlassButton } from "./Glass";
import { Glyph } from "./Icon";

export function SearchField({ label, value, onChange, autoFocus, placeholder = label }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  placeholder?: string;
}) {
  return <View style={s.field}>
    <Glyph name="search" size={theme.icon.action} color={theme.colors.mutedInk} />
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder}
      autoFocus={autoFocus} autoCorrect={false} autoCapitalize="none" returnKeyType="search"
      placeholderTextColor={theme.colors.placeholder} style={s.input} />
    {value ? <GlassButton glyph="close" size={theme.size.target} label="Clear search" onPress={() => onChange("")} /> : null}
  </View>;
}

const s = StyleSheet.create({
  field: { flexDirection: "row", gap: theme.space.compact, alignItems: "center", marginVertical: theme.space.compact, paddingLeft: theme.space.row, borderRadius: theme.radius.control, backgroundColor: theme.colors.secondarySurface },
  input: { flex: 1, minWidth: 0, minHeight: theme.size.target, paddingVertical: theme.space.compact, paddingRight: theme.space.iconGap, ...theme.type.compact, color: theme.colors.ink },
});
