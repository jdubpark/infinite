import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  AUDIT_ACTIONS,
  AUDIT_ACTOR_KINDS,
  AUDIT_OBJECT_KINDS,
  computeHaltDigest,
  type AuditAction,
  type AuditActorKind,
  type AuditHoldReason,
  type AuditObjectKind,
  type AuditProofPage,
  type AuditProofRow,
} from "@infinite/remote";
import { canonicalJson, deriveEvidenceKey } from "./crypto.js";
import type { EvidenceStore } from "./store.js";
import { EvidenceError, type EvidenceDb, type EvidenceModule, type EvidenceTx } from "./types.js";
import {
  commitActorBytes,
  commitDetailBytes,
  commitObjectBytes,
  hashAuditRowFast,
  isNonShreddableAction,
  runVerifyFromGenesis,
  runVerifyRange,
  type AuditVerification,
  type ChainHaltView,
  type RawAuditRow,
  type SealedAuditDetail,
} from "./audit-chain-verify.js";
import type { HaltSide } from "../audit/types.js";
import type { HaltEntry, HaltEpochsV2 } from "../halt/record.js";

export { AUDIT_ACTIONS };
export type { AuditAction, AuditActorKind, AuditObjectKind, AuditVerification, ChainHaltView };

export const AUDIT_CHAIN_MODULE = "audit-chain";
const MAX_DETAIL_BYTES = 8 * 1024;
const MAX_SYSTEM_DETAIL_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_CHUNK_BYTES = 44 * 1024;

export type HaltSnapshotChunk = {
  halts?: HaltEntry[];
  projectGens?: Record<string, number>;
};

export function chunkHaltSnapshot(
  halts: readonly HaltEntry[] = [],
  projectGens?: Record<string, number>,
  maxBytes = MAX_SNAPSHOT_CHUNK_BYTES,
): {
  inlineHalts: HaltEntry[];
  inlineProjectGens: Record<string, number> | undefined;
  chunks: HaltSnapshotChunk[];
} {
  const haltBatches: HaltEntry[][] = [];
  let currentHalts: HaltEntry[] = [];
  let currentBytes = 2;
  for (const entry of halts) {
    const size = Buffer.byteLength(canonicalJson(entry), "utf8") + 1;
    if (currentHalts.length > 0 && currentBytes + size > maxBytes) {
      haltBatches.push(currentHalts);
      currentHalts = [];
      currentBytes = 2;
    }
    currentHalts.push(entry);
    currentBytes += size;
  }
  if (currentHalts.length > 0) haltBatches.push(currentHalts);

  const genBatches: Record<string, number>[] = [];
  if (projectGens) {
    let currentGens: Record<string, number> = {};
    let genBytes = 2;
    let count = 0;
    for (const key of Object.keys(projectGens).sort()) {
      const val = projectGens[key]!;
      const size = Buffer.byteLength(JSON.stringify(key), "utf8") + String(val).length + 3;
      if (count > 0 && genBytes + size > maxBytes) {
        genBatches.push(currentGens);
        currentGens = {};
        genBytes = 2;
        count = 0;
      }
      currentGens[key] = val;
      genBytes += size;
      count += 1;
    }
    if (count > 0) genBatches.push(currentGens);
  }

  const inlineHalts = haltBatches.shift() ?? [];
  let inlineProjectGens: Record<string, number> | undefined;
  if (projectGens) {
    const firstGen = genBatches[0];
    if (!firstGen) {
      inlineProjectGens = {};
    } else {
      const combined = Buffer.byteLength(canonicalJson(inlineHalts), "utf8")
        + Buffer.byteLength(canonicalJson(firstGen), "utf8");
      if (combined <= maxBytes) {
        inlineProjectGens = genBatches.shift();
      } else {
        inlineProjectGens = {};
      }
    }
  }
  const chunks: HaltSnapshotChunk[] = [];
  for (const batch of haltBatches) chunks.push({ halts: batch });
  for (const batch of genBatches) chunks.push({ projectGens: batch });
  return { inlineHalts, inlineProjectGens, chunks };
}
const SYSTEM_SNAPSHOT_ACTIONS: ReadonlySet<string> = new Set([
  "chain.genesis",
  "chain.resolved",
  "halt.engage.intent",
  "halt.engage.applied",
  "halt.release.intent",
  "halt.release.applied",
  "halt.observed",
  "halt.reinstated",
  "halt.epochs.minted",
  "halt.epochs.observed",
  "halt.epochs.reminted",
]);
const MAX_ID_LEN = 512;
const VALID_ACTIONS: ReadonlySet<string> = new Set(AUDIT_ACTIONS);
const VALID_ACTOR_KINDS: ReadonlySet<string> = new Set(AUDIT_ACTOR_KINDS);
const VALID_OBJECT_KINDS: ReadonlySet<string> = new Set(AUDIT_OBJECT_KINDS);
const EMPTY_HALT_DIGEST = computeHaltDigest(0, []);
const ZERO_HEX = "0".repeat(64);

