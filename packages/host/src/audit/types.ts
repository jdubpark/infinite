import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  AUDIT_HOLD_REASONS,
  WITNESS_ALARM_CODES,
  type AuditAction,
  type AuditActorKind,
  type AuditCapability,
  type AuditCheckpoint,
  type AuditGateState,
  type AuditHoldReason,
  type AuditObjectKind,
  type AuditProofPage,
  type AuditProofRow,
  type AuditStatusResponse,
  type HoldsResolveRequest,
  type MeAudit,
  type RestoreAckRequest,
  type RestoreCurrentSummary,
  type RestoreDeclareRequest,
  type SignedCheckpoint,
  type WitnessAlarm,
  type WitnessRecord,
  type WitnessRequest,
} from "@infinite/remote";
import type { ChainRef, HaltEntry, HaltEpochsV2 } from "../halt/record.js";

export type {
  AuditAction,
  AuditActorKind,
  AuditCapability,
  AuditCheckpoint,
  AuditGateState,
  AuditHoldReason,
  AuditObjectKind,
  AuditProofPage,
  AuditProofRow,
  AuditStatusResponse,
  HoldsResolveRequest,
  MeAudit,
  RestoreAckRequest,
  RestoreCurrentSummary,
  RestoreDeclareRequest,
  SignedCheckpoint,
  WitnessAlarm,
  WitnessRecord,
  WitnessRequest,
};

export type AuditStateName =
  | "opening"
  | "chainUnavailable"
  | "verifying"
  | "reconciling"
  | "consistent"
  | "held";

export type HaltSide = {
  haltRevision: number;
  haltDigest: string;
  haltEpochRevision: number;
  haltEpochDigest: string;
};

export type HaltTransitionDetail = {
  v: 1;
  requestId: string;
  kind: "engage" | "release" | "reinstate" | "observe" | "abandon" | "epochs" | "genesis-chunk" | "snapshot-chunk";
  target?: { scope: "host" } | { scope: "project"; projectId: string };
  entry?: HaltEntry;
  halts?: HaltEntry[];
  epochs?: HaltEpochsV2;
  epochGens?: { hostGen: number; projectGens: Record<string, number> };
  chunkIndex?: number;
  intentSeq?: number;
  from: HaltSide;
  to: HaltSide;
  reason?: "missing" | "rollback" | "restore" | "crash" | "deferred" | "resolved";
};

export interface AuditGate {
  state(): AuditGateState;
  allows(capability: AuditCapability): boolean;
}

export interface HaltAudit {
  intent(transition: HaltTransitionDetail): { recorded: true; seq: number; chainRef?: ChainRef } | { recorded: false };
  applied(transition: HaltTransitionDetail): { recorded: true; seq: number } | { recorded: false };
  gate: AuditGate;
  resolvePending?(): boolean;
  reconciling?(): boolean;
  chainUnavailable?(): boolean;
  noteChainLag?(): void;
  onTransitionCommitted?(): void;
  epochMinted?(transition: HaltTransitionDetail): { recorded: true; seq: number; chainRef?: ChainRef } | { recorded: false };
  lastChainRef?(): ChainRef | undefined;
  releaseApplied?(requestId: string): boolean;
}

export type AuditConfig = {
  witness?: {
    maxUnwitnessedSeconds?: number;
    enforce?: boolean;
  };
  anchor?: {
    command: string[];
    intervalSeconds?: number;
    maxEntries?: number;
    timeoutMs?: number;
  };
};

export const auditConfigSchema: z.ZodType<AuditConfig> = z.object({
  witness: z.object({
    maxUnwitnessedSeconds: z.number().int().min(60).max(86400 * 30).default(3600),
    enforce: z.boolean().default(false),
  }).strict().optional(),
  anchor: z.object({
    command: z.array(z.string().min(1).max(4096)).min(1).max(32)
      .refine(parts => isAbsolute(parts[0]!), "Audit anchor command must start with an absolute executable path"),
    intervalSeconds: z.number().int().min(10).max(86400).default(600),
    maxEntries: z.number().int().min(1).max(10000).default(64),
    timeoutMs: z.number().int().min(500).max(60000).default(10000),
  }).strict().optional(),
}).strict();

const lowerUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const auditTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
const b64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

export const auditCheckpointSchema: z.ZodType<AuditCheckpoint> = z.object({
  version: z.literal(1),
  instanceId: lowerUuid,
  restoreEpoch: z.number().int().min(0),
  seq: z.number().int().min(1),
  headHash: hex64,
  haltRevision: z.number().int().min(0),
  haltDigest: hex64,
  haltEpochRevision: z.number().int().min(0),
  haltEpochDigest: hex64,
  state: z.enum(["consistent", "held"]),
  recordedAt: auditTime,
}).strict();

export const signedCheckpointSchema: z.ZodType<SignedCheckpoint> = z.object({
  checkpoint: auditCheckpointSchema,
  signature: b64url.max(200),
  publicKey: b64url.max(200),
}).strict();

const witnessAlarmSchema: z.ZodType<WitnessAlarm> = z.object({
  code: z.enum(WITNESS_ALARM_CODES),
  raisedAt: z.string().min(1).max(64),
  observed: signedCheckpointSchema,
}).strict();

export const witnessRequestSchema: z.ZodType<WitnessRequest> = z.object({
  requestId: z.uuid(),
  kind: z.enum(["ack", "regression", "lost-head"]),
  seen: signedCheckpointSchema,
  observed: signedCheckpointSchema.optional(),
  alarm: witnessAlarmSchema.optional(),
}).strict();

export const restoreDeclareRequestSchema: z.ZodType<RestoreDeclareRequest> = z.object({
  requestId: z.uuid(),
  reason: z.string().trim().min(1).max(500),
  seen: signedCheckpointSchema.optional(),
}).strict();

export const restoreAckRequestSchema: z.ZodType<RestoreAckRequest> = z.object({
  requestId: z.uuid(),
  restoreId: z.uuid(),
  seen: signedCheckpointSchema.optional(),
  confirm: z.literal("restored-from-backup"),
}).strict();

export const holdsResolveRequestSchema: z.ZodType<HoldsResolveRequest> = z.object({
  requestId: z.uuid(),
  reasons: z.array(z.enum(AUDIT_HOLD_REASONS)).min(1).max(32),
  note: z.string().trim().min(1).max(500).optional(),
}).strict();

export const TRANSIENT_HOLD_REASONS: ReadonlySet<AuditHoldReason> = new Set([
  "chain-unavailable",
  "chain-reconciling",
  "chain-lag",
  "halt-unreadable",
  "epoch-unreadable",
  "unwitnessed-interval",
]);

export const CEREMONY_ONLY_HOLD_REASONS: ReadonlySet<AuditHoldReason> = new Set([
  "restore-unacknowledged",
  "authority-rollback",
]);
