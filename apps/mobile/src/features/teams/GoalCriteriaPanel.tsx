import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import * as Crypto from "expo-crypto";
import {
  checkText, commandKey, commandText, correctionOps, criterionInput, draftOf, editOp, emptyDraft, thresholdText,
  type CorrectionOp, type CriteriaCommand, type CriterionDraft, type GoalRecordView, type RecordCriterion,
} from "@infinite/attention";
import { connectionKey, type Connection, type GoalVerdictView } from "../../api/client";
import { Button } from "../../components/Button";
import { Card } from "../../components/Glass";
import { theme } from "../../theme";
import { Clamp, Disclosure, Section, t } from "./parts";
import { CriterionFields, PromoteToggle } from "./GoalCriterionFields";
import { checkDigests, loadGoalRecord, loadGoalVerdicts, sendGoalCorrection } from "./goal-criteria-api";
import { criteriaCorrections, useCriteriaCorrection, type CorrectionRequest } from "./goal-criteria-requests";
import {
  CRITERIA_UNAVAILABLE_NOTE, RECORD_ABSENT_NOTE, VERDICTS_UNAVAILABLE_NOTE, addState, canEditCriterion, criteriaSummary, criterionStatement, editorNeedsPromotion,
  latestVerdictText, loadProblem, sendProblem, verdictRowText, type EditorMode, type LoadProblem,
} from "./goal-criteria-view";

function CriterionRow({ criterion, labels, actions }: { criterion: RecordCriterion; labels: ReadonlyMap<string, string>; actions?: ReactNode }) {
  const verdict = latestVerdictText(criterion);
  const pins = criterion.pinned ?? [];
  return <View style={s.row}>
    <View style={s.rowHead}>
      <Text style={t.mono}>{criterion.id}</Text>
      {criterion.origin === "derived" ? <Text style={t.note}>derived</Text> : null}
    </View>
    <Clamp text={criterionStatement(criterion)} lines={4} />
    <Text style={t.note}>{checkText(criterion.check, labels)} · {thresholdText(criterion.threshold)}</Text>
    {pins.length ? <Text style={t.note}>Pinned: <Text style={t.mono}>{pins.map(pin => pin.path).join(", ")}</Text></Text> : null}
    <Text style={verdict ? t.strong : t.note}>{verdict ?? "No verdict recorded yet."}</Text>
    {actions}
  </View>;
}

function useRecordLabels(checks: readonly CriteriaCommand[]) {
  const [digests, setDigests] = useState<ReadonlyMap<string, string>>(new Map());
  const checksKey = JSON.stringify(checks);
  useEffect(() => {
    let live = true;
    const runs = JSON.parse(checksKey) as CriteriaCommand[];
    checkDigests(runs).then(value => { if (live) setDigests(value); }, () => undefined);
    return () => { live = false; };
  }, [checksKey]);
  const labels = new Map(checks.map(run => [digests.get(commandKey(run)) ?? "", commandText(run)]));
  return { digests, labels };
}

type PanelProps = { connection: Connection; goalId: string; stamp: string; checks: readonly CriteriaCommand[]; canEdit: boolean };
export function GoalCriteriaPanel(props: PanelProps) {
  const key = `${connectionKey(props.connection)}/${props.goalId}`;
  return <CriteriaPanel key={key} storeKey={key} {...props} />;
}

