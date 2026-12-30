import { createHash, randomUUID } from "node:crypto";
import type { AuditCheckpoint, AuditHoldReason, SignedCheckpoint } from "@infinite/remote";
import { TeamError } from "../team-workspace.js";
import type { EvidenceStore } from "../evidence/store.js";
import type { EvidenceTx } from "../evidence/types.js";
import { chunkHaltSnapshot, type AuditChain, type AuditHead, type ChainHaltView } from "../evidence/audit-chain.js";
import {
  haltEpochsDigest,
  haltRecordDigest,
  trimHaltReceipts,
  type ChainRef,
  type HaltEntry,
  type HaltReceiptV2,
  type HaltRecordV2,
} from "../halt/record.js";
import type { HaltService } from "../halt/service.js";
import type { AnchorLatestResult, AuditAnchor } from "./anchor.js";
import type { CheckpointSigner } from "./checkpoint.js";
import { deleteRestoreMarker, readRestoreMarker } from "./restore-marker.js";
import { TRANSIENT_HOLD_REASONS, type HaltSide, type HaltTransitionDetail } from "./types.js";

const HOST_ACTOR = { kind: "host" as const, id: "host" };
const RESTORE_HALT_ACTOR = { deviceId: "host", label: "Restore ceremony" };
export const META_UNRESOLVED_HOLDS = "unresolved_holds";
export const META_RESTORE_PHASE = "restore_phase";
export const META_RESOLVE_PHASE = "resolve_phase";

export type ResolvePhase = {
  requestId: string;
  fingerprint: string;
  reasons: AuditHoldReason[];
  adopted: boolean;
  targetSeq: number;
};

export type RestorePhase = {
  restoreId: string;
  stage: "pending-halt" | "awaiting-ack";
  path: "A" | "B" | "repair";
  requestId?: string;
  fingerprint?: string;
  actorId?: string;
  seen?: AuditCheckpoint;
  lostRows?: number;
};

export function auditRequestFingerprint(kind: string, body: unknown): string {
  return createHash("sha256").update(JSON.stringify({ kind, body })).digest("hex");
}

export function readAuditReceipt<T>(
  store: EvidenceStore,
  requestId: string,
  fingerprint: string,
): T | undefined {
  const row = store.read(db => db.get<{ fingerprint: string; response_json: string }>(
    "SELECT fingerprint, response_json FROM audit_request_receipts WHERE request_id = ?",
    requestId,
  ));
  if (!row) return undefined;
  if (row.fingerprint !== fingerprint) {
    throw new TeamError(409, "request-conflict", "This request ID belongs to a different audit action.");
  }
  return store.read(db => db.open<T>("audit_request_receipts", requestId, row.response_json));
}

export function writeAuditReceiptInTx(
  tx: EvidenceTx,
  chain: AuditChain,
  requestId: string,
  fingerprint: string,
  response: unknown,
): void {
  const sealed = tx.seal("audit_request_receipts", requestId, response);
  tx.run(
    "INSERT OR REPLACE INTO audit_request_receipts (request_id, fingerprint, response_json, at) VALUES (?, ?, ?, ?)",
    requestId,
    fingerprint,
    sealed,
    chain.nowTimestamp(),
  );
}

export function syncUnresolvedHoldsInTx(
  tx: EvidenceTx,
  chain: AuditChain,
  holds: ReadonlySet<AuditHoldReason>,
): void {
  const durable = [...holds].filter(reason => !TRANSIENT_HOLD_REASONS.has(reason)).sort();
  if (durable.length === 0) chain.deleteMetaInTx(tx, META_UNRESOLVED_HOLDS);
  else chain.setMetaInTx(tx, META_UNRESOLVED_HOLDS, JSON.stringify(durable));
}

export function readRestorePhase(chain: AuditChain): RestorePhase | undefined {
  const raw = chain.getMeta(META_RESTORE_PHASE);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<RestorePhase>;
    if (parsed && typeof parsed.restoreId === "string"
      && (parsed.stage === "pending-halt" || parsed.stage === "awaiting-ack")
      && (parsed.path === "A" || parsed.path === "B" || parsed.path === "repair")) {
      return parsed as RestorePhase;
    }
  } catch {
  }
  return undefined;
}

