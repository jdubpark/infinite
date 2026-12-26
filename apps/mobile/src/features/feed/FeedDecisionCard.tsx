import { theme } from "../../theme";
import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Glyph } from "../../components/Icon";
import type { FeedDecisionAttachment, FeedDecisionOption } from "@infinite/attention/feed";
import type { Me } from "../../api/client";
import { formatAnswer } from "../queue/model";
import { feedStyles, useFeedTheme } from "./theme";

export type FeedDecisionAnswerPayload = {
  optionId?: string;
  text?: string;
};

export function FeedDecisionCard({
  decision,
  role,
  disabled,
  answering,
  onAnswer,
  onOpenDecisions,
  onOpenSession,
}: {
  decision: FeedDecisionAttachment;
  role?: Me["role"];
  disabled: boolean;
  answering: boolean;
  onAnswer?: (answer: FeedDecisionAnswerPayload) => void;
  onOpenDecisions?: (key: string) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [textAnswer, setTextAnswer] = useState("");

  const requiresOwner = decision.requiresOwner || decision.kind === "mission";
  const needsControl = Boolean(decision.needsControl && !decision.resolved);
  const blockedReason = decision.resolved
    ? null
    : role === "viewer"
      ? "View only. You cannot answer."
      : role === undefined
        ? "Checking permissions…"
        : role === "controller" && requiresOwner
          ? "Requires owner approval."
          : needsControl
            ? "Review the current prompt before answering."
            : disabled
              ? "Offline. Answers stay off until Feed reconnects."
              : null;

  const interactive = !decision.resolved && !blockedReason && !answering && Boolean(onAnswer);
  const isMultiple = decision.answerMode === "multiple" && decision.options.length > 0;
  const isText = decision.answerMode === "text" || decision.options.length === 0;

  const confirmAndSend = (label: string, destructive: boolean, payload: FeedDecisionAnswerPayload) => {
    if (!interactive || !onAnswer) return;
    if (destructive) {
      Alert.alert(
        "Confirm decision?",
        `${label}\n\n${decision.question}`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Confirm", style: "destructive", onPress: () => onAnswer(payload) },
        ],
      );
      return;
    }
    onAnswer(payload);
  };

  const toggleOption = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const submitMultiple = () => {
    const picked = decision.options.filter((option) => selectedIds.includes(option.id));
    if (picked.length === 0) return;
    const formatted = formatAnswer(
      picked.map((option) => option.label),
      "multiple",
    );
    const destructive = Boolean(decision.destructive || picked.some((option) => option.destructive));
    confirmAndSend(formatted, destructive, { text: formatted });
  };

  const submitText = () => {
    const trimmed = textAnswer.trim();
    if (!trimmed) return;
    confirmAndSend(trimmed, Boolean(decision.destructive), { text: trimmed });
  };

  return (
    <View style={s.card}>
      <View style={s.top}>
        <Text style={s.kind}>
          {decision.resolved
            ? "Resolved"
            : decision.kind === "mission"
              ? "Mission decision"
              : decision.kind === "team"
                ? "Team decision"
                : "Session prompt"}
        </Text>
        {requiresOwner && !decision.resolved ? <Text style={s.ownerTag}>Owner only</Text> : null}
      </View>

      <Text style={s.question}>{decision.question}</Text>

      {decision.resolved ? (
        <Text style={s.resolved}>{decision.resolvedSummary ?? "Answer recorded."}</Text>
      ) : needsControl ? (
        <View style={s.controlActions}>
          {onOpenDecisions ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Decisions"
              onPress={() => onOpenDecisions(`${decision.kind}:${decision.targetId}:${decision.decisionId}`)}
              style={({ pressed }) => [s.primaryBtn, pressed && s.primaryBtnPressed]}
            >
              <Text style={s.primaryBtnText}>Open Decisions</Text>
            </Pressable>
          ) : null}
          {decision.kind === "session" && onOpenSession ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open Session"
              onPress={() => onOpenSession(decision.targetId)}
              style={({ pressed }) => [s.secondaryBtn, pressed && s.pressed]}
            >
              <Text style={s.secondaryBtnText}>Open Session</Text>
            </Pressable>
          ) : null}
        </View>
      ) : isMultiple ? (
        <View style={s.optionList}>
          {decision.options.map((option) => {
            const checked = selectedIds.includes(option.id);
            const isDanger = Boolean(option.destructive || decision.destructive);
            return (
              <Pressable
                key={option.id}
                accessibilityRole="checkbox"
                accessibilityState={{ checked, disabled: !interactive }}
                accessibilityLabel={option.recommended ? `${option.label}, recommended` : option.label}
                disabled={!interactive}
                onPress={() => toggleOption(option.id)}
                style={({ pressed }) => [
                  s.optionPill,
                  checked && s.optionChecked,
                  option.recommended && !checked && s.optionRecommended,
                  isDanger && s.optionDanger,
                  !interactive && s.disabled,
                  pressed && interactive && s.pressed,
                ]}
              >
                <View style={[s.box, checked && s.checked]}>
                  {checked ? <Glyph name="check" size={theme.icon.small} color={feedTheme.colors.onAccent} /> : null}
                </View>
                <Text style={[s.optionLabel, isDanger && s.optionLabelDanger]}>
                  {option.label}
                </Text>
                {option.recommended ? <Text style={s.recommendedTag}>Recommended</Text> : null}
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send answer"
            disabled={!interactive || selectedIds.length === 0}
            onPress={submitMultiple}
            style={({ pressed }) => [
              s.primaryBtn,
              (!interactive || selectedIds.length === 0) && s.disabled,
              pressed && interactive && selectedIds.length > 0 && s.primaryBtnPressed,
            ]}
          >
            <Text style={s.primaryBtnText}>Send answer</Text>
          </Pressable>
        </View>
      ) : isText ? (
        <View style={s.optionList}>
          <TextInput
            style={s.input}
            value={textAnswer}
            onChangeText={setTextAnswer}
            placeholder="Write your answer"
            placeholderTextColor={feedTheme.colors.secondary}
            selectionColor={feedTheme.colors.blue}
            keyboardAppearance={feedTheme.scheme}
            multiline
            maxLength={4000}
            editable={interactive}
            accessibilityLabel="Decision answer"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send answer"
            disabled={!interactive || !textAnswer.trim()}
            onPress={submitText}
            style={({ pressed }) => [
              s.primaryBtn,
              (!interactive || !textAnswer.trim()) && s.disabled,
              pressed && interactive && Boolean(textAnswer.trim()) && s.primaryBtnPressed,
            ]}
          >
            <Text style={s.primaryBtnText}>Send answer</Text>
          </Pressable>
        </View>
      ) : (
        <View style={s.optionList}>
          {decision.options.map((option: FeedDecisionOption) => {
            const isDanger = Boolean(option.destructive || decision.destructive);
            return (
              <Pressable
                key={option.id}
                accessibilityRole="button"
                accessibilityLabel={option.recommended ? `${option.label}, recommended` : option.label}
                disabled={!interactive}
                onPress={() =>
                  confirmAndSend(option.label, isDanger, { optionId: option.id })
                }
                style={({ pressed }) => [
                  s.optionPill,
                  option.recommended && s.optionRecommended,
                  isDanger && s.optionDanger,
                  !interactive && s.disabled,
                  pressed && interactive && s.pressed,
                ]}
              >
                <Text style={[s.optionLabel, isDanger && s.optionLabelDanger]}>
                  {option.label}
                </Text>
                {option.recommended ? <Text style={s.recommendedTag}>Recommended</Text> : null}
              </Pressable>
            );
          })}
        </View>
      )}

      {blockedReason ? <Text style={s.note}>{blockedReason}</Text> : null}
    </View>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  card: {
    marginTop: theme.space.iconGap,
    borderRadius: theme.radius.panel,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
    padding: theme.space.row,
    gap: theme.space.compact,
  },
  top: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.compact,
  },
  kind: {
    ...theme.type.caption,
    fontWeight: "700",
    color: feedTheme.colors.goldInk,
  },
  ownerTag: {
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  question: {
    ...theme.type.compact,
    fontWeight: "600",
    color: feedTheme.colors.ink,
  },
  resolved: {
    ...theme.type.label,
    color: feedTheme.colors.repost,
    fontWeight: "600",
  },
  optionList: {
    gap: theme.space.iconGap,
  },
  controlActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.space.compact,
  },
  optionPill: {
    minHeight: theme.size.target,
    flexWrap: "wrap",
    borderRadius: theme.radius.panel,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.compact,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.compact,
    backgroundColor: feedTheme.colors.canvas,
  },
  box: { width: theme.size.check, height: theme.size.check, borderWidth: theme.stroke.outline, borderRadius: theme.radius.small, borderColor: feedTheme.colors.buttonOutline,
    alignItems: "center", justifyContent: "center" },
  checked: { backgroundColor: feedTheme.colors.blueFill, borderColor: feedTheme.colors.blueFill },
  optionChecked: {
    borderColor: feedTheme.colors.blue,
    backgroundColor: feedTheme.colors.blueTint,
  },
  optionRecommended: {
    borderColor: feedTheme.colors.blue,
  },
  optionDanger: {
    borderColor: feedTheme.colors.fight,
  },
  optionLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 2 * theme.size.target + theme.space.inset,
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  optionLabelDanger: {
    color: feedTheme.colors.fight,
  },
  recommendedTag: {
    ...theme.type.caption,
    fontWeight: "700",
    color: feedTheme.colors.blue,
  },
  input: {
    minHeight: theme.size.field,
    maxHeight: theme.size.editorMax,
    borderRadius: theme.radius.panel,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    backgroundColor: feedTheme.colors.canvas,
    color: feedTheme.colors.ink,
    ...theme.type.compact,
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.iconInset,
    textAlignVertical: "top",
  },
  primaryBtn: {
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  primaryBtnText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  secondaryBtn: {
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    backgroundColor: feedTheme.colors.canvas,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  pressed: {
    backgroundColor: feedTheme.colors.pillPressed,
  },
  disabled: {
    opacity: 0.45,
  },
  note: {
    ...theme.type.caption,
    color: feedTheme.colors.secondary,
  },
}));
