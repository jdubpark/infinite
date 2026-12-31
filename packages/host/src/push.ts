import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { unsealWith, writeSealed } from "./vault.js";

export interface PushDevice {
  deviceId: string;
  token: string;
  platform: "android" | "ios";
  generation: number;
  addedAt: string;
  expiresAt: string;
}
export type PushTarget = Pick<PushDevice, "deviceId" | "token" | "generation">;
export interface PushMessage { to: string; title: string; body: string; data: { url: string; machineId?: string }; channelId: "attention"; priority: "high" | "default"; collapseId: string }
export interface PushTicket { status: "ok" | "error"; id?: string; message?: string; details?: { error?: string } }
export type PushSender = (messages: PushMessage[]) => Promise<PushTicket[]>;

type StoredPushDevice = Omit<PushDevice, "generation" | "expiresAt"> & { generation?: number; expiresAt?: string };

const DAY_MS = 86_400_000;
export const DEFAULT_PUSH_REGISTRATION_DAYS = 90;

function parsePushDevices(value: unknown): StoredPushDevice[] {
  if (!Array.isArray(value)) throw new Error("Invalid push device store");
  return value.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid push device store");
    }
    const { deviceId, token, platform, addedAt, generation, expiresAt } = item as Record<string, unknown>;
    if (
      typeof deviceId !== "string"
      || typeof token !== "string"
      || (platform !== "android" && platform !== "ios")
      || typeof addedAt !== "string"
      || (generation !== undefined && (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1))
      || (expiresAt !== undefined && (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))))
    ) {
      throw new Error("Invalid push device store");
    }
    return {
      deviceId, token, platform, addedAt,
      ...(generation === undefined ? {} : { generation: generation as number }),
      ...(expiresAt === undefined ? {} : { expiresAt: expiresAt as string }),
    };
  });
}

const isCurrent = (row: StoredPushDevice): row is PushDevice => row.generation !== undefined && row.expiresAt !== undefined;
const target = (row: PushDevice): PushTarget => ({ deviceId: row.deviceId, token: row.token, generation: row.generation });

export class PushStore {
  private readonly file: string;
  private readonly key: Buffer;
  private readonly lifetimeMs: number;
  private readonly now: () => number;
  private readonly devices?: ReadonlySet<string> | (() => ReadonlySet<string> | undefined);
  private high = 0;
  constructor(stateDir: string, key: Buffer, options: { lifetimeDays?: number; now?: () => number; devices?: ReadonlySet<string> | (() => ReadonlySet<string> | undefined) } = {}) {
    this.file = join(stateDir, "push-devices.sealed");
    this.key = key;
    this.lifetimeMs = (options.lifetimeDays ?? DEFAULT_PUSH_REGISTRATION_DAYS) * DAY_MS;
    this.now = options.now ?? Date.now;
    this.devices = options.devices;
  }
  list(): PushDevice[] {
    const rows = this.read();
    if (rows.every(isCurrent) && !this.duplicated(rows)) return rows;
    return this.normalize(rows).rows;
  }
  targets(): PushTarget[] {
    const at = this.now();
    const allowed = typeof this.devices === "function" ? this.devices() : this.devices;
    if (this.devices && !allowed) return [];
    return this.list().filter((row) => Date.parse(row.expiresAt) > at && (!allowed || allowed.has(row.deviceId))).map(target);
  }
  add(deviceId: string, token: string, platform: "android" | "ios"): PushDevice {
    const at = this.now();
    const rows = this.list().filter((row) => row.deviceId !== deviceId && row.token !== token);
    const row: PushDevice = { deviceId, token, platform, generation: this.issue(), addedAt: new Date(at).toISOString(), expiresAt: new Date(at + this.lifetimeMs).toISOString() };
    rows.push(row);
    this.save(rows);
    return { ...row };
  }
  removeIfExact(sent: PushTarget): boolean {
    const rows = this.list();
    const kept = rows.filter((row) => !(row.deviceId === sent.deviceId && row.token === sent.token && row.generation === sent.generation));
    if (kept.length === rows.length) return false;
    this.save(kept);
    return true;
  }
  removeForDevice(deviceId: string, token?: string): boolean {
    const rows = this.list();
    const kept = rows.filter((row) => !(row.deviceId === deviceId && (token === undefined || row.token === token)));
    if (kept.length === rows.length) return false;
    this.save(kept);
    return true;
  }
  retainDevices(deviceIds: ReadonlySet<string>): number {
    const rows = this.list();
    const kept = rows.filter((row) => deviceIds.has(row.deviceId));
    if (kept.length !== rows.length) this.save(kept);
    return rows.length - kept.length;
  }
  migrate(): boolean {
    return this.normalize(this.read()).changed;
  }
  private read(): StoredPushDevice[] {
    const rows = existsSync(this.file) ? unsealWith(this.key, "push-devices", readFileSync(this.file, "utf8"), parsePushDevices) : [];
    for (const row of rows) if (row.generation !== undefined && row.generation > this.high) this.high = row.generation;
    return rows;
  }
  private issue(): number {
    this.high += 1;
    return this.high;
  }
  private duplicated(rows: readonly StoredPushDevice[]): boolean {
    return new Set(rows.map((row) => row.deviceId)).size !== rows.length || new Set(rows.map((row) => row.token)).size !== rows.length;
  }
  private normalize(stored: readonly StoredPushDevice[]): { rows: PushDevice[]; changed: boolean } {
    const at = this.now();
    const expiresAt = new Date(at + this.lifetimeMs).toISOString();
    const filled: PushDevice[] = stored.map((row) => ({
      deviceId: row.deviceId, token: row.token, platform: row.platform,
      generation: row.generation ?? this.issue(), addedAt: row.addedAt, expiresAt: row.expiresAt ?? expiresAt,
    }));
    const newest = (rows: readonly PushDevice[], key: "deviceId" | "token") => {
      const best = new Map<string, number>();
      for (const row of rows) best.set(row[key], Math.max(best.get(row[key]) ?? 0, row.generation));
      return rows.filter((row) => best.get(row[key]) === row.generation);
    };
    const unique = newest(newest(filled, "deviceId"), "token");
    const live = unique.filter((row) => Date.parse(row.expiresAt) > at);
    const changed = !stored.every(isCurrent) || unique.length !== stored.length || live.length !== unique.length;
    if (changed) this.save(live);
    return { rows: live, changed };
  }
  private save(devices: readonly PushDevice[]) {
    const at = this.now();
    writeSealed(this.file, this.key, "push-devices", devices.filter((row) => Date.parse(row.expiresAt) > at));
  }
  remove(token: string) { this.save(this.list().filter((d) => d.token !== token)); }
}

export const isExpoToken = (token: string) => /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,}\]$/.test(token);

export function expoSender(opts: { endpoint: string; accessToken?: string }): PushSender {
  return async (messages) => {
    const tickets: PushTicket[] = [];
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100);
      try {
        const response = await fetch(opts.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", ...(opts.accessToken ? { Authorization: `Bearer ${opts.accessToken}` } : {}) },
          body: JSON.stringify(chunk),
          signal: AbortSignal.timeout(10000),
        });
        const json = (await response.json()) as { data?: PushTicket[] };
        if (Array.isArray(json.data) && json.data.length === chunk.length) tickets.push(...json.data);
        else tickets.push(...chunk.map(() => ({ status: "error" as const, message: Array.isArray(json.data) ? "unexpected ticket count" : `HTTP ${response.status}` })));
      } catch (error) {
        tickets.push(...chunk.map(() => ({ status: "error" as const, message: (error as Error).message })));
      }
    }
    return tickets;
  };
}
