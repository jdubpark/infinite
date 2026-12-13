import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  askSideChat,
  createFollowUp,
  deletePrWatch,
  FOLDED_PASTE_THRESHOLD_BYTES,
  getSideChat,
  getTurnDiff,
  isControlRefusal,
  listPrWatches,
  listThreadCheckpoints,
  PR_WATCH_MAX_COMMENT_WAKES,
  PR_WATCH_POLL_INTERVAL_MS,
  promoteSideTurn,
  registerPrWatch,
  renderComposerPromptWithChips,
  rewindThread,
  shouldAutoFoldPaste,
  updateThreadPolicy,
  utf8ByteLength,
  type Api,
  type ComposerQuoteChip,
  type Me,
  type PrWatchRegistration,
  type Session,
  type SideChatPromoteMode,
  type SideChatRecord,
  type Thread,
  type ThreadCheckpointsResponse,
  type ThreadRewindMode,
  type ThreadRewindReceipt,
  type TurnDiffResult,
} from "./api";
import { writeDraft } from "./drafts";
import { useMachines } from "./machines";

export type WaveP2Drawer = "none" | "checkpoints" | "composer" | "side" | "pr-watch";

type ParsedDiffLine = {
  raw: string;
  lineNumber: number;
  selectable: boolean;
};

type DiffLineSelection = {
  filePath: string;
  anchor: number;
  focus: number;
};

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

const compactFieldStyle = { width: "auto", minHeight: 34, padding: "5px 10px", fontSize: 12 } as const;
const compactBtnStyle = { minHeight: 32, padding: "4px 10px", border: "1px solid var(--rule)", borderRadius: 8, background: "var(--paper)", fontSize: 12 } as const;
const primaryBtnStyle = { ...compactBtnStyle, background: "var(--green)", color: "#fff", borderColor: "var(--green)" } as const;
const drawerBoxStyle = { display: "flex", flexDirection: "column", gap: 8, paddingTop: 8, borderTop: "1px solid var(--rule)" } as const;
const warnBannerStyle = { padding: "6px 10px", borderRadius: 8, background: "#f7e8ce", color: "#724314", fontSize: 12 } as const;

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
}

function chipKindLabel(kind: ComposerQuoteChip["kind"]): string {
  if (kind === "diff-quote") return "Diff";
  if (kind === "assistant-cite") return "Cite";
  return "Paste";
}

function isTerminalClientRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function parseDiffLines(patch: string): ParsedDiffLine[] {
  const rawLines = patch.split(/\r?\n/);
  const result: ParsedDiffLine[] = [];
  let newLine = 1;
  let oldLine = 1;
  let sawHunk = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunkMatch) {
      sawHunk = true;
      oldLine = Math.max(1, Number(hunkMatch[1]));
      newLine = Math.max(1, Number(hunkMatch[2]));
      result.push({ raw, lineNumber: Math.max(1, i + 1), selectable: false });
      continue;
    }
    if (!sawHunk && (raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      result.push({ raw, lineNumber: Math.max(1, i + 1), selectable: false });
      continue;
    }
    if (raw.startsWith("-")) {
      result.push({ raw, lineNumber: Math.max(1, sawHunk ? oldLine : i + 1), selectable: true });
      if (sawHunk) oldLine += 1;
      continue;
    }
    if (raw.startsWith("+")) {
      result.push({ raw, lineNumber: Math.max(1, sawHunk ? newLine : i + 1), selectable: true });
      if (sawHunk) newLine += 1;
      continue;
    }
    if (raw.startsWith("\\")) {
      result.push({ raw, lineNumber: Math.max(1, i + 1), selectable: false });
      continue;
    }
    result.push({ raw, lineNumber: Math.max(1, sawHunk ? newLine : i + 1), selectable: raw.length > 0 || sawHunk });
    if (sawHunk) {
      oldLine += 1;
      newLine += 1;
    }
  }
  return result;
}

