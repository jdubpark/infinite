import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { AUDIT_ACTIONS, type AuditCheckpoint, type AuditProofRow, type SignedCheckpoint } from "./audit-types.js";
import { base64UrlDecode, base64UrlEncode, isValidEd25519PublicKeyBytes, verifyEd25519Fast } from "./ed25519.js";

export const AUDIT_HASH_PREFIX = utf8ToBytes("infinite:audit:v1\0");
export const HALT_DIGEST_PREFIX = "infinite:halt-digest:v1\0";
export const HALT_EPOCH_DIGEST_PREFIX = "infinite:halt-epoch-digest:v1\0";
export const CHECKPOINT_SIGNING_PREFIX = "infinite:checkpoint:v1\0";

const AUDIT_ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);
const LOWER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const AUDIT_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON requires finite numbers");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("Canonical JSON accepts only JSON values");
  return canonicalObject(value, new Set());
}

function canonicalObject(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON requires finite numbers");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("Canonical JSON accepts only JSON values");
  if (ancestors.has(value)) throw new TypeError("Canonical JSON cannot hold a cycle");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index++) items.push(canonicalObject(value[index], ancestors));
      return `[${items.join(",")}]`;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Canonical JSON accepts only plain objects");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const members: string[] = [];
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      members.push(`${JSON.stringify(key)}:${canonicalObject(record[key], ancestors)}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

export type AuditHashInput = {
  instanceId: string;
  seq: number;
  createdAt: string;
  action: string;
  actorRef?: Uint8Array | string;
  objectRef?: Uint8Array | string;
  detailDigest: Uint8Array | string;
  prevHash?: Uint8Array | string;
};

function toBytes32(value: Uint8Array | string, label: string): Uint8Array {
  if (typeof value === "string") {
    if (!HEX_64_RE.test(value)) throw new TypeError(`Invalid ${label} hex`);
    return hexToBytes(value);
  }
  if (value.length !== 32) throw new TypeError(`Invalid ${label} length`);
  return value;
}

function uint64Be(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid uint64 value");
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, BigInt(value), false);
  return out;
}

function writeTlv(target: Uint8Array, offset: number, tag: number, value: Uint8Array): number {
  target[offset] = tag;
  const view = new DataView(target.buffer, target.byteOffset + offset + 1, 8);
  view.setBigUint64(0, BigInt(value.length), false);
  target.set(value, offset + 9);
  return offset + 9 + value.length;
}

export function encodeAuditPreimage(input: AuditHashInput): Uint8Array {
  if (!LOWER_UUID_RE.test(input.instanceId)) throw new TypeError("Invalid instanceId");
  if (!Number.isSafeInteger(input.seq) || input.seq < 1) throw new TypeError("Invalid seq");
  if (!AUDIT_TIME_RE.test(input.createdAt)) throw new TypeError("Invalid createdAt");
  if (!AUDIT_ACTION_SET.has(input.action)) throw new TypeError("Invalid audit action");
  const instanceBytes = utf8ToBytes(input.instanceId);
  const seqBytes = uint64Be(input.seq);
  const createdBytes = utf8ToBytes(input.createdAt);
  const actionBytes = utf8ToBytes(input.action);
  const actorBytes = input.actorRef !== undefined ? toBytes32(input.actorRef, "actorRef") : undefined;
  const objectBytes = input.objectRef !== undefined ? toBytes32(input.objectRef, "objectRef") : undefined;
  const detailBytes = toBytes32(input.detailDigest, "detailDigest");
  const prevBytes = input.prevHash !== undefined ? toBytes32(input.prevHash, "prevHash") : undefined;
  if ((input.seq === 1) !== (prevBytes === undefined)) throw new TypeError("prevHash must be omitted at seq 1 only");

  let total = AUDIT_HASH_PREFIX.length
    + (9 + instanceBytes.length)
    + (9 + seqBytes.length)
    + (9 + createdBytes.length)
    + (9 + actionBytes.length)
    + (actorBytes ? 9 + actorBytes.length : 0)
    + (objectBytes ? 9 + objectBytes.length : 0)
    + (9 + detailBytes.length)
    + (prevBytes ? 9 + prevBytes.length : 0);

  const out = new Uint8Array(total);
  out.set(AUDIT_HASH_PREFIX, 0);
  let offset = AUDIT_HASH_PREFIX.length;
  offset = writeTlv(out, offset, 1, instanceBytes);
  offset = writeTlv(out, offset, 2, seqBytes);
  offset = writeTlv(out, offset, 3, createdBytes);
  offset = writeTlv(out, offset, 4, actionBytes);
  if (actorBytes) offset = writeTlv(out, offset, 5, actorBytes);
  if (objectBytes) offset = writeTlv(out, offset, 6, objectBytes);
  offset = writeTlv(out, offset, 7, detailBytes);
  if (prevBytes) offset = writeTlv(out, offset, 8, prevBytes);
  return out;
}

export function computeAuditRowHashBytes(input: AuditHashInput): Uint8Array {
  return sha256(encodeAuditPreimage(input));
}

export function computeAuditRowHash(input: AuditHashInput): string {
  return bytesToHex(computeAuditRowHashBytes(input));
}

export type HaltDigestEntry = {
  haltId: string;
  scope: "host" | "project";
  projectId?: string;
  requestId: string;
  at: number;
};

export function computeHaltDigest(revision: number, halts: readonly HaltDigestEntry[]): string {
  const projected = halts
    .map(entry => ({
      haltId: entry.haltId,
      scope: entry.scope,
      ...(entry.scope === "project" && entry.projectId !== undefined ? { projectId: entry.projectId } : {}),
      requestId: entry.requestId,
      at: entry.at,
    }))
    .sort((a, b) => (a.haltId < b.haltId ? -1 : a.haltId > b.haltId ? 1 : 0));
  const payload = canonicalJson({ revision, halts: projected });
  return bytesToHex(sha256(utf8ToBytes(HALT_DIGEST_PREFIX + payload)));
}

export type HaltEpochDigestInput = {
  revision: number;
  host: string;
  hostGen: number;
  projects: Record<string, string>;
  projectGens: Record<string, number>;
};

export function computeHaltEpochDigest(input: HaltEpochDigestInput): string {
  const payload = canonicalJson({
    revision: input.revision,
    host: input.host,
    hostGen: input.hostGen,
    projects: input.projects,
    projectGens: input.projectGens,
  });
  return bytesToHex(sha256(utf8ToBytes(HALT_EPOCH_DIGEST_PREFIX + payload)));
}

export function isValidCheckpointShape(value: unknown): value is AuditCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const keys = Object.keys(c);
  if (keys.length !== 11) return false;
  return c.version === 1
    && typeof c.instanceId === "string" && LOWER_UUID_RE.test(c.instanceId)
    && typeof c.restoreEpoch === "number" && Number.isSafeInteger(c.restoreEpoch) && c.restoreEpoch >= 0
    && typeof c.seq === "number" && Number.isSafeInteger(c.seq) && c.seq >= 1
    && typeof c.headHash === "string" && HEX_64_RE.test(c.headHash)
    && typeof c.haltRevision === "number" && Number.isSafeInteger(c.haltRevision) && c.haltRevision >= 0
    && typeof c.haltDigest === "string" && HEX_64_RE.test(c.haltDigest)
    && typeof c.haltEpochRevision === "number" && Number.isSafeInteger(c.haltEpochRevision) && c.haltEpochRevision >= 0
    && typeof c.haltEpochDigest === "string" && HEX_64_RE.test(c.haltEpochDigest)
    && (c.state === "consistent" || c.state === "held")
    && typeof c.recordedAt === "string" && AUDIT_TIME_RE.test(c.recordedAt);
}

export function checkpointSigningMessage(checkpoint: AuditCheckpoint): Uint8Array {
  return utf8ToBytes(CHECKPOINT_SIGNING_PREFIX + canonicalJson(checkpoint));
}

export function normalizeCheckpointPublicKey(key: string): string | undefined {
  if (typeof key !== "string" || key.length === 0) return undefined;
  let bytes: Uint8Array | undefined;
  if (HEX_64_RE.test(key)) {
    bytes = hexToBytes(key);
  } else {
    const decoded = base64UrlDecode(key);
    if (!decoded || decoded.length !== 32 || base64UrlEncode(decoded) !== key) return undefined;
    bytes = decoded;
  }
  if (!isValidEd25519PublicKeyBytes(bytes)) return undefined;
  return base64UrlEncode(bytes);
}

export function verifyCheckpointSignature(signed: SignedCheckpoint): boolean {
  if (!signed || typeof signed !== "object" || Array.isArray(signed)) return false;
  if (!isValidCheckpointShape(signed.checkpoint)) return false;
  if (typeof signed.signature !== "string" || typeof signed.publicKey !== "string") return false;
  const signature = base64UrlDecode(signed.signature);
  const publicKey = base64UrlDecode(signed.publicKey);
  if (!signature || !publicKey || signature.length !== 64 || publicKey.length !== 32) return false;
  return verifyEd25519Fast(signature, checkpointSigningMessage(signed.checkpoint), publicKey);
}

export type ProofVerificationResult =
  | { ok: true; lastSeq: number; lastHash: string }
  | { ok: false; reason: "empty" | "gap" | "linkage" | "hash" | "head-mismatch"; seq: number };

export function verifyProofRows(
  instanceId: string,
  rows: readonly AuditProofRow[],
  expectedStartSeq: number,
  expectedPrevHash: string | undefined,
  expectedEnd?: { seq: number; hash: string },
): ProofVerificationResult {
  if (rows.length === 0) return { ok: false, reason: "empty", seq: expectedStartSeq };
  let expectedSeq = expectedStartSeq;
  let prevHash = expectedPrevHash;
  let lastHash = expectedPrevHash ?? "";
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || row.seq !== expectedSeq) {
      return { ok: false, reason: "gap", seq: row.seq };
    }
    if (expectedSeq === 1) {
      if (row.prevHash !== undefined) return { ok: false, reason: "linkage", seq: row.seq };
    } else if (row.prevHash !== prevHash) {
      return { ok: false, reason: "linkage", seq: row.seq };
    }
    let computed: string;
    try {
      computed = computeAuditRowHash({
        instanceId,
        seq: row.seq,
        createdAt: row.createdAt,
        action: row.action,
        ...(row.actorRef !== undefined ? { actorRef: row.actorRef } : {}),
        ...(row.objectRef !== undefined ? { objectRef: row.objectRef } : {}),
        detailDigest: row.detailDigest,
        ...(row.prevHash !== undefined ? { prevHash: row.prevHash } : {}),
      });
    } catch {
      return { ok: false, reason: "hash", seq: row.seq };
    }
    if (computed !== row.hash) return { ok: false, reason: "hash", seq: row.seq };
    prevHash = row.hash;
    lastHash = row.hash;
    expectedSeq += 1;
  }
  const lastSeq = expectedSeq - 1;
  if (expectedEnd && (lastSeq !== expectedEnd.seq || lastHash !== expectedEnd.hash)) {
    return { ok: false, reason: "head-mismatch", seq: lastSeq };
  }
  return { ok: true, lastSeq, lastHash };
}
