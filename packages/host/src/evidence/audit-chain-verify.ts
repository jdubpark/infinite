import { createHmac, hash as cryptoHash } from "node:crypto";
import { computeHaltDigest, type AuditAction, type AuditActorKind, type AuditCheckpoint, type AuditHoldReason, type AuditObjectKind, type SignedCheckpoint } from "@infinite/remote";
import { canonicalJson } from "./crypto.js";
import type { EvidenceDb } from "./types.js";
import type { HaltEntry, HaltEpochsV2 } from "../halt/record.js";
import { CEREMONY_ONLY_HOLD_REASONS, type HaltSide, type HaltTransitionDetail } from "../audit/types.js";

const PREFIX_BUF = Buffer.from("infinite:audit:v1\0", "utf8");
const PAGE_SIZE = 10_000;
const EMPTY_HALT_DIGEST = computeHaltDigest(0, []);
const ZERO_HEX = "0".repeat(64);

export type RawAuditRow = {
  seq: number;
  hash_version: number;
  created_at: string;
  action: string;
  actor_ref: Uint8Array | null;
  object_ref: Uint8Array | null;
  detail_digest: Uint8Array;
  prev_hash: Uint8Array | null;
  hash: Uint8Array;
};

export type SealedAuditDetail = {
  actor?: { kind: AuditActorKind; id: string };
  object?: { kind: AuditObjectKind; id: string };
  detail: Record<string, unknown>;
};

export type PendingHaltIntent = {
  seq: number;
  action: "halt.engage.intent" | "halt.release.intent";
  detail: HaltTransitionDetail;
};

export type ChainRestoreView = {
  restoreId: string;
  declaredAt: string;
  reason: string;
  priorRestoreEpoch: number;
  restoreEpoch: number;
  base: { seq: number; headHash: string };
  declaredBy: "operator" | "device";
  declaredSeq: number;
  backupCheckpoint?: SignedCheckpoint;
  acknowledged?: {
    seq: number;
    at: string;
    deviceRef: string;
    lostRows: number;
    lostHead?: AuditCheckpoint;
  };
};

export type ChainDelegationView = {
  lastDigest?: string;
  pendingIntent?: { seq: number; requestId: string; fromDigest: string; toDigest: string };
};

export type ChainHaltView = {
  side: HaltSide;
  halts: HaltEntry[];
  epochs?: HaltEpochsV2;
  maxHostGen: number;
  maxProjectGens: Record<string, number>;
  pendingIntent?: PendingHaltIntent;
  restore?: ChainRestoreView;
  unresolvedHolds: Set<AuditHoldReason>;
  appliedReleaseRequestIds: Set<string>;
  repairedFrom?: { instanceId: string; restoreEpoch: number; seq: number; headHash: string; reason: string };
  delegation: ChainDelegationView;
};

export type AuditVerification =
  | {
      ok: true;
      empty: true;
      restoreEpoch: number;
      halt: ChainHaltView;
    }
  | {
      ok: true;
      empty: false;
      instanceId: string;
      restoreEpoch: number;
      head: { seq: number; hash: string };
      halt: ChainHaltView;
    }
  | {
      ok: false;
      failure: "gap" | "linkage" | "hash" | "detail" | "unreadable";
      seq: number;
    };

export function emptyChainHaltView(): ChainHaltView {
  return {
    side: {
      haltRevision: 0,
      haltDigest: EMPTY_HALT_DIGEST,
      haltEpochRevision: 0,
      haltEpochDigest: ZERO_HEX,
    },
    halts: [],
    maxHostGen: 1,
    maxProjectGens: {},
    unresolvedHolds: new Set(),
    appliedReleaseRequestIds: new Set(),
    delegation: {},
  };
}

export function isNonShreddableAction(action: string): boolean {
  return action.startsWith("halt.")
    || action.startsWith("chain.")
    || action.startsWith("restore.")
    || action.startsWith("witness.")
    || action.startsWith("authority.")
    || action.startsWith("permission.delegation.");
}

