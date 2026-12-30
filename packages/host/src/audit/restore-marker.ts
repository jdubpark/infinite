import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unseal, writeSealed } from "../vault.js";
import { canonicalJson, deriveEvidenceKey, sealRow } from "../evidence/crypto.js";
import { AUDIT_CHAIN_SCHEMA, chunkHaltSnapshot, formatAuditTimestamp } from "../evidence/audit-chain.js";
import { commitActorBytes, commitDetailBytes, hashAuditRowFast } from "../evidence/audit-chain-verify.js";
import { signedCheckpointSchema, type HaltSide, type SignedCheckpoint } from "./types.js";
import type { HaltEntry, HaltEpochsV2 } from "../halt/record.js";

export const AUDIT_RESTORE_FILE = "audit-restore.sealed";
const AUDIT_RESTORE_SCOPE = "audit-restore";

export type RestoreMarker = {
  version: 1;
  restoreId: string;
  declaredAt: string;
  reason: string;
  backupCheckpoint?: SignedCheckpoint;
};

const restoreMarkerSchema: z.ZodType<RestoreMarker> = z.object({
  version: z.literal(1),
  restoreId: z.uuid(),
  declaredAt: z.string().min(1).max(64),
  reason: z.string().trim().min(1).max(500),
  backupCheckpoint: signedCheckpointSchema.optional(),
}).strict();

export type RestoreMarkerRead =
  | { state: "missing" }
  | { state: "readable"; marker: RestoreMarker }
  | { state: "unreadable" };

export function readRestoreMarker(stateDir: string, key: Buffer): RestoreMarkerRead {
  const file = join(stateDir, AUDIT_RESTORE_FILE);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "missing" } : { state: "unreadable" };
  }
  try {
    const parsed = restoreMarkerSchema.safeParse(unseal<unknown>(key, AUDIT_RESTORE_SCOPE, raw));
    return parsed.success ? { state: "readable", marker: parsed.data } : { state: "unreadable" };
  } catch {
    return { state: "unreadable" };
  }
}

export function writeRestoreMarker(stateDir: string, key: Buffer, marker: RestoreMarker): void {
  const checked = restoreMarkerSchema.parse(marker);
  writeSealed(join(stateDir, AUDIT_RESTORE_FILE), key, AUDIT_RESTORE_SCOPE, checked);
}

export function deleteRestoreMarker(stateDir: string): void {
  try {
    rmSync(join(stateDir, AUDIT_RESTORE_FILE), { force: true });
  } catch {
  }
}

