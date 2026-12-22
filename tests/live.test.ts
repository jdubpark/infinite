import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LiveFeed } from "../packages/host/src/live.js";
import { MAX_EVENTS_BUFFERED_BYTES, MAX_EVENTS_EVENT_BYTES, MAX_EVENTS_STREAMS } from "../packages/remote/src/protocol.js";
import { claimControl, inProcessHost, startHost, waitFor } from "./helpers.js";

const flush = async () => { await new Promise<void>(resolve => setImmediate(resolve)); await new Promise<void>(resolve => setImmediate(resolve)); };

test("the live feed shares topic reads, emits only changed snapshots, and stops when empty", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let sessionsRead = 0, value = 1;
  const source = {
    sessions: async () => { sessionsRead++; return { sessions: [value] }; },
    teams: () => ({ teams: [] }),
    session: async () => ({}),
    events: async () => ({ events: [], cursor: 0, more: false }),
  };
  const feed = new LiveFeed(source, 750), first: unknown[] = [], second: unknown[] = [];
  const stopFirst = feed.subscribe(["sessions"], 0, update => first.push(update.data));
  const stopSecond = feed.subscribe(["sessions"], 0, update => second.push(update.data));
  await flush();
  assert.deepEqual(first, [{ sessions: [1] }]);
  assert.deepEqual(second, [{ sessions: [1] }]);
  assert.equal(sessionsRead, 1, "one initial tick reads the shared topic once for every subscriber");
  t.mock.timers.tick(750);
  await flush();
  assert.equal(first.length, 1, "unchanged snapshots are suppressed");
  value = 2;
  t.mock.timers.tick(750);
  await flush();
  assert.deepEqual(first.at(-1), { sessions: [2] });
  assert.deepEqual(second.at(-1), { sessions: [2] });
  stopFirst(); stopSecond();
  assert.equal(feed.running, false);
  assert.equal(feed.subscriberCount, 0);
  t.mock.timers.reset();
});

test("a current journal subscriber receives its page while an older listener catches up", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const journal = Array.from({ length: 12 }, (_, index) => ({ seq: index + 1, type: "signal" }));
  const source = {
    sessions: async () => ({}),
    teams: () => ({}),
    session: async () => ({ status: "running" }),
    events: async (_id: string, after: number) => {
      const events = journal.filter(event => event.seq > after).slice(0, 2);
      const cursor = events.at(-1)?.seq ?? after;
      return { events, cursor, more: cursor < journal.length };
    },
  };
  const seen = (updates: unknown[]) => updates.flatMap(update => {
    const events = (update as { data: { events: { events: { seq: number }[] } } }).data.events.events;
    return events.map(event => event.seq);
  });
  const feed = new LiveFeed(source, 750), older: unknown[] = [], current: unknown[] = [];
  try {
    feed.subscribe(["session/live"], 0, update => older.push(update));
    await flush();
    assert.deepEqual(seen(older), [1, 2]);

    feed.subscribe(["session/live"], 4, update => current.push(update));
    await flush();
    assert.deepEqual(seen(older), [1, 2, 3, 4]);
    assert.deepEqual(seen(current), [5, 6], "the current listener receives its next journal page while the older cursor remains behind");

    for (let i = 0; i < 4; i++) { t.mock.timers.tick(750); await flush(); }
    assert.deepEqual(seen(older), journal.map(event => event.seq), "the older listener catches up without skipped or duplicated events");
    assert.deepEqual(seen(current), journal.slice(4).map(event => event.seq), "the current listener continues in order without replaying its earlier history");
  } finally { feed.close(); t.mock.timers.reset(); }
});

