import * as Crypto from "expo-crypto";
import {
  computeEnrollmentTranscriptHash,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  ENROLL_SESSION_TIMEOUT_MS,
  ENROLL_STEP_TIMEOUT_MS,
  openEnrollmentFrame,
  parseEnrollmentQrUri,
  sealEnrollmentFrame,
  signEnrollmentDeviceProof,
  signEnrollmentTargetCommit,
  verifyEnrollmentHostGrant,
  type EnrollmentGrant,
  type EnrollmentQrPayload,
  type RemoteAccessToken,
  type RemoteAuthV2,
} from "@infinite/remote";
import {
  equalBytes,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  nobleRemoteCrypto,
  remoteSocketUrl,
} from "@infinite/remote/protocol";
import { api, ApiError, closeConnection, type Connection, type Me } from "../../api/client";
import {
  clearPendingEnrollment,
  promotePendingEnrollment,
  savePendingEnrollment,
  type PendingEnrollment,
} from "../../store/connection";

export type MobileEnrollmentPhase =
  | { kind: "idle" }
  | { kind: "waiting-authorizer"; sasCode: string; machineId: string }
  | { kind: "awaiting-approval"; sasCode: string; grant: EnrollmentGrant; error?: string }
  | { kind: "committing"; sasCode: string; grant: EnrollmentGrant }
  | { kind: "pending-verify"; pending: PendingEnrollment; reason: string }
  | { kind: "active"; connection: Connection }
  | { kind: "error"; message: string };

export interface MobileEnrollmentSession {
  approve(): Promise<void>;
  deny(): void;
  cancel(): void;
}

export async function verifyPendingEnrollment(pending: PendingEnrollment): Promise<
  | { status: "active"; connection: Connection }
  | { status: "refused"; message: string }
  | { status: "offline"; message: string }
> {
  try {
    const me = await api<Me>(pending.connection, "/me");
    const machineMatches = me.machine?.id?.toLowerCase() === pending.expectedMachineId.toLowerCase();
    const roleMatches = me.role === pending.expectedRole;
    const deviceMatches = !me.deviceId || me.deviceId.toLowerCase() === pending.expectedDeviceId.toLowerCase();
    if (!machineMatches || !roleMatches || !deviceMatches) {
      closeConnection(pending.connection);
      await clearPendingEnrollment(pending.id);
      return { status: "refused", message: "Host identity or role did not match the approved enrollment. Scan a new QR code." };
    }
    const active = await promotePendingEnrollment(pending.id, {
      ...pending.connection,
      id: pending.expectedMachineId,
      machineId: pending.expectedMachineId,
      label: pending.connection.label || me.machine?.label || pending.expectedMachineLabel || "Machine",
      enrollmentState: "active",
    });
    return { status: "active", connection: active };
  } catch (error) {
    closeConnection(pending.connection);
    if (error instanceof ApiError && (error.code === "device-refused" || error.code === "downgrade-refused" || error.status === 401)) {
      await clearPendingEnrollment(pending.id);
      return { status: "refused", message: "Enrollment did not complete. Scan a new QR code." };
    }
    return { status: "offline", message: "Host could not be reached. Verify connection once online, or discard this pending pairing." };
  }
}

