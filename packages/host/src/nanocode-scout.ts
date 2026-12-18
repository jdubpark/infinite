import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { EGRESS_ENVIRONMENT_NAMES } from "./egress.js";
import { SUPERVISOR_GRACE_MS, supervisorArgs } from "./group-supervisor.js";

export type NanocodeThinkingLevel = "none" | "low" | "medium" | "high" | "xhigh";

export interface NanocodeScoutOptions {
  binaryPath: string;
  cwd: string;
  prompt: string;
  apiKey: string;
  model?: string;
  thinking?: NanocodeThinkingLevel;
  baseUrl?: string;
  timeoutMs?: number;
  egress?: Record<string, string>;
  signal?: AbortSignal;
}

export interface NanocodeScoutUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number | null;
}

export interface NanocodeGateDenial {
  callId: string;
  reason: string;
}

export interface NanocodeScoutParsed {
  text: string;
  usage: NanocodeScoutUsage | null;
  modelCalls: number;
  toolCalls: number;
  gateAllowed: number;
  gateDenied: readonly NanocodeGateDenial[];
  failureMessage?: string;
  malformedLines: number;
  oversizedLines: number;
}

export interface NanocodeScoutResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  text: string;
  usage: NanocodeScoutUsage | null;
  modelCalls: number;
  toolCalls: number;
  durationMs: number;
  gateAllowed: number;
  gateDenied: readonly NanocodeGateDenial[];
  oversizedLines: number;
  error?: string;
}

const DEFAULT_MODEL = "gpt-6.3-astra";
const DEFAULT_THINKING: NanocodeThinkingLevel = "low";
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = SUPERVISOR_GRACE_MS + 2_000;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_DELTA_CHARS = 1024 * 1024;
const MAX_STDERR_BYTES = 32 * 1024;
const WORKER_TIMEOUT_EXIT_CODE = 124;

const ALLOWED_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

const ALLOWED_EGRESS_KEYS = new Set<string>(EGRESS_ENVIRONMENT_NAMES);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asNonNegativeNumber(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function unwrapPayload(raw: unknown): Record<string, unknown> | undefined {
  const outer = asRecord(raw);
  if (!outer) return undefined;
  const nested = asRecord(outer.payload);
  return nested ?? outer;
}

function extractMessageText(payload: Record<string, unknown>): string {
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.delta === "string") return payload.delta;
  if (typeof payload.content === "string") return payload.content;
  if (Array.isArray(payload.content)) {
    return payload.content
      .map(item => {
        if (typeof item === "string") return item;
        const record = asRecord(item);
        return typeof record?.text === "string" ? record.text : "";
      })
      .join("");
  }
  const nestedMessage = asRecord(payload.message);
  return nestedMessage ? extractMessageText(nestedMessage) : "";
}

function parseUsage(raw: unknown, costUsd: unknown): NanocodeScoutUsage | null {
  const usage = asRecord(raw);
  if (!usage) return null;
  const inputDetails = asRecord(usage.input_tokens_details);
  const outputDetails = asRecord(usage.output_tokens_details);
  const inputTokens = asNonNegativeNumber(usage.input_tokens ?? usage.prompt_tokens);
  const outputTokens = asNonNegativeNumber(usage.output_tokens ?? usage.completion_tokens);
  const totalTokens = asNonNegativeNumber(usage.total_tokens) || inputTokens + outputTokens;
  const cachedInputTokens = asNonNegativeNumber(
    usage.cached_input_tokens ?? inputDetails?.cached_tokens,
  );
  const cacheWriteInputTokens = asNonNegativeNumber(
    usage.cache_write_input_tokens ?? inputDetails?.cache_write_tokens,
  );
  const reasoningOutputTokens = asNonNegativeNumber(
    usage.reasoning_output_tokens ?? usage.reasoning_tokens ?? outputDetails?.reasoning_tokens,
  );
  const estimatedCostUsd = typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0
    ? costUsd
    : null;
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    estimatedCostUsd,
  };
}

class NanocodeScoutAccumulator {
  private readonly deltas: string[] = [];
  private deltaChars = 0;
  private lastMessage = "";
  private finalAnswer = "";
  private usage: NanocodeScoutUsage | null = null;
  private modelCalls = 0;
  private toolCalls = 0;
  private gateAllowed = 0;
  private readonly gateDenied: NanocodeGateDenial[] = [];
  private failureMessage: string | undefined;
  private malformedLines = 0;
  private oversizedLines = 0;
  private pendingChunks: Buffer[] = [];
  private pendingBytes = 0;
  private skippingOversizedLine = false;