test("live journal replay shares cursor groups and bounds work with many listeners", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const topics = Array.from({ length: 40 }, (_, index) => `session/live-${index}` as const);
  const pending: (() => void)[] = [], reads: { id: string; after: number }[] = [];
  let active = 0, maxActive = 0;
  const source = {
    sessions: async () => ({}),
    teams: () => ({}),
    session: async () => ({ status: "running" }),
    events: async (id: string, after: number) => {
      reads.push({ id, after });
      active++;
      maxActive = Math.max(maxActive, active);
      return await new Promise<{ events: unknown[]; cursor: number; more: boolean }>(resolve => pending.push(() => {
        active--;
        resolve({ events: [{ seq: after + 1 }], cursor: after + 1, more: false });
      }));
    },
  };
  const feed = new LiveFeed(source, 750);
  const olderEvents = new Map(topics.map(topic => [topic, [] as number[]]));
  const currentEvents = new Map(topics.map(topic => [topic, [] as number[]]));
  const collect = (target: Map<typeof topics[number], number[]>) => (update: { topic: string; data: unknown }) => {
    if (!update.topic.startsWith("session/")) return;
    const events = (update.data as { events: { events: { seq: number }[] } }).events.events;
    target.get(update.topic as typeof topics[number])?.push(...events.map(event => event.seq));
  };
  async function drainTick() {
    const start = reads.length;
    await flush();
    while (pending.length) {
      const batch = pending.splice(0);
      for (const finish of batch) finish();
      await flush();
    }
    const readCount = reads.length - start;
    assert.ok(readCount <= 32, "one tick bounds total journal page reads despite many cursor groups");
    const tickReads = reads.slice(start);
    assert.equal(new Set(tickReads.map(read => `${read.id}:${read.after}`)).size, tickReads.length, "listeners at the same topic and cursor share one page read");
  }
  try {
    feed.subscribe([...topics], 0, collect(olderEvents));
    feed.subscribe([...topics], 1, collect(currentEvents));
    feed.subscribe([...topics], 1, () => {});
    await drainTick();
    assert.deepEqual(currentEvents.get(topics[0]), [2], "a current cursor receives a page in the first bounded tick");
    assert.ok(maxActive <= 4, "journal page reads run with bounded concurrency");
    for (let i = 0; i < 2; i++) { t.mock.timers.tick(750); await drainTick(); }
    assert.deepEqual([...olderEvents.values()], topics.map(() => [1]), "all older cursor groups eventually progress across the bounded rotation");
  } finally { feed.close(); t.mock.timers.reset(); }
});

test("unchanged refetch notifications retry failed REST loads without resending oversized data", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const feed = new LiveFeed({
    sessions: async () => ({ sessions: [{ title: "x".repeat(MAX_EVENTS_EVENT_BYTES) }] }),
    teams: () => ({}), session: async () => ({}), events: async () => ({ events: [], cursor: 0, more: false }),
  });
  const updates: unknown[] = [];
  try {
    feed.subscribe(["sessions"], 0, update => updates.push(update));
    await flush();
    assert.deepEqual(updates, [{ topic: "refetch", data: { topic: "sessions" } }]);
    now = 14999; t.mock.timers.tick(750); await flush();
    assert.equal(updates.length, 1, "unchanged refetches do not run on every feed tick");
    now = 15000; t.mock.timers.tick(750); await flush();
    assert.deepEqual(updates, Array(2).fill({ topic: "refetch", data: { topic: "sessions" } }), "a client whose first REST load failed receives another notification");
  } finally { feed.close(); t.mock.timers.reset(); }
});

test("an unchanged inline session list is sent again once a minute, so a phone's ages keep moving", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const feed = new LiveFeed({
    sessions: async () => ({ sessions: [{ id: "exited", attention: { since: "2026-11-20T00:00:00.000Z" } }] }),
    teams: () => ({ teams: [] }), session: async () => ({}), events: async () => ({ events: [], cursor: 0, more: false }),
  });
  const sent: { at: number; update: unknown }[] = [];
  try {
    feed.subscribe(["sessions", "teams"], 0, update => sent.push({ at: now, update }));
    await flush();
    for (let tick = 0; tick < 81; tick++) { now += 750; t.mock.timers.tick(750); await flush(); }
    assert.deepEqual(sent.map(row => [row.at, (row.update as { topic: string }).topic]), [[0, "sessions"], [0, "teams"], [60_000, "sessions"]],
      "one re-send of the session list at a minute, none sooner, and none for other topics");
    assert.deepEqual(sent[2]!.update, sent[0]!.update, "the re-send is the same inline list");
  } finally { feed.close(); t.mock.timers.reset(); }
});

