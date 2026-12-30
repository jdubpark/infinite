import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type Agent, type ServerResponse } from "node:http";
import { forwardGateway } from "./gateway.js";
import type { SpriteGateway } from "./launch-spec.js";
import { encodeLine, hookRequestSchema, MAX_LINE_BYTES, type HookCancel, type HookReply, type HookRequest } from "./link-protocol.js";

interface Pending {
  frame: HookRequest;
  response: ServerResponse;
  bytes: number;
  timer?: NodeJS.Timeout;
}

type SendHook = (frame: HookRequest | HookCancel) => void;

export interface ServeHooksOptions {
  onActivity?: () => void;
}

const DRAIN_PATHS = new Set(["/hook/drain", "/hook/transcript"]);

export async function serveHooks(
  token: string,
  waitMs: number,
  gateways: readonly SpriteGateway[] = [],
  agent?: Agent,
  options?: ServeHooksOptions,
) {
  const allowed = new Set(gateways.map(entry => entry.connector));
  const expected = Buffer.from("Bearer " + token);
  const pending = new Map<string, Pending>();
  const activeGateways = new Set<() => void>();
  let gatewaysDisabledReason: string | undefined;
  let hooksDisabled = false;
  let allowDrainOnly = false;
  let drainSuccessCount = 0;
  let pendingDrainSecondaries = 0;
  let bytes = 0;
  let send: SendHook | undefined;

  function remove(id: string) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    bytes -= request.bytes;
    clearTimeout(request.timer);
    return request;
  }

  function wait(request: Pending) {
    request.timer ??= setTimeout(() => {
      remove(request.frame.id)?.response.writeHead(503).end();
    }, waitMs);
  }

  function hookPermitted(path: string): boolean {
    if (!hooksDisabled) return true;
    return allowDrainOnly && DRAIN_PATHS.has(path);
  }

  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    req.on("error", () => res.destroy());
    res.on("error", () => res.destroy());
    const path = req.url ?? "";
    if (path.startsWith("/gateway/")) {
      if (gatewaysDisabledReason) {
        res.writeHead(503, { "X-Infinite-Watchdog-Expired": "1", Connection: "close" }).end();
        return;
      }
      forwardGateway(req, res, allowed, agent, { onActivity: options?.onActivity, track: activeGateways });
      return;
    }
    if (!hookPermitted(path)) {
      res.writeHead(503, { Connection: "close" }).end();
      return;
    }
    req.setTimeout(300_000, () => req.destroy());
    if (req.method !== "POST" || !hookRequestSchema.shape.path.safeParse(path).success) {
      res.writeHead(404).end();
      return;
    }
    const given = Buffer.from(req.headers.authorization ?? "");
    if (expected.length !== given.length || !timingSafeEqual(given, expected)) {
      res.writeHead(401).end();
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (res.writableEnded) return;
      size += chunk.length;
      if (size > 256 * 1024) {
        res.writeHead(413, { Connection: "close" }).end();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      req.socket.setTimeout(0);
      if (res.writableEnded || res.destroyed) return;
      if (!hookPermitted(path)) {
        res.writeHead(503, { Connection: "close" }).end();
        return;
      }
      if (!hooksDisabled) options?.onActivity?.();
      const id = randomUUID();
      const frame: HookRequest = { k: "h", id, path, body: Buffer.concat(chunks).toString("utf8") };
      const request: Pending = { frame, response: res, bytes: Buffer.byteLength(encodeLine(frame)) };
      if (bytes + request.bytes > MAX_LINE_BYTES - 128) {
        res.writeHead(503).end();
        return;
      }
      bytes += request.bytes;
      pending.set(id, request);
      res.once("close", () => {
        if (remove(id)) send?.({ k: "hc", id });
      });
      if (send) send(frame);
      else wait(request);
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing hook port");
  const origin = "http://127.0.0.1:" + address.port;
  const gatewayEnv: Record<string, string> = {};
  for (const entry of gateways) {
    const suffix = "suffix" in entry ? entry.suffix : "";
    gatewayEnv[entry.env] = origin + "/gateway/" + entry.connector + suffix;
  }
  return {
    url: origin + "/hook",
    gatewayEnv,
    close() { server.close(); server.closeAllConnections(); },
    getDrainSuccessCount() { return drainSuccessCount; },
    disableGateways(reason: string, control?: { allowDrain?: boolean }) {
      gatewaysDisabledReason = reason;
      hooksDisabled = true;
      allowDrainOnly = control?.allowDrain === true;
      for (const abort of [...activeGateways]) abort();
      activeGateways.clear();
      for (const [id, request] of [...pending.entries()]) {
        if (!hookPermitted(request.frame.path)) {
          remove(id)?.response.writeHead(503, { Connection: "close" }).end();
        }
      }
    },
    disableAllHooks() {
      hooksDisabled = true;
      allowDrainOnly = false;
      for (const id of [...pending.keys()]) {
        remove(id)?.response.writeHead(503, { Connection: "close" }).end();
      }
    },
    attach(write: SendHook): HookRequest[] {
      send = write;
      const frames: HookRequest[] = [];
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.timer = undefined;
        frames.push(request.frame);
      }
      return frames;
    },
    detach() {
      send = undefined;
      for (const request of pending.values()) wait(request);
    },
    reply({ id, status, type, body }: HookReply & { id: string }) {
      const request = remove(id);
      if (!request) return;
      if (request.frame.path === "/hook/drain") {
        pendingDrainSecondaries = 0;
        if (status === 204) {
          drainSuccessCount += 1;
        } else if (status === 200) {
          let hasTranscript = false;
          try {
            const parsed = body ? JSON.parse(body) as { transcript?: unknown } : undefined;
            hasTranscript = Boolean(parsed && typeof parsed === "object" && parsed.transcript);
          } catch {
            hasTranscript = true;
          }
          if (!hasTranscript) drainSuccessCount += 1;
        }
      } else if (request.frame.path === "/hook/transcript" && status === 200) {
        try {
          const reqBody = JSON.parse(request.frame.body) as { end?: unknown; drain?: unknown; secondary?: unknown };
          const respBody = body ? JSON.parse(body) as { after?: unknown; secondaries?: unknown } : undefined;
          const acked = Boolean(respBody && typeof respBody === "object" && typeof respBody.after === "number");
          if (acked && reqBody && typeof reqBody === "object" && reqBody.end === true && reqBody.drain !== undefined && reqBody.drain !== null) {
            if (reqBody.secondary === undefined) {
              const wanted = Array.isArray(respBody?.secondaries) ? respBody.secondaries.length : 0;
              if (wanted > 0) {
                pendingDrainSecondaries = wanted;
              } else {
                drainSuccessCount += 1;
              }
            } else if (pendingDrainSecondaries > 0) {
              pendingDrainSecondaries -= 1;
              if (pendingDrainSecondaries === 0) drainSuccessCount += 1;
            }
          }
        } catch {}
      }
      if (type) request.response.setHeader("Content-Type", type);
      request.response.writeHead(status).end(body);
    },
  };
}
