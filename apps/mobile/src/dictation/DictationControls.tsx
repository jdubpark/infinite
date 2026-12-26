import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View, type ScrollViewProps, type ViewStyle } from "react-native";
import { Button } from "../components/Button";
import { FloatingNotice } from "../components/FloatingNotice";
import { Glyph } from "../components/Icon";
import { theme } from "../theme";
import type { Dictation } from "./useDictation";

export function MicButton({ dictation, size = theme.size.iconButton, disabled = false }: { dictation: Dictation; size?: number; disabled?: boolean }) {
  if (!dictation.available) return null;
  const { state, toggle } = dictation;
  const listening = state === "listening";
  const busy = state === "starting" || state === "cleaning";
  const label = listening ? "Stop dictation" : state === "cleaning" ? "Cleaning up dictation" : "Dictate";
  const ink = listening ? theme.colors.white : theme.colors.ink;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: disabled || busy, busy }}
    disabled={disabled || busy} onPress={toggle}
    style={({ pressed }) => [s.target, (pressed || disabled) && s.dim]}>
    <View style={[s.round, { width: size, height: size }, listening ? s.listening : s.glass]}>
      {busy ? <ActivityIndicator color={ink} /> : <Glyph name="mic" size={theme.icon.action} color={ink} />}
    </View>
  </Pressable>;
}

type NoticeProps = {
  dictation: Dictation;
  message?: string | null;
  onRefresh?: () => void;
};

export function FormScrollView({ children, style, contentContainerStyle, refreshControl, stickyHeaderIndices, ...props }: NoticeProps &
  Pick<ScrollViewProps, "contentContainerStyle" | "refreshControl" | "stickyHeaderIndices"> & { children: ReactNode; style?: ViewStyle }) {
  const [short, setShort] = useState(false);
  const notices = <InputNotices {...props} embedded={short} />;
  return <View style={[s.fill, style]} onLayout={({ nativeEvent }) => setShort(nativeEvent.layout.height < theme.size.bar + theme.size.editorMin)}>
    {!short ? notices : null}
    <ScrollView style={short ? s.fill : s.form} contentContainerStyle={[contentContainerStyle, short && s.shortForm]} keyboardShouldPersistTaps="handled"
      refreshControl={refreshControl} stickyHeaderIndices={short ? undefined : stickyHeaderIndices}>
      {short ? notices : null}
      {children}
    </ScrollView>
  </View>;
}

export function InputNotices({ dictation, message, onRefresh, embedded }: NoticeProps & { embedded?: boolean }) {
  const { notice, dismiss } = dictation;
  if (!message && !notice) return null;
  const content = <View style={s.stack}>
    <FloatingNotice position="inline" message={message}
      actions={onRefresh ? <Button title="Refresh" compact secondary onPress={onRefresh} /> : null} />
    <FloatingNotice position="inline" message={notice?.message} kind={notice?.kind} onDismiss={dismiss}
      actions={notice?.useOriginal ? <Button title="Use original" compact secondary onPress={notice.useOriginal} /> : null} />
  </View>;
  if (embedded) return content;
  return <ScrollView style={s.notices} keyboardShouldPersistTaps="handled" scrollsToTop={false} persistentScrollbar>
    {content}
  </ScrollView>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  shortForm: { paddingBottom: theme.space.compact },
  form: { flex: 1, minHeight: theme.size.editorMin },
  notices: { flexGrow: 0, flexShrink: 1, minHeight: theme.size.target + 2 * theme.space.tight },
  stack: { gap: theme.space.micro },
  target: { minWidth: theme.size.target, minHeight: theme.size.target, alignItems: "center", justifyContent: "center" },
  round: { borderRadius: theme.radius.capsule, alignItems: "center", justifyContent: "center" },
  glass: { backgroundColor: theme.colors.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.glassRim, ...theme.lift },
  listening: { backgroundColor: theme.colors.forest, ...theme.lift },
  dim: { opacity: 0.45 },
});