export const AUDIT_CHAIN_SCHEMA = `
CREATE TABLE audit_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE audit_chain (
  seq              INTEGER PRIMARY KEY CHECK (seq >= 1),
  hash_version     INTEGER NOT NULL CHECK (hash_version = 1),
  created_at       TEXT    NOT NULL CHECK (length(created_at) = 27),
  action           TEXT    NOT NULL,
  actor_ref        BLOB    CHECK (actor_ref IS NULL OR length(actor_ref) = 32),
  object_ref       BLOB    CHECK (object_ref IS NULL OR length(object_ref) = 32),
  detail_digest    BLOB    NOT NULL CHECK (length(detail_digest) = 32),
  prev_hash        BLOB    CHECK (prev_hash IS NULL OR length(prev_hash) = 32),
  hash             BLOB    NOT NULL UNIQUE CHECK (length(hash) = 32),
  run_key          TEXT,
  encrypted_detail TEXT,
  shredded_at      TEXT,
  CHECK ((seq = 1) = (prev_hash IS NULL)),
  CHECK ((encrypted_detail IS NULL) = (shredded_at IS NOT NULL)),
  CHECK (shredded_at IS NULL OR run_key IS NOT NULL)
);
CREATE INDEX audit_chain_by_action ON audit_chain (action, seq);
CREATE INDEX audit_chain_by_run ON audit_chain (run_key, seq) WHERE run_key IS NOT NULL;

CREATE TRIGGER audit_chain_append_only_update
BEFORE UPDATE ON audit_chain
WHEN NEW.seq IS NOT OLD.seq OR NEW.hash_version IS NOT OLD.hash_version
  OR NEW.created_at IS NOT OLD.created_at OR NEW.action IS NOT OLD.action
  OR NEW.actor_ref IS NOT OLD.actor_ref OR NEW.object_ref IS NOT OLD.object_ref
  OR NEW.detail_digest IS NOT OLD.detail_digest OR NEW.prev_hash IS NOT OLD.prev_hash
  OR NEW.hash IS NOT OLD.hash OR NEW.run_key IS NOT OLD.run_key
  OR (OLD.encrypted_detail IS NULL AND NEW.encrypted_detail IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

CREATE TRIGGER audit_chain_append_only_delete
BEFORE DELETE ON audit_chain
BEGIN
  SELECT RAISE(ABORT, 'audit_chain is append-only');
END;

CREATE TABLE audit_witness_acks (
  device_key    TEXT    PRIMARY KEY,
  restore_epoch INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  head_hash     BLOB    NOT NULL CHECK (length(head_hash) = 32),
  acked_at      TEXT    NOT NULL
);

CREATE TABLE audit_anchor_receipts (
  restore_epoch INTEGER NOT NULL,
  seq           INTEGER NOT NULL,
  head_hash     BLOB    NOT NULL CHECK (length(head_hash) = 32),
  anchored_at   TEXT    NOT NULL,
  receipt       TEXT,
  PRIMARY KEY (restore_epoch, seq)
);

CREATE TABLE audit_request_receipts (
  request_id    TEXT PRIMARY KEY,
  fingerprint   TEXT NOT NULL,
  response_json TEXT NOT NULL,
  at            TEXT NOT NULL
);
`;

