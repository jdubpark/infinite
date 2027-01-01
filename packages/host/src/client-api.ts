import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createRemoteClient, RemoteError, type RemoteAuthV2, type RemoteConnection, type RemoteClient, type RemoteEvents } from "@infinite/remote";
import { generateEd25519KeyPair, HEX_32, LOWER_UUID, MAX_PENDING_REQUESTS, signUpgradeV2, UUID } from "@infinite/remote/protocol";
import { migrateCliLocalStateToV2 } from "./client-draft-store.js";
import { nodeRemoteAead, nodeRemoteCrypto } from "./remote-crypto.js";

type Pairing = { origin: string; token: string };
type DirectPairing = Pairing & { relay?: never; access?: never; auth?: never };
type RelayV1Pairing = Pairing & { auth?: never; relay: NonNullable<RemoteConnection["relay"]>; access?: RemoteConnection["access"] };
type RelayV2Pairing = { origin: string; token?: string; auth: RemoteAuthV2; relay: NonNullable<RemoteConnection["relay"]>; access?: RemoteConnection["access"] };
export type ClientConfig = { projectId?: string } & (DirectPairing | RelayV1Pairing | RelayV2Pairing);
export type DirectConfig = DirectPairing & { kind: "direct" };
export type ClientTransport = DirectConfig | { kind: "relay"; remote: RemoteClient };
export const DIRECT_REQUIRED = "This command requires a direct connection to the host. Use a client configuration paired without --machine.";

export function validateClientConfig(raw: unknown): ClientConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid client configuration");
  const config = raw as Record<string, unknown>;
  const origin = originOf(String(config.origin ?? ""), config.relay !== undefined);
  if (config.auth !== undefined) {
    const auth = config.auth as Record<string, unknown>;
    if (
      !auth || typeof auth !== "object" || Array.isArray(auth)
      || auth.version !== 2
      || typeof auth.deviceId !== "string" || !LOWER_UUID.test(auth.deviceId)
      || typeof auth.privateKeySeed !== "string" || !HEX_32.test(auth.privateKeySeed)
      || typeof auth.publicKey !== "string" || !HEX_32.test(auth.publicKey)
      || typeof auth.hostPublicKey !== "string" || !HEX_32.test(auth.hostPublicKey)
      || (auth.checkpointPublicKey !== undefined && (typeof auth.checkpointPublicKey !== "string" || !HEX_32.test(auth.checkpointPublicKey)))
    ) {
      throw new Error("Invalid v2 device credentials in client configuration");
    }
    const relay = config.relay as { machineId?: unknown } | undefined;
    if (!relay || typeof relay.machineId !== "string" || !LOWER_UUID.test(relay.machineId)) {
      throw new Error("Invalid machine UUID in client configuration");
    }
    return { ...(config as unknown as RelayV2Pairing), origin };
  }
  if (typeof config.token !== "string" || !/^[\x21-\x7e]{32,200}$/.test(config.token)) {
    throw new Error("Invalid device key in client configuration");
  }
  return { ...(config as unknown as DirectPairing | RelayV1Pairing), origin };
}

export function requireDirect(transport: ClientTransport): DirectConfig {
  if (transport.kind !== "direct" || transport.relay !== undefined || transport.access !== undefined) throw new Error(DIRECT_REQUIRED);
  return transport;
}

export function originOf(value: string, relay = false) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Use the host origin without credentials, a path, or query parameters");
  const loopback = relay ? /^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(value) : ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("Remote pairing requires HTTPS");
  return url.origin;
}

async function readSecret(file: string) {
  if (file !== "-") return readFileSync(file, "utf8").trim();
  let value = "";
  for await (const chunk of process.stdin) {
    value += chunk;
    if (value.length > 4096) throw new Error("Invalid pairing secret");
  }
  return value.trim();
}

