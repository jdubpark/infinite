import { z } from "zod";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;
export const LINK_VERSION = 2;
export const versionError = { code: "version", message: "Expected Sprite link version " + LINK_VERSION };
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

export const startedSchema = z.strictObject({ k: z.literal("started"), ...stamp, pid: sequence, ...terminalSize });
export const outputSchema = z.strictObject({ k: z.literal("o"), ...stamp, d: z.base64() });
export const exitSchema = z.strictObject({
  k: z.literal("x"), ...stamp, code: z.int().nullable(), signal: cursor.nullable(),
  lost: z.boolean(), tailComplete: z.boolean(), drain: z.enum(["skipped", "complete", "failed"]),
  failed: z.literal("start").optional(), error: z.string().min(1).max(200).optional(),
}).refine(record => record.failed
  ? record.error !== undefined && record.code === null && record.signal === null && !record.lost
  : record.error === undefined);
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
export const hostFrameSchema = z.discriminatedUnion("k", [
  inputSchema, resizeSchema, signalSchema, relaunchSchema, hookResponseSchema,
]);

export const helloSchema = z.strictObject({
  hello: z.strictObject({ v: z.literal(LINK_VERSION), epoch: sequence, instance: z.uuid(), outFrom: cursor, inNext: sequence }),
});
export const welcomeSchema = z.strictObject({
  hello: z.strictObject({ v: z.literal(LINK_VERSION), lastApplied: cursor, lastOut: cursor.optional(), pending: z.array(hookRequestSchema) }),
});
export const ackSchema = z.strictObject({ ack: cursor });
export const pingSchema = z.strictObject({ p: cursor });
export const pongSchema = z.strictObject({ q: cursor });
export const errorSchema = z.strictObject({ e: z.strictObject({ code: z.string().min(1), message: z.string().min(1) }) });
export const runnerFrameSchema = z.union([outRecordSchema, hookRequestSchema, hookCancelSchema, ackSchema, pongSchema, errorSchema]);

export type StartedRecord = z.infer<typeof startedSchema>;
export type OutputRecord = z.infer<typeof outputSchema>;
export type ExitRecord = z.infer<typeof exitSchema>;
export type OutRecord = z.infer<typeof outRecordSchema>;
export type InputFrame = z.infer<typeof inputSchema>;
export type ResizeFrame = z.infer<typeof resizeSchema>;
export type SignalFrame = z.infer<typeof signalSchema>;
export type RelaunchFrame = z.infer<typeof relaunchSchema>;
export type HookResponseFrame = z.infer<typeof hookResponseSchema>;
export type HostFrame = z.infer<typeof hostFrameSchema>;
export type HookRequest = z.infer<typeof hookRequestSchema>;
export type HookCancel = z.infer<typeof hookCancelSchema>;
export type HookReply = z.infer<typeof hookReplySchema>;
export type Hello = z.infer<typeof helloSchema>;
export type Welcome = z.infer<typeof welcomeSchema>;
export type Ack = z.infer<typeof ackSchema>;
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
