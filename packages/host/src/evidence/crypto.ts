import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

export const EVIDENCE_KEY_VERSION = 1;
export const SYNC_TOKEN_MAX_BYTES = 16_384;

export type EvidenceKeyPurpose = "row-encryption" | "blind-index" | "event-key" | "sync-token" | "audit-commitment" | "audit-signing";

const indexClasses = [
  "project", "task", "area", "goal", "mission", "model", "usage-record", "signal", "feature-map",
  "eval-commit", "eval-path", "eval-set", "feed-source", "feed-request", "feed-fingerprint",
  "authority-scope", "provenance-entity", "run", "device", "effect-dedup", "operation-scope",
] as const;
export type EvidenceIndexClass = typeof indexClasses[number];

const INDEX_CLASSES: ReadonlySet<string> = new Set(indexClasses);
const TABLE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeCanonicalBase64(value: string): Buffer {
  if (!STRICT_BASE64_RE.test(value)) throw new Error("Invalid encrypted evidence envelope");
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) throw new Error("Invalid encrypted evidence envelope");
  return decoded;
}

export function deriveEvidenceKey(vaultKey: Buffer, purpose: EvidenceKeyPurpose): Buffer {
  const salt = Buffer.from("infinite-evidence-kdf-v1", "utf8");
  const info = Buffer.from(`infinite-evidence:${purpose}:v${EVIDENCE_KEY_VERSION}`, "utf8");
  return Buffer.from(hkdfSync("sha256", vaultKey, salt, info, 32));
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Canonical JSON requires finite numbers");
    return JSON.stringify(value);
  }
  if (typeof value !== "object") throw new TypeError("Canonical JSON accepts only JSON values");
  return canonical(value, new Set());
}

function canonical(value: unknown, ancestors: Set<object>): string {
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
      for (let index = 0; index < value.length; index++) items.push(canonical(value[index], ancestors));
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
      const key = keys[index];
      members.push(`${JSON.stringify(key)}:${canonical(record[key], ancestors)}`);
    }
    return `{${members.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function rowAad(table: string, rowId: string): Buffer {
  if (!TABLE_NAME.test(table)) throw new TypeError("Invalid evidence table name");
  if (typeof rowId !== "string" || rowId.length === 0) throw new TypeError("Invalid evidence row ID");
  return Buffer.from(`infinite:evidence:v${EVIDENCE_KEY_VERSION}:${table}:${rowId}`, "utf8");
}

export function sealRow(key: Buffer, table: string, rowId: string, value: unknown): string {
  const aad = rowAad(table, rowId);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(canonicalJson(value), "utf8"), cipher.final()]);
  return JSON.stringify({
    v: EVIDENCE_KEY_VERSION,
    n: nonce.toString("base64"),
    c: encrypted.toString("base64"),
    t: cipher.getAuthTag().toString("base64"),
  });
}

export function openRow<T>(key: Buffer, table: string, rowId: string, sealed: string): T {
  const aad = rowAad(table, rowId);
  const envelope: unknown = JSON.parse(sealed);
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Invalid encrypted evidence envelope");
  }
  const data = envelope as Record<string, unknown>;
  if (data.v !== EVIDENCE_KEY_VERSION || typeof data.n !== "string" || typeof data.c !== "string" || typeof data.t !== "string") {
    throw new Error("Unsupported encrypted evidence envelope");
  }
  const nonce = decodeCanonicalBase64(data.n);
  const ciphertext = decodeCanonicalBase64(data.c);
  const tag = decodeCanonicalBase64(data.t);
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error("Invalid encrypted evidence envelope");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plain) as T;
}

export function blindIndex(key: Buffer, cls: EvidenceIndexClass, value: string): string {
  if (!INDEX_CLASSES.has(cls)) throw new TypeError("Invalid evidence index class");
  if (typeof value !== "string") throw new TypeError("An evidence index value must be a string");
  return createHmac("sha256", key).update(`${cls}\u0000${value}`, "utf8").digest("hex");
}

const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export function signEvidenceToken(key: Buffer, domain: string, payload: unknown): string {
  if (typeof domain !== "string" || domain.length === 0) throw new TypeError("Invalid evidence token domain");
  const payloadBytes = Buffer.from(canonicalJson(payload), "utf8");
  const mac = createHmac("sha256", key).update(domain, "utf8").update("\0", "utf8").update(payloadBytes).digest();
  const token = `${payloadBytes.toString("base64url")}.${mac.toString("base64url")}`;
  if (Buffer.byteLength(token, "utf8") > SYNC_TOKEN_MAX_BYTES) throw new RangeError("Evidence token exceeds maximum length");
  return token;
}

export function verifyEvidenceToken<T>(key: Buffer, domain: string, token: string): T | undefined {
  if (typeof domain !== "string" || domain.length === 0) return undefined;
  if (typeof token !== "string" || token.length === 0 || Buffer.byteLength(token, "utf8") > SYNC_TOKEN_MAX_BYTES) {
    return undefined;
  }
  const dot = token.indexOf(".");
  if (dot <= 0 || dot >= token.length - 1 || token.indexOf(".", dot + 1) !== -1) return undefined;
  const payloadPart = token.slice(0, dot);
  const macPart = token.slice(dot + 1);
  if (!STRICT_BASE64URL_RE.test(payloadPart) || !STRICT_BASE64URL_RE.test(macPart)) return undefined;
  try {
    const payloadBytes = Buffer.from(payloadPart, "base64url");
    if (payloadBytes.toString("base64url") !== payloadPart) return undefined;
    const suppliedMac = Buffer.from(macPart, "base64url");
    if (suppliedMac.length !== 32 || suppliedMac.toString("base64url") !== macPart) return undefined;
    const expectedMac = createHmac("sha256", key).update(domain, "utf8").update("\0", "utf8").update(payloadBytes).digest();
    if (!timingSafeEqual(suppliedMac, expectedMac)) return undefined;
    return JSON.parse(payloadBytes.toString("utf8")) as T;
  } catch {
    return undefined;
  }
}
