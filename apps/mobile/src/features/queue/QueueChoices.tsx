import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Button } from "../../components/Button";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { RecommendationBlock } from "../teams/Recommendation";
import { formatAnswer, orderedChoices, type QueueDecisionRecord } from "./model";

export function QueueChoices({ record, selected, enabled, onToggle, onAnswer }: {
  record: QueueDecisionRecord; selected: string[]; enabled: boolean;
  onToggle: (value: string) => void; onAnswer: (text: string) => void;
}) {
  const [text, setText] = useState("");
  const choices = orderedChoices(record);
  const recommended = new Set(record.recommendation?.answers ?? []);
  const multiple = record.answerMode === "multiple";
  const recommendedChoices = choices.filter(choice => recommended.has(choice));
  return <View style={s.wrap}>
    <Text style={s.question} selectable>{record.question}</Text>
    {record.recommendation ? <RecommendationBlock recommendation={record.recommendation} /> : null}
    {choices.length === 0 && record.recommendation?.answers[0] !== undefined
      ? <Button compact title="Send recommended answer" disabled={!enabled} onPress={() => onAnswer(record.recommendation?.answers[0] ?? "")} /> : null}
    {multiple ? <>
      {choices.map(choice => {
        const on = selected.includes(choice);
        return <Pressable key={choice} accessibilityRole="checkbox" accessibilityState={{ checked: on, disabled: !enabled }}
          accessibilityLabel={recommended.has(choice) ? `${choice}, recommended` : choice} disabled={!enabled} onPress={() => onToggle(choice)}
          style={({ pressed }) => [s.choice, on && s.choiceOn, (pressed || !enabled) && s.dim]}>
          <View style={[s.box, on && s.checked]}>{on ? <Glyph name="check" color={theme.colors.white} size={theme.icon.small} /> : null}</View>
          <Text style={[s.choiceText, on && s.choiceTextOn]}>{choice}</Text>
        </Pressable>;
      })}
      {recommendedChoices.length ? <Button compact secondary title="Send recommended answers" disabled={!enabled} onPress={() => onAnswer(formatAnswer(recommendedChoices, "multiple"))} /> : null}
      <Button compact title="Send selected answers" disabled={!enabled || selected.length === 0}
        onPress={() => onAnswer(formatAnswer(choices.filter(choice => selected.includes(choice)), "multiple"))} />
    </> : choices.map(choice => recommended.has(choice)
      ? <Button key={choice} compact title={choice} accessibilityLabel={`${choice}, recommended`} disabled={!enabled} onPress={() => onAnswer(choice)} />
      : <Button key={choice} compact secondary title={choice} disabled={!enabled} onPress={() => onAnswer(choice)} />)}
    <TextInput accessibilityLabel="Write an answer" value={text} onChangeText={setText} multiline maxLength={8000}
      placeholder={choices.length ? "Or write an answer" : "Write an answer"} placeholderTextColor={theme.colors.placeholder} editable={enabled} style={s.input} />
    <Button compact secondary title="Send written answer" disabled={!enabled || !text.trim()} onPress={() => onAnswer(text.trim())} />
  </View>;
}

const s = StyleSheet.create({
  wrap: { gap: theme.space.compact },
  question: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  choice: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingHorizontal: theme.space.inset, paddingVertical: theme.space.compact, borderRadius: theme.radius.capsule, backgroundColor: theme.colors.white, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule },
  choiceOn: { borderColor: theme.colors.forest, backgroundColor: theme.colors.secondarySurface },
  box: { width: theme.size.check, height: theme.size.check, borderRadius: theme.radius.small, borderWidth: theme.stroke.outline, borderColor: theme.colors.mutedInk, alignItems: "center", justifyContent: "center" },
  checked: { borderColor: theme.colors.forest, backgroundColor: theme.colors.forest },
  choiceText: { flex: 1, ...theme.type.compact, color: theme.colors.ink },
  choiceTextOn: { fontWeight: "600", color: theme.colors.secondaryInk },
  dim: { opacity: 0.5 },
  input: { minHeight: theme.size.field, maxHeight: theme.size.editorMax, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: theme.space.row, color: theme.colors.ink, backgroundColor: theme.colors.paper, ...theme.type.compact },
});
