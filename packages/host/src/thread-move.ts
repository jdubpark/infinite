import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { handoffDelivery, markHandoffDelivered, prepareContextHandoff } from "./context-handoffs.js";
import { canonicalJson } from "./evidence/crypto.js";
import { cleanHandoffText, MAX_HANDOFF_BYTES, MAX_HANDOFF_TOKENS } from "./handoff-budget.js";
import { captureWorkspaceGitBundle, materializeWorkspaceGitBundle } from "./handoff-git.js";
import { deterministicUuid } from "./intake-types.js";
import {
  launchedSelection, nativeArgsForSelection, planProviderConversation, recordNativeBinding, type ConversationPlan,
} from "./provider-conversations.js";
import { ContentError } from "./session-content.js";
import type { ThreadExecutionHooks, ThreadLaunchParams, ThreadService } from "./threads.js";
import { unseal, writeSealed } from "./vault.js";
import {
  MOVE_MILESTONES, threadSwitchRequestSchema, type ExecutionLocation, type MoveMilestone, type Thread, type ThreadMovePackage,
  type ThreadMoveReceipt, type ThreadSelection, type ThreadTimelineReceipt, type WorkspaceGitBundlePayload,
} from "./wave-p1-types.js";

type MaybePromise<T> = T | Promise<T>;
type WorkerObservation = Pick<ThreadSelection, "executionLocation" | "spriteName"> &
  { status: string; seq?: number; attention?: { state: string } };

export interface MoveContinuation extends ThreadLaunchParams {
  cwd: string;
  resumedMode: ConversationPlan["resumedMode"];
}

export interface ThreadMoveHost {
  machineId: string;
  threads: ThreadService;
  setSessionDeparting(sessionId: string, departing: boolean): MaybePromise<void>;
  sessionState(sessionId: string): MaybePromise<WorkerObservation | undefined>;
  launchContinuation(input: MoveContinuation): MaybePromise<WorkerObservation & { id: string }>;
  sendInput?: ThreadExecutionHooks["sendInput"];
}

export interface OutgoingMove {
  threadId: string;
  transferId: string;
  targetMachineId?: string;
  targetLocation: ExecutionLocation;
  resumePrompt?: string;
  casThresholdBytes?: number;
  baseBranch?: string;
  gitPayload?: WorkspaceGitBundlePayload;
  casBlobs?: Record<string, string>;
}

export interface IncomingMoveOptions {
  destRepoDir: string;
  worktreesRootDir: string;
  preferDetachedWorktree?: boolean;
  selection?: ThreadSelection;
}

interface StoredMove {
  receipt: ThreadMoveReceipt;
  fingerprint: string;
  selection: ThreadSelection;
  plan: ConversationPlan;
}

