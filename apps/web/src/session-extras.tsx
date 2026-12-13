import { useCallback, useEffect, useRef, useState } from "react";
import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import { RefreshCw } from "lucide-react";
import {
  ApiError, conversationSnapshot, createFollowUp, deleteFollowUp, getThread, isControlRefusal,
  isMissionManaged, listFollowUps, moveSession, moveThread, names, providerAccounts, sleepSprite, switchThread,
  updateFollowUp, useApi, utf8ByteLength, wakeSprite, type ChatMessage, type ComposerQuoteChip, type EffortLevel,
  type ExecutionLocation, type FollowUpItem, type FollowUpMode, type FollowUpQueueState, type Me,
  type MessagesPage, type PendingConversationRequest, type ProjectFile, type ProviderAccountsResponse,
  type Session, type Thread, type ThreadMovePackage, type ThreadMoveReceipt,
} from "./api";
import { useMachines } from "./machines";
import { lifecycles } from "./requests";
import { safePreviewUrl } from "./swarm/model";
import { WaveP2SessionTools, type WaveP2Drawer } from "./wave-p2-session";

function pendingRequestKindLabel(req: PendingConversationRequest): string {
  if (req.destructive) return "Destructive request";
  if (req.kind === "permission") return "Approval needed";
  if (req.kind === "question") return "Question";
  if (req.kind === "elicitation") return "Input needed";
  if (req.kind === "yes-no") return "Confirmation";
  return "Decision needed";
}

function isSnapshotUnsupported(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith("Unexpected request:")) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  if (record.status === 404) return true;
  if (record.status !== 403) return false;
  const message = typeof record.message === "string" ? record.message : "";
  return record.code === "remote-endpoint-denied"
    || /not available remotely|remote-endpoint-denied|unavailable through remote/i.test(message);
}

const pillStyle = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  padding: "4px 9px",
  borderRadius: 999,
  border: "1px solid var(--rule)",
  background: "var(--paper)",
  fontSize: 11,
  lineHeight: 1.4,
} as const;

const compactFieldStyle = {
  width: "auto",
  minHeight: 34,
  padding: "5px 10px",
  fontSize: 12,
} as const;

const compactBtnStyle = {
  minHeight: 32,
  padding: "4px 10px",
  border: "1px solid var(--rule)",
  borderRadius: 8,
  background: "var(--paper)",
  fontSize: 12,
} as const;

