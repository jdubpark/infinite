import { useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Modal } from "../../components/Modal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { prepareOperation } from "@infinite/remote";
import { api, connectionKey, dispatchPreparedOperation, type BoardItem, type Connection, type Mission, type ProjectGroup, type ProjectGroupSuggestion } from "../../api/client";
import { reconcileEntityCreate } from "../../api/operations";
import { Button } from "../../components/Button";
import { GlassButton, SheetRow } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph } from "../../components/Icon";
import { CombineRow } from "../projects/CombineRow";
import { groupActivity, visibleGroups } from "../projects/model";
import { missionCreations, type MissionCreationRequest } from "../../store/requests";
import { theme } from "../../theme";

const LAST_PROJECT_KEY = "infinite.mobile.last-project";

export function Composer({ connection, project, groups, items, suggestions, owner, onCreated, onManage, onChanged }: {
  connection: Connection; project: ProjectGroup | undefined; groups: ProjectGroup[]; items: BoardItem[]; suggestions: ProjectGroupSuggestion[]; owner: boolean;
  onCreated: (mission: Mission) => void; onManage: () => void; onChanged: () => void;
}) {
  const machine = connectionKey(connection);
  const state = missionCreations.use(machine);
  const pending = state.pending;
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const { groupId, objective } = pending ?? state.draft ?? { groupId: "", objective: "" };
  const lastProject = useRef("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pickerMessage, setPickerMessage] = useState<string | null>(null);
  const mounted = useRef(true);
  const latest = useRef(onCreated);
  useEffect(() => { latest.current = onCreated; });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!open) Keyboard.dismiss(); }, [open]);
  if (open && state.result) {
    setOpen(false);
    setPickerOpen(false);
  }
  const busy = Boolean(pending && !state.message);
  const visible = useMemo(() => visibleGroups(groups), [groups]);
  const activityByGroup = useMemo(() => {
    const grouped = new Map<string, BoardItem[]>();
    for (const item of items) {
      if (!item.groupId) continue;
      const list = grouped.get(item.groupId);
      if (list) list.push(item);
      else grouped.set(item.groupId, [item]);
    }
    const labels = new Map<string, string>();
    for (const [id, list] of grouped) labels.set(id, groupActivity(list, id));
    return labels;
  }, [items]);
  const selected = pending ? groups.find(group => group.id === pending.groupId) : visible.find(group => group.id === groupId);
  const matches = visible.filter(group => group.name.toLowerCase().includes(query.trim().toLowerCase()));
  const sendDisabled = !selected || !objective.trim() || Boolean(pending);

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
      missionCreations.edit(machine, { groupId: project?.id ?? recent?.id ?? visible[0]?.id ?? "", objective });
    }
    setOpen(true);
  }

  function choose(group: ProjectGroup) {
    Keyboard.dismiss();
    missionCreations.edit(machine, { groupId: group.id, objective });
    lastProject.current = group.id;
    setPickerOpen(false);
    void SecureStore.setItemAsync(LAST_PROJECT_KEY, group.id).catch(() => {});
  }

  async function transmit(request: MissionCreationRequest, isRetry: boolean) {
    const prepared = prepareOperation({
      operationId: request.requestId,
      action: "create",
      method: "POST",
      path: "/missions",
      target: { kind: "mission", id: request.requestId },
      body: request,
    });
    if (isRetry) {
      const reconciled = await reconcileEntityCreate<Mission>(connection, "/missions", prepared);
      if (reconciled.outcome === "settled") {
        let mission = reconciled.entity;
        if (!mission) {
          try { mission = await api<Mission>(connection, `/missions/${encodeURIComponent(request.requestId)}`); } catch {}
        }
        const settled = missionCreations.complete(machine, request.requestId, { id: mission?.id ?? request.requestId });
        if (settled && mounted.current && mission) latest.current(mission);
        return;
      }
      if (reconciled.outcome === "superseded") {
        missionCreations.fail(machine, request.requestId, `${reconciled.reason} Review the project and request before sending again.`, true);
        return;
      }
      if (reconciled.outcome === "held") {
        missionCreations.fail(machine, request.requestId, reconciled.reason, false);
        return;
      }
    }
    const disposition = await dispatchPreparedOperation<Mission>(connection, prepared);
    if (disposition.status === "succeeded") {
      const mission = disposition.data;
      const settled = missionCreations.complete(machine, request.requestId, { id: mission.id });
      if (settled && mounted.current) latest.current(mission);
    } else if (disposition.status === "failed") {
      missionCreations.fail(machine, request.requestId, `${disposition.message} Review the project and request before sending again.`, true);
    } else {
      missionCreations.fail(machine, request.requestId, `${disposition.message} Delivery is unconfirmed. Retry sends this exact request.`, false);
    }
  }

  function submit() {
    if (busy || missionCreations.read(machine) !== state) return;
    if (pending) {
      missionCreations.clearMessage(machine);
      void transmit(pending, true);
      return;
    }
    if (!selected || !objective.trim()) return;
    void transmit(missionCreations.begin(machine, {
      requestId: Crypto.randomUUID(), groupId: selected.id, objective: objective.trim(),
    }), false);
  }

  function close() {
    const current = missionCreations.read(machine);
    if (!current.pending && current.message && !current.draft?.objective.trim()) missionCreations.clear(machine);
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
          <View pointerEvents="box-none" style={[s.center, { paddingTop: insets.top + theme.space.inset, paddingBottom: insets.bottom + theme.space.inset,
            paddingLeft: insets.left + theme.space.inset, paddingRight: insets.right + theme.space.inset }]}>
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
                  detail={activityByGroup.get(group.id) ?? "Nothing running"} onPress={() => choose(group)} />)}
                {owner ? suggestions.map(suggestion => <CombineRow key={suggestion.groupIds.join("+")} connection={connection}
                  suggestion={suggestion} groups={groups} onCombined={() => { setPickerMessage(null); onChanged(); }}
                  onError={setPickerMessage} />) : null}
                {pickerMessage ? <Text accessibilityLiveRegion="polite" style={s.pickerMessage}>{pickerMessage}</Text> : null}
              </ScrollView> : <ScrollView style={s.scroll} contentContainerStyle={s.form} keyboardShouldPersistTaps="handled">
                <View style={s.field}>
                  <Text style={s.label}>Project</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={`Choose project, ${selected?.name ?? "none selected"}`}
                    accessibilityState={{ disabled: Boolean(pending) }} disabled={Boolean(pending)}
                    onPress={() => { Keyboard.dismiss(); setQuery(""); setPickerOpen(true); }}
                    style={({ pressed }) => [s.workspace, (pressed || pending) && s.dim]}>
                    <Glyph name="folder" size={theme.icon.action} color={theme.colors.secondaryInk} />
                    <Text style={s.workspaceName}>{selected?.name ?? (pending || groupId ? "Project unavailable" : visible.length ? "Choose a project" : "No visible projects")}</Text>
                    <Glyph name="down" size={theme.icon.small} color={theme.colors.mutedInk} />
                  </Pressable>
                </View>
                {groupId && !selected && !pending ? <Text accessibilityRole="alert" style={s.message}>Choose another project before you start this mission.</Text> : null}
                <View style={s.field}>
                  <Text style={s.label}>Objective</Text>
                  <TextInput accessibilityLabel="Mission objective" value={objective}
                    onChangeText={text => missionCreations.edit(machine, { groupId, objective: text })}
                    placeholder="What should we work on?" placeholderTextColor={theme.colors.placeholder}
                    multiline maxLength={24000} editable={!pending} style={s.input} textAlignVertical="top" />
                </View>
                {state.message ? <Text accessibilityLiveRegion="polite" style={s.message}>{state.message}</Text> : null}
                {pending && !busy ? <Button title="Retry" onPress={submit} /> :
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
  dock: { alignItems: "flex-end", backgroundColor: theme.colors.paper, paddingHorizontal: theme.space.inset, paddingVertical: theme.space.compact, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  overlay: { flex: 1 },
  scrim: { ...theme.frame.backdrop, backgroundColor: theme.colors.scrim },
  center: { flex: 1, justifyContent: "center", alignItems: "center" },
  dialog: { ...theme.frame.sheet, maxHeight: "100%", padding: theme.space.inset, borderRadius: theme.radius.panel, backgroundColor: theme.colors.paper, ...theme.lift },
  heading: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, marginBottom: theme.space.inset },
  title: { flex: 1, ...theme.type.title, fontWeight: "600", color: theme.colors.ink },
  scroll: { flexShrink: 1 },
  form: { gap: theme.space.inset },
  field: { gap: theme.space.compact },
  label: { ...theme.type.label, fontWeight: "600", color: theme.colors.ink },
  workspace: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.field, padding: theme.space.row, borderRadius: theme.radius.panel, backgroundColor: theme.colors.secondarySurface },
  workspaceName: { flex: 1, ...theme.type.compact, fontWeight: "500", color: theme.colors.ink },
  input: { minHeight: theme.size.editorMin, maxHeight: theme.size.editorMax, padding: theme.space.row, borderRadius: theme.radius.panel, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule,
    backgroundColor: theme.colors.white, ...theme.type.compact, color: theme.colors.ink },
  dim: { opacity: 0.45 },
  message: { color: theme.colors.warningInk, ...theme.type.label },
  pickerMessage: { marginVertical: theme.space.compact, paddingHorizontal: theme.space.row, ...theme.type.label, color: theme.colors.error },
  pickerNote: { marginVertical: theme.space.compact, ...theme.type.label, color: theme.colors.mutedInk },
});
