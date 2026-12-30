import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { z } from "zod";
import { isBuiltInProvider, type SessionProvider, type Signal } from "@infinite/attention";
import { nestedToolsFromRunLine, toolFromRunLine, usageFromRunLine } from "./opencode-usage.js";
import { parseTranscriptRow, type TranscriptMessage } from "./transcript.js";
import type { UsageRecord } from "./usage.js";

export interface HeadlessExit {
  exitCode: number;
  signal: NodeJS.Signals | null;
  outputTailIncomplete: boolean;
}

type HeadlessUsage = Omit<UsageRecord, "provider"> & { provider: SessionProvider };
export interface HeadlessProcessOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  protocol: "jsonl" | "text";
  allowPromptSignals?: boolean;
  provider?: SessionProvider;
  model?: string;
  maxLineBytes?: number;
  maxOutputBytes?: number;
  onOutput?: (chunk: string) => void;
  onRawLine?: (line: string) => void;
  onMessage?: (message: TranscriptMessage) => void;
  onSignal?: (signal: Signal) => void;
  onUsage?: (usage: HeadlessUsage) => void;
  onExit?: (exit: HeadlessExit) => void;
}

type Row = Record<string, unknown>;
function object(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}
const text = (...items: unknown[]) => items.find((value): value is string => typeof value === "string" && value.length > 0);
const count = (...items: unknown[]) => items.find((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
const message = z.string().max(64 * 1024);
const capMessage = (value: string) => value.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, "");
const statusMessage = z.string().transform(capMessage);
const label = z.string().min(1).max(512);
const tool = { tool: label, toolUseId: label.optional() };
const signalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("turn-start"), prompt: message.optional() }),
  z.object({ kind: z.literal("turn-end"), message: statusMessage.optional(), failed: z.boolean().optional(),
    backgroundTasks: z.number().int().nonnegative().optional(), stopHookActive: z.boolean().optional() }),
  z.object({ kind: z.literal("notice"), type: label, message: statusMessage.optional(), title: statusMessage.optional(), detail: statusMessage.optional() }),
  z.object({ kind: z.literal("error"), message: statusMessage, where: z.literal("provider").default("provider") }),
  z.object({ kind: z.literal("tool-start"), ...tool, input: z.record(z.string(), z.unknown()).default({}), quiet: z.boolean().default(false) }),
  z.object({ kind: z.literal("tool-end"), ...tool, ok: z.boolean(), durationMs: z.number().nonnegative().optional(),
    summary: message.optional(), error: message.optional(), files: z.array(label).optional() }),
  z.object({ kind: z.literal("provider-limit"), limit: z.enum(["usage", "credits"]), message: statusMessage,
    confidence: z.literal("single-source").default("single-source"), resetsAt: label.optional() }),
  z.object({ kind: z.literal("prompt-open"), prompt: z.object({
    id: z.literal(0).default(0), source: z.literal("protocol").default("protocol"), ownerOnly: z.literal(true).default(true),
    kind: z.enum(["permission", "question", "elicitation", "yes-no", "menu"]), title: label, detail: message.optional(),
    acceptsText: z.boolean().default(false), options: z.array(z.object({ index: z.number().int().nonnegative(), label,
      role: z.enum(["accept", "accept-always", "reject", "reject-with-feedback", "other"]) })).max(100).default([]),
  }) }),
  z.object({ kind: z.literal("prompt-closed"), promptId: z.number().int().positive(), reason: z.enum(["resolved", "vanished", "superseded"]) }),
]);

function content(row: Row): string | undefined {
  if (Array.isArray(row.content)) return row.content.map(part => text(part, object(part)?.text)).join("") || undefined;
  return text(row.text, row.delta, row.content, row.message);
}

class StructuredEvents {
  private line = 0;
  private assistantUsage = false;

  constructor(private readonly options: HeadlessProcessOptions) {}

