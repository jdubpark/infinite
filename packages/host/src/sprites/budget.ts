import type { SpritesConfig } from "./config.js";
import type { SpriteLedger } from "./ledger.js";
import type { SpriteAdmission, SpriteGate, SpriteHoldAlert, SpriteOwner, SpriteRecord, SpritesApi } from "./types.js";

const refreshMs = 10 * 60_000;
const staleMs = 30 * 60_000;
const gibHour = 2 ** 30 * 3600;

function monthStart(now: number) {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export class SpriteBudget implements SpriteGate {
  private timer?: NodeJS.Timeout;
  private measured?: { at: number; usd: number; partial: boolean };
  private hold?: SpriteHoldAlert;
  private announced = false;

  constructor(
    private readonly config: SpritesConfig,
    private readonly ledger: SpriteLedger,
    private readonly api: SpritesApi,
    private readonly now: () => number = Date.now,
  ) {}

  start() {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), refreshMs);
    this.timer.unref();
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async refresh() {
    const at = this.now();
    const start = new Date(monthStart(at)).toISOString();
    const end = new Date(at).toISOString();
    try {
      const report = await this.api.usage({ start, end });
      const rates = this.config.pricing;
      const usd = report.buckets.reduce((sum, bucket) => sum + bucket.cpuTimeSec / 3600 * rates.cpuPerHour
        + (bucket.reservedMemoryByteSec * rates.ramPerGibHour
          + bucket.hotStorageByteSec * rates.hotStoragePerGibHour
          + bucket.storageByteSec * rates.coldStoragePerGibHour) / gibHour, 0);
      if (this.measured && this.measured.at > at) return;
      if (!(report.partial && report.buckets.length === 0)) {
        const earlier = this.measured && this.measured.at >= monthStart(at) ? this.measured.usd : 0;
        this.measured = { at, usd: Math.max(earlier, usd), partial: report.partial };
      }
    } catch {}
    this.status();
  }

  status() {
    const now = this.now();
    const { maxSprites, monthlyBudgetUsd } = this.config;
    const liveCount = this.ledger.records().filter(record => record.state !== "deleted").length;
    const sample = this.measured;
    const current = sample && sample.at >= monthStart(now) && sample.at <= now ? sample : undefined;
    const cause = liveCount >= maxSprites ? "count"
      : !current || now - current.at >= staleMs ? "unmeasured"
      : current.usd >= monthlyBudgetUsd ? "budget" : undefined;
    if (!cause) {
      this.hold = undefined;
      this.announced = false;
    } else if (this.hold?.cause !== cause) {
      const detail = cause === "count" ? "The host reached its Sprite limit."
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

  admit(_owner: SpriteOwner): SpriteAdmission {
    const { hold } = this.status();
    return hold ? { admitted: false, cause: hold.cause, detail: hold.detail } : { admitted: true };
  }

  reserve(owner: SpriteOwner): { admitted: true; record: SpriteRecord } | Extract<SpriteAdmission, { admitted: false }> {
    const admission = this.admit(owner);
    return admission.admitted ? { admitted: true, record: this.ledger.begin(owner) } : admission;
  }

  alerts(): SpriteHoldAlert[] {
    const { hold } = this.status();
    if (!hold || this.announced) return [];
    this.announced = true;
    return [hold];
  }
}
