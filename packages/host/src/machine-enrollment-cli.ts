import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { WebSocket } from "ws";
import {
  computeEnrollmentTranscriptHash,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  ENROLL_STEP_TIMEOUT_MS,
  formatEnrollmentQrUri,
  openEnrollmentFrame,
  sealEnrollmentFrame,
  verifyEnrollmentDeviceProof,
  verifyEnrollmentTargetCommit,
  type CommitEnrollmentRequest,
  type CommitEnrollmentResponse,
  type EnrollmentAbortReason,
  type EnrollmentTicketResponse,
} from "@infinite/remote/enrollment";
import {
  equalBytes,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  HEX_32,
  isValidEd25519PublicKeyHex,
  remoteSocketUrl,
} from "@infinite/remote/protocol";
import { CheckpointSigner } from "./audit/checkpoint.js";
import { SealedDeviceAuditLog } from "./device-audit.js";
import { HostDeviceRegistry } from "./device-registry.js";
import { readHostCliEnrollmentEndpoint } from "./device-routes.js";
import { renderTerminalQr } from "./qr-terminal.js";
import { nodeRemoteCrypto } from "./remote-crypto.js";
import { readHostIdentityKey } from "./remote-host-key.js";
import type { Config, PublicDeviceEntry, Role } from "./types.js";

function defaultPublicKeyFile(privateFile: string): string {
  return privateFile.endsWith(".json") ? `${privateFile.slice(0, -5)}.pub.json` : `${privateFile}.pub.json`;
}

