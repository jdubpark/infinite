import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Express, Request, Response } from "express";
import {
  canonicalLiveTopic,
  isLiveTopicV1,
  isLiveTopicV2,
  isValidLiveCursor,
  MAX_EVENTS_BUFFERED_BYTES,
  MAX_EVENTS_STREAMS,
  type LiveCursorMap,
  type LiveTopicCursor,
  type LiveTopicV2,
} from "@infinite/remote/protocol";
import type { AuthorityRuntime } from "./authority/runtime.js";
import { AuthorityFenceError, type AuthorityStamp, type ScopeKey } from "./authority/types.js";
import type { CmuxSessions } from "./cmux/index.js";
import { devicePrincipalKey } from "./device-control.js";
import type { LiveFeed, LiveAuthorityCheck } from "./live.js";
import type { Manager } from "./manager.js";
import type { Config } from "./types.js";

const MAX_CURSORS_PARAM_LENGTH = 4096;

export interface ParsedEventsQuery {
  readonly version: 1 | 2;
  readonly topics: LiveTopicV2[];
  readonly after: number;
  readonly cursors?: LiveCursorMap;
}

export class EventsQueryError extends Error {
  readonly status = 400;
  readonly code = "invalid-events-query";
  constructor(message: string) {
    super(message);
    this.name = "EventsQueryError";
  }
}

export function parseEventsQuery(query: Record<string, unknown>): ParsedEventsQuery {
  const rawV = query.v;
  if (rawV !== undefined && rawV !== "1" && rawV !== "2") {
    throw new EventsQueryError("Unsupported events protocol version");
  }
  const rawTopics = query.topics;
  if (typeof rawTopics !== "string" || rawTopics.length === 0 || rawTopics.length > 4096) {
    throw new EventsQueryError("Missing or invalid live topics");
  }
  const parts = rawTopics.split(",");
  if (parts.length < 1 || parts.length > 16) {
    throw new EventsQueryError("Live events supports between 1 and 16 topics");
  }
  const hasCursorsParam = query.cursors !== undefined && query.cursors !== "";
  if (rawV === "1" && hasCursorsParam) {
    throw new EventsQueryError("Live events v1 does not accept per-topic cursors");
  }
  const version: 1 | 2 = rawV === "2" ? 2 : rawV === "1" ? 1 : (hasCursorsParam ? 2 : 1);

  const topics: LiveTopicV2[] = [];
  for (const part of parts) {
    if (version === 1) {
      if (!isLiveTopicV1(part)) {
        throw new EventsQueryError("Live events v1 does not support that topic");
      }
      topics.push(canonicalLiveTopic(part));
    } else {
      if (!isLiveTopicV2(part)) {
        throw new EventsQueryError("Invalid live topic");
      }
      topics.push(canonicalLiveTopic(part));
    }
  }
  if (new Set(topics).size !== topics.length) {
    throw new EventsQueryError("Duplicate live topic");
  }

  let after = 0;
  if (query.after !== undefined && query.after !== "") {
    if (typeof query.after !== "string" || !/^\d{1,16}$/.test(query.after)) {
      throw new EventsQueryError("Invalid after cursor");
    }
    after = Number(query.after);
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new EventsQueryError("Invalid after cursor");
    }
  }

  let cursors: Record<string, LiveTopicCursor> | undefined;
  if (hasCursorsParam) {
    if (typeof query.cursors !== "string" || query.cursors.length > MAX_CURSORS_PARAM_LENGTH) {
      throw new EventsQueryError("Invalid cursors parameter");
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(query.cursors, "base64url").toString("utf8"));
    } catch {
      throw new EventsQueryError("Malformed cursors parameter");
    }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new EventsQueryError("Cursors parameter must be a JSON object");
    }
    const topicSet = new Set<string>(topics);
    cursors = {};
    for (const [rawKey, value] of Object.entries(decoded as Record<string, unknown>)) {
      if (!isLiveTopicV2(rawKey)) throw new EventsQueryError("Invalid cursor topic");
      const key = canonicalLiveTopic(rawKey);
      if (!topicSet.has(key) || !isValidLiveCursor(key, value)) {
        throw new EventsQueryError("Invalid cursor for topic");
      }
      cursors[key] = value;
    }
  }

  return {
    version,
    topics,
    after,
    ...(cursors && Object.keys(cursors).length > 0 ? { cursors } : {}),
  };
}

export interface AuthenticatedDevice {
  readonly id: string;
  readonly role: string;
  readonly label?: string;
  readonly hash?: string;
  readonly publicKey?: string;
}

export interface AdmittedLiveDevice {
  readonly id: string;
  readonly role: string;
  readonly principalKey: string;
  readonly hash?: string;
  readonly authorityGeneration: number;
}

