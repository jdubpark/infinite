import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unsealWith, writeSealed } from "../vault.js";
import { spriteLaunchSpecSchema, spriteStartedSchema } from "./launch-spec.js";
import { commitId, seedSchema } from "./seed.js";

const owner = z.strictObject({
  kind: z.literal("team-member"), runId: z.string().min(1),
  memberId: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/),
});
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const identity = { name, owner };
export const launchRequestSchema = z.strictObject({
  owner, source: name, seed: seedSchema, spec: spriteLaunchSpecSchema, context: z.json(),
});
const pending = launchRequestSchema.extend({
  name, phase: z.enum(["reserved", "forked", "seeded", "written"]),
  goldenCommit: commitId, checkpoint: z.string().regex(/^golden-[0-9a-f]{16}$/),
});
const started = z.strictObject({ ...identity, phase: z.literal("started"), record: spriteStartedSchema });
const failed = z.strictObject({
  ...identity, phase: z.literal("failed"), reason: z.string().min(1),
  cleanup: z.enum(["retire", "delete", "service", "none"]),
});
const operation = z.discriminatedUnion("phase", [pending, started, failed]);
const envelope = z.strictObject({ version: z.literal(1), operation });
export type LaunchRequest = z.infer<typeof launchRequestSchema>;
export type PendingLaunch = z.infer<typeof pending>;
export type LaunchOperation = z.infer<typeof operation>;
export type LaunchOwner = z.infer<typeof owner>;

export function launchId(member: LaunchOwner): string {
  return createHash("sha256").update(JSON.stringify([member.runId, member.memberId])).digest("hex");
}

export class SpriteLaunchStore {
  private readonly dir: string;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.dir = join(stateDir, "sprite-launches");
  }

  get(member: LaunchOwner): LaunchOperation | undefined {
    return this.read(launchId(member));
  }

  all(): LaunchOperation[] {
    let files: string[];
    try { files = readdirSync(this.dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Cannot read Sprite launch directory");
    }
    return files.filter(file => /^[a-f0-9]{64}\.sealed$/.test(file)).map(file => {
      const result = this.read(file.slice(0, 64));
      if (!result) throw new Error("Missing Sprite launch record");
      return result;
    });
  }

  save(value: LaunchOperation): void {
    const id = launchId(value.owner);
    const checked = envelope.safeParse({ version: 1, operation: value });
    if (!checked.success) throw new Error("Invalid Sprite launch record");
    writeSealed(join(this.dir, id + ".sealed"), this.key, "sprite-launch:" + id, checked.data);
  }

  private read(id: string): LaunchOperation | undefined {
    const file = join(this.dir, id + ".sealed");
    try {
      const info = lstatSync(file);
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error();
      const value = unsealWith(this.key, "sprite-launch:" + id, readFileSync(file, "utf8"), data => envelope.parse(data));
      if (launchId(value.operation.owner) !== id) throw new Error();
      return value.operation;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error("Unreadable Sprite launch record");
    }
  }
}
