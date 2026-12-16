import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import {
  RELAY_LOSS_REASONS,
  RelayLoss,
  RelayRefusal,
  startStdioRelay,
  type RelayChannel,
  type RelayMessage,
  type StdioRelay,
  type StdioRelayOptions,
} from "../packages/host/src/cloud-executor.js";

function fakeSession() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let finish: (code: number) => void = () => {};
  const exit = new Promise<number>(resolve => { finish = resolve; });
  const text: string[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", chunk => text.push(chunk));
  const state = { killed: 0, stdinEnded: false };
  stdin.on("end", () => { state.stdinEnded = true; });
  return {
    session: { stdin, stdout, stderr, exit, kill: () => { state.killed++; finish(143); } },
    state,
    finish,
    written: () => text.join("").split("\n").filter(Boolean).map(line => JSON.parse(line)),
  };
}

async function until<T>(read: () => T | undefined | false, timeout = 5000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out waiting for the relay");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function attempt(relay: StdioRelay, headers: Record<string, string>): Promise<number> {
  const ws = new WebSocket(relay.url, { headers });
  return new Promise<number>((resolve, reject) => {
    ws.once("open", () => { ws.close(); resolve(101); });
    ws.once("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode ?? 0); });
    ws.once("error", error => { if (!/Unexpected server response/.test(error.message)) reject(error); });
  });
}

async function client(relay: StdioRelay, headers: Record<string, string> = {}) {
  const ws = new WebSocket(relay.url, { headers: { Authorization: `Bearer ${relay.token}`, ...headers } });
  const frames: any[] = [];
  ws.on("message", data => frames.push(JSON.parse(data.toString())));
  const closed = new Promise<number>(resolve => ws.once("close", code => resolve(code)));
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return { ws, frames, closed, send: (message: unknown) => ws.send(JSON.stringify(message)) };
}

const pending: StdioRelay[] = [];
async function relayWith(options: Partial<StdioRelayOptions> & { sessions?: ReturnType<typeof fakeSession>[] }) {
  const sessions = options.sessions ?? [fakeSession()];
  let next = 0;
  const relay = await startStdioRelay({
    open: options.open ?? (async () => sessions[Math.min(next++, sessions.length - 1)].session),
    admit: options.admit ?? (async message => message),
    observe: options.observe,
    maxChannels: options.maxChannels,
  });
  pending.push(relay);
  return { relay, sessions };
}
test.afterEach(async () => { await Promise.all(pending.splice(0).map(relay => relay.close())); });

const idle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("relay answers an upgrade with an Origin header, a wrong token or no token before opening a session", async () => {
  let opened = 0;
  const { relay } = await relayWith({ open: async () => { opened++; return fakeSession().session; } });
  assert.match(relay.url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  assert.match(relay.token, /^[0-9a-f]{64}$/);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${relay.token}`, Origin: "http://example.invalid" }), 403);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${"0".repeat(64)}` }), 401);
  assert.equal(await attempt(relay, { Authorization: relay.token }), 401);
  assert.equal(await attempt(relay, {}), 401);
  assert.equal(opened, 0);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${relay.token}` }), 101);
});

test("relay keeps frame order while admit delays the first frame, rewrites through admit and reports the confined header", async () => {
  const fake = fakeSession();
  const seen: [RelayMessage, RelayChannel][] = [];
  const observed: RelayMessage[] = [];
  const { relay } = await relayWith({
    sessions: [fake],
    admit: async (message, channel) => {
      seen.push([message, channel]);
      if (message.id === 1) await idle(80);
      return message.method === "process/start" ? { ...message, params: { cwd: "/workspace" } } : message;
    },
    observe: message => { observed.push(message); },
  });
  const a = await client(relay, { "x-infinite-confined-discovery": "1" });
  a.send({ id: 1, method: "process/start", params: { cwd: "/host/path" } });
  a.send({ id: 2, method: "fs/readFile", params: { path: "a" } });
  a.send({ method: "initialized" });
  await until(() => fake.written().length === 3);
  assert.deepEqual(fake.written(), [
    { id: 1, method: "process/start", params: { cwd: "/workspace" } },
    { id: 2, method: "fs/readFile", params: { path: "a" } },
    { method: "initialized" },
  ]);
  assert.deepEqual(seen.map(([message]) => message.id ?? null), [1, 2, null]);
  assert.equal(seen[0][1].confined, true);

  fake.session.stdout.write(`${JSON.stringify({ id: 1, result: { ok: true } })}\n${JSON.stringify({ method: "process/output", params: { n: 1 } })}\n`);
  await until(() => a.frames.length === 2);
  assert.deepEqual(a.frames, [{ id: 1, result: { ok: true } }, { method: "process/output", params: { n: 1 } }]);
  assert.deepEqual(observed, a.frames);
  a.ws.close();
});

test("relay splits stdout lines across chunks and keeps unconfined channels unconfined", async () => {
  const fake = fakeSession();
  let channel: RelayChannel | undefined;
  const { relay } = await relayWith({ sessions: [fake], admit: async (message, info) => { channel = info; return message; } });
  const a = await client(relay);
  a.send({ id: 1, method: "x" });
  await until(() => fake.written().length === 1);
  assert.equal(channel?.confined, false);
  const line = JSON.stringify({ id: 1, result: { text: "split across chunks" } });
  fake.session.stdout.write(line.slice(0, 10));
  fake.session.stdout.write(`${line.slice(10)}\n\n`);
  await until(() => a.frames.length === 1);
  assert.deepEqual(a.frames[0], { id: 1, result: { text: "split across chunks" } });
  a.ws.close();
});

test("relay answers a refused request with an error and keeps relaying later frames", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({
    sessions: [fake],
    admit: async message => {
      if (message.method === "fs/writeFile") throw new RelayRefusal("The path is outside the workspace.");
      return message;
    },
  });
  const a = await client(relay);
  a.send({ id: 7, method: "fs/writeFile", params: {} });
  a.send({ method: "notice/sent" });
  a.send({ id: 8, method: "fs/readFile", params: {} });
  await until(() => fake.written().length === 2);
  assert.deepEqual(fake.written(), [{ method: "notice/sent" }, { id: 8, method: "fs/readFile", params: {} }]);
  assert.deepEqual(a.frames, [{ id: 7, error: { code: -32000, message: "This request was not executed. The path is outside the workspace." } }]);
  assert.equal(relay.lostReason(), undefined);
  a.ws.close();
});

test("relay queues frames while the session opens and keeps their order", async () => {
  const fake = fakeSession();
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { relay } = await relayWith({ open: async () => { await gate; return fake.session; } });
  const a = await client(relay);
  for (const id of [1, 2, 3]) a.send({ id, method: "m" });
  await idle(50);
  assert.equal(fake.written().length, 0);
  release();
  await until(() => fake.written().length === 3);
  assert.deepEqual(fake.written().map(message => message.id), [1, 2, 3]);
  a.ws.close();
});

test("relay closes a channel that queues more than its limit while opening, without a loss", async () => {
  const gate = new Promise<never>(() => {});
  const { relay } = await relayWith({ open: () => gate });
  const a = await client(relay);
  for (let id = 0; id < 129; id++) a.send({ id, method: "m" });
  assert.equal(await a.closed, 1008);
  const b = await client(relay);
  b.send({ id: 1, method: "m", params: { pad: "x".repeat(300 * 1024) } });
  assert.equal(await b.closed, 1008);
  assert.equal(relay.lostReason(), undefined);
});

test("relay closes a channel that sends a frame that is not one JSON object, without a loss", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  for (const bad of ["not json", "[1,2]", "null", '{"id":1}{"id":2}']) {
    const a = await client(relay);
    a.ws.send(bad);
    assert.equal(await a.closed, 1007, bad);
  }
  const b = await client(relay);
  b.ws.send(Buffer.from('{"id":1}'));
  assert.equal(await b.closed, 1007);
  assert.equal(fake.written().length, 0);
  assert.equal(relay.lostReason(), undefined);
});

test("relay reports a loss when the session exits while its channel is open and refuses queued requests and later upgrades", async () => {
  const fake = fakeSession();
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { relay } = await relayWith({
    sessions: [fake],
    admit: async message => { if (message.id === 1 || message.id === 3) await gate; return message; },
  });
  const a = await client(relay);
  const b = await client(relay);
  a.send({ id: 1, method: "process/start" });
  a.send({ id: 2, method: "process/start" });
  a.send({ method: "initialized" });
  b.send({ id: 3, method: "fs/readFile" });
  await idle(100);
  fake.finish(1);
  const reason = await relay.lost;
  assert.equal(reason, RELAY_LOSS_REASONS.closed);
  assert.equal(relay.lostReason(), RELAY_LOSS_REASONS.closed);
  await Promise.all([a.closed, b.closed]);
  const refusal = (id: number) => ({ id, error: { code: -32000, message: `This request was not executed. ${RELAY_LOSS_REASONS.closed}` } });
  assert.deepEqual(a.frames, [refusal(1), refusal(2)]);
  assert.deepEqual(b.frames, [refusal(3)]);
  release();
  await idle(50);
  assert.deepEqual(fake.written(), []);
  assert.ok(fake.state.killed >= 1);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${relay.token}` }), 403);
});

