import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  HEX_32,
  isValidEd25519PublicKeyHex,
  keyFromHash,
  LOWER_UUID,
  verifyUpgradeV2,
  type ProtocolVersion,
  type RemoteCryptoProvider,
} from "@infinite/remote/protocol";
import { hashToken } from "./config.js";
import type { PairedDevice } from "./device-control.js";
import { nodeRemoteCrypto } from "./remote-crypto.js";
import type { Config, PublicDeviceEntry, Role } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

export const DEVICE_REGISTRY_SCOPE = "remote-device-registry-v2";

export interface ConformanceTracer {
  readonly enabled: boolean;
  record(subsystem: string, entityId: string, kind: string, payload?: Record<string, unknown>): void;
}

export const NOOP_TRACER: ConformanceTracer = {
  enabled: false,
  record() {},
};

export interface DeviceAuditEvent {
  action:
    | "device.enrolled"
    | "device.upgraded-v2"
    | "device.protocol-latched"
    | "device.revoked"
    | "device.enrollment-minted"
    | "device.enrollment-aborted";
  actor: { kind: "device" | "host-cli" | "host"; id: string };
  object: { kind: "device" | "enrollment"; id: string };
  detail: Record<string, unknown>;
}

export type DeviceAuditSink = (event: DeviceAuditEvent) => void;

export interface UpgradedV1DeviceRecord {
  publicKey: string;
  minProtocolVersion: ProtocolVersion;
  upgradedAt: string;
  latchedAt?: string;
}

export interface RevokedDeviceRecord {
  revokedAt: string;
  revokedBy: string;
}

export interface DeviceRegistryOverlay {
  schemaVersion: 1;
  updatedAt: string;
  enrolledDevices: PublicDeviceEntry[];
  upgradedV1Devices: Record<string, UpgradedV1DeviceRecord>;
  revokedDevices: Record<string, RevokedDeviceRecord>;
}

export type DeviceRegistryErrorCode =
  | "corrupt-registry"
  | "last-owner-device"
  | "device-not-found"
  | "duplicate-public-key"
  | "invalid-public-key"
  | "invalid-signature"
  | "device-revoked"
  | "duplicate-device-id"
  | "upgrade-conflict"
  | "legacy-device-id-not-uuid";

export class HostDeviceRegistryError extends Error {
  readonly code: DeviceRegistryErrorCode;
  readonly status: number;
  constructor(code: DeviceRegistryErrorCode, message: string, status: number) {
    super(message);
    this.name = "HostDeviceRegistryError";
    this.code = code;
    this.status = status;
  }
}

export interface HostDeviceRegistryOptions {
  tracer?: ConformanceTracer;
  audit?: DeviceAuditSink;
  now?: () => number;
  onRevoke?: (deviceId: string) => void;
  crypto?: RemoteCryptoProvider;
  registryPath?: string;
}

const ROLES = new Set<string>(["owner", "controller", "viewer"]);
const ENROLLED_VIA = new Set<string>(["cli", "ticket", "v1-upgrade"]);

function cleanLabel(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
  if (cleaned.length < 1 || cleaned.length > 80) {
    throw new Error("Device label must be 1 to 80 characters");
  }
  return cleaned;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePublicDeviceEntry(value: unknown, crypto: RemoteCryptoProvider): PublicDeviceEntry {
  if (!isPlainRecord(value)) throw new Error("Invalid device registry entry");
  const { id, label, role, publicKey, minProtocolVersion, createdAt, enrolledVia, ticketId } = value;
  const allowedKeys = new Set(["id", "label", "role", "publicKey", "minProtocolVersion", "createdAt", "enrolledVia", "ticketId"]);
  if (Object.keys(value).some(key => !allowedKeys.has(key))) throw new Error("Unexpected device entry field");
  if (
    typeof id !== "string" || !LOWER_UUID.test(id)
    || typeof label !== "string" || cleanLabel(label) !== label
    || typeof role !== "string" || !ROLES.has(role)
    || typeof publicKey !== "string" || !isValidEd25519PublicKeyHex(publicKey, crypto)
    || (minProtocolVersion !== 1 && minProtocolVersion !== 2)
    || typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt))
    || (enrolledVia !== undefined && (typeof enrolledVia !== "string" || !ENROLLED_VIA.has(enrolledVia)))
    || (ticketId !== undefined && (typeof ticketId !== "string" || !LOWER_UUID.test(ticketId)))
  ) {
    throw new Error("Invalid device registry entry");
  }
  return {
    id,
    label,
    role: role as Role,
    publicKey,
    minProtocolVersion,
    createdAt,
    ...(enrolledVia !== undefined ? { enrolledVia: enrolledVia as PublicDeviceEntry["enrolledVia"] } : {}),
    ...(ticketId !== undefined ? { ticketId } : {}),
  };
}

