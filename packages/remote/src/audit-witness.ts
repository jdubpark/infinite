import type {
  AuditAction,
  AuditHoldReason,
  AuditProofPage,
  AuditProofRow,
  RestoreCurrentSummary,
  SignedCheckpoint,
  WitnessAlarm,
  WitnessAlarmCode,
  WitnessPendingProof,
  WitnessRecord,
  WitnessRequest,
} from "./audit-types.js";
import { normalizeCheckpointPublicKey, verifyCheckpointSignature, verifyProofRows } from "./audit-hash.js";

export type WitnessTransport = {
  fetchProof(afterSeq: number, limit: number): Promise<AuditProofPage>;
  fetchRestoreCurrent(): Promise<RestoreCurrentSummary | undefined>;
  postWitness(request: WitnessRequest): Promise<void>;
  requestId(): string;
};

export type WitnessEvaluationOptions = {
  connection: string;
  stored: WitnessRecord | undefined;
  incoming: SignedCheckpoint;
  role: "owner" | "controller" | "viewer";
  holdReasons?: readonly AuditHoldReason[];
  transport: WitnessTransport;
  persistRecord?: (record: WitnessRecord) => Promise<void> | void;
  maxProofRowsPerRefresh?: number;
  now?: () => string;
  expectedPublicKey?: string;
  acceptSeqRegression?: boolean;
  acceptUnackedRestoreEpoch?: boolean;
};

export type WitnessEvaluationResult = {
  record: WitnessRecord | undefined;
  outcome:
    | "pinned"
    | "unchanged"
    | "advanced"
    | "pending-proof"
    | "restored"
    | "restore-prompt"
    | "alarm";
  alarm?: WitnessAlarm;
  restorePrompt?: {
    summary: RestoreCurrentSummary;
    lostRows: number;
    observed: SignedCheckpoint;
  };
  restoreNotice?: {
    summary: RestoreCurrentSummary;
    lostRows: number;
  };
};

const HALT_CHANGE_ACTIONS: ReadonlySet<AuditAction> = new Set([
  "halt.engage.applied",
  "halt.release.applied",
  "halt.observed",
  "halt.reinstated",
]);

const EPOCH_CHANGE_ACTIONS: ReadonlySet<AuditAction> = new Set([
  ...HALT_CHANGE_ACTIONS,
  "halt.epochs.minted",
  "halt.epochs.observed",
  "halt.epochs.reminted",
]);

const PAGE_LIMIT = 500;
const MAX_PENDING_REPORTS = 16;

export type HeaderCompareResult =
  | { kind: "first-contact" }
  | { kind: "unchanged" }
  | { kind: "advance" }
  | { kind: "restore" }
  | { kind: "alarm"; code: WitnessAlarmCode };

