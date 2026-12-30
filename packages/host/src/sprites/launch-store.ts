import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isValidPersistedProvenance, type PersistedProvenanceState } from "../authority/provenance.js";
import { isValidAuthorityStamp, type AuthorityStamp } from "../authority/types.js";
import { unseal, writeSealed } from "../vault.js";
import { launchWatchdogSchema, spriteLaunchSpecSchema, spriteStartedSchema } from "./launch-spec.js";
import type { SpriteLedger } from "./ledger.js";
import { commitId, seedSchema } from "./seed.js";

const owner = z.strictObject({
  kind: z.literal("team-member"), runId: z.string().min(1),
  memberId: z.string().regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/),
});
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const identity = { name, owner };
const authorityStampSchema: z.ZodType<AuthorityStamp> = z.custom<AuthorityStamp>(isValidAuthorityStamp);
const provenanceSchema: z.ZodType<PersistedProvenanceState> = z.custom<PersistedProvenanceState>(isValidPersistedProvenance);
export const launchIdlePolicySchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("off") }),
  z.strictObject({ mode: z.literal("suspend"), idleTimeoutMs: z.int().positive() }),
]);

export const launchRequestSchema = z.strictObject({
  owner, source: name, seed: seedSchema, spec: spriteLaunchSpecSchema, context: z.json(),
  idlePolicy: launchIdlePolicySchema.optional(),
  authorityStamp: authorityStampSchema.optional(),
  provenance: provenanceSchema.optional(),
});
const pending = launchRequestSchema.extend({
  name, phase: z.enum(["reserved", "forked", "seeded", "written"]),
  goldenCommit: commitId, checkpoint: z.string().regex(/^golden-[0-9a-f]{16}$/),
  linkVersion: z.union([z.literal(2), z.literal(3)]).optional(),
});
const started = z.strictObject({
  ...identity,
  phase: z.literal("started"),
  record: spriteStartedSchema,
  linkVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  provider: z.enum(["claude", "antigravity", "codex"]).optional(),
  watchdog: launchWatchdogSchema.optional(),
});
const failed = z.strictObject({
  ...identity, phase: z.literal("failed"), reason: z.string().min(1),
  cleanup: z.enum(["retire", "delete", "service", "none"]),
});
const operation = z.discriminatedUnion("phase", [pending, started, failed]);
const envelope = z.strictObject({ version: z.literal(1), operation });
const legacy = envelope.extend({ operation: pending.extend({ spec: z.json() }) });
const retentionMs = 40 * 24 * 60 * 60_000;
export type LaunchRequest = z.infer<typeof launchRequestSchema>;
export type PendingLaunch = z.infer<typeof pending>;
export type LaunchOperation = z.infer<typeof operation>;
export type LaunchOwner = z.infer<typeof owner>;

export function launchId(member: LaunchOwner): string {
  return createHash("sha256").update(JSON.stringify([member.runId, member.memberId])).digest("hex");
}

export class SpriteLaunchStore {
  private readonly dir: string;
  private alertPending = false;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.dir = join(stateDir, "sprite-launches");
  }

  get(member: LaunchOwner): LaunchOperation | undefined {
    this.checkDirectory();
    const operation = this.read(launchId(member));
    if (operation === "quarantined") throw new Error("Unreadable Sprite launch record is quarantined");
    return operation;
  }

  quarantined(member: LaunchOwner): boolean {
    return !!lstatSync(join(this.dir, launchId(member) + ".quarantined"), { throwIfNoEntry: false });
  }

  takeQuarantineAlert(): boolean {
    const pending = this.alertPending;
    this.alertPending = false;
    return pending;
  }

  private checkDirectory() {
    const info = lstatSync(this.dir, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.uid !== process.geteuid!() || (info.mode & 0o077))) {
      throw new Error("Expected a private Sprite launch directory");
    }
  }

  all(): LaunchOperation[] {
    this.checkDirectory();
    let files: string[];
    try { files = readdirSync(this.dir); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("Cannot read Sprite launch directory");
    }
    return files.filter(file => /^[a-f0-9]{64}\.sealed$/.test(file)).flatMap(file => {
      const result = this.read(file.slice(0, 64));
      if (!result) throw new Error("Missing Sprite launch record");
      return result === "quarantined" ? [] : [result];
    });
  }

  recoverable(ledger: SpriteLedger): LaunchOperation[] {
    const cutoff = Date.now() - retentionMs;
    return this.all().filter(op => {
      if (op.phase !== "started" && !(op.phase === "failed" && op.cleanup === "none")) return true;
      const record = ledger.get(op.name);
      if (record && (!record.deletedAt || Date.parse(record.deletedAt) >= cutoff)) return false;
      const path = join(this.dir, launchId(op.owner) + ".sealed");
      try {
        if (lstatSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        console.warn("The host could not prune an old Sprite launch record.");
      }
      return false;
    });
  }

  save(value: LaunchOperation): void {
    this.checkDirectory();
    if (this.quarantined(value.owner)) throw new Error("Cannot replace a quarantined Sprite launch record");
    const id = launchId(value.owner);
    const checked = envelope.safeParse({ version: 1, operation: value });
    if (!checked.success) throw new Error("Invalid Sprite launch record");
    writeSealed(join(this.dir, id + ".sealed"), this.key, "sprite-launch:" + id, checked.data);
  }

  private read(id: string): LaunchOperation | "quarantined" | undefined {
    const file = join(this.dir, id + ".sealed");
    const quarantine = join(this.dir, id + ".quarantined");
    if (lstatSync(quarantine, { throwIfNoEntry: false })) return "quarantined";
    let failure: LaunchOperation;
    try {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info) return undefined;
      if (!info.isFile() || info.uid !== process.geteuid!() || (info.mode & 0o7777) !== 0o600) throw new Error();
      const data = unseal<unknown>(this.key, "sprite-launch:" + id, readFileSync(file, "utf8"));
      const value = envelope.safeParse(data);
      if (value.success) {
        if (launchId(value.data.operation.owner) !== id) throw new Error();
        return value.data.operation;
      }
      const { operation } = legacy.parse(data);
      if (launchId(operation.owner) !== id) throw new Error();
      failure = {
        phase: "failed", owner: operation.owner, name: operation.name,
        reason: "The saved Sprite launch spec is no longer supported",
        cleanup: operation.phase === "written" ? "service" : "retire",
      };
    } catch {
      renameSync(file, quarantine);
      this.alertPending = true;
      const dir = openSync(this.dir, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
      return "quarantined";
    }
    this.save(failure);
    return failure;
  }
}
