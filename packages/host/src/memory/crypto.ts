import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const MEMORY_NONCE_BYTES = 12;
export const MEMORY_AUTH_TAG_BYTES = 16;
export const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

function decodeStrictBase64(value: string, label: string): Buffer {
  if (!STRICT_BASE64_RE.test(value)) {
    throw new Error(`Invalid base64 ${label}`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`Invalid base64 ${label}`);
  }
  return decoded;
}

function decodeStrictBase64Url(value: string): Buffer {
  if (!STRICT_BASE64URL_RE.test(value) || value.length % 4 === 1) {
    throw new Error("Invalid base64url payload");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    throw new Error("Invalid base64url payload");
  }
  return decoded;
}

export function sealMemoryEnvelope(key: Buffer, version: number, aad: string, plaintext: string): string {
  const nonce = randomBytes(MEMORY_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: MEMORY_AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return JSON.stringify({
    v: version,
    n: nonce.toString("base64"),
    c: encrypted.toString("base64"),
    t: cipher.getAuthTag().toString("base64"),
  });
}

export function unsealMemoryEnvelope(key: Buffer, expectedVersion: number, aad: string, raw: string): string {
  const envelope: unknown = JSON.parse(raw);
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Invalid encrypted memory envelope");
  }
  const data = envelope as Record<string, unknown>;
  if (
    data.v !== expectedVersion
    || typeof data.n !== "string"
    || typeof data.c !== "string"
    || typeof data.t !== "string"
  ) {
    throw new Error("Unsupported encrypted memory envelope");
  }
  const nonce = decodeStrictBase64(data.n, "memory nonce");
  const ciphertext = decodeStrictBase64(data.c, "memory ciphertext");
  const tag = decodeStrictBase64(data.t, "memory authentication tag");
  if (nonce.length !== MEMORY_NONCE_BYTES) {
    throw new Error("Invalid encrypted memory envelope");
  }
  if (tag.length !== MEMORY_AUTH_TAG_BYTES) {
    throw new Error("Invalid encrypted memory authentication tag length");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: MEMORY_AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function sealCompactGcm(key: Buffer, aad: string, plaintext: string): string {
  const nonce = randomBytes(MEMORY_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: MEMORY_AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

export function unsealCompactGcm(key: Buffer, aad: string, value: string): string {
  const raw = decodeStrictBase64Url(value);
  if (raw.length < MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES) {
    throw new Error("Invalid compact encrypted payload");
  }
  const nonce = raw.subarray(0, MEMORY_NONCE_BYTES);
  const tag = raw.subarray(MEMORY_NONCE_BYTES, MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES);
  const body = raw.subarray(MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: MEMORY_AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
}