export function isCriticalDetailAction(action: string): boolean {
  return action.startsWith("halt.")
    || action.startsWith("chain.")
    || action.startsWith("restore.")
    || action.startsWith("permission.delegation.")
    || action === "witness.regression"
    || action === "authority.rollback-detected";
}

export function commitActorBytes(commitKey: Buffer, actor: { kind: AuditActorKind; id: string }): Buffer {
  return createHmac("sha256", commitKey).update(`actor\0${actor.kind}\0${actor.id}`, "utf8").digest();
}

export function commitObjectBytes(commitKey: Buffer, object: { kind: AuditObjectKind; id: string }): Buffer {
  return createHmac("sha256", commitKey).update(`object\0${object.kind}\0${object.id}`, "utf8").digest();
}

export function commitDetailBytes(commitKey: Buffer, canonicalDetail: string): Buffer {
  return createHmac("sha256", commitKey).update(`detail\0${canonicalDetail}`, "utf8").digest();
}

function writeTlvField(buf: Buffer, offset: number, tag: number, value: Buffer | Uint8Array): number {
  buf[offset] = tag;
  buf.writeBigUInt64BE(BigInt(value.length), offset + 1);
  if (Buffer.isBuffer(value)) value.copy(buf, offset + 9);
  else buf.set(value, offset + 9);
  return offset + 9 + value.length;
}

export function hashAuditRowFast(
  scratch: Buffer,
  instanceBytes: Buffer,
  seq: number,
  createdAt: string,
  action: string,
  actorRef: Uint8Array | null,
  objectRef: Uint8Array | null,
  detailDigest: Uint8Array,
  prevHash: Uint8Array | null,
): Buffer {
  const createdLen = Buffer.byteLength(createdAt, "utf8");
  const actionLen = Buffer.byteLength(action, "utf8");
  const total = PREFIX_BUF.length
    + 9 + instanceBytes.length
    + 9 + 8
    + 9 + createdLen
    + 9 + actionLen
    + (actorRef ? 9 + actorRef.length : 0)
    + (objectRef ? 9 + objectRef.length : 0)
    + 9 + detailDigest.length
    + (prevHash ? 9 + prevHash.length : 0);
  const buf = total <= scratch.length ? scratch : Buffer.allocUnsafe(total);
  PREFIX_BUF.copy(buf, 0);
  let off = PREFIX_BUF.length;
  off = writeTlvField(buf, off, 1, instanceBytes);
  buf[off] = 2;
  buf.writeBigUInt64BE(8n, off + 1);
  buf.writeBigUInt64BE(BigInt(seq), off + 9);
  off += 17;
  buf[off] = 3;
  buf.writeBigUInt64BE(BigInt(createdLen), off + 1);
  buf.write(createdAt, off + 9, createdLen, "utf8");
  off += 9 + createdLen;
  buf[off] = 4;
  buf.writeBigUInt64BE(BigInt(actionLen), off + 1);
  buf.write(action, off + 9, actionLen, "utf8");
  off += 9 + actionLen;
  if (actorRef) off = writeTlvField(buf, off, 5, actorRef);
  if (objectRef) off = writeTlvField(buf, off, 6, objectRef);
  off = writeTlvField(buf, off, 7, detailDigest);
  if (prevHash) off = writeTlvField(buf, off, 8, prevHash);
  return cryptoHash("sha256", buf.subarray(0, off), "buffer");
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  return Buffer.compare(a, b) === 0;
}

