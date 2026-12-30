import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  assertValidEd25519PublicKey,
  HEX_12,
  HEX_32,
  HEX_64,
  HEX_LOWER,
  isAllZeroBytes,
  LOWER_UUID,
  nobleRemoteCrypto,
  object,
  systemRandomBytes,
  ZERO_HEX_32,
  type RandomBytes,
  type RemoteCryptoProvider,
} from "./protocol.js";

export const ENROLL_PROTOCOL_VERSION = 1 as const;
export const ENROLL_SESSION_TIMEOUT_MS = 120_000;
export const ENROLL_STEP_TIMEOUT_MS = 30_000;
export const ENROLL_MAX_FRAME_BYTES = 16_384;
export const ENROLL_MAX_FRAMES_PER_CONN = 8;
export const ENROLL_DEDUP_TTL_MS = 300_000;
export const ENROLL_DEDUP_CAP = 1024;
export const ENROLL_QR_MAX_LENGTH = 2048;

export type EnrollmentRole = "owner" | "controller" | "viewer";
export type EnrollmentAbortReason = "sas_mismatch" | "user_denied" | "timeout" | "protocol_error" | "revoked";

export interface EnrollmentQrPayload {
  version: 1;
  authorizerEphemeralPub: string;
  sessionSecret: string;
  url: string;
  machineId: string;
  relayed: boolean;
}

export interface CreateEnrollmentTicketRequest {
  requestId: string;
  role: EnrollmentRole;
  label: string;
  sessionId: string;
  authorizerEphemeralPub: string;
}

export interface EnrollmentTicketResponse {
  ticketId: string;
  deviceId: string;
  machineId: string;
  machineLabel: string;
  hostPublicKey: string;
  checkpointPublicKey?: string;
  role: EnrollmentRole;
  label: string;
  connectOrigin: string;
  relayed: boolean;
  expiresAt: string;
  hostGrantSig: string;
}

export interface EnrollmentGrant {
  ticketId: string;
  deviceId: string;
  machineId: string;
  machineLabel: string;
  hostPublicKey: string;
  checkpointPublicKey?: string;
  role: EnrollmentRole;
  label: string;
  expiresAt: string;
  hostGrantSig: string;
}

export interface CommitEnrollmentRequest {
  requestId: string;
  sessionId: string;
  deviceId: string;
  devicePublicKey: string;
  transcriptHash: string;
  targetCommitSig: string;
}

export interface CommitEnrollmentResponse {
  committed: true;
  deviceId: string;
}

export interface EnrollmentSubscribeFrame {
  type: "enroll-subscribe";
  version: 1;
  sessionId: string;
  subscriberPub: string;
}

export interface EnrollmentSendFrame {
  type: "enroll-send";
  version: 1;
  sessionId: string;
  msgId: string;
  senderPub: string;
  recipientPub: string;
  nonce: string;
  ciphertext: string;
}

export type EnrollmentWireFrame = EnrollmentSubscribeFrame | EnrollmentSendFrame;

export type EnrollmentInnerMessage =
  | {
      type: "offer";
      version: 1;
      sessionId: string;
      devicePublicKey: string;
      deviceProofSig: string;
    }
  | {
      type: "sas-confirm";
      transcriptHash: string;
      grant: EnrollmentGrant;
    }
  | {
      type: "target-confirm";
      transcriptHash: string;
      targetCommitSig: string;
    }
  | {
      type: "complete";
      success: boolean;
      deviceId?: string;
    }
  | {
      type: "abort";
      reason: EnrollmentAbortReason;
    };

const encode = utf8ToBytes;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const EMPTY_SALT = new Uint8Array(0);
const ENROLL_ROLES = new Set<string>(["owner", "controller", "viewer"]);
const ABORT_REASONS = new Set<string>(["sas_mismatch", "user_denied", "timeout", "protocol_error", "revoked"]);

