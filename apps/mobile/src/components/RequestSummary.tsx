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
        <Glyph name={showAll ? "down" : "forward"} size={12} color={theme.colors.mutedInk} />
        <Text style={s.toggleText}>{showAll ? "Show less" : "Show all"}</Text>
      </Pressable>
    ) : null}
  </>;
}

const s = StyleSheet.create({
  toggle: { minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 6 },
  toggleText: { fontSize: 13, fontWeight: "600", color: theme.colors.mutedInk },
  dim: { opacity: 0.5 },
});