  pushChunk(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        this.appendSegment(chunk.subarray(offset));
        return;
      }
      this.appendSegment(chunk.subarray(offset, nl));
      this.flushLine();
      offset = nl + 1;
    }
  }

  finish(): NanocodeScoutParsed {
    this.flushLine();
    return {
      text: this.finalAnswer || this.lastMessage || this.deltas.join(""),
      usage: this.usage,
      modelCalls: this.modelCalls,
      toolCalls: this.toolCalls,
      gateAllowed: this.gateAllowed,
      gateDenied: this.gateDenied,
      ...(this.failureMessage ? { failureMessage: this.failureMessage } : {}),
      malformedLines: this.malformedLines,
      oversizedLines: this.oversizedLines,
    };
  }

  private appendSegment(segment: Buffer): void {
    if (this.skippingOversizedLine || segment.length === 0) return;
    if (this.pendingBytes + segment.length > MAX_LINE_BYTES) {
      this.pendingChunks = [];
      this.pendingBytes = 0;
      this.skippingOversizedLine = true;
      this.oversizedLines += 1;
      return;
    }
    this.pendingChunks.push(segment);
    this.pendingBytes += segment.length;
  }

  private flushLine(): void {
    if (this.skippingOversizedLine) {
      this.skippingOversizedLine = false;
      return;
    }
    if (this.pendingBytes === 0) return;
    const rawLine = Buffer.concat(this.pendingChunks, this.pendingBytes).toString("utf8");
    this.pendingChunks = [];
    this.pendingBytes = 0;
    this.processLine(rawLine);
  }

  processLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.malformedLines += 1;
      return;
    }
    const record = asRecord(parsed);
    const eventType = typeof record?.type === "string" ? record.type : undefined;
    if (!record || !eventType) {
      this.malformedLines += 1;
      return;
    }
    const inner = unwrapPayload(record.payload);
    if (!inner) return;

    switch (eventType) {
      case "assistant.delta": {
        const text = extractMessageText(inner);
        if (text && this.deltaChars < MAX_DELTA_CHARS) {
          const take = text.slice(0, MAX_DELTA_CHARS - this.deltaChars);
          this.deltas.push(take);
          this.deltaChars += take.length;
        }
        break;
      }
      case "assistant.message": {
        const text = extractMessageText(inner);
        if (text.trim()) {
          this.lastMessage = text;
          if (inner.phase === "final_answer") this.finalAnswer = text;
        }
        break;
      }
      case "gate.allowed": {
        this.gateAllowed += 1;
        break;
      }
      case "gate.denied": {
        const callId = typeof inner.call_id === "string" ? inner.call_id : "";
        const reason = typeof inner.reason === "string" ? inner.reason : "denied";
        this.gateDenied.push({ callId, reason });
        break;
      }
      case "model.call.completed": {
        this.modelCalls += 1;
        break;
      }
      case "tool.call": {
        this.toolCalls += 1;
        break;
      }
      case "run.completed":
      case "run.failed": {
        const parsedUsage = parseUsage(inner.usage, inner.cost_usd);
        if (parsedUsage) this.usage = parsedUsage;
        if (typeof inner.model_calls === "number" && inner.model_calls >= 0) {
          this.modelCalls = inner.model_calls;
        }
        if (typeof inner.tool_calls === "number" && inner.tool_calls >= 0) {
          this.toolCalls = inner.tool_calls;
        }
        if (eventType === "run.failed") {
          const message = typeof inner.error === "string"
            ? inner.error
            : typeof inner.message === "string"
              ? inner.message
              : undefined;
          if (message && !this.failureMessage) this.failureMessage = message;
        }
        break;
      }
      case "run.error":
      case "model.attempt.failed": {
        const message = typeof inner.error === "string"
          ? inner.error
          : typeof inner.message === "string"
            ? inner.message
            : undefined;
        if (message && !this.failureMessage) this.failureMessage = message;
        break;
      }
      default:
        break;
    }
  }
}

