import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { AttentionState } from "@infinite/attention";
import { z } from "zod";
import { ContentError } from "./session-content.js";
import type { Receipt, Status } from "./types.js";
import { unseal, writeSealed } from "./vault.js";
import { followUpCreateSchema, followUpPatchSchema, type FollowUpItem, type FollowUpQueueState } from "./wave-p1-types.js";

export interface FollowUpSafetyState {
  haltEngaged?: boolean;
  fuseOpen?: boolean;
  attentionState?: AttentionState;
  departing?: boolean;
}

export interface FollowUpDrainContext extends FollowUpSafetyState {
  sessionId: string;
  status: Status;
  attentionState: AttentionState;
  attentionSince?: string;
  isSessionLive?: (sessionId: string) => boolean | Promise<boolean>;
  dispatch(item: FollowUpItem, requestId: string): Receipt | void | Promise<Receipt | void>;
}

const safeThreadId = /^[A-Za-z0-9_-]{1,200}$/;
const activeDrains = new Set<string>();
const sessionIdSchema = z.string().min(1);
const storedItems = z.array(followUpCreateSchema.extend({
  id: z.uuid(),
  threadId: z.string().regex(safeThreadId),
  sessionId: sessionIdSchema,
  revision: followUpPatchSchema.shape.revision,
  mode: z.enum(["queue", "steer"]),
  status: z.enum(["queued", "dispatched", "cancelled"]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  dispatchedAt: z.iso.datetime().optional(),
  dispatchedSessionId: sessionIdSchema.optional(),
}).refine(item => item.status === "dispatched"
  ? item.dispatchedAt !== undefined && item.dispatchedSessionId !== undefined
  : item.dispatchedAt === undefined && item.dispatchedSessionId === undefined));
const storedQueue = z.object({
  items: storedItems,
  claim: z.object({ itemId: z.uuid(), sessionId: sessionIdSchema }).optional(),
  lastBoundary: z.object({ sessionId: sessionIdSchema, since: z.string() }).optional(),
}).strict();
type Queue = z.infer<typeof storedQueue>;

function assertEditable(queue: Queue, item: FollowUpItem) {
  if (queue.claim?.itemId === item.id) throw new ContentError("Awaiting follow-up delivery confirmation");
}

function matchesClaim(current: Queue["claim"], expected: NonNullable<Queue["claim"]>): boolean {
  return current?.itemId === expected.itemId && current.sessionId === expected.sessionId;
}

function isPreDeliveryRefusal(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (message === "Unconfirmed follow-up delivery") return false;
  return (typeof code === "string" && ["prompt-open", "control-busy", "control-lost", "unsupported", "ENOENT"].includes(code))
    || (error instanceof ContentError && [400, 403, 404, 409].includes(error.status))
    || (typeof message === "string" && /not running|multiline paste/i.test(message));
}

function pauseReason(state: FollowUpSafetyState): FollowUpQueueState["pauseReason"] {
  if (state.haltEngaged) return "owner-halt";
  if (state.fuseOpen) return "spend-fuse";
  if (state.attentionState === "needs-you") return "needs-you";
  if (state.departing) return "departing";
  return undefined;
}

function findItem(items: FollowUpItem[], itemId: string): FollowUpItem {
  const item = items.find(candidate => candidate.id === itemId);
  if (!item) throw new ContentError("Follow-up item not found", 404);
  return item;
}

function moveQueuedItem(items: FollowUpItem[], item: FollowUpItem, position: number): FollowUpItem[] {
  const queued = items.filter(candidate => candidate.status === "queued" && candidate.id !== item.id);
  queued.splice(position, 0, item);
  let next = 0;
  return items.map(candidate => candidate.status === "queued" ? queued[next++] : candidate);
}

export class FollowUpQueueService {
  private readonly directory: string;
  private pendingThreads?: Set<string>;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.directory = resolve(stateDir, "followups");
  }

  hasPending(threadId: string): boolean {
    if (!safeThreadId.test(threadId)) return false;
    if (!this.pendingThreads) {
      const next = new Set<string>();
      if (existsSync(this.directory)) {
        for (const entry of readdirSync(this.directory)) {
          if (!entry.endsWith(".sealed")) continue;
          const id = entry.slice(0, -7);
          if (!safeThreadId.test(id)) continue;
          try {
            const queue = this.read(this.file(id), id);
            if (queue.claim !== undefined || queue.items.some(item => item.status === "queued")) {
              next.add(id);
            }
          } catch {}
        }
      }
      this.pendingThreads = next;
    }
    return this.pendingThreads.has(threadId);
  }

  list(threadId: string, sessionId: string, safetyState: FollowUpSafetyState): FollowUpQueueState {
    const reason = pauseReason(safetyState);
    return {
      threadId,
      sessionId,
      paused: reason !== undefined,
      ...(reason === undefined ? {} : { pauseReason: reason }),
      items: this.read(this.file(threadId), threadId).items,
    };
  }

  enqueue(threadId: string, sessionId: string, input: z.input<typeof followUpCreateSchema>): FollowUpItem {
    const request = followUpCreateSchema.parse(input);
    const file = this.file(threadId);
    const queue = this.read(file, threadId);
    const existing = queue.items.find(item => item.requestId === request.requestId);
    if (existing && (existing.status !== "queued" || request.revision <= existing.revision)) return existing;

    const now = new Date().toISOString();
    if (existing) {
      assertEditable(queue, existing);
      existing.revision = request.revision;
      existing.text = request.text;
      existing.mode = request.mode;
      existing.updatedAt = now;
      this.save(file, threadId, queue);
      return existing;
    }

    const item: FollowUpItem = {
      ...request,
      id: randomUUID(),
      threadId,
      sessionId: sessionIdSchema.parse(sessionId),
      status: "queued",
      createdAt: now,
      updatedAt: now,
    };
    queue.items.push(item);
    this.save(file, threadId, queue);
    return item;
  }

  update(threadId: string, itemId: string, input: z.input<typeof followUpPatchSchema>): FollowUpItem {
    const { revision, text, mode, position } = followUpPatchSchema.parse(input);
    const file = this.file(threadId);
    const queue = this.read(file, threadId);
    const item = findItem(queue.items, itemId);
    if (item.status !== "queued" || revision <= item.revision) return item;
    assertEditable(queue, item);
    item.revision = revision;
    item.text = text ?? item.text;
    item.mode = mode ?? item.mode;
    item.updatedAt = new Date().toISOString();
    if (position !== undefined) queue.items = moveQueuedItem(queue.items, item, position);
    this.save(file, threadId, queue);
    return item;
  }

  remove(threadId: string, itemId: string): FollowUpItem {
    const file = this.file(threadId);
    const queue = this.read(file, threadId);
    const item = findItem(queue.items, itemId);
    assertEditable(queue, item);
    if (item.status === "cancelled") return item;
    if (item.status === "dispatched") throw new ContentError("A dispatched follow-up cannot be cancelled");
    item.status = "cancelled";
    item.updatedAt = new Date().toISOString();
    this.save(file, threadId, queue);
    return item;
  }

  purgeSession(threadId: string, sessionId?: string): void {
    const file = this.file(threadId);
    if (sessionId) {
      const queue = this.read(file, threadId);
      const { claim } = queue;
      const items = queue.items.filter(item => item.sessionId !== sessionId && item.dispatchedSessionId !== sessionId);
      if (items.length > 0) {
        const clearClaim = claim && (claim.sessionId === sessionId || !items.some(item => item.id === claim.itemId));
        const clearBoundary = queue.lastBoundary?.sessionId === sessionId;
        if (items.length === queue.items.length && !clearClaim && !clearBoundary) return;
        queue.items = items;
        if (clearClaim) delete queue.claim;
        if (clearBoundary) delete queue.lastBoundary;
        this.save(file, threadId, queue);
        return;
      }
    }
    try {
      unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.pendingThreads?.delete(threadId);
  }

  async tryDrain(threadId: string, context: FollowUpDrainContext): Promise<FollowUpItem | undefined> {
    const file = this.file(threadId);
    if (context.status !== "running" || pauseReason(context) || activeDrains.has(file)) return undefined;
    const ready = context.attentionState === "idle" || context.attentionState === "turn-finished";
    const working = context.attentionState === "working";
    if (!ready && !working) return undefined;

    const { sessionId } = context;
    activeDrains.add(file);
    try {
      let queue = this.read(file, threadId);
      const previousClaim = queue.claim;
      if (previousClaim && previousClaim.sessionId !== sessionId) {
        const live = await context.isSessionLive?.(previousClaim.sessionId);
        queue = this.read(file, threadId);
        if (!matchesClaim(queue.claim, previousClaim)) return undefined;
        if (live !== false) throw new ContentError("Previous session delivery is unconfirmed");
        delete queue.claim;
        this.save(file, threadId, queue);
      }

      const used = context.attentionSince !== undefined && queue.lastBoundary?.sessionId === sessionId &&
        queue.lastBoundary.since === context.attentionSince;
      const queued = queue.claim ? findItem(queue.items, queue.claim.itemId)
        : queue.items.find(item => item.status === "queued" && ((ready && !used) || item.mode === "steer"));
      if (!queued || (!ready && queued.mode !== "steer")) return undefined;
      const now = new Date().toISOString();
      const dispatched: FollowUpItem = {
        ...queued,
        status: "dispatched",
        updatedAt: now,
        dispatchedAt: now,
        dispatchedSessionId: sessionIdSchema.parse(sessionId),
      };
      const claim = { itemId: queued.id, sessionId };
      if (!queue.claim) {
        queue.claim = claim;
        this.save(file, threadId, queue);
      }
      let receipt: Receipt | void;
      try {
        receipt = await context.dispatch({ ...dispatched }, queued.id);
      } catch (error) {
        if (!isPreDeliveryRefusal(error)) throw error;
        const latest = this.read(file, threadId);
        if (matchesClaim(latest.claim, claim)) {
          delete latest.claim;
          this.save(file, threadId, latest);
        }
        return undefined;
      }
      if (receipt && (receipt.requestId !== queued.id || receipt.state !== "delivered"))
        throw new ContentError("Unconfirmed follow-up delivery");
      const latest = this.read(file, threadId);
      if (!matchesClaim(latest.claim, claim)) throw new ContentError("Follow-up delivery changed");
      Object.assign(findItem(latest.items, queued.id), dispatched);
      if (ready && context.attentionSince !== undefined)
        latest.lastBoundary = { sessionId, since: context.attentionSince };
      delete latest.claim;
      this.save(file, threadId, latest);
      return dispatched;
    } finally {
      activeDrains.delete(file);
    }
  }

  private file(threadId: string): string {
    if (!safeThreadId.test(threadId)) throw new ContentError("Invalid follow-up thread ID", 400);
    return resolve(this.directory, `${threadId}.sealed`);
  }

  private read(file: string, threadId: string): Queue {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { items: [] };
      throw error;
    }
    const queue = storedQueue.parse(unseal(this.key, `followups:${threadId}`, raw));
    const { items, claim } = queue;
    if ((claim && findItem(items, claim.itemId).status !== "queued") || items.some(item => item.threadId !== threadId)
      || new Set(items.map(item => item.id)).size !== items.length
      || new Set(items.map(item => item.requestId)).size !== items.length) {
      throw new Error("Invalid follow-up queue records");
    }
    return queue;
  }

  private save(file: string, threadId: string, queue: Queue): void {
    writeSealed(file, this.key, `followups:${threadId}`, queue);
    if (this.pendingThreads) {
      if (queue.claim !== undefined || queue.items.some(item => item.status === "queued")) {
        this.pendingThreads.add(threadId);
      } else {
        this.pendingThreads.delete(threadId);
      }
    }
  }
}
