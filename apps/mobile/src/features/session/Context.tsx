import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Modal } from "../../components/Modal";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { api, ApiError, connectionKey, type Connection, type Me, type SessionDetail } from "../../api/client";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { theme } from "../../theme";
import { useReduceMotion } from "../swarm/motion";
import {
  CONTEXT_LIMIT, LOAD_FAILED, SAVED_MESSAGE, beginSave, canSave, checkBeforeSave, conflictLoaded, conflictMessage, conflictUnavailable, edit,
  isDirty, keepMine, openEditor, remaining, reviewNotice, saveRefused, startingContext, takeLatest, unverified, type ContextEditor, type ProjectContext, type Refusal,
} from "./contextModel";

function refusalOf(error: unknown): Refusal {
  return error instanceof ApiError ? { status: error.status, code: error.code, message: error.message } : { message: (error as Error).message };
}

type ContextProps = {
  connection: Connection; session: SessionDetail; role?: Me["role"]; online: boolean;
};

export function Context(props: ContextProps) {
  return <ProjectContextPanel key={JSON.stringify([connectionKey(props.connection), props.session.projectId])} {...props} />;
}

function ProjectContextPanel({ connection, session, role, online }: ContextProps) {
  const projectId = session.projectId;
  const path = projectId ? `/projects/${encodeURIComponent(projectId)}/context` : undefined;
  const [shared, setShared] = useState<ProjectContext | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const [editor, setEditor] = useState<ContextEditor | null>(null);
  const [message, setMessage] = useState("");
  const mounted = useRef(true);
  const currentEditor = useRef<ContextEditor | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    currentEditor.current = online && role === "owner" ? editor : null;
    return () => { currentEditor.current = null; };
  }, [editor, online, role]);

  const fetchContext = useCallback(() => api<ProjectContext>(connection, path!), [connection, path]);
  const load = useCallback(async () => {
    if (!path) return null;
    setLoading(true);
    setLoadError("");
    try {
      const next = await fetchContext();
      if (mounted.current) setShared(next);
      return next;
    } catch {
      if (mounted.current) setLoadError(LOAD_FAILED);
      return null;
    } finally { if (mounted.current) setLoading(false); }
  }, [fetchContext, path]);
  useEffect(() => {
    if (!path) return;
    let active = true;
    fetchContext().then(next => { if (active) { setShared(next); setLoadError(""); } }, () => { if (active) setLoadError(LOAD_FAILED); });
    return () => { active = false; };
  }, [fetchContext, path]);

  async function startEditing() {
    setMessage("");
    const latest = await load();
    if (latest && !unverified(latest) && mounted.current) setEditor(openEditor(latest));
  }

  async function loadConflict() {
    try {
      const latest = await fetchContext();
      if (!mounted.current) return;
      setShared(latest);
      setEditor(previous => previous?.conflict === "loading" ? conflictLoaded(previous, latest) : previous);
    } catch (error) {
      if (mounted.current) setEditor(previous => previous?.conflict === "loading" ? conflictUnavailable(previous, refusalOf(error).message) : previous);
    }
  }

  async function save(current: ContextEditor) {
    if (!path || !mounted.current || role !== "owner" || !canSave(current, online)) return;
    const { state, body } = beginSave(current);
    setEditor(state);
    try {
      const latest = await fetchContext();
      if (!mounted.current) return;
      setShared(latest);
      const checked = checkBeforeSave(state, latest);
      if (!checked.saving) {
        setEditor(checked);
        return;
      }
      const next = await api<ProjectContext>(connection, path, { method: "PUT", body });
      if (!mounted.current) return;
      setShared(next);
      setEditor(null);
      setMessage(SAVED_MESSAGE);
    } catch (error) {
      const refusal = refusalOf(error);
      if (!mounted.current) return;
      setEditor(previous => previous ? saveRefused(previous, refusal) : previous);
      if (refusal.status === 409) void loadConflict();
    }
  }

  function saveDraft() {
    if (editor && canSave(editor, online)) void save(editor);
  }

  function close() {
    if (!editor || editor.saving) return;
    if (!isDirty(editor)) return setEditor(null);
    Alert.alert("Discard your changes?", "Your edit to the shared project context is not saved.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard", style: "destructive", onPress: () => setEditor(previous => previous === editor ? null : previous) },
    ]);
  }

  function loadNewer() {
    if (!editor) return;
    Alert.alert("Load the newer text?", "Your edit on this phone is discarded.", [
      { text: "Keep my edit", style: "cancel" },
      { text: "Load newer text", style: "destructive", onPress: () => setEditor(previous => previous === editor ? takeLatest(previous) : previous) },
    ]);
  }

  function saveMine() {
    if (!editor || !editor.conflict || editor.conflict === "loading") return;
    const version = editor.conflict.version;
    Alert.alert("Save your text in its place?", `Your text replaces version ${version}, which another device saved.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Save mine", style: "destructive", onPress: () => {
        if (currentEditor.current !== editor) return;
        const next = keepMine(editor);
        if (isDirty(next)) void save(next);
        else setEditor(next);
      } },
    ]);
  }

  return <View style={s.body}>
    <View style={s.section}>
      <Text accessibilityRole="header" style={s.heading}>Starting context</Text>
      <Text style={s.note}>Project context v{session.contextVersion}. Each provider keeps its own conversation.</Text>
      <Text selectable style={s.block}>{startingContext(session.context)}</Text>
      {session.initialPrompt ? <>
        <Text accessibilityRole="header" style={s.subheading}>First request</Text>
        <Text selectable style={s.block}>{session.initialPrompt}</Text>
      </> : null}
    </View>
    <View style={s.section}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={[s.heading, s.fill]}>Shared project context</Text>
        {shared ? <Text style={s.note}>v{shared.version}</Text> : null}
      </View>
      {!path ? <Text style={s.note}>This session has no project.</Text> : <>
        <Text style={s.note}>Only the owner can link other projects. Edits leave running conversations unchanged.</Text>
        {shared?.binding ? <Text accessibilityRole="alert" style={s.warning}>{reviewNotice(shared)}</Text> : shared ? <Text selectable style={s.block}>{shared.text || "No saved context."}</Text> : loadError ? null : <Text style={s.note}>Loading project context…</Text>}
        {loadError ? <View style={s.row}>
          <Text accessibilityRole="alert" style={[s.error, s.fill]}>{loadError}</Text>
          <Button compact secondary title="Retry" disabled={!online || loading} onPress={() => void load()} />
        </View> : null}
        {role === "owner"
          ? <Button secondary busy={loading && !editor} glyph={unverified(shared) ? "refresh" : "edit"} title={unverified(shared) ? "Check again" : "Edit context"} disabled={!online || loading} onPress={() => { if (unverified(shared)) void load(); else void startEditing(); }} />
          : role ? <Text style={s.note}>Only the owner can edit shared context.</Text> : null}
        {message ? <Text accessibilityLiveRegion="polite" style={s.success}>{message}</Text> : null}
      </>}
    </View>
    <ContextEditorScreen editor={editor} online={online} onChange={text => setEditor(previous => previous ? edit(previous, text) : previous)}
      onCancel={close} onSave={saveDraft} onUseNewer={loadNewer} onSaveMine={saveMine} />
  </View>;
}

function ContextEditorScreen({ editor, online, onChange, onCancel, onSave, onUseNewer, onSaveMine }: {
  editor: ContextEditor | null; online: boolean; onChange: (text: string) => void; onCancel: () => void; onSave: () => void;
  onUseNewer: () => void; onSaveMine: () => void;
}) {
  const insets = useSafeAreaInsets();
  const keyboard = useKeyboardPadding();
  const reduced = useReduceMotion();
  const conflict = editor ? conflictMessage(editor.conflict) : undefined;
  return <Modal visible={editor !== null} animationType={reduced === false ? "slide" : "none"} presentationStyle="fullScreen" statusBarTranslucent navigationBarTranslucent onRequestClose={onCancel}>
    {editor ? <View accessibilityViewIsModal onAccessibilityEscape={onCancel}
      style={[s.screen, { paddingTop: insets.top + theme.space.compact, paddingBottom: Math.max(insets.bottom, keyboard) + theme.space.row, paddingLeft: insets.left, paddingRight: insets.right }]}>
      <View style={s.screenBody}>
        <View style={s.bar}>
          <Button secondary title="Cancel" disabled={editor.saving} onPress={onCancel} />
          <Text accessibilityRole="header" style={s.barTitle} numberOfLines={1}>Shared context</Text>
          <Button busy={editor.saving} title="Save" disabled={!canSave(editor, online)} onPress={onSave} />
        </View>
        <Text style={s.note}>
          v{editor.base.version} · {remaining(editor).toLocaleString()} characters left{isDirty(editor) ? " · unsaved changes" : ""}{online ? "" : " · offline, saving paused"}
        </Text>
        {conflict ? <View accessibilityLiveRegion="polite" style={s.conflict}>
          <Text style={s.warning}>{conflict}</Text>
          {editor.conflict && editor.conflict !== "loading" ? <View style={s.actions}>
            <Button compact secondary title="Load newer text" onPress={onUseNewer} />
            <Button compact secondary title="Save mine" disabled={!online} onPress={onSaveMine} />
          </View> : null}
        </View> : null}
        {editor.error ? <Text accessibilityRole="alert" style={s.error}>{editor.error}</Text> : null}
        {editor.invalidated ? <>
          <Text accessibilityRole="alert" style={s.warning}>The repository of this project changed or could not be verified, so this draft cannot be saved. Copy any text you need, close the editor, then start a new edit.</Text>
          <ScrollView style={s.fill}><Text selectable style={s.block}>{editor.draft}</Text></ScrollView>
        </> : <>
          {editor.base.binding && !editor.conflict ? <Text accessibilityRole="alert" style={s.warning}>{reviewNotice(editor.base)}</Text> : null}
          <TextInput accessibilityLabel="Shared project context" value={editor.draft} onChangeText={onChange} editable={!editor.saving}
            multiline autoFocus maxLength={CONTEXT_LIMIT} scrollEnabled textAlignVertical="top" style={s.field}
            placeholder="Context for new sessions…" placeholderTextColor={theme.colors.placeholder} />
        </>}
      </View>
    </View> : null}
  </Modal>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { gap: theme.space.section, paddingVertical: theme.space.row },
  section: { gap: theme.space.compact },
  row: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  heading: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  subheading: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, marginTop: theme.space.iconGap },
  note: { ...theme.type.caption, color: theme.colors.mutedInk },
  warning: { ...theme.type.label, color: theme.colors.warningInk },
  error: { ...theme.type.label, color: theme.colors.error },
  success: { ...theme.type.label, color: theme.colors.secondaryInk },
  block: { fontFamily: theme.mono, ...theme.type.caption, color: theme.colors.screenInk, backgroundColor: theme.colors.screenSurface, borderRadius: theme.radius.control, padding: theme.space.row, overflow: "hidden" },
  screen: { flex: 1, backgroundColor: theme.colors.canvas },
  screenBody: { flex: 1, ...theme.frame.reading, gap: theme.space.compact, paddingHorizontal: theme.space.inset },
  bar: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  barTitle: { flex: 1, textAlign: "center", ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  conflict: { gap: theme.space.compact, padding: theme.space.row, borderRadius: theme.radius.panel, backgroundColor: theme.colors.warningSurface },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact },
  field: { flex: 1, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: theme.space.inset, color: theme.colors.ink, backgroundColor: theme.colors.paper, ...theme.type.compact },
});
