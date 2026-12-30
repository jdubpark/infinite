import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { mapConcurrent } from "../keyed-queue.js";
import type { SpritesConfig } from "./config.js";
import { isUnexpectedSuspend, type SpriteIdleBreaker } from "./idle-breaker.js";
import { isGeneratedSpriteName, type SpriteLedger } from "./ledger.js";
import { isSuspendedSpriteStatus, type SpritesApi, type SpriteSummary } from "./types.js";

export class SpriteOwnershipError extends Error {
  constructor() {
    super("The Sprite is missing the host owner label");
  }
}

export function assertSpriteOwner(sprite: SpriteSummary, ownerLabel: string): void {
  if (sprite.labels.includes(ownerLabel)) return;
  console.warn("The Sprite %s has lost its owner label. The host will leave it untouched.", sprite.name);
  throw new SpriteOwnershipError();
}

const MEMBER_RECONCILE_CONCURRENCY = 4;
const DELETE_CONCURRENCY = 8;

export class SpriteSweep {
  private timer?: NodeJS.Timeout;
  private running = false;
  private closed = false;

  private readonly tracer: ConformanceTracer;
  private readonly sessionIdFor?: (name: string) => string | undefined;
  private readonly idleBreaker?: Pick<SpriteIdleBreaker, "trip">;

  constructor(
    private readonly config: SpritesConfig,
    private readonly ledger: SpriteLedger,
    private readonly api: SpritesApi,
    private readonly ownerLabel: string,
    private readonly now: () => number = Date.now,
    private readonly held: (name: string) => boolean = () => false,
    private readonly reconcileMember?: (name: string, missing: boolean) => Promise<void>,
    tracer: ConformanceTracer = NOOP_TRACER,
    sessionIdFor?: ((name: string) => string | undefined) | Pick<SpriteIdleBreaker, "trip">,
    idleBreaker?: Pick<SpriteIdleBreaker, "trip">,
  ) {
    this.tracer = tracer;
    if (typeof sessionIdFor === "function") {
      this.sessionIdFor = sessionIdFor;
      this.idleBreaker = idleBreaker;
    } else {
      this.idleBreaker = sessionIdFor ?? idleBreaker;
    }
  }

  start() {
    if (this.timer || this.closed) return;
    const run = () => void this.sweep().catch(() => console.warn("Sprites cleanup could not finish."));
    run();
    this.timer = setInterval(run, 10 * 60_000);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  async sweep() {
    if (this.running || this.closed) return;
    this.running = true;
    let members: Promise<unknown> = Promise.resolve();
    try {
      const { namePrefix, orphanGraceMinutes } = this.config;
      const now = this.now();
      const cutoff = now - orphanGraceMinutes * 60_000;
      const sprites = await this.api.listSprites(namePrefix);
      if (this.closed) return;
      const byName = new Map(sprites.map(sprite => [sprite.name, sprite]));
      const present = new Set(byName.keys());
      const remove = new Set<string>();
      const records = this.ledger.activeRecords();
      const inUse = new Set(records.map(record => record.source));
      for (const record of records) {
        const supersededGolden = record.state === "live" && record.golden?.superseded && !inUse.has(record.name);
        const idleCheck = record.owner.kind === "check" && (record.state === "creating" || record.state === "live");
        if ((supersededGolden || idleCheck) && !this.held(record.name)) {
          this.ledger.retire(record.name, new Date(now).toISOString());
          remove.add(record.name);
        }
      }
      const reconcileMember = this.reconcileMember;
      if (reconcileMember) {
        const live = records.filter(record => record.state === "live" && record.owner.kind === "team-member");
        members = mapConcurrent(live, MEMBER_RECONCILE_CONCURRENCY, async record => {
          const { name, owner } = record;
          try {
            if (this.closed || this.held(name)) return;
            const summary = byName.get(name);
            if (summary && isSuspendedSpriteStatus(summary.status)) {
              const lastTransportMs = record.watchdog?.lastTransportAt ? Date.parse(record.watchdog.lastTransportAt) : 0;
              const idleTimeoutMs = record.idlePolicy?.mode === "suspend" ? record.idlePolicy.idleTimeoutMs : undefined;
              const unexpected = lastTransportMs > 0 && isUnexpectedSuspend(summary.status, idleTimeoutMs, lastTransportMs, now);
              if (unexpected) {
                this.idleBreaker?.trip({
                  spriteName: name,
                  observedStatus: summary.status,
                  idleTimeoutMs,
                  at: new Date(now).toISOString(),
                });
              }
              if (this.tracer.enabled) {
                this.tracer.record("sprite-substrate", name, "substrate.suspended", {
                  spriteName: name,
                  observedStatus: summary.status,
                  duringActiveLink: unexpected,
                });
              }
            }
            const missing = !present.has(name) && await this.api.getSprite(name) === undefined;
            if (this.closed) return;
            if (missing) {
              if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionIdFor?.(name) ?? name, "sprite.lookup", { attempt: 0, name, result: "absent" });
              if (owner.kind === "team-member") {
                if (this.tracer.enabled) {
                  this.tracer.record("sprite-substrate", name, "sprite.absence-confirmed", {
                    spriteName: name,
                    runId: owner.runId,
                    memberId: owner.memberId,
                    source: "sweep",
                  });
                }
              }
            }
            if (!this.held(name)) await reconcileMember(name, missing);
          } catch {
            console.warn("The host could not settle a member Sprite. It will retry at the next sweep.");
          }
        }).catch(() => undefined);
      }
      for (const record of records) {
        if (record.state === "retiring" && record.retireAfter && Date.parse(record.retireAfter) <= now && !inUse.has(record.name)) {
          remove.add(record.name);
        } else if (record.state === "creating" && Date.parse(record.createdAt) < cutoff && !this.held(record.name)) {
          let exists: boolean;
          try {
            exists = record.name.startsWith(namePrefix) ? present.has(record.name) : await this.api.getSprite(record.name) !== undefined;
          } catch {
            console.warn("The host could not confirm a pending Sprite. It will retry at the next sweep.");
            continue;
          }
          if (this.closed) return;
          if (!exists && !this.held(record.name) && this.ledger.get(record.name)?.state === "creating") this.ledger.markDeleted(record.name);
        }
      }
      for (const { name, createdAt, labels } of sprites) {
        if (!isGeneratedSpriteName(namePrefix, name) || !labels.includes(this.ownerLabel) || !createdAt || !(Date.parse(createdAt) < cutoff)) continue;
        const record = this.ledger.get(name);
        if (!record || record.state === "deleted") remove.add(name);
      }
      await mapConcurrent([...remove], DELETE_CONCURRENCY, async name => {
        if (this.closed) return;
        try {
          const sprite = await this.api.getSprite(name);
          if (this.closed) return;
          if (sprite) {
            assertSpriteOwner(sprite, this.ownerLabel);
            await this.api.deleteSprite(name);
          }
          if (!this.closed && this.ledger.get(name)?.state === "retiring") this.ledger.markDeleted(name);
        } catch (error) {
          if (error instanceof SpriteOwnershipError) return;
          console.warn("The host could not confirm a Sprite deletion. It will retry at the next sweep.");
        }
      });
    } finally {
      await members;
      this.running = false;
    }
  }
}
