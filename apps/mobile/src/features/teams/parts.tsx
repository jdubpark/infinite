import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { PROVIDER_NAMES, type Provider } from "@infinite/attention";
import { ago } from "../../api/client";
import { Button } from "../../components/Button";
import { FloatingNotice } from "../../components/FloatingNotice";
import { Chip, GlassButton, Sheet, SheetRow } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph, StatusIcon } from "../../components/Icon";
import type { StatusKind } from "../../status";
import { theme } from "../../theme";
import { MicButton } from "../../dictation/DictationControls";
import type { Dictation } from "../../dictation/useDictation";
import { LINEAR_STATUS_LABELS, linearCheckedLine, linearIssueDescription, linearIssueLink } from "./linear-model";
import { evaluatorOverlapText, profileSetting, type LinearTracking, type ModelProfile, type TeamLineup, type Tone } from "./model";
import type { RunRequestControl } from "./useRunRequest";

export const providerName = (provider: string) => PROVIDER_NAMES[provider as Provider] ?? provider;

export function RunPill({ label, tone, kind, fraction }: { label: string; tone: Tone; kind?: StatusKind; fraction?: number }) {
  const fallback: StatusKind = tone === "amber" ? "attention" : tone === "error" ? "blocked" : tone === "muted" ? "stopped" : "progress";
  return <Chip kind={kind ?? fallback} fraction={fraction} label={label} accessibilityLabel={`State: ${label}`}
    tone={tone === "amber" ? "attention" : tone === "error" ? "error" : undefined} />;
}

export function Section({ title, count, children, right }: { title: string; count?: number; children: ReactNode; right?: ReactNode }) {
  return <View style={s.section}>
    <View style={s.sectionHead}>
      <Text style={s.heading} accessibilityRole="header">{title}{count !== undefined ? <Text style={s.count}>{`  ${count}`}</Text> : null}</Text>
      {right}
    </View>
    {children}
  </View>;
}

export function Clamp({ text, lines = 6, style }: { text: string; lines?: number; style?: object }) {
  const [open, setOpen] = useState(false);
  const [wrapped, setWrapped] = useState("");
  const long = (Boolean(text) && wrapped === text) || text.length > lines * 60 || text.split("\n").length > lines;
  return <View>
    <Text selectable style={[t.body, style]} numberOfLines={open || !long ? undefined : lines}
      onTextLayout={long ? undefined : event => {
        if (event.nativeEvent.lines.length > lines) setWrapped(text);
      }}>{text}</Text>
    {long ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)} style={s.more}>
      <Text style={s.moreText}>{open ? "Less" : "More"}</Text>
    </Pressable> : null}
  </View>;
}

export function Disclosure({ title, expanded, onToggle, children }: { title: string; expanded?: boolean; onToggle?: () => void; children: ReactNode }) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = expanded ?? localOpen;
  const toggle = onToggle ?? (() => setLocalOpen(value => !value));
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={toggle} style={s.disclosure}>
      <Glyph name={open ? "down" : "forward"} size={12} color={theme.colors.secondaryInk} />
      <Text style={s.disclosureText}>{title}</Text>
    </Pressable>
    {open ? <View style={s.disclosed}>{children}</View> : null}
  </View>;
}

export function ProfileLine({ profile }: { profile: ModelProfile }) {
  return <Text style={t.note} numberOfLines={2}>
    {profile.label}{profile.tier ? ` · ${profile.tier}` : ""} · {providerName(profile.provider)} <Text style={t.mono}>{profile.model}</Text> · {profileSetting(profile)}
    {profile.dataUse === "contributor" ? " · contributor data use" : ""}
  </Text>;
}

export function EvaluatorOverlapNotice({ ids }: { ids?: string[] }) {
  return ids?.length ? <Text style={t.warning}>{evaluatorOverlapText(ids)}</Text> : null;
}

export function LineupView({ lineup }: { lineup: TeamLineup }) {
  const roles: [string, ModelProfile[]][] = [
    ["Coordinator", [lineup.coordinator]], ["Implementer pool", lineup.implementers], ["Integrator", [lineup.integrator]],
    ["Reviewer", [lineup.reviewer]], ["Escalation pool", lineup.escalations ?? []], ["Limit fallback pool", lineup.fallbacks ?? []],
  ];
  return <>{roles.filter(([, profiles]) => profiles.length).map(([role, profiles]) => <View key={role} style={s.lineup}>
    <Text style={t.label}>{role}</Text>
    {profiles.map(profile => <ProfileLine key={profile.id} profile={profile} />)}
  </View>)}</>;
}

