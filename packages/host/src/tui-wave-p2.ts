import { randomUUID } from "node:crypto";
import type { ClientApi } from "./client-api.js";
import { appendTuiCells, cleanTuiText, shortTuiId, tuiCell } from "./tui-helpers.js";
import { selectedProjectOf } from "./tui-project-helpers.js";
import type { TuiComposerState, TuiState } from "./tui-types.js";
import { resolveCurrentSessionId } from "./tui-wave-p1.js";
import type { Thread } from "./wave-p1-types.js";
import {
  renderComposerPromptWithChips,
  shouldAutoFoldPaste,
  type ComposerQuoteChip,
  type PrWatchRegistration,
  type SideChatRecord,
  type SideChatTurn,
  type ThreadRewindMode,
  type ThreadRewindReceipt,
  type TurnCheckpointRecord,
  type TurnDiffResult,
} from "./wave-p2-types.js";

const MAX_CHIP_CONTENT_BYTES = 480_000;
const REPO_SLUG_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pinnedRequestIds = new Map<string, string>();

function isPermanentRefusalError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

async function withPinnedRequestId<T>(pinKey: string, run: (requestId: string) => Promise<T>): Promise<T> {
  const existing = pinnedRequestIds.get(pinKey);
  const requestId = existing ?? randomUUID();
  if (!existing) {
    if (pinnedRequestIds.size >= 256) {
      const oldest = pinnedRequestIds.keys().next().value;
      if (oldest !== undefined) pinnedRequestIds.delete(oldest);
    }
    pinnedRequestIds.set(pinKey, requestId);
  }
  try {
    const value = await run(requestId);
    pinnedRequestIds.delete(pinKey);
    return value;
  } catch (error) {
    if (isPermanentRefusalError(error)) pinnedRequestIds.delete(pinKey);
    throw error;
  }
}

function splitPasteChunks(text: string): string[] {
  if (Buffer.byteLength(text, "utf8") <= MAX_CHIP_CONTENT_BYTES) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + MAX_CHIP_CONTENT_BYTES);
    while (end > start && Buffer.byteLength(text.slice(start, end), "utf8") > MAX_CHIP_CONTENT_BYTES) {
      end -= Math.max(1, Math.floor((end - start) / 4));
    }
    if (end === start) end = Math.min(text.length, start + 1);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function foldComposerPaste(
  composer: TuiComposerState,
  text: string,
): { composer: TuiComposerState; folded: boolean; chip?: ComposerQuoteChip; statusNotice?: string } {
  if (!shouldAutoFoldPaste(text)) {
    return { composer, folded: false };
  }
  const existing = composer.chips ?? [];
  const nextChips = [...existing];
  const chunks = splitPasteChunks(text);
  let lastChip: ComposerQuoteChip | undefined;
  let totalBytes = 0;
  for (const chunk of chunks) {
    const byteLength = Buffer.byteLength(chunk, "utf8");
    totalBytes += byteLength;
    const lineCount = chunk.split(/\r?\n/).length;
    const index = nextChips.length + 1;
    const kib = (byteLength / 1024).toFixed(1);
    lastChip = {
      id: `paste-${index}-${randomUUID().slice(0, 8)}`,
      kind: "folded-paste",
      label: `Paste #${index} · ${lineCount}L · ${kib} KiB`,
      content: chunk,
      byteLength,
    };
    nextChips.push(lastChip);
  }
  const notice = `Auto-folded ${totalBytes} byte paste into ${chunks.length === 1 ? `chip [${lastChip!.label}]` : `${chunks.length} attachment chips`}.`;
  return {
    composer: {
      ...composer,
      chips: nextChips,
      historyIndex: null,
      savedDraft: "",
    },
    folded: true,
    chip: lastChip,
    statusNotice: notice,
  };
}

export function popLastComposerChip(
  composer: TuiComposerState,
): { composer: TuiComposerState; removed?: ComposerQuoteChip } {
  const existing = composer.chips ?? [];
  if (!existing.length) return { composer };
  const removed = existing[existing.length - 1]!;
  return {
    composer: {
      ...composer,
      chips: existing.slice(0, -1),
    },
    removed,
  };
}

export function expandComposerPrompt(text: string, chips?: readonly ComposerQuoteChip[]): string {
  return renderComposerPromptWithChips(text, chips ?? []);
}

