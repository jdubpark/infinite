import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import * as Crypto from "expo-crypto";
import { PROVIDER_NAMES } from "@infinite/attention";
import { ago, api, ApiError, connectionKey, pendingLabel, sourceLabel, type Connection, type Me, type ProjectDetail, type ProjectGroupList, type SessionRow } from "../../api/client";
import { creations } from "../../store/requests";
import { canRefresh, refreshErrorMessage, refreshLabel } from "./sourceRefresh";
import { usePoll } from "../../api/usePoll";
import { checkoutsOf, groupContaining, preferredCheckout, visibleGroups } from "../projects/model";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { TopBar } from "../../components/Glass";
import { FloatingNotice } from "../../components/FloatingNotice";
import { theme } from "../../theme";
import { ChoicePicker, Disclosure } from "../teams/parts";
import { DictationNotice, MicButton } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";

export function Create({ connection }: { connection: Connection }) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
  const machine = connectionKey(connection);
  const creation = creations.use(machine);
  const request = creation.pending;
  const [backend, setBackend] = useState<"infinite" | "cmux">(request?.backend ?? "infinite");
  const [provider, setProvider] = useState<string | undefined>(request?.provider);
  const [project, setProject] = useState(request?.projectId ?? "");
  const [chosen, setChosen] = useState(false);
  const [title, setTitle] = useState(request?.title ?? "");
  const [prompt, setPrompt] = useState(request?.prompt ?? "");
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { data: me, online, stale, refresh } = usePoll(() => api<Me>(connection, "/me"), 4000, [connection]);
  const providers = me?.backendProviders?.[backend] ?? (backend === "infinite" ? me?.providers ?? [] : []);
  const selectedProvider = providers.find(value => value === provider) ?? providers[0];
  const projects = me?.projects ?? [];
  const { data: groupList } = usePoll(() => api<ProjectGroupList>(connection, "/project-groups"), 4000, [connection]);
  const groups = groupList ? visibleGroups(groupList.groups) : null;
  const listed = Boolean(project) && (groups ? Boolean(groupContaining(groups, project)) : projects.some(item => item.id === project));
  const drafted = chosen || Boolean(title.trim() || prompt.trim());
  const firstProject = groups ? (groups[0] ? preferredCheckout(groups[0])?.projectId : undefined) : projects[0]?.id;
  // A draft keeps the project it was written for. If that project is no longer listed, the owner chooses again.
  const selectedProject = request || listed ? project : project && drafted ? undefined : firstProject;
  if (selectedProject && selectedProject !== project && (groups || drafted)) setProject(selectedProject);
  const workspaceGroup = groups ? groupContaining(groups, selectedProject ?? "") : undefined;
  const checkouts = workspaceGroup ? checkoutsOf(workspaceGroup) : [];
  const syncs = me?.environment === "cloud";
  const { data: polledDetail, refresh: refreshDetail } = usePoll(() => syncs && selectedProject ? api<ProjectDetail>(connection, `/projects/${selectedProject}`) : Promise.resolve(null), 5000, [connection, selectedProject, syncs]);
  const detail = syncs && polledDetail?.id === selectedProject ? polledDetail : null;
  const displayDetail = syncs ? polledDetail : null;
  const [applying, setApplying] = useState(false);
  const [syncError, setSyncError] = useState("");
  const [refreshingSource, setRefreshingSource] = useState(false);
  const [sourceError, setSourceError] = useState("");
  async function applyPending(force: boolean) {
    if (!selectedProject || applying) return;
    setApplying(true);
    setSyncError("");
    try { await api(connection, `/projects/${selectedProject}/sync/apply`, { body: force ? { force } : {} }); }
    catch (error) { if (mounted.current) setSyncError((error as Error).message); }
    finally { if (mounted.current) { setApplying(false); refreshDetail(); } }
  }
  function confirmApply(force: boolean) {
    if (!force) return void applyPending(false);
    Alert.alert("Replace cloud files?", "The cloud copy of this project is replaced with the laptop's latest sync. Changes made in the cloud since the last apply are discarded.", [
      { text: "Keep cloud files", style: "cancel" },
      { text: "Replace", style: "destructive", onPress: () => void applyPending(true) },
    ]);
  }
  async function refreshSource() {
    if (!selectedProject || refreshingSource || !canRefresh(detail?.source)) return;
    setRefreshingSource(true);
    setSourceError("");
    try { await api(connection, `/projects/${selectedProject}/source/refresh`, { body: {} }); }
    catch (error) { if (mounted.current) setSourceError(refreshErrorMessage(error instanceof ApiError ? { status: error.status, code: error.code, message: error.message } : { message: (error as Error).message })); }
    finally { if (mounted.current) { setRefreshingSource(false); refreshDetail(); } }
  }
  const locked = busy || Boolean(request);
  const chooseProject = (id: string) => { setProject(id); setChosen(true); setSyncError(""); setSourceError(""); };
  const dictation = useDictation({ connection, value: prompt, onChange: setPrompt, maxLength: 24000, disabled: locked });
  async function submit() {
    if (sending.current || !online || me?.role !== "owner" || !selectedProvider || !selectedProject || !title.trim()) return;
    sending.current = true;
    setRetrying(Boolean(request));
    setBusy(true);
    const body = creations.begin(machine, { requestId: Crypto.randomUUID(), backend, provider: selectedProvider, projectId: selectedProject, title: title.trim(), prompt });
    try {
      const session = await api<SessionRow>(connection, "/sessions", { body });
      const settled = creations.complete(machine, body.requestId, { id: session.id });
      if (settled && mounted.current) router.replace({ pathname: "/session/[id]", params: { id: session.id, machine } });
    } catch (error) {
      const rejected = error instanceof ApiError && error.status === 400 && error.code === "invalid-create";
      creations.fail(machine, body.requestId, `${(error as Error).message}${rejected ? " Correct the session details and try again." : " The result may be uncertain. Check Sessions or retry the same request."}`, rejected);
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  }
  return <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
    <TopBar backLabel="Sessions" onBack={() => router.canGoBack() ? router.back() : router.replace({ pathname: "/(tabs)/sessions", params: { machine } })} right={<Text style={s.note} numberOfLines={1}>{connection.label || "Selected machine"}</Text>} />
    <FloatingNotice position="top" offset={58} message={stale ? me ? "Waiting for a fresh machine connection." : "Can't reach this machine." : null} actions={stale ? <Button compact title="Refresh" secondary onPress={refresh} /> : null} />
    <DictationNotice dictation={dictation} position="top" offset={110} />
    <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
      <Text style={s.title} accessibilityRole="header">New session</Text>
      <Text style={s.note}>Runs on {me?.machine?.label || connection.label || "this machine"}. The machine must stay online.</Text>
      {me && me.role !== "owner" ? <Text style={s.warning}>An owner key is required to create sessions on this machine.</Text> : null}
      {creation.result ? <View style={s.section}><Text style={s.note}>Session created.</Text><Button title="Open created session" onPress={() => router.replace({ pathname: "/session/[id]", params: { id: creation.result!.id, machine } })} /></View> : null}
      <Text style={s.label}>Session name</Text>
      <TextInput accessibilityLabel="Session name" value={title} onChangeText={setTitle} editable={!locked} style={s.input} placeholder="What are you working on?" placeholderTextColor={theme.colors.placeholder} maxLength={100} />
      <View style={s.labelRow}><Text style={[s.label, s.labelText]}>First request (optional)</Text><MicButton dictation={dictation} size={48} disabled={locked} /></View>
      <TextInput accessibilityLabel="First request" value={prompt} onChangeText={setPrompt} editable={!locked} multiline style={[s.input, s.prompt]} placeholder="What should the agent do?" placeholderTextColor={theme.colors.placeholder} maxLength={24000} />
      {prompt ? <Text style={s.note}>Review dictated text before starting.</Text> : null}
      <ChoicePicker<"infinite" | "cmux"> title="Run in" values={me?.backends ?? ["infinite"]} selected={backend} disabled={locked} label={value => value === "cmux" ? "cmux" : "Infinite"} onSelect={value => { setBackend(value); setProvider(undefined); }} />
      {groups ? <>
        <ChoicePicker title="Project" values={groups.map(group => group.id)} selected={workspaceGroup?.id} disabled={locked}
          label={(_, index) => groups[index].name} onSelect={value => { const next = preferredCheckout(groups.find(group => group.id === value)!)?.projectId; if (next) chooseProject(next); }} />
        {checkouts.length > 1 ? <>
          <ChoicePicker title="Checkout" values={checkouts.map(checkout => checkout.projectId)} selected={selectedProject} disabled={locked}
            label={(_, index) => checkouts[index].name} onSelect={chooseProject} />
        </> : null}
      </> : <ChoicePicker title="Project" values={projects.map(item => item.id)} selected={selectedProject} disabled={locked}
          label={(_, index) => projects[index].name} onSelect={chooseProject} />}
      {project && !selectedProject ? <Text accessibilityRole="alert" style={s.warning}>The project for this draft is no longer listed. Choose another project or show it again.</Text> : null}
      {displayDetail?.source?.mode === "github" ? <>
        <Text style={s.note}>{sourceLabel(displayDetail.source)}</Text>
        {me?.role === "owner" && canRefresh(detail?.source) ? <Disclosure title="Source refresh"><Button busy={refreshingSource} title={refreshLabel(refreshingSource)} secondary disabled={refreshingSource || !online} onPress={() => void refreshSource()} /></Disclosure> : null}
      </> : displayDetail ? <Text style={s.note}>Synced from laptop {ago(displayDetail.sync.lastSyncedAt)} · applied {ago(displayDetail.sync.appliedAt)}{displayDetail.sync.pendingGeneration ? ` · pending: ${pendingLabel(displayDetail.sync.pendingGeneration)}` : ""}</Text> : null}
      {detail?.sync.pendingGeneration && me?.role === "owner" ? <Button busy={applying} title={detail.sync.pendingGeneration.reason === "cloud-changed" ? "Replace cloud files" : "Apply now"} secondary disabled={applying || !online} onPress={() => confirmApply(detail.sync.pendingGeneration!.reason === "cloud-changed")} /> : null}
      {syncs && syncError ? <Text accessibilityRole="alert" style={s.warning}>{syncError}</Text> : null}
      {syncs && sourceError && !refreshingSource ? <Text accessibilityRole="alert" style={s.warning}>{sourceError}</Text> : null}
      {me && !projects.length ? <Text style={s.warning}>Allow a project in the host configuration first.</Text> : null}
      <ChoicePicker title="Agent" values={providers} selected={selectedProvider} disabled={locked} label={value => PROVIDER_NAMES[value]} onSelect={value => setProvider(value)} />
      {me && !providers.length ? <Text style={s.warning}>No agents configured for this host.</Text> : null}
      {creation.message ? <Text accessibilityRole="alert" style={s.warning}>{creation.message}</Text> : null}
      <View style={s.section}><Button busy={busy} title={request && (!busy || retrying) ? "Retry same request" : "Start session"} onPress={() => void submit()} disabled={busy || !online || me?.role !== "owner" || !selectedProvider || !selectedProject || !title.trim()} /></View>
    </ScrollView>
  </View>;
}
const s = StyleSheet.create({
  fill: { flex: 1 },
  overlayRoot: { position: "relative" },
  body: { paddingHorizontal: 16, paddingTop: 6, paddingBottom: 32, gap: 8 }, title: { fontSize: 22, lineHeight: 27, color: theme.colors.ink, fontWeight: "600", letterSpacing: -0.4 },
  label: { fontSize: 15, fontWeight: "600", color: theme.colors.ink, marginTop: 16 },
  note: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk }, warning: { fontSize: 13, lineHeight: 20, color: theme.colors.warningInk },
  section: { marginVertical: 16, gap: 12 },
  input: { borderWidth: 1, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: 14, minHeight: 50, color: theme.colors.ink, fontSize: 15, backgroundColor: theme.colors.white },
  prompt: { minHeight: 112, textAlignVertical: "top" },
  labelRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 16 },
  labelText: { marginTop: 0, flex: 1 },
});