export function setRestorePhaseInTx(tx: EvidenceTx, chain: AuditChain, phase: RestorePhase): void {
  chain.setMetaInTx(tx, META_RESTORE_PHASE, JSON.stringify(phase));
}

export function clearRestorePhaseInTx(tx: EvidenceTx, chain: AuditChain): void {
  chain.deleteMetaInTx(tx, META_RESTORE_PHASE);
}

export function readResolvePhase(chain: AuditChain): ResolvePhase | undefined {
  const raw = chain.getMeta(META_RESOLVE_PHASE);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ResolvePhase>;
    if (parsed && typeof parsed.requestId === "string" && typeof parsed.fingerprint === "string"
      && Array.isArray(parsed.reasons) && typeof parsed.adopted === "boolean" && typeof parsed.targetSeq === "number") {
      return parsed as ResolvePhase;
    }
  } catch {
  }
  return undefined;
}

export function setResolvePhaseInTx(tx: EvidenceTx, chain: AuditChain, phase: ResolvePhase): void {
  chain.setMetaInTx(tx, META_RESOLVE_PHASE, JSON.stringify(phase));
}

export function clearResolvePhaseInTx(tx: EvidenceTx, chain: AuditChain): void {
  chain.deleteMetaInTx(tx, META_RESOLVE_PHASE);
}

export function appendChunkedHaltTransitionInTx(
  tx: EvidenceTx,
  chain: AuditChain,
  options: {
    action: "halt.observed" | "halt.reinstated";
    requestId: string;
    kind: "observe" | "reinstate";
    objectId?: string;
    entry?: HaltEntry;
    halts: readonly HaltEntry[];
    epochGens?: { hostGen: number; projectGens: Record<string, number> };
    from: HaltSide;
    to: HaltSide;
    reason?: "missing" | "rollback" | "restore" | "crash" | "deferred" | "resolved";
  },
): { seq: number; hash: string } {
  const split = chunkHaltSnapshot(options.halts, options.epochGens?.projectGens);
  let last = chain.appendInTx(tx, {
    action: options.action,
    actor: HOST_ACTOR,
    object: { kind: "halt-scope", id: options.objectId ?? "host" },
    detail: {
      v: 1,
      requestId: options.requestId,
      kind: options.kind,
      ...(options.entry ? { entry: options.entry } : {}),
      halts: split.inlineHalts,
      ...(options.epochGens
        ? { epochGens: { hostGen: options.epochGens.hostGen, projectGens: split.inlineProjectGens ?? {} } }
        : {}),
      from: options.from,
      to: options.to,
      ...(options.reason ? { reason: options.reason } : {}),
    } satisfies HaltTransitionDetail,
  });
  for (let i = 0; i < split.chunks.length; i++) {
    const chunk = split.chunks[i]!;
    last = chain.appendInTx(tx, {
      action: "halt.observed",
      actor: HOST_ACTOR,
      object: { kind: "halt-scope", id: options.objectId ?? "host" },
      detail: {
        v: 1,
        requestId: randomUUID(),
        kind: "snapshot-chunk",
        chunkIndex: i + 1,
        ...(chunk.halts ? { halts: chunk.halts } : {}),
        ...(chunk.projectGens && options.epochGens
          ? { epochGens: { hostGen: options.epochGens.hostGen, projectGens: chunk.projectGens } }
          : {}),
        from: options.to,
        to: options.to,
        ...(options.reason ? { reason: options.reason } : {}),
      } satisfies HaltTransitionDetail,
    });
  }
  return last;
}

