import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { Notifier } from "../packages/host/src/notifier.js";
import { PushStore, type PushMessage } from "../packages/host/src/push.js";
import { SpriteAlertFeed } from "../packages/host/src/sprites/alerts.js";
import { HttpSpritesApi, passingReadFailure, retrySprite, retrySpriteRead, SpritesHttpError } from "../packages/host/src/sprites/api.js";
import { SpriteBudget, sealedSpendFloor } from "../packages/host/src/sprites/budget.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import {
  matchesSpriteUsageRef, summarizeSpriteUsage, type SpriteHoldCause, type SpriteOwner,
} from "../packages/host/src/sprites/types.js";

const initial = Date.UTC(2026, 10, 14, 12);
const iso = (at: number) => new Date(at).toISOString();
const owner: SpriteOwner = { kind: "team-member", runId: "run", memberId: "member" };
const sprite = (name: string, createdAt = initial, labels = ["worker"]) => ({
  name, status: "running", created_at: iso(createdAt), labels, id: `id-${name}`, services: [],
});
const ownerLabel = "infinite-owner-test";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "sprites-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = spritesConfigSchema.parse({
    tokenPath: join(root, "token"), namePrefix: "test-", maxSprites: 1, monthlyBudgetUsd: 12, orphanGraceMinutes: 5,
    pricing: { cpuPerHour: 2, ramPerGibHour: 3, hotStoragePerGibHour: 4, coldStoragePerGibHour: 1 },
  });
  const key = randomBytes(32);
  const clock = { at: initial };
  const now = () => clock.at;
  const reopen = (prefix = config.namePrefix) => new SpriteLedger(root, key, prefix, now);
  return { root, key, config, clock, now, reopen, ledger: reopen() };
}

const token = `fm2_${randomBytes(32).toString("hex")}`;
async function serve(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void) {
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      assert.equal(req.headers["sprites-api-beta"], "2026-12-01");
      await handle(req, res, new URL(req.url!, "http://127.0.0.1"));
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (errors.length) throw errors[0];
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return new HttpSpritesApi({ apiUrl: `http://127.0.0.1:${address.port}`, apiVersion: "2026-12-01" }, token);
}

test("the create and fork requests see their write-ahead owners on disk and preserve the requested names", async t => {
  const { ledger, reopen } = fixture(t);
  const original = ledger.begin(owner);
  const created = sprite(original.name);
  const connectorToken = randomBytes(24).toString("hex");
  const calls: string[] = [];
  const api = await serve(t, async (req, res, url) => {
    const route = `${req.method} ${url.pathname}`;
    calls.push(route);
    const body = await json(req);
    if (route === "POST /v1/sprites") {
      assert.deepEqual(reopen().get(original.name), original);
      assert.deepEqual(body, { name: original.name, config: { auto_idle: false, image_url: "ubuntu:24.04" }, labels: ["worker"] });
      res.writeHead(201).end(JSON.stringify(created));
    } else if (route === `POST /v1/sprites/${original.name}/checkpoint`) {
      assert.deepEqual(body, { id: "base", comment: "prepared" });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end('{"type":"info","data":"  ID: base"}\n');
    } else if (route === `POST /v1/sprites/${original.name}/fork`) {
      const pending = reopen().records().find(record => record.state === "creating");
      assert.deepEqual(pending?.owner, { kind: "check", checkId: "build" });
      assert.deepEqual(body, { id: "base", new_sprite_name: pending!.name, labels: ["worker"] });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"type":"image_status"}\n');
      res.end(JSON.stringify({ type: "fork", sprite: sprite(pending!.name) }) + "\n");
    } else {
      assert.equal(route, "PUT /v1/oauth/connections/custom_api/conn_test");
      assert.deepEqual(body, { access_token: connectorToken });
      res.end(JSON.stringify({ connection: { id: "conn_test", provider: "custom_api" } }));
    }
  });
  const result = await api.createSprite({ name: original.name, autoIdle: false, imageUrl: "ubuntu:24.04", labels: ["worker"] });
  assert.deepEqual(result, { name: original.name, status: "running", createdAt: iso(initial), labels: ["worker"] });
  ledger.markLive(result.name);
  await api.checkpoint(result.name, "base", "prepared");
  const check = { kind: "check" as const, checkId: "build", description: "transient" };
  const fork = ledger.begin(check);
  assert.equal((await api.forkSprite(result.name, "base", { name: fork.name, labels: ["worker"] })).name, fork.name);
  await api.setConnectorToken("conn_test", connectorToken);
  assert.equal(calls.length, 4);
  assert.equal(reopen().get(result.name)?.state, "live");
});

