import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unsealWith, writeSealed } from "../vault.js";
import { retrySpriteRead } from "./api.js";
import type { SpritesConfig } from "./config.js";
import type { SpriteIdleBreaker } from "./idle-breaker.js";
import type { SpriteLedger } from "./ledger.js";
import type { SpriteAdmission, SpriteAdmissionOptions, SpriteGate, SpriteHoldAlert, SpriteOwner, SpriteRecord, SpritesApi } from "./types.js";

const refreshMs = 10 * 60_000;
const staleMs = 30 * 60_000;
const gibHour = 2 ** 30 * 3600;

function monthStart(now: number) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export interface SpendFloor {
  month: number;
  usd: number;
}

export interface SpendFloorStore {
  load(): SpendFloor | undefined;
  save(floor: SpendFloor): void;
}

const floorSchema = z.strictObject({ month: z.number().int().nonnegative(), usd: z.number().finite().nonnegative() });

export function sealedSpendFloor(stateDir: string, key: Buffer): SpendFloorStore {
  const file = join(stateDir, "sprites-spend.sealed");
  return {
    load() {
      let raw: string;
      try { raw = readFileSync(file, "utf8"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new Error("Sprite spend record is unreadable", { cause: error });
      }
      try { return unsealWith(key, "sprites-spend", raw, value => floorSchema.parse(value)); } catch (error) {
        throw new Error("Sprite spend record is unreadable", { cause: error });
      }
    },
    save(floor) { writeSealed(file, key, "sprites-spend", floor); },
  };
}

export function memorySpendFloor(): SpendFloorStore {
  let floor: SpendFloor | undefined;
  return { load: () => floor, save: next => { floor = { ...next }; } };
}

export class SpriteBudget implements SpriteGate {
  private timer?: NodeJS.Timeout;
  private measured?: { at: number; usd: number; partial: boolean };
  private hold?: SpriteHoldAlert;
  private announced = false;
  private requested = 0;
  private applied = 0;
  private floor?: SpendFloor;
  private abort = new AbortController();

  private readonly idleBreaker?: Pick<SpriteIdleBreaker, "isTripped" | "state">;

  constructor(
    private readonly config: SpritesConfig,
    private readonly ledger: SpriteLedger,
    private readonly api: SpritesApi,
    private readonly now: () => number = Date.now,
    private readonly floors: SpendFloorStore = memorySpendFloor(),
    idleBreaker?: Pick<SpriteIdleBreaker, "isTripped" | "state">,
  ) {
    this.floor = floors.load();
    this.idleBreaker = idleBreaker;
  }

  start() {
    if (this.timer) return;
    if (this.abort.signal.aborted) this.abort = new AbortController();
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), refreshMs);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.abort.abort();
  }

  async refresh(signal?: AbortSignal) {
    const at = this.now();
    const start = new Date(monthStart(at)).toISOString();
    const end = new Date(at).toISOString();
    const request = ++this.requested;
    const effectiveSignal = signal ? AbortSignal.any([this.abort.signal, signal]) : this.abort.signal;
    try {
      const report = await retrySpriteRead(() => this.api.usage({ start, end, signal: effectiveSignal }), effectiveSignal);
      const rates = this.config.pricing;
      const usd = report.buckets.reduce((sum, bucket) => sum + bucket.cpuTimeSec / 3600 * rates.cpuPerHour
        + (bucket.reservedMemoryByteSec * rates.ramPerGibHour
          + bucket.hotStorageByteSec * rates.hotStoragePerGibHour
          + bucket.storageByteSec * rates.coldStoragePerGibHour) / gibHour, 0);
      if (effectiveSignal.aborted || request < this.applied) return;
      this.applied = request;
      if (!(report.partial && report.buckets.length === 0)) {
        const month = monthStart(at);
        const earlier = this.floor?.month === month ? this.floor.usd : 0;
        const spent = Math.max(earlier, usd);
        if (spent > earlier || this.floor?.month !== month) {
          this.floor = { month, usd: spent };
          try { this.floors.save(this.floor); } catch { console.warn("The host could not save the Sprite spend record."); }
        }
        this.measured = { at, usd: spent, partial: report.partial };
      }
    } catch {}
    this.status();
  }

  private idleBreakerHoldActive(): boolean {
    return Boolean(
      this.idleBreaker?.isTripped()
      && this.config.costContainment?.substrateIdle.mode !== "off"
      && this.config.costContainment?.substrateIdle.onUnexpectedSuspend !== "fallback-watchdog-only",
    );
  }

  private coreHoldCause(now: number): "count" | "unmeasured" | "budget" | undefined {
    const { maxSprites, monthlyBudgetUsd } = this.config;
    const liveCount = this.ledger.records().filter(record => record.state !== "deleted").length;
    const sample = this.measured;
    const current = sample && sample.at >= monthStart(now) && sample.at <= now ? sample : undefined;
    return liveCount >= maxSprites ? "count"
      : !current || now - current.at >= staleMs ? "unmeasured"
      : current.usd >= monthlyBudgetUsd ? "budget" : undefined;
  }

  status() {
    const now = this.now();
    const { maxSprites, monthlyBudgetUsd } = this.config;
    const liveCount = this.ledger.activeRecords().length;
    const sample = this.measured;
    const current = sample && sample.at >= monthStart(now) && sample.at <= now ? sample : undefined;
    const cause = this.coreHoldCause(now) ?? (this.idleBreakerHoldActive() ? "idle-policy" : undefined);
    if (!cause) {
      this.hold = undefined;
      this.announced = false;
    } else if (this.hold?.cause !== cause) {
      const detail = cause === "idle-policy" ? "An unexpected Sprite suspend tripped the substrate idle circuit breaker."
        : cause === "count" ? "The host reached its Sprite limit."
        : cause === "budget" ? "The organization reached its monthly Sprite budget."
        : "The host has no recent Sprite usage figures.";
      this.hold = { cause, detail, since: new Date(now).toISOString() };
      this.announced = false;
    }
    return {
      liveCount, maxSprites, monthToDateUsd: current?.usd ?? null, monthlyBudgetUsd,
      partial: current?.partial ?? true, lastRefresh: sample ? new Date(sample.at).toISOString() : null,
      hold: this.hold ? { ...this.hold } : null,
    };
  }

  admit(owner: SpriteOwner, options?: SpriteAdmissionOptions): SpriteAdmission {
    const { hold } = this.status();
    if (!hold) return { admitted: true };
    if (hold.cause === "idle-policy") {
      if (owner.kind === "golden" || options?.substrateIdle !== true) return { admitted: true };
    }
    return { admitted: false, cause: hold.cause, detail: hold.detail };
  }

  reserve(owner: SpriteOwner, options?: SpriteAdmissionOptions): { admitted: true; record: SpriteRecord } | Extract<SpriteAdmission, { admitted: false }> {
    const admission = this.admit(owner, options);
    return admission.admitted ? { admitted: true, record: this.ledger.begin(owner) } : admission;
  }

  alerts(): SpriteHoldAlert[] {
    const { hold } = this.status();
    if (!hold || this.announced) return [];
    this.announced = true;
    return [hold];
  }
}