export function deriveEnrollmentSessionId(
  sessionSecretHex: string,
  crypto: RemoteCryptoProvider = nobleRemoteCrypto,
): string {
  if (!HEX_32.test(sessionSecretHex) || sessionSecretHex === ZERO_HEX_32) {
    throw new Error("Invalid enrollment session secret");
  }
  const secret = hexToBytes(sessionSecretHex);
  try {
    return bytesToHex(crypto.hkdfSha256(secret, EMPTY_SALT, encode("infinite-enroll-session-id-v1"), 32));
  } finally {
    secret.fill(0);
  }
}

export function deriveEnrollmentKeys(params: {
  sessionSecret: string;
  ownEphemeralPriv: Uint8Array;
  peerEphemeralPub: string;
  crypto?: RemoteCryptoProvider;
}): { enrollShared: Uint8Array; sasInput: Uint8Array; sasCode: string; enrollPairKey: Uint8Array } {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.sessionSecret) || params.sessionSecret === ZERO_HEX_32) {
    throw new Error("Invalid enrollment session secret");
  }
  if (!HEX_32.test(params.peerEphemeralPub) || params.peerEphemeralPub === ZERO_HEX_32) {
    throw new Error("Invalid enrollment peer public key");
  }
  const secret = hexToBytes(params.sessionSecret);
  try {
    const enrollShared = crypto.x25519SharedSecret(params.ownEphemeralPriv, hexToBytes(params.peerEphemeralPub));
    if (isAllZeroBytes(enrollShared)) {
      enrollShared.fill(0);
      throw new Error("Low-order X25519 public key rejected");
    }
    const sasInput = crypto.hkdfSha256(enrollShared, secret, encode("infinite-enroll-sas-v1"), 32);
    const sasNum = (((sasInput[0] << 24) | (sasInput[1] << 16) | (sasInput[2] << 8) | sasInput[3]) >>> 0) % 1_000_000;
    const sasCode = String(sasNum).padStart(6, "0");
    const enrollPairKey = crypto.hkdfSha256(enrollShared, secret, encode("infinite-enroll-aead-v1"), 32);
    return { enrollShared, sasInput, sasCode, enrollPairKey };
  } finally {
    secret.fill(0);
  }
}

export function computeEnrollmentTranscriptHash(params: {
  sessionId: string;
  authorizerEphemeralPub: string;
  targetEphemeralPub: string;
  devicePublicKey: string;
  sasInput: Uint8Array;
  sessionSecret: string;
  crypto?: RemoteCryptoProvider;
}): string {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (
    !HEX_32.test(params.sessionId)
    || !HEX_32.test(params.authorizerEphemeralPub)
    || !HEX_32.test(params.targetEphemeralPub)
    || !HEX_32.test(params.devicePublicKey)
    || !HEX_32.test(params.sessionSecret)
    || params.sessionSecret === ZERO_HEX_32
    || params.sasInput.byteLength !== 32
  ) {
    throw new Error("Invalid enrollment transcript inputs");
  }
  const transcript = new Uint8Array(160);
  const secret = hexToBytes(params.sessionSecret);
  try {
    transcript.set(hexToBytes(params.sessionId), 0);
    transcript.set(hexToBytes(params.authorizerEphemeralPub), 32);
    transcript.set(hexToBytes(params.targetEphemeralPub), 64);
    transcript.set(hexToBytes(params.devicePublicKey), 96);
    transcript.set(params.sasInput, 128);
    return bytesToHex(crypto.hkdfSha256(transcript, secret, encode("infinite-enroll-transcript-v1"), 32));
  } finally {
    transcript.fill(0);
    secret.fill(0);
  }
}

export function enrollmentDeviceProofInput(params: {
  sessionId: string;
  authorizerEphemeralPub: string;
  targetEphemeralPub: string;
  devicePublicKey: string;
}): Uint8Array {
  return encode(JSON.stringify([
    "infinite-enroll-proof-v1",
    params.sessionId,
    params.authorizerEphemeralPub,
    params.targetEphemeralPub,
    params.devicePublicKey,
  ]));
}