function parseOverlay(raw: unknown, crypto: RemoteCryptoProvider): DeviceRegistryOverlay {
  if (!isPlainRecord(raw)) throw new Error("Invalid device registry overlay");
  if (
    Object.keys(raw).length !== 5
    || raw.schemaVersion !== 1
    || typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))
    || !Array.isArray(raw.enrolledDevices)
    || !isPlainRecord(raw.upgradedV1Devices)
    || !isPlainRecord(raw.revokedDevices)
  ) {
    throw new Error("Invalid device registry schema");
  }
  const enrolledDevices = raw.enrolledDevices.map(entry => parsePublicDeviceEntry(entry, crypto));
  const upgradedV1Devices: Record<string, UpgradedV1DeviceRecord> = {};
  for (const [deviceId, item] of Object.entries(raw.upgradedV1Devices)) {
    if (!deviceId || deviceId.length > 128 || /[\x00-\x1f\x7f]/.test(deviceId) || !isPlainRecord(item)) {
      throw new Error("Invalid upgraded device entry");
    }
    const allowed = new Set(["publicKey", "minProtocolVersion", "upgradedAt", "latchedAt"]);
    if (Object.keys(item).some(key => !allowed.has(key))) throw new Error("Unexpected upgraded device field");
    if (
      typeof item.publicKey !== "string" || !isValidEd25519PublicKeyHex(item.publicKey, crypto)
      || (item.minProtocolVersion !== 1 && item.minProtocolVersion !== 2)
      || typeof item.upgradedAt !== "string" || !Number.isFinite(Date.parse(item.upgradedAt))
      || (item.latchedAt !== undefined && (typeof item.latchedAt !== "string" || !Number.isFinite(Date.parse(item.latchedAt))))
    ) {
      throw new Error("Invalid upgraded device record");
    }
    upgradedV1Devices[deviceId] = {
      publicKey: item.publicKey,
      minProtocolVersion: item.minProtocolVersion,
      upgradedAt: item.upgradedAt,
      ...(item.latchedAt !== undefined ? { latchedAt: item.latchedAt } : {}),
    };
  }
  const revokedDevices: Record<string, RevokedDeviceRecord> = {};
  for (const [deviceId, item] of Object.entries(raw.revokedDevices)) {
    if (!deviceId || deviceId.length > 128 || /[\x00-\x1f\x7f]/.test(deviceId) || !isPlainRecord(item)) {
      throw new Error("Invalid revoked device entry");
    }
    if (
      Object.keys(item).length !== 2
      || typeof item.revokedAt !== "string" || !Number.isFinite(Date.parse(item.revokedAt))
      || typeof item.revokedBy !== "string" || !item.revokedBy.length || item.revokedBy.length > 128
    ) {
      throw new Error("Invalid revoked device record");
    }
    revokedDevices[deviceId] = { revokedAt: item.revokedAt, revokedBy: item.revokedBy };
  }
  return {
    schemaVersion: 1,
    updatedAt: raw.updatedAt,
    enrolledDevices,
    upgradedV1Devices,
    revokedDevices,
  };
}