function absorbEpochGens(
  view: ChainHaltView,
  epochs: HaltEpochsV2 | undefined,
  epochGens?: { hostGen: number; projectGens: Record<string, number> },
): void {
  if (epochs) view.epochs = structuredClone(epochs);
  const src = epochs ?? epochGens;
  if (!src) return;
  if (typeof src.hostGen === "number" && src.hostGen > view.maxHostGen) {
    view.maxHostGen = src.hostGen;
  }
  if (src.projectGens) {
    for (const [projectId, gen] of Object.entries(src.projectGens)) {
      if (typeof gen === "number" && gen > (view.maxProjectGens[projectId] ?? 0)) {
        view.maxProjectGens[projectId] = gen;
      }
    }
  }
}

function upsertHalt(halts: HaltEntry[], entry: HaltEntry): HaltEntry[] {
  const filtered = halts.filter(item => !(
    item.scope === entry.scope && (entry.scope === "host" || item.projectId === entry.projectId)
  ));
  return [...filtered, structuredClone(entry)];
}

function removeHalt(halts: HaltEntry[], target: { scope: "host" } | { scope: "project"; projectId: string }): HaltEntry[] {
  return halts.filter(item => !(
    item.scope === target.scope && (target.scope === "host" || item.projectId === target.projectId)
  ));
}

