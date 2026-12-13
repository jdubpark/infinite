import { randomUUID } from "node:crypto";
import type { ClientApi } from "./client-api.js";
import { appendTuiCells, cleanTuiText, shortTuiId, tuiCell } from "./tui-helpers.js";
import { selectedProjectOf } from "./tui-project-helpers.js";
import type { TuiComposerState, TuiPendingMutation, TuiPendingRewind, TuiState, TuiTranscriptCell } from "./tui-types.js";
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

export const MAX_COMPOSER_PASTE_BYTES = 512_000;
const MAX_CHIP_CONTENT_BYTES = 480_000;
const REPO_SLUG_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pinnedRequestIds = new Map<string, string>();

export interface WaveP2CommandOptions {
  tty?: boolean;
  json?: boolean;
  forPendingQueue?: boolean;
  chips?: readonly ComposerQuoteChip[];
}

export type WaveP2CommandPlan =
  | { handled: false }
  | { handled: true; kind: "state"; state: TuiState; refreshSnapshot?: boolean }
  | { handled: true; kind: "mutation"; mutation: TuiPendingMutation; clearPendingRewind?: boolean; pinKey?: string };

export function composerChipsByteLength(chips?: readonly ComposerQuoteChip[]): number {
  return (chips ?? []).reduce((sum, chip) => sum + chip.byteLength, 0);
}