export function appendChunkedEpochsTransitionInTx(
  tx: EvidenceTx,
  chain: AuditChain,
  options: {
    action: "halt.epochs.minted" | "halt.epochs.observed" | "halt.epochs.reminted";
    requestId: string;
    epochGens: { hostGen: number; projectGens: Record<string, number> };
    from: HaltSide;
    to: HaltSide;
    reason?: "missing" | "rollback" | "restore" | "crash" | "deferred" | "resolved";
  },
): { seq: number; hash: string } {
  const split = chunkHaltSnapshot([], options.epochGens.projectGens);
  let last = chain.appendInTx(tx, {
    action: options.action,
    actor: HOST_ACTOR,
    object: { kind: "halt-scope", id: "host" },
    detail: {
      v: 1,
      requestId: options.requestId,
      kind: "epochs",
      epochGens: { hostGen: options.epochGens.hostGen, projectGens: split.inlineProjectGens ?? {} },
      from: options.from,
      to: options.to,
      ...(options.reason ? { reason: options.reason } : {}),
    } satisfies HaltTransitionDetail,
  });
  for (let i = 0; i < split.chunks.length; i++) {
    const chunk = split.chunks[i]!;
    if (!chunk.projectGens) continue;
    last = chain.appendInTx(tx, {
      action: "halt.epochs.observed",
      actor: HOST_ACTOR,
      object: { kind: "halt-scope", id: "host" },
      detail: {
        v: 1,
        requestId: randomUUID(),
        kind: "snapshot-chunk",
        chunkIndex: i + 1,
        epochGens: { hostGen: options.epochGens.hostGen, projectGens: chunk.projectGens },
        from: options.to,
        to: options.to,
        ...(options.reason ? { reason: options.reason } : {}),
      } satisfies HaltTransitionDetail,
    });
  }
  return last;
}

export function consumeStartupRestoreMarker(options: {
  stateDir: string;
  vaultKey: Buffer;
  store: EvidenceStore;
  chain: AuditChain;
  head: AuditHead;
  haltView: ChainHaltView;
  holds: Set<AuditHoldReason>;
  delegationDigest?: () => string | undefined;
}): { head: AuditHead; pending: "A" | "B" | "repair" | undefined; markerUnreadable: boolean } {
  const { stateDir, vaultKey, store, chain, haltView, holds } = options;
  let head = options.head;

  const existingPhase = readRestorePhase(chain);
  if (existingPhase) {
    if (haltView.restore && haltView.restore.restoreId === existingPhase.restoreId) {
      haltView.unresolvedHolds.add("restore-unacknowledged");
      holds.add("restore-unacknowledged");
      if (existingPhase.stage === "pending-halt") {
        return { head, pending: existingPhase.path, markerUnreadable: false };
      }
      return { head, pending: undefined, markerUnreadable: false };
    }
    store.tryWrite(tx => clearRestorePhaseInTx(tx, chain));
  }

  const markerRead = readRestoreMarker(stateDir, vaultKey);
  if (markerRead.state === "unreadable") {
    haltView.unresolvedHolds.add("restore-unacknowledged");
    holds.add("restore-unacknowledged");
    holds.add("halt-unreadable");
    store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, chain, haltView.unresolvedHolds));
    return { head, pending: undefined, markerUnreadable: true };
  }

  if (markerRead.state === "readable") {
    const marker = markerRead.marker;
    if (haltView.restore?.restoreId !== marker.restoreId) {
      const priorRestoreEpoch = head.restoreEpoch;
      const nextRestoreEpoch = priorRestoreEpoch + 1;
      const base = { seq: head.seq, headHash: head.hash };
      const delegationDigest = options.delegationDigest?.();
      const declared = store.write(tx => {
        const app = chain.appendInTx(tx, {
          action: "restore.declared",
          actor: { kind: "operator", id: "operator" },
          object: { kind: "restore", id: marker.restoreId },
          detail: {
            v: 1,
            restoreId: marker.restoreId,
            reason: marker.reason,
            priorRestoreEpoch,
            restoreEpoch: nextRestoreEpoch,
            base,
            ...(marker.backupCheckpoint ? { backupCheckpoint: marker.backupCheckpoint } : {}),
            ...(delegationDigest ? { delegationDigest } : {}),
            declaredBy: "operator",
          },
        });
        chain.setRestoreEpochInTx(tx, nextRestoreEpoch);
        setRestorePhaseInTx(tx, chain, { restoreId: marker.restoreId, stage: "pending-halt", path: "A" });
        const nextHolds = new Set(haltView.unresolvedHolds);
        nextHolds.add("restore-unacknowledged");
        nextHolds.delete("anchor-regression");
        syncUnresolvedHoldsInTx(tx, chain, nextHolds);
        return app;
      });
      head = { ...head, restoreEpoch: nextRestoreEpoch, seq: declared.seq, hash: declared.hash };
      haltView.restore = {
        restoreId: marker.restoreId,
        declaredAt: declared.createdAt,
        reason: marker.reason,
        priorRestoreEpoch,
        restoreEpoch: nextRestoreEpoch,
        base,
        declaredBy: "operator",
        declaredSeq: declared.seq,
        ...(marker.backupCheckpoint ? { backupCheckpoint: marker.backupCheckpoint } : {}),
      };
      if (delegationDigest) {
        haltView.delegation.pendingIntent = undefined;
        haltView.delegation.lastDigest = delegationDigest;
      }
      haltView.unresolvedHolds.add("restore-unacknowledged");
      haltView.unresolvedHolds.delete("anchor-regression");
      holds.delete("anchor-regression");
      return { head, pending: "A", markerUnreadable: false };
    }
    deleteRestoreMarker(stateDir);
    return { head, pending: undefined, markerUnreadable: false };
  }

  if (haltView.repairedFrom && !haltView.restore) {
    const restoreId = randomUUID();
    const base = { seq: head.seq, headHash: head.hash };
    const delegationDigest = options.delegationDigest?.();
    const declared = store.write(tx => {
      const app = chain.appendInTx(tx, {
        action: "restore.declared",
        actor: { kind: "operator", id: "operator" },
        object: { kind: "restore", id: restoreId },
        detail: {
          v: 1,
          restoreId,
          reason: "Chain repaired",
          priorRestoreEpoch: haltView.repairedFrom!.restoreEpoch,
          restoreEpoch: head.restoreEpoch,
          base,
          ...(delegationDigest ? { delegationDigest } : {}),
          declaredBy: "operator",
        },
      });
      setRestorePhaseInTx(tx, chain, { restoreId, stage: "pending-halt", path: "repair" });
      const nextHolds = new Set(haltView.unresolvedHolds);
      nextHolds.add("restore-unacknowledged");
      nextHolds.delete("anchor-regression");
      syncUnresolvedHoldsInTx(tx, chain, nextHolds);
      return app;
    });
    head = { ...head, seq: declared.seq, hash: declared.hash };
    haltView.restore = {
      restoreId,
      declaredAt: declared.createdAt,
      reason: "Chain repaired",
      priorRestoreEpoch: haltView.repairedFrom.restoreEpoch,
      restoreEpoch: head.restoreEpoch,
      base,
      declaredBy: "operator",
      declaredSeq: declared.seq,
    };
    if (delegationDigest) {
      haltView.delegation.pendingIntent = undefined;
      haltView.delegation.lastDigest = delegationDigest;
    }
    haltView.unresolvedHolds.add("restore-unacknowledged");
    haltView.unresolvedHolds.delete("anchor-regression");
    holds.delete("anchor-regression");
    return { head, pending: "repair", markerUnreadable: false };
  }

  return { head, pending: undefined, markerUnreadable: false };
}