function ThreadControlsStrip({
  sessionId,
  controlId,
  p2Drawer,
  onP2DrawerChange,
  chips,
  onAddChip,
  onRemoveChip,
  onClearChips,
  onRewound,
}: {
  sessionId: string;
  controlId?: string;
  p2Drawer: WaveP2Drawer;
  onP2DrawerChange: (next: WaveP2Drawer) => void;
  chips: ComposerQuoteChip[];
  onAddChip: (chip: ComposerQuoteChip) => void;
  onRemoveChip: (id: string) => void;
  onClearChips: () => void;
  onRewound: () => void;
}) {
  const api = useApi();
  const machines = useMachines();
  const [session, setSession] = useState<Session | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const [accountsData, setAccountsData] = useState<ProviderAccountsResponse | null>(null);
  const [followUpQueue, setFollowUpQueue] = useState<FollowUpQueueState | null>(null);
  const [followUpSupported, setFollowUpSupported] = useState(false);
  const [drawer, setDrawer] = useState<"none" | "switch" | "move" | "followups">("none");
  const [switchProvider, setSwitchProvider] = useState("");
  const [switchAccountId, setSwitchAccountId] = useState("");
  const [switchInstanceId, setSwitchInstanceId] = useState("");
  const [switchModel, setSwitchModel] = useState("");
  const [switchEffort, setSwitchEffort] = useState<EffortLevel | "">("");
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchStatus, setSwitchStatus] = useState("");
  const [moveLocation, setMoveLocation] = useState<ExecutionLocation>("cloud");
  const [moveMachineId, setMoveMachineId] = useState("");
  const [movePrompt, setMovePrompt] = useState("");
  const [moveConfirmArmed, setMoveConfirmArmed] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const [moveReceipt, setMoveReceipt] = useState<{ receipt: ThreadMoveReceipt; targetMachineId?: string; targetLabel?: string } | null>(null);
  const [moveError, setMoveError] = useState("");
  const pendingMoveRef = useRef<{ sessionId: string; targetLocation: ExecutionLocation; targetMachineKey: string; requestId: string; pkg?: ThreadMovePackage } | null>(null);
  const [followUpText, setFollowUpText] = useState("");
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [followUpError, setFollowUpError] = useState("");
  const [editingItem, setEditingItem] = useState<{ id: string; text: string; revision: number } | null>(null);
  const [spriteBusy, setSpriteBusy] = useState(false);

  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  const loadAll = useCallback(async () => {
    const targetId = sessionId;
    let loadedSession: Session | null = null;
    try {
      loadedSession = await api<Session>(`/sessions/${encodeURIComponent(targetId)}`);
      if (activeSessionRef.current !== targetId) return;
      setSession(loadedSession);
    } catch {
      return;
    }
    api<Me>("/me").then(value => { if (activeSessionRef.current === targetId) setMe(value); }).catch(() => {});
    if (loadedSession.threadId) {
      getThread(loadedSession.threadId, api).then(value => { if (activeSessionRef.current === targetId) setThread(value); }).catch(() => {});
    } else {
      setThread(null);
    }
    if (!loadedSession.managedBy && loadedSession.backend !== "cmux") {
      providerAccounts(api)
        .then(value => { if (activeSessionRef.current === targetId) setAccountsData(value); })
        .catch(error => { if (activeSessionRef.current === targetId && isSnapshotUnsupported(error)) setAccountsData(null); });
      listFollowUps(targetId, api)
        .then(queue => {
          if (activeSessionRef.current !== targetId) return;
          setFollowUpQueue(queue);
          setFollowUpSupported(true);
        })
        .catch(error => {
          if (activeSessionRef.current === targetId && isSnapshotUnsupported(error)) setFollowUpSupported(false);
        });
    }
  }, [api, sessionId]);

  useEffect(() => {
    setSession(null);
    setThread(null);
    setFollowUpQueue(null);
    setFollowUpSupported(false);
    setSwitchStatus("");
    setMoveReceipt(null);
    setMoveError("");
    setMoveConfirmArmed(false);
    void loadAll();
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void loadAll();
    }, 4000);
    return () => clearInterval(timer);
  }, [loadAll]);

  if (!session || session.managedBy || session.backend === "cmux") return null;

  const isOwner = me?.role === "owner";
  const canEditFollowUps = Boolean(me && me.role !== "viewer");
  const isSprite = (session.execution?.location ?? session.executionLocation) === "sprite";
  const spriteExec = session.execution?.location === "sprite" ? session.execution : undefined;
  const spriteState = spriteExec?.state ?? "online";
  const spriteSleeping = spriteState === "warm" || spriteState === "cold" || spriteExec?.idleCostPerHourUsd === 0;
  const spriteName = spriteExec?.spriteName ?? session.spriteName;
  const rawPreview = spriteExec?.previewUrl ?? session.spritePreviewUrl;
  const previewUrl = safePreviewUrl(rawPreview);

  const project = me?.projects.find(item => item.id === session.projectId);
  const authorizedAccounts = project?.authorizedAccounts;
  const availableProviders = me?.backendProviders?.infinite ?? me?.providers ?? [session.provider];
  const activeProvider = switchProvider || session.provider;
  const eligibleAccounts = (accountsData?.accounts ?? []).filter(
    account => account.enabled && account.provider === activeProvider && (!authorizedAccounts || authorizedAccounts.includes(account.id)),
  );
  const eligibleInstances = (accountsData?.instances ?? []).filter(
    inst => inst.enabled && inst.provider === activeProvider && (!authorizedAccounts || authorizedAccounts.includes(inst.accountId)),
  );
  const selectedInstance = eligibleInstances.find(inst => inst.id === switchInstanceId) ?? eligibleInstances[0];
  const selectedAccount = eligibleAccounts.find(acc => acc.id === (selectedInstance?.accountId ?? switchAccountId)) ?? eligibleAccounts[0];
  const otherMachines = machines.profiles.filter(profile => profile.id !== machines.active.id && profile.id !== "direct" && profile.connection);
  const selectedMoveMachine = moveMachineId ? otherMachines.find(item => item.id === moveMachineId) : undefined;
  const targetEnvironment = selectedMoveMachine ? (selectedMoveMachine.environment ?? selectedMoveMachine.connection?.environment) : me?.environment;
  const targetAlwaysOn = selectedMoveMachine ? (selectedMoveMachine.alwaysOn !== undefined ? selectedMoveMachine.alwaysOn : selectedMoveMachine.connection?.alwaysOn) : me?.machine?.alwaysOn;
  const canMoveToLaptop = selectedMoveMachine
    ? (targetEnvironment === "local" || targetAlwaysOn === false)
    : me?.environment === "local";
  useEffect(() => {
    if (moveLocation === "laptop" && !canMoveToLaptop) {
      setMoveLocation("cloud");
      setMoveConfirmArmed(false);
    }
  }, [canMoveToLaptop, moveLocation]);
  const queuedItems = (followUpQueue?.items ?? []).filter(item => item.status === "queued");
  const receipts = thread?.receipts ?? [];
  const machinePrefix = machines.active.id === "direct" ? "" : `/machines/${machines.active.id}`;

  async function toggleSpriteSleep() {
    if (!spriteName || !isOwner || spriteBusy) return;
    setSpriteBusy(true);
    try {
      if (spriteState === "warm" || spriteState === "cold") await wakeSprite(spriteName, api);
      else await sleepSprite(spriteName, api);
      await loadAll();
    } catch {}
    finally { setSpriteBusy(false); }
  }

  async function handleSwitch(event: React.FormEvent) {
    event.preventDefault();
    if (!session?.threadId || !isOwner || switchBusy) return;
    setSwitchBusy(true);
    setSwitchStatus("");
    try {
      const response = await switchThread(session.threadId, {
        requestId: crypto.randomUUID(),
        provider: activeProvider,
        ...(selectedAccount ? { accountId: selectedAccount.id } : {}),
        ...(selectedInstance ? { providerInstanceId: selectedInstance.id } : {}),
        ...(switchModel.trim() ? { model: switchModel.trim() } : {}),
        ...(switchEffort ? { effort: switchEffort } : {}),
      }, api);
      setThread(response.thread);
      setSwitchStatus(`${response.receipt.summary} (${response.resumedMode})`);
      if (response.activeSessionId && response.activeSessionId !== sessionId) {
        window.location.hash = `${machinePrefix}/sessions/${response.activeSessionId}/chat`;
      } else {
        await loadAll();
      }
    } catch (error) {
      setSwitchStatus((error as Error).message);
    } finally {
      setSwitchBusy(false);
    }
  }

  async function handleMove() {
    if (!isOwner || moveBusy) return;
    const effectiveLocation: ExecutionLocation = moveLocation === "laptop" && !canMoveToLaptop ? "cloud" : moveLocation;
    if (moveLocation === "laptop" && !canMoveToLaptop) {
      setMoveError("Select a paired laptop machine to move to laptop.");
      return;
    }
    setMoveBusy(true);
    setMoveError("");
    const targetMachine = moveMachineId ? otherMachines.find(item => item.id === moveMachineId) : undefined;
    const targetMachineKey = targetMachine?.id ?? "";
    const resumePrompt = movePrompt.trim() || undefined;
    try {
      if (!targetMachine) {
        const existingPending = pendingMoveRef.current?.sessionId === sessionId
          && pendingMoveRef.current.targetLocation === effectiveLocation
          && pendingMoveRef.current.targetMachineKey === ""
          ? pendingMoveRef.current
          : undefined;
        const departingRequestId = thread?.departing
          && thread.departing.targetLocation === effectiveLocation
          && !thread.departing.targetMachineId
          ? thread.departing.transferId
          : undefined;
        const requestId = existingPending?.requestId ?? departingRequestId ?? crypto.randomUUID();
        pendingMoveRef.current = { sessionId, targetLocation: effectiveLocation, targetMachineKey: "", requestId };
        const receipt = await moveSession(sessionId, {
          requestId,
          targetLocation: effectiveLocation,
          ...(resumePrompt ? { resumePrompt } : {}),
        }, api);
        pendingMoveRef.current = null;
        setMoveReceipt({ receipt });
        setMoveConfirmArmed(false);
        await loadAll();
        return;
      }

      const destMachineId =
        targetMachine.machineId
        ?? targetMachine.connection?.machineId
        ?? targetMachine.connection?.relay?.machineId
        ?? (!targetMachine.unidentified && targetMachine.id !== "direct" ? targetMachine.id : undefined);
      const existingPending = pendingMoveRef.current?.sessionId === sessionId
        && pendingMoveRef.current.targetLocation === effectiveLocation
        && pendingMoveRef.current.targetMachineKey === targetMachineKey
        ? pendingMoveRef.current
        : undefined;
      const departingRequestId = thread?.departing
        && thread.departing.targetLocation === effectiveLocation
        && (thread.departing.targetMachineId ?? "") === (destMachineId ?? "")
        ? thread.departing.transferId
        : undefined;
      const requestId = existingPending?.requestId ?? departingRequestId ?? crypto.randomUUID();
      const attempt = existingPending ?? { sessionId, targetLocation: effectiveLocation, targetMachineKey, requestId };
      pendingMoveRef.current = attempt;
      if (!attempt.pkg) {
        attempt.pkg = await moveSession(sessionId, {
          requestId,
          phase: "prepare",
          targetLocation: effectiveLocation,
          ...(destMachineId ? { targetMachineId: destMachineId } : {}),
          ...(resumePrompt ? { resumePrompt } : {}),
        }, api);
      }
      const receipt = await moveThread(attempt.pkg.sourceThreadId, {
        requestId,
        phase: "accept",
        targetLocation: effectiveLocation,
        package: attempt.pkg,
      }, targetMachine.api);
      pendingMoveRef.current = null;
      setMoveReceipt({ receipt, targetMachineId: targetMachine.id, targetLabel: targetMachine.label });
      setMoveConfirmArmed(false);
      await loadAll();
    } catch (error) {
      setMoveError((error as Error).message);
    } finally {
      setMoveBusy(false);
    }
  }

  async function addFollowUp(mode: FollowUpMode) {
    const trimmed = followUpText.trim();
    if (!trimmed || followUpBusy || !canEditFollowUps) return;
    setFollowUpBusy(true);
    setFollowUpError("");
    try {
      const next = await createFollowUp(sessionId, {
        requestId: crypto.randomUUID(),
        revision: 1,
        text: trimmed,
        mode,
      }, api);
      setFollowUpQueue(next);
      setFollowUpText("");
    } catch (error) {
      setFollowUpError((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function patchItem(item: FollowUpItem, patch: { text?: string; mode?: FollowUpMode; position?: number }) {
    if (followUpBusy || !canEditFollowUps) return;
    setFollowUpBusy(true);
    setFollowUpError("");
    try {
      const next = await updateFollowUp(sessionId, item.id, { revision: item.revision + 1, ...patch }, api);
      setFollowUpQueue(next);
      if (patch.text !== undefined) setEditingItem(null);
    } catch (error) {
      setFollowUpError((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function removeItem(itemId: string) {
    if (followUpBusy || !canEditFollowUps) return;
    setFollowUpBusy(true);
    setFollowUpError("");
    try {
      setFollowUpQueue(await deleteFollowUp(sessionId, itemId, api));
    } catch (error) {
      setFollowUpError((error as Error).message);
    } finally {
      setFollowUpBusy(false);
    }
  }

  const toggleP1Drawer = (target: "switch" | "move" | "followups") => {
    const next = drawer === target ? "none" : target;
    setDrawer(next);
    if (next !== "none") onP2DrawerChange("none");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 14, padding: "12px 14px", borderRadius: 12, border: "1px solid var(--rule)", background: "var(--paper)" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {isSprite && (
          <span style={pillStyle}>
            <strong>Sprite</strong>
            <span>{spriteState}</span>
            {spriteSleeping && <span className="quiet">zzz $0/hr</span>}
            {previewUrl && <a href={previewUrl} target="_blank" rel="noopener noreferrer">:8080 preview</a>}
            {isOwner && spriteName && (
              <button type="button" className="text-button" disabled={spriteBusy} onClick={() => void toggleSpriteSleep()}>
                {spriteState === "warm" || spriteState === "cold" ? "Wake" : "Sleep"}
              </button>
            )}
          </span>
        )}
        {session.effort && <span style={pillStyle}>effort: {session.effort}</span>}
        {(session.departing || thread?.departing) && <span style={{ ...pillStyle, background: "#f7e8ce", color: "#724314" }}>Departing / moved</span>}
        {followUpSupported && (
          <button type="button" style={compactBtnStyle} aria-pressed={drawer === "followups"} onClick={() => toggleP1Drawer("followups")}>
            Follow-Up Queue ({queuedItems.length}){followUpQueue?.paused ? ` · paused (${followUpQueue.pauseReason ?? "halted"})` : ""}
          </button>
        )}
        {isOwner && session.threadId && (
          <button type="button" style={compactBtnStyle} aria-pressed={drawer === "switch"} onClick={() => toggleP1Drawer("switch")}>
            Switch
          </button>
        )}
        {isOwner && (
          <button type="button" style={compactBtnStyle} aria-pressed={drawer === "move"} onClick={() => toggleP1Drawer("move")}>
            Continue on another machine
          </button>
        )}
      </div>

      <WaveP2SessionTools
        key={session.id}
        api={api}
        session={session}
        thread={thread}
        me={me}
        controlId={controlId}
        followUpSupported={followUpSupported}
        activeDrawer={p2Drawer}
        onDrawerChange={next => {
          onP2DrawerChange(next);
          if (next !== "none") setDrawer("none");
        }}
        chips={chips}
        onAddChip={onAddChip}
        onRemoveChip={onRemoveChip}
        onClearChips={onClearChips}
        onRewound={() => {
          void loadAll();
          onRewound();
        }}
      />

      {receipts.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }} aria-label="Thread receipts">
          {receipts.map(receipt => (
            <span key={receipt.id} style={pillStyle} title={receipt.summary}>
              <strong>[host receipt]</strong>
              <span>{receipt.kind}</span>
              {receipt.milestone && <span>{receipt.milestone}</span>}
              {receipt.resumedMode && <span className="quiet">{receipt.resumedMode}</span>}
              <span className="quiet">{receipt.summary}</span>
            </span>
          ))}
        </div>
      )}

      {drawer === "switch" && isOwner && session.threadId && (
        <form onSubmit={handleSwitch} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 8, borderTop: "1px solid var(--rule)" }}>
          <select aria-label="Switch agent" value={activeProvider} onChange={e => { setSwitchProvider(e.target.value); setSwitchAccountId(""); setSwitchInstanceId(""); }} style={compactFieldStyle}>
            {availableProviders.map(p => <option key={p} value={p}>{names[p] ?? p}</option>)}
          </select>
          {(eligibleInstances.length > 0 || eligibleAccounts.length > 0) && (
            eligibleInstances.length > 0 ? (
              <select aria-label="Switch subscription account" value={selectedInstance?.id ?? ""} onChange={e => { const inst = eligibleInstances.find(x => x.id === e.target.value); setSwitchInstanceId(inst?.id ?? ""); setSwitchAccountId(inst?.accountId ?? ""); }} style={compactFieldStyle}>
                {eligibleInstances.map(inst => <option key={inst.id} value={inst.id}>{inst.label}</option>)}
              </select>
            ) : (
              <select aria-label="Switch subscription account" value={selectedAccount?.id ?? ""} onChange={e => { setSwitchAccountId(e.target.value); setSwitchInstanceId(""); }} style={compactFieldStyle}>
                {eligibleAccounts.map(acc => <option key={acc.id} value={acc.id}>{acc.label}</option>)}
              </select>
            )
          )}
          <input aria-label="Switch model" value={switchModel} onChange={e => setSwitchModel(e.target.value)} placeholder="Model (optional)" style={compactFieldStyle} />
          <select aria-label="Switch effort" value={switchEffort} onChange={e => setSwitchEffort((e.target.value || "") as EffortLevel | "")} style={compactFieldStyle}>
            <option value="">Default effort</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh</option>
          </select>
          <button type="submit" style={compactBtnStyle} disabled={switchBusy}>{switchBusy ? "Switching…" : "Apply switch"}</button>
          {switchStatus && <span className="quiet" role="status">{switchStatus}</span>}
        </form>
      )}

      {drawer === "move" && isOwner && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 8, borderTop: "1px solid var(--rule)" }}>
          <select aria-label="Target execution location" value={moveLocation} onChange={e => { setMoveLocation(e.target.value as ExecutionLocation); setMoveConfirmArmed(false); }} style={compactFieldStyle}>
            <option value="cloud">Cloud</option>
            <option value="laptop" disabled={!canMoveToLaptop}>Laptop</option>
            <option value="sprite" disabled={!me?.soloSprites?.enabled}>Sprite sandbox</option>
          </select>
          {otherMachines.length > 0 && (
            <select aria-label="Target machine" value={moveMachineId} onChange={e => { setMoveMachineId(e.target.value); setMoveConfirmArmed(false); }} style={compactFieldStyle}>
              <option value="">Current paired host</option>
              {otherMachines.map(machine => <option key={machine.id} value={machine.id}>{machine.label}</option>)}
            </select>
          )}
          <input aria-label="Move continuation prompt" value={movePrompt} onChange={e => setMovePrompt(e.target.value)} placeholder="Continuation note (optional)" style={{ ...compactFieldStyle, flex: "1 1 180px" }} />
          {!moveConfirmArmed ? (
            <button type="button" style={compactBtnStyle} disabled={moveBusy} onClick={() => setMoveConfirmArmed(true)}>Prepare move</button>
          ) : (
            <>
              <button type="button" style={{ ...compactBtnStyle, background: "var(--green)", color: "#fff", borderColor: "var(--green)" }} disabled={moveBusy} onClick={() => void handleMove()}>
                {moveBusy ? "Moving…" : "Confirm move"}
              </button>
              <button type="button" style={compactBtnStyle} disabled={moveBusy} onClick={() => setMoveConfirmArmed(false)}>Cancel</button>
            </>
          )}
          {moveError && <span className="error" role="alert">{moveError}</span>}
          {moveReceipt && (
            <span className="quiet" role="status">
              Milestones: {moveReceipt.receipt.milestones.map(m => m.milestone).join(" · ")}
              {moveReceipt.receipt.targetSessionId && (
                <> · <a href={moveReceipt.targetMachineId
                  ? `#/machines/${encodeURIComponent(moveReceipt.targetMachineId)}/sessions/${moveReceipt.receipt.targetSessionId}/chat`
                  : `#${machinePrefix}/sessions/${moveReceipt.receipt.targetSessionId}/chat`}>
                  {moveReceipt.targetLabel ? `Open on ${moveReceipt.targetLabel}` : "Open target session"}
                </a></>
              )}
            </span>
          )}
        </div>
      )}

      {drawer === "followups" && followUpSupported && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 8, borderTop: "1px solid var(--rule)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 12 }}>Follow-Up Queue</strong>
            {followUpQueue?.paused && (
              <span style={{ ...pillStyle, background: "#f7e8ce", color: "#724314" }}>
                Paused · {followUpQueue.pauseReason ?? "owner-halt"}
              </span>
            )}
          </div>
          {canEditFollowUps && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <input
                aria-label="Follow-up prompt"
                value={followUpText}
                onChange={e => setFollowUpText(e.target.value)}
                placeholder="Add follow-up (Queue waits for turn; Steer injects in-turn)…"
                style={{ ...compactFieldStyle, flex: "1 1 260px" }}
              />
              <button type="button" style={compactBtnStyle} disabled={followUpBusy || !followUpText.trim()} onClick={() => void addFollowUp("queue")}>Queue</button>
              <button type="button" style={{ ...compactBtnStyle, background: "var(--green)", color: "#fff", borderColor: "var(--green)" }} disabled={followUpBusy || !followUpText.trim()} onClick={() => void addFollowUp("steer")}>Steer</button>
            </div>
          )}
          {followUpError && <p className="error" role="alert">{followUpError}</p>}
          {queuedItems.length === 0 ? <p className="quiet" style={{ margin: 0, fontSize: 12 }}>No follow-ups queued.</p> : queuedItems.map((item, index) => (
            <div key={item.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "6px 8px", borderRadius: 8, background: "#eef1e9" }}>
              <span style={pillStyle}>{item.mode === "steer" ? "Steer" : "Queue"}</span>
              {editingItem?.id === item.id ? (
                <>
                  <input value={editingItem.text} onChange={e => setEditingItem({ ...editingItem, text: e.target.value })} style={{ ...compactFieldStyle, flex: "1 1 220px" }} />
                  <button type="button" style={compactBtnStyle} disabled={followUpBusy || !editingItem.text.trim()} onClick={() => void patchItem(item, { text: editingItem.text.trim() })}>Save</button>
                  <button type="button" style={compactBtnStyle} onClick={() => setEditingItem(null)}>Cancel</button>
                </>
              ) : (
                <>
                  <span style={{ flex: "1 1 200px", fontSize: 13 }}>{item.text}</span>
                  {canEditFollowUps && (
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {index > 0 && <button type="button" style={compactBtnStyle} disabled={followUpBusy} onClick={() => void patchItem(item, { position: index - 1 })}>Up</button>}
                      {index < queuedItems.length - 1 && <button type="button" style={compactBtnStyle} disabled={followUpBusy} onClick={() => void patchItem(item, { position: index + 1 })}>Down</button>}
                      {item.mode === "queue" && <button type="button" style={compactBtnStyle} disabled={followUpBusy} onClick={() => void patchItem(item, { mode: "steer" })}>Promote to Steer</button>}
                      <button type="button" style={compactBtnStyle} disabled={followUpBusy} onClick={() => setEditingItem({ id: item.id, text: item.text, revision: item.revision })}>Edit</button>
                      <button type="button" style={compactBtnStyle} disabled={followUpBusy} onClick={() => void removeItem(item.id)}>Delete</button>
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Conversation({ id, controlId }: { id: string; controlId?: string }) {
  return <ConversationBody key={id} id={id} controlId={controlId} />;
}

function ConversationBody({ id, controlId }: { id: string; controlId?: string }) {
  const api = useApi();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [pendingRequests, setPendingRequests] = useState<PendingConversationRequest[]>([]);
  const [note, setNote] = useState("Loading conversation…");
  const [source, setSource] = useState("");
  const [stale, setStale] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [chips, setChips] = useState<ComposerQuoteChip[]>([]);
  const [p2Drawer, setP2Drawer] = useState<WaveP2Drawer>("none");
  const [reloadEpoch, setReloadEpoch] = useState(0);

  function addChip(chip: ComposerQuoteChip) {
    setChips(prev => [...prev, chip]);
  }

  function citeMessage(message: ChatMessage) {
    const snippet = message.text.trim();
    if (!snippet) return;
    const firstLine = snippet.split(/\r?\n/)[0]?.slice(0, 48) ?? "Agent response";
    addChip({
      id: crypto.randomUUID(),
      kind: "assistant-cite",
      label: `Agent: ${firstLine}${snippet.length > 48 ? "…" : ""}`,
      content: snippet,
      byteLength: utf8ByteLength(snippet),
    });
    setP2Drawer("composer");
  }

  useEffect(() => {
    let active = true, afterSequence = 0, cursor: string | number = "", legacyMessages = false;
    let timer: ReturnType<typeof setTimeout>;
    let staleTimer: ReturnType<typeof setTimeout> | undefined;
    setMessages([]);
    setPendingRequests([]);
    setSource("");
    setNote("Loading conversation…");
    setStale(false);
    setLoaded(false);
    const collected = new Map<string, ChatMessage>();
    let generation = 0, inFlight: number | undefined;
    const applyMessages = (incoming: ChatMessage[], replace: boolean) => {
      if (replace) collected.clear();
      if (replace || incoming.length) {
        for (const message of incoming) collected.set(message.id, message);
        while (collected.size > 500) collected.delete(collected.keys().next().value!);
        setMessages([...collected.values()]);
      }
    };
    async function poll() {
      clearTimeout(timer);
      if (!active || inFlight === generation || document.visibilityState === "hidden") return;
      const started = generation;
      const current = () => active && started === generation;
      inFlight = started;
      try {
        if (!legacyMessages) {
          try {
            const snapshot = await conversationSnapshot(id, afterSequence, 120, api);
            if (!current()) return;
            setLoaded(true);
            clearTimeout(staleTimer);
            staleTimer = undefined;
            setStale(false);
            applyMessages(snapshot.messages, snapshot.mode === "snapshot");
            afterSequence = snapshot.mode === "snapshot" ? snapshot.snapshotSequence : Math.max(afterSequence, snapshot.snapshotSequence);
            if (snapshot.historyCursor !== null) cursor = snapshot.historyCursor;
            setPendingRequests(snapshot.pendingRequests);
            setSource(snapshot.source);
            setNote(collected.size ? "" : "No structured messages are available yet. Open Terminal for the session output.");
            timer = setTimeout(poll, snapshot.synchronized === false ? 40 : 1500);
            return;
          } catch (error) {
            if (!current()) return;
            if (!isSnapshotUnsupported(error)) throw error;
            legacyMessages = true;
          }
        }
        const page = await api<MessagesPage>(`/sessions/${id}/messages?limit=100${cursor === "" ? "" : `&after=${encodeURIComponent(cursor)}`}`);
        if (!current()) return;
        setLoaded(true);
        clearTimeout(staleTimer);
        staleTimer = undefined;
        setStale(false);
        applyMessages(page.messages, false);
        cursor = page.cursor; setSource(page.source ?? "");
        setNote(collected.size ? "" : "No structured messages are available yet. Open Terminal for the session output.");
        timer = setTimeout(poll, page.more ? 0 : 1500);
      } catch {
        if (current()) {
          if (staleTimer === undefined) staleTimer = setTimeout(() => { staleTimer = undefined; if (active) setStale(true); }, 3000);
          timer = setTimeout(poll, 2500);
        }
      } finally {
        if (inFlight === started) inFlight = undefined;
      }
    }
    const resume = () => {
      generation++;
      clearTimeout(timer);
      clearTimeout(staleTimer);
      staleTimer = undefined;
      if (document.visibilityState === "hidden") return;
      setStale(false);
      staleTimer = setTimeout(() => { staleTimer = undefined; if (active) setStale(true); }, 3000);
      void poll();
    };
    document.addEventListener("visibilitychange", resume);
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(staleTimer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [api, id, reloadEpoch]);
  return <div className="conversation">
    <ThreadControlsStrip
      sessionId={id}
      controlId={controlId}
      p2Drawer={p2Drawer}
      onP2DrawerChange={setP2Drawer}
      chips={chips}
      onAddChip={addChip}
      onRemoveChip={chipId => setChips(prev => prev.filter(item => item.id !== chipId))}
      onClearChips={() => setChips([])}
      onRewound={() => setReloadEpoch(prev => prev + 1)}
    />
    <p className="quiet">{source === "recording" ? "Recorded messages and signals. Open Terminal for complete output." : "Provider conversation"}</p>
    {pendingRequests.length > 0 && <div className="conversation-pending" role="region" aria-label="Open requests">
      {pendingRequests.map(req => <section className="prompt-decision" key={req.promptId}>
        <div className="chat-meta">
          <strong>{pendingRequestKindLabel(req)}{req.tool ? ` · ${req.tool}` : ""}</strong>
          <time>{new Date(req.since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
        </div>
        <strong>{req.title}</strong>
        {req.detail && <pre>{req.detail}</pre>}
        {req.options.length > 0 && <p className="quiet">Options: {req.options.map(option => option.label).join(" · ")}</p>}
        {req.acceptsText && <p className="quiet">Accepts text reply</p>}
      </section>)}
    </div>}
    {messages.map(message => <article className={`chat-message ${message.role === "user" ? "from-user" : ""}`} key={message.id}>
      <div className="chat-meta">
        <strong>{message.toolName || (message.role === "assistant" ? "Agent" : message.role === "user" ? "You" : message.role)}</strong>
        {message.ts && <time>{new Date(message.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
        {message.role !== "user" && message.role !== "tool" && message.text.trim().length > 0 && (
          <button type="button" className="text-button" style={{ marginLeft: "auto", fontSize: 11 }} onClick={() => citeMessage(message)}>
            Cite
          </button>
        )}
      </div>
      <div className="chat-text">{message.text}</div>
    </article>)}
    <p className="conversation-status quiet" role="status">{stale ? loaded ? "Conversation may be stale; showing the last received messages." : "Can’t reach the host. Conversation hasn’t loaded." : note}</p>
  </div>;
}

export function ProjectFiles({ id, online }: { id: string; online: boolean }) {
  const api = useApi();
  const [path, setPath] = useState("");
  const [file, setFile] = useState<ProjectFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef(0);
  useEffect(() => () => { revision.current++; }, []);
  async function open(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !online || !path.trim()) return;
    const current = ++revision.current;
    setBusy(true); setError(""); setFile(null);
    try { const value = await api<ProjectFile>(`/sessions/${id}/file?path=${encodeURIComponent(path.trim())}`); if (current === revision.current) setFile(value); }
    catch (error) { if (current === revision.current) setError((error as Error).message); }
    finally { if (current === revision.current) setBusy(false); }
  }
  return <div className="project-files">
    <h2>Project files</h2><p className="quiet">Open a file inside this session’s project. Content is displayed as text or a supported image.</p>
    <form onSubmit={open}><label htmlFor="project-file">Project-relative path</label><div className="file-path"><input id="project-file" value={path} onChange={event => setPath(event.target.value)} placeholder="src/index.ts" autoComplete="off" /><button className="primary stable-action" aria-busy={busy} disabled={busy || !online || !path.trim()}>{busy && <RefreshCw className="is-refreshing" size={16} />}Open file</button></div></form>
    {!busy && error && <p className="error" role="alert">{error}</p>}
    {file && <><p className="quiet">{file.path} · {file.size.toLocaleString()} bytes{!online ? " · cached" : ""}</p>
      {file.text !== undefined ? <pre className="file-preview">{file.text}</pre> : file.base64 && /^image\/(png|jpeg|gif|webp)$/.test(file.mimeType) ? <img className="file-image" src={`data:${file.mimeType};base64,${file.base64}`} alt={file.name} /> : <p className="quiet">Preview is not available for this file type.</p>}
    </>}
  </div>;
}

type Answer = { requestId: string; promptId: number; option?: number; text?: string };
const answers = new Map<string, Answer>();
export function PromptDecision({ sessionId, backend, prompt, canAnswer, controlId, refresh, onRefused, openTerminal, selectionOnly, selectedOption, onOptionSelection, submitSignal, terminalOnlyOverride, onDelivered }: {
  sessionId: string; backend?: Session["backend"]; prompt: Prompt; canAnswer: boolean; controlId?: string; refresh: () => void; onRefused: () => void; openTerminal: () => void;
  selectionOnly?: boolean; selectedOption?: number; onOptionSelection?: (index: number) => void; submitSignal?: number; terminalOnlyOverride?: boolean; onDelivered?: (result: "closed" | "still-open" | "changed") => void;
}) {
  const api = useApi();
  const machine = useMachines().active.id;
  const cacheKey = `${machine}/${sessionId}/${prompt.id}`;
  const pending = useRef(answers.get(cacheKey));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(pending.current ? "Earlier answer delivery remains unconfirmed. Check Terminal before retrying." : "");
  const [reply, setReply] = useState("");
  const handledSubmit = useRef(submitSignal ?? 0);
  async function deliver(option?: number, text?: string) {
    if (!canAnswer || busy) return;
    const retrying = Boolean(pending.current);
    pending.current ??= { requestId: crypto.randomUUID(), promptId: prompt.id, ...(option !== undefined ? { option } : {}), ...(text ? { text } : {}) };
    answers.set(cacheKey, pending.current);
    setBusy(true); setMessage("");
    try {
      const receipt = await api<{ state: "delivered" | "uncertain"; result: "closed" | "still-open" | "changed" }>(`/sessions/${sessionId}/answer`, pending.current, undefined, controlId);
      if (receipt.state !== "delivered") throw new Error("Delivery is uncertain. Check Terminal before retrying.");
      pending.current = undefined; answers.delete(cacheKey);
      setMessage(receipt.result === "closed" ? "Answer delivered. Waiting for the dialog to close." : receipt.result === "changed" ? "The prompt changed. Refreshing before another answer." : "The dialog remains open. Check Terminal.");
      onDelivered?.(receipt.result);
    } catch (error) {
      if (isControlRefusal(error)) { onRefused(); if (!retrying) { pending.current = undefined; answers.delete(cacheKey); } }
      else if (error instanceof ApiError && ["prompt-changed", "unsupported", "invalid-option", "text-not-accepted"].includes(error.code ?? "")) { pending.current = undefined; answers.delete(cacheKey); }
      setMessage((error as Error).message);
    } finally { setBusy(false); refresh(); }
  }
  const feedText = backend === "cmux" && prompt.source === "protocol" && prompt.acceptsText && Boolean(prompt.hash);
  const terminalOnly = Boolean(terminalOnlyOverride) || terminalOnlyPrompt(prompt, backend);
  const textReply = prompt.acceptsText && prompt.kind !== "yes-no" && (backend !== "cmux" || prompt.source === "protocol");
  useEffect(() => {
    if (submitSignal === undefined || handledSubmit.current === submitSignal) return;
    handledSubmit.current = submitSignal;
    if (selectedOption !== undefined && !terminalOnly && !pending.current && prompt.options.some(option => option.index === selectedOption)) void deliver(selectedOption);
  }, [submitSignal, selectedOption, terminalOnly]);
  return <section className="prompt-decision" aria-label="Session needs your decision">
    <strong>{prompt.title}</strong>{prompt.detail && <pre>{prompt.detail}</pre>}
    {prompt.destructive && <p className="error">Destructive command: {prompt.destructive.pattern.replace(/-/g, " ")}</p>}
    {terminalOnly ? backend === "cmux" ? <p className="quiet">Answer this prompt in native cmux on the machine.</p> : <button className="text-button" onClick={openTerminal}>Open Terminal to answer this prompt</button> : <div className="prompt-options">
      {prompt.options.map(option => <button key={option.index} aria-pressed={selectionOnly ? selectedOption === option.index : undefined}
        disabled={!canAnswer || busy || Boolean(pending.current)} onClick={() => selectionOnly ? onOptionSelection?.(option.index) : void deliver(option.index)}>{option.label}{selectionOnly && selectedOption === option.index && <span className="team-recommended-tag" aria-hidden="true">Selected</span>}</button>)}
      {textReply && <form onSubmit={event => { event.preventDefault(); void deliver(undefined, reply.trim()); }}><textarea aria-label="Reply instead" value={reply} onChange={event => setReply(event.target.value)} disabled={busy || Boolean(pending.current)} placeholder="Reply instead…" maxLength={32000} rows={feedText && !prompt.options.length ? 3 : 2} /><button disabled={!canAnswer || busy || Boolean(pending.current) || !reply.trim()}>Send reply</button></form>}
      {backend === "cmux" && prompt.acceptsText && !textReply && <p className="quiet">To reply with text, answer in native cmux on the machine.</p>}
    </div>}
    {selectionOnly && !terminalOnly && prompt.options.length > 0 && <button type="button" className="primary decision-queue-submit" data-decision-queue-submit disabled={!canAnswer || busy || Boolean(pending.current) || selectedOption === undefined || !prompt.options.some(option => option.index === selectedOption)} onClick={() => { if (selectedOption !== undefined) void deliver(selectedOption); }}>Submit selected answer</button>}
    {!canAnswer && !selectionOnly && <p className="quiet">Connect with a controller or owner key and take control to answer.</p>}
    <p className="prompt-feedback" role="status">{!busy && message}</p>
    {pending.current && !busy && !(selectionOnly && terminalOnly) && <button disabled={!canAnswer} onClick={() => void deliver()}>Retry same answer</button>}
  </section>;
}

export function SessionLifecycle({ session, role, online, controlId, refresh }: { session: Session; role: string; online: boolean; controlId?: string; refresh: () => void }) {
  const api = useApi();
  const machine = useMachines().active.id;
  const key = `${machine}/${session.id}`;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const lifecycle = lifecycles.use(key);
  const pending = lifecycle.pending;
  const [sendingId, setSendingId] = useState<string>();
  const inFlight = useRef(new Set<string>());
  const busy = Boolean(pending && sendingId === pending.requestId);
  const running = session.status === "running" || session.status === "starting";
  useEffect(() => {
    if (!online) return;
    if (session.status === "exited" && pending?.action === "stop")
      lifecycles.complete(key, pending.requestId, undefined, "Session has exited. The end request was not confirmed; you can resume explicitly.");
    else if (running && lifecycle.result?.id === session.id) lifecycles.clear(key);
  }, [key, online, session.status, session.id, running, pending, lifecycle.result]);
  async function act(action: "stop" | "resume") {
    if (busy || !online || role !== "owner") return;
    if (action === "stop" && !pending && !window.confirm("End this session? This stops the agent process and keeps its recording. Resume requires a saved provider conversation.")) return;
    const request = lifecycles.begin(key, { action, requestId: crypto.randomUUID() });
    if (inFlight.current.has(request.requestId)) return;
    inFlight.current.add(request.requestId);
    setSendingId(request.requestId);
    try {
      const result = await api<Session & { state?: string }>(`/sessions/${session.id}/${request.action}`, { requestId: request.requestId }, undefined, controlId);
      if (result.state === "uncertain") throw new Error("The machine could not confirm the result.");
      const settled = lifecycles.complete(key, request.requestId, request.action === "resume" && result.id ? { id: result.id } : undefined, request.action === "stop" ? "End requested. Refreshing." : "");
      if (settled && mounted.current && request.action === "resume" && result.id) window.location.hash = `${machine === "direct" ? "" : `/machines/${machine}`}/sessions/${result.id}/chat`;
      if (mounted.current) refresh();
    } catch (error) {
      const refused = error instanceof ApiError && error.status >= 400 && error.status < 500 && (error.status !== 409 || Boolean(error.code));
      lifecycles.fail(key, request.requestId, isMissionManaged(error) ? error.message : `${(error as Error).message}${refused ? "" : " Check the session state before retrying."}`, refused);
    }
    finally { inFlight.current.delete(request.requestId); if (mounted.current) setSendingId(current => current === request.requestId ? undefined : current); }
  }
  if (role !== "owner") return null;
  const action = pending?.action ?? (running ? "stop" : "resume");
  if (!running && !session.resumable && !pending && !lifecycle.result && !lifecycle.message) return null;
  return <span className="lifecycle-control">{lifecycle.result ? <a className="text-button" href={`#${machine === "direct" ? "" : `/machines/${machine}`}/sessions/${lifecycle.result.id}/chat`}>Open resumed session</a> : (running || session.resumable || pending) && <button className="text-button stable-action" aria-busy={busy} disabled={!online || busy || (action === "stop" && session.capabilities?.inputControl === 1 && !controlId)} onClick={() => void act(action)}>{busy ? "Waiting…" : pending ? `Retry ${action === "stop" ? "end" : "resume"}` : running ? "End session" : "Resume session"}</button>}{lifecycle.message && !busy && <span className="error" role="status">{lifecycle.message}</span>}</span>;
}
