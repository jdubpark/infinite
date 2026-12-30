import { createHash, randomUUID } from "node:crypto";
import type { AuditHoldReason } from "@infinite/remote";
import type { EvidenceStore } from "../evidence/store.js";
import type { AuditChain, AuditHead, ChainHaltView } from "../evidence/audit-chain.js";
import {
  emptyHaltRecord,
  haltEpochsDigest,
  haltRecordDigest,
  trimHaltReceipts,
  type ChainRef,
  type HaltEntry,
  type HaltEpochsV2,
  type HaltReceiptV2,
  type HaltRecordV2,
} from "../halt/record.js";
import type { HaltService, HaltSnapshot } from "../halt/service.js";
import { appendChunkedEpochsTransitionInTx, appendChunkedHaltTransitionInTx, syncUnresolvedHoldsInTx } from "./ceremony.js";
import { TRANSIENT_HOLD_REASONS, type HaltSide, type HaltTransitionDetail } from "./types.js";

export type ReconcileRulesOverrides = {
  skipH2?: boolean;
  skipH6Reinstate?: boolean;
  skipP4Remint?: boolean;
};

export type ReconcileLocalResult = {
  head: AuditHead;
  haltView: ChainHaltView;
  holds: Set<AuditHoldReason>;
  changed: boolean;
  clean: boolean;
};

const HOST_ACTOR = { kind: "host" as const, id: "host" };
const RECONCILE_HALT_ACTOR = { deviceId: "host", label: "Audit reconciliation" };

function sameHaltScope(a: HaltEntry, b: HaltEntry): boolean {
  return a.scope === b.scope && (a.scope === "host" || a.projectId === b.projectId);
}

function haltSetContains(superset: readonly HaltEntry[], subset: readonly HaltEntry[]): boolean {
  return subset.every(wanted => superset.some(have => have.haltId === wanted.haltId || sameHaltScope(have, wanted)));
}

function unionHalts(chainHalts: readonly HaltEntry[], fileHalts: readonly HaltEntry[]): HaltEntry[] {
  const result: HaltEntry[] = fileHalts.map(h => structuredClone(h));
  for (const entry of chainHalts) {
    if (!result.some(existing => sameHaltScope(existing, entry))) {
      result.push(structuredClone(entry));
    }
  }
  return result;
}

function sideEqualsHalt(a: HaltSide, b: { haltRevision: number; haltDigest: string }): boolean {
  return a.haltRevision === b.haltRevision && a.haltDigest === b.haltDigest;
}

function sideEqualsEpochs(a: HaltSide, b: { haltEpochRevision: number; haltEpochDigest: string }): boolean {
  return a.haltEpochRevision === b.haltEpochRevision && a.haltEpochDigest === b.haltEpochDigest;
}

function checkChainRef(
  ref: ChainRef | undefined,
  head: AuditHead,
): "ok" | "chain-missing" | "halt-ahead-unverified" {
  if (!ref) return "ok";
  if (ref.instanceId !== head.instanceId || ref.restoreEpoch > head.restoreEpoch) {
    return "chain-missing";
  }
  if (ref.restoreEpoch === head.restoreEpoch && ref.seq > head.seq) {
    return "halt-ahead-unverified";
  }
  return "ok";
}

function findDeferredEngageSequence(
  chainRev: number,
  fileRev: number,
  chainHalts: readonly HaltEntry[],
  record: HaltRecordV2,
): HaltReceiptV2[] | undefined {
  if (fileRev <= chainRev) return undefined;
  if (!haltSetContains(record.halts, chainHalts)) return undefined;
  const covered: HaltReceiptV2[] = [];
  for (let rev = chainRev + 1; rev <= fileRev; rev++) {
    const receipt = record.receipts.find(r =>
      r.revision === rev && r.action === "engage" && r.changed === true && r.audit === "deferred",
    );
    if (!receipt) return undefined;
    covered.push(receipt);
  }
  return covered;
}

function bumpEpochGens(view: ChainHaltView, epochs: HaltEpochsV2): void {
  view.epochs = structuredClone(epochs);
  view.maxHostGen = Math.max(view.maxHostGen, epochs.hostGen);
  for (const [pid, g] of Object.entries(epochs.projectGens)) {
    view.maxProjectGens[pid] = Math.max(view.maxProjectGens[pid] ?? 0, g);
  }
}