export function compareCheckpointHeader(
  stored: WitnessRecord | undefined,
  incoming: SignedCheckpoint,
  options?: { acceptSeqRegression?: boolean; expectedPublicKey?: string },
): HeaderCompareResult {
  if (!verifyCheckpointSignature(incoming)) {
    return { kind: "alarm", code: "signature-invalid" };
  }
  if (options?.expectedPublicKey !== undefined) {
    const expected = normalizeCheckpointPublicKey(options.expectedPublicKey);
    if (!expected || incoming.publicKey !== expected || (stored && stored.publicKey !== expected)) {
      return { kind: "alarm", code: "identity-changed" };
    }
  }
  if (!stored) return { kind: "first-contact" };
  const w = stored.signed.checkpoint;
  const c = incoming.checkpoint;
  if (incoming.publicKey !== stored.publicKey) {
    return { kind: "alarm", code: "identity-changed" };
  }
  if (c.instanceId !== stored.instanceId) {
    return { kind: "alarm", code: "instance-changed" };
  }
  if (c.restoreEpoch < stored.restoreEpoch) {
    return { kind: "alarm", code: "restore-epoch-regressed" };
  }
  if (c.restoreEpoch > stored.restoreEpoch) {
    return { kind: "restore" };
  }
  if (c.seq < w.seq) {
    if (options?.acceptSeqRegression) return { kind: "unchanged" };
    return { kind: "alarm", code: "seq-regressed" };
  }
  if (c.seq === w.seq) {
    if (c.headHash !== w.headHash) {
      return { kind: "alarm", code: "head-diverged" };
    }
    if (
      c.haltRevision !== w.haltRevision
      || c.haltDigest !== w.haltDigest
      || c.haltEpochRevision !== w.haltEpochRevision
      || c.haltEpochDigest !== w.haltEpochDigest
    ) {
      return { kind: "alarm", code: "halt-changed-without-chain-entry" };
    }
    return { kind: "unchanged" };
  }
  if (
    c.haltRevision < w.haltRevision
    || (c.haltRevision === w.haltRevision && c.haltDigest !== w.haltDigest)
  ) {
    return { kind: "alarm", code: "halt-reverted" };
  }
  if (
    c.haltEpochRevision < w.haltEpochRevision
    || (c.haltEpochRevision === w.haltEpochRevision && c.haltEpochDigest !== w.haltEpochDigest)
  ) {
    return { kind: "alarm", code: "epoch-reverted" };
  }
  return { kind: "advance" };
}

async function collectProofChunk(
  transport: WitnessTransport,
  startAfter: number,
  targetSeq: number,
  maxRows: number,
  expectedInstanceId: string,
  expectedRestoreEpoch: number,
): Promise<{ rows: AuditProofRow[]; reachedTarget: boolean; mismatched: boolean }> {
  const rows: AuditProofRow[] = [];
  let cursor = startAfter;
  let remaining = Math.min(maxRows, Math.max(0, targetSeq - startAfter));
  while (remaining > 0 && cursor < targetSeq) {
    const limit = Math.min(PAGE_LIMIT, remaining);
    const page = await transport.fetchProof(cursor, limit);
    if (page.instanceId !== expectedInstanceId || page.restoreEpoch !== expectedRestoreEpoch) {
      return { rows, reachedTarget: false, mismatched: true };
    }
    if (page.rows.length === 0) break;
    for (const row of page.rows) {
      if (row.seq > targetSeq) break;
      rows.push(row);
      cursor = row.seq;
      remaining -= 1;
      if (remaining === 0 || cursor >= targetSeq) break;
    }
    if (!page.more) break;
  }
  return { rows, reachedTarget: cursor === targetSeq, mismatched: false };
}

function makeAlarm(code: WitnessAlarmCode, observed: SignedCheckpoint, raisedAt: string): WitnessAlarm {
  return { code, raisedAt, observed };
}

function enqueueReports(existing: readonly WitnessRequest[] | undefined, added: readonly WitnessRequest[]): WitnessRequest[] {
  const next = [...(existing ?? [])];
  for (const item of added) {
    if (item.kind === "ack") {
      for (let i = next.length - 1; i >= 0; i--) {
        if (next[i]!.kind === "ack") next.splice(i, 1);
      }
    }
    next.push(item);
  }
  return next.slice(-MAX_PENDING_REPORTS);
}

async function persistAndFlushReports(
  record: WitnessRecord,
  transport: WitnessTransport,
  persistRecord?: (record: WitnessRecord) => Promise<void> | void,
): Promise<WitnessRecord> {
  await persistRecord?.(record);
  const queue = record.pendingReports;
  if (!queue || queue.length === 0) return record;
  const remaining: WitnessRequest[] = [];
  let flushedAny = false;
  for (const req of queue) {
    try {
      await transport.postWitness(req);
      flushedAny = true;
    } catch {
      remaining.push(req);
    }
  }
  if (!flushedAny) return record;
  const { pendingReports: _old, ...rest } = record;
  const updated: WitnessRecord = remaining.length > 0 ? { ...rest, pendingReports: remaining } : rest;
  await persistRecord?.(updated);
  return updated;
}

