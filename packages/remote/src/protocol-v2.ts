import { gcm } from "@noble/ciphers/aes.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const REMOTE_VERSION_V1 = 1 as const;
export const REMOTE_VERSION_V2 = 2 as const;
export const REMOTE_VERSION = REMOTE_VERSION_V2;
export const PROTOCOL_V2_DOMAIN = "infinite-remote-v2";
export const MAX_REQUEST_BYTES = 96 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = MAX_RESPONSE_BYTES * 2 + 4096;
export const LOWER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HEX_12 = /^[0-9a-f]{24}$/;
export const HEX_32 = /^[0-9a-f]{64}$/;
export const HEX_64 = /^[0-9a-f]{128}$/;
export const HEX_LOWER = /^[0-9a-f]+$/;
export const ZERO_HEX_32 = "0".repeat(64);

export type RandomBytes = (length: number) => Uint8Array;
export type RemoteMethod = "GET" | "POST" | "PUT" | "DELETE";
export type ProtocolVersion = 1 | 2;
export type RefusalReason = "device-refused" | "unsupported-version" | "downgrade-refused";

export interface CipherFrame {
  type: "ciphertext";
  seq: number;
  data: string;
}

export interface CipherAead {
  encrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  decrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Uint8Array;
  toHex?(bytes: Uint8Array): string;
  fromHex?(hex: string): Uint8Array;
}

export interface CipherChannelOptions {
  aead?: CipherAead;
}

export interface CipherChannel {
  seal(value: unknown): CipherFrame;
  open(frame: unknown): unknown;
  destroy(): void;
}

export type TerminalInput =
  | { op: "raw"; requestId: string; text: string; leaseId?: string }
  | { op: "input"; requestId: string; text: string; submit: false; leaseId?: string }
  | { op: "resize"; cols: number; rows: number; leaseId?: string }
  | { op: "control"; requestId: string; action: "claim"; leaseId?: string; takeover?: boolean }
  | { op: "control"; requestId: string; action: "renew" | "release"; leaseId?: string; takeover?: false };

export interface RefusalV2 {
  type: "refused";
  version: ProtocolVersion;
  reason?: RefusalReason;
}

export interface ClientHelloV2 {
  type: "hello";
  version: 2;
  machineId: string;
  deviceId: string;
  clientNonce: string;
  clientEphemeralPub: string;
}

export interface ServerHelloV2 {
  type: "welcome";
  version: 2;
  machineId: string;
  serverNonce: string;
  serverEphemeralPub: string;
  serverSig: string;
}

export interface ClientAuthV2 {
  type: "auth";
  version: 2;
  clientSig: string;
}

export interface RemoteRequestV2 {
  type: "request";
  id: string;
  method: RemoteMethod;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export type RemoteTerminalCommandV2 =
  | { type: "terminal-open"; id: string; sessionId: string; clientId: string; after: number; snapshot: boolean }
  | { type: "terminal-send"; id: string; streamId: string; message: TerminalInput }
  | { type: "terminal-close"; id: string; streamId: string };

export type RemoteEventsCommandV2 =
  | { type: "events-open"; id: string; topics: string[]; after?: number; version?: 1 | 2; cursors?: Record<string, string | number> }
  | { type: "events-close"; id: string; streamId: string };

export interface RemoteCryptoProvider extends CipherAead {
  ed25519PublicKey(privateKeySeed: Uint8Array): Uint8Array;
  ed25519Sign(privateKeySeed: Uint8Array, message: Uint8Array): Uint8Array;
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  isValidEd25519PublicKey(publicKey: Uint8Array): boolean;
  x25519PublicKey(privateKey: Uint8Array): Uint8Array;
  x25519SharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array;
  sha256(data: Uint8Array): Uint8Array;
  hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array;
}

export interface Ed25519KeyPairHex {
  privateKeySeed: string;
  publicKey: string;
}

export interface X25519KeyPairHex {
  privateKey: string;
  publicKey: string;
}

export interface V2TranscriptFields {
  machineId: string;
  deviceId: string;
  hostPublicKey: string;
  devicePublicKey: string;
  clientNonce: string;
  serverNonce: string;
  clientEphemeralPub: string;
  serverEphemeralPub: string;
}

const encode = utf8ToBytes;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const REFUSAL_REASONS = new Set<string>(["device-refused", "unsupported-version", "downgrade-refused"]);
const ED25519_L_LE = new Uint8Array([
  0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58,
  0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10,
]);
const SMALL_ORDER_ED25519_HEX = new Set<string>([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000080",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
]);

export function systemRandomBytes(length: number): Uint8Array {
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure random bytes are unavailable on this device");
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid remote message");
  return value as Record<string, unknown>;
}

export function equalBytes(first: Uint8Array, second: Uint8Array): boolean {
  if (first.length !== second.length) return false;
  let difference = 0;
  for (let i = 0; i < first.length; i++) difference |= first[i] ^ second[i];
  return difference === 0;
}

export function isAllZeroBytes(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) acc |= bytes[i];
  return acc === 0;
}

