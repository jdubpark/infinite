import { EffectTelemetryCollector, MIN_EFFECT_DEFER_MS, type EffectTelemetrySnapshot } from "./evidence/effect-outbox.js";
import type { WorkChangeBus, WorkChangeKind } from "./work-change-bus.js";

export const FEED_PROJECTION_KIND = "feed.projection";
const FEED_DEBOUNCE_MS = 75;

const WATCHED_KINDS: readonly WorkChangeKind[] = [
  "sessions",
  "session",
  "teams",
  "team",
  "goals",
  "goal",
  "missions",
  "mission",
  "blackboard",
  "decisions",
];

export interface ProjectionRefreshHost {
  readonly changeBus?: WorkChangeBus;
  readonly cmuxEnabled?: boolean;
  canRunBackground(): boolean;
  runSync(): Promise<void>;
}

export class ProjectionRefreshController {
  private readonly host: ProjectionRefreshHost;
  private readonly telemetryCollector = new EffectTelemetryCollector();
  private unsubscribe?: () => void;
  private timer?: NodeJS.Timeout;
  private running = false;
  private closed = false;
  private hasSynced = false;
  private syncedWorkGeneration = -1;
  private dirtyWorkGeneration = -1;
  private oldestDirtyAtMs?: number;

  constructor(host: ProjectionRefreshHost) {
    this.host = host;
  }

  start(): void {
    if (this.closed || this.unsubscribe || !this.host.changeBus) return;
    this.unsubscribe = this.host.changeBus.subscribe(batch => {
      if (this.closed) return;
      this.dirtyWorkGeneration = Math.max(this.dirtyWorkGeneration, batch.generation);
      const batchOldest = batch.changes.reduce(
        (min, item) => Math.min(min, item.firstAtMs),
        batch.flushedAtMs,
      );
      if (this.oldestDirtyAtMs === undefined || batchOldest < this.oldestDirtyAtMs) {
        this.oldestDirtyAtMs = batchOldest;
      }
      this.schedule(FEED_DEBOUNCE_MS);
    }, { kinds: WATCHED_KINDS });
  }

  stop(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  get syncedGeneration(): number {
    return this.syncedWorkGeneration;
  }

  beginProjection(): number {
    return this.host.changeBus?.generation ?? 0;
  }

  completeProjection(targetGeneration: number, nowMs = Date.now()): void {
    this.hasSynced = true;
    this.syncedWorkGeneration = Math.max(this.syncedWorkGeneration, targetGeneration);
    if (this.oldestDirtyAtMs !== undefined) {
      const ageSeconds = Math.max(0, (nowMs - this.oldestDirtyAtMs) / 1000);
      this.telemetryCollector.recordAgeSeconds(FEED_PROJECTION_KIND, ageSeconds);
    }
    this.telemetryCollector.recordOutcome(FEED_PROJECTION_KIND, "done");
    if (this.syncedWorkGeneration >= this.dirtyWorkGeneration) {
      this.oldestDirtyAtMs = undefined;
    }
  }

  telemetry(): EffectTelemetrySnapshot {
    return this.telemetryCollector.snapshot();
  }

  private schedule(delayMs: number): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delayMs);
    this.timer.unref();
  }

  private async flush(): Promise<void> {
    if (this.closed || this.running) return;
    const bus = this.host.changeBus;
    if (!bus || (this.hasSynced && this.syncedWorkGeneration >= bus.generation)) return;
    if (!this.host.canRunBackground()) {
      this.telemetryCollector.recordOutcome(FEED_PROJECTION_KIND, "deferred");
      this.schedule(MIN_EFFECT_DEFER_MS);
      return;
    }
    this.running = true;
    try {
      await this.host.runSync();
    } catch {
      this.telemetryCollector.recordOutcome(FEED_PROJECTION_KIND, "deferred");
      this.schedule(MIN_EFFECT_DEFER_MS);
    } finally {
      this.running = false;
      if (!this.closed && bus.generation > this.syncedWorkGeneration && !this.timer) {
        this.schedule(FEED_DEBOUNCE_MS);
      }
    }
  }
}