function foldCriticalRow(
  view: ChainHaltView,
  seq: number,
  createdAt: string,
  action: AuditAction,
  actorRef: Uint8Array | null,
  detail: Record<string, unknown>,
): void {
  if (action === "chain.genesis") {
    const baseline = detail.baseline as (HaltSide & {
      halts?: HaltEntry[];
      epochs?: HaltEpochsV2;
      epochGens?: { hostGen: number; projectGens: Record<string, number> };
      delegationDigest?: string;
    }) | undefined;
    if (baseline) {
      view.side = {
        haltRevision: baseline.haltRevision,
        haltDigest: baseline.haltDigest,
        haltEpochRevision: baseline.haltEpochRevision,
        haltEpochDigest: baseline.haltEpochDigest,
      };
      if (Array.isArray(baseline.halts)) view.halts = structuredClone(baseline.halts);
      absorbEpochGens(view, baseline.epochs, baseline.epochGens);
      if (typeof baseline.delegationDigest === "string") {
        view.delegation.lastDigest = baseline.delegationDigest;
      }
    }
    if (Array.isArray(detail.holds)) {
      for (const h of detail.holds) {
        if (typeof h === "string") view.unresolvedHolds.add(h as AuditHoldReason);
      }
    }
    const previous = detail.previous as ChainHaltView["repairedFrom"];
    if (previous && typeof previous === "object") {
      view.repairedFrom = previous;
    }
    return;
  }

  if (action === "halt.engage.intent" || action === "halt.release.intent") {
    view.pendingIntent = { seq, action, detail: structuredClone(detail) as unknown as HaltTransitionDetail };
    return;
  }

  if (action === "halt.intent.abandoned") {
    view.pendingIntent = undefined;
    return;
  }

  if (action === "halt.engage.applied") {
    const t = detail as unknown as HaltTransitionDetail;
    view.pendingIntent = undefined;
    view.side = { ...t.to };
    if (t.entry) view.halts = upsertHalt(view.halts, t.entry);
    absorbEpochGens(view, t.epochs, t.epochGens);
    return;
  }

  if (action === "halt.release.applied") {
    const t = detail as unknown as HaltTransitionDetail;
    view.pendingIntent = undefined;
    view.side = { ...t.to };
    if (t.target) view.halts = removeHalt(view.halts, t.target);
    if (typeof t.requestId === "string" && t.requestId.length > 0) view.appliedReleaseRequestIds.add(t.requestId);
    absorbEpochGens(view, t.epochs, t.epochGens);
    return;
  }

  if (action === "halt.observed") {
    const t = detail as unknown as HaltTransitionDetail;
    view.side = { ...t.to };
    if (t.kind === "genesis-chunk" || t.kind === "snapshot-chunk") {
      if (Array.isArray(t.halts)) {
        for (const item of t.halts) view.halts = upsertHalt(view.halts, item);
      }
    } else if (t.halts) {
      view.halts = structuredClone(t.halts);
    } else if (t.entry) {
      view.halts = upsertHalt(view.halts, t.entry);
    }
    absorbEpochGens(view, t.epochs, t.epochGens);
    return;
  }

  if (action === "halt.reinstated") {
    const t = detail as unknown as HaltTransitionDetail;
    view.pendingIntent = undefined;
    view.side = { ...t.to };
    if (t.halts) view.halts = structuredClone(t.halts);
    else if (t.entry) view.halts = upsertHalt(view.halts, t.entry);
    absorbEpochGens(view, t.epochs, t.epochGens);
    if (t.reason === "rollback" || t.reason === "missing") view.unresolvedHolds.add("halt-rollback");
    return;
  }

  if (action === "halt.epochs.minted" || action === "halt.epochs.observed" || action === "halt.epochs.reminted") {
    const t = detail as unknown as HaltTransitionDetail;
    view.side = {
      ...view.side,
      haltEpochRevision: t.to.haltEpochRevision,
      haltEpochDigest: t.to.haltEpochDigest,
    };
    absorbEpochGens(view, t.epochs, t.epochGens);
    if (action === "halt.epochs.reminted" && t.reason === "rollback") {
      view.unresolvedHolds.add("epoch-rollback");
    }
    return;
  }

  if (action === "restore.declared") {
    const restoreId = String(detail.restoreId ?? "");
    const reason = String(detail.reason ?? "");
    const priorRestoreEpoch = Number(detail.priorRestoreEpoch ?? 0);
    const restoreEpoch = Number(detail.restoreEpoch ?? 0);
    const base = detail.base as { seq: number; headHash: string };
    const declaredBy = detail.declaredBy === "device" ? "device" : "operator";
    const backupCheckpoint = detail.backupCheckpoint as SignedCheckpoint | undefined;
    view.restore = {
      restoreId,
      declaredAt: createdAt,
      reason,
      priorRestoreEpoch,
      restoreEpoch,
      base: { seq: base.seq, headHash: base.headHash },
      declaredBy,
      declaredSeq: seq,
      ...(backupCheckpoint ? { backupCheckpoint } : {}),
    };
    view.unresolvedHolds.add("restore-unacknowledged");
    if (typeof detail.delegationDigest === "string") {
      view.delegation.pendingIntent = undefined;
      view.delegation.lastDigest = detail.delegationDigest;
    }
    return;
  }

  if (action === "restore.acknowledged") {
    const restoreId = String(detail.restoreId ?? "");
    const lostRows = Number(detail.lostRows ?? 0);
    const lostHead = detail.lostHead as AuditCheckpoint | undefined;
    const deviceRef = typeof detail.device === "string"
      ? detail.device
      : actorRef ? Buffer.from(actorRef).toString("hex") : "";
    if (view.restore && view.restore.restoreId === restoreId) {
      if (typeof detail.restoreEpoch === "number") view.restore.restoreEpoch = detail.restoreEpoch;
      view.restore.acknowledged = {
        seq,
        at: createdAt,
        deviceRef,
        lostRows,
        ...(lostHead ? { lostHead } : {}),
      };
    }
    view.unresolvedHolds.clear();
    if (typeof detail.delegationDigest === "string") {
      view.delegation.pendingIntent = undefined;
      view.delegation.lastDigest = detail.delegationDigest;
    }
    return;
  }

  if (action === "witness.regression") {
    view.unresolvedHolds.add("witness-regression");
    return;
  }

  if (action === "authority.rollback-detected") {
    view.unresolvedHolds.add("authority-rollback");
    return;
  }

  if (action === "chain.resolved") {
    const reasons = Array.isArray(detail.reasons) ? detail.reasons : [];
    for (const reason of reasons) {
      if (typeof reason === "string" && !CEREMONY_ONLY_HOLD_REASONS.has(reason as AuditHoldReason)) {
        view.unresolvedHolds.delete(reason as AuditHoldReason);
      }
    }
    const adopted = detail.adopted as (HaltSide & { halts?: HaltEntry[]; epochs?: HaltEpochsV2 }) | undefined;
    if (adopted) {
      view.side = {
        haltRevision: adopted.haltRevision,
        haltDigest: adopted.haltDigest,
        haltEpochRevision: adopted.haltEpochRevision,
        haltEpochDigest: adopted.haltEpochDigest,
      };
      if (Array.isArray(adopted.halts)) view.halts = structuredClone(adopted.halts);
      absorbEpochGens(view, adopted.epochs, (adopted as { epochGens?: { hostGen: number; projectGens: Record<string, number> } }).epochGens);
      view.pendingIntent = undefined;
    }
    if (typeof detail.delegationDigest === "string") {
      view.delegation.pendingIntent = undefined;
      view.delegation.lastDigest = detail.delegationDigest;
    }
    return;
  }

  if (action === "permission.delegation.intent") {
    view.delegation.pendingIntent = {
      seq,
      requestId: String(detail.requestId ?? ""),
      fromDigest: String(detail.fromDigest ?? ""),
      toDigest: String(detail.toDigest ?? ""),
    };
    return;
  }

  if (action === "permission.delegation.applied") {
    view.delegation.pendingIntent = undefined;
    if (typeof detail.toDigest === "string") view.delegation.lastDigest = detail.toDigest;
  }
}