export function isCanonicalEd25519FieldY(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  if ((bytes[31] & 0x7f) < 0x7f) return true;
  for (let i = 30; i >= 1; i--) {
    if (bytes[i] < 0xff) return true;
  }
  return bytes[0] < 0xed;
}

export function isCanonicalEd25519Scalar(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  for (let i = 31; i >= 0; i--) {
    if (bytes[i] < ED25519_L_LE[i]) return true;
    if (bytes[i] > ED25519_L_LE[i]) return false;
  }
  return false;
}

export function isValidEd25519PublicKeyBytes(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  if (!isCanonicalEd25519FieldY(bytes)) return false;
  const hex = bytesToHex(bytes);
  if (SMALL_ORDER_ED25519_HEX.has(hex)) return false;
  try {
    const point = ed25519.Point.fromBytes(bytes);
    return !point.isSmallOrder();
  } catch {
    return false;
  }
}

export const nobleRemoteCrypto: RemoteCryptoProvider = {
  encrypt(key, nonce, plaintext, aad) {
    if (key.byteLength !== 32 || nonce.byteLength !== 12) throw new Error("Invalid AES-256-GCM key or nonce");
    return gcm(key, nonce, aad).encrypt(plaintext);
  },
  decrypt(key, nonce, ciphertext, aad) {
    if (key.byteLength !== 32 || nonce.byteLength !== 12 || ciphertext.byteLength < 16) {
      throw new Error("Invalid AES-256-GCM ciphertext or parameters");
    }
    return gcm(key, nonce, aad).decrypt(ciphertext);
  },
  toHex(bytes) {
    return bytesToHex(bytes);
  },
  fromHex(hex) {
    if (hex.length % 2 !== 0 || !HEX_LOWER.test(hex)) throw new Error("Invalid lowercase hex string");
    return hexToBytes(hex);
  },
  ed25519PublicKey(privateKeySeed) {
    if (privateKeySeed.byteLength !== 32) throw new Error("Invalid Ed25519 seed length");
    return ed25519.getPublicKey(privateKeySeed);
  },
  ed25519Sign(privateKeySeed, message) {
    if (privateKeySeed.byteLength !== 32) throw new Error("Invalid Ed25519 seed length");
    return ed25519.sign(message, privateKeySeed);
  },
  ed25519Verify(publicKey, message, signature) {
    if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
    if (!isValidEd25519PublicKeyBytes(publicKey)) return false;
    if (!isCanonicalEd25519FieldY(signature.subarray(0, 32))) return false;
    if (!isCanonicalEd25519Scalar(signature.subarray(32, 64))) return false;
    try {
      return ed25519.verify(signature, message, publicKey, { zip215: false });
    } catch {
      return false;
    }
  },
  isValidEd25519PublicKey(publicKey) {
    return isValidEd25519PublicKeyBytes(publicKey);
  },
  x25519PublicKey(privateKey) {
    if (privateKey.byteLength !== 32) throw new Error("Invalid X25519 private key length");
    return x25519.getPublicKey(privateKey);
  },
  x25519SharedSecret(privateKey, peerPublicKey) {
    if (privateKey.byteLength !== 32 || peerPublicKey.byteLength !== 32) {
      throw new Error("Invalid X25519 key length");
    }
    const shared = x25519.getSharedSecret(privateKey, peerPublicKey);
    if (isAllZeroBytes(shared)) {
      shared.fill(0);
      throw new Error("Low-order X25519 public key rejected");
    }
    return shared;
  },
  sha256(data) {
    return sha256(data);
  },
  hkdfSha256(ikm, salt, info, length) {
    return hkdf(sha256, ikm, salt, info, length);
  },
};