function splitLargeInputChange(previous: string, next: string): { folded: string; remaining: string } | null {
  if (!shouldAutoFoldPaste(next)) return null;
  let prefix = 0;
  const maxPrefix = Math.min(previous.length, next.length);
  while (prefix < maxPrefix && previous[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(previous.length - prefix, next.length - prefix);
  while (suffix < maxSuffix && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
  const inserted = next.slice(prefix, next.length - suffix);
  const remaining = next.slice(0, prefix) + next.slice(next.length - suffix);
  if (shouldAutoFoldPaste(inserted)) return { folded: inserted, remaining };
  return { folded: next, remaining: "" };
}

export function WaveP2SessionTools({
  api,
  session,
  thread,
  me,
  followUpSupported,
  activeDrawer,
  onDrawerChange,
  chips,
  onAddChip,
  onRemoveChip,
  onClearChips,
  onRewound,
  controlId,
}: {
  api: Api;
  session: Session;
  thread: Thread | null;
  me: Me | null;
  followUpSupported: boolean;
  activeDrawer: WaveP2Drawer;
  onDrawerChange: (next: WaveP2Drawer) => void;
  chips: ComposerQuoteChip[];
  onAddChip: (chip: ComposerQuoteChip) => void;
  onRemoveChip: (id: string) => void;
  onClearChips: () => void;
  onRewound: () => void;
  controlId?: string;
}) {
  const machines = useMachines();
  const effectiveThreadId = thread?.id ?? session.threadId ?? session.id;
  const canAct = Boolean(me && me.role !== "viewer");

  const [checkpointsData, setCheckpointsData] = useState<ThreadCheckpointsResponse | null>(null);
  const [checkpointsBusy, setCheckpointsBusy] = useState(false);
  const [checkpointsError, setCheckpointsError] = useState("");
  const [selectedDiff, setSelectedDiff] = useState<TurnDiffResult | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [diffSelection, setDiffSelection] = useState<DiffLineSelection | null>(null);
  const [rewindTargetTurn, setRewindTargetTurn] = useState<number | null>(null);
  const [rewindMode, setRewindMode] = useState<ThreadRewindMode>("conversation-only");
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindReceipt, setRewindReceipt] = useState<ThreadRewindReceipt | null>(null);
  const [rewindError, setRewindError] = useState("");
  const pendingRewindRef = useRef<{ key: string; requestId: string } | null>(null);

  const [composePrompt, setComposePrompt] = useState("");
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeStatus, setComposeStatus] = useState("");
  const [composeError, setComposeError] = useState("");
  const [expandedChipId, setExpandedChipId] = useState<string | null>(null);
  const pendingComposeRef = useRef<{ signature: string; requestId: string; queueInstead: boolean } | null>(null);

  const [sideChat, setSideChat] = useState<SideChatRecord | null>(null);
  const [sideBusy, setSideBusy] = useState(false);
  const [sideAsking, setSideAsking] = useState(false);
  const [sidePromotingId, setSidePromotingId] = useState<string | null>(null);
  const [sideQuestion, setSideQuestion] = useState("");
  const [sidePromoteMode, setSidePromoteMode] = useState<SideChatPromoteMode>("queue");
  const [sideStatus, setSideStatus] = useState("");
  const [sideError, setSideError] = useState("");
  const pendingSideAskRef = useRef<{ question: string; requestId: string } | null>(null);
  const pendingSidePromoteRef = useRef<{ key: string; requestId: string } | null>(null);

  const [watches, setWatches] = useState<PrWatchRegistration[]>([]);
  const [watchBusy, setWatchBusy] = useState(false);
  const [watchSubmitting, setWatchSubmitting] = useState(false);
  const [watchError, setWatchError] = useState("");
  const [watchStatus, setWatchStatus] = useState("");
  const [watchRepoSlug, setWatchRepoSlug] = useState("");
  const [watchBranch, setWatchBranch] = useState("");
  const [watchPrNumber, setWatchPrNumber] = useState("");
  const [watchPrePushConfirmed, setWatchPrePushConfirmed] = useState(false);
  const pendingWatchRef = useRef<{ signature: string; requestId: string } | null>(null);
  const [autoRotateBusy, setAutoRotateBusy] = useState(false);
  const [autoRotateOverride, setAutoRotateOverride] = useState<boolean | null>(null);
  const [policyError, setPolicyError] = useState("");

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadCheckpoints = useCallback(async () => {
    setCheckpointsBusy(true);
    setCheckpointsError("");
    try {
      const data = await listThreadCheckpoints(effectiveThreadId, api);
      if (mountedRef.current) setCheckpointsData(data);
    } catch (error) {
      if (mountedRef.current) setCheckpointsError((error as Error).message);
    } finally {
      if (mountedRef.current) setCheckpointsBusy(false);
    }
  }, [api, effectiveThreadId]);

  const loadSideChat = useCallback(async () => {
    setSideBusy(true);
    setSideError("");
    try {
      const data = await getSideChat(effectiveThreadId, api);
      if (mountedRef.current) setSideChat(data.sideChat);
    } catch (error) {
      if (mountedRef.current) setSideError((error as Error).message);
    } finally {
      if (mountedRef.current) setSideBusy(false);
    }
  }, [api, effectiveThreadId]);

  const loadWatches = useCallback(async () => {
    setWatchBusy(true);
    setWatchError("");
    try {
      const data = await listPrWatches(session.projectId, api);
      if (mountedRef.current) setWatches(data.watches);
    } catch (error) {
      if (mountedRef.current) setWatchError((error as Error).message);
    } finally {
      if (mountedRef.current) setWatchBusy(false);
    }
  }, [api, session.projectId]);

  useEffect(() => {
    if (activeDrawer === "checkpoints") void loadCheckpoints();
    else if (activeDrawer === "side") void loadSideChat();
    else if (activeDrawer === "pr-watch") void loadWatches();
  }, [activeDrawer, loadCheckpoints, loadSideChat, loadWatches]);

  async function openDiff(turnIndex: number) {
    setDiffBusy(true);
    setDiffError("");
    setDiffSelection(null);
    try {
      const diff = await getTurnDiff(effectiveThreadId, turnIndex, api);
      if (mountedRef.current) setSelectedDiff(diff);
    } catch (error) {
      if (mountedRef.current) setDiffError((error as Error).message);
    } finally {
      if (mountedRef.current) setDiffBusy(false);
    }
  }

  async function executeRewind() {
    if (rewindTargetTurn === null || !canAct || rewindBusy) return;
    const key = `${effectiveThreadId}:${rewindTargetTurn}:${rewindMode}`;
    const requestId = pendingRewindRef.current?.key === key ? pendingRewindRef.current.requestId : crypto.randomUUID();
    pendingRewindRef.current = { key, requestId };
    setRewindBusy(true);
    setRewindError("");
    try {
      const receipt = await rewindThread(effectiveThreadId, { requestId, turnIndex: rewindTargetTurn, mode: rewindMode }, api);
      pendingRewindRef.current = null;
      if (mountedRef.current) {
        setRewindReceipt(receipt);
        setRewindTargetTurn(null);
        setSelectedDiff(null);
        onRewound();
      }
      await loadCheckpoints();
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingRewindRef.current = null;
      if (mountedRef.current) setRewindError((error as Error).message);
    } finally {
      if (mountedRef.current) setRewindBusy(false);
    }
  }

  function handleSelectDiffLine(filePath: string, index: number, shiftKey: boolean) {
    setDiffSelection(prev => {
      if (!prev || prev.filePath !== filePath) return { filePath, anchor: index, focus: index };
      if (shiftKey) return { filePath, anchor: prev.anchor, focus: index };
      if (prev.anchor === prev.focus && prev.anchor === index) return null;
      if (prev.anchor === prev.focus) return { filePath, anchor: prev.anchor, focus: index };
      return { filePath, anchor: index, focus: index };
    });
  }

  function quoteDiffRange(filePath: string, parsedLines: ParsedDiffLine[], lo: number, hi: number) {
    const content = parsedLines.slice(lo, hi + 1).map(item => item.raw).join("\n");
    if (!content.trim()) return;
    const startLine = Math.max(1, parsedLines[lo]?.lineNumber ?? 1);
    const endLine = Math.max(startLine, parsedLines[hi]?.lineNumber ?? startLine);
    onAddChip({
      id: crypto.randomUUID(),
      kind: "diff-quote",
      label: filePath,
      filePath,
      startLine,
      endLine,
      turnIndex: selectedDiff?.turnIndex,
      content,
      byteLength: utf8ByteLength(content),
    });
    setComposeStatus(`Quoted ${filePath}:${startLine}${endLine > startLine ? `-${endLine}` : ""}.`);
  }

  function appendFoldedPaste(pasted: string) {
    const byteLength = utf8ByteLength(pasted);
    const pasteCount = chips.filter(item => item.kind === "folded-paste").length + 1;
    onAddChip({
      id: crypto.randomUUID(),
      kind: "folded-paste",
      label: `Pasted text #${pasteCount} (${formatBytes(byteLength)})`,
      content: pasted,
      byteLength,
    });
    setComposeStatus(`Auto-folded ${formatBytes(byteLength)} paste into attachment chip.`);
  }

  function handleComposePaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = event.clipboardData.getData("text/plain");
    if (!pasted || !shouldAutoFoldPaste(pasted)) return;
    event.preventDefault();
    appendFoldedPaste(pasted);
  }

  function handleComposeChange(nextValue: string) {
    setComposeError("");
    setComposeStatus("");
    const split = splitLargeInputChange(composePrompt, nextValue);
    if (split) {
      appendFoldedPaste(split.folded);
      setComposePrompt(split.remaining);
      return;
    }
    setComposePrompt(nextValue);
  }

  const renderedPrompt = renderComposerPromptWithChips(composePrompt, chips);

  async function submitComposed(action: "input" | "queue" | "steer") {
    const text = renderedPrompt.trim();
    if (!text || !canAct || composeBusy) return;
    const signature = `${action}:${text}`;
    const pending = pendingComposeRef.current?.signature === signature ? pendingComposeRef.current : null;
    const queueInstead = pending ? pending.queueInstead : action === "input" && session.capabilities?.inputControl === 1 && !controlId;
    const requestId = pending?.requestId ?? crypto.randomUUID();
    pendingComposeRef.current = { signature, requestId, queueInstead };
    setComposeBusy(true);
    setComposeError("");
    setComposeStatus("");
    try {
      if (queueInstead) {
        const queue = await api<{ items?: { requestId?: string; status?: string }[] }>(`/threads/${encodeURIComponent(effectiveThreadId)}/followups`, { requestId, revision: 1, text, mode: "queue" });
        const status = queue.items?.find(item => item.requestId === requestId)?.status;
        if (status === "cancelled") throw new Error("This follow-up was already cancelled. Edit the prompt to queue it again.");
        setComposeStatus(status === "dispatched" ? "Sent to the session from the follow-up queue." : "Queued for next turn. Take control in the main composer to send now.");
      } else if (action === "input") {
        const receipt = await api<{ state: string }>(`/sessions/${encodeURIComponent(session.id)}/input`, { requestId, text, submit: true }, undefined, controlId);
        if (receipt.state !== "delivered") throw new Error("Delivery is uncertain. Check the terminal before retrying.");
        setComposeStatus("Delivered prompt with attachments to the session.");
      } else {
        await createFollowUp(session.id, { requestId, revision: 1, text, mode: action }, api);
        setComposeStatus(action === "steer" ? "Queued to steer in-turn." : "Queued for next turn.");
      }
      pendingComposeRef.current = null;
      setComposePrompt("");
      onClearChips();
    } catch (error) {
      if (isTerminalClientRefusal(error) && !isControlRefusal(error)) pendingComposeRef.current = null;
      setComposeError((error as Error).message);
    } finally {
      setComposeBusy(false);
    }
  }

  function copyComposedToMainDraft() {
    if (!renderedPrompt.trim() || renderedPrompt.length > 32000) return;
    writeDraft(`${machines.active.id}/${session.id}`, { text: renderedPrompt, pending: null });
    setComposePrompt("");
    onClearChips();
    setComposeStatus("Copied rendered prompt into main composer draft.");
  }

  async function handleAskSide(event: React.FormEvent) {
    event.preventDefault();
    const question = sideQuestion.trim();
    if (!question || !canAct || sideAsking) return;
    const requestId = pendingSideAskRef.current?.question === question ? pendingSideAskRef.current.requestId : crypto.randomUUID();
    pendingSideAskRef.current = { question, requestId };
    setSideAsking(true);
    setSideError("");
    setSideStatus("");
    try {
      const response = await askSideChat(effectiveThreadId, { requestId, question }, api);
      pendingSideAskRef.current = null;
      if (mountedRef.current) {
        setSideChat(response.sideChat);
        setSideQuestion("");
      }
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingSideAskRef.current = null;
      if (mountedRef.current) setSideError((error as Error).message);
    } finally {
      if (mountedRef.current) setSideAsking(false);
    }
  }

  async function handlePromoteSideTurn(sideTurnId: string) {
    if (!canAct || sidePromotingId) return;
    const key = `${effectiveThreadId}:${sideTurnId}:${sidePromoteMode}`;
    const requestId = pendingSidePromoteRef.current?.key === key ? pendingSidePromoteRef.current.requestId : crypto.randomUUID();
    pendingSidePromoteRef.current = { key, requestId };
    setSidePromotingId(sideTurnId);
    setSideError("");
    setSideStatus("");
    try {
      const response = await promoteSideTurn(effectiveThreadId, { requestId, sideTurnId, mode: sidePromoteMode }, api);
      pendingSidePromoteRef.current = null;
      if (mountedRef.current) {
        setSideChat(response.sideChat);
        setSideStatus(`Added to chat (${response.promoted.mode}).`);
        onRewound();
      }
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingSidePromoteRef.current = null;
      if (mountedRef.current) setSideError((error as Error).message);
    } finally {
      if (mountedRef.current) setSidePromotingId(null);
    }
  }

  async function handleRegisterWatch(event: React.FormEvent) {
    event.preventDefault();
    const repoSlug = watchRepoSlug.trim();
    const branch = watchBranch.trim();
    const prNumber = Number(watchPrNumber.trim());
    if (!repoSlug || !branch || !Number.isInteger(prNumber) || prNumber < 1 || !canAct || watchSubmitting) return;
    const signature = `${session.projectId}:${repoSlug}:${branch}:${prNumber}:${watchPrePushConfirmed}`;
    const requestId = pendingWatchRef.current?.signature === signature ? pendingWatchRef.current.requestId : crypto.randomUUID();
    pendingWatchRef.current = { signature, requestId };
    setWatchSubmitting(true);
    setWatchError("");
    setWatchStatus("");
    try {
      const registration = await registerPrWatch({
        requestId,
        projectId: session.projectId,
        threadId: (thread?.id ?? session.threadId) || undefined,
        repoSlug,
        branch,
        prNumber,
        prePushConfirmed: watchPrePushConfirmed,
        pollIntervalMs: PR_WATCH_POLL_INTERVAL_MS,
        maxCommentWakes: PR_WATCH_MAX_COMMENT_WAKES,
      }, api);
      pendingWatchRef.current = null;
      if (mountedRef.current) {
        setWatches(prev => [registration, ...prev.filter(item => item.id !== registration.id)]);
        setWatchRepoSlug("");
        setWatchBranch("");
        setWatchPrNumber("");
        setWatchPrePushConfirmed(false);
        setWatchStatus(`Watching ${registration.repoSlug}#${registration.prNumber} (max ${registration.maxCommentWakes} wakes).`);
      }
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingWatchRef.current = null;
      if (mountedRef.current) setWatchError((error as Error).message);
    } finally {
      if (mountedRef.current) setWatchSubmitting(false);
    }
  }

  async function handleDeleteWatch(watchId: string) {
    if (!canAct || watchBusy) return;
    setWatchBusy(true);
    setWatchError("");
    try {
      await deletePrWatch(watchId, api);
      if (mountedRef.current) setWatches(prev => prev.filter(item => item.id !== watchId));
    } catch (error) {
      if (mountedRef.current) setWatchError((error as Error).message);
    } finally {
      if (mountedRef.current) setWatchBusy(false);
    }
  }

  const toggle = (target: Exclude<WaveP2Drawer, "none">) => {
    onDrawerChange(activeDrawer === target ? "none" : target);
  };

  const autoRotateEnabled = autoRotateOverride ?? Boolean(thread?.autoRotateEnabled);

  async function handleToggleAutoRotate() {
    if (!thread || me?.role !== "owner" || autoRotateBusy) return;
    const next = !autoRotateEnabled;
    setAutoRotateBusy(true);
    setPolicyError("");
    try {
      const updated = await updateThreadPolicy(thread.id, { autoRotateEnabled: next }, api);
      if (mountedRef.current) {
        setAutoRotateOverride(updated.autoRotateEnabled);
        onRewound();
      }
    } catch (error) {
      if (mountedRef.current) setPolicyError((error as Error).message);
    } finally {
      if (mountedRef.current) setAutoRotateBusy(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <button type="button" style={compactBtnStyle} aria-pressed={activeDrawer === "checkpoints"} onClick={() => toggle("checkpoints")}>
          Checkpoints{checkpointsData?.checkpoints.length ? ` (${checkpointsData.checkpoints.length})` : ""}
        </button>
        <button type="button" style={compactBtnStyle} aria-pressed={activeDrawer === "composer"} onClick={() => toggle("composer")}>
          Compose{chips.length ? ` (${chips.length})` : ""}
        </button>
        <button type="button" style={compactBtnStyle} aria-pressed={activeDrawer === "side"} onClick={() => toggle("side")}>
          /side{sideChat?.turns.length ? ` (${sideChat.turns.length})` : ""}
        </button>
        <button type="button" style={compactBtnStyle} aria-pressed={activeDrawer === "pr-watch"} onClick={() => toggle("pr-watch")}>
          PR Watch{watches.length ? ` (${watches.length})` : ""}
        </button>
        {me?.role === "owner" && thread && (
          <button
            type="button"
            style={autoRotateEnabled ? primaryBtnStyle : compactBtnStyle}
            aria-pressed={autoRotateEnabled}
            disabled={autoRotateBusy}
            onClick={() => void handleToggleAutoRotate()}
          >
            {autoRotateBusy ? "Auto-rotate…" : `Auto-rotate: ${autoRotateEnabled ? "On" : "Off"}`}
          </button>
        )}
        {(checkpointsData?.staleCheckReceiptIds.length ?? 0) > 0 && (
          <span style={{ ...pillStyle, background: "#f7e8ce", color: "#724314" }}>
            Stale check receipts: {checkpointsData!.staleCheckReceiptIds.length}
          </span>
        )}
      </div>
      {policyError && <p className="error" role="alert" style={{ margin: 0, fontSize: 12 }}>{policyError}</p>}

      {chips.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }} aria-label="Composer attachment chips">
          {chips.map(chip => {
            const range = chip.startLine !== undefined
              ? `:${chip.startLine}${chip.endLine && chip.endLine !== chip.startLine ? `-${chip.endLine}` : ""}`
              : "";
            const turn = chip.turnIndex !== undefined ? ` #${chip.turnIndex}` : "";
            const open = expandedChipId === chip.id;
            return (
              <span key={chip.id} style={pillStyle}>
                <strong>{chipKindLabel(chip.kind)}</strong>
                <span>{chip.label}{range}{turn}</span>
                <span className="quiet">{formatBytes(chip.byteLength)}</span>
                <button type="button" className="text-button" onClick={() => setExpandedChipId(open ? null : chip.id)}>
                  {open ? "Hide" : "Preview"}
                </button>
                <button type="button" className="text-button" aria-label={`Remove ${chip.label}`} onClick={() => onRemoveChip(chip.id)}>×</button>
              </span>
            );
          })}
          {activeDrawer !== "composer" && (
            <button type="button" style={compactBtnStyle} onClick={() => onDrawerChange("composer")}>Open Compose</button>
          )}
        </div>
      )}

      {expandedChipId && chips.find(item => item.id === expandedChipId) && (
        <pre style={{ margin: 0, padding: 10, borderRadius: 8, background: "#eef1e9", fontSize: 11, maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap" }}>
          {chips.find(item => item.id === expandedChipId)!.content}
        </pre>
      )}

      {activeDrawer === "checkpoints" && (
        <div style={drawerBoxStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 12 }}>Turn Checkpoints &amp; Edit from here</strong>
            <button type="button" style={compactBtnStyle} disabled={checkpointsBusy} onClick={() => void loadCheckpoints()}>
              {checkpointsBusy ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          {checkpointsError && <p className="error" role="alert">{checkpointsError}</p>}
          {rewindError && <p className="error" role="alert">{rewindError}</p>}
          {rewindReceipt && (
            <div style={{ ...pillStyle, background: "#eef1e9", borderRadius: 8, display: "flex", flexWrap: "wrap" }} role="status">
              <strong>[host receipt]</strong>
              <span>{rewindReceipt.summary}</span>
              {rewindReceipt.invalidatedCheckReceiptIds.length > 0 && (
                <span className="quiet">Invalidated checks: {rewindReceipt.invalidatedCheckReceiptIds.length}</span>
              )}
            </div>
          )}
          {(checkpointsData?.staleCheckReceiptIds.length ?? 0) > 0 && (
            <div style={warnBannerStyle}>
              [host receipt] {checkpointsData!.staleCheckReceiptIds.length} check receipt(s) invalidated by rewind. Rerun checks to verify the current state.
            </div>
          )}
          {!checkpointsBusy && (checkpointsData?.checkpoints.length ?? 0) === 0 ? (
            <p className="quiet" style={{ margin: 0, fontSize: 12 }}>No turn checkpoints recorded yet.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {(checkpointsData?.checkpoints ?? []).map(cp => (
                <div key={cp.id} style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px", borderRadius: 8, background: "#eef1e9" }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <strong style={{ fontSize: 12 }}>Turn #{cp.turnIndex}</strong>
                    <span className="quiet" style={{ fontSize: 11 }}>{cp.turnFiles.length} changed file{cp.turnFiles.length === 1 ? "" : "s"}</span>
                    <code style={{ fontSize: 11 }}>{cp.baselineCommit.slice(0, 8)}</code>
                    {cp.stale && <span style={{ ...pillStyle, background: "#f7e8ce", color: "#724314" }} title={cp.staleReason}>Stale</span>}
                    {cp.excludedExternalPaths.length > 0 && (
                      <span style={pillStyle}>{cp.excludedExternalPaths.length} external pull/merge/rebase path{cp.excludedExternalPaths.length === 1 ? "" : "s"} excluded</span>
                    )}
                    <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
                      <button type="button" style={compactBtnStyle} disabled={diffBusy} onClick={() => void openDiff(cp.turnIndex)}>View diff</button>
                      {canAct && (
                        <button type="button" style={compactBtnStyle} disabled={rewindBusy} onClick={() => {
                          setRewindTargetTurn(rewindTargetTurn === cp.turnIndex ? null : cp.turnIndex);
                          setRewindError("");
                        }}>Edit from here</button>
                      )}
                    </div>
                  </div>
                  {rewindTargetTurn === cp.turnIndex && canAct && (
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 6, borderTop: "1px solid var(--rule)" }}>
                      <button type="button" style={rewindMode === "conversation-only" ? primaryBtnStyle : compactBtnStyle} aria-pressed={rewindMode === "conversation-only"} disabled={rewindBusy} onClick={() => setRewindMode("conversation-only")}>
                        Revert conversation only
                      </button>
                      <button type="button" style={rewindMode === "conversation-and-files" ? primaryBtnStyle : compactBtnStyle} aria-pressed={rewindMode === "conversation-and-files"} disabled={rewindBusy} onClick={() => setRewindMode("conversation-and-files")}>
                        Revert conversation and files
                      </button>
                      <button type="button" style={primaryBtnStyle} disabled={rewindBusy} onClick={() => void executeRewind()}>
                        {rewindBusy ? "Rewinding…" : "Confirm rewind"}
                      </button>
                      <button type="button" style={compactBtnStyle} disabled={rewindBusy} onClick={() => setRewindTargetTurn(null)}>Cancel</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {diffError && <p className="error" role="alert">{diffError}</p>}
          {selectedDiff && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10, borderRadius: 8, border: "1px solid var(--rule)", background: "var(--paper)" }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 12 }}>
                  Turn #{selectedDiff.turnIndex} diff · {selectedDiff.baselineCommit.slice(0, 8)}..{selectedDiff.postTurnCommit.slice(0, 8)}
                </strong>
                {selectedDiff.stale && <span style={{ ...pillStyle, background: "#f7e8ce", color: "#724314" }}>Stale</span>}
                <button type="button" className="text-button" style={{ marginLeft: "auto" }} onClick={() => setSelectedDiff(null)}>Close diff</button>
              </div>
              {selectedDiff.excludedExternalPaths.length > 0 && (
                <div style={{ ...warnBannerStyle, borderRadius: 6, fontSize: 11 }}>
                  <strong>Excluded external pull/merge/rebase paths ({selectedDiff.excludedExternalPaths.length}):</strong>{" "}
                  {selectedDiff.excludedExternalPaths.join(", ")}
                </div>
              )}
              {selectedDiff.files.length === 0 ? (
                <p className="quiet" style={{ margin: 0, fontSize: 12 }}>No turn-authored file changes in this diff.</p>
              ) : selectedDiff.files.map(file => {
                const parsedLines = parseDiffLines(file.patch);
                const activeRange = diffSelection?.filePath === file.path
                  ? { lo: Math.min(diffSelection.anchor, diffSelection.focus), hi: Math.max(diffSelection.anchor, diffSelection.focus) }
                  : null;
                return (
                  <div key={file.path} style={{ display: "flex", flexDirection: "column", gap: 4, borderTop: "1px solid var(--rule)", paddingTop: 6 }}>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                      <code style={{ fontSize: 12 }}>{file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path}</code>
                      <span style={pillStyle}>{file.status}</span>
                      {activeRange && (
                        <button type="button" style={primaryBtnStyle} onClick={() => quoteDiffRange(file.path, parsedLines, activeRange.lo, activeRange.hi)}>
                          Quote diff lines
                        </button>
                      )}
                      {parsedLines.length > 0 && (
                        <button type="button" style={compactBtnStyle} onClick={() => quoteDiffRange(file.path, parsedLines, 0, parsedLines.length - 1)}>
                          Quote file
                        </button>
                      )}
                    </div>
                    <div style={{ maxHeight: 220, overflow: "auto", borderRadius: 6, background: "#202923", color: "#e4e9de", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11, padding: 6 }}>
                      {parsedLines.map((line, idx) => {
                        const selected = Boolean(activeRange && idx >= activeRange.lo && idx <= activeRange.hi);
                        return (
                          <div
                            key={`${file.path}:${idx}`}
                            role={line.selectable ? "button" : undefined}
                            tabIndex={line.selectable ? 0 : undefined}
                            onClick={line.selectable ? event => handleSelectDiffLine(file.path, idx, event.shiftKey) : undefined}
                            onKeyDown={line.selectable ? event => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                handleSelectDiffLine(file.path, idx, event.shiftKey);
                              }
                            } : undefined}
                            style={{ display: "flex", gap: 8, padding: "1px 4px", cursor: line.selectable ? "pointer" : "default", background: selected ? "rgba(90, 201, 143, 0.25)" : "transparent", whiteSpace: "pre" }}
                          >
                            <span style={{ minWidth: 34, opacity: 0.6, userSelect: "none", textAlign: "right" }}>{line.lineNumber}</span>
                            <span>{line.raw || " "}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {(checkpointsData?.rewindReceipts.length ?? 0) > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <strong style={{ fontSize: 11 }}>Rewind receipts</strong>
              {checkpointsData!.rewindReceipts.map(item => (
                <div key={item.id} style={{ ...pillStyle, borderRadius: 8 }}>
                  <strong>[host receipt]</strong>
                  <span>turn #{item.toTurnIndex}</span>
                  <span>{item.mode}</span>
                  <span className="quiet">{item.summary}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeDrawer === "composer" && (
        <div style={drawerBoxStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 12 }}>Composer with Chips &amp; 32 KiB+ Paste Auto-Fold</strong>
            <span className="quiet" style={{ fontSize: 11 }}>
              {formatBytes(utf8ByteLength(renderedPrompt))} rendered · pastes ≥ {formatBytes(FOLDED_PASTE_THRESHOLD_BYTES)} auto-fold
            </span>
          </div>
          <textarea
            aria-label="Wave P2 composer prompt"
            rows={4}
            value={composePrompt}
            disabled={!canAct || composeBusy}
            placeholder="Write your prompt or paste 32 KiB+ logs/code to auto-fold into a chip…"
            onPaste={handleComposePaste}
            onChange={event => handleComposeChange(event.target.value)}
            style={{ width: "100%", padding: 10, borderRadius: 8, border: "1px solid var(--field-rule)", fontSize: 13 }}
          />
          {composeError && <p className="error" role="alert">{composeError}</p>}
          {composeStatus && <p className="quiet" role="status" style={{ margin: 0, fontSize: 12 }}>{composeStatus}</p>}
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <button type="button" style={primaryBtnStyle} disabled={!canAct || composeBusy || !renderedPrompt.trim()} onClick={() => void submitComposed("input")}>
              {composeBusy ? "Sending…" : "Send with chips"}
            </button>
            {followUpSupported && (
              <>
                <button type="button" style={compactBtnStyle} disabled={!canAct || composeBusy || !renderedPrompt.trim()} onClick={() => void submitComposed("queue")}>Queue</button>
                <button type="button" style={compactBtnStyle} disabled={!canAct || composeBusy || !renderedPrompt.trim()} onClick={() => void submitComposed("steer")}>Steer</button>
              </>
            )}
            <button type="button" style={compactBtnStyle} disabled={!canAct || composeBusy || !renderedPrompt.trim() || renderedPrompt.length > 32000} onClick={copyComposedToMainDraft}>
              Copy to main draft
            </button>
            {chips.length > 0 && (
              <button type="button" className="text-button" disabled={composeBusy} onClick={onClearChips}>Clear chips</button>
            )}
          </div>
        </div>
      )}

      {activeDrawer === "side" && (
        <div style={drawerBoxStyle}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <strong style={{ fontSize: 12 }}>Read-only /side</strong>
            <span style={pillStyle}>{sideChat?.readOnlyVerified ? "Read-only verified" : "Read-only side thread"}</span>
            {sideChat?.pinnedBaseCommit && <code style={{ fontSize: 11 }}>base {sideChat.pinnedBaseCommit.slice(0, 8)}</code>}
            <div style={{ display: "flex", alignItems: "center", gap: 4, marginLeft: "auto" }}>
              <span className="quiet" style={{ fontSize: 11 }}>Add mode:</span>
              <select aria-label="Add to chat mode" value={sidePromoteMode} onChange={event => { pendingSidePromoteRef.current = null; setSidePromoteMode(event.target.value as SideChatPromoteMode); }} style={compactFieldStyle}>
                <option value="queue">Queue</option>
                <option value="steer">Steer</option>
                <option value="input">Send now</option>
              </select>
              <button type="button" style={compactBtnStyle} disabled={sideBusy} onClick={() => void loadSideChat()}>{sideBusy ? "…" : "Refresh"}</button>
            </div>
          </div>
          {sideError && <p className="error" role="alert">{sideError}</p>}
          {sideStatus && <p className="quiet" role="status" style={{ margin: 0, fontSize: 12 }}>{sideStatus}</p>}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240, overflow: "auto" }}>
            {(sideChat?.turns ?? []).length === 0 ? (
              <p className="quiet" style={{ margin: 0, fontSize: 12 }}>Ask an ephemeral question without modifying the workspace or polluting the main thread.</p>
            ) : sideChat!.turns.map(turn => (
              <div key={turn.id} style={{ display: "flex", flexDirection: "column", gap: 4, padding: "8px 10px", borderRadius: 8, background: turn.role === "user" ? "#e7eee3" : "#eef1e9" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <strong style={{ fontSize: 11 }}>{turn.role === "user" ? "You (/side)" : "Side answer"}</strong>
                  <span className="quiet" style={{ fontSize: 11 }}>{new Date(turn.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  {turn.promotedAt && <span style={pillStyle}>Added to chat</span>}
                  {canAct && turn.role === "assistant" && (
                    <button type="button" style={{ ...compactBtnStyle, marginLeft: "auto" }} disabled={Boolean(sidePromotingId)} onClick={() => void handlePromoteSideTurn(turn.id)}>
                      {sidePromotingId === turn.id ? "Adding…" : "Add to chat"}
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>{turn.text}</div>
              </div>
            ))}
          </div>
          {canAct && (
            <form onSubmit={handleAskSide} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <input aria-label="Ask /side question" value={sideQuestion} onChange={event => { pendingSideAskRef.current = null; setSideQuestion(event.target.value); }} placeholder="Ask a read-only /side question…" style={{ ...compactFieldStyle, flex: "1 1 260px" }} />
              <button type="submit" style={primaryBtnStyle} disabled={sideAsking || !sideQuestion.trim()}>{sideAsking ? "Asking…" : "Ask /side"}</button>
            </form>
          )}
        </div>
      )}

      {activeDrawer === "pr-watch" && (
        <div style={drawerBoxStyle}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: 12 }}>Bounded PR Watch (min 2m poll · max {PR_WATCH_MAX_COMMENT_WAKES} wakes)</strong>
            <button type="button" style={compactBtnStyle} disabled={watchBusy} onClick={() => void loadWatches()}>{watchBusy ? "Refreshing…" : "Refresh"}</button>
          </div>
          {watchError && <p className="error" role="alert">{watchError}</p>}
          {watchStatus && <p className="quiet" role="status" style={{ margin: 0, fontSize: 12 }}>{watchStatus}</p>}
          {canAct && (
            <form onSubmit={handleRegisterWatch} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <input aria-label="Repository slug" value={watchRepoSlug} onChange={event => { pendingWatchRef.current = null; setWatchRepoSlug(event.target.value); }} placeholder="owner/repo" style={{ ...compactFieldStyle, flex: "1 1 140px" }} />
              <input aria-label="Branch name" value={watchBranch} onChange={event => { pendingWatchRef.current = null; setWatchBranch(event.target.value); }} placeholder="feat/branch" style={{ ...compactFieldStyle, flex: "1 1 130px" }} />
              <input aria-label="Pull request number" type="number" min={1} value={watchPrNumber} onChange={event => { pendingWatchRef.current = null; setWatchPrNumber(event.target.value); }} placeholder="PR #" style={{ ...compactFieldStyle, width: 90 }} />
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input type="checkbox" checked={watchPrePushConfirmed} onChange={event => { pendingWatchRef.current = null; setWatchPrePushConfirmed(event.target.checked); }} />
                <span>Pre-push checks confirmed</span>
              </label>
              <button type="submit" style={primaryBtnStyle} disabled={watchSubmitting || !watchRepoSlug.trim() || !watchBranch.trim() || Number(watchPrNumber) < 1}>
                {watchSubmitting ? "Watching…" : "Watch PR"}
              </button>
            </form>
          )}
          {watches.length === 0 ? (
            <p className="quiet" style={{ margin: 0, fontSize: 12 }}>No PR watches registered for this project.</p>
          ) : watches.map(watch => (
            <div key={watch.id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "6px 10px", borderRadius: 8, background: "#eef1e9" }}>
              <strong style={{ fontSize: 12 }}>{watch.repoSlug}#{watch.prNumber}</strong>
              <code style={{ fontSize: 11 }}>{watch.branch}</code>
              <span style={pillStyle}>{watch.active ? "Active" : `Stopped${watch.exhaustedReason ? `: ${watch.exhaustedReason}` : ""}`}</span>
              <span className="quiet" style={{ fontSize: 11 }}>Wakes {watch.commentWakesEmitted}/{watch.maxCommentWakes} · {Math.round(watch.pollIntervalMs / 60000)}m</span>
              <span style={pillStyle}>{watch.prePushConfirmed ? "Pre-push confirmed" : "Pre-push unconfirmed"}</span>
              {canAct && (
                <button type="button" style={{ ...compactBtnStyle, marginLeft: "auto" }} disabled={watchBusy} onClick={() => void handleDeleteWatch(watch.id)}>Remove</button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