export function parseNanocodeScoutOutput(jsonl: string): NanocodeScoutParsed {
  const accumulator = new NanocodeScoutAccumulator();
  for (const rawLine of jsonl.split("\n")) {
    accumulator.processLine(rawLine);
  }
  return accumulator.finish();
}

function buildScoutEnvironment(apiKey: string, egress?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (egress) {
    for (const [key, value] of Object.entries(egress)) {
      if (ALLOWED_EGRESS_KEYS.has(key)) env[key] = value;
    }
  }
  env.OPENAI_API_KEY = apiKey;
  return env;
}

export async function runNanocodeScout(options: NanocodeScoutOptions): Promise<NanocodeScoutResult> {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new Error("Nanocode scout requires an explicit metered OPENAI_API_KEY.");
  }
  const prompt = options.prompt.trim();
  if (!prompt) {
    throw new Error("Nanocode scout requires a non-empty prompt.");
  }

  let binaryPath: string;
  try {
    binaryPath = await realpath(options.binaryPath);
    await access(binaryPath, fsConstants.X_OK);
  } catch {
    throw new Error("The infinite-nanocode-worker binary is missing or not executable.");
  }

  let cwd: string;
  try {
    cwd = await realpath(options.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error("Not a directory");
  } catch {
    throw new Error("The nanocode scout working directory is unavailable.");
  }

  const rawTimeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.trunc(rawTimeout)));
  const workerTimeoutSecs = Math.max(1, Math.floor(timeoutMs / 1000));
  const model = options.model?.trim() || DEFAULT_MODEL;
  const thinking = options.thinking ?? DEFAULT_THINKING;

  const workerArgs = [
    "--model",
    model,
    "--thinking",
    thinking,
    "--cd",
    cwd,
    "--timeout-secs",
    String(workerTimeoutSecs),
    ...(options.baseUrl?.trim() ? ["--base-url", options.baseUrl.trim()] : []),
    "--",
    prompt,
  ];

  const env = buildScoutEnvironment(apiKey, options.egress);
  const startedAt = Date.now();
  let hostTimedOut = false;
  let cancelled = false;

  const child = spawn(
    process.execPath,
    supervisorArgs(binaryPath, workerArgs, { cwd, env }),
    { cwd, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  child.stdin?.on("error", () => {});

  const accumulator = new NanocodeScoutAccumulator();
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;

  child.stdout?.on("data", (chunk: Buffer) => {
    accumulator.pushChunk(chunk);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
    stderrBytes += Math.min(chunk.length, remaining);
  });

  let forceKillTimer: NodeJS.Timeout | undefined;
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.destroy();
    child.kill("SIGTERM");
    forceKillTimer ??= setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, KILL_GRACE_MS);
    forceKillTimer.unref?.();
  };

  const timeoutTimer = setTimeout(() => {
    hostTimedOut = true;
    terminate();
  }, timeoutMs + 5_000);
  timeoutTimer.unref?.();

  const onAbort = () => {
    cancelled = true;
    terminate();
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  let exitCode: number | null = null;
  let spawnError: string | undefined;
  try {
    exitCode = await new Promise<number | null>(resolvePromise => {
      child.once("error", error => {
        spawnError = error.message;
        resolvePromise(null);
      });
      child.once("close", code => resolvePromise(code));
    });
  } finally {
    clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    child.stdin?.destroy();
    options.signal?.removeEventListener("abort", onAbort);
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
  const parsed = accumulator.finish();
  const timedOut = hostTimedOut || exitCode === WORKER_TIMEOUT_EXIT_CODE;
  const ok = !timedOut && !cancelled && !spawnError && exitCode === 0;
  const error = ok
    ? undefined
    : spawnError
      ?? (cancelled ? "Nanocode scout cancelled." : undefined)
      ?? (timedOut ? `Nanocode scout timed out after ${timeoutMs}ms.` : undefined)
      ?? parsed.failureMessage
      ?? (stderrText || `Nanocode scout exited with code ${exitCode ?? -1}.`);

  return {
    ok,
    exitCode,
    timedOut,
    cancelled,
    text: parsed.text,
    usage: parsed.usage,
    modelCalls: parsed.modelCalls,
    toolCalls: parsed.toolCalls,
    durationMs,
    gateAllowed: parsed.gateAllowed,
    gateDenied: parsed.gateDenied,
    oversizedLines: parsed.oversizedLines,
    ...(error ? { error } : {}),
  };
}
