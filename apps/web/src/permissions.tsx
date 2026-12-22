import { useEffect, useRef, useState, type FormEvent } from "react";
import { Copy, RefreshCw, X } from "lucide-react";
import { ApiError, ago, useApi, type Me } from "./api";
import { isRemoteDenied } from "./fuse-banner";
import { useLiveRefresh } from "./live-refresh";
import { useMachines } from "./machines";
import { requestStore } from "./requests";

type Verdict = "allow" | "reject" | "owner";
type Tier = { tier: "light" | "strong"; profileId: string; family: string; startedAt: string; endedAt: string };
type Mark = { requestId: string; decisionId: string; at: string; by: string; label: "wrong"; note: string };
export type DecisionEntry = {
  id: string; at: string; workspaceId: string; workspaceName?: string; projectId: string; projectName?: string;
  taskId: string; assignment: string; sessionId: string; role?: string; provider: string; family?: string;
  evidenceHash: string; action: { tool: string; summary: string }; rules: string[]; tiers: Tier[];
  verdict: Verdict; code?: string; interruptClass?: string; note?: string; replayOf?: string; repeats?: string;
  raised: boolean; durationMs: number | null; rejectState?: "open" | "reopened" | "closed"; rateFlagged?: true;
  deliveries: { seq: number; at: string; kind: string; detail?: string }[]; marks: Mark[];
  controls: { kind: "reopen" | "close"; at: string; reason?: string }[];
};
type RateFlag = { sessionId: string; workspaceId: string; lastHour: number; baselineMedian: number; threshold: number };
type Rates = { decisions: number; byVerdict: Record<Verdict, number>; replays: number; medianDecisionMs: number | null };
type Status = { agent: string; workspaces: { workspaceId: string; name: string }[]; rates: { lastHour: Rates; lastDay: Rates } | null; rateFlags: RateFlag[] | null };
type Candidate = { decisionId: string; label: string; sources: string[]; decision: Omit<DecisionEntry, "note">; offeredAt: string };
type MarkRequest = { requestId: string; decisionId: string; label: "wrong"; note: string };
type Filters = { rejected: boolean; raised: boolean; workspace: string; since: "" | "1h" | "24h" | "7d" };

const markRequests = requestStore<MarkRequest, { at: string }>();
const inFlight = new Set<string>();
const cliOnlyMachines = new Set<string>();
export function clearPermissionRequests(machine: string) { markRequests.clearMachine(machine); cliOnlyMachines.delete(machine); }
export const decisionLogAvailable = (me: Me) => me.role === "owner" && me.permissions?.decisionLog === 1;

const codeLabels: Record<string, string> = {
  "outside-workspace": "outside the workspace", unrelated: "not for the task", unsafe: "unsafe", incomplete: "incomplete evidence",
  uncertain: "uncertain", unavailable: "no reviewer in time", locked: "assignment locked", "needs-owner": "needs your answer", pending: "another call waits",
};
const classLabels: Record<string, string> = {
  "production-or-staging": "production or staging", credentials: "credentials", money: "money",
  "destructive-outside-workspace": "destructive outside the workspace", "global-or-account-settings": "global or account settings",
};
const deliveryLabels: Record<string, string> = { intent: "Delivery started", receipt: "Delivered", refusal: "Refused before sending", uncertain: "Delivery uncertain", stale: "Request had changed" };
const rejectStates: Record<string, string> = { open: "Open for its task", reopened: "Reopened by you", closed: "Closed with its task or direction" };
const spans: Record<Exclude<Filters["since"], "">, number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 604_800_000 };
const when = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
const sessionLink = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const shellWord = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function verdictWords(entry: Pick<DecisionEntry, "verdict" | "code" | "interruptClass">) {
  if (entry.verdict === "allow") return "Allowed";
  if (entry.verdict === "owner") return entry.interruptClass ? `Sent to you (${classLabels[entry.interruptClass] ?? entry.interruptClass})` : "Sent to you";
  return `Rejected (${codeLabels[entry.code ?? ""] ?? entry.code ?? "reason unavailable"})`;
}
function VerdictState({ entry }: { entry: Pick<DecisionEntry, "verdict" | "code" | "interruptClass"> }) {
  return <span className={`permission-verdict ${entry.verdict}`}>{verdictWords(entry)}</span>;
}