function checkedRandomBytes(random: RandomBytes, length: number): Uint8Array {
  const bytes = random(length);
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) {
    throw new Error("Invalid random byte source");
  }
  return bytes;
}

export function isValidEd25519PublicKeyHex(publicKeyHex: string, crypto: RemoteCryptoProvider = nobleRemoteCrypto): boolean {
  if (!HEX_32.test(publicKeyHex)) return false;
  return crypto.isValidEd25519PublicKey(hexToBytes(publicKeyHex));
}

export function assertValidEd25519PublicKey(publicKeyHex: string, crypto: RemoteCryptoProvider = nobleRemoteCrypto): Uint8Array {
  if (!HEX_32.test(publicKeyHex)) throw new Error("Invalid Ed25519 public key format");
  const bytes = hexToBytes(publicKeyHex);
  if (!crypto.isValidEd25519PublicKey(bytes)) throw new Error("Invalid or small-order Ed25519 public key");
  return bytes;
}

export function generateEd25519KeyPair(
  random: RandomBytes = systemRandomBytes,
  crypto: RemoteCryptoProvider = nobleRemoteCrypto,
): Ed25519KeyPairHex {
  const seed = checkedRandomBytes(random, 32);
  try {
    const pub = crypto.ed25519PublicKey(seed);
    return { privateKeySeed: bytesToHex(seed), publicKey: bytesToHex(pub) };
  } finally {
    seed.fill(0);
  }
}

export function ed25519PublicKeyFromSeed(
  seedHex: string,
  crypto: RemoteCryptoProvider = nobleRemoteCrypto,
): string {
  if (!HEX_32.test(seedHex)) throw new Error("Invalid Ed25519 private key seed");
  const seed = hexToBytes(seedHex);
  try {
    return bytesToHex(crypto.ed25519PublicKey(seed));
  } finally {
    seed.fill(0);
  }
}

export function generateX25519KeyPair(
  random: RandomBytes = systemRandomBytes,
  crypto: RemoteCryptoProvider = nobleRemoteCrypto,
): X25519KeyPairHex {
  const priv = checkedRandomBytes(random, 32);
  try {
    const pub = crypto.x25519PublicKey(priv);
    return { privateKey: bytesToHex(priv), publicKey: bytesToHex(pub) };
  } finally {
    priv.fill(0);
  }
}

export function v2TranscriptBytes(fields: V2TranscriptFields): Uint8Array {
  return encode(JSON.stringify([
    PROTOCOL_V2_DOMAIN,
    REMOTE_VERSION_V2,
    fields.machineId,
    fields.deviceId,
    fields.hostPublicKey,
    fields.devicePublicKey,
    fields.clientNonce,
    fields.serverNonce,
    fields.clientEphemeralPub,
    fields.serverEphemeralPub,
  ]));
}

export function v2TranscriptHash(
  fields: V2TranscriptFields,
  crypto: RemoteCryptoProvider = nobleRemoteCrypto,
): Uint8Array {
  return crypto.sha256(v2TranscriptBytes(fields));
}

export function v2ServerSignInput(transcriptHashHex: string): Uint8Array {
  return encode(JSON.stringify([PROTOCOL_V2_DOMAIN, "server-sig", transcriptHashHex]));
}

export function v2ClientSignInput(transcriptHashHex: string): Uint8Array {
  return encode(JSON.stringify([PROTOCOL_V2_DOMAIN, "client-sig", transcriptHashHex]));
}

