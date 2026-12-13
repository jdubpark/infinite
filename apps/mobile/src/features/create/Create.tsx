import { useEffect, useRef, useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import * as Crypto from "expo-crypto";
import { PROVIDER_NAMES } from "@infinite/attention";
import {
  ago, api, ApiError, connectionKey, createSession, pendingLabel, providerAccounts, sourceLabel,
  type Connection, type CreateSessionInput, type EffortLevel, type ExecutionLocation, type Me,
  type ProjectDetail, type ProjectGroupList, type QuotaSnapshot,
} from "../../api/client";
import { creations } from "../../store/requests";
import { usePoll } from "../../api/usePoll";
import { checkoutsOf, groupContaining, preferredCheckout, visibleGroups } from "../projects/model";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { TopBar } from "../../components/Glass";
import { FloatingNotice } from "../../components/FloatingNotice";
import { theme } from "../../theme";
import { DictationNotice, MicButton } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";

function isEndpointUnsupported(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  const message = typeof record.message === "string" ? record.message : "";
  if (message.startsWith("Unexpected request:")) return true;
  if (record.status === 404) return true;
  if (record.status !== 403) return false;
  return record.code === "remote-endpoint-denied"
    || /not available remotely|remote-endpoint-denied|unavailable through remote/i.test(message);
}

export function Create({ connection }: { connection: Connection }) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
  const machine = connectionKey(connection);
  const creation = creations.use(machine);
  const request = creation.pending;
  const [backend, setBackend] = useState<"infinite" | "cmux">(request?.backend ?? "infinite");
  const [executionLocation, setExecutionLocation] = useState<ExecutionLocation>("cloud");
  const [effort, setEffort] = useState<EffortLevel | "">("");
  const [provider, setProvider] = useState<string | undefined>(request?.provider);
  const [accountId, setAccountId] = useState<string | undefined>(request?.accountId);
  const [providerInstanceId, setProviderInstanceId] = useState<string | undefined>(
    request?.backend === "cmux" ? undefined : request?.providerInstanceId,
  );
  const [project, setProject] = useState(request?.projectId ?? "");
  const [title, setTitle] = useState(request?.title ?? "");
  const [prompt, setPrompt] = useState(request?.prompt ?? "");
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const sending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { data: me, online, stale, refresh } = usePoll(() => api<Me>(connection, "/me"), 4000, [connection]);
  const { data: accountsData } = usePoll(
    () => providerAccounts(connection).catch(error => (isEndpointUnsupported(error) ? null : Promise.reject(error))),
    10000,
    [connection],
  );
  const providers = me?.backendProviders?.[backend] ?? (backend === "infinite" ? me?.providers ?? [] : []);
  const selectedProvider = providers.find(value => value === provider) ?? providers[0];
  const projects = me?.projects ?? [];
  const { data: groupList } = usePoll(() => api<ProjectGroupList>(connection, "/project-groups"), 4000, [connection]);
  const groups = groupList ? visibleGroups(groupList.groups) : null;
  const selectedGroup = groups && project ? groupContaining(request ? groupList!.groups : groups, project) : undefined;
  const selectedProject = project && (selectedGroup || projects.some(item => item.id === project)) ? project : groups ? (groups[0] ? preferredCheckout(groups[0])?.projectId : undefined) : projects[0]?.id;
  const workspaceGroup = groups ? groupContaining(groups, selectedProject ?? "") : undefined;
  const checkouts = workspaceGroup ? checkoutsOf(workspaceGroup) : [];
  const selectedProjectInfo = projects.find(item => item.id === selectedProject);
  const authorizedAccounts = selectedProjectInfo?.authorizedAccounts;
  const accountById = new Map((accountsData?.accounts ?? []).map(item => [item.id, item]));
  const isCmux = backend === "cmux";
  const eligibleAccounts = (accountsData?.accounts ?? []).filter(
    item => item.enabled && item.provider === selectedProvider && (!authorizedAccounts || authorizedAccounts.includes(item.id)),
  );
  const eligibleInstances = isCmux
    ? []
    : (accountsData?.instances ?? []).filter(
        item => item.enabled
          && item.provider === selectedProvider
          && (!authorizedAccounts || authorizedAccounts.includes(item.accountId))
          && (accountById.get(item.accountId)?.enabled ?? true),
      );
  const selectedInstance = isCmux
    ? undefined
    : eligibleInstances.find(item => item.id === providerInstanceId)
      ?? eligibleInstances.find(item => item.default)
      ?? eligibleInstances[0];
  const explicitAccount = eligibleAccounts.find(item => item.id === (selectedInstance?.accountId ?? accountId));
  const selectedAccount = isCmux
    ? explicitAccount ?? (authorizedAccounts ? eligibleAccounts[0] : undefined)
    : explicitAccount ?? eligibleAccounts[0];
  const selectedQuotaPool: QuotaSnapshot | undefined = accountsData?.quotaPools.find(
    pool => pool.quotaPoolId === (selectedInstance?.quotaPoolId ?? selectedAccount?.quotaPoolId),
  );
  const hasProviderSubscriptions = Boolean(accountsData?.accounts.some(item => item.enabled && item.provider === selectedProvider));
  const unauthorizedSubscriptions = Boolean(
    authorizedAccounts && hasProviderSubscriptions && eligibleAccounts.length === 0 && eligibleInstances.length === 0,
  );
  const quotaSummaryText = selectedQuotaPool
    ? `${selectedQuotaPool.label} · ${selectedQuotaPool.status}${selectedQuotaPool.windows.length
      ? ` · ${selectedQuotaPool.windows.map(w => `${w.label} ${Math.round(w.remainingPercent)}% left`).join(" · ")}`
      : ""} · ${selectedQuotaPool.source}`
    : "";
  const quotaLow = Boolean(
    selectedQuotaPool && (
      selectedQuotaPool.status === "limited"
      || selectedQuotaPool.windows.some(window => window.remainingPercent <= 20)
    ),
  );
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
    if (!selectedProject || refreshingSource) return;
    setRefreshingSource(true);
    setSourceError("");
    try { await api(connection, `/projects/${selectedProject}/source/refresh`, { body: {} }); }
    catch (error) { if (mounted.current) setSourceError((error as Error).message); }
    finally { if (mounted.current) { setRefreshingSource(false); refreshDetail(); } }
  }
  const locked = busy || Boolean(request);
  const dictation = useDictation({ connection, value: prompt, onChange: setPrompt, maxLength: 24000, disabled: locked });
  async function submit() {
    if (sending.current || !online || me?.role !== "owner" || !selectedProvider || !selectedProject || !title.trim()) return;
    sending.current = true;
    setRetrying(Boolean(request));
    setBusy(true);
    const nextAccountId = isCmux
      ? (selectedAccount?.id ?? accountId)
      : (selectedAccount?.id ?? selectedInstance?.accountId ?? accountId);
    const nextInstanceId = isCmux ? undefined : (selectedInstance?.id ?? providerInstanceId);
    const spriteSupported = Boolean(me?.soloSprites?.enabled || me?.execution?.sprite);
    const nextLocation: ExecutionLocation = !isCmux && spriteSupported && executionLocation === "sprite" ? "sprite" : "cloud";
    const body = creations.begin(machine, {
      requestId: Crypto.randomUUID(),
      backend,
      provider: selectedProvider,
      projectId: selectedProject,
      title: title.trim(),
      prompt,
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
      ...(nextInstanceId ? { providerInstanceId: nextInstanceId } : {}),
    });
    const sessionInput: CreateSessionInput = {
      requestId: body.requestId,
      backend: body.backend,
      provider: body.provider,
      projectId: body.projectId,
      title: body.title,
      prompt: body.prompt,
      ...(body.accountId ? { accountId: body.accountId } : {}),
      ...(body.backend !== "cmux" && body.providerInstanceId ? { providerInstanceId: body.providerInstanceId } : {}),
      ...(!isCmux && effort ? { effort } : {}),
      ...(nextLocation === "sprite" ? { executionLocation: "sprite" } : {}),
    };
    try {
      const session = await createSession(connection, sessionInput);
      const settled = creations.complete(machine, body.requestId, { id: session.id });
      if (settled && mounted.current) router.replace({ pathname: "/session/[id]", params: { id: session.id, machine } });
    } catch (error) {
      const rejected = error instanceof ApiError && error.status === 400 && error.code === "invalid-create";
      creations.fail(machine, body.requestId, `${(error as Error).message}${rejected ? " Correct the session details and try again." : " The result may be uncertain. Check Sessions or retry the same request."}`, rejected);
    } finally { sending.current = false; if (mounted.current) setBusy(false); }
  }
  return <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
    <TopBar backLabel="Sessions" onBack={() => router.replace({ pathname: "/", params: { machine } })} right={<Text style={s.note} numberOfLines={1}>{connection.label || "Selected machine"}</Text>} />
    <FloatingNotice position="top" offset={58} message={stale ? me ? "Waiting for a fresh machine connection." : "Can't reach this machine." : null} actions={stale ? <Button compact title="Refresh" secondary onPress={refresh} /> : null} />
    <DictationNotice dictation={dictation} position="top" offset={110} />
    <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
      <Text style={s.title}>New session</Text>
      <Text style={s.note}>Runs on {me?.machine?.label || connection.label || "this machine"}. The machine must stay online.</Text>
      {me && me.role !== "owner" ? <Text style={s.warning}>An owner key is required to create sessions on this machine.</Text> : null}
      {creation.result ? <View style={s.section}><Text style={s.note}>Session created.</Text><Button title="Open created session" onPress={() => router.replace({ pathname: "/session/[id]", params: { id: creation.result!.id, machine } })} /></View> : null}
      <Text style={s.label}>Session host</Text>
      <View style={s.choices}>{(me?.backends ?? ["infinite"]).map(value => <Button key={value} title={value === "cmux" ? "cmux" : "Infinite"} secondary={backend !== value} disabled={locked} onPress={() => { setBackend(value); setProvider(undefined); setAccountId(undefined); setProviderInstanceId(undefined); if (value === "cmux") { setExecutionLocation("cloud"); setEffort(""); } }} />)}</View>
      {!isCmux && (me?.soloSprites?.enabled || me?.execution?.sprite) ? <>
        <Text style={s.label}>Execution environment</Text>
        <View style={s.choices}>
          <Button title="Host machine" secondary={executionLocation !== "cloud"} disabled={locked} onPress={() => setExecutionLocation("cloud")} />
          <Button title="Run in Sprite sandbox" secondary={executionLocation !== "sprite"} disabled={locked} onPress={() => setExecutionLocation("sprite")} />
        </View>
        {executionLocation === "sprite" ? <Text style={s.note}>Isolated Sprite sandbox · sleeps at $0/hr idle · :8080 preview when exposed.{me?.soloSprites?.budget && !me.soloSprites.budget.admissionAllowed ? ` Admission held: ${me.soloSprites.budget.holdReason ?? "budget cap reached"}.` : ""}</Text> : null}
      </> : null}
      <Text style={s.label}>Project</Text>
      {groups ? <>
        <View style={s.choices}>{groups.map(group => <Button key={group.id} title={group.name} secondary={workspaceGroup?.id !== group.id} disabled={locked} onPress={() => { const next = preferredCheckout(group)?.projectId; if (next) { setProject(next); setAccountId(undefined); setProviderInstanceId(undefined); setSyncError(""); setSourceError(""); } }} />)}</View>
        {checkouts.length > 1 ? <>
          <Text style={s.label}>Checkout</Text>
          <View style={s.choices}>{checkouts.map(checkout => <Button key={checkout.projectId} title={checkout.name} secondary={selectedProject !== checkout.projectId} disabled={locked} onPress={() => { setProject(checkout.projectId); setAccountId(undefined); setProviderInstanceId(undefined); setSyncError(""); setSourceError(""); }} />)}</View>
        </> : null}
      </> : <View style={s.choices}>{projects.map(item => <Button key={item.id} title={item.name} secondary={selectedProject !== item.id} disabled={locked} onPress={() => { setProject(item.id); setAccountId(undefined); setProviderInstanceId(undefined); setSyncError(""); setSourceError(""); }} />)}</View>}
      {displayDetail?.source?.mode === "github" ? <>
        <Text style={s.note} numberOfLines={2}>{sourceLabel(displayDetail.source)}</Text>
        {me?.role === "owner" ? <Button busy={refreshingSource} title={refreshingSource ? "Refreshing…" : "Refresh from GitHub"} secondary disabled={refreshingSource || !online} onPress={() => void refreshSource()} /> : null}
      </> : displayDetail ? <Text style={s.note} numberOfLines={2}>Synced from laptop {ago(displayDetail.sync.lastSyncedAt)} · applied {ago(displayDetail.sync.appliedAt)}{displayDetail.sync.pendingGeneration ? ` · pending: ${pendingLabel(displayDetail.sync.pendingGeneration)}` : ""}</Text> : null}
      {detail?.sync.pendingGeneration && me?.role === "owner" ? <Button busy={applying} title={detail.sync.pendingGeneration.reason === "cloud-changed" ? "Replace cloud files" : "Apply now"} secondary disabled={applying || !online} onPress={() => confirmApply(detail.sync.pendingGeneration!.reason === "cloud-changed")} /> : null}
      {syncs && syncError ? <Text accessibilityRole="alert" style={s.warning}>{syncError}</Text> : null}
      {syncs && sourceError ? <Text accessibilityRole="alert" style={s.warning}>{sourceError}</Text> : null}
      {me && !projects.length ? <Text style={s.warning}>Add an allowed project to this machine’s Infinite configuration first.</Text> : null}
      <Text style={s.label}>Agent</Text>
      <View style={s.choices}>{providers.map(value => <Button key={value} title={PROVIDER_NAMES[value]} secondary={selectedProvider !== value} disabled={locked} onPress={() => { setProvider(value); setAccountId(undefined); setProviderInstanceId(undefined); }} />)}</View>
      {me && !providers.length ? <Text style={s.warning}>No agents are configured for this session host.</Text> : null}
      {eligibleInstances.length > 1 || eligibleAccounts.length > 1 ? <>
        <Text style={s.label}>Subscription account</Text>
        <View style={s.choices}>
          {eligibleInstances.length > 1
            ? eligibleInstances.map(inst => {
                const account = accountById.get(inst.accountId);
                const buttonTitle = eligibleAccounts.length > 1 && account && account.label !== inst.label
                  ? `${inst.label} (${account.label})`
                  : inst.label;
                return <Button key={inst.id} title={buttonTitle} secondary={selectedInstance?.id !== inst.id} disabled={locked}
                  onPress={() => { setProviderInstanceId(inst.id); setAccountId(inst.accountId); }} />;
              })
            : eligibleAccounts.map(acc => <Button key={acc.id} title={acc.label} secondary={selectedAccount?.id !== acc.id} disabled={locked}
                onPress={() => { setAccountId(acc.id); setProviderInstanceId(undefined); }} />)}
        </View>
      </> : null}
      {quotaSummaryText ? <Text style={quotaLow ? s.warning : s.note}>{quotaSummaryText}</Text> : null}
      {unauthorizedSubscriptions ? <Text style={s.warning}>No authorized subscription accounts are allowed for this project.</Text> : null}
      {!isCmux ? <>
        <Text style={s.label}>Effort (optional)</Text>
        <View style={s.choices}>
          <Button compact title="Default" secondary={effort !== ""} disabled={locked} onPress={() => setEffort("")} />
          {(["low", "medium", "high", "xhigh"] as const).map(level => (
            <Button key={level} compact title={level} secondary={effort !== level} disabled={locked} onPress={() => setEffort(level)} />
          ))}
        </View>
      </> : null}
      <Text style={s.label}>Session name</Text>
      <TextInput accessibilityLabel="Session name" value={title} onChangeText={setTitle} editable={!locked} style={s.input} placeholder="What are you working on?" placeholderTextColor={theme.colors.placeholder} maxLength={100} />
      <View style={s.labelRow}><Text style={[s.label, s.labelText]}>First request (optional)</Text><MicButton dictation={dictation} size={36} disabled={locked} /></View>
      <TextInput accessibilityLabel="First request" value={prompt} onChangeText={setPrompt} editable={!locked} multiline style={[s.input, s.prompt]} placeholder="Give the agent an outcome and useful context…" placeholderTextColor={theme.colors.placeholder} maxLength={24000} />
      <Text style={s.note}>You can use your keyboard’s microphone to dictate. Review the text before starting.</Text>
      {creation.message ? <Text accessibilityRole="alert" style={s.warning}>{creation.message}</Text> : null}
      <View style={s.section}><Button busy={busy} title={request && (!busy || retrying) ? "Retry same request" : "Start session"} onPress={() => void submit()} disabled={busy || !online || me?.role !== "owner" || !selectedProvider || !selectedProject || !title.trim()} /></View>
    </ScrollView>
  </View>;
}
const s = StyleSheet.create({
  fill: { flex: 1 },
  overlayRoot: { position: "relative" },
  body: { padding: 24, gap: 10 }, title: { fontSize: 28, lineHeight: 34, color: theme.colors.ink, fontWeight: "700", letterSpacing: -0.6 },
  label: { fontSize: 14, fontWeight: "600", color: theme.colors.ink, marginTop: 16 },
  note: { fontSize: 12, lineHeight: 19, color: theme.colors.mutedInk }, warning: { fontSize: 13, lineHeight: 20, color: theme.colors.warningInk },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 }, section: { marginVertical: 16, gap: 12 },
  input: { borderWidth: 1, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: 14, minHeight: 50, color: theme.colors.ink, fontSize: 15 },
  prompt: { minHeight: 140, textAlignVertical: "top" },
  labelRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 16 },
  labelText: { marginTop: 0 },
});
