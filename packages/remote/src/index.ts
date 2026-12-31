import {
  acceptServerHello,
  acceptServerHelloV2,
  canonicalLiveTopic,
  createCipherChannel,
  createClientHello,
  createClientHelloV2,
  ed25519PublicKeyFromSeed,
  HANDSHAKE_TIMEOUT_MS,
  HEX_32,
  isLiveResyncReason,
  isLiveTopicV1,
  isLiveTopicV2,
  isValidLiveCursor,
  LOWER_UUID,
  MAX_EVENTS_STREAMS,
  MAX_FRAME_BYTES,
  MAX_PENDING_REQUESTS,
  MAX_REQUEST_BYTES,
  MAX_TERMINAL_BUFFERED_BYTES,
  MAX_TERMINAL_STREAMS,
  nobleRemoteCrypto,
  object,
  parseRefusal,
  remoteSocketUrl,
  systemRandomBytes,
  tokenKey,
  UUID,
  type CipherAead,
  type CipherChannel,
  type LiveCursorMap,
  type LiveResyncReason,
  type LiveTopicCursor,
  type LiveTopicV1,
  type LiveTopicV2,
  type RandomBytes,
  type RefusalV2,
  type RemoteCryptoProvider,
  type RemoteEventsCommand,
  type RemoteEventsCommandV2,
  type RemoteMethod,
  type RemoteRequest,
  type RemoteRequestV2,
  type RemoteTerminalCommand,
  type RemoteTerminalCommandV2,
  type TerminalInput,
} from "./protocol.js";

export * from "./operation.js";
export {
  canonicalLiveTopic, isLiveResyncReason, isLiveTopicV1, isLiveTopicV2, isValidLiveCursor,
  parseLiveTopicV1, parseLiveTopicV2,
} from "./protocol.js";
export type {
  LiveCursorMap, LiveResyncReason, LiveTopicCursor, LiveTopicV1, LiveTopicV2, MeCapabilitiesV2,
} from "./protocol.js";

export type {
  WorkspaceUnderstanding, UnderstandingRepository, UnderstandingWork, UnderstandingWorkKind,
  UnderstandingPlan, UnderstandingArtifact, UnderstandingPinnedSource, UnderstandingBrief, UnderstandingClaim,
  UnderstandingCitation, UnderstandingLink, GeneratedPlan, GeneratedProject, GeneratedCatalogPage,
} from "./understanding.js";
export type * from "./understanding-knowledge.js";
export type * from "./understanding-diagrams.js";
export type * from "./understanding-behavior.js";
export type * from "./understanding-work.js";
export * from "./diagram-layout.js";
export * from "./enrollment.js";
export { sessionListReader } from "./session-list.js";
export * from "./ed25519.js";
export * from "./audit-types.js";
export * from "./audit-hash.js";
export * from "./audit-witness.js";

export interface RemoteAccessToken { clientId: string; clientSecret: string }
export interface RemoteAuthV2 {
  version: 2;
  deviceId: string;
  privateKeySeed: string;
  publicKey: string;
  hostPublicKey: string;
  checkpointPublicKey?: string;
}
export interface RemoteConnection {
  url: string;
  token?: string;
  auth?: RemoteAuthV2;
  machineId?: string;
  relay?: { machineId: string };
  access?: RemoteAccessToken;
}
export interface RemoteRequestOptions {
  method?: RemoteMethod; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal;
}
export interface RemoteClientOptions {
  randomBytes?: RandomBytes;
  requestTimeoutMs?: number;
  aead?: CipherAead;
  crypto?: RemoteCryptoProvider;
}
export interface RemoteTerminalOptions {
  clientId: string;
  after?: number;
  snapshot?: boolean;
  onMessage(message: Record<string, unknown>): void;
  onClose(event: { code: number; error?: RemoteError }): void;
}
export interface RemoteTerminal {
  send(message: TerminalInput): void;
  close(): void;
}
export interface RemoteEventsOptions {
  version?: 1 | 2;
  topics: string[];
  after?: number;
  cursors?: LiveCursorMap;
  onEvent(event: { topic: string; data: unknown; cursor?: LiveTopicCursor }): void;
  onResync?(event: { topic: string; reason: LiveResyncReason; cursor?: LiveTopicCursor }): void;
  onHeartbeat?(): void;
  onClose(event: { code: number; reason?: string; error?: RemoteError }): void;
}
export interface RemoteEvents { close(): void }
export type { CipherAead, RemoteCryptoProvider, TerminalInput } from "./protocol.js";
export interface RemoteClient {
  request<T = unknown>(path: string, options?: RemoteRequestOptions): Promise<T>;
  openTerminal(sessionId: string, options: RemoteTerminalOptions): Promise<RemoteTerminal>;
  openEvents(options: RemoteEventsOptions): Promise<RemoteEvents>;
  close(): void;
}