export function signEnrollmentDeviceProof(params: {
  devicePrivateKeySeed: string;
  sessionId: string;
  authorizerEphemeralPub: string;
  targetEphemeralPub: string;
  devicePublicKey: string;
  crypto?: RemoteCryptoProvider;
}): string {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.devicePrivateKeySeed)) throw new Error("Invalid device private key");
  assertValidEd25519PublicKey(params.devicePublicKey, crypto);
  const seed = hexToBytes(params.devicePrivateKeySeed);
  try {
    return bytesToHex(crypto.ed25519Sign(seed, enrollmentDeviceProofInput(params)));
  } finally {
    seed.fill(0);
  }
}

export function verifyEnrollmentDeviceProof(params: {
  devicePublicKey: string;
  sessionId: string;
  authorizerEphemeralPub: string;
  targetEphemeralPub: string;
  deviceProofSig: string;
  crypto?: RemoteCryptoProvider;
}): boolean {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.devicePublicKey) || !HEX_64.test(params.deviceProofSig)) return false;
  const pub = hexToBytes(params.devicePublicKey);
  if (!crypto.isValidEd25519PublicKey(pub)) return false;
  return crypto.ed25519Verify(pub, enrollmentDeviceProofInput(params), hexToBytes(params.deviceProofSig));
}

export function enrollmentHostGrantInput(params: {
  ticketId: string;
  deviceId: string;
  machineId: string;
  hostPublicKey: string;
  checkpointPublicKey?: string;
  role: EnrollmentRole;
  label: string;
  sessionId: string;
  authorizerEphemeralPub: string;
  expiresAt: string;
}): Uint8Array {
  return encode(JSON.stringify([
    "infinite-enroll-grant-v1",
    params.ticketId,
    params.deviceId,
    params.machineId,
    params.hostPublicKey,
    params.checkpointPublicKey ?? null,
    params.role,
    params.label,
    params.sessionId,
    params.authorizerEphemeralPub,
    params.expiresAt,
  ]));
}

export function signEnrollmentHostGrant(params: {
  hostPrivateKeySeed: string;
  ticketId: string;
  deviceId: string;
  machineId: string;
  hostPublicKey: string;
  checkpointPublicKey?: string;
  role: EnrollmentRole;
  label: string;
  sessionId: string;
  authorizerEphemeralPub: string;
  expiresAt: string;
  crypto?: RemoteCryptoProvider;
}): string {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.hostPrivateKeySeed)) throw new Error("Invalid host private key");
  assertValidEd25519PublicKey(params.hostPublicKey, crypto);
  if (params.checkpointPublicKey !== undefined) assertValidEd25519PublicKey(params.checkpointPublicKey, crypto);
  const seed = hexToBytes(params.hostPrivateKeySeed);
  try {
    return bytesToHex(crypto.ed25519Sign(seed, enrollmentHostGrantInput(params)));
  } finally {
    seed.fill(0);
  }
}

export function verifyEnrollmentHostGrant(params: {
  hostPublicKey: string;
  ticketId: string;
  deviceId: string;
  machineId: string;
  checkpointPublicKey?: string;
  role: EnrollmentRole;
  label: string;
  sessionId: string;
  authorizerEphemeralPub: string;
  expiresAt: string;
  hostGrantSig: string;
  crypto?: RemoteCryptoProvider;
}): boolean {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.hostPublicKey) || !HEX_64.test(params.hostGrantSig)) return false;
  if (params.checkpointPublicKey !== undefined && !HEX_32.test(params.checkpointPublicKey)) return false;
  const pub = hexToBytes(params.hostPublicKey);
  if (!crypto.isValidEd25519PublicKey(pub)) return false;
  if (params.checkpointPublicKey !== undefined && !crypto.isValidEd25519PublicKey(hexToBytes(params.checkpointPublicKey))) {
    return false;
  }
  return crypto.ed25519Verify(pub, enrollmentHostGrantInput(params), hexToBytes(params.hostGrantSig));
}