const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);
const moveId = z.string().min(1).max(120).regex(/^[^:\x00-\x1f\x7f]+$/);
const timestamp = z.iso.datetime({ offset: true });
const index = z.number().int().nonnegative();
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const path = z.string().min(1).max(4096);
const encoded = z.string().min(1).regex(/^[a-zA-Z0-9+/]+={0,2}$/).refine(text => text.length % 4 === 0);
const resumePromptSchema = z.string().max(24_000).refine(text => cleanHandoffText(text) === text);
const switchFields = threadSwitchRequestSchema.shape;
const location = switchFields.executionLocation.unwrap();
const provider = switchFields.provider.unwrap();
const selectionSchema = z.strictObject({
  provider, accountId: switchFields.accountId, providerInstanceId: switchFields.providerInstanceId,
  continuationId: switchFields.accountId, quotaPoolId: switchFields.accountId, accountBindingVersion: index.optional(),
  model: switchFields.model, effort: switchFields.effort, executionLocation: location.optional(),
  spriteName: z.string().min(1).max(200).optional(),
});
const endpoint = selectionSchema.partial().extend({ machineId: moveId.optional(), sessionId: sessionId.optional() });
const objective = z.strictObject({
  objective: z.string(), acceptedConstraints: z.array(z.string()), activeFiles: z.array(z.string()).optional(),
  currentBranch: z.string().optional(),
});
const snapshotSchema: z.ZodType<Thread> = z.strictObject({
  id: sessionId, projectId: sessionId, title: z.string(), cwd: path, createdAt: timestamp, updatedAt: timestamp,
  archivedAt: timestamp.optional(), activeSessionId: sessionId, sessionIds: z.array(sessionId).min(1),
  departing: z.strictObject({
    transferId: moveId, targetMachineId: moveId.optional(), targetLocation: location.optional(), frozenAt: timestamp,
  }).optional(),
  currentSelection: selectionSchema, objectiveHeader: objective, autoRotateEnabled: z.boolean(),
  turns: z.array(z.strictObject({
    ...selectionSchema.pick({ provider: true, accountId: true, providerInstanceId: true, continuationId: true,
      model: true, effort: true }).shape,
    turnIndex: index, id: z.string().min(1), sessionId, role: z.enum(["user", "assistant", "system"]),
    text: z.string(), at: timestamp, seq: index.optional(), interrupted: z.boolean().optional(), requestId: z.string().optional(),
  })),
  nativeBindings: z.record(z.string().min(1), z.strictObject({
    provider, continuationId: switchFields.accountId.unwrap(), nativeSessionId: sessionId, source: z.enum(["hook", "protocol"]),
    sessionId, lastTurnIndex: index, updatedAt: timestamp,
  })),
  handoffs: z.array(z.strictObject({
    id: sessionId, threadId: sessionId, fromSessionId: sessionId, toSessionId: sessionId.optional(),
    fromProvider: provider, toProvider: provider, mode: z.enum(["full-budgeted", "delta-since-native"]),
    objectiveHeader: objective, includedTurnIndices: z.array(index), omittedTurnCount: index,
    omittedTurnRange: z.strictObject({ fromTurnIndex: index, toTurnIndex: index }).optional(),
    estimatedTokens: index.max(MAX_HANDOFF_TOKENS), byteLength: index.max(MAX_HANDOFF_BYTES),
    renderedText: z.string().max(MAX_HANDOFF_BYTES), historyEndpointPath: z.string(),
    deliveryStatus: z.enum(["pending", "injected", "inline"]), createdAt: timestamp, deliveredAt: timestamp.optional(),
  })),
  receipts: z.array(z.strictObject({
    id: sessionId, at: timestamp, summary: z.string(), from: endpoint.optional(), to: endpoint.optional(),
    kind: z.enum(["thread-created", "provider-switched", "account-rotated", "handoff-injected", "thread-moved",
      "sprite-attached", "sprite-slept", "sprite-woke"]),
    reason: z.string().optional(), resumedMode: z.enum(["native", "context-handoff", "delta-handoff"]).optional(),
    milestone: z.enum(MOVE_MILESTONES).optional(), transferKey: sha256Schema.optional(),
  })),
  pendingInterruptedPrompt: z.strictObject({
    requestId: z.string(), text: z.string(), turnIndex: index, interruptedSessionId: sessionId, recordedAt: timestamp,
  }).optional(),
}).refine(thread => thread.sessionIds.includes(thread.activeSessionId) &&
  new Set(thread.sessionIds).size === thread.sessionIds.length &&
  thread.turns.every((turn, i) => !i || turn.turnIndex > thread.turns[i - 1].turnIndex));

const gitPayloadSchema = z.strictObject({
  baseBranch: z.string().min(1).max(256).optional(), headRef: z.string().startsWith("refs/heads/").max(256).optional(),
  headCommit: commit, stagedCommit: commit.optional(), worktreeCommit: commit.optional(),
  untrackedPaths: z.array(path).max(10_000), deletedPaths: z.array(path).max(10_000),
  bundleBase64: encoded, bundleSha256: sha256Schema,
  casChunks: z.array(z.strictObject({ path, sha256: sha256Schema, mode: index.max(0o777), size: index.positive() })).optional(),
});
const casBlobsSchema = z.record(sha256Schema, encoded);

export const threadMovePackageSchema = z.strictObject({
  transferId: moveId, transferKey: sha256Schema, sourceMachineId: moveId, sourceThreadId: sessionId, sourceSessionId: sessionId,
  projectId: sessionId, targetLocation: location, targetMachineId: moveId.optional(), selection: selectionSchema,
  threadSnapshot: snapshotSchema, gitPayload: gitPayloadSchema, casBlobs: casBlobsSchema.optional(),
  resumePrompt: resumePromptSchema.optional(), createdAt: timestamp,
}).refine(pkg => pkg.threadSnapshot.id === pkg.sourceThreadId && pkg.threadSnapshot.projectId === pkg.projectId &&
  pkg.threadSnapshot.activeSessionId === pkg.sourceSessionId &&
  pkg.transferKey === moveKey(pkg.sourceMachineId, pkg.sourceThreadId, pkg.transferId));

