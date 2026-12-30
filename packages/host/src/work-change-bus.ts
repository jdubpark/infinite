export type WorkChangeHint =
  | { readonly kind: "sessions" }
  | { readonly kind: "session"; readonly sessionId: string; readonly projectId?: string; readonly seq?: number }
  | { readonly kind: "teams"; readonly projectId?: string }
  | {
      readonly kind: "team";
      readonly runId: string;
      readonly projectId: string;
      readonly revision: number;
      readonly status: string;
      readonly goalId?: string;
      readonly missionId?: string;
    }
  | { readonly kind: "goals"; readonly projectId?: string }
  | { readonly kind: "goal"; readonly goalId: string; readonly projectId: string; readonly revision: number; readonly status: string }
  | { readonly kind: "missions"; readonly groupId?: string }
  | { readonly kind: "mission"; readonly missionId: string; readonly groupId: string; readonly revision: number; readonly status: string }
  | { readonly kind: "blackboard"; readonly runId: string; readonly missionId?: string; readonly changeSeq?: number }
  | { readonly kind: "decisions" }
  | { readonly kind: "signals"; readonly projectId: string; readonly seq: number }
  | {
      readonly kind: "authority";
      readonly scope:
        | "host-halt"
        | "project-halt"
        | "enrollment"
        | "context-self"
        | "context-link"
        | "context-graph"
        | "delegation"
        | "audience-slack"
        | "connector"
        | "device-auth";
      readonly targetId?: string;
      readonly generation: number;
    };

export type WorkChangeKind = WorkChangeHint["kind"];

export interface CoalescedWorkChange {
  readonly key: string;
  readonly hint: WorkChangeHint;
  readonly firstAtMs: number;
  readonly latestAtMs: number;
  readonly count: number;
  readonly generation: number;
}

export interface WorkChangeBatch {
  readonly fromGeneration: number;
  readonly generation: number;
  readonly flushedAtMs: number;
  readonly changes: readonly CoalescedWorkChange[];
  readonly overflowed: boolean;
}

export type WorkChangeListener = (batch: WorkChangeBatch) => void;

export interface WorkChangeSubscriptionOptions {
  readonly kinds?: readonly WorkChangeKind[];
}

export interface WorkChangeBusOptions {
  readonly assertNoActiveTx?: () => void;
  readonly maxPendingKeys?: number;
}

const DEFAULT_MAX_PENDING_KEYS = 4096;
const MAX_MICROTASK_DEPTH = 8;

export class WorkChangeBus {
  private currentGeneration = 0;
  private flushedGeneration = 0;
  private scheduled = false;
  private closed = false;
  private overflowed = false;
  private readonly maxPendingKeys: number;
  private readonly assertNoActiveTx?: () => void;
  private readonly pending = new Map<string, CoalescedWorkChange>();
  private readonly listeners = new Set<{ kinds: ReadonlySet<WorkChangeKind> | undefined; fn: WorkChangeListener }>();

  constructor(options: WorkChangeBusOptions = {}) {
    this.assertNoActiveTx = options.assertNoActiveTx;
    this.maxPendingKeys = options.maxPendingKeys ?? DEFAULT_MAX_PENDING_KEYS;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  publish(hint: WorkChangeHint, nowMs = Date.now()): void {
    if (this.closed) return;
    this.assertNoActiveTx?.();
    const nextGen = ++this.currentGeneration;
    const key = changeKey(hint);
    const prior = this.pending.get(key);
    if (!prior && this.pending.size >= this.maxPendingKeys) {
      this.overflowed = true;
    } else {
      this.pending.set(key, {
        key,
        hint,
        firstAtMs: prior ? prior.firstAtMs : nowMs,
        latestAtMs: nowMs,
        count: prior ? prior.count + 1 : 1,
        generation: nextGen,
      });
    }
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => this.drain(0));
    }
  }

  subscribe(listener: WorkChangeListener, options?: WorkChangeSubscriptionOptions): () => void {
    const entry = {
      kinds: options?.kinds ? new Set(options.kinds) : undefined,
      fn: listener,
    };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  close(): void {
    this.closed = true;
    this.pending.clear();
    this.listeners.clear();
  }

  private drain(microtaskDepth: number): void {
    if (this.closed) {
      this.scheduled = false;
      return;
    }
    if (this.pending.size === 0 && !this.overflowed) {
      this.scheduled = false;
      return;
    }
    const fromGeneration = this.flushedGeneration + 1;
    const generation = this.currentGeneration;
    this.flushedGeneration = generation;
    const changes = [...this.pending.values()];
    const overflowed = this.overflowed;
    this.pending.clear();
    this.overflowed = false;
    const flushedAtMs = Date.now();

    for (const subscriber of [...this.listeners]) {
      const filtered = subscriber.kinds && !overflowed
        ? changes.filter(item => subscriber.kinds!.has(item.hint.kind))
        : changes;
      if (!overflowed && filtered.length === 0) continue;
      try {
        subscriber.fn({ fromGeneration, generation, flushedAtMs, changes: filtered, overflowed });
      } catch {}
    }

    if (this.pending.size > 0 || this.overflowed) {
      if (microtaskDepth + 1 >= MAX_MICROTASK_DEPTH) {
        setImmediate(() => this.drain(0));
      } else {
        queueMicrotask(() => this.drain(microtaskDepth + 1));
      }
      return;
    }
    this.scheduled = false;
  }
}

function changeKey(hint: WorkChangeHint): string {
  switch (hint.kind) {
    case "sessions":
    case "decisions":
      return hint.kind;
    case "teams":
    case "goals":
      return `${hint.kind}:${hint.projectId ?? "*"}`;
    case "missions":
      return `missions:${hint.groupId ?? "*"}`;
    case "session":
      return `session:${hint.sessionId}`;
    case "team":
      return `team:${hint.runId}`;
    case "goal":
      return `goal:${hint.goalId}`;
    case "mission":
      return `mission:${hint.missionId}`;
    case "blackboard":
      return `blackboard:${hint.runId}`;
    case "signals":
      return `signals:${hint.projectId}`;
    case "authority":
      return `authority:${hint.scope}:${hint.targetId ?? "*"}`;
  }
}
