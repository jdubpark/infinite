import type { Manager } from "./manager.js";
import type { ProviderLimits } from "./provider-limits.js";
import { ENTRY_INGEST_MS, EntryIngestQueue } from "./team-entry-ingest.js";
import type { TeamRegister } from "./team-register.js";
import type { Stored } from "./teams.js";
import { isEvalSession } from "./types.js";
import type { UsageService } from "./usage-service.js";

const RECONCILE_MS = 2_000;
const STEP_MS = 500;
const DRAIN_MS = 500;

type ScheduleLimits = (work: () => Promise<void>) => void;

type SchedulerHost = {
  activeTicks: Set<Promise<unknown>>;
  runIds(): Iterable<string>;
  step(id: string): Promise<void>;
  reconcile(scheduleLimits: ScheduleLimits): Promise<void>;
  drain(ingest: boolean): void | Promise<void>;
  warn(scope: string, error: unknown): void;
};

export class TeamSessionReconciliation {
  private activeSessionCount?: number;

  freeSessionSlots(records: Iterable<Stored>, max = 4): number {
    if (!Number.isFinite(max)) return 0;
    let active = this.activeSessionCount;
    if (active === undefined) {
      active = 0;
      for (const { run } of records) {
        active += run.members.filter(member => member.revision === run.revision &&
          (member.status === "running" || member.status === "queued")).length;
      }
    }
    return Math.max(0, max - active);
  }

  async reconcile(manager: Manager, usage: UsageService | undefined, limits: ProviderLimits, now: () => Date, scheduleLimits: ScheduleLimits): Promise<void> {
    let rows: Awaited<ReturnType<Manager["list"]>>;
    try {
      rows = await manager.list();
    } catch {
      usage?.markReconciliationFailed();
      return;
    }
    this.activeSessionCount = rows.filter(row => row.status === "running" || row.status === "starting").length;
    try {
      await usage?.tick(rows);
    } catch {
      usage?.markReconciliationFailed();
    }
    scheduleLimits(() => limits.reconcile(manager, rows.filter(row => !isEvalSession(row)), now()));
  }
}

export class ScheduledEntryQueue extends EntryIngestQueue {
  private readonly pendingOutbox = new Map<string, Promise<unknown>>();

  constructor(private readonly activeTicks: Set<Promise<unknown>>) {
    super();
  }

  override take(max: number) {
    return super.take(max).filter(({ runId }) => !this.pendingOutbox.has(runId));
  }

  track<T>(runId: string, task: Promise<T>): Promise<T> {
    const tracked = task.finally(() => {
      this.activeTicks.delete(tracked);
      if (this.pendingOutbox.get(runId) === tracked) this.pendingOutbox.delete(runId);
    });
    this.pendingOutbox.set(runId, tracked);
    this.activeTicks.add(tracked);
    return tracked;
  }
}

export class TeamScheduler {
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly inFlightRuns = new Set<string>();
  private readonly waiting = new Set<string>();
  private pending = this.waiting.values();
  private closed = false;
  private reconciling = false;
  private reconcilingLimits = false;
  private draining = false;
  private checkingObjectives = false;
  private lastIngestAt?: number;

  constructor(private readonly host: SchedulerHost, private readonly concurrency = 16) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("Invalid team step concurrency");
  }

  start(): boolean {
    if (this.closed || this.timers.length) return false;
    this.timers.push(
      setInterval(() => this.reconcile(), RECONCILE_MS),
      setInterval(() => this.drain(), DRAIN_MS),
      setInterval(() => this.dispatch(), STEP_MS),
    );
    for (const timer of this.timers) timer.unref?.();
    this.reconcile();
    this.drain();
    this.dispatch();
    return true;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    this.waiting.clear();
  }

  private track(scope: string, work: () => void | Promise<void>, finished?: () => void): void {
    const task = (async () => {
      try {
        await work();
      } catch (error) {
        if (!this.closed) this.host.warn(scope, error);
      }
    })().finally(() => {
      this.host.activeTicks.delete(task);
      finished?.();
    });
    this.host.activeTicks.add(task);
  }

  private reconcile(): void {
    if (this.closed || this.reconciling) return;
    this.reconciling = true;
    this.track("reconcile", () => this.host.reconcile(work => this.reconcileLimits(work)), () => {
      this.reconciling = false;
    });
  }

  private reconcileLimits(work: () => Promise<void>): void {
    if (this.closed || this.reconcilingLimits) return;
    this.reconcilingLimits = true;
    this.track("provider-limits", work, () => {
      this.reconcilingLimits = false;
    });
  }

  private drain(): void {
    if (this.closed || this.draining) return;
    this.draining = true;
    const now = Date.now();
    const ingest = this.lastIngestAt === undefined || now - this.lastIngestAt >= ENTRY_INGEST_MS;
    if (ingest) this.lastIngestAt = now;
    this.track("drain", () => this.host.drain(ingest), () => {
      this.draining = false;
    });
  }

  ingest(work: () => Promise<void>): void {
    if (!this.closed) this.track("entry-ingest", work);
  }

  drainObjectives(register: Pick<TeamRegister, "drain" | "idle">): void {
    if (this.closed || this.checkingObjectives) return;
    this.checkingObjectives = true;
    this.track("objectives", () => {
      register.drain();
      return register.idle();
    }, () => {
      this.checkingObjectives = false;
    });
  }

  private dispatch(): void {
    if (this.closed) return;
    const ids = new Set(this.host.runIds());
    for (const id of this.waiting) {
      if (!ids.has(id)) this.waiting.delete(id);
    }
    for (const id of ids) {
      if (!this.inFlightRuns.has(id)) this.waiting.add(id);
    }
    this.pending = this.waiting.values();
    this.fill();
  }

  private fill(): void {
    while (!this.closed && this.inFlightRuns.size < this.concurrency) {
      const next = this.pending.next();
      if (next.done) return;
      const id = next.value;
      this.waiting.delete(id);
      this.inFlightRuns.add(id);
      this.track("step", () => this.host.step(id), () => {
        this.inFlightRuns.delete(id);
        this.fill();
      });
    }
  }
}