function verifyRowDetail(
  db: EvidenceDb,
  commitKey: Buffer,
  row: RawAuditRow,
): SealedAuditDetail | undefined {
  const detailRow = db.get<{ encrypted_detail: string | null }>(
    "SELECT encrypted_detail FROM audit_chain WHERE seq = ?",
    row.seq,
  );
  if (!detailRow || detailRow.encrypted_detail === null) return undefined;
  try {
    const opened = db.open<SealedAuditDetail>("audit_chain", String(row.seq), detailRow.encrypted_detail);
    if (!opened || typeof opened !== "object" || !opened.detail || typeof opened.detail !== "object" || Array.isArray(opened.detail)) {
      return undefined;
    }
    const expectedDetail = commitDetailBytes(commitKey, canonicalJson(opened.detail));
    if (!bytesEqual(expectedDetail, row.detail_digest)) return undefined;
    if (opened.actor !== undefined) {
      if (!row.actor_ref || !bytesEqual(commitActorBytes(commitKey, opened.actor), row.actor_ref)) return undefined;
    } else if (row.actor_ref !== null) {
      return undefined;
    }
    if (opened.object !== undefined) {
      if (!row.object_ref || !bytesEqual(commitObjectBytes(commitKey, opened.object), row.object_ref)) return undefined;
    } else if (row.object_ref !== null) {
      return undefined;
    }
    return opened;
  } catch {
    return undefined;
  }
}