test("a sparse fork event resolves the requested Sprite and refuses a different name", async t => {
  const api = await serve(t, (req, res, url) => {
    if (req.method === "POST") {
      assert.equal(url.pathname, "/v1/sprites/source/fork");
      res.end(JSON.stringify({ type: "fork", sprite: { name: "copy" } }) + "\n");
    } else {
      assert.equal(url.pathname, "/v1/sprites/copy");
      res.end(JSON.stringify(sprite("copy")));
    }
  });
  const copy = await api.forkSprite("source", "base", { name: "copy" });
  assert.deepEqual(copy, { name: "copy", status: "running", labels: ["worker"], createdAt: iso(initial) });
  await assert.rejects(api.forkSprite("source", "base", { name: "another" }), /Unexpected Sprite name/);
});

test("the API refuses redirects, malformed or failed responses and streams without disclosing either credential", async t => {
  const secret = randomBytes(24).toString("hex");
  const echo = `${secret} ${token}`;
  const safe = (error: unknown) => error instanceof Error && !String(error.stack).includes(secret) && !String(error.stack).includes(token);
  const api = await serve(t, (_req, res, url) => {
    if (url.pathname === "/v1/sprites/redirect") res.writeHead(307, { Location: "/outside" }).end();
    else if (url.pathname === "/v1/sprites/missing") res.writeHead(404).end(echo);
    else if (url.pathname === "/v1/sprites/bad") res.end(JSON.stringify({ ...sprite("bad"), labels: echo }));
    else if (url.pathname === "/v1/sprites/image/checkpoint") res.end(JSON.stringify({ type: "error", error: echo }));
    else if (url.pathname === "/v1/sprites/image/fork") res.end('{"type":"image_status"}\n');
    else if (url.pathname === "/v1/oauth/connections/custom_api/conn_test") res.writeHead(403).end(echo);
    else assert.fail("The client followed a redirect or called the wrong endpoint");
  });
  assert.equal(await api.getSprite("missing"), undefined);
  for (const name of ["redirect", "bad"]) await assert.rejects(api.getSprite(name), safe);
  await assert.rejects(api.getSprite("redirect"), (error: unknown) => error instanceof SpritesHttpError && error.status === 307 && !passingReadFailure(error));
  await assert.rejects(api.checkpoint("image", "base"), safe);
  await assert.rejects(api.forkSprite("image", "base", { name: "copy" }), safe);
  await assert.rejects(api.setConnectorToken("conn_test", secret), safe);
});

test("only a lost connection, HTTP 429 and a server error are passing read failures", async t => {
  const api = await serve(t, (_req, res, url) => {
    const fault = url.pathname.split("/")[3]!;
    if (fault === "refused") res.destroy();
    else if (fault === "cut") { res.writeHead(200, { "Content-Length": "100" }); res.write("{"); setTimeout(() => res.destroy(), 20); }
    else if (fault === "malformed") res.end("{");
    else res.writeHead(Number(fault)).end();
  });
  const passing: Record<string, boolean> = { refused: true, cut: true, 429: true, 500: true, 503: true, malformed: false, 400: false, 403: false, 409: false };
  for (const [fault, expected] of Object.entries(passing))
    for (const read of [() => api.getSprite(fault), () => api.exec(fault, { argv: ["true"] })])
      await assert.rejects(read(), (error: unknown) => passingReadFailure(error) === expected, fault);
});

const usageBucket = {
  cpu_time_sec: 1800, reserved_memory_byte_sec: 7730941132800, hot_storage_byte_sec: 3865470566400,
  storage_byte_sec: 3865470566400, image_storage_byte_sec: 3865470566400, last_recorded_at: null,
};

