import { createHmac, randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { SealedDirectorySyncError, unsealWith, writeSealed } from "../vault.js";
import { spriteUserSchema } from "./launch-spec.js";
import { SpriteHistory } from "./ledger-history.js";
import type { GoldenIdentity, SpriteIdlePolicy, SpriteOwner, SpriteRecord, SpriteWatchdogState } from "./types.js";

const SCOPE = "sprites";
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * Math.ceil(MAX_PAYLOAD_BYTES / 3) + 1024;
const TRANSITION_BYTES = 64;
const kindShort = { "team-member": "m", check: "c", golden: "g" } satisfies Record<SpriteOwner["kind"], string>;
const generatedSuffix = /^[mcg]-[0-9a-f]{32}$/;

export function spriteOwnerLabel(key: Buffer): string {
  return `infinite-owner-${createHmac("sha256", key).update("sprites-owner-label").digest("hex").slice(0, 24)}`;
}

export function isGeneratedSpriteName(prefix: string, name: string): boolean {
  return name.startsWith(prefix) && generatedSuffix.test(name.slice(prefix.length));
}

const ownerSchema: z.ZodType<SpriteOwner> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("team-member"), runId: z.string(), memberId: z.string() }),
  z.object({ kind: z.literal("check"), checkId: z.string(), runId: z.string().optional() }),
  z.object({ kind: z.literal("golden"), key: z.string() }),
]);
const time = z.iso.datetime({ offset: true });
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const goldenIdentity = z.strictObject({
  projectId: z.string().min(1), setupHash: digest, runtimeDigest: digest, recipeVersion: z.int().positive(),
});
const spriteName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const idlePolicySchema: z.ZodType<SpriteIdlePolicy> = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("off") }),
  z.strictObject({ mode: z.literal("suspend"), idleTimeoutMs: z.int().positive() }),
]);
const watchdogStateSchema: z.ZodType<SpriteWatchdogState> = z.strictObject({
  phase: z.enum(["unsupported", "active", "disconnected", "lease-expired-unconfirmed", "expired-confirmed"]),
  attempt: z.int().positive(),
  guestBoot: z.string().min(1).max(64).optional(),
  grantSeq: z.int().nonnegative(),
  disconnectBudgetMs: z.int().positive().optional(),
  inactivityBudgetMs: z.int().positive().optional(),
  disconnectedAt: time.optional(),
  advisoryExpiryAt: time.optional(),
  lastTransportAt: time.optional(),
  expiredCause: z.enum(["disconnect", "inactivity"]).optional(),
  expiredElapsedMs: z.int().nonnegative().optional(),
  confirmedAt: time.optional(),
});
const recordSchema: z.ZodType<SpriteRecord> = z.strictObject({
  name: spriteName,
  owner: ownerSchema,
  state: z.enum(["creating", "live", "retiring", "deleted"]),
  createdAt: time,
  updatedAt: time,
  retireAfter: time.optional(),
  deletedAt: time.refine(value => Number.isFinite(Date.parse(value))).optional(),
  golden: z.strictObject({
    commit: z.string(), checkpoint: z.string(), user: spriteUserSchema, identity: goldenIdentity.optional(), superseded: z.boolean().optional(),
  }).optional(),
  source: z.string().optional(),
  idlePolicy: idlePolicySchema.optional(),
  watchdog: watchdogStateSchema.optional(),
}).refine(record => (record.deletedAt !== undefined) === (record.state === "deleted") && (
  record.state === "retiring" ? record.retireAfter !== undefined : record.state === "deleted" || record.retireAfter === undefined
));
const recordsSchema = z.array(recordSchema).refine(
  records => new Set(records.map(record => record.name)).size === records.length,
);
const ledgerSchema = z.strictObject({ version: z.literal(1), records: recordsSchema });
const historySchema = ledgerSchema.extend({ order: z.array(spriteName) });

