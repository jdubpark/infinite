import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { SpritesConfig } from "./config.js";
import { MEMBER_SERVICE } from "./launch-guest.js";
import { isGeneratedSpriteName } from "./ledger.js";
import type { SpriteHost } from "./service.js";

export async function withSmokeLock(parent: string, work: () => Promise<void>) {
  const lock = new DatabaseSync(join(parent, "lock.sqlite"));
  try {
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch { throw new Error("Cannot lock the Sprite smoke prefix"); }
    await work();
  } finally {
    lock.close();
  }
}

export async function cleanupSmoke(host: SpriteHost, config: Pick<SpritesConfig, "namePrefix" | "orphanGraceMinutes">) {
  const { api, ledger, ownerLabel } = host;
  const cutoff = Date.now() - config.orphanGraceMinutes * 60_000;
  let remaining = 0;
  for (const record of ledger.records().reverse()) {
    const { name, state } = record;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const sprite = await api.getSprite(name);
        if (sprite) {
          if (!isGeneratedSpriteName(config.namePrefix, name) || !sprite.labels.includes(ownerLabel)
            || !sprite.labels.includes("infinite-smoke")) throw new Error();
          if (record.owner.kind === "team-member") await api.deleteService(name, MEMBER_SERVICE).catch(() => {});
          if (record.golden) await api.deleteCheckpoint(name, record.golden.checkpoint).catch(() => {});
          await api.deleteSprite(name);
          if (await api.getSprite(name)) throw new Error();
        } else if ((state === "creating" || state === "retiring") && Date.parse(record.updatedAt) > cutoff) {
          throw new Error();
        }
        ledger.markDeleted(name);
        break;
      } catch {
        if (attempt < 2) await delay(1000);
        else {
          remaining++;
          console.error("Verify cleanup for " + name);
        }
      }
    }
  }
  if (remaining) throw new Error("Sprite smoke cleanup incomplete");
}
