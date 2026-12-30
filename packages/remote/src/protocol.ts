import { gcm } from "@noble/ciphers/aes.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const REMOTE_VERSION = 1;
export const MAX_REQUEST_BYTES = 96 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = MAX_RESPONSE_BYTES * 2 + 4096;
export const MAX_PENDING_REQUESTS = 8;
export const MAX_TERMINAL_STREAMS = 4;
export const MAX_TERMINAL_BUFFERED_BYTES = 256 * 1024;
export const MAX_EVENTS_STREAMS = 4;
export const MAX_EVENTS_BUFFERED_BYTES = 256 * 1024;
export const MAX_EVENTS_EVENT_BYTES = 128 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 10000;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RandomBytes = (length: number) => Uint8Array;
export type RemoteMethod = "GET" | "POST" | "PUT" | "DELETE";
export interface ClientHello { type: "hello"; version: 1; machineId: string; nonce: string; proof: string }
export interface ServerHello { type: "welcome"; version: 1; machineId: string; nonce: string; proof: string }
export interface Refusal { type: "refused"; version: 1 }
export interface CipherFrame { type: "ciphertext"; seq: number; data: string }
export interface RemoteRequest {
  type: "request"; id: string; token: string; method: RemoteMethod; path: string;
  headers?: Record<string, string>; body?: unknown;
}
export interface RemoteResponse { type: "response"; id: string; status: number; body: unknown }
export type TerminalInput =
  | { op: "raw"; requestId: string; text: string; leaseId?: string }
  | { op: "input"; requestId: string; text: string; submit: false; leaseId?: string }
  | { op: "resize"; cols: number; rows: number; leaseId?: string }
  | { op: "control"; requestId: string; action: "claim"; leaseId?: string; takeover?: boolean }
  | { op: "control"; requestId: string; action: "renew" | "release"; leaseId?: string; takeover?: false };
export type RemoteTerminalCommand =
  | { type: "terminal-open"; id: string; token: string; sessionId: string; clientId: string; after: number; snapshot: boolean }
  | { type: "terminal-send"; id: string; token: string; streamId: string; message: TerminalInput }
  | { type: "terminal-close"; id: string; token: string; streamId: string };
export type RemoteTerminalEvent =
  | { type: "terminal-event"; streamId: string; message: Record<string, unknown> }
  | { type: "terminal-closed"; streamId: string; code: number };
export type LiveTopicV1 = "sessions" | "teams" | `session/${string}`;
export type LiveTopicV2 =
  | LiveTopicV1
  | "goals"
  | "missions"
  | `mission/${string}/progress`
  | `blackboard/${string}`;
export type LiveTopicCursor = number | string;
export type LiveCursorMap = Readonly<Record<string, LiveTopicCursor>>;
export type LiveResyncReason =
  | "initial"
  | "lagged"
  | "payload-too-large"
  | "policy-changed"
  | "visibility-changed"
  | "retention-gap"
  | "host-restarted"
  | "entity-deleted"
  | "invalid-cursor";
export interface MeCapabilitiesV2 {
  readonly liveEvents?: 2;
  readonly operationCorrelation?: 1;
}
export type RemoteEventsOpenV1 = {
  type: "events-open";
  id: string;
  token: string;
  topics: LiveTopicV1[];
  after: number;
};
export type RemoteEventsOpenV2 = {
  type: "events-open";
  id: string;
  token: string;
  version: 2;
  topics: LiveTopicV2[];
  cursors?: LiveCursorMap;
};
export type RemoteEventsCommand =
  | RemoteEventsOpenV1
  | RemoteEventsOpenV2
  | { type: "events-close"; id: string; token: string; streamId: string };
export type RemoteEventsEvent =
  | { type: "events-event"; streamId: string; topic: string; data: unknown; cursor?: LiveTopicCursor }
  | { type: "events-resync"; streamId: string; topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }
  | { type: "events-heartbeat"; streamId: string }
  | { type: "events-closed"; streamId: string; code: number; reason?: string };
