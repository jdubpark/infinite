import { readFileSync } from "node:fs";
import { z } from "zod";
import { unseal, writeSealed } from "../vault.js";
import { HALT_ITEM_KINDS, HALT_RESULTS, type HaltOutcome } from "./rules.js";

export const HALT_FILE = "halt.sealed";
const HALT_SEAL_SCOPE = "halt";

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
export type HaltRecord = { version: 1; halts: HaltEntry[]; receipts: HaltReceipt[] };

export const MAX_RECEIPTS = 100;

const uuid = z.uuid();
const time = z.number().int();
const text = (max: number) => z.string().max(max);
const actorSchema = z.object({ deviceId: z.string().min(1).max(200), label: text(200) }).strict();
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
const receiptSchema = z.object({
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
const recordSchema: z.ZodType<HaltRecord> = z.object({
  version: z.literal(1),
  halts: z.array(entrySchema).max(10000),
  receipts: z.array(receiptSchema).max(MAX_RECEIPTS),
}).strict();

export type HaltRead = { state: "missing" } | { state: "readable"; record: HaltRecord } | { state: "unreadable" };

export function readHaltRecord(file: string, key: Buffer): HaltRead {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" }; }
  try {
    const parsed = recordSchema.safeParse(unseal<unknown>(key, HALT_SEAL_SCOPE, raw));
    return parsed.success ? { state: "readable", record: parsed.data } : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

export function writeHaltRecord(file: string, key: Buffer, record: HaltRecord): boolean {
  try {
    if (!recordSchema.safeParse(record).success) return false;
    writeSealed(file, key, HALT_SEAL_SCOPE, record);
    return true;
  } catch {
    return false;
  }
}

export const HALT_EPOCHS_FILE = "halt-epochs.sealed";
const HALT_EPOCHS_SEAL_SCOPE = "halt-epochs";

export type HaltEpochsChainRef = {
  instanceId: string;
  restoreEpoch: number;
  seq: number;
};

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

type HaltEpochsV1 = { version: 1; host: string; projects: Record<string, string> };

export type HaltEpochs = {
  version: 2;
  host: string;
  hostGen: number;
  projects: Record<string, string>;
  projectGens: Record<string, number>;
  revision?: number;
  chainRef?: HaltEpochsChainRef;
  recoveryRequired?: HaltEpochsRecoveryHold[];
};

const chainRefSchema: z.ZodType<HaltEpochsChainRef> = z.object({
  instanceId: z.string().min(1).max(200),
  restoreEpoch: z.number().int().min(0),
  seq: z.number().int().min(0),
}).strict();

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

const epochsV2Schema: z.ZodType<HaltEpochs> = z.object({
  version: z.literal(2),
  host: z.string().min(1).max(100),
  hostGen: z.number().int().min(1),
  projects: z.record(z.string().min(1).max(200), z.string().min(1).max(100)),
  projectGens: z.record(z.string().min(1).max(200), z.number().int().min(1)),
  revision: z.number().int().min(0).optional(),
  chainRef: chainRefSchema.optional(),
  recoveryRequired: z.array(recoveryHoldSchema).max(1000).optional(),
}).strict();

export type HaltEpochsRead =
  | { state: "missing" }
  | { state: "readable"; epochs: HaltEpochs; upgradedFromV1?: true }
  | { state: "unreadable" };

export function readHaltEpochs(file: string, key: Buffer): HaltEpochsRead {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" }; }
  try {
    const plain = unseal<unknown>(key, HALT_EPOCHS_SEAL_SCOPE, raw);
    const v2 = epochsV2Schema.safeParse(plain);
    if (v2.success) return { state: "readable", epochs: v2.data };
    const v1 = epochsV1Schema.safeParse(plain);
    if (v1.success) {
      const projectGens: Record<string, number> = {};
      for (const projectId of Object.keys(v1.data.projects)) projectGens[projectId] = 1;
      return {
        state: "readable",
        upgradedFromV1: true,
        epochs: {
          version: 2,
          host: v1.data.host,
          hostGen: 1,
          projects: { ...v1.data.projects },
          projectGens,
        },
      };
    }
    return { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

export function writeHaltEpochs(file: string, key: Buffer, epochs: HaltEpochs): boolean {
  try {
    if (!epochsV2Schema.safeParse(epochs).success) return false;
    writeSealed(file, key, HALT_EPOCHS_SEAL_SCOPE, epochs);
    return true;
  } catch {
    return false;
  }
}