export function repairAuditChain(options: {
  databasePath: string;
  vaultKey: Buffer;
  baseline: HaltSide;
  halts?: HaltEntry[];
  epochs?: HaltEpochsV2;
  now?: () => number;
}): { instanceId: string; priorRestoreEpoch: number; restoreEpoch: number; archivedRows: number; genesisHash: string } {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
    throw new Error("node:sqlite is unavailable");
  }
  const db = new sqlite.DatabaseSync(options.databasePath);
  try {
    const rowKey = deriveEvidenceKey(options.vaultKey, "row-encryption");
    const commitKey = deriveEvidenceKey(options.vaultKey, "audit-commitment");
    db.exec("BEGIN IMMEDIATE");
    try {
      const metaRows = db.prepare("SELECT key, value FROM audit_meta").all() as { key: string; value: string }[];
      const meta = new Map(metaRows.map(r => [r.key, r.value]));
      const instanceId = meta.get("instance_id") ?? randomUUID().toLowerCase();
      const priorRestoreEpoch = Number(meta.get("restore_epoch") ?? "0");
      if (!Number.isSafeInteger(priorRestoreEpoch) || priorRestoreEpoch < 0) {
        throw new Error("Invalid audit_meta.restore_epoch");
      }
      const nextRestoreEpoch = priorRestoreEpoch + 1;
      const head = db.prepare("SELECT seq, hash FROM audit_chain ORDER BY seq DESC LIMIT 1").get() as
        | { seq: number; hash: Uint8Array }
        | undefined;
      const countRow = db.prepare("SELECT COUNT(*) AS n FROM audit_chain").get() as { n: number };
      const archiveTable = `audit_chain_archive_${priorRestoreEpoch}`;
      db.exec(`DROP TABLE IF EXISTS ${archiveTable}`);
      db.exec(`CREATE TABLE ${archiveTable} AS SELECT * FROM audit_chain`);
      db.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_update");
      db.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_delete");
      db.exec("DROP TABLE IF EXISTS audit_chain");
      db.exec("DROP INDEX IF EXISTS audit_chain_by_action");
      db.exec("DROP INDEX IF EXISTS audit_chain_by_run");
      const tableOnly = AUDIT_CHAIN_SCHEMA
        .slice(AUDIT_CHAIN_SCHEMA.indexOf("CREATE TABLE audit_chain"))
        .slice(0, AUDIT_CHAIN_SCHEMA.slice(AUDIT_CHAIN_SCHEMA.indexOf("CREATE TABLE audit_chain")).indexOf("CREATE TABLE audit_witness_acks"));
      db.exec(tableOnly);
      db.prepare("INSERT INTO audit_meta (key, value) VALUES ('instance_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(instanceId);
      db.prepare("INSERT INTO audit_meta (key, value) VALUES ('restore_epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(nextRestoreEpoch));
      db.prepare("DELETE FROM audit_meta WHERE key IN ('restore_phase', 'resolve_phase', 'unresolved_holds')").run();

      const actor = { kind: "host" as const, id: "host" };
      const split = chunkHaltSnapshot(options.halts ?? [], options.epochs?.projectGens);
      const detail: Record<string, unknown> = {
        v: 1,
        restoreEpoch: nextRestoreEpoch,
        baseline: {
          haltRevision: options.baseline.haltRevision,
          haltDigest: options.baseline.haltDigest,
          haltEpochRevision: options.baseline.haltEpochRevision,
          haltEpochDigest: options.baseline.haltEpochDigest,
          ...(split.inlineHalts.length > 0 ? { halts: split.inlineHalts } : {}),
          ...(options.epochs ? { epochGens: { hostGen: options.epochs.hostGen, projectGens: split.inlineProjectGens ?? {} } } : {}),
        },
        ...(split.chunks.length > 0 ? { chunked: true } : {}),
        previous: {
          instanceId,
          restoreEpoch: priorRestoreEpoch,
          seq: head?.seq ?? 0,
          headHash: head ? Buffer.from(head.hash).toString("hex") : "0".repeat(64),
          reason: "chain-repair",
        },
      };
      const scratch = Buffer.allocUnsafe(512);
      const instanceBytes = Buffer.from(instanceId, "utf8");
      const actorRef = commitActorBytes(commitKey, actor);
      const insertStmt = db.prepare(
        "INSERT INTO audit_chain (seq, hash_version, created_at, action, actor_ref, object_ref, detail_digest, prev_hash, hash, run_key, encrypted_detail, shredded_at) "
        + "VALUES (?, 1, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, NULL)",
      );
      const createdAt = formatAuditTimestamp(options.now?.());
      const detailDigest = commitDetailBytes(commitKey, canonicalJson(detail));
      const genesisHashBuf = hashAuditRowFast(
        scratch,
        instanceBytes,
        1,
        createdAt,
        "chain.genesis",
        actorRef,
        null,
        detailDigest,
        null,
      );
      const encryptedDetail = sealRow(rowKey, "audit_chain", "1", { actor, detail });
      insertStmt.run(1, createdAt, "chain.genesis", actorRef, detailDigest, null, genesisHashBuf, encryptedDetail);
      let prevHashBuf = genesisHashBuf;
      for (let i = 0; i < split.chunks.length; i++) {
        const chunk = split.chunks[i]!;
        const seq = i + 2;
        const chunkAt = formatAuditTimestamp(options.now?.());
        const chunkDetail: Record<string, unknown> = {
          v: 1,
          requestId: randomUUID(),
          kind: "genesis-chunk",
          chunkIndex: i + 1,
          ...(chunk.halts ? { halts: chunk.halts } : {}),
          ...(chunk.projectGens && options.epochs ? { epochGens: { hostGen: options.epochs.hostGen, projectGens: chunk.projectGens } } : {}),
          from: options.baseline,
          to: options.baseline,
        };
        const chunkDigest = commitDetailBytes(commitKey, canonicalJson(chunkDetail));
        const chunkHash = hashAuditRowFast(
          scratch,
          instanceBytes,
          seq,
          chunkAt,
          "halt.observed",
          actorRef,
          null,
          chunkDigest,
          prevHashBuf,
        );
        const chunkSealed = sealRow(rowKey, "audit_chain", String(seq), { actor, detail: chunkDetail });
        insertStmt.run(seq, chunkAt, "halt.observed", actorRef, chunkDigest, prevHashBuf, chunkHash, chunkSealed);
        prevHashBuf = chunkHash;
      }
      db.exec("COMMIT");
      return {
        instanceId,
        priorRestoreEpoch,
        restoreEpoch: nextRestoreEpoch,
        archivedRows: countRow.n,
        genesisHash: genesisHashBuf.toString("hex"),
      };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}
