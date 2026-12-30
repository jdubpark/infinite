import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import * as Crypto from "expo-crypto";
import { prepareOperation } from "@infinite/remote";
import { creationCriteria, CYCLE_MEMBERS, cycleMembers, draftNeedsPromotion, draftOfInput, objectiveRefusal } from "@infinite/attention";
import { api, ApiError, connectionKey, dispatchPreparedOperation, type Connection, type Me, type ProjectGroupList } from "../../api/client";
import { reconcileEntityCreate } from "../../api/operations";
import { usePoll } from "../../api/usePoll";
import { checkoutsOf, groupContaining, preferredCheckout, visibleGroups } from "../projects/model";
import { Button } from "../../components/Button";
import { TopBar } from "../../components/Glass";
import { goalCreations } from "../../store/requests";
import { theme } from "../../theme";
import { FormScrollView, MicButton } from "../../dictation/DictationControls";
import { useDictation, type Dictation } from "../../dictation/useDictation";
import type { FuseView } from "../halt/FuseBanner";
import { every, lines, teamReady, type ProductGoal } from "./model";
import { ChoicePicker, Disclosure, EvaluatorOverlapNotice, LineupView, t } from "./parts";
import { CheckRow, CreateCriteria } from "./GoalCriterionFields";
import type { GoalCreationWithCriteria } from "./goal-criteria-requests";
import { criterionNumberError, draftForCheckout, polledCheckout, type CheckoutDraft } from "./goal-criteria-view";
import { CADENCE, inRange, LIMITS, limitNumber, raiseCeiling, READERS_NOTE, runFields, spendLimitLines, type LimitKey } from "./goal-limits";

const inFlight = new Set<string>();

function SpendingLimit({ limits, unavailable }: { limits: string[] | undefined; unavailable: boolean }) {
  if (!limits) return <Text style={unavailable ? t.warning : t.note}>{unavailable ? "The host did not report its current spending limits. A new goal that keeps going can start once it does." : "Reading the spending limits…"}</Text>;
  if (!limits.length) return <Text style={t.warning}>No daily or weekly spending limit is set for this workspace or the host.</Text>;
  return <Text style={t.note}>{`Spending limits\n${limits.join("\n")}`}</Text>;
}

