import { createHash, randomUUID } from "node:crypto";
import {
  canonicalLiveTopic,
  MAX_EVENTS_EVENT_BYTES,
  type LiveCursorMap,
  type LiveResyncReason,
  type LiveTopicCursor,
  type LiveTopicV1,
  type LiveTopicV2,
} from "@infinite/remote/protocol";
import type { EffectGate } from "./authority/effect-gate.js";
import type { AuthorityReconciler } from "./authority/reconciler.js";
import type { AuthorityStamp, StampCheckResult } from "./authority/types.js";
import type { BlackboardLiveWatermark } from "./evidence/blackboard.js";
import type { MissionProgressPage, MissionProgressResyncReason } from "./mission-progress.js";
import type { WorkChangeBatch, WorkChangeBus, WorkChangeHint } from "./work-change-bus.js";

export type LiveTopic = LiveTopicV1;
export type LiveUpdate = { topic: LiveTopicV2 | "refetch" | "close"; data: unknown; cursor?: LiveTopicCursor };

export interface LiveSubscribeOptions {
  stamp?: AuthorityStamp;
  verify?: (stamp: AuthorityStamp) => StampCheckResult;
  effectGate?: EffectGate;
  reconciler?: AuthorityReconciler;
  allowHalted?: boolean;
  ignoreHaltEpoch?: boolean;
  onRevoked?: (reason: string) => void;
}

export type LiveEmitFrame =
  | {
      readonly kind: "update";
      readonly topic: LiveTopicV2 | "refetch" | "close";
      readonly data: unknown;
      readonly cursor?: LiveTopicCursor;
      readonly json: string;
    }
  | {
      readonly kind: "resync";
      readonly topic: LiveTopicV2;
      readonly reason: LiveResyncReason;
      readonly cursor?: LiveTopicCursor;
      readonly json: string;
    };

export type LiveAuthorityCheck = (
  topic: LiveTopicV2,
) =>
  | { readonly ok: true; readonly visibilityGeneration?: number }
  | { readonly ok: false; readonly reason: LiveResyncReason; readonly revoke?: true };

export interface LiveSource {
  sessions(): Promise<unknown>;
  teams(): unknown;
  version?(topic: "sessions" | "teams", data: unknown): string | number | undefined;
  session(id: string): Promise<unknown>;
  events(id: string, after: number): Promise<{ events: unknown[]; cursor: number; more: boolean }>;
  goals?(): unknown;
  missions?(): unknown;
  missionProgress?(id: string, cursor?: string): Promise<MissionProgressPage>;
  blackboard?(id: string, cursor?: LiveTopicCursor): BlackboardLiveWatermark | Promise<BlackboardLiveWatermark>;
  cmuxEnabled?(): boolean;
  authorityGeneration?(): number;
}

export interface LiveFeedOptions {
  readonly changeBus?: WorkChangeBus;
  readonly reconciliationIntervalMs?: number;
  readonly dirtyDebounceMs?: number;
}

export interface LiveSubscribeV2Options extends LiveSubscribeOptions {
  readonly version: 1 | 2;
  readonly topics: readonly LiveTopicV2[];
  readonly after?: number;
  readonly cursors?: LiveCursorMap;
  readonly checkAuthority?: LiveAuthorityCheck;
  readonly onRevoked?: (reason?: string) => void;
  emit(frame: LiveEmitFrame): void;
}

type EncodedUpdate = { update: LiveUpdate; json: string; bytes: number; digest: string };
type RefetchUpdate = { update: LiveUpdate; json: string };
type EventPage = { events: unknown[]; cursor: number; more: boolean };
type EventRead = { topic: `session/${string}`; id: string; after: number };
type BlackboardCursorState = { epoch?: string; seq: number; visibilityGeneration?: number };

type Listener = {
  readonly id: string;
  readonly version: 1 | 2;
  readonly subscriptionGeneration: number;
  readonly topics: Set<LiveTopicV2>;
  readonly sessionCursors: Map<string, number>;
  readonly missionCursors: Map<string, string | undefined>;
  readonly missionSeen: Set<string>;
  readonly blackboardState: Map<string, BlackboardCursorState>;
  readonly digests: Map<LiveTopicV2, string>;
  readonly sentAt: Map<LiveTopicV2, number>;
  readonly refetch: Map<LiveTopicV2, number>;
  readonly dirtyTopics: Set<LiveTopicV2>;
  readonly dirtyDuringCut: Set<LiveTopicV2>;
  readonly deletedNotified: Set<LiveTopicV2>;
  readonly checkAuthority?: LiveAuthorityCheck;
  readonly stamp?: AuthorityStamp;
  readonly verify?: (stamp: AuthorityStamp) => StampCheckResult;
  readonly effectGate?: EffectGate;
  readonly onRevoked?: (reason?: string) => void;
  readonly emit: (frame: LiveEmitFrame) => void;
  unregisterReconciler?: () => void;
  closed: boolean;
};