function logPath(filters: Filters, before?: string) {
  const params = new URLSearchParams();
  if (filters.rejected) params.set("rejected", "1");
  if (filters.raised) params.set("raised", "1");
  if (filters.workspace) params.set("workspace", filters.workspace);
  if (filters.since) params.set("since", new Date(Date.now() - spans[filters.since]).toISOString());
  if (before) params.set("before", before);
  const query = params.toString();
  return `/permissions/log${query ? `?${query}` : ""}`;
}

function olderErrorMessage(failure: unknown) {
  const detail = failure instanceof Error ? failure.message.trim() : "";
  return detail ? `Could not load older decisions: ${detail}` : "Could not load older decisions.";
}

export function PermissionPicker({ selected, onSelect, onOverview }: { selected: string | null; onSelect: (id: string) => void; onOverview: () => void }) {
  const api = useApi();
  const [filters, setFilters] = useState<Filters>({ rejected: false, raised: false, workspace: "", since: "" });
  const [entries, setEntries] = useState<DecisionEntry[] | null>(null);
  const [older, setOlder] = useState<DecisionEntry[]>([]);
  const [next, setNext] = useState<string | undefined>();
  const [workspaces, setWorkspaces] = useState<Status["workspaces"]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState("");
  const olderEpoch = useRef(0);
  const identity = JSON.stringify(filters);
  useEffect(() => {
    olderEpoch.current += 1;
    setEntries(null);
    setOlder([]);
    setNext(undefined);
    setLoadingOlder(false);
    setOlderError("");
    return () => { olderEpoch.current += 1; };
  }, [identity]);
  const view = useLiveRefresh(async current => {
    const page = await api<{ entries: DecisionEntry[]; next?: string }>(logPath(filters));
    if (current()) {
      setEntries(page.entries);
      setNext(previous => older.length ? previous : page.next);
      if (!page.next && !older.length) setOlderError("");
    }
    return 15000;
  }, 15000, identity);
  useLiveRefresh(async current => {
    const status = await api<Status>("/permissions/status");
    if (current()) setWorkspaces(status.workspaces);
    return 60000;
  }, 60000, "permission-workspaces");
  async function showOlder() {
    if (!next || loadingOlder) return;
    const epoch = olderEpoch.current;
    setLoadingOlder(true);
    setOlderError("");
    try {
      const page = await api<{ entries: DecisionEntry[]; next?: string }>(logPath(filters, next));
      if (olderEpoch.current !== epoch) return;
      setOlder(previous => [...previous, ...page.entries]);
      setNext(page.next);
    } catch (failure) {
      if (olderEpoch.current !== epoch) return;
      setOlderError(olderErrorMessage(failure));
    } finally {
      if (olderEpoch.current === epoch) setLoadingOlder(false);
    }
  }
  const seen = new Set<string>();
  const rows = [...(entries ?? []), ...older].filter(entry => !seen.has(entry.id) && Boolean(seen.add(entry.id)));
  const toggle = (key: "rejected" | "raised") => setFilters(previous => ({ ...previous, [key]: !previous[key] }));
  return <>
    <div className="rail-heading">
      <h2>Permission decisions</h2>
      <button className={selected ? "text-button" : "text-button permission-overview-link"} onClick={onOverview}>Overview</button>
    </div>
    <div className="session-filters permission-filter-tabs" role="group" aria-label="Filter decisions">
      <button aria-pressed={!filters.rejected && !filters.raised} onClick={() => setFilters(previous => ({ ...previous, rejected: false, raised: false }))}>All</button>
      <button aria-pressed={filters.rejected} onClick={() => toggle("rejected")}>Rejected</button>
      <button aria-pressed={filters.raised} title="Requests a rule sent to a strong reviewer" onClick={() => toggle("raised")}>Raised</button>
    </div>
    <div className="permission-filter-fields">
      <label htmlFor="permission-workspace">Workspace
        <select id="permission-workspace" value={filters.workspace} onChange={event => setFilters(previous => ({ ...previous, workspace: event.target.value }))}>
          <option value="">All</option>
          {workspaces.map(workspace => <option key={workspace.workspaceId} value={workspace.workspaceId}>{workspace.name}</option>)}
        </select>
      </label>
      <label htmlFor="permission-since">Time
        <select id="permission-since" value={filters.since} onChange={event => setFilters(previous => ({ ...previous, since: event.target.value as Filters["since"] }))}>
          <option value="">Any time</option><option value="1h">Last hour</option><option value="24h">Last 24h</option><option value="7d">Last 7 days</option>
        </select>
      </label>
    </div>
    <nav className="session-list permission-picker" aria-label="Permission decisions">
      {entries && view.stale && <p className="rail-empty" role="status">This list may be out of date.</p>}
      {rows.map(entry => <button key={entry.id} className={"session-row " + (selected === entry.id ? "selected" : "")} aria-current={selected === entry.id ? "page" : undefined} onClick={() => onSelect(entry.id)}>
        <strong className="permission-action">{entry.action.summary || entry.action.tool}</strong>
        <div className="row-meta"><VerdictState entry={entry} /><time dateTime={entry.at} title={when(entry.at)}>{ago(entry.at)}</time></div>
        <div className="row-meta permission-origin"><span>{entry.workspaceName ?? entry.workspaceId}</span><code title={entry.id}>{entry.id.slice(0, 8)}</code></div>
        {(entry.marks.length > 0 || entry.rateFlagged) && <div className="row-meta permission-exceptions">
          {entry.marks.length > 0 && <span>Marked wrong</span>}{entry.rateFlagged && <span>Above usual rate</span>}
        </div>}
      </button>)}
      {next && entries && <button className="text-button permission-older" disabled={loadingOlder} aria-busy={loadingOlder} onClick={() => void showOlder()}>{loadingOlder && <RefreshCw className="is-refreshing" size={14} />}Show older decisions</button>}
      {next && entries && olderError && <p className="error permission-older-error" role="alert">{olderError}</p>}
      {!rows.length && <p className="rail-empty" role="status">{entries ? (filters.rejected || filters.raised || filters.workspace || filters.since ? "No decisions match these filters." : "No decisions yet.") : view.failed ? "The decision log is unavailable." : "Loading decisions…"}</p>}
    </nav>
  </>;
}