export function createRefusalV2(reason: RefusalReason): RefusalV2 {
  return { type: "refused", version: REMOTE_VERSION_V2, reason };
}

export function parseRefusal(value: unknown): RefusalV2 | undefined {
  let frame: Record<string, unknown>;
  try {
    frame = object(value);
  } catch {
    return undefined;
  }
  if (frame.type !== "refused") return undefined;
  if (frame.version !== REMOTE_VERSION_V1 && frame.version !== REMOTE_VERSION_V2) return undefined;
  const keys = Object.keys(frame);
  if (keys.length === 2) return { type: "refused", version: frame.version };
  if (keys.length === 3 && typeof frame.reason === "string" && REFUSAL_REASONS.has(frame.reason)) {
    return { type: "refused", version: frame.version, reason: frame.reason as RefusalReason };
  }
  return undefined;
}

export function createClientHelloV2(params: {
  machineId: string;
  deviceId: string;
  random?: RandomBytes;
  crypto?: RemoteCryptoProvider;
  ephemeralPrivateKey?: Uint8Array;
  clientNonce?: string;
}): { hello: ClientHelloV2; ephemeralPrivateKey: Uint8Array } {
  const random = params.random ?? systemRandomBytes;
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!LOWER_UUID.test(params.machineId)) throw new Error("Invalid machine identifier");
  if (!LOWER_UUID.test(params.deviceId)) throw new Error("Invalid device identifier");
  const ephemeralPrivateKey = params.ephemeralPrivateKey
    ? new Uint8Array(params.ephemeralPrivateKey)
    : checkedRandomBytes(random, 32);
  if (ephemeralPrivateKey.byteLength !== 32) {
    ephemeralPrivateKey.fill(0);
    throw new Error("Invalid X25519 private key length");
  }
  let clientNonce: string;
  if (params.clientNonce !== undefined) {
    if (!HEX_32.test(params.clientNonce)) {
      ephemeralPrivateKey.fill(0);
      throw new Error("Invalid client nonce");
    }
    clientNonce = params.clientNonce;
  } else {
    clientNonce = bytesToHex(checkedRandomBytes(random, 32));
  }
  const clientEphemeralPub = bytesToHex(crypto.x25519PublicKey(ephemeralPrivateKey));
  return {
    hello: {
      type: "hello",
      version: REMOTE_VERSION_V2,
      machineId: params.machineId,
      deviceId: params.deviceId,
      clientNonce,
      clientEphemeralPub,
    },
    ephemeralPrivateKey,
  };
}

export function parseClientHelloV2(value: unknown): ClientHelloV2 {
  const frame = object(value);
  if (
    frame.type !== "hello"
    || frame.version !== REMOTE_VERSION_V2
    || typeof frame.machineId !== "string"
    || !LOWER_UUID.test(frame.machineId)
    || typeof frame.deviceId !== "string"
    || !LOWER_UUID.test(frame.deviceId)
    || typeof frame.clientNonce !== "string"
    || !HEX_32.test(frame.clientNonce)
    || typeof frame.clientEphemeralPub !== "string"
    || !HEX_32.test(frame.clientEphemeralPub)
    || frame.clientEphemeralPub === ZERO_HEX_32
    || Object.keys(frame).length !== 6
  ) {
    throw new Error("Invalid v2 remote handshake");
  }
  return frame as unknown as ClientHelloV2;
}

