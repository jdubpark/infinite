import { sha512 } from "@noble/hashes/sha2.js";

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

function mod(a: bigint, m: bigint = P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m: bigint = P): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = mod(result * b, m);
    b = mod(b * b, m);
    e >>= 1n;
  }
  return result;
}

function modInv(a: bigint): bigint {
  return modPow(a, P - 2n, P);
}

const D = mod(-121665n * modInv(121666n));
const D2 = mod(2n * D);
const SQRT_M1 = modPow(2n, (P - 1n) / 4n);

type ExtPoint = { x: bigint; y: bigint; z: bigint; t: bigint };

const IDENTITY: ExtPoint = { x: 0n, y: 1n, z: 1n, t: 0n };

function recoverX(y: bigint, sign: number): bigint | undefined {
  if (y >= P) return undefined;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = mod(mod(v * v) * v);
  const v7 = mod(mod(v3 * v3) * v);
  let x = mod(mod(u * v3) * modPow(mod(u * v7), (P - 5n) / 8n));
  const vx2 = mod(v * mod(x * x));
  if (vx2 !== u) {
    if (vx2 === mod(-u)) x = mod(x * SQRT_M1);
    else return undefined;
  }
  if (x === 0n && sign === 1) return undefined;
  if (Number(x & 1n) !== sign) x = mod(-x);
  return x;
}

const BY = mod(4n * modInv(5n));
const BX = recoverX(BY, 0)!;
const BASE: ExtPoint = { x: BX, y: BY, z: 1n, t: mod(BX * BY) };

function pointAdd(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const a = mod((p1.y - p1.x) * (p2.y - p2.x));
  const b = mod((p1.y + p1.x) * (p2.y + p2.x));
  const c = mod(mod(p1.t * D2) * p2.t);
  const d = mod(2n * mod(p1.z * p2.z));
  const e = mod(b - a);
  const f = mod(d - c);
  const g = mod(d + c);
  const h = mod(b + a);
  return { x: mod(e * f), y: mod(g * h), z: mod(f * g), t: mod(e * h) };
}

function pointDouble(p: ExtPoint): ExtPoint {
  const a = mod(p.x * p.x);
  const b = mod(p.y * p.y);
  const c = mod(2n * mod(p.z * p.z));
  const h = mod(a + b);
  const xy = mod(p.x + p.y);
  const e = mod(h - mod(xy * xy));
  const g = mod(a - b);
  const f = mod(c + g);
  return { x: mod(e * f), y: mod(g * h), z: mod(f * g), t: mod(e * h) };
}

function pointNegate(p: ExtPoint): ExtPoint {
  return { x: mod(-p.x), y: p.y, z: p.z, t: mod(-p.t) };
}

function dualScalarMult(s: bigint, aPoint: ExtPoint, k: bigint): ExtPoint {
  const negA = pointNegate(aPoint);
  const both = pointAdd(BASE, negA);
  let acc = IDENTITY;
  for (let bit = 252n; bit >= 0n; bit--) {
    acc = pointDouble(acc);
    const sb = (s >> bit) & 1n;
    const kb = (k >> bit) & 1n;
    if (sb === 1n && kb === 1n) acc = pointAdd(acc, both);
    else if (sb === 1n) acc = pointAdd(acc, BASE);
    else if (kb === 1n) acc = pointAdd(acc, negA);
  }
  return acc;
}

function pointEqual(p1: ExtPoint, p2: ExtPoint): boolean {
  return mod(p1.x * p2.z) === mod(p2.x * p1.z) && mod(p1.y * p2.z) === mod(p2.y * p1.z);
}

function bytesToLeBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[i]!);
  }
  return value;
}

function decodePoint(bytes: Uint8Array): ExtPoint | undefined {
  if (bytes.length !== 32) return undefined;
  const copy = new Uint8Array(bytes);
  const sign = (copy[31]! >> 7) & 1;
  copy[31] = copy[31]! & 0x7f;
  const y = bytesToLeBigInt(copy);
  const x = recoverX(y, sign);
  if (x === undefined) return undefined;
  return { x, y, z: 1n, t: mod(x * y) };
}

function isSmallOrder(point: ExtPoint): boolean {
  const p2 = pointDouble(point);
  const p4 = pointDouble(p2);
  const p8 = pointDouble(p4);
  return pointEqual(p8, IDENTITY);
}

export function isValidEd25519PublicKeyBytes(publicKey: Uint8Array): boolean {
  const point = decodePoint(publicKey);
  return Boolean(point && !isSmallOrder(point));
}

export function verifyEd25519(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const aPoint = decodePoint(publicKey);
  if (!aPoint || isSmallOrder(aPoint)) return false;
  const rBytes = signature.subarray(0, 32);
  const sBytes = signature.subarray(32, 64);
  const rPoint = decodePoint(rBytes);
  if (!rPoint) return false;
  const s = bytesToLeBigInt(sBytes);
  if (s >= L) return false;
  const hInput = new Uint8Array(64 + message.length);
  hInput.set(rBytes, 0);
  hInput.set(publicKey, 32);
  hInput.set(message, 64);
  const k = bytesToLeBigInt(sha512(hInput)) % L;
  const diff = dualScalarMult(s, aPoint, k);
  return pointEqual(diff, rPoint);
}

