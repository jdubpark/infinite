import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import * as Crypto from "expo-crypto";
import { prepareOperation } from "@infinite/remote";
import { api, connectionKey, dispatchPreparedOperation, type Connection, type Me } from "../../api/client";
import { reconcileEntityCreate } from "../../api/operations";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { TopBar } from "../../components/Glass";
import { teamCreations } from "../../store/requests";
import { theme } from "../../theme";
import { FormScrollView, MicButton } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import { teamReady, type TeamView } from "./model";
import { ChoicePicker, Disclosure, EvaluatorOverlapNotice, LineupView, providerName, t } from "./parts";

const inFlight = new Set<string>();

export function TeamCreate({ connection }: { connection: Connection }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const creation = teamCreations.use(machine);
  const pending = creation.pending;
  const { data: me, online, stale, refresh } = usePoll(() => api<Me>(connection, "/me"), 5000, [connection]);
  const projects = me?.projects ?? [];
  const lineup = me?.teams?.lineup;
  const configured = me?.backendProviders?.infinite ?? me?.providers ?? [];
  const providers = configured.includes("claude") ? ["claude", ...configured.filter(value => value !== "claude")] : configured;
  const [objective, setObjective] = useState(pending?.objective ?? "");
  const [title, setTitle] = useState(pending?.title ?? "");
  const [project, setProject] = useState(pending?.projectId);
  const [useLineup, setUseLineup] = useState<boolean | undefined>(pending?.useConfiguredLineup);
  const [provider, setProvider] = useState(pending?.provider);
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const busy = sending || Boolean(pending && inFlight.has(pending.requestId));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const projectId = projects.some(value => value.id === project) ? project! : (projects.find(teamReady) ?? projects[0])?.id;
  const selectedProject = projects.find(value => value.id === projectId);
  const lineupSelected = useLineup ?? Boolean(lineup);
  const singleProvider = providers.find(value => value === provider) ?? providers.find(value => value !== "demo") ?? providers[0];
  const selectedProvider = lineupSelected ? lineup?.coordinator.provider : singleProvider;
  const locked = busy || Boolean(pending) || me?.role !== "owner";
  const ready = Boolean(me?.teams?.enabled && teamReady(selectedProject) && selectedProvider);
  const allowed = online && me?.role === "owner" && (Boolean(pending) || (ready && Boolean(objective.trim())));
  const dictation = useDictation({ connection, value: objective, onChange: setObjective, maxLength: 24000, disabled: locked });
  async function submit() {
    if (busy || !allowed) return;
    if (!pending && (!projectId || !selectedProvider)) return;
    const isRetry = Boolean(pending);
    const request = pending ?? teamCreations.begin(machine, {
      requestId: Crypto.randomUUID(), projectId: projectId!, provider: selectedProvider!, useConfiguredLineup: lineupSelected,
      title: title.trim() || objective.trim().split("\n")[0].slice(0, 100), objective: objective.trim(),
    });
    setRetrying(isRetry);
    if (inFlight.has(request.requestId)) return;
    inFlight.add(request.requestId);
    setSending(true);
    try {
      const prepared = prepareOperation({
        operationId: request.requestId,
        action: "create",
        method: "POST",
        path: "/teams",
        target: { kind: "team", id: request.requestId },
        body: request,
      });
      if (isRetry) {
        const reconciled = await reconcileEntityCreate<TeamView>(connection, "/teams", prepared);
        if (reconciled.outcome === "settled") {
          const id = reconciled.entity?.id ?? request.requestId;
          if (teamCreations.complete(machine, request.requestId, { id }) && mounted.current) router.replace({ pathname: "/team/[id]", params: { id, machine } });
          return;
        }
        if (reconciled.outcome === "superseded") {
          teamCreations.fail(machine, request.requestId, `${reconciled.reason} Correct the request and try again.`, true);
          return;
        }
        if (reconciled.outcome === "held") {
          teamCreations.fail(machine, request.requestId, reconciled.reason, false);
          return;
        }
      }
      const disposition = await dispatchPreparedOperation<TeamView>(connection, prepared);
      if (disposition.status === "succeeded") {
        const team = disposition.data;
        if (teamCreations.complete(machine, request.requestId, { id: team.id }) && mounted.current) router.replace({ pathname: "/team/[id]", params: { id: team.id, machine } });
      } else if (disposition.status === "failed") {
        teamCreations.fail(machine, request.requestId, `${disposition.message} Correct the request and try again.`, true);
      } else {
        teamCreations.fail(machine, request.requestId, `${disposition.message} Delivery is unconfirmed. Check Teams or retry the same request.`, false);
      }
    } finally { inFlight.delete(request.requestId); if (mounted.current) setSending(false); }
  }
  return <View style={s.fill}>
    <TopBar backLabel="Teams" onBack={() => router.canGoBack() ? router.back() : router.replace({ pathname: "/(tabs)/sessions", params: { machine, view: "teams" } })} right={<Text style={t.note} numberOfLines={1}>{connection.label || "Selected machine"}</Text>} />
    <FormScrollView dictation={dictation} contentContainerStyle={s.body}
      message={stale ? me ? "Waiting for a fresh machine connection." : "Can't reach this machine." : null}
      onRefresh={stale ? refresh : undefined}>
      <Text style={s.title} accessibilityRole="header">New team</Text>
      <Text style={t.note}>A coordinator assigns the work. A reviewer checks the result.</Text>
      {me && me.role !== "owner" ? <Text style={t.warning}>An owner key is required to start a team.</Text> : null}
      {me && !me.teams?.enabled ? <Text style={t.warning}>Teams need host setup: enable teams and give a workspace its required checks.</Text> : null}
      {creation.result ? <View style={s.section}><Text style={t.note}>Team started.</Text><Button title="Open team" onPress={() => router.replace({ pathname: "/team/[id]", params: { id: creation.result!.id, machine } })} /></View> : null}
      <View style={s.labelRow}>
        <Text style={[t.label, s.labelText]}>Team objective</Text>
        <MicButton dictation={dictation} size={theme.size.target} disabled={locked} />
      </View>
      <TextInput accessibilityLabel="Team objective" value={objective} onChangeText={setObjective} editable={!locked} multiline maxLength={24000}
        placeholder="What should the team build?" placeholderTextColor={theme.colors.placeholder} style={[t.input, s.objective]} />
      <Disclosure title={title ? `Team name · ${title}` : "Team name (optional)"}>
        <TextInput accessibilityLabel="Team name" value={title} onChangeText={setTitle} editable={!locked} maxLength={100}
          placeholder="Uses the first line of your request" placeholderTextColor={theme.colors.placeholder} style={t.input} />
      </Disclosure>
      <ChoicePicker title="Workspace" values={projects.map(value => value.id)} selected={projectId} disabled={locked} onSelect={setProject}
        label={(_, index) => { const item = projects[index]; return teamReady(item) ? item.name : `${item.name} · setup required`; }} />
      {selectedProject && !teamReady(selectedProject) ? <Text style={t.warning}>This workspace needs required team checks in the host configuration.</Text> : null}
      {selectedProject?.team?.establishChecks ? <Text style={t.note}>The coordinator will define build and test commands before implementation. The host must run them successfully before review.</Text> : null}
      {selectedProject?.team?.checks.length ? <Disclosure title="Required workspace checks">
        {selectedProject.team.checks.map((check, index) => <Text key={index} style={t.mono}>{[check.command, ...check.args].join(" ")}</Text>)}
      </Disclosure> : null}
      {selectedProject?.linear?.enabled ? <Text style={t.note}>Starting the team creates a Linear issue. You control its workflow state.</Text> : null}
      {lineup ? <ChoicePicker title="Agents" values={["lineup", "single"] as const} selected={lineupSelected ? "lineup" : "single"} disabled={locked}
        label={value => value === "lineup" ? "Configured lineup" : "Single provider"} onSelect={value => setUseLineup(value === "lineup")} /> : null}
      {lineupSelected && lineup ? <EvaluatorOverlapNotice ids={me?.teams?.evaluatorOverlaps} /> : null}
      {lineupSelected ? lineup ? <Disclosure title="Agent roles and models">
        <Text style={t.note}>The coordinator chooses an implementer for each task. Provider policy can override these settings.</Text>
        <LineupView lineup={lineup} />
      </Disclosure> : <Text style={t.warning}>The host’s lineup is unavailable. Retrying keeps the original request.</Text>
        : <><ChoicePicker title="Provider" values={providers} selected={singleProvider} disabled={locked} label={providerName} onSelect={setProvider} />
          <Text style={t.note}>All roles use this provider with its host settings.</Text></>}
      {!lineupSelected && singleProvider === "demo" ? <Text style={t.warning}>Rehearsal uses a local test process. It does not call an AI model or implement a real feature.</Text> : null}
      <Text style={t.note}>Agents use isolated workspaces on {me?.machine?.label || connection.label || "this machine"}. Existing permissions apply. If a tool is refused, check the agent’s session.</Text>
      {creation.message ? <Text accessibilityRole="alert" style={t.warning}>{creation.message}</Text> : null}
      <View style={s.section}><Button busy={busy} title={pending && (!busy || retrying) ? "Retry same request" : "Start team"} disabled={busy || !allowed} onPress={() => void submit()} /></View>
    </FormScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.iconGap, gap: theme.space.compact, paddingBottom: theme.space.block },
  title: { ...theme.type.title, color: theme.colors.ink, fontWeight: "600" },
  section: { marginVertical: theme.space.inset, gap: theme.space.row },
  objective: { minHeight: theme.size.editorMax, textAlignVertical: "top" },
  labelRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, marginTop: theme.space.row },
  labelText: { marginTop: 0, flex: 1 },
});
