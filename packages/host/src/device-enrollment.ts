import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ENROLL_SESSION_TIMEOUT_MS,
  signEnrollmentHostGrant,
  verifyEnrollmentTargetCommit,
  type CommitEnrollmentRequest,
  type CommitEnrollmentResponse,
  type CreateEnrollmentTicketRequest,
  type EnrollmentAbortReason,
  type EnrollmentRole,
  type EnrollmentTicketResponse,
} from "@infinite/remote/enrollment";
import {
  HEX_32,
  HEX_64,
  isValidEd25519PublicKeyHex,
  LOWER_UUID,
  ZERO_HEX_32,
  type RemoteCryptoProvider,
} from "@infinite/remote/protocol";
import {
  NOOP_TRACER,
  type ConformanceTracer,
  type DeviceAuditSink,
  type HostDeviceRegistry,
} from "./device-registry.js";
import { nodeRemoteCrypto } from "./remote-crypto.js";
import type { HostIdentityKey } from "./remote-host-key.js";
import type { Config } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

export const ENROLLMENTS_SCOPE = "remote-enrollments-v1";
export const MAX_ACTIVE_ENROLLMENT_TICKETS = 3;
export const SETTLED_TICKET_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_SETTLED_TICKETS = 256;

export type EnrollmentTicketState = "waiting-offer" | "offer-locked" | "committed" | "aborted" | "expired";

export interface StoredEnrollmentTicket {
  ticketId: string;
  requestId: string;
  requestDigest: string;
  deviceId: string;
  machineId: string;
  role: EnrollmentRole;
  label: string;
  sessionId: string;
  authorizerDeviceId: string;
  authorizerEphemeralPub: string;
  lockedTargetEphemeralPub?: string;
  committedPublicKey?: string;
  committedTranscriptHash?: string;
  commitRequestId?: string;
  commitRequestDigest?: string;
  abortReason?: EnrollmentAbortReason;
  state: EnrollmentTicketState;
  createdAt: number;
  expiresAt: number;
  settledAt?: number;
}

export interface EnrollmentTicketStatusView {
  ticketId: string;
  deviceId: string;
  machineId: string;
  role: EnrollmentRole;
  label: string;
  state: EnrollmentTicketState;
  abortReason?: EnrollmentAbortReason;
  createdAt: string;
  expiresAt: string;
  settledAt?: string;
}

export type EnrollmentErrorCode =
  | "enrollment-request-conflict"
  | "enrollment-busy"
  | "enrollment-not-found"
  | "authorizer-revoked"
  | "authorizer-forbidden"
  | "ticket-already-consumed"
  | "ticket-not-active"
  | "ticket-expired"
  | "invalid-commit-signature"
  | "invalid-enrollment-request"
  | "corrupt-enrollments";

export class EnrollmentError extends Error {
  readonly code: EnrollmentErrorCode;
  readonly status: number;
  constructor(code: EnrollmentErrorCode, message: string, status: number) {
    super(message);
    this.name = "EnrollmentError";
    this.code = code;
    this.status = status;
  }
}

export interface DeviceEnrollmentServiceOptions {
  tracer?: ConformanceTracer;
  audit?: DeviceAuditSink;
  now?: () => number;
  checkpointPublicKey?: string;
  crypto?: RemoteCryptoProvider;
  enrollmentsPath?: string;
}

interface EnrollmentsStoreFile {
  schemaVersion: 1;
  tickets: StoredEnrollmentTicket[];
}

