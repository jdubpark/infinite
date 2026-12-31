import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import {
  computeEnrollmentTranscriptHash,
  createRemoteClient,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  formatEnrollmentQrUri,
  openEnrollmentFrame,
  parseEnrollmentQrUri,
  sealEnrollmentFrame,
  signEnrollmentDeviceProof,
  signEnrollmentTargetCommit,
  verifyEnrollmentDeviceProof,
  verifyEnrollmentHostGrant,
  verifyEnrollmentTargetCommit,
  type EnrollmentTicketResponse,
  type RemoteAuthV2,
  type RemoteClient,
} from "@infinite/remote";
import {
  equalBytes,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  MAX_FRAME_BYTES,
  MAX_RESPONSE_BYTES,
  remoteSocketUrl,
  signUpgradeV2,
} from "@infinite/remote/protocol";
import { connectRemoteAccess } from "../packages/host/src/remote-access.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import { hashToken } from "../packages/host/src/config.js";
import { nodeRemoteCrypto } from "../packages/host/src/remote-crypto.js";
import type { Config, Role } from "../packages/host/src/types.js";
import { inProcessHost, waitFor } from "./helpers.js";

export async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function wireProxy(origin: string) {
  const server = createServer();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES + 1024 });
  const live = new Set<WebSocket>();
  const frames: string[] = [];
  let corruptNext = false, corruptWelcome = false, dropResponse = false;
  let lastRequest = "", lastUpstream: WebSocket | undefined;
  server.on("upgrade", (req, socket, head) => sockets.handleUpgrade(req, socket, head, downstream => {
    const upstream = new WebSocket(origin.replace("http:", "ws:") + req.url);
    lastUpstream = upstream; live.add(upstream); live.add(downstream);
    const queue: string[] = [];
    upstream.on("open", () => { for (const text of queue) upstream.send(text); queue.length = 0; });
    downstream.on("message", data => {
      let text = data.toString(); frames.push(text);
      const frame = JSON.parse(text);
      if (frame.type === "ciphertext") {
        lastRequest = text;
        if (corruptNext) {
          corruptNext = false;
          frame.data = (frame.data[0] === "0" ? "1" : "0") + frame.data.slice(1);
          text = JSON.stringify(frame);
        }
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text); else queue.push(text);
    });
    upstream.on("message", data => {
      let text = data.toString(); frames.push(text);
      const frame = JSON.parse(text);
      if (corruptWelcome && frame.type === "welcome") {
        corruptWelcome = false;
        if (typeof frame.proof === "string") frame.proof = (frame.proof[0] === "0" ? "1" : "0") + frame.proof.slice(1);
        else if (typeof frame.serverSig === "string") frame.serverSig = (frame.serverSig[0] === "0" ? "1" : "0") + frame.serverSig.slice(1);
        text = JSON.stringify(frame);
      }
      if (dropResponse && JSON.parse(text).type === "ciphertext") {
        dropResponse = false; downstream.terminate(); upstream.terminate(); return;
      }
      if (downstream.readyState === WebSocket.OPEN) downstream.send(text);
    });
    const close = () => { live.delete(upstream); live.delete(downstream); upstream.terminate(); downstream.terminate(); };
    upstream.on("error", close); upstream.on("close", close);
    downstream.on("error", close); downstream.on("close", close);
  }));
  return {
    url: await listen(server), frames,
    clearFrames: () => { frames.length = 0; },
    corrupt: () => { corruptNext = true; },
    forgeWelcome: () => { corruptWelcome = true; },
    loseResponse: () => { dropResponse = true; },
    replay: async () => {
      const upstream = lastUpstream!;
      const closed = new Promise<void>(resolve => upstream.once("close", () => resolve()));
      upstream.send(lastRequest); await closed;
    },
    close: () => { for (const socket of live) socket.terminate(); sockets.close(); server.closeAllConnections(); server.close(); },
  };
}