function readRecords(file: string, key: Buffer, scope: string): { records: SpriteRecord[]; order?: string[] } {
  const info = lstatSync(file, { throwIfNoEntry: false });
  const active = scope === SCOPE;
  if (!info && active) return { records: [] };
  if (!info?.isFile() || info.size > (active ? MAX_FILE_BYTES : 2 * MAX_FILE_BYTES) ||
      (active ? (info.mode & 0o077) !== 0 : (info.mode & 0o7777) !== 0o600))
    throw new Error("Sprite ledger failed file safety checks");
  const schema = active ? ledgerSchema : historySchema;
  const ledger = unsealWith(key, scope, readFileSync(file, "utf8"), value => schema.parse(value));
  if (Buffer.byteLength(JSON.stringify({ version: 1, records: ledger.records })) > MAX_PAYLOAD_BYTES)
    throw new Error("Sprite ledger exceeds its size limit");
  return ledger;
}

export class SpriteLedger {
  private readonly file: string;
  private readonly history: SpriteHistory;
  private entries = new Map<string, SpriteRecord>();
  private pendingSync = false;
  private readonly tracer: ConformanceTracer;

  constructor(
    stateDir: string,
    private readonly key: Buffer,
    private readonly namePrefix: string,
    private readonly now: () => number = Date.now,
    tracer: ConformanceTracer = NOOP_TRACER,
  ) {
    this.file = join(stateDir, "sprites.sealed");
    this.tracer = tracer;
    let records: SpriteRecord[];
    try {
      records = readRecords(this.file, key, SCOPE).records;
      for (const record of records) if (record.state !== "deleted") this.entries.set(record.name, record);
      this.history = new SpriteHistory(stateDir, key, MAX_PAYLOAD_BYTES, readRecords);
    } catch (error) {
      throw new Error("Sprite ledger is unreadable", { cause: error });
    }
    const at = this.now();
    this.history.prune(at);
    if (this.entries.size !== records.length) {
      this.history.migrate(records, at);
      this.pendingSync = true;
      this.commit(at);
    }
  }

  begin(owner: SpriteOwner): SpriteRecord {
    let name: string;
    do {
      name = `${this.namePrefix}${kindShort[owner.kind]}-${randomBytes(16).toString("hex")}`;
    } while (this.entries.has(name) || this.history.get(name));
    const now = this.now();
    const at = new Date(now).toISOString();
    const record: SpriteRecord = { name, owner: ownerSchema.parse(owner), state: "creating", createdAt: at, updatedAt: at };
    this.commit(now, record);
    return structuredClone(record);
  }

  markLive(name: string): void {
    const record = this.entries.get(name);
    const now = this.now();
    if (record?.state !== "creating" && record?.state !== "live") {
      this.commit(now);
      throw new Error("The Sprite reservation is no longer pending");
    }
    this.commit(now, record.state === "creating" ? { ...record, state: "live", updatedAt: new Date(now).toISOString() } : undefined);
  }

  activateGolden(name: string, golden: NonNullable<SpriteRecord["golden"]> & { identity: GoldenIdentity }): void {
    const record = this.entries.get(name);
    if (record?.owner.kind !== "golden" || (record.state !== "creating" && record.state !== "live"))
      throw new Error("The golden Sprite reservation is no longer pending");
    const now = this.now();
    if (record.golden) return this.commit(now);
    const updatedAt = new Date(now).toISOString();
    const identity = goldenIdentity.parse(golden.identity);
    const conflicts = (other: SpriteRecord) => {
      if (other.state !== "live" || !other.golden || other.golden.superseded) return false;
      const prior = other.golden.identity;
      return !prior || prior.runtimeDigest !== identity.runtimeDigest || prior.recipeVersion !== identity.recipeVersion ||
        (prior.projectId === identity.projectId && prior.setupHash === identity.setupHash);
    };
    const reservations = [...this.entries.values()];
    const index = reservations.indexOf(record);
    const superseded = reservations.slice(index + 1).some(conflicts);
    const older = superseded ? [] : reservations.slice(0, index).filter(conflicts);
    this.commit(now, { ...record, updatedAt, state: "live", golden: { ...structuredClone(golden), superseded } },
      ...older.map(other => ({ ...other, updatedAt, golden: { ...other.golden!, superseded: true } })));
  }