export function PermissionOverview({ onSelect }: { onSelect: (id: string) => void }) {
  const api = useApi();
  const [status, setStatus] = useState<Status | "denied" | null>(null);
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const statusView = useLiveRefresh(async current => {
    try {
      const result = await api<Status>("/permissions/status");
      if (current()) setStatus(result);
    } catch (error) {
      if (isRemoteDenied(error)) {
        if (current()) setStatus("denied");
        return;
      }
      if (current() && error instanceof ApiError && error.status === 403) setStatus(null);
      throw error;
    }
  }, 30000, "permission-overview-status");
  const candidatesView = useLiveRefresh(async current => {
    const result = await api<{ candidates: Candidate[] }>("/permissions/candidates?limit=20");
    if (current()) setCandidates(result.candidates);
  }, 30000, "permission-overview-candidates");

  return <div className="team-page permission-page">
    <h1>Permission decisions</h1>
    {status === "denied" ? <p className="quiet" role="status">This remote connection does not provide rates or flags.</p> : status ? <>
      {status.agent === "inactive" && <p className="team-notice" role="status">The permission agent is inactive on this host.</p>}
      {statusView.stale && <p className="quiet" role="status">Rates and flags may be out of date.</p>}
      <DecisionRates status={status} />
    </> : <p className="quiet" role="status">{statusView.failed ? "Decision rates and flags are unavailable." : "Loading decision rates…"}</p>}
    <section className="team-section">
      <h2>Replay suggestions</h2>
      {candidates && candidatesView.stale && <p className="quiet" role="status">Replay suggestions may be out of date.</p>}
      {candidates?.length ? candidates.map(({ decisionId, decision, sources, label }) =>
        <button key={decisionId} className="permission-case" onClick={() => onSelect(decisionId)}>
          <strong className="permission-action">{decision.action.summary || decision.action.tool}</strong>
          <span className="permission-case-meta">
            <VerdictState entry={decision} />
            <span>{sources.map(source => source === "reopened" ? "Reopened" : "Marked wrong").join(", ")}</span>
            <span>{label === "should-allow" ? "Should allow" : label === "should-reject" ? "Should reject" : label}</span>
          </span>
        </button>
      ) : <p className="quiet" role="status">{candidates ? "No replay suggestions." : candidatesView.failed ? "Replay suggestions are unavailable." : "Loading replay suggestions…"}</p>}
    </section>
  </div>;
}

