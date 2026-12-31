import {
  canonicalLiveTopic,
  isLiveTopicV1,
  isLiveTopicV2,
  isValidLiveCursor,
  MAX_EVENTS_STREAMS,
  type LiveCursorMap,
  type LiveResyncReason,
  type LiveTopicCursor,
  type LiveTopicV1,
  type LiveTopicV2,
} from "@infinite/remote/protocol";

export const MAX_MULTIPLEXED_STREAMS = 2;
export const MAX_TOPICS_PER_STREAM = 16;
export const DEFAULT_MULTIPLEXER_COALESCE_MS = 40;

export interface MultiplexerConsumer {
  readonly id: string;
  readonly topics: readonly LiveTopicV2[];
  cursors(): LiveCursorMap;
  readonly after?: () => number;
  onEvent(event: { topic: string; data: unknown; cursor?: LiveTopicCursor }): void;
  onResync?(event: { topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }): void;
  onHeartbeat?(): void;
  onClose(event: { code: number; reason?: string; error?: unknown }): void;
  onOpen(): void;
  onRestart(): void;
  onFallbackOnly?(topics: readonly LiveTopicV2[]): void;
}

export interface MultiplexerOpenOptions {
  readonly version: 1 | 2;
  readonly topics: LiveTopicV2[];
  readonly after?: number;
  readonly cursors?: LiveCursorMap;
  onEvent(event: { topic: string; data: unknown; cursor?: LiveTopicCursor }): void;
  onResync?(event: { topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }): void;
  onHeartbeat?(): void;
  onClose(event: { code: number; reason?: string; error?: unknown }): void;
}

export type MultiplexerOpenEvents = (options: MultiplexerOpenOptions) => Promise<{ close(): void }>;

export interface ConnectionLiveMultiplexerOptions {
  readonly getVersion?: () => 1 | 2;
  readonly coalesceMs?: number;
  readonly maxStreams?: number;
  readonly maxTopicsPerStream?: number;
}

export function aggregateTopicCursors(
  topics: readonly LiveTopicV2[],
  consumers: readonly Pick<MultiplexerConsumer, "topics" | "cursors">[],
): LiveCursorMap {
  const result: Record<string, LiveTopicCursor> = {};
  for (const rawTopic of topics) {
    if (!isLiveTopicV2(rawTopic)) continue;
    const topic = canonicalLiveTopic(rawTopic);
    const matching: Pick<MultiplexerConsumer, "topics" | "cursors">[] = [];
    for (const consumer of consumers) {
      if (consumer.topics.some(item => isLiveTopicV2(item) && canonicalLiveTopic(item) === topic)) {
        matching.push(consumer);
      }
    }
    if (matching.length === 0) continue;

    if (topic.startsWith("session/")) {
      let minCursor = Number.POSITIVE_INFINITY;
      let missingOrZero = false;
      for (const consumer of matching) {
        const value = consumer.cursors()[topic];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
          missingOrZero = true;
          break;
        }
        if (value < minCursor) minCursor = value;
      }
      result[topic] = missingOrZero || !Number.isFinite(minCursor) ? 0 : minCursor;
      continue;
    }

    if (topic.startsWith("blackboard/")) {
      const values = matching.map(consumer => consumer.cursors()[topic]);
      if (values.every(value => typeof value === "number" && Number.isSafeInteger(value) && value > 0)) {
        result[topic] = Math.min(...(values as number[]));
      } else if (
        values.length > 0
        && typeof values[0] === "string"
        && values[0].length > 0
        && isValidLiveCursor(topic, values[0])
        && values.every(value => value === values[0])
      ) {
        result[topic] = values[0];
      }
      continue;
    }

    if (topic.startsWith("mission/") || topic === "sessions") {
      const values = matching.map(consumer => consumer.cursors()[topic]);
      if (
        values.length > 0
        && typeof values[0] === "string"
        && values[0].length > 0
        && isValidLiveCursor(topic, values[0])
        && values.every(value => value === values[0])
      ) {
        result[topic] = values[0];
      }
    }
  }
  return result;
}

export function aggregateV1After(
  topics: readonly LiveTopicV1[],
  consumers: readonly Pick<MultiplexerConsumer, "topics" | "cursors" | "after">[],
): number {
  const sessionTopics = topics.filter(topic => topic.startsWith("session/"));
  if (sessionTopics.length > 0) {
    const cursors = aggregateTopicCursors(sessionTopics, consumers);
    let minAfter = Number.POSITIVE_INFINITY;
    for (const topic of sessionTopics) {
      const value = cursors[topic];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return 0;
      if (value < minAfter) minAfter = value;
    }
    return Number.isFinite(minAfter) ? minAfter : 0;
  }
  const afterValues = consumers
    .filter(consumer => typeof consumer.after === "function")
    .map(consumer => consumer.after!());
  if (afterValues.length === 0) return 0;
  let minAfter = Number.POSITIVE_INFINITY;
  for (const value of afterValues) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return 0;
    if (value < minAfter) minAfter = value;
  }
  return Number.isFinite(minAfter) ? minAfter : 0;
}