export async function pairingConfig(args: string[], options: Record<string, string | boolean>): Promise<ClientConfig> {
  const machineId = options["--machine"], clientId = options["--access-id"], secretFile = options["--access-secret-file"];
  const file = options["--token-file"];
  if (args.length !== 1 || !args[0] || typeof file !== "string" || !file) throw new Error("Usage: infinite pair https://HOST --token-file FILE [--machine UUID [--access-id ID --access-secret-file FILE]] (use - for stdin)");
  if (machineId !== undefined && (typeof machineId !== "string" || !UUID.test(machineId))) throw new Error("--machine requires a machine UUID");
  const origin = originOf(args[0], !!machineId);
  let access: ClientConfig["access"];
  if (clientId !== undefined || secretFile !== undefined) {
    if (!machineId || typeof clientId !== "string" || !clientId || typeof secretFile !== "string" || !secretFile)
      throw new Error("Use --access-id and --access-secret-file together with --machine");
    if (file === "-" && secretFile === "-") throw new Error("Only one pairing secret can come from stdin");
    access = { clientId, clientSecret: await readSecret(secretFile) };
  }
  const token = await readSecret(file);
  if (!/^[\x21-\x7e]{32,200}$/.test(token)) throw new Error("Provide a device key, not the devices JSON file");
  return machineId ? { origin, token, relay: { machineId }, access } : { origin, token };
}

export const DEFAULT_API_TIMEOUT_MS = 15000;
const RELAY_REQUEST_TIMEOUT_MS = 30000;
const RELAY_CHANNEL_TIMEOUT_MS = RELAY_REQUEST_TIMEOUT_MS + 1000;
const MAX_API_TIMEOUT_MS = 2_147_483_647;
const CONNECT_ATTEMPT_TIMEOUT_MS = 1000;

export function allowSlowConnects() {
  setDefaultAutoSelectFamilyAttemptTimeout(Math.max(CONNECT_ATTEMPT_TIMEOUT_MS, getDefaultAutoSelectFamilyAttemptTimeout()));
}