test("the gate counts outstanding owners, charges organization totals, and fails closed on stale or missing usage", async t => {
  const { config, ledger, clock, now } = fixture(t);
  let mode: "unavailable" | "low" | "limit" | "malformed" | "wrong-period" | "empty" = "wrong-period";
  const api = await serve(t, (req, res, url) => {
    assert.equal(req.method, "GET");
    assert.equal(url.pathname, "/v1/usage");
    const start = clock.at < Date.UTC(2026, 11, 1) ? "2026-11-01T00:00:00.000Z" : "2026-12-01T00:00:00.000Z";
    const end = iso(clock.at);
    assert.deepEqual(Object.fromEntries(url.searchParams), { start, end });
    if (mode === "unavailable") {
      res.writeHead(503).end();
      return;
    }
    const bucket = { ...usageBucket, start, end, cpu_time_sec: mode === "malformed" ? null : mode === "limit" ? 1800 : 0 };
    res.end(JSON.stringify({ start, end: mode === "wrong-period" ? iso(clock.at - 60_000) : end,
      interval: null, partial: mode === "limit" || mode === "empty", usage: mode === "empty" ? [] : [bucket] }));
  });
  let gate = new SpriteBudget(config, ledger, api, now);
  const open = () => {
    assert.deepEqual(gate.admit(owner), { admitted: true });
    assert.deepEqual(gate.alerts(), []);
  };
  const held = (cause: SpriteHoldCause) => {
    const result = gate.admit(owner);
    assert.ok(!result.admitted);
    assert.equal(result.cause, cause);
    assert.deepEqual(gate.alerts(), [{ cause, detail: result.detail, since: iso(clock.at) }]);
    assert.deepEqual(gate.admit(owner), result);
    assert.deepEqual(gate.alerts(), []);
  };
  await gate.refresh();
  held("unmeasured");
  assert.equal(gate.status().monthToDateUsd, null);
  mode = "empty";
  await gate.refresh();
  assert.equal(gate.status().hold?.cause, "unmeasured");
  mode = "low";
  await gate.refresh();
  open();
  const pending = ledger.begin(owner);
  held("count");
  ledger.markLive(pending.name);
  assert.equal(gate.status().liveCount, 1);
  ledger.retire(pending.name, iso(clock.at));
  assert.equal(gate.status().hold?.cause, "count");
  assert.deepEqual(gate.alerts(), []);
  ledger.markDeleted(pending.name);
  open();
  const next = ledger.begin(owner);
  held("count");
  ledger.markDeleted(next.name);
  open();
  mode = "limit";
  await gate.refresh();
  held("budget");
  const { hold, ...status } = gate.status();
  assert.equal(hold?.cause, "budget");
  assert.deepEqual(status, { liveCount: 0, maxSprites: 1, monthToDateUsd: 12, monthlyBudgetUsd: 12, partial: true, lastRefresh: iso(initial) });
  const crowding = ledger.begin(owner);
  held("count");
  ledger.markDeleted(crowding.name);
  held("budget");
  mode = "wrong-period";
  await gate.refresh();
  assert.equal(gate.status().hold?.cause, "budget");
  mode = "empty";
  await gate.refresh();
  assert.equal(gate.status().hold?.cause, "budget");
  mode = "low";
  await gate.refresh();
  assert.equal(gate.status().hold?.cause, "budget");
  assert.equal(gate.status().monthToDateUsd, 12);
  assert.deepEqual(gate.alerts(), []);
  gate = new SpriteBudget(config, ledger, api, now);
  await gate.refresh();
  open();
  const reserved = gate.reserve(owner);
  assert.ok(reserved.admitted);
  assert.equal(ledger.get(reserved.record.name)?.state, "creating");
  assert.deepEqual(gate.reserve(owner), { admitted: false, cause: "count", detail: "The host reached its Sprite limit." });
  assert.equal(ledger.records().filter(record => record.state === "creating").length, 1);
  ledger.markDeleted(reserved.record.name);
  gate.alerts();
  open();
  mode = "unavailable";
  clock.at += 29 * 60_000;
  await gate.refresh();
  open();
  assert.equal(gate.status().monthToDateUsd, 11);
  mode = "malformed";
  clock.at += 60_000;
  await gate.refresh();
  held("unmeasured");
  assert.equal(gate.status().lastRefresh, iso(initial));
  mode = "low";
  clock.at = Date.UTC(2026, 10, 30, 23, 59);
  await gate.refresh();
  open();
  clock.at += 2 * 60_000;
  held("unmeasured");
  assert.equal(gate.status().monthToDateUsd, null);
  await gate.refresh();
  open();
});

