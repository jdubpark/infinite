import { useRef, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import * as Crypto from "expo-crypto";
import {
  api,
  ApiError,
  askSideChat,
  ControlRefusal,
  conversationSnapshot,
  createFollowUp,
  deletePrWatch,
  FOLDED_PASTE_THRESHOLD_BYTES,
  getSideChat,
  getTurnDiff,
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
  type ChatMessage,
  type ComposerQuoteChip,
  type Connection,
  type Me,
  type PrWatchRegistration,
  type SessionDetail,
  type SideChatPromoteMode,
  type SideChatRecord,
  type Thread,
  type ThreadCheckpointsResponse,
  type ThreadRewindMode,
  type ThreadRewindReceipt,
  type TurnDiffResult,
} from "../../api/client";
import { Button } from "../../components/Button";
import { Card, Chip, Sheet } from "../../components/Glass";
import { theme } from "../../theme";

export type { ComposerQuoteChip };

type SheetTab = "checkpoints" | "compose" | "side" | "pr-watch";
type ParsedDiffLine = { raw: string; lineNumber: number; selectable: boolean };
type DiffSelection = { filePath: string; anchor: number; focus: number };

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;
}

function isTerminalClientRefusal(error: unknown): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

function chipTitle(chip: ComposerQuoteChip): string {
  const kind = chip.kind === "diff-quote" ? "Diff" : chip.kind === "assistant-cite" ? "Cite" : "Paste";
  const range = chip.startLine !== undefined
    ? `:${chip.startLine}${chip.endLine && chip.endLine !== chip.startLine ? `-${chip.endLine}` : ""}`
    : "";
  return `${kind} · ${chip.label}${range} (${formatBytes(chip.byteLength)})`;
}

