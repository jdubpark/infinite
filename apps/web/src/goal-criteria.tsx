import { useEffect, useRef, useState, type ReactNode } from "react";
import { Plus, RefreshCw, X } from "lucide-react";
import { ApiError, useApi } from "./api";
import { useMachines } from "./machines";
import { requestStore } from "./requests";
import { CRITERIA_LIMITS, CRITERION_STATE_LABELS, RUBRIC_ITEMS, checkText, commandDigest, commandKey, commandText, correctionOps, criterionInput, draftNeedsPromotion, draftOf, editOp, emptyDraft, isRefusal, kindLabels, objectiveRefusal, pinLines, thresholdText,
  type Correction, type CorrectionOp, type CriteriaCommand as TeamCommand, type CriterionDraft, type CriterionKind, type GoalRecordView, type RecordCriterion } from "@infinite/attention";

type CorrectionRequest = Correction & { done: string };
const corrections = requestStore<CorrectionRequest, { version: number }>();
export function clearCriteriaRequests(machine: string) { corrections.clearMachine(machine); }
const PIN_NOTE = "One repository-relative file per line, up to 8. The host records each file’s contents at the tip of the base branch, so later changes to a pinned file are visible. Pins need a GitHub workspace; a workspace opened from a local folder cannot pin files.";
export const browserSha256 = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, "0")).join("");

