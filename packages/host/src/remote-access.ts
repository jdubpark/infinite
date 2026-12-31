import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { AuthorityStamp } from "./authority/types.js";
import type { AuthorityCoordinator } from "./authority/coordinator.js";
import type { AuthorityReconciler } from "./authority/reconciler.js";
import {
  acceptClientAuthV2,
  createCipherChannel,
  createRefusal,
  createRefusalV2,
  createServerHello,
  createServerHelloV2,
  equalBytes,
  HANDSHAKE_TIMEOUT_MS,
  isLiveResyncReason,
  keyFromHash,
  matchesClientHello,
  MAX_EVENTS_BUFFERED_BYTES,
  MAX_EVENTS_EVENT_BYTES,
  MAX_EVENTS_STREAMS,
  MAX_FRAME_BYTES,
  MAX_PENDING_REQUESTS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_TERMINAL_BUFFERED_BYTES,
  MAX_TERMINAL_STREAMS,
  object,
  parseClientHello,
  parseClientHelloV2,
  parseRelayEnvelope,
  remoteSocketUrl,
  tokenKey,
  UUID,
  type CipherChannel,
  type ClientHelloV2,
  type ProtocolVersion,
  type RelayEnvelope,
  type RemoteEventsCommand,
  type RemoteEventsCommandV2,
  type RemoteEventsEvent,
  type RemoteRequest,
  type RemoteRequestV2,
  type RemoteResponse,
  type RemoteTerminalCommand,
  type RemoteTerminalCommandV2,
  type RemoteTerminalEvent,
} from "@infinite/remote/protocol";
import { runtimeSecurity } from "./deployment.js";
import type { DeviceEnrollmentService } from "./device-enrollment.js";
import type { HostDeviceRegistry } from "./device-registry.js";
import { EnrollmentMailbox, type EnrollmentChannel } from "./enrollment-mailbox.js";
import { nodeRemoteAead, nodeRemoteCrypto } from "./remote-crypto.js";
import {
  createEphemeralHostIdentityKey,
  defaultHostKeyFile,
  readHostIdentityKey,
  type HostIdentityKey,
} from "./remote-host-key.js";
import type { RemoteLoopbackBridge } from "./remote-loopback-bridge.js";
import {
  allowedPath,
  parseEventsCommand,
  parseEventsCommandV2,
  parseRequest,
  parseRequestV2,
  parseTerminalCommand,
  parseTerminalCommandV2,
} from "./remote-parsers.js";
import type { Config } from "./types.js";

const MAX_CHANNELS = 32;
const MAX_ACTIVE_REQUESTS = 16;
const MAX_BUFFERED_BYTES = MAX_FRAME_BYTES * 2;
const MAX_REQUEST_FRAME = MAX_REQUEST_BYTES * 2 + 4096;
const REQUEST_TIMEOUT_MS = 30000;
const REFUSAL_LINGER_MS = 1000;
const TEAM_LIST_RETRY_MS = 5 * 60_000;

export interface RemoteAccessOptions {
  registry?: HostDeviceRegistry;
  bridge?: RemoteLoopbackBridge;
  hostKey?: HostIdentityKey;
  enrollment?: DeviceEnrollmentService;
  authority?: { coordinator: AuthorityCoordinator; reconciler: AuthorityReconciler };
}

type PendingV2Handshake = {
  hello: ClientHelloV2;
  ephemeralPrivateKey: Uint8Array;
  transcriptHash: Uint8Array;
  deviceId: string;
  devicePublicKey: string;
};

type AnyRequest = RemoteRequest | RemoteRequestV2;
type AnyTerminalCommand = RemoteTerminalCommand | RemoteTerminalCommandV2;
type AnyEventsCommand = RemoteEventsCommand | RemoteEventsCommandV2;

function resolveHostKey(config: Config, machineId: string, provided?: HostIdentityKey): HostIdentityKey {
  if (provided) return provided;
  if (config.keyFile && (config.remote?.hostKeyFile || existsSync(defaultHostKeyFile(config)))) {
    return readHostIdentityKey(config);
  }
  return createEphemeralHostIdentityKey(machineId);
}

