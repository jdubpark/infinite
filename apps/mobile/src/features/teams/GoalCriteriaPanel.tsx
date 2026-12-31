import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { useIsFocused } from "expo-router";
import * as Crypto from "expo-crypto";
import {
  checkText, commandKey, commandText, correctionOps, criterionInput, draftOf, editOp, emptyDraft, thresholdText,
  type CorrectionOp, type CriteriaCommand, type CriterionDraft, type GoalRecordView, type RecordCriterion,
} from "@infinite/attention";
import { connectionKey, type Connection, type GoalVerdictView } from "../../api/client";
import { inForeground, onForegroundChange } from "../../api/foreground";
import { Button } from "../../components/Button";
import { Card } from "../../components/Glass";
import { theme } from "../../theme";
import { Clamp, Disclosure, Section, t } from "./parts";
import { CriterionFields, PromoteToggle } from "./GoalCriterionFields";
import { cycleVerdictDetail, goalReader } from "./goal-verdicts";
import { checkDigests, loadGoalRecord, loadGoalVerdicts, sendGoalCorrection } from "./goal-criteria-api";
import { criteriaCorrections, useCriteriaCorrection, type CorrectionRequest } from "./goal-criteria-requests";
import {
  CRITERIA_UNAVAILABLE_NOTE, RECORD_ABSENT_NOTE, VERDICTS_UNAVAILABLE_NOTE, addState, canEditCriterion, criteriaSummary, criterionNumberError, criterionStatement, editorNeedsPromotion,
  latestVerdictText, loadProblem, sendProblem, verdictRowText, type EditorMode, type LoadProblem,
} from "./goal-criteria-view";

const readRecord = goalReader<GoalRecordView>();
const readVerdicts = goalReader<GoalVerdictView[]>();