  bindSource(name: string, source: string): void {
    const record = this.entries.get(name);
    const image = this.entries.get(source);
    if (!record || (record.owner.kind !== "team-member" && record.owner.kind !== "check") || record.state !== "creating" ||
        !image?.golden || image.state !== "live")
      throw new Error("The Sprite reservation has no live golden source");
    this.commit(this.now(), { ...record, source });
  }

  setIdlePolicy(name: string, idlePolicy: SpriteIdlePolicy): void {
    const record = this.entries.get(name);
    if (!record || record.state === "deleted") return;
    const now = this.now();
    this.commit(now, { ...record, idlePolicy: idlePolicySchema.parse(idlePolicy), updatedAt: new Date(now).toISOString() });
  }

  setWatchdog(name: string, watchdog: SpriteWatchdogState): void {
    const record = this.entries.get(name);
    if (!record || record.state === "deleted") return;
    const now = this.now();
    this.commit(now, { ...record, watchdog: watchdogStateSchema.parse(watchdog), updatedAt: new Date(now).toISOString() });
  }

  retire(name: string, retireAfter: string): void {
    const record = this.entries.get(name);
    const now = this.now();
    this.commit(now, record?.state === "creating" || record?.state === "live" ? {
      ...record, state: "retiring", retireAfter: new Date(time.parse(retireAfter)).toISOString(), updatedAt: new Date(now).toISOString(),
    } : undefined);
  }

  markDeleted(name: string): void {
    const record = this.entries.get(name);
    const now = this.now();
    const at = new Date(now).toISOString();
    const deleting = Boolean(record && record.state !== "deleted");
    this.commit(now, deleting ? { ...record!, state: "deleted", updatedAt: at, deletedAt: at } : undefined);
    if (deleting && record!.owner.kind === "team-member") {
      if (this.tracer.enabled) {
        this.tracer.record("sprite-substrate", name, "ledger.deleted", {
          spriteName: name,
          runId: record!.owner.runId,
          memberId: record!.owner.memberId,
        });
      }
    }
  }

  get(name: string): SpriteRecord | undefined {
    const record = this.entries.get(name) ?? this.history.get(name);
    return record && structuredClone(record);
  }

  activeRecords(): SpriteRecord[] {
    return structuredClone([...this.entries.values()]);
  }

  records(): SpriteRecord[] {
    return structuredClone(this.history.reservationOrder(this.entries));
  }

  static lookup(stateDir: string, key: Buffer, name: string): SpriteRecord | undefined {
    try {
      const { records } = readRecords(join(stateDir, "sprites.sealed"), key, SCOPE);
      return records.find(row => row.name === name) ?? SpriteHistory.lookup(stateDir, key, name, readRecords);
    } catch (error) {
      throw new Error("Sprite ledger is unreadable", { cause: error });
    }
  }

  private commit(now: number, record?: SpriteRecord, ...others: SpriteRecord[]): void {
    this.history.prune(now);
    if (!record && !this.pendingSync) return;
    const entries = new Map(this.entries);
    if (record?.state === "deleted") entries.delete(record.name);
    else if (record) entries.set(record.name, record);
    for (const entry of others) entries.set(entry.name, entry);

    const ledger = { version: 1, records: [...entries.values()] };
    const reserve = ledger.records.reduce((bytes, entry) => bytes + TRANSITION_BYTES * (entry.state === "retiring" ? 1 : 2), 0);
    if (Buffer.byteLength(JSON.stringify(ledger)) + reserve > MAX_PAYLOAD_BYTES) throw new Error("Sprite ledger exceeds its size limit");
    if (record?.state === "deleted") this.history.add(record, this.entries.keys());
    try {
      writeSealed(this.file, this.key, SCOPE, ledger);
    } catch (error) {
      if (error instanceof SealedDirectorySyncError) {
        this.entries = entries;
        this.pendingSync = true;
      }
      throw error;
    }
    this.entries = entries;
    this.pendingSync = false;
  }
}