export async function engageRestoreHaltAndRemint(options: {
  store: EvidenceStore;
  chain: AuditChain;
  halt: HaltService;
  head: AuditHead;
  haltView: ChainHaltView;
  reason: "restore";
  delegationDigest?: () => string | undefined;
}): Promise<AuditHead> {
  const { store, chain, halt, haltView, reason } = options;
  let currentHead = chain.head() ?? options.head;
  const preSnap = halt.snapshot();
  if (preSnap.recordState.state === "readable"
    && (preSnap.haltRevision !== haltView.side.haltRevision || preSnap.haltDigest !== haltView.side.haltDigest)) {
    const fileRec = preSnap.recordState.record;
    if (preSnap.haltRevision > haltView.side.haltRevision) {
      const toSide: HaltSide = {
        ...haltView.side,
        haltRevision: preSnap.haltRevision,
        haltDigest: preSnap.haltDigest,
      };
      const app = store.write(tx => appendChunkedHaltTransitionInTx(tx, chain, {
        action: "halt.observed",
        requestId: randomUUID(),
        kind: "observe",
        halts: fileRec.halts,
        from: { ...haltView.side },
        to: toSide,
        reason,
      }));
      const ref: ChainRef = { instanceId: currentHead.instanceId, restoreEpoch: currentHead.restoreEpoch, seq: app.seq };
      const writeRes = halt.applyReconciledFiles({ record: { ...fileRec, chainRef: ref } });
      if (!writeRes.recordOk) {
        halt.retainConservativeHalts(fileRec.halts);
        throw new TeamError(503, "write-failed", "Could not persist reconciled halt record during restore.");
      }
      haltView.side = toSide;
      haltView.halts = structuredClone(fileRec.halts);
      haltView.pendingIntent = undefined;
      currentHead = { ...currentHead, seq: app.seq, hash: app.hash };
    } else {
      const merged: HaltEntry[] = fileRec.halts.map(h => structuredClone(h));
      for (const h of haltView.halts) {
        if (!merged.some(m => m.scope === h.scope && (h.scope === "host" || m.projectId === h.projectId))) {
          merged.push(structuredClone(h));
        }
      }
      const nextRev = Math.max(preSnap.haltRevision, haltView.side.haltRevision) + 1;
      const nowMs = Date.now();
      const addedReceipts: HaltReceiptV2[] = merged.length > 0
        ? merged.map((entry, idx) => ({
            requestId: randomUUID(),
            action: "engage",
            fingerprint: createHash("sha256").update(JSON.stringify({ action: "reinstate", revision: nextRev, haltId: entry.haltId })).digest("hex"),
            haltId: entry.haltId,
            changed: true,
            at: nowMs,
            by: RESTORE_HALT_ACTOR,
            settled: false,
            outcomes: [],
            ...(idx === merged.length - 1 ? { revision: nextRev } : {}),
            audit: "recorded",
          }))
        : [{
            requestId: randomUUID(),
            action: "engage",
            fingerprint: createHash("sha256").update(JSON.stringify({ action: "reinstate", revision: nextRev })).digest("hex"),
            changed: true,
            at: nowMs,
            by: RESTORE_HALT_ACTOR,
            settled: true,
            outcomes: [],
            revision: nextRev,
            audit: "recorded",
          }];
      const nextRec: HaltRecordV2 = {
        version: 2,
        revision: nextRev,
        halts: merged,
        receipts: trimHaltReceipts([...fileRec.receipts, ...addedReceipts]),
      };
      const preRef: ChainRef = { instanceId: currentHead.instanceId, restoreEpoch: currentHead.restoreEpoch, seq: currentHead.seq };
      const writeRes = halt.applyReconciledFiles({ record: { ...nextRec, chainRef: preRef } });
      if (!writeRes.recordOk) {
        halt.retainConservativeHalts(merged);
        throw new TeamError(503, "write-failed", "Could not persist reinstated halt record during restore.");
      }
      const toSide: HaltSide = {
        ...haltView.side,
        haltRevision: nextRev,
        haltDigest: haltRecordDigest(nextRec),
      };
      const app = store.write(tx => appendChunkedHaltTransitionInTx(tx, chain, {
        action: "halt.reinstated",
        requestId: addedReceipts.at(-1)!.requestId,
        kind: "reinstate",
        halts: merged,
        from: { ...haltView.side },
        to: toSide,
        reason,
      }));
      const postRef: ChainRef = { instanceId: currentHead.instanceId, restoreEpoch: currentHead.restoreEpoch, seq: app.seq };
      halt.applyReconciledFiles({ record: { ...nextRec, chainRef: postRef } });
      haltView.side = toSide;
      haltView.halts = merged;
      haltView.pendingIntent = undefined;
      currentHead = { ...currentHead, seq: app.seq, hash: app.hash };
    }
  }

  await halt.engageInsideQueue(
    { scope: "host" },
    { requestId: randomUUID(), reason: "Restored from backup" },
    RESTORE_HALT_ACTOR,
    { skipResolvePending: true, skipNotify: true },
  );
  currentHead = chain.head() ?? currentHead;
  const snap = halt.snapshot();
  if (halt.check({}).state !== "halted"
    || haltView.pendingIntent !== undefined
    || snap.recordState.state !== "readable"
    || snap.haltRevision !== haltView.side.haltRevision
    || snap.haltDigest !== haltView.side.haltDigest) {
    throw new TeamError(503, "audit-unavailable", "Restore host halt did not commit cleanly to the audit chain.");
  }
  const nextEpRev = Math.max(snap.haltEpochRevision, haltView.side.haltEpochRevision) + 1;
  const reminted = halt.buildRemintedEpochs({
    revision: nextEpRev,
    minHostGen: haltView.maxHostGen,
    minProjectGens: haltView.maxProjectGens,
    extraProjectIds: haltView.halts.flatMap(h => h.scope === "project" ? [h.projectId] : []),
  });
  const preRef: ChainRef = { instanceId: currentHead.instanceId, restoreEpoch: currentHead.restoreEpoch, seq: currentHead.seq };
  const recordUpdate = snap.recordState.state === "readable" && snap.recordState.record.chainRef?.restoreEpoch !== currentHead.restoreEpoch
    ? { ...snap.recordState.record, chainRef: preRef }
    : undefined;
  const epWrite = halt.applyReconciledFiles({
    epochs: { ...reminted, chainRef: preRef },
    ...(recordUpdate ? { record: recordUpdate } : {}),
  });
  if (!epWrite.ok) {
    throw new TeamError(503, "write-failed", "Could not persist reminted halt epochs during restore.");
  }
  const toSide: HaltSide = {
    ...haltView.side,
    haltEpochRevision: reminted.revision,
    haltEpochDigest: haltEpochsDigest(reminted),
  };
  const app = store.write(tx => appendChunkedEpochsTransitionInTx(tx, chain, {
    action: "halt.epochs.reminted",
    requestId: randomUUID(),
    epochGens: { hostGen: reminted.hostGen, projectGens: reminted.projectGens },
    from: { ...haltView.side },
    to: toSide,
    reason,
  }));
  const postRef: ChainRef = { instanceId: currentHead.instanceId, restoreEpoch: currentHead.restoreEpoch, seq: app.seq };
  halt.applyReconciledFiles({
    epochs: { ...reminted, chainRef: postRef },
    ...(recordUpdate ? { record: { ...recordUpdate, chainRef: postRef } } : {}),
  });
  haltView.side = toSide;
  haltView.epochs = reminted;
  haltView.maxHostGen = Math.max(haltView.maxHostGen, reminted.hostGen);
  for (const [pid, g] of Object.entries(reminted.projectGens)) {
    haltView.maxProjectGens[pid] = Math.max(haltView.maxProjectGens[pid] ?? 0, g);
  }
  const delegationDigest = options.delegationDigest?.();
  if (delegationDigest) {
    haltView.delegation.pendingIntent = undefined;
    haltView.delegation.lastDigest = delegationDigest;
  }
  return { ...currentHead, seq: app.seq, hash: app.hash };
}