test("the monthly spend floor survives a host restart and usage replies apply in request order when the clock moves back", async t => {
  const { root, key, config, ledger, clock, now } = fixture(t);
  let cpu = 1800;
  const api = await serve(t, (_req, res, url) => {
    const { start, end } = Object.fromEntries(url.searchParams);
    res.end(JSON.stringify({ start, end, interval: null, partial: true, usage: [{ ...usageBucket, start, end, cpu_time_sec: cpu }] }));
  });
  const first = new SpriteBudget(config, ledger, api, now, sealedSpendFloor(root, key));
  await first.refresh();
  assert.equal(first.admit(owner).admitted, false);
  assert.equal(first.status().monthToDateUsd, 12);
  cpu = 0;
  const restarted = new SpriteBudget(config, ledger, api, now, sealedSpendFloor(root, key));
  await restarted.refresh();
  assert.equal(restarted.status().monthToDateUsd, 12);
  assert.equal(restarted.status().hold?.cause, "budget");
  clock.at = Date.UTC(2026, 11, 3);
  await restarted.refresh();
  assert.equal(restarted.status().monthToDateUsd, 11);
  assert.equal(restarted.admit(owner).admitted, true);
  clock.at -= 60 * 60_000;
  await restarted.refresh();
  assert.equal(restarted.status().lastRefresh, iso(clock.at));
  assert.equal(restarted.admit(owner).admitted, true);
});

test("a partial Sprite breakdown preserves bucket identities and a new budget hold sends one push", async t => {
  const { root, key, config, ledger, now } = fixture(t);
  const api = await serve(t, (_req, res, url) => {
    const { start, end, group_by } = Object.fromEntries(url.searchParams);
    const usage = [{ ...usageBucket, start, end, sprite_ref: group_by === "sprite" ? "default/test-worker" : undefined }];
    res.end(JSON.stringify({ start, end, interval: null, partial: true, usage }));
  });
  const report = await api.usage({ start: "2026-11-01T00:00:00Z", end: iso(initial), groupBySprite: true });
  assert.equal(report.buckets[0].spriteRef, "default/test-worker");
  const gate = new SpriteBudget(config, ledger, api, now);
  await gate.refresh();
  const store = new PushStore(root, key);
  store.add("device", randomBytes(12).toString("hex"), "ios");
  const messages: PushMessage[] = [];
  const notifier = (events: string[]) => new Notifier({ list: async () => [] }, store, async batch => {
    messages.push(...batch);
    return batch.map(() => ({ status: "ok" }));
  }, { events, detail: "minimal", intervalMs: 2000 }, undefined, undefined, undefined, undefined, undefined, undefined, new SpriteAlertFeed(gate));
  await notifier([]).tick();
  assert.equal(messages.length, 0);
  const enabled = notifier(["sprites-hold"]);
  await enabled.tick();
  await enabled.tick();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].title, "Sprite launches paused");
  assert.match(messages[0].body, /monthly Sprite budget.*Running Sprites keep running/);
});

test("budget refresh retries transient 502 and 504 usage errors, keeps write retries off 502/504, and aborts active retry backoff on close", async t => {
  const { config, ledger, now } = fixture(t);
  let attempts = 0;
  let phase: "recover" | "cancel" = "recover";
  const api = await serve(t, (_req, res, url) => {
    attempts += 1;
    const { start, end } = Object.fromEntries(url.searchParams);
    if (phase === "recover") {
      if (attempts === 1) { res.writeHead(502).end(); return; }
      if (attempts === 2) { res.writeHead(504).end(); return; }
      res.end(JSON.stringify({ start, end, interval: null, partial: false, usage: [{ ...usageBucket, start, end, cpu_time_sec: 0 }] }));
      return;
    }
    res.writeHead(502).end();
  });
  const gate = new SpriteBudget(config, ledger, api, now);
  await gate.refresh();
  assert.equal(attempts, 3);
  assert.deepEqual(gate.admit(owner), { admitted: true });
  assert.equal(gate.status().monthToDateUsd, 11);

  let writeAttempts = 0;
  await assert.rejects(
    retrySprite(async () => {
      writeAttempts += 1;
      throw new SpritesHttpError("exec", 502);
    }),
    /HTTP 502/,
  );
  assert.equal(writeAttempts, 1);

  let readAttempts = 0;
  const readValue = await retrySpriteRead(async () => {
    readAttempts += 1;
    if (readAttempts === 1) throw new SpritesHttpError("get", 504);
    return "ok";
  });
  assert.equal(readValue, "ok");
  assert.equal(readAttempts, 2);

  phase = "cancel";
  const beforeCancel = attempts;
  let usageRejected = false;
  const closingApi = new Proxy(api, {
    get(target, prop, receiver) {
      if (prop !== "usage") return Reflect.get(target, prop, receiver);
      return async (input: Parameters<HttpSpritesApi["usage"]>[0]) => {
        try {
          return await target.usage(input);
        } catch (error) {
          usageRejected = true;
          setImmediate(() => closing.close());
          throw error;
        }
      };
    },
  });
  const closing = new SpriteBudget(config, ledger, closingApi, now);
  await closing.refresh();
  assert.equal(usageRejected, true);
  assert.equal(attempts - beforeCancel, 1);
  assert.equal(closing.status().hold?.cause, "unmeasured");

  await closing.refresh();
  assert.equal(attempts - beforeCancel, 1);
});

