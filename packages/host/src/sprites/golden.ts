import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { z } from "zod";
import { teamCommandSchema } from "../schema-primitives.js";
import { retrySprite } from "./api.js";
import { goldenToolchainSchema, type SpritesConfig } from "./config.js";
import { buildGolden, GoldenBuildError } from "./golden-recipe.js";
import { goldenRuntime, runtimeDigest } from "./golden-runtime.js";
import { assertGuestPaths, checkCredentials } from "./guest-input.js";
import type { SpriteUser } from "./launch-spec.js";
import { commitId } from "./seed.js";
import type { SpriteHost } from "./service.js";
import { assertSpriteOwner, SpriteOwnershipError } from "./sweep.js";
import type { SpriteHoldCause } from "./types.js";

const recipeVersion = 5;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const image = goldenToolchainSchema.extend({
  projectId: z.string().min(1),
  commit: commitId,
  setup: teamCommandSchema.optional(),
  setupDigest: sha256.optional(),
  runtimeDigest: sha256,
}).refine(spec => Boolean(spec.setup) === Boolean(spec.setupDigest), "A setup command requires its manifest digest");
export type GoldenInput = z.input<typeof image>;
export type GoldenBuild = z.infer<typeof image>;
type Project = Pick<GoldenInput, "projectId" | "commit" | "setup" | "setupDigest">;
interface ProjectSource {
  openBundle: () => Readable;
  isAncestor?: (commit: string) => Promise<boolean>;
}
export type GoldenResult =
  | { status: "ready"; name: string; key: string; checkpoint: string; commit: string; user: SpriteUser }
  | { status: "held"; cause: SpriteHoldCause; reason: string };

export function goldenKey(input: GoldenInput): string {
  const { projectId, setup, setupDigest, runtimeDigest, nodeVersion, claudeVersion, codexVersion, agy } = image.parse(input);
  return createHash("sha256").update(JSON.stringify([
    recipeVersion, projectId, setup?.command, setup?.args, setupDigest, runtimeDigest,
    nodeVersion, claudeVersion, agy?.version, agy?.installer, ...codexVersion ? [codexVersion] : [],
  ])).digest("hex");
}

export class GoldenSprites {
  private readonly building = new Map<string, { commit: string; work: Promise<GoldenResult> }>();
  private readonly runtime?: ReturnType<typeof goldenRuntime>;

  constructor(private readonly host: SpriteHost, private readonly root: string, private readonly toolchain?: SpritesConfig["golden"]) {
    try { this.runtime = goldenRuntime(root); } catch {}
  }

  async assertCurrent(source?: string) {
    if (!this.runtime) throw new GoldenBuildError("runtime archive");
    const { digest } = this.runtime;
    if (source !== undefined) {
      const identity = this.host.ledger.get(source)?.golden?.identity;
      if (identity?.runtimeDigest !== digest || identity.recipeVersion !== recipeVersion)
        throw new GoldenBuildError("runtime compatibility check");
    }
    if (await runtimeDigest(this.root).catch(() => undefined) !== digest)
      throw new GoldenBuildError("runtime consistency check (restart the host)");
  }

  async ensure(
    input: Project | Omit<GoldenInput, "runtimeDigest">, source: ProjectSource | ProjectSource["openBundle"], signal?: AbortSignal,
    beforeLockdown?: (name: string) => Promise<void>,
  ): Promise<GoldenResult> {
    signal?.throwIfAborted();
    await this.assertCurrent();
    const { archive, digest } = this.runtime!;
    signal?.throwIfAborted();
    const spec = image.parse({ ...this.toolchain, ...input, runtimeDigest: digest });
    if (spec.setup) {
      checkCredentials(spec.setup);
      for (const field of [spec.setup.command, ...spec.setup.args]) assertGuestPaths(field);
    }
    const key = goldenKey(spec);
    for (;;) {
      const pending = this.building.get(key);
      if (!pending) break;
      if (pending.commit === spec.commit) return pending.work;
      await pending.work;
      signal?.throwIfAborted();
    }
    const project = typeof source === "function" ? { openBundle: source } : source;
    const work = this.prepare(spec, key, archive, project, signal, beforeLockdown)
      .finally(() => this.building.delete(key));
    this.building.set(key, { commit: spec.commit, work });
    return work;
  }