export interface EventsRouteDeps {
  readonly live: LiveFeed;
  readonly eventStreamCounts: Map<string, number>;
  readonly authenticateRequest: (req: Request) => AuthenticatedDevice | undefined;
  readonly currentAuthorityGeneration?: () => number;
  readonly heartbeatMs?: number;
  readonly authority?: Pick<AuthorityRuntime, "coordinator" | "effectGate" | "reconciler">;
  readonly manager?: Pick<Manager, "meta">;
  readonly cmux?: Pick<CmuxSessions, "get">;
  readonly config?: Pick<Config, "stateDir">;
  readonly checkAuthority?: (
    req: Request,
    admitted: AdmittedLiveDevice,
    stillAuthenticated: () => boolean,
  ) => LiveAuthorityCheck | undefined;
}

export function buildEventsAuthorityCheck(deps: {
  teams: { hasRecordFile(id: string): boolean };
  missions: { hasRecordFile(id: string): boolean };
  manager: { deletedReceipt(id: string): unknown };
  currentAuthorityGeneration: () => number;
}): NonNullable<EventsRouteDeps["checkAuthority"]> {
  return (_req, admitted, stillAuthenticated) => {
    const seenTopicGen = new Map<string, number>();
    const topicVisible = (topic: string): "ok" | "deleted" => {
      if (topic.startsWith("blackboard/")) return deps.teams.hasRecordFile(topic.slice("blackboard/".length)) ? "ok" : "deleted";
      if (topic.startsWith("mission/") && topic.endsWith("/progress")) return deps.missions.hasRecordFile(topic.slice("mission/".length, -"/progress".length)) ? "ok" : "deleted";
      if (topic.startsWith("session/")) return deps.manager.deletedReceipt(topic.slice("session/".length)) ? "deleted" : "ok";
      return "ok";
    };
    return topic => {
      if (!stillAuthenticated()) return { ok: false, reason: "policy-changed", revoke: true };
      if (topicVisible(topic) === "deleted") return { ok: false, reason: "entity-deleted" };
      const currentGen = deps.currentAuthorityGeneration();
      const observed = seenTopicGen.get(topic) ?? admitted.authorityGeneration;
      if (currentGen !== observed) {
        seenTopicGen.set(topic, currentGen);
        return { ok: false, reason: topic.startsWith("blackboard/") ? "visibility-changed" : "policy-changed" };
      }
      seenTopicGen.set(topic, currentGen);
      return { ok: true, visibilityGeneration: currentGen };
    };
  };
}

