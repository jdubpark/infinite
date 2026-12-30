import { randomUUID } from "node:crypto";
import type {
  AuditGateState,
  AuditHoldReason,
  HoldsResolveRequest,
  RestoreAckRequest,
  RestoreCurrentSummary,
  RestoreDeclareRequest,
  SignedCheckpoint,
  WitnessRequest,
} from "@infinite/remote";
import { TeamError } from "../team-workspace.js";
import type { EvidenceStore } from "../evidence/store.js";
import type { AuditChain, AuditHead, ChainHaltView } from "../evidence/audit-chain.js";
import type { ChainRef } from "../halt/record.js";
import type { HaltService } from "../halt/service.js";
import {
  appendChunkedEpochsTransitionInTx,
  appendChunkedHaltTransitionInTx,
  auditRequestFingerprint,
  clearResolvePhaseInTx,
  clearRestorePhaseInTx,
  engageRestoreHaltAndRemint,
  readAuditReceipt,
  readResolvePhase,
  readRestorePhase,
  setResolvePhaseInTx,
  setRestorePhaseInTx,
  syncUnresolvedHoldsInTx,
  writeAuditReceiptInTx,
} from "./ceremony.js";
import type { CheckpointSigner } from "./checkpoint.js";
import { CEREMONY_ONLY_HOLD_REASONS, TRANSIENT_HOLD_REASONS, type AuditStateName } from "./types.js";

export type AuditOperationContext = {
  store: EvidenceStore;
  chain: AuditChain;
  halt: HaltService;
  signer: CheckpointSigner;
  delegationDigest?: () => string | undefined;
  stateName(): AuditStateName;
  setStateName(next: AuditStateName): void;
  holds(): Set<AuditHoldReason>;
  setHolds(next: Set<AuditHoldReason>): void;
  currentHead(): AuditHead | undefined;
  setHead(next: AuditHead): void;
  haltView(): ChainHaltView | undefined;
  gateState(): AuditGateState;
  allowsAutonomousRelease(): boolean;
  hasExternalChainLag(): boolean;
  signCheckpointIfEligible(head: AuditHead, holds: ReadonlySet<AuditHoldReason>): SignedCheckpoint | undefined;
  invalidateCheckpoint(): void;
  refreshUnwitnessedHold(): void;
  refreshFinalState(): void;
  clearAnchorRegression(): void;
  pushAnchorForced(): void;
};

