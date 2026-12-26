import { useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import { readingWidth, theme } from "../theme";
import { MicButton } from "../dictation/DictationControls";
import type { Dictation } from "../dictation/useDictation";
import { Button } from "./Button";
import { GlassButton } from "./Glass";

export type ComposerAccess =
  | { kind: "take"; holder?: string; busy: boolean; disabled?: boolean; onTake: () => void }
  | { kind: "held"; onRelease: () => void };

const ONE_LINE = theme.type.compact.lineHeight + theme.space.iconInset + theme.space.iconInset + theme.space.row;
const SHORT_TEXT = 24;

function TakeStrip({ access }: { access: Extract<ComposerAccess, { kind: "take" }> }) {
  return (
    <View style={s.strip}>
      <View style={s.dot} />
      <Text style={s.stripText} numberOfLines={2}>{access.holder ? `${access.holder} has control` : "Monitoring"}</Text>
      <Button compact busy={access.busy} title={access.holder ? "Take over" : "Take control"} onPress={access.onTake} disabled={access.disabled || access.busy} />
    </View>
  );
}

function HeldRow({ onRelease }: { onRelease: () => void }) {
  return (
    <View style={s.held}>
      <View style={[s.dot, s.dotOn]} />
      <Text style={s.heldText}>You have control</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Release control" onPress={onRelease} style={({ pressed }) => [s.releaseButton, pressed && s.dim]}>
        <Text style={s.release}>Release</Text>
      </Pressable>
    </View>
  );
}

export function ControlDock({ access, onLayout }: { access: ComposerAccess; onLayout?: (event: LayoutChangeEvent) => void }) {
  return (
    <View style={s.area} onLayout={onLayout}>
      <View style={s.box}>
        {access.kind === "take" ? <TakeStrip access={access} /> : <HeldRow onRelease={access.onRelease} />}
      </View>
    </View>
  );
}

export function Composer({
  canSteer,
  compact,
  busy,
  pending,
  blocked,
  blockedPlaceholder = "Paused while a prompt is open",
  text,
  onChangeText,
  onSend,
  onInterrupt,
  access,
  children,
  onLayout,
  dictation,
}: {
  canSteer: boolean;
  compact: boolean;
  busy: boolean;
  pending: boolean;
  blocked?: string;
  blockedPlaceholder?: string;
  text: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  onInterrupt?: () => void;
  access?: ComposerAccess;
  children?: ReactNode;
  onLayout?: (event: LayoutChangeEvent) => void;
  dictation?: Dictation;
}) {
  const [wrapped, setWrapped] = useState(false);
  const { width, fontScale } = useWindowDimensions();
  const tools = Number(!pending || busy) + Number(Boolean(onInterrupt)) + Number(Boolean(dictation?.available));
  const toolWidth = tools ? tools * theme.size.target + (tools - 1) * theme.space.compact + theme.space.iconGap : 0;
  const fieldWidth = readingWidth(width) - 2 * (theme.space.row + theme.space.tight + StyleSheet.hairlineWidth) - toolWidth;
  const tall = fieldWidth < theme.size.labelColumn * fontScale || (!compact && (text.includes("\n") || (wrapped && text.length >= SHORT_TEXT)));
  const lineHeight = Math.ceil(theme.type.compact.lineHeight * fontScale);
  const change = (value: string) => {
    if (wrapped && value.length < SHORT_TEXT && !value.includes("\n")) setWrapped(false);
    onChangeText(value);
  };
  if (access?.kind === "take") {
    return (
      <View style={s.area} onLayout={onLayout}>
        <View style={s.box}><TakeStrip access={access} /></View>
      </View>
    );
  }
  const canType = canSteer && !blocked;
  const editable = !blocked && !busy && !pending;
  const send = busy
    ? <View accessible accessibilityRole="progressbar" accessibilityLabel={pending ? "Retrying delivery" : "Sending"} style={s.busyButton}><ActivityIndicator color={theme.colors.forest} /></View>
    : pending
      ? null
      : <GlassButton primary glyph="send" size={theme.size.iconButton} label="Send" onPress={onSend} disabled={!canType || !text.trim()} />;
  return (
    <View style={s.area} onLayout={onLayout}>
      <View style={s.box}>
        {access?.kind === "held" ? <HeldRow onRelease={access.onRelease} /> : null}
        {blocked ? <Text style={s.hint}>{blocked}</Text> : null}
        <View style={tall ? s.column : s.row}>
          <TextInput
            accessibilityLabel="Message to agent"
            multiline
            value={text}
            onChangeText={change}
            onContentSizeChange={(event) => { if (!compact && !tall && event.nativeEvent.contentSize.height > ONE_LINE) setWrapped(true); }}
            editable={editable}
            placeholder={!canSteer ? "Reconnecting…" : blocked ? blockedPlaceholder : compact ? "Message" : "Message agent"}
            placeholderTextColor={theme.colors.placeholder}
            style={[s.message, tall && s.messageTall, compact && { maxHeight: Math.max(theme.size.target, lineHeight + 2 * theme.space.tight), paddingVertical: theme.space.tight }]}
            textAlignVertical="top"
            maxLength={32000}
          />
          {tools > 0 ? <View style={[s.controls, tall && s.controlsWide]}>
            {onInterrupt ? <GlassButton glyph="stop" size={theme.size.iconButton} label="Interrupt" onPress={onInterrupt} disabled={!canSteer || busy} /> : null}
            {dictation ? <MicButton dictation={dictation} size={theme.size.iconButton} disabled={!editable} /> : null}
            {tall ? <View style={s.fill} /> : null}
            {send}
          </View> : null}
        </View>
      </View>
      {children ? <View style={s.keys}>{children}</View> : null}
    </View>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  dim: { opacity: 0.6 },
  area: {
    paddingHorizontal: theme.space.row,
    paddingTop: theme.space.iconGap,
    paddingBottom: theme.space.compact,
  },
  box: {
    padding: theme.space.tight,
    borderRadius: theme.radius.panel,
    backgroundColor: theme.colors.glass,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.glassRim,
    ...theme.lift,
  },
  strip: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingLeft: theme.space.compact, minHeight: theme.size.iconButton },
  stripText: { flex: 1, minWidth: 0, ...theme.type.label, fontWeight: "600", color: theme.colors.ink },
  dot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.panel, backgroundColor: theme.colors.placeholder },
  dotOn: { backgroundColor: theme.colors.running },
  held: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingLeft: theme.space.compact, paddingRight: theme.space.compact, paddingTop: theme.space.tight, paddingBottom: theme.space.micro },
  heldText: { flex: 1, ...theme.type.caption, fontWeight: "600", color: theme.colors.secondaryInk },
  releaseButton: { minHeight: theme.size.target, minWidth: theme.size.target, justifyContent: "center" },
  release: { ...theme.type.caption, fontWeight: "600", color: theme.colors.forest, paddingVertical: theme.space.compact },
  hint: {
    ...theme.type.caption,
    color: theme.colors.warningInk,
    paddingHorizontal: theme.space.compact,
    paddingTop: theme.space.tight,
  },
  row: { flexDirection: "row", alignItems: "flex-end", gap: theme.space.iconGap },
  column: { flexDirection: "column" },
  controls: { flexDirection: "row", alignItems: "center", minHeight: theme.size.target, gap: theme.space.compact },
  controlsWide: { paddingTop: theme.space.tight },
  busyButton: { width: theme.size.target, height: theme.size.target, alignItems: "center", justifyContent: "center" },
  message: {
    flex: 1,
    minHeight: theme.size.target,
    maxHeight: theme.size.editorMax,
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.iconInset,
    ...theme.type.compact,
    color: theme.colors.ink,
  },
  messageTall: { flex: 0, marginTop: theme.space.compact, marginBottom: theme.space.tight },
  keys: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.space.iconGap,
    paddingTop: theme.space.iconGap,
  },
});
