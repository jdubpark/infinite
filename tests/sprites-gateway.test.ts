import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, request, type IncomingMessage, type RequestListener, type RequestOptions } from "node:http";
import { createConnection } from "node:net";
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

async function fixture(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const agent = new Agent();
  agent.createConnection = options => {
    assert.equal(options.host, "sprite.internal");
    return createConnection({ host: "127.0.0.1", port: address.port });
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
    "/gateway/identity/%25%32%65%25%32%65/services"]) {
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