test("usage parsing preserves nullable recorded and suspend fields and requires complete per-Sprite responses to settle", async t => {
  const windowStart = "2027-01-01T07:48:10.296Z";
  const windowEnd = "2027-01-01T07:58:10.652Z";
  const seenPaths: string[] = [];
  const api = await serve(t, (_req, res, url) => {
    seenPaths.push(url.pathname);
    const { start, end } = Object.fromEntries(url.searchParams);
    if (url.pathname === "/v1/usage/inf-p0-m-suspended") {
      res.end(JSON.stringify({
        start,
        end,
        interval: null,
        partial: false,
        usage: [{
          start,
          end,
          sprite_ref: "default/inf-p0-m-suspended",
          last_recorded_at: "2027-01-01T07:58:07.064Z",
          cpu_time_sec: 0,
          reserved_memory_byte_sec: 0,
          hot_storage_byte_sec: 0,
          storage_byte_sec: 127454378.088,
          suspend_storage_byte_sec: 0,
        }],
      }));
      return;
    }
    if (url.pathname === "/v1/usage/inf-p0-m-control") {
      res.end(JSON.stringify({
        start,
        end,
        interval: null,
        partial: false,
        usage: [{
          start,
          end,
          sprite_ref: "default/inf-p0-m-control",
          last_recorded_at: "2027-01-01T07:58:09.928Z",
          cpu_time_sec: 2.5,
          reserved_memory_byte_sec: 339149890486.272,
          hot_storage_byte_sec: 119453433.676,
          storage_byte_sec: 179754722.34,
          suspend_storage_byte_sec: null,
          image_storage_byte_sec: null,
        }],
      }));
      return;
    }
    res.end(JSON.stringify({
      start,
      end,
      interval: null,
      partial: true,
      usage: [
        {
          start,
          end,
          sprite_ref: "default/inf-p0-m-suspended",
          last_recorded_at: "2027-01-01T07:58:07.064Z",
          cpu_time_sec: 0,
          reserved_memory_byte_sec: 0,
          hot_storage_byte_sec: 0,
          storage_byte_sec: 127454378.088,
          suspend_storage_byte_sec: 0,
        },
        {
          start,
          end,
          sprite_ref: "default/inf-p0-m-unrecorded",
          last_recorded_at: null,
          cpu_time_sec: 0,
          reserved_memory_byte_sec: 0,
          hot_storage_byte_sec: 0,
          storage_byte_sec: 0,
          suspend_storage_byte_sec: 42,
        },
      ],
    }));
  });

  await assert.rejects(
    api.usage({ start: windowStart, end: windowEnd, sprite: "inf-p0-m-suspended", groupBySprite: true }),
    /Cannot combine sprite filter with groupBySprite/,
  );

  const singleSuspended = await api.usage({ start: windowStart, end: windowEnd, sprite: "inf-p0-m-suspended" });
  const singleControl = await api.usage({ start: windowStart, end: windowEnd, sprite: "inf-p0-m-control" });
  const orgPartial = await api.usage({ start: windowStart, end: windowEnd, groupBySprite: true });
  assert.deepEqual(seenPaths, ["/v1/usage/inf-p0-m-suspended", "/v1/usage/inf-p0-m-control", "/v1/usage"]);

  assert.equal(singleSuspended.partial, false);
  assert.equal(singleSuspended.buckets[0].lastRecordedAt, "2027-01-01T07:58:07.064Z");
  assert.equal(singleSuspended.buckets[0].suspendStorageByteSec, 0);
  assert.equal(singleControl.buckets[0].suspendStorageByteSec, undefined);
  assert.equal(singleControl.buckets[0].imageStorageByteSec, undefined);
  assert.equal(orgPartial.buckets[1].lastRecordedAt, undefined);
  assert.equal(orgPartial.buckets[1].suspendStorageByteSec, 42);

  assert.equal(matchesSpriteUsageRef("inf-p0-m-suspended", "inf-p0-m-suspended"), true);
  assert.equal(matchesSpriteUsageRef("default/inf-p0-m-suspended", "inf-p0-m-suspended"), true);
  assert.equal(matchesSpriteUsageRef("org/default/inf-p0-m-suspended", "inf-p0-m-suspended"), true);
  assert.equal(matchesSpriteUsageRef("DEFAULT/INF-P0-M-SUSPENDED", "inf-p0-m-suspended"), true);
  assert.equal(matchesSpriteUsageRef("default/other-inf-p0-m-suspended", "inf-p0-m-suspended"), false);
  assert.equal(matchesSpriteUsageRef("/inf-p0-m-suspended", "inf-p0-m-suspended"), false);
  assert.equal(matchesSpriteUsageRef("default//inf-p0-m-suspended", "inf-p0-m-suspended"), false);
  assert.equal(matchesSpriteUsageRef(undefined, "inf-p0-m-suspended"), false);

  const suspended = summarizeSpriteUsage(singleSuspended, "inf-p0-m-suspended");
  assert.equal(suspended.settled, true);
  assert.equal(suspended.partial, false);
  assert.equal(suspended.matchedBuckets, 1);
  assert.equal(suspended.lastRecordedAt, "2027-01-01T07:58:07.064Z");
  assert.equal(suspended.cpuTimeSec, 0);
  assert.equal(suspended.reservedMemoryByteSec, 0);
  assert.equal(suspended.hotStorageByteSec, 0);
  assert.equal(suspended.suspendStorageByteSec, 0);

  const control = summarizeSpriteUsage(singleControl, "inf-p0-m-control");
  assert.equal(control.settled, true);
  assert.equal(control.cpuTimeSec, 2.5);
  assert.equal(control.suspendStorageByteSec, null);

  const partialEvenIfRecent = summarizeSpriteUsage(orgPartial, "inf-p0-m-suspended");
  assert.equal(partialEvenIfRecent.settled, false);
  assert.equal(partialEvenIfRecent.partial, true);

  const partialNumericSuspend = summarizeSpriteUsage(orgPartial, "inf-p0-m-unrecorded");
  assert.equal(partialNumericSuspend.settled, false);
  assert.equal(partialNumericSuspend.lastRecordedAt, null);
  assert.equal(partialNumericSuspend.suspendStorageByteSec, 42);

  const missingComplete = summarizeSpriteUsage({ ...singleSuspended, buckets: [] }, "inf-p0-m-missing");
  assert.equal(missingComplete.settled, false);
  assert.equal(missingComplete.matchedBuckets, 0);
  assert.equal(missingComplete.suspendStorageByteSec, null);
});