function DecisionRates({ status }: { status: Status }) {
  const { rates, rateFlags, workspaces } = status;
  return <>
    {rates ? <table className="permission-rates" aria-label="Decision rates">
      <thead><tr><th scope="col">Outcome</th><th scope="col">Last hour</th><th scope="col">Last 24 hours</th></tr></thead>
      <tbody>
        <tr><th scope="row">Total</th><td>{rates.lastHour.decisions}</td><td>{rates.lastDay.decisions}</td></tr>
        <tr><th scope="row">Allowed</th><td>{rates.lastHour.byVerdict.allow}</td><td>{rates.lastDay.byVerdict.allow}</td></tr>
        <tr><th scope="row">Rejected</th><td>{rates.lastHour.byVerdict.reject}</td><td>{rates.lastDay.byVerdict.reject}</td></tr>
        <tr><th scope="row">Sent to you</th><td>{rates.lastHour.byVerdict.owner}</td><td>{rates.lastDay.byVerdict.owner}</td></tr>
        {(rates.lastHour.replays > 0 || rates.lastDay.replays > 0) && <tr><th scope="row">Replayed <small>(of total)</small></th><td>{rates.lastHour.replays}</td><td>{rates.lastDay.replays}</td></tr>}
      </tbody>
    </table> : <p className="quiet" role="status">Decision rates are unavailable.</p>}
    <section className="team-section">
      <h2>Flagged sessions</h2>
      {rateFlags?.length ? <ul className="permission-flags">{rateFlags.map(flag =>
        <li key={flag.workspaceId + "/" + flag.sessionId}>
          <div><strong>{workspaces.find(workspace => workspace.workspaceId === flag.workspaceId)?.name ?? flag.workspaceId}</strong> <code>{flag.sessionId}</code></div>
          <span>{flag.lastHour} decisions in the last hour</span>
          <span className="quiet">Threshold {flag.threshold}</span>
        </li>
      )}</ul> : <p className="quiet" role="status">{rateFlags ? "No sessions flagged in the last hour." : "Rate flags are unavailable."}</p>}
      <details className="permission-explanation"><summary>How flags work</summary>
        <p className="form-note">The hourly count must exceed both 20 decisions and three times the usual rate. The usual rate is the workspace's median hourly count per session over the previous seven days. Flags do not pause work.</p>
      </details>
    </section>
  </>;
}