export class RemoteError extends Error {
  status: number;
  body: unknown;
  code: string;
  constructor(message: string, status = 0, body: unknown = undefined, code = "connection-failed") {
    super(message);
    this.name = "RemoteError";
    this.status = status;
    this.body = body;
    this.code = code;
  }
}

const utf8Encoder = new TextEncoder();

type Pending = { mutation: boolean; resolve: (value: unknown) => void; reject: (error: Error) => void; cleanup: () => void };

type ClientConnection =
  | { state: "idle" }
  | {
      state: "connecting";
      socket: WebSocket;
      ready: Promise<void>;
      fail: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanup?: () => void;
    }
  | { state: "open"; socket: WebSocket; channel: CipherChannel; openedResponses: number }
  | { state: "closed" };

function refusalError(refusal: RefusalV2): RemoteError {
  if (refusal.reason === "unsupported-version") {
    return new RemoteError("This machine requires a newer Infinite client. Update the app.", 0, undefined, "unsupported-version");
  }
  if (refusal.reason === "downgrade-refused") {
    return new RemoteError("This device is upgraded to v2 encrypted transport. Reconnect with v2 credentials.", 0, undefined, "downgrade-refused");
  }
  return new RemoteError("This machine does not recognize this device key. Pair this device again.", 0, undefined, "device-refused");
}

function isRefusalError(error: Error): error is RemoteError {
  return error instanceof RemoteError
    && (error.code === "device-refused" || error.code === "downgrade-refused" || error.code === "unsupported-version");
}

