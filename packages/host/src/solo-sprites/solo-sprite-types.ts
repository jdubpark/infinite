import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import { MAX_SOCKET_PATH_BYTES, callJsonLineSocket, canonicalOrResolved, ensureSocketDir } from "../ipc.js";
import {
  normalizeWorkerControlRequest, workerControlRequestSchema,
  type Bootstrap, type ControlActor, type ControlLease, type ExecutionState, type InputControl,
  type Provider, type Session, type TerminalSize, type WorkerRequest, type WorkerState,
} from "../types.js";
import { unsealWith, writeSealed } from "../vault.js";
import { isForbiddenSubscriptionEnvKey } from "../wave-p0-types.js";
import {
  soloSpritesConfigSchema,
  type EffortLevel, type ExecutionLocation, type SoloSpriteBudgetStatus, type SoloSpriteCheckpointKey,
  type SoloSpriteLifecycleState, type SoloSpriteRecord, type SoloSpritesConfig,
  type SpriteBudgetGate, type SpriteBudgetGateDecision,
} from "../wave-p1-types.js";

export {
  soloSpritesConfigSchema,
  type Bootstrap, type EffortLevel, type ExecutionLocation, type ExecutionState, type Provider,
  type Session, type SoloSpriteBudgetStatus, type SoloSpriteCheckpointKey, type SoloSpriteLifecycleState,
  type SoloSpriteRecord, type SoloSpritesConfig, type SpriteBudgetGate, type SpriteBudgetGateDecision,
  type TerminalSize, type WorkerState,
};

export const SPRITES_API_BETA_HEADER = "Sprites-Api-Beta";
export const SPRITES_API_BETA_VERSION = "2026-12-01";
export const SOLO_SPRITE_HARD_MONTHLY_CAP_USD = 300;
export const SOLO_SPRITE_HARD_MAX_CONCURRENT = 32;
export const DEFAULT_CLAUDE_GATEWAY_URL = "http://sprite.internal/v1/gateway/anthropic";
export const DEFAULT_CODEX_GATEWAY_URL = "http://sprite.internal/v1/gateway/openai";
export const DEFAULT_SPRITE_PREVIEW_PORT = 8080;

export const spritePreviewAuthSchema = z.literal("org-private");
export const spritePreviewConfigSchema = z.object({ port: z.number().int().min(1024).max(65535), auth: spritePreviewAuthSchema }).strict();
export type SpritePreviewConfig = z.infer<typeof spritePreviewConfigSchema>;

export const spriteApiSpriteSchema = z.object({
  id: z.string().min(1), name: z.string().min(1), state: z.string().min(1),
  checkpointId: z.string().min(1).optional(), previewUrl: z.string().min(1).optional(),
  previewAuth: z.string().optional(), orgSlug: z.string().optional(),
  createdAt: z.string().optional(), updatedAt: z.string().optional(),
}).passthrough();
export type SpriteApiSprite = z.infer<typeof spriteApiSpriteSchema>;

export const spriteApiCheckpointSchema = z.object({
  id: z.string().min(1), projectId: z.string().optional(), lockfileHash: z.string().optional(),
  toolchainReceipt: z.string().optional(), createdAt: z.string().min(1),
}).passthrough();
export type SpriteApiCheckpoint = z.infer<typeof spriteApiCheckpointSchema>;

export const keepAwakeLeaseSchema = z.object({
  leaseId: z.string().min(1), spriteName: z.string().min(1), acquiredAt: z.string().min(1), expiresAt: z.string().optional(),
}).passthrough();
export type KeepAwakeLease = z.infer<typeof keepAwakeLeaseSchema>;

export interface CreateCheckpointApiRequest { projectId: string; lockfileHash: string; toolchainReceipt: string; cwd?: string; }
export interface CreateSpriteApiRequest { name: string; checkpointId?: string; preview: SpritePreviewConfig; metadata?: Record<string, string>; }
export interface SpriteExecOpenRequest {
  spriteName: string; command: string; args: string[]; cwd?: string; env: Record<string, string>;
  tty: true; cols: number; rows: number; execSessionId?: string; nativeResumeArgs?: string[];
}

