import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import {
  useApi, ago, ApiError, createSession, names, pendingLabel, providerAccounts, sourceLabel,
  type CreateSessionInput, type EffortLevel, type ExecutionLocation, type Me, type ProjectDetail,
  type ProjectSourceStatus, type ProjectSyncStatus, type ProviderAccountsResponse, type QuotaSnapshot,
} from "./api";
import { creations } from "./requests";
import { MachinePicker, useMachines } from "./machines";
import { DictationNotice, MicButton, useDictation } from "./dictation";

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

export function Create({
  me,
  done,
  connected,
}: {
  me: Me;
  done: (id: string) => void;
  connected: boolean;
}) {
  const api = useApi();
  const machines = useMachines();
  const machine = machines.active.id;
  const creation = creations.use(machine);
  const request = creation.pending;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [backend, setBackend] = useState<"infinite" | "cmux">(request?.backend ?? "infinite");
  const providers = me.backendProviders?.[backend] ?? (backend === "infinite" ? me.providers : []);
  const [provider, setProvider] = useState(request?.provider ?? (providers.includes("demo") ? "demo" : providers[0]));
  const [projectId, setProjectId] = useState(request?.projectId ?? me.projects[0]?.id);
  const [accountId, setAccountId] = useState<string | undefined>(undefined);
  const [providerInstanceId, setProviderInstanceId] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<EffortLevel | "">("");
  const [executionLocation, setExecutionLocation] = useState<ExecutionLocation>("cloud");
  const [accountsData, setAccountsData] = useState<ProviderAccountsResponse | null>(null);
  const [title, setTitle] = useState(request?.title ?? "");
  const [prompt, setPrompt] = useState(request?.prompt ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const promptDictation = useDictation({ me, value: prompt, onChange: setPrompt, maxLength: 24000, disabled: busy || Boolean(request) || me.role !== "owner" });
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [applying, setApplying] = useState(false);
  const [syncError, setSyncError] = useState<{ projectId: string; message: string } | null>(null);
  const [refreshingSource, setRefreshingSource] = useState(false);
  const [sourceError, setSourceError] = useState<{ projectId: string; message: string } | null>(null);
  const [syncNotice, setSyncNotice] = useState("");
  const syncSeen = useRef<{ projectId?: string; pending?: string; applied?: string }>({});
  const syncs = me.environment === "cloud";
  useEffect(() => {
    let active = true;
    providerAccounts(api)
      .then(data => { if (active) setAccountsData(data); })
      .catch(err => { if (active && isEndpointUnsupported(err)) setAccountsData(null); });
    return () => { active = false; };
  }, [api]);
  const selectedProjectInfo = me.projects.find(item => item.id === projectId);
  const authorizedAccounts = selectedProjectInfo?.authorizedAccounts;
  const accountById = new Map((accountsData?.accounts ?? []).map(item => [item.id, item]));
  const isCmux = backend === "cmux";
  const eligibleAccounts = (accountsData?.accounts ?? []).filter(
    item => item.enabled && item.provider === provider && (!authorizedAccounts || authorizedAccounts.includes(item.id)),
  );
  const eligibleInstances = isCmux
    ? []
    : (accountsData?.instances ?? []).filter(
        item => item.enabled
          && item.provider === provider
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
  const hasProviderSubscriptions = Boolean(accountsData?.accounts.some(item => item.enabled && item.provider === provider));
  const unauthorizedSubscriptions = Boolean(
    authorizedAccounts && hasProviderSubscriptions && eligibleAccounts.length === 0 && eligibleInstances.length === 0,
  );
  const quotaSummaryText = selectedQuotaPool
    ? `${selectedQuotaPool.label} · ${selectedQuotaPool.status}${selectedQuotaPool.windows.length
      ? ` · ${selectedQuotaPool.windows.map(w => `${w.label} ${Math.round(w.remainingPercent)}% left`).join(" · ")}`
      : ""} · ${selectedQuotaPool.source}`
    : "";
  const spriteAllowed = !isCmux && Boolean(me.soloSprites?.enabled);
  useEffect(() => {
    if (!project) return;
    const waiting = project.sync.pendingGeneration;
    const pending = waiting ? `${waiting.id}:${waiting.reason}` : undefined, applied = project.sync.appliedManifest;
    const before = syncSeen.current;
    syncSeen.current = { projectId: project.id, pending, applied };
    if (before.projectId !== project.id) return;
    if (waiting && pending !== before.pending) setSyncNotice(`Laptop changes pending: ${pendingLabel(waiting)}.`);
    else if (applied && applied !== before.applied) setSyncNotice("Laptop changes applied.");
  }, [project]);
  useEffect(() => {
    setProject(null);
    setSyncError(null);
    setSourceError(null);
    setSyncNotice("");
    if (!projectId || !syncs) return;
    let active = true, generation = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    const load = () => {
      const started = generation;
      const current = () => active && started === generation;
      api<ProjectDetail>(`/projects/${projectId}`).then(detail => { if (current()) setProject(previous => JSON.stringify(previous) === JSON.stringify(detail) ? previous : detail); }).catch(() => { if (current()) setProject(null); });
    };
    const schedule = () => {
      generation++;
      clearInterval(timer);
      timer = undefined;
      if (document.visibilityState === "hidden") return;
      load();
      timer = setInterval(load, 5000);
    };
    document.addEventListener("visibilitychange", schedule);
    schedule();
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [api, projectId, syncs]);
  async function applyPending(force: boolean) {
    const id = projectId;
    if (!id || applying) return;
    if (force && !window.confirm("Replace the cloud copy of this workspace with the laptop's latest sync? Changes made in the cloud since the last apply will be discarded.")) return;
    setApplying(true);
    setSyncError(null);
    try {
      const sync = await api<ProjectSyncStatus>(`/projects/${id}/sync/apply`, force ? { force } : {});
      if (mounted.current) setProject(previous => previous?.id === id ? { ...previous, sync } : previous);
    } catch (error) { if (mounted.current) setSyncError({ projectId: id, message: (error as Error).message }); }
    finally { if (mounted.current) setApplying(false); }
  }
  async function refreshSource() {
    const id = projectId;
    if (!id || refreshingSource) return;
    setRefreshingSource(true);
    setSourceError(null);
    try {
      const source = await api<ProjectSourceStatus>(`/projects/${id}/source/refresh`, {});
      if (mounted.current) setProject(previous => previous?.id === id ? { ...previous, source } : previous);
    } catch (error) { if (mounted.current) setSourceError({ projectId: id, message: (error as Error).message }); }
    finally { if (mounted.current) setRefreshingSource(false); }
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !connected || me.role !== "owner" || !provider || !projectId) return;
    if (!request && !title.trim()) { setError("Enter a session name."); return; }
    setBusy(true);
    setError("");
    const nextAccountId = isCmux
      ? (selectedAccount?.id ?? accountId)
      : (selectedAccount?.id ?? selectedInstance?.accountId ?? accountId);
    const nextInstanceId = isCmux ? undefined : (selectedInstance?.id ?? providerInstanceId);
    const body = creations.begin(machine, {
      requestId: crypto.randomUUID(),
      backend,
      provider,
      projectId,
      title: title.trim(),
      prompt,
    });
    const sessionInput: CreateSessionInput = {
      ...body,
      ...(nextAccountId ? { accountId: nextAccountId } : {}),
      ...(nextInstanceId ? { providerInstanceId: nextInstanceId } : {}),
      ...(!isCmux && effort ? { effort } : {}),
      ...(spriteAllowed && executionLocation === "sprite" ? { executionLocation: "sprite" } : {}),
    };
    try {
      const session = await createSession(sessionInput, api);
      const settled = creations.complete(machine, body.requestId, { id: session.id });
      if (settled && mounted.current) done(session.id);
    } catch (error) {
      creations.fail(machine, body.requestId, (error as Error).message, error instanceof ApiError && error.status === 400 && error.code === "invalid-create");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <div className="create content">
      <h1>Start something.</h1>
      <p className="intro">Create a session on {me.machine?.label || machines.active.label}.</p>
      <MachinePicker />
      {me.role !== "owner" && <p className="error">An owner key is required to create sessions.</p>}
      {creation.result && <p role="status">Session created. <button className="text-button" onClick={() => done(creation.result!.id)}>Open created session</button></p>}
      <form onSubmit={submit}>
        <fieldset disabled={busy || Boolean(request)}>
          <label htmlFor="backend">Session host</label>
          <select id="backend" value={backend} onChange={event => {
            const next = event.target.value as "infinite" | "cmux";
            setBackend(next);
            setProvider((me.backendProviders?.[next] ?? (next === "infinite" ? me.providers : []))[0]);
            setAccountId(undefined);
            setProviderInstanceId(undefined);
            if (next === "cmux") {
              setEffort("");
              setExecutionLocation("cloud");
            }
          }}>{(me.backends ?? ["infinite"]).map(value => <option key={value} value={value}>{value === "cmux" ? "cmux" : "Infinite"}</option>)}</select>
          <label htmlFor="provider">Agent</label>
          <select
            id="provider"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
              setAccountId(undefined);
              setProviderInstanceId(undefined);
            }}
          >
            {providers.map((p) => (
              <option key={p} value={p}>
                {names[p]}
              </option>
            ))}
          </select>
          <label htmlFor="project">Workspace</label>
          <select
            id="project"
            value={projectId}
            onChange={(e) => {
              setProjectId(e.target.value);
              setAccountId(undefined);
              setProviderInstanceId(undefined);
            }}
          >
            {me.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {(eligibleInstances.length > 0 || eligibleAccounts.length > 0) && (
            <>
              <label htmlFor="subscription-account">Subscription account</label>
              {eligibleInstances.length > 0 ? (
                <select
                  id="subscription-account"
                  value={selectedInstance?.id ?? ""}
                  onChange={(e) => {
                    const inst = eligibleInstances.find(item => item.id === e.target.value);
                    setProviderInstanceId(inst?.id);
                    setAccountId(inst?.accountId);
                  }}
                >
                  {eligibleInstances.map(inst => {
                    const account = accountById.get(inst.accountId);
                    const label = eligibleAccounts.length > 1 && account && account.label !== inst.label
                      ? `${inst.label} (${account.label})`
                      : inst.label;
                    return <option key={inst.id} value={inst.id}>{label}</option>;
                  })}
                </select>
              ) : (
                <select
                  id="subscription-account"
                  value={selectedAccount?.id ?? ""}
                  onChange={(e) => {
                    setAccountId(e.target.value || undefined);
                    setProviderInstanceId(undefined);
                  }}
                >
                  {eligibleAccounts.map(acc => <option key={acc.id} value={acc.id}>{acc.label}</option>)}
                </select>
              )}
            </>
          )}
          {quotaSummaryText && <p className="quiet">{quotaSummaryText}</p>}
          {unauthorizedSubscriptions && <p className="error">No authorized subscription accounts are allowed for this project.</p>}
          {!isCmux && (
            <>
              <label htmlFor="effort">Effort <span className="quiet">(optional)</span></label>
              <select
                id="effort"
                value={effort}
                onChange={(e) => setEffort((e.target.value || "") as EffortLevel | "")}
              >
                <option value="">Default</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
              </select>
            </>
          )}
          {spriteAllowed && (
            <label htmlFor="sprite-sandbox" style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 18 }}>
              <input
                id="sprite-sandbox"
                type="checkbox"
                checked={executionLocation === "sprite"}
                onChange={(e) => setExecutionLocation(e.target.checked ? "sprite" : "cloud")}
                style={{ width: "auto", minHeight: "auto", margin: 0 }}
              />
              <span>
                Run in Sprite sandbox{" "}
                <span className="quiet">(isolated sandbox · sleeps at $0/hr idle · :8080 preview)</span>
              </span>
            </label>
          )}
          {spriteAllowed && executionLocation === "sprite" && me.soloSprites?.budget && !me.soloSprites.budget.admissionAllowed && (
            <p className="error" role="status">
              Sprite admission held: {me.soloSprites.budget.holdReason ?? "budget cap reached"}.
            </p>
          )}
          {syncs && <p className="sr-only" role="status">{syncNotice}</p>}
          {syncs && project?.source?.mode === "github" && (
            <p className="quiet sync-status">
              {sourceLabel(project.source)}{" "}
              {me.role === "owner" && <button type="button" className="text-button stable-action" aria-busy={refreshingSource} disabled={refreshingSource || !connected} onClick={() => void refreshSource()}>
                {refreshingSource ? "Refreshing…" : "Refresh from GitHub"}</button>}
            </p>
          )}
          {syncs && sourceError?.projectId === projectId && !refreshingSource && <p className="error" role="alert">{sourceError.message}</p>}
          {syncs && project && project.source?.mode !== "github" && (
            <p className="quiet sync-status">
              Synced from laptop {ago(project.sync.lastSyncedAt)} · applied {ago(project.sync.appliedAt)}
              {project.sync.pendingGeneration && <> · pending: {pendingLabel(project.sync.pendingGeneration)}{" "}
                {me.role === "owner" && <button type="button" className="text-button stable-action" aria-busy={applying} disabled={applying || !connected} onClick={() => void applyPending(project.sync.pendingGeneration!.reason === "cloud-changed")}>
                  {applying ? "Applying…" : project.sync.pendingGeneration.reason === "cloud-changed" ? "Replace cloud files" : "Apply now"}</button>}</>}
            </p>
          )}
          {syncs && syncError?.projectId === projectId && !applying && <p className="error" role="alert">{syncError.message}</p>}
          <label htmlFor="title">Session name</label>
          <input
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What are you working on?"
            required
            maxLength={100}
          />
          <label htmlFor="prompt">
            First request <span className="quiet">(optional)</span>
          </label>
          <div className="dictation-field"><div className="dictation-field-control"><textarea
            id="prompt"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={5}
            placeholder="Give the agent an outcome and useful context…"
            maxLength={24000}
          /><MicButton dictation={promptDictation} /></div><DictationNotice dictation={promptDictation} /></div>
        </fieldset>
        <p className="form-note">
          {provider === "demo"
            ? "Rehearsal is a local test process. It does not call an AI model."
            : "The agent uses the account and permissions configured on the host. A permission prompt can pause work until you respond."}
        </p>
        {!busy && (error || creation.message) && <p className="error" role="alert">{error || creation.message}{!error && request ? " Retry will use the same creation request." : ""}</p>}
        <button className="primary stable-action" aria-busy={busy} disabled={busy || !connected || me.role !== "owner" || !provider || !projectId || !title.trim()}>
          {busy && <RefreshCw className="is-refreshing" size={16} />}{request
              ? "Retry same request"
              : "Start session"}
          <ArrowUpRight size={18} />
        </button>
      </form>
    </div>
  );
}