export function recordTuiPasteError(state: TuiState, message: string): TuiState {
  return appendTuiCells({ ...state, statusNotice: message }, [tuiCell("error", message)]);
}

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
): { composer: TuiComposerState; folded: boolean; rejected?: boolean; chip?: ComposerQuoteChip; statusNotice?: string } {
  const existing = composer.chips ?? [];
  const existingBytes = composerChipsByteLength(existing);
  const incomingBytes = Buffer.byteLength(text, "utf8");
  if (incomingBytes > MAX_COMPOSER_PASTE_BYTES || existingBytes + incomingBytes > MAX_COMPOSER_PASTE_BYTES) {
    return {
      composer,
      folded: false,
      rejected: true,
      statusNotice: `Paste rejected: total composer attachment bytes cannot exceed ${MAX_COMPOSER_PASTE_BYTES} bytes (${existingBytes} bytes already attached).`,
    };
  }
  if (!shouldAutoFoldPaste(text)) {
    return { composer, folded: false };
  }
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

export function expandSlashProseArg(
  name: string,
  trimmedArg: string,
  chips?: readonly ComposerQuoteChip[],
): string {
  if (!chips?.length) return trimmedArg;
  if (name === "team") {
    const flagMatch = /^--provider\s+(\S+)(?:\s+([\s\S]*))?$/.exec(trimmedArg);
    if (flagMatch) {
      return `--provider ${flagMatch[1]} ${expandComposerPrompt((flagMatch[2] ?? "").trim(), chips)}`;
    }
  }
  return expandComposerPrompt(trimmedArg, chips);
}

interface ResolvedThreadTarget {
  threadId: string;
  sessionId?: string;
  projectId?: string;
  cwd?: string;
}

function selectedProjectIdOf(state: TuiState): string | undefined {
  const direct = (state as TuiState & { selectedProjectId?: unknown }).selectedProjectId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const project = selectedProjectOf(state);
  return project ? (project.checkoutId ?? project.repoProjectId) : undefined;
}

function explicitSessionIdOf(state: TuiState): string | undefined {
  if (state.focus?.kind === "session") return state.focus.id;
  if (state.selectedSessionId) return state.selectedSessionId;
  if (state.activeThread?.activeSessionId) return state.activeThread.activeSessionId;
  if (state.openPrompt?.kind === "session") return state.openPrompt.sessionId;
  if (state.snapshot.focusedDetail?.kind === "session") return state.snapshot.focusedDetail.session.id;
  return undefined;
}

function assertTargetProjectMatch(
  selectedProjectId: string | undefined,
  actualProjectId: string | undefined,
  label: string,
): void {
  if (selectedProjectId && actualProjectId && actualProjectId !== selectedProjectId) {
    throw new Error(
      `${label} belongs to project "${cleanTuiText(actualProjectId)}", not selected project "${cleanTuiText(selectedProjectId)}". Switch project or focus a session in the target project.`,
    );
  }
}

async function resolveThreadTarget(
  api: ClientApi,
  state: TuiState,
  signal?: AbortSignal,
  options?: { requireExplicitOrActive?: boolean },
): Promise<ResolvedThreadTarget> {
  const selectedProjectId = selectedProjectIdOf(state);
  let sessionId = explicitSessionIdOf(state);
  if (!sessionId && !state.focus) {
    const standalone = state.snapshot.sessions.filter(
      item => !item.team && !item.managedBy && (item.status === "running" || item.status === "starting"),
    );
    if (selectedProjectId) {
      const inProject = standalone.filter(item => item.projectId === selectedProjectId);
      if (inProject.length === 1) {
        sessionId = inProject[0]!.id;
      } else if (inProject.length === 0 && standalone.length > 0 && !state.activeThread) {
        throw new Error(
          `No active session or thread in selected project "${cleanTuiText(selectedProjectId)}". Focus or start a session in that project first.`,
        );
      }
    } else if (standalone.length === 1) {
      sessionId = standalone[0]!.id;
    }
  }

  const detailSession = state.snapshot.focusedDetail?.kind === "session" && (!sessionId || state.snapshot.focusedDetail.session.id === sessionId)
    ? state.snapshot.focusedDetail.session
    : undefined;
  const snapSession = sessionId ? state.snapshot.sessions.find(item => item.id === sessionId) : undefined;
  const knownSession = detailSession ?? snapSession;
  assertTargetProjectMatch(selectedProjectId, knownSession?.projectId, knownSession ? `Session ${shortTuiId(knownSession.id)}` : "Session");

  const activeThreadMatches = Boolean(
    state.activeThread?.id &&
    (!sessionId ||
      state.activeThread.activeSessionId === sessionId ||
      state.activeThread.sessionIds.includes(sessionId)),
  );
  if (activeThreadMatches && state.activeThread) {
    assertTargetProjectMatch(selectedProjectId, state.activeThread.projectId, `Thread ${shortTuiId(state.activeThread.id)}`);
    return {
      threadId: state.activeThread.id,
      sessionId: sessionId ?? state.activeThread.activeSessionId,
      projectId: state.activeThread.projectId ?? knownSession?.projectId,
      cwd: state.activeThread.cwd ?? knownSession?.cwd,
    };
  }

  if (knownSession?.threadId) {
    return {
      threadId: knownSession.threadId,
      sessionId: knownSession.id,
      projectId: knownSession.projectId,
      cwd: knownSession.cwd,
    };
  }

  if (sessionId) {
    const fetchedSession = await api
      .json<{ threadId?: string; projectId?: string; cwd?: string }>(`/sessions/${encodeURIComponent(sessionId)}`, undefined, signal)
      .catch(() => undefined);
    assertTargetProjectMatch(selectedProjectId, fetchedSession?.projectId, `Session ${shortTuiId(sessionId)}`);
    if (fetchedSession?.threadId) {
      return {
        threadId: fetchedSession.threadId,
        sessionId,
        projectId: fetchedSession.projectId ?? knownSession?.projectId,
        cwd: fetchedSession.cwd ?? knownSession?.cwd,
      };
    }
  }

  if (options?.requireExplicitOrActive && !sessionId && !state.activeThread) {
    throw new Error(
      selectedProjectId
        ? `No active session or thread selected in project "${cleanTuiText(selectedProjectId)}". Focus a session on a thread first.`
        : "No active thread found. Focus a session on a thread first.",
    );
  }

  const threadsReply = await api
    .json<{ threads: Thread[] } | Thread[]>("/threads", undefined, signal)
    .catch(() => ({ threads: [] as Thread[] }));
  const threads = Array.isArray(threadsReply) ? threadsReply : (threadsReply.threads ?? []);
  if (sessionId) {
    const matched = threads.find(t => t.activeSessionId === sessionId || t.sessionIds.includes(sessionId));
    if (matched) {
      assertTargetProjectMatch(selectedProjectId, matched.projectId, `Thread ${shortTuiId(matched.id)}`);
      return {
        threadId: matched.id,
        sessionId,
        projectId: matched.projectId ?? knownSession?.projectId,
        cwd: matched.cwd ?? knownSession?.cwd,
      };
    }
  } else if (!options?.requireExplicitOrActive && !selectedProjectId && threads.length === 1) {
    const only = threads[0]!;
    return { threadId: only.id, sessionId: only.activeSessionId, projectId: only.projectId, cwd: only.cwd };
  } else if (state.activeThread?.id) {
    assertTargetProjectMatch(selectedProjectId, state.activeThread.projectId, `Thread ${shortTuiId(state.activeThread.id)}`);
    return {
      threadId: state.activeThread.id,
      sessionId: state.activeThread.activeSessionId,
      projectId: state.activeThread.projectId,
      cwd: state.activeThread.cwd,
    };
  }
  throw new Error(
    selectedProjectId
      ? `No active thread found for selected project "${cleanTuiText(selectedProjectId)}". Focus a session on a thread first.`
      : "No active thread found. Focus a session on a thread first.",
  );
}

function resolveOptionalThreadIdSync(state: TuiState): string | undefined {
  const selectedProjectId = selectedProjectIdOf(state);
  const sessionId = explicitSessionIdOf(state);
  if (state.activeThread?.id && UUID_REGEX.test(state.activeThread.id)) {
    if (!selectedProjectId || !state.activeThread.projectId || state.activeThread.projectId === selectedProjectId) {
      return state.activeThread.id;
    }
  }
  if (state.snapshot.focusedDetail?.kind === "session" && state.snapshot.focusedDetail.session.threadId) {
    const detailSession = state.snapshot.focusedDetail.session;
    const detailThreadId = detailSession.threadId;
    if (detailThreadId && UUID_REGEX.test(detailThreadId) && (!selectedProjectId || !detailSession.projectId || detailSession.projectId === selectedProjectId)) {
      return detailThreadId;
    }
  }
  if (sessionId) {
    const found = state.snapshot.sessions.find(item => item.id === sessionId);
    if (found?.threadId && UUID_REGEX.test(found.threadId) && (!selectedProjectId || !found.projectId || found.projectId === selectedProjectId)) {
      return found.threadId;
    }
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

async function planSideCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
  options?: WaveP2CommandOptions,
): Promise<Extract<WaveP2CommandPlan, { handled: true }>> {
  const { threadId } = await resolveThreadTarget(api, state, signal);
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
    return {
      handled: true,
      kind: "state",
      state: appendTuiCells(
        { ...state, statusNotice: headline },
        [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
      ),
    };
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
    const requestId = options?.forPendingQueue ? randomUUID() : (pinnedRequestIds.get(promoteKey) ?? randomUUID());
    const mutation: TuiPendingMutation = {
      requestId,
      label: `promote side answer ${targetToken} (${mode})`,
      endpoint: `/threads/${encodeURIComponent(threadId)}/side/promote`,
      method: "POST",
      body: {
        requestId,
        sideTurnId: target.id,
        mode,
        ...(note ? { note } : {}),
      },
      waveP2Format: "side-promote",
      waveP2Meta: {
        threadId,
        targetToken,
        previewText: cleanTuiText(target.text).slice(0, 240),
        pinKey: promoteKey,
      },
      restoreDraftOnRefusal: commandLabel,
    };
    return { handled: true, kind: "mutation", mutation, pinKey: promoteKey };
  }

  if (trimmedArg.length > 24_000) {
    throw new Error("Side question must be at most 24,000 characters.");
  }
  const question = options?.chips?.length ? expandComposerPrompt(trimmedArg, options.chips) : trimmedArg;
  const askKey = JSON.stringify(["side-ask", threadId, question]);
  const reply = await withPinnedRequestId(askKey, requestId =>
    api.json<{ sideChat: SideChatRecord; turn: SideChatTurn }>(
      `/threads/${encodeURIComponent(threadId)}/side`,
      { requestId, question },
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
  return {
    handled: true,
    kind: "state",
    state: appendTuiCells(
      { ...state, statusNotice: headline },
      [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines, `thread:${threadId}`)],
    ),
  };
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
  const { threadId } = await resolveThreadTarget(api, state, signal);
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

async function planRewindCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
  options?: WaveP2CommandOptions,
): Promise<Extract<WaveP2CommandPlan, { handled: true }>> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  if (!tokens.length) {
    throw new Error("Usage: /rewind <turnIndex> [--files|--conversation] [--yes]");
  }
  let turnArg: string | undefined;
  let mode: ThreadRewindMode | undefined;
  let confirmedFlag = false;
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
    if (token === "--yes" || token === "--confirm") {
      confirmedFlag = true;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown /rewind option "${cleanTuiText(token)}". Use --files, --conversation, or --yes.`);
    }
    if (turnArg !== undefined) {
      throw new Error("Usage: /rewind <turnIndex> [--files|--conversation] [--yes]");
    }
    turnArg = token;
  }
  if (turnArg === undefined) {
    throw new Error("Usage: /rewind <turnIndex> [--files|--conversation] [--yes]");
  }
  const turnIndex = parseTurnIndex(turnArg, "Usage: /rewind <turnIndex> [--files|--conversation] [--yes]");
  const resolvedMode: ThreadRewindMode = mode ?? "conversation-only";
  const target = await resolveThreadTarget(api, state, signal, { requireExplicitOrActive: true });

  if (resolvedMode === "conversation-and-files" && !confirmedFlag) {
    const isInteractive = options?.tty !== false && !options?.json;
    if (!isInteractive) {
      throw new Error("Non-interactive /rewind --files requires --yes or --confirm to overwrite checkout files.");
    }
    const matchesPending = Boolean(
      state.pendingRewind &&
        state.pendingRewind.mode === "conversation-and-files" &&
        state.pendingRewind.threadId === target.threadId &&
        state.pendingRewind.turnIndex === turnIndex &&
        (!target.sessionId || !state.pendingRewind.sessionId || state.pendingRewind.sessionId === target.sessionId) &&
        (!target.projectId || !state.pendingRewind.projectId || state.pendingRewind.projectId === target.projectId),
    );
    if (!matchesPending) {
      const projectChoice = selectedProjectOf(state);
      const projectLabel = projectChoice
        ? `${projectChoice.repoName}${projectChoice.checkoutName && projectChoice.checkoutName !== projectChoice.repoName ? ` (${projectChoice.checkoutName})` : ""}`
        : (target.projectId ?? "target project");
      const checkoutPath = target.cwd ?? projectChoice?.sourceSummary ?? target.projectId ?? "checkout";
      const pendingRewind: TuiPendingRewind = {
        threadId: target.threadId,
        sessionId: target.sessionId ?? "",
        projectId: target.projectId ?? "",
        ...(target.cwd ? { cwd: target.cwd } : {}),
        turnIndex,
        mode: "conversation-and-files",
      };
      const headline = `Confirm file rewind to turn #${turnIndex} on thread ${shortTuiId(target.threadId)}`;
      const lines = [
        `Thread: ${target.threadId}${target.sessionId ? ` · Session: ${target.sessionId}` : ""}`,
        `Project: ${projectLabel}${target.projectId ? ` (${target.projectId})` : ""} · Path: ${checkoutPath}`,
        `Turn: #${turnIndex} (conversation-and-files)`,
        `Run /rewind ${turnIndex} --files --yes or repeat /rewind ${turnIndex} --files to confirm.`,
      ];
      return {
        handled: true,
        kind: "state",
        state: appendTuiCells(
          {
            ...state,
            pendingRewind,
            statusNotice: `Confirm /rewind ${turnIndex} --files: run /rewind ${turnIndex} --files --yes or repeat /rewind ${turnIndex} --files.`,
          },
          [tuiCell("owner-input", commandLabel), tuiCell("system-notice", headline, lines, `thread:${target.threadId}`)],
        ),
      };
    }
  }

  const rewindKey = JSON.stringify(["rewind", target.threadId, turnIndex, resolvedMode]);
  const requestId = options?.forPendingQueue ? randomUUID() : (pinnedRequestIds.get(rewindKey) ?? randomUUID());
  const mutation: TuiPendingMutation = {
    requestId,
    label: `rewind thread ${shortTuiId(target.threadId)} to turn #${turnIndex} (${resolvedMode})`,
    endpoint: `/threads/${encodeURIComponent(target.threadId)}/rewind`,
    method: "POST",
    body: { requestId, turnIndex, mode: resolvedMode },
    waveP2Format: "rewind",
    waveP2Meta: { threadId: target.threadId, pinKey: rewindKey },
  };
  return { handled: true, kind: "mutation", mutation, clearPendingRewind: Boolean(state.pendingRewind), pinKey: rewindKey };
}

async function planPrWatchCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
  options?: WaveP2CommandOptions,
): Promise<Extract<WaveP2CommandPlan, { handled: true }>> {
  const tokens = trimmedArg ? trimmedArg.split(/\s+/) : [];
  const sub = (tokens[0] ?? "").toLowerCase();
  const project = selectedProjectOf(state);
  const projectId = selectedProjectIdOf(state) ?? (project ? (project.checkoutId ?? project.repoProjectId) : undefined);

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
    return {
      handled: true,
      kind: "state",
      state: appendTuiCells(
        { ...state, statusNotice: headline },
        [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline, lines)],
      ),
    };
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
    return {
      handled: true,
      kind: "state",
      state: appendTuiCells(
        { ...state, statusNotice: headline },
        [tuiCell("owner-input", commandLabel), tuiCell("host-receipt", headline)],
      ),
    };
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
  const requestId = options?.forPendingQueue ? randomUUID() : (pinnedRequestIds.get(watchKey) ?? randomUUID());
  const mutation: TuiPendingMutation = {
    requestId,
    label: `register PR watch ${repoSlug}#${prNumber}`,
    endpoint: "/pr-watch",
    method: "POST",
    body: {
      requestId,
      projectId,
      ...(threadId ? { threadId } : {}),
      repoSlug,
      branch,
      prNumber,
      prePushConfirmed,
    },
    waveP2Format: "pr-watch",
    waveP2Meta: { pinKey: watchKey },
    restoreDraftOnRefusal: commandLabel,
  };
  return { handled: true, kind: "mutation", mutation, pinKey: watchKey };
}

