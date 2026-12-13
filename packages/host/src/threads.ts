import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { detectLimit } from "@infinite/attention";
import { handoffDelivery, markHandoffDelivered, prepareContextHandoff, type HandoffDelivery } from "./context-handoffs.js";
import { budgetHandoff, cleanHandoffText } from "./handoff-budget.js";
import { deterministicUuid } from "./intake-types.js";
import type { McpThreadHistoryInput } from "./mcp-types.js";
import { ProviderAccountError, ProviderAccountRegistry, type ResolvedProviderLaunch } from "./provider-accounts.js";
import {
  launchedSelection, launchSelection, nativeArgsForSelection, nativeBindingKey, planProviderConversation, recordNativeBinding,
  sessionSelection,
} from "./provider-conversations.js";
import { QuotaPoolStore } from "./quota-pools.js";
import { ContentError } from "./session-content.js";
import { isEvalSession, type Config, type Project, type Receipt, type Session, type WorkerState } from "./types.js";
import { SealedDirectorySyncError, unseal, writeSealed } from "./vault.js";
import {
  threadSwitchRequestSchema, type AccountRotationReceipt, type ContextHandoffObjectiveHeader, type Thread,
  type ThreadHistoryPage, type ThreadSelection, type ThreadSwitchRequest, type ThreadSwitchResponse,
  type ThreadTimelineReceipt, type ThreadTurn,
} from "./wave-p1-types.js";

const MAX_ACCOUNTS_PER_TURN = 4;
const MAX_INLINE_HANDOFF_CHARS = 32_000;
const MAX_INPUT_CHARS = 524_288;
const CONTINUE_WORK = "Continue the interrupted work from the current workspace and conversation state.";
const now = () => new Date().toISOString();
const validId = /^[A-Za-z0-9_-]{1,200}$/;
const operations = new Map<string, Promise<void>>();
type Result<T> = T | Promise<T>;
type ThreadProject = Pick<Project, "id" | "authorizedAccounts" | "path">;
type PhysicalSession = Session & Pick<WorkerState, "nativeSession">;
type ThreadLimit = { confidence: string; limit?: "usage" | "rate" | "credits"; resetsAt?: string; message?: string; since?: string };

export interface ThreadLaunchParams extends ThreadSelection {
  requestId: string;
  threadId: string;
  projectId: string;
  title: string;
  cwd?: string;
  prompt: string;
  nativeArgs?: string[];
  resumedFrom?: string;
  resumeNativeSession?: Session["resumeNativeSession"];
  handoffId?: string;
  previousSessionId: string;
}

export interface ThreadExecutionHooks {
  getProject(projectId: string): Result<ThreadProject | undefined>;
  stopSession(sessionId: string, requestId: string): Result<void | Pick<WorkerState, "status">>;
  launchSession(params: ThreadLaunchParams): Result<PhysicalSession>;
  sendInput(sessionId: string, requestId: string, text: string): Result<Receipt | void>;
  canSelectFallback?: (candidate: ResolvedProviderLaunch) => boolean;
}

export type RecordThreadTurn = Pick<ThreadTurn, "role" | "text"> &
  Partial<Pick<ThreadTurn, "id" | "requestId" | "at" | "seq" | "interrupted">> &
  { complete?: boolean; preserveInterruptedPrompt?: boolean };

interface PendingSwitch {
  id: string;
  digest: string;
  automatic: boolean;
  from: ThreadSelection;
  previousSessionId: string;
  target: ThreadSelection;
  launch: Omit<ThreadLaunchParams, "prompt">;
  resumedMode: ThreadSwitchResponse["resumedMode"];
  delivery: HandoffDelivery;
  reason: string;
  prompt?: string;
  stopped: boolean;
  launchedSessionId?: string;
}

interface StoredThread {
  version: 1;
  thread: Thread;
  projectRoot: string;
  status: Session["status"];
  team: boolean;
  evaluation?: boolean;
  attemptedAccounts: string[];
  limitedPools: string[];
  pending?: PendingSwitch;
  completed: Record<string, string>;
  redispatch?: { sessionId: string; requestId: string };
  discardedTurnKeys?: string[];
  discardedNativeSessionIds?: string[];
  discardedPhysicalSessions?: string[];
  consumedHandoffEchoes?: Record<string, string[]>;
}

function turnDedupeKeys(sessionId: string, input: { id?: string; seq?: number; requestId?: string; role: string }): string[] {
  const keys: string[] = [];
  if (input.id !== undefined) keys.push(`${sessionId}|id|${input.id}`);
  if (input.seq !== undefined) keys.push(`${sessionId}|seq|${input.seq}|${input.role}`);
  if (input.requestId !== undefined) keys.push(`${sessionId}|req|${input.requestId}|${input.role}`);
  return keys;
}