export interface CipherAead {
  encrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  decrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Uint8Array;
  toHex?(bytes: Uint8Array): string;
  fromHex?(hex: string): Uint8Array;
}
export interface CipherChannelOptions { aead?: CipherAead }
export interface CipherChannel { seal(value: unknown): CipherFrame; open(frame: unknown): unknown; destroy(): void }
export type RelayEnvelope = { type: "open"; id: string } | { type: "close"; id: string } | { type: "data"; id: string; data: string };

const encode = utf8ToBytes;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const domain = "infinite-remote-v1";
const tokenPattern = /^[\x21-\x7e]{32,200}$/;
const noncePattern = /^[a-f0-9]{64}$/;
const cursorTokenPattern = /^[A-Za-z0-9._:-]{1,256}$/;
const sessionListCursorPattern = /^[A-Za-z0-9_-]{1,128}$/;
const liveResyncReasonSet: ReadonlySet<string> = new Set<LiveResyncReason>([
  "initial",
  "lagged",
  "payload-too-large",
  "policy-changed",
  "visibility-changed",
  "retention-gap",
  "host-restarted",
  "entity-deleted",
  "invalid-cursor",
]);

export function isLiveResyncReason(value: unknown): value is LiveResyncReason {
  return typeof value === "string" && liveResyncReasonSet.has(value);
}

export function isLiveTopicV1(value: string): value is LiveTopicV1 {
  if (value === "sessions" || value === "teams") return true;
  return value.startsWith("session/") && UUID.test(value.slice("session/".length));
}

export function isLiveTopicV2(value: string): value is LiveTopicV2 {
  if (isLiveTopicV1(value) || value === "goals" || value === "missions") return true;
  if (value.startsWith("blackboard/")) return UUID.test(value.slice("blackboard/".length));
  if (value.startsWith("mission/") && value.endsWith("/progress")) {
    const id = value.slice("mission/".length, -"/progress".length);
    return UUID.test(id);
  }
  return false;
}

export function canonicalLiveTopic<T extends LiveTopicV2>(topic: T): T {
  return topic.toLowerCase() as T;
}

export function parseLiveTopicV1(value: string): LiveTopicV1 {
  if (typeof value !== "string" || !isLiveTopicV1(value)) throw new Error("Invalid live topic");
  return canonicalLiveTopic(value);
}

export function parseLiveTopicV2(value: string): LiveTopicV2 {
  if (typeof value !== "string" || !isLiveTopicV2(value)) throw new Error("Invalid live topic");
  return canonicalLiveTopic(value);
}

export function isValidLiveCursor(topic: LiveTopicV2, cursor: unknown): cursor is LiveTopicCursor {
  if (topic.startsWith("session/")) {
    return typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0;
  }
  if (topic.startsWith("mission/")) {
    return typeof cursor === "string" && cursorTokenPattern.test(cursor);
  }
  if (topic.startsWith("blackboard/")) {
    return (typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor >= 0)
      || (typeof cursor === "string" && cursorTokenPattern.test(cursor));
  }
  if (topic === "sessions") {
    return typeof cursor === "string" && sessionListCursorPattern.test(cursor);
  }
  return false;
}

export function systemRandomBytes(length: number): Uint8Array {
  if (!globalThis.crypto?.getRandomValues) throw new Error("Secure random bytes are unavailable on this device");
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid remote message");
  return value as Record<string, unknown>;
}

export function tokenKey(token: string): Uint8Array {
  if (!tokenPattern.test(token)) throw new Error("Use a high-entropy paired device key");
  return sha256(encode(token));
}

export function keyFromHash(hash: string): Uint8Array {
  if (!noncePattern.test(hash)) throw new Error("Invalid paired device key hash");
  return hexToBytes(hash);
}