export function createRemoteClient(connection: RemoteConnection, options: RemoteClientOptions = {}): RemoteClient {
  const random = options.randomBytes ?? systemRandomBytes;
  const crypto = options.crypto ?? nobleRemoteCrypto;
  const authV2 = connection.auth;
  const relayMachineId = connection.relay?.machineId ?? "";
  if (relayMachineId && !UUID.test(relayMachineId)) throw new Error("Invalid machine identifier");
  const resolvedMachineId = relayMachineId || connection.machineId || "";
  let key: Uint8Array | undefined;
  let token: string | undefined;
  let v2DeviceId = "";
  let v2PrivateKeySeed = "";
  let v2PublicKey = "";
  let v2HostPublicKey = "";
  if (authV2) {
    if (
      authV2.version !== 2
      || !LOWER_UUID.test(authV2.deviceId)
      || !LOWER_UUID.test(resolvedMachineId)
      || !HEX_32.test(authV2.privateKeySeed)
      || !HEX_32.test(authV2.publicKey)
      || !HEX_32.test(authV2.hostPublicKey)
      || (connection.machineId && relayMachineId && connection.machineId !== relayMachineId)
    ) {
      throw new Error("Invalid v2 device credentials");
    }
    if (ed25519PublicKeyFromSeed(authV2.privateKeySeed, crypto) !== authV2.publicKey) {
      throw new Error("Device public key does not match private key seed");
    }
    v2DeviceId = authV2.deviceId;
    v2PrivateKeySeed = authV2.privateKeySeed;
    v2PublicKey = authV2.publicKey;
    v2HostPublicKey = authV2.hostPublicKey;
  } else {
    if (typeof connection.token !== "string") throw new Error("Use a high-entropy paired device key");
    key = tokenKey(connection.token);
    token = connection.token;
  }
  const useV2 = Boolean(authV2);
  const endpoint = remoteSocketUrl(connection.url, connection.relay ? `/relay/clients/${relayMachineId}` : "/api/remote");
  const access = connection.access;
  if (access && ![access.clientId, access.clientSecret].every(value => /^[\x21-\x7e]{8,200}$/.test(value))) throw new Error("Invalid access token");
  const headers = access ? { "CF-Access-Client-Id": access.clientId, "CF-Access-Client-Secret": access.clientSecret } : undefined;
  const timeout = options.requestTimeoutMs ?? 30000;
  if (!Number.isFinite(timeout) || timeout < 100 || timeout > 300000) throw new Error("Invalid remote request timeout");
  let conn: ClientConnection = { state: "idle" };
  let counter = 0;
  const pending = new Map<string, Pending>();
  const terminals = new Map<string, RemoteTerminalOptions>();
  const eventStreams = new Map<string, RemoteEventsOptions>();
  const notifyClosed = (streamId: string, code: number, error?: RemoteError) => {
    const terminal = terminals.get(streamId);
    terminals.delete(streamId);
    try { terminal?.onClose({ code, error }); } catch {}
  };
  const notifyEventsClosed = (streamId: string, code: number, error?: RemoteError, reason?: string) => {
    const stream = eventStreams.get(streamId);
    eventStreams.delete(streamId);
    try { stream?.onClose({ code, ...(reason ? { reason } : {}), ...(error ? { error } : {}) }); } catch {}
  };
  const interrupted = (mutation: boolean) => new RemoteError(
    mutation ? "Connection interrupted. Delivery may be uncertain; refresh the session before retrying." : "Machine connection interrupted. Reconnect to refresh.",
    0, undefined, mutation ? "delivery-unknown" : "disconnected",
  );
  const disconnect = (error: Error, target: "idle" | "closed" = "idle") => {
    const prev = conn;
    conn = prev.state === "closed" || target === "closed" ? { state: "closed" } : { state: "idle" };
    let previousSocket: WebSocket | undefined;
    if (prev.state === "connecting") {
      previousSocket = prev.socket;
      clearTimeout(prev.timer);
      prev.cleanup?.();
      prev.fail(error);
    } else if (prev.state === "open") {
      previousSocket = prev.socket;
      prev.channel.destroy();
    }
    const failure = isRefusalError(error) ? error : undefined;
    for (const item of pending.values()) { item.cleanup(); item.reject(failure ?? interrupted(item.mutation)); }
    pending.clear();
    for (const streamId of terminals.keys()) notifyClosed(streamId, failure ? 1008 : 1006, failure ?? interrupted(true));
    for (const streamId of eventStreams.keys()) notifyEventsClosed(streamId, failure ? 1008 : 1006, failure ?? interrupted(false));
    try { previousSocket?.close(); } catch {}
  };
  const connect = () => {
    if (conn.state === "closed") return Promise.reject(new RemoteError("Machine connection is closed", 0, undefined, "closed"));
    if (conn.state === "open") {
      if (conn.socket.readyState === WebSocket.OPEN) return Promise.resolve();
      disconnect(new RemoteError("Machine connection is closing", 0, undefined, "disconnected"));
    }
    if (conn.state === "connecting") return conn.ready;
    const v1Hello = useV2 ? undefined : createClientHello(key!, relayMachineId, random);
    const v2State = useV2
      ? createClientHelloV2({ machineId: resolvedMachineId, deviceId: v2DeviceId, random, crypto })
      : undefined;
    let current: WebSocket;
    try {
      current = headers
        ? new (WebSocket as unknown as new (url: string, init: object, options: object) => WebSocket)(endpoint, { headers }, { headers })
        : new WebSocket(endpoint);
    } catch {
      v2State?.ephemeralPrivateKey.fill(0);
      return Promise.reject(new RemoteError("Could not open the machine connection"));
    }
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const timer = setTimeout(() => {
      if (conn.state === "connecting" && conn.socket === current) {
        disconnect(new RemoteError("Machine did not authenticate in time. Check that encrypted remote access is enabled on the host.", 0, undefined, "handshake-timeout"));
      }
    }, HANDSHAKE_TIMEOUT_MS);
    conn = {
      state: "connecting",
      socket: current,
      ready,
      fail: rejectReady,
      timer,
      cleanup: v2State ? () => v2State.ephemeralPrivateKey.fill(0) : undefined,
    };
    let helloSent = false;
    current.onopen = () => {
      if (conn.state !== "connecting" || conn.socket !== current) return;
      current.send(JSON.stringify(useV2 ? v2State!.hello : v1Hello!));
      helloSent = true;
    };
    const lost = (message: string) => {
      if ((conn.state !== "connecting" && conn.state !== "open") || conn.socket !== current) return;
      if (relayMachineId && helloSent && conn.state === "connecting")
        disconnect(new RemoteError("Machine closed the connection during authentication.", 0, undefined, "handshake-closed"));
      else disconnect(new RemoteError(message, 0, undefined, "offline"));
    };
    current.onerror = () => lost("Machine is offline or unavailable");
    current.onclose = () => lost("Machine is offline or authentication failed");
    current.onmessage = event => {
      if ((conn.state !== "connecting" && conn.state !== "open") || conn.socket !== current) return;
      try {
        if (typeof event.data !== "string" || event.data.length > MAX_FRAME_BYTES) throw new Error("Invalid remote frame");
        const frame: unknown = JSON.parse(event.data);
        if (conn.state === "connecting") {
          const refusal = parseRefusal(frame);
          if (refusal) {
            disconnect(refusalError(refusal));
            return;
          }
          if (useV2) {
            const accepted = acceptServerHelloV2({
              clientHello: v2State!.hello,
              clientEphemeralPriv: v2State!.ephemeralPrivateKey,
              serverHello: frame,
              machineId: resolvedMachineId,
              hostPublicKey: v2HostPublicKey,
              devicePrivateKeySeed: v2PrivateKeySeed,
              devicePublicKey: v2PublicKey,
              crypto,
              aead: options.aead,
            });
            current.send(JSON.stringify(accepted.auth));
            clearTimeout(conn.timer);
            conn = { state: "open", socket: current, channel: accepted.channel, openedResponses: 0 };
            resolveReady();
            return;
          }
          const welcome = acceptServerHello(key!, v1Hello!, frame);
          const channel = createCipherChannel(key!, v1Hello!, welcome, "client", options.aead ? { aead: options.aead } : undefined);
          clearTimeout(conn.timer);
          conn = { state: "open", socket: current, channel, openedResponses: 0 };
          resolveReady();
          return;
        }
        if (conn.openedResponses === 0) {
          const refusal = parseRefusal(frame);
          if (refusal) {
            disconnect(refusalError(refusal));
            return;
          }
        }
        const response = object(conn.channel.open(frame));
        conn.openedResponses++;
        if (response.type === "terminal-event" || response.type === "terminal-closed") {
          if (typeof response.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(response.streamId)) throw new Error("Invalid terminal stream");
          if (response.type === "terminal-closed") {
            if (!Number.isInteger(response.code) || Number(response.code) < 1000 || Number(response.code) > 4999) throw new Error("Invalid terminal close");
            notifyClosed(response.streamId, Number(response.code));
          } else {
            const message = object(response.message);
            try { terminals.get(response.streamId)?.onMessage(message); } catch {}
          }
          return;
        }
        if (
          response.type === "events-event"
          || response.type === "events-resync"
          || response.type === "events-heartbeat"
          || response.type === "events-closed"
        ) {
          if (typeof response.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(response.streamId)) throw new Error("Invalid events stream");
          if (response.type === "events-heartbeat") {
            try { eventStreams.get(response.streamId)?.onHeartbeat?.(); } catch {}
          } else if (response.type === "events-closed") {
            if (!Number.isInteger(response.code) || Number(response.code) < 1000 || Number(response.code) > 4999) throw new Error("Invalid events close");
            const reason = typeof response.reason === "string" ? response.reason.slice(0, 160) : undefined;
            notifyEventsClosed(response.streamId, Number(response.code), undefined, reason);
          } else if (response.type === "events-resync") {
            if (typeof response.topic !== "string" || !isLiveResyncReason(response.reason)) throw new Error("Invalid events resync");
            const cursor = typeof response.cursor === "number" || typeof response.cursor === "string" ? response.cursor : undefined;
            try {
              eventStreams.get(response.streamId)?.onResync?.({
                topic: response.topic,
                reason: response.reason,
                ...(cursor === undefined ? {} : { cursor }),
              });
            } catch {}
          } else {
            if (typeof response.topic !== "string") throw new Error("Invalid events topic");
            const cursor = typeof response.cursor === "number" || typeof response.cursor === "string" ? response.cursor : undefined;
            try {
              eventStreams.get(response.streamId)?.onEvent({
                topic: response.topic,
                data: response.data,
                ...(cursor === undefined ? {} : { cursor }),
              });
            } catch {}
          }
          return;
        }
        if (response.type !== "response" || typeof response.id !== "string" || !Number.isInteger(response.status) || Number(response.status) < 100 || Number(response.status) > 599) throw new Error("Invalid remote response");
        const item = pending.get(response.id);
        if (!item) return;
        pending.delete(response.id); item.cleanup();
        const status = Number(response.status);
        if (status >= 200 && status < 300) item.resolve(response.body);
        else {
          const body = response.body && typeof response.body === "object" ? response.body as Record<string, unknown> : {};
          item.reject(new RemoteError(typeof body.error === "string" ? body.error : `Machine request failed (${status})`, status, response.body, typeof body.code === "string" ? body.code : "request-failed"));
        }
      } catch { disconnect(new RemoteError("Machine authentication or message integrity failed", 0, undefined, "integrity-failed")); }
    };
    return ready;
  };
  const nextId = () => {
    if (!Number.isSafeInteger(counter + 1)) throw new RemoteError("Reconnect this machine before sending another request", 0, undefined, "closed");
    return `${++counter}`;
  };
  const send = (
    message: RemoteRequest | RemoteRequestV2 | RemoteTerminalCommand | RemoteTerminalCommandV2 | RemoteEventsCommand | RemoteEventsCommandV2,
  ) => {
    if (conn.state !== "open" || conn.socket.readyState !== WebSocket.OPEN) throw new RemoteError("Machine disconnected before delivery", 0, undefined, "disconnected");
    if (utf8Encoder.encode(JSON.stringify(message)).length > MAX_REQUEST_BYTES) throw new RemoteError("Request is too large", 413, undefined, "request-too-large");
    const frame = JSON.stringify(conn.channel.seal(message));
    if (conn.socket.bufferedAmount + frame.length > MAX_TERMINAL_BUFFERED_BYTES) {
      disconnect(new RemoteError("Machine input buffer is full", 0, undefined, "busy"));
      throw interrupted(true);
    }
    try { conn.socket.send(frame); }
    catch { disconnect(new RemoteError("Machine connection failed while sending")); throw interrupted(true); }
  };
  return {
    async request<T>(path: string, init: RemoteRequestOptions = {}): Promise<T> {
      if (init.signal?.aborted) throw new RemoteError("Request canceled before delivery", 0, undefined, "aborted");
      const method = init.method ?? (init.body === undefined ? "GET" : "POST");
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("#") || path.includes("\\")) throw new RemoteError("Invalid API path", 400, undefined, "invalid-request");
      const apiPath = path.startsWith("/api/") ? path : `/api${path}`;
      const ready = connect();
      if (init.signal) {
        const signal = init.signal;
        await new Promise<void>((resolve, reject) => {
          const canceled = () => { signal.removeEventListener("abort", canceled); reject(new RemoteError("Request canceled before delivery", 0, undefined, "aborted")); };
          signal.addEventListener("abort", canceled, { once: true });
          void ready.then(() => { signal.removeEventListener("abort", canceled); resolve(); }, error => { signal.removeEventListener("abort", canceled); reject(error); });
          if (signal.aborted) canceled();
        });
      } else await ready;
      if (init.signal?.aborted) throw new RemoteError("Request canceled before delivery", 0, undefined, "aborted");
      if (conn.state !== "open" || conn.socket.readyState !== WebSocket.OPEN) throw new RemoteError("Machine disconnected before delivery", 0, undefined, "disconnected");
      if (pending.size >= MAX_PENDING_REQUESTS) throw new RemoteError("Too many pending machine requests", 429, undefined, "busy");
      const request: RemoteRequest | RemoteRequestV2 = useV2
        ? { type: "request", id: nextId(), method, path: apiPath, headers: init.headers, body: init.body }
        : { type: "request", id: nextId(), token: token!, method, path: apiPath, headers: init.headers, body: init.body };
      if (utf8Encoder.encode(JSON.stringify(request)).length > MAX_REQUEST_BYTES) throw new RemoteError("Request is too large", 413, undefined, "request-too-large");
      const mutation = method !== "GET", activeSocket = conn.socket, activeChannel = conn.channel;
      return new Promise<T>((resolve, reject) => {
        const cancel = () => {
          const item = pending.get(request.id);
          if (!item) return;
          pending.delete(request.id); item.cleanup();
          reject(mutation ? interrupted(true) : new RemoteError("Request canceled", 0, undefined, "aborted"));
        };
        const timer = setTimeout(() => {
          if (conn.state === "open" && conn.socket === activeSocket) disconnect(new RemoteError("Machine request timed out", 0, undefined, "timeout"));
        }, timeout);
        const cleanup = () => { clearTimeout(timer); init.signal?.removeEventListener("abort", cancel); };
        pending.set(request.id, { mutation, resolve: value => resolve(value as T), reject, cleanup });
        init.signal?.addEventListener("abort", cancel, { once: true });
        try { activeSocket.send(JSON.stringify(activeChannel.seal(request))); }
        catch { disconnect(new RemoteError("Machine connection failed while sending")); }
      });
    },
    async openTerminal(sessionId, init) {
      if (!UUID.test(sessionId) || !UUID.test(init.clientId) || !Number.isSafeInteger(init.after ?? 0) || (init.after ?? 0) < 0)
        throw new RemoteError("Invalid terminal attachment", 400, undefined, "invalid-request");
      await connect();
      if (terminals.size >= MAX_TERMINAL_STREAMS || pending.size >= MAX_PENDING_REQUESTS)
        throw new RemoteError("Too many open terminals or requests", 429, undefined, "busy");
      const streamId = nextId();
      const request: RemoteTerminalCommand | RemoteTerminalCommandV2 = useV2
        ? { type: "terminal-open", id: streamId, sessionId, clientId: init.clientId, after: init.after ?? 0, snapshot: init.snapshot ?? true }
        : { type: "terminal-open", id: streamId, token: token!, sessionId, clientId: init.clientId, after: init.after ?? 0, snapshot: init.snapshot ?? true };
      terminals.set(streamId, init);
      try {
        await new Promise<void>((resolve, reject) => {
          const activeSocket = conn.state === "open" ? conn.socket : undefined;
          const timer = setTimeout(() => {
            if (activeSocket && conn.state === "open" && conn.socket === activeSocket) disconnect(new RemoteError("Terminal attachment timed out", 0, undefined, "timeout"));
          }, timeout);
          pending.set(streamId, { mutation: false, resolve: value => {
            if (!value || typeof value !== "object" || (value as { streamId?: unknown }).streamId !== streamId) {
              reject(new RemoteError("Invalid terminal attachment receipt")); disconnect(new RemoteError("Invalid terminal attachment receipt"));
            }
            else resolve();
          }, reject, cleanup: () => clearTimeout(timer) });
          try { send(request); }
          catch (error) { pending.delete(streamId); clearTimeout(timer); reject(error); }
        });
      } catch (error) { terminals.delete(streamId); throw error; }
      return {
        send(message) {
          if (!terminals.has(streamId)) throw new RemoteError("Terminal is disconnected. Reattach before sending input.", 0, undefined, "disconnected");
          send(useV2
            ? { type: "terminal-send", id: nextId(), streamId, message }
            : { type: "terminal-send", id: nextId(), token: token!, streamId, message });
        },
        close() {
          if (!terminals.has(streamId)) return;
          terminals.delete(streamId);
          send(useV2
            ? { type: "terminal-close", id: nextId(), streamId }
            : { type: "terminal-close", id: nextId(), token: token!, streamId });
        },
      };
    },
    async openEvents(init) {
      const version = init.version ?? (init.cursors !== undefined ? 2 : 1);
      if (version !== 1 && version !== 2) {
        throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
      }
      if (!Array.isArray(init.topics) || !init.topics.length || init.topics.length > 16) {
        throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
      }
      const canonicalTopics: LiveTopicV2[] = [];
      for (const topic of init.topics) {
        if (typeof topic !== "string") throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
        if (version === 1) {
          if (!isLiveTopicV1(topic)) throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
          canonicalTopics.push(canonicalLiveTopic(topic));
        } else {
          if (!isLiveTopicV2(topic)) throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
          canonicalTopics.push(canonicalLiveTopic(topic));
        }
      }
      if (new Set(canonicalTopics).size !== canonicalTopics.length) {
        throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
      }
      const after = init.after ?? 0;
      if (version === 1) {
        if (init.cursors !== undefined || !Number.isSafeInteger(after) || after < 0) {
          throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
        }
      }
      let normalizedCursors: Record<string, LiveTopicCursor> | undefined;
      if (version === 2 && init.cursors !== undefined) {
        const topicSet = new Set<string>(canonicalTopics);
        normalizedCursors = {};
        for (const [rawTopic, cursor] of Object.entries(init.cursors)) {
          if (!isLiveTopicV2(rawTopic)) throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
          const topic = canonicalLiveTopic(rawTopic);
          if (!topicSet.has(topic) || !isValidLiveCursor(topic, cursor)) {
            throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
          }
          normalizedCursors[topic] = cursor;
        }
      } else if (version === 2 && init.after !== undefined && init.after > 0) {
        if (!Number.isSafeInteger(after) || after < 0) {
          throw new RemoteError("Invalid events subscription", 400, undefined, "invalid-request");
        }
        const seeded: Record<string, LiveTopicCursor> = {};
        for (const topic of canonicalTopics) if (topic.startsWith("session/")) seeded[topic] = after;
        if (Object.keys(seeded).length > 0) normalizedCursors = seeded;
      }
      await connect();
      if (eventStreams.size >= MAX_EVENTS_STREAMS || pending.size >= MAX_PENDING_REQUESTS)
        throw new RemoteError("Too many open event streams or requests", 429, undefined, "busy");
      const streamId = nextId();
      const request: RemoteEventsCommand | RemoteEventsCommandV2 = useV2
        ? (version === 2
            ? {
                type: "events-open",
                id: streamId,
                version: 2,
                topics: canonicalTopics,
                ...(normalizedCursors && Object.keys(normalizedCursors).length > 0 ? { cursors: normalizedCursors } : {}),
              }
            : { type: "events-open", id: streamId, topics: canonicalTopics as LiveTopicV1[], after })
        : (version === 2
            ? {
                type: "events-open",
                id: streamId,
                token: token!,
                version: 2,
                topics: canonicalTopics,
                ...(normalizedCursors && Object.keys(normalizedCursors).length > 0 ? { cursors: normalizedCursors } : {}),
              }
            : { type: "events-open", id: streamId, token: token!, topics: canonicalTopics as LiveTopicV1[], after });
      eventStreams.set(streamId, init);
      try {
        await new Promise<void>((resolve, reject) => {
          const activeSocket = conn.state === "open" ? conn.socket : undefined;
          const timer = setTimeout(() => {
            if (activeSocket && conn.state === "open" && conn.socket === activeSocket) disconnect(new RemoteError("Events subscription timed out", 0, undefined, "timeout"));
          }, timeout);
          pending.set(streamId, { mutation: false, resolve: value => {
            if (!value || typeof value !== "object" || (value as { streamId?: unknown }).streamId !== streamId) {
              reject(new RemoteError("Invalid events subscription receipt")); disconnect(new RemoteError("Invalid events subscription receipt"));
            } else resolve();
          }, reject, cleanup: () => clearTimeout(timer) });
          try { send(request); } catch (error) { pending.delete(streamId); clearTimeout(timer); reject(error); }
        });
      } catch (error) { eventStreams.delete(streamId); throw error; }
      return { close() {
        if (!eventStreams.has(streamId)) return;
        eventStreams.delete(streamId);
        try {
          send(useV2
            ? { type: "events-close", id: nextId(), streamId }
            : { type: "events-close", id: nextId(), token: token!, streamId });
        } catch {}
      } };
    },
    close() {
      disconnect(new RemoteError("Machine connection closed", 0, undefined, "closed"), "closed");
      key?.fill(0);
    },
  };
}
export { parseMarkdown } from "./markdown.js";
export { parseMermaid, type ParseMermaidOptions, type ParsedMermaid } from "./mermaid.js";
