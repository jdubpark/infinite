import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import { theme } from "../theme";
import { Button } from "./Button";
import { Glyph } from "./Icon";

export type DecisionStatus =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  | { kind: "still-open" }
  | { kind: "error"; message: string; retry: boolean; option?: number };

const READ_ONLY_TEXT = "This device key can view but not steer.";

export function DecisionCard({
  prompt,
  backend,
  status,
  canAnswer,
  readOnly,
  gate,
  queue = false,
  choices,
  canAnswerAlternatives = true,
  onClaimAlternatives,
  onAnswer,
  onRetry,
  onOpenTerminal,
}: {
  prompt: Prompt;
  backend?: "infinite" | "cmux";
  status: DecisionStatus;
  canAnswer: boolean;
  readOnly: boolean;
  gate?: string;
  queue?: boolean;
  choices?: { approve: number; reject: number };
  canAnswerAlternatives?: boolean;
  onClaimAlternatives?: () => void;
  onAnswer: (option?: number, text?: string) => void;
  onRetry: () => void;
  onOpenTerminal: () => void;
}) {
  const [reply, setReply] = useState("");
  const [expanded, setExpanded] = useState(false);
  const busy = status.kind === "sending" || status.kind === "sent";
  const needsTerminal = terminalOnlyPrompt(prompt, backend);
  const quickPermission = Boolean(choices);
  const canRetry = canAnswer && (!queue || (!readOnly && !needsTerminal));
  const unresolved = (quickPermission && status.kind === "still-open") || (queue && status.kind === "error" && status.retry);
  const enabled = canRetry && !busy && !unresolved;
  const alternatives = choices ? prompt.options.filter(option => option.index !== choices.approve && option.index !== choices.reject) : [];
  const visibleOptions = choices ? (expanded ? alternatives : []) : prompt.options;
  const optionsEnabled = enabled && (!choices || canAnswerAlternatives);
  const textReply = prompt.acceptsText && prompt.kind !== "yes-no" && (backend !== "cmux" || prompt.source === "protocol");
  const statusLine = (
    <View style={queue ? s.queueStatusSlot : s.statusSlot}>
      {busy ? (
        <Text accessibilityLiveRegion="polite" numberOfLines={1} style={s.status}>
          Sent, waiting for the dialog to close…
        </Text>
      ) : null}
      {status.kind === "still-open" ? (
        <Text accessibilityLiveRegion="polite" numberOfLines={queue ? undefined : 1} style={s.statusWarn}>
          The dialog is still open. Check the terminal.
        </Text>
      ) : null}
      {status.kind === "error" ? (
        <>
          <View style={s.statusActions}>
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" numberOfLines={queue ? undefined : 1} style={[s.statusWarn, s.statusText]}>{status.message}</Text>
            {status.retry ? <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canRetry }} disabled={!canRetry} onPress={onRetry} hitSlop={4} style={[s.retry, queue && s.queueRetry]}><Text style={s.retryText}>Retry</Text></Pressable> : null}
          </View>
          {queue && status.retry ? <Text style={s.hint}>Retry sends the original answer{status.option === undefined ? "" : ` (${prompt.options.find(item => item.index === status.option)?.label ?? "selected option"})`}.</Text> : null}
        </>
      ) : null}
    </View>
  );
  return (
    <View style={choices ? s.quickCard : s.card}>
      <Text style={s.kicker}>
        {prompt.kind === "question"
          ? "Question"
          : prompt.kind === "elicitation"
            ? "Input requested"
            : "Approval needed"}
        {prompt.source === "screen" ? " · detected from screen" : ""}
      </Text>
      <Text style={s.title}>{prompt.title}</Text>
      {prompt.detail ? (
        <Text selectable style={s.detail}>
          {prompt.detail}
        </Text>
      ) : null}
      {prompt.destructive ? (
        <Text style={s.destructive}>
          {`Destructive command · ${prompt.destructive.pattern.replace(/-/g, " ")}`}
        </Text>
      ) : null}
      {needsTerminal ? (
        <>
          <Text style={s.hint}>
            {backend === "cmux" ? "Answer this prompt in native cmux on the machine." : prompt.multiSelect
              ? "This question allows several answers."
              : "The dialog has not been read from the screen yet."}
            {backend !== "cmux" ? " Open the terminal to answer." : ""}
          </Text>
          {backend !== "cmux" ? <Button compact glyph="terminal" title="Open terminal" secondary onPress={onOpenTerminal} /> : null}
          {statusLine}
        </>
      ) : (
        <View style={s.options}>
          {readOnly ? (
            <Text style={s.hint}>{READ_ONLY_TEXT}</Text>
          ) : gate ? (
            <Text style={s.hint}>{gate}</Text>
          ) : null}
          {choices ? (
            <View style={s.quickOptions}>
              {[
                { index: choices.approve, label: "Approve once" },
                { index: choices.reject, label: "Reject" },
              ].map(({ index, label }) => (
                <Pressable
                  key={index}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ disabled: !enabled }}
                  disabled={!enabled}
                  onPress={() => onAnswer(index)}
                  style={({ pressed }) => [s.option, s.quickOption, index === choices.approve && s.optionAccept, (pressed || !enabled) && s.dim]}
                >
                  <Text style={[s.optionText, s.quickText, index === choices.approve && s.optionAcceptText]}>{label}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          {alternatives.length > 0 ? (
            <>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)} style={({ pressed }) => [s.moreOptions, pressed && s.dim]}>
                <Glyph name={expanded ? "down" : "forward"} size={12} color={theme.colors.mutedInk} />
                <Text style={s.moreText}>More options</Text>
              </Pressable>
              {expanded ? <Text style={s.hint}>Changes future permissions</Text> : null}
            </>
          ) : null}
          {visibleOptions.map((o) => {
            const accept = !choices && o.role.startsWith("accept");
            const highlighted = !choices && o.index === prompt.highlighted;
            return (
              <Pressable
                key={o.index}
                accessibilityRole="button"
                accessibilityLabel={o.label}
                accessibilityHint={
                  highlighted ? "current terminal cursor" : undefined
                }
                accessibilityState={{ disabled: !optionsEnabled }}
                disabled={!optionsEnabled}
                onPress={() => onAnswer(o.index)}
                style={({ pressed }) => [
                  s.option,
                  accept && s.optionAccept,
                  highlighted && s.optionHighlighted,
                  (pressed || !optionsEnabled) && s.dim,
                ]}
              >
                <Text style={[s.optionText, accept && s.optionAcceptText]}>
                  {highlighted ? "❯ " : ""}
                  {o.label}
                </Text>
              </Pressable>
            );
          })}
          {choices && expanded && alternatives.length > 0 && !canAnswerAlternatives && onClaimAlternatives ? (
            <Pressable accessibilityRole="button" accessibilityState={{ disabled: !enabled }} disabled={!enabled} onPress={onClaimAlternatives}
              style={({ pressed }) => [s.moreOptions, (pressed || !enabled) && s.dim]}>
              <Text style={s.claimText}>Take control for more options</Text>
            </Pressable>
          ) : null}
          {statusLine}
          {textReply && !readOnly ? (
            <View style={s.reply}>
              <TextInput
                accessibilityLabel="Reply instead"
                multiline
                submitBehavior="newline"
                value={reply}
                onChangeText={setReply}
                editable={enabled}
                placeholder="Reply instead…"
                placeholderTextColor={theme.colors.placeholder}
                style={s.replyInput}
                maxLength={32000}
              />
              <Button
                compact
                title="Send reply"
                disabled={!enabled || !reply.trim()}
                onPress={() => onAnswer(undefined, reply.trim())}
              />
            </View>
          ) : null}
          {backend === "cmux" && prompt.acceptsText && !textReply ? <Text style={s.hint}>To reply with text, answer in native cmux on the machine.</Text> : null}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    backgroundColor: theme.colors.warningSurface,
    borderRadius: theme.radius.card,
    padding: 14,
    gap: 8,
  },
  quickCard: { gap: 8 },
  kicker: { fontSize: 12, color: theme.colors.warningInk, fontWeight: "700" },
  title: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: theme.colors.ink },
  detail: {
    fontFamily: theme.mono,
    fontSize: 12,
    lineHeight: 18,
    color: theme.colors.screenInk,
    backgroundColor: theme.colors.paper,
    padding: 12,
    borderRadius: theme.radius.control,
  },
  destructive: { color: theme.colors.error, fontSize: 13, fontWeight: "600" },
  hint: { fontSize: 13, color: theme.colors.mutedInk, lineHeight: 20 },
  options: { gap: 6, marginTop: 2 },
  option: {
    minHeight: 46,
    justifyContent: "center",
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 23,
    backgroundColor: theme.colors.white,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.fieldRule,
  },
  optionAccept: {
    backgroundColor: theme.colors.secondarySurface,
    borderColor: theme.colors.secondarySurface,
  },
  optionHighlighted: { borderColor: theme.colors.forest },
  optionText: { fontSize: 14, lineHeight: 20, color: theme.colors.ink },
  optionAcceptText: { color: theme.colors.secondaryInk, fontWeight: "600" },
  quickOptions: { flexDirection: "row", gap: 8 },
  quickOption: { flex: 1, alignItems: "center" },
  quickText: { textAlign: "center", fontWeight: "600" },
  moreOptions: { minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", gap: 6 },
  moreText: { fontSize: 13, fontWeight: "600", color: theme.colors.mutedInk },
  claimText: { fontSize: 13, fontWeight: "600", color: theme.colors.forest },
  dim: { opacity: 0.5 },
  reply: { gap: 8, marginTop: 6 },
  replyInput: {
    minHeight: 56,
    maxHeight: 140,
    borderWidth: 1,
    borderColor: theme.colors.fieldRule,
    borderRadius: theme.radius.card,
    padding: 12,
    fontSize: 14,
    color: theme.colors.ink,
    backgroundColor: theme.colors.white,
  },
  status: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk },
  statusSlot: { height: 30, justifyContent: "center" },
  queueStatusSlot: { minHeight: 30, justifyContent: "center", gap: 4 },
  statusActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  statusText: { flex: 1 },
  statusWarn: { fontSize: 13, lineHeight: 19, color: theme.colors.warningInk },
  retry: { height: 26, minWidth: 52, alignItems: "center", justifyContent: "center", borderRadius: 13, backgroundColor: theme.colors.secondarySurface },
  queueRetry: { height: 44, minWidth: 64, borderRadius: 22 },
  retryText: { fontSize: 12, fontWeight: "600", color: theme.colors.forest },
});
