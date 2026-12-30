import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeEnrollmentTranscriptHash,
  deriveEnrollmentKeys,
  deriveEnrollmentSessionId,
  ENROLL_SESSION_TIMEOUT_MS,
  signEnrollmentTargetCommit,
  type CommitEnrollmentRequest,
  type EnrollmentTicketResponse,
} from "@infinite/remote/enrollment";
import {
  acceptClientAuthV2,
  acceptServerHelloV2,
  createClientHello,
  createClientHelloV2,
  createServerHelloV2,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  matchesClientHello,
  signUpgradeV2,
  tokenKey,
} from "@infinite/remote/protocol";
import { hashToken } from "../packages/host/src/config.js";
import { SealedDeviceAuditLog } from "../packages/host/src/device-audit.js";
import {
  DeviceEnrollmentService,
  EnrollmentError,
} from "../packages/host/src/device-enrollment.js";
import {
  DEVICE_REGISTRY_SCOPE,
  HostDeviceRegistry,
  HostDeviceRegistryError,
  NOOP_TRACER,
  type ConformanceTracer,
  type DeviceRegistryOverlay,
} from "../packages/host/src/device-registry.js";
import { nodeRemoteCrypto } from "../packages/host/src/remote-crypto.js";
import { createEphemeralHostIdentityKey } from "../packages/host/src/remote-host-key.js";
import type { Config, Role } from "../packages/host/src/types.js";
import { unsealWith, writeSealed } from "../packages/host/src/vault.js";

const DEFAULT_SEEDS = [20261229, 20261230, 20261231, 424242, 991122];
const SEEDS = process.env.SIM_SEED ? [Number(process.env.SIM_SEED)] : DEFAULT_SEEDS;