  private usage(event: Row, row: Row, usage: Row, source: SessionProvider) {
    const tokens = object(usage.tokens) ?? usage;
    const cache = object(tokens.cache);
    const input = count(tokens.input, tokens.inputTokens, tokens.input_tokens, tokens.prompt_tokens);
    const output = count(tokens.output, tokens.outputTokens, tokens.output_tokens, tokens.completion_tokens);
    if (input === undefined && output === undefined) return false;
    const read = count(tokens.cacheRead, cache?.read, tokens.cache_read_input_tokens, tokens.cached_input_tokens,
      object(tokens.input_tokens_details)?.cached_tokens) ?? 0;
    const details = object(tokens.output_tokens_details);
    const reasoning = count(tokens.reasoning, tokens.reasoning_tokens, tokens.reasoning_output_tokens, details?.reasoning_tokens, details?.thinking_tokens) ?? 0;
    const model = text(usage.modelId, usage.model, row.model, event.model);
    const provider = this.options.provider ?? source;
    const cost = usage.reportedCost ?? usage.cost ?? row.cost_usd ?? event.total_cost_usd;
    const date = Date.parse(text(usage.completedAt, event.timestamp) ?? "");
    this.options.onUsage?.({
      provider, providerId: (text(usage.providerId) ?? provider).slice(0, 200),
      modelId: (model ?? this.options.model ?? "unknown").slice(0, 200),
      modelSource: model ? "reported" : this.options.model ? "requested" : "unknown",
      messageId: (text(usage.messageId, row.id, row.messageID, event.uuid) ?? randomUUID()).slice(0, 512),
      partId: (text(usage.partId) ?? "").slice(0, 512),
      completedAt: new Date(Number.isFinite(date) ? date : Date.now()).toISOString(),
      tokens: {
        input: Math.max(0, (input ?? 0) - (source === "codex" && tokens.input_tokens !== undefined ? read : 0)),
        output: Math.max(0, (output ?? 0) - (tokens.output_tokens !== undefined ? reasoning : 0)),
        cacheRead: read, reasoning,
        cacheWrite: count(tokens.cacheWrite, cache?.write, tokens.cache_creation_input_tokens, tokens.cache_write_input_tokens,
          object(tokens.input_tokens_details)?.cache_write_tokens) ?? 0,
      },
      reportedCost: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : 0,
    });
    return true;
  }

