import type { Readable, Writable } from "node:stream";
import type { SpriteUser } from "./launch-spec.js";

export type SpriteOwner =
  | { kind: "team-member"; runId: string; memberId: string }
  | { kind: "check"; checkId: string; runId?: string }
  | { kind: "golden"; key: string };

export type SpriteLedgerState = "creating" | "live" | "retiring" | "deleted";

export type SpriteIdlePolicy =
  | { mode: "off" }
  | { mode: "suspend"; idleTimeoutMs: number };

export interface SpriteIdleConfig {
  autoIdle?: boolean | "warm" | "suspend";
  idleTimeoutMs?: number;
}

export type SpriteWatchdogPhase =
  | "unsupported"
  | "active"
  | "disconnected"
  | "lease-expired-unconfirmed"
  | "expired-confirmed";

export interface SpriteWatchdogState {
  phase: SpriteWatchdogPhase;
  attempt: number;
  guestBoot?: string;
  grantSeq: number;
  disconnectBudgetMs?: number;
  inactivityBudgetMs?: number;
  lastTransportAt?: string;
  disconnectedAt?: string;
  advisoryExpiryAt?: string;
  expiredCause?: "disconnect" | "inactivity";
  expiredElapsedMs?: number;
  confirmedAt?: string;
}

export function isColdStoppedSpriteStatus(status: string): boolean {
  return status === "stopped" || status === "cold";
}

export function isSuspendedSpriteStatus(status: string): boolean {
  return status === "suspended" || status === "warm_stopped" || status === "warm";
}

export function isStoppedOrSuspendedSpriteStatus(status: string): boolean {
  return isColdStoppedSpriteStatus(status) || isSuspendedSpriteStatus(status);
}

export function advanceOfflineWatchdog(
  watchdog: SpriteWatchdogState,
  offlineSinceIso: string | undefined,
  nowMs: number,
  prior?: SpriteWatchdogState,
): { watchdog: SpriteWatchdogState; enteredUnconfirmed: boolean } {
  const previousPhase = prior?.phase ?? watchdog.phase;
  if (watchdog.phase === "expired-confirmed" || watchdog.phase === "unsupported") {
    return { watchdog: { ...watchdog }, enteredUnconfirmed: false };
  }
  const sameAttempt = prior !== undefined && prior.attempt === watchdog.attempt && prior.grantSeq >= watchdog.grantSeq;
  const disconnectedAt =
    watchdog.disconnectedAt
    ?? (sameAttempt ? prior.disconnectedAt : undefined)
    ?? watchdog.lastTransportAt
    ?? (sameAttempt ? prior.lastTransportAt : undefined)
    ?? offlineSinceIso
    ?? new Date(nowMs).toISOString();
  const disconnectBudgetMs = watchdog.disconnectBudgetMs ?? (sameAttempt ? prior.disconnectBudgetMs : undefined);
  const parsedDisconnectedMs = Date.parse(disconnectedAt);
  const advisoryExpiryAt =
    watchdog.advisoryExpiryAt
    ?? (sameAttempt ? prior.advisoryExpiryAt : undefined)
    ?? (disconnectBudgetMs !== undefined && Number.isFinite(parsedDisconnectedMs)
      ? new Date(parsedDisconnectedMs + disconnectBudgetMs).toISOString()
      : undefined);
  const advisoryMs = advisoryExpiryAt !== undefined ? Date.parse(advisoryExpiryAt) : NaN;
  const expired = Number.isFinite(advisoryMs) && nowMs >= advisoryMs;
  const phase: SpriteWatchdogPhase = expired ? "lease-expired-unconfirmed" : "disconnected";
  return {
    watchdog: {
      ...watchdog,
      phase,
      disconnectedAt,
      ...(disconnectBudgetMs !== undefined ? { disconnectBudgetMs } : {}),
      ...(advisoryExpiryAt !== undefined ? { advisoryExpiryAt } : {}),
    },
    enteredUnconfirmed: phase === "lease-expired-unconfirmed" && previousPhase !== "lease-expired-unconfirmed",
  };
}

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
  idlePolicy?: SpriteIdlePolicy;
  watchdog?: SpriteWatchdogState;
}