const MAX_EVENT_READS_PER_TICK = 32;
const MAX_EVENT_READ_CONCURRENCY = 4;
const UNCHANGED_SESSIONS_RESEND_MS = 60_000;
const OVERSIZED_RETRY_MS = 15_000;
const DEFAULT_RECONCILIATION_MS = 5_000;
const DEFAULT_DIRTY_DEBOUNCE_MS = 25;
const refetchCache = new Map<LiveTopicV2, RefetchUpdate>();

function encodeUpdate(topic: LiveTopicV2, data: unknown, cursor: LiveTopicCursor | undefined, includeCursor: boolean): EncodedUpdate | undefined {
  if (data === undefined) return undefined;
  const update: LiveUpdate = includeCursor && cursor !== undefined ? { topic, data, cursor } : { topic, data };
  const json = JSON.stringify(update);
  const bytes = Buffer.byteLength(json);
  return { update, json, bytes, digest: createHash("sha256").update(json).digest("base64") };
}

function encodeRefetch(topic: LiveTopicV2): RefetchUpdate {
  let cached = refetchCache.get(topic);
  if (!cached) {
    const update: LiveUpdate = { topic: "refetch", data: { topic } };
    cached = { update, json: JSON.stringify(update) };
    if (refetchCache.size >= 1024) refetchCache.clear();
    refetchCache.set(topic, cached);
  }
  return cached;
}

function encodeResync(topic: LiveTopicV2, reason: LiveResyncReason, cursor?: LiveTopicCursor): LiveEmitFrame {
  const payload = cursor === undefined ? { topic, reason } : { topic, reason, cursor };
  return {
    kind: "resync",
    topic,
    reason,
    ...(cursor === undefined ? {} : { cursor }),
    json: JSON.stringify(payload),
  };
}

function mapMissionResyncReason(reason: MissionProgressResyncReason): LiveResyncReason {
  switch (reason) {
    case "initial": return "initial";
    case "host-restarted": return "host-restarted";
    case "history-evicted":
    case "retention-gap": return "retention-gap";
    case "invalid-cursor":
    case "mission-mismatch":
    case "cursor-ahead": return "invalid-cursor";
  }
}

function parseBlackboardCursor(cursor: LiveTopicCursor | undefined): BlackboardCursorState {
  if (typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0) return { seq: cursor };
  if (typeof cursor === "string") {
    const withVis = /^je1\.([^.]+)\.(\d+)\.(\d+)$/.exec(cursor);
    if (withVis) return { epoch: withVis[1], seq: Number(withVis[2]), visibilityGeneration: Number(withVis[3]) };
    const match = /^je1\.([^.]+)\.(\d+)$/.exec(cursor);
    if (match) return { epoch: match[1], seq: Number(match[2]) };
  }
  return { seq: 0 };
}

function formatBlackboardCursor(watermark: BlackboardLiveWatermark): string {
  return `je1.${watermark.journalEpoch}.${watermark.headChangeSeq}.${watermark.visibilityGeneration}`;
}

function hasLiveRunningSessions(sessionsData: unknown): boolean {
  if (!sessionsData || typeof sessionsData !== "object") return false;
  const rows = (sessionsData as { sessions?: unknown }).sessions;
  if (!Array.isArray(rows)) return false;
  return rows.some(row => {
    const status = (row as { status?: unknown })?.status;
    return status === "running" || status === "starting";
  });
}

function hintMatchesTopic(hint: WorkChangeHint, topic: LiveTopicV2): boolean {
  switch (hint.kind) {
    case "sessions": return topic === "sessions";
    case "session": return topic === "sessions" || topic === `session/${hint.sessionId.toLowerCase()}`;
    case "teams": return topic === "teams";
    case "team":
      return topic === "teams"
        || (Boolean(hint.missionId) && topic === `mission/${hint.missionId!.toLowerCase()}/progress`);
    case "goals":
    case "goal": return topic === "goals";
    case "missions": return topic === "missions";
    case "mission":
      return topic === "missions" || topic === `mission/${hint.missionId.toLowerCase()}/progress`;
    case "blackboard":
      return topic === `blackboard/${hint.runId.toLowerCase()}`;
    case "authority": return true;
    case "decisions":
    case "signals": return false;
  }
}

function isSessionTopic(topic: LiveTopicV2): boolean {
  return topic === "sessions" || topic.startsWith("session/");
}

function isAuthoritativeNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; status?: unknown; statusCode?: unknown };
  if (
    record.code === "ENOENT"
    || record.code === "session-not-found"
    || record.code === "mission-not-found"
    || record.code === "team-not-found"
  ) {
    return true;
  }
  return record.status === 404 || record.statusCode === 404;
}

export class LiveFeed {
  private readonly source: LiveSource;
  private readonly intervalMs: number;
  private readonly changeBus?: WorkChangeBus;
  private readonly reconciliationIntervalMs: number;
  private readonly dirtyDebounceMs: number;
  private readonly listeners = new Set<Listener>();
  private readonly readingTopics = new Set<LiveTopicV2>();
  private timer?: ReturnType<typeof setInterval>;
  private dirtyTimer?: ReturnType<typeof setTimeout>;
  private unsubscribeBus?: () => void;
  private ticking = false;
  private pendingFollowUp = false;
  private initialTickScheduled = false;
  private eventReadOffset = 0;
  private nextSubscriptionGeneration = 0;
  private lastReconciledAt = 0;
  private lastSessionPollAt = 0;
  private activeSessionsPresent = true;

  constructor(source: LiveSource, intervalMs = 750, options: LiveFeedOptions = {}) {
    if (!Number.isFinite(intervalMs) || intervalMs < 100 || intervalMs > 5000) {
      throw new Error("Invalid live feed interval");
    }
    this.source = source;
    this.intervalMs = intervalMs;
    this.changeBus = options.changeBus;
    this.reconciliationIntervalMs = options.reconciliationIntervalMs ?? DEFAULT_RECONCILIATION_MS;
    this.dirtyDebounceMs = options.dirtyDebounceMs ?? DEFAULT_DIRTY_DEBOUNCE_MS;
  }

  subscribe(
    topics: LiveTopic[],
    after: number,
    emit: (update: LiveUpdate, json: string) => void,
    options?: LiveSubscribeOptions,
  ): () => void {
    const { onRevoked, ...rest } = options ?? {};
    return this.subscribeV2({
      version: 1,
      topics,
      after,
      ...rest,
      ...(onRevoked ? { onRevoked: (reason?: string) => onRevoked(reason ?? "authority-revoked") } : {}),
      emit: frame => {
        if (frame.kind === "update") {
          emit({ topic: frame.topic, data: frame.data }, frame.json);
        } else {
          const refetch = encodeRefetch(frame.topic);
          emit(refetch.update, refetch.json);
        }
      },
    });
  }

