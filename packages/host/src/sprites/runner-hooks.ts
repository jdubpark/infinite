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

export async function serveHooks(token: string, waitMs: number, gateways: readonly SpriteGateway[] = [], agent?: Agent) {
  const allowed = new Set(gateways.map(entry => entry.connector));
  const expected = Buffer.from("Bearer " + token);
  const pending = new Map<string, Pending>();
  let bytes = 0;
  let send: SendHook | undefined;

  function remove(id: string) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    bytes -= request.bytes;
    clearTimeout(request.timer);
    return request.response;
  }

  function wait(request: Pending) {
    request.timer ??= setTimeout(() => {
      remove(request.frame.id)?.writeHead(503).end();
    }, waitMs);
  }

  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    req.on("error", () => res.destroy());
    res.on("error", () => res.destroy());
    const path = req.url ?? "";
    if (path.startsWith("/gateway/")) {
      forwardGateway(req, res, allowed, agent);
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
      const response = remove(id);
      if (!response) return;
      if (type) response.setHeader("Content-Type", type);
      response.writeHead(status).end(body);
    },
  };
}