export function registerEventsRoute(app: Pick<Express, "get">, deps: EventsRouteDeps): { closeAll: () => void } {
  const activeClosers = new Set<(reason: "shutting-down") => void>();
  app.get("/api/events", async (req: Request, res: Response) => {
    let parsed: ParsedEventsQuery;
    try {
      parsed = parseEventsQuery(req.query as Record<string, unknown>);
    } catch (error) {
      if (error instanceof EventsQueryError) {
        return void res.status(400).json({ code: error.code, error: error.message });
      }
      return void res.status(400).json({ code: "invalid-events-query", error: "Invalid live events query" });
    }
    const principalKey = res.locals.authCredentialHash as string;
    const initial = deps.authenticateRequest(req);
    const matchesPrincipal = (device: AuthenticatedDevice | undefined, expected: string): boolean => {
      if (!device) return false;
      if (device.hash !== undefined && device.hash === expected) return true;
      return devicePrincipalKey({
        id: device.id,
        label: device.label ?? "",
        role: device.role as "owner" | "controller" | "viewer",
        hash: device.hash,
        publicKey: device.publicKey,
      }) === expected;
    };
    if (!initial || !matchesPrincipal(initial, principalKey)) {
      return void res.status(401).json({ error: "Connect with a device key" });
    }
    let sseStamp: AuthorityStamp | undefined;
    if (deps.authority) {
      deps.authority.coordinator.reconcileLiveConfig(["device-auth"]);
      const sseScopes: ScopeKey[] = [{ kind: "device-auth", scopeId: initial.id }];
      for (const topic of parsed.topics) {
        if (!topic.startsWith("session/")) continue;
        const sid = topic.slice(8);
        if (deps.cmux && deps.config && !existsSync(join(deps.config.stateDir, "sessions", sid, "meta.sealed"))) {
          const external = await deps.cmux.get(sid);
          sseScopes.push({ kind: "enrollment", scopeId: external.projectId });
        } else if (deps.manager) {
          try {
            sseScopes.push({ kind: "enrollment", scopeId: deps.manager.meta(sid).session.projectId });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return void res.status(404).json({ error: "Session not found" });
            throw new AuthorityFenceError("authority-unavailable", "Session metadata could not be read for stream admission.", true);
          }
        }
      }
      sseStamp = deps.authority.coordinator.captureStamp(sseScopes, { allowHalted: true, ignoreHaltEpoch: true });
    }
    const admitted: AdmittedLiveDevice = Object.freeze({
      id: initial.id,
      role: initial.role,
      principalKey,
      ...(initial.hash === undefined ? {} : { hash: initial.hash }),
      authorityGeneration: deps.currentAuthorityGeneration?.() ?? 0,
    });
    const active = deps.eventStreamCounts.get(admitted.id) ?? 0;
    if (active >= MAX_EVENTS_STREAMS) {
      return void res.status(429).json({ code: "busy", error: "Too many live event streams for this device" });
    }
    deps.eventStreamCounts.set(admitted.id, active + 1);
    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });

    let stop = () => {};
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let authCheck: ReturnType<typeof setInterval> | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      activeClosers.delete(terminate);
      if (heartbeat) clearInterval(heartbeat);
      if (authCheck) clearInterval(authCheck);
      stop();
      const count = (deps.eventStreamCounts.get(admitted.id) ?? 1) - 1;
      if (count > 0) deps.eventStreamCounts.set(admitted.id, count);
      else deps.eventStreamCounts.delete(admitted.id);
    };
    const stillAuthenticated = () => {
      const current = deps.authenticateRequest(req);
      if (!current) return false;
      return matchesPrincipal(current, admitted.principalKey) && current.id === admitted.id && current.role === admitted.role;
    };
    const terminate = (reason: "auth-revoked" | "buffer-limit" | "shutting-down" | "authority-revoked") => {
      close();
      if (res.destroyed || res.writableEnded) return;
      if (reason === "buffer-limit" || reason === "shutting-down" || reason === "authority-revoked") {
        const frame = `event: close\ndata: {"reason":"${reason}"}\n\n`;
        if (res.writableLength + Buffer.byteLength(frame) <= MAX_EVENTS_BUFFERED_BYTES) {
          return void res.end(frame);
        }
        res.once("error", () => {});
        return void res.destroy(new Error(`HTTP events ${reason}`));
      }
      res.end();
    };
    const writeFrame = (frame: string) => {
      if (closed || res.destroyed || res.writableEnded) return false;
      if (!stillAuthenticated()) { terminate("auth-revoked"); return false; }
      if (sseStamp && deps.authority && !deps.authority.coordinator.verifyStamp(sseStamp, { allowHalted: true, ignoreHaltEpoch: true }).ok) {
        terminate("authority-revoked");
        return false;
      }
      if (res.writableLength + Buffer.byteLength(frame) > MAX_EVENTS_BUFFERED_BYTES) {
        terminate("buffer-limit");
        return false;
      }
      res.write(frame);
      return true;
    };

    activeClosers.add(terminate);
    res.on("close", close);
    res.flushHeaders();
    if (!writeFrame(": connected\n\n")) return;
    const unsubscribe = deps.live.subscribeV2({
      version: parsed.version,
      topics: parsed.topics,
      after: parsed.after,
      cursors: parsed.cursors,
      checkAuthority: deps.checkAuthority?.(req, admitted, stillAuthenticated),
      ...(sseStamp && deps.authority ? {
        stamp: sseStamp,
        verify: candidate => deps.authority!.coordinator.verifyStamp(candidate, { allowHalted: true, ignoreHaltEpoch: true }),
        effectGate: deps.authority.effectGate,
        reconciler: deps.authority.reconciler,
        allowHalted: true,
        ignoreHaltEpoch: true,
      } : {}),
      onRevoked: () => terminate(stillAuthenticated() ? (sseStamp ? "authority-revoked" : "auth-revoked") : "auth-revoked"),
      emit: frame => {
        if (frame.kind === "resync") {
          if (parsed.version === 1) {
            writeFrame(`event: update\ndata: ${JSON.stringify({ topic: "refetch", data: { topic: frame.topic } })}\n\n`);
          } else {
            writeFrame(`event: resync\ndata: ${frame.json}\n\n`);
          }
        } else {
          writeFrame(`event: update\ndata: ${frame.json}\n\n`);
        }
      },
    });
    if (closed) unsubscribe();
    else stop = unsubscribe;
    if (!closed) {
      heartbeat = setInterval(() => { writeFrame(": heartbeat\n\n"); }, deps.heartbeatMs ?? 15000);
      heartbeat.unref();
      authCheck = setInterval(() => {
        if (!stillAuthenticated()) terminate("auth-revoked");
      }, 1000);
      authCheck.unref();
    }
  });
  return {
    closeAll: () => {
      for (const terminate of [...activeClosers]) terminate("shutting-down");
    },
  };
}
