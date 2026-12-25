import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Modal } from "../../components/Modal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { api, ApiError, connectionKey, type BoardItem, type Connection, type Mission, type ProjectGroup, type ProjectGroupSuggestion } from "../../api/client";
import { Button } from "../../components/Button";
import { GlassButton, SheetRow } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph } from "../../components/Icon";
import { CombineRow } from "../projects/CombineRow";
import { groupActivity, visibleGroups } from "../projects/model";
import { missionCreations, type MissionCreationRequest } from "../../store/requests";
import { theme } from "../../theme";

const LAST_PROJECT_KEY = "infinite.mobile.last-project";
const inFlight = new Set<string>();

export function Composer({ connection, project, groups, items, suggestions, owner, onCreated, onManage, onChanged }: {
  connection: Connection; project: ProjectGroup | undefined; groups: ProjectGroup[]; items: BoardItem[]; suggestions: ProjectGroupSuggestion[]; owner: boolean;
  onCreated: (mission: Mission) => void; onManage: () => void; onChanged: () => void;
}) {
  const machine = connectionKey(connection);
  const state = missionCreations.use(machine);
  const pending = state.pending;
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [groupId, setGroupId] = useState(pending?.groupId ?? "");
  const [typed, setTyped] = useState(pending?.objective ?? "");
  const [resumed, setResumed] = useState(Boolean(pending));
  const objective = resumed && !pending && state.result ? "" : typed;
  const setObjective = (text: string) => { setTyped(text); setResumed(false); };
  const lastProject = useRef("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sending, setSending] = useState(false);
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  const mounted = useRef(true);
  const latest = useRef(onCreated);
  useEffect(() => { latest.current = onCreated; });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const busy = sending || Boolean(pending && inFlight.has(`${machine}/${pending.requestId}`));
  const visible = useMemo(() => visibleGroups(groups), [groups]);
  const selected = pending ? groups.find(group => group.id === pending.groupId) : visible.find(group => group.id === groupId);
  const matches = visible.filter(group => group.name.toLowerCase().includes(query.trim().toLowerCase()));
  const sendDisabled = !selected || !objective.trim() || busy || Boolean(pending);

  useEffect(() => {
    let live = true;
    void SecureStore.getItemAsync(LAST_PROJECT_KEY).then(saved => {
      if (live && saved && !lastProject.current) lastProject.current = saved;
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  function beginDraft() {
    if (!pending && !objective.trim()) {
      const recent = visible.find(group => group.id === lastProject.current);
      setGroupId(project?.id ?? recent?.id ?? visible[0]?.id ?? "");
    }
    setOpen(true);
  }

  function choose(group: ProjectGroup) {
    Keyboard.dismiss();
    setGroupId(group.id);
    lastProject.current = group.id;
    setPickerOpen(false);
    void SecureStore.setItemAsync(LAST_PROJECT_KEY, group.id).catch(() => {});
  }

  const transmit = useCallback(async (request: MissionCreationRequest) => {
    const requestKey = `${machine}/${request.requestId}`;
    if (inFlight.has(requestKey)) return;
    inFlight.add(requestKey);
    setSending(true);
    try {
      const mission = await api<Mission>(connection, "/missions", { method: "POST", body: request });
      const settled = missionCreations.complete(machine, request.requestId, { id: mission.id });
      if (settled && mounted.current) { setTyped(""); setOpen(false); setPickerOpen(false); Keyboard.dismiss(); latest.current(mission); }
    } catch (error) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500;
      missionCreations.fail(machine, request.requestId, refused
        ? `${(error as Error).message} Review the project and request before sending again.`
        : `${(error as Error).message} Delivery is unconfirmed. Retry sends this exact request.`, refused);
    } finally {
      inFlight.delete(requestKey);
      if (mounted.current) setSending(false);
    }
  }, [connection, machine]);

  function submit() {
    if (!selected || busy || pending || !objective.trim()) return;
    void transmit(missionCreations.begin(machine, {
      requestId: Crypto.randomUUID(), groupId: selected.id, objective: objective.trim(),
    }));
  }

  function close() {
    Keyboard.dismiss();
    setOpen(false);
    setPickerOpen(false);
  }

  return <>
    <View style={s.dock}>
      <Button glyph={pending || state.message ? "warning" : "plus"} title={pending ? "Mission request pending" : state.message ? "Review mission request" : "New mission"}
        onPress={beginDraft} />
    </View>
    <Modal visible={open} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent
      onRequestClose={() => pickerOpen ? setPickerOpen(false) : close()}>
      <View style={s.overlay}>
        <Pressable accessible={false} style={s.scrim} onPress={close} />
        <KeyboardAvoidingView pointerEvents="box-none" behavior={Platform.OS === "ios" ? "padding" : "height"} style={s.overlay}>
          <View pointerEvents="box-none" style={[s.center, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16,
            paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }]}>
            <View accessibilityViewIsModal onAccessibilityEscape={close} style={s.dialog}>
              <View style={s.heading}>
                {pickerOpen ? <GlassButton glyph="back" label="Back to new mission" onPress={() => setPickerOpen(false)} /> : null}
                <Text accessibilityRole="header" style={s.title}>{pickerOpen ? "Choose project" : "New mission"}</Text>
                <GlassButton glyph="close" label="Close new mission" onPress={close} />
              </View>
              {pickerOpen ? <ScrollView style={s.scroll} keyboardShouldPersistTaps="handled">
                <SheetRow glyph="settings" label="Manage projects" onPress={() => { close(); onManage(); }} />
                {visible.length >= 8 || query ? <SearchField label="Search projects" value={query} onChange={setQuery} /> : null}
                {!matches.length ? <Text style={s.pickerNote}>{visible.length ? "No matching projects." : "No visible projects."}</Text> : null}
                {matches.map(group => <SheetRow key={group.id} selected={group.id === selected?.id} glyph="folder" label={group.name}
                  detail={groupActivity(items, group.id)} onPress={() => choose(group)} />)}
                {owner ? suggestions.map(suggestion => <CombineRow key={suggestion.groupIds.join("+")} connection={connection}
                  suggestion={suggestion} groups={groups} onCombined={() => { setPickerMessage(null); onChanged(); }}
                  onError={setPickerMessage} />) : null}
                {pickerMessage ? <Text accessibilityLiveRegion="polite" style={s.pickerMessage}>{pickerMessage}</Text> : null}
              </ScrollView> : <ScrollView style={s.scroll} contentContainerStyle={s.form} keyboardShouldPersistTaps="handled">
                <View style={s.field}>
                  <Text style={s.label}>Project</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={`Choose project, ${selected?.name ?? "none selected"}`}
                    accessibilityState={{ disabled: busy || Boolean(pending) }} disabled={busy || Boolean(pending)}
                    onPress={() => { Keyboard.dismiss(); setQuery(""); setPickerOpen(true); }}
                    style={({ pressed }) => [s.workspace, (pressed || busy || pending) && s.dim]}>
                    <Glyph name="folder" size={20} color={theme.colors.secondaryInk} />
                    <Text style={s.workspaceName}>{selected?.name ?? (pending || groupId ? "Project unavailable" : visible.length ? "Choose a project" : "No visible projects")}</Text>
                    <Glyph name="down" size={14} color={theme.colors.mutedInk} />
                  </Pressable>
                </View>
                {groupId && !selected && !pending ? <Text accessibilityRole="alert" style={s.message}>Choose another project before you start this mission.</Text> : null}
                <View style={s.field}>
                  <Text style={s.label}>Objective</Text>
                  <TextInput accessibilityLabel="Mission objective" value={pending?.objective ?? objective} onChangeText={setObjective}
                    placeholder="What should we work on?" placeholderTextColor={theme.colors.placeholder}
                    multiline maxLength={24000} editable={!busy && !pending} style={s.input} textAlignVertical="top" />
                </View>
                {state.message ? <Text accessibilityLiveRegion="polite" style={s.message}>{state.message}</Text> : null}
                {pending && !busy ? <Button title="Retry" onPress={() => void transmit(pending)} /> :
                  <Button glyph="send" title={busy ? "Sending…" : "Start mission"} busy={busy} disabled={sendDisabled} onPress={submit} />}
              </ScrollView>}
            </View>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  </>;
}

const s = StyleSheet.create({
  dock: { alignItems: "flex-end", backgroundColor: theme.colors.paper, paddingHorizontal: 16, paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  overlay: { flex: 1 },
  scrim: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: theme.colors.scrim },
  center: { flex: 1, justifyContent: "center", alignItems: "center" },
  dialog: { width: "100%", maxWidth: 480, maxHeight: "100%", padding: 16, borderRadius: theme.radius.sheet, backgroundColor: theme.colors.paper, ...theme.lift },
  heading: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 16 },
  title: { flex: 1, fontSize: 22, fontWeight: "600", color: theme.colors.ink },
  scroll: { flexShrink: 1 },
  form: { gap: 16 },
  field: { gap: 8 },
  label: { fontSize: 13, fontWeight: "600", color: theme.colors.ink },
  workspace: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52, padding: 12, borderRadius: theme.radius.panel, backgroundColor: theme.colors.secondarySurface },
  workspaceName: { flex: 1, fontSize: 15, fontWeight: "500", color: theme.colors.ink },
  input: { minHeight: 112, maxHeight: 176, padding: 12, borderRadius: theme.radius.panel, borderWidth: 1, borderColor: theme.colors.fieldRule,
    backgroundColor: theme.colors.white, fontSize: 15, lineHeight: 21, color: theme.colors.ink },
  dim: { opacity: 0.45 },
  message: { color: theme.colors.warningInk, fontSize: 13, lineHeight: 18 },
  pickerMessage: { marginVertical: 8, paddingHorizontal: 10, fontSize: 13, lineHeight: 18, color: theme.colors.error },
  pickerNote: { marginVertical: 8, fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
});