test("the Antigravity token command needs an absolute path and both Antigravity connectors, and connectors stay distinct", () => {
  const base = { tokenPath: "/etc/sprites/token", pricing: { cpuPerHour: 0, ramPerGibHour: 0, hotStoragePerGibHour: 0, coldStoragePerGibHour: 0 } };
  const connectors = { agyCloudCode: "connector-cloud-code", agyUserInfo: "connector-user-info" };
  assert.ok(spritesConfigSchema.safeParse({ ...base, connectors, agyTokenCommand: ["/usr/bin/sudo", "-n"] }).success);
  assert.ok(!spritesConfigSchema.safeParse({ ...base, connectors, agyTokenCommand: ["sudo"] }).success);
  assert.ok(!spritesConfigSchema.safeParse({ ...base, connectors: { agyCloudCode: connectors.agyCloudCode }, agyTokenCommand: ["/usr/bin/sudo"] }).success);
  assert.ok(spritesConfigSchema.safeParse({ ...base, connectors: { agyCloudCode: connectors.agyCloudCode } }).success);
  assert.ok(!spritesConfigSchema.safeParse({ ...base, connectors: { agyCloudCode: connectors.agyCloudCode, agyUserInfo: connectors.agyCloudCode } }).success);
  assert.ok(!spritesConfigSchema.safeParse({ ...base, connectors: { ...connectors, claude: connectors.agyUserInfo } }).success);
  assert.ok(spritesConfigSchema.safeParse({ ...base, connectors: { ...connectors, claude: "connector-claude-code" } }).success);
});