export function PermissionDetail({ id, me, openSession, onSelect }: { id: string; me: Me; openSession: (id: string) => void; onSelect: (id: string) => void }) {
  const api = useApi();
  const [entry, setEntry] = useState<DecisionEntry | null>(null);
  const [error, setError] = useState("");
  const view = useLiveRefresh(async current => {
    try { const result = await api<{ entry: DecisionEntry }>(`/permissions/decisions/${encodeURIComponent(id)}`); if (current()) { setEntry(result.entry); setError(""); } }
    catch (failure) { if (current()) setError(failure instanceof ApiError && failure.status === 404 ? "No decision has this id." : (failure as Error).message); throw failure; }
    return 15000;
  }, 15000, id);
  if (!entry) return <div className="team-page"><h1>Permission decision</h1><p role="status">{error || "Loading decision…"}</p>{error && <button className="text-button" onClick={view.refresh}><RefreshCw size={15} />Try again</button>}</div>;
  const workspace = entry.workspaceName ?? entry.workspaceId;
  const project = entry.projectName ?? entry.projectId;
  const linkedSession = sessionLink.test(entry.sessionId);
  const { tool, summary } = entry.action;
  return <div className="team-page permission-detail">
    <header>
      <div className="permission-detail-meta">
        <VerdictState entry={entry} />
        {entry.rejectState && <span>{rejectStates[entry.rejectState]}</span>}
        <time dateTime={entry.at}>{when(entry.at)}</time>
        <button className="icon-button" aria-label="Refresh decision" title="Refresh decision" disabled={view.refreshing} onClick={view.refresh} aria-busy={view.refreshing}>
          <RefreshCw className={view.refreshing ? "is-refreshing" : ""} size={16} />
        </button>
      </div>
      <h1 className="permission-action">{summary || tool}</h1>
      <div className="permission-origin">
        <span>{workspace}{project !== workspace && ` / ${project}`}</span>
        {summary && summary !== tool && <code>{tool}</code>}
        {linkedSession
          ? <button className="text-button permission-inline" onClick={() => openSession(entry.sessionId)}>Open session <code>{entry.sessionId.slice(0, 8)}</code></button>
          : <span>Session <code>{entry.sessionId}</code></span>}
      </div>
    </header>
    {view.stale && <p className="team-notice" role="status">This decision may be out of date.</p>}
    {entry.rateFlagged && <p className="team-notice" role="status">This session exceeds the usual decision rate for its workspace.</p>}
    {entry.note && <section className="team-section">
      <h2>Reviewer note</h2>
      <p className="team-prose">{entry.note}</p>
      <p className="form-note">Only you see this note. No agent receives it.</p>
    </section>}
    <section className="team-section">
      <h2>Delivery</h2>
      {entry.deliveries.length ? <ol className="permission-deliveries">{entry.deliveries.map(event =>
        <li key={event.seq}>
          <time dateTime={event.at}>{when(event.at)}</time>
          <div>{deliveryLabels[event.kind] ?? event.kind}{event.detail && <p className="quiet">{event.detail}</p>}</div>
        </li>
      )}</ol> : <p className="quiet">No delivery recorded.</p>}
    </section>
    <section className="team-section">
      <h2>Review</h2>
      <dl className="team-output">
        <dt>Requested by</dt><dd>{entry.provider}{entry.family && entry.family !== entry.provider && ` (${entry.family})`}{entry.role && `, ${entry.role}`}</dd>
        <dt>Host rules</dt><dd>{entry.rules.length ? entry.rules.map(rule => <code key={rule} className="permission-rule">{rule}</code>) : "None matched"}</dd>
        <dt>Reviewers</dt><dd>{entry.tiers.length ? <ol className="permission-tiers">{entry.tiers.map((tier, index) =>
          <li key={index}>
            <span>{tier.tier === "strong" ? "Strong" : "Light"} ({tier.family})</span>
            <code>{tier.profileId}</code>
            <span>{seconds(Date.parse(tier.endedAt) - Date.parse(tier.startedAt))}</span>
          </li>
        )}</ol> : entry.replayOf ? "Replayed a previous decision" : "No model review"}</dd>
        {entry.durationMs !== null && <><dt>Review time</dt><dd>{seconds(entry.durationMs)}</dd></>}
        {entry.replayOf && <><dt>Replayed from</dt><dd><button className="text-button permission-inline" onClick={() => onSelect(entry.replayOf!)}><code>{entry.replayOf}</code></button></dd></>}
        {entry.repeats && <><dt>Repeats</dt><dd><button className="text-button permission-inline" onClick={() => onSelect(entry.repeats!)}><code>{entry.repeats}</code></button></dd></>}
        {entry.controls.map((control, index) => <div key={index} className="permission-control">
          <dt>{control.kind === "reopen" ? "Reopened" : "Closed"}</dt>
          <dd><time dateTime={control.at}>{when(control.at)}</time>{control.reason && ` (${control.reason.replaceAll("-", " ")})`}</dd>
        </div>)}
      </dl>
    </section>
    {entry.marks.length > 0 && <section className="team-section">
      <h2>Your marks</h2>
      {entry.marks.map(mark => <div className="permission-mark-record" key={mark.requestId}>
        <small>Marked {mark.label} <time dateTime={mark.at}>{when(mark.at)}</time></small>
        <p className="team-prose">{mark.note}</p>
      </div>)}
    </section>}
    {me.role === "owner" && <MarkForm key={entry.id} entry={entry} marked={view.refresh} />}
    <details className="permission-record">
      <summary>Record details</summary>
      <dl className="team-output">
        <dt>Decision ID</dt><dd><code>{entry.id}</code></dd>
        {linkedSession && <><dt>Session ID</dt><dd><code>{entry.sessionId}</code></dd></>}
        <dt>Task ID</dt><dd><code>{entry.taskId}</code></dd>
        <dt>Assignment</dt><dd><code>{entry.assignment}</code></dd>
        <dt>Evidence hash</dt><dd><code>{entry.evidenceHash}</code></dd>
      </dl>
    </details>
  </div>;
}