export function equalBytes(first: Uint8Array, second: Uint8Array): boolean {
  if (first.length !== second.length) return false;
  let difference = 0;
  for (let i = 0; i < first.length; i++) difference |= first[i] ^ second[i];
  return difference === 0;
}

function randomNonce(random: RandomBytes): string {
  const bytes = random(32);
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error("Invalid random byte source");
  return bytesToHex(bytes);
}

function clientProof(key: Uint8Array, hello: Pick<ClientHello, "machineId" | "nonce">): string {
  return bytesToHex(hmac(sha256, key, encode(JSON.stringify([domain, "client", hello.machineId, hello.nonce]))));
}

export function createClientHello(key: Uint8Array, machineId: string, random: RandomBytes = systemRandomBytes): ClientHello {
  if (machineId !== "" && !UUID.test(machineId)) throw new Error("Invalid machine identifier");
  const hello = { type: "hello" as const, version: REMOTE_VERSION as 1, machineId, nonce: randomNonce(random) };
  return { ...hello, proof: clientProof(key, hello) };
}

export function parseClientHello(value: unknown): ClientHello {
  const frame = object(value);
  if (frame.type !== "hello" || frame.version !== REMOTE_VERSION || typeof frame.machineId !== "string" ||
      (frame.machineId !== "" && !UUID.test(frame.machineId)) || typeof frame.nonce !== "string" || !noncePattern.test(frame.nonce) ||
      typeof frame.proof !== "string" || !noncePattern.test(frame.proof) || Object.keys(frame).length !== 5) throw new Error("Invalid remote handshake");
  return frame as unknown as ClientHello;
}

export function matchesClientHello(key: Uint8Array, hello: ClientHello): boolean {
  return equalBytes(hexToBytes(clientProof(key, hello)), hexToBytes(hello.proof));
}

function transcript(client: ClientHello, server: Pick<ServerHello, "machineId" | "nonce">): Uint8Array {
  return encode(JSON.stringify([domain, client.machineId, server.machineId, client.nonce, server.nonce, client.proof]));
}

export function createRefusal(): Refusal {
  return { type: "refused", version: REMOTE_VERSION };
}

export function isRefusal(value: unknown): value is Refusal {
  const frame = object(value);
  return frame.type === "refused" && frame.version === REMOTE_VERSION && Object.keys(frame).length === 2;
}

export function createServerHello(key: Uint8Array, client: ClientHello, machineId: string, random: RandomBytes = systemRandomBytes): ServerHello {
  if (!UUID.test(machineId) || (client.machineId !== "" && client.machineId !== machineId) || !matchesClientHello(key, client)) throw new Error("Remote authentication failed");
  const hello = { type: "welcome" as const, version: REMOTE_VERSION as 1, machineId, nonce: randomNonce(random) };
  return { ...hello, proof: bytesToHex(hmac(sha256, key, encode(JSON.stringify([domain, "server", bytesToHex(transcript(client, hello))])))) };
}

export function acceptServerHello(key: Uint8Array, client: ClientHello, value: unknown): ServerHello {
  const frame = object(value);
  if (frame.type !== "welcome" || frame.version !== REMOTE_VERSION || typeof frame.machineId !== "string" || !UUID.test(frame.machineId) ||
      (client.machineId !== "" && client.machineId !== frame.machineId) || typeof frame.nonce !== "string" || !noncePattern.test(frame.nonce) ||
      typeof frame.proof !== "string" || !noncePattern.test(frame.proof) || Object.keys(frame).length !== 5) throw new Error("Invalid remote handshake");
  const hello = frame as unknown as ServerHello;
  const proof = hmac(sha256, key, encode(JSON.stringify([domain, "server", bytesToHex(transcript(client, hello))])));
  if (!equalBytes(proof, hexToBytes(hello.proof))) throw new Error("Remote authentication failed");
  return hello;
}