export function enrollmentTargetCommitInput(params: {
  ticketId: string;
  machineId: string;
  hostPublicKey: string;
  deviceId: string;
  role: EnrollmentRole;
  transcriptHash: string;
}): Uint8Array {
  return encode(JSON.stringify([
    "infinite-enroll-commit-v1",
    params.ticketId,
    params.machineId,
    params.hostPublicKey,
    params.deviceId,
    params.role,
    params.transcriptHash,
  ]));
}

export function signEnrollmentTargetCommit(params: {
  devicePrivateKeySeed: string;
  ticketId: string;
  machineId: string;
  hostPublicKey: string;
  deviceId: string;
  role: EnrollmentRole;
  transcriptHash: string;
  crypto?: RemoteCryptoProvider;
}): string {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (!HEX_32.test(params.devicePrivateKeySeed)) throw new Error("Invalid device private key");
  const seed = hexToBytes(params.devicePrivateKeySeed);
  try {
    return bytesToHex(crypto.ed25519Sign(seed, enrollmentTargetCommitInput(params)));
  } finally {
    seed.fill(0);
  }
}

export function verifyEnrollmentTargetCommit(params: {
  devicePublicKey: string;
  ticketId: string;
  machineId: string;
  hostPublicKey: string;
  deviceId: string;
  role: EnrollmentRole;
  transcriptHash: string;
  targetCommitSig: string;
  crypto?: RemoteCryptoProvider;
}): boolean {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (
    !HEX_32.test(params.devicePublicKey)
    || !HEX_32.test(params.hostPublicKey)
    || !HEX_32.test(params.transcriptHash)
    || !HEX_64.test(params.targetCommitSig)
    || !LOWER_UUID.test(params.ticketId)
    || !LOWER_UUID.test(params.machineId)
    || !LOWER_UUID.test(params.deviceId)
  ) {
    return false;
  }
  const pub = hexToBytes(params.devicePublicKey);
  if (!crypto.isValidEd25519PublicKey(pub)) return false;
  return crypto.ed25519Verify(pub, enrollmentTargetCommitInput(params), hexToBytes(params.targetCommitSig));
}

export function enrollAadBytes(
  frame: Pick<EnrollmentSendFrame, "sessionId" | "msgId" | "senderPub" | "recipientPub">,
): Uint8Array {
  return encode(JSON.stringify([
    "infinite-enroll-aead-v1",
    frame.sessionId,
    frame.msgId,
    frame.senderPub,
    frame.recipientPub,
  ]));
}

export function sealEnrollmentFrame(params: {
  enrollPairKey: Uint8Array;
  sessionId: string;
  senderPub: string;
  recipientPub: string;
  payload: EnrollmentInnerMessage;
  msgId?: string;
  nonce?: string;
  random?: RandomBytes;
  crypto?: RemoteCryptoProvider;
}): EnrollmentSendFrame {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  const random = params.random ?? systemRandomBytes;
  if (params.enrollPairKey.byteLength !== 32) throw new Error("Invalid enrollment AEAD key");
  if (!HEX_32.test(params.sessionId) || !HEX_32.test(params.senderPub) || !HEX_32.test(params.recipientPub)) {
    throw new Error("Invalid enrollment frame header");
  }
  const msgId = params.msgId ?? bytesToHex(random(32));
  const nonce = params.nonce ?? bytesToHex(random(12));
  if (!HEX_32.test(msgId) || !HEX_12.test(nonce)) throw new Error("Invalid enrollment frame randomness");
  const plaintext = encode(JSON.stringify(params.payload));
  const aad = enrollAadBytes({ sessionId: params.sessionId, msgId, senderPub: params.senderPub, recipientPub: params.recipientPub });
  const ciphertext = bytesToHex(crypto.encrypt(params.enrollPairKey, hexToBytes(nonce), plaintext, aad));
  const frame: EnrollmentSendFrame = {
    type: "enroll-send",
    version: ENROLL_PROTOCOL_VERSION,
    sessionId: params.sessionId,
    msgId,
    senderPub: params.senderPub,
    recipientPub: params.recipientPub,
    nonce,
    ciphertext,
  };
  if (encode(JSON.stringify(frame)).byteLength > ENROLL_MAX_FRAME_BYTES) {
    throw new Error("Enrollment frame exceeds size limit");
  }
  return frame;
}