async function resolveThreadId(api: ClientApi, state: TuiState, signal?: AbortSignal): Promise<string> {
  const sessionId = resolveCurrentSessionId(state);
  if (
    state.activeThread?.id &&
    (!sessionId ||
      state.activeThread.activeSessionId === sessionId ||
      state.activeThread.sessionIds.includes(sessionId))
  ) {
    return state.activeThread.id;
  }
  if (state.snapshot.focusedDetail?.kind === "session" && state.snapshot.focusedDetail.session.threadId) {
    if (!sessionId || state.snapshot.focusedDetail.session.id === sessionId) {
      return state.snapshot.focusedDetail.session.threadId;
    }
  }
  if (sessionId) {
    const fromSnapshot = state.snapshot.sessions.find(item => item.id === sessionId);
    if (fromSnapshot?.threadId) return fromSnapshot.threadId;
    const fetchedSession = await api
      .json<{ threadId?: string }>(`/sessions/${encodeURIComponent(sessionId)}`, undefined, signal)
      .catch(() => undefined);
    if (fetchedSession?.threadId) return fetchedSession.threadId;
  }
  const threadsReply = await api
    .json<{ threads: Thread[] } | Thread[]>("/threads", undefined, signal)
    .catch(() => ({ threads: [] as Thread[] }));
  const threads = Array.isArray(threadsReply) ? threadsReply : (threadsReply.threads ?? []);
  if (sessionId) {
    const matched = threads.find(t => t.activeSessionId === sessionId || t.sessionIds.includes(sessionId));
    if (matched) return matched.id;
  } else if (threads.length === 1) {
    return threads[0]!.id;
  }
  throw new Error("No active thread found. Focus a session on a thread first.");
}

function resolveOptionalThreadIdSync(state: TuiState): string | undefined {
  const sessionId = resolveCurrentSessionId(state);
  if (state.activeThread?.id && UUID_REGEX.test(state.activeThread.id)) {
    return state.activeThread.id;
  }
  if (state.snapshot.focusedDetail?.kind === "session" && state.snapshot.focusedDetail.session.threadId) {
    if (UUID_REGEX.test(state.snapshot.focusedDetail.session.threadId)) {
      return state.snapshot.focusedDetail.session.threadId;
    }
  }
  if (sessionId) {
    const found = state.snapshot.sessions.find(item => item.id === sessionId);
    if (found?.threadId && UUID_REGEX.test(found.threadId)) return found.threadId;
  }
  return undefined;
}

function formatSideChatLines(sideChat: SideChatRecord | null): string[] {
  if (!sideChat || !sideChat.turns.length) {
    return ["No side conversation turns recorded yet. Run /side <question> to ask in read-only isolation."];
  }
  const lines: string[] = [
    `Thread ${shortTuiId(sideChat.threadId)} · pinned ${sideChat.pinnedBaseCommit.slice(0, 8)} · ${sideChat.readOnlyVerified ? "read-only verified" : "unverified"}`,
  ];
  let assistantIndex = 0;
  for (const turn of sideChat.turns) {
    if (turn.role === "user") {
      lines.push(`Q: ${cleanTuiText(turn.text)}`);
    } else {
      assistantIndex += 1;
      const promoted = turn.promotedAt ? " [promoted]" : "";
      lines.push(`[#${assistantIndex}]${promoted} A: ${cleanTuiText(turn.text)}`);
    }
  }
  return lines;
}

