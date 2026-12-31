import { readFileSync } from "node:fs";
import { computeHaltDigest, computeHaltEpochDigest } from "@infinite/remote";
import { z } from "zod";
import { unseal, writeSealed } from "../vault.js";
import { HALT_ITEM_KINDS, HALT_RESULTS, type HaltOutcome } from "./rules.js";

export const HALT_FILE = "halt.sealed";
const HALT_SEAL_SCOPE = "halt";

export type ChainRef = { instanceId: string; restoreEpoch: number; seq: number };

export type HaltActor = { deviceId: string; label: string };
type HaltEntryBase = {
  haltId: string;
  at: number;
  reason?: string;
  requestId: string;
  by: HaltActor;
  settled: boolean;
};
export type HaltEntry =
  | (HaltEntryBase & { scope: "host"; projectId?: undefined })
  | (HaltEntryBase & { scope: "project"; projectId: string });
export type HaltReceipt = {
  requestId: string;
  action: "engage" | "release";
  fingerprint: string;
  haltId?: string;
  changed: boolean;
  keepPaused?: boolean;
  at: number;
  by: HaltActor;
  settled: boolean;
  outcomes: HaltOutcome[];
};
export type HaltReceiptV2 = HaltReceipt & { revision?: number; audit?: "recorded" | "deferred" };
export type HaltRecordV1 = { version: 1; halts: HaltEntry[]; receipts: HaltReceipt[] };
export type HaltRecordV2 = {
  version: 2;
  revision: number;
  chainRef?: ChainRef;
  halts: HaltEntry[];
  receipts: HaltReceiptV2[];
};
export type HaltRecord = HaltRecordV2;

export const MAX_RECEIPTS = 100;
const MAX_STORED_RECEIPTS = 10_000;

export function trimHaltReceipts(receipts: readonly HaltReceiptV2[]): HaltReceiptV2[] {
  let settledCount = 0;
  const keep = new Uint8Array(receipts.length);
  for (let i = receipts.length - 1; i >= 0; i--) {
    if (!receipts[i]!.settled) {
      keep[i] = 1;
    } else if (settledCount < MAX_RECEIPTS) {
      keep[i] = 1;
      settledCount += 1;
    }
  }
  const out: HaltReceiptV2[] = [];
  for (let i = 0; i < receipts.length; i++) {
    if (keep[i]) out.push(receipts[i]!);
  }
  return out;
}

const uuid = z.uuid();
const lowerUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const time = z.number().int();
const text = (max: number) => z.string().max(max);
const actorSchema = z.object({ deviceId: z.string().min(1).max(200), label: text(200) }).strict();
const chainRefSchema: z.ZodType<ChainRef> = z.object({
  instanceId: lowerUuid,
  restoreEpoch: z.number().int().min(0),
  seq: z.number().int().min(1),
}).strict();
const entryBase = {
  haltId: uuid,
  at: time,
  reason: text(500).optional(),
  requestId: uuid,
  by: actorSchema,
  settled: z.boolean(),
};
const entrySchema = z.discriminatedUnion("scope", [
  z.object({ ...entryBase, scope: z.literal("host"), projectId: z.undefined().optional() }).strict(),
  z.object({ ...entryBase, scope: z.literal("project"), projectId: z.string().min(1) }).strict(),
]);
const outcomeSchema = z.object({
  kind: z.enum(HALT_ITEM_KINDS),
  id: text(200),
  title: text(500),
  result: z.enum(HALT_RESULTS),
  reason: text(4000).optional(),
}).strict();
const receiptV1Schema = z.object({
  requestId: uuid,
  action: z.enum(["engage", "release"]),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  haltId: uuid.optional(),
  changed: z.boolean(),
  keepPaused: z.boolean().optional(),
  at: time,
  by: actorSchema,
  settled: z.boolean(),
  outcomes: z.array(outcomeSchema).max(5000),
}).strict();
const receiptV2Schema = receiptV1Schema.extend({
  revision: z.number().int().min(0).optional(),
  audit: z.enum(["recorded", "deferred"]).optional(),
}).strict();
const recordV1Schema: z.ZodType<HaltRecordV1> = z.object({
  version: z.literal(1),
  halts: z.array(entrySchema).max(10000),
  receipts: z.array(receiptV1Schema).max(MAX_RECEIPTS),
}).strict();
const recordV2Schema: z.ZodType<HaltRecordV2> = z.object({
  version: z.literal(2),
  revision: z.number().int().min(0),
  chainRef: chainRefSchema.optional(),
  halts: z.array(entrySchema).max(10000),
  receipts: z.array(receiptV2Schema).max(MAX_STORED_RECEIPTS),
}).strict();
const anyRecordSchema = z.union([recordV2Schema, recordV1Schema]);

export function emptyHaltRecord(): HaltRecordV2 {
  return { version: 2, revision: 0, halts: [], receipts: [] };
}

export function normalizeHaltRecord(record: HaltRecordV1 | HaltRecordV2): HaltRecordV2 {
  if (record.version === 2) return record;
  return { version: 2, revision: 0, halts: record.halts, receipts: record.receipts };
}

export function haltRecordDigest(record: Pick<HaltRecordV2, "revision" | "halts">): string {
  return computeHaltDigest(record.revision, record.halts);
}

export type HaltRead =
  | { state: "missing" }
  | { state: "readable"; record: HaltRecordV2; rawVersion: 1 | 2 }
  | { state: "unreadable" };