function linearKind(state: string): StatusKind {
  const name = state.toLowerCase();
  if (name.includes("progress")) return "progress";
  if (name.includes("review")) return "review";
  if (name === "done" || name.includes("complete")) return "done";
  if (name.includes("cancel") || name.includes("duplicate")) return "cancelled";
  if (name.includes("backlog") || name.includes("triage")) return "backlog";
  return "todo";
}

export function LinearChip({ tracking, fresh }: { tracking?: LinearTracking; fresh: boolean }) {
  if (!tracking) return null;
  const issue = tracking.issue;
  const trouble = tracking.status === "blocked" || tracking.status === "error";
  const loading = tracking.status === "pending" || !fresh;
  const label = issue ? issue.identifier : "Linear";
  const status = tracking.status === "pending" ? ", syncing" : trouble ? `, tracking ${tracking.status}` : !fresh ? ", last received" : "";
  const open = issue && /^https:\/\//.test(issue.url) ? () => void Linking.openURL(issue.url) : undefined;
  const icon = trouble ? <StatusIcon kind="error" size={13} />
    : loading ? <View style={s.spinner}><ActivityIndicator size="small" color={theme.colors.mutedInk} style={s.spinnerScale} /></View>
      : <StatusIcon kind={issue ? linearKind(issue.state.name) : "todo"} size={13} />;
  return <Chip icon={icon} label={label} tone={trouble ? "error" : undefined} onPress={open}
    accessibilityLabel={`Linear ${label}${issue ? `, ${issue.state.name}` : ""}${status}${issue ? `: ${issue.title}` : ""}${tracking.reason ? `. ${tracking.reason}` : ""}`} />;
}

export function LinearIssueDetail({ tracking, fresh }: { tracking?: LinearTracking; fresh: boolean }) {
  const issue = tracking?.issue;
  if (!tracking || !issue) return null;
  const description = linearIssueDescription(tracking);
  const link = linearIssueLink(tracking);
  return <Disclosure title={`Linear issue ${issue.identifier}`}>
    <Text selectable style={t.strong}>{issue.title}</Text>
    <Text style={t.note}>{LINEAR_STATUS_LABELS[tracking.status]} · Linear state {issue.state.name} · {linearCheckedLine(tracking, !fresh, at => ago(at))}</Text>
    {description ? <Clamp text={description} lines={8} /> : <Text style={t.note}>The issue has no description.</Text>}
    <Text style={t.note}>Linear workflow state is separate from execution and product outcomes. Infinite does not change it automatically.</Text>
    {link ? <Pressable accessibilityRole="link" accessibilityLabel={`Open ${issue.identifier} in Linear`} onPress={() => void Linking.openURL(link)} hitSlop={8} style={s.more}>
      <Text style={s.moreText}>Open in Linear</Text>
    </Pressable> : null}
  </Disclosure>;
}

export function RequestStatus({ request, canRetry, bottom = 0 }: { request: RunRequestControl; canRetry: boolean; bottom?: number }) {
  const pending = request.pending;
  useEffect(() => {
    if (!request.recorded || !request.message) return;
    const timer = setTimeout(request.dismissMessage, 4000);
    return () => clearTimeout(timer);
  }, [request.dismissMessage, request.recorded, request.message]);
  if (pending && !request.busy) return <FloatingNotice position="bottom" offset={bottom}
    message={`${request.message || `Unconfirmed ${pending.label.toLowerCase()} · revision ${pending.revision}${pending.fields.text ? ` · “${pending.fields.text}”` : ""}`}. Retry sends the same request.`}
    accessibilityRole={request.message ? "alert" : undefined}
    actions={<View style={s.requestActions}>
      <Button compact title="Retry" disabled={!canRetry} onPress={request.retry} />
      <Button compact title="Clear…" secondary onPress={() => Alert.alert("Clear the unconfirmed request?", "The host may have applied it. Clearing only forgets it here.", [
          { text: "Keep pending", style: "cancel" },
          { text: "Clear", style: "destructive", onPress: request.discard },
        ])} />
    </View>} />;
  if (!request.busy && request.message) return <FloatingNotice position="bottom" offset={bottom} message={request.message}
    kind={request.recorded ? "success" : "error"} onDismiss={request.dismissMessage} />;
  return null;
}