export function runVerifyFromGenesis(
  db: EvidenceDb,
  commitKey: Buffer,
  validActions: ReadonlySet<string>,
  options: { checkSeqContiguous?: boolean } = {},
): AuditVerification {
  const checkSeqContiguous = options.checkSeqContiguous !== false;
  const metaRows = db.all<{ key: string; value: string }>("SELECT key, value FROM audit_meta");
  const meta = new Map(metaRows.map(r => [r.key, r.value]));
  const firstRow = db.get<{ seq: number }>("SELECT seq FROM audit_chain ORDER BY seq ASC LIMIT 1");
  const view = emptyChainHaltView();
  if (!firstRow) {
    const epochRaw = meta.get("restore_epoch");
    const restoreEpoch = epochRaw === undefined ? 0 : Number(epochRaw);
    if (!Number.isSafeInteger(restoreEpoch) || restoreEpoch < 0) {
      return { ok: false, failure: "unreadable", seq: 0 };
    }
    return { ok: true, empty: true, restoreEpoch, halt: view };
  }
  const instanceId = meta.get("instance_id");
  const epochRaw = meta.get("restore_epoch");
  const restoreEpoch = epochRaw === undefined ? NaN : Number(epochRaw);
  if (!instanceId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(instanceId)
    || !Number.isSafeInteger(restoreEpoch) || restoreEpoch < 0) {
    return { ok: false, failure: "unreadable", seq: 0 };
  }
  const instanceBytes = Buffer.from(instanceId, "utf8");
  const scratch = Buffer.allocUnsafe(512);
  let cursor = 0;
  let expectedSeq = 1;
  let expectedPrev: Uint8Array | null = null;
  let lastSeq = 0;
  let lastHash: Uint8Array | null = null;

  for (;;) {
    const page = db.all<RawAuditRow>(
      "SELECT seq, hash_version, created_at, action, actor_ref, object_ref, detail_digest, prev_hash, hash "
      + "FROM audit_chain WHERE seq > ? ORDER BY seq ASC LIMIT ?",
      cursor,
      PAGE_SIZE,
    );
    if (page.length === 0) break;
    for (const row of page) {
      if (checkSeqContiguous && row.seq !== expectedSeq) {
        return { ok: false, failure: "gap", seq: row.seq };
      }
      if (expectedSeq === 1 && !checkSeqContiguous && row.seq === 1) {
        if (row.prev_hash !== null) return { ok: false, failure: "linkage", seq: row.seq };
      } else if (row.seq === 1) {
        if (row.prev_hash !== null) return { ok: false, failure: "linkage", seq: row.seq };
      } else if (!bytesEqual(row.prev_hash, expectedPrev)) {
        return { ok: false, failure: "linkage", seq: row.seq };
      }
      if (row.hash_version !== 1 || !validActions.has(row.action) || row.created_at.length !== 27
        || row.detail_digest.length !== 32 || row.hash.length !== 32) {
        return { ok: false, failure: "hash", seq: row.seq };
      }
      const computed = hashAuditRowFast(
        scratch,
        instanceBytes,
        row.seq,
        row.created_at,
        row.action,
        row.actor_ref,
        row.object_ref,
        row.detail_digest,
        row.prev_hash,
      );
      if (!bytesEqual(computed, row.hash)) {
        return { ok: false, failure: "hash", seq: row.seq };
      }
      if (isCriticalDetailAction(row.action)) {
        const opened = verifyRowDetail(db, commitKey, row);
        if (!opened) return { ok: false, failure: "detail", seq: row.seq };
        foldCriticalRow(view, row.seq, row.created_at, row.action as AuditAction, row.actor_ref, opened.detail);
      }
      expectedPrev = row.hash;
      lastSeq = row.seq;
      lastHash = row.hash;
      expectedSeq = row.seq + 1;
      cursor = row.seq;
    }
    if (page.length < PAGE_SIZE) break;
  }

  const persistedHoldsRaw = meta.get("unresolved_holds");
  if (persistedHoldsRaw) {
    try {
      const parsed = JSON.parse(persistedHoldsRaw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string") view.unresolvedHolds.add(item as AuditHoldReason);
        }
      }
    } catch {
    }
  }

  return {
    ok: true,
    empty: false,
    instanceId,
    restoreEpoch,
    head: { seq: lastSeq, hash: Buffer.from(lastHash!).toString("hex") },
    halt: view,
  };
}

