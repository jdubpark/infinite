import { useState } from "react";
import { Pressable, StyleSheet, Text, type StyleProp, type TextStyle } from "react-native";
import type { Prompt } from "@infinite/attention";
import { theme } from "../theme";
import { Glyph } from "./Icon";
import { promptSummary, SUMMARY_LINES } from "./promptSummary";

export function RequestSummary({ prompt, titleStyle, detailStyle }: {
  prompt: Pick<Prompt, "title" | "detail" | "commandPanel">;
  titleStyle: StyleProp<TextStyle>;
  detailStyle: StyleProp<TextStyle>;
}) {
  const [showAll, setShowAll] = useState(false);
  const summary = promptSummary(prompt);
  const detail = showAll ? prompt.detail : summary.body;
  return <>
    <Text selectable style={titleStyle}>{summary.headline}</Text>
    {detail ? <Text selectable numberOfLines={summary.long && !showAll ? SUMMARY_LINES : undefined} style={detailStyle}>{detail}</Text> : null}
    {summary.long ? (
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAll }} onPress={() => setShowAll(value => !value)}
        style={({ pressed }) => [s.toggle, pressed && s.dim]}>
        <Glyph name={showAll ? "down" : "forward"} size={theme.icon.inline} color={theme.colors.mutedInk} />
        <Text style={s.toggleText}>{showAll ? "Show less" : "Show all"}</Text>
      </Pressable>
    ) : null}
  </>;
}

const s = StyleSheet.create({
  toggle: { minHeight: theme.size.target, minWidth: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
  toggleText: { ...theme.type.label, fontWeight: "600", color: theme.colors.mutedInk },
  dim: { opacity: 0.5 },
});