const cleanDetail = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 300);
  return cleaned || undefined;
};
const positiveSeconds = (value: unknown): number | undefined => {
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly category?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export class NoAnswerError extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

export type ClientApi = {
  request(path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>, method?: string): Promise<Response>;
  json<T>(path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>, method?: string, timeoutMs?: number): Promise<T>;
};

export function requestSlots(limit: number) {
  let free = limit;
  const waiting: (() => void)[] = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  };
  return <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => new Promise<T>((resolve, reject) => {
    const start = () => {
      signal?.removeEventListener("abort", cancel);
      new Promise<T>(settle => settle(task())).finally(release).then(resolve, reject);
    };
    const cancel = () => { waiting.splice(waiting.indexOf(start), 1); reject(signal?.reason); };
    if (free > 0) { free -= 1; start(); return; }
    if (signal?.aborted) { reject(signal.reason); return; }
    waiting.push(start);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

async function relayEvents(remote: RemoteClient, path: string, signal: AbortSignal): Promise<Response> {
  const query = new URL(path, "http://relay.invalid").searchParams;
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let stream: RemoteEvents | undefined, ended = false;
  const release = () => {
    if (ended) return false;
    ended = true;
    signal.removeEventListener("abort", abort);
    stream?.close();
    return true;
  };
  const fail = (error: unknown) => { if (release()) controller.error(error); };
  const abort = () => fail(signal.reason);
  const body = new ReadableStream<Uint8Array>({ start: value => { controller = value; }, cancel: () => { release(); } });
  const write = (frame: string) => { if (!ended) controller.enqueue(encoder.encode(frame)); };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  write(": connected\n\n");
  try {
    stream = await remote.openEvents({
      topics: (query.get("topics") ?? "").split(","),
      after: Number(query.get("after") ?? 0),
      onEvent: event => write(`event: update\ndata: ${JSON.stringify(event)}\n\n`),
      onClose: ({ code, error }) => fail(error ?? new Error(`Live event stream closed (${code}).`)),
    });
  } catch (error) { release(); throw error; }
  if (ended) stream.close();
  signal.throwIfAborted();
  return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

export async function upgradeCliRelayConfigToV2(params: {
  configPath?: string;
  config: ClientConfig;
  api: ClientApi & { clientId: string; transport: ClientTransport };
  me: { deviceId?: string; machine?: { id?: string }; projects?: { id: string }[]; capabilities?: { remoteProtocolV2?: number } };
  persist: (next: ClientConfig) => void;
}): Promise<{ config: ClientConfig; api: ClientApi & { clientId: string; transport: ClientTransport } }> {
  const { configPath, config, api, me, persist } = params;
  if (!config.relay) return { config, api };
  const migrateLocalState = async (
    legacyToken: string,
    v2Auth: RemoteAuthV2,
    activeApi: ClientApi,
  ): Promise<boolean> => {
    if (!configPath) return true;
    let sessions: { id: string; projectId?: string; runtime?: { id?: string } }[] = [];
    let teamIds: string[] = [];
    let missionIds: string[] = [];
    let decisionKeys: string[] = [];
    let listedOk = true;
    try {
      const listed = await activeApi.json<{ sessions?: { id: string; projectId?: string; runtime?: { id?: string } }[] }>("/sessions");
      if (Array.isArray(listed.sessions)) sessions = listed.sessions;
    } catch { listedOk = false; }
    try {
      const listed = await activeApi.json<{ teams?: { id: string }[] } | { id: string }[]>("/teams?view=list");
      const items = Array.isArray(listed) ? listed : Array.isArray(listed?.teams) ? listed.teams : [];
      teamIds = items.map(item => item.id).filter(Boolean);
    } catch {}
    try {
      const listed = await activeApi.json<{ missions?: { id: string }[] } | { id: string }[]>("/missions");
      const items = Array.isArray(listed) ? listed : Array.isArray(listed?.missions) ? listed.missions : [];
      missionIds = items.map(item => item.id).filter(Boolean);
    } catch {}
    try {
      const listed = await activeApi.json<{ items?: { key?: string }[] }>("/decision-queue");
      if (Array.isArray(listed?.items)) decisionKeys = listed.items.map(item => item.key).filter((k): k is string => Boolean(k));
    } catch {}
    const projectIds = [
      ...(config.projectId ? [config.projectId] : []),
      ...(me.projects?.map(project => project.id) ?? []),
    ];
    try {
      const res = migrateCliLocalStateToV2({
        configPath,
        origin: config.origin,
        legacyToken,
        v2PublicKey: v2Auth.publicKey,
        v2PrivateKeySeed: v2Auth.privateKeySeed,
        sessions,
        projectIds,
        teamIds,
        missionIds,
        decisionKeys,
      });
      return listedOk && res.failed === 0;
    } catch {
      return false;
    }
  };
  if (config.auth) {
    if (config.token) {
      const migrated = await migrateLocalState(config.token, config.auth, api);
      if (migrated) {
        const { token: _legacy, ...clean } = config;
        const finalized = clean as ClientConfig;
        persist(finalized);
        return { config: finalized, api };
      }
    }
    return { config, api };
  }
  if (!config.token || !me.capabilities?.remoteProtocolV2) return { config, api };
  const machineId = (me.machine?.id ?? config.relay.machineId).toLowerCase();
  const deviceId = me.deviceId?.toLowerCase();
  if (!deviceId || !LOWER_UUID.test(deviceId) || !LOWER_UUID.test(machineId)) return { config, api };
  const pair = generateEd25519KeyPair(n => randomBytes(n), nodeRemoteCrypto);
  const requestId = randomUUID().toLowerCase();
  const signature = signUpgradeV2({
    machineId,
    deviceId,
    publicKey: pair.publicKey,
    requestId,
    privateKeySeed: pair.privateKeySeed,
    crypto: nodeRemoteCrypto,
  });
  const upgraded = await api.json<{
    deviceId: string;
    machineId: string;
    hostPublicKey: string;
    checkpointPublicKey?: string;
  }>("/devices/self/upgrade-v2", { requestId, publicKey: pair.publicKey, signature });
  const auth: RemoteAuthV2 = {
    version: 2,
    deviceId: upgraded.deviceId,
    privateKeySeed: pair.privateKeySeed,
    publicKey: pair.publicKey,
    hostPublicKey: upgraded.hostPublicKey,
    ...(upgraded.checkpointPublicKey ? { checkpointPublicKey: upgraded.checkpointPublicKey } : {}),
  };
  const staged: ClientConfig = {
    ...config,
    auth,
    relay: { machineId: upgraded.machineId },
  };
  persist(staged);
  const v2Api = createClientApi(staged, api.clientId);
  try {
    await v2Api.json("/me");
  } catch (error) {
    if (v2Api.transport.kind === "relay") v2Api.transport.remote.close();
    throw error;
  }
  const migrated = await migrateLocalState(config.token, auth, v2Api);
  if (api.transport.kind === "relay") api.transport.remote.close();
  if (!migrated) {
    return { config: staged, api: v2Api };
  }
  const { token: _legacy, ...withoutToken } = staged;
  const finalized = withoutToken as ClientConfig;
  persist(finalized);
  return { config: finalized, api: v2Api };
}

export function createClientApi(config: ClientConfig, clientId: string = randomUUID()): ClientApi & { clientId: string; transport: ClientTransport } {
  allowSlowConnects();
  const { relay, access } = config;
  if (relay !== undefined && (typeof relay?.machineId !== "string" || !UUID.test(relay.machineId))) throw new Error("Invalid machine UUID in client configuration");
  if (access !== undefined && (!relay || typeof access?.clientId !== "string" || typeof access.clientSecret !== "string")) throw new Error("Invalid relay access configuration");
  const transport: ClientTransport = relay ? {
    kind: "relay",
    remote: createRemoteClient(
      config.auth
        ? { url: originOf(config.origin, true), auth: config.auth, relay, access }
        : { url: originOf(config.origin, true), token: config.token, relay, access },
      { crypto: nodeRemoteCrypto, aead: nodeRemoteAead, requestTimeoutMs: RELAY_CHANNEL_TIMEOUT_MS },
    ),
  } : { kind: "direct", origin: config.origin, token: config.token };
  const relaySlots = requestSlots(MAX_PENDING_REQUESTS);
  const request = async (path: string, body?: unknown, signal?: AbortSignal, headers: Record<string, string> = {}, method?: string) => {
    signal ??= AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS);
    method ??= body === undefined ? "GET" : "POST";
    let response: Response;
    if (transport.kind === "relay") {
      if (body instanceof Uint8Array || (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE") ||
          Object.keys(headers).some(name => !["x-infinite-client", "x-infinite-control", "content-type", "accept"].includes(name.toLowerCase())))
        throw new HttpError(403, DIRECT_REQUIRED, "remote-endpoint-denied");
      const caller = signal;
      let deadline: AbortSignal | undefined;
      try {
        if (method === "GET" && path.startsWith("/events?")) return await relaySlots(() => relayEvents(transport.remote, path, caller), caller);
        const result = await relaySlots(() => {
          deadline = AbortSignal.timeout(RELAY_REQUEST_TIMEOUT_MS);
          return transport.remote.request(path, {
            method, body, signal: AbortSignal.any([caller, deadline]), headers: { "X-Infinite-Client": clientId, ...headers },
          });
        }, caller);
        return Response.json(result);
      } catch (thrown) {
        const error = deadline || thrown instanceof RemoteError ? thrown : new RemoteError("Request canceled before delivery", 0, undefined, "aborted");
        if (!(error instanceof RemoteError)) throw error;
        if (!error.status) {
          const timedOut = deadline?.aborted || (signal.aborted && (signal.reason as { name?: string } | undefined)?.name === "TimeoutError");
          const message = deadline?.aborted ? `Relay request timed out after ${RELAY_REQUEST_TIMEOUT_MS / 1000} seconds. ${error.message}`
            : timedOut ? `Relay request timed out. ${error.message}` : error.message;
          throw new NoAnswerError(message, error.code);
        }
        response = Response.json(error.body ?? { code: error.code }, { status: error.status });
      }
    } else response = await fetch(transport.origin + "/api" + path, {
      method,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${transport.token}`,
        "X-Infinite-Client": clientId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body as unknown as BodyInit : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as { code?: unknown; category?: unknown; message?: unknown; error?: unknown; retryAfterSeconds?: unknown };
      const code = typeof detail.code === "string" && /^[a-z0-9-]{1,80}$/.test(detail.code) ? detail.code : undefined;
      const category = typeof detail.category === "string" && /^[a-z0-9-]{1,40}$/.test(detail.category) ? detail.category : undefined;
      const retryAfterSeconds = positiveSeconds(response.headers.get("retry-after")) ?? positiveSeconds(detail.retryAfterSeconds);
      const detailMessage = cleanDetail(detail.message) ?? cleanDetail(detail.error);
      let guidance: string;
      const replayCollection = method === "POST" && path === "/permissions/replays";
      const replayItem = method === "GET" && /^\/permissions\/replays\/[^/?]+$/.test(path);
      if (code === "remote-endpoint-denied") {
        guidance = DIRECT_REQUIRED;
      } else if (
        (code === "permission-pilot-blocked" || code === "permission-replay-conflict" || code === "permission-replay-busy")
        && response.status === 409 && replayCollection
      ) {
        guidance = detailMessage ?? "Run infinite permissions status to check the reviewers.";
      } else if (code === "permission-replay-unavailable" && response.status === 503 && (replayCollection || replayItem)) {
        guidance = detailMessage ?? "Permission replays are unavailable on this host.";
      } else if (code === "permission-replay-not-found" && response.status === 404 && replayItem) {
        guidance = detailMessage ?? "Check infinite permissions status for the latest replay result.";
      } else if (code && detailMessage && (code === "project-busy" || (method === "POST" && path === "/projects") || /^\/(?:goals|missions)(?:\/|$)/.test(path))) {
        guidance = detailMessage;
      } else if (code === "sync-failed" || code === "apply-failed") {
        guidance = detailMessage ?? "Inspect the cloud project sync status before retrying.";
      } else if (code === "sync-in-progress") {
        guidance = detailMessage
          ? (retryAfterSeconds !== undefined && !/\b\d+\s*seconds?\b/i.test(detailMessage)
            ? `${detailMessage} Retry in about ${retryAfterSeconds} seconds.`
            : detailMessage)
          : retryAfterSeconds !== undefined
            ? `Another workspace upload is in progress. Retry in about ${retryAfterSeconds} seconds.`
            : "Another workspace upload is in progress. Retry shortly.";
      } else if (code === "stale-enrollment-revision") {
        guidance = "The repository enrollment changed; refresh its status and submit a new request ID.";
      } else if (response.status === 401) {
        guidance = "Pair a current device key.";
      } else if (response.status === 403) {
        guidance = "This device is not permitted to perform that action.";
      } else {
        guidance = (method === "GET" ? detailMessage : undefined) ?? "Inspect the current state before retrying a mutation.";
      }
      const tag = code ? ` (${code}${category ? `: ${category}` : ""})` : "";
      throw new HttpError(response.status, `Host returned HTTP ${response.status}${tag}. ${guidance}`, code, category, retryAfterSeconds);
    }
    return response;
  };
  const json = async <T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
    method?: string,
    timeoutMs = DEFAULT_API_TIMEOUT_MS,
  ): Promise<T> => {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_API_TIMEOUT_MS) {
      throw new RangeError(`Request timeout must be an integer between 1 and ${MAX_API_TIMEOUT_MS} milliseconds.`);
    }
    const effectiveSignal = signal?.aborted
      ? signal
      : signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);
    return (await request(path, body, effectiveSignal, headers, method)).json() as Promise<T>;
  };
  return { request, json, clientId, transport };
}