  subscribeV2(options: LiveSubscribeV2Options): () => void {
    if ((options.verify || options.effectGate || options.reconciler) && !options.stamp) {
      throw new Error("LiveFeed authority subscription requires a captured AuthorityStamp.");
    }
    this.ensureBusSubscribed();
    const canonicalTopics = options.topics.map(topic => canonicalLiveTopic(topic));
    const after = options.after ?? 0;
    const id = randomUUID();
    const listener: Listener = {
      id,
      version: options.version,
      subscriptionGeneration: ++this.nextSubscriptionGeneration,
      topics: new Set(canonicalTopics),
      sessionCursors: new Map(),
      missionCursors: new Map(),
      missionSeen: new Set(),
      blackboardState: new Map(),
      digests: new Map(),
      sentAt: new Map(),
      refetch: new Map(),
      dirtyTopics: new Set(canonicalTopics),
      dirtyDuringCut: new Set(),
      deletedNotified: new Set(),
      checkAuthority: options.checkAuthority,
      stamp: options.stamp,
      verify: options.verify,
      effectGate: options.effectGate,
      onRevoked: options.onRevoked,
      emit: options.emit,
      closed: false,
    };
    const remove = () => {
      if (listener.closed) return;
      listener.closed = true;
      listener.unregisterReconciler?.();
      listener.unregisterReconciler = undefined;
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
        if (this.dirtyTimer) { clearTimeout(this.dirtyTimer); this.dirtyTimer = undefined; }
      }
    };
    if (options.stamp && options.reconciler) {
      listener.unregisterReconciler = options.reconciler.registerHandle({
        id: `live-feed:${id}`,
        kind: "live-feed",
        stamp: options.stamp,
        allowHalted: options.allowHalted ?? true,
        ignoreHaltEpoch: options.ignoreHaltEpoch,
        close: reason => this.revokeListener(listener, reason),
      });
    }
    const suppliedCursors = options.cursors ?? {};
    for (const topic of canonicalTopics) {
      const supplied = suppliedCursors[topic];
      if (topic.startsWith("session/")) {
        listener.sessionCursors.set(topic, typeof supplied === "number" ? supplied : after);
      } else if (topic.startsWith("mission/")) {
        if (typeof supplied === "string") {
          listener.missionCursors.set(topic, supplied);
          listener.missionSeen.add(topic);
        } else {
          listener.missionCursors.set(topic, undefined);
        }
      } else if (topic.startsWith("blackboard/")) {
        if (supplied !== undefined) {
          listener.blackboardState.set(topic, parseBlackboardCursor(supplied));
        }
      }
    }
    this.listeners.add(listener);
    if (!this.timer) {
      this.timer = setInterval(() => { void this.tick(true); }, this.intervalMs);
      this.timer.unref();
    }
    if (this.ticking) {
      for (const topic of canonicalTopics) listener.dirtyDuringCut.add(topic);
      this.pendingFollowUp = true;
    } else if (!this.initialTickScheduled) {
      this.initialTickScheduled = true;
      queueMicrotask(() => {
        this.initialTickScheduled = false;
        if (!this.listeners.size) return;
        if (this.ticking) this.pendingFollowUp = true;
        else void this.tick(false);
      });
    }
    return remove;
  }

  notifyDirty(topics?: readonly LiveTopicV2[]): void {
    if (!this.listeners.size) return;
    for (const listener of this.listeners) {
      const targetTopics = topics ?? [...listener.topics];
      for (const topic of targetTopics) {
        if (!listener.topics.has(topic)) continue;
        listener.dirtyTopics.add(topic);
        if (this.ticking || this.readingTopics.has(topic)) {
          listener.dirtyDuringCut.add(topic);
        }
      }
    }
    this.scheduleDirtyFlush();
  }

  get subscriberCount(): number { return this.listeners.size; }
  get running(): boolean { return this.timer !== undefined; }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer);
    this.timer = undefined;
    this.dirtyTimer = undefined;
    this.unsubscribeBus?.();
    this.unsubscribeBus = undefined;
    for (const listener of [...this.listeners]) {
      listener.closed = true;
      listener.unregisterReconciler?.();
      listener.unregisterReconciler = undefined;
    }
    this.listeners.clear();
  }

  private revokeListener(listener: Listener, reason: string): void {
    if (listener.closed) return;
    listener.closed = true;
    listener.unregisterReconciler?.();
    listener.unregisterReconciler = undefined;
    this.listeners.delete(listener);
    if (!this.listeners.size) {
      if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
      if (this.dirtyTimer) { clearTimeout(this.dirtyTimer); this.dirtyTimer = undefined; }
    }
    if (listener.onRevoked) {
      try { listener.onRevoked(reason); } catch {}
    } else {
      const closeUpdate: LiveUpdate = { topic: "close", data: { reason } };
      try { listener.emit({ kind: "update", topic: "close", data: closeUpdate.data, json: JSON.stringify(closeUpdate) }); } catch {}
    }
  }

  private async emitChecked(listener: Listener, frame: LiveEmitFrame): Promise<boolean> {
    if (listener.closed) return false;
    if (listener.stamp && listener.verify) {
      if (listener.effectGate) {
        const acquired = await listener.effectGate.acquireEffect(
          listener.stamp,
          stamp => listener.verify!(stamp),
          { allowHalted: true },
        );
        if (!acquired.ok) {
          this.revokeListener(listener, "authority-revoked");
          return false;
        }
        try {
          if (listener.closed) return false;
          listener.emit(frame);
          return true;
        } catch {
          return true;
        } finally {
          acquired.permit.release();
        }
      }
      const verdict = listener.verify(listener.stamp);
      if (!verdict.ok) {
        this.revokeListener(listener, "authority-revoked");
        return false;
      }
    }
    try { listener.emit(frame); } catch {}
    return true;
  }

  private ensureBusSubscribed(): void {
    if (!this.changeBus || this.unsubscribeBus) return;
    this.unsubscribeBus = this.changeBus.subscribe(batch => this.onChangeBatch(batch));
  }

  private onChangeBatch(batch: WorkChangeBatch): void {
    if (!this.listeners.size) return;
    let marked = false;
    for (const listener of this.listeners) {
      for (const topic of listener.topics) {
        const hit = batch.overflowed || batch.changes.some(item => hintMatchesTopic(item.hint, topic));
        if (!hit) continue;
        listener.dirtyTopics.add(topic);
        if (this.ticking || this.readingTopics.has(topic)) {
          listener.dirtyDuringCut.add(topic);
        }
        marked = true;
      }
    }
    if (marked) this.scheduleDirtyFlush();
  }

  private scheduleDirtyFlush(): void {
    if (!this.listeners.size) return;
    if (this.ticking) {
      this.pendingFollowUp = true;
      return;
    }
    if (this.dirtyTimer) return;
    this.dirtyTimer = setTimeout(() => {
      this.dirtyTimer = undefined;
      void this.tick(false);
    }, this.dirtyDebounceMs);
    this.dirtyTimer.unref();
  }

  private topicsDueForTick(fromInterval: boolean, now: number): Set<LiveTopicV2> {
    const due = new Set<LiveTopicV2>();
    if (!this.changeBus) {
      for (const listener of this.listeners) for (const topic of listener.topics) due.add(topic);
      return due;
    }
    const reconcileDue = fromInterval && now - this.lastReconciledAt >= this.reconciliationIntervalMs;
    const cmux = this.source.cmuxEnabled?.() === true;
    const sessionInterval = this.activeSessionsPresent || cmux ? this.intervalMs : this.reconciliationIntervalMs;
    const sessionPollDue = fromInterval && now - this.lastSessionPollAt >= sessionInterval;

    for (const listener of this.listeners) {
      for (const topic of listener.topics) {
        if (listener.dirtyTopics.has(topic)) {
          due.add(topic);
        } else if (reconcileDue) {
          due.add(topic);
        } else if (sessionPollDue && isSessionTopic(topic)) {
          due.add(topic);
        } else if (topic === "sessions" && fromInterval && now - (listener.sentAt.get(topic) ?? 0) >= UNCHANGED_SESSIONS_RESEND_MS) {
          due.add(topic);
        } else if (listener.refetch.has(topic) && fromInterval && now - listener.refetch.get(topic)! >= OVERSIZED_RETRY_MS) {
          due.add(topic);
        }
      }
    }
    if (reconcileDue) this.lastReconciledAt = now;
    if (sessionPollDue) this.lastSessionPollAt = now;
    return due;
  }

  private async tick(fromInterval: boolean): Promise<void> {
    if (this.ticking || !this.listeners.size) return;
    const now = Date.now();
    const topics = this.topicsDueForTick(fromInterval, now);
    if (topics.size === 0) return;
    this.ticking = true;
    for (const topic of topics) this.readingTopics.add(topic);
    const readListeners = new Set(this.listeners);
    const readAuthorityGen = this.source.authorityGeneration?.();
    for (const listener of readListeners) {
      for (const topic of topics) listener.dirtyTopics.delete(topic);
    }

    try {
      const snapshots = new Map<LiveTopicV2, unknown>();
      const blackboardSnapshots = new Map<LiveTopicV2, BlackboardLiveWatermark>();
      const missionProgressPages = new Map<`mission/${string}/progress`, Map<string, MissionProgressPage>>();
      const deletedTopics = new Set<LiveTopicV2>();
      const jobs: Promise<void>[] = [];

      if (topics.has("sessions")) {
        jobs.push(this.source.sessions().then(data => {
          snapshots.set("sessions", data);
          this.activeSessionsPresent = hasLiveRunningSessions(data);
        }).catch(() => {}));
      }
      if (topics.has("teams")) {
        jobs.push(Promise.resolve(this.source.teams()).then(data => { snapshots.set("teams", data); }).catch(() => {}));
      }
      if (topics.has("goals") && this.source.goals) {
        jobs.push(Promise.resolve(this.source.goals()).then(data => { snapshots.set("goals", data); }).catch(() => {}));
      }
      if (topics.has("missions") && this.source.missions) {
        jobs.push(Promise.resolve(this.source.missions()).then(data => { snapshots.set("missions", data); }).catch(() => {}));
      }

      for (const topic of topics) {
        if (topic.startsWith("session/")) {
          const id = topic.slice("session/".length);
          jobs.push(this.source.session(id).then(data => { snapshots.set(topic, data); }).catch((error: unknown) => {
            if (isAuthoritativeNotFound(error)) deletedTopics.add(topic);
          }));
        } else if (topic.startsWith("blackboard/") && this.source.blackboard) {
          const runId = topic.slice("blackboard/".length);
          jobs.push(Promise.resolve(this.source.blackboard(runId)).then(wm => {
            blackboardSnapshots.set(topic, wm);
          }).catch(() => {}));
        } else if (topic.startsWith("mission/") && topic.endsWith("/progress") && this.source.missionProgress) {
          const progressTopic = topic as `mission/${string}/progress`;
          const missionId = topic.slice("mission/".length, -"/progress".length);
          const cursorKeys = new Set<string>();
          for (const listener of readListeners) {
            if (listener.topics.has(progressTopic)) {
              cursorKeys.add(listener.missionCursors.get(progressTopic) ?? "");
            }
          }
          for (const cursorKey of cursorKeys) {
            jobs.push(
              this.source.missionProgress(missionId, cursorKey || undefined)
                .then(page => {
                  let byCursor = missionProgressPages.get(progressTopic);
                  if (!byCursor) missionProgressPages.set(progressTopic, byCursor = new Map());
                  byCursor.set(cursorKey, page);
                })
                .catch((error: unknown) => {
                  if (isAuthoritativeNotFound(error)) deletedTopics.add(progressTopic);
                }),
            );
          }
        }
      }
      await Promise.all(jobs);

      const groups = new Map<`session/${string}`, Map<number, EventRead>>();
      for (const topic of topics) {
        if (!topic.startsWith("session/") || !snapshots.has(topic)) continue;
        const sessionTopic = topic as `session/${string}`;
        for (const listener of readListeners) {
          if (!this.listeners.has(listener) || !listener.topics.has(sessionTopic)) continue;
          const after = listener.sessionCursors.get(sessionTopic) ?? 0;
          let byCursor = groups.get(sessionTopic);
          if (!byCursor) groups.set(sessionTopic, byCursor = new Map());
          if (!byCursor.has(after)) {
            byCursor.set(after, { topic: sessionTopic, id: sessionTopic.slice("session/".length), after });
          }
        }
      }
      const eventPages = new Map<`session/${string}`, Map<number, EventPage>>();
      const reads = this.budgetEventReads([...groups.values()].flatMap(byCursor => [...byCursor.values()]));
      let nextRead = 0;
      await Promise.all(Array.from({ length: Math.min(MAX_EVENT_READ_CONCURRENCY, reads.length) }, async () => {
        while (nextRead < reads.length) {
          const read = reads[nextRead++]!;
          try {
            const page = await this.source.events(read.id, read.after);
            let byCursor = eventPages.get(read.topic);
            if (!byCursor) eventPages.set(read.topic, byCursor = new Map());
            byCursor.set(read.after, page);
          } catch (error) {
            if (isAuthoritativeNotFound(error)) deletedTopics.add(read.topic);
          }
        }
      }));

      const postReadAuthorityGen = this.source.authorityGeneration?.();
      if (readAuthorityGen !== undefined && postReadAuthorityGen !== undefined && postReadAuthorityGen !== readAuthorityGen) {
        for (const listener of this.listeners) {
          for (const topic of topics) {
            if (listener.topics.has(topic)) listener.dirtyDuringCut.add(topic);
          }
        }
        this.pendingFollowUp = true;
        return;
      }

      const encodedTopicsV1 = new Map<LiveTopicV2, EncodedUpdate>();
      const encodedTopicsV2 = new Map<LiveTopicV2, EncodedUpdate>();
      const encodedPagesV1 = new Map<string, EncodedUpdate>();
      const encodedPagesV2 = new Map<string, EncodedUpdate>();

      for (const listener of readListeners) {
        if (!this.listeners.has(listener) || listener.closed) continue;
        for (const topic of listener.topics) {
          if (!topics.has(topic)) continue;
          if (!this.listeners.has(listener) || listener.closed) break;

          const auth = listener.checkAuthority?.(topic);
          if (auth && !auth.ok) {
            listener.digests.delete(topic);
            if (auth.revoke) {
              this.revokeListener(listener, "auth-revoked");
              break;
            }
            if (auth.reason === "entity-deleted") {
              this.clearDeletedTopic(listener, topic);
              if (!listener.deletedNotified.has(topic)) {
                listener.deletedNotified.add(topic);
                if (!await this.emitInvalidation(listener, topic, auth.reason)) break;
              }
              continue;
            } else if (topic.startsWith("blackboard/")) {
              listener.blackboardState.delete(topic);
            }
            if (!await this.emitInvalidation(listener, topic, auth.reason)) break;
            continue;
          }

          if (deletedTopics.has(topic)) {
            this.clearDeletedTopic(listener, topic);
            if (!listener.deletedNotified.has(topic)) {
              listener.deletedNotified.add(topic);
              if (!await this.emitInvalidation(listener, topic, "entity-deleted")) break;
            }
            continue;
          }

          if (topic.startsWith("blackboard/")) {
            const watermark = blackboardSnapshots.get(topic);
            if (!watermark) continue;
            if (!await this.deliverBlackboard(listener, topic, watermark, auth?.visibilityGeneration)) break;
            continue;
          }

          if (topic.startsWith("mission/") && topic.endsWith("/progress")) {
            const progressTopic = topic as `mission/${string}/progress`;
            const cursorKey = listener.missionCursors.get(progressTopic) ?? "";
            const page = missionProgressPages.get(progressTopic)?.get(cursorKey);
            if (!page) continue;
            listener.deletedNotified.delete(progressTopic);
            if (!await this.deliverMissionProgress(listener, progressTopic, page)) break;
            continue;
          }

          if (!snapshots.has(topic)) continue;
          listener.deletedNotified.delete(topic);
          let encoded: EncodedUpdate | undefined;
          let nextCursor: LiveTopicCursor | undefined;
          if (topic.startsWith("session/")) {
            const sessionTopic = topic as `session/${string}`;
            const after = listener.sessionCursors.get(sessionTopic) ?? 0;
            const page = eventPages.get(sessionTopic)?.get(after);
            if (!page) continue;
            const cursor = Math.max(after, page.cursor);
            nextCursor = cursor;
            const key = `${sessionTopic}:${after}`;
            const cache = listener.version === 2 ? encodedPagesV2 : encodedPagesV1;
            encoded = cache.get(key) ?? encodeUpdate(
              sessionTopic,
              { state: snapshots.get(sessionTopic), events: { ...page, events: page.events.filter(event => Number((event as { seq?: unknown }).seq) > after) } },
              cursor,
              listener.version === 2,
            );
            if (encoded && !cache.has(key)) cache.set(key, encoded);
            listener.sessionCursors.set(topic, cursor);
          } else {
            const cache = listener.version === 2 ? encodedTopicsV2 : encodedTopicsV1;
            encoded = cache.get(topic) ?? encodeUpdate(topic, snapshots.get(topic), undefined, listener.version === 2);
            if (encoded && !cache.has(topic)) cache.set(topic, encoded);
          }
          if (!encoded) continue;
          if (!await this.deliverEncoded(listener, topic, encoded, nextCursor)) break;
        }
      }
    } finally {
      this.readingTopics.clear();
      this.ticking = false;
      let hasFollowUp = this.pendingFollowUp;
      this.pendingFollowUp = false;
      for (const listener of this.listeners) {
        if (listener.dirtyDuringCut.size > 0) {
          for (const topic of listener.dirtyDuringCut) listener.dirtyTopics.add(topic);
          listener.dirtyDuringCut.clear();
          hasFollowUp = true;
        }
      }
      if (hasFollowUp && this.listeners.size > 0) {
        this.scheduleDirtyFlush();
      }
    }
  }

  private clearDeletedTopic(listener: Listener, topic: LiveTopicV2): void {
    listener.digests.delete(topic);
    listener.refetch.delete(topic);
    listener.sessionCursors.delete(topic);
    listener.missionCursors.delete(topic);
    listener.missionSeen.delete(topic);
    listener.blackboardState.delete(topic);
  }

  private emitInvalidation(
    listener: Listener,
    topic: LiveTopicV2,
    reason: LiveResyncReason,
    cursor?: LiveTopicCursor,
  ): Promise<boolean> {
    if (listener.version === 1) {
      const refetch = encodeRefetch(topic);
      return this.emitChecked(listener, { kind: "update", topic: "refetch", data: refetch.update.data, json: refetch.json });
    }
    return this.emitChecked(listener, encodeResync(topic, reason, cursor));
  }

  private deliverBlackboard(
    listener: Listener,
    topic: LiveTopicV2,
    watermark: BlackboardLiveWatermark,
    authorityVisibilityGen?: number,
  ): Promise<boolean> {
    const effectiveVisibility = watermark.visibilityGeneration + (authorityVisibilityGen ?? 0);
    const effectiveWatermark: BlackboardLiveWatermark = effectiveVisibility === watermark.visibilityGeneration
      ? watermark
      : { ...watermark, visibilityGeneration: effectiveVisibility };
    const cursor = formatBlackboardCursor(effectiveWatermark);
    if (effectiveWatermark.deleted) {
      this.clearDeletedTopic(listener, topic);
      if (!listener.deletedNotified.has(topic)) {
        listener.deletedNotified.add(topic);
        return this.emitInvalidation(listener, topic, "entity-deleted");
      }
      return Promise.resolve(true);
    }
    listener.deletedNotified.delete(topic);
    const prior = listener.blackboardState.get(topic);
    if (prior) {
      if (prior.visibilityGeneration !== undefined && prior.visibilityGeneration !== effectiveVisibility) {
        listener.digests.delete(topic);
        listener.blackboardState.set(topic, { epoch: effectiveWatermark.journalEpoch, seq: effectiveWatermark.headChangeSeq, visibilityGeneration: effectiveVisibility });
        return this.emitInvalidation(listener, topic, "visibility-changed", cursor);
      }
      if (prior.epoch !== undefined && prior.epoch !== effectiveWatermark.journalEpoch) {
        listener.digests.delete(topic);
        listener.blackboardState.set(topic, { epoch: effectiveWatermark.journalEpoch, seq: effectiveWatermark.headChangeSeq, visibilityGeneration: effectiveVisibility });
        return this.emitInvalidation(listener, topic, "host-restarted", cursor);
      }
      if (prior.epoch === undefined && prior.seq > effectiveWatermark.headChangeSeq) {
        listener.digests.delete(topic);
        listener.blackboardState.set(topic, { epoch: effectiveWatermark.journalEpoch, seq: effectiveWatermark.headChangeSeq, visibilityGeneration: effectiveVisibility });
        return this.emitInvalidation(listener, topic, "retention-gap", cursor);
      }
    }
    listener.blackboardState.set(topic, {
      epoch: effectiveWatermark.journalEpoch,
      seq: effectiveWatermark.headChangeSeq,
      visibilityGeneration: effectiveVisibility,
    });
    const encoded = encodeUpdate(topic, effectiveWatermark, cursor, listener.version === 2);
    return encoded ? this.deliverEncoded(listener, topic, encoded, cursor) : Promise.resolve(true);
  }

  private deliverMissionProgress(
    listener: Listener,
    topic: `mission/${string}/progress`,
    page: MissionProgressPage,
  ): Promise<boolean> {
    const hadPrior = listener.missionSeen.has(topic);
    listener.missionCursors.set(topic, page.cursor);
    listener.missionSeen.add(topic);
    if (page.resync.required && hadPrior) {
      const reason = mapMissionResyncReason(page.resync.reason);
      listener.digests.delete(topic);
      return this.emitInvalidation(listener, topic, reason, page.cursor);
    }
    const encoded = encodeUpdate(topic, page, page.cursor, listener.version === 2);
    return encoded ? this.deliverEncoded(listener, topic, encoded, page.cursor) : Promise.resolve(true);
  }

  private deliverEncoded(
    listener: Listener,
    topic: LiveTopicV2,
    encoded: EncodedUpdate,
    cursor?: LiveTopicCursor,
  ): Promise<boolean> {
    const now = Date.now();
    const lastRefetch = listener.refetch.get(topic);
    const sameDigest = listener.digests.get(topic) === encoded.digest;
    const held = lastRefetch === undefined
      ? topic !== "sessions" || now - (listener.sentAt.get(topic) ?? 0) < UNCHANGED_SESSIONS_RESEND_MS
      : now - lastRefetch < OVERSIZED_RETRY_MS;
    if (sameDigest && held) return Promise.resolve(true);
    listener.digests.set(topic, encoded.digest);
    listener.sentAt.set(topic, now);

    if (listener.version === 1) {
      if (encoded.bytes > MAX_EVENTS_EVENT_BYTES || lastRefetch !== undefined) {
        listener.refetch.set(topic, now);
      }
      if (listener.refetch.has(topic)) {
        const refetch = encodeRefetch(topic);
        return this.emitChecked(listener, { kind: "update", topic: "refetch", data: refetch.update.data, json: refetch.json });
      }
      return this.emitChecked(listener, { kind: "update", topic, data: encoded.update.data, json: encoded.json });
    }

    if (encoded.bytes > MAX_EVENTS_EVENT_BYTES) {
      listener.refetch.set(topic, now);
      return this.emitChecked(listener, encodeResync(topic, "payload-too-large", cursor));
    }
    listener.refetch.delete(topic);
    return this.emitChecked(listener, {
      kind: "update",
      topic,
      data: encoded.update.data,
      ...(cursor === undefined ? {} : { cursor }),
      json: encoded.json,
    });
  }

  private budgetEventReads(reads: EventRead[]) {
    if (reads.length <= MAX_EVENT_READS_PER_TICK) return reads;
    const byTopic = new Map<`session/${string}`, EventRead[]>();
    for (const read of reads) {
      let groups = byTopic.get(read.topic);
      if (!groups) byTopic.set(read.topic, groups = []);
      groups.push(read);
    }
    const newest = new Set<EventRead>();
    for (const groups of byTopic.values()) {
      newest.add(groups.reduce((latest, read) => (read.after > latest.after ? read : latest)));
    }
    const ordered = [...reads.filter(read => newest.has(read)), ...reads.filter(read => !newest.has(read))];
    const offset = this.eventReadOffset % ordered.length;
    const selected = [...ordered.slice(offset), ...ordered.slice(0, offset)].slice(0, MAX_EVENT_READS_PER_TICK);
    this.eventReadOffset = (offset + selected.length) % ordered.length;
    return selected;
  }
}