const ROLES = new Set<string>(["owner", "controller", "viewer"]);
const STATES = new Set<string>(["waiting-offer", "offer-locked", "committed", "aborted", "expired"]);
const ABORT_REASONS = new Set<string>(["sas_mismatch", "user_denied", "timeout", "protocol_error", "revoked"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanLabel(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
  if (cleaned.length < 1 || cleaned.length > 80) {
    throw new EnrollmentError("invalid-enrollment-request", "Device label must be 1 to 80 characters", 400);
  }
  return cleaned;
}

function requestDigestOf(req: CreateEnrollmentTicketRequest, label: string): string {
  return createHash("sha256")
    .update(JSON.stringify([req.role, label, req.sessionId, req.authorizerEphemeralPub]))
    .digest("hex");
}

function commitDigestOf(ticketId: string, input: CommitEnrollmentRequest): string {
  return createHash("sha256")
    .update(JSON.stringify([ticketId, input.sessionId, input.deviceId, input.devicePublicKey, input.transcriptHash]))
    .digest("hex");
}

function parseTicket(raw: unknown): StoredEnrollmentTicket {
  if (!isPlainRecord(raw)) throw new Error("Invalid stored enrollment ticket");
  if (
    typeof raw.ticketId !== "string" || !LOWER_UUID.test(raw.ticketId)
    || typeof raw.requestId !== "string" || !LOWER_UUID.test(raw.requestId)
    || typeof raw.requestDigest !== "string" || !HEX_32.test(raw.requestDigest)
    || typeof raw.deviceId !== "string" || !LOWER_UUID.test(raw.deviceId)
    || typeof raw.machineId !== "string" || !LOWER_UUID.test(raw.machineId)
    || typeof raw.role !== "string" || !ROLES.has(raw.role)
    || typeof raw.label !== "string" || raw.label.length < 1 || raw.label.length > 80
    || typeof raw.sessionId !== "string" || !HEX_32.test(raw.sessionId)
    || typeof raw.authorizerDeviceId !== "string" || raw.authorizerDeviceId.length < 1 || raw.authorizerDeviceId.length > 128
    || typeof raw.authorizerEphemeralPub !== "string" || !HEX_32.test(raw.authorizerEphemeralPub)
    || (raw.lockedTargetEphemeralPub !== undefined && (typeof raw.lockedTargetEphemeralPub !== "string" || !HEX_32.test(raw.lockedTargetEphemeralPub)))
    || (raw.committedPublicKey !== undefined && (typeof raw.committedPublicKey !== "string" || !HEX_32.test(raw.committedPublicKey)))
    || (raw.committedTranscriptHash !== undefined && (typeof raw.committedTranscriptHash !== "string" || !HEX_32.test(raw.committedTranscriptHash)))
    || (raw.commitRequestId !== undefined && (typeof raw.commitRequestId !== "string" || !LOWER_UUID.test(raw.commitRequestId)))
    || (raw.commitRequestDigest !== undefined && (typeof raw.commitRequestDigest !== "string" || !HEX_32.test(raw.commitRequestDigest)))
    || (raw.abortReason !== undefined && (typeof raw.abortReason !== "string" || !ABORT_REASONS.has(raw.abortReason)))
    || typeof raw.state !== "string" || !STATES.has(raw.state)
    || typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)
    || typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt)
    || (raw.settledAt !== undefined && (typeof raw.settledAt !== "number" || !Number.isFinite(raw.settledAt)))
  ) {
    throw new Error("Invalid stored enrollment ticket");
  }
  return {
    ticketId: raw.ticketId,
    requestId: raw.requestId,
    requestDigest: raw.requestDigest,
    deviceId: raw.deviceId,
    machineId: raw.machineId,
    role: raw.role as EnrollmentRole,
    label: raw.label,
    sessionId: raw.sessionId,
    authorizerDeviceId: raw.authorizerDeviceId,
    authorizerEphemeralPub: raw.authorizerEphemeralPub,
    ...(raw.lockedTargetEphemeralPub !== undefined ? { lockedTargetEphemeralPub: raw.lockedTargetEphemeralPub } : {}),
    ...(raw.committedPublicKey !== undefined ? { committedPublicKey: raw.committedPublicKey } : {}),
    ...(raw.committedTranscriptHash !== undefined ? { committedTranscriptHash: raw.committedTranscriptHash } : {}),
    ...(raw.commitRequestId !== undefined ? { commitRequestId: raw.commitRequestId } : {}),
    ...(raw.commitRequestDigest !== undefined ? { commitRequestDigest: raw.commitRequestDigest } : {}),
    ...(raw.abortReason !== undefined ? { abortReason: raw.abortReason as EnrollmentAbortReason } : {}),
    state: raw.state as EnrollmentTicketState,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    ...(raw.settledAt !== undefined ? { settledAt: raw.settledAt } : {}),
  };
}

function parseStore(raw: unknown): EnrollmentsStoreFile {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.tickets)) {
    throw new Error("Invalid enrollments store");
  }
  return {
    schemaVersion: 1,
    tickets: raw.tickets.map(parseTicket),
  };
}