type NodeCryptoLike = {
  createPublicKey(input: { key: Uint8Array; format: "der"; type: "spki" }): unknown;
  verify(algorithm: null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean;
};

type BufferCtorLike = {
  from(bytes: Uint8Array): Uint8Array;
};

const ED25519_SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);
const VALID_NODE_KEY_CACHE = new Map<string, unknown>();

function loadNodeCrypto(): { crypto: NodeCryptoLike; toBuf: (bytes: Uint8Array) => Uint8Array } | undefined {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
    Buffer?: BufferCtorLike;
  };
  const getBuiltin = g.process?.getBuiltinModule;
  if (typeof getBuiltin !== "function") return undefined;
  try {
    const mod = getBuiltin("node:crypto") as Partial<NodeCryptoLike> | undefined;
    if (!mod || typeof mod.createPublicKey !== "function" || typeof mod.verify !== "function") return undefined;
    const toBuf = typeof g.Buffer?.from === "function"
      ? (bytes: Uint8Array) => g.Buffer!.from(bytes)
      : (bytes: Uint8Array) => bytes;
    return { crypto: mod as NodeCryptoLike, toBuf };
  } catch {
    return undefined;
  }
}

const NODE_CRYPTO = loadNodeCrypto();

function bytesKeyHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function verifyEd25519Fast(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (!NODE_CRYPTO) return verifyEd25519(signature, message, publicKey);
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const s = bytesToLeBigInt(signature.subarray(32, 64));
  if (s >= L) return false;
  const cacheKey = bytesKeyHex(publicKey);
  let keyObj = VALID_NODE_KEY_CACHE.get(cacheKey);
  if (keyObj === undefined) {
    const aPoint = decodePoint(publicKey);
    if (!aPoint || isSmallOrder(aPoint)) return false;
    const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(publicKey, ED25519_SPKI_PREFIX.length);
    try {
      keyObj = NODE_CRYPTO.crypto.createPublicKey({ key: NODE_CRYPTO.toBuf(spki), format: "der", type: "spki" });
    } catch {
      return false;
    }
    if (VALID_NODE_KEY_CACHE.size >= 64) VALID_NODE_KEY_CACHE.clear();
    VALID_NODE_KEY_CACHE.set(cacheKey, keyObj);
  }
  try {
    return NODE_CRYPTO.crypto.verify(null, NODE_CRYPTO.toBuf(message), keyObj, NODE_CRYPTO.toBuf(signature));
  } catch {
    return false;
  }
}

const B64URL_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL_MAP = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHA.length; i++) B64URL_MAP[B64URL_ALPHA.charCodeAt(i)] = i;

export function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64URL_ALPHA[(n >> 18) & 63]! + B64URL_ALPHA[(n >> 12) & 63]! + B64URL_ALPHA[(n >> 6) & 63]! + B64URL_ALPHA[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += B64URL_ALPHA[(n >> 18) & 63]! + B64URL_ALPHA[(n >> 12) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64URL_ALPHA[(n >> 18) & 63]! + B64URL_ALPHA[(n >> 12) & 63]! + B64URL_ALPHA[(n >> 6) & 63]!;
  }
  return out;
}

export function base64UrlDecode(text: string): Uint8Array | undefined {
  if (text.length === 0) return new Uint8Array(0);
  if (!B64URL_RE.test(text) || text.length % 4 === 1) return undefined;
  const outLen = Math.floor((text.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let p = 0;
  let i = 0;
  for (; i + 3 < text.length; i += 4) {
    const c0 = B64URL_MAP[text.charCodeAt(i)]!;
    const c1 = B64URL_MAP[text.charCodeAt(i + 1)]!;
    const c2 = B64URL_MAP[text.charCodeAt(i + 2)]!;
    const c3 = B64URL_MAP[text.charCodeAt(i + 3)]!;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[p++] = (n >> 16) & 0xff;
    out[p++] = (n >> 8) & 0xff;
    out[p++] = n & 0xff;
  }
  const rem = text.length - i;
  if (rem === 2) {
    const c0 = B64URL_MAP[text.charCodeAt(i)]!;
    const c1 = B64URL_MAP[text.charCodeAt(i + 1)]!;
    if ((c1 & 0x0f) !== 0) return undefined;
    out[p++] = ((c0 << 2) | (c1 >> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = B64URL_MAP[text.charCodeAt(i)]!;
    const c1 = B64URL_MAP[text.charCodeAt(i + 1)]!;
    const c2 = B64URL_MAP[text.charCodeAt(i + 2)]!;
    if ((c2 & 0x03) !== 0) return undefined;
    out[p++] = ((c0 << 2) | (c1 >> 4)) & 0xff;
    out[p++] = (((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff;
  }
  return out;
}