export function runVerifyRange(
  db: EvidenceDb,
  commitKey: Buffer,
  validActions: ReadonlySet<string>,
  fromSeq: number,
  toSeq: number,
  options: { seedPredecessor?: boolean } = {},
): AuditVerification {
  const seedPredecessor = options.seedPredecessor !== false;
  if (!Number.isSafeInteger(fromSeq) || !Number.isSafeInteger(toSeq) || fromSeq < 1 || toSeq < fromSeq) {
    return { ok: false, failure: "unreadable", seq: fromSeq };
  }
  const metaRows = db.all<{ key: string; value: string }>("SELECT key, value FROM audit_meta");
  const meta = new Map(metaRows.map(r => [r.key, r.value]));
  const instanceId = meta.get("instance_id");
  const epochRaw = meta.get("restore_epoch");
  const restoreEpoch = epochRaw === undefined ? NaN : Number(epochRaw);
  if (!instanceId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(instanceId)
    || !Number.isSafeInteger(restoreEpoch) || restoreEpoch < 0) {
    return { ok: false, failure: "unreadable", seq: 0 };
  }

  let expectedPrev: Uint8Array | null | undefined = null;
  if (fromSeq > 1) {
    if (seedPredecessor) {
      const pred = db.get<{ seq: number; hash: Uint8Array }>("SELECT seq, hash FROM audit_chain WHERE seq = ?", fromSeq - 1);
      if (!pred || pred.hash.length !== 32) {
        return { ok: false, failure: "gap", seq: fromSeq - 1 };
      }
      expectedPrev = pred.hash;
    } else {
      expectedPrev = undefined;
    }
  }

  const instanceBytes = Buffer.from(instanceId, "utf8");
  const scratch = Buffer.allocUnsafe(512);
  const view = emptyChainHaltView();
  let cursor = fromSeq - 1;
  let expectedSeq = fromSeq;
  let lastSeq = 0;
  let lastHash: Uint8Array | null = null;

  for (;;) {
    const remaining = toSeq - cursor;
    if (remaining <= 0) break;
    const page = db.all<RawAuditRow>(
      "SELECT seq, hash_version, created_at, action, actor_ref, object_ref, detail_digest, prev_hash, hash "
      + "FROM audit_chain WHERE seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?",
      cursor,
      toSeq,
      Math.min(PAGE_SIZE, remaining),
    );
    if (page.length === 0) break;
    for (const row of page) {
      if (row.seq !== expectedSeq) return { ok: false, failure: "gap", seq: row.seq };
      if (expectedPrev !== undefined) {
        if (row.seq === 1) {
          if (row.prev_hash !== null) return { ok: false, failure: "linkage", seq: row.seq };
        } else if (!bytesEqual(row.prev_hash, expectedPrev)) {
          return { ok: false, failure: "linkage", seq: row.seq };
        }
      }
      if (row.hash_version !== 1 || !validActions.has(row.action) || row.created_at.length !== 27
        || row.detail_digest.length !== 32 || row.hash.length !== 32) {
        return { ok: false, failure: "hash", seq: row.seq };
      }
      const computed = hashAuditRowFast(
        scratch,
        instanceBytes,
        row.seq,
        row.created_at,
        row.action,
        row.actor_ref,
        row.object_ref,
        row.detail_digest,
        row.prev_hash,
      );
      if (!bytesEqual(computed, row.hash)) {
        return { ok: false, failure: "hash", seq: row.seq };
      }
      if (isCriticalDetailAction(row.action)) {
        const opened = verifyRowDetail(db, commitKey, row);
        if (!opened) return { ok: false, failure: "detail", seq: row.seq };
        foldCriticalRow(view, row.seq, row.created_at, row.action as AuditAction, row.actor_ref, opened.detail);
      }
      expectedPrev = row.hash;
      lastSeq = row.seq;
      lastHash = row.hash;
      expectedSeq = row.seq + 1;
      cursor = row.seq;
    }
  }

  if (lastSeq !== toSeq || !lastHash) {
    return { ok: false, failure: "gap", seq: expectedSeq };
  }
  return {
    ok: true,
    empty: false,
    instanceId,
    restoreEpoch,
    head: { seq: lastSeq, hash: Buffer.from(lastHash).toString("hex") },
    halt: view,
  };
}
