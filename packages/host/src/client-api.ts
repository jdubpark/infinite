import { randomUUID } from "node:crypto";

export type ClientConfig = { origin: string; token: string; projectId?: string };

export const DEFAULT_API_TIMEOUT_MS = 15000;
const MAX_API_TIMEOUT_MS = 2_147_483_647;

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

export type ClientApi = {
  request(path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>, method?: string): Promise<Response>;
  json<T>(path: string, body?: unknown, signal?: AbortSignal, headers?: Record<string, string>, method?: string, timeoutMs?: number): Promise<T>;
};

export function createClientApi(config: ClientConfig, clientId = randomUUID()): ClientApi {
  const request = async (path: string, body?: unknown, signal?: AbortSignal, headers: Record<string, string> = {}, method?: string) => {
    const response = await fetch(config.origin + "/api" + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      redirect: "error",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "X-Infinite-Client": clientId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body as unknown as BodyInit : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(DEFAULT_API_TIMEOUT_MS),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as { code?: unknown; category?: unknown; message?: unknown; error?: unknown; retryAfterSeconds?: unknown };
      const code = typeof detail.code === "string" && /^[a-z0-9-]{1,80}$/.test(detail.code) ? detail.code : undefined;
      const category = typeof detail.category === "string" && /^[a-z0-9-]{1,40}$/.test(detail.category) ? detail.category : undefined;
      const retryAfterSeconds = positiveSeconds(response.headers.get("retry-after")) ?? positiveSeconds(detail.retryAfterSeconds);
      const detailMessage = cleanDetail(detail.message) ?? cleanDetail(detail.error);
      let guidance: string;
      if (code === "sync-failed" || code === "apply-failed") {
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
        guidance = "Inspect the current state before retrying a mutation.";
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
  return { request, json };
}