  accept(line: string, ending: string) {
    this.line++;
    const { onRawLine, onOutput, onSignal, onMessage, model } = this.options;
    onRawLine?.(line);
    const diagnostic = () => onOutput?.(line + ending);
    let event: Row | undefined;
    try { event = object(JSON.parse(line)); } catch { return diagnostic(); }
    if (!event) return diagnostic();
    const payload = object(event.payload);
    const row = object(payload?.payload) ?? payload ?? object(event.data) ?? event;
    const nested = object(row.message);
    const part = object(row.part);
    switch (event.type) {
      case "signal": {
        const parsed = signalSchema.safeParse(row.signal ?? row);
        if (!parsed.success) return diagnostic();
        if (this.options.allowPromptSignals !== true && (parsed.data.kind === "prompt-open" || parsed.data.kind === "prompt-closed")) return;
        onSignal?.(parsed.data);
        return;
      }
      case "usage": {
        if (!this.usage(event, row, object(row.usage) ?? row, this.options.provider ?? "demo")) diagnostic();
        return;
      }
      case "assistant":
      case "user": {
        if (Array.isArray(nested?.content) && nested.content.length > 256) return diagnostic();
        const uuid = text(row.uuid);
        const timestamp = text(row.timestamp);
        const messages = parseTranscriptRow({
          ...row, uuid: uuid && uuid.length <= 256 ? uuid : undefined,
          timestamp: timestamp && timestamp.length <= 64 ? timestamp : undefined,
        }, "claude", this.line);
        for (const msg of messages) onMessage?.(msg);
        const usage = object(nested?.usage);
        if (nested && usage && this.usage(event, nested, usage, "claude")) this.assistantUsage = true;
        return;
      }
      case "assistant.message":
      case "message": {
        const msg = nested ?? row;
        const value = content(msg);
        if (!value) return diagnostic();
        onMessage?.({ id: text(msg.id, row.id) ?? `line-${this.line}`, text: value,
          role: msg.role === "user" || msg.role === "tool" ? msg.role : "assistant",
          ...(text(msg.toolName) ? { toolName: text(msg.toolName) } : {}),
          ...(text(msg.ts) ? { ts: text(msg.ts) } : {}) });
        return;
      }
      case "item.completed": {
        const item = object(row.item);
        if (item?.type !== "agent_message") return diagnostic();
        const value = content(item);
        if (!value) return diagnostic();
        onMessage?.({ id: text(item.id) ?? `line-${this.line}`, role: "assistant", text: value });
        return;
      }
      case "response_item": {
        const messages = parseTranscriptRow(event, "codex", this.line);
        if (!messages.length) return diagnostic();
        for (const msg of messages) onMessage?.(msg);
        return;
      }
      case "stream_event": {
        const delta = object(object(event.event)?.delta);
        if (delta?.type === "text_delta" && typeof delta.text === "string") onOutput?.(delta.text);
        return;
      }
      case "assistant.delta":
      case "text": {
        const value = content(part ?? row);
        if (value === undefined) return diagnostic();
        onOutput?.(value);
        if (part) onMessage?.({ role: "assistant", id: text(part.id) ?? `line-${this.line}`, text: value });
        return;
      }
      case "step_finish": {
        const usage = usageFromRunLine(row, model ?? "unknown");
        if (usage) this.options.onUsage?.({ ...usage, provider: this.options.provider ?? usage.provider,
          modelSource: model ? usage.modelSource : "unknown" });
        else if (!part || !this.usage(event, part, part, "opencode")) diagnostic();
        return;
      }
      case "tool_use": {
        const parent = toolFromRunLine(row);
        if (!parent) return diagnostic();
        for (const call of [parent, ...nestedToolsFromRunLine(row)]) {
          onSignal?.({ kind: "tool-start", tool: call.tool, toolUseId: call.toolUseId, input: {}, quiet: true });
          onSignal?.({ kind: "tool-end", ...call });
        }
        return;
      }
      case "result":
      case "run.completed":
      case "run.failed": {
        const failed = event.type === "run.failed" || row.is_error === true || row.failed === true || row.success === false ||
          Boolean(row.error) || (typeof row.subtype === "string" && row.subtype.startsWith("error_"));
        const result = text(row.result, row.message, row.text, row.error, object(row.error)?.message, object(row.result)?.text);
        const value = result && capMessage(result);
        const usage = object(row.usage);
        if (usage && !(event.type === "result" && this.assistantUsage))
          this.usage(event, row, usage, event.type === "result" ? "claude" : "codex");
        this.assistantUsage = false;
        if (failed) onSignal?.({ kind: "error", where: "provider", message: value ?? "The provider reported a failed turn" });
        onSignal?.({ kind: "turn-end", ...(value ? { message: value } : {}), ...(failed ? { failed: true } : {}) });
        return;
      }
      case "run.error":
      case "model.attempt.failed":
      case "error": {
        const error = object(row.error);
        const value = text(row.error, row.message, row.text, error?.message, object(error?.data)?.message, error?.name);
        onSignal?.({ kind: "error", where: "provider", message: capMessage(value ?? line) });
        return;
      }
      default: return diagnostic();
    }
  }
}

const MIB = 1024 * 1024;
function byteLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("The byte limit must be a positive integer");
  return limit;
}

export class HeadlessProcessRuntime {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines?: StructuredEvents;
  private readonly stdout = new TextDecoder("utf-8", { ignoreBOM: true });
  private readonly stderr = new TextDecoder("utf-8", { ignoreBOM: true });
  private readonly maxLineBytes: number;
  private remaining: number;
  private partial = "";
  private lineBytes = 0;
  private skipping = false;
  private discarded = 0;
  private halted = false;
  private incomplete = false;
  private stopping = false;
  private closed = false;
  private grace?: NodeJS.Timeout;
  private drain?: NodeJS.Timeout;
  private resolveExit!: (exit: HeadlessExit) => void;
  readonly exited = new Promise<HeadlessExit>(resolve => { this.resolveExit = resolve; });