export async function httpRunner(answer?: (request: { path: string; body: unknown }) => unknown,
  registration?: { machineId: string; relay: { url: string; tokenFile: string } }) {
  const token = randomBytes(32).toString("base64url"), machineId = registration?.machineId ?? randomUUID();
  const requests: { path: string; authorization?: string; body: unknown }[] = [];
  let oversized = false;
  let holdNextResponse: ((release: () => void) => void) | undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8"); req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const request = { path: req.url!, authorization: req.headers.authorization, body: body ? JSON.parse(body) : null };
      requests.push(request);
      res.setHeader("Content-Type", "application/json");
      const reply = (answered: unknown) => {
        let response = answered !== undefined
          ? JSON.stringify(answered)
          : JSON.stringify({ count: requests.length, method: req.method, path: req.url });
        if (oversized) { oversized = false; response = JSON.stringify({ value: "x".repeat(MAX_RESPONSE_BYTES) }); }
        if (holdNextResponse) {
          const held = holdNextResponse; holdNextResponse = undefined;
          held(() => res.end(response));
        } else res.end(response);
      };
      const replyError = (error: unknown) => {
        const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
        const message = error instanceof Error ? error.message : String(error);
        res.statusCode = status;
        res.end(JSON.stringify({ error: message }));
      };
      try {
        const answered = answer?.(request);
        if (answered instanceof Promise) void answered.then(reply, replyError);
        else reply(answered);
      } catch (error) {
        replyError(error);
      }
    });
  });
  const config = {
    origin: "http://127.0.0.1", port: 0, environment: "local", machine: { id: machineId, label: "Test runner" }, remote: { enabled: true, relay: registration?.relay },
    tokens: [{ id: "test-owner", label: "Test owner", role: "owner", hash: hashToken(token) }],
  } as Config;
  const closeRemote = connectRemoteAccess(server, config), url = await listen(server);
  return {
    token, machineId, requests, config, url,
    holdNext: () => new Promise<() => void>(resolve => { holdNextResponse = resolve; }),
    oversized: () => { oversized = true; },
    close: () => { closeRemote(); server.closeAllConnections(); server.close(); },
  };
}

export async function startRelayedV2Host(options?: { checkpointPublicKey?: string }) {
  const privateFiles = mkdtempSync(join(tmpdir(), "infinite-v2-relay-"));
  const machineId = randomUUID().toLowerCase();
  const registration = randomBytes(32).toString("base64url");
  const tokenFile = join(privateFiles, "registration.key");
  writeFileSync(tokenFile, registration, { mode: 0o600 });
  const relay = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registration) }] });
  const relayUrl = await listen(relay.server);
  const proxy = await wireProxy(relayUrl);
  const ownerId = randomUUID().toLowerCase();
  const controllerId = randomUUID().toLowerCase();
  const viewerId = randomUUID().toLowerCase();
  let host: Awaited<ReturnType<typeof inProcessHost>>;
  try {
    host = await inProcessHost({
      configure(config) {
        config.machine = { id: machineId, label: "Relayed v2 machine" };
        config.remote = {
          enabled: true,
          ...(options?.checkpointPublicKey ? { checkpointPublicKey: options.checkpointPublicKey } : {}),
          relay: { url: relayUrl, tokenFile },
        };
        const byRole = Object.fromEntries(config.tokens.map(entry => [entry.role, entry]));
        config.tokens = [
          { ...byRole.owner!, id: ownerId },
          { ...byRole.controller!, id: controllerId },
          { ...byRole.viewer!, id: viewerId },
        ];
      },
    });
  } catch (error) {
    proxy.close();
    relay.close();
    rmSync(privateFiles, { recursive: true, force: true });
    throw error;
  }
  const hostPublicKey = host.hostKey!.publicKey;
  const upgradeRole = async (role: Role): Promise<RemoteAuthV2> => {
    const deviceId = role === "owner" ? ownerId : role === "controller" ? controllerId : viewerId;
    const v1 = createRemoteClient({ url: proxy.url, token: host.tokens[role], relay: { machineId } });
    try {
      await waitFor(() => v1.request<{ role: string }>("/me").catch(() => null), value => value?.role === role);
      const pair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
      const requestId = randomUUID().toLowerCase();
      const signature = signUpgradeV2({
        machineId,
        deviceId,
        publicKey: pair.publicKey,
        requestId,
        privateKeySeed: pair.privateKeySeed,
        crypto: nodeRemoteCrypto,
      });
      const upgraded = await v1.request<{
        deviceId: string;
        machineId: string;
        hostPublicKey: string;
        checkpointPublicKey?: string;
        minProtocolVersion: 1 | 2;
      }>("/devices/self/upgrade-v2", {
        method: "POST",
        body: { requestId, publicKey: pair.publicKey, signature },
      });
      return {
        version: 2,
        deviceId: upgraded.deviceId,
        privateKeySeed: pair.privateKeySeed,
        publicKey: pair.publicKey,
        hostPublicKey: upgraded.hostPublicKey,
        ...(upgraded.checkpointPublicKey ? { checkpointPublicKey: upgraded.checkpointPublicKey } : {}),
      };
    } finally {
      v1.close();
    }
  };
  return {
    host,
    relay,
    relayUrl,
    proxy,
    machineId,
    hostPublicKey,
    registration,
    ids: { owner: ownerId, controller: controllerId, viewer: viewerId },
    upgradeRole,
    stop: async () => {
      await host.stop();
      proxy.close();
      relay.close();
      rmSync(privateFiles, { recursive: true, force: true });
    },
  };
}