export function createServerHelloV2(params: {
  clientHello: ClientHelloV2;
  machineId: string;
  hostPrivateKeySeed: string;
  hostPublicKey: string;
  devicePublicKey: string;
  random?: RandomBytes;
  crypto?: RemoteCryptoProvider;
  ephemeralPrivateKey?: Uint8Array;
  serverNonce?: string;
}): { welcome: ServerHelloV2; ephemeralPrivateKey: Uint8Array; transcriptHash: Uint8Array; transcriptHashHex: string } {
  const random = params.random ?? systemRandomBytes;
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!LOWER_UUID.test(params.machineId) || params.clientHello.machineId !== params.machineId) {
    throw new Error("Remote authentication failed");
  }
  if (!HEX_32.test(params.hostPrivateKeySeed)) throw new Error("Invalid host private key");
  assertValidEd25519PublicKey(params.hostPublicKey, crypto);
  assertValidEd25519PublicKey(params.devicePublicKey, crypto);
  const ephemeralPrivateKey = params.ephemeralPrivateKey
    ? new Uint8Array(params.ephemeralPrivateKey)
    : checkedRandomBytes(random, 32);
  if (ephemeralPrivateKey.byteLength !== 32) {
    ephemeralPrivateKey.fill(0);
    throw new Error("Invalid X25519 private key length");
  }
  try {
    const probeShared = crypto.x25519SharedSecret(ephemeralPrivateKey, hexToBytes(params.clientHello.clientEphemeralPub));
    probeShared.fill(0);
  } catch (error) {
    ephemeralPrivateKey.fill(0);
    throw error;
  }
  let serverNonce: string;
  if (params.serverNonce !== undefined) {
    if (!HEX_32.test(params.serverNonce)) {
      ephemeralPrivateKey.fill(0);
      throw new Error("Invalid server nonce");
    }
    serverNonce = params.serverNonce;
  } else {
    serverNonce = bytesToHex(checkedRandomBytes(random, 32));
  }
  const serverEphemeralPub = bytesToHex(crypto.x25519PublicKey(ephemeralPrivateKey));
  const transcriptHash = v2TranscriptHash({
    machineId: params.machineId,
    deviceId: params.clientHello.deviceId,
    hostPublicKey: params.hostPublicKey,
    devicePublicKey: params.devicePublicKey,
    clientNonce: params.clientHello.clientNonce,
    serverNonce,
    clientEphemeralPub: params.clientHello.clientEphemeralPub,
    serverEphemeralPub,
  }, crypto);
  const transcriptHashHex = bytesToHex(transcriptHash);
  const seedBytes = hexToBytes(params.hostPrivateKeySeed);
  let serverSig: string;
  try {
    serverSig = bytesToHex(crypto.ed25519Sign(seedBytes, v2ServerSignInput(transcriptHashHex)));
  } finally {
    seedBytes.fill(0);
  }
  return {
    welcome: {
      type: "welcome",
      version: REMOTE_VERSION_V2,
      machineId: params.machineId,
      serverNonce,
      serverEphemeralPub,
      serverSig,
    },
    ephemeralPrivateKey,
    transcriptHash,
    transcriptHashHex,
  };
}

export function parseServerHelloV2(value: unknown): ServerHelloV2 {
  const frame = object(value);
  if (
    frame.type !== "welcome"
    || frame.version !== REMOTE_VERSION_V2
    || typeof frame.machineId !== "string"
    || !LOWER_UUID.test(frame.machineId)
    || typeof frame.serverNonce !== "string"
    || !HEX_32.test(frame.serverNonce)
    || typeof frame.serverEphemeralPub !== "string"
    || !HEX_32.test(frame.serverEphemeralPub)
    || frame.serverEphemeralPub === ZERO_HEX_32
    || typeof frame.serverSig !== "string"
    || !HEX_64.test(frame.serverSig)
    || Object.keys(frame).length !== 6
  ) {
    throw new Error("Invalid v2 remote handshake");
  }
  return frame as unknown as ServerHelloV2;
}

export function parseClientAuthV2(value: unknown): ClientAuthV2 {
  const frame = object(value);
  if (
    frame.type !== "auth"
    || frame.version !== REMOTE_VERSION_V2
    || typeof frame.clientSig !== "string"
    || !HEX_64.test(frame.clientSig)
    || Object.keys(frame).length !== 3
  ) {
    throw new Error("Invalid v2 remote authentication frame");
  }
  return frame as unknown as ClientAuthV2;
}