export function GoalCreate({ connection }: { connection: Connection }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const creation = goalCreations.use(machine);
  const pending = creation.pending as GoalCreationWithCriteria | undefined;
  const { data: me, online, stale, refresh } = usePoll(() => api<Me>(connection, "/me"), 5000, [connection]);
  const projects = me?.projects ?? [];
  const { data: groupList } = usePoll(() => api<ProjectGroupList>(connection, "/project-groups"), 5000, [connection]);
  const groups = groupList ? visibleGroups(groupList.groups) : null;
  const [title, setTitle] = useState(pending?.title ?? "");
  const [objective, setObjective] = useState(pending?.objective ?? "");
  const [successCriteria, setSuccessCriteria] = useState(pending?.successCriteria ?? "");
  const [allowedPaths, setAllowedPaths] = useState(pending?.allowedPaths.join("\n") ?? ".");
  const [nonGoals, setNonGoals] = useState(pending?.nonGoals.join("\n") ?? "");
  const [evidence, setEvidence] = useState(pending?.evidence.join("\n") ?? "");
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() => Object.fromEntries(LIMITS.map(limit => [limit.key, String(pending?.[limit.key] ?? (limit.key === "maxTotalMinutes" ? pending?.maxMinutes : undefined) ?? limit.initial)])) as Record<LimitKey, string>);
  const [keepGoing, setKeepGoing] = useState(Boolean(pending?.standing));
  const readsSpending = keepGoing && me?.role === "owner";
  const spending = usePoll(() => readsSpending ? api<FuseView>(connection, "/fuse") : Promise.resolve(null), 10000, [connection, readsSpending]);
  const [cadence, setCadence] = useState(String(pending?.standing?.cadenceMinutes ?? CADENCE.initial));
  const [checkout, setCheckout] = useState<CheckoutDraft>(() => ({
    projectId: pending?.projectId, fixed: Boolean(pending), linearIssueId: pending?.linearIssueId ?? "",
    criteria: pending?.criteria?.map(draftOfInput) ?? [], promote: pending?.promote === true,
  }));
  const [sending, setSending] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const busy = sending || Boolean(pending && inFlight.has(pending.requestId));
  const firstGroup = groups?.find(group => preferredCheckout(group)?.teamReady) ?? groups?.[0];
  const defaultId = groups ? (firstGroup ? preferredCheckout(firstGroup)?.projectId : undefined) : (projects.find(teamReady) ?? projects[0])?.id;
  const visible = groups && new Set(groups.flatMap(group => group.repos.flatMap(repo => repo.checkouts.map(item => item.projectId))));
  const available = new Set(projects.filter(item => !visible || visible.has(item.id)).map(item => item.id));
  const current = polledCheckout(checkout, defaultId, available, pending);
  if (current !== checkout) {
    setCheckout(current);
    setError("");
  }
  const { projectId, criteria, promote, linearIssueId } = current;
  const needsSelection = current.fixed && !projectId;
  function setProject(id: string) {
    setCheckout(previous => ({ ...draftForCheckout(previous, id), fixed: true }));
    setError("");
  }
  function updateCheckout(change: Partial<Pick<CheckoutDraft, "criteria" | "promote" | "linearIssueId">>) {
    setCheckout(previous => previous.projectId === projectId ? { ...previous, ...change, fixed: true } : previous);
  }
  function markEdited() {
    if (!current.fixed) updateCheckout({});
  }
  const selectedProject = projects.find(value => value.id === projectId);
  const spendLimits = spending.online && spending.data ? spendLimitLines(spending.data, projectId) : undefined;
  const workspaceGroup = groups ? groupContaining(groups, projectId ?? "") : undefined;
  const checkouts = workspaceGroup ? checkoutsOf(workspaceGroup) : [];
  const locked = busy || Boolean(pending) || me?.role !== "owner";
  const ready = Boolean(me?.goals?.enabled && me.teams?.lineup && teamReady(selectedProject));
  const complete = Boolean(objective.trim() && successCriteria.trim() && allowedPaths.trim());
  const allowed = online && me?.role === "owner" && (Boolean(pending) || (Boolean(projectId) && ready && complete && (!keepGoing || spendLimits)));
  const dictation = useDictation({ connection, value: objective, onChange: value => { markEdited(); setObjective(value); }, maxLength: 12000, disabled: locked });
  async function submit() {
    if (busy || !allowed) return;
    setError("");
    const isRetry = Boolean(pending);
    let request = pending;
    setRetrying(isRetry);
    if (!request) {
      if (!projectId) return;
      const run = runFields(limits, keepGoing ? cadence : undefined);
      if (run.error !== undefined) return setError(run.error);
      const nonGoalEntries = lines(nonGoals), pathEntries = lines(allowedPaths), evidenceEntries = lines(evidence);
      if (nonGoalEntries.length > 20 || evidenceEntries.length > 20 || pathEntries.length > 32 || nonGoalEntries.some(value => value.length > 1000) || pathEntries.some(value => value.length > 300) || evidenceEntries.some(value => value.length > 2000))
        return setError("Use up to 20 non-goals (1,000 characters each), 20 evidence entries (2,000 each), and 32 paths (300 each).");
      for (const [index, draft] of criteria.entries()) {
        const numberError = criterionNumberError(draft);
        if (numberError) return setError(`Criterion ${index + 1}: ${numberError}`);
      }
      const objectiveCriteria = creationCriteria(criteria, selectedProject?.team?.checks ?? [], promote);
      if (objectiveCriteria.error !== undefined) return setError(objectiveCriteria.error);
      const next: GoalCreationWithCriteria = {
        requestId: Crypto.randomUUID(), projectId, title: title.trim() || objective.trim().split("\n")[0].slice(0, 100),
        ...(selectedProject?.linear?.enabled && linearIssueId.trim() ? { linearIssueId: linearIssueId.trim() } : {}),
        objective: objective.trim(), successCriteria: successCriteria.trim(), nonGoals: nonGoalEntries, allowedPaths: pathEntries, evidence: evidenceEntries, ...run.value,
        ...objectiveCriteria.value,
      };
      request = goalCreations.begin(machine, next);
    }
    if (inFlight.has(request.requestId)) return;
    inFlight.add(request.requestId);
    setSending(true);
    try {
      const prepared = prepareOperation({
        operationId: request.requestId,
        action: "create",
        method: "POST",
        path: "/goals",
        target: { kind: "goal", id: request.requestId },
        body: request,
      });
      if (isRetry) {
        const reconciled = await reconcileEntityCreate<ProductGoal>(connection, "/goals", prepared);
        if (reconciled.outcome === "settled") {
          const id = reconciled.entity?.id ?? request.requestId;
          if (goalCreations.complete(machine, request.requestId, { id }) && mounted.current) router.replace({ pathname: "/goal/[id]", params: { id, machine } });
          return;
        }
        if (reconciled.outcome === "superseded") {
          goalCreations.fail(machine, request.requestId, `${reconciled.reason} Correct the goal and try again.`, true);
          return;
        }
        if (reconciled.outcome === "held") {
          goalCreations.fail(machine, request.requestId, reconciled.reason, false);
          return;
        }
      }
      const disposition = await dispatchPreparedOperation<ProductGoal>(connection, prepared);
      if (disposition.status === "succeeded") {
        const goal = disposition.data;
        if (goalCreations.complete(machine, request.requestId, { id: goal.id }) && mounted.current) router.replace({ pathname: "/goal/[id]", params: { id: goal.id, machine } });
      } else if (disposition.status === "failed") {
        const err = new ApiError(disposition.message, disposition.httpStatus, disposition.code);
        goalCreations.fail(machine, request.requestId, `${objectiveRefusal(err)} Correct the goal and try again.`, true);
      } else {
        const err = new ApiError(disposition.message, 0, disposition.code);
        goalCreations.fail(machine, request.requestId, `${objectiveRefusal(err)} Delivery is unconfirmed. Check Goals or retry the same request.`, false);
      }
    } finally { inFlight.delete(request.requestId); if (mounted.current) setSending(false); }
  }
  const field = (label: string, value: string, change: (text: string) => void, options: { placeholder?: string; multiline?: boolean; maxLength?: number; note?: string; literal?: boolean; dictation?: Dictation } = {}) => <>
    {options.dictation ? <View style={s.labelRow}>
      <Text style={[t.label, s.labelText]}>{label}</Text>
      <MicButton dictation={options.dictation} size={theme.size.target} disabled={locked} />
    </View> : <Text style={t.label}>{label}</Text>}
    <TextInput accessibilityLabel={label} value={value} onChangeText={text => { markEdited(); change(text); }} editable={!locked} multiline={options.multiline} maxLength={options.maxLength}
      autoCapitalize={options.literal ? "none" : undefined} autoCorrect={!options.literal}
      placeholder={options.placeholder} placeholderTextColor={theme.colors.placeholder} style={[t.input, options.multiline && t.multiline]} />
    {options.note ? <Text style={t.note}>{options.note}</Text> : null}
  </>;
  const limitRow = (limit: { label: string; min: number; max: number }, value: string, change: (text: string) => void) => <View key={limit.label} style={s.limit}>
    <Text style={[t.body, s.fill]}>{limit.label} <Text style={t.note}>{limit.min}–{limit.max}</Text></Text>
    <TextInput accessibilityLabel={limit.label} value={value} onChangeText={text => { markEdited(); change(text); }}
      editable={!locked} keyboardType="number-pad" style={[t.input, s.number]} />
  </View>;
  const cadenceMinutes = limitNumber(cadence);
  const memberLimit = limitNumber(limits.maxMembers);
  return <View style={s.fill}>
    <TopBar backLabel="Goals" onBack={() => router.canGoBack() ? router.back() : router.replace({ pathname: "/(tabs)/sessions", params: { machine, view: "goals" } })} right={<Text style={t.note} numberOfLines={1}>{connection.label || "Selected machine"}</Text>} />
    <FormScrollView dictation={dictation} contentContainerStyle={s.body}
      message={stale ? me ? "Waiting for a fresh machine connection." : "Can't reach this machine." : null}
      onRefresh={stale ? refresh : undefined}>
      <Text style={s.title} accessibilityRole="header">New goal</Text>
      <Text style={t.note}>Agents work in reviewed cycles within your limits.</Text>
      {me && me.role !== "owner" ? <Text style={t.warning}>An owner key is required to start a goal.</Text> : null}
      {me && (!me.goals?.enabled || !me.teams?.lineup) ? <Text style={t.warning}>Goals need a configured team lineup with strong coordinator and reviewer profiles.</Text> : null}
      {creation.result ? <View style={s.section}><Text style={t.note}>Goal started.</Text><Button title="Open goal" onPress={() => router.replace({ pathname: "/goal/[id]", params: { id: creation.result!.id, machine } })} /></View> : null}
      {field("Desired outcome", objective, setObjective, { multiline: true, maxLength: 12000, dictation, placeholder: "Describe what should improve for the people using this product…" })}
      {field("Success criteria", successCriteria, setSuccessCriteria, { multiline: true, maxLength: 4000, placeholder: "What evidence would show the goal was achieved?" })}

      {needsSelection ? <Text accessibilityRole="alert" style={t.warning}>Select a workspace to continue. The form cleared the checkout criteria and Linear issue.</Text> : null}
      {groups ? <>
        <ChoicePicker title="Workspace" values={groups.map(group => group.id)} selected={workspaceGroup?.id} disabled={locked}
          onSelect={value => { const next = preferredCheckout(groups.find(group => group.id === value)!)?.projectId; if (next) setProject(next); }}
          label={(_, index) => { const group = groups[index]; return checkoutsOf(group).some(checkout => checkout.teamReady) ? group.name : `${group.name} · setup required`; }} />
        {checkouts.length > 1 ? <>
          <ChoicePicker title="Checkout" values={checkouts.map(checkout => checkout.projectId)} selected={projectId} disabled={locked} onSelect={setProject}
            label={(_, index) => checkouts[index].name} />
        </> : null}
      </> : <ChoicePicker title="Workspace" values={projects.map(value => value.id)} selected={projectId} disabled={locked} onSelect={setProject}
        label={(_, index) => { const item = projects[index]; return teamReady(item) ? item.name : `${item.name} · setup required`; }} />}
      {selectedProject && !teamReady(selectedProject) ? <Text style={t.warning}>Select a workspace with required team checks.</Text> : null}
      {selectedProject?.team?.establishChecks ? <Text style={t.note}>The first team will establish build and test commands; later cycles keep the same commands.</Text> : null}
      {field("Allowed files and folders", allowedPaths, setAllowedPaths, { multiline: true, literal: true, note: "One repository-relative path per line. A single dot (.) allows changes across the entire project." })}
      {selectedProject?.linear?.enabled ? <Text style={t.note}>
        {linearIssueId.trim() ? `Use Linear issue ${linearIssueId.trim()}.` : "The host will create a Linear issue unless you choose an existing one below."} Each cycle gets a child issue.
      </Text> : null}
      <View style={s.section}>
        <CheckRow label="Keep going" checked={keepGoing} disabled={locked} onChange={value => { markEdited(); setKeepGoing(value); }} />
        {keepGoing ? <>
          <Text style={t.note}>A new cycle starts {inRange(cadenceMinutes, CADENCE) ? every(cadenceMinutes) : "on this schedule"} until you pause or cancel the goal. The workspace must be autonomous.</Text>
          {limitRow(CADENCE, cadence, setCadence)}
          {readsSpending ? <SpendingLimit limits={spendLimits} unavailable={spending.stale} /> : null}
        </> : <Text style={t.note}>The goal stops at its cycle limit. Turn this on to repeat cycles on a schedule.</Text>}
      </View>
      <Disclosure title={[selectedProject?.linear?.enabled ? "Name, Linear issue and context" : "Name and context", title].filter(Boolean).join(" · ")}>
        {field("Goal name (optional)", title, setTitle, { maxLength: 100, placeholder: "Uses the first line of the outcome" })}
        {selectedProject?.linear?.enabled ? field("Existing Linear issue (optional)", linearIssueId, value => updateCheckout({ linearIssueId: value }), { maxLength: 100, literal: true, placeholder: "Issue identifier or UUID" }) : null}
        {field("Non-goals (optional)", nonGoals, setNonGoals, { multiline: true, placeholder: "What should the team leave out? One per line." })}
        {field("Evidence and context (optional)", evidence, setEvidence, { multiline: true, placeholder: "One link, repository reference, or observation per line." })}
      </Disclosure>
      <Disclosure title={`Objective criteria (${criteria.length})${draftNeedsPromotion(criteria) ? promote ? " · Upgrade selected" : " · Upgrade required" : ""}`}>
        <CreateCriteria drafts={criteria} checks={selectedProject?.team?.checks ?? []} promote={promote} pending={pending} disabled={locked || !projectId}
          change={value => updateCheckout({ criteria: value })} changePromote={value => updateCheckout({ promote: value })} />
      </Disclosure>
      <Disclosure title={`Work limits · ${keepGoing ? "each cycle" : `${limits.maxRuns} cycles`} · ${limits.maxMinutes} min · ${keepGoing && memberLimit ? cycleMembers(memberLimit) : limits.maxMembers} agents`}>
        {LIMITS.filter(limit => !keepGoing || limit.key !== "maxRuns").map(limit => limitRow(limit, limits[limit.key], value => setLimits(previous => raiseCeiling(previous, limit.key, value))))}
        <Text style={t.note}>{keepGoing ? `Limits apply to each cycle, and a cycle never gets more than ${CYCLE_MEMBERS} agents. The goal has no cycle limit and no deadline.` : "Limits cover the whole goal. The deadline starts when the host accepts it; pausing does not extend it."} An extension applies only while an agent is active, and the total ceiling caps every extension. Use 0 to disable extensions.</Text>
        <Text style={t.note}>{READERS_NOTE}</Text>
      </Disclosure>
      {me?.teams?.lineup ? <EvaluatorOverlapNotice ids={me.teams.evaluatorOverlaps} /> : null}
      {me?.teams?.lineup ? <Disclosure title="Configured agents and data use">
        <Text style={t.note}>The host records these requested settings when the goal starts. Provider policy may override them.</Text>
        <LineupView lineup={me.teams.lineup} />
      </Disclosure> : null}
      <Text style={t.note}>Review the team’s results. Delivery follows each repository’s policy. Provider permissions remain in force.</Text>
      {error || creation.message ? <Text accessibilityRole="alert" style={t.warning}>{error || creation.message}</Text> : null}
      <View style={s.section}><Button busy={busy} title={pending && (!busy || retrying) ? "Retry same request" : "Start goal"} disabled={busy || !allowed} onPress={() => void submit()} /></View>
    </FormScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.iconGap, gap: theme.space.compact, paddingBottom: theme.space.block },
  title: { ...theme.type.title, color: theme.colors.ink, fontWeight: "600" },
  section: { marginVertical: theme.space.inset, gap: theme.space.row },
  limit: { flexDirection: "row", alignItems: "center", gap: theme.space.row },
  number: { minWidth: theme.size.numericField, maxWidth: "40%", textAlign: "right" },
  labelRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, marginTop: theme.space.row },
  labelText: { marginTop: 0, flex: 1 },
});
