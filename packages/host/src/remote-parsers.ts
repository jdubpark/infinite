import {
  canonicalLiveTopic,
  isLiveTopicV1,
  isLiveTopicV2,
  isValidLiveCursor,
  LOWER_UUID,
  MAX_REQUEST_BYTES,
  object,
  UUID,
  type LiveTopicCursor,
  type LiveTopicV1,
  type LiveTopicV2,
  type RemoteEventsCommand,
  type RemoteEventsCommandV2,
  type RemoteMethod,
  type RemoteRequest,
  type RemoteRequestV2,
  type RemoteTerminalCommand,
  type RemoteTerminalCommandV2,
} from "@infinite/remote/protocol";
import { isOperationTargetKind } from "@infinite/remote";

const PROJECT_ID = /^[a-z0-9-]{1,80}$/;
const TASK_ID = /^(?:scout:)?[a-z][a-z0-9-]{0,39}$/;
const DECISION_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const COMPONENT_ID = /^[A-Za-z0-9_-]{1,160}$/;
const FEED_PROFILE = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|@[A-Za-z0-9_]{2,24})$/;
const DIAGRAM_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
const BEHAVIOR_ID = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const WORK_ID = /^(team|mission|goal):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function parsePathSegments(path: string): { rawPathname: string; raw: string[]; decoded: string[] } | undefined {
  if (path.length > 8192 || !path.startsWith("/api/") || path.includes("\\") || path.includes("#") || /[\x00-\x20\x7f]/.test(path)) return undefined;
  const queryIndex = path.indexOf("?");
  const rawPathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  let url: URL;
  try { url = new URL(path, "http://infinite.invalid"); } catch { return undefined; }
  if (url.origin !== "http://infinite.invalid" || url.pathname !== rawPathname) return undefined;
  const raw = rawPathname.slice(1).split("/");
  const decoded: string[] = [];
  for (const segment of raw) {
    if (!segment.length || /%(?![0-9A-Fa-f]{2})/.test(segment)) return undefined;
    let value: string;
    try { value = decodeURIComponent(segment); } catch { return undefined; }
    if (!value.length || value === "." || value === ".." || value.includes("/") || value.includes("\\") || /[\x00-\x1f\x7f]/.test(value) || /%[0-9A-Fa-f]{2}/.test(value)) return undefined;
    decoded.push(value);
  }
  return { rawPathname, raw, decoded };
}