export function startMobileEnrollment(params: {
  qrUri: string;
  label?: string;
  access?: RemoteAccessToken;
  onPhase(phase: MobileEnrollmentPhase): void;
}): MobileEnrollmentSession {
  let qr: EnrollmentQrPayload;
  try {
    qr = parseEnrollmentQrUri(params.qrUri.trim());
  } catch (error) {
    params.onPhase({ kind: "error", message: (error as Error).message });
    return { approve: async () => {}, deny: () => {}, cancel: () => {} };
  }

  const deviceKeys = generateEd25519KeyPair(Crypto.getRandomBytes);
  const eph = generateX25519KeyPair(Crypto.getRandomBytes);
  const ephPriv = nobleRemoteCrypto.fromHex!(eph.privateKey);
  const sessionId = deriveEnrollmentSessionId(qr.sessionSecret);
  const keys = deriveEnrollmentKeys({
    sessionSecret: qr.sessionSecret,
    ownEphemeralPriv: ephPriv,
    peerEphemeralPub: qr.authorizerEphemeralPub,
  });
  ephPriv.fill(0);
  keys.enrollShared.fill(0);
  const expectedTranscriptHash = computeEnrollmentTranscriptHash({
    sessionId,
    authorizerEphemeralPub: qr.authorizerEphemeralPub,
    targetEphemeralPub: eph.publicKey,
    devicePublicKey: deviceKeys.publicKey,
    sasInput: keys.sasInput,
    sessionSecret: qr.sessionSecret,
  });
  keys.sasInput.fill(0);
  const deviceProofSig = signEnrollmentDeviceProof({
    devicePrivateKeySeed: deviceKeys.privateKeySeed,
    sessionId,
    authorizerEphemeralPub: qr.authorizerEphemeralPub,
    targetEphemeralPub: eph.publicKey,
    devicePublicKey: deviceKeys.publicKey,
  });

  const endpoint = remoteSocketUrl(qr.url, qr.relayed ? `/relay/clients/${qr.machineId}` : "/api/remote");
  const headers = params.access
    ? { "CF-Access-Client-Id": params.access.clientId, "CF-Access-Client-Secret": params.access.clientSecret }
    : undefined;
  let socket: WebSocket;
  try {
    socket = headers
      ? new (WebSocket as unknown as new (url: string, init: object, options: object) => WebSocket)(endpoint, { headers }, { headers })
      : new WebSocket(endpoint);
  } catch {
    keys.enrollPairKey.fill(0);
    params.onPhase({ kind: "error", message: "Could not connect for device enrollment." });
    return { approve: async () => {}, deny: () => {}, cancel: () => {} };
  }

  let settled = false;
  let approving = false;
  let pendingGrant: EnrollmentGrant | undefined;
  let pendingEntry: PendingEnrollment | undefined;
  let reconcilePromise: Promise<void> | undefined;
  let stepTimer: ReturnType<typeof setTimeout> | undefined;
  const sessionTimer = setTimeout(() => {
    if (settled) return;
    if (pendingEntry) {
      void reconcilePending();
      return;
    }
    fail("Enrollment expired before completion. Scan a new QR code.");
  }, ENROLL_SESSION_TIMEOUT_MS);

  const wipe = () => {
    clearTimeout(stepTimer);
    clearTimeout(sessionTimer);
    keys.enrollPairKey.fill(0);
    try { socket.close(); } catch {}
  };

  const fail = (message: string) => {
    if (settled) return;
    settled = true;
    wipe();
    params.onPhase({ kind: "error", message });
  };

  const resetStepTimer = (onTimeout: () => void) => {
    clearTimeout(stepTimer);
    stepTimer = setTimeout(onTimeout, ENROLL_STEP_TIMEOUT_MS);
  };

  const reconcilePending = () => {
    if (reconcilePromise) return reconcilePromise;
    if (settled || !pendingEntry) return Promise.resolve();
    const candidate = pendingEntry;
    reconcilePromise = (async () => {
      wipe();
      const result = await verifyPendingEnrollment(candidate);
      if (settled) return;
      settled = true;
      if (result.status === "active") params.onPhase({ kind: "active", connection: result.connection });
      else if (result.status === "refused") params.onPhase({ kind: "error", message: result.message });
      else params.onPhase({ kind: "pending-verify", pending: candidate, reason: result.message });
    })();
    return reconcilePromise;
  };

  const sendEncrypted = (payload: Parameters<typeof sealEnrollmentFrame>[0]["payload"]) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    const frame = sealEnrollmentFrame({
      enrollPairKey: keys.enrollPairKey,
      sessionId,
      senderPub: eph.publicKey,
      recipientPub: qr.authorizerEphemeralPub,
      payload,
      random: Crypto.getRandomBytes,
    });
    socket.send(JSON.stringify(frame));
  };

  params.onPhase({ kind: "waiting-authorizer", sasCode: keys.sasCode, machineId: qr.machineId });

  socket.onopen = () => {
    if (settled) return;
    socket.send(JSON.stringify({
      type: "enroll-subscribe",
      version: 1,
      sessionId,
      subscriberPub: eph.publicKey,
    }));
    sendEncrypted({
      type: "offer",
      version: 1,
      sessionId,
      devicePublicKey: deviceKeys.publicKey,
      deviceProofSig,
    });
    resetStepTimer(() => fail("Timed out waiting for authorizer approval. Scan a new QR code."));
  };

  socket.onerror = () => {
    if (pendingEntry) void reconcilePending();
    else fail("Enrollment connection failed. Check network access and try again.");
  };

  socket.onclose = () => {
    if (settled) return;
    if (pendingEntry) void reconcilePending();
    else fail("Enrollment connection closed before approval.");
  };

  socket.onmessage = event => {
    if (settled || typeof event.data !== "string") return;
    let opened;
    try {
      opened = openEnrollmentFrame({ enrollPairKey: keys.enrollPairKey, frame: JSON.parse(event.data) });
    } catch {
      return;
    }
    if (opened.frame.senderPub !== qr.authorizerEphemeralPub) return;
    const msg = opened.message;
    if (msg.type === "abort") {
      if (pendingEntry) void reconcilePending();
      else fail("Enrollment was declined on the authorizing device.");
      return;
    }
    if (msg.type === "sas-confirm" && !pendingGrant && !pendingEntry) {
      const sameTranscript = equalBytes(
        nobleRemoteCrypto.fromHex!(msg.transcriptHash),
        nobleRemoteCrypto.fromHex!(expectedTranscriptHash),
      );
      const validGrant = msg.grant.machineId === qr.machineId && verifyEnrollmentHostGrant({
        hostPublicKey: msg.grant.hostPublicKey,
        ticketId: msg.grant.ticketId,
        deviceId: msg.grant.deviceId,
        machineId: msg.grant.machineId,
        ...(msg.grant.checkpointPublicKey ? { checkpointPublicKey: msg.grant.checkpointPublicKey } : {}),
        role: msg.grant.role,
        label: msg.grant.label,
        sessionId,
        authorizerEphemeralPub: qr.authorizerEphemeralPub,
        expiresAt: msg.grant.expiresAt,
        hostGrantSig: msg.grant.hostGrantSig,
      });
      if (!sameTranscript || !validGrant) {
        sendEncrypted({ type: "abort", reason: "sas_mismatch" });
        fail("Security code verification failed. Scan a new QR code.");
        return;
      }
      clearTimeout(stepTimer);
      pendingGrant = msg.grant;
      params.onPhase({ kind: "awaiting-approval", sasCode: keys.sasCode, grant: msg.grant });
      return;
    }
    if (msg.type === "complete" && pendingEntry) {
      if (!msg.success) {
        void clearPendingEnrollment(pendingEntry.id);
        fail("Host refused enrollment commit. Scan a new QR code.");
        return;
      }
      void reconcilePending();
    }
  };

  return {
    async approve() {
      if (settled || approving || !pendingGrant || pendingEntry) return;
      const grant = pendingGrant;
      approving = true;
      params.onPhase({ kind: "committing", sasCode: keys.sasCode, grant });
      const auth: RemoteAuthV2 = {
        version: 2,
        deviceId: grant.deviceId,
        privateKeySeed: deviceKeys.privateKeySeed,
        publicKey: deviceKeys.publicKey,
        hostPublicKey: grant.hostPublicKey,
        ...(grant.checkpointPublicKey ? { checkpointPublicKey: grant.checkpointPublicKey } : {}),
      };
      const candidate: Connection = {
        id: grant.machineId,
        machineId: grant.machineId,
        label: params.label?.trim() || grant.machineLabel,
        url: qr.url,
        auth,
        enrollmentState: "pending-verify",
        ...(qr.relayed ? { relay: { machineId: qr.machineId } } : {}),
        ...(params.access ? { access: params.access } : {}),
      };
      try {
        pendingEntry = await savePendingEnrollment({
          id: grant.ticketId,
          connection: candidate,
          expectedMachineId: grant.machineId,
          expectedDeviceId: grant.deviceId,
          expectedRole: grant.role,
          expectedMachineLabel: grant.machineLabel,
          createdAt: new Date().toISOString(),
        });
      } catch (error) {
        approving = false;
        if (!settled) {
          params.onPhase({
            kind: "awaiting-approval",
            sasCode: keys.sasCode,
            grant,
            error: error instanceof Error ? error.message : "Could not save pending device key in secure storage.",
          });
        }
        return;
      }
      if (settled) return;
      const targetCommitSig = signEnrollmentTargetCommit({
        devicePrivateKeySeed: deviceKeys.privateKeySeed,
        ticketId: grant.ticketId,
        machineId: grant.machineId,
        hostPublicKey: grant.hostPublicKey,
        deviceId: grant.deviceId,
        role: grant.role,
        transcriptHash: expectedTranscriptHash,
      });
      sendEncrypted({
        type: "target-confirm",
        transcriptHash: expectedTranscriptHash,
        targetCommitSig,
      });
      resetStepTimer(() => { void reconcilePending(); });
    },
    deny() {
      if (settled) return;
      sendEncrypted({ type: "abort", reason: "user_denied" });
      fail("Enrollment canceled.");
    },
    cancel() {
      if (settled) return;
      settled = true;
      wipe();
      params.onPhase({ kind: "idle" });
    },
  };
}
