import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { HookPayloadError, startHookServer } from "../packages/host/src/hooks.js";
import { spriteCensus } from "../packages/host/src/process-census.js";
import { SpritePty, type SpriteBootstrap, type SpriteExit } from "../packages/host/src/sprites/member-pty.js";
import { encodeLine, type RunnerFrame, type Welcome } from "../packages/host/src/sprites/link-protocol.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { account, fixture } from "./sprite-launch-fake.js";

const bootstrap: SpriteBootstrap = {
  name: "member", dir: "/var/lib/infinite-runner/member", epoch: 7,
  token: randomUUID(), apiUrl: "https://example.invalid", apiVersion: "2026-12-01",
};
const hooks = { url: "", token: randomUUID(), teamRunId: randomUUID(), channelRun: () => 1 };
const events = { started() {}, async flush() {}, checkpoint() {}, connected() {}, link() {}, missing() {} };
const welcome: Welcome = { hello: { v: 2, lastApplied: 0, pending: [] } };
const started = { k: "started", n: 1, t: 1, pid: 1720, cols: 80, rows: 24 } as const;
const exit = { k: "x", n: 3, t: 3, code: 8, signal: null, lost: false, tailComplete: true, drain: "skipped" } as const;

function peer() {
  const sent = new PassThrough({ objectMode: true });
  const messages = sent[Symbol.asyncIterator]();
  const stream = new Duplex({
    read() {},
    write(bytes, _encoding, done) {
      sent.write(JSON.parse(bytes.toString()));
      done();
    },
  });
  return {
    stream, read: async () => (await messages.next()).value,
    send(...frames: (RunnerFrame | Welcome)[]) { stream.push(Buffer.from(frames.map(frame => encodeLine(frame)).join(""))); },
  };
}

test("the Sprite cursor covers flushed output before reconnect and the same PTY can resume after an exit", { timeout: 10000 }, async t => {
  const first = peer(), second = peer();
  const sockets = [first.stream, second.stream];
  let release!: () => void, entered!: () => void, done!: () => void;
  const flushing = new Promise<void>(resolve => { entered = resolve; });
  const committed = new Promise<void>(resolve => { release = resolve; });
  const ended = new Promise<void>(resolve => { done = resolve; });
  const received: string[] = [], cursors: number[] = [], pids: number[] = [], connections: boolean[] = [];
  const links: { from: number; to: number; lost: boolean }[] = [], exits: SpriteExit[] = [];
  const pty = new SpritePty(bootstrap, hooks, {
    ...events,
    started: pid => pids.push(pid),
    async flush() { entered(); await committed; },
    checkpoint(seq) { cursors.push(seq); if (seq === 5) done(); },
    link: change => links.push(change),
    connected: up => connections.push(up),
  }, () => sockets.shift()!);
  t.after(() => { release(); pty.close(); });
  pty.onData(text => received.push(text));
  pty.onExit(event => {
    exits.push(event);
    if (exits.length === 1) pty.relaunch(["claude", "--resume", "conversation"]);
  });
  const { hello } = await first.read();
  assert.equal(hello.epoch, 7);
  assert.equal(hello.outFrom, 0);
  first.send(welcome, started, { k: "o", n: 2, t: 2, d: Buffer.from("record me").toString("base64") });
  await flushing;
  assert.deepEqual(received, ["record me"]);
  assert.deepEqual(cursors, [1]);
  assert.equal(pty.pid, started.pid);
  first.stream.destroy();
  release();
  assert.deepEqual(await second.read(), { hello: { ...hello, outFrom: 2 } });
  assert.deepEqual(cursors, [1, 2]);
  second.send(welcome, exit);
  assert.deepEqual(await second.read(), { k: "relaunch", n: 1, argv: ["claude", "--resume", "conversation"] });
  pty.write("next");
  pty.resize(100, 30);
  pty.kill("SIGTERM");
  assert.deepEqual(await second.read(), { k: "i", n: 2, d: Buffer.from("next").toString("base64") });
  assert.deepEqual(await second.read(), { k: "z", n: 3, cols: 100, rows: 30 });
  assert.deepEqual(await second.read(), { k: "s", n: 4, signal: "SIGTERM" });
  second.send({ ack: 4 }, { ...started, n: 4, t: 4, pid: 1800 }, { ...exit, n: 5, t: 5, code: null, lost: true, tailComplete: false });
  await ended;
  assert.deepEqual(received, ["record me"]);
  assert.deepEqual(pids, [1720, 1800]);
  assert.deepEqual(connections, [true, false, true]);
  assert.deepEqual(links.map(item => item.lost), [false, true]);
  assert.ok(links[0].to >= links[0].from);
  assert.deepEqual(links[1], { from: 4, to: 5, lost: true });
  assert.deepEqual(exits, [
    { exitCode: 8, lost: false, tailComplete: true },
    { exitCode: 1, lost: true, tailComplete: false },
  ]);
  assert.deepEqual(cursors, [1, 2, 3, 4, 5]);
});