export function SteerBox({ value, onChange, placeholder, enabled, busy, note, onSend, dictation }: {
  value: string; onChange: (text: string) => void; placeholder: string; enabled: boolean; busy: boolean; note?: string; onSend: () => void; dictation?: Dictation;
}) {
  if (note) return <Text style={[t.note, s.steerNote]}>{note}</Text>;
  const mic = dictation ? <MicButton dictation={dictation} size={40} disabled={!enabled || busy} /> : null;
  if (busy) return <View style={s.steer}>
    <TextInput accessibilityLabel="Direction" value={value} onChangeText={onChange} editable={false} multiline maxLength={8000} placeholder={placeholder} placeholderTextColor={theme.colors.placeholder} style={s.steerInput} />
    {mic}
    <View accessible accessibilityRole="progressbar" accessibilityLabel="Sending direction" style={s.busyButton}><ActivityIndicator color={theme.colors.forest} /></View>
  </View>;
  return <View style={s.steer}>
    <TextInput accessibilityLabel="Direction" value={value} onChangeText={onChange} editable={enabled && !busy} multiline maxLength={8000}
      placeholder={placeholder} placeholderTextColor={theme.colors.placeholder} style={s.steerInput} />
    {mic}
    <GlassButton primary glyph="send" label={busy ? "Sending" : "Send direction"} size={40} disabled={!enabled || busy || !value.trim()} onPress={onSend} />
  </View>;
}

export function Choices<T extends string | number>({ values, selected, label, disabled, onSelect }: {
  values: readonly T[]; selected: T | undefined; label: (value: T, index: number) => string; disabled?: boolean; onSelect: (value: T) => void;
}) {
  return <View style={s.wrap}>{values.map((value, index) => {
    const active = selected === value;
    return <Pressable key={String(value)} accessibilityRole="radio" accessibilityState={{ checked: active, disabled }}
      disabled={disabled} onPress={() => onSelect(value)} style={({ pressed }) => [s.choice, active && s.choiceSelected, (pressed || disabled) && s.choiceDim]}>
      <View style={!active && s.choiceHidden}><Glyph name="check" size={15} color={theme.colors.forest} /></View>
      <Text style={[s.choiceText, active && s.choiceTextSelected]}>{label(value, index)}</Text>
    </Pressable>;
  })}</View>;
}