  private async prepare(
    spec: GoldenBuild, key: string, archive: Buffer, { openBundle, isAncestor }: ProjectSource, signal?: AbortSignal,
    beforeLockdown?: (name: string) => Promise<void>,
  ): Promise<GoldenResult> {
    const { ledger, gate, api, ownerLabel, launches } = this.host;
    const checkpoint = "golden-" + key.slice(0, 16);
    const { commit } = spec;
    const present = async (name: string) => (await api.listCheckpoints(name)).some(item => item.id === checkpoint);
    const cached = ledger.records().flatMap(({ name, owner, state, golden }) =>
      owner.kind === "golden" && owner.key === key && state === "live" && golden?.checkpoint === checkpoint
        ? [{ name, golden }] : []);
    cached.sort((a, b) => Number(a.golden.superseded ?? false) - Number(b.golden.superseded ?? false));
    for (const { name } of cached) launches.active.add(name);
    try {
      for (const { name, golden } of cached) {
        signal?.throwIfAborted();
        if (golden.commit !== commit && !await isAncestor?.(golden.commit)) continue;
        const source = await retrySprite(() => api.getSprite(name));
        if (!source) ledger.markDeleted(name);
        else {
          assertSpriteOwner(source, ownerLabel);
          if (await retrySprite(() => present(name))) {
            if (source.autoIdle) await retrySprite(() => api.updateSprite(name, { config: { auto_idle: false } }));
            if (!["stopped", "cold"].includes(source.status)) await retrySprite(() => api.stopSprite(name, { cold: true }), true);
            return { status: "ready", name, key, checkpoint, commit: golden.commit, user: golden.user };
          }
          ledger.retire(name, new Date().toISOString());
        }
      }
    } finally {
      for (const { name } of cached) launches.active.delete(name);
    }

    signal?.throwIfAborted();
    const reservation = gate.reserve({ kind: "golden", key });
    if (!reservation.admitted) return { status: "held", cause: reservation.cause, reason: reservation.detail };
    const { name } = reservation.record;
    launches.active.add(name);
    let step = "create";
    try {
      const labels = this.host.smoke ? [ownerLabel, "infinite-smoke"] : [ownerLabel];
      const source = await retrySprite(async () => {
        signal?.throwIfAborted();
        try {
          return await api.createSprite({ name, labels, autoIdle: false });
        } catch (error) {
          const existing = await api.getSprite(name);
          if (!existing) throw error;
          return existing;
        }
      });
      assertSpriteOwner(source, ownerLabel);
      step = "build";
      const user = await buildGolden(api, name, spec, archive, openBundle, signal, this.host.smoke ? beforeLockdown : undefined);
      signal?.throwIfAborted();
      step = "idle config";
      await retrySprite(() => api.updateSprite(name, { config: { auto_idle: false } }));
      step = "checkpoint";
      await retrySprite(async () => {
        try {
          await api.checkpoint(name, checkpoint);
        } catch (error) {
          if (!await present(name)) throw error;
        }
      }, true);
      step = "stop";
      await retrySprite(() => api.stopSprite(name, { cold: true }), true);
      step = "activation";
      const setupHash = createHash("sha256").update(JSON.stringify(spec.setup ? [spec.setup.command, ...spec.setup.args] : [])).digest("hex");
      const identity = { projectId: spec.projectId, setupHash, runtimeDigest: spec.runtimeDigest, recipeVersion };
      ledger.activateGolden(name, { commit, checkpoint, user: { ...user }, identity });
      return { status: "ready", name, key, checkpoint, commit, user };
    } catch (error) {
      if (ledger.get(name)?.state === "deleted") {
        const source = await retrySprite(() => api.getSprite(name));
        if (source) {
          assertSpriteOwner(source, ownerLabel);
          await retrySprite(() => api.deleteSprite(name));
        }
      } else ledger.retire(name, new Date().toISOString());
      if (error instanceof GoldenBuildError || error instanceof SpriteOwnershipError) throw error;
      throw new GoldenBuildError(step, error);
    } finally {
      launches.active.delete(name);
    }
  }
}