async function handleAutoRotateCommand(
  api: ClientApi,
  state: TuiState,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
): Promise<TuiState> {
  const sub = trimmedArg.trim().toLowerCase();
  if (sub !== "" && sub !== "status" && sub !== "on" && sub !== "off") {
    throw new Error("Usage: /auto-rotate [on|off]");
  }
  const { threadId } = await resolveThreadTarget(api, state, signal, { requireExplicitOrActive: true });

  if (sub === "" || sub === "status") {
    let thread: Thread | undefined;
    try {
      thread = await api.json<Thread>(`/threads/${encodeURIComponent(threadId)}`, undefined, signal);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Unexpected request:") &&
        state.activeThread?.id === threadId &&
        typeof state.activeThread.autoRotateEnabled === "boolean"
      ) {
        thread = state.activeThread;
      } else {
        throw error;
      }
    }
    const enabled = Boolean(thread.autoRotateEnabled);
    const headline = `Auto-rotation is ${enabled ? "on" : "off"} on thread ${shortTuiId(threadId)}`;
    return appendTuiCells(
      {
        ...state,
        ...(thread.id ? { activeThread: thread } : {}),
        statusNotice: headline,
      },
      [
        tuiCell("owner-input", commandLabel),
        tuiCell("host-receipt", headline, [`Thread ${threadId} · autoRotateEnabled=${enabled}`], `thread:${threadId}`),
      ],
    );
  }

  const enabled = sub === "on";
  const updated = await api.json<Thread>(
    `/threads/${encodeURIComponent(threadId)}`,
    { autoRotateEnabled: enabled },
    signal,
    undefined,
    "PUT",
  );
  const confirmed = typeof updated?.autoRotateEnabled === "boolean" ? updated.autoRotateEnabled : enabled;
  const headline = `Auto-rotation ${confirmed ? "enabled" : "disabled"} on thread ${shortTuiId(threadId)}`;
  return appendTuiCells(
    {
      ...state,
      ...(updated && typeof updated.id === "string" ? { activeThread: updated } : {}),
      statusNotice: headline,
    },
    [
      tuiCell("owner-input", commandLabel),
      tuiCell("host-receipt", headline, [`Thread ${threadId} · autoRotateEnabled=${confirmed}`], `thread:${threadId}`),
    ],
  );
}

