import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, openSync,
  readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import {
  bootUuidSchema, encodeLine, JsonLines, outRecordSchema, terminalSize, watchdogBounds, watchdogCauseSchema,
  type HostFrame, type LaunchWatchdog, type OutEvent, type OutRecord, type WatchdogAckFrame, type WatchdogAckReason,
  type WatchdogCause, type WatchdogGrantFrame, type WatchdogStatus,
} from "./link-protocol.js";

const pendingExpirySchema = z.strictObject({
  attempt: z.int().positive(),
  cause: watchdogCauseSchema,
  grantSeq: z.int().nonnegative(),
  elapsedMs: z.int().nonnegative(),
});

const watchdogCheckpointSchema = z.strictObject({
  grantSeq: z.int().nonnegative(),
  guestBoot: bootUuidSchema.optional(),
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs).optional(),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs).optional(),
  expiredAttempt: z.int().nonnegative().default(0),
  pendingExpiry: pendingExpirySchema.optional(),
});

const checkpoint = z.strictObject({
  lastApplied: z.int().nonnegative(),
  epoch: z.int().nonnegative().default(0),
  instance: z.uuid().optional(),
  size: z.strictObject(terminalSize).optional(),
  relaunchAfter: z.int().nonnegative().optional(),
  attempt: z.int().positive().default(1),
  watchdog: watchdogCheckpointSchema.optional(),
});

type WatchdogCheckpoint = z.infer<typeof watchdogCheckpointSchema>;
export type PendingWatchdogExpiry = z.infer<typeof pendingExpirySchema>;

const temporaryId = z.uuid();
const page = 256;

let cachedGuestBoot: { id: string; degraded: boolean } | undefined;

export function readGuestBootInfo(): { id: string; degraded: boolean } {
  if (cachedGuestBoot) return cachedGuestBoot;
  try {
    const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase();
    if (bootUuidSchema.safeParse(raw).success) {
      cachedGuestBoot = { id: raw, degraded: false };
      return cachedGuestBoot;
    }
  } catch {}
  if (process.platform === "linux") {
    console.warn("Could not read /proc/sys/kernel/random/boot_id; falling back to a process-scoped boot identifier.");
  }
  cachedGuestBoot = { id: randomUUID(), degraded: true };
  return cachedGuestBoot;
}

export function readGuestBootId(): string {
  return readGuestBootInfo().id;
}

export function failedStart(error: "Provider start failed" | "Sandbox lockdown failed" | "Sandbox changed") {
  return {
    k: "x", code: null, signal: null, lost: false, tailComplete: false, drain: "skipped",
    failed: "start", error,
  } as const;
}

export interface RunnerActions {
  start(argv: string[]): Promise<Extract<OutEvent, { k: "started" }> | ReturnType<typeof failedStart>>;
  apply(frame: Exclude<HostFrame, { k: "relaunch" }>): void;
}

export interface RunnerStoreOptions {
  guestBoot?: string;
  initialWatchdog?: LaunchWatchdog;
  readOnly?: boolean;
  tracer?: ConformanceTracer;
  spriteName?: string;
  sessionId?: string;
}

export function replacePrivateFile(file: string, data: string): void {
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, data, { mode: 0o600, flag: "wx", flush: true });
  renameSync(temporary, file);
}

function truncatePartial(fd: number): number {
  const buffer = Buffer.alloc(64 * 1024);
  const size = fstatSync(fd).size;
  let end = size;
  while (end > 0) {
    const count = Math.min(end, buffer.length);
    const start = end - count;
    if (readSync(fd, buffer, 0, count, start) !== count) throw new Error("Short Sprite log read");
    const newline = buffer.subarray(0, count).lastIndexOf(10);
    if (newline !== -1) {
      end = start + newline + 1;
      break;
    }
    end = start;
  }
  if (end !== size) {
    ftruncateSync(fd, end);
    fdatasyncSync(fd);
  }
  return end;
}

export class RunnerStore {
  private readonly dir: string;
  private readonly fd: number;
  private readonly offsets: number[] = [];
  private readonly input: string;
  private readonly guestBootId: string;
  private readonly guestBootDegraded: boolean;
  private readonly readOnly: boolean;
  private readonly tracer: ConformanceTracer;
  private readonly spriteName: string;
  private readonly sessionId: string;
  private length: number;
  private sequence = 0;
  private applied = 0;
  private epoch = 0;
  private instance?: string;
  private size?: { cols: number; rows: number };
  private running = false;
  private attemptNumber = 1;
  private watchdog?: WatchdogCheckpoint;
  private lastRecord?: OutRecord;
  private lastExpiryCause: WatchdogCause = "disconnect";
  private lastExpiryElapsedMs = 0;
  private readonly emittedExpiredAttempts = new Set<number>();
  private closed = false;

