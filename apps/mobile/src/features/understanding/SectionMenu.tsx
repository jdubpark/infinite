import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text } from "react-native";
import { Sheet, SheetRow } from "../../components/Glass";
import { Glyph, type GlyphName } from "../../components/Icon";
import { theme } from "../../theme";

export function SectionMenu<T extends string>({ title, options, selected, onSelect, compact = false }: {
  title: string;
  options: readonly { value: T; label: string; glyph?: GlyphName }[];
  selected: T;
  onSelect: (value: T) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded: open }}
      onPress={() => setOpen(true)} style={({ pressed }) => [compact ? s.compactTrigger : s.trigger, pressed && s.pressed]}>
      <Glyph name="sections" size={theme.icon.action} color={theme.colors.forest} />
      {compact ? null : <Text style={s.label}>Sections</Text>}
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
  trigger: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: theme.space.compact, paddingHorizontal: theme.space.iconGap, borderRadius: theme.radius.control },
  compactTrigger: { minWidth: theme.size.target, minHeight: theme.size.target, alignItems: "center", justifyContent: "center", borderRadius: theme.radius.control },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  label: { ...theme.type.compact, fontWeight: "600", color: theme.colors.forest },
});
