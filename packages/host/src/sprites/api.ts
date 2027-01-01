import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SpritesConfig } from "./config.js";
import { collectExec, openExecSocket } from "./exec-socket.js";
import { readLogTail } from "./service-logs.js";
import { SpritesConnectionError, SpritesHttpError } from "./types.js";
import type {
  SpritesApi, SpriteCommand, SpriteCreateInput, SpriteExecInput, SpriteExecResult, SpriteExecSession,
  SpriteForkInput, SpriteServiceDefinition, SpriteSummary, SpriteUpdate, SpriteUsageReport,
} from "./types.js";

export { SpritesHttpError };

const REQUEST_TIMEOUT_MS = 300_000;
const MAX_LIST_PAGES = 1_000;
const nonempty = z.string().min(1);
const timestamp = z.iso.datetime({ offset: true });
const sprite = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  status: nonempty,
  labels: z.array(z.string()),
  config: z.object({
    auto_idle: z.union([z.boolean(), z.enum(["warm", "suspend"])]).optional(),
    idle_timeout_ms: z.int().nonnegative().optional(),
  }).optional(),
  created_at: timestamp.nullish(),
});
const spritePage = z.object({
  sprites: z.array(sprite),
  has_more: z.boolean(),
  next_continuation_token: nonempty.nullable(),
});
const streamEvent = z.object({
  type: nonempty, data: z.unknown().optional(), sprite_name: nonempty.optional(), sprite: z.unknown().optional(),
}).passthrough();
const execResult = z.object({
  type: z.literal("exec"), exit_status: z.int(), stdout: z.string().default(""),
  stderr: z.string().default(""), truncated: z.boolean().default(false),
});
const checkpoints = z.array(z.object({ id: nonempty }));
const forkedSprite = sprite.partial({ status: true, labels: true });
const connectorResponse = z.object({ connection: z.object({ id: nonempty }) });
const quantity = z.number().nonnegative();
const usageResponse = z.object({
  start: timestamp,
  end: timestamp,
  partial: z.boolean(),
  usage: z.array(z.object({
    sprite_ref: nonempty.optional(),
    last_recorded_at: timestamp.nullish(),
    cpu_time_sec: quantity,
    reserved_memory_byte_sec: quantity,
    hot_storage_byte_sec: quantity,
    storage_byte_sec: quantity,
    suspend_storage_byte_sec: quantity.nullish(),
    image_storage_byte_sec: quantity.nullish(),
  })),
});

function summarize(value: z.infer<typeof sprite>, expectedName?: string): SpriteSummary {
  if (expectedName !== undefined && value.name !== expectedName.toLowerCase()) throw new Error("Unexpected Sprite name in API response");
  const hasIdleConfig = value.config !== undefined
    && (value.config.auto_idle !== undefined || value.config.idle_timeout_ms !== undefined);
  return {
    name: value.name,
    status: value.status,
    labels: value.labels,
    ...(value.config?.auto_idle === undefined ? {} : { autoIdle: value.config.auto_idle !== false }),
    ...(hasIdleConfig ? {
      idleConfig: {
        ...(value.config?.auto_idle === undefined ? {} : { autoIdle: value.config.auto_idle }),
        ...(value.config?.idle_timeout_ms === undefined ? {} : { idleTimeoutMs: value.config.idle_timeout_ms }),
      },
    } : {}),
    ...(value.created_at == null ? {} : { createdAt: value.created_at }),
  };
}

function segment(value: string): string {
  if (value === "" || value === "." || value === "..") throw new Error("Invalid Sprites API resource identifier");
  return encodeURIComponent(value);
}

function parse<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(`Invalid Sprites API response for ${operation}`);
  return result.data;
}

async function readJson<T>(response: Response, schema: z.ZodType<T>, operation: string): Promise<T> {
  const body = await response.text().catch(() => {
    throw new SpritesConnectionError(`Could not read Sprites API response for ${operation}`);
  });
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error(`Invalid Sprites API response for ${operation}`);
  }
  return parse(schema, value, operation);
}