export function allowedPath(method: RemoteMethod, path: string): boolean {
  const parsed = parsePathSegments(path);
  if (!parsed) return false;
  const { rawPathname, raw, decoded } = parsed;
  if (raw[1] === "feed") {
    if (method === "GET") {
      if (raw.length === 3) return ["timeline", "profiles", "notifications", "search", "status", "opportunities", "spaces"].includes(raw[2]);
      return raw.length === 4 && ((raw[2] === "posts" && UUID.test(decoded[3]))
        || (raw[2] === "profiles" && FEED_PROFILE.test(decoded[3])));
    }
    if (method !== "POST") return false;
    if (["/api/feed/posts", "/api/feed/spaces", "/api/feed/arena/config", "/api/feed/notifications/read"].includes(rawPathname)) return true;
    return raw.length === 5 && (
      (raw[2] === "posts" && UUID.test(decoded[3]) && raw[4] === "engage")
      || (raw[2] === "opportunities" && /^[a-f0-9]{64}$/.test(raw[3]) && raw[4] === "action")
      || (raw[2] === "decisions" && UUID.test(decoded[3]) && raw[4] === "answer")
      || (raw[2] === "profiles" && FEED_PROFILE.test(decoded[3]) && raw[4] === "action")
    );
  }
  if (method === "GET" && rawPathname === "/api/me") return true;
  if (method === "GET" && ["/api/audit/checkpoint", "/api/audit/proof", "/api/audit/status", "/api/audit/restore/current"].includes(rawPathname)) return true;
  if (method === "POST" && ["/api/audit/witness", "/api/audit/restore/declare", "/api/audit/restore/ack", "/api/audit/holds/resolve"].includes(rawPathname)) return true;
  if (method === "GET" && raw[1] === "operations" && raw.length === 5 && isOperationTargetKind(decoded[2]) && /^@?[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/.test(decoded[3]) && UUID.test(decoded[4])) return true;
  if (method === "GET" && rawPathname === "/api/machine/resources") return true;
  if (method === "GET" && ["/api/permissions/log", "/api/permissions/candidates", "/api/permissions/status"].includes(rawPathname)) return true;
  if (method === "GET" && raw.length === 4 && raw[1] === "permissions" && raw[2] === "decisions" && DECISION_ID.test(decoded[3])) return true;
  if (method === "POST" && rawPathname === "/api/permissions/marks") return true;
  if (method === "GET" && rawPathname === "/api/halt") return true;
  if (method === "GET" && rawPathname === "/api/fuse") return true;
  if (method === "GET" && rawPathname === "/api/routines") return true;
  if (method === "GET" && ["/api/usage", "/api/usage/daily", "/api/usage/models", "/api/usage/projects", "/api/usage/repair-loops", "/api/usage/interrupted-tasks"].includes(rawPathname)) return true;
  if (method === "GET" && raw.length === 4 && raw[1] === "usage" && raw[2] === "projects" && PROJECT_ID.test(decoded[3])) return true;
  if (method === "POST" && rawPathname === "/api/usage/balances/refresh") return true;
  if (method === "PUT" && raw.length === 5 && raw[1] === "usage" && raw[2] === "accounts" && raw[4] === "plan") return true;
  if (["GET", "POST"].includes(method) && ["/api/sessions", "/api/teams", "/api/goals", "/api/project-groups", "/api/missions"].includes(rawPathname)) return true;
  if (raw[1] === "goals" && raw.length >= 3 && raw.length <= 4 && UUID.test(decoded[2])) {
    if (raw.length === 3) return method === "GET";
    if (method === "GET") return ["metrics", "record", "verdicts"].includes(raw[3]);
    return method === "POST" && ["steer", "pause", "resume", "cancel", "outcome", "record", "extend"].includes(raw[3]);
  }
  if (method === "GET" && ["/api/board", "/api/decision-queue", "/api/digest"].includes(rawPathname)) return true;
  if (raw[1] === "project-groups" && raw.length >= 3 && PROJECT_ID.test(decoded[2])) {
    if (raw.length === 3) return ["GET", "PUT", "DELETE"].includes(method);
    if (raw[3] === "understanding") {
      if (raw.length === 4) return method === "GET";
      if (raw.length === 5 && method === "GET" && ["catalog", "components", "briefs", "planned", "work", "generated", "brief"].includes(raw[4])) return true;
      if (raw.length === 6 && method === "GET" && raw[4] === "components" && COMPONENT_ID.test(decoded[5])) return true;
      if (raw.length === 6 && method === "GET" && raw[4] === "diagrams" && DIAGRAM_ID.test(decoded[5])) return true;
      if (raw[4] === "work" && raw.length >= 6 && WORK_ID.test(decoded[5])) {
        if (raw.length === 6) return method === "GET";
        return raw.length === 7 && raw[6] === "refresh" && method === "POST";
      }
      if (raw[4] === "behaviors") {
        if (raw.length === 5) return method === "GET" || method === "POST";
        if (raw.length === 6 && BEHAVIOR_ID.test(decoded[5])) return method === "GET";
        if (raw.length === 7 && BEHAVIOR_ID.test(decoded[5])) return (method === "GET" && raw[6] === "suite") || (method === "POST" && raw[6] === "run");
      }
      if (method === "POST" && raw.length === 5 && raw[4] === "refresh") return true;
      if (method === "POST" && raw[4] === "catalog" && ["projects", "features", "plans", "components", "policy"].includes(raw[5] ?? "")) {
        return raw.length === 6 || (raw.length === 7 && COMPONENT_ID.test(decoded[6]));
      }
    }
    return false;
  }
  if (raw[1] === "missions" && raw.length >= 3 && UUID.test(decoded[2])) {
    if (raw.length === 3) return method === "GET";
    if (raw.length === 4 && (raw[3] === "progress" || raw[3] === "entries")) return method === "GET";
    if (raw.length === 4) return method === "POST" && ["steer", "pause", "resume", "cancel", "extend"].includes(raw[3]);
    if (raw.length === 5 && raw[3] === "entries" && (raw[4] === "sync" || raw[4] === "current")) return method === "POST";
    return raw.length === 5 && method === "POST" && raw[3] === "answer" && UUID.test(decoded[4]);
  }
  if (raw[1] === "teams" && raw.length >= 3 && UUID.test(decoded[2])) {
    if (raw.length === 3) return method === "GET";
    if (raw.length === 4 && ["context", "context-usage", "entries"].includes(raw[3])) return method === "GET";
    if (raw.length === 4) return method === "POST" && ["steer", "pause", "resume", "continue", "cancel"].includes(raw[3]);
    if (raw.length === 5 && raw[3] === "entries" && (raw[4] === "sync" || raw[4] === "current")) return method === "POST";
    if (raw.length === 5 && raw[3] === "entries" && UUID.test(decoded[4])) return method === "GET";
    if (raw.length === 6 && raw[3] === "tasks" && TASK_ID.test(decoded[4]) && raw[5] === "rating") return method === "POST";
    return raw.length === 6 && method === "POST" && raw[3] === "decisions" && UUID.test(decoded[4]) && raw[5] === "answer";
  }
  if (["POST", "DELETE"].includes(method) && rawPathname === "/api/devices/push") return true;
  if (method === "POST" && rawPathname === "/api/devices/self/upgrade-v2") return true;
  if (method === "POST" && rawPathname === "/api/devices/enrollments") return true;
  if (raw[1] === "devices" && raw[2] === "enrollments" && raw.length >= 4 && LOWER_UUID.test(decoded[3])) {
    if (raw.length === 4) return method === "GET";
    return raw.length === 5 && method === "POST" && (raw[4] === "commit" || raw[4] === "abort");
  }
  if (method === "POST" && rawPathname === "/api/projects") return true;
  if (method === "POST" && rawPathname === "/api/dictation/cleanup") return true;
  if (raw[1] === "projects" && raw.length >= 3 && PROJECT_ID.test(decoded[2])) {
    if (raw.length === 3) return method === "GET";
    if (raw.length === 4 && raw[3] === "context") return ["GET", "PUT"].includes(method);
    if (raw.length === 4 && raw[3] === "files") return method === "GET";
    if (raw.length === 4 && raw[3] === "file") return ["GET", "DELETE"].includes(method);
    if (raw.length === 4 && (raw[3] === "uploads" || raw[3] === "directories")) return method === "POST";
    if (raw.length === 5 && raw[3] === "graph" && raw[4] === "map") return method === "GET";
    if (raw.length === 5 && raw[3] === "source" && raw[4] === "refresh") return method === "POST";
    if (raw.length === 5 && raw[3] === "sync" && raw[4] === "apply") return method === "POST";
    if (raw.length === 5 && raw[3] === "uploads" && UUID.test(decoded[4])) return ["PUT", "DELETE"].includes(method);
    return raw.length === 6 && method === "POST" && raw[3] === "uploads" && UUID.test(decoded[4]) && raw[5] === "commit";
  }
  if (raw[1] === "sessions" && raw.length >= 3 && raw.length <= 4 && UUID.test(decoded[2])) {
    if (raw.length === 3) return method === "GET" || method === "DELETE";
    return method === "GET" ? ["events", "messages", "summary", "file", "handoff", "context"].includes(raw[3])
      : method === "POST" && ["control", "input", "answer", "key", "stop", "resize", "resume", "archive"].includes(raw[3]);
  }
  return false;
}

function validateHeaders(rawHeaders: unknown): void {
  if (rawHeaders === undefined) return;
  const headers = object(rawHeaders);
  if (Object.keys(headers).length > 5 || Object.entries(headers).some(([name, value]) =>
    !["x-infinite-client", "x-infinite-control", "x-infinite-operation-id", "content-type", "accept"].includes(name.toLowerCase()) || typeof value !== "string" || value.length > 128 || /[\r\n]/.test(value))) {
    throw new Error("Invalid remote request headers");
  }
}

export function parseRequest(value: unknown): RemoteRequest {
  const request = object(value);
  if (request.type !== "request" || typeof request.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(request.id) || !Number.isSafeInteger(Number(request.id)) ||
      typeof request.token !== "string" || !/^[\x21-\x7e]{32,200}$/.test(request.token) ||
      typeof request.method !== "string" || !["GET", "POST", "PUT", "DELETE"].includes(request.method) ||
      typeof request.path !== "string" || Object.keys(request).some(key => !["type", "id", "token", "method", "path", "headers", "body"].includes(key)) ||
      Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES) throw new Error("Invalid remote request");
  validateHeaders(request.headers);
  if (request.method === "GET" && request.body !== undefined) throw new Error("GET requests cannot have a body");
  return request as unknown as RemoteRequest;
}

export function parseRequestV2(value: unknown): RemoteRequestV2 {
  const request = object(value);
  if (Object.hasOwn(request, "token")) throw new Error("Inner token is forbidden in remote v2");
  if (request.type !== "request" || typeof request.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(request.id) || !Number.isSafeInteger(Number(request.id)) ||
      typeof request.method !== "string" || !["GET", "POST", "PUT", "DELETE"].includes(request.method) ||
      typeof request.path !== "string" || Object.keys(request).some(key => !["type", "id", "method", "path", "headers", "body"].includes(key)) ||
      Buffer.byteLength(JSON.stringify(request)) > MAX_REQUEST_BYTES) throw new Error("Invalid v2 remote request");
  validateHeaders(request.headers);
  if (request.method === "GET" && request.body !== undefined) throw new Error("GET requests cannot have a body");
  return request as unknown as RemoteRequestV2;
}

export function parseTerminalCommand(value: unknown): RemoteTerminalCommand {
  const message = object(value);
  if (typeof message.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.id) || !Number.isSafeInteger(Number(message.id)) ||
      typeof message.token !== "string" || !/^[\x21-\x7e]{32,200}$/.test(message.token) || Buffer.byteLength(JSON.stringify(message)) > MAX_REQUEST_BYTES)
    throw new Error("Invalid terminal command");
  if (message.type === "terminal-open") {
    if (typeof message.sessionId !== "string" || !UUID.test(message.sessionId) || typeof message.clientId !== "string" || !UUID.test(message.clientId) ||
        !Number.isSafeInteger(message.after) || Number(message.after) < 0 || typeof message.snapshot !== "boolean" || Object.keys(message).length !== 7)
      throw new Error("Invalid terminal attachment");
  } else {
    if (typeof message.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.streamId)) throw new Error("Invalid terminal stream");
    if (message.type === "terminal-send") {
      object(message.message);
      if (Object.keys(message).length !== 5) throw new Error("Invalid terminal input");
    } else if (message.type !== "terminal-close" || Object.keys(message).length !== 4) throw new Error("Invalid terminal command");
  }
  return message as unknown as RemoteTerminalCommand;
}