function useVisible() {
  const focused = useIsFocused();
  const foreground = useSyncExternalStore(onForegroundChange, inForeground);
  return focused && foreground;
}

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
  const [view, setView] = useState<GoalRecordView | null>(null);
  const [problem, setProblem] = useState<LoadProblem | null>(null);
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<EditorMode | null>(null);
  const [draft, setDraft] = useState<CriterionDraft>(emptyDraft());
  const [promote, setPromote] = useState(false);
  const [error, setError] = useState("");
  const { digests, labels } = useRecordLabels(checks);
  const mounted = useRef(true);
  const confirmation = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const visible = useVisible();
  const receive = useCallback((next: GoalRecordView) => {
    if (!mounted.current || !inForeground()) return;
    setView(previous => (!previous || next.latestVersion >= previous.latestVersion ? next : previous));
    setProblem(null);
  }, []);
  const request = useCriteriaCorrection(key, visible ? receive : undefined);
  const pending = request.pending;
  const busy = request.inFlightId !== undefined;
  useLayoutEffect(() => () => { confirmation.current = null; }, [mode, canEdit, request, view?.latestVersion]);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const active = () => live && inForeground();
    readRecord(connectionKey(connection), goalId, active, () => loadGoalRecord(connection, goalId), stamp).then(next => {
      if (active() && next) receive(next);
    }, failure => {
      if (active()) setProblem(loadProblem(failure));
    }).finally(() => { if (active()) setLoading(false); });
    return () => { live = false; };
  }, [connection, goalId, receive, visible, stamp, reload]);
  const load = () => { setLoading(true); setReload(value => value + 1); };

  const locked = busy || Boolean(pending);
  function open(next: EditorMode, value: CriterionDraft) { setMode(next); setDraft(value); setPromote(false); setError(""); }
  async function send(body: CorrectionRequest) {
    if (!mounted.current || !canEdit || !criteriaCorrections.begin(key, request, body)) return;
    setError("");
    try {
      const { done, ...payload } = body;
      const next = await sendGoalCorrection(connection, goalId, payload);
      if (criteriaCorrections.complete(key, body.requestId, `${done} Record version ${next.version}.`, next) && mounted.current) setMode(null);
    } catch (failure) {
      const outcome = sendProblem(failure, request.pending === body);
      criteriaCorrections.fail(key, body.requestId, outcome.message, outcome.refused);
      if (mounted.current && outcome.reload) { setMode(current => (current?.kind === "edit" ? null : current)); load(); }
    }
  }
  function save() {
    if (!view || !mode) return;
    const numberError = criterionNumberError(draft);
    if (numberError) return setError(numberError);
    const built = mode.kind === "add" ? criterionInput(draft, checks) : editOp(mode.criterion, draft, checks, digests);
    if (built.error !== undefined) return setError(built.error);
    const op: CorrectionOp = "op" in built.value ? built.value : { op: "criterion.add", criterion: built.value };
    const ops = correctionOps(view.record.schemaVersion, [op], promote);
    if (ops.error !== undefined) return setError(ops.error);
    void send({ requestId: Crypto.randomUUID(), version: mode.kind === "edit" ? mode.version : view.latestVersion, ops: ops.value, done: mode.kind === "add" ? "Criterion added." : `Criterion ${mode.criterion.id} updated.` });
  }
  function retire(criterion: RecordCriterion) {
    if (!view || mode || locked || !canEdit) return;
    const token = Symbol();
    confirmation.current = token;
    Alert.alert(`Retire criterion ${criterion.id}?`, "It stops being checked. The record keeps its history.", [
      { text: "Keep it", style: "cancel" },
      { text: "Retire", style: "destructive", onPress: () => {
        if (confirmation.current !== token || criteriaCorrections.read(key) !== request) return;
        confirmation.current = null;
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
        <Button compact secondary destructive title="Retire…" accessibilityLabel={`Retire criterion ${criterion.id}`} disabled={locked || Boolean(mode)} onPress={() => retire(criterion)} />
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
    {busy ? <Text style={t.note}>Sending the criteria change…</Text> : null}
    {!busy && request.message ? <Text accessibilityRole={request.recorded ? undefined : "alert"} style={request.recorded ? t.note : t.warning}>{request.message}</Text> : null}
    {pending && !busy ? <Card attention>
      <Text style={t.warning}>Unconfirmed change to the criteria.</Text>
      <View style={s.actions}>
        <Button compact title="Retry same request" disabled={!canEdit} onPress={() => void send(pending)} />
        <Button compact secondary title="Discard and reload" onPress={() => {
          if (!criteriaCorrections.discard(key, request)) return;
          setMode(null); setError(""); load();
        }} />
      </View>
    </Card> : null}
    {!canEdit && view ? <Text style={t.note}>An owner can add, edit and retire criteria while the host is reachable.</Text> : null}
  </Section>;
}

type CycleProps = { connection: Connection; goalId: string; teamId: string; verdictId: string };

export function CycleCriteria(props: CycleProps) {
  const key = JSON.stringify([connectionKey(props.connection), props.goalId, props.teamId, props.verdictId]);
  return <Disclosure title="Criteria"><CycleDetail key={key} {...props} /></Disclosure>;
}

function CycleDetail({ connection, goalId, teamId, verdictId }: CycleProps) {
  const [result, setResult] = useState<{ row?: GoalVerdictView } | { problem: LoadProblem } | null>(null);
  const visible = useVisible();
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const active = () => live && inForeground();
    readVerdicts(connectionKey(connection), goalId, active, () => loadGoalVerdicts(connection, goalId)).then(rows => {
      if (active() && rows) setResult({ row: cycleVerdictDetail(rows, teamId, verdictId) });
    }, failure => {
      if (active()) setResult({ problem: loadProblem(failure) });
    });
    return () => { live = false; };
  }, [connection, goalId, teamId, verdictId, visible]);

  if (!result) return <Text style={t.note}>Loading criteria…</Text>;
  if ("problem" in result) {
    if (result.problem.kind === "unavailable") return <Text style={t.note}>{VERDICTS_UNAVAILABLE_NOTE}</Text>;
    if (result.problem.kind === "absent") return <Text style={t.note}>{RECORD_ABSENT_NOTE}</Text>;
    return <Text accessibilityRole="alert" style={t.warning}>{result.problem.message}</Text>;
  }
  if (!result.row) return <Text style={t.note}>No detail was returned for this verdict.</Text>;
  if (result.row.detail === "expired") return <Text style={t.note}>The criteria detail is no longer kept. Only the counts above remain.</Text>;
  return <>{result.row.criteria.map(item => <View key={item.id} style={s.verdict}>
    <Text style={t.body}>{verdictRowText(item)}</Text>
    {item.note ? <Text style={t.note}>Agent note: {item.note}</Text> : null}
  </View>)}</>;
}

const s = StyleSheet.create({
  row: { gap: theme.space.tight, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  rowHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact, marginTop: theme.space.tight },
  start: { alignItems: "flex-start" },
  verdict: { gap: theme.space.micro, paddingVertical: theme.space.tight },
});