export function reconcileGenesisIfEmpty(
  store: EvidenceStore,
  chain: AuditChain,
  halt: HaltService,
  snap: HaltSnapshot,
  delegationDigest?: () => string | undefined,
): { head: AuditHead; holds: Set<AuditHoldReason>; snap: HaltSnapshot } {
  const holds = new Set<AuditHoldReason>();
  const fileRecord = snap.recordState.state === "readable" ? snap.recordState.record : undefined;
  const fileEpochs = snap.epochsState.state === "readable" ? snap.epochsState.epochs : undefined;
  const hadChainRef = Boolean(fileRecord?.chainRef || fileEpochs?.chainRef);

  let epochsToUse: HaltEpochsV2;
  if (fileEpochs) {
    epochsToUse = fileEpochs;
  } else {
    epochsToUse = {
      version: 2,
      revision: 0,
      host: randomUUID(),
      hostGen: 1,
      projects: {},
      projectGens: {},
    };
    if (snap.epochsState.state === "unreadable") holds.add("epoch-unreadable");
  }
  if (snap.recordState.state === "unreadable") holds.add("halt-unreadable");
  if (hadChainRef) holds.add("chain-missing");

  const recordToUse = fileRecord ?? emptyHaltRecord();
  const baseline: HaltSide = {
    haltRevision: recordToUse.revision,
    haltDigest: haltRecordDigest(recordToUse),
    haltEpochRevision: epochsToUse.revision,
    haltEpochDigest: haltEpochsDigest(epochsToUse),
  };

  const durableGenesisHolds = [...holds].filter(h => !TRANSIENT_HOLD_REASONS.has(h));
  const delDigest = delegationDigest?.();

  store.write(tx => {
    chain.ensureGenesisInTx(tx, baseline, {
      halts: recordToUse.halts,
      epochs: snap.epochsState.state === "unreadable" ? undefined : epochsToUse,
      ...(delDigest ? { delegationDigest: delDigest } : {}),
      ...(durableGenesisHolds.length > 0 ? { holds: durableGenesisHolds } : {}),
    });
    if (durableGenesisHolds.length > 0) syncUnresolvedHoldsInTx(tx, chain, new Set(durableGenesisHolds));
  });

  const head = chain.head()!;
  const chainRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: head.seq };

  if (!hadChainRef) {
    const writeRec = snap.recordState.state !== "unreadable"
      ? { ...recordToUse, version: 2 as const, chainRef }
      : undefined;
    const writeEp = snap.epochsState.state !== "unreadable"
      ? { ...epochsToUse, version: 2 as const, chainRef }
      : undefined;
    if (writeRec || writeEp) {
      const res = halt.applyReconciledFiles({
        ...(writeRec ? { record: writeRec } : {}),
        ...(writeEp ? { epochs: writeEp } : {}),
      });
      if (!res.recordOk) {
        if (recordToUse.halts.length > 0) halt.retainConservativeHalts(recordToUse.halts);
        holds.add("halt-unreadable");
        holds.add("chain-lag");
      }
      if (!res.epochsOk) {
        holds.add("epoch-unreadable");
        holds.add("chain-lag");
      }
    }
  }
  return { head, holds, snap: halt.snapshot() };
}