export async function fetchAnchorLatest(anchor: AuditAnchor): Promise<AnchorLatestResult> {
  try {
    return await anchor.latest();
  } catch {
    return { ok: false, reason: "anchor-error" };
  }
}

export function evaluateAnchorLatest(options: {
  latest: AnchorLatestResult;
  signer: CheckpointSigner;
  chain: AuditChain;
  head: AuditHead;
  haltView: ChainHaltView;
}): "healthy" | "unreachable" | "regression" {
  const { latest, signer, chain, head, haltView } = options;
  if (!latest.ok) return "unreachable";
  if (!latest.checkpoint) return "healthy";
  const anchored: SignedCheckpoint = latest.checkpoint;
  if (!signer.verifyOwn(anchored) || anchored.checkpoint.instanceId !== head.instanceId) {
    return "regression";
  }
  const a = anchored.checkpoint;
  const side = haltView.side;
  const regressed = a.restoreEpoch > head.restoreEpoch
    || (a.restoreEpoch === head.restoreEpoch && (
      a.seq > head.seq
      || chain.rowHashAt(a.seq) !== a.headHash
      || (a.seq === head.seq && (
        a.haltRevision > side.haltRevision
        || a.haltEpochRevision > side.haltEpochRevision
        || (a.haltRevision === side.haltRevision && a.haltDigest !== side.haltDigest)
        || (a.haltEpochRevision === side.haltEpochRevision && a.haltEpochDigest !== side.haltEpochDigest)
      ))
    ));
  return regressed ? "regression" : "healthy";
}