function parseDiffLines(patch: string): ParsedDiffLine[] {
  const rawLines = patch.split(/\r?\n/);
  const result: ParsedDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  let sawHunk = false;
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunkMatch) {
      sawHunk = true;
      oldLine = Math.max(1, Number(hunkMatch[1]));
      newLine = Math.max(1, Number(hunkMatch[2]));
      result.push({ raw, lineNumber: i + 1, selectable: false });
      continue;
    }
    if (!sawHunk && (raw.startsWith("diff --git") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ "))) {
      result.push({ raw, lineNumber: i + 1, selectable: false });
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
      result.push({ raw, lineNumber: i + 1, selectable: false });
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

export function foldPasteChange(
  previous: string,
  next: string,
  onText: (value: string) => void,
  onAddChip: (chip: ComposerQuoteChip) => void,
) {
  if (!shouldAutoFoldPaste(next)) {
    onText(next);
    return;
  }
  let prefix = 0;
  const maxPrefix = Math.min(previous.length, next.length);
  while (prefix < maxPrefix && previous[prefix] === next[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(previous.length - prefix, next.length - prefix);
  while (suffix < maxSuffix && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
  const inserted = next.slice(prefix, next.length - suffix);
  const folded = shouldAutoFoldPaste(inserted) ? inserted : next;
  const remaining = shouldAutoFoldPaste(inserted) ? next.slice(0, prefix) + next.slice(next.length - suffix) : "";
  const byteLength = utf8ByteLength(folded);
  onAddChip({
    id: Crypto.randomUUID(),
    kind: "folded-paste",
    label: `Pasted text (${formatBytes(byteLength)})`,
    content: folded,
    byteLength,
  });
  onText(remaining);
}

const SPRITE_PREVIEW_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(sprites\.app|sprites\.dev|fly\.dev)$/;
const TEST_PREVIEW_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|192\.0\.2\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))$/;

export function safeSpritePreviewUrl(raw: string | undefined): string | undefined {
  const match = raw ? /^(https?):\/\/([^/?#]*)([/?#].*)?$/i.exec(raw) : null;
  const authority = match ? /^(\[::1\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(match[2]!) : null;
  if (!match || !authority || Number(authority[2] ?? 0) > 65535) return undefined;
  const host = authority[1]!.toLowerCase();
  const https = match[1]!.toLowerCase() === "https";
  return TEST_PREVIEW_HOST.test(host) || (https && SPRITE_PREVIEW_HOST.test(host)) ? raw : undefined;
}

export async function sendComposedWithChips(
  connection: Connection,
  sessionId: string,
  prompt: string,
  chips: readonly ComposerQuoteChip[],
  requestId = Crypto.randomUUID(),
  control?: string,
): Promise<void> {
  const text = renderComposerPromptWithChips(prompt, chips).trim();
  if (!text) return;
  const receipt = await api<{ state: string }>(connection, `/sessions/${encodeURIComponent(sessionId)}/input`, {
    method: "POST",
    body: { requestId, text, submit: true },
    control,
  });
  if (receipt.state !== "delivered") {
    throw new Error("Delivery is uncertain. Check the terminal before retrying.");
  }
}

export function WaveP2Controls({
  connection,
  session,
  thread,
  role,
  online,
  chips,
  onChipsChange,
  onApplyDraft,
  onRewound,
  controlLease,
}: {
  connection: Connection;
  session: SessionDetail;
  thread: Thread | null;
  role?: Me["role"];
  online: boolean;
  chips: ComposerQuoteChip[];
  onChipsChange: (chips: ComposerQuoteChip[]) => void;
  onApplyDraft: (text: string) => void;
  onRewound: () => void;
  controlLease?: () => string | undefined;
}) {
  const effectiveThreadId = thread?.id ?? session.threadId ?? session.id;
  const projectId = session.projectId ?? thread?.projectId;
  const canAct = Boolean(online && role && role !== "viewer");

  const [visible, setVisible] = useState(false);
  const [tab, setTab] = useState<SheetTab>("checkpoints");
  const [expandedChipId, setExpandedChipId] = useState<string | null>(null);

  const [checkpointsData, setCheckpointsData] = useState<ThreadCheckpointsResponse | null>(null);
  const [cpBusy, setCpBusy] = useState(false);
  const [cpError, setCpError] = useState("");
  const [diff, setDiff] = useState<TurnDiffResult | null>(null);
  const [diffSelection, setDiffSelection] = useState<DiffSelection | null>(null);
  const [rewindTurn, setRewindTurn] = useState<number | null>(null);
  const [rewindMode, setRewindMode] = useState<ThreadRewindMode>("conversation-only");
  const [rewindReceipt, setRewindReceipt] = useState<ThreadRewindReceipt | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const pendingRewindRef = useRef<{ key: string; requestId: string } | null>(null);

  const [composePrompt, setComposePrompt] = useState("");
  const [composeBusy, setComposeBusy] = useState(false);
  const [composeStatus, setComposeStatus] = useState("");
  const [citeMessages, setCiteMessages] = useState<ChatMessage[]>([]);
  const [citeBusy, setCiteBusy] = useState(false);
  const pendingComposeRef = useRef<{ signature: string; requestId: string } | null>(null);

  const [sideChat, setSideChat] = useState<SideChatRecord | null>(null);
  const [sideBusy, setSideBusy] = useState(false);
  const [sideQuestion, setSideQuestion] = useState("");
  const [sidePromoteMode, setSidePromoteMode] = useState<SideChatPromoteMode>("queue");
  const [sidePromotingId, setSidePromotingId] = useState<string | null>(null);
  const [sideNote, setSideNote] = useState("");
  const pendingSideAskRef = useRef<{ q: string; requestId: string } | null>(null);
  const pendingSidePromoteRef = useRef<{ key: string; requestId: string } | null>(null);

  const [watches, setWatches] = useState<PrWatchRegistration[]>([]);
  const [watchBusy, setWatchBusy] = useState(false);
  const [watchRepo, setWatchRepo] = useState("");
  const [watchBranch, setWatchBranch] = useState("");
  const [watchPr, setWatchPr] = useState("");
  const [watchPrePush, setWatchPrePush] = useState(false);
  const pendingWatchRef = useRef<{ signature: string; requestId: string } | null>(null);
  const [autoRotateBusy, setAutoRotateBusy] = useState(false);
  const [autoRotateOverride, setAutoRotateOverride] = useState<boolean | null>(null);
  const [watchNotice, setWatchNotice] = useState("");

  async function loadCheckpoints() {
    setCpBusy(true);
    setCpError("");
    try {
      setCheckpointsData(await listThreadCheckpoints(connection, effectiveThreadId));
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingRewindRef.current = null;
      setCpError((error as Error).message);
    } finally {
      setCpBusy(false);
    }
  }

  async function loadSideChat() {
    setSideBusy(true);
    try {
      const res = await getSideChat(connection, effectiveThreadId);
      setSideChat(res.sideChat);
    } catch (error) {
      setSideNote((error as Error).message);
    } finally {
      setSideBusy(false);
    }
  }

  async function loadCiteMessages() {
    setCiteBusy(true);
    try {
      const snap = await conversationSnapshot(connection, session.id, 0, 60);
      setCiteMessages(snap.messages.filter(m => m.role !== "user" && m.role !== "tool" && m.text.trim().length > 0).slice(-10).reverse());
    } catch {
      setCiteMessages([]);
    } finally {
      setCiteBusy(false);
    }
  }

  async function loadWatches() {
    if (!projectId) return;
    setWatchBusy(true);
    try {
      const res = await listPrWatches(connection, projectId);
      setWatches(res.watches);
    } catch (error) {
      setWatchNotice((error as Error).message);
    } finally {
      setWatchBusy(false);
    }
  }

  function openSheetTab(next: SheetTab) {
    setTab(next);
    setVisible(true);
    if (next === "checkpoints") void loadCheckpoints();
    else if (next === "side") void loadSideChat();
    else if (next === "compose") void loadCiteMessages();
    else if (next === "pr-watch") void loadWatches();
  }

  async function openTurnDiff(turnIndex: number) {
    setCpBusy(true);
    setCpError("");
    setDiffSelection(null);
    try {
      setDiff(await getTurnDiff(connection, effectiveThreadId, turnIndex));
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingRewindRef.current = null;
      setCpError((error as Error).message);
    } finally {
      setCpBusy(false);
    }
  }

  async function confirmRewind() {
    if (rewindTurn === null || !canAct || rewindBusy) return;
    const key = `${effectiveThreadId}:${rewindTurn}:${rewindMode}`;
    const requestId = pendingRewindRef.current?.key === key ? pendingRewindRef.current.requestId : Crypto.randomUUID();
    pendingRewindRef.current = { key, requestId };
    setRewindBusy(true);
    setCpError("");
    try {
      const receipt = await rewindThread(connection, effectiveThreadId, { requestId, turnIndex: rewindTurn, mode: rewindMode });
      pendingRewindRef.current = null;
      setRewindReceipt(receipt);
      setRewindTurn(null);
      setDiff(null);
      onRewound();
      await loadCheckpoints();
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingRewindRef.current = null;
      setCpError((error as Error).message);
    } finally {
      setRewindBusy(false);
    }
  }

  function selectDiffLine(filePath: string, index: number) {
    setDiffSelection(prev => {
      if (!prev || prev.filePath !== filePath) return { filePath, anchor: index, focus: index };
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
    onChipsChange([...chips, {
      id: Crypto.randomUUID(),
      kind: "diff-quote",
      label: filePath,
      filePath,
      startLine,
      endLine,
      turnIndex: diff?.turnIndex,
      content,
      byteLength: utf8ByteLength(content),
    }]);
    setComposeStatus(`Quoted ${filePath}:${startLine}${endLine > startLine ? `-${endLine}` : ""}.`);
  }

  function citeAssistantMessage(message: ChatMessage) {
    const snippet = message.text.trim();
    if (!snippet) return;
    const first = snippet.split(/\r?\n/)[0]?.slice(0, 42) ?? "Agent response";
    onChipsChange([...chips, {
      id: Crypto.randomUUID(),
      kind: "assistant-cite",
      label: `Agent: ${first}${snippet.length > 42 ? "…" : ""}`,
      messageId: message.id,
      content: snippet,
      byteLength: utf8ByteLength(snippet),
    }]);
    setComposeStatus("Added Cite chip to composer.");
  }

  const renderedPrompt = renderComposerPromptWithChips(composePrompt, chips);

  async function submitCompose(action: "input" | "queue" | "steer") {
    const text = renderedPrompt.trim();
    if (!text || !canAct || composeBusy) return;
    const signature = `${action}:${text}`;
    const requestId = pendingComposeRef.current?.signature === signature ? pendingComposeRef.current.requestId : Crypto.randomUUID();
    pendingComposeRef.current = { signature, requestId };
    setComposeBusy(true);
    setComposeStatus("");
    try {
      if (action === "input") {
        await sendComposedWithChips(connection, session.id, composePrompt, chips, requestId, controlLease?.());
        setComposeStatus("Delivered prompt with attachments.");
      } else {
        await createFollowUp(connection, session.id, { requestId, revision: 1, text, mode: action });
        setComposeStatus(action === "steer" ? "Queued to steer." : "Queued for next turn.");
      }
      pendingComposeRef.current = null;
      setComposePrompt("");
      onChipsChange([]);
      onRewound();
    } catch (error) {
      if (isTerminalClientRefusal(error) && !(error instanceof ControlRefusal)) pendingComposeRef.current = null;
      setComposeStatus((error as Error).message);
    } finally {
      setComposeBusy(false);
    }
  }

  async function submitSideAsk() {
    const question = sideQuestion.trim();
    if (!question || !canAct || sideBusy) return;
    const requestId = pendingSideAskRef.current?.q === question ? pendingSideAskRef.current.requestId : Crypto.randomUUID();
    pendingSideAskRef.current = { q: question, requestId };
    setSideBusy(true);
    setSideNote("");
    try {
      const res = await askSideChat(connection, effectiveThreadId, { requestId, question });
      pendingSideAskRef.current = null;
      setSideChat(res.sideChat);
      setSideQuestion("");
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingSideAskRef.current = null;
      setSideNote((error as Error).message);
    } finally {
      setSideBusy(false);
    }
  }

  async function handlePromoteSideTurn(sideTurnId: string) {
    if (!canAct || sidePromotingId) return;
    const key = `${effectiveThreadId}:${sideTurnId}:${sidePromoteMode}`;
    const requestId = pendingSidePromoteRef.current?.key === key ? pendingSidePromoteRef.current.requestId : Crypto.randomUUID();
    pendingSidePromoteRef.current = { key, requestId };
    setSidePromotingId(sideTurnId);
    setSideNote("");
    try {
      const res = await promoteSideTurn(connection, effectiveThreadId, { requestId, sideTurnId, mode: sidePromoteMode });
      pendingSidePromoteRef.current = null;
      setSideChat(res.sideChat);
      setSideNote(`Added to chat (${res.promoted.mode}).`);
      onRewound();
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingSidePromoteRef.current = null;
      setSideNote((error as Error).message);
    } finally {
      setSidePromotingId(null);
    }
  }

  async function submitPrWatch() {
    if (!projectId || !canAct || watchBusy) return;
    const repoSlug = watchRepo.trim();
    const branch = watchBranch.trim();
    const prNumber = Number(watchPr.trim());
    if (!repoSlug || !branch || !Number.isInteger(prNumber) || prNumber < 1) return;
    const signature = `${projectId}:${repoSlug}:${branch}:${prNumber}:${watchPrePush}`;
    const requestId = pendingWatchRef.current?.signature === signature ? pendingWatchRef.current.requestId : Crypto.randomUUID();
    pendingWatchRef.current = { signature, requestId };
    setWatchBusy(true);
    setWatchNotice("");
    try {
      const reg = await registerPrWatch(connection, {
        requestId,
        projectId,
        threadId: (thread?.id ?? session.threadId) || undefined,
        repoSlug,
        branch,
        prNumber,
        prePushConfirmed: watchPrePush,
        pollIntervalMs: PR_WATCH_POLL_INTERVAL_MS,
        maxCommentWakes: PR_WATCH_MAX_COMMENT_WAKES,
      });
      pendingWatchRef.current = null;
      setWatches(prev => [reg, ...prev.filter(item => item.id !== reg.id)]);
      setWatchRepo("");
      setWatchBranch("");
      setWatchPr("");
      setWatchPrePush(false);
      setWatchNotice(`Watching ${reg.repoSlug}#${reg.prNumber}.`);
    } catch (error) {
      if (isTerminalClientRefusal(error)) pendingWatchRef.current = null;
      setWatchNotice((error as Error).message);
    } finally {
      setWatchBusy(false);
    }
  }

  const autoRotateEnabled = autoRotateOverride ?? Boolean(thread?.autoRotateEnabled);

  async function handleToggleAutoRotate() {
    if (!online || role !== "owner" || !thread || autoRotateBusy) return;
    const next = !autoRotateEnabled;
    setAutoRotateBusy(true);
    try {
      const updated = await updateThreadPolicy(connection, thread.id, { autoRotateEnabled: next });
      setAutoRotateOverride(updated.autoRotateEnabled);
      onRewound();
    } catch (error) {
      Alert.alert("Policy update failed", (error as Error).message);
    } finally {
      setAutoRotateBusy(false);
    }
  }

  return (
    <View style={s.root}>
      <View style={s.bar}>
        <Chip label="Checkpoints" selected={visible && tab === "checkpoints"} onPress={() => openSheetTab("checkpoints")} />
        <Chip label={`Compose${chips.length ? ` (${chips.length})` : ""}`} selected={visible && tab === "compose"} onPress={() => openSheetTab("compose")} />
        <Chip label="/side" selected={visible && tab === "side"} onPress={() => openSheetTab("side")} />
        <Chip label="PR Watch" selected={visible && tab === "pr-watch"} onPress={() => openSheetTab("pr-watch")} />
        {role === "owner" && thread ? (
          <Chip
            label={autoRotateBusy ? "Auto-rotate…" : `Auto-rotate: ${autoRotateEnabled ? "On" : "Off"}`}
            selected={autoRotateEnabled}
            onPress={() => void handleToggleAutoRotate()}
          />
        ) : null}
      </View>

      {chips.length > 0 ? (
        <View style={s.chipsRow}>
          {chips.map(chip => (
            <Chip
              key={chip.id}
              label={`${chipTitle(chip)} ×`}
              selected={expandedChipId === chip.id}
              onPress={() => Alert.alert(chipTitle(chip), chip.content.slice(0, 600), [
                { text: expandedChipId === chip.id ? "Hide inline" : "Preview inline", onPress: () => setExpandedChipId(expandedChipId === chip.id ? null : chip.id) },
                { text: "Remove", style: "destructive", onPress: () => onChipsChange(chips.filter(item => item.id !== chip.id)) },
                { text: "Close", style: "cancel" },
              ])}
            />
          ))}
        </View>
      ) : null}

      {expandedChipId && chips.find(item => item.id === expandedChipId) ? (
        <Card style={s.previewCard}>
          <Text style={s.monoSmall} numberOfLines={8}>{chips.find(item => item.id === expandedChipId)!.content}</Text>
        </Card>
      ) : null}

      <Sheet visible={visible} onClose={() => setVisible(false)} title="Session Tools">
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.sheetTabs}>
          <Chip label="Checkpoints" selected={tab === "checkpoints"} onPress={() => openSheetTab("checkpoints")} />
          <Chip label={`Compose (${chips.length})`} selected={tab === "compose"} onPress={() => openSheetTab("compose")} />
          <Chip label="/side" selected={tab === "side"} onPress={() => openSheetTab("side")} />
          <Chip label="PR Watch" selected={tab === "pr-watch"} onPress={() => openSheetTab("pr-watch")} />
        </ScrollView>

        <ScrollView style={s.sheetScroll} contentContainerStyle={s.sheetContent} keyboardShouldPersistTaps="handled">
          {tab === "checkpoints" ? (
            <>
              <View style={s.rowBetween}>
                <Text style={s.sectionTitle}>Checkpoints &amp; Edit from here</Text>
                <Button compact secondary title={cpBusy ? "Loading…" : "Refresh"} disabled={cpBusy} onPress={() => void loadCheckpoints()} />
              </View>
              {cpError ? <Text style={s.errText}>{cpError}</Text> : null}
              {rewindReceipt ? (
                <Card attention><Text style={s.smallStrong}>[host receipt] {rewindReceipt.summary}</Text></Card>
              ) : null}
              {(checkpointsData?.staleCheckReceiptIds.length ?? 0) > 0 ? (
                <Card attention>
                  <Text style={s.warnText}>
                    [host receipt] {checkpointsData!.staleCheckReceiptIds.length} check receipt(s) invalidated by rewind. Rerun checks.
                  </Text>
                </Card>
              ) : null}
              {!(checkpointsData?.checkpoints.length ?? 0) && !cpBusy ? (
                <Text style={s.muted}>No turn checkpoints recorded yet.</Text>
              ) : (checkpointsData?.checkpoints ?? []).map(cp => (
                <Card key={cp.id}>
                  <View style={s.rowBetween}>
                    <Text style={s.strong}>Turn #{cp.turnIndex} · {cp.baselineCommit.slice(0, 8)}</Text>
                    {cp.stale ? <Chip label="Stale" tone="attention" /> : null}
                  </View>
                  <Text style={s.muted}>
                    {cp.turnFiles.length} changed file{cp.turnFiles.length === 1 ? "" : "s"}
                    {cp.excludedExternalPaths.length > 0 ? ` · ${cp.excludedExternalPaths.length} external excluded` : ""}
                  </Text>
                  <View style={s.rowWrap}>
                    <Button compact secondary title="View diff" disabled={cpBusy} onPress={() => void openTurnDiff(cp.turnIndex)} />
                    {canAct ? (
                      <Button compact secondary title="Edit from here" disabled={rewindBusy} onPress={() => setRewindTurn(rewindTurn === cp.turnIndex ? null : cp.turnIndex)} />
                    ) : null}
                  </View>
                  {rewindTurn === cp.turnIndex && canAct ? (
                    <View style={s.rewindBox}>
                      <View style={s.rowWrap}>
                        <Chip label="Revert conversation only" selected={rewindMode === "conversation-only"} onPress={() => setRewindMode("conversation-only")} />
                        <Chip label="Revert conversation and files" selected={rewindMode === "conversation-and-files"} onPress={() => setRewindMode("conversation-and-files")} />
                      </View>
                      <View style={s.rowWrap}>
                        <Button compact busy={rewindBusy} title="Confirm rewind" onPress={() => void confirmRewind()} />
                        <Button compact secondary title="Cancel" onPress={() => setRewindTurn(null)} />
                      </View>
                    </View>
                  ) : null}
                </Card>
              ))}

              {diff ? (
                <Card>
                  <View style={s.rowBetween}>
                    <Text style={s.strong}>Turn #{diff.turnIndex} diff · {diff.baselineCommit.slice(0, 8)}..{diff.postTurnCommit.slice(0, 8)}</Text>
                    <Button compact secondary title="Close" onPress={() => setDiff(null)} />
                  </View>
                  {diff.excludedExternalPaths.length > 0 ? (
                    <Text style={s.warnText}>
                      Excluded external pull/merge/rebase paths: {diff.excludedExternalPaths.join(", ")}
                    </Text>
                  ) : null}
                  {diff.files.map(file => {
                    const parsed = parseDiffLines(file.patch);
                    const range = diffSelection?.filePath === file.path
                      ? { lo: Math.min(diffSelection.anchor, diffSelection.focus), hi: Math.max(diffSelection.anchor, diffSelection.focus) }
                      : null;
                    return (
                      <View key={file.path} style={s.diffFile}>
                        <View style={s.rowBetween}>
                          <Text style={s.monoSmall} numberOfLines={1}>{file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path}</Text>
                          {range ? (
                            <Button compact title="Quote diff lines" onPress={() => quoteDiffRange(file.path, parsed, range.lo, range.hi)} />
                          ) : null}
                        </View>
                        <View style={s.diffCodeBox}>
                          {parsed.map((line, idx) => {
                            const selected = Boolean(range && idx >= range.lo && idx <= range.hi);
                            return (
                              <Pressable key={`${file.path}:${idx}`} disabled={!line.selectable} onPress={() => selectDiffLine(file.path, idx)}
                                style={[s.diffLine, selected && s.diffLineSelected]}>
                                <Text style={s.diffNum}>{line.lineNumber}</Text>
                                <Text style={s.diffCode}>{line.raw || " "}</Text>
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    );
                  })}
                </Card>
              ) : null}
            </>
          ) : null}

          {tab === "compose" ? (
            <>
              <View style={s.rowBetween}>
                <Text style={s.sectionTitle}>Composer &amp; Cite</Text>
                <Text style={s.muted}>{formatBytes(utf8ByteLength(renderedPrompt))} · auto-folds ≥ {formatBytes(FOLDED_PASTE_THRESHOLD_BYTES)}</Text>
              </View>
              <TextInput
                multiline
                value={composePrompt}
                onChangeText={next => foldPasteChange(composePrompt, next, setComposePrompt, chip => onChipsChange([...chips, chip]))}
                placeholder="Write a prompt or paste 32 KiB+ text to auto-fold into a chip…"
                placeholderTextColor={theme.colors.placeholder}
                style={s.input}
                editable={canAct && !composeBusy}
              />
              {composeStatus ? <Text style={s.smallStrong}>{composeStatus}</Text> : null}
              <View style={s.rowWrap}>
                <Button compact busy={composeBusy} title="Send with chips" disabled={!canAct || !renderedPrompt.trim()} onPress={() => void submitCompose("input")} />
                <Button compact secondary title="Queue" disabled={!canAct || composeBusy || !renderedPrompt.trim()} onPress={() => void submitCompose("queue")} />
                <Button compact secondary title="Steer" disabled={!canAct || composeBusy || !renderedPrompt.trim()} onPress={() => void submitCompose("steer")} />
                {renderedPrompt.trim().length > 0 && renderedPrompt.length <= 32000 ? (
                  <Button compact secondary title="Copy to bar" onPress={() => { onApplyDraft(renderedPrompt); setComposePrompt(""); setComposeStatus("Copied to main bar."); }} />
                ) : null}
              </View>

              <View style={s.rowBetween}>
                <Text style={s.sectionTitle}>Cite assistant message</Text>
                <Button compact secondary title={citeBusy ? "…" : "Refresh"} disabled={citeBusy} onPress={() => void loadCiteMessages()} />
              </View>
              {citeMessages.length === 0 ? (
                <Text style={s.muted}>No assistant messages available to cite.</Text>
              ) : citeMessages.map(msg => (
                <Card key={msg.id}>
                  <Text style={s.small} numberOfLines={3}>{msg.text}</Text>
                  <View style={s.rowWrap}>
                    <Button compact secondary title="Cite" onPress={() => citeAssistantMessage(msg)} />
                  </View>
                </Card>
              ))}
            </>
          ) : null}

          {tab === "side" ? (
            <>
              <View style={s.rowBetween}>
                <Text style={s.sectionTitle}>Read-only /side</Text>
                <Chip label={sideChat?.readOnlyVerified ? "Read-only verified" : "Read-only"} />
              </View>
              {sideChat?.pinnedBaseCommit ? <Text style={s.muted}>Base commit {sideChat.pinnedBaseCommit.slice(0, 8)}</Text> : null}
              <View style={s.rowWrap}>
                <Chip label="Add: Queue" selected={sidePromoteMode === "queue"} onPress={() => { pendingSidePromoteRef.current = null; setSidePromoteMode("queue"); }} />
                <Chip label="Add: Steer" selected={sidePromoteMode === "steer"} onPress={() => { pendingSidePromoteRef.current = null; setSidePromoteMode("steer"); }} />
                <Chip label="Add: Send now" selected={sidePromoteMode === "input"} onPress={() => { pendingSidePromoteRef.current = null; setSidePromoteMode("input"); }} />
              </View>
              {sideNote ? <Text style={s.smallStrong}>{sideNote}</Text> : null}
              {(sideChat?.turns ?? []).map(turn => (
                <Card key={turn.id}>
                  <View style={s.rowBetween}>
                    <Text style={s.strong}>{turn.role === "user" ? "You (/side)" : "Side answer"}</Text>
                    {turn.promotedAt ? <Chip label="Added to chat" /> : null}
                  </View>
                  <Text style={s.small}>{turn.text}</Text>
                  {canAct && turn.role === "assistant" ? (
                    <View style={s.rowWrap}>
                      <Button compact busy={sidePromotingId === turn.id} title="Add to chat" disabled={Boolean(sidePromotingId)} onPress={() => void handlePromoteSideTurn(turn.id)} />
                    </View>
                  ) : null}
                </Card>
              ))}
              {canAct ? (
                <View style={s.askBox}>
                  <TextInput
                    value={sideQuestion}
                    onChangeText={next => { pendingSideAskRef.current = null; setSideQuestion(next); }}
                    placeholder="Ask a read-only /side question…"
                    placeholderTextColor={theme.colors.placeholder}
                    style={s.input}
                  />
                  <Button compact busy={sideBusy} title="Ask /side" disabled={!sideQuestion.trim() || sideBusy} onPress={() => void submitSideAsk()} />
                </View>
              ) : null}
            </>
          ) : null}

          {tab === "pr-watch" ? (
            <>
              <View style={s.rowBetween}>
                <Text style={s.sectionTitle}>Bounded PR Watch</Text>
                <Text style={s.muted}>min 2m poll · max {PR_WATCH_MAX_COMMENT_WAKES} wakes</Text>
              </View>
              {watchNotice ? <Text style={s.smallStrong}>{watchNotice}</Text> : null}
              {!projectId ? (
                <Text style={s.muted}>No project binding on this session.</Text>
              ) : canAct ? (
                <Card>
                  <TextInput value={watchRepo} onChangeText={next => { pendingWatchRef.current = null; setWatchRepo(next); }} placeholder="owner/repo" placeholderTextColor={theme.colors.placeholder} style={s.singleInput} autoCapitalize="none" />
                  <TextInput value={watchBranch} onChangeText={next => { pendingWatchRef.current = null; setWatchBranch(next); }} placeholder="feat/branch" placeholderTextColor={theme.colors.placeholder} style={s.singleInput} autoCapitalize="none" />
                  <TextInput value={watchPr} onChangeText={next => { pendingWatchRef.current = null; setWatchPr(next); }} placeholder="PR #" placeholderTextColor={theme.colors.placeholder} keyboardType="number-pad" style={s.singleInput} />
                  <View style={s.rowWrap}>
                    <Chip label={watchPrePush ? "Pre-push checks confirmed ✓" : "Pre-push checks confirmed?"} selected={watchPrePush} onPress={() => { pendingWatchRef.current = null; setWatchPrePush(!watchPrePush); }} />
                    <Button compact busy={watchBusy} title="Watch PR" disabled={!watchRepo.trim() || !watchBranch.trim() || Number(watchPr) < 1} onPress={() => void submitPrWatch()} />
                  </View>
                </Card>
              ) : null}
              {watches.map(watch => (
                <Card key={watch.id}>
                  <View style={s.rowBetween}>
                    <Text style={s.strong}>{watch.repoSlug}#{watch.prNumber}</Text>
                    <Chip label={watch.active ? "Active" : `Stopped`} tone={watch.active ? undefined : "attention"} />
                  </View>
                  <Text style={s.muted}>
                    {watch.branch} · Wakes {watch.commentWakesEmitted}/{watch.maxCommentWakes} · {watch.prePushConfirmed ? "Pre-push confirmed" : "Unconfirmed"}
                  </Text>
                  {canAct ? (
                    <View style={s.rowWrap}>
                      <Button compact destructive title="Remove" disabled={watchBusy} onPress={() => void deletePrWatch(connection, watch.id).then(() => setWatches(prev => prev.filter(item => item.id !== watch.id)))} />
                    </View>
                  ) : null}
                </Card>
              ))}
            </>
          ) : null}
        </ScrollView>
      </Sheet>
    </View>
  );
}

const s = StyleSheet.create({
  root: { gap: 6 },
  bar: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chipsRow: { flexDirection: "row", flexWrap: "wrap", gap: 5 },
  previewCard: { padding: 10 },
  sheetTabs: { gap: 6, paddingBottom: 10 },
  sheetScroll: { maxHeight: 460 },
  sheetContent: { gap: 10, paddingBottom: 18 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  sectionTitle: { fontSize: 14, fontWeight: "700", color: theme.colors.ink },
  strong: { fontSize: 13, fontWeight: "700", color: theme.colors.ink, flexShrink: 1 },
  small: { fontSize: 13, lineHeight: 19, color: theme.colors.ink },
  smallStrong: { fontSize: 12, fontWeight: "600", color: theme.colors.ink },
  muted: { fontSize: 12, color: theme.colors.mutedInk },
  warnText: { fontSize: 12, fontWeight: "600", color: theme.colors.warningInk },
  errText: { fontSize: 12, fontWeight: "600", color: theme.colors.error },
  monoSmall: { fontSize: 11, fontFamily: "Courier", color: theme.colors.ink },
  rewindBox: { gap: 8, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  diffFile: { gap: 6, paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  diffCodeBox: { borderRadius: 8, backgroundColor: "#202923", padding: 6, gap: 2 },
  diffLine: { flexDirection: "row", gap: 6, paddingHorizontal: 4, paddingVertical: 1, borderRadius: 4 },
  diffLineSelected: { backgroundColor: "rgba(90, 201, 143, 0.28)" },
  diffNum: { width: 28, fontSize: 10, fontFamily: "Courier", color: "#90a095", textAlign: "right" },
  diffCode: { flex: 1, fontSize: 11, fontFamily: "Courier", color: "#e4e9de" },
  input: { minHeight: 74, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: 10, fontSize: 14, color: theme.colors.ink, backgroundColor: theme.colors.white },
  singleInput: { minHeight: 38, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, paddingHorizontal: 10, paddingVertical: 6, fontSize: 14, color: theme.colors.ink, backgroundColor: theme.colors.white },
  askBox: { gap: 8, paddingTop: 4 },
});