export function parseTerminalCommandV2(value: unknown): RemoteTerminalCommandV2 {
  const message = object(value);
  if (Object.hasOwn(message, "token")) throw new Error("Inner token is forbidden in remote v2");
  if (typeof message.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.id) || !Number.isSafeInteger(Number(message.id)) ||
      Buffer.byteLength(JSON.stringify(message)) > MAX_REQUEST_BYTES)
    throw new Error("Invalid v2 terminal command");
  if (message.type === "terminal-open") {
    if (typeof message.sessionId !== "string" || !UUID.test(message.sessionId) || typeof message.clientId !== "string" || !UUID.test(message.clientId) ||
        !Number.isSafeInteger(message.after) || Number(message.after) < 0 || typeof message.snapshot !== "boolean" || Object.keys(message).length !== 6)
      throw new Error("Invalid v2 terminal attachment");
  } else {
    if (typeof message.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.streamId)) throw new Error("Invalid v2 terminal stream");
    if (message.type === "terminal-send") {
      object(message.message);
      if (Object.keys(message).length !== 4) throw new Error("Invalid v2 terminal input");
    } else if (message.type !== "terminal-close" || Object.keys(message).length !== 3) throw new Error("Invalid v2 terminal command");
  }
  return message as unknown as RemoteTerminalCommandV2;
}

