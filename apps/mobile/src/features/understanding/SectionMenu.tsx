import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { Sheet, SheetRow } from "../../components/Glass";
import { Glyph, type GlyphName } from "../../components/Icon";
import { theme } from "../../theme";

export function SectionMenu<T extends string>({ title, options, selected, onSelect }: {
  title: string;
  options: readonly { value: T; label: string; glyph?: GlyphName }[];
  selected: T;
  onSelect: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded: open }}
      onPress={() => setOpen(true)} style={({ pressed }) => [s.trigger, pressed && s.pressed]}>
      <Glyph name="sections" size={18} color={theme.colors.forest} />
      <Text style={s.label}>Sections</Text>
    </Pressable>
    <Sheet visible={open} onClose={() => setOpen(false)} title={title}>
      <ScrollView>
        {options.map(option => <SheetRow key={option.value} glyph={option.glyph} label={option.label} selected={option.value === selected}
          onPress={() => { setOpen(false); onSelect(option.value); }} />)}
      </ScrollView>
    </Sheet>
  </>;
}

const s = StyleSheet.create({
  trigger: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7, paddingHorizontal: 6, borderRadius: theme.radius.control },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  label: { fontSize: 14, fontWeight: "600", color: theme.colors.forest },
});