export interface SpriteSummary {
  name: string;
  status: string;
  labels: string[];
  autoIdle?: boolean;
  idleConfig?: SpriteIdleConfig;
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
  lastRecordedAt?: string;
  cpuTimeSec: number;
  reservedMemoryByteSec: number;
  hotStorageByteSec: number;
  storageByteSec: number;
  suspendStorageByteSec?: number;
  imageStorageByteSec?: number;
}

export interface SpriteUsageReport {
  start: string;
  end: string;
  partial: boolean;
  buckets: SpriteUsageBucket[];
}

export interface SpriteUsageSummary {
  start: string;
  end: string;
  partial: boolean;
  settled: boolean;
  lastRecordedAt: string | null;
  matchedBuckets: number;
  cpuTimeSec: number;
  reservedMemoryByteSec: number;
  hotStorageByteSec: number;
  storageByteSec: number;
  suspendStorageByteSec: number | null;
}

export function matchesSpriteUsageRef(spriteRef: string | undefined, spriteName: string): boolean {
  if (!spriteRef || !spriteName) return false;
  const target = spriteName.toLowerCase();
  const ref = spriteRef.toLowerCase();
  if (ref === target) return true;
  const parts = ref.split("/");
  return parts.length >= 2 && parts.every(part => part.length > 0) && parts.at(-1) === target;
}

export function summarizeSpriteUsage(report: SpriteUsageReport, spriteName: string): SpriteUsageSummary {
  const matching = report.buckets.filter(bucket => matchesSpriteUsageRef(bucket.spriteRef, spriteName));
  let latestRecordedMs = Number.NEGATIVE_INFINITY;
  let lastRecordedAt: string | null = null;
  let cpuTimeSec = 0;
  let reservedMemoryByteSec = 0;
  let hotStorageByteSec = 0;
  let storageByteSec = 0;
  let suspendStorageByteSec: number | null = matching.length > 0 ? 0 : null;
  for (const bucket of matching) {
    cpuTimeSec += bucket.cpuTimeSec;
    reservedMemoryByteSec += bucket.reservedMemoryByteSec;
    hotStorageByteSec += bucket.hotStorageByteSec;
    storageByteSec += bucket.storageByteSec;
    if (bucket.suspendStorageByteSec === undefined) suspendStorageByteSec = null;
    else if (suspendStorageByteSec !== null) suspendStorageByteSec += bucket.suspendStorageByteSec;
    if (bucket.lastRecordedAt !== undefined) {
      const parsed = Date.parse(bucket.lastRecordedAt);
      if (Number.isFinite(parsed) && parsed > latestRecordedMs) {
        latestRecordedMs = parsed;
        lastRecordedAt = bucket.lastRecordedAt;
      }
    }
  }
  return {
    start: report.start,
    end: report.end,
    partial: report.partial,
    settled: !report.partial && matching.length > 0,
    lastRecordedAt,
    matchedBuckets: matching.length,
    cpuTimeSec,
    reservedMemoryByteSec,
    hotStorageByteSec,
    storageByteSec,
    suspendStorageByteSec,
  };
}

export class SpritesHttpError extends Error {
  readonly status: number;

  constructor(operation: string, status: number) {
    super(`Sprites API ${operation} returned HTTP ${status}`);
    this.status = status;
  }
}

export class SpritesConnectionError extends Error {}

export class SpriteExecError extends Error {
  readonly exitStatus: number;

  constructor(step: string, exitStatus: number) {
    super(`Sprite ${step} failed with exit status ${exitStatus}`);
    this.exitStatus = exitStatus;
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
  usage(input: { start: string; end?: string; sprite?: string; groupBySprite?: boolean; signal?: AbortSignal }): Promise<SpriteUsageReport>;
}

export type SpriteHoldCause = "count" | "budget" | "unmeasured" | "idle-policy";

export type SpriteAdmission =
  | { admitted: true }
  | { admitted: false; cause: SpriteHoldCause; detail: string };

export interface SpriteAdmissionOptions {
  substrateIdle?: boolean;
}

export interface SpriteGate {
  admit(owner: SpriteOwner, options?: SpriteAdmissionOptions): SpriteAdmission;
}

export interface SpriteHoldAlert {
  cause: SpriteHoldCause;
  detail: string;
  since: string;
}