function CriteriaPanel({ storeKey: key, connection, goalId, stamp, checks, canEdit }: PanelProps & { storeKey: string }) {
  const request = useCriteriaCorrection(key);
  const pending = request.pending;
  const [view, setView] = useState<GoalRecordView | null>(null);
  const [problem, setProblem] = useState<LoadProblem | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<EditorMode | null>(null);
  const [draft, setDraft] = useState<CriterionDraft>(emptyDraft());
  const [promote, setPromote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { digests, labels } = useRecordLabels(checks);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const receive = useCallback((next: GoalRecordView) => setView(previous => (!previous || next.latestVersion >= previous.latestVersion ? next : previous)), []);
  const fetchRecord = useCallback(async () => {
    try {
      const next = await loadGoalRecord(connection, goalId);
      if (mounted.current) { receive(next); setProblem(null); }
    } catch (failure) {
      if (mounted.current) setProblem(loadProblem(failure));
    } finally { if (mounted.current) setLoading(false); }
  }, [connection, goalId, receive]);
  useEffect(() => { void Promise.resolve().then(fetchRecord); }, [fetchRecord, stamp]);
  const load = () => { setLoading(true); void fetchRecord(); };

  const locked = busy || Boolean(pending);
  function open(next: EditorMode, value: CriterionDraft) { setMode(next); setDraft(value); setPromote(false); setError(""); }
  async function send(body: CorrectionRequest) {
    if (busy) return;
    const started = criteriaCorrections.begin(key, body);
    setBusy(true); setError("");
    try {
      const { done, ...payload } = started;
      const next = await sendGoalCorrection(connection, goalId, payload);
      criteriaCorrections.complete(key, started.requestId, `${done} Record version ${next.version}.`);
      if (!mounted.current) return;
      receive(next); setMode(null);
    } catch (failure) {
      const outcome = sendProblem(failure);
      criteriaCorrections.fail(key, started.requestId, outcome.message, outcome.refused);
      if (mounted.current && outcome.reload) { setMode(current => (current?.kind === "edit" ? null : current)); load(); }
    } finally { if (mounted.current) setBusy(false); }
  }
  function save() {
    if (!view || !mode) return;
    const built = mode.kind === "add" ? criterionInput(draft, checks) : editOp(mode.criterion, draft, checks, digests);
    if (built.error !== undefined) return setError(built.error);
    const op: CorrectionOp = "op" in built.value ? built.value : { op: "criterion.add", criterion: built.value };
    const ops = correctionOps(view.record.schemaVersion, [op], promote);
    if (ops.error !== undefined) return setError(ops.error);
    void send({ requestId: Crypto.randomUUID(), version: mode.kind === "edit" ? mode.version : view.latestVersion, ops: ops.value, done: mode.kind === "add" ? "Criterion added." : `Criterion ${mode.criterion.id} updated.` });
  }
  function retire(criterion: RecordCriterion) {
    if (!view) return;
    Alert.alert(`Retire criterion ${criterion.id}?`, "It stops being checked. The record keeps its history.", [
      { text: "Keep it", style: "cancel" },
      { text: "Retire", style: "destructive", onPress: () => {
        setMode(null);
        void send({ requestId: Crypto.randomUUID(), version: view.latestVersion, ops: [{ op: "criterion.retire", id: criterion.id }], done: `Criterion ${criterion.id} retired.` });
      } },
    ]);
  }

  const active = view?.record.criteria.filter(item => item.state === "active") ?? [];
  const retired = view?.record.criteria.filter(item => item.state === "retired") ?? [];
  const room = view ? addState(view) : "can-add";
  return <Section title="Objective criteria" right={<Button compact secondary title="Reload" busy={loading} disabled={loading} onPress={load} />}>
    {view ? <Text style={t.note}>{criteriaSummary(view)}</Text> : null}
    {problem?.kind === "unavailable" ? <Text style={t.note}>{CRITERIA_UNAVAILABLE_NOTE}</Text>
      : problem?.kind === "absent" ? <Text style={t.note}>{RECORD_ABSENT_NOTE}</Text>
        : problem?.kind === "error" ? <Text accessibilityRole="alert" style={t.warning}>Criteria could not be reloaded. {problem.message}{view ? " Showing the last version received." : ""}</Text> : null}
    {!view && !problem ? <Text style={t.note}>Loading criteria…</Text> : null}
    {active.map(criterion => <CriterionRow key={criterion.id} criterion={criterion} labels={labels}
      actions={canEdit && canEditCriterion(criterion) ? <View style={s.actions}>
        <Button compact secondary title="Edit" accessibilityLabel={`Edit criterion ${criterion.id}`} disabled={locked || Boolean(mode)} onPress={() => open({ kind: "edit", criterion, version: view!.latestVersion }, draftOf(criterion, digests))} />
        <Button compact secondary destructive title="Retire…" accessibilityLabel={`Retire criterion ${criterion.id}`} disabled={locked} onPress={() => retire(criterion)} />
      </View> : undefined} />)}
    {retired.length ? <Disclosure title={`Retired criteria (${retired.length})`}>
      {retired.map(criterion => <CriterionRow key={criterion.id} criterion={criterion} labels={labels} />)}
    </Disclosure> : null}
    {view && canEdit && !mode && !pending ? room === "history-full" ? <Text style={t.note}>This record has held 64 criteria, its lifetime limit. Start a new goal to add more.</Text>
      : room === "active-full" ? <Text style={t.note}>Eight criteria are active, the most a goal holds. Retire one to add another.</Text>
        : <View style={s.start}><Button compact secondary glyph="plus" title="Add a criterion" disabled={busy} onPress={() => open({ kind: "add" }, emptyDraft())} /></View> : null}
    {view && canEdit && mode ? <View style={t.card}>
      <Text style={t.strong}>{mode.kind === "add" ? "New criterion" : `Edit criterion ${mode.criterion.id}`}</Text>
      <CriterionFields draft={draft} checks={checks} editing={mode.kind === "edit"} disabled={locked} change={setDraft} />
      {editorNeedsPromotion(view, mode, draft) ? <PromoteToggle checked={promote} disabled={locked} change={setPromote} /> : null}
      {error ? <Text accessibilityRole="alert" style={t.warning}>{error}</Text> : null}
      <View style={s.actions}>
        <Button compact busy={busy} title={mode.kind === "add" ? "Add criterion" : "Save changes"} disabled={locked} onPress={save} />
        <Button compact secondary title="Cancel" disabled={busy} onPress={() => { setMode(null); setError(""); }} />
      </View>
    </View> : null}
    {!busy && request.message ? <Text accessibilityRole={request.recorded ? undefined : "alert"} style={request.recorded ? t.note : t.warning}>{request.message}</Text> : null}
    {pending && !busy ? <Card attention>
      <Text style={t.warning}>Unconfirmed change to the criteria.</Text>
      <View style={s.actions}>
        <Button compact title="Retry same request" disabled={!canEdit} onPress={() => void send(pending)} />
        <Button compact secondary title="Discard and reload" onPress={() => { criteriaCorrections.clear(key); setMode(null); setError(""); load(); }} />
      </View>
    </Card> : null}
    {!canEdit && view ? <Text style={t.note}>An owner can add, edit and retire criteria while the host is reachable.</Text> : null}
  </Section>;
}

type VerdictResult = { key: string; rows: GoalVerdictView[] | null; problem: LoadProblem | null };
export function useGoalVerdicts(connection: Connection, goalId: string) {
  const key = `${connectionKey(connection)}/${goalId}`;
  const [result, setResult] = useState<VerdictResult>({ key, rows: null, problem: null });
  const [loading, setLoading] = useState(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const open = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    setLoading(true);
    try {
      const rows = await loadGoalVerdicts(connection, goalId);
      if (mounted.current) setResult({ key, rows, problem: null });
    } catch (failure) {
      const problem = loadProblem(failure);
      if (mounted.current) setResult(previous => ({ key, rows: previous.key === key ? previous.rows : null, problem }));
    } finally {
      running.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [connection, goalId, key]);
  const current = result.key === key ? result : { key, rows: null, problem: null };
  return { rows: current.rows, loading, problem: current.problem, open };
}
export type GoalVerdicts = ReturnType<typeof useGoalVerdicts>;

export function CycleCriteria({ teamId, verdicts }: { teamId: string; verdicts: GoalVerdicts }) {
  const [expanded, setExpanded] = useState(false);
  const row = verdicts.rows?.find(value => value.teamId === teamId);
  const toggle = () => { if (!expanded) void verdicts.open(); setExpanded(!expanded); };
  return <Disclosure title="Criteria" expanded={expanded} onToggle={toggle}>
    {row ? row.detail === "expired" ? <Text style={t.note}>The criteria detail is no longer kept. Only the counts above remain.</Text>
      : row.criteria.map(item => <View key={item.id} style={s.verdict}>
        <Text style={t.body}>{verdictRowText(item)}</Text>
        {item.note ? <Text style={t.note}>Agent note: {item.note}</Text> : null}
      </View>)
      : verdicts.loading ? <Text style={t.note}>Loading criteria…</Text>
        : verdicts.problem?.kind === "unavailable" ? <Text style={t.note}>{VERDICTS_UNAVAILABLE_NOTE}</Text>
          : verdicts.problem?.kind === "absent" ? <Text style={t.note}>{RECORD_ABSENT_NOTE}</Text>
            : verdicts.problem ? <Text accessibilityRole="alert" style={t.warning}>{verdicts.problem.message}</Text>
              : verdicts.rows ? <Text style={t.note}>The host recorded no criteria detail for this cycle.</Text> : null}
  </Disclosure>;
}

const s = StyleSheet.create({
  row: { gap: 4, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  rowHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 4 },
  start: { alignItems: "flex-start" },
  verdict: { gap: 2, paddingVertical: 4 },
});
