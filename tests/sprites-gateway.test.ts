import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, request, ServerResponse, type IncomingMessage, type RequestListener, type RequestOptions } from "node:http";
import { createConnection, type Socket } from "node:net";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { gatewaysSchema, spriteLaunchSpecSchema } from "../packages/host/src/sprites/launch-spec.js";
import { serveHooks } from "../packages/host/src/sprites/runner-hooks.js";
import { request as launch } from "./sprite-launch-fake.js";

const gateways = gatewaysSchema.parse([
  { env: "ANTHROPIC_BASE_URL", connector: "messages_A" },
  { env: "CLOUD_CODE_URL", connector: "cloud-code" },
  { env: "USER_INFO_OVERRIDE_URL", connector: "identity", suffix: "/oauth2/v2/userinfo" },
]);

test("the launch allowlist accepts connector bindings and refuses raw base URLs or ambiguous environment overrides", () => {
  const spec = launch("source").spec;
  const fields = { ...spec, gateways, env: { HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" } };
  assert.deepEqual(spriteLaunchSpecSchema.parse(fields), fields);
  for (const key of [...gateways.map(g => g.env), "NO_PROXY"]) {
    assert.equal(spriteLaunchSpecSchema.safeParse({ ...spec, env: { [key]: "sprite.internal" } }).success, false);
  }
  for (const bindings of [
    [gateways[0], gateways[0]], [{ ...gateways[0], connector: "outside/path" }], [{ ...gateways[0], env: "HOME" }],
    [{ ...gateways[0], suffix: "/oauth2/v2/userinfo" }], [{ env: "USER_INFO_OVERRIDE_URL", connector: "identity" }],
    [{ ...gateways[2], suffix: "/other" }],
  ]) assert.equal(spriteLaunchSpecSchema.safeParse({ ...spec, gateways: bindings }).success, false);
  assert.equal(spriteLaunchSpecSchema.safeParse({ ...spec, silenceMs: 9999 }).success, false);
});

async function fixture(t: TestContext, handler: RequestListener, onSocket?: (socket: Socket) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = new Agent();
  agent.createConnection = options => {
    assert.equal(options.host, "sprite.internal");
    const socket = createConnection({ host: "127.0.0.1", port: address.port });
    onSocket?.(socket);
    return socket;
  };
  const hooks = await serveHooks("local", 1000, gateways, agent);
  const frames: unknown[] = [];
  hooks.attach(frame => frames.push(frame));
  t.after(() => {
    hooks.close();
    agent.destroy();
    server.close();
    server.closeAllConnections();
    assert.deepEqual(frames, []);
  });
  const origin = new URL(hooks.url).origin;
  assert.deepEqual(hooks.gatewayEnv, {
    ANTHROPIC_BASE_URL: origin + "/gateway/messages_A",
    CLOUD_CODE_URL: origin + "/gateway/cloud-code",
    USER_INFO_OVERRIDE_URL: origin + "/gateway/identity/oauth2/v2/userinfo",
  });
  return (path: string, options: RequestOptions = {}) => {
    const req = request(origin, { path, ...options });
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      req.once("response", resolve);
      req.on("error", reject);
    });
    return { req, response };
  };
}