export function ChoicePicker<T extends string | number>({ title, values, selected, label, disabled, onSelect, inlineLabel }: {
  inlineLabel?: string;
  title: string; values: readonly T[]; selected: T | undefined; label: (value: T, index: number) => string; disabled?: boolean; onSelect: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const close = () => { setOpen(false); setQuery(""); };
  const index = values.findIndex(value => value === selected);
  const summary = index >= 0 ? label(values[index]!, index) : values.length ? "Select" : "None available";
  const locked = disabled || !values.length || (values.length === 1 && index === 0);
  const options = open ? values.map((value, i) => ({ value, name: label(value, i) }))
    .filter(item => item.name.toLowerCase().includes(query.trim().toLowerCase())) : [];
  return <View>
    <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${summary}`} accessibilityState={{ expanded: open, disabled: locked }}
      disabled={locked} onPress={() => setOpen(true)} style={({ pressed }) => [inlineLabel ? s.inlinePicker : s.picker, pressed && s.choiceDim]}>
      {inlineLabel ? <Text style={s.inlineLabel} numberOfLines={2}>{inlineLabel}</Text> : <View style={s.pickerMain}>
        <Text style={t.note}>{title}</Text>
        <Text style={t.strong}>{summary}</Text>
      </View>}
      {!locked ? <Glyph name="down" size={14} color={theme.colors.secondaryInk} /> : null}
    </Pressable>
    <Sheet visible={open} onClose={close} title={title}>
      <ScrollView style={s.pickerList} keyboardShouldPersistTaps="handled">
        {values.length >= 8 || query ? <SearchField label={`Search ${title.toLowerCase()}`} value={query} onChange={setQuery} /> : null}
        {options.map(({ value, name }) => <SheetRow key={String(value)} label={name} selected={value === selected} disabled={locked}
          onPress={() => { close(); onSelect(value); }} />)}
        {query && !options.length ? <Text style={t.note}>No matches.</Text> : null}
      </ScrollView>
    </Sheet>
  </View>;
}

export const t = StyleSheet.create({
  title: { fontSize: 22, lineHeight: 27, fontWeight: "600", color: theme.colors.ink, letterSpacing: -0.4 },
  body: { fontSize: 15, lineHeight: 23, color: theme.colors.ink },
  strong: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: theme.colors.ink },
  note: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk },
  warning: { fontSize: 13, lineHeight: 19, color: theme.colors.warningInk },
  error: { fontSize: 13, lineHeight: 19, color: theme.colors.error },
  label: { fontSize: 15, fontWeight: "600", color: theme.colors.ink, marginTop: 12 },
  mono: { fontFamily: theme.mono, fontSize: 12, color: theme.colors.screenInk },
  banner: { backgroundColor: theme.colors.warningSurface, color: theme.colors.warningInk, fontSize: 12, lineHeight: 17, paddingHorizontal: 16, paddingVertical: 8 },
  input: { borderWidth: 1, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.card, padding: 13, minHeight: 48, color: theme.colors.ink, fontSize: 15, backgroundColor: theme.colors.white },
  multiline: { minHeight: 110, textAlignVertical: "top" },
  card: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, borderRadius: theme.radius.card, padding: 14, gap: 6, backgroundColor: theme.colors.white },
  attention: { borderColor: theme.colors.warningSurface, backgroundColor: theme.colors.warningSurface },
});

const s = StyleSheet.create({
  section: { gap: 8, marginTop: 20 },
  spinner: { width: 13, height: 13, alignItems: "center", justifyContent: "center" },
  spinnerScale: { transform: [{ scale: 0.65 }] },
  sectionHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  heading: { flexShrink: 1, fontSize: 18, fontWeight: "600", color: theme.colors.ink },
  count: { fontWeight: "400", color: theme.colors.mutedInk },
  more: { minHeight: 48, minWidth: 48, justifyContent: "center", alignSelf: "flex-start" },
  moreText: { fontSize: 13, fontWeight: "600", color: theme.colors.forest },
  disclosure: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 48, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  disclosureText: { flex: 1, fontSize: 15, fontWeight: "600", color: theme.colors.secondaryInk },
  disclosed: { gap: 6, paddingBottom: 6 },
  lineup: { gap: 2 },
  pending: { gap: 6 },
  requestActions: { flexDirection: "row", alignItems: "center", gap: 6 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  picker: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  inlinePicker: { flexDirection: "row", alignSelf: "flex-start", maxWidth: "100%", alignItems: "center", gap: 6, minHeight: 48 },
  inlineLabel: { fontSize: 17, lineHeight: 22, fontWeight: "600", color: theme.colors.ink, flexShrink: 1 },
  pickerMain: { flex: 1, gap: 2 },
  pickerList: { flexShrink: 1 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { minHeight: 48, maxWidth: "100%", flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 13, paddingVertical: 8,
    borderRadius: theme.radius.control, borderWidth: 1, borderColor: theme.colors.fieldRule, backgroundColor: theme.colors.white },
  choiceSelected: { backgroundColor: theme.colors.selectedRow, borderColor: theme.colors.forest },
  choiceDim: { opacity: 0.45 },
  choiceHidden: { opacity: 0 },
  choiceText: { fontSize: 14, fontWeight: "500", color: theme.colors.ink, flexShrink: 1 },
  choiceTextSelected: { color: theme.colors.forest },
  steer: { flexDirection: "row", alignItems: "flex-end", gap: 8, padding: 5, paddingLeft: 6, borderRadius: 26,
    backgroundColor: theme.colors.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.glassRim, ...theme.lift },
  steerInput: { flex: 1, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 10, minHeight: 40, maxHeight: 130, color: theme.colors.ink, fontSize: 15 },
  steerNote: { textAlign: "center", paddingHorizontal: 8 },
  busyButton: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
});