test("a split UTF-8 character reaches the terminal once and its cursor waits for the complete character", { timeout: 5000 }, async t => {
  const socket = peer(), bytes = Buffer.from("A漢B");
  const coverage: [number, string][] = [];
  let buffered = "", recorded = "", done!: () => void;
  const completed = new Promise<void>(resolve => { done = resolve; });
  const pty = new SpritePty(bootstrap, hooks, {
    ...events,
    async flush() { recorded += buffered; buffered = ""; },
    checkpoint(seq) { coverage.push([seq, recorded]); if (seq === 5) done(); },
  }, () => socket.stream);
  t.after(() => pty.close());
  pty.onData(text => { buffered += text; });
  pty.onExit(() => {});
  socket.send(welcome, started,
    { k: "o", n: 2, t: 2, d: bytes.subarray(0, 2).toString("base64") },
    { k: "o", n: 3, t: 3, d: bytes.subarray(2, 3).toString("base64") },
    { k: "o", n: 4, t: 4, d: bytes.subarray(3).toString("base64") },
    { ...exit, n: 5, t: 5 });
  await completed;
  assert.deepEqual(coverage, [[1, ""], [4, "A漢B"], [5, "A漢B"]]);
});

test("the worker only receives hooks for its team and live permission channel, with its own bearer", { timeout: 5000 }, async t => {
  const seen: unknown[] = [];
  const worker = await startHookServer({
    token: hooks.token,
    onError() {},
    onPayload(route, body, run) {
      seen.push({ route, body, run });
      if (route === "permission-check") return { decision: "none" };
      if (route === "team-entry") throw new HookPayloadError(409, "Entry refused");
    },
  });
  const socket = peer();
  let current = 1;
  const pty = new SpritePty(bootstrap, { ...hooks, url: worker.url, channelRun: () => current }, events, () => socket.stream);
  t.after(() => { pty.close(); worker.close(); });
  await socket.read();
  socket.send(welcome);
  let seq = 0;
  async function hook(path: string, payload: object, status: number, type = "", body = "") {
    const id = randomUUID();
    socket.send({ k: "h", id, path: "/hook/" + path, body: JSON.stringify(payload) });
    assert.deepEqual(await socket.read(), { k: "hr", n: ++seq, id, status, type, body });
    socket.send({ ack: seq });
  }
  const own = { runId: hooks.teamRunId }, other = { runId: randomUUID() };
  await hook("team-report", other, 403);
  await hook("team-entry", other, 403);
  await hook("team-report", {}, 403);
  await hook("permission-request/1", other, 403);
  await hook("permission-check", {}, 403);
  await hook("team-handoff", own, 403);
  await hook("team-report", own, 204);
  await hook("team-entry", own, 409, "text/plain; charset=utf-8", "Entry refused");
  current++;
  await hook("permission-check/1", {}, 403);
  await hook("permission-check/2", {}, 200, "application/json", JSON.stringify({ decision: "none" }));
  assert.deepEqual(seen, [
    { route: "team-report", body: own, run: undefined },
    { route: "team-entry", body: own, run: undefined },
    { route: "permission-check", body: {}, run: "2" },
  ]);
});

test("pending hooks wait for the recorded prefix and respect cancellation during recovery", { timeout: 5000 }, async t => {
  const seen: string[] = [];
  const worker = await startHookServer({
    token: hooks.token, onError() {},
    onPayload(route) { seen.push(route); },
  });
  const socket = peer();
  let connected = false;
  const pty = new SpritePty({ ...bootstrap, resume: true }, { ...hooks, url: worker.url }, {
    ...events, connected(up) { connected = up; },
  }, () => socket.stream, { from: Date.now(), pendingOutput: "first" });
  t.after(() => { pty.close(); worker.close(); });
  const output: string[] = [];
  pty.onData(text => output.push(text));
  await socket.read();
  const pending = ["/hook/team-entry", "/hook/team-report"].map(path => ({
    k: "h" as const, path, id: randomUUID(), body: JSON.stringify({ runId: hooks.teamRunId }),
  }));
  socket.send({ hello: { ...welcome.hello, pending } });
  await nextTurn();
  await nextTurn();
  assert.equal(connected, false);
  socket.send({ k: "hc", id: pending[0].id }, { k: "o", n: 1, t: 1, d: Buffer.from("first second").toString("base64") });
  assert.deepEqual(await socket.read(), { k: "hr", id: pending[1].id, n: 1, status: 204, type: "", body: "" });
  assert.deepEqual(seen, ["team-report"]);
  assert.deepEqual(output, [" second"]);
  assert.equal(connected, true);
});