test("live feed encodes each shared snapshot and cursor group once per tick and passes pre-encoded JSON", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let rev = 1, sessionsToJson = 0, sessionToJson = 0;
  const source = {
    sessions: async () => {
      const current = rev;
      return { sessions: [{ toJSON: () => { sessionsToJson++; return { rev: current }; } }] };
    },
    teams: () => ({}),
    session: async () => {
      const current = rev;
      return { toJSON: () => { sessionToJson++; return { rev: current }; } };
    },
    events: async (_id: string, after: number) => ({ events: [{ seq: after + 1, rev }], cursor: after + 1, more: false }),
  };
  const feed = new LiveFeed(source, 750);
  const first: { update: unknown; json: string }[] = [];
  const second: { update: unknown; json: string }[] = [];
  const third: { update: unknown; json: string }[] = [];
  const fourth: { update: unknown; json: string }[] = [];
  try {
    feed.subscribe(["sessions", "session/shared"], 0, (update, json) => first.push({ update, json }));
    feed.subscribe(["sessions", "session/shared"], 0, (update, json) => second.push({ update, json }));
    feed.subscribe(["session/shared"], 0, (update, json) => third.push({ update, json }));
    feed.subscribe(["session/shared"], 10, (update, json) => fourth.push({ update, json }));
    await flush();
    assert.equal(sessionsToJson, 1, "multiple listeners on sessions serialize once per tick");
    assert.equal(sessionToJson, 2, "multiple listeners on session/shared serialize once per unique cursor group");
    for (const rows of [first, second, third, fourth]) {
      assert.ok(rows.length > 0);
      for (const row of rows) assert.equal(row.json, JSON.stringify(row.update));
    }
    rev = 2;
    sessionsToJson = 0;
    sessionToJson = 0;
    t.mock.timers.tick(750);
    await flush();
    assert.equal(sessionsToJson, 1);
    assert.equal(sessionToJson, 2);
    assert.equal(first.length, 4);
    assert.equal(second.length, 4);
    assert.equal(third.length, 2);
    assert.equal(fourth.length, 2);
    for (const rows of [first, second, third, fourth]) for (const row of rows) assert.equal(row.json, JSON.stringify(row.update));
  } finally { feed.close(); t.mock.timers.reset(); }
});

test("oversized refetch payloads pass pre-encoded refetch JSON and stay latched on subsequent updates", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let payload = { sessions: [{ title: "x".repeat(MAX_EVENTS_EVENT_BYTES) }] };
  const feed = new LiveFeed({
    sessions: async () => payload,
    teams: () => ({}), session: async () => ({}), events: async () => ({ events: [], cursor: 0, more: false }),
  });
  const sent: { update: unknown; json: string }[] = [];
  const expectedJson = JSON.stringify({ topic: "refetch", data: { topic: "sessions" } });
  try {
    feed.subscribe(["sessions"], 0, (update, json) => sent.push({ update, json }));
    await flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.update, { topic: "refetch", data: { topic: "sessions" } });
    assert.equal(sent[0]!.json, expectedJson);
    payload = { sessions: [{ title: "small" }] };
    t.mock.timers.tick(750);
    await flush();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1]!.update, { topic: "refetch", data: { topic: "sessions" } });
    assert.equal(sent[1]!.json, expectedJson);
  } finally { feed.close(); t.mock.timers.reset(); }
});

const buffers = new WeakMap<ReadableStreamDefaultReader<Uint8Array>, string>();
async function readSse(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let text = buffers.get(reader) ?? "";
  for (;;) {
    const boundary = text.indexOf("\n\n");
    if (boundary >= 0) {
      const frame = text.slice(0, boundary), rest = text.slice(boundary + 2);
      if (frame.startsWith("event: update")) { buffers.set(reader, rest); return { update: JSON.parse(frame.split("\n").find(line => line.startsWith("data: "))!.slice(6)), rest }; }
      text = rest;
      continue;
    }
    const next = await reader.read();
    if (next.done) throw new Error("SSE stream closed before an update");
    text += new TextDecoder().decode(next.value);
  }
}

