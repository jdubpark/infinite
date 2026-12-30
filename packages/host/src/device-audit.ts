import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DeviceAuditEvent } from "./device-registry.js";
import type { Config } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

export const DEVICE_AUDIT_SCOPE = "remote-device-audit-v1";
const MAX_DEVICE_AUDIT_ENTRIES = 500;
const FORBIDDEN_SECRET_KEYS = new Set(["token", "privateKeySeed", "sessionSecret", "ephemeralPrivateKey"]);

export interface StoredDeviceAuditEntry extends DeviceAuditEvent {
  recordedAt: string;
}

interface DeviceAuditStoreFile {
  schemaVersion: 1;
  entries: StoredDeviceAuditEntry[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

function parseStore(raw: unknown): DeviceAuditStoreFile {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.entries)) {
    throw new Error("Invalid device audit store");
  }
  const entries: StoredDeviceAuditEntry[] = [];
  for (const item of raw.entries) {
    if (
      !isPlainRecord(item)
      || typeof item.action !== "string"
      || !isPlainRecord(item.actor)
      || typeof item.actor.kind !== "string"
      || typeof item.actor.id !== "string"
      || !isPlainRecord(item.object)
      || typeof item.object.kind !== "string"
      || typeof item.object.id !== "string"
      || !isPlainRecord(item.detail)
      || typeof item.recordedAt !== "string"
    ) {
      throw new Error("Invalid device audit entry");
    }
    entries.push({
      action: item.action as DeviceAuditEvent["action"],
      actor: { kind: item.actor.kind as DeviceAuditEvent["actor"]["kind"], id: item.actor.id },
      object: { kind: item.object.kind as DeviceAuditEvent["object"]["kind"], id: item.object.id },
      detail: sanitizeDetail(item.detail),
      recordedAt: item.recordedAt,
    });
  }
  return { schemaVersion: 1, entries };
}

export class SealedDeviceAuditLog {
  readonly path: string;
  private readonly vaultKey: Buffer;
  private readonly now: () => number;
  private entries: StoredDeviceAuditEntry[] = [];

  constructor(config: Config, vaultKey: Buffer, options: { now?: () => number; auditPath?: string } = {}) {
    this.vaultKey = vaultKey;
    this.now = options.now ?? (() => Date.now());
    this.path = options.auditPath ?? join(config.stateDir, "remote", "device-audit.sealed");
    this.load();
  }

  private load(): void {
    if (!existsSync(this.path)) {
      this.entries = [];
      return;
    }
    try {
      const store = unsealWith(this.vaultKey, DEVICE_AUDIT_SCOPE, readFileSync(this.path, "utf8"), parseStore);
      this.entries = store.entries;
    } catch {
      this.entries = [];
    }
  }

  append(event: DeviceAuditEvent): void {
    this.load();
    this.entries.push({
      action: event.action,
      actor: { kind: event.actor.kind, id: event.actor.id },
      object: { kind: event.object.kind, id: event.object.id },
      detail: sanitizeDetail(event.detail),
      recordedAt: new Date(this.now()).toISOString(),
    });
    if (this.entries.length > MAX_DEVICE_AUDIT_ENTRIES) {
      this.entries = this.entries.slice(this.entries.length - MAX_DEVICE_AUDIT_ENTRIES);
    }
    writeSealed(this.path, this.vaultKey, DEVICE_AUDIT_SCOPE, {
      schemaVersion: 1,
      entries: this.entries,
    } satisfies DeviceAuditStoreFile);
  }

  list(): StoredDeviceAuditEntry[] {
    this.load();
    return structuredClone(this.entries);
  }
}
