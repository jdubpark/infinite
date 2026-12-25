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
    <Glyph name="search" size={18} color={theme.colors.mutedInk} />
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder}
      autoFocus={autoFocus} autoCorrect={false} autoCapitalize="none" returnKeyType="search"
      placeholderTextColor={theme.colors.placeholder} style={s.input} />
    {value ? <GlassButton glyph="close" size={48} label="Clear search" onPress={() => onChange("")} /> : null}
  </View>;
}

const s = StyleSheet.create({
  field: { flexDirection: "row", gap: 10, alignItems: "center", marginVertical: 8, paddingLeft: 12, borderRadius: theme.radius.message, backgroundColor: theme.colors.secondarySurface },
  input: { flex: 1, minWidth: 0, minHeight: 48, paddingVertical: 8, paddingRight: 6, fontSize: 15, color: theme.colors.ink },
});