export function createCipherChannel(key: Uint8Array, client: ClientHello, server: ServerHello, side: "client" | "server", options?: CipherChannelOptions): CipherChannel {
  const context = sha256(transcript(client, server));
  const keys = hkdf(sha256, key, context, encode(`${domain}:directional-keys`), 64);
  const clientKey = keys.slice(0, 32), serverKey = keys.slice(32);
  keys.fill(0);
  let sent = 0, received = 0, destroyed = false;
  const nonce = (seq: number) => {
    const bytes = new Uint8Array(12), view = new DataView(bytes.buffer);
    view.setUint32(4, Math.floor(seq / 0x100000000)); view.setUint32(8, seq >>> 0);
    return bytes;
  };
  const sendDirection = side === "client" ? "client" : "server", receiveDirection = side === "client" ? "server" : "client";
  const sendKey = side === "client" ? clientKey : serverKey, receiveKey = side === "client" ? serverKey : clientKey;
  const contextHex = bytesToHex(context);
  const sendAadPrefix = `${JSON.stringify([domain, contextHex, sendDirection]).slice(0, -1)},`;
  const receiveAadPrefix = `${JSON.stringify([domain, contextHex, receiveDirection]).slice(0, -1)},`;
  const aead = options?.aead, toHex = aead?.toHex ?? bytesToHex, fromHex = aead?.fromHex ?? hexToBytes;
  return {
    seal(value) {
      if (destroyed || !Number.isSafeInteger(sent)) throw new Error("Remote channel is closed");
      const plaintext = encode(JSON.stringify(value));
      if (plaintext.length > MAX_RESPONSE_BYTES + 1024) throw new Error("Remote message is too large");
      const seq = sent++;
      const iv = nonce(seq), aad = encode(`${sendAadPrefix}${seq}]`);
      const ciphertext = aead ? aead.encrypt(sendKey, iv, plaintext, aad) : gcm(sendKey, iv, aad).encrypt(plaintext);
      return { type: "ciphertext", seq, data: toHex(ciphertext) };
    },
    open(value) {
      if (destroyed) throw new Error("Remote channel is closed");
      const frame = object(value);
      if (frame.type !== "ciphertext" || frame.seq !== received || !Number.isSafeInteger(frame.seq) || typeof frame.data !== "string" ||
          frame.data.length > MAX_FRAME_BYTES || frame.data.length < 32 || frame.data.length % 2 !== 0 || !/^[a-f0-9]+$/.test(frame.data) || Object.keys(frame).length !== 3) throw new Error("Invalid or replayed remote frame");
      const iv = nonce(received), aad = encode(`${receiveAadPrefix}${received}]`), raw = fromHex(frame.data);
      const plaintext = aead ? aead.decrypt(receiveKey, iv, raw, aad) : gcm(receiveKey, iv, aad).decrypt(raw);
      const result: unknown = JSON.parse(utf8Decoder.decode(plaintext));
      received++;
      return result;
    },
    destroy() { destroyed = true; clientKey.fill(0); serverKey.fill(0); context.fill(0); },
  };
}

export function parseRelayEnvelope(text: string): RelayEnvelope {
  if (text.length > MAX_FRAME_BYTES + 1024) throw new Error("Relay message is too large");
  const frame = object(JSON.parse(text));
  if (typeof frame.id !== "string" || !UUID.test(frame.id)) throw new Error("Invalid relay channel");
  if ((frame.type === "open" || frame.type === "close") && Object.keys(frame).length === 2) return frame as unknown as RelayEnvelope;
  if (frame.type === "data" && typeof frame.data === "string" && frame.data.length <= MAX_FRAME_BYTES && Object.keys(frame).length === 3) return frame as unknown as RelayEnvelope;
  throw new Error("Invalid relay envelope");
}

export function remoteSocketUrl(origin: string, path: string): string {
  const url = new URL(origin);
  if (!["https:", "wss:", "http:", "ws:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Use a bare HTTPS machine or relay URL");
  if ((url.protocol === "http:" || url.protocol === "ws:") && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Remote connections require HTTPS");
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = path;
  return url.toString();
}