export function CriterionFields({ id, draft, checks, editing, change }: { id: string; draft: CriterionDraft; checks: readonly TeamCommand[]; editing?: boolean; change: (next: CriterionDraft) => void }) {
  const set = (values: Partial<CriterionDraft>) => change({ ...draft, ...values });
  const runs = draft.kind === "command" || draft.kind === "metric";
  const rubrics = draft.rubric in RUBRIC_ITEMS ? RUBRIC_ITEMS : { ...RUBRIC_ITEMS, [draft.rubric]: `Keep ${draft.rubric}` };
  return <div className="goal-criterion-fields">
    {editing ? <p className="quiet">{draft.kind === "other" ? "The check and threshold stay as stored." : kindLabels[draft.kind]}</p> : <><label htmlFor={id + "-kind"}>Kind of check</label><select id={id + "-kind"} value={draft.kind} onChange={event => set({ kind: event.target.value as CriterionKind, check: "" })}>{(Object.keys(kindLabels) as CriterionKind[]).map(kind => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}</select></>}
    <label htmlFor={id + "-statement"}>What it checks</label><textarea id={id + "-statement"} rows={2} maxLength={CRITERIA_LIMITS.statementBytes} value={draft.statement} onChange={event => set({ statement: event.target.value })} placeholder={draft.kind === "metric" ? "Cold start stays under 900 ms on the benchmark" : "Describe the result a reviewer should see"} />
    {draft.kind === "judgement" && <><label htmlFor={id + "-rubric"}>The evaluator asks whether the work</label><select id={id + "-rubric"} value={draft.rubric} onChange={event => set({ rubric: event.target.value })}>{Object.entries(rubrics).map(([item, label]) => <option key={item} value={item}>{label}</option>)}</select></>}
    {runs && <><label htmlFor={id + "-check"}>Configured check</label><select id={id + "-check"} value={draft.check} onChange={event => set({ check: event.target.value })}><option value="">{editing ? "Keep the current check" : checks.length ? "Choose a check" : "No checks configured"}</option>{checks.map(run => <option key={commandKey(run)} value={commandKey(run)}>{commandText(run)}</option>)}</select></>}
    {draft.kind === "metric" && <>
      <label htmlFor={id + "-metric"}>Metric name</label><input id={id + "-metric"} maxLength={40} value={draft.metricName} onChange={event => set({ metricName: event.target.value })} placeholder="cold_start_ms" aria-describedby={id + "-metric-help"} /><p id={id + "-metric-help"} className="form-note">The check reports it with <code>infinite-metric NAME VALUE</code>.</p>
      <div className="goal-criterion-bound"><div><label htmlFor={id + "-direction"}>Bound</label><select id={id + "-direction"} value={draft.direction} onChange={event => set({ direction: event.target.value as CriterionDraft["direction"] })}><option value="at-most">At most</option><option value="at-least">At least</option><option value="between">Between</option></select></div>
        {draft.direction === "between" && <div><label htmlFor={id + "-low"}>From</label><input id={id + "-low"} type="number" step="any" value={draft.low} onChange={event => set({ low: event.target.value })} /></div>}
        <div><label htmlFor={id + "-target"}>{draft.direction === "between" ? "To" : "Target"}</label><input id={id + "-target"} type="number" step="any" value={draft.target} onChange={event => set({ target: event.target.value })} /></div>
        <div><label htmlFor={id + "-unit"}>Unit <span className="quiet">(optional)</span></label><input id={id + "-unit"} maxLength={16} value={draft.unit} onChange={event => set({ unit: event.target.value })} placeholder="ms" /></div></div>
    </>}
    {draft.kind === "artifact" && <>
      <label htmlFor={id + "-path"}>File</label><input id={id + "-path"} maxLength={CRITERIA_LIMITS.pathChars} value={draft.artifactPath} onChange={event => set({ artifactPath: event.target.value })} placeholder="reports/summary.json" />
      <label htmlFor={id + "-count"}>Count location <span className="quiet">(optional JSON pointer)</span></label><input id={id + "-count"} maxLength={520} value={draft.artifactCount} onChange={event => set({ artifactCount: event.target.value })} placeholder="/results/passed" />
      {draft.artifactCount !== "" && <div className="goal-criterion-bound"><div><label htmlFor={id + "-min"}>Minimum count</label><input id={id + "-min"} type="number" min={0} max={CRITERIA_LIMITS.countMax} step={1} value={draft.countMin} onChange={event => set({ countMin: event.target.value })} /></div>
        <div><label htmlFor={id + "-max"}>Maximum count</label><input id={id + "-max"} type="number" min={0} max={CRITERIA_LIMITS.countMax} step={1} value={draft.countMax} onChange={event => set({ countMax: event.target.value })} /></div></div>}
    </>}
    <label htmlFor={id + "-pins"}>Pinned files <span className="quiet">{draft.kind === "metric" ? "(at least one)" : "(optional)"}</span></label><textarea id={id + "-pins"} rows={2} value={draft.pins} onChange={event => set({ pins: event.target.value })} placeholder="bench/cold-start.ts" aria-describedby={id + "-pins-help"} /><p id={id + "-pins-help"} className="form-note">{PIN_NOTE}{editing && " Clear every line to remove all pins."}</p>
    {editing && pinLines(draft.pins).length > 0 && <label htmlFor={id + "-repin"} className="goal-criterion-check"><input id={id + "-repin"} type="checkbox" checked={draft.repin} onChange={event => set({ repin: event.target.checked })} /> Re-pin these files at the current tip of the base branch</label>}
  </div>;
}

export function PromoteToggle({ id, checked, change }: { id: string; checked: boolean; change: (value: boolean) => void }) {
  return <div className="goal-criterion-promote"><label htmlFor={id}><input id={id} type="checkbox" checked={checked} onChange={event => change(event.target.checked)} /> Upgrade the record to version 2</label><p className="form-note">Metric criteria and pinned files need the newer record format. Hosts older than this one cannot read an upgraded record. The upgrade cannot be undone.</p></div>;
}

export function CreateCriteria({ drafts, checks, promote, pending, change, changePromote }: { drafts: CriterionDraft[]; checks: readonly TeamCommand[]; promote: boolean; pending?: { criteria?: unknown[]; promote?: true }; change: (next: CriterionDraft[]) => void; changePromote: (value: boolean) => void }) {
  return <section className="goal-criteria-create" aria-label="Objective criteria">
    <h2 className="goal-form-heading">Objective criteria <span className="quiet">(optional)</span></h2>
    <p className="form-note">Each criterion is checked every cycle as evidence. The success text above stays criterion c0, and only your assessment records the goal as achieved.</p>
    {pending ? <p className="form-note" role="status">{pending.criteria?.length ? `The unconfirmed request carries ${pending.criteria.length} ${pending.criteria.length === 1 ? "criterion" : "criteria"}${pending.promote ? " and the record upgrade" : ""}. Retry sends them unchanged.` : "The unconfirmed request carries no criteria."}</p> : <>
      {drafts.map((draft, index) => <fieldset className="goal-criterion-draft" key={index}><legend>Criterion {index + 1}</legend><button type="button" className="text-button goal-criterion-remove" onClick={() => change(drafts.filter((_, at) => at !== index))}><X size={14} />Remove</button><CriterionFields id={`goal-criterion-${index}`} draft={draft} checks={checks} change={next => change(drafts.map((value, at) => (at === index ? next : value)))} /></fieldset>)}
      {drafts.length < CRITERIA_LIMITS.creationCriteria && <button type="button" className="text-button" onClick={() => change([...drafts, emptyDraft()])}><Plus size={15} />Add a criterion</button>}
      {draftNeedsPromotion(drafts) && <PromoteToggle id="goal-criteria-promote" checked={promote} change={changePromote} />}
    </>}
  </section>;
}

function CriterionRow({ criterion, labels, actions }: { criterion: RecordCriterion; labels: ReadonlyMap<string, string>; actions?: ReactNode }) {
  return <li className="goal-criterion">
    <div className="goal-criterion-head"><code>{criterion.id}</code>{criterion.origin === "derived" && <span className="quiet">derived</span>}{criterion.latest && <span className="quiet">Latest: {CRITERION_STATE_LABELS[criterion.latest.state]}</span>}{actions}</div>
    <p className="team-prose">{criterion.id === "c0" ? "The goal’s success criteria text" : criterion.statement}</p>
    <p className="quiet">{checkText(criterion.check, labels)} · {thresholdText(criterion.threshold)}</p>
    {(criterion.pinned?.length ?? 0) > 0 && <p className="quiet">Pinned: {criterion.pinned!.map(pin => <code key={pin.path}>{pin.path}</code>)}</p>}
  </li>;
}

export function CriteriaList({ view, labels, canEdit, busy, onEdit, onRetire }: { view: GoalRecordView; labels: ReadonlyMap<string, string>; canEdit: boolean; busy: boolean; onEdit: (criterion: RecordCriterion) => void; onRetire: (criterion: RecordCriterion) => void }) {
  const active = view.record.criteria.filter(item => item.state === "active"), retired = view.record.criteria.filter(item => item.state === "retired");
  return <>
    <ul className="goal-criteria">{active.map(criterion => <CriterionRow key={criterion.id} criterion={criterion} labels={labels} actions={canEdit && criterion.id !== "c0" && <span className="goal-criterion-actions"><button type="button" className="text-button" disabled={busy} onClick={() => onEdit(criterion)}>Edit</button><button type="button" className="text-button team-cancel" disabled={busy} onClick={() => onRetire(criterion)}>Retire</button></span>} />)}</ul>
    {retired.length > 0 && <details className="goal-criteria-retired"><summary>Retired criteria · {retired.length}</summary><ul className="goal-criteria">{retired.map(criterion => <CriterionRow key={criterion.id} criterion={criterion} labels={labels} />)}</ul></details>}
  </>;
}

type Mode = { kind: "add" } | { kind: "edit"; criterion: RecordCriterion; version: number } | null;
export function GoalCriteriaPanel({ goalId, stamp, checks, canEdit }: { goalId: string; stamp: string; checks: readonly TeamCommand[]; canEdit: boolean }) {
  const api = useApi(), key = useMachines().active.id + "/" + goalId;
  const request = corrections.use(key), pending = request.pending;
  const [view, setView] = useState<GoalRecordView | null>(null), [loadError, setLoadError] = useState(""), [loading, setLoading] = useState(false);
  const [digests, setDigests] = useState<ReadonlyMap<string, string>>(new Map());
  const [mode, setMode] = useState<Mode>(null), [draft, setDraft] = useState<CriterionDraft>(emptyDraft()), [promote, setPromote] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const receive = (next: GoalRecordView) => setView(previous => (!previous || next.latestVersion >= previous.latestVersion ? next : previous));
  async function load() {
    setLoading(true);
    try { const next = await api<GoalRecordView>(`/goals/${goalId}/record`); if (mounted.current) { receive(next); setLoadError(""); } }
    catch (failure) { if (mounted.current) setLoadError(failure instanceof ApiError && failure.code === "objective-record-absent" ? "This goal has no objective record yet." : "Criteria could not be reloaded. " + objectiveRefusal(failure)); }
    finally { if (mounted.current) setLoading(false); }
  }
  useEffect(() => { setView(null); setMode(null); setError(""); }, [key]);
  useEffect(() => { void load(); }, [key, stamp]);
  const checksKey = JSON.stringify(checks);
  useEffect(() => {
    let live = true;
    void Promise.all(checks.map(async run => [commandKey(run), await commandDigest(run, browserSha256)] as const)).then(pairs => { if (live) setDigests(new Map(pairs)); }).catch(() => undefined);
    return () => { live = false; };
  }, [checksKey]);
  const labels = new Map(checks.map(run => [digests.get(commandKey(run)) ?? "", commandText(run)]));
  function open(next: Mode, value: CriterionDraft) { setMode(next); setDraft(value); setPromote(false); setError(""); }
  async function send(body: CorrectionRequest) {
    if (busy) return;
    const started = corrections.begin(key, body);
    setBusy(true); setError("");
    try {
      const { done, ...payload } = started;
      const next = await api<GoalRecordView>(`/goals/${goalId}/record`, payload);
      corrections.complete(key, started.requestId, { version: next.version }, `${done} Record version ${next.version}.`);
      if (!mounted.current) return;
      receive(next); setMode(null);
    } catch (failure) {
      const refused = isRefusal(failure), code = failure instanceof ApiError ? failure.code : undefined;
      corrections.fail(key, started.requestId, objectiveRefusal(failure) + (refused ? "" : " Delivery is unconfirmed. Retry sends the same request."), refused);
      if (!mounted.current) return;
      if (code === "objective-version-stale" || code === "objective-op-target") { if (mode?.kind === "edit") setMode(null); void load(); }
    } finally { if (mounted.current) setBusy(false); }
  }
  function save() {
    if (!view || !mode) return;
    const built = mode.kind === "add" ? criterionInput(draft, checks) : editOp(mode.criterion, draft, checks, digests);
    if (built.error !== undefined) return setError(built.error);
    const op: CorrectionOp = "op" in built.value ? built.value : { op: "criterion.add", criterion: built.value };
    const ops = correctionOps(view.record.schemaVersion, [op], promote);
    if (ops.error !== undefined) return setError(ops.error);
    void send({ requestId: crypto.randomUUID(), version: mode.kind === "edit" ? mode.version : view.latestVersion, ops: ops.value, done: mode.kind === "add" ? "Criterion added." : `Criterion ${mode.criterion.id} updated.` });
  }
  function retire(criterion: RecordCriterion) {
    if (!view || !window.confirm(`Retire criterion ${criterion.id}? It stops being checked, and the record keeps its history.`)) return;
    setMode(null);
    void send({ requestId: crypto.randomUUID(), version: view.latestVersion, ops: [{ op: "criterion.retire", id: criterion.id }], done: `Criterion ${criterion.id} retired.` });
  }
  const active = view?.record.criteria.filter(item => item.state === "active").length ?? 0, total = view?.record.criteria.length ?? 0;
  const pins = pinLines(draft.pins);
  const needsPromote = view?.record.schemaVersion === 1 && (mode?.kind === "add" ? draftNeedsPromotion([draft]) : mode?.kind === "edit" && pins.length > 0 && (draft.repin || pins.join("\n") !== (mode.criterion.pinned ?? []).map(pin => pin.path).join("\n")));
  const message = error || request.message;
  return <section className="team-section goal-criteria-panel" aria-label="Objective criteria">
    <div className="team-section-heading"><h2>Objective criteria</h2><span className="quiet">{view ? `${active} active · record version ${view.version}` : ""}</span><button type="button" className="text-button" disabled={loading} aria-busy={loading} onClick={() => void load()}><RefreshCw className={loading ? "is-refreshing" : ""} size={14} />Reload</button></div>
    {!view && !loadError && <p className="quiet" role="status">Loading criteria…</p>}
    {loadError && <p className="error" role="alert">{loadError}{view && " Showing the last version received."}</p>}
    {view && <CriteriaList view={view} labels={labels} canEdit={canEdit} busy={busy || Boolean(pending)} onEdit={criterion => open({ kind: "edit", criterion, version: view.latestVersion }, draftOf(criterion, digests))} onRetire={retire} />}
    {view && canEdit && !mode && !pending && (total >= CRITERIA_LIMITS.totalCriteria ? <p className="form-note">This record has held 64 criteria, its lifetime limit. Start a new goal to add more.</p> : active < CRITERIA_LIMITS.activeCriteria ? <button type="button" className="text-button" disabled={busy} onClick={() => open({ kind: "add" }, emptyDraft())}><Plus size={15} />Add a criterion</button> : <p className="form-note">Eight criteria are active, the most a goal holds. Retire one to add another.</p>)}
    {view && canEdit && mode && <form className="goal-criterion-editor" onSubmit={event => { event.preventDefault(); save(); }}><fieldset disabled={busy || Boolean(pending)}><legend>{mode.kind === "add" ? "New criterion" : `Edit criterion ${mode.criterion.id}`}</legend>
      <CriterionFields id="goal-record-criterion" draft={draft} checks={checks} editing={mode.kind === "edit"} change={setDraft} />
      {needsPromote && <PromoteToggle id="goal-record-promote" checked={promote} change={setPromote} />}
    </fieldset><div className="team-actions"><button className="primary" disabled={busy || Boolean(pending)}>{mode.kind === "add" ? "Add criterion" : "Save changes"}</button><button type="button" className="text-button" disabled={busy} onClick={() => { setMode(null); setError(""); }}>Cancel</button></div></form>}
    {!busy && message && <p className={request.result && !error ? "quiet" : "error"} role={request.result && !error ? "status" : "alert"}>{message}</p>}
    {pending && !busy && <div className="team-pending" role="status"><span>Unconfirmed change to the criteria</span><button type="button" className="text-button" disabled={!canEdit} onClick={() => void send(pending)}>Retry same request</button><button type="button" className="text-button" onClick={() => { corrections.clear(key); setMode(null); setError(""); void load(); }}>Discard and reload</button></div>}
    {!canEdit && view && <p className="form-note">An owner can add, edit and retire criteria while the host is reachable.</p>}
  </section>;
}