export async function evaluateWitnessCheckpoint(options: WitnessEvaluationOptions): Promise<WitnessEvaluationResult> {
  const { connection, stored, incoming, role, transport, persistRecord } = options;
  const maxRows = options.maxProofRowsPerRefresh ?? 200_000;
  const now = (options.now ?? (() => new Date().toISOString()))();
  const header = compareCheckpointHeader(stored, incoming, {
    acceptSeqRegression: options.acceptSeqRegression,
    expectedPublicKey: options.expectedPublicKey,
  });

  const loadVerifiedUnackedRestorePrompt = async (
    currentRecord: WitnessRecord,
  ): Promise<{ record: WitnessRecord; restorePrompt?: WitnessEvaluationResult["restorePrompt"] }> => {
    if (role !== "owner") return { record: currentRecord };
    if (!options.holdReasons?.includes("restore-unacknowledged")) return { record: currentRecord };
    const c = incoming.checkpoint;
    try {
      const summary = await transport.fetchRestoreCurrent();
      if (
        !summary
        || summary.acknowledged
        || summary.instanceId !== c.instanceId
        || summary.restoreEpoch !== c.restoreEpoch
        || summary.base.seq < 0
        || summary.base.seq > c.seq
      ) {
        return { record: currentRecord };
      }
      const prior = currentRecord.pendingProof;
      const canResume = Boolean(
        prior
        && prior.mode === "alarm-restore"
        && prior.targetRestoreEpoch === c.restoreEpoch
        && prior.restoreBaseSeq === summary.base.seq
        && prior.restoreBaseHash === summary.base.headHash
        && prior.lastSeq >= summary.base.seq
        && prior.lastSeq < c.seq,
      );
      const startAfter = canResume ? prior!.lastSeq : summary.base.seq;
      const startPrevHash = canResume
        ? prior!.lastHash
        : summary.base.seq === 0 ? undefined : summary.base.headHash;
      let sawDeclared = canResume ? Boolean(prior!.sawRestoreDeclared) : false;

      const { rows, reachedTarget, mismatched } = await collectProofChunk(
        transport,
        startAfter,
        c.seq,
        maxRows,
        c.instanceId,
        c.restoreEpoch,
      );
      if (mismatched || rows.length === 0) return { record: currentRecord };
      const verified = verifyProofRows(
        c.instanceId,
        rows,
        startAfter + 1,
        startPrevHash,
        reachedTarget ? { seq: c.seq, hash: c.headHash } : undefined,
      );
      if (!verified.ok) return { record: currentRecord };
      if (rows.some(row => row.action === "restore.declared")) sawDeclared = true;
      if (!reachedTarget) {
        const pendingProof: WitnessPendingProof = {
          mode: "alarm-restore",
          targetRestoreEpoch: c.restoreEpoch,
          targetSeq: c.seq,
          targetHeadHash: c.headHash,
          lastSeq: verified.lastSeq,
          lastHash: verified.lastHash,
          sawHaltAction: false,
          sawEpochAction: false,
          restoreBaseSeq: summary.base.seq,
          restoreBaseHash: summary.base.headHash,
          sawRestoreDeclared: sawDeclared,
        };
        const updated: WitnessRecord = {
          ...currentRecord,
          pendingProofFrom: verified.lastSeq,
          pendingProof,
        };
        await persistRecord?.(updated);
        return { record: updated };
      }
      if (!sawDeclared) return { record: currentRecord };
      let finalRecord = currentRecord;
      if (currentRecord.pendingProof?.mode === "alarm-restore") {
        const { pendingProofFrom: _pendingFrom, pendingProof: _pending, ...rest } = currentRecord;
        finalRecord = rest;
        await persistRecord?.(finalRecord);
      }
      const lostRows = Math.max(0, finalRecord.signed.checkpoint.seq - summary.base.seq);
      return { record: finalRecord, restorePrompt: { summary, lostRows, observed: incoming } };
    } catch {
      return { record: currentRecord };
    }
  };

  const raiseAlarm = async (code: WitnessAlarmCode): Promise<WitnessEvaluationResult> => {
    const alarm = makeAlarm(code, incoming, now);
    if (!stored) {
      return { record: undefined, outcome: "alarm", alarm };
    }
    const report: WitnessRequest = {
      requestId: transport.requestId(),
      kind: "regression",
      seen: stored.signed,
      observed: incoming,
      alarm,
    };
    const nextRecord: WitnessRecord = {
      ...stored,
      alarm,
      pendingReports: enqueueReports(stored.pendingReports, [report]),
    };
    const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
    const canOfferRestoreAck = code !== "identity-changed"
      && code !== "instance-changed"
      && code !== "signature-invalid";
    const loaded = canOfferRestoreAck
      ? await loadVerifiedUnackedRestorePrompt(flushed)
      : { record: flushed };
    return {
      record: loaded.record,
      outcome: "alarm",
      alarm,
      ...(loaded.restorePrompt ? { restorePrompt: loaded.restorePrompt } : {}),
    };
  };

  if (header.kind === "alarm") return raiseAlarm(header.code);

  if (header.kind === "first-contact") {
    const ack: WitnessRequest = { requestId: transport.requestId(), kind: "ack", seen: incoming };
    const record: WitnessRecord = {
      version: 1,
      connection,
      instanceId: incoming.checkpoint.instanceId,
      publicKey: incoming.publicKey,
      restoreEpoch: incoming.checkpoint.restoreEpoch,
      signed: incoming,
      seenAt: now,
      pendingReports: [ack],
    };
    const flushed = await persistAndFlushReports(record, transport, persistRecord);
    return { record: flushed, outcome: "pinned" };
  }

  if (header.kind === "unchanged") {
    const { alarm: _cleared, pendingProofFrom: _pendingFrom, pendingProof: _pending, ...base } = stored!;
    const nextRecord: WitnessRecord = {
      ...base,
      ...(options.acceptSeqRegression ? { signed: incoming } : {}),
      seenAt: now,
    };
    const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
    return { record: flushed, outcome: "unchanged" };
  }

  if (header.kind === "advance") {
    const w = stored!.signed.checkpoint;
    const c = incoming.checkpoint;
    const priorPending = stored!.pendingProof;
    const canResume = Boolean(
      priorPending
      && priorPending.mode === "advance"
      && priorPending.targetRestoreEpoch === c.restoreEpoch
      && priorPending.lastSeq > w.seq
      && priorPending.lastSeq < c.seq,
    );
    const startAfter = canResume ? priorPending!.lastSeq : w.seq;
    const startPrevHash = canResume ? priorPending!.lastHash : w.headHash;
    let sawHaltAction = canResume ? priorPending!.sawHaltAction : false;
    let sawEpochAction = canResume ? priorPending!.sawEpochAction : false;

    const { rows, reachedTarget, mismatched } = await collectProofChunk(
      transport,
      startAfter,
      c.seq,
      maxRows,
      c.instanceId,
      c.restoreEpoch,
    );
    if (mismatched || rows.length === 0) return raiseAlarm("fork");
    const verified = verifyProofRows(
      c.instanceId,
      rows,
      startAfter + 1,
      startPrevHash,
      reachedTarget ? { seq: c.seq, hash: c.headHash } : undefined,
    );
    if (!verified.ok) return raiseAlarm("fork");
    for (const row of rows) {
      if (HALT_CHANGE_ACTIONS.has(row.action)) sawHaltAction = true;
      if (EPOCH_CHANGE_ACTIONS.has(row.action)) sawEpochAction = true;
    }
    if (!reachedTarget) {
      const pendingProof: WitnessPendingProof = {
        mode: "advance",
        targetRestoreEpoch: c.restoreEpoch,
        targetSeq: c.seq,
        targetHeadHash: c.headHash,
        lastSeq: verified.lastSeq,
        lastHash: verified.lastHash,
        sawHaltAction,
        sawEpochAction,
      };
      const nextRecord: WitnessRecord = {
        ...stored!,
        pendingProofFrom: verified.lastSeq,
        pendingProof,
      };
      const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
      return { record: flushed, outcome: "pending-proof" };
    }
    if (c.haltRevision > w.haltRevision && !sawHaltAction) {
      return raiseAlarm("halt-changed-without-chain-entry");
    }
    if (c.haltEpochRevision > w.haltEpochRevision && !sawEpochAction) {
      return raiseAlarm("halt-changed-without-chain-entry");
    }
    const { alarm: _cleared, pendingProofFrom: _pendingFrom, pendingProof: _pending, ...base } = stored!;
    const ack: WitnessRequest = { requestId: transport.requestId(), kind: "ack", seen: incoming };
    const record: WitnessRecord = {
      ...base,
      signed: incoming,
      seenAt: now,
      pendingReports: enqueueReports(stored!.pendingReports, [ack]),
    };
    const flushed = await persistAndFlushReports(record, transport, persistRecord);
    return { record: flushed, outcome: "advanced" };
  }

  const w = stored!.signed.checkpoint;
  const c = incoming.checkpoint;
  const summary = await transport.fetchRestoreCurrent();
  if (
    !summary
    || summary.instanceId !== c.instanceId
    || summary.restoreEpoch !== c.restoreEpoch
    || summary.base.seq < 0
    || summary.base.seq > c.seq
  ) {
    if (options.acceptUnackedRestoreEpoch) {
      const { alarm: _cleared, pendingProofFrom: _pendingFrom, pendingProof: _pending, ...base } = stored!;
      const record: WitnessRecord = { ...base, restoreEpoch: c.restoreEpoch, signed: incoming, seenAt: now };
      await persistRecord?.(record);
      return { record, outcome: "restored" };
    }
    return raiseAlarm("restore-unacknowledged");
  }
  const baseSeq = summary.base.seq;
  const baseHash = summary.base.headHash;

  const priorPending = stored!.pendingProof;
  const resumingTail = Boolean(
    priorPending
    && priorPending.mode === "restore-tail"
    && priorPending.targetRestoreEpoch === c.restoreEpoch
    && priorPending.restoreBaseSeq === baseSeq
    && priorPending.restoreBaseHash === baseHash
    && priorPending.lastSeq <= c.seq,
  );
  const resumingPrefix = Boolean(
    !resumingTail
    && priorPending
    && priorPending.mode === "restore-prefix"
    && priorPending.targetRestoreEpoch === c.restoreEpoch
    && priorPending.restoreBaseSeq === baseSeq
    && priorPending.restoreBaseHash === baseHash
    && priorPending.lastSeq >= w.seq
    && priorPending.lastSeq < baseSeq,
  );

  let verifiedHeadSeq = resumingPrefix ? priorPending!.targetSeq : resumingTail ? priorPending!.lastSeq : c.seq;
  let verifiedHeadHash = resumingPrefix ? priorPending!.targetHeadHash : resumingTail ? priorPending!.lastHash : c.headHash;

  if (!resumingPrefix && !resumingTail) {
    const canResumeRestore = Boolean(
      priorPending
      && priorPending.mode === "restore"
      && priorPending.targetRestoreEpoch === c.restoreEpoch
      && priorPending.restoreBaseSeq === baseSeq
      && priorPending.restoreBaseHash === baseHash
      && priorPending.lastSeq >= baseSeq
      && priorPending.lastSeq < c.seq,
    );
    const startAfter = canResumeRestore ? priorPending!.lastSeq : baseSeq;
    const startPrevHash = canResumeRestore
      ? priorPending!.lastHash
      : baseSeq === 0 ? undefined : baseHash;
    let sawDeclared = canResumeRestore ? Boolean(priorPending!.sawRestoreDeclared) : false;
    let sawAck = canResumeRestore ? Boolean(priorPending!.sawRestoreAck) : false;

    const { rows, reachedTarget, mismatched } = await collectProofChunk(
      transport,
      startAfter,
      c.seq,
      maxRows,
      c.instanceId,
      c.restoreEpoch,
    );
    if (mismatched || rows.length === 0) return raiseAlarm("fork");
    const verified = verifyProofRows(
      c.instanceId,
      rows,
      startAfter + 1,
      startPrevHash,
      reachedTarget ? { seq: c.seq, hash: c.headHash } : undefined,
    );
    if (!verified.ok) return raiseAlarm("fork");
    for (const row of rows) {
      if (row.action === "restore.declared") sawDeclared = true;
      if (row.action === "restore.acknowledged") sawAck = true;
    }
    if (!reachedTarget) {
      const pendingProof: WitnessPendingProof = {
        mode: "restore",
        targetRestoreEpoch: c.restoreEpoch,
        targetSeq: c.seq,
        targetHeadHash: c.headHash,
        lastSeq: verified.lastSeq,
        lastHash: verified.lastHash,
        sawHaltAction: false,
        sawEpochAction: false,
        restoreBaseSeq: baseSeq,
        restoreBaseHash: baseHash,
        sawRestoreDeclared: sawDeclared,
        sawRestoreAck: sawAck,
      };
      const nextRecord: WitnessRecord = {
        ...stored!,
        pendingProofFrom: verified.lastSeq,
        pendingProof,
      };
      const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
      return { record: flushed, outcome: "pending-proof" };
    }
    if (!sawDeclared) return raiseAlarm("restore-unacknowledged");

    const lostRows = Math.max(0, w.seq - baseSeq);
    if (!options.acceptUnackedRestoreEpoch && (!summary.acknowledged || !sawAck)) {
      if (role === "owner") {
        return {
          record: stored,
          outcome: "restore-prompt",
          restorePrompt: { summary, lostRows, observed: incoming },
        };
      }
      return raiseAlarm("restore-unacknowledged");
    }
    verifiedHeadSeq = c.seq;
    verifiedHeadHash = c.headHash;
  }

  let matchedPrefix = resumingTail ? Boolean(priorPending!.prefixMatched) : false;
  if (!resumingTail && w.seq <= baseSeq) {
    if (w.seq === baseSeq) {
      matchedPrefix = w.headHash === baseHash;
    } else {
      const prefixStartAfter = resumingPrefix ? priorPending!.lastSeq : w.seq;
      const prefixStartPrevHash = resumingPrefix ? priorPending!.lastHash : w.headHash;
      let prefixStillMatches = resumingPrefix ? priorPending!.prefixMatched !== false : true;
      const prefix = await collectProofChunk(
        transport,
        prefixStartAfter,
        baseSeq,
        maxRows,
        c.instanceId,
        c.restoreEpoch,
      );
      if (prefix.mismatched || prefix.rows.length === 0) return raiseAlarm("fork");
      let prefixVerified = verifyProofRows(
        c.instanceId,
        prefix.rows,
        prefixStartAfter + 1,
        prefixStartPrevHash,
        prefix.reachedTarget ? { seq: baseSeq, hash: baseHash } : undefined,
      );
      if (
        !prefixVerified.ok
        && !resumingPrefix
        && prefixVerified.reason === "linkage"
        && prefixVerified.seq === w.seq + 1
        && prefix.rows[0]!.prevHash !== undefined
      ) {
        prefixStillMatches = false;
        prefixVerified = verifyProofRows(
          c.instanceId,
          prefix.rows,
          w.seq + 1,
          prefix.rows[0]!.prevHash,
          prefix.reachedTarget ? { seq: baseSeq, hash: baseHash } : undefined,
        );
      }
      if (!prefixVerified.ok) return raiseAlarm("fork");
      if (!prefix.reachedTarget) {
        const pendingProof: WitnessPendingProof = {
          mode: "restore-prefix",
          targetRestoreEpoch: c.restoreEpoch,
          targetSeq: verifiedHeadSeq,
          targetHeadHash: verifiedHeadHash,
          lastSeq: prefixVerified.lastSeq,
          lastHash: prefixVerified.lastHash,
          sawHaltAction: false,
          sawEpochAction: false,
          restoreBaseSeq: baseSeq,
          restoreBaseHash: baseHash,
          sawRestoreDeclared: true,
          sawRestoreAck: true,
          prefixMatched: prefixStillMatches,
        };
        const nextRecord: WitnessRecord = {
          ...stored!,
          pendingProofFrom: prefixVerified.lastSeq,
          pendingProof,
        };
        const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
        return { record: flushed, outcome: "pending-proof" };
      }
      matchedPrefix = prefixStillMatches;
    }
  }

  if (c.seq < verifiedHeadSeq || (c.seq === verifiedHeadSeq && c.headHash !== verifiedHeadHash)) {
    return raiseAlarm("fork");
  }
  if (c.seq > verifiedHeadSeq) {
    const ext = await collectProofChunk(
      transport,
      verifiedHeadSeq,
      c.seq,
      maxRows,
      c.instanceId,
      c.restoreEpoch,
    );
    if (ext.mismatched || ext.rows.length === 0) return raiseAlarm("fork");
    const extVerified = verifyProofRows(
      c.instanceId,
      ext.rows,
      verifiedHeadSeq + 1,
      verifiedHeadHash,
      ext.reachedTarget ? { seq: c.seq, hash: c.headHash } : undefined,
    );
    if (!extVerified.ok) return raiseAlarm("fork");
    if (!ext.reachedTarget) {
      const pendingProof: WitnessPendingProof = {
        mode: "restore-tail",
        targetRestoreEpoch: c.restoreEpoch,
        targetSeq: c.seq,
        targetHeadHash: c.headHash,
        lastSeq: extVerified.lastSeq,
        lastHash: extVerified.lastHash,
        sawHaltAction: false,
        sawEpochAction: false,
        restoreBaseSeq: baseSeq,
        restoreBaseHash: baseHash,
        sawRestoreDeclared: true,
        sawRestoreAck: true,
        prefixMatched: matchedPrefix,
      };
      const nextRecord: WitnessRecord = {
        ...stored!,
        pendingProofFrom: extVerified.lastSeq,
        pendingProof,
      };
      const flushed = await persistAndFlushReports(nextRecord, transport, persistRecord);
      return { record: flushed, outcome: "pending-proof" };
    }
  }
  const effectiveLostRows = matchedPrefix ? 0 : (w.seq > baseSeq ? w.seq - baseSeq : Math.max(1, w.seq));
  const reportsToQueue: WitnessRequest[] = [];
  if (!matchedPrefix) {
    reportsToQueue.push({
      requestId: transport.requestId(),
      kind: "lost-head",
      seen: stored!.signed,
      observed: incoming,
    });
  }
  reportsToQueue.push({
    requestId: transport.requestId(),
    kind: "ack",
    seen: incoming,
  });

  const { alarm: _cleared, pendingProofFrom: _pendingFrom, pendingProof: _pending, ...base } = stored!;
  const record: WitnessRecord = {
    ...base,
    restoreEpoch: c.restoreEpoch,
    signed: incoming,
    seenAt: now,
    pendingReports: enqueueReports(stored!.pendingReports, reportsToQueue),
  };
  const flushed = await persistAndFlushReports(record, transport, persistRecord);
  return { record: flushed, outcome: "restored", restoreNotice: { summary, lostRows: effectiveLostRows } };
}