export function runHandleWitness(
  ctx: AuditOperationContext,
  request: WitnessRequest,
  actor: { deviceId: string },
): { recorded: boolean; held: boolean } {
  const head = ctx.currentHead();
  const holds = ctx.holds();
  if (!head || ctx.stateName() === "chainUnavailable" || holds.has("chain-corrupt")) {
    throw new TeamError(503, "audit-unavailable", "The audit chain is unavailable.");
  }
  if (!ctx.signer.verifyOwn(request.seen)) {
    throw new TeamError(400, "witness-invalid", "The supplied checkpoint signature did not verify under this host's key.");
  }
  const seen = request.seen.checkpoint;
  if (seen.instanceId !== head.instanceId) {
    throw new TeamError(400, "witness-invalid", "The supplied checkpoint belongs to another audit instance.");
  }
  const fp = auditRequestFingerprint(`witness:${request.kind}`, request);
  const prior = readAuditReceipt<{ recorded: boolean; held: boolean }>(ctx.store, request.requestId, fp);
  if (prior) return prior;

  if (request.kind === "ack") {
    if (seen.restoreEpoch > head.restoreEpoch || seen.seq > head.seq) {
      throw new TeamError(400, "witness-invalid", "The acknowledged checkpoint is ahead of the host chain.");
    }
    if (seen.restoreEpoch === head.restoreEpoch) {
      const storedHash = ctx.chain.rowHashAt(seen.seq);
      if (storedHash !== seen.headHash) {
        throw new TeamError(400, "witness-invalid", "The acknowledged checkpoint hash does not match the chain.");
      }
      const wasHeld = ctx.gateState().state === "held";
      ctx.store.write(tx => {
        ctx.chain.upsertWitnessAck(tx, {
          deviceId: actor.deviceId,
          restoreEpoch: seen.restoreEpoch,
          seq: seen.seq,
          headHash: seen.headHash,
          ackedAt: ctx.chain.nowTimestamp(),
        });
      });
      ctx.refreshUnwitnessedHold();
      const nowHeld = ctx.gateState().state === "held";
      if (wasHeld && !nowHeld) void ctx.halt.flushUnsettledReleases().catch(() => {});
      return { recorded: true, held: nowHeld };
    }
    return { recorded: false, held: ctx.gateState().state === "held" };
  }

  if (request.kind === "regression") {
    const regressed = seen.restoreEpoch > head.restoreEpoch
      || (seen.restoreEpoch === head.restoreEpoch
        && (seen.seq > head.seq || ctx.chain.rowHashAt(seen.seq) !== seen.headHash));
    const result = { recorded: regressed, held: regressed || ctx.gateState().state === "held" };
    if (!regressed) return result;
    const view = ctx.haltView();
    ctx.store.write(tx => {
      ctx.chain.appendInTx(tx, {
        action: "witness.regression",
        actor: { kind: "device", id: actor.deviceId },
        object: { kind: "device", id: actor.deviceId },
        detail: {
          v: 1,
          requestId: request.requestId,
          seen,
          ...(request.alarm ? { alarmCode: request.alarm.code } : {}),
        },
      });
      const nextHolds = new Set(view?.unresolvedHolds ?? []);
      nextHolds.add("witness-regression");
      syncUnresolvedHoldsInTx(tx, ctx.chain, nextHolds);
      writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, result);
    });
    const nextHead = ctx.chain.head();
    if (nextHead) ctx.setHead(nextHead);
    view?.unresolvedHolds.add("witness-regression");
    holds.add("witness-regression");
    ctx.setStateName("held");
    ctx.invalidateCheckpoint();
    return result;
  }

  const result = { recorded: true, held: ctx.gateState().state === "held" };
  ctx.store.write(tx => {
    ctx.chain.appendInTx(tx, {
      action: "witness.lost-head",
      actor: { kind: "device", id: actor.deviceId },
      object: { kind: "device", id: actor.deviceId },
      detail: { v: 1, requestId: request.requestId, seen },
    });
    writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, result);
  });
  const nextHead = ctx.chain.head();
  if (nextHead) ctx.setHead(nextHead);
  return result;
}

