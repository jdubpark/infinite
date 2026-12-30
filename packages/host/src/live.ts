import { createHash, randomUUID } from "node:crypto";
import { MAX_EVENTS_EVENT_BYTES } from "@infinite/remote/protocol";
import type { EffectGate } from "./authority/effect-gate.js";
import type { AuthorityReconciler } from "./authority/reconciler.js";
import type { AuthorityStamp, StampCheckResult } from "./authority/types.js";

export type LiveTopic = "sessions" | "teams" | `session/${string}`;
export type LiveUpdate = { topic: LiveTopic | "refetch" | "close"; data: unknown };
export interface LiveSubscribeOptions {
  stamp?: AuthorityStamp;
  verify?: (stamp: AuthorityStamp) => StampCheckResult;
  effectGate?: EffectGate;
  reconciler?: AuthorityReconciler;
  allowHalted?: boolean;
  onRevoked?: (reason: string) => void;
}
export interface LiveSource {
  sessions(): Promise<unknown>;
  teams(): unknown;
  version?(topic: "sessions" | "teams", data: unknown): string | number | undefined;
  session(id: string): Promise<unknown>;
  events(id: string, after: number): Promise<{ events: unknown[]; cursor: number; more: boolean }>;
}
type EncodedUpdate = { update: LiveUpdate; json: string; bytes: number; digest: string };
type Encoding = Omit<EncodedUpdate, "update"> & { version?: string | number };
type RefetchUpdate = { update: LiveUpdate; json: string };
type Listener = {
  id: string;
  topics: Set<LiveTopic>;
  cursors: Map<string, number>;
  digests: Map<LiveTopic, string>;
  sentAt: Map<LiveTopic, number>;
  refetch: Map<LiveTopic, number>;
  emit(update: LiveUpdate, json: string): void;
  stamp?: AuthorityStamp;
  verify?: (stamp: AuthorityStamp) => StampCheckResult;
  effectGate?: EffectGate;
  onRevoked?: (reason: string) => void;
  unregisterReconciler?: () => void;
  closed: boolean;
};
type EventPage = { events: unknown[]; cursor: number; more: boolean };
type EventRead = { topic: `session/${string}`; id: string; after: number };

const MAX_EVENT_READS_PER_TICK = 32;
const MAX_EVENT_READ_CONCURRENCY = 4;
const UNCHANGED_SESSIONS_RESEND_MS = 60_000;
const refetchCache = new Map<LiveTopic, RefetchUpdate>();

function encodeUpdate(topic: LiveTopic, data: unknown, previous?: Encoding): EncodedUpdate | undefined {
  if (data === undefined) return undefined;
  const update: LiveUpdate = { topic, data }, json = JSON.stringify(update), bytes = Buffer.byteLength(json);
  const digest = previous?.json === json ? previous.digest : createHash("sha256").update(json).digest("base64");
  return { update, json, bytes, digest };
}

function encodeRefetch(topic: LiveTopic): RefetchUpdate {
  let cached = refetchCache.get(topic);
  if (!cached) {
    const update: LiveUpdate = { topic: "refetch", data: { topic } };
    cached = { update, json: JSON.stringify(update) };
    if (refetchCache.size >= 1024) refetchCache.clear();
    refetchCache.set(topic, cached);
  }
  return cached;
}

export class LiveFeed {
  private listeners = new Set<Listener>();
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private eventReadOffset = 0;
  private readonly encodings = new Map<LiveTopic, Encoding>();

  constructor(private readonly source: LiveSource, private readonly intervalMs = 750) {
    if (!Number.isFinite(intervalMs) || intervalMs < 100 || intervalMs > 5000) throw new Error("Invalid live feed interval");
  }