function MarkForm({ entry, marked }: { entry: DecisionEntry; marked: () => void }) {
  const api = useApi(), machines = useMachines(), key = machines.active.id + "/" + entry.id;
  const request = markRequests.use(key), pending = request.pending;
  const [note, setNote] = useState(pending?.note ?? "");
  const [cliOnly, setCliOnly] = useState(cliOnlyMachines.has(machines.active.id));
  const [busy, setBusy] = useState(false), [copied, setCopied] = useState(false), [open, setOpen] = useState(Boolean(pending));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const command = `infinite permissions mark ${shellWord(entry.id)} --wrong --note ${shellWord(note.trim() || "WHY IT WAS WRONG")}`;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || cliOnly || (!pending && !note.trim())) return;
    const body = pending ?? markRequests.begin(key, { requestId: crypto.randomUUID(), decisionId: entry.id, label: "wrong", note: note.trim() });
    if (inFlight.has(body.requestId)) return;
    inFlight.add(body.requestId); setBusy(true);
    try {
      const result = await api<{ mark: Mark }>("/permissions/marks", body);
      if (markRequests.complete(key, body.requestId, { at: result.mark.at }, "Mark saved. The decision is unchanged.") && mounted.current) { setNote(""); marked(); }
    } catch (failure) {
      const status = failure instanceof ApiError ? failure.status : 0;
      if (status === 403) { markRequests.fail(key, body.requestId, "", true); cliOnlyMachines.add(machines.active.id); if (mounted.current) setCliOnly(true); }
      else markRequests.fail(key, body.requestId, (failure as Error).message + (status >= 400 && status < 500 ? "" : " Delivery is unconfirmed. Retry keeps the same request."), status >= 400 && status < 500);
    } finally { inFlight.delete(body.requestId); if (mounted.current) setBusy(false); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(command); setCopied(true); setTimeout(() => mounted.current && setCopied(false), 2000); }
    catch { setCopied(false); }
  }
  return <details className="goal-outcome-form permission-mark" open={open} onToggle={event => setOpen(event.currentTarget.open)}><summary>Mark this decision wrong</summary>
    <form onSubmit={submit}><fieldset disabled={busy || Boolean(pending)}>
      <label htmlFor="permission-mark-note">Why was it wrong?</label>
      <textarea id="permission-mark-note" rows={3} maxLength={2000} required value={pending?.note ?? note} onChange={event => setNote(event.target.value)} />
    </fieldset>
      <p className="form-note">Marking a decision adds it to your replay suggestions. It leaves the decision, replays and locks unchanged.</p>
      {cliOnly ? <div className="permission-cli"><p className="form-note">Marking requires a paired owner device. Use the phone app or run this command on a paired machine.</p>
        <pre className="permission-command"><code>{command}</code></pre>
        <button type="button" className="text-button" onClick={() => void copy()}><Copy size={14} />{copied ? "Copied" : "Copy command"}</button></div>
        : <button className="primary stable-action" aria-busy={busy} disabled={busy || (!pending && !note.trim())}>{busy && <RefreshCw className="is-refreshing" size={16} />}{pending ? "Retry same request" : "Mark wrong"}</button>}
      {!busy && request.message && <p className={request.result ? "form-note" : "error"} role={request.result ? "status" : "alert"}>{request.message}{request.result && <button type="button" className="team-notice-dismiss" aria-label="Dismiss notice" onClick={() => markRequests.clear(key)}><X size={15} /></button>}</p>}
    </form></details>;
}
