import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { buffer, json } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpSpritesApi, passingReadFailure } from "../packages/host/src/sprites/api.js";
import { fetchBundle } from "../packages/host/src/sprites/seed.js";

const token = randomBytes(24).toString("hex");
const secret = randomBytes(24).toString("hex");
const version = "2026-12-01";
const sessionId = "run/1";
const limits = { timeout: 10_000 };
const info = (tty = false) => JSON.stringify({ type: "session_info", session_id: sessionId, tty });

function safeFailure(pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, pattern);
    assert.equal(error.cause, undefined);
    for (const value of [secret, token, "/v1/sprites/", "ws://"]) assert.ok(!error.stack?.includes(value));
    return true;
  };
}

async function serve(t: TestContext, killStatus = 204, refusals: number[] = []) {
  const requests: { req: IncomingMessage; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    requests.push({ req, body: await json(req) });
    res.writeHead(killStatus).end(killStatus === 204 ? undefined : `${secret} ${token}`);
  });
  const sockets = new WebSocketServer({
    server,
    verifyClient(_info, accept) {
      const status = refusals.shift();
      if (status) accept(false, status, secret);
      else accept(true);
    },
  });
  const connected = new Promise<{ peer: WebSocket; req: IncomingMessage }>(resolve => {
    sockets.once("connection", (peer, req) => resolve({ peer, req }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const apiUrl = `http://127.0.0.1:${address.port}`;
  const api = new HttpSpritesApi({ apiUrl, apiVersion: version }, () => token);
  return { api, apiUrl, connected, requests };
}

function checkAuth(req: IncomingMessage) {
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  assert.equal(req.headers["sprites-api-beta"], version);
  assert.ok(!req.url!.includes(token));
}

test("openExec preserves argv and binary streams, sends EOF, and signals the session reported by the peer", limits, async t => {
  const { api, apiUrl, connected, requests } = await serve(t);
  const argv = ["tool", "a + b", "", "&=x"];
  const opening = api.openExec("worker", { argv, env: { A: "a=b&", B: "x y" }, cwd: "/work space", user: "guest" });
  const { peer, req } = await connected;
  checkAuth(req);
  const url = new URL(req.url!, apiUrl);
  assert.equal(url.pathname, "/v1/sprites/worker/exec");
  assert.deepEqual(url.searchParams.getAll("cmd"), argv);
  assert.deepEqual(url.searchParams.getAll("env"), ["A=a=b&", "B=x y"]);
  assert.equal(url.searchParams.get("dir"), "/work space");
  assert.equal(url.searchParams.get("user"), "guest");
  assert.notEqual(url.searchParams.get("tty"), "true");
  peer.send(info());
  const session = await opening;
  assert.equal(session.sessionId, sessionId);
  const data = once(peer, "message");
  session.stdin.write(Buffer.from([0, 255, 4]));
  assert.deepEqual(await data, [Buffer.from([0, 0, 255, 4]), true]);
  const eof = once(peer, "message");
  session.end();
  assert.deepEqual(await eof, [Buffer.from([4]), true]);
  await session.kill("INT");
  assert.equal(requests.length, 1);
  checkAuth(requests[0].req);
  assert.equal(requests[0].req.method, "POST");
  assert.equal(requests[0].req.url, "/v1/sprites/worker/exec/run%2F1/kill");
  assert.deepEqual(requests[0].body, { signal: "INT" });
  const closed = once(peer, "close");
  peer.send(Buffer.from([1, 0, 255]));
  peer.send(Buffer.from([2, 4, 128]));
  peer.send(Buffer.from([3, 130]));
  assert.equal(await session.exit, 130);
  assert.deepEqual(await buffer(session.stdout), Buffer.from([0, 255]));
  assert.deepEqual(await buffer(session.stderr), Buffer.from([4, 128]));
  await closed;
});

test("a TTY passes binary terminal bytes in both directions and only a text exit ends the session", limits, async t => {
  const { api, apiUrl, connected } = await serve(t);
  const opening = api.openExec("worker", { argv: ["sh"], tty: true });
  const { peer, req } = await connected;
  assert.equal(new URL(req.url!, apiUrl).searchParams.get("tty"), "true");
  peer.send(info(true));
  const session = await opening;
  const data = once(peer, "message");
  const bytes = Buffer.from([3, 42]);
  session.stdin.write(bytes);
  assert.deepEqual(await data, [bytes, true]);
  peer.send(bytes);
  peer.send(JSON.stringify({ type: "exit", exit_code: 7 }));
  assert.equal(await session.exit, 7);
  assert.deepEqual(await buffer(session.stdout), bytes);
  assert.deepEqual(await buffer(session.stderr), Buffer.alloc(0));
});

test("exec streams before stdin closes and drains output beyond one byte budget shared by both streams", limits, async t => {
  const { api, connected, requests } = await serve(t);
  const stdin = new PassThrough();
  const result = api.exec("worker", { argv: ["filter"], stdin, maxOutputBytes: 6 });
  const { peer } = await connected;
  peer.send(info());
  const first = once(peer, "message");
  stdin.write("A");
  assert.deepEqual(await first, [Buffer.from([0, 65]), true]);
  const frames: Buffer[] = [];
  const eof = new Promise<void>((resolve, reject) => {
    peer.on("message", (data, binary) => {
      if (!binary || !Buffer.isBuffer(data)) return reject(new Error("Expected a binary message"));
      if (data.equals(Buffer.from([4]))) return resolve();
      if (data[0] !== 0) return reject(new Error("Expected stdin"));
      frames.push(data.subarray(1));
    });
  });
  const input = Buffer.alloc(256 * 1024, 255);
  stdin.end(input);
  await eof;
  assert.deepEqual(Buffer.concat(frames), input);
  peer.send(Buffer.from([2, 69]));
  peer.send(Buffer.from([1, 0xe2]));
  peer.send(Buffer.from([1, 0x82, 0xac]));
  peer.send(Buffer.from([2, 33, 43, 45]));
  peer.send(Buffer.concat([Buffer.from([1]), Buffer.alloc(512 * 1024)]));
  peer.send(Buffer.from([3, 2]));
  assert.deepEqual(await result, { exitStatus: 2, stdout: "€", stderr: "E!+", truncated: true });
  assert.equal(requests.length, 0);
});

test("a command can exit before the caller finishes streaming input", limits, async t => {
  const { api, connected, requests } = await serve(t);
  const stdin = new PassThrough();
  const result = api.exec("worker", { argv: ["read"], stdin });
  const { peer } = await connected;
  peer.send(info());
  peer.send(Buffer.from([3, 11]));
  assert.deepEqual(await result, { exitStatus: 11, stdout: "", stderr: "", truncated: false });
  assert.equal(stdin.destroyed, true);
  assert.equal(requests.length, 0);
});

for (const state of ["blocked", "finished"]) {
  test(`an exec timeout closes the socket and requests KILL with ${state} stdin`, limits, async t => {
    const { api, connected, requests } = await serve(t, 500);
    const stdin = state === "blocked" ? new PassThrough() : secret;
    const result = api.exec("worker", { argv: ["wait"], stdin, timeoutMs: 100 });
    const { peer, req } = await connected;
    const closed = once(peer, "close");
    const frames: Buffer[] = [];
    peer.on("message", (frame, binary) => { if (binary && Buffer.isBuffer(frame)) frames.push(frame); });
    peer.send(info());
    await assert.rejects(result, safeFailure(/timed out/));
    await closed;
    assert.ok(!req.url!.includes(secret));
    if (typeof stdin === "string") assert.deepEqual(frames, [Buffer.from("\0" + secret), Buffer.from([4])]);
    else assert.equal(stdin.destroyed, true);
    assert.deepEqual(requests.map(({ body }) => body), [{ signal: "KILL" }]);
  });
}

for (const fault of ["input error", "abort"]) {
  test(`an ${fault} stops the command without exposing the failure reason or the command URL`, limits, async t => {
    const { api, connected, requests } = await serve(t);
    const stdin = new PassThrough();
    const controller = new AbortController();
    const result = api.exec("worker", { argv: ["read", secret], stdin, signal: controller.signal });
    const { peer } = await connected;
    peer.send(info());
    const first = once(peer, "message");
    stdin.write("A");
    await first;
    const reason = new Error(`${secret} ${token}`);
    if (fault === "abort") controller.abort(reason);
    else stdin.destroy(reason);
    await assert.rejects(result, safeFailure(fault === "abort" ? /exec aborted/ : /exec failed/));
    assert.deepEqual(requests.map(({ body }) => body), [{ signal: "KILL" }]);
  });
}

test("a failing bundle during the handshake closes the socket and hides the source error", limits, async t => {
  const { api, connected } = await serve(t);
  const stdin = new PassThrough();
  const result = api.exec("worker", { argv: ["read"], stdin });
  const { peer } = await connected;
  const closed = once(peer, "close");
  stdin.destroy(new Error(secret));
  await assert.rejects(result, safeFailure(/exec aborted/));
  await closed;
});

test("a rate-limited opening handshake retries before sending the bundle exactly once", limits, async t => {
  const { api, connected } = await serve(t, 204, [429]);
  const result = fetchBundle(api, "worker", "a".repeat(40), Readable.from(["bundle"]));
  const { peer } = await connected;
  const frames: Buffer[] = [];
  peer.on("message", (frame: Buffer) => {
    frames.push(frame);
    if (frame[0] === 4) peer.send(Buffer.from([3, 0]));
  });
  peer.send(info());
  await result;
  assert.deepEqual(frames, [Buffer.from("\0bundle"), Buffer.from([4])]);
});

test("openExec refuses a server error before session_info without forwarding its contents", limits, async t => {
  const { api, connected } = await serve(t);
  const result = api.openExec("worker", { argv: ["launch"], env: { INPUT: secret } });
  const { peer } = await connected;
  peer.send(JSON.stringify({ type: "error", error: `${secret} ${token}` }));
  await assert.rejects(result, safeFailure(/Invalid Sprites exec message/));
});

for (const fault of ["malformed exit", "premature close"]) {
  test(`openExec rejects exit on ${fault} and finishes both streams`, limits, async t => {
    const { api, connected } = await serve(t);
    const opening = api.openExec("worker", { argv: ["launch", secret] });
    const { peer } = await connected;
    peer.send(info());
    const session = await opening;
    if (fault === "malformed exit") peer.send(Buffer.from([3]));
    else peer.close(1011, `${secret} ${token}`);
    await assert.rejects(session.exit, safeFailure(/Sprites exec/));
    await assert.rejects(session.exit, (error: unknown) => passingReadFailure(error) === (fault === "premature close"));
    assert.deepEqual(await buffer(session.stdout), Buffer.alloc(0));
    assert.deepEqual(await buffer(session.stderr), Buffer.alloc(0));
  });
}