test("the gateway streams a PATCH both ways before EOF and preserves end-to-end headers and the raw query", { timeout: 10000 }, async t => {
  const open = await fixture(t, (req, res) => {
    assert.equal(req.url, "/v1/gateway/custom_api/messages_A/v1/a%20b?x=1&x=%2F+2");
    assert.equal(req.method, "PATCH");
    assert.equal(req.headers.host, "sprite.internal");
    assert.deepEqual(req.headersDistinct.host, ["sprite.internal"]);
    for (const field of ["forwarded", "x-forwarded-host", "x-forwarded-custom", "fly-region", "fly-custom", "x-sprite-name", "x-sprite-custom"]) {
      assert.equal(req.headers[field], undefined);
    }
    assert.equal(req.headers.authorization, "Bearer placeholder");
    assert.equal(req.headers["x-keep"], "model");
    assert.equal(req.headers["x-remove"], undefined);
    assert.equal(req.headers["proxy-authorization"], undefined);
    let input = "";
    req.on("data", bytes => {
      input += bytes.toString();
      if (res.headersSent) return;
      res.writeHead(202, { Connection: "X-Private", "X-Private": "drop", "Set-Cookie": ["a=1", "b=2"], "X-Model": "yes" });
      res.write("early");
    });
    req.on("end", () => res.end(input));
  });
  const { req, response } = open("/gateway/messages_A/v1/a%20b?x=1&x=%2F+2", {
    method: "PATCH", headers: {
      hOsT: "127.0.0.1:9", FoRwArDeD: "for=unknown", "X-Forwarded-Host": "drop", "X-foRwaRded-Custom": "drop",
      "Fly-Region": "drop", "fLy-Custom": "drop", "X-Sprite-Name": "drop", "x-SpRiTe-Custom": "drop",
      Authorization: "Bearer placeholder", "X-Keep": "model", Connection: "keep-alive, X-Remove",
      "X-Remove": "private", "Proxy-Authorization": "drop",
    },
  });
  req.write("part-");
  const incoming = await response;
  assert.equal(incoming.statusCode, 202);
  assert.equal(incoming.headers["x-private"], undefined);
  assert.equal(incoming.headers["x-model"], "yes");
  assert.deepEqual(incoming.headers["set-cookie"], ["a=1", "b=2"]);
  const parts: string[] = [];
  const ended = once(incoming, "end");
  incoming.on("data", chunk => {
    parts.push(chunk.toString());
    if (parts.length === 1) req.end("last");
  });
  await ended;
  assert.equal(parts.join(""), "earlypart-last");
});

test("the gateway refuses unknown connectors and path escapes before forwarding and never follows redirects", async t => {
  let calls = 0;
  const open = await fixture(t, (req, res) => {
    calls++;
    assert.equal(req.url, "/v1/gateway/custom_api/identity/oauth2/v2/userinfo");
    res.writeHead(307, { Location: "/services" }).end();
  });
  for (const path of ["/gateway/unlisted", "/gateway/identity1", "/gateway/identity/../unlisted",
    "/gateway/identity/%2e%2E%2funlisted", "/gateway/identity/%252e%252e/services", "/gateway/identity%2fother",
    "/gateway/identity/%25%32%65%25%32%65/services", "/gateway/identity//service", "/gateway/identity/a//b",
    "/gateway/identity/..;/x", "/gateway/identity/a%3Bb", "/gateway/identity/a%2Fb", "/gateway/identity/a%5cb",
    "/gateway/identity/a%252fb", "/gateway/identity/a%25%35%43b"]) {
    const { req, response } = open(path);
    req.end();
    const incoming = await response;
    assert.equal(incoming.statusCode, 404);
    assert.equal(incoming.headers["x-infinite-gateway-rejected"], "1");
    incoming.resume();
  }
  assert.equal(calls, 0);
  const { req, response } = open("/gateway/identity/oauth2/v2/userinfo");
  req.end();
  assert.equal((await response).statusCode, 307);
  assert.equal(calls, 1);
});

test("the gateway forwards Upgrade as ordinary HTTP and refuses CONNECT and absolute targets", { timeout: 10000 }, async t => {
  let calls = 0;
  const open = await fixture(t, (req, res) => {
    calls++;
    assert.equal(req.method, "GET");
    assert.equal(req.headers.upgrade, undefined);
    assert.doesNotMatch(req.headers.connection ?? "", /upgrade/i);
    res.writeHead(204).end();
  });
  const upgrade = open("/gateway/cloud-code", { headers: { Connection: "Upgrade", Upgrade: "websocket" } });
  upgrade.req.end();
  assert.equal((await upgrade.response).statusCode, 204);
  const absolute = open("http://127.0.0.1/gateway/cloud-code");
  absolute.req.end();
  assert.equal((await absolute.response).statusCode, 404);
  const tunnel = open("127.0.0.1:80", { method: "CONNECT" });
  tunnel.req.end();
  await assert.rejects(tunnel.response, { code: "ECONNRESET" });
  assert.equal(calls, 1);
});