test("a replay mismatch closes the attachment without advancing the cursor or inferring an exit", { timeout: 5000 }, async t => {
  const socket = peer();
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  const changes: string[] = [];
  const pty = new SpritePty({ ...bootstrap, resume: true }, hooks, {
    ...events, missing(reason) { changes.push(reason ?? "missing"); finish(); }, checkpoint() { changes.push("checkpoint"); },
    connected() { changes.push("connected"); }, link() { changes.push("gap"); },
  }, () => socket.stream, { from: Date.now(), pendingOutput: "expected" });
  t.after(() => pty.close());
  pty.onData(() => changes.push("output"));
  pty.onExit(() => changes.push("exit"));
  await socket.read();
  socket.send(welcome, { k: "o", n: 1, t: 1, d: Buffer.from("different").toString("base64") });
  await stopped;
  assert.deepEqual(changes, ["mismatch"]);
});

test("A missing ledger record closes the worker link without reporting a lost exit", { timeout: 5000 }, async t => {
  const { dir, key } = await fixture(t);
  let disconnected!: () => void;
  const offline = new Promise<void>(resolve => { disconnected = resolve; });
  let missing = 0;
  const exits: SpriteExit[] = [];
  const losses: boolean[] = [];
  const pty = new SpritePty({ ...bootstrap, apiUrl: "http://127.0.0.1:1" }, hooks, {
    ...events,
    connected: up => { if (!up) disconnected(); },
    link: change => losses.push(change.lost),
    missing: () => { missing++; },
  }, { stateDir: dir, key, memberId: randomUUID() });
  t.after(() => pty.close());
  pty.onExit(event => exits.push(event));
  await offline;
  assert.throws(() => pty.write("input"), /Sprite link closed/);
  assert.equal(missing, 1);
  assert.deepEqual(exits, []);
  assert.deepEqual(losses, []);
});

test("An unreadable ledger and scoped 404s keep the worker reconnecting until the host confirms loss", { timeout: 10000 }, async t => {
  const { dir, key, host, build } = await fixture(t);
  const image = await build();
  const owner = { kind: "team-member", runId: hooks.teamRunId, memberId: randomUUID() } as const;
  const { name } = host.ledger.begin(owner);
  host.ledger.bindSource(name, image);
  await host.api.createSprite({ name, labels: [host.ownerLabel] });
  host.ledger.markLive(name);
  const runtime = { id: randomUUID(), location: "cloud", transport: "sprite", sprite: { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } } as const;
  const source = { ...host, async confirmMemberMissing(missing: string) { host.ledger.markDeleted(missing); } };
  let retry!: () => void;
  const retried = new Promise<void>(resolve => { retry = resolve; });
  const requests: URL[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + bootstrap.token);
    requests.push(new URL(req.url!, "http://127.0.0.1"));
    const command = JSON.parse(await text(req));
    assert.equal(command.user, "root");
    assert.deepEqual(command.argv, ["/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/sandbox.js",
      String(account.uid), String(account.gid), "fork"]);
    if (requests.length === 1) res.writeHead(404, { Connection: "close" }).end();
    else res.end(JSON.stringify({ type: "exec", exit_status: 0 }) + "\n");
  });
  server.on("upgrade", (req, socket) => {
    assert.equal(req.headers.authorization, "Bearer " + bootstrap.token);
    requests.push(new URL(req.url!, "http://127.0.0.1"));
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    if (requests.length >= 2) retry();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const ledgerFile = join(dir, "sprites.sealed");
  const sealed = readFileSync(ledgerFile);
  writeFileSync(ledgerFile, "unreadable ledger");
  let disconnected!: () => void;
  const offline = new Promise<void>(resolve => { disconnected = resolve; });
  const pty = new SpritePty({ ...bootstrap, name, apiUrl: "http://127.0.0.1:" + address.port }, hooks, {
    ...events,
    connected: up => { if (!up) disconnected(); },
    missing: () => assert.fail("The ledger record still exists"),
  }, { stateDir: dir, key, memberId: owner.memberId });
  t.after(() => { pty.close(); server.close(); });
  const ended = new Promise<SpriteExit>(resolve => pty.onExit(resolve));
  assert.equal(await Promise.race([offline, ended]), undefined);
  assert.equal(requests.length, 0);
  writeFileSync(ledgerFile, sealed);
  assert.equal(await Promise.race([retried, ended]), undefined);
  assert.equal(await spriteCensus(runtime, source, owner), "unknown");
  assert.equal(host.ledger.get(name)?.state, "live");
  await host.api.deleteSprite(name);
  assert.equal(await spriteCensus(runtime, source, owner), "gone");
  assert.deepEqual(await ended, { exitCode: 1, lost: true, tailComplete: false });
  assert.ok(requests.every(url => url.pathname === "/v1/sprites/" + name + "/exec"));
  assert.deepEqual(requests[2].searchParams.getAll("cmd"), [
    "/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/runner.js", "attach", "--dir", bootstrap.dir,
  ]);
  assert.equal(requests[2].searchParams.get("user"), "root");
  assert.equal(requests[2].searchParams.has("tty"), false);
});