export function connectRemoteAccess(server: Server, config: Config, options: RemoteAccessOptions = {}): () => void {
  if (!config.remote?.enabled) return () => {};
  if (runtimeSecurity(config.deployment).tenancy !== "single-tenant") throw new Error("Remote machine access requires a single-tenant runner");
  const machineId = config.machine?.id;
  if (!machineId || !UUID.test(machineId)) throw new Error("Remote access requires a stable machine identifier");
  const normalizedMachineId = machineId.toLowerCase();
  const registry = options.registry;
  const bridge = options.bridge;
  const hostKey = resolveHostKey(config, normalizedMachineId, options.hostKey);
  const mailbox = options.enrollment ? new EnrollmentMailbox(options.enrollment) : undefined;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST_FRAME, perMessageDeflate: false });
  const peers = new Set<{ close: () => void }>();
  let closed = false, activeRequests = 0, teamListTooLargeAt = -Infinity;
  let relay: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined, retryMs = 1000;
  const relayPeers = new Map<string, { receive: (text: string) => void; close: () => void }>();
  const authority = options.authority;
  const v1Disallowed = () => config.remote?.minProtocolVersion === 2 || config.remote?.allowLegacyV1 === false;

  const peer = (send: (text: string, onSent?: () => void) => boolean, terminate: () => void) => {
    let channel: CipherChannel | undefined;
    let protocolVersion: ProtocolVersion | undefined;
    let authenticatedKey: Uint8Array | undefined;
    let authenticatedDeviceId: string | undefined;
    let authenticatedPublicKey: string | undefined;
    let admittedDevice: Readonly<{ id: string; role: string; hash: string }> | undefined;
    let remoteCapability: string | undefined;
    let pendingV2: PendingV2Handshake | undefined;
    let enrollmentChannel: EnrollmentChannel | undefined;
    let unregisterAuthority: (() => void) | undefined;
    let peerStamp: AuthorityStamp | undefined;
    let dead = false, refused = false, pending = 0, lastId = 0;
    const controllers = new Set<AbortController>();
    const terminals = new Map<string, WebSocket>();
    const eventStreams = new Map<string, { controller: AbortController; buffered: number }>();
    const timeout = setTimeout(() => close(), HANDSHAKE_TIMEOUT_MS); timeout.unref();
    const revocation = setInterval(() => {
      if (channel && !authorized()) close();
    }, 1000);
    revocation.unref();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const handle = { receive, close };
    peers.add(handle);

    function clearPendingV2() {
      if (!pendingV2) return;
      pendingV2.ephemeralPrivateKey.fill(0);
      pendingV2.transcriptHash.fill(0);
      pendingV2 = undefined;
    }

    function close() {
      if (dead) return;
      dead = true;
      unregisterAuthority?.();
      unregisterAuthority = undefined;
      clearTimeout(timeout);
      clearTimeout(idle);
      clearInterval(revocation);
      clearPendingV2();
      channel?.destroy();
      authenticatedKey?.fill(0);
      if (remoteCapability) {
        bridge?.revokeSession(remoteCapability);
        remoteCapability = undefined;
      }
      if (enrollmentChannel) {
        const current = enrollmentChannel;
        enrollmentChannel = undefined;
        current.close();
      }
      for (const controller of controllers) controller.abort();
      for (const terminal of terminals.values()) terminal.terminate();
      terminals.clear();
      for (const stream of eventStreams.values()) stream.controller.abort();
      eventStreams.clear();
      peers.delete(handle);
      terminate();
    }

    function admitAuthority(deviceId: string): boolean {
      if (!authority) return true;
      authority.coordinator.reconcileLiveConfig(["device-auth"]);
      const live = registry
        ? registry.findById(deviceId)
        : config.tokens.find(device => !device.directOnly && device.id === deviceId) ?? config.devices?.find(device => device.id === deviceId);
      if (!live) return false;
      let stamp: AuthorityStamp;
      try {
        stamp = authority.coordinator.captureStamp([{ kind: "device-auth", scopeId: deviceId }], { allowHalted: true, ignoreHaltEpoch: true });
      } catch {
        return false;
      }
      peerStamp = stamp;
      unregisterAuthority = authority.reconciler.registerHandle({
        id: `remote-peer:${randomUUID()}`,
        kind: "remote-events",
        stamp,
        allowHalted: true,
        ignoreHaltEpoch: true,
        close: () => close(),
      });
      return true;
    }

    function refuse(payload: unknown) {
      refused = true;
      if (send(JSON.stringify(payload))) setTimeout(close, REFUSAL_LINGER_MS).unref();
      else close();
    }

    function authorized(): boolean {
      if (authority && (!peerStamp || !authority.coordinator.verifyStamp(peerStamp, { allowHalted: true, ignoreHaltEpoch: true }).ok)) {
        return false;
      }
      if (registry) {
        if (!registry.refreshIfChanged() || !registry.isHealthy()) return false;
      }
      if (protocolVersion === 2) {
        if (!authenticatedDeviceId || !authenticatedPublicKey) return false;
        const current = bridge && remoteCapability
          ? bridge.resolve(remoteCapability)
          : registry
            ? registry.findById(authenticatedDeviceId)
            : config.devices?.find(device => device.id === authenticatedDeviceId);
        return Boolean(current && current.publicKey === authenticatedPublicKey);
      }
      if (!authenticatedKey) return false;
      if (registry && authenticatedDeviceId) {
        const current = registry.findById(authenticatedDeviceId);
        if (!current || !current.hash || current.minProtocolVersion === 2) return false;
        const candidate = keyFromHash(current.hash);
        const matches = equalBytes(candidate, authenticatedKey);
        candidate.fill(0);
        return matches;
      }
      return config.tokens.some(device => {
        if (device.directOnly) return false;
        if (admittedDevice && (device.id !== admittedDevice.id || device.role !== admittedDevice.role || device.hash !== admittedDevice.hash)) return false;
        const candidate = keyFromHash(device.hash);
        const matches = equalBytes(candidate, authenticatedKey!);
        candidate.fill(0);
        return matches;
      });
    }

    function refreshIdle() {
      if (dead) return;
      clearTimeout(timeout); clearTimeout(idle);
      idle = setTimeout(close, 90000); idle.unref();
    }

    function authHeaderFor(token?: string): string {
      if (protocolVersion === 2) {
        if (!remoteCapability) throw new Error("Missing loopback session capability");
        return `InfiniteRemote ${remoteCapability}`;
      }
      if (!token) throw new Error("Missing v1 bearer token");
      return `Bearer ${token}`;
    }

    function reply(response: RemoteResponse | RemoteTerminalEvent | RemoteEventsEvent, onSent?: () => void) {
      if (dead || !channel) return;
      if (!authorized()) { close(); return; }
      try { if (!send(JSON.stringify(channel.seal(response)), onSent)) close(); }
      catch { close(); }
    }

    function stopEvents(streamId: string, code: number, notify = true, reason?: string) {
      const stream = eventStreams.get(streamId);
      if (!stream) return;
      eventStreams.delete(streamId); stream.controller.abort();
      if (notify) reply({ type: "events-closed", streamId, code, ...(reason ? { reason } : {}) });
    }

    async function events(command: AnyEventsCommand) {
      if (command.type === "events-close") { stopEvents(command.streamId, 1000); return; }
      if (eventStreams.size >= MAX_EVENTS_STREAMS) {
        reply({ type: "response", id: command.id, status: 429, body: { error: "Too many open event streams", code: "busy" } }); return;
      }
      const controller = new AbortController(), stream = { controller, buffered: 0 };
      eventStreams.set(command.id, stream);
      const query = new URLSearchParams({ topics: command.topics.join(",") });
      const isV2Events = "version" in command && command.version === 2;
      if (isV2Events) {
        query.set("v", "2");
        const cursors = "cursors" in command ? command.cursors : undefined;
        if (cursors && Object.keys(cursors).length > 0) {
          query.set("cursors", Buffer.from(JSON.stringify(cursors), "utf8").toString("base64url"));
        }
      } else {
        query.set("v", "1");
        const after = "after" in command ? (command.after ?? 0) : 0;
        query.set("after", String(after));
      }
      let opened = false;
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Runner is not listening");
        const authorization = authHeaderFor("token" in command ? command.token : undefined);
        const response = await fetch(`http://127.0.0.1:${address.port}/api/events?${query}`, {
          headers: { Authorization: authorization, Accept: "text/event-stream" }, redirect: "error", signal: controller.signal,
        });
        if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
          const body = await response.json().catch(() => ({}));
          eventStreams.delete(command.id);
          reply({ type: "response", id: command.id, status: response.status || 502, body }); return;
        }
        opened = true;
        reply({ type: "response", id: command.id, status: 200, body: { streamId: command.id } });
        const reader = response.body.getReader(), decoder = new TextDecoder();
        const cancelBody = () => { void reader.cancel().catch(() => {}); };
        controller.signal.addEventListener("abort", cancelBody, { once: true });
        if (controller.signal.aborted) cancelBody();
        let pendingText = "";
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          pendingText += decoder.decode(chunk.value, { stream: true });
          let boundary: number;
          while ((boundary = pendingText.indexOf("\n\n")) >= 0) {
            const frame = pendingText.slice(0, boundary); pendingText = pendingText.slice(boundary + 2);
            const lines = frame.split(/\r?\n/);
            const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
            const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            if (!data) {
              if (lines.some(line => line.startsWith(":"))) {
                refreshIdle();
                if (isV2Events && lines.some(line => line.includes("heartbeat"))) {
                  reply({ type: "events-heartbeat", streamId: command.id });
                }
              }
              continue;
            }
            if (event === "close") {
              const closeFrame = object(JSON.parse(data));
              const reason = typeof closeFrame.reason === "string" ? closeFrame.reason.slice(0, 160) : "Runner closed the live event stream";
              stopEvents(command.id, 1013, true, reason); return;
            }
            const size = Buffer.byteLength(data);
            if (size > MAX_EVENTS_EVENT_BYTES) {
              stopEvents(command.id, 1013, true, "Live event exceeds the remote event limit"); return;
            }
            if (event === "resync") {
              const resync = object(JSON.parse(data));
              if (typeof resync.topic !== "string" || !isLiveResyncReason(resync.reason)) throw new Error("Invalid live resync");
              if (!isV2Events) {
                const refetchData = { topic: resync.topic };
                const refetchBytes = Buffer.byteLength(JSON.stringify({ topic: "refetch", data: refetchData }));
                if (stream.buffered + refetchBytes > MAX_EVENTS_BUFFERED_BYTES) {
                  stopEvents(command.id, 1013, true, "Remote event stream buffer limit exceeded"); return;
                }
                stream.buffered += refetchBytes;
                refreshIdle();
                reply(
                  { type: "events-event", streamId: command.id, topic: "refetch", data: refetchData },
                  () => { stream.buffered = Math.max(0, stream.buffered - refetchBytes); },
                );
                continue;
              }
              const cursor = typeof resync.cursor === "number" || typeof resync.cursor === "string" ? resync.cursor : undefined;
              if (stream.buffered + size > MAX_EVENTS_BUFFERED_BYTES) {
                stopEvents(command.id, 1013, true, "Remote event stream buffer limit exceeded"); return;
              }
              stream.buffered += size;
              refreshIdle();
              reply(
                { type: "events-resync", streamId: command.id, topic: resync.topic, reason: resync.reason, ...(cursor === undefined ? {} : { cursor }) },
                () => { stream.buffered = Math.max(0, stream.buffered - size); },
              );
              continue;
            }
            const update = object(JSON.parse(data));
            if (typeof update.topic !== "string" || !("data" in update)) throw new Error("Invalid live event");
            const cursor = typeof update.cursor === "number" || typeof update.cursor === "string" ? update.cursor : undefined;
            const eventBytes = stream.buffered + size <= MAX_EVENTS_BUFFERED_BYTES ? size : Buffer.byteLength(JSON.stringify({ topic: update.topic, data: update.data, ...(cursor === undefined ? {} : { cursor }) }));
            if (stream.buffered + eventBytes > MAX_EVENTS_BUFFERED_BYTES) {
              stopEvents(command.id, 1013, true, "Remote event stream buffer limit exceeded"); return;
            }
            stream.buffered += eventBytes;
            refreshIdle();
            reply(
              { type: "events-event", streamId: command.id, topic: update.topic, data: update.data, ...(cursor === undefined ? {} : { cursor }) },
              () => { stream.buffered = Math.max(0, stream.buffered - eventBytes); },
            );
          }
          if (Buffer.byteLength(pendingText) > MAX_EVENTS_EVENT_BYTES + 128) {
            stopEvents(command.id, 1013, true, "Unfinished live event exceeds the remote event limit"); return;
          }
        }
        stopEvents(command.id, 1000);
      } catch {
        if (opened) { if (eventStreams.has(command.id)) stopEvents(command.id, 1013); }
        else {
          eventStreams.delete(command.id);
          reply({ type: "response", id: command.id, status: 502, body: { error: "Machine request failed. Refresh to reconnect.", code: "upstream-unavailable" } });
        }
      }
    }

    function terminal(command: AnyTerminalCommand) {
      if (command.type !== "terminal-open") {
        const upstream = terminals.get(command.streamId);
        if (!upstream) {
          reply({ type: "terminal-closed", streamId: command.streamId, code: 1008 }); return;
        }
        if (command.type === "terminal-close") { upstream.close(1000); return; }
        const text = JSON.stringify(command.message);
        if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount + Buffer.byteLength(text) > MAX_TERMINAL_BUFFERED_BYTES) {
          upstream.terminate(); return;
        }
        upstream.send(text, error => { if (error) upstream.terminate(); }); return;
      }
      if (terminals.size >= MAX_TERMINAL_STREAMS) {
        reply({ type: "response", id: command.id, status: 429, body: { error: "Too many open terminals", code: "busy" } }); return;
      }
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Runner is not listening");
      const path = `/api/sessions/${command.sessionId}/terminal?after=${command.after}&snapshot=${command.snapshot ? 1 : 0}`;
      const upstream = new WebSocket(`ws://127.0.0.1:${address.port}${path}`, {
        headers: { Host: new URL(config.origin).host }, maxPayload: MAX_RESPONSE_BYTES, perMessageDeflate: false, handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      });
      terminals.set(command.id, upstream);
      let opened = false;
      upstream.on("open", () => {
        if (dead || !authorized()) { close(); return; }
        opened = true;
        reply({ type: "response", id: command.id, status: 200, body: { streamId: command.id } });
        const openingAuth = protocolVersion === 2
          ? { remoteCapability: remoteCapability!, clientId: command.clientId }
          : { token: (command as Extract<RemoteTerminalCommand, { type: "terminal-open" }>).token, clientId: command.clientId };
        upstream.send(JSON.stringify(openingAuth), error => { if (error) upstream.terminate(); });
      });
      upstream.on("message", (data, binary) => {
        try {
          if (dead) return;
          if (binary) throw new Error("Invalid terminal output");
          const text = data.toString();
          if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("Invalid terminal output");
          refreshIdle();
          reply({ type: "terminal-event", streamId: command.id, message: object(JSON.parse(text)) });
        } catch { upstream.terminate(); }
      });
      upstream.on("error", () => upstream.terminate());
      upstream.on("close", code => {
        terminals.delete(command.id);
        if (opened) reply({ type: "terminal-closed", streamId: command.id, code });
        else reply({ type: "response", id: command.id, status: 502, body: { error: "Terminal could not connect", code: "terminal-unavailable" } });
      });
    }

    async function forward(request: AnyRequest) {
      const controller = new AbortController(); controllers.add(controller);
      const deadline = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS); deadline.unref();
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Runner is not listening");
        const authorization = authHeaderFor("token" in request ? request.token : undefined);
        const headers: Record<string, string> = { Authorization: authorization, "Content-Type": "application/json" };
        for (const [name, value] of Object.entries(request.headers ?? {})) {
          if (["x-infinite-client", "x-infinite-control", "x-infinite-operation-id"].includes(name.toLowerCase())) headers[name] = value;
        }
        const read = async (path: string) => {
          const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
            method: request.method, headers, redirect: "error", signal: controller.signal,
            body: request.body === undefined ? undefined : JSON.stringify(request.body),
          });
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          if (reader) for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel(); return undefined; }
            chunks.push(chunk.value);
          }
          let body: unknown;
          try { body = bytes ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null; }
          catch { throw new Error("Runner returned a non-JSON response"); }
          return { status: response.status, body };
        };
        const fullTeamList = request.method === "GET" && request.path === "/api/teams";
        const skipFull = fullTeamList && Date.now() - teamListTooLargeAt < TEAM_LIST_RETRY_MS;
        let result = skipFull ? undefined : await read(request.path);
        if (!result && fullTeamList) {
          if (!skipFull) teamListTooLargeAt = Date.now();
          result = await read("/api/teams?view=list");
        }
        if (!result && request.method !== "GET") { reply({ type: "response", id: request.id, status: 502, body: { error: "The machine's response exceeds the remote limit. Delivery may be uncertain. Refresh the session before retrying.", code: "delivery-unknown" } }); return; }
        if (!result) { reply({ type: "response", id: request.id, status: 413, body: { error: "Machine response exceeds the remote limit", code: "response-too-large" } }); return; }
        reply({ type: "response", id: request.id, status: result.status, body: result.body });
      } catch {
        reply({ type: "response", id: request.id, status: 502, body: {
          error: request.method === "GET" ? "Machine request failed. Refresh to reconnect." : "Delivery may be uncertain. Refresh the session before retrying.",
          code: request.method === "GET" ? "upstream-unavailable" : "delivery-unknown",
        } });
      } finally { clearTimeout(deadline); controllers.delete(controller); pending--; activeRequests--; }
    }

    function receive(text: string) {
      try {
        if (dead || refused || text.length > MAX_REQUEST_FRAME) { close(); return; }
        if (enrollmentChannel) {
          enrollmentChannel.receive(text);
          return;
        }
        const frame: unknown = JSON.parse(text);
        if (!channel) {
          if (pendingV2) {
            const state = pendingV2;
            pendingV2 = undefined;
            if (registry && (!registry.refreshIfChanged() || !registry.isHealthy())) {
              state.ephemeralPrivateKey.fill(0);
              state.transcriptHash.fill(0);
              close();
              return;
            }
            const active = registry
              ? registry.findById(state.deviceId)
              : config.devices?.find(device => device.id === state.deviceId);
            if (!active || active.publicKey !== state.devicePublicKey) {
              state.ephemeralPrivateKey.fill(0);
              state.transcriptHash.fill(0);
              refuse(createRefusalV2("device-refused"));
              return;
            }
            if (!admitAuthority(state.deviceId)) {
              state.ephemeralPrivateKey.fill(0);
              state.transcriptHash.fill(0);
              refuse(createRefusalV2("device-refused"));
              return;
            }
            let accepted: ReturnType<typeof acceptClientAuthV2>;
            try {
              accepted = acceptClientAuthV2({
                clientHello: state.hello,
                serverEphemeralPriv: state.ephemeralPrivateKey,
                transcriptHash: state.transcriptHash,
                clientAuth: frame,
                devicePublicKey: state.devicePublicKey,
                crypto: nodeRemoteCrypto,
                beforeOpen: () => {
                  registry?.latchProtocolV2(state.deviceId);
                },
              });
            } catch (error) {
              unregisterAuthority?.();
              unregisterAuthority = undefined;
              peerStamp = undefined;
              throw error;
            } finally {
              state.transcriptHash.fill(0);
            }
            protocolVersion = 2;
            authenticatedDeviceId = state.deviceId;
            authenticatedPublicKey = state.devicePublicKey;
            if (bridge) remoteCapability = bridge.openSession(state.deviceId, 2);
            channel = accepted.channel;
            refreshIdle();
            return;
          }
          const header = object(frame);
          if (header.type === "enroll-subscribe" || header.type === "enroll-send") {
            if (!mailbox) { close(); return; }
            clearTimeout(timeout);
            enrollmentChannel = mailbox.attach(payload => send(payload), close);
            enrollmentChannel.receive(text);
            return;
          }
          if (header.type !== "hello") throw new Error("Invalid remote handshake");
          if (header.version !== 1 && header.version !== 2) {
            refuse(createRefusalV2("unsupported-version"));
            return;
          }
          if (header.version === 1) {
            if (v1Disallowed()) {
              refuse(createRefusalV2("unsupported-version"));
              return;
            }
            const hello = parseClientHello(frame);
            if (hello.machineId !== "" && hello.machineId.toLowerCase() !== normalizedMachineId) throw new Error("Wrong machine");
            if (registry) {
              if (!registry.refreshIfChanged() || !registry.isHealthy()) { close(); return; }
              const match = registry.findV1RemoteMatch(candidate => matchesClientHello(candidate, hello));
              if (match.status === "downgrade-refused") {
                refuse(createRefusalV2("downgrade-refused"));
                return;
              }
              if (match.status === "none") {
                refuse(createRefusal());
                return;
              }
              authenticatedKey = match.key;
              authenticatedDeviceId = match.device.id;
            } else {
              let matchedDevice: Config["tokens"][number] | undefined;
              for (const device of config.tokens) {
                if (device.directOnly) continue;
                const candidate = keyFromHash(device.hash);
                if (!authenticatedKey && matchesClientHello(candidate, hello)) {
                  authenticatedKey = candidate;
                  matchedDevice = device;
                } else {
                  candidate.fill(0);
                }
              }
              if (!authenticatedKey || !matchedDevice) {
                refuse(createRefusal());
                return;
              }
              authenticatedDeviceId = matchedDevice.id;
              admittedDevice = Object.freeze({ id: matchedDevice.id, role: matchedDevice.role, hash: matchedDevice.hash });
            }
            if (!admitAuthority(authenticatedDeviceId)) {
              refuse(createRefusal());
              return;
            }
            protocolVersion = 1;
            const welcome = createServerHello(authenticatedKey, hello, machineId!, randomBytes);
            channel = createCipherChannel(authenticatedKey, hello, welcome, "server", { aead: nodeRemoteAead });
            if (!send(JSON.stringify(welcome))) close();
            else refreshIdle();
            return;
          }
          if (registry && (!registry.refreshIfChanged() || !registry.isHealthy())) { close(); return; }
          const helloV2 = parseClientHelloV2(frame);
          if (helloV2.machineId !== normalizedMachineId) throw new Error("Wrong machine");
          const device = registry
            ? registry.findById(helloV2.deviceId)
            : config.devices?.find(item => item.id === helloV2.deviceId);
          if (!device || !device.publicKey) {
            refuse(createRefusalV2("device-refused"));
            return;
          }
          const created = createServerHelloV2({
            clientHello: helloV2,
            machineId: normalizedMachineId,
            hostPrivateKeySeed: hostKey.privateKeySeed,
            hostPublicKey: hostKey.publicKey,
            devicePublicKey: device.publicKey,
            random: n => randomBytes(n),
            crypto: nodeRemoteCrypto,
          });
          pendingV2 = {
            hello: helloV2,
            ephemeralPrivateKey: created.ephemeralPrivateKey,
            transcriptHash: created.transcriptHash,
            deviceId: device.id,
            devicePublicKey: device.publicKey,
          };
          if (!send(JSON.stringify(created.welcome))) close();
          return;
        }
        const value = object(channel.open(frame));
        if (value.type === "events-open" || value.type === "events-close") {
          if (protocolVersion === 2) {
            const parsedEvents = parseEventsCommandV2(value);
            const idStr = parsedEvents.ok ? parsedEvents.command.id : parsedEvents.id;
            if (!authorized() || Number(idStr) <= lastId) throw new Error("Device revoked or request replayed");
            refreshIdle();
            lastId = Number(idStr);
            if (!parsedEvents.ok) {
              reply({ type: "response", id: idStr, status: 400, body: { code: "invalid-events-subscription", error: parsedEvents.error } });
              return;
            }
            void events(parsedEvents.command).catch(() => close());
            return;
          }
          const parsedEvents = parseEventsCommand(value);
          const idStr = parsedEvents.ok ? parsedEvents.command.id : parsedEvents.id;
          const tokenStr = parsedEvents.ok ? parsedEvents.command.token : parsedEvents.token;
          const suppliedKey = tokenKey(tokenStr);
          const matches = !!authenticatedKey && equalBytes(suppliedKey, authenticatedKey) && authorized();
          suppliedKey.fill(0);
          if (!matches || Number(idStr) <= lastId) throw new Error("Device revoked or request replayed");
          refreshIdle();
          lastId = Number(idStr);
          if (!parsedEvents.ok) {
            reply({ type: "response", id: idStr, status: 400, body: { code: "invalid-events-subscription", error: parsedEvents.error } });
            return;
          }
          void events(parsedEvents.command).catch(() => close());
          return;
        }
        let request: AnyRequest | AnyTerminalCommand;
        if (protocolVersion === 2) {
          request = value.type === "request" ? parseRequestV2(value) : parseTerminalCommandV2(value);
          if (!authorized() || Number(request.id) <= lastId) throw new Error("Device revoked or request replayed");
        } else {
          const v1Req = value.type === "request" ? parseRequest(value) : parseTerminalCommand(value);
          const suppliedKey = tokenKey(v1Req.token);
          const matches = !!authenticatedKey && equalBytes(suppliedKey, authenticatedKey) && authorized();
          suppliedKey.fill(0);
          if (!matches || Number(v1Req.id) <= lastId) throw new Error("Device revoked or request replayed");
          request = v1Req;
        }
        refreshIdle();
        lastId = Number(request.id);
        if (request.type !== "request") { terminal(request); return; }
        if (!allowedPath(request.method, request.path)) {
          reply({ type: "response", id: request.id, status: 403, body: { error: "This endpoint is unavailable through remote machine access", code: "remote-endpoint-denied" } }); return;
        }
        if (request.method === "POST" && request.path.split("?")[0] === "/api/sessions" && request.body && typeof request.body === "object" &&
            ["workspace", "nativeArgs", "localUi"].some(field => field in (request.body as Record<string, unknown>))) {
          reply({ type: "response", id: request.id, status: 403, body: { error: "Native launch options require the paired machine CLI", code: "remote-endpoint-denied" } }); return;
        }
        if (pending >= MAX_PENDING_REQUESTS || activeRequests >= MAX_ACTIVE_REQUESTS) {
          reply({ type: "response", id: request.id, status: 429, body: { error: "Too many pending machine requests", code: "busy" } }); return;
        }
        pending++; activeRequests++;
        void forward(request);
      } catch { close(); }
    }
    return handle;
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url?.split("?")[0] !== "/api/remote") return;
    socket.on("error", () => {});
    const origin = new URL(config.origin);
    const address = server.address();
    const port = address && typeof address !== "string" ? address.port : config.port;
    const allowedHosts = [origin.host, `127.0.0.1:${port}`, `localhost:${port}`];
    if (closed || req.url !== "/api/remote" || !allowedHosts.includes(req.headers.host ?? "") || peers.size >= MAX_CHANNELS) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    sockets.handleUpgrade(req, socket, head, ws => {
      const active = peer((text, onSent) => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + Buffer.byteLength(text) > MAX_BUFFERED_BYTES) return false;
        ws.send(text, error => { if (error) active.close(); else onSent?.(); }); return true;
      }, () => ws.terminate());
      let alive = true;
      const heartbeat = setInterval(() => { if (!alive) active.close(); else { alive = false; ws.ping(); } }, 15000); heartbeat.unref();
      ws.on("pong", () => { alive = true; });
      ws.on("message", (data, binary) => binary ? active.close() : active.receive(data.toString()));
      ws.on("error", active.close);
      ws.on("close", () => { clearInterval(heartbeat); active.close(); });
    });
  };
  server.on("upgrade", upgrade);

  let registrationToken: string | undefined, relayUrl: string | undefined;
  if (config.remote.relay) {
    const { tokenFile, url } = config.remote.relay;
    if (!isAbsolute(tokenFile) || (statSync(tokenFile).mode & 0o077) !== 0) throw new Error("Relay registration token must be an absolute private file");
    registrationToken = readFileSync(tokenFile, "utf8").trim();
    if (!/^[\x21-\x7e]{32,200}$/.test(registrationToken)) throw new Error("Relay registration requires a high-entropy token");
    relayUrl = remoteSocketUrl(url, `/relay/hosts/${machineId}`);
  }

  function startRelay() {
    if (closed || !relayUrl || !registrationToken || relay) return;
    const ws = new WebSocket(relayUrl, { headers: { Authorization: `Bearer ${registrationToken}` }, maxPayload: MAX_REQUEST_FRAME + 1024, perMessageDeflate: false });
    relay = ws;
    let dropped = false, alive = true;
    const drop = () => {
      if (dropped) return;
      dropped = true; clearInterval(heartbeat); clearTimeout(connectTimeout);
      if (relay === ws) relay = undefined;
      for (const active of relayPeers.values()) active.close();
      relayPeers.clear(); ws.terminate();
      if (!closed) {
        retry = setTimeout(startRelay, retryMs + randomBytes(1)[0] * 4); retry.unref();
        retryMs = Math.min(retryMs * 2, 30000);
      }
    };
    const connectTimeout = setTimeout(drop, HANDSHAKE_TIMEOUT_MS); connectTimeout.unref();
    const heartbeat = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN || !alive) { drop(); return; }
      alive = false; ws.ping();
    }, 15000); heartbeat.unref();
    const send = (frame: RelayEnvelope, onSent?: () => void) => {
      const text = JSON.stringify(frame);
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount + Buffer.byteLength(text) > MAX_BUFFERED_BYTES) { drop(); return false; }
      ws.send(text, error => { if (error) drop(); else onSent?.(); }); return true;
    };
    ws.on("open", () => { clearTimeout(connectTimeout); retryMs = 1000; });
    ws.on("pong", () => { alive = true; });
    ws.on("error", drop); ws.on("close", drop);
    ws.on("message", (data, binary) => {
      try {
        if (binary) throw new Error("Invalid relay frame");
        const frame = parseRelayEnvelope(data.toString());
        if (frame.type === "open") {
          if (relayPeers.has(frame.id)) throw new Error("Duplicate relay channel");
          if (peers.size >= MAX_CHANNELS) { send({ type: "close", id: frame.id }); return; }
          const active = peer((text, onSent) => send({ type: "data", id: frame.id, data: text }, onSent), () => {
            relayPeers.delete(frame.id);
            if (!dropped) send({ type: "close", id: frame.id });
          });
          relayPeers.set(frame.id, active);
        } else if (frame.type === "close") relayPeers.get(frame.id)?.close();
        else relayPeers.get(frame.id)?.receive(frame.data);
      } catch { drop(); }
    });
  }
  if (server.listening) startRelay(); else server.once("listening", startRelay);
  function close() {
    if (closed) return;
    closed = true; clearTimeout(retry); server.off("listening", startRelay); server.off("upgrade", upgrade);
    mailbox?.closeAll();
    for (const active of peers) active.close();
    relay?.terminate(); relay = undefined;
    sockets.close();
  }
  server.once("close", close);
  return close;
}