export function formatWaveP2MutationOutcome(
  mutation: TuiPendingMutation,
  result: unknown,
): { cell: TuiTranscriptCell; statusNotice: string } {
  if (mutation.waveP2Format === "rewind") {
    const receipt = result as ThreadRewindReceipt;
    const threadId = receipt.threadId || mutation.waveP2Meta?.threadId || "";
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
    return { cell: tuiCell("host-receipt", headline, lines, `thread:${threadId}`), statusNotice: headline };
  }
  if (mutation.waveP2Format === "side-promote") {
    const promoted = result as { sideChat: SideChatRecord; promoted: { mode: string; requestId: string } };
    const threadId = promoted.sideChat?.threadId || mutation.waveP2Meta?.threadId || "";
    const targetToken = mutation.waveP2Meta?.targetToken ?? "answer";
    const preview = mutation.waveP2Meta?.previewText;
    const headline = `Promoted side answer ${targetToken} to main chat (${promoted.promoted.mode})`;
    return {
      cell: tuiCell("host-receipt", headline, preview ? [preview] : [], threadId ? `thread:${threadId}` : undefined),
      statusNotice: headline,
    };
  }
  const registration = result as PrWatchRegistration;
  const headline = `Watching PR ${registration.repoSlug}#${registration.prNumber} (${registration.branch})`;
  const lines = [
    `Watcher ID: ${registration.id}`,
    `Pre-push confirmed: ${registration.prePushConfirmed ? "yes" : "no"} · max wakes: ${registration.maxCommentWakes} · poll: ${Math.round(registration.pollIntervalMs / 1000)}s`,
  ];
  return { cell: tuiCell("host-receipt", headline, lines), statusNotice: headline };
}