export function openEnrollmentFrame(params: {
  enrollPairKey: Uint8Array;
  frame: unknown;
  crypto?: RemoteCryptoProvider;
}): { frame: EnrollmentSendFrame; message: EnrollmentInnerMessage } {
  const crypto = params.crypto ?? nobleRemoteCrypto;
  if (params.enrollPairKey.byteLength !== 32) throw new Error("Invalid enrollment AEAD key");
  const parsed = parseEnrollmentWireFrame(params.frame);
  if (parsed.type !== "enroll-send") throw new Error("Expected enroll-send frame");
  const aad = enrollAadBytes(parsed);
  const plaintext = crypto.decrypt(params.enrollPairKey, hexToBytes(parsed.nonce), hexToBytes(parsed.ciphertext), aad);
  const message = parseEnrollmentInnerMessage(JSON.parse(utf8Decoder.decode(plaintext)));
  return { frame: parsed, message };
}

export function parseEnrollmentWireFrame(value: unknown): EnrollmentWireFrame {
  const frame = object(value);
  if (frame.type === "enroll-subscribe") {
    if (
      frame.version !== ENROLL_PROTOCOL_VERSION
      || typeof frame.sessionId !== "string"
      || !HEX_32.test(frame.sessionId)
      || typeof frame.subscriberPub !== "string"
      || !HEX_32.test(frame.subscriberPub)
      || frame.subscriberPub === ZERO_HEX_32
      || Object.keys(frame).length !== 4
    ) {
      throw new Error("Invalid enroll-subscribe frame");
    }
    return frame as unknown as EnrollmentSubscribeFrame;
  }
  if (frame.type === "enroll-send") {
    if (
      frame.version !== ENROLL_PROTOCOL_VERSION
      || typeof frame.sessionId !== "string"
      || !HEX_32.test(frame.sessionId)
      || typeof frame.msgId !== "string"
      || !HEX_32.test(frame.msgId)
      || typeof frame.senderPub !== "string"
      || !HEX_32.test(frame.senderPub)
      || frame.senderPub === ZERO_HEX_32
      || typeof frame.recipientPub !== "string"
      || !HEX_32.test(frame.recipientPub)
      || frame.recipientPub === ZERO_HEX_32
      || typeof frame.nonce !== "string"
      || !HEX_12.test(frame.nonce)
      || typeof frame.ciphertext !== "string"
      || frame.ciphertext.length < 32
      || frame.ciphertext.length > ENROLL_MAX_FRAME_BYTES * 2
      || frame.ciphertext.length % 2 !== 0
      || !HEX_LOWER.test(frame.ciphertext)
      || Object.keys(frame).length !== 8
    ) {
      throw new Error("Invalid enroll-send frame");
    }
    return frame as unknown as EnrollmentSendFrame;
  }
  throw new Error("Invalid enrollment wire frame");
}

