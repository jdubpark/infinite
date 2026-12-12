import type { SpritesConfig } from "./config.js";
import type { SpriteLedger } from "./ledger.js";
import type { SpritesApi } from "./types.js";

export class SpriteSweep {
  private timer?: NodeJS.Timeout;
  private running = false;
  private closed = false;

  constructor(
    private readonly config: SpritesConfig,
    private readonly ledger: SpriteLedger,
    private readonly api: SpritesApi,
    private readonly now: () => number = Date.now,
  ) {}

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
    try {
      const { namePrefix, orphanGraceMinutes } = this.config;
      const now = this.now();
      const cutoff = now - orphanGraceMinutes * 60_000;
      const sprites = await this.api.listSprites(namePrefix);
      if (this.closed) return;
      const present = new Set(sprites.map(sprite => sprite.name));
      const remove = new Set<string>();
      for (const record of this.ledger.records()) {
        if (!record.name.startsWith(namePrefix)) continue;
        if (record.state === "retiring" && record.retireAfter && Date.parse(record.retireAfter) <= now) {
          remove.add(record.name);
        } else if (record.state === "creating" && Date.parse(record.createdAt) < cutoff && !present.has(record.name)) {
          this.ledger.markDeleted(record.name);
        }
      }
      for (const { name, createdAt } of sprites) {
        if (!name.startsWith(namePrefix) || !createdAt || !(Date.parse(createdAt) < cutoff)) continue;
        const record = this.ledger.get(name);
        if (!record || record.state === "deleted") remove.add(name);
      }
      for (const name of remove) {
        if (this.closed) return;
        try {
          await this.api.deleteSprite(name);
          if (!this.closed && this.ledger.get(name)?.state === "retiring") this.ledger.markDeleted(name);
        } catch {
          console.warn("The host could not confirm a Sprite deletion. It will retry at the next sweep.");
        }
      }
    } finally {
      this.running = false;
    }
  }
}