export async function planWaveP2SlashCommand(
  api: ClientApi,
  state: TuiState,
  name: string,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
  options?: WaveP2CommandOptions,
): Promise<WaveP2CommandPlan> {
  switch (name) {
    case "side":
      return planSideCommand(api, state, trimmedArg, commandLabel, signal, options);
    case "checkpoints":
      return {
        handled: true,
        kind: "state",
        state: await handleCheckpointsCommand(api, state, trimmedArg, commandLabel, signal),
      };
    case "rewind":
      return planRewindCommand(api, state, trimmedArg, commandLabel, signal, options);
    case "pr-watch":
      return planPrWatchCommand(api, state, trimmedArg, commandLabel, signal, options);
    case "auto-rotate":
      return {
        handled: true,
        kind: "state",
        state: await handleAutoRotateCommand(api, state, trimmedArg, commandLabel, signal),
      };
    default:
      return { handled: false };
  }
}

export async function handleWaveP2SlashCommand(
  api: ClientApi,
  state: TuiState,
  name: string,
  trimmedArg: string,
  commandLabel: string,
  signal?: AbortSignal,
  options?: WaveP2CommandOptions,
): Promise<{ handled: true; state: TuiState; refreshSnapshot?: boolean } | { handled: false }> {
  const plan = await planWaveP2SlashCommand(api, state, name, trimmedArg, commandLabel, signal, options);
  if (!plan.handled) return { handled: false };
  if (plan.kind === "state") {
    return { handled: true, state: plan.state, ...(plan.refreshSnapshot ? { refreshSnapshot: true } : {}) };
  }
  const mutation = plan.mutation;
  const pinKey = plan.pinKey ?? mutation.requestId;
  const result = await withPinnedRequestId(pinKey, requestId => {
    const body = mutation.body && typeof mutation.body === "object"
      ? { ...(mutation.body as Record<string, unknown>), requestId }
      : mutation.body;
    return api.json<unknown>(mutation.endpoint, body, signal, mutation.headers, mutation.method);
  });
  const formatted = formatWaveP2MutationOutcome(mutation, result);
  const baseState = plan.clearPendingRewind ? { ...state, pendingRewind: null } : state;
  return {
    handled: true,
    state: appendTuiCells(
      { ...baseState, statusNotice: formatted.statusNotice },
      [tuiCell("owner-input", commandLabel), formatted.cell],
    ),
    ...(mutation.waveP2Format === "rewind" ? { refreshSnapshot: true } : {}),
  };
}