async function handleSideCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const threadId = await resolveThreadId(api, state, signal);
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const sub = (tokens[0] ?? "").toLowerCase();

  if (!trimmedArg || sub === "show") {
    const reply = await api.json<{ sideChat: SideChatRecord | null }>(
      `/threads/${encodeURIComponent(threadId)}/side`,
      undefined,
      signal,
    );
    const lines = formatSideChatLines(reply.sideChat);
    const headline = reply.sideChat
      ? `Side chat on thread ${shortTuiId(threadId)} (${reply.sideChat.turns.length} turns)`
      : `Side chat on thread ${shortTuiId(threadId)} (empty)`;
    return appendTuiCells(
      { ...state, statusNotice: headline },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
    );
  }

  if (sub === "promote") {
    const targetToken = tokens[1];
    if (!targetToken) {
      throw new Error("Usage: /side promote <n> [--queue|--steer|--input] [note]");
    }
    let mode: "queue" | "steer" | "input" = "queue";
    const noteParts: string[] = [];
    for (const token of tokens.slice(2)) {
      if (token === "--queue") mode = "queue";
      else if (token === "--steer") mode = "steer";
      else if (token === "--input") mode = "input";
      else noteParts.push(token);
    }
    const fetched = await api.json<{ sideChat: SideChatRecord | null }>(
      `/threads/${encodeURIComponent(threadId)}/side`,
      undefined,
      signal,
    );
    const turns = fetched.sideChat?.turns ?? [];
    const assistantTurns = turns.filter(item => item.role === "assistant");
    let target: SideChatTurn | undefined;
    if (/^[1-9]\d*$/.test(targetToken)) {
      const idx = Number(targetToken);
      target = assistantTurns[idx - 1];
    } else {
      target = turns.find(item => item.id === targetToken);
    }
    if (!target) {
      throw new Error(`No side chat answer matched "${cleanTuiText(targetToken)}". Run /side show to inspect turn numbers.`);
    }
    const note = noteParts.join(" ").trim();
    const promoteKey = JSON.stringify(["side-promote", threadId, target.id, mode, note]);
    const promoted = await withPinnedRequestId(promoteKey, requestId =>
      api.json<{ sideChat: SideChatRecord; promoted: { mode: string; requestId: string } }>(
        `/threads/${encodeURIComponent(threadId)}/side/promote`,
        {
          requestId,
          sideTurnId: target.id,
          mode,
          ...(note ? { note } : {}),
        },
        signal,
        undefined,
        "POST",
      ),
    );
    const headline = `Promoted side answer ${targetToken} to main chat (${promoted.promoted.mode})`;
    return appendTuiCells(
      { ...state, statusNotice: headline },
      [
        tuiCell("owner-input", commandLabel),
        tuiCell("host-receipt", headline, [cleanTuiText(target.text).slice(0, 240)], `thread:${threadId}`),
      ],
    );
  }

  if (trimmedArg.length > 24_000) {
    throw new Error("Side question must be at most 24,000 characters.");
  }
  const askKey = JSON.stringify(["side-ask", threadId, trimmedArg]);
  const reply = await withPinnedRequestId(askKey, requestId =>
    api.json<{ sideChat: SideChatRecord; turn: SideChatTurn }>(
      `/threads/${encodeURIComponent(threadId)}/side`,
      { requestId, question: trimmedArg },
      signal,
      undefined,
      "POST",
    ),
  );
  const assistantIndex = reply.sideChat.turns.filter(item => item.role === "assistant").length;
  const headline = `Side answer [#${Math.max(1, assistantIndex)}] (${reply.sideChat.readOnlyVerified ? "read-only verified" : "read-only"})`;
  const lines = [
    ...reply.turn.text.split(/\r?\n/).filter(Boolean).slice(0, 12),
    `Promote with /side promote ${Math.max(1, assistantIndex)}`,
  ];
  return appendTuiCells(
    { ...state, statusNotice: headline },
    [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
  );
}

function parseTurnIndex(raw: string, usage: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(usage);
  }
  const turnIndex = Number(raw);
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 0 || turnIndex > 100_000) {
    throw new Error("Turn index must be an integer between 0 and 100,000.");
  }
  return turnIndex;
}