export interface SpriteExecSocket {
  readonly url: string;
  readonly execSessionId?: string;
  isOpen(): boolean;
  sendInput(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  close(code?: number, reason?: string): void;
  onData(listener: (chunk: string | Buffer) => void): () => void;
  onSessionId(listener: (execSessionId: string) => void): () => void;
  onExit(listener: (exitCode: number) => void): () => void;
  onClose(listener: (info: { code?: number; reason?: string; error?: Error }) => void): () => void;
}

export interface SpritesApiClient {
  createCheckpoint(input: CreateCheckpointApiRequest): Promise<SpriteApiCheckpoint>;
  findCheckpoint?(key: { projectId: string; lockfileHash: string; toolchainReceipt: string }): Promise<SpriteApiCheckpoint | null>;
  createSprite(input: CreateSpriteApiRequest): Promise<SpriteApiSprite>;
  getSprite(spriteName: string): Promise<SpriteApiSprite | null>;
  listSprites?(filter?: { prefix?: string }): Promise<SpriteApiSprite[]>;
  configurePreview(spriteName: string, config: SpritePreviewConfig): Promise<{ previewUrl: string; auth: "org-private" }>;
  acquireKeepAwake(spriteName: string, input: { sessionId: string; ttlMs?: number }): Promise<KeepAwakeLease>;
  releaseKeepAwake(spriteName: string, leaseId?: string): Promise<void>;
  sleepSprite(spriteName: string): Promise<SpriteApiSprite>;
  wakeSprite(spriteName: string): Promise<SpriteApiSprite>;
  destroySprite(spriteName: string): Promise<void>;
  openExecSocket(input: SpriteExecOpenRequest): Promise<SpriteExecSocket>;
}

export interface SoloSpriteConnectorEnv {
  provider: Provider;
  mode: "sprite-gateway" | "codex-remote-exec-server";
  env: Record<string, string>;
  args: string[];
  gatewayUrl?: string;
  execServerUrl?: string;
}

export interface SoloSpriteWorkerBootstrap extends Bootstrap {
  soloSprites: SoloSpritesConfig;
  spriteRecord?: SoloSpriteRecord;
  spriteEnv?: Record<string, string>;
  controlSocketPath?: string;
  controlToken?: string;
  cols?: number;
  rows?: number;
  nativeResumeArgs?: string[];
  remoteCwd?: string;
}

export interface SoloSpriteControlEndpoint {
  readonly socketPath: string;
  readonly token: string;
  close(): Promise<void>;
}

export interface SoloSpriteControlClient {
  acquireKeepAwake(sessionId: string): Promise<SoloSpriteRecord>;
  releaseKeepAwake(sessionId: string): Promise<SoloSpriteRecord>;
  sleepSprite(sessionId: string): Promise<SoloSpriteRecord>;
  wakeSprite(sessionId: string): Promise<SoloSpriteRecord>;
  updateExecSessionId(sessionId: string, execSessionId: string): Promise<SoloSpriteRecord>;
  getRecord(sessionId: string): Promise<SoloSpriteRecord | undefined> | SoloSpriteRecord | undefined;
  subscribe?(sessionId: string, listener: (record: SoloSpriteRecord) => void): () => void;
  isTransitioning?(sessionId: string): boolean;
}

export type SoloSpriteRefusalCode =
  | "prompt-open" | "prompt-changed" | "unsupported" | "invalid-option" | "text-not-accepted"
  | "control-busy" | "control-lost" | "snapshot-unavailable" | "resize-refused";

const SOLO_SPRITE_REFUSAL_CODES = new Set<SoloSpriteRefusalCode>([
  "prompt-open", "prompt-changed", "unsupported", "invalid-option", "text-not-accepted",
  "control-busy", "control-lost", "snapshot-unavailable", "resize-refused",
]);

export class SoloSpriteRefusal extends Error {
  constructor(readonly code: SoloSpriteRefusalCode, message: string = code) {
    super(message);
    this.name = "SoloSpriteRefusal";
  }
}

export class SpriteExecSessionGoneError extends Error {
  readonly code = "exec-session-gone";
  constructor(readonly execSessionId: string, readonly statusCode?: number, message?: string) {
    super(message ?? `Sprite exec session "${execSessionId}" no longer exists${statusCode ? ` (${statusCode})` : ""}`);
    this.name = "SpriteExecSessionGoneError";
  }
}

export function isSpriteExecSessionGoneError(error: unknown): error is SpriteExecSessionGoneError {
  return (
    error instanceof SpriteExecSessionGoneError ||
    (error instanceof Error && (error as { code?: unknown }).code === "exec-session-gone")
  );
}

export function toExecutionState(record: SoloSpriteRecord): ExecutionState {
  const mappedState: Extract<ExecutionState, { location: "sprite" }>["state"] =
    record.state === "destroyed" ? "paused" : record.state;
  const cloudReady = record.state === "online" || record.state === "warm" || record.state === "cold";
  const reason = record.state === "destroyed" ? (record.holdReason ?? "Sprite destroyed") : record.holdReason;
  return {
    location: "sprite",
    state: mappedState,
    cloudReady,
    spriteName: record.spriteName,
    ...(record.previewUrl ? { previewUrl: record.previewUrl } : {}),
    idleCostPerHourUsd: 0,
    ...(record.checkpoint ? { checkpoint: { id: record.checkpoint.checkpointId, capturedAt: record.checkpoint.createdAt } } : {}),
    ...(reason ? { reason } : {}),
  };
}

const ALLOWED_CONNECTOR_ENV_KEYS = new Set([
  "INFINITE_CONNECTOR_MODE", "INFINITE_CODEX_EXEC_SERVER_URL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL",
]);

const EXPLICIT_FORBIDDEN_SPRITE_ENV_KEYS = new Set([
  "SPRITES_API_TOKEN", "FLY_API_TOKEN", "INFINITE_API_TOKEN", "INFINITE_DEVICE_KEY", "INFINITE_HOOK_TOKEN",
  "INFINITE_NATIVE_TOKEN", "OPENCODE_SERVER_PASSWORD", "GITHUB_TOKEN", "GH_TOKEN", "OPENAI_ADMIN_KEY",
]);

const FORBIDDEN_SPRITE_KEY_SUFFIX_RE =
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|BEARER_TOKEN|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|ID_TOKEN|OAUTH_TOKEN|CREDENTIAL|CREDENTIALS|AUTH_FILE|CREDENTIAL_FILE|PRIVATE_KEY|SIGNING_KEY|PASSWORD|SECRET)$/i;

