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
        <Glyph name={GLYPHS[moment.kind]} size={theme.icon.small} color={moment.kind === "turn" ? theme.colors.forest : theme.colors.mutedInk} />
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
      <View style={s.toggle}><Glyph name={open ? "up" : "down"} size={theme.icon.small} color={theme.colors.mutedInk} /></View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  row: {
    minHeight: theme.size.target,
    flexDirection: "row",
    paddingVertical: theme.space.row,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors.rule,
  },
  glyph: { width: theme.size.iconColumn, paddingTop: theme.space.micro },
  toggle: { paddingLeft: theme.space.compact, paddingTop: theme.space.tight },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  body: { flex: 1, gap: theme.space.tight },
  title: { ...theme.type.compact, color: theme.colors.ink },
  mono: {
    fontFamily: theme.mono,
    ...theme.type.caption,
    color: theme.colors.ink,
  },
  failed: { color: theme.colors.warningInk },
  destructive: { color: theme.colors.error },
  detail: { ...theme.type.caption, color: theme.colors.mutedInk },
  expanded: { gap: theme.space.micro, marginTop: theme.space.tight },
  expandedLabel: { ...theme.type.caption, color: theme.colors.mutedInk },
  time: { ...theme.type.caption, fontVariant: ["tabular-nums"], color: theme.colors.mutedInk },
});