export function reconcileLocalFiles(options: {
  store: EvidenceStore;
  chain: AuditChain;
  halt: HaltService;
  head: AuditHead;
  haltView: ChainHaltView;
  snap: HaltSnapshot;
  delegationDigest?: () => string | undefined;
  overrides?: ReconcileRulesOverrides;
}): ReconcileLocalResult {
  const { store, chain, halt, overrides } = options;
  let head = options.head;
  const view = options.haltView;
  let snap = options.snap;
  const holds = new Set<AuditHoldReason>(view.unresolvedHolds);
  const initialDurableCount = [...holds].filter(h => !TRANSIENT_HOLD_REASONS.has(h)).length;
  let changed = false;
  let writeFailed = false;

  const fileRecord = snap.recordState.state === "readable" ? snap.recordState.record : undefined;
  const fileEpochs = snap.epochsState.state === "readable" ? snap.epochsState.epochs : undefined;

  for (const ref of [fileRecord?.chainRef, fileEpochs?.chainRef]) {
    const refStatus = checkChainRef(ref, head);
    if (refStatus !== "ok") holds.add(refStatus);
  }

  let epochsHandledByHalt = false;
  let epochsAlreadyReminted = false;

  const remintEpochsForRollback = (minRev: number): boolean => {
    holds.add("epoch-rollback");
    view.unresolvedHolds.add("epoch-rollback");
    if (!store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, chain, view.unresolvedHolds))) {
      holds.add("chain-lag");
      writeFailed = true;
      return false;
    }
    const nextRev = minRev + 1;
    const reminted = halt.buildRemintedEpochs({
      revision: nextRev,
      minHostGen: view.maxHostGen,
      minProjectGens: view.maxProjectGens,
      extraProjectIds: [
        ...view.halts.flatMap(h => h.scope === "project" ? [h.projectId] : []),
        ...(fileRecord?.halts.flatMap(h => h.scope === "project" ? [h.projectId] : []) ?? []),
      ],
    });
    const preRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: head.seq };
    const wrote = halt.applyReconciledFiles({ epochs: { ...reminted, chainRef: preRef } });
    if (!wrote.epochsOk) {
      holds.add("epoch-unreadable");
      holds.add("chain-lag");
      writeFailed = true;
      return false;
    }
    const toSide: HaltSide = {
      ...view.side,
      haltEpochRevision: reminted.revision,
      haltEpochDigest: haltEpochsDigest(reminted),
    };
    const app = store.write(tx => appendChunkedEpochsTransitionInTx(tx, chain, {
      action: "halt.epochs.reminted",
      requestId: randomUUID(),
      epochGens: { hostGen: reminted.hostGen, projectGens: reminted.projectGens },
      from: { ...view.side },
      to: toSide,
      reason: "rollback",
    }));
    const postRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: app.seq };
    halt.applyReconciledFiles({ epochs: { ...reminted, chainRef: postRef } });
    view.side = toSide;
    bumpEpochGens(view, reminted);
    head = { ...head, seq: app.seq, hash: app.hash };
    snap = halt.snapshot();
    holds.add("epoch-rollback");
    changed = true;
    epochsHandledByHalt = true;
    epochsAlreadyReminted = true;
    return true;
  };

  if (snap.epochsState.state === "unreadable") {
    holds.add("epoch-unreadable");
  } else if (snap.epochsState.state === "missing") {
    const nextRev = view.side.haltEpochRevision + 1;
    const fresh = halt.buildRemintedEpochs({
      revision: nextRev,
      minHostGen: view.maxHostGen,
      minProjectGens: view.maxProjectGens,
      extraProjectIds: view.halts.flatMap(h => h.scope === "project" ? [h.projectId] : []),
    });
    const preRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: head.seq };
    const wrote = halt.applyReconciledFiles({ epochs: { ...fresh, chainRef: preRef } });
    if (!wrote.epochsOk) {
      holds.add("epoch-unreadable");
      holds.add("chain-lag");
      writeFailed = true;
    } else {
      const toSide: HaltSide = {
        ...view.side,
        haltEpochRevision: fresh.revision,
        haltEpochDigest: haltEpochsDigest(fresh),
      };
      const app = store.write(tx => appendChunkedEpochsTransitionInTx(tx, chain, {
        action: "halt.epochs.minted",
        requestId: randomUUID(),
        epochGens: { hostGen: fresh.hostGen, projectGens: fresh.projectGens },
        from: { ...view.side },
        to: toSide,
        reason: "missing",
      }));
      const postRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: app.seq };
      halt.applyReconciledFiles({ epochs: { ...fresh, chainRef: postRef } });
      view.side = toSide;
      bumpEpochGens(view, fresh);
      head = { ...head, seq: app.seq, hash: app.hash };
      snap = halt.snapshot();
      changed = true;
      epochsHandledByHalt = true;
    }
  } else {
    const fEp = { haltEpochRevision: snap.haltEpochRevision, haltEpochDigest: snap.haltEpochDigest };
    const matchesChain = sideEqualsEpochs(view.side, fEp);
    const matchesPendingTo = view.pendingIntent !== undefined && sideEqualsEpochs(view.pendingIntent.detail.to, fEp);
    const epochsFromPriorRestoreEpoch = fileEpochs?.chainRef !== undefined
      && fileEpochs.chainRef.instanceId === head.instanceId
      && fileEpochs.chainRef.restoreEpoch < head.restoreEpoch;
    if (!matchesChain && !matchesPendingTo) {
      if (epochsFromPriorRestoreEpoch
        || snap.haltEpochRevision < view.side.haltEpochRevision
        || (snap.haltEpochRevision === view.side.haltEpochRevision && snap.haltEpochDigest !== view.side.haltEpochDigest)) {
        if (overrides?.skipP4Remint) {
          view.side = { ...view.side, ...fEp };
        } else {
          remintEpochsForRollback(Math.max(snap.haltEpochRevision, view.side.haltEpochRevision));
        }
      }
    }
  }

  const recordFromPriorRestoreEpoch = fileRecord?.chainRef !== undefined
    && fileRecord.chainRef.instanceId === head.instanceId
    && fileRecord.chainRef.restoreEpoch < head.restoreEpoch;
  const pendingFollowedByDeferred = snap.recordState.state === "readable"
    && view.pendingIntent?.action === "halt.engage.intent"
    && view.pendingIntent.detail.entry !== undefined
    && !overrides?.skipH2
    && snap.haltRevision > view.pendingIntent.detail.to.haltRevision
    && snap.recordState.record.halts.some(h => h.haltId === view.pendingIntent!.detail.entry!.haltId || sameHaltScope(h, view.pendingIntent!.detail.entry!))
    ? findDeferredEngageSequence(
        view.pendingIntent.detail.to.haltRevision,
        snap.haltRevision,
        unionHalts([view.pendingIntent.detail.entry], view.halts),
        snap.recordState.record,
      )
    : undefined;
  const deferredEngage = !pendingFollowedByDeferred
    && snap.recordState.state === "readable"
    && snap.haltRevision > view.side.haltRevision
    ? findDeferredEngageSequence(view.side.haltRevision, snap.haltRevision, view.halts, snap.recordState.record)
    : undefined;
  const fHalt = { haltRevision: snap.haltRevision, haltDigest: snap.haltDigest };
  if (snap.recordState.state === "unreadable") {
    holds.add("halt-unreadable");
  } else if (snap.recordState.state === "readable" && sideEqualsHalt(view.side, fHalt)) {
    if (view.pendingIntent && sideEqualsHalt(view.pendingIntent.detail.from, fHalt)) {
      const pending = view.pendingIntent;
      const app = store.write(tx => chain.appendInTx(tx, {
        action: "halt.intent.abandoned",
        actor: HOST_ACTOR,
        object: { kind: "halt-scope", id: pending.detail.target?.scope === "project" ? pending.detail.target.projectId : "host" },
        detail: {
          v: 1,
          requestId: pending.detail.requestId,
          kind: "abandon",
          ...(pending.detail.target ? { target: pending.detail.target } : {}),
          intentSeq: pending.seq,
          from: pending.detail.from,
          to: pending.detail.from,
          reason: "crash",
        } satisfies HaltTransitionDetail,
      }));
      view.pendingIntent = undefined;
      head = { ...head, seq: app.seq, hash: app.hash };
      changed = true;
    }
  } else if (view.pendingIntent && sideEqualsHalt(view.pendingIntent.detail.to, fHalt) && !overrides?.skipH2) {
    const pending = view.pendingIntent;
    let epochsSafe = true;
    if (snap.epochsState.state === "readable") {
      const fEp = { haltEpochRevision: snap.haltEpochRevision, haltEpochDigest: snap.haltEpochDigest };
      const epOk = sideEqualsEpochs(pending.detail.to, fEp)
        || snap.haltEpochRevision > pending.detail.to.haltEpochRevision;
      if (!epOk && !overrides?.skipP4Remint) {
        epochsSafe = remintEpochsForRollback(
          Math.max(snap.haltEpochRevision, view.side.haltEpochRevision, pending.detail.to.haltEpochRevision),
        );
      }
    }
    if (epochsSafe) {
      const appliedAction = pending.action === "halt.engage.intent" ? "halt.engage.applied" : "halt.release.applied";
      const fEp = snap.epochsState.state === "readable"
        ? { haltEpochRevision: snap.haltEpochRevision, haltEpochDigest: snap.haltEpochDigest }
        : { haltEpochRevision: view.side.haltEpochRevision, haltEpochDigest: view.side.haltEpochDigest };
      const toSide: HaltSide = { ...fHalt, ...fEp };
      const detail: HaltTransitionDetail = {
        ...pending.detail,
        intentSeq: pending.seq,
        to: toSide,
        ...(snap.epochsState.state === "readable"
          ? { epochGens: { hostGen: snap.epochsState.epochs.hostGen, projectGens: snap.epochsState.epochs.projectGens } }
          : {}),
        reason: "crash",
      };
      delete detail.epochs;
      const app = store.write(tx => chain.appendInTx(tx, {
        action: appliedAction,
        actor: HOST_ACTOR,
        object: { kind: "halt-scope", id: pending.detail.target?.scope === "project" ? pending.detail.target.projectId : "host" },
        detail,
      }));
      view.pendingIntent = undefined;
      view.side = toSide;
      if (appliedAction === "halt.engage.applied" && pending.detail.entry) {
        view.halts = unionHalts([pending.detail.entry], view.halts);
      } else if (appliedAction === "halt.release.applied" && pending.detail.target) {
        const target = pending.detail.target;
        view.halts = view.halts.filter(h => !(h.scope === target.scope && (target.scope === "host" || h.projectId === target.projectId)));
        view.appliedReleaseRequestIds.add(pending.detail.requestId);
      }
      if (snap.epochsState.state === "readable") {
        bumpEpochGens(view, snap.epochsState.epochs);
      }
      head = { ...head, seq: app.seq, hash: app.hash };
      changed = true;
      epochsHandledByHalt = true;
    }
  } else if (snap.recordState.state === "readable" && view.pendingIntent && sideEqualsHalt(view.pendingIntent.detail.from, fHalt)) {
    const pending = view.pendingIntent;
    const app = store.write(tx => chain.appendInTx(tx, {
      action: "halt.intent.abandoned",
      actor: HOST_ACTOR,
      object: { kind: "halt-scope", id: pending.detail.target?.scope === "project" ? pending.detail.target.projectId : "host" },
      detail: {
        v: 1,
        requestId: pending.detail.requestId,
        kind: "abandon",
        ...(pending.detail.target ? { target: pending.detail.target } : {}),
        intentSeq: pending.seq,
        from: pending.detail.from,
        to: pending.detail.from,
        reason: "crash",
      } satisfies HaltTransitionDetail,
    }));
    view.pendingIntent = undefined;
    head = { ...head, seq: app.seq, hash: app.hash };
    changed = true;
  } else if ((pendingFollowedByDeferred || deferredEngage) && snap.recordState.state === "readable") {
    const finalRecord = snap.recordState.record;
    if (pendingFollowedByDeferred && view.pendingIntent) {
      const pending = view.pendingIntent;
      const appPending = store.write(tx => chain.appendInTx(tx, {
        action: "halt.engage.applied",
        actor: HOST_ACTOR,
        object: { kind: "halt-scope", id: pending.detail.target?.scope === "project" ? pending.detail.target.projectId : "host" },
        detail: {
          ...pending.detail,
          intentSeq: pending.seq,
          reason: "crash",
        },
      }));
      view.pendingIntent = undefined;
      view.side = { ...pending.detail.to };
      if (pending.detail.entry) view.halts = unionHalts([pending.detail.entry], view.halts);
      head = { ...head, seq: appPending.seq, hash: appPending.hash };
    }
    const sequence = pendingFollowedByDeferred ?? deferredEngage!;
    const baseRev = view.side.haltRevision;
    let runningHalts = [...view.halts];
    let runningSide = { ...view.side };
    for (let i = 0; i < sequence.length; i++) {
      const receipt = sequence[i]!;
      const rev = baseRev + i + 1;
      const entry = finalRecord.halts.find(h => h.haltId === receipt.haltId);
      if (entry && !runningHalts.some(h => sameHaltScope(h, entry))) runningHalts = [...runningHalts, entry];
      const isLast = i === sequence.length - 1;
      const nextHalts = isLast ? finalRecord.halts : runningHalts;
      const toSide: HaltSide = {
        haltRevision: rev,
        haltDigest: haltRecordDigest({ revision: rev, halts: nextHalts }),
        haltEpochRevision: isLast && snap.epochsState.state === "readable" ? snap.haltEpochRevision : runningSide.haltEpochRevision,
        haltEpochDigest: isLast && snap.epochsState.state === "readable" ? snap.haltEpochDigest : runningSide.haltEpochDigest,
      };
      const app = store.write(tx => appendChunkedHaltTransitionInTx(tx, chain, {
        action: "halt.observed",
        requestId: receipt.requestId,
        kind: "observe",
        objectId: entry?.scope === "project" ? entry.projectId : "host",
        ...(entry ? { entry } : {}),
        halts: nextHalts,
        ...(isLast && snap.epochsState.state === "readable"
          ? { epochGens: { hostGen: snap.epochsState.epochs.hostGen, projectGens: snap.epochsState.epochs.projectGens } }
          : {}),
        from: runningSide,
        to: toSide,
        reason: "deferred",
      }));
      runningSide = toSide;
      head = { ...head, seq: app.seq, hash: app.hash };
    }
    view.side = runningSide;
    view.halts = structuredClone(finalRecord.halts);
    if (snap.epochsState.state === "readable") {
      bumpEpochGens(view, snap.epochsState.epochs);
      epochsHandledByHalt = true;
    }
    changed = true;
  } else if (!recordFromPriorRestoreEpoch && snap.haltRevision > view.side.haltRevision) {
    holds.add("halt-ahead-unverified");
  } else {
    const fileMissing = snap.recordState.state === "missing";
    if (overrides?.skipH6Reinstate) {
      view.side = { ...view.side, ...fHalt };
      view.halts = fileRecord ? structuredClone(fileRecord.halts) : [];
      holds.add("halt-rollback");
    } else {
      const mergedHalts = unionHalts(view.halts, fileRecord?.halts ?? []);
      const nextHaltRev = Math.max(snap.haltRevision, view.side.haltRevision) + 1;
      const scopeIds = mergedHalts.flatMap(h => h.scope === "project" ? [h.projectId] : []);
      let nextEpochs: HaltEpochsV2;
      if (epochsAlreadyReminted && snap.epochsState.state === "readable") {
        nextEpochs = snap.epochsState.epochs;
      } else {
        const nextEpRev = Math.max(snap.haltEpochRevision, view.side.haltEpochRevision) + 1;
        nextEpochs = halt.buildRemintedEpochs({
          revision: nextEpRev,
          minHostGen: view.maxHostGen,
          minProjectGens: view.maxProjectGens,
          extraProjectIds: scopeIds,
        });
      }
      const nowMs = Date.now();
      const addedReceipts: HaltReceiptV2[] = mergedHalts.length > 0
        ? mergedHalts.map((entry, idx) => ({
            requestId: randomUUID(),
            action: "engage",
            fingerprint: createHash("sha256").update(JSON.stringify({ action: "reinstate", revision: nextHaltRev, haltId: entry.haltId })).digest("hex"),
            haltId: entry.haltId,
            changed: true,
            at: nowMs,
            by: RECONCILE_HALT_ACTOR,
            settled: false,
            outcomes: [],
            ...(idx === mergedHalts.length - 1 ? { revision: nextHaltRev } : {}),
            audit: "recorded",
          }))
        : [{
            requestId: randomUUID(),
            action: "engage",
            fingerprint: createHash("sha256").update(JSON.stringify({ action: "reinstate", revision: nextHaltRev })).digest("hex"),
            changed: true,
            at: nowMs,
            by: RECONCILE_HALT_ACTOR,
            settled: true,
            outcomes: [],
            revision: nextHaltRev,
            audit: "recorded",
          }];
      const nextRecordBase: HaltRecordV2 = {
        version: 2,
        revision: nextHaltRev,
        halts: mergedHalts,
        receipts: trimHaltReceipts([...(fileRecord?.receipts ?? []), ...addedReceipts]),
      };
      holds.add("halt-rollback");
      view.unresolvedHolds.add("halt-rollback");
      const holdSaved = store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, chain, view.unresolvedHolds));
      if (!holdSaved) {
        if (mergedHalts.length > 0) halt.retainConservativeHalts(mergedHalts);
        holds.add("halt-unreadable");
        holds.add("chain-lag");
        writeFailed = true;
      } else {
        const preRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: head.seq };
        const wrote = halt.applyReconciledFiles({
          epochs: { ...nextEpochs, chainRef: preRef },
          record: { ...nextRecordBase, chainRef: preRef },
        });
        if (!wrote.ok) {
          if (mergedHalts.length > 0) halt.retainConservativeHalts(mergedHalts);
          holds.add("halt-rollback");
          if (!wrote.recordOk) holds.add("halt-unreadable");
          if (!wrote.epochsOk) holds.add("epoch-unreadable");
          holds.add("chain-lag");
          writeFailed = true;
        } else {
          const toSide: HaltSide = {
            haltRevision: nextHaltRev,
            haltDigest: haltRecordDigest(nextRecordBase),
            haltEpochRevision: nextEpochs.revision,
            haltEpochDigest: haltEpochsDigest(nextEpochs),
          };
          const app = store.write(tx => appendChunkedHaltTransitionInTx(tx, chain, {
            action: "halt.reinstated",
            requestId: addedReceipts.at(-1)!.requestId,
            kind: "reinstate",
            halts: mergedHalts,
            epochGens: { hostGen: nextEpochs.hostGen, projectGens: nextEpochs.projectGens },
            from: { ...view.side },
            to: toSide,
            reason: fileMissing ? "missing" : "rollback",
          }));
          const postRef: ChainRef = { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: app.seq };
          halt.applyReconciledFiles({
            epochs: { ...nextEpochs, chainRef: postRef },
            record: { ...nextRecordBase, chainRef: postRef },
          });
          view.pendingIntent = undefined;
          view.side = toSide;
          view.halts = mergedHalts;
          bumpEpochGens(view, nextEpochs);
          head = { ...head, seq: app.seq, hash: app.hash };
          snap = halt.snapshot();
          holds.add("halt-rollback");
          changed = true;
          epochsHandledByHalt = true;
        }
      }
    }
  }

  if (!epochsHandledByHalt && !writeFailed && snap.epochsState.state === "readable") {
    const readableEpochs = snap.epochsState.epochs;
    const fEp = { haltEpochRevision: snap.haltEpochRevision, haltEpochDigest: snap.haltEpochDigest };
    if (!sideEqualsEpochs(view.side, fEp) && snap.haltEpochRevision > view.side.haltEpochRevision) {
      const toSide: HaltSide = { ...view.side, ...fEp };
      const app = store.write(tx => appendChunkedEpochsTransitionInTx(tx, chain, {
        action: "halt.epochs.observed",
        requestId: randomUUID(),
        epochGens: { hostGen: readableEpochs.hostGen, projectGens: readableEpochs.projectGens },
        from: { ...view.side },
        to: toSide,
      }));
      view.side = toSide;
      bumpEpochGens(view, readableEpochs);
      head = { ...head, seq: app.seq, hash: app.hash };
      changed = true;
    }
  }

  if (options.delegationDigest && (view.delegation.lastDigest || view.delegation.pendingIntent)) {
    const currentDigest = options.delegationDigest();
    if (currentDigest !== undefined) {
      if (view.delegation.pendingIntent) {
        const pending = view.delegation.pendingIntent;
        if (currentDigest === pending.toDigest) {
          const app = store.write(tx => chain.appendInTx(tx, {
            action: "permission.delegation.applied",
            actor: HOST_ACTOR,
            object: { kind: "delegation", id: pending.requestId },
            detail: { v: 1, requestId: pending.requestId, fromDigest: pending.fromDigest, toDigest: pending.toDigest, reason: "crash" },
          }));
          view.delegation.pendingIntent = undefined;
          view.delegation.lastDigest = pending.toDigest;
          head = { ...head, seq: app.seq, hash: app.hash };
          changed = true;
        } else if (currentDigest === pending.fromDigest) {
          view.delegation.pendingIntent = undefined;
        } else {
          holds.add("halt-rollback");
        }
      } else if (view.delegation.lastDigest && currentDigest !== view.delegation.lastDigest) {
        holds.add("halt-rollback");
      }
    }
  }

  const durableAfter = [...holds].filter(h => !TRANSIENT_HOLD_REASONS.has(h));
  for (const h of durableAfter) view.unresolvedHolds.add(h);
  if (durableAfter.length > initialDurableCount) {
    store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, chain, view.unresolvedHolds));
  }

  const clean = !writeFailed && !view.pendingIntent && !holds.has("halt-unreadable") && !holds.has("epoch-unreadable");
  return { head, haltView: view, holds, changed, clean };
}