const FORBIDDEN_CREDENTIAL_FILE_VALUE_RE =
  /(?:^|[\\/\s"'])(?:auth\.json|\.credentials\.json)(?:$|[\\/\s"'])/i;

export function isForbiddenSpriteEnvEntry(key: string, value?: string): boolean {
  const upper = key.toUpperCase();
  if (ALLOWED_CONNECTOR_ENV_KEYS.has(upper)) return false;
  if (isForbiddenSubscriptionEnvKey(key)) return true;
  if (EXPLICIT_FORBIDDEN_SPRITE_ENV_KEYS.has(upper)) return true;
  if (FORBIDDEN_SPRITE_KEY_SUFFIX_RE.test(key)) return true;
  if (typeof value === "string" && FORBIDDEN_CREDENTIAL_FILE_VALUE_RE.test(value)) return true;
  return false;
}

export function sanitizeSpriteEnv(input: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (!input) return sanitized;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string" || !key || isForbiddenSpriteEnvEntry(key, value)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function buildSpriteSanitizedEnv(input: {
  provider: Provider;
  config: Pick<SoloSpritesConfig, "claudeGatewayUrl" | "codexGatewayUrl" | "codexExecServerUrl">;
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  extraEnv?: Record<string, string | undefined>;
}): SoloSpriteConnectorEnv {
  const env = { ...sanitizeSpriteEnv(input.baseEnv), ...sanitizeSpriteEnv(input.extraEnv) };
  delete env.ANTHROPIC_BASE_URL;
  delete env.OPENAI_BASE_URL;
  delete env.INFINITE_CODEX_EXEC_SERVER_URL;
  delete env.INFINITE_CONNECTOR_MODE;

  if (input.provider === "claude") {
    const gatewayUrl = input.config.claudeGatewayUrl || DEFAULT_CLAUDE_GATEWAY_URL;
    env.ANTHROPIC_BASE_URL = gatewayUrl;
    env.INFINITE_CONNECTOR_MODE = "sprite-gateway";
    return { provider: input.provider, mode: "sprite-gateway", env: sanitizeSpriteEnv(env), args: [], gatewayUrl };
  }
  if (input.provider === "codex") {
    const execServerUrl = input.config.codexExecServerUrl?.trim();
    if (execServerUrl) {
      env.INFINITE_CODEX_EXEC_SERVER_URL = execServerUrl;
      env.INFINITE_CONNECTOR_MODE = "codex-remote-exec-server";
      return {
        provider: input.provider,
        mode: "codex-remote-exec-server",
        env: sanitizeSpriteEnv(env),
        args: ["--remote-exec-server", execServerUrl],
        execServerUrl,
      };
    }
    const gatewayUrl = input.config.codexGatewayUrl || DEFAULT_CODEX_GATEWAY_URL;
    env.OPENAI_BASE_URL = gatewayUrl;
    env.INFINITE_CONNECTOR_MODE = "sprite-gateway";
    return { provider: input.provider, mode: "sprite-gateway", env: sanitizeSpriteEnv(env), args: [], gatewayUrl };
  }
  env.INFINITE_CONNECTOR_MODE = "sprite-gateway";
  return { provider: input.provider, mode: "sprite-gateway", env: sanitizeSpriteEnv(env), args: [] };
}

export function resolveSpritesApiUrls(apiBaseUrl: string): { httpBaseUrl: string; wsBaseUrl: string } {
  const parsed = new URL(apiBaseUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  const spritesPath = trimmedPath.endsWith("/v1/sprites")
    ? trimmedPath
    : trimmedPath.endsWith("/v1")
      ? `${trimmedPath}/sprites`
      : trimmedPath === ""
        ? "/v1/sprites"
        : `${trimmedPath}/v1/sprites`;
  const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return { httpBaseUrl: `${parsed.origin}${spritesPath}`, wsBaseUrl: `${wsProtocol}//${parsed.host}${spritesPath}` };
}

export function buildSpriteExecWebSocketUrl(
  wsBaseUrl: string,
  input: Pick<SpriteExecOpenRequest, "spriteName" | "cols" | "rows" | "execSessionId" | "command" | "args" | "cwd">,
): string {
  const base = `${wsBaseUrl}/${encodeURIComponent(input.spriteName)}/exec`;
  const parts: string[] = [];
  if (input.execSessionId) {
    parts.push(`id=${encodeURIComponent(input.execSessionId)}`, "tty=true", `cols=${encodeURIComponent(String(input.cols))}`, `rows=${encodeURIComponent(String(input.rows))}`);
  } else {
    parts.push("tty=true", `cols=${encodeURIComponent(String(input.cols))}`, `rows=${encodeURIComponent(String(input.rows))}`);
    if (input.cwd) parts.push(`cwd=${encodeURIComponent(input.cwd)}`);
    if (input.command) {
      parts.push(`cmd=${encodeURIComponent(input.command)}`);
      for (const arg of input.args) parts.push(`cmd=${encodeURIComponent(arg)}`);
    }
  }
  return `${base}?${parts.join("&")}`;
}

export interface HttpSpritesApiClientOptions {
  apiBaseUrl: string;
  apiTokenFile?: string;
  apiToken?: string;
  orgSlug?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function rawDataToBufferOrString(data: RawData, isBinary: boolean): string | Buffer {
  if (typeof data === "string") return data;
  const buf = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data;
  return isBinary ? buf : buf.toString("utf8");
}

function tryParseExecControlMessage(
  text: string,
): { kind: "session"; execSessionId: string } | { kind: "exit"; exitCode: number } | undefined {
  if (!text.startsWith("{")) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  if ((obj.type === "session" || obj.type === "exec_session" || obj.type === "sprites.session" || obj.type === "session_info") && typeof (obj.execSessionId ?? obj.id) === "string") {
    const execSessionId = (obj.execSessionId ?? obj.id) as string;
    if (execSessionId.length > 0) return { kind: "session", execSessionId };
  }
  if (obj.type === "exit" && typeof obj.exitCode === "number" && Number.isInteger(obj.exitCode)) {
    return { kind: "exit", exitCode: obj.exitCode };
  }
  return undefined;
}

export class HttpSpritesApiClient implements SpritesApiClient {
  private readonly apiBaseUrl: string;
  private readonly httpBaseUrl: string;
  private readonly wsBaseUrl: string;
  private readonly apiTokenFile?: string;
  private readonly staticToken?: string;
  private readonly orgSlug?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpSpritesApiClientOptions) {
    this.apiBaseUrl = options.apiBaseUrl;
    const urls = resolveSpritesApiUrls(options.apiBaseUrl);
    this.httpBaseUrl = urls.httpBaseUrl;
    this.wsBaseUrl = urls.wsBaseUrl;
    this.apiTokenFile = options.apiTokenFile;
    this.staticToken = options.apiToken;
    this.orgSlug = options.orgSlug;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private readToken(): string | undefined {
    if (this.staticToken) return this.staticToken;
    if (!this.apiTokenFile) return undefined;
    const token = readFileSync(this.apiTokenFile, "utf8").trim();
    if (!token) throw new Error("Solo Sprites API token file is empty");
    return token;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = this.readToken();
    return { [SPRITES_API_BETA_HEADER]: SPRITES_API_BETA_VERSION, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
  }

  private async requestJson<T>(path: string, init: { method: string; body?: unknown; allowNotFound?: boolean }): Promise<T | null> {
    const response = await this.fetchImpl(`${this.httpBaseUrl}${path}`, {
      method: init.method,
      headers: this.authHeaders(init.body !== undefined ? { "Content-Type": "application/json" } : undefined),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (init.allowNotFound && response.status === 404) return null;
    const text = await response.text();
    if (!response.ok) throw new Error(`Sprites API ${init.method} ${path} failed (${response.status}): ${text.slice(0, 300)}`);
    return text.trim() ? (JSON.parse(text) as T) : ({} as T);
  }

  async findCheckpoint(key: { projectId: string; lockfileHash: string; toolchainReceipt: string }): Promise<SpriteApiCheckpoint | null> {
    const qs = new URLSearchParams({ projectId: key.projectId, lockfileHash: key.lockfileHash, toolchainReceipt: key.toolchainReceipt });
    const raw = await this.requestJson<unknown>(`/checkpoints?${qs.toString()}`, { method: "GET", allowNotFound: true });
    if (!raw) return null;
    if (Array.isArray(raw)) return raw.length ? spriteApiCheckpointSchema.parse(raw[0]) : null;
    if (typeof raw === "object" && raw !== null && "checkpoints" in raw && Array.isArray((raw as { checkpoints: unknown[] }).checkpoints)) {
      const first = (raw as { checkpoints: unknown[] }).checkpoints[0];
      return first ? spriteApiCheckpointSchema.parse(first) : null;
    }
    return spriteApiCheckpointSchema.parse(raw);
  }

  async createCheckpoint(input: CreateCheckpointApiRequest): Promise<SpriteApiCheckpoint> {
    const raw = await this.requestJson<unknown>("/checkpoints", {
      method: "POST",
      body: { projectId: input.projectId, lockfileHash: input.lockfileHash, toolchainReceipt: input.toolchainReceipt, ...(input.cwd ? { cwd: input.cwd } : {}) },
    });
    return spriteApiCheckpointSchema.parse(raw);
  }

  async createSprite(input: CreateSpriteApiRequest): Promise<SpriteApiSprite> {
    const preview = spritePreviewConfigSchema.parse(input.preview);
    const raw = await this.requestJson<unknown>("", {
      method: "POST",
      body: { name: input.name, ...(input.checkpointId ? { checkpointId: input.checkpointId } : {}), preview, ...(input.metadata ? { metadata: input.metadata } : {}) },
    });
    return spriteApiSpriteSchema.parse(raw);
  }

  async getSprite(spriteName: string): Promise<SpriteApiSprite | null> {
    const raw = await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}`, { method: "GET", allowNotFound: true });
    return raw ? spriteApiSpriteSchema.parse(raw) : null;
  }

  async listSprites(filter?: { prefix?: string }): Promise<SpriteApiSprite[]> {
    const qs = filter?.prefix ? `?prefix=${encodeURIComponent(filter.prefix)}` : "";
    const raw = await this.requestJson<unknown>(qs, { method: "GET" });
    const items = Array.isArray(raw) ? raw : typeof raw === "object" && raw !== null && "sprites" in raw && Array.isArray((raw as { sprites: unknown[] }).sprites) ? (raw as { sprites: unknown[] }).sprites : [];
    return items.map(item => spriteApiSpriteSchema.parse(item));
  }

  async configurePreview(spriteName: string, config: SpritePreviewConfig): Promise<{ previewUrl: string; auth: "org-private" }> {
    const validated = spritePreviewConfigSchema.parse(config);
    const raw = await this.requestJson<{ previewUrl?: unknown; auth?: unknown }>(`/${encodeURIComponent(spriteName)}/preview`, { method: "PUT", body: validated });
    const auth = raw?.auth ?? "org-private";
    if (auth !== "org-private") throw new Error(`Refusing non-org-private Sprite preview auth "${String(auth)}"`);
    const previewUrl = typeof raw?.previewUrl === "string" && raw.previewUrl.length > 0 ? raw.previewUrl : `https://${spriteName}-${this.orgSlug ?? "org"}.sprites.app`;
    validateSpritePreviewUrl(previewUrl, this.apiBaseUrl);
    return { previewUrl, auth: "org-private" };
  }

  async acquireKeepAwake(spriteName: string, input: { sessionId: string; ttlMs?: number }): Promise<KeepAwakeLease> {
    const raw = await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}/keep-awake`, { method: "POST", body: input });
    return keepAwakeLeaseSchema.parse(raw);
  }

  async releaseKeepAwake(spriteName: string, leaseId?: string): Promise<void> {
    await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}/keep-awake`, { method: "DELETE", ...(leaseId ? { body: { leaseId } } : {}) });
  }

  async sleepSprite(spriteName: string): Promise<SpriteApiSprite> {
    return spriteApiSpriteSchema.parse(await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}/sleep`, { method: "POST" }));
  }

  async wakeSprite(spriteName: string): Promise<SpriteApiSprite> {
    return spriteApiSpriteSchema.parse(await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}/wake`, { method: "POST" }));
  }

  async destroySprite(spriteName: string): Promise<void> {
    await this.requestJson<unknown>(`/${encodeURIComponent(spriteName)}`, { method: "DELETE", allowNotFound: true });
  }

  async openExecSocket(input: SpriteExecOpenRequest): Promise<SpriteExecSocket> {
    const cleanEnv = sanitizeSpriteEnv(input.env);
    const url = buildSpriteExecWebSocketUrl(this.wsBaseUrl, input);
    const headers = this.authHeaders(Object.keys(cleanEnv).length > 0 ? { "X-Sprites-Env": JSON.stringify(cleanEnv) } : undefined);

    return await new Promise<SpriteExecSocket>((resolve, reject) => {
      const ws = new WebSocket(url, { headers, handshakeTimeout: this.timeoutMs });
      let execSessionId = input.execSessionId;
      let opened = false;
      let settled = false;
      const dataListeners = new Set<(chunk: string | Buffer) => void>();
      const sessionListeners = new Set<(id: string) => void>();
      const exitListeners = new Set<(exitCode: number) => void>();
      const closeListeners = new Set<(info: { code?: number; reason?: string; error?: Error }) => void>();
      const pendingData: (string | Buffer)[] = [];
      let pendingExitCode: number | undefined;
      let pendingCloseInfo: { code?: number; reason?: string; error?: Error } | undefined;

      const notifySession = (id: string) => {
        if (!id || id === execSessionId) return;
        execSessionId = id;
        for (const listener of sessionListeners) try { listener(id); } catch {}
      };

      const handle: SpriteExecSocket = {
        get url() { return url; },
        get execSessionId() { return execSessionId; },
        isOpen: () => ws.readyState === WebSocket.OPEN,
        sendInput: data => { if (ws.readyState === WebSocket.OPEN) ws.send(data); },
        resize: (cols, rows) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols, rows })); },
        close: (code, reason) => { if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code, reason); },
        onData: listener => {
          dataListeners.add(listener);
          if (pendingData.length > 0) {
            const buffered = pendingData.splice(0, pendingData.length);
            for (const item of buffered) try { listener(item); } catch {}
          }
          return () => dataListeners.delete(listener);
        },
        onSessionId: listener => { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
        onExit: listener => {
          exitListeners.add(listener);
          if (pendingExitCode !== undefined) {
            const code = pendingExitCode;
            pendingExitCode = undefined;
            try { listener(code); } catch {}
          }
          return () => exitListeners.delete(listener);
        },
        onClose: listener => {
          closeListeners.add(listener);
          if (pendingCloseInfo !== undefined) {
            const info = pendingCloseInfo;
            pendingCloseInfo = undefined;
            try { listener(info); } catch {}
          }
          return () => closeListeners.delete(listener);
        },
      };

      ws.on("upgrade", res => {
        const rawHeader = res.headers["x-sprites-exec-session-id"] ?? res.headers["sprites-exec-session-id"] ?? res.headers["x-exec-session-id"];
        const resolved = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
        if (typeof resolved === "string" && resolved.trim()) execSessionId = resolved.trim();
      });
      ws.on("unexpected-response", (req: ClientRequest, res: IncomingMessage) => {
        req.destroy();
        res.resume();
        if (settled) return;
        settled = true;
        const status = res.statusCode;
        if (input.execSessionId && (status === 404 || status === 410)) {
          reject(new SpriteExecSessionGoneError(input.execSessionId, status));
        } else {
          reject(new Error(`Sprite exec WebSocket upgrade failed (${status ?? "unknown"})`));
        }
      });
      ws.on("open", () => {
        opened = true;
        if (!settled) { settled = true; resolve(handle); }
      });
      ws.on("message", (raw, isBinary) => {
        const payload = rawDataToBufferOrString(raw, isBinary);
        if (!isBinary && typeof payload === "string") {
          const control = tryParseExecControlMessage(payload);
          if (control?.kind === "session") { notifySession(control.execSessionId); return; }
          if (control?.kind === "exit") {
            if (exitListeners.size === 0) pendingExitCode = control.exitCode;
            else for (const l of exitListeners) try { l(control.exitCode); } catch {}
            return;
          }
        }
        if (dataListeners.size === 0) {
          if (pendingData.length < 64) pendingData.push(payload);
          return;
        }
        for (const listener of dataListeners) try { listener(payload); } catch {}
      });
      ws.on("error", error => {
        if (!settled) { settled = true; reject(error); return; }
        if (closeListeners.size === 0) pendingCloseInfo = { error };
        else for (const listener of closeListeners) try { listener({ error }); } catch {}
      });
      ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf.toString("utf8");
        if (!settled && !opened) {
          settled = true;
          reject(new Error(`Sprite exec WebSocket closed before opening (${code}${reason ? `: ${reason}` : ""})`));
          return;
        }
        if (closeListeners.size === 0) pendingCloseInfo = { code, reason };
        else for (const listener of closeListeners) try { listener({ code, reason }); } catch {}
      });
    });
  }
}