test("the gateway reframes streamed bodies when it strips Transfer-Encoding or a nominated Content-Length", { timeout: 10000 }, async t => {
  const open = await fixture(t, (req, res) => {
    assert.equal(req.headers["content-length"], undefined);
    assert.equal(req.headers["transfer-encoding"], "chunked");
    req.pipe(res);
  });
  for (const method of ["POST", "DELETE"]) {
    for (const headers of [{ "Transfer-Encoding": "chunked" }, { "Content-Length": "9", Connection: "content-length" }]) {
      const { req, response } = open("/gateway/cloud-code", { method, headers });
      req.write("part-");
      req.end("last");
      assert.equal(await text(await response), "part-last");
    }
  }
});

test("closing the provider response cancels an open upstream stream", { timeout: 10000 }, async t => {
  let closed!: () => void;
  const canceled = new Promise<void>(resolve => { closed = resolve; });
  const open = await fixture(t, (_req, res) => {
    res.once("close", closed);
    res.write("first");
  });
  const { req, response } = open("/gateway/cloud-code");
  req.end();
  const incoming = await response;
  await once(incoming, "data");
  incoming.destroy();
  await canceled;
});

test("the gateway returns 504 when the ten minute upstream idle timeout fires", { timeout: 10000 }, async t => {
  let upstream: Socket | undefined;
  const open = await fixture(t, () => {
    assert.ok(upstream);
    assert.equal(upstream.timeout, 600_000);
    upstream.emit("timeout");
  }, socket => { upstream = socket; });
  const { req, response } = open("/gateway/cloud-code");
  req.end();
  const incoming = await response;
  assert.equal(incoming.statusCode, 504);
  assert.equal(await text(incoming), "");
});

test("a throw while writing upstream headers returns 502 and leaves the gateway serving", { timeout: 10000 }, async t => {
  const open = await fixture(t, (_req, res) => res.writeHead(202).end("model"));
  const writeHead = ServerResponse.prototype.writeHead;
  let injected = false;
  t.mock.method(ServerResponse.prototype, "writeHead", function (this: ServerResponse, ...args: Parameters<typeof writeHead>) {
    if (!injected && this.req.url === "/gateway/cloud-code" && args[0] === 202) {
      injected = true;
      throw new Error("Could not write upstream headers");
    }
    return Reflect.apply(writeHead, this, args);
  });
  for (const status of [502, 202]) {
    const { req, response } = open("/gateway/cloud-code");
    req.end();
    const incoming = await response;
    assert.equal(incoming.statusCode, status);
    assert.equal(await text(incoming), status === 502 ? "" : "model");
  }
  assert.equal(injected, true);
});

test("the gateway caps declared and streamed requests at 64 MiB and permits larger responses", { timeout: 60000 }, async t => {
  const block = Buffer.alloc(1024 * 1024);
  let calls = 0;
  const open = await fixture(t, (req, res) => {
    calls++;
    req.on("error", () => {});
    if (req.url?.endsWith("/echo")) {
      res.write("!");
      req.pipe(res);
    } else req.resume();
  });
  const declared = open("/gateway/cloud-code", { method: "POST", headers: { "Content-Length": String(64 * block.length + 1) } });
  declared.req.end();
  assert.equal((await declared.response).statusCode, 413);
  assert.equal(calls, 0);
  for (const excess of [false, true]) {
    const { req, response } = open("/gateway/cloud-code/" + (excess ? "excess" : "echo"), { method: "PUT" });
    const result = response.then(async incoming => {
      let size = 0;
      for await (const chunk of incoming) size += chunk.length;
      return [incoming.statusCode, size];
    });
    for (let i = 0; i < 64; i++) if (!req.write(block)) await once(req, "drain");
    req.end(excess ? "!" : "");
    assert.deepEqual(await result, excess ? [413, 0] : [200, 64 * block.length + 1]);
  }
  assert.equal(calls, 2);
});

test("a disconnected upstream returns an empty gateway failure", async t => {
  const open = await fixture(t, req => req.destroy());
  const { req, response } = open("/gateway/cloud-code");
  req.end();
  const incoming = await response;
  assert.equal(incoming.statusCode, 502);
  assert.equal(await text(incoming), "");
});