  subscribe(
    topics: LiveTopic[],
    after: number,
    emit: (update: LiveUpdate, json: string) => void,
    options?: LiveSubscribeOptions,
  ): () => void {
    if (options && (options.verify || options.effectGate || options.reconciler) && !options.stamp) {
      throw new Error("LiveFeed authority subscription requires a captured AuthorityStamp.");
    }
    const id = randomUUID();
    const listener: Listener = {
      id,
      topics: new Set(topics),
      cursors: new Map(),
      digests: new Map(),
      sentAt: new Map(),
      refetch: new Map(),
      emit,
      stamp: options?.stamp,
      verify: options?.verify,
      effectGate: options?.effectGate,
      onRevoked: options?.onRevoked,
      closed: false,
    };
    const remove = () => {
      if (listener.closed) return;
      listener.closed = true;
      listener.unregisterReconciler?.();
      listener.unregisterReconciler = undefined;
      this.listeners.delete(listener);
      if (!this.listeners.size && this.timer) { clearInterval(this.timer); this.timer = undefined; this.encodings.clear(); }
    };
    const revoke = (reason: string) => {
      if (listener.closed) return;
      remove();
      if (listener.onRevoked) {
        try { listener.onRevoked(reason); } catch {}
      } else {
        const closeUpdate: LiveUpdate = { topic: "close", data: { reason } };
        try { listener.emit(closeUpdate, JSON.stringify(closeUpdate)); } catch {}
      }
    };
    if (options?.stamp && options.reconciler) {
      listener.unregisterReconciler = options.reconciler.registerHandle({
        id: `live-feed:${id}`,
        kind: "live-feed",
        stamp: options.stamp,
        allowHalted: options.allowHalted ?? true,
        close: reason => revoke(reason),
      });
    }
    for (const topic of topics) if (topic.startsWith("session/")) listener.cursors.set(topic, after);
    this.listeners.add(listener);
    if (!this.timer) this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    void this.tick();
    return remove;
  }