export function formatAuditTimestamp(ms?: number): string {
  const value = ms ?? (performance.timeOrigin + performance.now());
  const totalMicros = Math.round(value * 1000);
  const wholeMs = Math.floor(totalMicros / 1000);
  const subMicros = totalMicros - wholeMs * 1000;
  const iso = new Date(wholeMs).toISOString();
  return `${iso.slice(0, -1)}${String(subMicros).padStart(3, "0")}Z`;
}

export function createAuditChainModule(now?: () => number): EvidenceModule {
  return {
    name: AUDIT_CHAIN_MODULE,
    version: 1,
    readVersion: 1,
    migrate(tx: EvidenceTx, from: number) {
      if (from === 0) tx.exec(AUDIT_CHAIN_SCHEMA);
    },
    runIds() {
      return [];
    },
    deleteRun(tx: EvidenceTx, runId: string) {
      const key = tx.index("run", runId);
      tx.run(
        "UPDATE audit_chain SET encrypted_detail = NULL, shredded_at = ? WHERE run_key = ? AND encrypted_detail IS NOT NULL",
        formatAuditTimestamp(now?.()),
        key,
      );
    },
    counts(db: EvidenceDb) {
      return {
        rows: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_chain")?.n ?? 0,
        witnessAcks: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_witness_acks")?.n ?? 0,
        anchorReceipts: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_anchor_receipts")?.n ?? 0,
      };
    },
  };
}

export type AuditEntryInput = {
  action: AuditAction;
  actor?: { kind: AuditActorKind; id: string };
  object?: { kind: AuditObjectKind; id: string };
  runId?: string;
  detail: Record<string, unknown>;
};

export type AuditAppend = {
  seq: number;
  hash: string;
  prevHash: string | null;
  createdAt: string;
};

export type AuditHead = {
  instanceId: string;
  restoreEpoch: number;
  seq: number;
  hash: string;
};

export type GenesisPrevious = {
  instanceId: string;
  restoreEpoch: number;
  seq: number;
  headHash: string;
  reason: string;
};

export type WitnessAckRow = {
  deviceKey: string;
  restoreEpoch: number;
  seq: number;
  headHash: string;
  ackedAt: string;
};

