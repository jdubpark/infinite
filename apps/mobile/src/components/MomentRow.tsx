import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { Moment } from "@infinite/attention";
import { Glyph, type GlyphName } from "./Icon";
import { theme } from "../theme";

const GLYPHS: Record<Moment["kind"], GlyphName> = {
  command: "terminal",
  edit: "edit",
  quiet: "clock",
  decision: "decisions",
  turn: "chat",
  notice: "warning",
};

export function MomentRow({ moment }: { moment: Moment }) {
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen((v) => !v)}
      style={({ pressed }) => [s.row, pressed && s.pressed]}
    >
      <View style={s.glyph}>
        <Glyph name={GLYPHS[moment.kind]} size={17} color={moment.kind === "turn" ? theme.colors.forest : theme.colors.mutedInk} />
      </View>
      <View style={s.body}>
        <Text
          style={[
            s.title,
            moment.kind === "command" && s.mono,
            moment.status === "failed" && s.failed,
          ]}
          numberOfLines={open ? undefined : 2}
        >
          {moment.destructive ? <Text style={s.destructive}>Destructive · </Text> : null}
          {moment.title}
          {moment.count && moment.count > 1 ? ` ×${moment.count}` : ""}
        </Text>
        {moment.detail ? (
          <Text style={s.detail} numberOfLines={open ? undefined : 1}>
            {moment.detail}
          </Text>
        ) : null}
        {open
          ? moment.expanded.map((x, i) => (
              <View key={i} style={s.expanded}>
                <Text style={s.expandedLabel}>{x.label}</Text>
                <Text selectable style={s.mono}>
                  {x.text}
                </Text>
              </View>
            ))
          : null}
        <Text style={s.time}>
          {new Date(moment.at).toLocaleTimeString()}
          {moment.status === "running" ? " · running" : ""}
          {moment.status === "failed" ? " · failed" : ""}
          {moment.source === "screen" ? " · detected from screen" : ""}
        </Text>
      </View>
      <View style={s.toggle}><Glyph name={open ? "up" : "down"} size={14} color={theme.colors.mutedInk} /></View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  row: {
    minHeight: 48,
    flexDirection: "row",
    paddingVertical: theme.space.label,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.rule,
  },
  glyph: { width: 27, paddingTop: 2 },
  toggle: { paddingLeft: 8, paddingTop: 3 },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  body: { flex: 1, gap: 3 },
  title: { fontSize: 14, lineHeight: 20, color: theme.colors.ink },
  mono: {
    fontFamily: theme.mono,
    fontSize: 12,
    lineHeight: 18,
    color: theme.colors.ink,
  },
  failed: { color: theme.colors.warningInk },
  destructive: { color: theme.colors.error },
  detail: { fontSize: 12, lineHeight: 18, color: theme.colors.mutedInk },
  expanded: { gap: 2, marginTop: 4 },
  expandedLabel: { fontSize: 11, lineHeight: 17, color: theme.colors.mutedInk },
  time: { fontSize: 12, lineHeight: 18, fontVariant: ["tabular-nums"], color: theme.colors.mutedInk },
});