export function createCipherChannelV2FromKeys(
  clientWriteKey: Uint8Array,
  serverWriteKey: Uint8Array,
  transcriptHash: Uint8Array,
  side: "client" | "server",
  options?: CipherChannelOptions,
): CipherChannel {
  if (clientWriteKey.byteLength !== 32 || serverWriteKey.byteLength !== 32 || transcriptHash.byteLength !== 32) {
    throw new Error("Invalid v2 channel key material");
  }
  const clientKey = new Uint8Array(clientWriteKey);
  const serverKey = new Uint8Array(serverWriteKey);
  const context = new Uint8Array(transcriptHash);
  let sent = 0;
  let received = 0;
  let destroyed = false;
  const nonce = (seq: number) => {
    const bytes = new Uint8Array(12);
    const view = new DataView(bytes.buffer);
    view.setUint32(4, Math.floor(seq / 0x100000000));
    view.setUint32(8, seq >>> 0);
    return bytes;
  };
  const sendDirection = side === "client" ? "client" : "server";
  const receiveDirection = side === "client" ? "server" : "client";
  const sendKey = side === "client" ? clientKey : serverKey;
  const receiveKey = side === "client" ? serverKey : clientKey;
  const contextHex = bytesToHex(context);
  const sendAadPrefix = `["${PROTOCOL_V2_DOMAIN}","${contextHex}","${sendDirection}",`;
  const receiveAadPrefix = `["${PROTOCOL_V2_DOMAIN}","${contextHex}","${receiveDirection}",`;
  const aead = options?.aead;
  const toHex = aead?.toHex ?? bytesToHex;
  const fromHex = aead?.fromHex ?? hexToBytes;
  return {
    seal(value) {
      if (destroyed || !Number.isSafeInteger(sent) || sent < 0 || sent >= Number.MAX_SAFE_INTEGER) {
        throw new Error("Remote channel is closed");
      }
      const plaintext = encode(JSON.stringify(value));
      if (plaintext.length > MAX_RESPONSE_BYTES + 1024) throw new Error("Remote message is too large");
      const seq = sent++;
      const iv = nonce(seq);
      const aad = encode(`${sendAadPrefix}${seq}]`);
      const ciphertext = aead ? aead.encrypt(sendKey, iv, plaintext, aad) : gcm(sendKey, iv, aad).encrypt(plaintext);
      return { type: "ciphertext", seq, data: toHex(ciphertext) };
    },
    open(value) {
      if (destroyed) throw new Error("Remote channel is closed");
      const frame = object(value);
      if (
        frame.type !== "ciphertext"
        || frame.seq !== received
        || !Number.isSafeInteger(frame.seq)
        || frame.seq < 0
        || frame.seq > Number.MAX_SAFE_INTEGER
        || typeof frame.data !== "string"
        || frame.data.length > MAX_FRAME_BYTES
        || frame.data.length < 32
        || frame.data.length % 2 !== 0
        || !HEX_LOWER.test(frame.data)
        || Object.keys(frame).length !== 3
      ) {
        throw new Error("Invalid or replayed remote frame");
      }
      const iv = nonce(received);
      const aad = encode(`${receiveAadPrefix}${received}]`);
      const raw = fromHex(frame.data);
      let plaintext: Uint8Array;
      try {
        plaintext = aead ? aead.decrypt(receiveKey, iv, raw, aad) : gcm(receiveKey, iv, aad).decrypt(raw);
      } catch {
        throw new Error("Invalid or replayed remote frame");
      }
      const result: unknown = JSON.parse(utf8Decoder.decode(plaintext));
      received++;
      return result;
    },
    destroy() {
      destroyed = true;
      clientKey.fill(0);
      serverKey.fill(0);
      context.fill(0);
    },
  };
}