test("an Antigravity alert retries an undelivered push and is dropped once the refresh recovers", async t => {
  const { root, key } = fixture(t);
  const store = new PushStore(root, key);
  store.add("device", randomBytes(12).toString("hex"), "ios");
  let fresh = [{ cause: "sign-in" as const, detail: "Antigravity needs a new sign-in on the host.", since: iso(initial) }];
  let failing = true;
  let deliver = false;
  const sent: PushMessage[][] = [];
  const gate = { alerts: () => [], status: () => ({ hold: null }) } as unknown as SpriteBudget;
  const agy = { alerts: () => { const next = fresh; fresh = []; return next; }, failing: () => failing };
  const notifier = new Notifier({ list: async () => [] }, store, async batch => {
    sent.push(batch);
    return batch.map(() => deliver ? { status: "ok" as const, id: "x" } : { status: "error" as const, message: "network" });
  }, { events: ["sprites-hold"], detail: "minimal", intervalMs: 2000 }, undefined, undefined, undefined, undefined, undefined, undefined,
  new SpriteAlertFeed(gate, agy));
  const clock = notifier as unknown as { monotonic: () => number };
  clock.monotonic = () => 1_000_000;
  await notifier.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0].title, "Antigravity sign-in needed");
  assert.equal(sent[0][0].collapseId, "sprites-agy");
  await notifier.tick();
  assert.equal(sent.length, 1);
  deliver = true;
  clock.monotonic = () => 1_061_000;
  await notifier.tick();
  assert.equal(sent.length, 2);
  clock.monotonic = () => 1_200_000;
  await notifier.tick();
  assert.equal(sent.length, 2);
  deliver = false;
  fresh = [{ cause: "refresh" as const, detail: "Refreshing the Antigravity access token for Sprites is failing.", since: iso(initial) }];
  await notifier.tick();
  assert.equal(sent.length, 3);
  assert.equal(sent[2][0].title, "Antigravity token refresh failing");
  failing = false;
  clock.monotonic = () => 1_400_000;
  await notifier.tick();
  assert.equal(sent.length, 3);
});

test("a Sprite push that one alert delivered leaves the other alert from the same tick queued for retry", async t => {
  const { root, key } = fixture(t);
  const store = new PushStore(root, key);
  store.add("device", randomBytes(12).toString("hex"), "ios");
  const holdAlert = { cause: "budget" as const, detail: "The organization reached its monthly Sprite budget.", since: iso(initial) };
  let holds = [holdAlert];
  let agyAlerts = [{ cause: "refresh" as const, detail: "Refreshing the Antigravity access token for Sprites is failing.", since: iso(initial) }];
  const gate = { alerts: () => { const next = holds; holds = []; return next; }, status: () => ({ hold: holdAlert }) } as unknown as SpriteBudget;
  const agy = { alerts: () => { const next = agyAlerts; agyAlerts = []; return next; }, failing: () => true };
  const sent: PushMessage[][] = [];
  const notifier = new Notifier({ list: async () => [] }, store, async batch => {
    sent.push(batch);
    return batch.map(message => message.collapseId === "sprites-hold" ? { status: "ok" as const, id: "x" } : { status: "error" as const, message: "network" });
  }, { events: ["sprites-hold"], detail: "minimal", intervalMs: 2000 }, undefined, undefined, undefined, undefined, undefined, undefined,
  new SpriteAlertFeed(gate, agy));
  const clock = notifier as unknown as { monotonic: () => number };
  clock.monotonic = () => 1_000_000;
  await notifier.tick();
  assert.deepEqual(sent.map(batch => batch.map(message => message.collapseId)), [["sprites-hold", "sprites-agy"]]);
  clock.monotonic = () => 1_061_000;
  await notifier.tick();
  assert.deepEqual(sent.map(batch => batch.map(message => message.collapseId)), [["sprites-hold", "sprites-agy"], ["sprites-agy"]]);
});