export type ParsedEventsResult =
  | { readonly ok: true; readonly command: RemoteEventsCommand }
  | { readonly ok: false; readonly id: string; readonly token: string; readonly error: string };

export type ParsedEventsV2Result =
  | { readonly ok: true; readonly command: RemoteEventsCommandV2 }
  | { readonly ok: false; readonly id: string; readonly error: string };

function parseEventsOpenPayload(
  message: Record<string, unknown>,
  withToken: boolean,
):
  | { readonly ok: true; readonly version: 1; readonly topics: LiveTopicV1[]; readonly after: number }
  | { readonly ok: true; readonly version: 2; readonly topics: LiveTopicV2[]; readonly cursors?: Record<string, LiveTopicCursor> }
  | { readonly ok: false; readonly error: string } {
  const version = message.version === undefined ? 1 : message.version;
  if (version !== 1 && version !== 2) return { ok: false, error: "Unsupported live events protocol version" };
  const baseKeys = withToken ? ["type", "id", "token"] : ["type", "id"];
  const allowedKeys = new Set(version === 2 ? [...baseKeys, "version", "topics", "cursors"] : [...baseKeys, "topics", "after"]);
  if (Object.keys(message).some(key => !allowedKeys.has(key))) {
    return { ok: false, error: "Unsupported fields in live events subscription" };
  }
  if (!Array.isArray(message.topics) || !message.topics.length || message.topics.length > 16) {
    return { ok: false, error: "Live events requires between 1 and 16 topics" };
  }
  const canonicalTopics: LiveTopicV2[] = [];
  for (const rawTopic of message.topics) {
    if (typeof rawTopic !== "string") return { ok: false, error: "Live topic must be a string" };
    if (version === 1) {
      if (!isLiveTopicV1(rawTopic)) return { ok: false, error: "Unsupported or disallowed live topic" };
      canonicalTopics.push(canonicalLiveTopic(rawTopic));
    } else {
      if (!isLiveTopicV2(rawTopic)) return { ok: false, error: "Unsupported or disallowed live topic" };
      canonicalTopics.push(canonicalLiveTopic(rawTopic));
    }
  }
  if (new Set(canonicalTopics).size !== canonicalTopics.length) {
    return { ok: false, error: "Duplicate live topic" };
  }
  if (version === 1) {
    if (!Number.isSafeInteger(message.after) || Number(message.after) < 0) {
      return { ok: false, error: "Invalid after cursor" };
    }
    return { ok: true, version: 1, topics: canonicalTopics as LiveTopicV1[], after: Number(message.after) };
  }
  let cursors: Record<string, LiveTopicCursor> | undefined;
  if (message.cursors !== undefined) {
    if (!message.cursors || typeof message.cursors !== "object" || Array.isArray(message.cursors)) {
      return { ok: false, error: "Cursors must be an object" };
    }
    const topicSet = new Set<string>(canonicalTopics);
    cursors = {};
    for (const [rawKey, cursor] of Object.entries(message.cursors as Record<string, unknown>)) {
      if (!isLiveTopicV2(rawKey)) return { ok: false, error: "Invalid cursor topic" };
      const key = canonicalLiveTopic(rawKey);
      if (!topicSet.has(key) || !isValidLiveCursor(key, cursor)) {
        return { ok: false, error: "Invalid cursor value for topic" };
      }
      cursors[key] = cursor;
    }
  }
  return {
    ok: true,
    version: 2,
    topics: canonicalTopics,
    ...(cursors && Object.keys(cursors).length > 0 ? { cursors } : {}),
  };
}