export function readHaltRecord(file: string, key: Buffer): HaltRead {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" }; }
  try {
    const parsed = anyRecordSchema.safeParse(unseal<unknown>(key, HALT_SEAL_SCOPE, raw));
    if (!parsed.success) return { state: "unreadable" };
    return {
      state: "readable",
      record: normalizeHaltRecord(parsed.data),
      rawVersion: parsed.data.version,
    };
  } catch {
    return { state: "unreadable" };
  }
}

export function writeHaltRecord(file: string, key: Buffer, record: HaltRecordV1 | HaltRecordV2): boolean {
  try {
    const normalized = normalizeHaltRecord(record);
    if (!recordV2Schema.safeParse(normalized).success) return false;
    writeSealed(file, key, HALT_SEAL_SCOPE, normalized);
    return true;
  } catch {
    return false;
  }
}

export const HALT_EPOCHS_FILE = "halt-epochs.sealed";
const HALT_EPOCHS_SEAL_SCOPE = "halt-epochs";
export type HaltEpochsChainRef = ChainRef;

export type HaltEpochsRecoveryHold = {
  kind:
    | "host-halt"
    | "project-halt"
    | "enrollment"
    | "context-self"
    | "context-link"
    | "context-graph"
    | "delegation"
    | "audience-slack"
    | "connector"
    | "device-auth";
  scopeId: string;
  sealedGeneration: number;
  ledgerGeneration: number;
  detectedAt: string;
};

export type HaltEpochsV1 = { version: 1; host: string; projects: Record<string, string> };
export type HaltEpochsV2 = {
  version: 2;
  revision: number;
  chainRef?: ChainRef;
  host: string;
  hostGen: number;
  projects: Record<string, string>;
  projectGens: Record<string, number>;
  recoveryRequired?: HaltEpochsRecoveryHold[];
};
export type HaltEpochs = HaltEpochsV2;

const recoveryHoldSchema: z.ZodType<HaltEpochsRecoveryHold> = z.object({
  kind: z.enum([
    "host-halt",
    "project-halt",
    "enrollment",
    "context-self",
    "context-link",
    "context-graph",
    "delegation",
    "audience-slack",
    "connector",
    "device-auth",
  ]),
  scopeId: z.string().min(1).max(200),
  sealedGeneration: z.number().int().min(0),
  ledgerGeneration: z.number().int().min(1),
  detectedAt: z.string().min(1).max(64),
}).strict();
const epochsV1Schema: z.ZodType<HaltEpochsV1> = z.object({
  version: z.literal(1),
  host: z.string().min(1).max(100),
  projects: z.record(z.string().min(1).max(200), z.string().min(1).max(100)),
}).strict();
const epochsV2Schema: z.ZodType<HaltEpochsV2> = z.object({
  version: z.literal(2),
  revision: z.number().int().min(0).default(0),
  chainRef: chainRefSchema.optional(),
  host: z.string().min(1).max(100),
  hostGen: z.number().int().min(1),
  projects: z.record(z.string().min(1).max(200), z.string().min(1).max(100)),
  projectGens: z.record(z.string().min(1).max(200), z.number().int().min(1)),
  recoveryRequired: z.array(recoveryHoldSchema).max(1000).optional(),
}).strict();
const anyEpochsSchema = z.union([epochsV2Schema, epochsV1Schema]);

export function normalizeHaltEpochs(epochs: HaltEpochsV1 | HaltEpochsV2): HaltEpochsV2 {
  if (epochs.version === 2) {
    return {
      ...epochs,
      revision: epochs.revision ?? 0,
    };
  }
  const projectGens: Record<string, number> = {};
  for (const projectId of Object.keys(epochs.projects)) projectGens[projectId] = 1;
  return {
    version: 2,
    revision: 0,
    host: epochs.host,
    hostGen: 1,
    projects: { ...epochs.projects },
    projectGens,
  };
}

export function haltEpochsDigest(epochs: Pick<HaltEpochsV2, "revision" | "host" | "hostGen" | "projects" | "projectGens">): string {
  return computeHaltEpochDigest(epochs);
}

export type HaltEpochsRead =
  | { state: "missing" }
  | { state: "readable"; epochs: HaltEpochsV2; rawVersion: 1 | 2; upgradedFromV1?: true }
  | { state: "unreadable" };

export function readHaltEpochs(file: string, key: Buffer): HaltEpochsRead {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" }; }
  try {
    const parsed = anyEpochsSchema.safeParse(unseal<unknown>(key, HALT_EPOCHS_SEAL_SCOPE, raw));
    if (!parsed.success) return { state: "unreadable" };
    return {
      state: "readable",
      epochs: normalizeHaltEpochs(parsed.data),
      rawVersion: parsed.data.version,
      ...(parsed.data.version === 1 ? { upgradedFromV1: true as const } : {}),
    };
  } catch {
    return { state: "unreadable" };
  }
}

export function writeHaltEpochs(file: string, key: Buffer, epochs: HaltEpochsV1 | HaltEpochsV2): boolean {
  try {
    const normalized = normalizeHaltEpochs(epochs);
    if (!epochsV2Schema.safeParse(normalized).success) return false;
    writeSealed(file, key, HALT_EPOCHS_SEAL_SCOPE, normalized);
    return true;
  } catch {
    return false;
  }
}