  constructor(dir: string, options: RunnerStoreOptions = {}) {
    this.dir = dir;
    this.input = join(dir, "in.json");
    if (options.guestBoot) {
      this.guestBootId = bootUuidSchema.parse(options.guestBoot);
      this.guestBootDegraded = false;
    } else {
      const bootInfo = readGuestBootInfo();
      this.guestBootId = bootInfo.id;
      this.guestBootDegraded = bootInfo.degraded;
    }
    this.readOnly = options.readOnly ?? false;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.spriteName = options.spriteName ?? "sprite";
    this.sessionId = options.sessionId ?? "session";

    if (!this.readOnly) {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (file.isFile() && file.name.startsWith("in.json.") && temporaryId.safeParse(file.name.slice("in.json.".length)).success) {
          unlinkSync(join(dir, file.name));
        }
      }
      this.fd = openSync(join(dir, "out.jsonl"), constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    } else {
      this.fd = openSync(join(dir, "out.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW);
    }

    try {
      this.length = this.readOnly ? fstatSync(this.fd).size : truncatePartial(this.fd);
      for (const { record, offset } of this.read(0)) {
        const requiresProvider = record.k === "o" || (record.k === "x" && !record.failed);
        const changed = record.k === "x" && record.failed === "start" && record.error === "Sandbox changed";
        if (record.n !== this.sequence + 1 || (!changed && requiresProvider !== this.running)) throw new Error("Invalid Sprite log order");
        if (record.k === "started" && record.attempt !== undefined && record.attempt > this.attemptNumber) {
          this.attemptNumber = record.attempt;
        }
        if (record.k === "x" && record.watchdog) {
          this.lastExpiryCause = record.watchdog.cause;
          this.lastExpiryElapsedMs = record.watchdog.elapsedMs;
          this.emittedExpiredAttempts.add(record.watchdog.attempt);
        }
        this.index(offset, record);
      }
      this.recoverInput();
      if (!this.readOnly) {
        if (this.watchdog?.pendingExpiry) {
          this.lastExpiryCause = this.watchdog.pendingExpiry.cause;
          this.lastExpiryElapsedMs = this.watchdog.pendingExpiry.elapsedMs;
          const nextExpired = Math.max(this.watchdog.expiredAttempt, this.watchdog.pendingExpiry.attempt);
          if (nextExpired !== this.watchdog.expiredAttempt) {
            this.watchdog = {
              ...this.watchdog,
              expiredAttempt: nextExpired,
            };
            this.save(this.applied);
          }
        } else if (this.running) {
          this.append({ k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" });
        }
        if (options.initialWatchdog?.enabled) {
          this.armInitialWatchdog(options.initialWatchdog);
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get lastApplied() { return this.applied; }
  get lastOut() { return this.sequence; }
  get lastSize() { return this.size; }
  get currentEpoch() { return this.epoch; }
  get currentInstance() { return this.instance; }
  get isRunning() { return this.running; }
  get attempt() { return this.attemptNumber; }
  get guestBoot() { return this.guestBootId; }
  get bootIdDegraded() { return this.guestBootDegraded; }
  get expiredAttempt() { return this.watchdog?.expiredAttempt ?? 0; }
  get grantSeq() { return this.watchdog?.grantSeq ?? 0; }
  get pendingExpiry() { return this.watchdog?.pendingExpiry; }
  get latestRecord() { return this.lastRecord; }

  get watchdogBudgets(): { disconnectBudgetMs?: number; inactivityBudgetMs?: number } {
    return {
      disconnectBudgetMs: this.watchdog?.disconnectBudgetMs,
      inactivityBudgetMs: this.watchdog?.inactivityBudgetMs,
    };
  }

  get watchdogStatus(): WatchdogStatus | undefined {
    if (!this.watchdog) return undefined;
    return {
      attempt: this.attemptNumber,
      guestBoot: this.guestBootId,
      grantSeq: this.watchdog.grantSeq,
      disconnectBudgetMs: this.watchdog.disconnectBudgetMs ?? null,
      inactivityBudgetMs: this.watchdog.inactivityBudgetMs ?? null,
      expiredAttempt: this.watchdog.expiredAttempt,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }

  private index(offset: number, record: OutRecord): void {
    if (this.sequence % page === 0) this.offsets.push(offset);
    this.sequence++;
    this.running = record.k !== "x";
    this.lastRecord = record;
  }

  private *read(start: number) {
    const lines = new JsonLines();
    const buffer = Buffer.alloc(64 * 1024);
    let offset = start;
    while (start < this.length) {
      const count = readSync(this.fd, buffer, 0, Math.min(buffer.length, this.length - start), start);
      if (!count) throw new Error("Short Sprite log read");
      let at = 0;
      for (const value of lines.push(buffer.subarray(0, count))) {
        yield { record: outRecordSchema.parse(value), offset };
        at = buffer.indexOf(10, at) + 1;
        offset = start + at;
      }
      start += count;
    }
    lines.finish();
  }

  *after(n: number): Generator<OutRecord> {
    if (n === this.sequence) return;
    for (const { record } of this.read(this.offsets[Math.floor(n / page)])) {
      if (record.n > n) yield record;
    }
  }

  append(event: OutEvent): OutRecord {
    if (this.readOnly) throw new Error("Sprite store is read-only");
    const record = { ...event, n: this.sequence + 1, t: Date.now() };
    const line = encodeLine(record);
    writeFileSync(this.fd, line);
    fdatasyncSync(this.fd);
    this.index(this.length, record);
    this.length += Buffer.byteLength(line);
    if (record.k === "started") {
      if (this.tracer.enabled) {
        this.tracer.record("sprite-substrate", this.spriteName, "provider.started", {
          spriteName: this.spriteName,
          attempt: record.attempt ?? this.attemptNumber,
        });
      }
    }
    if (record.k === "x" && record.watchdog) {
      this.lastExpiryCause = record.watchdog.cause;
      this.lastExpiryElapsedMs = record.watchdog.elapsedMs;
      if (!this.emittedExpiredAttempts.has(record.watchdog.attempt)) {
        this.emittedExpiredAttempts.add(record.watchdog.attempt);
        if (this.tracer.enabled) {
          this.tracer.record("sprite-substrate", this.spriteName, "watchdog.guest-expired", {
            spriteName: this.spriteName,
            attempt: record.watchdog.attempt,
            guestBoot: this.guestBootId,
            grantSeq: record.watchdog.grantSeq,
            cause: record.watchdog.cause,
            elapsedMs: record.watchdog.elapsedMs,
            tailComplete: record.tailComplete,
            drain: record.drain,
            outSeq: record.n,
          });
        }
      }
    }
    return record;
  }

  armInitialWatchdog(config: LaunchWatchdog): void {
    if (this.readOnly || !config.enabled) return;
    if (!this.watchdog) {
      this.watchdog = {
        grantSeq: 0,
        guestBoot: this.guestBootId,
        disconnectBudgetMs: config.disconnectBudgetMs,
        inactivityBudgetMs: config.inactivityBudgetMs,
        expiredAttempt: 0,
      };
      this.save(this.applied);
      return;
    }
    if (this.watchdog.grantSeq === 0 && (this.watchdog.disconnectBudgetMs === undefined || this.watchdog.inactivityBudgetMs === undefined)) {
      this.watchdog = {
        ...this.watchdog,
        guestBoot: this.guestBootId,
        disconnectBudgetMs: this.watchdog.disconnectBudgetMs ?? config.disconnectBudgetMs,
        inactivityBudgetMs: this.watchdog.inactivityBudgetMs ?? config.inactivityBudgetMs,
      };
      this.save(this.applied);
    }
  }

  recordPendingExpiry(info: PendingWatchdogExpiry): void {
    if (this.readOnly) throw new Error("Sprite store is read-only");
    this.lastExpiryCause = info.cause;
    this.lastExpiryElapsedMs = info.elapsedMs;
    this.watchdog = {
      ...(this.watchdog ?? { grantSeq: 0, expiredAttempt: 0 }),
      guestBoot: this.guestBootId,
      expiredAttempt: Math.max(this.watchdog?.expiredAttempt ?? 0, info.attempt),
      pendingExpiry: info,
    };
    this.save(this.applied);
  }

  clearPendingExpiry(): void {
    if (this.readOnly || !this.watchdog?.pendingExpiry) return;
    this.watchdog = { ...this.watchdog, pendingExpiry: undefined };
    this.save(this.applied);
  }

  validateWatchdogGrant(frame: WatchdogGrantFrame): { accepted: true; reason: "ok" } | { accepted: false; reason: Exclude<WatchdogAckReason, "ok"> } {
    if (frame.epoch !== this.epoch || frame.instance !== this.instance) {
      return { accepted: false, reason: "epoch-mismatch" };
    }
    if (frame.guestBoot !== this.guestBootId) {
      return { accepted: false, reason: "boot-mismatch" };
    }
    if (frame.attempt !== this.attemptNumber) {
      return { accepted: false, reason: "attempt-mismatch" };
    }
    if (this.expiredAttempt >= this.attemptNumber) {
      return { accepted: false, reason: "expired" };
    }
    if (frame.grantSeq <= (this.watchdog?.grantSeq ?? 0)) {
      return { accepted: false, reason: "stale-grant" };
    }
    return { accepted: true, reason: "ok" };
  }

  private recoverInput(): void {
    let contents: string;
    try { contents = readFileSync(this.input, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const parsed = checkpoint.parse(JSON.parse(contents));
    this.applied = parsed.lastApplied;
    this.epoch = parsed.epoch;
    this.instance = parsed.instance;
    this.size = parsed.size;
    this.attemptNumber = Math.max(this.attemptNumber, parsed.attempt);
    this.watchdog = parsed.watchdog;
    if (!this.readOnly && parsed.relaunchAfter !== undefined) {
      this.save(this.sequence > parsed.relaunchAfter ? parsed.lastApplied + 1 : parsed.lastApplied);
    }
  }

  private save(lastApplied: number, relaunchAfter?: number, epoch = this.epoch, instance = this.instance): void {
    if (this.readOnly) throw new Error("Sprite store is read-only");
    const payload: Record<string, unknown> = {
      lastApplied,
      relaunchAfter,
      epoch,
      instance,
      size: this.size,
      ...(this.attemptNumber > 1 || this.watchdog ? { attempt: this.attemptNumber } : {}),
      ...(this.watchdog ? { watchdog: this.watchdog } : {}),
    };
    replacePrivateFile(this.input, JSON.stringify(payload));
    const dir = openSync(this.dir, "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    this.applied = lastApplied;
    this.epoch = epoch;
    this.instance = instance;
  }

  acceptEpoch(epoch: number, instance: string): boolean {
    if (epoch < this.epoch) return false;
    if (epoch === this.epoch) return instance === this.instance;
    if (!this.readOnly) this.save(this.applied, undefined, epoch, instance);
    return true;
  }

  async start(argv: string[], start: RunnerActions["start"]): Promise<OutRecord> {
    let event: OutEvent;
    try { event = await start(argv); }
    catch { event = failedStart("Provider start failed"); }
    return this.append(event);
  }

  async accept(
    frames: readonly HostFrame[],
    actions: RunnerActions,
    publish: (record: OutRecord) => void,
    onWatchdogAck?: (frame: WatchdogAckFrame) => void,
  ): Promise<number> {
    let last = this.applied;
    for (const frame of frames) {
      if (frame.n !== last + 1) continue;
      if (frame.k === "wd") {
        const verdict = this.validateWatchdogGrant(frame);
        if (verdict.accepted) {
          this.watchdog = {
            ...(this.watchdog ?? { expiredAttempt: 0 }),
            grantSeq: frame.grantSeq,
            guestBoot: this.guestBootId,
            disconnectBudgetMs: frame.disconnectBudgetMs,
            inactivityBudgetMs: frame.inactivityBudgetMs,
          };
          this.save(frame.n);
          try { actions.apply(frame); } catch {}
        } else {
          this.save(frame.n);
        }
        const ack: WatchdogAckFrame = {
          wda: {
            grantSeq: frame.grantSeq,
            attempt: this.attemptNumber,
            guestBoot: this.guestBootId,
            accepted: verdict.accepted,
            reason: verdict.reason,
          },
        };
        if (this.tracer.enabled) {
          this.tracer.record("sprite-substrate", this.spriteName, "watchdog.grant-ack", {
            spriteName: this.spriteName,
            sessionId: this.sessionId,
            attempt: this.attemptNumber,
            guestBoot: this.guestBootId,
            grantSeq: frame.grantSeq,
            accepted: verdict.accepted,
            reason: verdict.reason,
          });
        }
        onWatchdogAck?.(ack);
      } else if (frame.k !== "relaunch") {
        if (frame.k === "z") this.size = { cols: frame.cols, rows: frame.rows };
        try { actions.apply(frame); } catch {}
      } else if (this.expiredAttempt >= this.attemptNumber) {
        if (this.tracer.enabled) {
          this.tracer.record("sprite-substrate", this.spriteName, "watchdog.relaunch-refused", {
            spriteName: this.spriteName,
            attempt: this.attemptNumber,
            expiredAttempt: this.expiredAttempt,
            frameSeq: frame.n,
          });
        }
        if (!this.running) {
          publish(this.append({
            k: "x",
            code: null,
            signal: null,
            lost: false,
            tailComplete: true,
            drain: "skipped",
            failed: "watchdog",
            error: "Guest watchdog expired",
            watchdog: {
              cause: this.lastExpiryCause,
              attempt: this.attemptNumber,
              grantSeq: this.watchdog?.grantSeq ?? 0,
              elapsedMs: this.lastExpiryElapsedMs,
            },
          }));
        }
      } else if (!this.running) {
        this.attemptNumber += 1;
        this.save(last, this.sequence);
        publish(await this.start(frame.argv, actions.start));
      }
      last = frame.n;
    }
    if (last !== this.applied) this.save(last);
    return this.applied;
  }
}
