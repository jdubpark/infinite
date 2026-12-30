
import type { Readable, Writable } from "node:stream";
import type { SpriteUser } from "./launch-spec.js";

export type SpriteOwner =
  | { kind: "team-member"; runId: string; memberId: string }
  | { kind: "check"; checkId: string; runId?: string }
  | { kind: "golden"; key: string };

export type SpriteLedgerState = "creating" | "live" | "retiring" | "deleted";

export interface GoldenIdentity {
  projectId: string;
  setupHash: string;
  runtimeDigest: string;
  recipeVersion: number;
}

export interface SpriteRecord {
  name: string;
  owner: SpriteOwner;
  state: SpriteLedgerState;
  createdAt: string;
  updatedAt: string;
  retireAfter?: string;
  deletedAt?: string;
  golden?: { commit: string; checkpoint: string; user: SpriteUser; identity?: GoldenIdentity; superseded?: boolean };
  source?: string;
}

export interface SpriteSummary {
  name: string;
  status: string;
  labels: string[];
  autoIdle?: boolean;
  createdAt?: string;
}

export interface SpriteCreateInput {
  name: string;
  labels?: string[];
  imageUrl?: string;
  autoIdle?: false;
}

export interface SpriteForkInput {
  name: string;
  labels?: string[];
}

export interface SpriteCommand {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
}

export interface SpriteExecInput extends SpriteCommand {
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  stdin?: Readable | Uint8Array | string;
}

export interface SpriteExecResult {
  exitStatus: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export type SpriteSignal = "HUP" | "INT" | "QUIT" | "KILL" | "TERM";

export interface SpriteExecSession {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  sessionId: string;
  exit: Promise<number>;
  end(): void;
  kill(signal: SpriteSignal): Promise<void>;
}

export interface SpriteServiceDefinition {
  process: Pick<SpriteCommand, "argv" | "cwd" | "env">;
  restart: "always" | "on-failure" | "never";
}

export interface SpriteUpdate {
  labels?: string[];
  config?: { auto_idle?: boolean | "warm" | "suspend"; idle_timeout_ms?: number; max_cpus?: number; max_ram_gb?: number; max_disk_gb?: number };
}

export interface SpriteUsageBucket {
  spriteRef?: string;
  cpuTimeSec: number;
  reservedMemoryByteSec: number;
  hotStorageByteSec: number;
  storageByteSec: number;
  imageStorageByteSec?: number;
}

export interface SpriteUsageReport {
  start: string;
  end: string;
  partial: boolean;
  buckets: SpriteUsageBucket[];
}

export class SpritesHttpError extends Error {
  constructor(operation: string, readonly status: number) {
    super(`Sprites API ${operation} returned HTTP ${status}`);
  }
}

export class SpriteExecError extends Error {
  constructor(step: string, readonly exitStatus: number) {
    super(`Sprite ${step} failed with exit status ${exitStatus}`);
  }
}

export interface SpritesApi {
  workerToken(name: string): Promise<string>;
  exec(name: string, input: SpriteExecInput): Promise<SpriteExecResult>;
  openExec(name: string, input: SpriteCommand & { tty?: boolean; signal?: AbortSignal }): Promise<SpriteExecSession>;
  putService(name: string, service: string, definition: SpriteServiceDefinition, signal?: AbortSignal): Promise<void>;
  getService(name: string, service: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined>;
  deleteService(name: string, service: string): Promise<void>;
  serviceLogs(name: string, service: string, options: { tailBytes: number }): Promise<string>;
  listCheckpoints(name: string): Promise<{ id: string }[]>;
  deleteCheckpoint(name: string, id: string): Promise<void>;
  updateSprite(name: string, update: SpriteUpdate): Promise<void>;
  setKeepAwake(name: string, durationMs: number | null): Promise<void>;
  listSprites(prefix: string): Promise<SpriteSummary[]>;
  getSprite(name: string, signal?: AbortSignal): Promise<SpriteSummary | undefined>;
  createSprite(input: SpriteCreateInput): Promise<SpriteSummary>;
  forkSprite(source: string, checkpointId: string, input: SpriteForkInput): Promise<SpriteSummary>;
  checkpoint(name: string, id: string, comment?: string): Promise<void>;
  stopSprite(name: string, options?: { cold: true }, signal?: AbortSignal): Promise<void>;
  deleteSprite(name: string): Promise<void>;
  setConnectorToken(connectorId: string, accessToken: string): Promise<void>;
  usage(input: { start: string; end?: string; groupBySprite?: boolean }): Promise<SpriteUsageReport>;
}

export type SpriteHoldCause = "count" | "budget" | "unmeasured";

export type SpriteAdmission =
  | { admitted: true }
  | { admitted: false; cause: SpriteHoldCause; detail: string };

export interface SpriteGate {
  admit(owner: SpriteOwner): SpriteAdmission;
}

export interface SpriteHoldAlert {
  cause: SpriteHoldCause;
  detail: string;
  since: string;
}