function appendTurn(record: StoredThread, input: RecordThreadTurn): ThreadTurn | undefined {
  const { thread } = record;
  const sessionId = thread.activeSessionId;
  if (record.discardedTurnKeys?.length) {
    const discarded = new Set(record.discardedTurnKeys);
    if (turnDedupeKeys(sessionId, input).some(key => discarded.has(key))) return;
  }
  if (input.role === "user" && input.requestId && (
    (record.redispatch?.sessionId === sessionId && record.redispatch.requestId === input.requestId) ||
    (record.pending?.automatic && input.requestId === inputId(record.pending)) ||
    thread.handoffs.some(item => item.id === input.requestId && item.toSessionId === sessionId)
  )) return;
  if (input.role === "user") {
    const inputKeys = turnDedupeKeys(sessionId, input);
    for (const packet of thread.handoffs) {
      if (packet.toSessionId !== sessionId) continue;
      const exact = input.text === packet.renderedText;
      const prefixed = !exact && input.text.startsWith(`${packet.renderedText}\n\n`);
      if (!exact && !prefixed) continue;
      const consumedKeys = record.consumedHandoffEchoes?.[packet.id];
      const isSameEventReplay = consumedKeys !== undefined && inputKeys.some(key => consumedKeys.includes(key));
      if (consumedKeys !== undefined && !isSameEventReplay) continue;
      if (consumedKeys === undefined) {
        record.consumedHandoffEchoes ??= {};
        record.consumedHandoffEchoes[packet.id] = inputKeys;
      }
      if (exact) return;
      const remainder = input.text.slice(packet.renderedText.length + 2);
      if (!remainder) return;
      input = { ...input, text: remainder };
      break;
    }
  }
  const existing = thread.turns.find(turn => turn.sessionId === sessionId && (
    (input.id !== undefined && turn.id === input.id) ||
    (input.seq !== undefined && turn.seq === input.seq && turn.role === input.role) ||
    (input.requestId !== undefined && turn.requestId === input.requestId && turn.role === input.role)
  ));
  if (existing) {
    if (existing.text !== input.text || existing.role !== input.role) throw new ContentError("Conflicting thread turn.");
    return existing;
  }
  const { provider, accountId, providerInstanceId, continuationId, model, effort } = thread.currentSelection;
  if (
    input.id !== undefined && input.id !== "initial" && !input.id.startsWith("input:")
    && !input.id.startsWith("msg:") && !input.id.startsWith("followup:")
  ) {
    const priorNative = thread.turns.find(turn =>
      turn.sessionId !== sessionId && turn.id === input.id && turn.role === input.role && turn.text === input.text
      && turn.provider === provider && turn.continuationId === continuationId,
    );
    if (priorNative) return priorNative;
  }
  const turn: ThreadTurn = {
    id: input.id ?? randomUUID(), turnIndex: (thread.turns.at(-1)?.turnIndex ?? 0) + 1,
    sessionId, provider, accountId, providerInstanceId, continuationId, model, effort,
    role: input.role, text: input.text, at: input.at ?? now(), seq: input.seq,
    interrupted: input.interrupted, requestId: input.requestId,
  };
  thread.turns.push(turn);
  if (turn.role === "user") {
    thread.pendingInterruptedPrompt = {
      requestId: turn.requestId ?? turn.id, text: turn.text, turnIndex: turn.turnIndex,
      interruptedSessionId: sessionId, recordedAt: turn.at,
    };
    record.attemptedAccounts = [];
    record.limitedPools = [];
  } else if (turn.role === "assistant" && !turn.interrupted && input.complete !== false && thread.pendingInterruptedPrompt) {
    const preserve = input.preserveInterruptedPrompt ??
      (turn.text.length <= 500 && detectLimit(turn.text.split("\n"), provider, new Date(turn.at)) !== null);
    if (!preserve) delete thread.pendingInterruptedPrompt;
  }
  if (continuationId) {
    const binding = thread.nativeBindings[nativeBindingKey(provider, continuationId)];
    if (binding?.sessionId === sessionId) {
      binding.lastTurnIndex = turn.turnIndex;
      binding.updatedAt = turn.at;
    }
  }
  return turn;
}

function inputId(operation: PendingSwitch): string {
  return deterministicUuid("thread-input", operation.id);
}

function checkInput(receipt: Receipt | void, expected: string) {
  if (receipt !== undefined && (receipt.requestId !== expected || receipt.state !== "delivered")) {
    throw new ContentError("The worker has not confirmed delivery of the thread input.");
  }
}

function checkInputText(text: string) {
  if (text.length > MAX_INPUT_CHARS || cleanHandoffText(text) !== text) {
    throw new ContentError("The input exceeds the worker limit or includes terminal control characters.", 400);
  }
}

function switchResponse(thread: Thread, id: string): ThreadSwitchResponse {
  const receipt = thread.receipts.find(item => item.id === id);
  if (!receipt?.from?.sessionId || !receipt.to?.sessionId || !receipt.resumedMode) throw new ContentError("Missing thread switch receipt.");
  const handoff = thread.handoffs.find(packet => packet.toSessionId === receipt.to?.sessionId);
  return {
    thread, previousSessionId: receipt.from.sessionId, activeSessionId: receipt.to.sessionId,
    resumedMode: receipt.resumedMode, receipt, ...(handoff ? { handoff } : {}),
  };
}

function rotationReceipt(result: ThreadSwitchResponse): AccountRotationReceipt {
  const { receipt, thread, previousSessionId, activeSessionId, resumedMode } = result;
  const { from, to } = receipt;
  if (!from?.provider || !to?.provider || !to.accountId || !to.quotaPoolId) throw new ContentError("Missing rotation selection.");
  return {
    threadId: thread.id, fromSessionId: previousSessionId, toSessionId: activeSessionId,
    fromProvider: from.provider, toProvider: to.provider, fromAccountId: from.accountId,
    toAccountId: to.accountId, toProviderInstanceId: to.providerInstanceId, toQuotaPoolId: to.quotaPoolId,
    resumedMode, redispatchedPrompt: true, reason: receipt.reason!, rotatedAt: receipt.at,
  };
}

export class ThreadService {
  private readonly directory: string;
  private readonly sessions = new Map<string, string>();
  private readonly pendingThreadIds = new Set<string>();
  private indexed = false;
  private readonly accounts: ProviderAccountRegistry;
  private readonly pools: QuotaPoolStore;
  private readonly config?: Partial<Pick<Config, "projects">>;

  constructor(
    config: string | (Pick<Config, "stateDir" | "providerAccounts"> & Partial<Pick<Config, "projects">>), private readonly key: Buffer,
    accounts?: ProviderAccountRegistry, pools?: QuotaPoolStore,
  ) {
    const settings = typeof config === "string" ? { stateDir: config } : config;
    if (typeof config !== "string") this.config = config;
    this.directory = join(settings.stateDir, "threads");
    this.accounts = accounts ?? new ProviderAccountRegistry(settings, key);
    this.pools = pools ?? new QuotaPoolStore(settings, key);
  }

  private file(id: string) {
    if (!validId.test(id)) throw new ContentError("Invalid thread ID.", 400);
    return join(this.directory, `${id}.sealed`);
  }

  private load(id: string): StoredThread | undefined {
    const path = this.file(id);
    if (!existsSync(path)) return;
    const record = unseal<StoredThread>(this.key, `thread:${id}`, readFileSync(path, "utf8"));
    if (record.version !== 1 || record.thread?.id !== id || !record.thread.sessionIds.includes(record.thread.activeSessionId)) {
      throw new ContentError("Invalid thread state.");
    }
    this.index(record);
    return record;
  }