test("relay reports a loss when admit fails and uses a RelayLoss message as the reason", async () => {
  const unexpected = await relayWith({ admit: async () => { throw new Error("secret detail /private/path"); } });
  const a = await client(unexpected.relay);
  a.send({ id: 1, method: "m" });
  assert.equal(await unexpected.relay.lost, RELAY_LOSS_REASONS.closed);
  assert.equal((await a.closed) >= 1000, true);
  assert.equal(a.frames.length, 1);
  assert.doesNotMatch(JSON.stringify(a.frames), /secret detail|private/);

  const stated = await relayWith({ admit: async () => { throw new RelayLoss("The Sprite lockdown did not finish."); } });
  const b = await client(stated.relay);
  b.send({ id: 1, method: "m" });
  assert.equal(await stated.relay.lost, "The Sprite lockdown did not finish.");
});

test("relay reports a loss when the session cannot open", async () => {
  const plain = await relayWith({ open: async () => { throw new Error("connect to /private/socket failed"); } });
  await client(plain.relay);
  assert.equal(await plain.relay.lost, RELAY_LOSS_REASONS.open);

  const stated = await relayWith({ open: async () => { throw new RelayLoss("The Sprite is not running."); } });
  await client(stated.relay);
  assert.equal(await stated.relay.lost, "The Sprite is not running.");
});

