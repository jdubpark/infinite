import { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import { theme } from "../theme";
import { Button } from "./Button";
import { RequestSummary } from "./RequestSummary";

export type DecisionStatus =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent" }
  | { kind: "still-open" }
  | { kind: "stale" }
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
  onAnswer: (option?: number, text?: string) => void;
  onRetry: () => void;
  onOpenTerminal: () => void;
}) {
  const [reply, setReply] = useState("");
  const busy = status.kind === "sending" || status.kind === "sent";
  const needsTerminal = terminalOnlyPrompt(prompt, backend);
  const quickPermission = Boolean(choices);
  const canRetry = canAnswer && !readOnly && !needsTerminal;
  const unresolved = status.kind === "stale" || (quickPermission && status.kind === "still-open") || (status.kind === "error" && status.retry);
  const enabled = canRetry && !busy && !unresolved;
  const visibleOptions = choices ? prompt.options.filter(option => option.index !== choices.approve && option.index !== choices.reject) : prompt.options;
  const textReply = prompt.acceptsText && prompt.kind !== "yes-no" && (backend !== "cmux" || prompt.source === "protocol");
  const statusLine = (
    <View style={queue ? s.queueStatusSlot : s.statusSlot}>
      {busy ? (
        <Text accessibilityLiveRegion="polite" style={s.status}>
          Sent, waiting for the dialog to close…
        </Text>
      ) : null}
      {status.kind === "still-open" ? (
        <Text accessibilityLiveRegion="polite" style={s.statusWarn}>
          The dialog is still open. Check the terminal.
        </Text>
      ) : null}
      {status.kind === "stale" ? (
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={s.statusWarn}>
          {queue ? "The request changed after your answer. Open the session to check whether it arrived."
            : "The request changed after your answer. Check the terminal before answering again."}
        </Text>
      ) : null}
      {status.kind === "error" ? (
        <>
          <View style={s.statusActions}>
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={[s.statusWarn, s.statusText]}>{status.message}</Text>
            {status.retry ? <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canRetry }} disabled={!canRetry} onPress={onRetry} hitSlop={theme.space.tight} style={({ pressed }) => [s.retry, queue && s.queueRetry, (pressed || !canRetry) && s.dim]}><Text style={s.retryText}>Retry</Text></Pressable> : null}
          </View>
          {queue && status.retry ? <Text style={s.hint}>Retry sends the original answer{status.option === undefined ? "" : ` (${prompt.options.find(item => item.index === status.option)?.label ?? "selected option"})`}.</Text> : null}
        </>
      ) : null}
    </View>
  );
  return (
    <View style={queue || choices ? s.quickCard : s.card}>
      <Text style={s.promptType}>
        {prompt.kind === "question"
          ? "Question"
          : prompt.kind === "elicitation"
            ? "Input requested"
            : "Approval needed"}
        {prompt.source === "screen" ? " · detected from screen" : ""}
      </Text>
      {queue ? <RequestSummary prompt={prompt} titleStyle={s.title} detailStyle={s.detail} /> : <>
        <Text style={s.title}>{prompt.title}</Text>
        {prompt.detail ? (
          <Text selectable style={s.detail}>
            {prompt.detail}
          </Text>
        ) : null}
      </>}
      {prompt.destructive ? (
        <Text style={s.destructive}>
          {`Destructive command · ${prompt.destructive.pattern.replace(/-/g, " ")}`}
        </Text>
      ) : null}
      {needsTerminal ? (
        <>
          <Text style={s.hint}>
            {backend === "cmux" ? "Answer this prompt in native cmux on the machine." : prompt.multiSelect
              ? "Select multiple answers in the terminal."
              : !prompt.hash ? "Waiting for the prompt on screen." : "Answer in the terminal."}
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
                accessibilityState={{ disabled: !enabled }}
                disabled={!enabled}
                onPress={() => onAnswer(o.index)}
                style={({ pressed }) => [
                  s.option,
                  accept && s.optionAccept,
                  highlighted && s.optionHighlighted,
                  (pressed || !enabled) && s.dim,
                ]}
              >
                <Text style={[s.optionText, accept && s.optionAcceptText]}>
                  {highlighted ? "❯ " : ""}
                  {o.label}
                </Text>
              </Pressable>
            );
          })}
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
    borderRadius: theme.radius.panel,
    padding: theme.space.inset,
    gap: theme.space.compact,
  },
  quickCard: { gap: theme.space.compact },
  promptType: { ...theme.type.caption, color: theme.colors.warningInk, fontWeight: "700" },
  title: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  detail: {
    fontFamily: theme.mono,
    ...theme.type.caption,
    color: theme.colors.screenInk,
    backgroundColor: theme.colors.screenSurface,
    padding: theme.space.row,
    borderRadius: theme.radius.control,
  },
  destructive: { color: theme.colors.error, ...theme.type.label, fontWeight: "600" },
  hint: { ...theme.type.label, color: theme.colors.mutedInk },
  options: { gap: theme.space.iconGap, marginTop: theme.space.micro },
  option: {
    minHeight: theme.size.target,
    justifyContent: "center",
    paddingHorizontal: theme.space.inset,
    paddingVertical: theme.space.compact,
    borderRadius: theme.radius.control,
    backgroundColor: theme.colors.white,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.fieldRule,
  },
  optionAccept: {
    backgroundColor: theme.colors.secondarySurface,
    borderColor: theme.colors.secondarySurface,
  },
  optionHighlighted: { borderColor: theme.colors.forest },
  optionText: { ...theme.type.compact, color: theme.colors.ink },
  optionAcceptText: { color: theme.colors.secondaryInk, fontWeight: "600" },
  quickOptions: { flexDirection: "row", gap: theme.space.compact },
  quickOption: { flex: 1, alignItems: "center" },
  quickText: { textAlign: "center", fontWeight: "600" },
  dim: { opacity: 0.5 },
  reply: { gap: theme.space.compact, marginTop: theme.space.iconGap },
  replyInput: {
    minHeight: theme.size.bar,
    maxHeight: theme.size.editorMax,
    borderWidth: theme.stroke.thin,
    borderColor: theme.colors.fieldRule,
    borderRadius: theme.radius.panel,
    padding: theme.space.row,
    ...theme.type.compact,
    color: theme.colors.ink,
    backgroundColor: theme.colors.white,
  },
  status: { ...theme.type.label, color: theme.colors.mutedInk },
  statusSlot: { minHeight: theme.size.target, justifyContent: "center" },
  queueStatusSlot: { minHeight: theme.size.target, justifyContent: "center", gap: theme.space.tight },
  statusActions: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
  statusText: { flex: 1 },
  statusWarn: { ...theme.type.label, color: theme.colors.warningInk },
  retry: { minHeight: theme.size.target, minWidth: theme.size.target, alignItems: "center", justifyContent: "center", borderRadius: theme.radius.control, backgroundColor: theme.colors.secondarySurface },
  queueRetry: { minWidth: theme.size.row },
  retryText: { ...theme.type.caption, fontWeight: "600", color: theme.colors.forest },
});
