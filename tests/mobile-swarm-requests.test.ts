import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { MAX_PENDING_REQUESTS } from "@infinite/remote/protocol";
import { createLimiter } from "../apps/mobile/src/api/limiter.ts";
import { hashToken } from "../packages/host/src/config.js";
import { connectRemoteAccess } from "../packages/host/src/remote-access.js";
import type { Config } from "../packages/host/src/types.js";
import { inProcessHost } from "./helpers.js";

function loadPhone() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./fixtures/mobile-native.ts", import.meta.url).href;
  const stubs: Record<string, string> = { "react-native": native, "expo-crypto": native, "expo-secure-store": native };
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => Object.hasOwn(stubs, specifier) ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context),
  });
  const require = nodeModule.createRequire(import.meta.url);
  const { api, closeConnection, openEvents } = require("../apps/mobile/src/api/client.ts") as typeof import("../apps/mobile/src/api/client.ts");
  const { setAppState } = require("./fixtures/mobile-native.ts") as typeof import("./fixtures/mobile-native.ts");
  return { api, closeConnection, openEvents, setAppState };
}

const phone = loadPhone();
const skip = !phone && "module.registerHooks requires Node 22.15+";
const flush = async () => { for (let turn = 0; turn < 4; turn++) await Promise.resolve(); };
const pause = (ms = 5) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(done: () => boolean, what: string) {
  for (let tries = 0; tries < 1000; tries++) {
    if (done()) return;
    await pause();
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function sequence(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

async function heldRunner() {
  const token = randomBytes(32).toString("base64url");
  const held: { method: string; release(): void }[] = [];
  let open = 0, peak = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      open++;
      peak = Math.max(peak, open);
      held.push({ method: req.method ?? "", release: () => { open--; res.setHeader("Content-Type", "application/json"); res.end("{}"); } });
    });
  });
  const config = {
    origin: "http://127.0.0.1", port: 0, environment: "local", machine: { id: randomUUID(), label: "Test runner" }, remote: { enabled: true },
    tokens: [{ id: "test-owner", label: "Test owner", role: "owner", hash: hashToken(token) }],
  } as Config;
  const closeRemote = connectRemoteAccess(server, config);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token, held,
    peak: () => peak,
    close: () => { closeRemote(); server.closeAllConnections(); server.close(); },
  };
}

test("the limiter holds arrivals from printed seeds at its limit and admits them in order", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const random = sequence(seed);
    const limit = 1 + Math.floor(random() * MAX_PENDING_REQUESTS);
    const limiter = createLimiter(limit);
    const running = new Map<number, () => void>();
    const waiting: { id: number; first: boolean }[] = [];
    let arrivals = 0, finished = 0;
    for (let step = 0; step < 200; step++) {
      const at = `seed ${seed} step ${step}`;
      if (running.size && random() < 0.45) {
        const ids = [...running.keys()], id = ids[Math.floor(random() * ids.length)];
        const next = waiting.find(item => item.first) ?? waiting[0];
        running.get(id)!();
        running.delete(id);
        finished++;
        await flush();
        if (next) {
          assert.ok(running.has(next.id), `${at}: the freed slot goes to the first waiting mutation, else the oldest read`);
          waiting.splice(waiting.indexOf(next), 1);
        }
      } else {
        const id = arrivals++, first = random() < 0.3, free = running.size < limit;
        void limiter.acquire(first).then(release => { running.set(id, release); });
        if (!free) waiting.push({ id, first });
        await flush();
        assert.equal(running.has(id), free, `${at}: an arrival runs at once only below the limit`);
      }
      assert.ok(running.size <= limit, `${at}: ${running.size} run with a limit of ${limit}`);
      assert.equal(running.size, arrivals - finished - waiting.length, `${at}: one release admits one waiting arrival`);
    }
    while (running.size) {
      const [id, release] = [...running][0];
      release();
      running.delete(id);
      finished++;
      await flush();
    }
    assert.equal(finished, arrivals, `seed ${seed}: every arrival ran`);
  }
});

test("releasing a limiter slot twice frees it once", async () => {
  const limiter = createLimiter(1);
  const admitted: string[] = [];
  const first = await limiter.acquire();
  void limiter.acquire().then(() => { admitted.push("second"); });
  void limiter.acquire().then(() => { admitted.push("third"); });
  first();
  first();
  await flush();
  assert.deepEqual(admitted, ["second"]);
});