function parseEnrollmentGrant(value: unknown): EnrollmentGrant {
  const grant = object(value);
  const hasCheckpoint = Object.hasOwn(grant, "checkpointPublicKey");
  const expectedKeys = hasCheckpoint ? 10 : 9;
  if (
    Object.keys(grant).length !== expectedKeys
    || typeof grant.ticketId !== "string" || !LOWER_UUID.test(grant.ticketId)
    || typeof grant.deviceId !== "string" || !LOWER_UUID.test(grant.deviceId)
    || typeof grant.machineId !== "string" || !LOWER_UUID.test(grant.machineId)
    || typeof grant.machineLabel !== "string" || grant.machineLabel.trim().length < 1 || grant.machineLabel.length > 80
    || typeof grant.hostPublicKey !== "string" || !HEX_32.test(grant.hostPublicKey)
    || (hasCheckpoint && (typeof grant.checkpointPublicKey !== "string" || !HEX_32.test(grant.checkpointPublicKey)))
    || typeof grant.role !== "string" || !ENROLL_ROLES.has(grant.role)
    || typeof grant.label !== "string" || grant.label.trim().length < 1 || grant.label.length > 80
    || typeof grant.expiresAt !== "string" || !Number.isFinite(Date.parse(grant.expiresAt))
    || typeof grant.hostGrantSig !== "string" || !HEX_64.test(grant.hostGrantSig)
  ) {
    throw new Error("Invalid enrollment grant");
  }
  return grant as unknown as EnrollmentGrant;
}

export function parseEnrollmentInnerMessage(value: unknown): EnrollmentInnerMessage {
  const msg = object(value);
  if (msg.type === "offer") {
    if (
      msg.version !== ENROLL_PROTOCOL_VERSION
      || typeof msg.sessionId !== "string" || !HEX_32.test(msg.sessionId)
      || typeof msg.devicePublicKey !== "string" || !HEX_32.test(msg.devicePublicKey)
      || typeof msg.deviceProofSig !== "string" || !HEX_64.test(msg.deviceProofSig)
      || Object.keys(msg).length !== 5
    ) {
      throw new Error("Invalid enrollment offer");
    }
    return msg as unknown as EnrollmentInnerMessage;
  }
  if (msg.type === "sas-confirm") {
    if (
      typeof msg.transcriptHash !== "string" || !HEX_32.test(msg.transcriptHash)
      || Object.keys(msg).length !== 3
    ) {
      throw new Error("Invalid enrollment sas-confirm");
    }
    return { type: "sas-confirm", transcriptHash: msg.transcriptHash, grant: parseEnrollmentGrant(msg.grant) };
  }
  if (msg.type === "target-confirm") {
    if (
      typeof msg.transcriptHash !== "string" || !HEX_32.test(msg.transcriptHash)
      || typeof msg.targetCommitSig !== "string" || !HEX_64.test(msg.targetCommitSig)
      || Object.keys(msg).length !== 3
    ) {
      throw new Error("Invalid enrollment target-confirm");
    }
    return msg as unknown as EnrollmentInnerMessage;
  }
  if (msg.type === "complete") {
    const hasDeviceId = Object.hasOwn(msg, "deviceId");
    if (
      typeof msg.success !== "boolean"
      || Object.keys(msg).length !== (hasDeviceId ? 3 : 2)
      || (hasDeviceId && (typeof msg.deviceId !== "string" || !LOWER_UUID.test(msg.deviceId)))
    ) {
      throw new Error("Invalid enrollment complete message");
    }
    return msg as unknown as EnrollmentInnerMessage;
  }
  if (msg.type === "abort") {
    if (typeof msg.reason !== "string" || !ABORT_REASONS.has(msg.reason) || Object.keys(msg).length !== 2) {
      throw new Error("Invalid enrollment abort message");
    }
    return msg as unknown as EnrollmentInnerMessage;
  }
  throw new Error("Unknown enrollment message");
}

function validateBareOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    throw new Error("Invalid enrollment URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error("Enrollment URL must be a bare origin");
  }
  const localLoopback = parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !localLoopback) {
    throw new Error("Enrollment URL requires HTTPS");
  }
  return parsed.origin;
}