export const SOLO_SPRITE_CONTROL_TTL_MS = 30_000;
export const SOLO_SPRITE_KEY_SEQS: Record<Extract<WorkerRequest, { op: "key" }>["key"], string> = {
  interrupt: "\x03",
  enter: "\r",
  escape: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  tab: "\t",
};

export function soloSpriteHashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function soloSpriteRequestDigest(request: { actor?: ControlActor; leaseId?: string }): string {
  const { actor: _actor, leaseId: _leaseId, ...input } = request;
  return soloSpriteHashOf(JSON.stringify(input));
}

export function isValidControlActor(actor: ControlActor | undefined): actor is ControlActor {
  return Boolean(
    actor &&
    typeof actor.id === "string" && actor.id.length >= 1 && actor.id.length <= 128 &&
    typeof actor.label === "string" && actor.label.length >= 1 && actor.label.length <= 120 &&
    !/[\x00-\x1f\x7f]/.test(actor.id + actor.label),
  );
}

export class SoloSpriteControlLeaseManager {
  private controller: { actorId: string; lease: ControlLease } | null = null;

  constructor(private readonly onExpireOrChange?: (lease: ControlLease | null) => void) {}

  current(): ControlLease | null {
    if (this.controller && this.controller.lease.expiresAt <= Date.now()) {
      this.controller = null;
      this.onExpireOrChange?.(null);
    }
    return this.controller?.lease ?? null;
  }