export function deriveCipherChannelV2(params: {
  side: "client" | "server";
  ownEphemeralPriv: Uint8Array;
  peerEphemeralPub: string;
  transcriptHash: Uint8Array;
  crypto?: RemoteCryptoProvider;
  aead?: CipherAead;
}): { channel: CipherChannel; clientWriteKeyHex: string; serverWriteKeyHex: string; x25519SharedHex: string } {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.peerEphemeralPub) || params.peerEphemeralPub === ZERO_HEX_32) {
    params.ownEphemeralPriv.fill(0);
    throw new Error("Invalid X25519 peer public key");
  }
  let shared: Uint8Array | undefined;
  let keyMaterial: Uint8Array | undefined;
  let clientWriteKey: Uint8Array | undefined;
  let serverWriteKey: Uint8Array | undefined;
  try {
    shared = crypto.x25519SharedSecret(params.ownEphemeralPriv, hexToBytes(params.peerEphemeralPub));
    if (isAllZeroBytes(shared)) throw new Error("Low-order X25519 public key rejected");
    keyMaterial = crypto.hkdfSha256(
      shared,
      params.transcriptHash,
      encode(`${PROTOCOL_V2_DOMAIN}:directional-keys`),
      64,
    );
    clientWriteKey = keyMaterial.slice(0, 32);
    serverWriteKey = keyMaterial.slice(32, 64);
    const channel = createCipherChannelV2FromKeys(
      clientWriteKey,
      serverWriteKey,
      params.transcriptHash,
      params.side,
      { aead: params.aead ?? crypto },
    );
    return {
      channel,
      clientWriteKeyHex: bytesToHex(clientWriteKey),
      serverWriteKeyHex: bytesToHex(serverWriteKey),
      x25519SharedHex: bytesToHex(shared),
    };
  } finally {
    params.ownEphemeralPriv.fill(0);
    shared?.fill(0);
    keyMaterial?.fill(0);
    clientWriteKey?.fill(0);
    serverWriteKey?.fill(0);
  }
}

export function acceptServerHelloV2(params: {
  clientHello: ClientHelloV2;
  clientEphemeralPriv: Uint8Array;
  serverHello: unknown;
  machineId: string;
  hostPublicKey: string;
  devicePrivateKeySeed: string;
  devicePublicKey: string;
  crypto?: RemoteCryptoProvider;
  aead?: CipherAead;
}): {
  auth: ClientAuthV2;
  channel: CipherChannel;
  transcriptHash: Uint8Array;
  transcriptHashHex: string;
  clientWriteKeyHex: string;
  serverWriteKeyHex: string;
  x25519SharedHex: string;
} {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  try {
    const welcome = parseServerHelloV2(params.serverHello);
    if (welcome.machineId !== params.machineId || params.clientHello.machineId !== params.machineId) {
      throw new Error("Remote authentication failed");
    }
    const hostPubBytes = assertValidEd25519PublicKey(params.hostPublicKey, crypto);
    assertValidEd25519PublicKey(params.devicePublicKey, crypto);
    if (!HEX_32.test(params.devicePrivateKeySeed)) throw new Error("Invalid device private key");
    const transcriptHash = v2TranscriptHash({
      machineId: params.machineId,
      deviceId: params.clientHello.deviceId,
      hostPublicKey: params.hostPublicKey,
      devicePublicKey: params.devicePublicKey,
      clientNonce: params.clientHello.clientNonce,
      serverNonce: welcome.serverNonce,
      clientEphemeralPub: params.clientHello.clientEphemeralPub,
      serverEphemeralPub: welcome.serverEphemeralPub,
    }, crypto);
    const transcriptHashHex = bytesToHex(transcriptHash);
    if (!crypto.ed25519Verify(hostPubBytes, v2ServerSignInput(transcriptHashHex), hexToBytes(welcome.serverSig))) {
      throw new Error("Remote authentication failed");
    }
    const derived = deriveCipherChannelV2({
      side: "client",
      ownEphemeralPriv: params.clientEphemeralPriv,
      peerEphemeralPub: welcome.serverEphemeralPub,
      transcriptHash,
      crypto,
      aead: params.aead,
    });
    const seedBytes = hexToBytes(params.devicePrivateKeySeed);
    let clientSig: string;
    try {
      clientSig = bytesToHex(crypto.ed25519Sign(seedBytes, v2ClientSignInput(transcriptHashHex)));
    } finally {
      seedBytes.fill(0);
    }
    return {
      auth: { type: "auth", version: REMOTE_VERSION_V2, clientSig },
      channel: derived.channel,
      transcriptHash,
      transcriptHashHex,
      clientWriteKeyHex: derived.clientWriteKeyHex,
      serverWriteKeyHex: derived.serverWriteKeyHex,
      x25519SharedHex: derived.x25519SharedHex,
    };
  } catch (error) {
    params.clientEphemeralPriv.fill(0);
    throw error;
  }
}