export async function runDeclareRestore(
  ctx: AuditOperationContext,
  request: RestoreDeclareRequest,
  actor: { deviceId: string; label?: string },
): Promise<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }> {
  const head = ctx.currentHead();
  const view = ctx.haltView();
  const holds = ctx.holds();
  const state = ctx.stateName();
  if (state === "opening" || state === "verifying" || state === "reconciling" || holds.has("chain-reconciling")) {
    throw new TeamError(503, "audit-reconciling", "The host is reconciling its audit chain. Retry shortly.");
  }
  if (!head || !view || state === "chainUnavailable" || holds.has("chain-corrupt")) {
    throw new TeamError(503, "audit-unavailable", "The audit chain is unavailable.");
  }
  if (request.seen) {
    if (!ctx.signer.verifyOwn(request.seen) || request.seen.checkpoint.instanceId !== head.instanceId) {
      throw new TeamError(400, "witness-invalid", "The supplied checkpoint signature did not verify under this host's key.");
    }
  }
  const fp = auditRequestFingerprint("restore.declare", request);
  const prior = readAuditReceipt<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }>(ctx.store, request.requestId, fp);
  if (prior) return prior;

  const existingPhase = readRestorePhase(ctx.chain);
  const resumingSame = Boolean(
    existingPhase
    && existingPhase.path === "B"
    && existingPhase.requestId === request.requestId
    && existingPhase.fingerprint === fp
    && view.restore?.restoreId === existingPhase.restoreId,
  );
  if (existingPhase && existingPhase.path === "B" && existingPhase.requestId === request.requestId && existingPhase.fingerprint !== fp) {
    throw new TeamError(409, "request-conflict", "This request ID belongs to a different audit action.");
  }

  const delegationDigest = ctx.delegationDigest?.();
  let restoreId: string;
  let lostRows: number;
  let workingHead = head;
  if (resumingSame) {
    restoreId = existingPhase!.restoreId;
    lostRows = existingPhase!.lostRows ?? 0;
  } else {
    const priorRestoreEpoch = head.restoreEpoch;
    const nextRestoreEpoch = Math.max(priorRestoreEpoch, request.seen?.checkpoint.restoreEpoch ?? 0) + 1;
    restoreId = randomUUID();
    const base = { seq: head.seq, headHash: head.hash };
    lostRows = request.seen ? Math.max(0, request.seen.checkpoint.seq - base.seq) : 0;

    const declared = ctx.store.write(tx => {
      const dec = ctx.chain.appendInTx(tx, {
        action: "restore.declared",
        actor: { kind: "device", id: actor.deviceId },
        object: { kind: "restore", id: restoreId },
        detail: {
          v: 1,
          restoreId,
          reason: request.reason,
          priorRestoreEpoch,
          restoreEpoch: nextRestoreEpoch,
          base,
          ...(delegationDigest ? { delegationDigest } : {}),
          declaredBy: "device",
        },
      });
      ctx.chain.setRestoreEpochInTx(tx, nextRestoreEpoch);
      setRestorePhaseInTx(tx, ctx.chain, {
        restoreId,
        stage: "pending-halt",
        path: "B",
        requestId: request.requestId,
        fingerprint: fp,
        actorId: actor.deviceId,
        ...(request.seen ? { seen: request.seen.checkpoint } : {}),
        lostRows,
      });
      const nextHolds = new Set(view.unresolvedHolds);
      nextHolds.add("restore-unacknowledged");
      syncUnresolvedHoldsInTx(tx, ctx.chain, nextHolds);
      return dec;
    });

    workingHead = { ...head, restoreEpoch: nextRestoreEpoch, seq: declared.seq, hash: declared.hash };
    ctx.setHead(workingHead);
    view.restore = {
      restoreId,
      declaredAt: declared.createdAt,
      reason: request.reason,
      priorRestoreEpoch,
      restoreEpoch: nextRestoreEpoch,
      base,
      declaredBy: "device",
      declaredSeq: declared.seq,
    };
    view.unresolvedHolds.add("restore-unacknowledged");
    holds.add("restore-unacknowledged");
    ctx.setStateName("held");
    ctx.invalidateCheckpoint();
  }

  if (!resumingSame || existingPhase!.stage === "pending-halt") {
    try {
      workingHead = await engageRestoreHaltAndRemint({
        store: ctx.store,
        chain: ctx.chain,
        halt: ctx.halt,
        head: workingHead,
        haltView: view,
        reason: "restore",
        delegationDigest: ctx.delegationDigest,
      });
      ctx.setHead(workingHead);
    } catch (error) {
      ctx.holds().add("halt-unreadable");
      ctx.holds().add("chain-lag");
      ctx.setStateName("held");
      ctx.invalidateCheckpoint();
      ctx.halt.retainConservativeHalts([{
        haltId: "restore-declare-incomplete",
        scope: "host",
        at: Date.now(),
        reason: "Restore halt did not finish committing; every launch waits",
        requestId: request.requestId,
        by: { deviceId: "host", label: "Restore ceremony" },
        settled: false,
      }]);
      throw error;
    }
  } else {
    const snap = ctx.halt.snapshot();
    if (ctx.halt.check({}).state !== "halted" || view.pendingIntent !== undefined
      || snap.recordState.state !== "readable" || snap.haltRevision !== view.side.haltRevision
      || snap.haltDigest !== view.side.haltDigest) {
      throw new TeamError(503, "audit-unavailable", "Restore host halt is not durably committed.");
    }
  }

  const deviceRef = ctx.chain.commitActor({ kind: "device", id: actor.deviceId });
  const finalDelegationDigest = ctx.delegationDigest?.();
  if (ctx.holds().has("chain-lag") || view.pendingIntent !== undefined) {
    throw new TeamError(503, "audit-unavailable", "Restore halt did not finish committing to the audit chain.");
  }
  const postHolds = new Set<AuditHoldReason>();
  for (const reason of ctx.holds()) {
    if (TRANSIENT_HOLD_REASONS.has(reason) && reason !== "chain-reconciling" && reason !== "chain-unavailable") {
      postHolds.add(reason);
    }
  }
  const response = ctx.store.write(tx => {
    const ack = ctx.chain.appendInTx(tx, {
      action: "restore.acknowledged",
      actor: { kind: "device", id: actor.deviceId },
      object: { kind: "restore", id: restoreId },
      detail: {
        v: 1,
        restoreId,
        device: deviceRef,
        ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
        ...(finalDelegationDigest ? { delegationDigest: finalDelegationDigest } : {}),
        lostRows,
      },
    });
    clearRestorePhaseInTx(tx, ctx.chain);
    syncUnresolvedHoldsInTx(tx, ctx.chain, new Set());
    const ackHead: AuditHead = { ...workingHead, seq: ack.seq, hash: ack.hash };
    const restoreSummary: RestoreCurrentSummary = {
      instanceId: ackHead.instanceId,
      restoreId,
      reason: view.restore!.reason,
      declaredAt: view.restore!.declaredAt,
      declaredBy: view.restore!.declaredBy,
      declaredSeq: view.restore!.declaredSeq,
      priorRestoreEpoch: view.restore!.priorRestoreEpoch,
      restoreEpoch: ackHead.restoreEpoch,
      base: view.restore!.base,
      acknowledged: {
        seq: ack.seq,
        at: ack.createdAt,
        lostRows,
        ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
      },
    };
    const checkpoint = ctx.signCheckpointIfEligible(ackHead, postHolds);
    if (!checkpoint) {
      throw new TeamError(503, "audit-unavailable", "Cannot sign a restore checkpoint while the audit chain is lagging.");
    }
    const built = { restore: restoreSummary, checkpoint };
    writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, built);
    return { built, ack, ackHead };
  });

  ctx.setHead(response.ackHead);
  if (view.restore) {
    view.restore.acknowledged = {
      seq: response.ack.seq,
      at: response.ack.createdAt,
      deviceRef,
      lostRows,
      ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
    };
  }
  if (finalDelegationDigest) {
    view.delegation.pendingIntent = undefined;
    view.delegation.lastDigest = finalDelegationDigest;
  }
  view.unresolvedHolds.clear();
  ctx.setHolds(postHolds);
  ctx.clearAnchorRegression();
  ctx.invalidateCheckpoint();
  ctx.refreshFinalState();
  ctx.pushAnchorForced();
  return response.built;
}