test("a Sprite exit mid UTF-8 character overrides a complete runner tail", { timeout: 5000 }, async t => {
  const socket = peer(), losses: boolean[] = [], output: string[] = [];
  const pty = new SpritePty(bootstrap, hooks, {
    ...events, link(change) { losses.push(change.lost); },
  }, () => socket.stream);
  t.after(() => pty.close());
  pty.onData(text => output.push(text));
  const ended = new Promise<SpriteExit>(resolve => pty.onExit(resolve));
  socket.send(welcome, started, { k: "o", n: 2, t: 2, d: Buffer.from("A漢").subarray(0, 2).toString("base64") }, exit);
  assert.deepEqual(await ended, { exitCode: 8, lost: true, tailComplete: false });
  assert.equal(output.join(""), "A\ufffd");
  assert.deepEqual(losses, [true]);
});

test("a stale hook reply renumbers pending input and the next welcome confirms its new number", { timeout: 5000 }, async t => {
  const first = peer(), second = peer(), third = peer();
  const sockets = [first, second, third];
  const numbers: number[] = [];
  let confirmed!: () => void;
  const applied = new Promise<void>(resolve => { confirmed = resolve; });
  const pty = new SpritePty(bootstrap, hooks, events, () => sockets.shift()!.stream);
  t.after(() => pty.close());
  await first.read();
  first.send(welcome, { k: "h", id: "stale", path: "/hook/team-entry", body: "{}" });
  assert.equal((await first.read()).k, "hr");
  pty.write("key", { numbered(n) { numbers.push(n); }, applied: confirmed });
  assert.equal((await first.read()).n, 2);
  first.stream.destroy();
  await second.read();
  second.send(welcome);
  assert.deepEqual(await second.read(), { k: "i", n: 1, d: Buffer.from("key").toString("base64") });
  assert.deepEqual(numbers, [2, 1]);
  second.stream.destroy();
  await third.read();
  third.send({ hello: { ...welcome.hello, lastApplied: 1 } });
  await applied;
  assert.deepEqual(numbers, [2, 1]);
});

test("a live prompt change must finish rendering before the worker can admit new input", { timeout: 5000 }, async t => {
  const socket = peer();
  let finish!: () => void, rendering!: () => void;
  const flush = new Promise<void>(resolve => { finish = resolve; });
  const startedRender = new Promise<void>(resolve => { rendering = resolve; });
  let prompt = "A";
  const pty = new SpritePty(bootstrap, hooks, {
    ...events,
    async flush() { rendering(); await flush; prompt = "B"; },
  }, () => socket.stream);
  t.after(() => { finish(); pty.close(); });
  pty.onData(() => {});
  await socket.read();
  socket.send({ hello: { ...welcome.hello, lastOut: 0 } }, { k: "o", t: 1, n: 1, d: Buffer.from("B").toString("base64") });
  await startedRender;
  assert.equal(pty.answerGeneration, undefined);
  assert.equal(pty.inputGeneration, undefined);
  const queued = pty.prepareInput(() => prompt);
  finish();
  assert.equal(await queued, undefined);
  assert.equal(pty.screenCursor, 1);
  assert.equal(typeof pty.answerGeneration, "number");
  assert.equal(typeof pty.inputGeneration, "number");
  assert.equal(await pty.prepareInput(() => prompt), pty.inputGeneration);
});