export type AnchorReceiptRow = {
  restoreEpoch: number;
  seq: number;
  headHash: string;
  anchoredAt: string;
  receipt?: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateEntry(entry: AuditEntryInput): string {
  if (!entry || typeof entry !== "object") {
    throw new EvidenceError("invalid-event", "Audit entry must be an object.");
  }
  if (typeof entry.action !== "string" || !VALID_ACTIONS.has(entry.action)) {
    throw new EvidenceError("invalid-event", "Audit entry action is not in the closed catalog.");
  }
  if (entry.actor !== undefined) {
    if (!entry.actor || !VALID_ACTOR_KINDS.has(entry.actor.kind)
      || typeof entry.actor.id !== "string" || entry.actor.id.length < 1 || entry.actor.id.length > MAX_ID_LEN) {
      throw new EvidenceError("invalid-event", "Audit entry actor is invalid.");
    }
  }
  if (entry.object !== undefined) {
    if (!entry.object || !VALID_OBJECT_KINDS.has(entry.object.kind)
      || typeof entry.object.id !== "string" || entry.object.id.length < 1 || entry.object.id.length > MAX_ID_LEN) {
      throw new EvidenceError("invalid-event", "Audit entry object is invalid.");
    }
  }
  if (entry.runId !== undefined && (typeof entry.runId !== "string" || entry.runId.length < 1 || entry.runId.length > MAX_ID_LEN)) {
    throw new EvidenceError("invalid-event", "Audit entry runId is invalid.");
  }
  if (!isPlainObject(entry.detail)) {
    throw new EvidenceError("invalid-event", "Audit entry detail must be a plain JSON object.");
  }
  let canonical: string;
  try {
    canonical = canonicalJson(entry.detail);
  } catch {
    throw new EvidenceError("invalid-event", "Audit entry detail must be valid canonical JSON.");
  }
  const limit = SYSTEM_SNAPSHOT_ACTIONS.has(entry.action) ? MAX_SYSTEM_DETAIL_BYTES : MAX_DETAIL_BYTES;
  if (Buffer.byteLength(canonical, "utf8") > limit) {
    throw new EvidenceError("event-too-large", "Audit entry detail exceeds size limit.");
  }
  return canonical;
}

export class AuditChain {
  private readonly store: EvidenceStore;
  private readonly commitKey: Buffer;
  private readonly nowFn: (() => number) | undefined;
  private readonly scratch = Buffer.allocUnsafe(512);

  constructor(options: { store: EvidenceStore; vaultKey: Buffer; now?: () => number }) {
    if (!options || !options.store || !Buffer.isBuffer(options.vaultKey) || options.vaultKey.length !== 32) {
      throw new TypeError("Invalid AuditChain options");
    }
    this.store = options.store;
    this.commitKey = deriveEvidenceKey(options.vaultKey, "audit-commitment");
    this.nowFn = options.now;
    if (!Object.hasOwn(this.store.status().modules, AUDIT_CHAIN_MODULE)) {
      this.store.register(createAuditChainModule(this.nowFn));
    }
  }

  nowTimestamp(): string {
    return formatAuditTimestamp(this.nowFn?.());
  }

  commitActor(actor: { kind: AuditActorKind; id: string }): string {
    return commitActorBytes(this.commitKey, actor).toString("hex");
  }

  ensureGenesis(
    baseline: HaltSide,
    extra?: { halts?: HaltEntry[]; epochs?: HaltEpochsV2; previous?: GenesisPrevious; restoreEpoch?: number; delegationDigest?: string; holds?: AuditHoldReason[] },
  ): AuditAppend | undefined {
    return this.store.write(tx => this.ensureGenesisInTx(tx, baseline, extra));
  }

  ensureGenesisInTx(
    tx: EvidenceTx,
    baseline: HaltSide,
    extra?: { halts?: HaltEntry[]; epochs?: HaltEpochsV2; previous?: GenesisPrevious; restoreEpoch?: number; delegationDigest?: string; holds?: AuditHoldReason[] },
  ): AuditAppend | undefined {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    const existing = tx.get<{ seq: number }>("SELECT seq FROM audit_chain ORDER BY seq DESC LIMIT 1");
    if (existing) return undefined;
    const restoreEpoch = extra?.restoreEpoch ?? 0;
    const split = chunkHaltSnapshot(extra?.halts ?? [], extra?.epochs?.projectGens);
    const detail: Record<string, unknown> = {
      v: 1,
      restoreEpoch,
      baseline: {
        haltRevision: baseline.haltRevision,
        haltDigest: baseline.haltDigest,
        haltEpochRevision: baseline.haltEpochRevision,
        haltEpochDigest: baseline.haltEpochDigest,
        ...(split.inlineHalts.length > 0 ? { halts: split.inlineHalts } : {}),
        ...(extra?.epochs ? { epochGens: { hostGen: extra.epochs.hostGen, projectGens: split.inlineProjectGens ?? {} } } : {}),
        ...(extra?.delegationDigest ? { delegationDigest: extra.delegationDigest } : {}),
      },
      ...(split.chunks.length > 0 ? { chunked: true } : {}),
      ...(extra?.holds && extra.holds.length > 0 ? { holds: extra.holds } : {}),
      ...(extra?.previous ? { previous: extra.previous } : {}),
    };
    let last = this.insertRowInTx(tx, {
      action: "chain.genesis",
      actor: { kind: "host", id: "host" },
      detail,
    }, restoreEpoch);
    for (let i = 0; i < split.chunks.length; i++) {
      const chunk = split.chunks[i]!;
      last = this.insertRowInTx(tx, {
        action: "halt.observed",
        actor: { kind: "host", id: "host" },
        object: { kind: "halt-scope", id: "host" },
        detail: {
          v: 1,
          requestId: randomUUID(),
          kind: "genesis-chunk",
          chunkIndex: i + 1,
          ...(chunk.halts ? { halts: chunk.halts } : {}),
          ...(chunk.projectGens && extra?.epochs ? { epochGens: { hostGen: extra.epochs.hostGen, projectGens: chunk.projectGens } } : {}),
          from: baseline,
          to: baseline,
        },
      });
    }
    return last;
  }

  appendInTx(tx: EvidenceTx, entry: AuditEntryInput): AuditAppend {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    validateEntry(entry);
    const current = tx.get<{ seq: number; hash: Uint8Array }>("SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1");
    if (!current) {
      if (entry.action === "chain.genesis") {
        return this.insertRowInTx(tx, entry, 0);
      }
      this.ensureGenesisInTx(tx, {
        haltRevision: 0,
        haltDigest: EMPTY_HALT_DIGEST,
        haltEpochRevision: 0,
        haltEpochDigest: ZERO_HEX,
      });
    } else if (entry.action === "chain.genesis") {
      throw new EvidenceError("invalid-event", "Genesis row already exists.");
    }
    return this.insertRowInTx(tx, entry);
  }

  setRestoreEpochInTx(tx: EvidenceTx, epoch: number): void {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError("Invalid restore epoch");
    tx.run(
      "INSERT INTO audit_meta (key, value) VALUES ('restore_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(epoch),
    );
  }

  getMeta(key: string, db?: EvidenceDb): string | undefined {
    const read = (reader: EvidenceDb) => reader.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = ?", key)?.value;
    if (db) return read(db);
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return undefined;
    return this.store.read(read);
  }

  setMetaInTx(tx: EvidenceTx, key: string, value: string): void {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    tx.run(
      "INSERT INTO audit_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  deleteMetaInTx(tx: EvidenceTx, key: string): void {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    tx.run("DELETE FROM audit_meta WHERE key = ?", key);
  }

  head(db?: EvidenceDb): AuditHead | undefined {
    const readHead = (reader: EvidenceDb): AuditHead | undefined => {
      const row = reader.get<{ seq: number; hash: Uint8Array }>("SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1");
      if (!row) return undefined;
      const instanceRow = reader.get<{ value: string }>("SELECT value FROM audit_meta WHERE key='instance_id'");
      const epochRow = reader.get<{ value: string }>("SELECT value FROM audit_meta WHERE key='restore_epoch'");
      if (!instanceRow || !epochRow) return undefined;
      const restoreEpoch = Number(epochRow.value);
      if (!Number.isSafeInteger(restoreEpoch) || restoreEpoch < 0) return undefined;
      return {
        instanceId: instanceRow.value,
        restoreEpoch,
        seq: row.seq,
        hash: Buffer.from(row.hash).toString("hex"),
      };
    };
    if (db) return readHead(db);
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return undefined;
    return this.store.read(readHead);
  }

  rowHashAt(seq: number): string | undefined {
    if (!Number.isSafeInteger(seq) || seq < 1) return undefined;
    return this.store.read(db => {
      const row = db.get<{ hash: Uint8Array }>("SELECT hash FROM audit_chain WHERE seq = ?", seq);
      return row ? Buffer.from(row.hash).toString("hex") : undefined;
    });
  }

  verifyFromGenesis(options?: { checkSeqContiguous?: boolean }): AuditVerification {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      return { ok: false, failure: "unreadable", seq: 0 };
    }
    try {
      return this.store.read(db => runVerifyFromGenesis(db, this.commitKey, VALID_ACTIONS, options));
    } catch {
      return { ok: false, failure: "unreadable", seq: 0 };
    }
  }

  verifyRange(fromSeq: number, toSeq: number, options?: { seedPredecessor?: boolean }): AuditVerification {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      return { ok: false, failure: "unreadable", seq: fromSeq };
    }
    try {
      return this.store.read(db => runVerifyRange(db, this.commitKey, VALID_ACTIONS, fromSeq, toSeq, options));
    } catch {
      return { ok: false, failure: "unreadable", seq: fromSeq };
    }
  }

  proof(afterSeq: number, limit = 500): AuditProofPage {
    this.assertModuleReady();
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
      throw new EvidenceError("invalid-event", "Proof cursor must be a non-negative integer.");
    }
    const clamped = Math.min(1000, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 500)));
    return this.store.read(db => {
      const head = this.head(db);
      if (!head) throw new EvidenceError("unavailable", "The audit chain has no genesis row.");
      const raw = db.all<RawAuditRow>(
        "SELECT seq, hash_version, created_at, action, actor_ref, object_ref, detail_digest, prev_hash, hash, NULL AS encrypted_detail "
        + "FROM audit_chain WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        clamped + 1,
      );
      const more = raw.length > clamped;
      const page = raw.slice(0, clamped);
      const rows: AuditProofRow[] = page.map(row => ({
        seq: row.seq,
        createdAt: row.created_at,
        action: row.action as AuditAction,
        ...(row.actor_ref ? { actorRef: Buffer.from(row.actor_ref).toString("hex") } : {}),
        ...(row.object_ref ? { objectRef: Buffer.from(row.object_ref).toString("hex") } : {}),
        detailDigest: Buffer.from(row.detail_digest).toString("hex"),
        ...(row.prev_hash ? { prevHash: Buffer.from(row.prev_hash).toString("hex") } : {}),
        hash: Buffer.from(row.hash).toString("hex"),
      }));
      return {
        instanceId: head.instanceId,
        restoreEpoch: head.restoreEpoch,
        rows,
        head: { seq: head.seq, hash: head.hash },
        more,
      };
    });
  }

  upsertWitnessAck(tx: EvidenceTx, input: {
    deviceId: string;
    restoreEpoch: number;
    seq: number;
    headHash: string;
    ackedAt: string;
  }): void {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    const deviceKey = tx.index("device", input.deviceId);
    const hashBuf = Buffer.from(input.headHash, "hex");
    tx.run(
      "INSERT INTO audit_witness_acks (device_key, restore_epoch, seq, head_hash, acked_at) VALUES (?, ?, ?, ?, ?) "
      + "ON CONFLICT(device_key) DO UPDATE SET "
      + "restore_epoch = CASE WHEN excluded.restore_epoch > audit_witness_acks.restore_epoch OR (excluded.restore_epoch = audit_witness_acks.restore_epoch AND excluded.seq >= audit_witness_acks.seq) THEN excluded.restore_epoch ELSE audit_witness_acks.restore_epoch END, "
      + "seq = CASE WHEN excluded.restore_epoch > audit_witness_acks.restore_epoch OR (excluded.restore_epoch = audit_witness_acks.restore_epoch AND excluded.seq >= audit_witness_acks.seq) THEN excluded.seq ELSE audit_witness_acks.seq END, "
      + "head_hash = CASE WHEN excluded.restore_epoch > audit_witness_acks.restore_epoch OR (excluded.restore_epoch = audit_witness_acks.restore_epoch AND excluded.seq >= audit_witness_acks.seq) THEN excluded.head_hash ELSE audit_witness_acks.head_hash END, "
      + "acked_at = CASE WHEN excluded.restore_epoch > audit_witness_acks.restore_epoch OR (excluded.restore_epoch = audit_witness_acks.restore_epoch AND excluded.seq >= audit_witness_acks.seq) THEN excluded.acked_at ELSE audit_witness_acks.acked_at END",
      deviceKey,
      input.restoreEpoch,
      input.seq,
      hashBuf,
      input.ackedAt,
    );
  }

  recordAnchorReceipt(tx: EvidenceTx, input: {
    restoreEpoch: number;
    seq: number;
    headHash: string;
    anchoredAt: string;
    receipt?: string;
  }): void {
    this.store.assertActiveTx(tx);
    this.assertModuleReady();
    tx.run(
      "INSERT OR IGNORE INTO audit_anchor_receipts (restore_epoch, seq, head_hash, anchored_at, receipt) VALUES (?, ?, ?, ?, ?)",
      input.restoreEpoch,
      input.seq,
      Buffer.from(input.headHash, "hex"),
      input.anchoredAt,
      input.receipt ?? null,
    );
  }

  witnessAcks(): WitnessAckRow[] {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return [];
    return this.store.read(db => db.all<{
      device_key: string;
      restore_epoch: number;
      seq: number;
      head_hash: Uint8Array;
      acked_at: string;
    }>("SELECT device_key, restore_epoch, seq, head_hash, acked_at FROM audit_witness_acks ORDER BY seq DESC").map(row => ({
      deviceKey: row.device_key,
      restoreEpoch: row.restore_epoch,
      seq: row.seq,
      headHash: Buffer.from(row.head_hash).toString("hex"),
      ackedAt: row.acked_at,
    })));
  }

  latestAnchorReceipt(): AnchorReceiptRow | undefined {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return undefined;
    return this.store.read(db => {
      const row = db.get<{
        restore_epoch: number;
        seq: number;
        head_hash: Uint8Array;
        anchored_at: string;
        receipt: string | null;
      }>("SELECT restore_epoch, seq, head_hash, anchored_at, receipt FROM audit_anchor_receipts ORDER BY restore_epoch DESC, seq DESC LIMIT 1");
      if (!row) return undefined;
      return {
        restoreEpoch: row.restore_epoch,
        seq: row.seq,
        headHash: Buffer.from(row.head_hash).toString("hex"),
        anchoredAt: row.anchored_at,
        ...(row.receipt === null ? {} : { receipt: row.receipt }),
      };
    });
  }

  unwitnessedStats(nowMs: number): { rows: number; seconds: number; maxWitnessedSeq: number } {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      return { rows: 0, seconds: 0, maxWitnessedSeq: 0 };
    }
    return this.store.read(db => {
      const head = this.head(db);
      if (!head) return { rows: 0, seconds: 0, maxWitnessedSeq: 0 };
      const maxAck = db.get<{ seq: number | null }>(
        "SELECT MAX(seq) AS seq FROM audit_witness_acks WHERE restore_epoch = ?",
        head.restoreEpoch,
      )?.seq ?? 0;
      const maxAnchor = db.get<{ seq: number | null }>(
        "SELECT MAX(seq) AS seq FROM audit_anchor_receipts WHERE restore_epoch = ?",
        head.restoreEpoch,
      )?.seq ?? 0;
      const maxWitnessedSeq = Math.max(maxAck, maxAnchor);
      if (head.seq <= maxWitnessedSeq) return { rows: 0, seconds: 0, maxWitnessedSeq };
      const firstUnwitnessed = db.get<{ created_at: string }>(
        "SELECT created_at FROM audit_chain WHERE seq = ?",
        maxWitnessedSeq + 1,
      );
      const firstMs = firstUnwitnessed ? Date.parse(firstUnwitnessed.created_at) : nowMs;
      const seconds = Math.max(0, Math.floor((nowMs - firstMs) / 1000));
      return { rows: head.seq - maxWitnessedSeq, seconds, maxWitnessedSeq };
    });
  }

  private assertModuleReady(): void {
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      throw new EvidenceError("unavailable", "The audit-chain evidence module is unavailable.");
    }
  }

  private insertRowInTx(tx: EvidenceTx, entry: AuditEntryInput, initialRestoreEpoch?: number): AuditAppend {
    const canonicalDetail = validateEntry(entry);
    let instanceRow = tx.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = 'instance_id'");
    if (!instanceRow) {
      const instanceId = randomUUID().toLowerCase();
      tx.run("INSERT INTO audit_meta (key, value) VALUES ('instance_id', ?)", instanceId);
      instanceRow = { value: instanceId };
    }
    const epochRow = tx.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = 'restore_epoch'");
    if (!epochRow) {
      tx.run("INSERT INTO audit_meta (key, value) VALUES ('restore_epoch', ?)", String(initialRestoreEpoch ?? 0));
    }
    const head = tx.get<{ seq: number; hash: Uint8Array }>("SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1");
    const seq = head ? head.seq + 1 : 1;
    const prevHash = head ? Buffer.from(head.hash) : null;
    const createdAt = this.nowTimestamp();
    const actorRef = entry.actor ? commitActorBytes(this.commitKey, entry.actor) : null;
    const objectRef = entry.object ? commitObjectBytes(this.commitKey, entry.object) : null;
    const detailDigest = commitDetailBytes(this.commitKey, canonicalDetail);
    const instanceBytes = Buffer.from(instanceRow.value, "utf8");
    const hash = hashAuditRowFast(
      this.scratch,
      instanceBytes,
      seq,
      createdAt,
      entry.action,
      actorRef,
      objectRef,
      detailDigest,
      prevHash,
    );
    const sealedPayload: SealedAuditDetail = {
      ...(entry.actor ? { actor: entry.actor } : {}),
      ...(entry.object ? { object: entry.object } : {}),
      detail: entry.detail,
    };
    const encryptedDetail = tx.seal("audit_chain", String(seq), sealedPayload);
    const runKey = entry.runId !== undefined && !isNonShreddableAction(entry.action)
      ? tx.index("run", entry.runId)
      : null;

    const inserted = tx.run(
      "INSERT INTO audit_chain (seq, hash_version, created_at, action, actor_ref, object_ref, detail_digest, prev_hash, hash, run_key, encrypted_detail, shredded_at) "
      + "VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
      seq,
      createdAt,
      entry.action,
      actorRef,
      objectRef,
      detailDigest,
      prevHash,
      hash,
      runKey,
      encryptedDetail,
    );
    if (inserted.changes !== 1) {
      throw new Error("Audit chain insert did not affect exactly one row");
    }
    const verify = tx.get<{ seq: number; prev_hash: Uint8Array | null; hash: Uint8Array }>(
      "SELECT seq, prev_hash, hash FROM audit_chain WHERE seq = ?",
      seq,
    );
    if (!verify || verify.seq !== seq
      || ((verify.prev_hash === null) !== (prevHash === null))
      || (prevHash !== null && verify.prev_hash !== null && Buffer.compare(verify.prev_hash, prevHash) !== 0)
      || Buffer.compare(verify.hash, hash) !== 0) {
      throw new Error("Audit chain readback verification failed");
    }
    return {
      seq,
      hash: hash.toString("hex"),
      prevHash: prevHash ? prevHash.toString("hex") : null,
      createdAt,
    };
  }
}

export type PermissionAuditActor = "host:permission-delivery" | "host:permission-headless";
export type PermissionAuditAction =
  | "permission.delivery.intent"
  | "permission.delivery.receipt"
  | "permission.delivery.refusal"
  | "permission.delivery.uncertain"
  | "permission.delivery.stale";

export type PermissionAuditEntry = {
  action: PermissionAuditAction;
  actor: PermissionAuditActor;
  objectId: string;
  runId?: string;
  at?: string;
  detail: Record<string, unknown>;
};

export interface AuditChainPort {
  appendInTx(tx: EvidenceTx, entry: PermissionAuditEntry): AuditAppend;
}

export function permissionAuditPort(chain: AuditChain): AuditChainPort {
  return {
    appendInTx(tx: EvidenceTx, entry: PermissionAuditEntry): AuditAppend {
      const actorId = entry.actor === "host:permission-headless" ? "permission-headless" : "permission-delivery";
      const { at: _droppedAt, ...detail } = entry.detail;
      return chain.appendInTx(tx, {
        action: entry.action,
        actor: { kind: "host", id: actorId },
        object: { kind: "permission-decision", id: entry.objectId },
        ...(entry.runId ? { runId: entry.runId } : {}),
        detail,
      });
    },
  };
}