export function runDeviceKeygen(outFile: string, pubOutFile?: string): { publicKey: string; keyFile: string; publicKeyFile: string } {
  const target = resolve(outFile);
  const pubTarget = resolve(pubOutFile ?? defaultPublicKeyFile(target));
  if (existsSync(target)) throw new Error("Device key output already exists");
  if (existsSync(pubTarget)) throw new Error("Device public key output already exists");
  const pair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const createdAt = new Date().toISOString();
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(pubTarget), { recursive: true, mode: 0o700 });
  writeFileSync(
    target,
    JSON.stringify({ version: 2, publicKey: pair.publicKey, privateKeySeed: pair.privateKeySeed, createdAt }, null, 2) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  writeFileSync(
    pubTarget,
    JSON.stringify({ version: 2, publicKey: pair.publicKey, createdAt }, null, 2) + "\n",
    { mode: 0o600, flag: "wx" },
  );
  const result = { publicKey: pair.publicKey, keyFile: target, publicKeyFile: pubTarget };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

function readPublicKeyInput(file: string): string {
  const raw = readFileSync(resolve(file), "utf8").trim();
  if (HEX_32.test(raw)) return raw;
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  if ("privateKeySeed" in parsed || "privateKey" in parsed) {
    throw new Error("Refusing private key file; pass the public-only .pub.json file or a 64-character hex public key");
  }
  if (typeof parsed.publicKey === "string" && HEX_32.test(parsed.publicKey)) return parsed.publicKey;
  throw new Error("Public key file must contain a 64-character lowercase hex Ed25519 public key or public-only JSON with publicKey");
}

export function runDeviceAddPublicKey(params: {
  config: Config;
  key: Buffer;
  role: Role;
  label: string;
  publicKeyFile: string;
}): void {
  const publicKey = readPublicKeyInput(params.publicKeyFile);
  if (!isValidEd25519PublicKeyHex(publicKey, nodeRemoteCrypto)) {
    throw new Error("Invalid or small-order Ed25519 public key");
  }
  const checkpointPublicKey = new CheckpointSigner(params.key).publicKeyHex;
  if (params.config.remote?.checkpointPublicKey && params.config.remote.checkpointPublicKey !== checkpointPublicKey) {
    throw new Error("remote.checkpointPublicKey does not match the host audit signing key");
  }
  const hostKey = params.config.remote?.enabled ? readHostIdentityKey(params.config) : undefined;
  const audit = new SealedDeviceAuditLog(params.config, params.key);
  const registry = new HostDeviceRegistry(params.config, params.key, { audit: event => audit.append(event) });
  const entry: PublicDeviceEntry = {
    id: randomUUID().toLowerCase(),
    label: params.label,
    role: params.role,
    publicKey,
    minProtocolVersion: 2,
    createdAt: new Date().toISOString(),
    enrolledVia: "cli",
  };
  registry.enrollDevice(entry, { kind: "host-cli", id: "host-cli" });
  console.log(JSON.stringify({
    deviceId: entry.id,
    machineId: params.config.machine!.id,
    ...(hostKey ? { hostPublicKey: hostKey.publicKey } : {}),
    ...(checkpointPublicKey ? { checkpointPublicKey } : {}),
    role: entry.role,
    label: entry.label,
    minProtocolVersion: 2,
  }, null, 2));
}

export function runDeviceList(config: Config, key: Buffer): void {
  const registry = new HostDeviceRegistry(config, key);
  if (!registry.isHealthy()) throw new Error("Device registry failed integrity validation");
  const devices = registry.listActive().map(device => ({
    id: device.id,
    label: device.label,
    role: device.role,
    minProtocolVersion: device.minProtocolVersion ?? 1,
    hasPublicKey: Boolean(device.publicKey),
    hasLegacyHash: Boolean(device.hash),
    directOnly: Boolean(device.directOnly),
    ...(device.enrolledVia ? { enrolledVia: device.enrolledVia } : {}),
  }));
  console.log(JSON.stringify({ devices }, null, 2));
}

export function runDeviceScrubV1(
  config: Config,
  key: Buffer,
  writeConfigFile: (next: Config) => void,
): void {
  const registry = new HostDeviceRegistry(config, key);
  if (!registry.isHealthy()) throw new Error("Device registry failed integrity validation");
  const active = registry.listActive();
  const promoted: PublicDeviceEntry[] = [...(config.devices ?? [])];
  const remainingTokens = [];
  let scrubbed = 0;
  for (const token of config.tokens) {
    const resolved = active.find(device => device.id === token.id);
    if (!token.directOnly && resolved && resolved.minProtocolVersion === 2 && resolved.publicKey) {
      if (!promoted.some(device => device.id === resolved.id)) {
        promoted.push({
          id: resolved.id,
          label: resolved.label,
          role: resolved.role,
          publicKey: resolved.publicKey,
          minProtocolVersion: 2,
          createdAt: resolved.createdAt ?? new Date().toISOString(),
          enrolledVia: "v1-upgrade",
        });
      }
      scrubbed++;
    } else {
      remainingTokens.push(token);
    }
  }
  const hasOwner = remainingTokens.some(t => t.role === "owner") || promoted.some(d => d.role === "owner");
  if (!hasOwner) {
    for (const owner of active.filter(device => device.role === "owner" && device.publicKey)) {
      if (!promoted.some(device => device.id === owner.id)) {
        promoted.push({
          id: owner.id,
          label: owner.label,
          role: "owner",
          publicKey: owner.publicKey!,
          minProtocolVersion: 2,
          createdAt: owner.createdAt ?? new Date().toISOString(),
          enrolledVia: owner.enrolledVia ?? "cli",
        });
      }
    }
  }
  const next: Config = { ...config, tokens: remainingTokens, ...(promoted.length ? { devices: promoted } : {}) };
  writeConfigFile(next);
  console.log(JSON.stringify({ scrubbed, remainingLegacyTokens: remainingTokens.length, devices: promoted.length }, null, 2));
}

class HostCliIpcHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function callHostCliIpc<T>(
  ipc: { origin: string; token: string },
  path: string,
  body?: unknown,
  method: "GET" | "POST" = "POST",
): Promise<T> {
  const response = await fetch(`${ipc.origin}${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `InfiniteHostCli ${ipc.token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await response.json().catch(() => ({})) as { error?: string; code?: string } & T;
  if (!response.ok) {
    throw new HostCliIpcHttpError(
      response.status,
      payload.error ?? `Host CLI enrollment IPC failed (HTTP ${response.status})`,
      typeof payload.code === "string" ? payload.code : undefined,
    );
  }
  return payload;
}

export async function runDeviceEnrollInteractive(params: {
  config: Config;
  key: Buffer;
  role: Role;
  label: string;
  publicOrigin?: string;
  stepTimeoutMs?: number;
  onQr?: (info: { qrUri: string; qrMatrix: string; ticket: EnrollmentTicketResponse }) => void;
  promptApproval?: (info: { sasCode: string; role: Role; label: string }, signal: AbortSignal) => Promise<boolean>;
}): Promise<{ deviceId: string; ticketId: string; sasCode: string }> {
  if (!params.config.remote?.enabled) {
    throw new Error("Enable remote access before starting an enrollment ceremony");
  }
  const ipc = readHostCliEnrollmentEndpoint(params.config);
  const stepTimeoutMs = params.stepTimeoutMs ?? ENROLL_STEP_TIMEOUT_MS;
  const sessionSecretBytes = randomBytes(32);
  const sessionSecret = sessionSecretBytes.toString("hex");
  const eph = generateX25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const ephPriv = Buffer.from(eph.privateKey, "hex");
  const sessionId = deriveEnrollmentSessionId(sessionSecret, nodeRemoteCrypto);
  const ticket = await callHostCliIpc<EnrollmentTicketResponse>(ipc, "/api/internal/host-cli/enrollments", {
    requestId: randomUUID().toLowerCase(),
    role: params.role,
    label: params.label,
    sessionId,
    authorizerEphemeralPub: eph.publicKey,
  });
  const expiresAtMs = Date.parse(ticket.expiresAt);
  const remainingMs = () => Math.max(0, expiresAtMs - Date.now());
  const qrUri = formatEnrollmentQrUri({
    authorizerEphemeralPub: eph.publicKey,
    sessionSecret,
    url: params.publicOrigin ?? ticket.connectOrigin,
    machineId: ticket.machineId,
    relayed: ticket.relayed,
  });
  const qrMatrix = renderTerminalQr(qrUri);
  const wsUrl = remoteSocketUrl(ipc.origin, "/api/remote");
  const socket = new WebSocket(wsUrl);
  let rl: ReturnType<typeof createInterface> | undefined;
  let enrollPairKey: Uint8Array | undefined;
  let settled = false;

  const abortOnHost = async (reason: EnrollmentAbortReason) => {
    if (settled) return;
    settled = true;
    await callHostCliIpc(ipc, `/api/internal/host-cli/enrollments/${ticket.ticketId}/abort`, { reason }).catch(() => {});
  };

  try {
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const wait = Math.min(stepTimeoutMs, remainingMs());
      if (wait <= 0) {
        rejectOpen(new Error("Enrollment ticket expired"));
        return;
      }
      const timer = setTimeout(() => rejectOpen(new Error("Timed out connecting to running host mailbox")), wait);
      socket.once("open", () => { clearTimeout(timer); resolveOpen(); });
      socket.once("error", error => { clearTimeout(timer); rejectOpen(error); });
      socket.once("close", () => { clearTimeout(timer); rejectOpen(new Error("Host enrollment mailbox closed")); });
    });
    socket.send(JSON.stringify({
      type: "enroll-subscribe",
      version: 1,
      sessionId,
      subscriberPub: eph.publicKey,
    }));
    if (params.onQr) {
      params.onQr({ qrUri, qrMatrix, ticket });
    } else {
      console.log(`${qrMatrix}\n\nPairing URI (expires ${ticket.expiresAt}):\n${qrUri}`);
    }
    const waitFrame = () => new Promise<string>((resolveMsg, rejectMsg) => {
      const wait = Math.min(stepTimeoutMs, remainingMs());
      if (wait <= 0) {
        rejectMsg(new Error("Enrollment ticket expired"));
        return;
      }
      const cleanup = () => {
        clearTimeout(timer);
        socket.off("message", onMessage);
        socket.off("close", onClose);
        socket.off("error", onError);
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectMsg(new Error("Enrollment timed out waiting for candidate device"));
      }, wait);
      const onMessage = (data: WebSocket.RawData) => {
        cleanup();
        resolveMsg(data.toString());
      };
      const onClose = () => {
        cleanup();
        rejectMsg(new Error("Enrollment socket closed before completion"));
      };
      const onError = (error: Error) => {
        cleanup();
        rejectMsg(error);
      };
      socket.once("message", onMessage);
      socket.once("close", onClose);
      socket.once("error", onError);
    });

    const offerRaw = await waitFrame();
    const offerWire = JSON.parse(offerRaw) as { senderPub: string };
    const targetEphemeralPub = offerWire.senderPub;
    const keys = deriveEnrollmentKeys({
      sessionSecret,
      ownEphemeralPriv: new Uint8Array(ephPriv),
      peerEphemeralPub: targetEphemeralPub,
      crypto: nodeRemoteCrypto,
    });
    keys.enrollShared.fill(0);
    enrollPairKey = keys.enrollPairKey;
    const openedOffer = openEnrollmentFrame({ enrollPairKey, frame: offerWire, crypto: nodeRemoteCrypto });
    if (openedOffer.message.type !== "offer") {
      await abortOnHost("protocol_error");
      throw new Error("Unexpected enrollment message");
    }
    if (
      !equalBytes(Buffer.from(openedOffer.message.sessionId, "hex"), Buffer.from(sessionId, "hex"))
      || !verifyEnrollmentDeviceProof({
        devicePublicKey: openedOffer.message.devicePublicKey,
        sessionId,
        authorizerEphemeralPub: eph.publicKey,
        targetEphemeralPub,
        deviceProofSig: openedOffer.message.deviceProofSig,
        crypto: nodeRemoteCrypto,
      })
    ) {
      await abortOnHost("protocol_error");
      throw new Error("Invalid candidate device proof");
    }
    const transcriptHash = computeEnrollmentTranscriptHash({
      sessionId,
      authorizerEphemeralPub: eph.publicKey,
      targetEphemeralPub,
      devicePublicKey: openedOffer.message.devicePublicKey,
      sasInput: keys.sasInput,
      sessionSecret,
      crypto: nodeRemoteCrypto,
    });
    keys.sasInput.fill(0);

    const promptAbort = new AbortController();
    const promptWait = remainingMs();
    if (promptWait <= 0) {
      await abortOnHost("timeout");
      throw new Error("Enrollment ticket expired before approval");
    }
    const promptTimer = setTimeout(() => promptAbort.abort(new Error("Enrollment expired during approval prompt")), promptWait);
    const onSocketClosedDuringPrompt = () => promptAbort.abort(new Error("Enrollment connection closed during approval prompt"));
    socket.once("close", onSocketClosedDuringPrompt);
    let approved = false;
    try {
      if (params.promptApproval) {
        approved = await params.promptApproval({ sasCode: keys.sasCode, role: ticket.role, label: ticket.label }, promptAbort.signal);
      } else {
        rl = createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await rl.question(
          `Approve enrollment of ${ticket.role} "${ticket.label}" showing SAS ${keys.sasCode}? [y/N] `,
          { signal: promptAbort.signal },
        )).trim().toLowerCase();
        approved = answer === "y" || answer === "yes";
      }
    } finally {
      clearTimeout(promptTimer);
      socket.off("close", onSocketClosedDuringPrompt);
    }

    if (!approved) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(sealEnrollmentFrame({
          enrollPairKey,
          sessionId,
          senderPub: eph.publicKey,
          recipientPub: targetEphemeralPub,
          payload: { type: "abort", reason: "user_denied" },
          random: n => randomBytes(n),
          crypto: nodeRemoteCrypto,
        })));
      }
      await abortOnHost("user_denied");
      throw new Error("Enrollment denied");
    }

    socket.send(JSON.stringify(sealEnrollmentFrame({
      enrollPairKey,
      sessionId,
      senderPub: eph.publicKey,
      recipientPub: targetEphemeralPub,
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
    const confirmRaw = await waitFrame();
    const openedConfirm = openEnrollmentFrame({ enrollPairKey, frame: JSON.parse(confirmRaw), crypto: nodeRemoteCrypto });
    if (openedConfirm.message.type === "abort") {
      await abortOnHost(openedConfirm.message.reason);
      throw new Error(`Candidate device aborted enrollment (${openedConfirm.message.reason})`);
    }
    if (openedConfirm.message.type !== "target-confirm") {
      await abortOnHost("protocol_error");
      throw new Error("Unexpected enrollment confirmation");
    }
    if (
      !equalBytes(Buffer.from(openedConfirm.message.transcriptHash, "hex"), Buffer.from(transcriptHash, "hex"))
      || !verifyEnrollmentTargetCommit({
        devicePublicKey: openedOffer.message.devicePublicKey,
        ticketId: ticket.ticketId,
        machineId: ticket.machineId,
        hostPublicKey: ticket.hostPublicKey,
        deviceId: ticket.deviceId,
        role: ticket.role,
        transcriptHash,
        targetCommitSig: openedConfirm.message.targetCommitSig,
        crypto: nodeRemoteCrypto,
      })
    ) {
      await abortOnHost("protocol_error");
      throw new Error("Target commit verification failed");
    }
    const commitReq: CommitEnrollmentRequest = {
      requestId: randomUUID().toLowerCase(),
      sessionId,
      deviceId: ticket.deviceId,
      devicePublicKey: openedOffer.message.devicePublicKey,
      transcriptHash,
      targetCommitSig: openedConfirm.message.targetCommitSig,
    };
    let committed: CommitEnrollmentResponse;
    let commitAttempted = false;
    try {
      commitAttempted = true;
      committed = await callHostCliIpc<CommitEnrollmentResponse>(
        ipc,
        `/api/internal/host-cli/enrollments/${ticket.ticketId}/commit`,
        commitReq,
      );
    } catch (error) {
      if (error instanceof HostCliIpcHttpError && error.status >= 400 && error.status < 500) {
        settled = true;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(sealEnrollmentFrame({
            enrollPairKey,
            sessionId,
            senderPub: eph.publicKey,
            recipientPub: targetEphemeralPub,
            payload: { type: "complete", success: false },
            random: n => randomBytes(n),
            crypto: nodeRemoteCrypto,
          })));
        }
        throw error;
      }
      const reconciled = await callHostCliIpc<{ state: string; deviceId: string }>(
        ipc,
        `/api/internal/host-cli/enrollments/${ticket.ticketId}`,
        undefined,
        "GET",
      ).catch(() => undefined);
      if (reconciled?.state === "committed") {
        committed = { committed: true, deviceId: reconciled.deviceId };
      } else {
        try {
          committed = await callHostCliIpc<CommitEnrollmentResponse>(
            ipc,
            `/api/internal/host-cli/enrollments/${ticket.ticketId}/commit`,
            commitReq,
          );
        } catch (retryError) {
          if (commitAttempted) settled = true;
          throw retryError;
        }
      }
    }
    settled = true;
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(sealEnrollmentFrame({
        enrollPairKey,
        sessionId,
        senderPub: eph.publicKey,
        recipientPub: targetEphemeralPub,
        payload: { type: "complete", success: true, deviceId: committed.deviceId },
        random: n => randomBytes(n),
        crypto: nodeRemoteCrypto,
      })));
    }
    console.log(`Enrolled ${ticket.label} (${ticket.role}) as ${committed.deviceId}.`);
    return { deviceId: committed.deviceId, ticketId: ticket.ticketId, sasCode: keys.sasCode };
  } catch (error) {
    if (!settled) await abortOnHost("timeout");
    throw error;
  } finally {
    rl?.close();
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      setTimeout(() => { try { socket.close(); } catch {} }, 50).unref();
    }
    sessionSecretBytes.fill(0);
    ephPriv.fill(0);
    enrollPairKey?.fill(0);
  }
}