  clear(): void {
    this.controller = null;
  }

  check(request: InputControl): void {
    if ((request.actor !== undefined && !isValidControlActor(request.actor)) || (request.leaseId !== undefined && (typeof request.leaseId !== "string" || request.leaseId.length > 80))) {
      throw new Error("Invalid session control");
    }
    const active = this.current();
    if (request.leaseId !== undefined) {
      if (!request.actor || !active || active.id !== request.leaseId || this.controller?.actorId !== request.actor.id) {
        throw new SoloSpriteRefusal("control-lost");
      }
    } else if (active) {
      throw new SoloSpriteRefusal("control-busy");
    }
  }

  refresh(request: InputControl): void {
    if (this.current() && this.controller && request.leaseId === this.controller.lease.id && request.actor?.id === this.controller.actorId) {
      this.controller.lease.expiresAt = Date.now() + SOLO_SPRITE_CONTROL_TTL_MS;
    }
  }

  change(rawRequest: Extract<WorkerRequest, { op: "control" }>): ControlLease | null {
    const normalized = normalizeWorkerControlRequest(rawRequest);
    if ((normalized.action === "renew" || normalized.action === "release") && normalized.leaseId === undefined && isValidControlActor(normalized.actor) && (normalized as { takeover?: unknown }).takeover === undefined) {
      throw new SoloSpriteRefusal("control-lost");
    }
    const parsed = workerControlRequestSchema.safeParse(normalized);
    if (!parsed.success) throw new Error("Invalid session control");
    const request = parsed.data;
    const active = this.current();
    const owns = Boolean(active && this.controller?.actorId === request.actor.id && active.id === request.leaseId);
    const reconnecting = Boolean(active && this.controller?.actorId === request.actor.id && request.leaseId === undefined);
    if (request.action === "claim") {
      if (active && !owns && !reconnecting && !request.takeover) throw new SoloSpriteRefusal("control-busy");
      if (!active || reconnecting || request.takeover) {
        this.controller = { actorId: request.actor.id, lease: { id: randomUUID(), label: request.actor.label, expiresAt: Date.now() + SOLO_SPRITE_CONTROL_TTL_MS } };
      } else {
        this.controller!.lease.expiresAt = Date.now() + SOLO_SPRITE_CONTROL_TTL_MS;
      }
    } else {
      if (!owns) throw new SoloSpriteRefusal("control-lost");
      if (request.action === "release") this.controller = null;
      else this.controller!.lease.expiresAt = Date.now() + SOLO_SPRITE_CONTROL_TTL_MS;
    }
    const next = this.controller?.lease ?? null;
    this.onExpireOrChange?.(next);
    return next;
  }
}

