import { z } from "zod";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const LINK_VERSION = 3;
export const LEGACY_LINK_VERSION = 2;
export const versionError = { code: "version", message: "Expected Sprite link version " + LINK_VERSION };
export function versionErrorFor(version: 2 | 3) {
  return { code: "version", message: "Expected Sprite link version " + version };
}
export const PING_MS = 5000;
export const SILENCE_MS = 15_000;
export const SIGNALS = [
  "SIGHUP", "SIGINT", "SIGQUIT", "SIGKILL", "SIGTERM", "SIGUSR1", "SIGUSR2",
  "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGWINCH", "SIGALRM",
] as const;
const sequence = z.int().positive();
const cursor = z.int().nonnegative();
const size = z.int().min(1).max(65535);
export const terminalSize = { cols: size, rows: size };
export const argvSchema = z.array(z.string().refine(arg => !arg.includes("\0"))).min(1).refine(args => Boolean(args[0]));
const stamp = { n: sequence, t: cursor };
const id = z.string().min(1).max(128);
const signal = z.enum(SIGNALS);

export const linkCapabilitySchema = z.enum(["watchdog"]);
export type LinkCapability = z.infer<typeof linkCapabilitySchema>;

export const bootUuidSchema = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
export const watchdogCauseSchema = z.enum(["disconnect", "inactivity"]);
export type WatchdogCause = z.infer<typeof watchdogCauseSchema>;

export const watchdogBounds = {
  minDisconnectMs: 30_000,
  maxDisconnectMs: 86_400_000,
  minInactivityMs: 60_000,
  maxInactivityMs: 86_400_000,
  minStopGraceMs: 5_000,
  maxStopGraceMs: 60_000,
  minDrainGraceMs: 5_000,
  maxDrainGraceMs: 30_000,
  wakeReconnectGraceMs: 60_000,
} as const;

export const launchWatchdogSchema = z.strictObject({
  enabled: z.boolean(),
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs),
  stopGraceMs: z.int().min(watchdogBounds.minStopGraceMs).max(watchdogBounds.maxStopGraceMs).default(15_000),
  drainGraceMs: z.int().min(watchdogBounds.minDrainGraceMs).max(watchdogBounds.maxDrainGraceMs).default(15_000),
});
export type LaunchWatchdog = z.infer<typeof launchWatchdogSchema>;

export const watchdogStatusSchema = z.strictObject({
  attempt: sequence,
  guestBoot: bootUuidSchema,
  grantSeq: cursor,
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs).nullable(),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs).nullable(),
  expiredAttempt: cursor,
});
export type WatchdogStatus = z.infer<typeof watchdogStatusSchema>;

export const exitWatchdogSchema = z.strictObject({
  cause: watchdogCauseSchema,
  attempt: sequence,
  grantSeq: cursor,
  elapsedMs: cursor,
});
export type ExitWatchdog = z.infer<typeof exitWatchdogSchema>;

export const startedSchema = z.strictObject({
  k: z.literal("started"), ...stamp, pid: sequence, ...terminalSize, attempt: sequence.optional(),
});
export const outputSchema = z.strictObject({ k: z.literal("o"), ...stamp, d: z.base64() });
export const exitSchema = z.strictObject({
  k: z.literal("x"), ...stamp, code: z.int().nullable(), signal: cursor.nullable(),
  lost: z.boolean(), tailComplete: z.boolean(), drain: z.enum(["skipped", "complete", "failed"]),
  failed: z.enum(["start", "watchdog"]).optional(), error: z.string().min(1).max(200).optional(),
  watchdog: exitWatchdogSchema.optional(),
}).refine(record => {
  if (record.failed === "start") {
    return record.error !== undefined && record.code === null && record.signal === null && !record.lost && record.watchdog === undefined;
  }
  if (record.failed === "watchdog") {
    return record.error !== undefined && record.code === null && record.signal === null && !record.lost && record.watchdog !== undefined;
  }
  return record.error === undefined;
});
export const outRecordSchema = z.discriminatedUnion("k", [startedSchema, outputSchema, exitSchema]);

export const hookRequestSchema = z.strictObject({
  k: z.literal("h"), id, path: z.string().regex(/^\/hook\/[a-z-]+(?:\/[0-9]{1,9})?$/), body: z.string(),
});
export const hookCancelSchema = z.strictObject({ k: z.literal("hc"), id });
export const hookReplySchema = z.strictObject({
  status: z.int().min(200).max(599), type: z.string().regex(/^[\t\x20-\x7e]*$/), body: z.string(),
});

export const inputSchema = z.strictObject({ k: z.literal("i"), n: sequence, d: z.base64() });
export const resizeSchema = z.strictObject({ k: z.literal("z"), n: sequence, ...terminalSize });
export const signalSchema = z.strictObject({ k: z.literal("s"), n: sequence, signal });
export const relaunchSchema = z.strictObject({ k: z.literal("relaunch"), n: sequence, argv: argvSchema });
export const hookResponseSchema = z.strictObject({ k: z.literal("hr"), n: sequence, id, ...hookReplySchema.shape });
export const watchdogGrantSchema = z.strictObject({
  k: z.literal("wd"),
  n: sequence,
  grantSeq: sequence,
  attempt: sequence,
  guestBoot: bootUuidSchema,
  epoch: sequence,
  instance: z.uuid(),
  disconnectBudgetMs: z.int().min(watchdogBounds.minDisconnectMs).max(watchdogBounds.maxDisconnectMs),
  inactivityBudgetMs: z.int().min(watchdogBounds.minInactivityMs).max(watchdogBounds.maxInactivityMs),
  resetInactivity: z.boolean().optional(),
});
export const hostFrameSchema = z.discriminatedUnion("k", [
  inputSchema, resizeSchema, signalSchema, relaunchSchema, hookResponseSchema, watchdogGrantSchema,
]);