class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = (seed >>> 0) || 1;
  }
  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x100000000;
  }
  int(min: number, maxInclusive: number): number {
    return min + Math.floor(this.next() * (maxInclusive - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
  chance(percent: number): boolean {
    return this.next() * 100 < percent;
  }
  bytes(size: number): Uint8Array {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = this.int(0, 255);
    return out;
  }
  hex(size: number): string {
    return Buffer.from(this.bytes(size)).toString("hex");
  }
  uuid(): string {
    const b = this.bytes(16);
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const h = Buffer.from(b).toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

type MutantKind =
  | "none"
  | "I1_skip_latch_persist"
  | "I2_replay_committed_without_check"
  | "I3_skip_dual_consent"
  | "I4_allow_revoke_last_owner"
  | "I5_skip_startup_reconciliation";

interface SimDeviceModel {
  id: string;
  role: Role;
  v1Token?: string;
  privateKeySeed?: string;
  publicKey?: string;
  upgradedToV2: boolean;
  latchedV2: boolean;
  revoked: boolean;
  enrolledViaTicketId?: string;
}

interface SimTicketModel {
  ticket: EnrollmentTicketResponse;
  authorizerDeviceId: string;
  sessionSecret: string;
  sessionId: string;
  authorizerEphPriv: string;
  authorizerEphPub: string;
  lockedTargetEphPub?: string;
  createdAt: number;
  expiresAt: number;
  terminalReason?: "committed" | "aborted" | "expired";
  committedDeviceIds: Set<string>;
  committedPublicKeys: Set<string>;
}

interface PendingTargetProfile {
  ticketId: string;
  deviceId: string;
  expectedMachineId: string;
  expectedRole: Role;
  privateKeySeed: string;
  publicKey: string;
  state: "pending-verify" | "active" | "deleted";
  expectedCommittedOnHost: boolean;
  commitReq: CommitEnrollmentRequest;
  authorizerDeviceId: string;
}

function runSimulation(seed: number, mutant: MutantKind, steps = 80, tracer: ConformanceTracer = NOOP_TRACER): { auditPath: string; auditCount: number } {
  const rng = new SeededRng(seed);
  const root = mkdtempSync(join(tmpdir(), `inf-sim-${seed}-`));
  const vaultKey = Buffer.from(rng.bytes(32));
  const machineId = rng.uuid();
  const hostKey = createEphemeralHostIdentityKey(machineId);
  const initialOwnerId = rng.uuid();
  const initialControllerId = rng.uuid();
  const initialOwnerToken = Buffer.from(rng.bytes(32)).toString("base64url");
  const initialControllerToken = Buffer.from(rng.bytes(32)).toString("base64url");
  let clock = 1_800_000_000_000;
  let crashAfterRegistryWrite = false;

  const config = {
    port: 0,
    origin: "http://127.0.0.1:4780",
    keyFile: join(root, "vault.key"),
    stateDir: join(root, "state"),
    runDir: join(root, "run"),
    environment: "local",
    enableDemo: true,
    maxSessions: 24,
    machine: { id: machineId, label: "Sim Host" },
    remote: { enabled: true },
    projects: [{ id: "p", name: "P", path: join(root, "ws") }],
    agents: {},
    tokens: [
      { id: initialOwnerId, label: "Owner", role: "owner", hash: hashToken(initialOwnerToken) },
      { id: initialControllerId, label: "Controller", role: "controller", hash: hashToken(initialControllerToken) },
    ],
  } as Config;

  const auditLog = new SealedDeviceAuditLog(config, vaultKey, { now: () => clock });
  let registry!: HostDeviceRegistry;
  let enrollment!: DeviceEnrollmentService;

  const openServices = () => {
    registry = new HostDeviceRegistry(config, vaultKey, {
      tracer,
      audit: event => auditLog.append(event),
      now: () => clock,
      onRevoke: deviceId => { enrollment?.abortForAuthorizer(deviceId); },
    });
    const originalEnrollDevice = registry.enrollDevice.bind(registry);
    registry.enrollDevice = (entry, actor) => {
      const saved = originalEnrollDevice(entry, actor);
      if (crashAfterRegistryWrite) {
        crashAfterRegistryWrite = false;
        throw new Error("SIMULATED_CRASH_BETWEEN_SEALED_WRITES");
      }
      return saved;
    };
    if (mutant === "I5_skip_startup_reconciliation") {
      registry.findEnrolledByTicketId = () => undefined;
    }
    enrollment = new DeviceEnrollmentService(config, vaultKey, registry, hostKey, {
      tracer,
      audit: event => auditLog.append(event),
      now: () => clock,
    });
  };
  openServices();

  const devices = new Map<string, SimDeviceModel>([
    [initialOwnerId, { id: initialOwnerId, role: "owner", v1Token: initialOwnerToken, upgradedToV2: false, latchedV2: false, revoked: false }],
    [initialControllerId, { id: initialControllerId, role: "controller", v1Token: initialControllerToken, upgradedToV2: false, latchedV2: false, revoked: false }],
  ]);
  const tickets = new Map<string, SimTicketModel>();
  const pendingTargets = new Map<string, PendingTargetProfile>();
  const validDualConsentEnrollments = new Set<string>();

  const latchWithMutant = (deviceId: string) => {
    const before = mutant === "I1_skip_latch_persist" && existsSync(registry.path) ? readFileSync(registry.path, "utf8") : undefined;
    registry.latchProtocolV2(deviceId);
    if (mutant === "I1_skip_latch_persist" && before !== undefined) {
      writeFileSync(registry.path, before, { mode: 0o600 });
      registry.refreshIfChanged();
    }
  };

  const commitWithMutant = (
    ticketId: string,
    input: CommitEnrollmentRequest,
    callerDeviceId: string,
  ): { committed: true; deviceId: string } => {
    if (mutant === "I2_replay_committed_without_check") {
      const stored = enrollment.listTickets().find(item => item.ticketId === ticketId);
      if (stored && stored.state === "committed" && stored.committedPublicKey !== input.devicePublicKey) {
        const extraDeviceId = rng.uuid();
        const rawOverlay = unsealWith(vaultKey, DEVICE_REGISTRY_SCOPE, readFileSync(registry.path, "utf8"), v => v as DeviceRegistryOverlay);
        rawOverlay.enrolledDevices.push({
          id: extraDeviceId,
          label: stored.label,
          role: stored.role,
          publicKey: input.devicePublicKey,
          minProtocolVersion: 2,
          createdAt: new Date(clock).toISOString(),
          enrolledVia: "ticket",
          ticketId: stored.ticketId,
        });
        writeSealed(registry.path, vaultKey, DEVICE_REGISTRY_SCOPE, rawOverlay);
        registry.refreshIfChanged();
        return { committed: true, deviceId: extraDeviceId };
      }
    }
    if (mutant === "I3_skip_dual_consent") {
      const stored = enrollment.listTickets().find(item => item.ticketId === ticketId);
      if (stored && (stored.state === "waiting-offer" || stored.state === "offer-locked") && clock < stored.expiresAt) {
        try {
          return enrollment.commitTicket(ticketId, input, callerDeviceId);
        } catch (error) {
          if (error instanceof EnrollmentError && (error.code === "invalid-commit-signature" || error.code === "authorizer-revoked")) {
            registry.enrollDevice(
              {
                id: stored.deviceId,
                label: stored.label,
                role: stored.role,
                publicKey: input.devicePublicKey,
                minProtocolVersion: 2,
                createdAt: new Date(clock).toISOString(),
                enrolledVia: "ticket",
                ticketId: stored.ticketId,
              },
              { kind: "device", id: callerDeviceId },
            );
            return { committed: true, deviceId: stored.deviceId };
          }
          throw error;
        }
      }
    }
    return enrollment.commitTicket(ticketId, input, callerDeviceId);
  };

  const revokeWithMutant = (victimId: string, actorId: string) => {
    try {
      registry.revokeDevice(victimId, actorId);
    } catch (error) {
      if (mutant === "I4_allow_revoke_last_owner" && error instanceof HostDeviceRegistryError && error.code === "last-owner-device") {
        const rawOverlay = existsSync(registry.path)
          ? unsealWith(vaultKey, DEVICE_REGISTRY_SCOPE, readFileSync(registry.path, "utf8"), v => v as DeviceRegistryOverlay)
          : { schemaVersion: 1 as const, updatedAt: new Date(clock).toISOString(), enrolledDevices: [], upgradedV1Devices: {}, revokedDevices: {} };
        rawOverlay.revokedDevices[victimId] = { revokedAt: new Date(clock).toISOString(), revokedBy: actorId };
        writeSealed(registry.path, vaultKey, DEVICE_REGISTRY_SCOPE, rawOverlay);
        registry.refreshIfChanged();
        return;
      }
      throw error;
    }
  };

  const probeV2Me = (
    deviceId: string,
    privateKeySeed: string,
    publicKey: string,
  ): { status: "ok"; machineId: string; role: Role; deviceId: string } | { status: "device-refused" } => {
    const record = registry.findById(deviceId);
    if (!record || record.publicKey !== publicKey) return { status: "device-refused" };
    const ch = createClientHelloV2({ machineId, deviceId, random: n => rng.bytes(n), crypto: nodeRemoteCrypto });
    const sh = createServerHelloV2({
      clientHello: ch.hello,
      machineId,
      hostPrivateKeySeed: hostKey.privateKeySeed,
      hostPublicKey: hostKey.publicKey,
      devicePublicKey: record.publicKey,
      random: n => rng.bytes(n),
      crypto: nodeRemoteCrypto,
    });
    const acceptedClient = acceptServerHelloV2({
      clientHello: ch.hello,
      clientEphemeralPriv: ch.ephemeralPrivateKey,
      serverHello: sh.welcome,
      machineId,
      hostPublicKey: hostKey.publicKey,
      devicePrivateKeySeed: privateKeySeed,
      devicePublicKey: publicKey,
      crypto: nodeRemoteCrypto,
    });
    const acceptedServer = acceptClientAuthV2({
      clientHello: ch.hello,
      serverEphemeralPriv: sh.ephemeralPrivateKey,
      transcriptHash: sh.transcriptHash,
      clientAuth: acceptedClient.auth,
      devicePublicKey: record.publicKey,
      crypto: nodeRemoteCrypto,
      beforeOpen: () => { latchWithMutant(deviceId); },
    });
    acceptedClient.channel.destroy();
    acceptedServer.channel.destroy();
    return { status: "ok", machineId, role: record.role, deviceId: record.id };
  };

  const reconcilePendingTargetProfile = (target: PendingTargetProfile, networkOffline = false) => {
    if (networkOffline) {
      return;
    }
    const probe = probeV2Me(target.deviceId, target.privateKeySeed, target.publicKey);
    if (probe.status === "ok" && probe.machineId === target.expectedMachineId && probe.role === target.expectedRole && probe.deviceId === target.deviceId) {
      target.state = "active";
    } else {
      target.state = "deleted";
    }
  };

  const checkInvariants = (where: string) => {
    const active = registry.listActive();

    const activeOwners = active.filter(device => device.role === "owner");
    assert.ok(activeOwners.length >= 1, `I4_LastOwnerPreserved violated at ${where} (seed=${seed})`);

    for (const model of devices.values()) {
      if (model.latchedV2 && !model.revoked && model.v1Token) {
        const hello = createClientHello(tokenKey(model.v1Token), machineId, n => rng.bytes(n));
        const match = registry.findV1RemoteMatch(candidate => matchesClientHello(candidate, hello));
        if (match.status === "matched") match.key.fill(0);
        assert.notEqual(
          match.status,
          "matched",
          `I1_NoDowngradeAfterLatch violated for ${model.id} at ${where} (seed=${seed})`,
        );
      }
    }

    const overlay = registry.snapshotOverlay();
    const ticketCounts = new Map<string, Set<string>>();
    for (const entry of overlay.enrolledDevices) {
      if (entry.enrolledVia === "ticket") {
        assert.ok(entry.ticketId, `I2_SingleUseTicket missing ticketId on enrolled entry ${entry.id} at ${where} (seed=${seed})`);
        const set = ticketCounts.get(entry.ticketId) ?? new Set<string>();
        set.add(`${entry.id}:${entry.publicKey}`);
        ticketCounts.set(entry.ticketId, set);
        assert.equal(set.size, 1, `I2_SingleUseTicket violated for ticket ${entry.ticketId} at ${where} (seed=${seed})`);
        assert.ok(
          validDualConsentEnrollments.has(`${entry.id}:${entry.publicKey}`),
          `I3_DualConsentRequired violated for ${entry.id} at ${where} (seed=${seed})`,
        );
      }
    }
    for (const ticketModel of tickets.values()) {
      assert.ok(
        ticketModel.committedDeviceIds.size <= 1 && ticketModel.committedPublicKeys.size <= 1,
        `I2_SingleUseTicket violated on ticket model ${ticketModel.ticket.ticketId} at ${where} (seed=${seed})`,
      );
    }

    const storedTickets = enrollment.listTickets();
    for (const enrolled of overlay.enrolledDevices) {
      if (!enrolled.ticketId) continue;
      const stored = storedTickets.find(item => item.ticketId === enrolled.ticketId);
      assert.ok(
        stored,
        `I5_CrashReconciliationConvergence violated: enrolled ticket ${enrolled.ticketId} missing from enrollments.sealed at ${where} (seed=${seed})`,
      );
      assert.equal(
        stored.state,
        "committed",
        `I5_CrashReconciliationConvergence violated: enrolled ticket ${enrolled.ticketId} has state ${stored.state} at ${where} (seed=${seed})`,
      );
    }

    for (const target of pendingTargets.values()) {
      if (target.state !== "pending-verify") {
        const hostRecord = registry.findById(target.deviceId);
        const deviceModel = devices.get(target.deviceId);
        const expectedActive = target.expectedCommittedOnHost && !(deviceModel?.revoked ?? false);
        assert.equal(
          target.state === "active",
          expectedActive,
          `I5_CrashReconciliationConvergence diverged from expected model for ${target.deviceId} at ${where} (seed=${seed})`,
        );
        assert.equal(
          Boolean(hostRecord),
          target.state === "active",
          `I5_CrashReconciliationConvergence diverged from host registry for ${target.deviceId} at ${where} (seed=${seed})`,
        );
      }
    }
  };

  try {
    for (let step = 0; step < steps; step++) {
      const action = rng.int(0, 12);
      const activeOwners = [...devices.values()].filter(d => !d.revoked && d.role === "owner");
      const activeAuthorizer = activeOwners.length ? rng.pick(activeOwners) : undefined;

      if (action === 0) {
        const unupgraded = [...devices.values()].filter(d => !d.revoked && d.v1Token && !d.upgradedToV2);
        if (unupgraded.length) {
          const target = rng.pick(unupgraded);
          const pair = generateEd25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
          const requestId = rng.uuid();
          const signature = signUpgradeV2({
            machineId,
            deviceId: target.id,
            publicKey: pair.publicKey,
            requestId,
            privateKeySeed: pair.privateKeySeed,
            crypto: nodeRemoteCrypto,
          });
          registry.upgradeV1Device({
            deviceId: target.id,
            machineId,
            requestId,
            publicKey: pair.publicKey,
            signature,
          });
          target.privateKeySeed = pair.privateKeySeed;
          target.publicKey = pair.publicKey;
          target.upgradedToV2 = true;
        }
      } else if (action === 1) {
        const v2Ready = [...devices.values()].filter(d => !d.revoked && d.privateKeySeed && d.publicKey);
        if (v2Ready.length) {
          const target = rng.pick(v2Ready);
          const probe = probeV2Me(target.id, target.privateKeySeed!, target.publicKey!);
          assert.equal(probe.status, "ok");
          target.latchedV2 = true;
        }
      } else if (action === 2 && activeAuthorizer) {
        const sessionSecret = rng.hex(32);
        const sessionId = deriveEnrollmentSessionId(sessionSecret, nodeRemoteCrypto);
        const authEph = generateX25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
        const role: Role = rng.pick(["owner", "controller", "viewer"]);
        const req = {
          requestId: rng.uuid(),
          role,
          label: `Device ${step}`,
          sessionId,
          authorizerEphemeralPub: authEph.publicKey,
        };
        try {
          const created = enrollment.createTicket(req, activeAuthorizer.id);
          const idempotent = enrollment.createTicket(req, activeAuthorizer.id);
          assert.equal(idempotent.ticketId, created.ticketId);
          assert.throws(() => enrollment.createTicket({ ...req, label: "Conflicting label" }, activeAuthorizer.id), EnrollmentError);
          tickets.set(created.ticketId, {
            ticket: created,
            authorizerDeviceId: activeAuthorizer.id,
            sessionSecret,
            sessionId,
            authorizerEphPriv: authEph.privateKey,
            authorizerEphPub: authEph.publicKey,
            createdAt: clock,
            expiresAt: clock + ENROLL_SESSION_TIMEOUT_MS,
            committedDeviceIds: new Set(),
            committedPublicKeys: new Set(),
          });
        } catch (error) {
          assert.ok(error instanceof EnrollmentError && error.code === "enrollment-busy", `Unexpected error creating ticket: ${String(error)}`);
        }
      } else if (action === 3 || action === 4) {
        const openTickets = [...tickets.values()].filter(t => !t.terminalReason && clock < t.expiresAt);
        if (openTickets.length) {
          const t = rng.pick(openTickets);
          const targetEph = generateX25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
          const locked = enrollment.lockOffer(t.sessionId, targetEph.publicKey);
          if (locked) {
            t.lockedTargetEphPub = t.lockedTargetEphPub ?? targetEph.publicKey;
            const targetKeys = generateEd25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
            const derived = deriveEnrollmentKeys({
              sessionSecret: t.sessionSecret,
              ownEphemeralPriv: Buffer.from(targetEph.privateKey, "hex"),
              peerEphemeralPub: t.authorizerEphPub,
              crypto: nodeRemoteCrypto,
            });
            const transcriptHash = computeEnrollmentTranscriptHash({
              sessionId: t.sessionId,
              authorizerEphemeralPub: t.authorizerEphPub,
              targetEphemeralPub: targetEph.publicKey,
              devicePublicKey: targetKeys.publicKey,
              sasInput: derived.sasInput,
              sessionSecret: t.sessionSecret,
              crypto: nodeRemoteCrypto,
            });
            const badSig = action === 4 && rng.chance(50);
            const targetCommitSig = badSig
              ? rng.hex(64)
              : signEnrollmentTargetCommit({
                  devicePrivateKeySeed: targetKeys.privateKeySeed,
                  ticketId: t.ticket.ticketId,
                  machineId,
                  hostPublicKey: hostKey.publicKey,
                  deviceId: t.ticket.deviceId,
                  role: t.ticket.role,
                  transcriptHash,
                  crypto: nodeRemoteCrypto,
                });
            const commitReq: CommitEnrollmentRequest = {
              requestId: rng.uuid(),
              sessionId: t.sessionId,
              deviceId: t.ticket.deviceId,
              devicePublicKey: targetKeys.publicKey,
              transcriptHash,
              targetCommitSig,
            };
            const authorizerModel = devices.get(t.authorizerDeviceId);
            const authorizerActive = Boolean(authorizerModel && !authorizerModel.revoked && authorizerModel.role === "owner");
            const validDualConsent = !badSig && authorizerActive;
            if (validDualConsent) validDualConsentEnrollments.add(`${t.ticket.deviceId}:${targetKeys.publicKey}`);
            const injectCrash = validDualConsent && rng.chance(40);
            crashAfterRegistryWrite = injectCrash;
            try {
              const res = commitWithMutant(t.ticket.ticketId, commitReq, t.authorizerDeviceId);
              t.committedDeviceIds.add(res.deviceId);
              t.committedPublicKeys.add(targetKeys.publicKey);
              t.terminalReason = "committed";
              const dropComplete = rng.chance(50);
              devices.set(res.deviceId, {
                id: res.deviceId,
                role: t.ticket.role,
                privateKeySeed: targetKeys.privateKeySeed,
                publicKey: targetKeys.publicKey,
                upgradedToV2: true,
                latchedV2: true,
                revoked: false,
                enrolledViaTicketId: t.ticket.ticketId,
              });
              pendingTargets.set(t.ticket.deviceId, {
                ticketId: t.ticket.ticketId,
                deviceId: t.ticket.deviceId,
                expectedMachineId: machineId,
                expectedRole: t.ticket.role,
                privateKeySeed: targetKeys.privateKeySeed,
                publicKey: targetKeys.publicKey,
                state: dropComplete ? "pending-verify" : "active",
                expectedCommittedOnHost: true,
                commitReq,
                authorizerDeviceId: t.authorizerDeviceId,
              });
            } catch (error) {
              crashAfterRegistryWrite = false;
              if (error instanceof Error && error.message === "SIMULATED_CRASH_BETWEEN_SEALED_WRITES") {
                t.committedDeviceIds.add(t.ticket.deviceId);
                t.committedPublicKeys.add(targetKeys.publicKey);
                t.terminalReason = "committed";
                devices.set(t.ticket.deviceId, {
                  id: t.ticket.deviceId,
                  role: t.ticket.role,
                  privateKeySeed: targetKeys.privateKeySeed,
                  publicKey: targetKeys.publicKey,
                  upgradedToV2: true,
                  latchedV2: true,
                  revoked: false,
                  enrolledViaTicketId: t.ticket.ticketId,
                });
                pendingTargets.set(t.ticket.deviceId, {
                  ticketId: t.ticket.ticketId,
                  deviceId: t.ticket.deviceId,
                  expectedMachineId: machineId,
                  expectedRole: t.ticket.role,
                  privateKeySeed: targetKeys.privateKeySeed,
                  publicKey: targetKeys.publicKey,
                  state: "pending-verify",
                  expectedCommittedOnHost: true,
                  commitReq,
                  authorizerDeviceId: t.authorizerDeviceId,
                });
                openServices();
              } else {
                assert.ok(
                  error instanceof EnrollmentError
                    && ["invalid-commit-signature", "authorizer-revoked", "ticket-expired", "ticket-not-active"].includes(error.code),
                  `Unexpected error committing ticket: ${String(error)}`,
                );
                t.terminalReason = "aborted";
                pendingTargets.set(t.ticket.deviceId, {
                  ticketId: t.ticket.ticketId,
                  deviceId: t.ticket.deviceId,
                  expectedMachineId: machineId,
                  expectedRole: t.ticket.role,
                  privateKeySeed: targetKeys.privateKeySeed,
                  publicKey: targetKeys.publicKey,
                  state: "pending-verify",
                  expectedCommittedOnHost: false,
                  commitReq,
                  authorizerDeviceId: t.authorizerDeviceId,
                });
              }
            }
          }
        }
      } else if (action === 5) {
        const committed = [...tickets.values()].filter(t => t.terminalReason === "committed");
        if (committed.length) {
          const t = rng.pick(committed);
          const attackerKeys = generateEd25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
          const fakeHash = rng.hex(32);
          const fakeReq: CommitEnrollmentRequest = {
            requestId: rng.uuid(),
            sessionId: t.sessionId,
            deviceId: t.ticket.deviceId,
            devicePublicKey: attackerKeys.publicKey,
            transcriptHash: fakeHash,
            targetCommitSig: signEnrollmentTargetCommit({
              devicePrivateKeySeed: attackerKeys.privateKeySeed,
              ticketId: t.ticket.ticketId,
              machineId,
              hostPublicKey: hostKey.publicKey,
              deviceId: t.ticket.deviceId,
              role: t.ticket.role,
              transcriptHash: fakeHash,
              crypto: nodeRemoteCrypto,
            }),
          };
          try {
            const replayed = commitWithMutant(t.ticket.ticketId, fakeReq, t.authorizerDeviceId);
            t.committedDeviceIds.add(replayed.deviceId);
            t.committedPublicKeys.add(attackerKeys.publicKey);
          } catch (error) {
            assert.ok(
              error instanceof EnrollmentError && (error.code === "ticket-already-consumed" || error.code === "authorizer-revoked"),
              `Unexpected error on committed-ticket replay: ${String(error)}`,
            );
          }
        }
      } else if (action === 6) {
        const openTickets = [...tickets.values()].filter(t => !t.terminalReason);
        if (openTickets.length) {
          const t = rng.pick(openTickets);
          const aborted = enrollment.abortTicket(t.ticket.ticketId, "user_denied", t.authorizerDeviceId);
          assert.ok(aborted.state === "aborted" || aborted.state === "expired" || aborted.state === "committed");
          t.terminalReason = aborted.state === "committed" ? "committed" : aborted.state === "expired" ? "expired" : "aborted";
        }
      } else if (action === 7) {
        clock += rng.int(30_000, 150_000);
      } else if (action === 8) {
        const allActive = [...devices.values()].filter(d => !d.revoked);
        if (allActive.length && activeAuthorizer) {
          const victim = rng.pick(allActive);
          try {
            revokeWithMutant(victim.id, activeAuthorizer.id);
            victim.revoked = true;
            const pendingTarget = pendingTargets.get(victim.id);
            if (pendingTarget && pendingTarget.state !== "pending-verify") pendingTarget.state = "deleted";
          } catch (error) {
            assert.ok(
              error instanceof HostDeviceRegistryError && error.code === "last-owner-device",
              `Unexpected error revoking device: ${String(error)}`,
            );
          }
        }
      } else if (action === 9) {
        openServices();
      } else if (action === 10) {
        const waiting = [...pendingTargets.values()].filter(t => t.state === "pending-verify");
        if (waiting.length) {
          const target = rng.pick(waiting);
          const transientOffline = rng.chance(25);
          reconcilePendingTargetProfile(target, transientOffline);
          if (transientOffline) {
            assert.equal(target.state, "pending-verify", "transient offline must retain pending-verify state");
          }
          if (target.state === "active") {
            const t = tickets.get(target.ticketId);
            if (t) {
              let retried: { committed: true; deviceId: string } | undefined;
              try {
                retried = enrollment.commitTicket(target.ticketId, target.commitReq, target.authorizerDeviceId);
              } catch (error) {
                assert.ok(
                  error instanceof EnrollmentError && error.code === "authorizer-revoked",
                  `Unexpected error on idempotent commit retry: ${String(error)}`,
                );
              }
              if (retried) {
                assert.equal(retried.deviceId, target.deviceId);
                t.committedDeviceIds.add(retried.deviceId);
                t.committedPublicKeys.add(target.publicKey);
                t.terminalReason = "committed";
              }
            }
          }
        }
      } else if (action === 11) {
        const activeTickets = [...tickets.values()].filter(t => !t.terminalReason);
        if (activeTickets.length) {
          const t = rng.pick(activeTickets);
          const mitmEph = generateX25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
          const locked = enrollment.lockOffer(t.sessionId, mitmEph.publicKey);
          if (locked) t.lockedTargetEphPub = t.lockedTargetEphPub ?? mitmEph.publicKey;
        }
      } else {
        const revokedOwners = [...devices.values()].filter(d => d.revoked && d.role === "owner");
        const activeTickets = [...tickets.values()].filter(t => !t.terminalReason && clock < t.expiresAt);
        if (revokedOwners.length && activeTickets.length) {
          const t = rng.pick(activeTickets);
          const revokedOwner = rng.pick(revokedOwners);
          const keys = generateEd25519KeyPair(n => rng.bytes(n), nodeRemoteCrypto);
          const hash = rng.hex(32);
          try {
            commitWithMutant(
              t.ticket.ticketId,
              {
                requestId: rng.uuid(),
                sessionId: t.sessionId,
                deviceId: t.ticket.deviceId,
                devicePublicKey: keys.publicKey,
                transcriptHash: hash,
                targetCommitSig: rng.hex(64),
              },
              revokedOwner.id,
            );
          } catch (error) {
            assert.ok(
              error instanceof EnrollmentError
                && ["authorizer-revoked", "ticket-expired", "ticket-not-active", "ticket-already-consumed"].includes(error.code),
              `Unexpected error on revoked-owner commit: ${String(error)}`,
            );
          }
        }
      }

      checkInvariants(`step=${step}, action=${action}`);
    }

    openServices();
    for (const target of pendingTargets.values()) {
      if (target.state === "pending-verify") {
        reconcilePendingTargetProfile(target);
      }
    }
    checkInvariants("final-reconciled");
    const persistedAudits = new SealedDeviceAuditLog(config, vaultKey).list();
    for (const entry of persistedAudits) {
      const serialized = JSON.stringify(entry);
      assert.equal(serialized.includes("privateKeySeed"), false, "persisted audit never contains private keys");
      assert.equal(serialized.includes(initialOwnerToken), false, "persisted audit never contains bearer tokens");
    }
    return { auditPath: auditLog.path, auditCount: persistedAudits.length };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("seeded simulator preserves I1..I5 across restarts, crashes, MITM offers, expiry, and revocations", () => {
  const tracedSteps: Array<{ subsystem: string; entityId: string; kind: string }> = [];
  const tracer: ConformanceTracer = {
    enabled: true,
    record(subsystem, entityId, kind) {
      tracedSteps.push({ subsystem, entityId, kind });
    },
  };
  for (const seed of SEEDS) {
    const result = runSimulation(seed, "none", 80, seed === SEEDS[0] ? tracer : NOOP_TRACER);
    assert.ok(result.auditCount > 0, `seed=${seed} persisted sealed device audit events`);
  }
  assert.ok(tracedSteps.length > 0, "enabled ConformanceTracer records remote-enrollment steps");
  assert.ok(tracedSteps.every(step => step.subsystem === "remote-enrollment"), "all trace events use remote-enrollment subsystem");
});

test("all five mandatory red mutants are caught by their named invariants", () => {
  const mutants: ReadonlyArray<{ mutant: MutantKind; expectedInvariant: RegExp }> = [
    { mutant: "I1_skip_latch_persist", expectedInvariant: /I1_NoDowngradeAfterLatch/ },
    { mutant: "I2_replay_committed_without_check", expectedInvariant: /I2_SingleUseTicket/ },
    { mutant: "I3_skip_dual_consent", expectedInvariant: /I3_DualConsentRequired/ },
    { mutant: "I4_allow_revoke_last_owner", expectedInvariant: /I4_LastOwnerPreserved/ },
    { mutant: "I5_skip_startup_reconciliation", expectedInvariant: /I5_CrashReconciliationConvergence/ },
  ];
  for (const { mutant, expectedInvariant } of mutants) {
    let caught: Error | undefined;
    for (let seed = 1; seed <= 30; seed++) {
      try {
        runSimulation(seed, mutant, 120);
      } catch (error) {
        caught = error as Error;
        break;
      }
    }
    assert.ok(caught, `mutant ${mutant} must be caught`);
    assert.match(caught.message, expectedInvariant, `mutant ${mutant} must fail ${expectedInvariant}`);
  }
});

test("corrupt device-registry.sealed fails closed without falling back to unlatched config.tokens", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-corrupt-reg-"));
  try {
    const vaultKey = randomBytes(32);
    const machineId = "4f8c2e10-9a3b-4d7e-8c12-5f6a7b8c9d0e";
    const ownerId = "d290f1ee-6c54-4b01-90e6-d701748f0851";
    const ownerToken = randomBytes(32).toString("base64url");
    const config = {
      port: 0,
      origin: "http://127.0.0.1:4780",
      keyFile: join(root, "vault.key"),
      stateDir: join(root, "state"),
      runDir: join(root, "run"),
      environment: "local",
      enableDemo: true,
      maxSessions: 24,
      machine: { id: machineId, label: "Corrupt test" },
      remote: { enabled: true },
      projects: [{ id: "p", name: "P", path: join(root, "ws") }],
      agents: {},
      tokens: [{ id: ownerId, label: "Owner", role: "owner", hash: hashToken(ownerToken) }],
    } as Config;
    const registry = new HostDeviceRegistry(config, vaultKey);
    const pair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
    const reqId = "7b9e1a44-3c12-4e89-a5d0-81c2b3a4e5f6";
    registry.upgradeV1Device({
      deviceId: ownerId,
      machineId,
      requestId: reqId,
      publicKey: pair.publicKey,
      signature: signUpgradeV2({ machineId, deviceId: ownerId, publicKey: pair.publicKey, requestId: reqId, privateKeySeed: pair.privateKeySeed, crypto: nodeRemoteCrypto }),
    });
    registry.latchProtocolV2(ownerId);

    const raw = readFileSync(registry.path, "utf8");
    const parsed = JSON.parse(raw) as { c: string };
    parsed.c = (parsed.c[0] === "A" ? "B" : "A") + parsed.c.slice(1);
    writeFileSync(registry.path, JSON.stringify(parsed));

    const reloaded = new HostDeviceRegistry(config, vaultKey);
    assert.equal(reloaded.isHealthy(), false);
    assert.equal(reloaded.listActive().length, 0);
    assert.equal(reloaded.findById(ownerId), undefined);
    assert.equal(reloaded.findByToken(ownerToken), undefined);
    const v1Hello = createClientHello(tokenKey(ownerToken), machineId, n => randomBytes(n));
    assert.equal(reloaded.findV1RemoteMatch(candidate => matchesClientHello(candidate, v1Hello)).status, "none");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