function isActiveState(state: EnrollmentTicketState): boolean {
  return state === "waiting-offer" || state === "offer-locked";
}

export class DeviceEnrollmentService {
  readonly path: string;
  private readonly config: Config;
  private readonly vaultKey: Buffer;
  private readonly registry: HostDeviceRegistry;
  private readonly hostKey: HostIdentityKey;
  private readonly tracer: ConformanceTracer;
  private readonly audit?: DeviceAuditSink;
  private readonly now: () => number;
  private readonly checkpointPublicKey?: string;
  private readonly crypto: RemoteCryptoProvider;
  private tickets: StoredEnrollmentTicket[] = [];
  private persistedTickets: StoredEnrollmentTicket[] = [];
  private corrupt = false;
  private lastStatKey: string | undefined;

  constructor(
    config: Config,
    vaultKey: Buffer,
    registry: HostDeviceRegistry,
    hostKey: HostIdentityKey,
    options: DeviceEnrollmentServiceOptions = {},
  ) {
    this.config = config;
    this.vaultKey = vaultKey;
    this.registry = registry;
    this.hostKey = hostKey;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.audit = options.audit;
    this.now = options.now ?? (() => Date.now());
    this.checkpointPublicKey = options.checkpointPublicKey ?? config.remote?.checkpointPublicKey;
    this.crypto = options.crypto ?? nodeRemoteCrypto;
    this.path = options.enrollmentsPath ?? join(config.stateDir, "remote", "enrollments.sealed");
    this.loadAndReconcile();
  }