test("refusing the waiting arrivals leaves the running ones their slots", async () => {
  const limiter = createLimiter(2);
  const running = [await limiter.acquire(), await limiter.acquire()];
  const waiting = Promise.allSettled([limiter.acquire(), limiter.acquire(true)]);
  limiter.refuse(new Error("closed"));
  assert.deepEqual((await waiting).map(result => result.status === "rejected" && (result.reason as Error).message), ["closed", "closed"]);

  let admitted = 0;
  void limiter.acquire().then(() => { admitted++; });
  await flush();
  assert.equal(admitted, 0, "the running arrivals still fill the limit");
  running[0]();
  await flush();
  assert.equal(admitted, 1);
});

test("the phone holds a burst of reads at the remote limit and sends a queued mutation first", { skip, timeout: 20000 }, async () => {
  const { api, closeConnection, setAppState } = phone!;
  const runner = await heldRunner();
  const connection = { url: runner.url, token: runner.token };
  setAppState("active");
  try {
    const reads = Array.from({ length: 11 }, () => api(connection, "/me"));
    const settled = Promise.allSettled(reads);
    await until(() => runner.held.length === MAX_PENDING_REQUESTS, "the first eight reads");
    await pause(100);
    assert.equal(runner.held.length, MAX_PENDING_REQUESTS, "the three other reads wait on the phone");

    const write = Promise.allSettled([api(connection, "/projects/project/context", { method: "PUT", body: { text: "once", expectedVersion: 0 } })]);
    await pause(20);
    runner.held[0].release();
    await until(() => runner.held.length === MAX_PENDING_REQUESTS + 1, "the next request");
    assert.equal(runner.held[MAX_PENDING_REQUESTS].method, "PUT", "the mutation goes ahead of the waiting reads");

    let released = 1, done = false;
    void settled.then(() => { done = true; });
    while (!done) {
      while (released < runner.held.length) runner.held[released++].release();
      await pause();
    }
    assert.equal((await write)[0].status, "fulfilled", "the mutation is delivered");
    assert.deepEqual((await settled).map(result => result.status), Array.from({ length: 11 }, () => "fulfilled"), "no read is refused as busy");
    assert.equal(runner.held.length, 12, "each request reaches the host once");
    assert.equal(runner.peak(), MAX_PENDING_REQUESTS, "the host never holds more than the remote limit");
  } finally { closeConnection(connection); runner.close(); }
});

test("closing a connection drops the reads that still wait on the phone", { skip, timeout: 20000 }, async () => {
  const { api, closeConnection, setAppState } = phone!;
  const runner = await heldRunner();
  const connection = { url: runner.url, token: runner.token };
  setAppState("active");
  try {
    const settled = Promise.allSettled(Array.from({ length: 11 }, () => api(connection, "/me")));
    await until(() => runner.held.length === MAX_PENDING_REQUESTS, "the first eight reads");
    closeConnection(connection);
    const results = await settled;
    assert.deepEqual(results.map(result => result.status === "rejected" && (result.reason as { code?: string }).code), Array.from({ length: 11 }, () => "closed"), "every read ends as closed");
    await pause(100);
    assert.equal(runner.held.length, MAX_PENDING_REQUESTS, "the waiting reads never reach the host");
  } finally { closeConnection(connection); runner.close(); }
});

test("a Swarm tab burst of reads and stream openings is never refused as busy", { skip, timeout: 30000 }, async () => {
  const { api, closeConnection, openEvents, setAppState } = phone!;
  const host = await inProcessHost();
  host.config.remote = { enabled: true };
  const closeRemote = connectRemoteAccess(host.server, host.config);
  const connection = { url: host.origin, token: host.tokens.owner };
  const paths = ["/sessions", "/me", "/teams?view=list", "/missions", "/goals", "/routines", "/decision-queue", "/halt", "/fuse"];
  const streams: { close(): void }[] = [];
  const open = async (topic: string) => {
    const stream = await openEvents(connection, { topics: [topic], onEvent: () => {}, onClose: () => {} });
    streams.push(stream);
  };
  setAppState("active");
  try {
    for (const visit of ["first mount", "refocus"]) {
      const results = await Promise.allSettled([open("sessions"), open("teams"), ...paths.map(path => api(connection, path))]);
      const refused = results.flatMap((result, index) => result.status === "rejected" && (result.reason as { status?: number }).status === 429 ? [index] : []);
      assert.deepEqual(refused, [], `${visit}: no request or stream opening is refused`);
      assert.deepEqual(results.slice(0, 2).map(result => result.status), ["fulfilled", "fulfilled"], `${visit}: both streams open`);
      assert.equal(results[3].status, "fulfilled", `${visit}: the /me read answers`);
      for (const stream of streams.splice(0)) stream.close();
    }
  } finally {
    for (const stream of streams) stream.close();
    closeConnection(connection);
    closeRemote();
    await host.stop();
  }
});