async function handleCheckpointsCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const threadId = await resolveThreadId(api, state, signal);
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  if (tokens.length === 1 || (tokens.length === 2 && tokens[0]?.toLowerCase() === "diff")) {
    const rawTurn = tokens.length === 2 ? tokens[1]! : tokens[0]!;
    const turnIndex = parseTurnIndex(rawTurn, "Usage: /checkpoints [turnIndex | diff <turnIndex>]");
    const diff = await api.json<TurnDiffResult>(
      `/threads/${encodeURIComponent(threadId)}/checkpoints/${turnIndex}/diff`,
      undefined,
      signal,
    );
    const lines = [
      `Baseline ${diff.baselineCommit.slice(0, 8)} -> Post ${diff.postTurnCommit.slice(0, 8)}${diff.stale ? " [STALE]" : ""}`,
      ...diff.files.slice(0, 12).map(file => `${file.status}: ${file.path}${file.previousPath ? ` (from ${file.previousPath})` : ""}`),
      ...(diff.excludedExternalPaths.length
        ? [`Excluded external pull/merge/rebase paths (${diff.excludedExternalPaths.length}): ${diff.excludedExternalPaths.slice(0, 6).join(", ")}`]
        : []),
    ];
    if (diff.files.length === 0) lines.push("No turn-scoped file changes recorded.");
    const headline = `Checkpoint diff for turn #${diff.turnIndex} (${diff.files.length} files)`;
    return appendTuiCells(
      { ...state, statusNotice: headline },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
    );
  }
  if (tokens.length > 0) {
    throw new Error("Usage: /checkpoints [turnIndex]");
  }

  const reply = await api.json<{
    checkpoints: TurnCheckpointRecord[];
    staleCheckReceiptIds: string[];
    rewindReceipts: ThreadRewindReceipt[];
  }>(`/threads/${encodeURIComponent(threadId)}/checkpoints`, undefined, signal);

  const lines: string[] = [];
  for (const cp of reply.checkpoints) {
    const commit = (cp.postTurnCommit ?? cp.baselineCommit).slice(0, 8);
    const staleTag = cp.stale ? ` [STALE${cp.staleReason ? `: ${cp.staleReason}` : ""}]` : "";
    const excludedTag = cp.excludedExternalPaths.length ? ` · ${cp.excludedExternalPaths.length} external excluded` : "";
    lines.push(`Turn #${cp.turnIndex} · ${cp.turnFiles.length} files · ${commit}${staleTag}${excludedTag}`);
  }
  if (reply.staleCheckReceiptIds.length > 0) {
    lines.push(`Stale check receipts: ${reply.staleCheckReceiptIds.join(", ")}`);
  }
  for (const rr of reply.rewindReceipts.slice(-3)) {
    lines.push(`Rewind receipt -> turn #${rr.toTurnIndex} (${rr.mode}) · ${rr.summary}`);
  }
  if (!lines.length) lines.push("No turn checkpoints recorded on this thread yet.");
  const headline = `Checkpoints for thread ${shortTuiId(threadId)} (${reply.checkpoints.length})`;
  return appendTuiCells(
    { ...state, statusNotice: headline },
    [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
  );
}