export function parseEventsCommand(value: unknown): ParsedEventsResult {
  const message = object(value);
  if (typeof message.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.id) || !Number.isSafeInteger(Number(message.id)) ||
      typeof message.token !== "string" || !/^[\x21-\x7e]{32,200}$/.test(message.token) || Buffer.byteLength(JSON.stringify(message)) > MAX_REQUEST_BYTES)
    throw new Error("Invalid events command");
  const id = message.id, token = message.token;
  if (message.type === "events-close") {
    if (typeof message.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.streamId) || Object.keys(message).length !== 4)
      throw new Error("Invalid events command");
    return { ok: true, command: { type: "events-close", id, token, streamId: message.streamId } };
  }
  if (message.type !== "events-open") throw new Error("Invalid events command");
  const parsed = parseEventsOpenPayload(message, true);
  if (!parsed.ok) return { ok: false, id, token, error: parsed.error };
  if (parsed.version === 1) {
    return { ok: true, command: { type: "events-open", id, token, topics: parsed.topics, after: parsed.after } };
  }
  return {
    ok: true,
    command: {
      type: "events-open",
      id,
      token,
      version: 2,
      topics: parsed.topics,
      ...(parsed.cursors ? { cursors: parsed.cursors } : {}),
    },
  };
}

export function parseEventsCommandV2(value: unknown): ParsedEventsV2Result {
  const message = object(value);
  if (Object.hasOwn(message, "token")) throw new Error("Inner token is forbidden in remote v2");
  if (typeof message.id !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.id) || !Number.isSafeInteger(Number(message.id)) ||
      Buffer.byteLength(JSON.stringify(message)) > MAX_REQUEST_BYTES)
    throw new Error("Invalid v2 events command");
  const id = message.id;
  if (message.type === "events-close") {
    if (typeof message.streamId !== "string" || !/^[1-9][0-9]{0,15}$/.test(message.streamId) || Object.keys(message).length !== 3)
      throw new Error("Invalid v2 events command");
    return { ok: true, command: { type: "events-close", id, streamId: message.streamId } };
  }
  if (message.type !== "events-open") throw new Error("Invalid v2 events command");
  const parsed = parseEventsOpenPayload(message, false);
  if (!parsed.ok) return { ok: false, id, error: parsed.error };
  if (parsed.version === 1) {
    return { ok: true, command: { type: "events-open", id, topics: parsed.topics, after: parsed.after } };
  }
  return {
    ok: true,
    command: {
      type: "events-open",
      id,
      version: 2,
      topics: parsed.topics,
      ...(parsed.cursors ? { cursors: parsed.cursors } : {}),
    },
  };
}