test("the sweep finishes pagination, deletes only labeled generated names it owns, and settles records under an earlier prefix", async t => {
  const { config, clock, now, reopen } = fixture(t);
  const other = reopen("other-");
  const outside = other.begin(owner).name;
  other.retire(outside, iso(initial));
  const foreignCreating = other.begin(owner).name;
  const foreignFlaky = other.begin(owner).name;
  const ledger = reopen();
  const live = ledger.begin(owner).name;
  ledger.markLive(live);
  const creating = ledger.begin(owner).name;
  const missing = ledger.begin(owner).name;
  const resuming = ledger.begin(owner).name;
  const deleted = ledger.begin(owner).name;
  ledger.markDeleted(deleted);
  const due = ledger.begin(owner).name;
  const fails = ledger.begin(owner).name;
  const relabeled = ledger.begin(owner).name;
  const alreadyGone = ledger.begin(owner).name;
  const later = ledger.begin(owner).name;
  clock.at += 6 * 60_000;
  for (const name of [fails, due, alreadyGone, relabeled]) ledger.retire(name, iso(clock.at));
  ledger.retire(later, iso(clock.at + 60_000));
  const recent = ledger.begin(owner).name;
  const orphan = `test-m-${"a".repeat(32)}`, young = `test-c-${"b".repeat(32)}`, overlapping = `test-west-m-${"c".repeat(32)}`;
  const unlabeled = `test-g-${"e".repeat(32)}`;
  const remote = new Map([outside, live, deleted, due, fails, later, relabeled, orphan, young, unlabeled, "test-manual", overlapping, `test-x-${"d".repeat(32)}`, "other-old", creating]
    .map(name => [name, sprite(name, name === young ? clock.at : initial, name === unlabeled ? ["worker"] : [ownerLabel, "worker"])]));
  const deletes: string[] = [];
  const lookups: string[] = [];
  let secondPage = false;
  let complete = false;
  const cursor = "next+/=";
  const api = await serve(t, (req, res, url) => {
    if (req.method === "GET" && url.pathname.startsWith("/v1/sprites/")) {
      const name = url.pathname.slice("/v1/sprites/".length);
      lookups.push(name);
      if (name === foreignFlaky) return void res.writeHead(503).end();
      const found = remote.get(name);
      if (found) res.end(JSON.stringify(found));
      else res.writeHead(404).end();
      return;
    }
    if (req.method === "GET") {
      assert.equal(url.pathname, "/v1/sprites");
      assert.equal(url.searchParams.get("prefix"), "test-");
      assert.ok(Number(url.searchParams.get("max_results")) > 0);
      const next = url.searchParams.get("continuation_token");
      assert.equal(next, secondPage ? cursor : null);
      const rows = [...remote.values()];
      if (secondPage && !complete) {
        res.writeHead(503).end();
      } else {
        const sprites = secondPage ? rows.slice(2) : rows.slice(0, 2);
        res.end(JSON.stringify({ sprites, has_more: !secondPage, next_continuation_token: secondPage ? null : cursor }));
        if (secondPage) remote.get(relabeled)!.labels = ["another-owner"];
      }
      secondPage = !secondPage;
      return;
    }
    assert.equal(req.method, "DELETE");
    const name = url.pathname.slice("/v1/sprites/".length);
    deletes.push(name);
    if (name === fails && deletes.filter(n => n === fails).length === 1) res.writeHead(500).end();
    else res.writeHead(remote.delete(name) ? 204 : 404).end();
  });
  const sweep = new SpriteSweep(config, ledger, api, ownerLabel, now, name => name === resuming);
  await assert.rejects(sweep.sweep(), /503/);
  assert.equal(reopen().get(missing)?.state, "creating");
  assert.deepEqual(deletes, []);
  complete = true;
  await sweep.sweep();
  assert.deepEqual(deletes.sort(), [fails, due, deleted, orphan, outside].sort());
  assert.deepEqual(lookups.filter(name => name.startsWith("other-")).sort(), [foreignCreating, foreignFlaky, outside].sort());
  assert.deepEqual([...remote.keys()].sort(),
    [live, fails, later, relabeled, creating, "other-old", young, unlabeled, "test-manual", overlapping, `test-x-${"d".repeat(32)}`].sort());
  const saved = reopen();
  assert.deepEqual([due, alreadyGone, missing, deleted, outside, foreignCreating].map(name => saved.get(name)?.state), Array(6).fill("deleted"));
  assert.deepEqual([fails, later, relabeled].map(name => saved.get(name)?.state), Array(3).fill("retiring"));
  assert.equal(saved.get(live)?.state, "live");
  assert.deepEqual([recent, creating, resuming, foreignFlaky].map(name => saved.get(name)?.state), Array(4).fill("creating"));
  assert.throws(() => saved.markLive(missing), /no longer pending/);
  const before = deletes.length;
  await sweep.sweep();
  assert.deepEqual(deletes.slice(before), [fails]);
  assert.equal(reopen().get(fails)?.state, "deleted");
});
