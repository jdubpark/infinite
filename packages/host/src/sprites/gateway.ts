import { request, type Agent, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { Transform } from "node:stream";

const maxRequest = 64 * 1024 * 1024;
const idleMs = 10 * 60_000;
const platform = "sprite.internal";
const hopHeaders = [
  "connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

export interface ForwardGatewayOptions {
  onActivity?: () => void;
  track?: Set<() => void>;
}

function headers(message: IncomingMessage, toPlatform = false) {
  const skip = new Set(hopHeaders);
  for (const value of message.headersDistinct.connection ?? []) {
    for (const field of value.split(",")) skip.add(field.trim().toLowerCase());
  }
  const result: string[] = toPlatform ? ["Host", platform] : [];
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i];
    if (toPlatform && /^(?:host$|forwarded$|x-forwarded-|fly-|x-sprite-)/i.test(name)) continue;
    if (!skip.has(name.toLowerCase())) result.push(name, message.rawHeaders[i + 1]);
  }
  return result;
}

function gatewayPath(url: string, allowed: ReadonlySet<string>) {
  const match = /^\/gateway\/([A-Za-z0-9_-]+)(\/[^?#]*)?(\?[^#]*)?$/.exec(url);
  if (!match || !allowed.has(match[1])) return;
  const rest = match[2] ?? "";
  let segments = rest;
  for (let pass = 0; /%[\da-f]{2}/i.test(segments); pass++) {
    if (pass === 4 || /%(?:2f|5c)/i.test(segments)) return;
    segments = segments.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
  if (segments.includes("//") || /[;\\]/.test(segments) || segments.split("/").some(part => part === "." || part === "..")) return;
  return "/v1/gateway/custom_api/" + match[1] + rest + (match[3] ?? "");
}

export function forwardGateway(
  req: IncomingMessage,
  res: ServerResponse,
  allowed: ReadonlySet<string>,
  agent?: Agent,
  options?: ForwardGatewayOptions,
) {
  const path = gatewayPath(req.url ?? "", allowed);
  if (!path) return res.writeHead(404, { "X-Infinite-Gateway-Rejected": "1" }).end();
  const length = req.headers["content-length"];
  if (Number(length) > maxRequest) return res.writeHead(413, { Connection: "close" }).end();

  let size = 0;
  const body = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxRequest) done(new Error("Gateway request too large"));
      else {
        options?.onActivity?.();
        done(null, chunk);
      }
    },
  });
  let upstream: ClientRequest;
  let response: IncomingMessage | undefined;
  let closed = false;
  const abort = () => stop(503);
  function stop(status?: number) {
    if (closed) return;
    closed = true;
    options?.track?.delete(abort);
    req.unpipe(body);
    body.destroy();
    upstream?.destroy();
    response?.destroy();
    if (!status || res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(status, { Connection: "close", ...(status === 503 ? { "X-Infinite-Watchdog-Expired": "1" } : {}) }).end();
  }
  options?.track?.add(abort);

  try {
    const fields = headers(req, true);
    if (req.headers["transfer-encoding"] || (length && !fields.some((value, i) => i % 2 === 0 && value.toLowerCase() === "content-length"))) {
      fields.push("Transfer-Encoding", "chunked");
    }
    upstream = request({ hostname: platform, method: req.method, path, headers: fields, agent }, incoming => {
      try {
        if (closed) return incoming.destroy();
        response = incoming;
        incoming.on("data", () => options?.onActivity?.());
        incoming.once("error", () => stop(502));
        res.writeHead(incoming.statusCode ?? 502, headers(incoming));
        incoming.pipe(res);
      } catch {
        stop(502);
      }
    });
    upstream.on("error", () => stop(502));
    upstream.setTimeout(idleMs, () => stop(504));
    res.setTimeout(idleMs, () => stop(504));
    res.once("close", () => stop());
    body.once("error", () => stop(413));
    req.pipe(body).pipe(upstream);
  } catch {
    stop(502);
  }
}