  get subscriberCount() { return this.listeners.size; }
  get running() { return this.timer !== undefined; }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const listener of [...this.listeners]) {
      listener.closed = true;
      listener.unregisterReconciler?.();
      listener.unregisterReconciler = undefined;
    }
    this.listeners.clear();
    this.encodings.clear();
  }

  private encodeSnapshot(topic: LiveTopic, data: unknown): EncodedUpdate | undefined {
    if (data === undefined || topic !== "sessions" && topic !== "teams") return undefined;
    const previous = this.encodings.get(topic);
    const version = this.source.version?.(topic, data);
    if (version !== undefined && previous?.version === version) {
      return { ...previous, update: { topic, data } };
    }
    const encoded = encodeUpdate(topic, data, previous);
    if (encoded) {
      const { bytes, digest, json } = encoded;
      this.encodings.set(topic, { version, bytes, digest, json: bytes > MAX_EVENTS_EVENT_BYTES ? "" : json });
    }
    return encoded;
  }

  private async emitChecked(listener: Listener, update: LiveUpdate, json: string): Promise<boolean> {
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
          listener.emit(update, json);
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
    try { listener.emit(update, json); } catch {}
    return true;
  }

  private revokeListener(listener: Listener, reason: string): void {
    if (listener.closed) return;
    listener.closed = true;
    listener.unregisterReconciler?.();
    listener.unregisterReconciler = undefined;
    this.listeners.delete(listener);
    if (!this.listeners.size && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    if (listener.onRevoked) {
      try { listener.onRevoked(reason); } catch {}
    } else {
      const closeUpdate: LiveUpdate = { topic: "close", data: { reason } };
      try { listener.emit(closeUpdate, JSON.stringify(closeUpdate)); } catch {}
    }
  }

  private async tick() {
    if (this.ticking || !this.listeners.size) return;
    this.ticking = true;
    try {
      const topics = new Set([...this.listeners].flatMap(listener => [...listener.topics]));
      const snapshots = new Map<LiveTopic, unknown>();
      const jobs: Promise<void>[] = [];
      if (topics.has("sessions")) jobs.push(this.source.sessions().then(data => { snapshots.set("sessions", data); }).catch(() => {}));
      if (topics.has("teams")) jobs.push(Promise.resolve(this.source.teams()).then(data => { snapshots.set("teams", data); }).catch(() => {}));
      for (const topic of topics) if (topic.startsWith("session/")) {
        const id = topic.slice("session/".length);
        jobs.push(this.source.session(id).then(data => { snapshots.set(topic, data); }).catch(() => {}));
      }
      await Promise.all(jobs);
      const groups = new Map<`session/${string}`, Map<number, EventRead>>();
      for (const topic of topics) if (topic.startsWith("session/") && snapshots.has(topic)) {
        const sessionTopic = topic as `session/${string}`;
        for (const listener of this.listeners) if (listener.topics.has(sessionTopic)) {
          const after = listener.cursors.get(sessionTopic) ?? 0;
          let byCursor = groups.get(sessionTopic);
          if (!byCursor) groups.set(sessionTopic, byCursor = new Map());
          if (!byCursor.has(after)) byCursor.set(after, { topic: sessionTopic, id: sessionTopic.slice("session/".length), after });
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
          } catch {}
        }
      }));
      const encodedTopics = new Map<LiveTopic, EncodedUpdate>(), encodedPages = new Map<string, EncodedUpdate>();
      for (const listener of [...this.listeners]) for (const topic of listener.topics) {
        if (listener.closed) break;
        if (!snapshots.has(topic)) continue;
        let encoded: EncodedUpdate | undefined;
        if (topic.startsWith("session/")) {
          const sessionTopic = topic as `session/${string}`, after = listener.cursors.get(sessionTopic) ?? 0, page = eventPages.get(sessionTopic)?.get(after);
          if (!page) continue;
          const key = `${sessionTopic}:${after}`;
          encoded = encodedPages.get(key) ?? encodeUpdate(sessionTopic, { state: snapshots.get(sessionTopic), events: { ...page, events: page.events.filter(event => Number((event as { seq?: unknown }).seq) > after) } });
          if (encoded && !encodedPages.has(key)) encodedPages.set(key, encoded);
          listener.cursors.set(topic, Math.max(after, page.cursor));
        } else {
          encoded = encodedTopics.get(topic) ?? this.encodeSnapshot(topic, snapshots.get(topic));
          if (encoded && !encodedTopics.has(topic)) encodedTopics.set(topic, encoded);
        }
        if (!encoded) continue;
        const lastRefetch = listener.refetch.get(topic);
        const held = lastRefetch === undefined
          ? topic !== "sessions" || Date.now() - (listener.sentAt.get(topic) ?? 0) < UNCHANGED_SESSIONS_RESEND_MS
          : Date.now() - lastRefetch < 15000;
        if (listener.digests.get(topic) === encoded.digest && held) continue;
        listener.digests.set(topic, encoded.digest);
        listener.sentAt.set(topic, Date.now());
        if (encoded.bytes > MAX_EVENTS_EVENT_BYTES || lastRefetch !== undefined) listener.refetch.set(topic, Date.now());
        const outgoing = listener.refetch.has(topic) ? encodeRefetch(topic) : encoded;
        if (!await this.emitChecked(listener, outgoing.update, outgoing.json)) break;
      }
    } finally { this.ticking = false; }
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
    for (const groups of byTopic.values()) newest.add(groups.reduce((latest, read) => read.after > latest.after ? read : latest));
    const ordered = [...reads.filter(read => newest.has(read)), ...reads.filter(read => !newest.has(read))];
    const offset = this.eventReadOffset % ordered.length;
    const selected = [...ordered.slice(offset), ...ordered.slice(0, offset)].slice(0, MAX_EVENT_READS_PER_TICK);
    this.eventReadOffset = (offset + selected.length) % ordered.length;
    return selected;
  }
}
