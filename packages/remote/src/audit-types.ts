export const AUDIT_ACTIONS = [
  "chain.genesis",
  "chain.resolved",
  "restore.declared",
  "restore.acknowledged",
  "witness.regression",
  "witness.lost-head",
  "halt.engage.intent",
  "halt.engage.applied",
  "halt.release.intent",
  "halt.release.applied",
  "halt.intent.abandoned",
  "halt.observed",
  "halt.reinstated",
  "halt.epochs.minted",
  "halt.epochs.observed",
  "halt.epochs.reminted",
  "permission.delivery.intent",
  "permission.delivery.receipt",
  "permission.delivery.refusal",
  "permission.delivery.uncertain",
  "permission.delivery.stale",
  "permission.delegation.intent",
  "permission.delegation.applied",
  "fuse.close",
  "delivery.publish.intent",
  "delivery.publish.result",
  "authority.advanced",
  "authority.rollback-detected",
  "sprite.retire.discard",
  "sprite.idle-breaker.cleared",
  "ci.signals.reset",
  "blackboard.entry.withdrawn",
  "device.enrolled",
  "device.upgraded-v2",
  "device.protocol-latched",
  "device.revoked",
  "device.enrollment-minted",
  "device.enrollment-aborted",
] as const;

export type AuditAction = typeof AUDIT_ACTIONS[number];

export const AUDIT_ACTOR_KINDS = [
  "device",
  "host",
  "permission-agent",
  "coordinator",
  "member",
  "operator",
] as const;
export type AuditActorKind = typeof AUDIT_ACTOR_KINDS[number];

export const AUDIT_OBJECT_KINDS = [
  "halt-scope",
  "permission-decision",
  "delegation",
  "fuse-scope",
  "run",
  "restore",
  "device",
  "authority-scope",
  "sprite",
  "project",
  "blackboard-entry",
] as const;
export type AuditObjectKind = typeof AUDIT_OBJECT_KINDS[number];

export const AUDIT_HOLD_REASONS = [
  "chain-unavailable",
  "chain-reconciling",
  "chain-lag",
  "chain-corrupt",
  "chain-missing",
  "halt-rollback",
  "halt-ahead-unverified",
  "halt-unreadable",
  "epoch-rollback",
  "epoch-unreadable",
  "witness-regression",
  "anchor-regression",
  "restore-unacknowledged",
  "unwitnessed-interval",
  "authority-rollback",
] as const;
export type AuditHoldReason = typeof AUDIT_HOLD_REASONS[number];

export type AuditGateState =
  | { state: "consistent" }
  | { state: "held"; reasons: AuditHoldReason[] };

export type AuditCapability = "permission-reuse" | "autonomous-release";

export type AuditCheckpoint = {
  version: 1;
  instanceId: string;
  restoreEpoch: number;
  seq: number;
  headHash: string;
  haltRevision: number;
  haltDigest: string;
  haltEpochRevision: number;
  haltEpochDigest: string;
  state: "consistent" | "held";
  recordedAt: string;
};

export type SignedCheckpoint = {
  checkpoint: AuditCheckpoint;
  signature: string;
  publicKey: string;
};

export type MeAudit = {
  version: 1;
  signed?: SignedCheckpoint;
  status: "consistent" | "held" | "reconciling" | "unavailable";
  holdReasons: AuditHoldReason[];
};

export type AuditProofRow = {
  seq: number;
  createdAt: string;
  action: AuditAction;
  actorRef?: string;
  objectRef?: string;
  detailDigest: string;
  prevHash?: string;
  hash: string;
};

export type AuditProofPage = {
  instanceId: string;
  restoreEpoch: number;
  rows: AuditProofRow[];
  head: { seq: number; hash: string };
  more: boolean;
};

export const WITNESS_ALARM_CODES = [
  "identity-changed",
  "instance-changed",
  "signature-invalid",
  "restore-epoch-regressed",
  "restore-unacknowledged",
  "seq-regressed",
  "head-diverged",
  "fork",
  "halt-reverted",
  "epoch-reverted",
  "halt-changed-without-chain-entry",
] as const;
export type WitnessAlarmCode = typeof WITNESS_ALARM_CODES[number];

export type WitnessAlarm = {
  code: WitnessAlarmCode;
  raisedAt: string;
  observed: SignedCheckpoint;
};

export type WitnessPendingProof = {
  mode: "advance" | "restore" | "restore-prefix" | "restore-tail" | "alarm-restore";
  targetRestoreEpoch: number;
  targetSeq: number;
  targetHeadHash: string;
  lastSeq: number;
  lastHash: string;
  sawHaltAction: boolean;
  sawEpochAction: boolean;
  restoreBaseSeq?: number;
  restoreBaseHash?: string;
  sawRestoreDeclared?: boolean;
  sawRestoreAck?: boolean;
  prefixMatched?: boolean;
};

export type WitnessRecord = {
  version: 1;
  connection: string;
  instanceId: string;
  publicKey: string;
  restoreEpoch: number;
  signed: SignedCheckpoint;
  seenAt: string;
  alarm?: WitnessAlarm;
  pendingProofFrom?: number;
  pendingProof?: WitnessPendingProof;
  pendingReports?: WitnessRequest[];
  restoreNotice?: { summary: RestoreCurrentSummary; lostRows: number };
};

export type WitnessRequest = {
  requestId: string;
  kind: "ack" | "regression" | "lost-head";
  seen: SignedCheckpoint;
  observed?: SignedCheckpoint;
  alarm?: WitnessAlarm;
};

export type RestoreDeclareRequest = {
  requestId: string;
  reason: string;
  seen?: SignedCheckpoint;
};

export type RestoreAckRequest = {
  requestId: string;
  restoreId: string;
  seen?: SignedCheckpoint;
  confirm: "restored-from-backup";
};

export type HoldsResolveRequest = {
  requestId: string;
  reasons: AuditHoldReason[];
  note?: string;
};

export type RestoreCurrentSummary = {
  instanceId: string;
  restoreId: string;
  reason: string;
  declaredAt: string;
  declaredBy: "operator" | "device";
  declaredSeq: number;
  priorRestoreEpoch: number;
  restoreEpoch: number;
  base: { seq: number; headHash: string };
  backupCheckpoint?: SignedCheckpoint;
  acknowledged?: {
    seq: number;
    at: string;
    lostRows: number;
    lostHead?: AuditCheckpoint;
  };
};

export type AuditStatusResponse = {
  state: "opening" | "chainUnavailable" | "verifying" | "reconciling" | "consistent" | "held";
  gate: AuditGateState;
  head?: { instanceId: string; restoreEpoch: number; seq: number; hash: string };
  checkpoint?: SignedCheckpoint;
  unwitnessed: {
    rows: number;
    seconds: number;
    maxSeconds: number;
    enforce: boolean;
    exceeded: boolean;
  };
  anchor: {
    configured: boolean;
    status: "unconfigured" | "healthy" | "unreachable" | "regression";
    lastAnchoredSeq?: number;
    lastAnchoredAt?: string;
    lastReceipt?: string;
  };
  witnesses: {
    deviceKey: string;
    restoreEpoch: number;
    seq: number;
    headHash: string;
    ackedAt: string;
  }[];
  restore?: RestoreCurrentSummary;
};