  private require(id: string): StoredThread {
    const record = this.load(id);
    if (!record) throw new ContentError("Unknown thread.", 404);
    return record;
  }

  private save(record: StoredThread) {
    const { thread } = record;
    thread.updatedAt = now();
    writeSealed(this.file(thread.id), this.key, `thread:${thread.id}`, record);
    this.index(record);
  }

  private index(record: StoredThread) {
    const { thread } = record;
    for (const sessionId of thread.sessionIds) {
      if (!this.sessions.has(sessionId) || thread.activeSessionId === sessionId) this.sessions.set(sessionId, thread.id);
    }
    if (record.pending) {
      this.sessions.set(record.pending.launch.requestId, thread.id);
      this.pendingThreadIds.add(thread.id);
    } else {
      this.pendingThreadIds.delete(thread.id);
    }
  }

  private ids() {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory).filter(file => file.endsWith(".sealed")).map(file => file.slice(0, -7));
  }

  private ensureIndexed(): void {
    if (this.indexed) return;
    for (const id of this.ids()) {
      try { this.load(id); } catch {}
    }
    this.indexed = true;
  }

  hasIndexedThread(sessionId: string): boolean {
    if (!this.sessions.has(sessionId)) this.ensureIndexed();
    return this.sessions.has(sessionId);
  }

  pendingThreadForSessionInMemory(sessionId: string): string | undefined {
    if (this.pendingThreadIds.size === 0) return undefined;
    const threadId = this.sessions.get(sessionId) ?? sessionId;
    return this.pendingThreadIds.has(threadId) ? threadId : undefined;
  }

  threadIdForSession(sessionId: string): string {
    if (!this.sessions.has(sessionId)) this.ensureIndexed();
    return this.sessions.get(sessionId) ?? sessionId;
  }

  private forSession(sessionId: string) {
    return this.require(this.threadIdForSession(sessionId));
  }

  private discardPending(record: StoredThread) {
    const pending = record.pending;
    if (!pending) return;
    const { requestId, handoffId } = pending.launch;
    if (!record.thread.sessionIds.includes(requestId)) this.sessions.delete(requestId);
    record.thread.handoffs = record.thread.handoffs.filter(packet => packet.id !== handoffId || packet.deliveryStatus !== "pending");
    delete record.pending;
  }

  purgeSession(sessionId: string): void {
    const record = this.load(this.threadIdForSession(sessionId));
    if (!record) return;
    const { thread, pending } = record;
    if (pending && [pending.previousSessionId, pending.launchedSessionId, pending.launch.requestId].includes(sessionId)) {
      this.discardPending(record);
    } else if (!thread.sessionIds.includes(sessionId)) return;
    thread.sessionIds = thread.sessionIds.filter(id => id !== sessionId);
    const remaining = thread.sessionIds.at(-1);
    if (!remaining) {
      unlinkSync(this.file(thread.id));
      for (const [id, mapped] of this.sessions) if (mapped === thread.id) this.sessions.delete(id);
      return;
    }
    const removed = new Set(thread.turns.filter(turn => turn.sessionId === sessionId).map(turn => turn.turnIndex));
    thread.turns = thread.turns.filter(turn => turn.sessionId !== sessionId);
    thread.handoffs = thread.handoffs.filter(packet => {
      if (packet.fromSessionId === sessionId || packet.toSessionId === sessionId ||
          packet.includedTurnIndices.some(index => removed.has(index))) return false;
      const range = packet.omittedTurnRange;
      if (range) {
        for (const index of removed) if (index >= range.fromTurnIndex && index <= range.toTurnIndex) return false;
      }
      return true;
    });
    if (record.consumedHandoffEchoes) {
      const surviving = new Set(thread.handoffs.map(packet => packet.id));
      for (const packetId of Object.keys(record.consumedHandoffEchoes)) {
        if (!surviving.has(packetId)) delete record.consumedHandoffEchoes[packetId];
      }
    }
    for (const [key, binding] of Object.entries(thread.nativeBindings)) {
      if (binding.sessionId === sessionId) delete thread.nativeBindings[key];
    }
    if (thread.pendingInterruptedPrompt?.interruptedSessionId === sessionId ||
        (thread.pendingInterruptedPrompt && removed.has(thread.pendingInterruptedPrompt.turnIndex))) {
      delete thread.pendingInterruptedPrompt;
    }
    if (record.redispatch?.sessionId === sessionId) delete record.redispatch;
    const handoffId = record.pending?.launch.handoffId;
    if (handoffId && !thread.handoffs.some(packet => packet.id === handoffId)) {
      if (record.pending?.launchedSessionId) this.discardPending(record);
      else this.plan(record);
    }
    if (thread.activeSessionId !== remaining) {
      thread.activeSessionId = remaining;
      record.status = "exited";
      const previous = [...thread.receipts].reverse().find(item => item.to?.sessionId === remaining && item.to.provider)?.to;
      if (previous?.provider) {
        const { sessionId: _id, machineId: _machine, ...selection } = previous;
        thread.currentSelection = { ...selection, provider: previous.provider };
      }
    }
    this.save(record);
    this.sessions.delete(sessionId);
  }

  private async exclusive<T>(id: string, action: () => Promise<T>): Promise<T> {
    const key = this.file(id);
    const previous = operations.get(key) ?? Promise.resolve();
    const work = previous.then(action);
    const settled = work.then(() => {}, () => {});
    operations.set(key, settled);
    try { return await work; }
    finally { if (operations.get(key) === settled) operations.delete(key); }
  }

  getThread(id: string): Thread | undefined {
    return this.load(id)?.thread;
  }

  listThreads(): Thread[] {
    return this.ids().flatMap(id => {
      try {
        const record = this.load(id);
        return record ? [record.thread] : [];
      } catch {
        return [];
      }
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  saveThread(thread: Thread) {
    const current = this.load(thread.id);
    if (!thread.sessionIds.includes(thread.activeSessionId) || current?.pending ||
        (current && (current.thread.projectId !== thread.projectId || current.thread.activeSessionId !== thread.activeSessionId))) {
      throw new ContentError("The thread has a different active session or a pending switch.");
    }
    const project = this.config?.projects?.find(item => item.id === thread.projectId);
    this.save(current ? { ...current, thread } : {
      version: 1, thread, status: "starting", team: false, projectRoot: project ? realpathSync(project.path) : thread.cwd,
      attemptedAccounts: [], limitedPools: [], completed: {},
    });
  }

  ensureThreadForSession(session: PhysicalSession): Thread {
    const id = session.threadId ?? this.threadIdForSession(session.id);
    const record = this.load(id);
    if (record) {
      const { thread } = record;
      if (thread.projectId !== session.projectId) throw new ContentError("The thread belongs to another project.", 403);
      if (thread.activeSessionId !== session.id) return thread;
      const status = record.status === "exited" ? "exited" : session.status;
      const changed = record.status !== status || Boolean(session.archivedAt && !thread.archivedAt) ||
        (!record.team && Boolean(session.team || session.teamModelProfile));
      record.status = status;
      record.team ||= Boolean(session.team || session.teamModelProfile);
      thread.archivedAt ??= session.archivedAt;
      const binding = thread.currentSelection.continuationId &&
        thread.nativeBindings[nativeBindingKey(session.provider, thread.currentSelection.continuationId)];
      const allowNative = Boolean(
        session.nativeSession
        && !record.discardedPhysicalSessions?.includes(session.id)
        && !record.discardedNativeSessionIds?.includes(session.nativeSession.id),
      );
      const discovered = allowNative ? recordNativeBinding(thread, session.nativeSession!, now()) : undefined;
      if (changed || (discovered && discovered !== binding)) this.save(record);
      return thread;
    }
    const selection = sessionSelection(session);
    const thread: Thread = {
      id, projectId: session.projectId, title: session.title, cwd: session.cwd, createdAt: session.createdAt,
      updatedAt: session.createdAt, archivedAt: session.archivedAt, activeSessionId: session.id,
      sessionIds: [session.id], currentSelection: selection, autoRotateEnabled: true,
      objectiveHeader: { objective: session.title, acceptedConstraints: [] },
      turns: [], nativeBindings: {}, handoffs: [],
      receipts: [{ id: randomUUID(), kind: "thread-created", at: session.createdAt,
        summary: "[host receipt] Thread created.", to: { ...selection, sessionId: session.id } }],
    };
    const created: StoredThread = {
      version: 1, thread, projectRoot: session.projectRoot ?? session.cwd,
      status: session.status, team: Boolean(session.team || session.teamModelProfile), evaluation: isEvalSession(session),
      attemptedAccounts: [], limitedPools: [], completed: {},
    };
    if (session.initialPrompt) appendTurn(created, {
      role: "user", text: session.initialPrompt, id: "initial", requestId: session.id, at: session.createdAt,
    });
    const native = session.nativeSession ?? session.resumeNativeSession;
    if (native) recordNativeBinding(thread, native, now());
    this.save(created);
    return thread;
  }

  setObjectiveHeader(threadId: string, header: ContextHandoffObjectiveHeader) {
    const record = this.require(threadId);
    try {
      budgetHandoff({
        threadId,
        objectiveHeader: header,
        turns: [],
        mode: "full-budgeted",
        toProvider: record.thread.currentSelection.provider,
        maxCharacters: 32_000,
      });
    } catch (error) {
      throw new ContentError(error instanceof Error ? error.message : "Objective header exceeds the handoff budget.", 400);
    }
    record.thread.objectiveHeader = structuredClone(header);
    this.save(record);
  }

  setAutoRotateEnabled(threadId: string, enabled: boolean) {
    const record = this.require(threadId);
    record.thread.autoRotateEnabled = enabled;
    this.save(record);
  }

  private applyRollbackToRecord(record: StoredThread, toTurnIndex: number, summary?: string) {
    if (!Number.isSafeInteger(toTurnIndex) || toTurnIndex < 0) {
      throw new ContentError("Invalid rewind turn index.", 400);
    }
    if (record.pending) {
      throw new ContentError("Cannot rewind while a provider switch is in progress.", 409);
    }
    const { thread } = record;
    const discardedTurns = thread.turns.filter(turn => turn.turnIndex >= toTurnIndex);
    const removed = new Set(discardedTurns.map(turn => turn.turnIndex));
    if (discardedTurns.length > 0) {
      const nextKeys = new Set(record.discardedTurnKeys ?? []);
      for (const turn of discardedTurns) {
        for (const key of turnDedupeKeys(turn.sessionId, turn)) nextKeys.add(key);
      }
      record.discardedTurnKeys = [...nextKeys];
    }
    thread.turns = thread.turns.filter(turn => turn.turnIndex < toTurnIndex);
    if (thread.pendingInterruptedPrompt && thread.pendingInterruptedPrompt.turnIndex >= toTurnIndex) {
      delete thread.pendingInterruptedPrompt;
    }
    thread.handoffs = thread.handoffs.filter(packet =>
      !packet.includedTurnIndices.some(index => removed.has(index))
      && (!packet.omittedTurnRange || packet.omittedTurnRange.toTurnIndex < toTurnIndex),
    );
    if (record.consumedHandoffEchoes) {
      const surviving = new Set(thread.handoffs.map(packet => packet.id));
      for (const packetId of Object.keys(record.consumedHandoffEchoes)) {
        if (!surviving.has(packetId)) delete record.consumedHandoffEchoes[packetId];
      }
    }
    const blockedNative = new Set(record.discardedNativeSessionIds ?? []);
    const blockedSessions = new Set(record.discardedPhysicalSessions ?? []);
    blockedSessions.add(thread.activeSessionId);
    for (const turn of discardedTurns) blockedSessions.add(turn.sessionId);
    for (const [bindingKey, binding] of Object.entries(thread.nativeBindings)) {
      if (binding.lastTurnIndex >= toTurnIndex || blockedSessions.has(binding.sessionId)) {
        blockedNative.add(binding.nativeSessionId);
        delete thread.nativeBindings[bindingKey];
      }
    }
    record.discardedNativeSessionIds = [...blockedNative];
    record.discardedPhysicalSessions = [...blockedSessions];
    thread.receipts.push({
      id: randomUUID(),
      kind: "thread-rewound",
      at: now(),
      summary: summary ?? `[host receipt] Rewound thread conversation before turn ${toTurnIndex}.`,
      to: { ...thread.currentSelection, sessionId: thread.activeSessionId },
    });
  }

  rollbackToTurn(threadId: string, toTurnIndex: number, summary?: string): Thread {
    const record = this.require(threadId);
    this.applyRollbackToRecord(record, toTurnIndex, summary);
    this.save(record);
    return structuredClone(record.thread);
  }

  async rollbackForRewind(threadId: string, toTurnIndex: number, summary: string, options?: { relaunch: boolean; requestId: string; hooks: ThreadExecutionHooks }): Promise<{ thread: Thread; undo: () => Promise<boolean> }> {
    return this.exclusive(threadId, async () => {
      const saveCommitted = (rec: StoredThread) => {
        try { this.save(rec); } catch (err) { if (!(err instanceof SealedDirectorySyncError)) throw err; }
      };
      const prior = structuredClone(this.require(threadId));
      const working = structuredClone(prior);
      this.applyRollbackToRecord(working, toTurnIndex, summary);
      const mergeLatestPolicy = (target: StoredThread) => {
        const latest = this.load(threadId);
        if (latest) {
          target.thread.autoRotateEnabled = latest.thread.autoRotateEnabled;
          target.thread.objectiveHeader = structuredClone(latest.thread.objectiveHeader);
        }
      };
      if (!options?.relaunch) {
        saveCommitted(working);
        return { thread: structuredClone(working.thread), undo: async () => { const restore = structuredClone(prior); mergeLatestPolicy(restore); saveCommitted(restore); return true; } };
      }
      const project = await this.project(prior.thread, options.hooks);
      const previousSessionId = prior.thread.activeSessionId;
      let stoppedOld = false, launchedSessionId: string | undefined;
      const stopReplacement = async (): Promise<boolean> => {
        if (!launchedSessionId) return true;
        try {
          const stoppedRep = await options.hooks.stopSession(launchedSessionId, deterministicUuid("rewind-undo-stop", JSON.stringify([threadId, options.requestId])));
          return stoppedRep === undefined || stoppedRep.status === "exited";
        } catch { return false; }
      };
      try {
        const stopped = await options.hooks.stopSession(previousSessionId, deterministicUuid("rewind-stop", JSON.stringify([threadId, options.requestId])));
        if (stopped !== undefined && stopped.status !== "exited") throw new ContentError("The previous session has not confirmed exit.", 409);
        stoppedOld = true;
        mergeLatestPolicy(working);
        const selection: ThreadSelection = { ...working.thread.currentSelection };
        const packetId = deterministicUuid("rewind-handoff", JSON.stringify([threadId, options.requestId]));
        const packet = working.thread.turns.length > 0 ? prepareContextHandoff(working.thread, selection, { resumedMode: "context-handoff", nativeArgs: [] }, packetId, now()) : undefined;
        const rel = relative(project.path, working.thread.cwd);
        const cwd = !rel ? undefined : (rel.startsWith("..") || isAbsolute(rel) ? working.thread.cwd : rel);
        const launched = await options.hooks.launchSession({
          ...selection, requestId: deterministicUuid("rewind-launch", JSON.stringify([threadId, options.requestId])), threadId,
          projectId: working.thread.projectId, title: working.thread.title, ...(cwd ? { cwd } : {}),
          prompt: packet ? packet.renderedText : "", ...(packet ? { handoffId: packet.id } : {}), previousSessionId,
        });
        launchedSessionId = launched.id;
        if (launched.status !== "starting" && launched.status !== "running") throw new ContentError("The replacement session failed to start.", 409);
        mergeLatestPolicy(working);
        working.status = launched.status;
        working.thread.sessionIds.push(launched.id);
        working.thread.activeSessionId = launched.id;
        working.thread.currentSelection = { ...selection, ...(launched.executionLocation ? { executionLocation: launched.executionLocation } : {}) };
        if (packet) { packet.toSessionId = launched.id; markHandoffDelivered(working.thread, packet.id, launched.id, "injected", now()); }
        const lastRewoundReceipt = [...working.thread.receipts].reverse().find(item => item.kind === "thread-rewound");
        if (lastRewoundReceipt) {
          lastRewoundReceipt.from = { ...selection, sessionId: previousSessionId };
          lastRewoundReceipt.to = { ...working.thread.currentSelection, sessionId: launched.id };
        }
        saveCommitted(working);
        return {
          thread: structuredClone(working.thread),
          undo: async () => {
            if (!(await stopReplacement())) return false;
            const restore = structuredClone(prior);
            mergeLatestPolicy(restore);
            if (stoppedOld) restore.status = "exited";
            saveCommitted(restore);
            return true;
          },
        };
      } catch (error) {
        const repStopped = await stopReplacement();
        if (launchedSessionId && !repStopped && error && typeof error === "object") {
          (error as { unconfirmedReplacementWorker?: boolean }).unconfirmedReplacementWorker = true;
        }
        if (stoppedOld && repStopped) { const restore = structuredClone(prior); mergeLatestPolicy(restore); restore.status = "exited"; saveCommitted(restore); }
        throw error;
      }
    });
  }

  recordTurn(session: string | PhysicalSession, input: RecordThreadTurn) {
    if (typeof session !== "string") this.ensureThreadForSession(session);
    const sessionId = typeof session === "string" ? session : session.id;
    const record = this.forSession(sessionId);
    if (record.thread.activeSessionId !== sessionId || (record.pending && !record.pending.launchedSessionId &&
        (record.pending.stopped || input.role === "user"))) return;
    const count = record.thread.turns.length;
    const echoCount = Object.keys(record.consumedHandoffEchoes ?? {}).length;
    const turn = appendTurn(record, input);
    if (record.thread.turns.length !== count || Object.keys(record.consumedHandoffEchoes ?? {}).length !== echoCount) this.save(record);
    return turn;
  }

  recordNativeSession(sessionId: string, nativeSession: NonNullable<WorkerState["nativeSession"]>) {
    const record = this.forSession(sessionId);
    if (record.thread.activeSessionId !== sessionId) return;
    if (record.discardedPhysicalSessions?.includes(sessionId) || record.discardedNativeSessionIds?.includes(nativeSession.id)) return;
    const { provider, continuationId } = record.thread.currentSelection;
    const previous = continuationId && record.thread.nativeBindings[nativeBindingKey(provider, continuationId)];
    const binding = recordNativeBinding(record.thread, nativeSession, now());
    if (binding && previous !== binding) this.save(record);
    return binding;
  }

  readonly readThreadHistory = ({ threadId, ...options }: McpThreadHistoryInput) => this.readHistory(threadId, options);

  readHistory(threadId: string, options: { projectId?: string; beforeTurnIndex?: number; limit?: number } = {}):
    (ThreadHistoryPage & { projectId: string }) | undefined {
    const { projectId, beforeTurnIndex, limit = 50 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
        (beforeTurnIndex !== undefined && (!Number.isSafeInteger(beforeTurnIndex) || beforeTurnIndex < 0))) {
      throw new ContentError("Invalid thread history page.", 400);
    }
    const record = this.load(threadId);
    if (!record) return;
    const { thread } = record;
    if (projectId !== undefined && projectId !== thread.projectId) return;
    if (this.config?.projects) {
      const project = this.config.projects.find(item => item.id === thread.projectId);
      if (!project || realpathSync(project.path) !== record.projectRoot) return;
    }
    const end = beforeTurnIndex === undefined ? thread.turns.length : thread.turns.findIndex(turn => turn.turnIndex >= beforeTurnIndex);
    const stop = end < 0 ? thread.turns.length : end;
    const start = Math.max(0, stop - limit);
    const turns = thread.turns.slice(start, stop);
    return {
      threadId, projectId: thread.projectId, title: thread.title, objectiveHeader: thread.objectiveHeader,
      turns, totalTurns: thread.turns.length, hasMoreBefore: start > 0,
      nextBeforeTurnIndex: start > 0 ? turns[0].turnIndex : null,
    };
  }

  private async project(thread: Thread, hooks: ThreadExecutionHooks) {
    const project = await hooks.getProject(thread.projectId);
    if (!project || project.id !== thread.projectId) throw new ContentError("Unknown thread project.", 404);
    const path = realpathSync(project.path);
    if (path !== this.require(thread.id).projectRoot) throw new ContentError("The thread project binding changed.");
    return { ...project, path };
  }

  private resolveTarget(project: ThreadProject, current: ThreadSelection, request: ThreadSwitchRequest) {
    const provider = request.provider ??
      (request.providerInstanceId ? this.accounts.getInstance(request.providerInstanceId)?.provider : undefined) ??
      (request.accountId ? this.accounts.getAccount(request.accountId)?.provider : undefined) ?? current.provider;
    const keepAccount = provider === current.provider && !request.accountId && !request.providerInstanceId;
    const target = this.accounts.resolveLaunchSelection({
      project, provider,
      accountId: keepAccount ? current.accountId : request.accountId,
      providerInstanceId: keepAccount ? current.providerInstanceId : request.providerInstanceId,
    });
    if (!target || target.account.kind !== "subscription") {
      throw new ProviderAccountError(403, "subscriptions-only", "Select a configured subscription account.");
    }
    return target;
  }

  private prepare(
    record: StoredThread, project: ThreadProject, request: ThreadSwitchRequest, target: ResolvedProviderLaunch,
    hooks: ThreadExecutionHooks, id: string, digest: string, automatic: boolean,
  ) {
    const { thread } = record;
    if (record.evaluation) throw new ContentError("Evaluation sessions cannot resume in a work thread.");
    if (thread.departing || thread.archivedAt) throw new ContentError("This thread cannot switch while archived or departing.");
    if (record.team && !hooks.canSelectFallback?.(target)) throw new ContentError("The team has not approved this selection.", 403);
    const from = thread.currentSelection;
    const same = target.provider === from.provider;
    const executionLocation = request.executionLocation ?? from.executionLocation;
    const selection = launchSelection(target, {
      model: request.model ?? (same ? from.model : undefined),
      effort: request.effort ?? (same ? from.effort : undefined),
      executionLocation, spriteName: executionLocation === "sprite" ? from.spriteName : undefined,
    });
    if (request.prompt) checkInputText(request.prompt);
    record.pending = {
      id, digest, automatic, previousSessionId: thread.activeSessionId, from, target: selection,
      resumedMode: "context-handoff", delivery: "injected", reason: request.reason ?? "Manual switch",
      prompt: request.prompt, stopped: record.status === "exited",
      launch: {
        ...selection, threadId: thread.id, requestId: deterministicUuid("thread-launch", id), projectId: thread.projectId,
        title: thread.title, previousSessionId: thread.activeSessionId,
        cwd: (() => {
          const rel = relative(project.path, thread.cwd);
          if (!rel) return undefined;
          return rel.startsWith("..") || isAbsolute(rel) ? thread.cwd : rel;
        })(),
      },
    };
    this.plan(record);
    this.save(record);
  }

  private plan(record: StoredThread) {
    const { thread } = record;
    const operation = record.pending!;
    const { target, launch, id } = operation;
    const plan = planProviderConversation(thread, { provider: target.provider, continuationId: target.continuationId! });
    const args = nativeArgsForSelection(target, plan.nativeArgs);
    operation.delivery = handoffDelivery(plan);
    const packetId = deterministicUuid("thread-handoff", id);
    thread.handoffs = thread.handoffs.filter(item => item.id !== packetId || item.deliveryStatus !== "pending");
    const inline = operation.delivery === "inline";
    const packet = prepareContextHandoff(thread, target, plan, packetId, now(), inline ? MAX_INLINE_HANDOFF_CHARS : undefined);
    if (packet && inline) checkInputText(packet.renderedText);
    operation.resumedMode = plan.resumedMode;
    launch.nativeArgs = args.length ? args : undefined;
    launch.resumedFrom = plan.binding?.sessionId;
    launch.resumeNativeSession = plan.resumeNativeSession;
    launch.handoffId = packet?.id;
  }

  private async authorizePending(threadId: string, hooks: ThreadExecutionHooks) {
    const project = await this.project(this.require(threadId).thread, hooks);
    const record = this.require(threadId);
    const { thread, pending } = record;
    if (!pending || thread.activeSessionId !== (pending.launchedSessionId ?? pending.previousSessionId) ||
        thread.departing || thread.archivedAt || (pending.automatic && thread.autoRotateEnabled === false)) {
      throw new ContentError("The active thread changed during the switch.");
    }
    const { provider, providerInstanceId, accountId, continuationId, quotaPoolId, accountBindingVersion } = pending.target;
    const target = this.accounts.resolveLaunchSelection({ provider, providerInstanceId, accountId, quotaPoolId, project });
    if (!target || target.account.kind !== "subscription" || target.continuationId !== continuationId ||
        target.bindingVersion !== accountBindingVersion ||
        ((record.team || pending.automatic) && !(hooks.canSelectFallback?.(target) ?? !record.team))) {
      throw new ContentError("The subscription selection changed or is no longer authorized.", 403);
    }
    return record;
  }

  private async execute(threadId: string, hooks: ThreadExecutionHooks): Promise<ThreadSwitchResponse> {
    try {
      return await this.executePending(threadId, hooks);
    } catch (error) {
      const record = this.load(threadId);
      if (record?.pending?.automatic && !record.pending.launchedSessionId) {
        this.discardPending(record);
        this.save(record);
      }
      throw error;
    }
  }

  private async executePending(threadId: string, hooks: ThreadExecutionHooks): Promise<ThreadSwitchResponse> {
    let record = await this.authorizePending(threadId, hooks);
    const { id, previousSessionId } = record.pending!;
    if (!record.pending!.stopped) {
      const result = await hooks.stopSession(previousSessionId, deterministicUuid("thread-stop", id));
      if (result !== undefined && result.status !== "exited") {
        throw new ContentError("The previous session has not confirmed exit.");
      }
      record = this.require(threadId);
      record.pending!.stopped = true;
      record.status = "exited";
      this.plan(record);
      this.save(record);
    }
    const operation = record.pending!;
    const { launch, delivery, target, from } = operation;
    if (!operation.launchedSessionId) {
      record = await this.authorizePending(threadId, hooks);
      const packet = record.thread.handoffs.find(item => item.id === launch.handoffId);
      if (launch.handoffId && !packet) throw new ContentError("Missing handoff packet.");
      const prompt = delivery === "injected" && packet ? packet.renderedText : "";
      const session = await hooks.launchSession({ ...structuredClone(launch), prompt });
      record = this.require(threadId);
      const { thread } = record;
      if (!validId.test(session.id) || thread.sessionIds.includes(session.id) || session.projectId !== thread.projectId ||
          (session.threadId !== undefined && session.threadId !== threadId) || session.provider !== target.provider ||
          session.accountId !== target.accountId || session.providerInstanceId !== target.providerInstanceId ||
          session.continuationId !== target.continuationId || session.quotaPoolId !== target.quotaPoolId ||
          (session.accountBindingVersion !== undefined && session.accountBindingVersion !== target.accountBindingVersion) ||
          (session.status !== "starting" && session.status !== "running")) {
        throw new ContentError("The replacement session does not match the requested subscription launch.");
      }
      record.pending!.launchedSessionId = session.id;
      record.status = session.status;
      thread.sessionIds.push(session.id);
      thread.activeSessionId = session.id;
      const executionLocation = session.executionLocation ??
        (!session.workspace && target.executionLocation === "laptop" ? "cloud" : target.executionLocation);
      thread.currentSelection = launchedSelection(target, { ...session, executionLocation });
      const handoff = thread.handoffs.find(item => item.id === launch.handoffId);
      if (handoff) {
        handoff.toSessionId = session.id;
        if (delivery === "injected") markHandoffDelivered(thread, handoff.id, session.id, delivery, now());
      }
      const native = session.nativeSession ?? launch.resumeNativeSession;
      if (native) recordNativeBinding(thread, native, now());
      this.save(record);
    }
    const sessionId = record.thread.activeSessionId;
    const packet = record.thread.handoffs.find(item => item.id === launch.handoffId);
    if (packet?.deliveryStatus === "pending") {
      await this.authorizePending(threadId, hooks);
      checkInput(await hooks.sendInput(sessionId, packet.id, packet.renderedText), packet.id);
      record = this.require(threadId);
      markHandoffDelivered(record.thread, packet.id, sessionId, "inline", now());
      this.save(record);
    }
    if (!record.thread.receipts.some(item => item.id === id)) {
      const kind = operation.automatic ? "account-rotated" : "provider-switched";
      const receipt: ThreadTimelineReceipt = {
        id, kind, at: now(), reason: operation.reason, resumedMode: operation.resumedMode,
        ...(operation.automatic ? { preAuthorized: true } : {}),
        from: { ...from, sessionId: previousSessionId }, to: { ...record.thread.currentSelection, sessionId },
        summary: `[host receipt] ${kind} from ${from.provider}/${from.accountId ?? "unassigned"} to ${target.provider}/${target.accountId} (${operation.resumedMode}).`,
      };
      record.thread.receipts.push(receipt);
      this.save(record);
    }
    if (operation.prompt) {
      const requestId = inputId(operation);
      await this.authorizePending(threadId, hooks);
      checkInput(await hooks.sendInput(sessionId, requestId, operation.prompt), requestId);
      record = this.require(threadId);
      if (operation.automatic) record.redispatch = { sessionId, requestId };
      else appendTurn(record, { role: "user", requestId, text: operation.prompt });
    }
    record.completed[id] = operation.digest;
    delete record.pending;
    this.save(record);
    return switchResponse(record.thread, id);
  }

  pendingSwitches(): string[] {
    return this.ids().filter(id => {
      try {
        return this.load(id)?.pending !== undefined;
      } catch {
        return false;
      }
    });
  }

  recoverPendingSwitch(threadId: string, hooks: ThreadExecutionHooks) {
    return this.exclusive(threadId, async () => {
      if (!this.require(threadId).pending) return;
      return this.execute(threadId, hooks);
    });
  }

  switchThread(threadId: string, input: ThreadSwitchRequest, hooks: ThreadExecutionHooks): Promise<ThreadSwitchResponse> {
    return this.exclusive(threadId, async () => {
      const request = threadSwitchRequestSchema.parse(input);
      const id = deterministicUuid("thread-switch", JSON.stringify([threadId, request.requestId]));
      const digest = createHash("sha256").update(JSON.stringify(request)).digest("hex");
      const project = await this.project(this.require(threadId).thread, hooks);
      const record = this.require(threadId);
      if (!record.completed[id] && record.pending?.automatic && !record.pending.launchedSessionId) this.discardPending(record);
      if (record.completed[id] || record.pending) {
        if (record.completed[id] === digest) return switchResponse(record.thread, id);
        if (record.pending?.id !== id || record.pending.digest !== digest) throw new ContentError("Conflicting thread switch.");
      } else {
        const target = this.resolveTarget(project, record.thread.currentSelection, request);
        this.prepare(record, project, request, target, hooks, id, digest, false);
      }
      return this.execute(threadId, hooks);
    });
  }

  private markLimited(selection: ThreadSelection, limit: ThreadLimit) {
    const { accountId, quotaPoolId, provider, accountBindingVersion } = selection;
    if (!accountId || !quotaPoolId) return;
    const pool = this.accounts.resolvePool(quotaPoolId);
    if (!pool || pool.provider !== provider || !pool.accountIds.includes(accountId)) return;
    if (accountBindingVersion && accountBindingVersion !== this.accounts.bindingVersion(accountId)) return;
    const bindingVersion = Math.max(1, ...pool.accountIds.map(id => this.accounts.bindingVersion(id)));
    this.pools.upsert({
      quotaPoolId, provider, accountIds: pool.accountIds, label: pool.label, bindingVersion,
      source: "observed", fetchedAt: now(), staleAfterMs: pool.staleAfterMs, status: "limited",
      windows: [{ id: "limit-observed", kind: "session", label: "Observed rate limit",
        usedPercent: 100, remainingPercent: 0, resetsAt: limit.resetsAt }],
    }, bindingVersion);
  }

  private fallback(record: StoredThread, project: ThreadProject, hooks: ThreadExecutionHooks) {
    if (record.attemptedAccounts.length >= MAX_ACCOUNTS_PER_TURN || (record.team && !hooks.canSelectFallback)) return;
    const current = record.thread.currentSelection;
    const rank = (instance: ReturnType<ProviderAccountRegistry["listInstances"]>[number]) =>
      instance.provider !== current.provider ? 2 : instance.continuationId === current.continuationId ? 0 : 1;
    const instances = this.accounts.listInstances().filter(instance =>
      instance.enabled && this.accounts.getAccount(instance.accountId)?.enabled &&
      (project.authorizedAccounts === undefined || project.authorizedAccounts.includes(instance.accountId)) &&
      !record.attemptedAccounts.includes(instance.accountId) && !record.limitedPools.includes(instance.quotaPoolId) &&
      this.pools.get(instance.quotaPoolId)?.status !== "limited" &&
      !(instance.provider === current.provider && current.model && instance.models?.length && !instance.models.includes(current.model))
    ).sort((a, b) => rank(a) - rank(b));
    for (const instance of instances) {
      const candidate = this.accounts.resolveLaunchSelection({
        provider: instance.provider, project, accountId: instance.accountId, providerInstanceId: instance.id,
      });
      if (candidate?.account.kind === "subscription" && (hooks.canSelectFallback?.(candidate) ?? !record.team)) return candidate;
    }
  }

  handleCorroboratedLimit(
    session: PhysicalSession, limit: ThreadLimit, hooks: ThreadExecutionHooks,
  ): Promise<AccountRotationReceipt | undefined> {
    if (limit.confidence !== "corroborated" || (limit.limit !== undefined && !["usage", "rate"].includes(limit.limit)) ||
        session.departing || session.archivedAt || isEvalSession(session) || (session.status !== "running" && session.status !== "starting")) {
      return Promise.resolve(undefined);
    }
    const threadId = session.threadId ?? this.threadIdForSession(session.id);
    return this.exclusive(threadId, async () => {
      const thread = this.ensureThreadForSession(session);
      if (thread.activeSessionId !== session.id || thread.autoRotateEnabled === false || thread.departing || thread.archivedAt) return;
      const project = await this.project(thread, hooks);
      const record = this.require(threadId);
      const current = record.thread.currentSelection;
      if (record.pending) {
        if (!record.pending.automatic || record.pending.previousSessionId !== session.id) return;
        return rotationReceipt(await this.execute(threadId, hooks));
      }
      if (record.evaluation || record.thread.autoRotateEnabled === false || record.thread.activeSessionId !== session.id ||
          record.thread.departing || record.thread.archivedAt || !["running", "starting"].includes(record.status) ||
          record.thread.turns.length !== thread.turns.length ||
          !current.accountId || !current.quotaPoolId || current.provider !== session.provider ||
          current.accountId !== (session.accountId ?? session.teamModelProfile?.accountId) ||
          current.quotaPoolId !== (session.quotaPoolId ?? session.teamModelProfile?.quotaPoolId)) return;
      if (current.accountBindingVersion && current.accountBindingVersion !== this.accounts.bindingVersion(current.accountId)) return;
      let latest = session.createdAt;
      for (let i = record.thread.turns.length - 1; i >= 0; i--) {
        const turn = record.thread.turns[i];
        if (turn.role === "user") { latest = turn.at; break; }
      }
      if (limit.since && (!Number.isFinite(Date.parse(limit.since)) || Date.parse(limit.since) < Date.parse(latest))) return;
      const pending = record.thread.pendingInterruptedPrompt;
      if (pending) {
        const turn = record.thread.turns.find(item => item.turnIndex === pending.turnIndex);
        if (turn) turn.interrupted = true;
        pending.interruptedSessionId = session.id;
      }
      if (!record.attemptedAccounts.includes(current.accountId)) {
        record.attemptedAccounts.push(current.accountId);
        if (!record.limitedPools.includes(current.quotaPoolId)) record.limitedPools.push(current.quotaPoolId);
        this.markLimited(current, limit);
        this.save(record);
      }
      const candidate = this.fallback(record, project, hooks);
      if (!candidate) return;
      const id = deterministicUuid("thread-rotation", JSON.stringify([threadId, session.id]));
      this.prepare(record, project, {
        requestId: id, prompt: pending?.text || CONTINUE_WORK, reason: limit.message || "Corroborated usage limit",
      }, candidate, hooks, id, id, true);
      return rotationReceipt(await this.execute(threadId, hooks));
    });
  }
}