  constructor(private readonly options: HeadlessProcessOptions) {
    this.maxLineBytes = byteLimit(options.maxLineBytes ?? MIB);
    this.remaining = byteLimit(options.maxOutputBytes ?? 64 * MIB);
    if (options.protocol === "jsonl") this.lines = new StructuredEvents(options);
    this.child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const { stdin, stdout, stderr } = this.child;
    stdin.on("error", () => stdin.destroy());
    for (const pipe of [stdout, stderr]) {
      const decoder = pipe === stdout ? this.stdout : this.stderr;
      pipe.on("data", (bytes: Buffer) => this.consume(() => {
        const allowed = bytes.subarray(0, this.remaining);
        this.remaining -= allowed.length;
        if (decoder === this.stdout && this.lines) this.pushLines(allowed);
        else this.output(decoder.decode(allowed, { stream: true }));
        if (allowed.length < bytes.length) this.halt();
      }));
      pipe.once("end", () => this.consume(() => {
        if (decoder === this.stdout && this.lines) {
          if (this.lineBytes && !this.skipping) this.lines.accept(this.partial + decoder.decode(), "");
        } else this.output(decoder.decode());
      }));
      pipe.once("error", () => this.halt());
    }
    this.child.once("error", error => this.consume(() => {
      this.incomplete = true;
      const message = options.provider && !isBuiltInProvider(options.provider) ? "The custom driver process failed" : capMessage(error.message);
      options.onSignal?.({ kind: "error", message, where: "host" });
    }));
    this.child.once("exit", () => {
      this.drain = setTimeout(() => {
        this.incomplete = true;
        stdout.destroy();
        stderr.destroy();
        this.stop(0);
      }, 2000);
    });
    this.child.once("close", (code, signal) => {
      clearTimeout(this.drain);
      if (!this.stopping && this.signalGroup(0)) void this.stop();
      this.closed = true;
      const finish = () => {
        const exit = {
          exitCode: signal ? 128 + constants.signals[signal] : code === null || code < 0 ? 1 : code,
          signal, outputTailIncomplete: this.incomplete || this.discarded > 0,
        };
        this.resolveExit(exit);
        options.onExit?.(exit);
      };
      if (this.grace && this.signalGroup(0)) this.afterGrace = finish;
      else { clearTimeout(this.grace); finish(); }
    });
  }

  get pid() { return this.child.pid; }
  get oversizedLines() { return this.discarded; }

  private consume(callback: () => void) {
    if (this.halted) return;
    try { callback(); } catch { this.halt(); }
  }

  private output(chunk: string) {
    if (chunk) this.options.onOutput?.(chunk);
  }

  private pushLines(bytes: Buffer) {
    for (let start = 0; start < bytes.length && !this.halted;) {
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      this.lineBytes += end - start;
      if (!this.skipping && this.lineBytes > this.maxLineBytes) {
        this.skipping = true;
        this.discarded++;
        this.stdout.decode();
        this.partial = "";
      }
      if (!this.skipping) this.partial += this.stdout.decode(bytes.subarray(start, end), { stream: newline < 0 });
      if (newline < 0) return;
      if (!this.skipping) {
        const cr = this.partial.endsWith("\r");
        this.lines!.accept(cr ? this.partial.slice(0, -1) : this.partial, cr ? "\r\n" : "\n");
      }
      this.partial = "";
      this.lineBytes = 0;
      this.skipping = false;
      start = newline + 1;
    }
  }

  private halt() {
    this.incomplete = this.halted = true;
    this.stop(0);
  }

  writeInput(value: string): Promise<void> {
    const { stdin } = this.child;
    if (this.stopping || this.closed || !stdin.writable || stdin.writableEnded)
      return Promise.reject(new Error("The child process cannot receive input"));
    if (stdin.writableNeedDrain || stdin.writableLength + Buffer.byteLength(value) > MIB)
      return Promise.reject(new Error("The child process input buffer is full"));
    return new Promise((resolve, reject) => stdin.write(value, error => error ? reject(error) : resolve()));
  }

  closeInput() {
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
  }

  private signalGroup(signal: NodeJS.Signals | 0) {
    if (!this.pid) return false;
    try { process.kill(-this.pid, signal); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      return !this.closed && this.child.kill(signal);
    }
  }

  private afterGrace?: () => void;
  stop(graceMs = 1500): Promise<HeadlessExit> {
    if (this.closed || this.stopping) return this.exited;
    this.stopping = true;
    if (this.signalGroup("SIGTERM")) {
      this.grace = setTimeout(() => {
        this.grace = undefined;
        this.signalGroup("SIGKILL");
        this.afterGrace?.();
      }, Math.max(0, graceMs));
    }
    this.child.stdin.destroy();
    return this.exited;
  }
}