export async function runEnrollmentOverSocket(params: {
  authorizerClient: RemoteClient;
  socketBaseUrl: string;
  machineId: string;
  relayed: boolean;
  role: Role;
  label: string;
  dropComplete?: boolean;
}): Promise<{
  ticket: EnrollmentTicketResponse;
  auth: RemoteAuthV2;
  sasCode: string;
  sessionId: string;
  sessionSecret: string;
  commitPayload: {
    requestId: string;
    sessionId: string;
    deviceId: string;
    devicePublicKey: string;
    transcriptHash: string;
    targetCommitSig: string;
  };
}> {
  const sessionSecret = randomBytes(32).toString("hex");
  const sessionId = deriveEnrollmentSessionId(sessionSecret, nodeRemoteCrypto);
  const authEph = generateX25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const targetEph = generateX25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const targetKeys = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const ticket = await params.authorizerClient.request<EnrollmentTicketResponse>("/devices/enrollments", {
    method: "POST",
    body: {
      requestId: randomUUID().toLowerCase(),
      role: params.role,
      label: params.label,
      sessionId,
      authorizerEphemeralPub: authEph.publicKey,
    },
  });
  const qrUri = formatEnrollmentQrUri({
    authorizerEphemeralPub: authEph.publicKey,
    sessionSecret,
    url: params.socketBaseUrl,
    machineId: params.machineId,
    relayed: params.relayed,
  });
  const parsedQr = parseEnrollmentQrUri(qrUri);
  const endpoint = remoteSocketUrl(parsedQr.url, parsedQr.relayed ? `/relay/clients/${parsedQr.machineId}` : "/api/remote");
  const openWs = () => new Promise<WebSocket>((resolveWs, rejectWs) => {
    const ws = new WebSocket(endpoint);
    ws.once("open", () => resolveWs(ws));
    ws.once("error", rejectWs);
  });
  const waitMsg = (ws: WebSocket, timeoutMs = 10_000) => new Promise<string>((resolveMsg, rejectMsg) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      ws.off("error", onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      rejectMsg(new Error("Timed out waiting for enrollment mailbox frame"));
    }, timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      cleanup();
      resolveMsg(data.toString());
    };
    const onClose = () => {
      cleanup();
      rejectMsg(new Error("Enrollment socket closed before expected frame arrived"));
    };
    const onError = (error: Error) => {
      cleanup();
      rejectMsg(error);
    };
    ws.once("message", onMessage);
    ws.once("close", onClose);
    ws.once("error", onError);
  });
  const authWs = await openWs();
  const targetWs = await openWs();
  try {
    authWs.send(JSON.stringify({ type: "enroll-subscribe", version: 1, sessionId, subscriberPub: authEph.publicKey }));
    targetWs.send(JSON.stringify({ type: "enroll-subscribe", version: 1, sessionId, subscriberPub: targetEph.publicKey }));
    const targetDerived = deriveEnrollmentKeys({
      sessionSecret,
      ownEphemeralPriv: Buffer.from(targetEph.privateKey, "hex"),
      peerEphemeralPub: parsedQr.authorizerEphemeralPub,
      crypto: nodeRemoteCrypto,
    });
    const offerPromise = waitMsg(authWs);
    targetWs.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey: targetDerived.enrollPairKey,
      sessionId,
      senderPub: targetEph.publicKey,
      recipientPub: parsedQr.authorizerEphemeralPub,
      payload: {
        type: "offer",
        version: 1,
        sessionId,
        devicePublicKey: targetKeys.publicKey,
        deviceProofSig: signEnrollmentDeviceProof({
          devicePrivateKeySeed: targetKeys.privateKeySeed,
          sessionId,
          authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
          targetEphemeralPub: targetEph.publicKey,
          devicePublicKey: targetKeys.publicKey,
          crypto: nodeRemoteCrypto,
        }),
      },
      random: n => randomBytes(n),
      crypto: nodeRemoteCrypto,
    })));
    const offerWire = JSON.parse(await offerPromise) as { senderPub: string };
    const authDerived = deriveEnrollmentKeys({
      sessionSecret,
      ownEphemeralPriv: Buffer.from(authEph.privateKey, "hex"),
      peerEphemeralPub: offerWire.senderPub,
      crypto: nodeRemoteCrypto,
    });
    const openedOffer = openEnrollmentFrame({ enrollPairKey: authDerived.enrollPairKey, frame: offerWire, crypto: nodeRemoteCrypto });
    if (openedOffer.message.type !== "offer") throw new Error("Expected offer");
    if (!verifyEnrollmentDeviceProof({
      devicePublicKey: openedOffer.message.devicePublicKey,
      sessionId,
      authorizerEphemeralPub: authEph.publicKey,
      targetEphemeralPub: offerWire.senderPub,
      deviceProofSig: openedOffer.message.deviceProofSig,
      crypto: nodeRemoteCrypto,
    })) throw new Error("Invalid offer proof");
    const transcriptHash = computeEnrollmentTranscriptHash({
      sessionId,
      authorizerEphemeralPub: authEph.publicKey,
      targetEphemeralPub: offerWire.senderPub,
      devicePublicKey: openedOffer.message.devicePublicKey,
      sasInput: authDerived.sasInput,
      sessionSecret,
      crypto: nodeRemoteCrypto,
    });
    const confirmPromise = waitMsg(targetWs);
    authWs.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey: authDerived.enrollPairKey,
      sessionId,
      senderPub: authEph.publicKey,
      recipientPub: offerWire.senderPub,
      payload: {
        type: "sas-confirm",
        transcriptHash,
        grant: {
          ticketId: ticket.ticketId,
          deviceId: ticket.deviceId,
          machineId: ticket.machineId,
          machineLabel: ticket.machineLabel,
          hostPublicKey: ticket.hostPublicKey,
          ...(ticket.checkpointPublicKey ? { checkpointPublicKey: ticket.checkpointPublicKey } : {}),
          role: ticket.role,
          label: ticket.label,
          expiresAt: ticket.expiresAt,
          hostGrantSig: ticket.hostGrantSig,
        },
      },
      random: n => randomBytes(n),
      crypto: nodeRemoteCrypto,
    })));
    const openedConfirm = openEnrollmentFrame({ enrollPairKey: targetDerived.enrollPairKey, frame: JSON.parse(await confirmPromise), crypto: nodeRemoteCrypto });
    if (openedConfirm.message.type !== "sas-confirm") throw new Error("Expected sas-confirm");
    const targetTranscript = computeEnrollmentTranscriptHash({
      sessionId,
      authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
      targetEphemeralPub: targetEph.publicKey,
      devicePublicKey: targetKeys.publicKey,
      sasInput: targetDerived.sasInput,
      sessionSecret,
      crypto: nodeRemoteCrypto,
    });
    if (!equalBytes(Buffer.from(openedConfirm.message.transcriptHash, "hex"), Buffer.from(targetTranscript, "hex"))) {
      throw new Error("Transcript mismatch");
    }
    if (!verifyEnrollmentHostGrant({
      hostPublicKey: openedConfirm.message.grant.hostPublicKey,
      ticketId: openedConfirm.message.grant.ticketId,
      deviceId: openedConfirm.message.grant.deviceId,
      machineId: openedConfirm.message.grant.machineId,
      ...(openedConfirm.message.grant.checkpointPublicKey ? { checkpointPublicKey: openedConfirm.message.grant.checkpointPublicKey } : {}),
      role: openedConfirm.message.grant.role,
      label: openedConfirm.message.grant.label,
      sessionId,
      authorizerEphemeralPub: parsedQr.authorizerEphemeralPub,
      expiresAt: openedConfirm.message.grant.expiresAt,
      hostGrantSig: openedConfirm.message.grant.hostGrantSig,
      crypto: nodeRemoteCrypto,
    })) throw new Error("Invalid host grant");
    const targetCommitSig = signEnrollmentTargetCommit({
      devicePrivateKeySeed: targetKeys.privateKeySeed,
      ticketId: openedConfirm.message.grant.ticketId,
      machineId: openedConfirm.message.grant.machineId,
      hostPublicKey: openedConfirm.message.grant.hostPublicKey,
      deviceId: openedConfirm.message.grant.deviceId,
      role: openedConfirm.message.grant.role,
      transcriptHash: targetTranscript,
      crypto: nodeRemoteCrypto,
    });
    const targetConfirmPromise = waitMsg(authWs);
    targetWs.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey: targetDerived.enrollPairKey,
      sessionId,
      senderPub: targetEph.publicKey,
      recipientPub: parsedQr.authorizerEphemeralPub,
      payload: { type: "target-confirm", transcriptHash: targetTranscript, targetCommitSig },
      random: n => randomBytes(n),
      crypto: nodeRemoteCrypto,
    })));
    const openedTargetConfirm = openEnrollmentFrame({ enrollPairKey: authDerived.enrollPairKey, frame: JSON.parse(await targetConfirmPromise), crypto: nodeRemoteCrypto });
    if (openedTargetConfirm.message.type !== "target-confirm") throw new Error("Expected target-confirm");
    if (!verifyEnrollmentTargetCommit({
      devicePublicKey: openedOffer.message.devicePublicKey,
      ticketId: ticket.ticketId,
      machineId: ticket.machineId,
      hostPublicKey: ticket.hostPublicKey,
      deviceId: ticket.deviceId,
      role: ticket.role,
      transcriptHash,
      targetCommitSig: openedTargetConfirm.message.targetCommitSig,
      crypto: nodeRemoteCrypto,
    })) throw new Error("Invalid targetCommitSig");
    const commitPayload = {
      requestId: randomUUID().toLowerCase(),
      sessionId,
      deviceId: ticket.deviceId,
      devicePublicKey: openedOffer.message.devicePublicKey,
      transcriptHash,
      targetCommitSig: openedTargetConfirm.message.targetCommitSig,
    };
    await params.authorizerClient.request(`/devices/enrollments/${ticket.ticketId}/commit`, {
      method: "POST",
      body: commitPayload,
    });
    if (!params.dropComplete) {
      const completePromise = waitMsg(targetWs);
      authWs.send(JSON.stringify(sealEnrollmentFrame({
        enrollPairKey: authDerived.enrollPairKey,
        sessionId,
        senderPub: authEph.publicKey,
        recipientPub: offerWire.senderPub,
        payload: { type: "complete", success: true, deviceId: ticket.deviceId },
        random: n => randomBytes(n),
        crypto: nodeRemoteCrypto,
      })));
      const openedComplete = openEnrollmentFrame({ enrollPairKey: targetDerived.enrollPairKey, frame: JSON.parse(await completePromise), crypto: nodeRemoteCrypto });
      if (openedComplete.message.type !== "complete" || !openedComplete.message.success) throw new Error("Expected complete");
    }
    return {
      ticket,
      auth: {
        version: 2,
        deviceId: ticket.deviceId,
        privateKeySeed: targetKeys.privateKeySeed,
        publicKey: targetKeys.publicKey,
        hostPublicKey: ticket.hostPublicKey,
        ...(ticket.checkpointPublicKey ? { checkpointPublicKey: ticket.checkpointPublicKey } : {}),
      },
      sasCode: authDerived.sasCode,
      sessionId,
      sessionSecret,
      commitPayload,
    };
  } finally {
    authWs.close();
    targetWs.close();
  }
}