function emptyOverlay(nowIso: string): DeviceRegistryOverlay {
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    enrolledDevices: [],
    upgradedV1Devices: {},
    revokedDevices: {},
  };
}

export class HostDeviceRegistry {
  readonly path: string;
  private readonly config: Config;
  private readonly vaultKey: Buffer;
  private readonly tracer: ConformanceTracer;
  private readonly audit?: DeviceAuditSink;
  private readonly now: () => number;
  private readonly onRevoke?: (deviceId: string) => void;
  private readonly crypto: RemoteCryptoProvider;
  private overlay: DeviceRegistryOverlay;
  private corrupt = false;
  private lastStatKey: string | undefined;

  constructor(config: Config, vaultKey: Buffer, options: HostDeviceRegistryOptions = {}) {
    this.config = config;
    this.vaultKey = vaultKey;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.audit = options.audit;
    this.now = options.now ?? (() => Date.now());
    this.onRevoke = options.onRevoke;
    this.crypto = options.crypto ?? nodeRemoteCrypto;
    this.path = options.registryPath ?? join(config.stateDir, "remote", "device-registry.sealed");
    this.overlay = emptyOverlay(new Date(this.now()).toISOString());
    this.loadFromDisk();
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

  private loadFromDisk(): void {
    if (!existsSync(this.path)) {
      this.corrupt = false;
      this.lastStatKey = undefined;
      this.overlay = emptyOverlay(new Date(this.now()).toISOString());
      return;
    }
    try {
      const raw = readFileSync(this.path, "utf8");
      this.overlay = unsealWith(this.vaultKey, DEVICE_REGISTRY_SCOPE, raw, value => parseOverlay(value, this.crypto));
      this.corrupt = false;
      this.lastStatKey = this.statKey();
    } catch {
      this.corrupt = true;
      this.overlay = emptyOverlay(new Date(this.now()).toISOString());
      this.lastStatKey = undefined;
    }
  }

  private persistNext(next: DeviceRegistryOverlay): void {
    next.updatedAt = new Date(this.now()).toISOString();
    try {
      writeSealed(this.path, this.vaultKey, DEVICE_REGISTRY_SCOPE, next);
    } catch (error) {
      this.lastStatKey = undefined;
      throw error;
    }
    this.overlay = next;
    this.corrupt = false;
    this.lastStatKey = this.statKey();
  }

  private assertHealthy(): void {
    this.refreshIfChanged();
    if (this.corrupt) {
      throw new HostDeviceRegistryError("corrupt-registry", "Device registry failed integrity validation", 503);
    }
  }

  isHealthy(): boolean {
    return !this.corrupt;
  }

  refreshIfChanged(): boolean {
    let key: string | undefined;
    try {
      key = this.statKey();
    } catch {
      this.corrupt = true;
      this.overlay = emptyOverlay(new Date(this.now()).toISOString());
      return false;
    }
    if (key === undefined) {
      if (this.lastStatKey !== undefined || this.corrupt) {
        this.loadFromDisk();
      }
      return !this.corrupt;
    }
    if (key !== this.lastStatKey || this.corrupt) {
      this.loadFromDisk();
    }
    return !this.corrupt;
  }

  listActive(): PairedDevice[] {
    if (this.corrupt) return [];
    const byId = new Map<string, PairedDevice>();
    for (const token of this.config.tokens) {
      if (Object.hasOwn(this.overlay.revokedDevices, token.id)) continue;
      const upgraded = this.overlay.upgradedV1Devices[token.id];
      byId.set(token.id, {
        id: token.id,
        label: token.label,
        role: token.role,
        hash: token.hash,
        ...(token.directOnly ? { directOnly: true } : {}),
        ...(upgraded
          ? { publicKey: upgraded.publicKey, minProtocolVersion: upgraded.minProtocolVersion }
          : { minProtocolVersion: 1 }),
      });
    }
    for (const device of this.config.devices ?? []) {
      if (Object.hasOwn(this.overlay.revokedDevices, device.id)) continue;
      const upgraded = this.overlay.upgradedV1Devices[device.id];
      const existing = byId.get(device.id);
      const minProtocolVersion: ProtocolVersion = upgraded?.minProtocolVersion === 2 || device.minProtocolVersion === 2 ? 2 : 1;
      byId.set(device.id, {
        ...existing,
        id: device.id,
        label: device.label,
        role: device.role,
        publicKey: upgraded?.publicKey ?? device.publicKey,
        minProtocolVersion,
        createdAt: device.createdAt,
        ...(device.enrolledVia ? { enrolledVia: device.enrolledVia } : {}),
        ...(device.ticketId ? { ticketId: device.ticketId } : {}),
      });
    }
    for (const enrolled of this.overlay.enrolledDevices) {
      if (Object.hasOwn(this.overlay.revokedDevices, enrolled.id)) continue;
      const upgraded = this.overlay.upgradedV1Devices[enrolled.id];
      const minProtocolVersion: ProtocolVersion = upgraded?.minProtocolVersion === 2 || enrolled.minProtocolVersion === 2 ? 2 : 1;
      byId.set(enrolled.id, {
        id: enrolled.id,
        label: enrolled.label,
        role: enrolled.role,
        publicKey: upgraded?.publicKey ?? enrolled.publicKey,
        minProtocolVersion,
        createdAt: enrolled.createdAt,
        ...(enrolled.enrolledVia ? { enrolledVia: enrolled.enrolledVia } : {}),
        ...(enrolled.ticketId ? { ticketId: enrolled.ticketId } : {}),
      });
    }
    return [...byId.values()];
  }

  snapshotOverlay(): DeviceRegistryOverlay {
    this.assertHealthy();
    return structuredClone(this.overlay);
  }

  findById(deviceId: string): PairedDevice | undefined {
    if (this.corrupt) return undefined;
    return this.listActive().find(device => device.id === deviceId);
  }

  findByPublicKey(publicKey: string): PairedDevice | undefined {
    if (this.corrupt) return undefined;
    return this.listActive().find(device => device.publicKey === publicKey);
  }

  findEnrolledByTicketId(ticketId: string): PublicDeviceEntry | undefined {
    if (this.corrupt) return undefined;
    return this.overlay.enrolledDevices.find(entry => entry.ticketId === ticketId);
  }

  findByToken(token: string): PairedDevice | undefined {
    if (this.corrupt) return undefined;
    const digest = Buffer.from(hashToken(token), "hex");
    for (const entry of this.config.tokens) {
      if (Object.hasOwn(this.overlay.revokedDevices, entry.id)) continue;
      if (timingSafeEqual(digest, Buffer.from(entry.hash, "hex"))) {
        return this.findById(entry.id);
      }
    }
    return undefined;
  }

  findV1RemoteMatch(
    matches: (key: Uint8Array) => boolean,
  ): { status: "matched"; device: PairedDevice; key: Uint8Array } | { status: "downgrade-refused"; device: PairedDevice } | { status: "none" } {
    if (this.corrupt) return { status: "none" };
    for (const entry of this.config.tokens) {
      if (entry.directOnly || Object.hasOwn(this.overlay.revokedDevices, entry.id)) continue;
      const candidate = keyFromHash(entry.hash);
      if (!matches(candidate)) {
        candidate.fill(0);
        continue;
      }
      const resolved = this.findById(entry.id);
      if (!resolved) {
        candidate.fill(0);
        return { status: "none" };
      }
      if (resolved.minProtocolVersion === 2) {
        candidate.fill(0);
        return { status: "downgrade-refused", device: resolved };
      }
      return { status: "matched", device: resolved, key: candidate };
    }
    return { status: "none" };
  }

  upgradeV1Device(params: {
    deviceId: string;
    machineId: string;
    requestId: string;
    publicKey: string;
    signature: string;
  }): { deviceId: string; machineId: string; publicKey: string; minProtocolVersion: ProtocolVersion; upgradedAt: string } {
    this.assertHealthy();
    if (!LOWER_UUID.test(params.deviceId)) {
      throw new HostDeviceRegistryError("legacy-device-id-not-uuid", "Device identifier must be a lowercase UUID for v2 upgrade", 400);
    }
    const device = this.findById(params.deviceId);
    if (!device) {
      throw new HostDeviceRegistryError("device-not-found", "Device is unknown or revoked", 404);
    }
    if (!HEX_32.test(params.publicKey) || !isValidEd25519PublicKeyHex(params.publicKey, this.crypto)) {
      throw new HostDeviceRegistryError("invalid-public-key", "Device public key is invalid or small-order", 400);
    }
    if (!verifyUpgradeV2({ ...params, crypto: this.crypto })) {
      throw new HostDeviceRegistryError("invalid-signature", "Device upgrade signature verification failed", 400);
    }
    const existingUpgrade = this.overlay.upgradedV1Devices[params.deviceId];
    if (existingUpgrade) {
      if (existingUpgrade.publicKey === params.publicKey) {
        return {
          deviceId: params.deviceId,
          machineId: params.machineId,
          publicKey: existingUpgrade.publicKey,
          minProtocolVersion: existingUpgrade.minProtocolVersion,
          upgradedAt: existingUpgrade.upgradedAt,
        };
      }
      if (existingUpgrade.minProtocolVersion === 2) {
        throw new HostDeviceRegistryError("upgrade-conflict", "Device is already latched to a different v2 public key", 409);
      }
    }
    const ownerOfKey = this.findByPublicKey(params.publicKey);
    if (ownerOfKey && ownerOfKey.id !== params.deviceId) {
      throw new HostDeviceRegistryError("duplicate-public-key", "Device public key is already registered", 409);
    }
    const upgradedAt = new Date(this.now()).toISOString();
    const minProtocolVersion: ProtocolVersion = device.minProtocolVersion === 2 ? 2 : 1;
    const next = structuredClone(this.overlay);
    next.upgradedV1Devices[params.deviceId] = {
      publicKey: params.publicKey,
      minProtocolVersion,
      upgradedAt,
    };
    this.persistNext(next);
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", params.deviceId, "device.upgraded-v2", {
        role: device.role,
        minProtocolVersion,
      });
    }
    this.audit?.({
      action: "device.upgraded-v2",
      actor: { kind: "device", id: params.deviceId },
      object: { kind: "device", id: params.deviceId },
      detail: { role: device.role, publicKeySha256: sha256Hex(params.publicKey), minProtocolVersion },
    });
    return {
      deviceId: params.deviceId,
      machineId: params.machineId,
      publicKey: params.publicKey,
      minProtocolVersion,
      upgradedAt,
    };
  }

  latchProtocolV2(deviceId: string): PairedDevice {
    this.assertHealthy();
    const device = this.findById(deviceId);
    if (!device || !device.publicKey) {
      throw new HostDeviceRegistryError("device-not-found", "Device is unknown, revoked, or lacks a v2 public key", 404);
    }
    const existingUpgrade = this.overlay.upgradedV1Devices[deviceId];
    if (device.minProtocolVersion === 2 && (!existingUpgrade || existingUpgrade.latchedAt !== undefined)) {
      return device;
    }
    const latchedAt = new Date(this.now()).toISOString();
    const next = structuredClone(this.overlay);
    next.upgradedV1Devices[deviceId] = {
      publicKey: device.publicKey,
      minProtocolVersion: 2,
      upgradedAt: existingUpgrade?.upgradedAt ?? device.createdAt ?? latchedAt,
      latchedAt,
    };
    this.persistNext(next);
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", deviceId, "device.protocol-latched", {
        role: device.role,
        minProtocolVersion: 2,
      });
    }
    this.audit?.({
      action: "device.protocol-latched",
      actor: { kind: "device", id: deviceId },
      object: { kind: "device", id: deviceId },
      detail: { role: device.role, publicKeySha256: sha256Hex(device.publicKey), minProtocolVersion: 2 },
    });
    return { ...device, minProtocolVersion: 2 };
  }

  enrollDevice(
    entry: PublicDeviceEntry,
    actor: { kind: "device" | "host-cli"; id: string },
  ): PublicDeviceEntry {
    this.assertHealthy();
    const cleanedLabel = cleanLabel(entry.label);
    const normalized: PublicDeviceEntry = {
      id: entry.id,
      label: cleanedLabel,
      role: entry.role,
      publicKey: entry.publicKey,
      minProtocolVersion: 2,
      createdAt: entry.createdAt,
      ...(entry.enrolledVia !== undefined ? { enrolledVia: entry.enrolledVia } : {}),
      ...(entry.ticketId !== undefined ? { ticketId: entry.ticketId } : {}),
    };
    parsePublicDeviceEntry(normalized, this.crypto);
    if (normalized.ticketId) {
      const byTicket = this.overlay.enrolledDevices.find(item => item.ticketId === normalized.ticketId);
      if (byTicket) {
        if (byTicket.id === normalized.id && byTicket.publicKey === normalized.publicKey && byTicket.role === normalized.role) {
          return byTicket;
        }
        throw new HostDeviceRegistryError("duplicate-device-id", "Enrollment ticket was already recorded with different credentials", 409);
      }
    }
    if (this.findById(normalized.id) || Object.hasOwn(this.overlay.revokedDevices, normalized.id)) {
      throw new HostDeviceRegistryError("duplicate-device-id", "Device identifier already exists", 409);
    }
    if (this.findByPublicKey(normalized.publicKey)) {
      throw new HostDeviceRegistryError("duplicate-public-key", "Device public key is already registered", 409);
    }
    const next = structuredClone(this.overlay);
    next.enrolledDevices.push(normalized);
    this.persistNext(next);
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", normalized.id, "device.enrolled", {
        role: normalized.role,
        enrolledVia: normalized.enrolledVia ?? "cli",
        ...(normalized.ticketId ? { ticketId: normalized.ticketId } : {}),
      });
    }
    this.audit?.({
      action: "device.enrolled",
      actor,
      object: { kind: "device", id: normalized.id },
      detail: {
        role: normalized.role,
        publicKeySha256: sha256Hex(normalized.publicKey),
        enrolledVia: normalized.enrolledVia ?? "cli",
        ...(normalized.ticketId ? { ticketId: normalized.ticketId } : {}),
      },
    });
    return normalized;
  }

  revokeDevice(deviceId: string, revokedBy: string, actorKind: "device" | "host-cli" = "device"): void {
    this.assertHealthy();
    const active = this.listActive();
    const target = active.find(device => device.id === deviceId);
    if (!target) {
      throw new HostDeviceRegistryError("device-not-found", "Unknown or already revoked device", 404);
    }
    const ownerCount = active.filter(device => device.role === "owner").length;
    if (target.role === "owner" && ownerCount <= 1) {
      throw new HostDeviceRegistryError("last-owner-device", "Cannot revoke the last active owner device", 409);
    }
    const next = structuredClone(this.overlay);
    next.revokedDevices[deviceId] = {
      revokedAt: new Date(this.now()).toISOString(),
      revokedBy,
    };
    this.persistNext(next);
    this.onRevoke?.(deviceId);
    if (this.tracer.enabled) {
      this.tracer.record("remote-enrollment", deviceId, "device.revoked", {
        role: target.role,
        revokedBy,
      });
    }
    this.audit?.({
      action: "device.revoked",
      actor: { kind: actorKind, id: revokedBy },
      object: { kind: "device", id: deviceId },
      detail: {
        role: target.role,
        ...(target.publicKey ? { publicKeySha256: sha256Hex(target.publicKey) } : {}),
      },
    });
  }
}