async function handleRewindCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  if (!tokens.length) {
    throw new Error("Usage: /rewind <turnIndex> [--files|--conversation]");
  }
  let turnArg: string | undefined;
  let mode: ThreadRewindMode | undefined;
  for (const token of tokens) {
    if (token === "--files" || token === "--conversation-and-files") {
      if (mode && mode !== "conversation-and-files") {
        throw new Error("Choose either --files or --conversation, not both.");
      }
      mode = "conversation-and-files";
      continue;
    }
    if (token === "--conversation" || token === "--conversation-only") {
      if (mode && mode !== "conversation-only") {
        throw new Error("Choose either --files or --conversation, not both.");
      }
      mode = "conversation-only";
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown /rewind option "${cleanTuiText(token)}". Use --files or --conversation.`);
    }
    if (turnArg !== undefined) {
      throw new Error("Usage: /rewind <turnIndex> [--files|--conversation]");
    }
    turnArg = token;
  }
  if (turnArg === undefined) {
    throw new Error("Usage: /rewind <turnIndex> [--files|--conversation]");
  }
  const turnIndex = parseTurnIndex(turnArg, "Usage: /rewind <turnIndex> [--files|--conversation]");
  const resolvedMode: ThreadRewindMode = mode ?? "conversation-only";
  const threadId = await resolveThreadId(api, state, signal);

  const rewindKey = JSON.stringify(["rewind", threadId, turnIndex, resolvedMode]);
  const receipt = await withPinnedRequestId(rewindKey, requestId =>
    api.json<ThreadRewindReceipt>(
      `/threads/${encodeURIComponent(threadId)}/rewind`,
      { requestId, turnIndex, mode: resolvedMode },
      signal,
      undefined,
      "POST",
    ),
  );

  const lines = [
    receipt.summary,
    `Mode: ${receipt.mode} · to turn #${receipt.toTurnIndex}`,
    ...(receipt.restoredCommit ? [`Restored commit: ${receipt.restoredCommit}`] : []),
    ...(receipt.invalidatedCheckpointIds.length
      ? [`Marked stale checkpoints: ${receipt.invalidatedCheckpointIds.length}`]
      : []),
    ...(receipt.invalidatedCheckReceiptIds.length
      ? [`Invalidated check receipts: ${receipt.invalidatedCheckReceiptIds.join(", ")}`]
      : []),
  ];
  const headline = `Rewound thread ${shortTuiId(threadId)} to turn #${receipt.toTurnIndex} (${receipt.mode})`;
  return appendTuiCells(
    { ...state, statusNotice: headline },
    [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
  );
}

async function handlePrWatchCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const sub = (tokens[0] ?? "").toLowerCase();
  const project = selectedProjectOf(state);
  const projectId = project ? (project.checkoutId ?? project.repoProjectId) : undefined;

  if (!trimmedArg || sub === "list") {
    const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    const reply = await api.json<{ watches: PrWatchRegistration[] }>(`/pr-watch${query}`, undefined, signal);
    const watches = reply.watches ?? [];
    const lines = watches.length
      ? watches.map(watch =>
          `${cleanTuiText(watch.id)} · ${watch.repoSlug} ${watch.branch} #${watch.prNumber} · ${watch.active ? "active" : `stopped (${watch.exhaustedReason ?? "done"})`} · ${watch.commentWakesEmitted}/${watch.maxCommentWakes} wakes · pre-push ${watch.prePushConfirmed ? "confirmed" : "unconfirmed"}`,
        )
      : ["No PR watchers registered."];
    const headline = `PR watchers (${watches.length})`;
    return appendTuiCells(
      { ...state, statusNotice: headline },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines)],
    );
  }

  if (sub === "off") {
    const id = tokens[1];
    if (!id || tokens.length !== 2) {
      throw new Error("Usage: /pr-watch off <id>");
    }
    const result = await api.json<{ removed: boolean }>(
      `/pr-watch/${encodeURIComponent(id)}`,
      undefined,
      signal,
      undefined,
      "DELETE",
    );
    const headline = result.removed
      ? `Stopped PR watcher ${cleanTuiText(id)}`
      : `PR watcher ${cleanTuiText(id)} was not active`;
    return appendTuiCells(
      { ...state, statusNotice: headline },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline)],
    );
  }

  let prePushConfirmed = false;
  const positional: string[] = [];
  for (const token of tokens) {
    if (token === "--confirm-pre-push") {
      prePushConfirmed = true;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown /pr-watch option "${cleanTuiText(token)}".`);
    }
    positional.push(token);
  }
  if (positional.length !== 3) {
    throw new Error("Usage: /pr-watch [list | <owner/repo> <branch> <pr#> [--confirm-pre-push] | off <id>]");
  }
  if (!projectId) {
    throw new Error("Select an enrolled project before registering a PR watcher.");
  }
  const [repoSlug, branch, rawPr] = positional as [string, string, string];
  if (!REPO_SLUG_REGEX.test(repoSlug)) {
    throw new Error(`Invalid repository "${cleanTuiText(repoSlug)}". Expected <owner/repo>.`);
  }
  if (!/^[1-9]\d*$/.test(rawPr)) {
    throw new Error(`Invalid PR number "${cleanTuiText(rawPr)}".`);
  }
  const prNumber = Number(rawPr);
  const threadId = resolveOptionalThreadIdSync(state);
  const watchKey = JSON.stringify(["pr-watch", projectId, threadId ?? "", repoSlug, branch, prNumber, prePushConfirmed]);
  const registration = await withPinnedRequestId(watchKey, requestId =>
    api.json<PrWatchRegistration>(
      "/pr-watch",
      {
        requestId,
        projectId,
        ...(threadId ? { threadId } : {}),
        repoSlug,
        branch,
        prNumber,
        prePushConfirmed,
      },
      signal,
      undefined,
      "POST",
    ),
  );
  const headline = `Watching PR ${registration.repoSlug}#${registration.prNumber} (${registration.branch})`;
  const lines = [
    `Watcher ID: ${registration.id}`,
    `Pre-push confirmed: ${registration.prePushConfirmed ? "yes" : "no"} · max wakes: ${registration.maxCommentWakes} · poll: ${Math.round(registration.pollIntervalMs / 1000)}s`,
  ];
  return appendTuiCells(
    { ...state, statusNotice: headline },
    [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines)],
  );
}

export async function handleWaveP2SlashCommand(
  api: ClientApi,
  state: TuiState,
  name: string,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<{ handled: true; state: TuiState; refreshSnapshot?: boolean } | { handled: false }> {
  switch (name) {
    case "side": {
      const nextState = await handleSideCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState };
    }
    case "checkpoints": {
      const nextState = await handleCheckpointsCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState };
    }
    case "rewind": {
      const nextState = await handleRewindCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState, refreshSnapshot: true };
    }
    case "pr-watch": {
      const nextState = await handlePrWatchCommand(api, state, trimmedArg, commandLabel, signal);
      return { handled: true, state: nextState };
    }
    default:
      return { handled: false };
  }
}