test("relay reports a loss for an invalid stdout line and never forwards it", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  fake.session.stdout.write("this is not json\n");
  assert.equal(await relay.lost, RELAY_LOSS_REASONS.output);
  await a.closed;
  assert.deepEqual(a.frames.filter(frame => !frame.error), []);
  assert.ok(fake.state.killed >= 1);
});

test("relay reports a loss for stdout that is JSON but not an object", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  fake.session.stdout.write("[1]\n");
  assert.equal(await relay.lost, RELAY_LOSS_REASONS.output);
});

test("relay never copies stderr into a loss reason", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  fake.session.stderr.write("token=secret-value failed in /private/path\n");
  fake.finish(2);
  const reason = await relay.lost;
  assert.equal(reason, RELAY_LOSS_REASONS.closed);
  assert.doesNotMatch(reason, /secret|private/);
});

test("relay fail() resolves the loss once, trims the reason to 200 characters and answers queued requests", async () => {
  const fake = fakeSession();
  const gate = new Promise<void>(() => {});
  const { relay } = await relayWith({ sessions: [fake], admit: async message => { await gate; return message; } });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await idle(50);
  relay.fail("x".repeat(500));
  relay.fail("later reason");
  const reason = await relay.lost;
  assert.equal(reason, "x".repeat(200));
  assert.equal(relay.lostReason(), reason);
  await a.closed;
  assert.equal(a.frames[0].id, 1);
  assert.match(a.frames[0].error.message, /^This request was not executed\. x+$/);
});

test("relay treats a client that closes first as no loss, ends stdin and kills a session that stays alive", { timeout: 15000 }, async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  a.ws.close();
  await until(() => fake.state.stdinEnded);
  assert.equal(fake.state.killed, 0);
  await until(() => fake.state.killed === 1, 4000);
  await idle(50);
  assert.equal(relay.lostReason(), undefined);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${relay.token}` }), 101);
});

test("relay does not kill a session that exits after its client closed", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  a.ws.close();
  await until(() => fake.state.stdinEnded);
  fake.finish(0);
  await idle(2300);
  assert.equal(fake.state.killed, 0);
  assert.equal(relay.lostReason(), undefined);
});

test("relay closes the session of a client that leaves while the session is still opening", async () => {
  const fake = fakeSession();
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | undefined;
  const { relay } = await relayWith({ open: async abort => { signal = abort; await gate; return fake.session; } });
  const a = await client(relay);
  a.ws.close();
  await a.closed;
  await until(() => signal?.aborted);
  release();
  await until(() => fake.state.killed === 1);
  assert.equal(relay.lostReason(), undefined);
});

test("relay limits open channels and frees a slot when a channel closes", async () => {
  const { relay } = await relayWith({ sessions: [fakeSession(), fakeSession(), fakeSession()], maxChannels: 2 });
  const a = await client(relay);
  const b = await client(relay);
  assert.equal(await attempt(relay, { Authorization: `Bearer ${relay.token}` }), 403);
  a.ws.close();
  await a.closed;
  const c = await client(relay);
  assert.equal(c.ws.readyState, WebSocket.OPEN);
  assert.equal(relay.lostReason(), undefined);
  b.ws.close(); c.ws.close();
});

test("relay close() stops the server, kills sessions and leaves lost pending", async () => {
  const fake = fakeSession();
  const { relay } = await relayWith({ sessions: [fake] });
  const a = await client(relay);
  a.send({ id: 1, method: "m" });
  await until(() => fake.written().length === 1);
  await relay.close();
  await a.closed;
  assert.equal(fake.state.killed >= 1, true);
  await idle(100);
  assert.equal(relay.lostReason(), undefined);
  assert.equal(await Promise.race([relay.lost, idle(100).then(() => "pending")]), "pending");
  await assert.rejects(() => client(relay));
  await relay.close();
});