  private statKey(): string | undefined {
    try {
      const info = statSync(this.path);
      return `${info.mtimeMs}:${info.size}:${info.ino}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  refreshIfChanged(): boolean {
    let key: string | undefined;
    try {
      key = this.statKey();
    } catch {
      this.corrupt = true;
      this.tickets = [];
      return false;
    }
    if (key !== this.lastStatKey) {
      this.loadAndReconcile();
    }
    return !this.corrupt;
  }

  private loadAndReconcile(): void {
    if (!existsSync(this.path)) {
      this.tickets = [];
      this.persistedTickets = [];
      this.corrupt = false;
      this.lastStatKey = undefined;
      return;
    }
    try {
      const store = unsealWith(this.vaultKey, ENROLLMENTS_SCOPE, readFileSync(this.path, "utf8"), parseStore);
      this.tickets = store.tickets;
      this.persistedTickets = structuredClone(store.tickets);
      this.corrupt = false;
      this.lastStatKey = this.statKey();
    } catch {
      this.tickets = [];
      this.persistedTickets = [];
      this.corrupt = true;
      this.lastStatKey = undefined;
      return;
    }
    let changed = false;
    if (this.registry.isHealthy()) {
      for (const ticket of this.tickets) {
        if (ticket.state === "committed") continue;
        const enrolled = this.registry.findEnrolledByTicketId(ticket.ticketId);
        if (enrolled) {
          ticket.state = "committed";
          ticket.committedPublicKey = enrolled.publicKey;
          ticket.settledAt = ticket.settledAt ?? Date.parse(enrolled.createdAt);
          delete ticket.abortReason;
          changed = true;
          if (this.tracer.enabled) {
            this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.reconciled-committed", {
              deviceId: enrolled.id,
            });
          }
        }
      }
    }
    if (this.sweepInternal() || changed) {
      this.persist();
    }
  }

  private persist(): void {
    const cutoff = this.now() - SETTLED_TICKET_RETENTION_MS;
    const active = this.tickets.filter(ticket => isActiveState(ticket.state));
    const settled = this.tickets
      .filter(ticket => !isActiveState(ticket.state) && (ticket.settledAt ?? ticket.expiresAt) >= cutoff)
      .sort((a, b) => (b.settledAt ?? b.expiresAt) - (a.settledAt ?? a.expiresAt))
      .slice(0, MAX_SETTLED_TICKETS);
    const nextTickets = [...active, ...settled];
    try {
      writeSealed(this.path, this.vaultKey, ENROLLMENTS_SCOPE, {
        schemaVersion: 1,
        tickets: nextTickets,
      } satisfies EnrollmentsStoreFile);
    } catch (error) {
      this.tickets = structuredClone(this.persistedTickets);
      this.lastStatKey = undefined;
      throw error;
    }
    this.tickets = nextTickets;
    this.persistedTickets = structuredClone(nextTickets);
    this.lastStatKey = this.statKey();
  }

  private isAuthorizerActiveOwner(authorizerDeviceId: string): boolean {
    if (authorizerDeviceId === "host-cli") return true;
    const device = this.registry.findById(authorizerDeviceId);
    return Boolean(device && device.role === "owner");
  }

  private sweepInternal(): boolean {
    const current = this.now();
    let changed = false;
    for (const ticket of this.tickets) {
      if (!isActiveState(ticket.state)) continue;
      if (current >= ticket.expiresAt) {
        ticket.state = "expired";
        ticket.settledAt = current;
        changed = true;
        if (this.tracer.enabled) {
          this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.expired", {
            deviceId: ticket.deviceId,
          });
        }
      } else if (!this.isAuthorizerActiveOwner(ticket.authorizerDeviceId)) {
        ticket.state = "aborted";
        ticket.abortReason = "revoked";
        ticket.settledAt = current;
        changed = true;
        if (this.tracer.enabled) {
          this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.aborted", {
            reason: "revoked",
          });
        }
      }
    }
    return changed;
  }

  private sweepAndPersist(): void {
    this.refreshIfChanged();
    if (this.corrupt) {
      throw new EnrollmentError("corrupt-enrollments", "Enrollment store failed integrity validation", 503);
    }
    this.registry.refreshIfChanged();
    if (!this.registry.isHealthy()) {
      throw new EnrollmentError("corrupt-enrollments", "Device registry failed integrity validation", 503);
    }
    if (this.sweepInternal()) this.persist();
  }

  private buildTicketResponse(ticket: StoredEnrollmentTicket): EnrollmentTicketResponse {
    const expiresAt = new Date(ticket.expiresAt).toISOString();
    const machineLabel = this.config.machine?.label ?? "Infinite host";
    const connectOrigin = this.config.remote?.relay?.publicUrl ?? this.config.remote?.relay?.url ?? this.config.origin;
    const relayed = Boolean(this.config.remote?.relay);
    const hostGrantSig = signEnrollmentHostGrant({
      hostPrivateKeySeed: this.hostKey.privateKeySeed,
      ticketId: ticket.ticketId,
      deviceId: ticket.deviceId,
      machineId: ticket.machineId,
      hostPublicKey: this.hostKey.publicKey,
      ...(this.checkpointPublicKey ? { checkpointPublicKey: this.checkpointPublicKey } : {}),
      role: ticket.role,
      label: ticket.label,
      sessionId: ticket.sessionId,
      authorizerEphemeralPub: ticket.authorizerEphemeralPub,
      expiresAt,
      crypto: this.crypto,
    });
    return {
      ticketId: ticket.ticketId,
      deviceId: ticket.deviceId,
      machineId: ticket.machineId,
      machineLabel,
      hostPublicKey: this.hostKey.publicKey,
      ...(this.checkpointPublicKey ? { checkpointPublicKey: this.checkpointPublicKey } : {}),
      role: ticket.role,
      label: ticket.label,
      connectOrigin,
      relayed,
      expiresAt,
      hostGrantSig,
    };
  }

  createTicket(req: CreateEnrollmentTicketRequest, authorizerDeviceId: string): EnrollmentTicketResponse {
    this.sweepAndPersist();
    if (
      !LOWER_UUID.test(req.requestId)
      || !ROLES.has(req.role)
      || !HEX_32.test(req.sessionId)
      || !HEX_32.test(req.authorizerEphemeralPub)
      || req.authorizerEphemeralPub === ZERO_HEX_32
    ) {
      throw new EnrollmentError("invalid-enrollment-request", "Invalid enrollment ticket request", 400);
    }
    const label = cleanLabel(req.label);
    if (!this.isAuthorizerActiveOwner(authorizerDeviceId)) {
      throw new EnrollmentError("authorizer-forbidden", "Only an active owner device or host CLI can create enrollment tickets", 403);
    }
    const digest = requestDigestOf(req, label);
    const existing = this.tickets.find(ticket => ticket.requestId === req.requestId);
    if (existing) {
      if (existing.requestDigest === digest && existing.authorizerDeviceId === authorizerDeviceId) {
        return this.buildTicketResponse(existing);
      }
      throw new EnrollmentError("enrollment-request-conflict", "Enrollment requestId was already used with a different payload", 409);
    }
    const activeCount = this.tickets.filter(ticket => isActiveState(ticket.state)).length;
    if (activeCount >= MAX_ACTIVE_ENROLLMENT_TICKETS) {
      throw new EnrollmentError("enrollment-busy", "Too many active enrollment tickets", 429);
    }
    const createdAt = this.now();
    const ticket: StoredEnrollmentTicket = {
      ticketId: randomUUID().toLowerCase(),
      requestId: req.requestId,
      requestDigest: digest,
      deviceId: randomUUID().toLowerCase(),
      machineId: this.hostKey.machineId,
      role: req.role,
      label,
      sessionId: req.sessionId,
      authorizerDeviceId,
      authorizerEphemeralPub: req.authorizerEphemeralPub,
      state: "waiting-offer",
      createdAt,
      expiresAt: createdAt + ENROLL_SESSION_TIMEOUT_MS,
    };
    this.tickets.push(ticket);
    this.persist();
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.created", {
        deviceId: ticket.deviceId,
        role: ticket.role,
        authorizerDeviceId,
      });
    }
    this.audit?.({
      action: "device.enrollment-minted",
      actor: { kind: authorizerDeviceId === "host-cli" ? "host-cli" : "device", id: authorizerDeviceId },
      object: { kind: "enrollment", id: ticket.ticketId },
      detail: { deviceId: ticket.deviceId, role: ticket.role },
    });
    return this.buildTicketResponse(ticket);
  }

  getActiveTicketBySessionId(sessionId: string): StoredEnrollmentTicket | undefined {
    this.refreshIfChanged();
    if (this.corrupt || !HEX_32.test(sessionId)) return undefined;
    if (this.sweepInternal()) this.persist();
    return this.tickets.find(ticket => ticket.sessionId === sessionId && isActiveState(ticket.state));
  }

  getMailboxTicketBySessionId(sessionId: string): StoredEnrollmentTicket | undefined {
    this.refreshIfChanged();
    if (this.corrupt || !HEX_32.test(sessionId)) return undefined;
    if (this.sweepInternal()) this.persist();
    const current = this.now();
    return this.tickets.find(ticket => ticket.sessionId === sessionId && ticket.state !== "expired" && current < ticket.expiresAt);
  }

  lockOffer(sessionId: string, targetEphemeralPub: string): StoredEnrollmentTicket | undefined {
    if (this.corrupt || !HEX_32.test(sessionId) || !HEX_32.test(targetEphemeralPub) || targetEphemeralPub === ZERO_HEX_32) {
      return undefined;
    }
    this.sweepAndPersist();
    const ticket = this.tickets.find(item => item.sessionId === sessionId && isActiveState(item.state));
    if (!ticket) return undefined;
    if (ticket.state === "waiting-offer") {
      ticket.state = "offer-locked";
      ticket.lockedTargetEphemeralPub = targetEphemeralPub;
      this.persist();
      if (this.tracer.enabled) {
        this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.offer-locked", {
          deviceId: ticket.deviceId,
        });
      }
      return ticket;
    }
    return ticket.lockedTargetEphemeralPub === targetEphemeralPub ? ticket : undefined;
  }

  commitTicket(
    ticketId: string,
    input: CommitEnrollmentRequest,
    callerDeviceId: string,
  ): CommitEnrollmentResponse {
    this.sweepAndPersist();
    if (
      !LOWER_UUID.test(ticketId)
      || !LOWER_UUID.test(input.requestId)
      || !HEX_32.test(input.sessionId)
      || !LOWER_UUID.test(input.deviceId)
      || !HEX_32.test(input.devicePublicKey)
      || !HEX_32.test(input.transcriptHash)
      || !HEX_64.test(input.targetCommitSig)
    ) {
      throw new EnrollmentError("invalid-enrollment-request", "Invalid enrollment commit payload", 400);
    }
    const commitDigest = commitDigestOf(ticketId, input);
    const sameCommitRequest = this.tickets.find(item => item.commitRequestId === input.requestId);
    if (sameCommitRequest && sameCommitRequest.commitRequestDigest !== commitDigest) {
      throw new EnrollmentError("enrollment-request-conflict", "Commit requestId was already used with a different payload", 409);
    }
    const ticket = this.tickets.find(item => item.ticketId === ticketId);
    if (!ticket) {
      throw new EnrollmentError("enrollment-not-found", "Unknown enrollment ticket", 404);
    }
    if (ticket.authorizerDeviceId !== callerDeviceId || !this.isAuthorizerActiveOwner(callerDeviceId)) {
      if (isActiveState(ticket.state) && !this.isAuthorizerActiveOwner(ticket.authorizerDeviceId)) {
        ticket.state = "aborted";
        ticket.abortReason = "revoked";
        ticket.settledAt = this.now();
        this.persist();
      }
      throw new EnrollmentError("authorizer-revoked", "Enrollment authorizer is not an active owner", 403);
    }
    if (ticket.state === "committed") {
      const sameKey = ticket.deviceId === input.deviceId
        && ticket.sessionId === input.sessionId
        && ticket.committedPublicKey === input.devicePublicKey;
      const sameTranscript = ticket.committedTranscriptHash !== undefined
        ? ticket.committedTranscriptHash === input.transcriptHash
        : verifyEnrollmentTargetCommit({
            devicePublicKey: input.devicePublicKey,
            ticketId: ticket.ticketId,
            machineId: ticket.machineId,
            hostPublicKey: this.hostKey.publicKey,
            deviceId: ticket.deviceId,
            role: ticket.role,
            transcriptHash: input.transcriptHash,
            targetCommitSig: input.targetCommitSig,
            crypto: this.crypto,
          });
      if (sameKey && sameTranscript) {
        if (ticket.committedTranscriptHash === undefined || ticket.commitRequestId === undefined) {
          ticket.committedTranscriptHash = input.transcriptHash;
          ticket.commitRequestId = input.requestId;
          ticket.commitRequestDigest = commitDigest;
          this.persist();
        }
        return { committed: true, deviceId: ticket.deviceId };
      }
      throw new EnrollmentError("ticket-already-consumed", "Enrollment ticket was already consumed", 409);
    }
    if (!isActiveState(ticket.state)) {
      throw new EnrollmentError(
        ticket.state === "expired" ? "ticket-expired" : "ticket-not-active",
        `Enrollment ticket is ${ticket.state}`,
        409,
      );
    }
    if (this.now() >= ticket.expiresAt) {
      ticket.state = "expired";
      ticket.settledAt = this.now();
      this.persist();
      throw new EnrollmentError("ticket-expired", "Enrollment ticket expired", 409);
    }
    if (input.sessionId !== ticket.sessionId || input.deviceId !== ticket.deviceId) {
      throw new EnrollmentError("invalid-enrollment-request", "Commit payload does not match enrollment ticket", 400);
    }
    if (!isValidEd25519PublicKeyHex(input.devicePublicKey, this.crypto)) {
      ticket.state = "aborted";
      ticket.abortReason = "protocol_error";
      ticket.settledAt = this.now();
      this.persist();
      throw new EnrollmentError("invalid-commit-signature", "Candidate device public key is invalid", 400);
    }
    const validCommitSig = verifyEnrollmentTargetCommit({
      devicePublicKey: input.devicePublicKey,
      ticketId: ticket.ticketId,
      machineId: ticket.machineId,
      hostPublicKey: this.hostKey.publicKey,
      deviceId: ticket.deviceId,
      role: ticket.role,
      transcriptHash: input.transcriptHash,
      targetCommitSig: input.targetCommitSig,
      crypto: this.crypto,
    });
    if (!validCommitSig) {
      ticket.state = "aborted";
      ticket.abortReason = "protocol_error";
      ticket.settledAt = this.now();
      this.persist();
      throw new EnrollmentError("invalid-commit-signature", "Target commit signature verification failed", 400);
    }
    const nowMs = this.now();
    this.registry.enrollDevice(
      {
        id: ticket.deviceId,
        label: ticket.label,
        role: ticket.role,
        publicKey: input.devicePublicKey,
        minProtocolVersion: 2,
        createdAt: new Date(nowMs).toISOString(),
        enrolledVia: "ticket",
        ticketId: ticket.ticketId,
      },
      { kind: callerDeviceId === "host-cli" ? "host-cli" : "device", id: callerDeviceId },
    );
    ticket.state = "committed";
    ticket.committedPublicKey = input.devicePublicKey;
    ticket.committedTranscriptHash = input.transcriptHash;
    ticket.commitRequestId = input.requestId;
    ticket.commitRequestDigest = commitDigest;
    ticket.settledAt = nowMs;
    this.persist();
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.committed", {
        deviceId: ticket.deviceId,
        role: ticket.role,
      });
    }
    return { committed: true, deviceId: ticket.deviceId };
  }

  abortTicket(
    ticketId: string,
    reason: EnrollmentAbortReason,
    callerDeviceId: string,
  ): EnrollmentTicketStatusView {
    this.sweepAndPersist();
    if (!LOWER_UUID.test(ticketId) || !ABORT_REASONS.has(reason)) {
      throw new EnrollmentError("invalid-enrollment-request", "Invalid abort request", 400);
    }
    const ticket = this.tickets.find(item => item.ticketId === ticketId);
    if (!ticket) {
      throw new EnrollmentError("enrollment-not-found", "Unknown enrollment ticket", 404);
    }
    if (callerDeviceId !== "host-cli" && ticket.authorizerDeviceId !== callerDeviceId) {
      throw new EnrollmentError("authorizer-forbidden", "Only the ticket authorizer can abort this enrollment", 403);
    }
    if (isActiveState(ticket.state)) {
      ticket.state = "aborted";
      ticket.abortReason = reason;
      ticket.settledAt = this.now();
      this.persist();
      if (this.tracer.enabled) {
        this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.aborted", { reason });
      }
      this.audit?.({
        action: "device.enrollment-aborted",
        actor: { kind: callerDeviceId === "host-cli" ? "host-cli" : "device", id: callerDeviceId },
        object: { kind: "enrollment", id: ticket.ticketId },
        detail: { deviceId: ticket.deviceId, reason },
      });
    }
    return this.toView(ticket);
  }

  abortForAuthorizer(authorizerDeviceId: string): number {
    if (this.corrupt) return 0;
    const nowMs = this.now();
    let count = 0;
    for (const ticket of this.tickets) {
      if (ticket.authorizerDeviceId === authorizerDeviceId && isActiveState(ticket.state)) {
        ticket.state = "aborted";
        ticket.abortReason = "revoked";
        ticket.settledAt = nowMs;
        count++;
        if (this.tracer.enabled) {
          this.tracer.record("remote-enrollment", ticket.ticketId, "ticket.aborted", { reason: "revoked" });
        }
        this.audit?.({
          action: "device.enrollment-aborted",
          actor: { kind: "host", id: "revocation" },
          object: { kind: "enrollment", id: ticket.ticketId },
          detail: { deviceId: ticket.deviceId, reason: "revoked" },
        });
      }
    }
    if (count > 0) this.persist();
    return count;
  }

  getTicketStatus(ticketId: string, callerDeviceId: string): EnrollmentTicketStatusView {
    this.sweepAndPersist();
    if (!LOWER_UUID.test(ticketId)) {
      throw new EnrollmentError("invalid-enrollment-request", "Invalid enrollment ticket identifier", 400);
    }
    if (!this.isAuthorizerActiveOwner(callerDeviceId)) {
      throw new EnrollmentError("authorizer-forbidden", "Only an active owner can inspect enrollment tickets", 403);
    }
    const ticket = this.tickets.find(item => item.ticketId === ticketId);
    if (!ticket) {
      throw new EnrollmentError("enrollment-not-found", "Unknown enrollment ticket", 404);
    }
    return this.toView(ticket);
  }

  listTickets(): StoredEnrollmentTicket[] {
    this.sweepAndPersist();
    return structuredClone(this.tickets);
  }

  private toView(ticket: StoredEnrollmentTicket): EnrollmentTicketStatusView {
    return {
      ticketId: ticket.ticketId,
      deviceId: ticket.deviceId,
      machineId: ticket.machineId,
      role: ticket.role,
      label: ticket.label,
      state: ticket.state,
      ...(ticket.abortReason !== undefined ? { abortReason: ticket.abortReason } : {}),
      createdAt: new Date(ticket.createdAt).toISOString(),
      expiresAt: new Date(ticket.expiresAt).toISOString(),
      ...(ticket.settledAt !== undefined ? { settledAt: new Date(ticket.settledAt).toISOString() } : {}),
    };
  }
}