export function runAckRestore(
  ctx: AuditOperationContext,
  request: RestoreAckRequest,
  actor: { deviceId: string },
): { restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint } {
  const head = ctx.currentHead();
  const view = ctx.haltView();
  const holds = ctx.holds();
  const state = ctx.stateName();
  if (state === "opening" || state === "verifying" || state === "reconciling" || holds.has("chain-reconciling")) {
    throw new TeamError(503, "audit-reconciling", "The host is reconciling its audit chain. Retry shortly.");
  }
  if (!head || !view || state === "chainUnavailable" || holds.has("chain-corrupt")) {
    throw new TeamError(503, "audit-unavailable", "The audit chain is unavailable.");
  }
  if (request.seen) {
    if (!ctx.signer.verifyOwn(request.seen) || request.seen.checkpoint.instanceId !== head.instanceId) {
      throw new TeamError(400, "witness-invalid", "The supplied checkpoint signature did not verify under this host's key.");
    }
  }
  const fp = auditRequestFingerprint("restore.ack", request);
  const prior = readAuditReceipt<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }>(ctx.store, request.requestId, fp);
  if (prior) return prior;

  const currentRestore = view.restore;
  if (!currentRestore || currentRestore.restoreId !== request.restoreId) {
    throw new TeamError(404, "restore-not-found", "No declared restore matches this restoreId.");
  }
  if (currentRestore.acknowledged) {
    throw new TeamError(409, "restore-already-acknowledged", "This restore has already been acknowledged.");
  }
  const pendingPhase = readRestorePhase(ctx.chain);
  if (pendingPhase && pendingPhase.stage === "pending-halt") {
    throw new TeamError(503, "audit-reconciling", "The host has not finished applying its restore halt and epoch remint yet.");
  }
  if (holds.has("chain-lag") || view.pendingIntent !== undefined || ctx.hasExternalChainLag()) {
    throw new TeamError(503, "audit-unavailable", "Cannot acknowledge restore while the audit chain is lagging.");
  }

  const lostRows = request.seen ? Math.max(0, request.seen.checkpoint.seq - currentRestore.base.seq) : 0;
  const deviceRef = ctx.chain.commitActor({ kind: "device", id: actor.deviceId });
  const delegationDigest = ctx.delegationDigest?.();
  const bumpedEpoch = request.seen && request.seen.checkpoint.restoreEpoch >= head.restoreEpoch
    ? request.seen.checkpoint.restoreEpoch + 1
    : head.restoreEpoch;

  const nextHolds = new Set<AuditHoldReason>();
  for (const reason of holds) {
    if (TRANSIENT_HOLD_REASONS.has(reason) && reason !== "chain-reconciling" && reason !== "chain-unavailable") {
      nextHolds.add(reason);
    }
  }

  const committed = ctx.store.write(tx => {
    const ack = ctx.chain.appendInTx(tx, {
      action: "restore.acknowledged",
      actor: { kind: "device", id: actor.deviceId },
      object: { kind: "restore", id: request.restoreId },
      detail: {
        v: 1,
        restoreId: request.restoreId,
        device: deviceRef,
        ...(bumpedEpoch !== head.restoreEpoch ? { restoreEpoch: bumpedEpoch } : {}),
        ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
        ...(delegationDigest ? { delegationDigest } : {}),
        lostRows,
      },
    });
    if (bumpedEpoch !== head.restoreEpoch) {
      ctx.chain.setRestoreEpochInTx(tx, bumpedEpoch);
    }
    if (pendingPhase) clearRestorePhaseInTx(tx, ctx.chain);
    syncUnresolvedHoldsInTx(tx, ctx.chain, new Set());
    const ackHead: AuditHead = { ...head, restoreEpoch: bumpedEpoch, seq: ack.seq, hash: ack.hash };
    const restoreSummary: RestoreCurrentSummary = {
      instanceId: ackHead.instanceId,
      restoreId: currentRestore.restoreId,
      reason: currentRestore.reason,
      declaredAt: currentRestore.declaredAt,
      declaredBy: currentRestore.declaredBy,
      declaredSeq: currentRestore.declaredSeq,
      priorRestoreEpoch: currentRestore.priorRestoreEpoch,
      restoreEpoch: bumpedEpoch,
      base: currentRestore.base,
      ...(currentRestore.backupCheckpoint ? { backupCheckpoint: currentRestore.backupCheckpoint } : {}),
      acknowledged: {
        seq: ack.seq,
        at: ack.createdAt,
        lostRows,
        ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
      },
    };
    const checkpoint = ctx.signCheckpointIfEligible(ackHead, nextHolds);
    if (!checkpoint) {
      throw new TeamError(503, "audit-unavailable", "Cannot sign a restore checkpoint while the audit chain is lagging.");
    }
    const built = { restore: restoreSummary, checkpoint };
    writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, built);
    if (pendingPhase && pendingPhase.path === "B" && pendingPhase.requestId && pendingPhase.fingerprint && pendingPhase.requestId !== request.requestId) {
      writeAuditReceiptInTx(tx, ctx.chain, pendingPhase.requestId, pendingPhase.fingerprint, built);
    }
    return { built, ack, ackHead };
  });

  ctx.setHead(committed.ackHead);
  currentRestore.restoreEpoch = bumpedEpoch;
  currentRestore.acknowledged = {
    seq: committed.ack.seq,
    at: committed.ack.createdAt,
    deviceRef,
    lostRows,
    ...(request.seen ? { lostHead: request.seen.checkpoint } : {}),
  };
  if (bumpedEpoch !== head.restoreEpoch) {
    const snap = ctx.halt.snapshot();
    const ref: ChainRef = { instanceId: committed.ackHead.instanceId, restoreEpoch: bumpedEpoch, seq: committed.ack.seq };
    ctx.halt.applyReconciledFiles({
      ...(snap.recordState.state === "readable" ? { record: { ...snap.recordState.record, chainRef: ref } } : {}),
      ...(snap.epochsState.state === "readable" ? { epochs: { ...snap.epochsState.epochs, chainRef: ref } } : {}),
    });
  }
  view.unresolvedHolds.clear();
  if (delegationDigest) {
    view.delegation.pendingIntent = undefined;
    view.delegation.lastDigest = delegationDigest;
  }
  ctx.setHolds(nextHolds);
  ctx.clearAnchorRegression();
  ctx.invalidateCheckpoint();
  ctx.refreshFinalState();
  if (ctx.allowsAutonomousRelease()) void ctx.halt.flushUnsettledReleases().catch(() => {});
  ctx.pushAnchorForced();
  return committed.built;
}