export function verifyClientAuthV2(params: {
  transcriptHashHex: string;
  clientAuth: unknown;
  devicePublicKey: string;
  crypto?: RemoteCryptoProvider;
}): ClientAuthV2 {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  const auth = parseClientAuthV2(params.clientAuth);
  if (!HEX_32.test(params.transcriptHashHex)) throw new Error("Invalid transcript hash");
  const devicePubBytes = assertValidEd25519PublicKey(params.devicePublicKey, crypto);
  if (!crypto.ed25519Verify(devicePubBytes, v2ClientSignInput(params.transcriptHashHex), hexToBytes(auth.clientSig))) {
    throw new Error("Remote authentication failed");
  }
  return auth;
}

export function acceptClientAuthV2(params: {
  clientHello: ClientHelloV2;
  serverEphemeralPriv: Uint8Array;
  transcriptHash: Uint8Array;
  clientAuth: unknown;
  devicePublicKey: string;
  crypto?: RemoteCryptoProvider;
  aead?: CipherAead;
  beforeOpen?: () => void;
}): {
  channel: CipherChannel;
  transcriptHash: Uint8Array;
  transcriptHashHex: string;
  clientWriteKeyHex: string;
  serverWriteKeyHex: string;
  x25519SharedHex: string;
} {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  try {
    const transcriptHashHex = bytesToHex(params.transcriptHash);
    verifyClientAuthV2({
      transcriptHashHex,
      clientAuth: params.clientAuth,
      devicePublicKey: params.devicePublicKey,
      crypto,
    });
    params.beforeOpen?.();
    const derived = deriveCipherChannelV2({
      side: "server",
      ownEphemeralPriv: params.serverEphemeralPriv,
      peerEphemeralPub: params.clientHello.clientEphemeralPub,
      transcriptHash: params.transcriptHash,
      crypto,
      aead: params.aead,
    });
    return {
      channel: derived.channel,
      transcriptHash: params.transcriptHash,
      transcriptHashHex,
      clientWriteKeyHex: derived.clientWriteKeyHex,
      serverWriteKeyHex: derived.serverWriteKeyHex,
      x25519SharedHex: derived.x25519SharedHex,
    };
  } catch (error) {
    params.serverEphemeralPriv.fill(0);
    throw error;
  }
}

export function upgradeV2SignInput(params: {
  machineId: string;
  deviceId: string;
  publicKey: string;
  requestId: string;
}): Uint8Array {
  return encode(JSON.stringify([
    "infinite-device-upgrade-v2",
    params.machineId,
    params.deviceId,
    params.publicKey,
    params.requestId,
  ]));
}

export function signUpgradeV2(params: {
  machineId: string;
  deviceId: string;
  publicKey: string;
  requestId: string;
  privateKeySeed: string;
  crypto?: RemoteCryptoProvider;
}): string {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.privateKeySeed)) throw new Error("Invalid device private key");
  assertValidEd25519PublicKey(params.publicKey, crypto);
  const seed = hexToBytes(params.privateKeySeed);
  try {
    return bytesToHex(crypto.ed25519Sign(seed, upgradeV2SignInput(params)));
  } finally {
    seed.fill(0);
  }
}

export function verifyUpgradeV2(params: {
  machineId: string;
  deviceId: string;
  publicKey: string;
  requestId: string;
  signature: string;
  crypto?: RemoteCryptoProvider;
}): boolean {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.publicKey) || !HEX_64.test(params.signature)) return false;
  const pub = hexToBytes(params.publicKey);
  if (!crypto.isValidEd25519PublicKey(pub)) return false;
  return crypto.ed25519Verify(pub, upgradeV2SignInput(params), hexToBytes(params.signature));
}