const soloSpriteControlRequestSchema = z.discriminatedUnion("method", [
  z.object({ token: z.string().min(1), method: z.literal("acquireKeepAwake"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ token: z.string().min(1), method: z.literal("releaseKeepAwake"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ token: z.string().min(1), method: z.literal("sleepSprite"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ token: z.string().min(1), method: z.literal("wakeSprite"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ token: z.string().min(1), method: z.literal("getRecord"), sessionId: z.string().min(1).max(256) }).strict(),
  z.object({ token: z.string().min(1), method: z.literal("updateExecSessionId"), sessionId: z.string().min(1).max(256), execSessionId: z.string().min(1).max(512) }).strict(),
]);

type SoloSpriteControlResponse<T> = { ok: true; result: T } | { ok: false; error: string; code?: string };

function safeTokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SoloSpriteControlServerHandle {
  endpoint: SoloSpriteControlEndpoint;
  destroySync(): void;
}

const CONTROL_TOKEN_SCOPE = "solo-sprites:control-token";
const CONTROL_TOKEN_RE = /^[a-f0-9]{64}$/;

function parseControlToken(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Corrupted solo sprites control token");
  const obj = raw as { version?: unknown; token?: unknown };
  if (obj.version !== 1 || typeof obj.token !== "string" || !CONTROL_TOKEN_RE.test(obj.token)) {
    throw new Error("Corrupted solo sprites control token");
  }
  return obj.token;
}

export function loadOrCreateSoloSpriteControlToken(stateDir: string, key: Buffer): string {
  const dir = join(stateDir, "solo-sprites");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tokenFile = join(dir, "control-token.sealed");
  if (existsSync(tokenFile)) {
    return unsealWith(key, CONTROL_TOKEN_SCOPE, readFileSync(tokenFile, "utf8"), parseControlToken);
  }
  const token = randomBytes(32).toString("hex");
  writeSealed(tokenFile, key, CONTROL_TOKEN_SCOPE, { version: 1, token });
  return token;
}

export function soloSpriteControlSocketPath(socketDirOrRunDir: string, stateDir?: string): string {
  const dir = ensureSocketDir(socketDirOrRunDir, "socketDir");
  const name = stateDir
    ? `sc-${createHash("sha256").update(canonicalOrResolved(stateDir)).digest("hex").slice(0, 12)}.sock`
    : "sc-control.sock";
  const controlSockPath = join(dir, name);
  if (Buffer.byteLength(controlSockPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`Solo Sprite control socket path exceeds ${MAX_SOCKET_PATH_BYTES} bytes`);
  }
  return controlSockPath;
}

export async function createSoloSpriteControlServer(
  socketDirOrRunDir: string,
  handler: SoloSpriteControlClient,
  isClosed: () => boolean = () => false,
  options?: { stateDir?: string; key?: Buffer; token?: string },
): Promise<SoloSpriteControlServerHandle> {
  const controlSockPath = soloSpriteControlSocketPath(socketDirOrRunDir, options?.stateDir);
  try {
    const existing = lstatSync(controlSockPath);
    if (existing.isSocket() && !existing.isSymbolicLink()) unlinkSync(controlSockPath);
  } catch {}
  const token = options?.token
    ?? (options?.stateDir && options?.key
      ? loadOrCreateSoloSpriteControlToken(options.stateDir, options.key)
      : randomBytes(32).toString("hex"));
  const sockets = new Set<Socket>();

  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(10_000, () => socket.destroy());
    socket.setEncoding("utf8");
    let data = "";
    socket.on("data", async chunk => {
      data += chunk;
      if (data.length > 64 * 1024) { socket.destroy(); return; }
      const nl = data.indexOf("\n");
      if (nl < 0) return;
      socket.pause();
      socket.setTimeout(0);
      try {
        const parsed = soloSpriteControlRequestSchema.safeParse(JSON.parse(data.slice(0, nl)));
        if (!parsed.success) {
          socket.end(JSON.stringify({ ok: false, error: "Invalid solo sprite control request", code: "invalid-request" }) + "\n");
          return;
        }
        const req = parsed.data;
        if (!safeTokenEquals(token, req.token)) {
          socket.end(JSON.stringify({ ok: false, error: "Unauthorized solo sprite control request", code: "unauthorized" }) + "\n");
          return;
        }
        let result: SoloSpriteRecord | null;
        if (req.method === "acquireKeepAwake") result = await handler.acquireKeepAwake(req.sessionId);
        else if (req.method === "releaseKeepAwake") result = await handler.releaseKeepAwake(req.sessionId);
        else if (req.method === "sleepSprite") result = await handler.sleepSprite(req.sessionId);
        else if (req.method === "wakeSprite") result = await handler.wakeSprite(req.sessionId);
        else if (req.method === "updateExecSessionId") result = await handler.updateExecSessionId(req.sessionId, req.execSessionId);
        else result = (await handler.getRecord(req.sessionId)) ?? null;
        socket.end(JSON.stringify({ ok: true, result }) + "\n");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof SoloSpriteRefusal ? error.code : undefined;
        socket.end(JSON.stringify({ ok: false, error: message, ...(code ? { code } : {}) }) + "\n");
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(controlSockPath, () => {
      server.off("error", rejectListen);
      if (isClosed()) {
        try { server.close(); } catch {}
        try { unlinkSync(controlSockPath); } catch {}
        rejectListen(new Error("SoloSpriteService closed"));
        return;
      }
      try { chmodSync(controlSockPath, 0o600); } catch {}
      resolveListen();
    });
  });

  const destroySync = () => {
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    try { server.close(); } catch {}
    try { unlinkSync(controlSockPath); } catch {}
  };

  const endpoint: SoloSpriteControlEndpoint = {
    socketPath: controlSockPath,
    token,
    async close(): Promise<void> {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise<void>(resolveClose => {
        try { server.close(() => resolveClose()); } catch { resolveClose(); }
      });
      try { unlinkSync(controlSockPath); } catch {}
    },
  };

  return { endpoint, destroySync };
}

export class RemoteSoloSpriteServiceProxy implements SoloSpriteControlClient {
  private readonly socketPath: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: { socketPath: string; token: string; timeoutMs?: number }) {
    this.socketPath = options.socketPath;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async call<T>(payload: Record<string, unknown>): Promise<T> {
    if (!this.socketPath || this.socketPath.includes("\0") || Buffer.byteLength(this.socketPath) > MAX_SOCKET_PATH_BYTES) {
      throw new Error("Invalid Solo Sprite control socket path");
    }
    const info = lstatSync(this.socketPath);
    if (info.isSymbolicLink() || !info.isSocket()) {
      throw new Error("Solo Sprite control socket path is not a regular Unix socket");
    }
    const response = await callJsonLineSocket<SoloSpriteControlResponse<T>>(
      this.socketPath,
      { ...payload, token: this.token },
      {
        timeoutMs: this.timeoutMs,
        timeoutMessage: "Solo Sprite host control request timed out",
        maxBytes: 512 * 1024,
        oversizedMessage: "Oversized Solo Sprite host control response",
        unavailableMessage: "Solo Sprite host control socket unavailable",
      },
    );
    if (!response || typeof response !== "object" || typeof response.ok !== "boolean") {
      throw new Error("Invalid Solo Sprite host control response");
    }
    if (!response.ok) {
      if (response.code && SOLO_SPRITE_REFUSAL_CODES.has(response.code as SoloSpriteRefusalCode)) {
        throw new SoloSpriteRefusal(response.code as SoloSpriteRefusalCode, response.error);
      }
      throw Object.assign(new Error(response.error), response.code ? { code: response.code } : {});
    }
    return response.result;
  }

  acquireKeepAwake(sessionId: string): Promise<SoloSpriteRecord> {
    return this.call<SoloSpriteRecord>({ method: "acquireKeepAwake", sessionId });
  }
  releaseKeepAwake(sessionId: string): Promise<SoloSpriteRecord> {
    return this.call<SoloSpriteRecord>({ method: "releaseKeepAwake", sessionId });
  }
  sleepSprite(sessionId: string): Promise<SoloSpriteRecord> {
    return this.call<SoloSpriteRecord>({ method: "sleepSprite", sessionId });
  }
  wakeSprite(sessionId: string): Promise<SoloSpriteRecord> {
    return this.call<SoloSpriteRecord>({ method: "wakeSprite", sessionId });
  }
  updateExecSessionId(sessionId: string, execSessionId: string): Promise<SoloSpriteRecord> {
    return this.call<SoloSpriteRecord>({ method: "updateExecSessionId", sessionId, execSessionId });
  }
  async getRecord(sessionId: string): Promise<SoloSpriteRecord | undefined> {
    const res = await this.call<SoloSpriteRecord | null>({ method: "getRecord", sessionId });
    return res ?? undefined;
  }
}

const LOCKFILE_CANDIDATES = ["package-lock.json", "pnpm-lock.yaml", "Cargo.lock"] as const;
const TOOLCHAIN_FILES = ["package.json", "rust-toolchain.toml", ".nvmrc", ".node-version", "go.mod"] as const;

export const utcMonthKey = (nowMs = Date.now()): string => new Date(nowMs).toISOString().slice(0, 7);
export const isSoloSpriteActiveState = (state: SoloSpriteLifecycleState): boolean => state === "forking" || state === "online";
export const isSoloSpriteSleepingState = (state: SoloSpriteLifecycleState): boolean => state === "warm" || state === "cold";
export const checkpointMapKey = (projectId: string, lockfileHash: string, toolchainReceipt: string): string => `${projectId}\0${lockfileHash}\0${toolchainReceipt}`;

export function buildSoloSpriteName(sessionId: string): string {
  const cleaned = sessionId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 6);
  const short = cleaned.length > 0 ? cleaned.slice(0, 20).replace(/-+$/g, "") : digest;
  const base = cleaned.length > 20 ? `${short}-${digest}` : short;
  return `solo-${base}`.replace(/[^a-z0-9-]/g, "").slice(0, 63).replace(/-+$/g, "");
}

const DOC_TEST_IPV4_RE = /^192\.0\.2\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function isAllowedSpritePreviewUrl(rawUrl: string | undefined, apiBaseUrl?: string): boolean {
  if (!rawUrl) return false;
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  const isLoopbackOrDoc = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1" || DOC_TEST_IPV4_RE.test(host);
  if (isLoopbackOrDoc) return parsed.protocol === "http:" || parsed.protocol === "https:";
  if (parsed.protocol !== "https:") return false;
  if ((host.endsWith(".sprites.app") && host.length > 12) || (host.endsWith(".fly.dev") && host.length > 8) || (host.endsWith(".sprites.dev") && host.length > 12)) {
    return true;
  }
  if (apiBaseUrl) {
    try {
      const configuredHost = new URL(apiBaseUrl).hostname.toLowerCase();
      if (configuredHost && host === configuredHost) return true;
    } catch {}
  }
  return false;
}

export function validateSpritePreviewUrl(rawUrl: string, apiBaseUrl?: string): string {
  if (!isAllowedSpritePreviewUrl(rawUrl, apiBaseUrl)) {
    throw new Error(`Untrusted Sprite preview URL: ${rawUrl}`);
  }
  return rawUrl;
}

export function buildOrgPrivatePreviewUrl(spriteName: string, orgSlug?: string, returnedUrl?: string, apiBaseUrl?: string): string {
  if (returnedUrl) return validateSpritePreviewUrl(returnedUrl, apiBaseUrl);
  const safeOrg = orgSlug && /^[a-z0-9][a-z0-9-]{0,62}$/.test(orgSlug) ? orgSlug : "org";
  return `https://${spriteName}-${safeOrg}.sprites.app`;
}

export function computeProjectLockfileHash(projectDir: string): string {
  const found: { name: string; bytes: Buffer }[] = [];
  for (const name of LOCKFILE_CANDIDATES) {
    try {
      const p = join(projectDir, name);
      if (statSync(p).isFile()) found.push({ name, bytes: readFileSync(p) });
    } catch {}
  }
  if (found.length === 0) return "unlocked";
  const hash = createHash("sha256");
  for (const entry of found) hash.update(entry.name).update("\0").update(entry.bytes).update("\0");
  return hash.digest("hex");
}

export function computeToolchainReceipt(projectDir: string, override?: string): string {
  if (override && override.trim().length > 0) return override.trim();
  const hash = createHash("sha256");
  hash.update(`node:${process.version}\0`);
  for (const name of TOOLCHAIN_FILES) {
    try {
      const p = join(projectDir, name);
      if (!statSync(p).isFile()) continue;
      if (name === "package.json") {
        const pkg = JSON.parse(readFileSync(p, "utf8")) as { packageManager?: unknown; engines?: unknown };
        hash.update(`pkg:${JSON.stringify({ packageManager: pkg.packageManager ?? null, engines: pkg.engines ?? null })}\0`);
      } else {
        hash.update(`${name}:${readFileSync(p, "utf8")}\0`);
      }
    } catch {}
  }
  return `tc-${hash.digest("hex").slice(0, 16)}`;
}