export const helloV2Schema = z.strictObject({
  hello: z.strictObject({ v: z.literal(LEGACY_LINK_VERSION), epoch: sequence, instance: z.uuid(), outFrom: cursor, inNext: sequence }),
});
export const welcomeV2Schema = z.strictObject({
  hello: z.strictObject({ v: z.literal(LEGACY_LINK_VERSION), lastApplied: cursor, lastOut: cursor.optional(), pending: z.array(hookRequestSchema) }),
});
export const helloV3Schema = z.strictObject({
  hello: z.strictObject({
    v: z.literal(LINK_VERSION),
    epoch: sequence,
    instance: z.uuid(),
    outFrom: cursor,
    inNext: sequence,
    caps: z.array(linkCapabilitySchema).max(16),
  }),
});
export const welcomeV3Schema = z.strictObject({
  hello: z.strictObject({
    v: z.literal(LINK_VERSION),
    lastApplied: cursor,
    lastOut: cursor,
    pending: z.array(hookRequestSchema),
    caps: z.array(linkCapabilitySchema).max(16),
    guestBoot: bootUuidSchema,
    attempt: sequence,
    watchdog: watchdogStatusSchema.optional(),
  }),
});
export const helloSchema = z.union([helloV3Schema, helloV2Schema]);
export const welcomeSchema = z.union([welcomeV3Schema, welcomeV2Schema]);

export const watchdogAckReasonSchema = z.enum([
  "ok",
  "stale-grant",
  "attempt-mismatch",
  "boot-mismatch",
  "epoch-mismatch",
  "expired",
]);
export type WatchdogAckReason = z.infer<typeof watchdogAckReasonSchema>;

export const watchdogAckSchema = z.strictObject({
  wda: z.strictObject({
    grantSeq: sequence,
    attempt: sequence,
    guestBoot: bootUuidSchema,
    accepted: z.boolean(),
    reason: watchdogAckReasonSchema.optional(),
  }),
});

export const ackSchema = z.strictObject({ ack: cursor });
export const pingSchema = z.strictObject({ p: cursor });
export const pongSchema = z.strictObject({ q: cursor });
export const errorSchema = z.strictObject({ e: z.strictObject({ code: z.string().min(1), message: z.string().min(1) }) });
export const runnerFrameSchema = z.union([
  outRecordSchema, hookRequestSchema, hookCancelSchema, ackSchema, pongSchema, errorSchema, watchdogAckSchema,
]);

export type ExitRecord = z.infer<typeof exitSchema>;
export type OutRecord = z.infer<typeof outRecordSchema>;
export type HookResponseFrame = z.infer<typeof hookResponseSchema>;
export type WatchdogGrantFrame = z.infer<typeof watchdogGrantSchema>;
export type WatchdogAckFrame = z.infer<typeof watchdogAckSchema>;
export type HostFrame = z.infer<typeof hostFrameSchema>;
export type HookRequest = z.infer<typeof hookRequestSchema>;
export type HookCancel = z.infer<typeof hookCancelSchema>;
export type HookReply = z.infer<typeof hookReplySchema>;
export type HelloV2 = z.infer<typeof helloV2Schema>;
export type HelloV3 = z.infer<typeof helloV3Schema>;
export type Hello = z.infer<typeof helloSchema>;
export type WelcomeV2 = z.infer<typeof welcomeV2Schema>;
export type WelcomeV3 = z.infer<typeof welcomeV3Schema>;
export type Welcome = z.infer<typeof welcomeSchema>;
export type Ping = z.infer<typeof pingSchema>;
export type RunnerFrame = z.infer<typeof runnerFrameSchema>;
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type OutEvent = Without<OutRecord, "n" | "t">;
export type HostCommand = Without<HostFrame, "n">;

export function encodeLine(frame: Hello | Welcome | HostFrame | RunnerFrame | Ping): string {
  const line = JSON.stringify(frame);
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new Error("Sprite link line too long");
  return line + "\n";
}

export class JsonLines {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pieces: Buffer[] = [];
  private length = 0;

  *push(chunk: Buffer): Generator<unknown> {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      this.length += part.length;
      if (this.length > MAX_LINE_BYTES) throw new Error("Sprite link line too long");
      if (newline === -1) {
        this.pieces.push(Buffer.from(part));
        return;
      }
      const line = this.pieces.length ? Buffer.concat([...this.pieces, part], this.length) : part;
      this.pieces = [];
      this.length = 0;
      yield JSON.parse(this.decoder.decode(line));
      start = newline + 1;
    }
  }

  finish(): void {
    if (this.length) throw new Error("Unterminated Sprite link line");
  }
}