async function readStreamEvents(response: Response, operation: string): Promise<z.infer<typeof streamEvent>[]> {
  const body = await response.text().catch(() => {
    throw new SpritesConnectionError(`Could not read Sprites API stream for ${operation}`);
  });
  const events: z.infer<typeof streamEvent>[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Invalid Sprites API stream for ${operation}`);
    }
    const event = parse(streamEvent, value, operation);
    if (event.type === "error") throw new Error(`Sprites API ${operation} failed in its response stream`);
    events.push(event);
  }
  if (!events.length) throw new Error(`Missing Sprites API terminal event for ${operation}`);
  return events;
}

async function readTerminalEvent(response: Response, operation: string): Promise<z.infer<typeof streamEvent>> {
  return (await readStreamEvents(response, operation)).at(-1)!;
}

const DEFAULT_RETRY_STATUSES = new Set([429, 503]);
const CONFLICT_RETRY_STATUSES = new Set([429, 503, 409]);
const SAFE_READ_RETRY_STATUSES = new Set([429, 502, 503, 504]);

async function retrySpriteStatuses<T>(operation: () => Promise<T>, statuses: ReadonlySet<number>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 2 || !(error instanceof SpritesHttpError) || !statuses.has(error.status)) throw error;
      await delay(250 * 2 ** attempt, undefined, signal ? { signal } : undefined);
    }
  }
}

export function retrySprite<T>(operation: () => Promise<T>, includeConflict = false, signal?: AbortSignal): Promise<T> {
  return retrySpriteStatuses(operation, includeConflict ? CONFLICT_RETRY_STATUSES : DEFAULT_RETRY_STATUSES, signal);
}

export function retrySpriteRead<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return retrySpriteStatuses(operation, SAFE_READ_RETRY_STATUSES, signal);
}

export const passingReadFailure = (error: unknown) => error instanceof SpritesConnectionError ||
  error instanceof SpritesHttpError && (error.status === 429 || error.status >= 500);

export async function repeatRead<T>(read: () => Promise<T>, waits: number[], passing: (error: unknown) => boolean, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= waits.length || !passing(error)) throw error;
      await delay(waits[attempt], undefined, { signal });
    }
  }
}

export class HttpSpritesApi implements SpritesApi {
  constructor(
    private readonly config: Pick<SpritesConfig, "apiUrl" | "apiVersion">,
    private readonly token: string | (() => string),
  ) {}

  private headers() {
    const token = typeof this.token === "function" ? this.token() : this.token;
    return { Authorization: `Bearer ${token}`, "Sprites-Api-Beta": this.config.apiVersion };
  }

  private async request(operation: string, path: string, options: {
    method?: "POST" | "PUT" | "DELETE";
    body?: object;
    ndjson?: boolean;
    status?: number;
    allowNotFound?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    allowEmpty?: boolean;
  } = {}): Promise<Response> {
    let response: Response;
    options.signal?.throwIfAborted();
    try {
      const deadline = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      response = await fetch(new URL(path, this.config.apiUrl), {
        method: options.method ?? "GET",
        headers: {
          ...this.headers(),
          Accept: options.ndjson ? "application/x-ndjson" : "application/json",
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: "error",
        signal: options.signal ? AbortSignal.any([deadline, options.signal]) : deadline,
      });
    } catch {
      options.signal?.throwIfAborted();
      throw new SpritesConnectionError(`Could not send Sprites API request for ${operation}`);
    }
    if (response.status === (options.status ?? 200)) return response;
    if (options.allowEmpty && response.status === 204) return response;
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404 && options.allowNotFound) return response;
    throw new SpritesHttpError(operation, response.status);
  }

  async exec(name: string, input: SpriteExecInput): Promise<SpriteExecResult> {
    const { argv, cwd, env, user, timeoutMs, maxOutputBytes } = input;
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000))
      throw new Error("Invalid Sprites exec timeout");
    if (maxOutputBytes !== undefined && (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 10_485_760))
      throw new Error("Invalid Sprites exec output limit");
    if (input.stdin !== undefined) {
      const source = input.stdin instanceof Readable ? input.stdin : undefined;
      const failure = new AbortController();
      const stop = () => failure.abort();
      const signal = input.signal ? AbortSignal.any([failure.signal, input.signal]) : failure.signal;
      source?.on("error", stop);
      try {
        if (source?.errored) throw new Error("Sprites exec input failed");
        const session = await this.openExec(name, { argv, cwd, env, user, signal });
        return collectExec(session, { ...input, signal });
      } finally {
        source?.off("error", stop);
      }
    }
    const response = await this.request("exec", `/v1/sprites/${segment(name)}/exec`, {
      method: "POST", ndjson: true, timeoutMs: (timeoutMs ?? 30_000) + 10_000, signal: input.signal,
      body: { argv, cwd, env, user, timeout_ms: timeoutMs, max_output_bytes: maxOutputBytes, stream: false },
    });
    const result = parse(execResult, await readTerminalEvent(response, "exec"), "exec");
    return { exitStatus: result.exit_status, stdout: result.stdout, stderr: result.stderr, truncated: result.truncated };
  }

  async openExec(name: string, input: SpriteCommand & { tty?: boolean; signal?: AbortSignal }): Promise<SpriteExecSession> {
    const path = `/v1/sprites/${segment(name)}/exec`;
    try {
      return openExecSocket(new URL(path, this.config.apiUrl), this.headers(), input, async (id, signal) => {
        const response = await this.request("kill exec", `${path}/${segment(id)}/kill`, {
          method: "POST", body: { signal }, allowEmpty: true, timeoutMs: 10_000,
        });
        await response.body?.cancel().catch(() => undefined);
      });
    } catch {
      throw new Error("Could not open Sprites exec");
    }
  }

  async putService(name: string, service: string, definition: SpriteServiceDefinition, signal?: AbortSignal): Promise<void> {
    const response = await this.request("put service", `/v1/sprites/${segment(name)}/services/${segment(service)}`, {
      method: "PUT", body: definition, ndjson: true, signal,
    });
    await readTerminalEvent(response, "put service");
  }

  async getService(name: string, service: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
    const response = await this.request("get service", `/v1/sprites/${segment(name)}/services/${segment(service)}`, { allowNotFound: true, signal });
    if (response.status === 404) return undefined;
    return readJson(response, z.record(z.string(), z.unknown()), "get service");
  }

  async deleteService(name: string, service: string): Promise<void> {
    const response = await this.request("delete service", `/v1/sprites/${segment(name)}/services/${segment(service)}`, {
      method: "DELETE", ndjson: true, allowEmpty: true, allowNotFound: true,
    });
    if (response.status === 200) await readTerminalEvent(response, "delete service");
  }

  async serviceLogs(name: string, service: string, { tailBytes }: { tailBytes: number }): Promise<string> {
    if (!Number.isSafeInteger(tailBytes) || tailBytes < 1) throw new Error("Invalid Sprites service log limit");
    const response = await this.request("service logs", `/v1/sprites/${segment(name)}/services/${segment(service)}/logs`, {
      ndjson: true, timeoutMs: 10_000,
    });
    return readLogTail(response, tailBytes);
  }

  async listCheckpoints(name: string): Promise<{ id: string }[]> {
    const response = await this.request("list checkpoints", `/v1/sprites/${segment(name)}/checkpoints`);
    return readJson(response, z.union([checkpoints, z.object({ checkpoints }).transform(value => value.checkpoints)]), "list checkpoints");
  }

  async deleteCheckpoint(name: string, id: string): Promise<void> {
    await this.request("delete checkpoint", `/v1/sprites/${segment(name)}/checkpoints/${segment(id)}`, {
      method: "DELETE", status: 204, allowNotFound: true,
    });
  }

  async updateSprite(name: string, update: SpriteUpdate): Promise<void> {
    const response = await this.request("update", `/v1/sprites/${segment(name)}`, { method: "PUT", ndjson: true, body: update });
    await readTerminalEvent(response, "update");
  }

  async setKeepAwake(name: string, durationMs: number | null): Promise<void> {
    const response = await this.request("keep awake", `/v1/sprites/${segment(name)}/keep-awake`,
      durationMs === null ? { method: "DELETE" } : { method: "POST", body: { duration_ms: durationMs } });
    await readJson(response, z.object({ keep_awake_until_ms: z.number().nullable() }), "keep awake");
  }

  async listSprites(prefix: string): Promise<SpriteSummary[]> {
    const sprites: SpriteSummary[] = [];
    const query = new URLSearchParams({ prefix, max_results: "500" });
    const seen = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const response = await this.request("list", `/v1/sprites?${query}`);
      const result = await readJson(response, spritePage, "list");
      for (const value of result.sprites) {
        if (value.name.startsWith(prefix)) sprites.push(summarize(value));
      }
      if (!result.has_more) return sprites;
      const next = result.next_continuation_token;
      if (next === null || seen.has(next)) throw new Error("Invalid Sprites API pagination cursor");
      seen.add(next);
      query.set("continuation_token", next);
    }
    throw new Error("Sprites API list exceeded its page limit");
  }

  async getSprite(name: string, signal?: AbortSignal): Promise<SpriteSummary | undefined> {
    const response = await this.request("get", `/v1/sprites/${segment(name)}`, { allowNotFound: true, signal });
    if (response.status === 404) return undefined;
    return summarize(await readJson(response, sprite, "get"), name);
  }

  async createSprite(input: SpriteCreateInput): Promise<SpriteSummary> {
    const { name, labels, imageUrl, autoIdle } = input;
    const config = imageUrl === undefined && autoIdle === undefined ? undefined : { image_url: imageUrl, auto_idle: autoIdle };
    const response = await this.request("create", "/v1/sprites", { method: "POST", body: { name, labels, config }, status: 201 });
    return summarize(await readJson(response, sprite, "create"), name);
  }

  async forkSprite(source: string, checkpointId: string, input: SpriteForkInput): Promise<SpriteSummary> {
    const response = await this.request("fork", `/v1/sprites/${segment(source)}/fork`, {
      method: "POST", body: { id: checkpointId, new_sprite_name: input.name, labels: input.labels }, ndjson: true,
    });
    const event = await readTerminalEvent(response, "fork");
    if (event.type !== "fork") throw new Error("Missing Sprites API fork result");
    const name = input.name.toLowerCase();
    const result = event.sprite === undefined ? undefined : parse(forkedSprite, event.sprite, "fork");
    if ((event.sprite_name && event.sprite_name !== name) || (result && result.name !== name))
      throw new Error("Unexpected Sprite name in fork response");
    if (result?.status && result.labels) return summarize({ ...result, status: result.status, labels: result.labels });
    const confirmed = await this.getSprite(name);
    if (!confirmed) throw new Error("Could not confirm the forked Sprite");
    return confirmed;
  }

  async checkpoint(name: string, id: string, comment?: string): Promise<void> {
    const response = await this.request("checkpoint", `/v1/sprites/${segment(name)}/checkpoint`, {
      method: "POST", body: { id, comment }, ndjson: true,
    });
    const events = await readStreamEvents(response, "checkpoint");
    const created = events.some(event => event.type === "info" && event.data === `  ID: ${id}`);
    if (!created || !["info", "complete"].includes(events.at(-1)!.type)) throw new Error("Missing Sprites API checkpoint result");
  }

  async stopSprite(name: string, options?: { cold: true }, signal?: AbortSignal): Promise<void> {
    const response = await this.request("stop", `/v1/sprites/${segment(name)}/stop`, { method: "POST", body: options, ndjson: true, signal });
    const event = await readTerminalEvent(response, "stop");
    const expected = options?.cold ? ["stopped", "cold"] : ["warm_stopped", "warm", "suspended"];
    if (event.type !== "sprite_stopped" || typeof event.status !== "string" || !expected.includes(event.status))
      throw new Error("Missing Sprites API stop result");
  }

  async deleteSprite(name: string): Promise<void> {
    await this.request("delete", `/v1/sprites/${segment(name)}`, { method: "DELETE", status: 204, allowNotFound: true });
  }

  async workerToken(name: string): Promise<string> {
    const operation = "attenuate token";
    const response = await this.request(operation, "/v1/tokens/attenuate", {
      method: "POST", body: { ttl: 7 * 24 * 60 * 60, sprites: { [name]: ["read", "exec"] } },
    });
    const { token } = await readJson(response, z.object({ token: nonempty }), operation);
    if (token === (typeof this.token === "function" ? this.token() : this.token))
      throw new Error("The Sprites API did not narrow the worker token");
    return token;
  }

  async setConnectorToken(connectorId: string, accessToken: string): Promise<void> {
    if (!accessToken.trim()) throw new Error("A Sprites connector credential must be nonempty");
    const response = await this.request("update connector", `/v1/oauth/connections/custom_api/${segment(connectorId)}`, {
      method: "PUT", body: { access_token: accessToken },
    });
    const result = await readJson(response, connectorResponse, "update connector");
    if (result.connection.id !== connectorId) throw new Error("Unexpected Sprites connector in update response");
  }

  async usage(input: { start: string; end?: string; sprite?: string; groupBySprite?: boolean; signal?: AbortSignal }): Promise<SpriteUsageReport> {
    if (input.sprite !== undefined && input.groupBySprite) {
      throw new Error("Cannot combine sprite filter with groupBySprite in Sprites usage request");
    }
    const query = new URLSearchParams({ start: input.start });
    if (input.end !== undefined) query.set("end", input.end);
    if (input.groupBySprite) query.set("group_by", "sprite");
    const path = input.sprite === undefined ? `/v1/usage?${query}` : `/v1/usage/${segment(input.sprite)}?${query}`;
    const response = await this.request("usage", path, { signal: input.signal });
    const result = await readJson(response, usageResponse, "usage");
    if (Date.parse(result.start) !== Date.parse(input.start) || (input.end !== undefined && Date.parse(result.end) !== Date.parse(input.end)))
      throw new Error("Unexpected period in Sprites usage response");
    return {
      start: result.start,
      end: result.end,
      partial: result.partial,
      buckets: result.usage.map((bucket) => ({
        cpuTimeSec: bucket.cpu_time_sec,
        reservedMemoryByteSec: bucket.reserved_memory_byte_sec,
        hotStorageByteSec: bucket.hot_storage_byte_sec,
        storageByteSec: bucket.storage_byte_sec,
        ...(bucket.sprite_ref === undefined ? {} : { spriteRef: bucket.sprite_ref }),
        ...(bucket.last_recorded_at == null ? {} : { lastRecordedAt: bucket.last_recorded_at }),
        ...(bucket.suspend_storage_byte_sec == null ? {} : { suspendStorageByteSec: bucket.suspend_storage_byte_sec }),
        ...(bucket.image_storage_byte_sec == null ? {} : { imageStorageByteSec: bucket.image_storage_byte_sec }),
      })),
    };
  }
}
