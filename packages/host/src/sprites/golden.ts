import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { z } from "zod";
import { goldenToolchainSchema, type SpritesConfig } from "./config.js";
import { buildGolden } from "./golden-recipe.js";
import type { SpriteUser } from "./launch-spec.js";
import { commitId } from "./seed.js";
import type { SpriteHost } from "./service.js";
import type { SpriteHoldCause } from "./types.js";

const recipeVersion = 1;
const image = goldenToolchainSchema.extend({
  commit: commitId,
  lockHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type GoldenInput = z.input<typeof image>;
export type GoldenBuild = z.infer<typeof image>;
export type GoldenResult =
  | { status: "ready"; name: string; key: string; checkpoint: string; commit: string; user: SpriteUser }
  | { status: "held"; cause: SpriteHoldCause; reason: string };

export function goldenKey(input: GoldenInput): string {
  const { commit, lockHash, nodeVersion, claudeVersion, agy } = image.parse(input);
  return createHash("sha256").update(JSON.stringify([
    recipeVersion, commit, lockHash, nodeVersion, claudeVersion, agy?.version, agy?.installer,
  ])).digest("hex");
}

export class GoldenSprites {
  private readonly building = new Map<string, Promise<GoldenResult>>();

  constructor(private readonly host: SpriteHost, private readonly toolchain?: SpritesConfig["golden"]) {}

  async ensure(input: GoldenInput | Pick<GoldenInput, "commit" | "lockHash">, openBundle: () => Readable): Promise<GoldenResult> {
    const spec = image.parse({ ...this.toolchain, ...input });
    const key = goldenKey(spec);
    const pending = this.building.get(key);
    if (pending) return pending;
    const work = this.prepare(spec, key, openBundle).finally(() => this.building.delete(key));
    this.building.set(key, work);
    return work;
  }

  private async prepare(spec: GoldenBuild, key: string, openBundle: () => Readable): Promise<GoldenResult> {
    const { ledger, gate, api, ownerLabel, launches } = this.host;
    const checkpoint = "golden-" + key.slice(0, 16);
    const { commit } = spec;
    const cached = ledger.records().find(record =>
      record.owner.kind === "golden" && record.owner.key === key && record.state === "live" && record.golden?.checkpoint === checkpoint);
    if (cached?.golden) {
      const { name, golden } = cached;
      launches.active.add(name);
      try {
        const source = await api.getSprite(name);
        if (!source || !source.labels.includes(ownerLabel)) ledger.markDeleted(name);
        else if ((await api.listCheckpoints(name)).some(item => item.id === checkpoint)) {
          if (ledger.get(name)?.golden?.superseded) ledger.activateGolden(name, golden);
          return { status: "ready", name, key, checkpoint, commit, user: golden.user };
        } else ledger.retire(name, new Date().toISOString());
      } finally {
        launches.active.delete(name);
      }
    }

    const reservation = gate.reserve({ kind: "golden", key });
    if (!reservation.admitted) return { status: "held", cause: reservation.cause, reason: reservation.detail };
    const { name } = reservation.record;
    launches.active.add(name);
    try {
      const source = await api.createSprite({ name, labels: [ownerLabel], autoIdle: false });
      if (!source.labels.includes(ownerLabel)) await api.updateSprite(name, { labels: [ownerLabel] });
      const user = await buildGolden(api, name, spec, openBundle);
      await api.updateSprite(name, { config: { auto_idle: false } });
      await api.checkpoint(name, checkpoint);
      ledger.activateGolden(name, { commit, checkpoint, user: { ...user } });
      return { status: "ready", name, key, checkpoint, commit, user };
    } catch {
      if (ledger.get(name)?.state === "deleted") await api.deleteSprite(name);
      else ledger.retire(name, new Date().toISOString());
      throw new Error("Could not prepare the golden Sprite");
    } finally {
      launches.active.delete(name);
    }
  }
}