test("HTTP live events require authentication and resume session cursors", { timeout: 45000 }, async () => {
  const host = await inProcessHost();
  let stream: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const denied = await fetch(`${host.origin}/api/events?topics=sessions`);
    assert.equal(denied.status, 401);
    const response = await fetch(`${host.origin}/api/events?topics=sessions`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.equal(response.headers.get("x-accel-buffering"), "no");
    stream = response.body!.getReader();
    const initial = await readSse(stream);
    assert.ok(Array.isArray(initial.update.data.sessions));
    await stream.cancel();

    const created = await host.fetchApi("/sessions", "owner", { requestId: randomUUID(), provider: "demo", projectId: "rehearsal", title: "Live cursor", prompt: "cursor test" });
    const id = created.body.id as string;
    const before = await host.fetchApi(`/sessions/${id}/events?limit=200`);
    const after = before.body.cursor as number;
    const liveResponse = await fetch(`${host.origin}/api/events?topics=session%2F${id}&after=${after}`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
    const reader = liveResponse.body!.getReader();
    const control = await claimControl(host, id, "owner");
    await host.fetchApi(`/sessions/${id}/input`, "owner", { requestId: randomUUID(), text: "cursor wakeup", submit: true }, control.headers);
    const first = await waitFor(async () => readSse(reader), event => (event.update.data.events.events as { seq: number }[]).some(item => item.seq > after), 3000);
    const events = first.update.data.events.events as { seq: number }[];
    assert.ok(events.every(event => event.seq > after));
    const cursor = first.update.data.events.cursor as number;
    await reader.cancel();

    const input = await host.fetchApi(`/sessions/${id}/input`, "owner", { requestId: randomUUID(), text: "while disconnected", submit: true }, control.headers);
    assert.equal(input.status, 200);
    const next = await waitFor(async () => {
      const journal = await host.fetchApi(`/sessions/${id}/events?after=${cursor}&limit=1`);
      return (journal.body.events as { seq: number }[])[0];
    }, event => event !== undefined);
    assert.ok(next && next.seq > cursor);

    const resumed = await fetch(`${host.origin}/api/events?topics=session%2F${id}&after=${cursor}`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
    const resumedReader = resumed.body!.getReader();
    const replay = await readSse(resumedReader);
    const resumedSeqs = (replay.update.data.events.events as { seq: number }[]).map(event => event.seq);
    assert.equal(resumedSeqs[0], next.seq, "resume starts at the first journal event after the cursor");
    assert.ok(resumedSeqs.every(seq => seq > cursor), "resume does not repeat an earlier event");
    await resumedReader.cancel();
  } finally {
    stream?.cancel().catch(() => {});
    await host.stop();
  }
});

test("HTTP live buffer limits include the next frame and report overflow", { timeout: 10000 }, async t => {
  const host = await inProcessHost(), controller = new AbortController();
  let buffered = 0;
  host.server.prependListener("request", (req, res) => {
    if (!req.url?.startsWith("/api/events?")) return;
    Object.defineProperty(res, "writableLength", { get: () => buffered });
    const write = res.write.bind(res);
    t.mock.method(res, "write", (frame: string) => {
      const result = write(frame);
      if (frame.startsWith(": connected")) buffered = MAX_EVENTS_BUFFERED_BYTES - 50;
      return result;
    });
  });
  const deadline = setTimeout(() => controller.abort(), 3000);
  try {
    const response = await fetch(`${host.origin}/api/events?topics=sessions`, {
      headers: { Authorization: `Bearer ${host.tokens.owner}` }, signal: controller.signal,
    });
    const body = await response.text();
    assert.match(body, /event: close\ndata: \{"reason":"buffer-limit"\}/);
    assert.doesNotMatch(body, /event: update/, "the frame that would exceed the cap is never written");
  } finally { clearTimeout(deadline); controller.abort(); await host.stop(); }
});

test("HTTP live stream limits are per paired credential and recover after close", { timeout: 45000 }, async t => {
  const host = await inProcessHost();
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  try {
    const login = await fetch(`${host.origin}/api/login`, { method: "POST", headers: { Origin: host.config.origin, "Content-Type": "application/json" }, body: JSON.stringify({ token: host.tokens.owner }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    async function open(token: string) {
      const response = await fetch(`${host.origin}/api/events?topics=sessions`, { headers: { Authorization: `Bearer ${token}` } });
      if (response.status === 200) {
        const reader = response.body!.getReader(); readers.push(reader); await readSse(reader);
      }
      return response;
    }
    for (let i = 0; i < MAX_EVENTS_STREAMS; i++) assert.equal((await open(host.tokens.owner)).status, 200);
    assert.equal((await fetch(`${host.origin}/api/events?topics=sessions`, { headers: { Cookie: cookie } })).status, 429, "browser cookies share their paired device's quota");
    assert.equal((await open(host.tokens.owner)).status, 429);
    for (let i = 0; i < MAX_EVENTS_STREAMS; i++) assert.equal((await open(host.tokens.controller)).status, 200, "a separate paired credential has its own quota");
    await readers[0].cancel();
    await flush();
    assert.equal((await open(host.tokens.owner)).status, 200, "closing a stream releases its slot");
  } finally {
    await Promise.all(readers.map(reader => reader.cancel().catch(() => {})));
    await host.stop();
  }
});

test("HTTP live streams stop after cookie logout or paired-token revocation", { timeout: 45000 }, async t => {
  const host = await inProcessHost();
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let revision = 0;
  t.mock.method(host.teams, "list", () => [{ title: `Revision ${revision}` }] as ReturnType<typeof host.teams.list>);
  try {
    async function cookieFor(token: string) {
      const login = await fetch(`${host.origin}/api/login`, { method: "POST", headers: { Origin: host.config.origin, "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      assert.equal(login.status, 200);
      return login.headers.get("set-cookie")!.split(";")[0];
    }
    async function open(headers: Record<string, string>) {
      const response = await fetch(`${host.origin}/api/events?topics=teams`, { headers });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader(); readers.push(reader); await readSse(reader); return reader;
    }
    async function expectClosed(reader: ReadableStreamDefaultReader<Uint8Array>) {
      revision++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([reader.read().then(value => value.done), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2500); })]);
        assert.equal(result, true, "revoked stream closes before another live update is delivered");
      } finally { clearTimeout(timer); }
    }
    const cookie = await cookieFor(host.tokens.owner);
    const loggedOut = await open({ Cookie: cookie });
    assert.equal((await fetch(`${host.origin}/api/logout`, { method: "POST", headers: { Origin: host.config.origin, Cookie: cookie } })).status, 200);
    await expectClosed(loggedOut);

    const ownerReader = await open({ Authorization: `Bearer ${host.tokens.owner}` });
    host.config.tokens = host.config.tokens.filter(token => token.id !== "owner");
    await expectClosed(ownerReader);

    const controllerReader = await open({ Authorization: `Bearer ${host.tokens.controller}` });
    host.config.tokens = host.config.tokens.filter(token => token.id !== "controller");
    await expectClosed(controllerReader);

    const deviceCookie = await cookieFor(host.tokens.viewer);
    const deviceReader = await open({ Cookie: deviceCookie });
    host.config.tokens = host.config.tokens.filter(token => token.id !== "viewer");
    await expectClosed(deviceReader);
  } finally {
    await Promise.all(readers.map(reader => reader.cancel().catch(() => {})));
    await host.stop();
  }
});

test("disabled browser sessions reject login, ignore existing cookies, and keep bearer SSE", { timeout: 15000 }, async () => {
  const host = await inProcessHost();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const login = await fetch(`${host.origin}/api/login`, { method: "POST", headers: { Origin: host.config.origin, "Content-Type": "application/json" }, body: JSON.stringify({ token: host.tokens.owner }) });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];

    const openPage = await fetch(host.origin);
    assert.equal(openPage.status, 404);
    assert.match(openPage.headers.get("content-type")!, /text\/html/);
    const openHtml = await openPage.text();
    assert.match(openHtml, /This host has no browser client/);
    assert.match(openHtml, /Do not enter a device key here/);
    assert.doesNotMatch(openHtml, /<script|<form|type=\"password\"/i);

    host.config.browserSessions = false;
    for (const path of ["/api/login", "/api/login/", "/API/LOGIN/"]) {
      const blockedLogin = await fetch(host.origin + path, { method: "POST", headers: { Origin: host.config.origin, "Content-Type": "application/json" }, body: "not-json" });
      assert.equal(blockedLogin.status, 403, `${path} is blocked before parsing the invalid body`);
      assert.deepEqual(await blockedLogin.json(), { code: "browser-sessions-disabled", error: "Browser sign-in is disabled on this instance" });
      assert.equal(blockedLogin.headers.get("set-cookie"), null);
    }

    assert.equal((await fetch(`${host.origin}/api/me`, { headers: { Cookie: cookie } })).status, 401, "a still-live server cookie is ignored when browser sessions are disabled");
    assert.equal((await fetch(`${host.origin}/api/me`, { headers: { Cookie: cookie, Authorization: "Bearer invalid" } })).status, 401, "an invalid bearer cannot fall back to a browser cookie");
    assert.equal((await fetch(`${host.origin}/api/me`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } })).status, 200);

    const page = await fetch(host.origin);
    assert.equal(page.status, 503);
    assert.match(page.headers.get("content-type")!, /text\/html/);
    const html = await page.text();
    assert.match(html, /Browser sign-in is disabled/);
    assert.match(html, /Do not enter a device key here/);
    assert.doesNotMatch(html, /<script|<form|type=\"password\"/i);

    const stream = await fetch(`${host.origin}/api/events?topics=sessions`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
    assert.equal(stream.status, 200);
    reader = stream.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /: connected/);
    const logout = await fetch(`${host.origin}/api/logout`, { method: "POST", headers: { Origin: host.config.origin, Cookie: cookie, Authorization: `Bearer ${host.tokens.owner}` } });
    assert.equal(logout.status, 200);
    assert.equal(logout.headers.get("set-cookie"), null, "disabled browser sessions do not set or clear cookies");
  } finally {
    await reader?.cancel().catch(() => {});
    await host.stop();
  }
});

test("HTTP live heartbeats recheck revoked owner and device credentials and expired cookies", { timeout: 45000 }, async t => {
  const host = await inProcessHost();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const originalNow = Date.now;
  try {
    async function stream(headers: Record<string, string>) {
      const response = await fetch(`${host.origin}/api/events?topics=teams`, { headers });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader(); await readSse(reader); return reader;
    }
    const ownerReader = await stream({ Authorization: `Bearer ${host.tokens.owner}` });
    const heartbeat = ownerReader.read();
    t.mock.timers.tick(15000);
    assert.match(new TextDecoder().decode((await heartbeat).value), /: heartbeat/);
    const ownerWaiting = ownerReader.read();
    host.config.tokens = host.config.tokens.filter(token => token.id !== "owner");
    t.mock.timers.tick(15000);
    assert.equal((await ownerWaiting).done, true, "heartbeat closes a bearer stream after owner-key removal");

    async function login(token: string) {
      const response = await fetch(`${host.origin}/api/login`, { method: "POST", headers: { Origin: host.config.origin, "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      assert.equal(response.status, 200);
      return response.headers.get("set-cookie")!.split(";")[0];
    }
    const deviceCookie = await login(host.tokens.viewer);
    const deviceReader = await stream({ Cookie: deviceCookie });
    const deviceWaiting = deviceReader.read();
    host.config.tokens = host.config.tokens.filter(token => token.id !== "viewer");
    t.mock.timers.tick(15000);
    assert.equal((await deviceWaiting).done, true, "heartbeat closes a cookie stream after viewer-key removal");

    const expiringCookie = await login(host.tokens.controller);
    const expiringReader = await stream({ Cookie: expiringCookie });
    const expiryWaiting = expiringReader.read();
    Date.now = () => originalNow() + 13 * 60 * 60 * 1000;
    t.mock.timers.tick(15000);
    assert.equal((await expiryWaiting).done, true, "heartbeat closes an expired browser-cookie stream");
  } finally {
    Date.now = originalNow;
    t.mock.timers.reset();
    await host.stop();
  }
});

test("a session list change arrives from the host feed without waiting for the old poll interval", { timeout: 45000 }, async () => {
  const host = await startHost();
  try {
    const response = await fetch(`${host.origin}/api/events?topics=sessions`, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
    const reader = response.body!.getReader();
    await readSse(reader);
    const started = Date.now();
    const created = await host.fetchApi("/sessions", "owner", { requestId: randomUUID(), provider: "demo", projectId: "rehearsal", title: "Push proof", prompt: "state change" });
    const received = await waitFor(async () => readSse(reader), event => (event.update.data.sessions as { id: string }[]).some(session => session.id === created.body.id), 4000);
    assert.ok(Date.now() - started < 4000, "the push arrives before the four-second polling interval");
    assert.ok(received.update.data.sessions.some((session: { id: string }) => session.id === created.body.id));
    await reader.cancel();
  } finally { await host.stop(); }
});