export function runResolveHolds(
  ctx: AuditOperationContext,
  request: HoldsResolveRequest,
  actor: { deviceId: string },
): { gate: AuditGateState; checkpoint?: SignedCheckpoint } {
  const head = ctx.currentHead();
  const view = ctx.haltView();
  const holds = ctx.holds();
  const state = ctx.stateName();
  if (state === "opening" || state === "verifying" || state === "reconciling" || holds.has("chain-reconciling")) {
    throw new TeamError(503, "audit-reconciling", "The host is reconciling its audit chain. Retry shortly.");
  }
  if (!head || !view || state === "chainUnavailable" || holds.has("chain-corrupt")) {
    throw new TeamError(503, "audit-unavailable", "The audit chain is unavailable.");
  }
  if (request.reasons.some(reason => CEREMONY_ONLY_HOLD_REASONS.has(reason))) {
    throw new TeamError(409, "restore-ceremony-required", "restore-unacknowledged and authority-rollback can only be cleared through the restore ceremony.");
  }
  const fp = auditRequestFingerprint("holds.resolve", request);
  const prior = readAuditReceipt<{ gate: AuditGateState; checkpoint?: SignedCheckpoint }>(ctx.store, request.requestId, fp);
  if (prior) return prior;

  const existingPhase = readResolvePhase(ctx.chain);
  if (existingPhase && existingPhase.requestId !== request.requestId) {
    throw new TeamError(409, "resolve-in-progress", "Another hold resolution is already waiting to finish persisting halt files.");
  }
  const resumingSame = Boolean(existingPhase && existingPhase.requestId === request.requestId);
  if (existingPhase && existingPhase.requestId === request.requestId && existingPhase.fingerprint !== fp) {
    throw new TeamError(409, "request-conflict", "This request ID belongs to a different audit action.");
  }

  const adoptsFiles = request.reasons.includes("halt-ahead-unverified") || request.reasons.includes("chain-missing");
  const adoptsDelegation = adoptsFiles || request.reasons.includes("halt-rollback");
  const delegationDigest = adoptsDelegation ? ctx.delegationDigest?.() : undefined;
  const snap = ctx.halt.snapshot();
  const adopted = adoptsFiles && snap.recordState.state !== "unreadable" && snap.epochsState.state === "readable"
    ? {
        haltRevision: snap.haltRevision,
        haltDigest: snap.haltDigest,
        haltEpochRevision: snap.haltEpochRevision,
        haltEpochDigest: snap.haltEpochDigest,
        halts: snap.recordState.record.halts,
        epochGens: { hostGen: snap.epochsState.epochs.hostGen, projectGens: snap.epochsState.epochs.projectGens },
        epochsObj: snap.epochsState.epochs,
      }
    : undefined;
  if (adoptsFiles && !adopted) {
    throw new TeamError(409, "halt-unreadable", "Cannot adopt unreadable halt or epoch files.");
  }

  const nextHolds = new Set(holds);
  const nextUnresolved = new Set(view.unresolvedHolds);
  for (const reason of request.reasons) {
    if (!TRANSIENT_HOLD_REASONS.has(reason) && !CEREMONY_ONLY_HOLD_REASONS.has(reason)) {
      nextHolds.delete(reason);
      nextUnresolved.delete(reason);
    }
  }
  nextHolds.delete("chain-reconciling");
  nextHolds.delete("chain-unavailable");

  const nextSide = adopted
    ? {
        haltRevision: adopted.haltRevision,
        haltDigest: adopted.haltDigest,
        haltEpochRevision: adopted.haltEpochRevision,
        haltEpochDigest: adopted.haltEpochDigest,
      }
    : view.side;

  let workingHead = head;
  let targetSeq = existingPhase?.targetSeq ?? head.seq;

  if (!resumingSame) {
    const committed = ctx.store.write(tx => {
      if (adopted) {
        const haltChanged = adopted.haltRevision !== view.side.haltRevision || adopted.haltDigest !== view.side.haltDigest;
        const epochChanged = adopted.haltEpochRevision !== view.side.haltEpochRevision || adopted.haltEpochDigest !== view.side.haltEpochDigest;
        if (haltChanged) {
          appendChunkedHaltTransitionInTx(tx, ctx.chain, {
            action: "halt.observed",
            requestId: randomUUID(),
            kind: "observe",
            halts: adopted.halts,
            epochGens: adopted.epochGens,
            from: { ...view.side },
            to: nextSide,
            reason: "resolved",
          });
        } else if (epochChanged) {
          appendChunkedEpochsTransitionInTx(tx, ctx.chain, {
            action: "halt.epochs.observed",
            requestId: randomUUID(),
            epochGens: adopted.epochGens,
            from: { ...view.side },
            to: nextSide,
            reason: "resolved",
          });
        }
      }
      const app = ctx.chain.appendInTx(tx, {
        action: "chain.resolved",
        actor: { kind: "device", id: actor.deviceId },
        object: { kind: "halt-scope", id: "host" },
        detail: {
          v: 1,
          requestId: request.requestId,
          reasons: request.reasons,
          ...(request.note ? { note: request.note } : {}),
          ...(delegationDigest ? { delegationDigest } : {}),
          ...(adopted
            ? {
                adopted: {
                  haltRevision: adopted.haltRevision,
                  haltDigest: adopted.haltDigest,
                  haltEpochRevision: adopted.haltEpochRevision,
                  haltEpochDigest: adopted.haltEpochDigest,
                },
              }
            : {}),
        },
      });
      syncUnresolvedHoldsInTx(tx, ctx.chain, nextUnresolved);
      const nextHead: AuditHead = { ...head, seq: app.seq, hash: app.hash };
      if (adopted) {
        setResolvePhaseInTx(tx, ctx.chain, {
          requestId: request.requestId,
          fingerprint: fp,
          reasons: request.reasons,
          adopted: true,
          targetSeq: app.seq,
        });
        return { app, nextHead, built: undefined };
      }
      const nextGate: AuditGateState = nextHolds.size === 0
        ? { state: "consistent" }
        : { state: "held", reasons: [...nextHolds].sort() };
      const checkpoint = ctx.signCheckpointIfEligible(nextHead, nextHolds);
      const built = checkpoint ? { gate: nextGate, checkpoint } : { gate: nextGate };
      clearResolvePhaseInTx(tx, ctx.chain);
      writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, built);
      return { app, nextHead, built };
    });

    workingHead = committed.nextHead;
    targetSeq = committed.app.seq;
    ctx.setHead(workingHead);
    if (adopted) {
      view.side = nextSide;
      view.halts = structuredClone(adopted.halts);
      view.epochs = structuredClone(adopted.epochsObj);
      view.pendingIntent = undefined;
    }
    if (delegationDigest) {
      view.delegation.pendingIntent = undefined;
      view.delegation.lastDigest = delegationDigest;
    }
    view.unresolvedHolds = nextUnresolved;

    if (!adopted && committed.built) {
      ctx.setHolds(nextHolds);
      ctx.invalidateCheckpoint();
      ctx.refreshFinalState();
      if (ctx.allowsAutonomousRelease()) void ctx.halt.flushUnsettledReleases().catch(() => {});
      return committed.built;
    }
  }

  if (adopted) {
    const ref: ChainRef = { instanceId: workingHead.instanceId, restoreEpoch: workingHead.restoreEpoch, seq: targetSeq };
    const wrote = ctx.halt.applyReconciledFiles({
      record: { ...(snap.recordState.state === "unreadable" ? { version: 2, revision: 0, halts: [], receipts: [] } : snap.recordState.record), chainRef: ref },
      epochs: { ...adopted.epochsObj, chainRef: ref },
    });
    if (!wrote.ok) {
      nextHolds.add("chain-lag");
      if (!wrote.recordOk) nextHolds.add("halt-unreadable");
      if (!wrote.epochsOk) nextHolds.add("epoch-unreadable");
      ctx.setHolds(nextHolds);
      ctx.setStateName("held");
      ctx.invalidateCheckpoint();
      throw new TeamError(503, "write-failed", "Could not persist adopted halt files; retry hold resolution.");
    }
    if (resumingSame && !ctx.hasExternalChainLag() && view.pendingIntent === undefined) {
      nextHolds.delete("chain-lag");
    }
    nextHolds.delete("halt-unreadable");
    nextHolds.delete("epoch-unreadable");
  }

  const finalGate: AuditGateState = nextHolds.size === 0
    ? { state: "consistent" }
    : { state: "held", reasons: [...nextHolds].sort() };
  const checkpoint = ctx.signCheckpointIfEligible(workingHead, nextHolds);
  const built = checkpoint ? { gate: finalGate, checkpoint } : { gate: finalGate };
  ctx.store.write(tx => {
    clearResolvePhaseInTx(tx, ctx.chain);
    writeAuditReceiptInTx(tx, ctx.chain, request.requestId, fp, built);
  });
  ctx.setHolds(nextHolds);
  ctx.invalidateCheckpoint();
  ctx.refreshFinalState();
  if (ctx.allowsAutonomousRelease()) void ctx.halt.flushUnsettledReleases().catch(() => {});
  return built;
}