interface ActiveSlot {
  readonly id: number;
  readonly generation: number;
  readonly version: 1 | 2;
  readonly topics: LiveTopicV2[];
  readonly topicSet: ReadonlySet<string>;
  readonly openedCursors: LiveCursorMap;
  readonly openedAfter?: number;
  readonly latestCursors: Map<string, LiveTopicCursor>;
  phase: "opening" | "live";
  handle?: { close(): void };
}

export class ConnectionLiveMultiplexer {
  private readonly openEvents: MultiplexerOpenEvents;
  private readonly getVersion: () => 1 | 2;
  private readonly coalesceMs: number;
  private readonly maxStreams: number;
  private readonly maxTopicsPerStream: number;
  private readonly consumers = new Map<string, MultiplexerConsumer>();
  private readonly openedConsumers = new Set<string>();
  private readonly slots = new Map<number, ActiveSlot>();
  private generation = 0;
  private nextSlotId = 1;
  private reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  private reconcileQueued = false;
  private pendingReconcileResolvers: (() => void)[] = [];
  private inFlightRestart: Promise<void> | undefined;
  private activeVersion: 1 | 2 = 1;
  private activeTopicSignature = "";

  constructor(openEvents: MultiplexerOpenEvents, options: ConnectionLiveMultiplexerOptions = {}) {
    this.openEvents = openEvents;
    this.getVersion = options.getVersion ?? (() => 2);
    this.coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_MULTIPLEXER_COALESCE_MS);
    this.maxStreams = Math.max(1, Math.min(options.maxStreams ?? MAX_MULTIPLEXED_STREAMS, MAX_EVENTS_STREAMS));
    this.maxTopicsPerStream = Math.max(1, Math.min(options.maxTopicsPerStream ?? MAX_TOPICS_PER_STREAM, MAX_TOPICS_PER_STREAM));
  }

  get openStreamCount(): number {
    return this.slots.size;
  }

  get consumerCount(): number {
    return this.consumers.size;
  }

  subscribe(consumer: MultiplexerConsumer): {
    ready: Promise<void>;
    close(): void;
    restart(): Promise<void>;
  } {
    const normalized: MultiplexerConsumer = {
      ...consumer,
      topics: [...new Set(consumer.topics.filter(isLiveTopicV2).map(topic => canonicalLiveTopic(topic)))],
    };
    this.consumers.set(normalized.id, normalized);
    const ready = this.scheduleReconcile();
    let closed = false;
    return {
      ready,
      close: () => {
        if (closed) return;
        closed = true;
        if (!this.consumers.delete(normalized.id)) return;
        this.openedConsumers.delete(normalized.id);
        if (this.consumers.size === 0) {
          this.closeStreams();
          this.activeTopicSignature = "";
        } else {
          void this.scheduleReconcile();
        }
      },
      restart: () => this.restart(),
    };
  }

  restart(): Promise<void> {
    if (this.inFlightRestart) return this.inFlightRestart;
    this.cancelTimer();
    this.generation += 1;
    this.closeStreams();
    this.activeTopicSignature = "";
    for (const consumer of [...this.consumers.values()]) {
      consumer.onRestart();
    }
    const run = this.reconcileNow().finally(() => {
      if (this.inFlightRestart === run) this.inFlightRestart = undefined;
    });
    this.inFlightRestart = run;
    return run;
  }

  flushNow(): Promise<void> {
    this.cancelTimer();
    return this.reconcileNow();
  }

  notifyCapabilitiesChanged(): Promise<void> {
    if (this.consumers.size === 0) return Promise.resolve();
    return this.scheduleReconcile();
  }

  closeAll(): void {
    this.cancelTimer();
    this.inFlightRestart = undefined;
    this.generation += 1;
    this.closeStreams();
    this.consumers.clear();
    this.openedConsumers.clear();
    this.activeTopicSignature = "";
    this.resolvePendingReconciles();
  }

  private scheduleReconcile(): Promise<void> {
    return new Promise<void>(resolve => {
      this.pendingReconcileResolvers.push(resolve);
      if (this.reconcileTimer !== undefined || this.reconcileQueued) return;
      if (this.coalesceMs === 0 || this.getVersion() === 1) {
        this.reconcileQueued = true;
        queueMicrotask(() => {
          this.reconcileQueued = false;
          void this.reconcileNow();
        });
        return;
      }
      this.reconcileTimer = setTimeout(() => {
        this.reconcileTimer = undefined;
        void this.reconcileNow();
      }, this.coalesceMs);
    });
  }

  private cancelTimer(): void {
    if (this.reconcileTimer !== undefined) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.reconcileQueued = false;
  }

  private resolvePendingReconciles(): void {
    if (this.pendingReconcileResolvers.length === 0) return;
    const resolvers = this.pendingReconcileResolvers;
    this.pendingReconcileResolvers = [];
    for (const resolve of resolvers) resolve();
  }

  private closeStreams(): void {
    for (const slot of this.slots.values()) {
      try { slot.handle?.close(); } catch {}
    }
    this.slots.clear();
    this.openedConsumers.clear();
  }

  private requiresCursorReopen(
    version: 1 | 2,
    liveTopics: readonly LiveTopicV2[],
    consumerList: readonly MultiplexerConsumer[],
  ): boolean {
    const newConsumers = consumerList.filter(consumer => !this.openedConsumers.has(consumer.id));
    if (newConsumers.length === 0) return false;
    if (version === 1) {
      const nextAfter = aggregateV1After(liveTopics as LiveTopicV1[], consumerList);
      for (const slot of this.slots.values()) {
        if (slot.openedAfter !== undefined && nextAfter < slot.openedAfter) return true;
        for (const topic of slot.topics) {
          if (!topic.startsWith("session/")) continue;
          const latest = slot.latestCursors.get(topic);
          if (typeof latest === "number" && nextAfter < latest) return true;
        }
      }
      return false;
    }
    const desired = aggregateTopicCursors(liveTopics, consumerList);
    for (const slot of this.slots.values()) {
      for (const topic of slot.topics) {
        if (!newConsumers.some(consumer => consumer.topics.includes(topic))) continue;
        const wanted = desired[topic];
        const opened = slot.openedCursors[topic];
        const latest = slot.latestCursors.get(topic);
        if (topic.startsWith("session/")) {
          const wantedNum = typeof wanted === "number" ? wanted : 0;
          const openedNum = typeof opened === "number" ? opened : 0;
          const latestNum = typeof latest === "number" ? latest : openedNum;
          if (wantedNum < latestNum || wantedNum < openedNum) return true;
        } else if (topic.startsWith("mission/") || topic.startsWith("blackboard/")) {
          if (wanted === undefined) {
            if (opened !== undefined || latest !== undefined) return true;
          } else if (wanted !== opened && wanted !== latest) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private async reconcileNow(): Promise<void> {
    if (this.consumers.size === 0) {
      this.closeStreams();
      this.activeTopicSignature = "";
      this.resolvePendingReconciles();
      return;
    }

    const version = this.getVersion();
    const consumerList = [...this.consumers.values()];
    const allTopics: LiveTopicV2[] = [];
    const seen = new Set<string>();
    for (const consumer of consumerList) {
      for (const topic of consumer.topics) {
        if (!seen.has(topic)) {
          seen.add(topic);
          allTopics.push(topic);
        }
      }
    }
    allTopics.sort();

    const supportedTopics = version === 1 ? allTopics.filter(isLiveTopicV1) : allTopics;
    const capacity = this.maxStreams * this.maxTopicsPerStream;
    const liveTopics = supportedTopics.slice(0, capacity);
    const liveTopicSet = new Set<string>(liveTopics);

    for (const consumer of consumerList) {
      const uncovered = consumer.topics.filter(topic => !liveTopicSet.has(topic));
      consumer.onFallbackOnly?.(uncovered);
    }

    const signature = `${version}:${liveTopics.join(",")}`;
    const cursorReopen = this.requiresCursorReopen(version, liveTopics, consumerList);
    if (
      !cursorReopen
      && signature === this.activeTopicSignature
      && this.activeVersion === version
      && (liveTopics.length === 0 || this.slots.size > 0)
    ) {
      const allLive = [...this.slots.values()].every(slot => slot.phase === "live");
      for (const consumer of consumerList) {
        const coveredTopics = consumer.topics.filter(topic => liveTopicSet.has(topic));
        if (coveredTopics.length > 0 && allLive && !this.openedConsumers.has(consumer.id)) {
          this.openedConsumers.add(consumer.id);
          consumer.onOpen();
          for (const topic of coveredTopics) {
            consumer.onResync?.({ topic, reason: "initial" });
          }
        }
      }
      this.resolvePendingReconciles();
      return;
    }

    this.generation += 1;
    const generation = this.generation;
    this.closeStreams();
    this.activeVersion = version;
    this.activeTopicSignature = signature;

    if (liveTopics.length === 0) {
      this.resolvePendingReconciles();
      return;
    }

    const chunks: LiveTopicV2[][] = [];
    for (let index = 0; index < liveTopics.length; index += this.maxTopicsPerStream) {
      chunks.push(liveTopics.slice(index, index + this.maxTopicsPerStream));
    }

    const openJobs: Promise<void>[] = [];
    for (const chunk of chunks) {
      const slotId = this.nextSlotId++;
      const topicSet = new Set<string>(chunk);
      const chunkConsumers = consumerList.filter(consumer => consumer.topics.some(topic => topicSet.has(topic)));
      const cursors = version === 2 ? aggregateTopicCursors(chunk, chunkConsumers) : undefined;
      const after = version === 1 ? aggregateV1After(chunk as LiveTopicV1[], chunkConsumers) : undefined;
      const slot: ActiveSlot = {
        id: slotId,
        generation,
        version,
        topics: chunk,
        topicSet,
        openedCursors: cursors ?? {},
        openedAfter: after,
        latestCursors: new Map(),
        phase: "opening",
      };
      this.slots.set(slotId, slot);

      const job = this.openEvents({
        version,
        topics: chunk,
        ...(version === 1 ? { after } : {}),
        ...(version === 2 && cursors && Object.keys(cursors).length > 0 ? { cursors } : {}),
        onEvent: event => {
          if (this.generation !== generation || !this.slots.has(slotId)) return;
          this.routeEvent(slot, event);
        },
        onResync: event => {
          if (this.generation !== generation || !this.slots.has(slotId)) return;
          this.routeResync(slot, event);
        },
        onHeartbeat: () => {
          if (this.generation !== generation || !this.slots.has(slotId)) return;
          for (const consumer of [...this.consumers.values()]) {
            if (consumer.topics.some(topic => slot.topicSet.has(topic))) {
              consumer.onHeartbeat?.();
            }
          }
        },
        onClose: event => {
          if (this.generation !== generation || !this.slots.has(slotId)) return;
          this.slots.delete(slotId);
          this.activeTopicSignature = "";
          for (const consumer of [...this.consumers.values()]) {
            if (consumer.topics.some(topic => slot.topicSet.has(topic))) {
              this.openedConsumers.delete(consumer.id);
              consumer.onClose(event);
            }
          }
        },
      }).then(
        handle => {
          if (this.generation !== generation || !this.slots.has(slotId)) {
            try { handle.close(); } catch {}
            return;
          }
          slot.handle = handle;
          slot.phase = "live";
          for (const consumer of [...this.consumers.values()]) {
            if (consumer.topics.some(topic => slot.topicSet.has(topic))) {
              this.openedConsumers.add(consumer.id);
              consumer.onOpen();
            }
          }
        },
        error => {
          if (this.generation !== generation || !this.slots.has(slotId)) return;
          this.slots.delete(slotId);
          this.activeTopicSignature = "";
          for (const consumer of [...this.consumers.values()]) {
            if (consumer.topics.some(topic => slot.topicSet.has(topic))) {
              this.openedConsumers.delete(consumer.id);
              consumer.onClose({ code: 1006, error });
            }
          }
        },
      );
      openJobs.push(job);
    }

    await Promise.all(openJobs);
    this.resolvePendingReconciles();
  }

  private routeEvent(slot: ActiveSlot, event: { topic: string; data: unknown; cursor?: LiveTopicCursor }): void {
    const targetTopic = event.topic === "refetch"
      && event.data
      && typeof event.data === "object"
      && typeof (event.data as { topic?: unknown }).topic === "string"
      ? canonicalLiveTopic((event.data as { topic: string }).topic as LiveTopicV2)
      : isLiveTopicV2(event.topic)
        ? canonicalLiveTopic(event.topic)
        : event.topic;

    if (event.cursor !== undefined && isLiveTopicV2(targetTopic)) {
      slot.latestCursors.set(targetTopic, event.cursor);
    }

    for (const consumer of [...this.consumers.values()]) {
      if (event.topic === "refetch" && !slot.topicSet.has(targetTopic)) {
        if (consumer.topics.some(topic => slot.topicSet.has(topic))) {
          consumer.onEvent(event);
        }
        continue;
      }
      if (consumer.topics.includes(targetTopic as LiveTopicV2)) {
        consumer.onEvent(event);
      }
    }
  }

  private routeResync(slot: ActiveSlot, event: { topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }): void {
    const targetTopic = isLiveTopicV2(event.topic) ? canonicalLiveTopic(event.topic) : event.topic;
    for (const consumer of [...this.consumers.values()]) {
      if (consumer.topics.includes(targetTopic as LiveTopicV2) || (slot.topicSet.has(targetTopic) && consumer.topics.some(t => t === targetTopic))) {
        consumer.onResync?.(event);
      }
    }
  }
}