const locks = new Map<string, Promise<void>>();

async function exclusive<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(id);
  let release!: () => void;
  const done = new Promise<void>(finish => { release = finish; });
  locks.set(id, done);
  try {
    await previous;
    return await operation();
  } finally {
    release();
    if (locks.get(id) === done) locks.delete(id);
  }
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function moveKey(sourceMachineId: string, sourceThreadId: string, transferId: string) {
  return sha256(`${sourceMachineId}:${sourceThreadId}:${transferId}`);
}

export function threadMoveTransferKey(sourceMachineId: string, sourceThreadId: string, transferId: string): string {
  if (![sourceMachineId, sourceThreadId, transferId].every(id => typeof id === "string" && id.length && !id.includes(":"))) {
    throw new ContentError("Invalid move identity", 400);
  }
  return moveKey(sourceMachineId, sourceThreadId, transferId);
}

function readRecord<T>(path: string, key: Buffer, scope: string) {
  try {
    return unseal<T>(key, scope, readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function assertBoundary(state?: WorkerObservation) {
  if (state?.status === "exited" || state?.status === "paused") return;
  if (state?.status === "running" && ["idle", "turn-finished", "exited", "paused"].includes(state.attention?.state ?? "")) return;
  throw new ContentError("turn-in-progress", 409);
}

function checkTarget({ targetLocation, resumePrompt }: Pick<OutgoingMove, "targetLocation" | "resumePrompt">) {
  if (!location.safeParse(targetLocation).success ||
      (resumePrompt !== undefined && !resumePromptSchema.safeParse(resumePrompt).success)) {
    throw new ContentError("Invalid move target or prompt", 400);
  }
}

function fingerprint(pkg: ThreadMovePackage) {
  const { gitPayload, casBlobs: _blobs, ...metadata } = pkg;
  const identity = { ...metadata, gitPayload: { ...gitPayload, bundleBase64: undefined } };
  return sha256(canonicalJson(JSON.parse(JSON.stringify(identity))));
}

function conversation(pkg: ThreadMovePackage, selection: ThreadSelection, machineId: string): ConversationPlan {
  const source = pkg.threadSnapshot.currentSelection;
  const sameSprite = pkg.targetLocation === "sprite" && source.executionLocation === "sprite" &&
    !!selection.spriteName && source.spriteName === selection.spriteName;
  const sameHost = machineId === pkg.sourceMachineId && source.executionLocation === pkg.targetLocation &&
    pkg.targetLocation !== "sprite";
  const continuationId = selection.continuationId;
  if ((sameSprite || sameHost) && continuationId && continuationId === source.continuationId && source.provider === selection.provider) {
    return planProviderConversation(pkg.threadSnapshot, { provider: selection.provider, continuationId });
  }
  return { resumedMode: "context-handoff", nativeArgs: [] };
}

export class ThreadMoveService {
  private readonly directory: string;

  constructor(stateDir: string, private readonly key: Buffer, private readonly host: ThreadMoveHost) {
    this.directory = resolve(stateDir, "thread-moves");
  }

  private file(transferKey: string) {
    if (!/^[a-f0-9]{64}$/.test(transferKey)) throw new ContentError("Invalid transfer key", 400);
    return join(this.directory, `${transferKey}.sealed`);
  }

  private read(transferKey: string) {
    return readRecord<StoredMove>(this.file(transferKey), this.key, `thread-move:${transferKey}`);
  }

  private save(move: StoredMove) {
    const { transferKey } = move.receipt;
    writeSealed(this.file(transferKey), this.key, `thread-move:${transferKey}`, move);
  }

  getReceipt(transferKey: string) {
    return this.read(transferKey)?.receipt;
  }

  async prepareOutgoingMove(input: OutgoingMove): Promise<ThreadMovePackage> {
    checkTarget(input);
    const { threadId, transferId, targetMachineId, targetLocation, resumePrompt } = input;
    const sourceMachineId = this.host.machineId;
    const transferKey = threadMoveTransferKey(sourceMachineId, threadId, transferId);
    const file = join(this.directory, "outgoing", `${transferKey}.sealed`);
    const scope = `outgoing-move:${transferKey}`;
    return exclusive(`${this.directory}:source:${threadId}`, async () => {
      const source = this.host.threads.getThread(threadId);
      if (!source) throw new ContentError("Thread not found", 404);
      const sourceSessionId = source.activeSessionId;
      const prior = source.departing;
      if (prior && (prior.transferId !== transferId || prior.targetMachineId !== targetMachineId || prior.targetLocation !== targetLocation)) {
        throw new ContentError("departing");
      }
      if (prior) {
        const frozen = readRecord<ThreadMovePackage>(file, this.key, scope);
        if (frozen) {
          if (frozen.resumePrompt !== resumePrompt || frozen.sourceSessionId !== sourceSessionId) throw new ContentError("Move request changed");
          await this.host.setSessionDeparting(sourceSessionId, true);
          return frozen;
        }
      }
      assertBoundary(await this.host.sessionState(sourceSessionId));
      const thread = this.host.threads.getThread(threadId);
      if (!thread || thread.activeSessionId !== sourceSessionId) throw new ContentError("The active session changed");
      const frozenAt = prior?.frozenAt ?? new Date().toISOString();
      thread.departing = { transferId, targetMachineId, targetLocation, frozenAt };
      this.host.threads.saveThread(thread);
      try {
        await this.host.setSessionDeparting(sourceSessionId, true);
        assertBoundary(await this.host.sessionState(sourceSessionId));
        const { payload, casBlobs } = input.gitPayload
          ? { payload: gitPayloadSchema.parse(input.gitPayload), casBlobs: casBlobsSchema.optional().parse(input.casBlobs) }
          : await captureWorkspaceGitBundle(thread.cwd, {
            baseBranch: input.baseBranch, casThresholdBytes: input.casThresholdBytes,
          });
        assertBoundary(await this.host.sessionState(sourceSessionId));
        const snapshot = this.host.threads.getThread(threadId);
        if (snapshot?.departing?.transferId !== transferId || snapshot.activeSessionId !== sourceSessionId)
          throw new ContentError("The frozen source changed");
        const pkg: ThreadMovePackage = {
          transferKey, transferId, sourceMachineId, sourceThreadId: threadId, sourceSessionId,
          projectId: snapshot.projectId, targetLocation, targetMachineId, threadSnapshot: snapshot,
          selection: snapshot.currentSelection, gitPayload: payload, casBlobs, resumePrompt, createdAt: frozenAt,
        };
        writeSealed(file, this.key, scope, pkg);
        return structuredClone(pkg);
      } catch (error) {
        const current = this.host.threads.getThread(threadId);
        if (current?.departing?.transferId === transferId && !readRecord(file, this.key, scope)) {
          try {
            await this.host.setSessionDeparting(sourceSessionId, false);
          } finally {
            const latest = this.host.threads.getThread(threadId);
            if (latest?.departing?.transferId === transferId) this.host.threads.saveThread({ ...latest, departing: undefined });
          }
        }
        throw error;
      }
    });
  }

  private record(move: StoredMove, milestone: MoveMilestone) {
    const receipt = move.receipt;
    if (MOVE_MILESTONES[receipt.milestones.length] !== milestone) throw new Error("Move milestone out of order");
    receipt.milestones.push({ milestone, at: new Date().toISOString() });
    receipt.completed = milestone === "continuation-observed";
    this.save(move);
  }

  private projectReceipts(move: StoredMove, thread: Thread) {
    const { transferKey, milestones, sourceMachineId, targetSessionId } = move.receipt;
    let changed = false;
    for (const { milestone, at } of milestones) {
      if (thread.receipts.some(item => item.transferKey === transferKey && item.milestone === milestone)) continue;
      const receipt: ThreadTimelineReceipt = {
        id: deterministicUuid(milestone, transferKey), kind: "thread-moved", milestone, transferKey, at,
        summary: `[host receipt] ${milestone}`, from: { machineId: sourceMachineId },
        to: { ...move.selection, machineId: this.host.machineId, sessionId: targetSessionId },
        resumedMode: move.plan.resumedMode,
      };
      if (milestone === "continuation-dispatched") {
        if (thread.activeSessionId === targetSessionId) thread.currentSelection = move.selection;
        if (move.plan.resumedMode !== "native") {
          markHandoffDelivered(thread, deterministicUuid("move-handoff", transferKey), targetSessionId, handoffDelivery(move.plan), at);
        }
        if (move.plan.resumeNativeSession && thread.activeSessionId === targetSessionId)
          recordNativeBinding(thread, move.plan.resumeNativeSession, at);
      }
      thread.receipts.push(receipt);
      thread.updatedAt = at;
      changed = true;
    }
    if (changed) this.host.threads.saveThread(thread);
    return thread;
  }

  private importedThread(move: StoredMove, snapshot?: Thread) {
    const { transferKey, targetThreadId, targetCwd, milestones } = move.receipt;
    const existing = this.host.threads.getThread(targetThreadId);
    if (existing) {
      if (!existing.receipts.some(item => item.transferKey === transferKey && item.milestone === "workspace-installed")) {
        throw new ContentError("Destination thread already exists");
      }
      return this.projectReceipts(move, existing);
    }
    if (!snapshot || milestones.length !== 1) throw new ContentError("The imported thread is missing");
    snapshot.cwd = targetCwd;
    return this.projectReceipts(move, snapshot);
  }

  private prepareImport(pkg: ThreadMovePackage, selection: ThreadSelection, plan: ConversationPlan) {
    const { transferKey, threadSnapshot: thread } = pkg;
    const targetSessionId = deterministicUuid("move-session", transferKey);
    thread.id = deterministicUuid("move-thread", transferKey);
    delete thread.departing;
    const packetId = deterministicUuid("move-handoff", transferKey);
    thread.handoffs = thread.handoffs.filter(packet => packet.id !== packetId);
    thread.receipts = thread.receipts.filter(receipt => receipt.transferKey !== transferKey);
    const maxCharacters = plan.resumeNativeSession
      ? Math.max(4_096, 32_000 - (pkg.resumePrompt?.length ?? 0) - 2) : undefined;
    for (const limit of [maxCharacters, 32_000]) {
      try {
        const packet = prepareContextHandoff(thread, selection, plan, packetId, new Date().toISOString(), limit);
        if (packet) packet.toSessionId = targetSessionId;
        break;
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        if (limit === undefined || limit === 32_000) throw new ContentError(error.message, 400);
      }
    }
    thread.activeSessionId = targetSessionId;
    thread.sessionIds = [targetSessionId];
    thread.nativeBindings = {};
    thread.currentSelection = selection;
    return thread;
  }

  private async dispatch(move: StoredMove, pkg: ThreadMovePackage, thread: Thread) {
    const { receipt, plan, selection } = move;
    const { targetSessionId, targetCwd, transferKey } = receipt;
    if (thread.activeSessionId !== targetSessionId || thread.departing) throw new ContentError("Destination session changed");
    const packet = thread.handoffs.find(item => item.id === deterministicUuid("move-handoff", transferKey));
    if (!packet && plan.resumedMode !== "native") throw new ContentError("Missing move handoff");
    const prompt = [packet?.renderedText, pkg.resumePrompt].filter(Boolean).join("\n\n");
    const inline = handoffDelivery(plan) === "inline";
    let state = await this.host.sessionState(targetSessionId);
    if (!state) {
      const result = await this.host.launchContinuation({
        ...selection, requestId: targetSessionId, threadId: thread.id, projectId: thread.projectId, title: thread.title,
        cwd: targetCwd, resumedMode: plan.resumedMode, nativeArgs: plan.nativeArgs.length ? plan.nativeArgs : undefined,
        resumeNativeSession: plan.resumeNativeSession, resumedFrom: plan.binding?.sessionId,
        previousSessionId: pkg.sourceSessionId, handoffId: packet?.id, prompt: inline ? "" : prompt,
      });
      if (result.id !== targetSessionId) throw new ContentError("Unexpected continuation session");
      state = result;
    }
    move.selection = launchedSelection(selection, state);
    if (inline && prompt) {
      if (move.selection.executionLocation !== selection.executionLocation || move.selection.spriteName !== selection.spriteName) {
        this.save(move);
      }
      const send = async (requestId: string, text: string) => {
        if (!this.host.sendInput) throw new ContentError("Native continuation requires worker input");
        const result = await this.host.sendInput(targetSessionId, requestId, text);
        if (result && (result.requestId !== requestId || result.state !== "delivered"))
          throw new ContentError("Unconfirmed move input");
      };
      const promptId = deterministicUuid("move-input", transferKey);
      if (packet && pkg.resumePrompt && prompt.length > 30_000) {
        await send(packet.id, packet.renderedText);
        await send(promptId, pkg.resumePrompt);
      } else {
        await send(packet?.id ?? promptId, prompt);
      }
    }
    return state;
  }

  private observe(move: StoredMove, state?: WorkerObservation) {
    if (move.receipt.milestones.length === 3 && state &&
        (state.status === "running" || state.status === "online")) {
      this.record(move, "continuation-observed");
    }
    this.importedThread(move);
    return move.receipt;
  }

  async observeContinuation(transferKey: string, sessionId: string, state: WorkerObservation) {
    return exclusive(this.file(transferKey), async () => {
      const move = this.read(transferKey);
      if (!move || move.receipt.targetSessionId !== sessionId) throw new ContentError("Move session not found", 404);
      if (move.receipt.milestones.length < 3) throw new ContentError("Continuation has not been dispatched");
      return this.observe(move, state);
    });
  }

  async acceptIncomingMove(input: ThreadMovePackage, options: IncomingMoveOptions): Promise<ThreadMoveReceipt> {
    const parsed = threadMovePackageSchema.safeParse(input);
    if (!parsed.success || (parsed.data.targetMachineId !== undefined && parsed.data.targetMachineId !== this.host.machineId)) {
      throw new ContentError("Invalid incoming move", 400);
    }
    const pkg = parsed.data;
    const { sourceThreadId, sourceMachineId, transferId, transferKey, gitPayload } = pkg;
    return exclusive(this.file(transferKey), async () => {
      const digest = fingerprint(pkg);
      let move = this.read(transferKey);
      if (move && move.fingerprint !== digest) throw new ContentError("Move request changed");
      let snapshot: Thread | undefined;
      if (!move) {
        const selection = { ...(options.selection ?? pkg.selection), executionLocation: pkg.targetLocation };
        if (pkg.targetLocation !== "sprite") delete selection.spriteName;
        const plan = conversation(pkg, selection, this.host.machineId);
        plan.nativeArgs = nativeArgsForSelection(selection, plan.nativeArgs);
        if (plan.resumeNativeSession && (pkg.resumePrompt || plan.resumedMode !== "native") && !this.host.sendInput)
          throw new ContentError("Native continuation requires worker input");
        snapshot = this.prepareImport(pkg, selection, plan);
        const workspace = await exclusive(`workspace:${resolve(options.destRepoDir)}`, () =>
          materializeWorkspaceGitBundle(options.destRepoDir, gitPayload, {
            transferId: transferKey, worktreesRootDir: options.worktreesRootDir,
            preferDetachedWorktree: options.preferDetachedWorktree ?? true, casBlobs: pkg.casBlobs,
          }));
        const receipt: ThreadMoveReceipt = {
          transferKey, transferId, sourceMachineId, sourceThreadId, ...workspace,
          targetThreadId: snapshot.id, targetSessionId: snapshot.activeSessionId,
          completed: false, milestones: [],
        };
        move = { receipt, fingerprint: digest, plan, selection };
        this.record(move, "workspace-installed");
      } else if (move.receipt.milestones.length === 1) {
        snapshot = this.prepareImport(pkg, move.selection, move.plan);
      }
      const receipt = move.receipt;
      let thread = this.importedThread(move, snapshot);
      if (receipt.completed) return receipt;
      if (receipt.milestones.length === 1) {
        this.record(move, "conversation-imported");
        thread = this.projectReceipts(move, thread);
      }
      if (receipt.milestones.length === 2) {
        const state = await this.dispatch(move, pkg, thread);
        this.record(move, "continuation-dispatched");
        return this.observe(move, state);
      }
      return this.observe(move, await this.host.sessionState(receipt.targetSessionId));
    });
  }
}