export function formatEnrollmentQrUri(payload: Omit<EnrollmentQrPayload, "version">): string {
  if (!HEX_32.test(payload.authorizerEphemeralPub) || payload.authorizerEphemeralPub === ZERO_HEX_32) {
    throw new Error("Invalid authorizer ephemeral public key");
  }
  if (!HEX_32.test(payload.sessionSecret) || payload.sessionSecret === ZERO_HEX_32) {
    throw new Error("Invalid session secret");
  }
  if (!LOWER_UUID.test(payload.machineId)) throw new Error("Invalid machine identifier");
  const origin = validateBareOrigin(payload.url);
  const parts = [
    `secret=${payload.sessionSecret}`,
    `url=${encodeURIComponent(origin)}`,
    `machine=${payload.machineId}`,
    ...(payload.relayed ? ["relayed=1"] : []),
    `v=${ENROLL_PROTOCOL_VERSION}`,
  ];
  const uri = `infinitepair://${payload.authorizerEphemeralPub}?${parts.join("&")}`;
  if (uri.length > ENROLL_QR_MAX_LENGTH) throw new Error("Enrollment URI exceeds length limit");
  return uri;
}

export function parseEnrollmentQrUri(uri: string): EnrollmentQrPayload {
  if (uri.length > ENROLL_QR_MAX_LENGTH || /[^\x20-\x7e]/.test(uri)) {
    throw new Error("Invalid pairing QR code");
  }
  if (!uri.startsWith("infinitepair://") || uri.includes("#")) {
    throw new Error("Invalid pairing QR code scheme");
  }
  const rest = uri.slice("infinitepair://".length);
  const queryIndex = rest.indexOf("?");
  if (queryIndex < 0) throw new Error("Pairing QR code is missing parameters");
  const authorizerEphemeralPub = rest.slice(0, queryIndex);
  if (!HEX_32.test(authorizerEphemeralPub) || authorizerEphemeralPub === ZERO_HEX_32) {
    throw new Error("Invalid pairing QR code public key");
  }
  const query = rest.slice(queryIndex + 1);
  if (!query.length) throw new Error("Pairing QR code is missing parameters");
  const seen = new Map<string, string>();
  const singleKeys = new Set(["secret", "url", "machine", "v", "relayed"]);
  for (const part of query.split("&")) {
    if (!part) throw new Error("Invalid pairing QR query parameter");
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error("Invalid pairing QR query parameter");
    const key = part.slice(0, eq);
    const rawValue = part.slice(eq + 1);
    if (singleKeys.has(key)) {
      if (seen.has(key)) throw new Error(`Duplicate pairing QR parameter: ${key}`);
      seen.set(key, rawValue);
    }
  }
  const versionRaw = seen.get("v");
  if (versionRaw === undefined) throw new Error("Pairing QR code is missing version");
  if (versionRaw !== "1") {
    throw new Error("This pairing QR code requires a newer version of Infinite.");
  }
  const sessionSecret = seen.get("secret");
  if (!sessionSecret || !HEX_32.test(sessionSecret) || sessionSecret === ZERO_HEX_32) {
    throw new Error("Invalid pairing QR secret");
  }
  const rawUrl = seen.get("url");
  if (!rawUrl) throw new Error("Pairing QR code is missing url");
  let decodedUrl: string;
  try {
    decodedUrl = decodeURIComponent(rawUrl);
  } catch {
    throw new Error("Invalid pairing QR url encoding");
  }
  const url = validateBareOrigin(decodedUrl);
  const machineId = seen.get("machine");
  if (!machineId || !LOWER_UUID.test(machineId)) {
    throw new Error("Invalid pairing QR machine identifier");
  }
  const relayedRaw = seen.get("relayed");
  if (relayedRaw !== undefined && relayedRaw !== "0" && relayedRaw !== "1") {
    throw new Error("Invalid pairing QR relayed flag");
  }
  return {
    version: ENROLL_PROTOCOL_VERSION,
    authorizerEphemeralPub,
    sessionSecret,
    url,
    machineId,
    relayed: relayedRaw === "1",
  };
}
