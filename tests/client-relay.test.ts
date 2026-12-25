import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MAX_RESPONSE_BYTES } from "@infinite/remote/protocol";
import { LiveSyncEngine, type FreshnessState } from "@infinite/tui";
import { createClientApi, HttpError, NoAnswerError, requireDirect } from "../packages/host/src/client-api.js";
import { terminalConnection } from "../packages/host/src/client-transport.js";
import { hashToken } from "../packages/host/src/config.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import { hostEntryArgs, inProcessHost, waitFor } from "./helpers.js";
import { swarmFixture } from "./fixtures/swarm-data";
import { httpRunner, listen, wireProxy } from "./remote-fixture.js";
import { BOARD_ANSWER_KEYS, SENT_WARNING, STALE, branched, entriesOf, hostReply, sleep, strip, teamOf, waitUntil, withScreen, withoutPrompt } from "./swarm-harness.js";

async function testRelay(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cli-relay-")), tokenFile = join(root, "registration.key");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const machineId = randomUUID(), registration = randomUUID();
  writeFileSync(tokenFile, registration, { mode: 0o600 });
  const relay = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registration) }] });
  const origin = await listen(relay.server);
  t.after(() => relay.close());
  const registered = once(relay.server, "upgrade");
  const upgrades: IncomingMessage[] = [];
  const upgradeTimes: number[] = [];
  const hosts: IncomingMessage[] = [];
  let httpRequests = 0;
  relay.server.on("request", () => httpRequests++);
  relay.server.on("upgrade", req => {
    if (req.url === "/relay/hosts/" + machineId && req.headers.authorization === "Bearer " + registration) hosts.push(req);
    else { upgrades.push(req); upgradeTimes.push(performance.now()); }
  });
  const ready = async () => {
    const [host] = await registered;
    assert.ok(host === hosts[0]);
  };
  const dropHostOnNextHello = () => {
    const host = hosts.at(-1)!;
    relay.server.once("upgrade", req => {
      req.socket.prependOnceListener("data", () => host.socket.destroy());
    });
  };
  const closeHellos = () => {
    const drop = (req: IncomingMessage) => { req.socket.prependOnceListener("data", () => req.socket.destroy()); };
    relay.server.on("upgrade", drop);
    return () => { relay.server.off("upgrade", drop); };
  };
  t.after(() => {
    assert.equal(httpRequests, 0);
    for (const req of upgrades) {
      assert.equal(req.url, "/relay/clients/" + machineId);
      assert.ok(!req.headers.authorization);
    }
  });
  return { root, machineId, origin, relay: { url: origin, tokenFile }, ready, upgrades, upgradeTimes, hosts, dropHostOnNextHello, closeHellos };
}

test("the paired CLI shares a relay channel for session requests and terminal control without replaying writes", { timeout: 60000 }, async t => {
  const { machineId, origin, relay, ready, upgrades, upgradeTimes, hosts, dropHostOnNextHello, closeHellos } = await testRelay(t);
  const host = await inProcessHost({ configure(config) {
    config.machine = { id: machineId, label: "Test machine" };
    config.remote = { enabled: true, relay };
  } });
  t.after(() => host.stop());
  await ready();
  const file = join(host.root, "client.json"), keyFile = join(host.root, "device.key");
  writeFileSync(keyFile, host.tokens.owner, { mode: 0o600 });
  const entry = hostEntryArgs("client-entry"), env = { ...process.env, INFINITE_CLIENT_CONFIG: file };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [...entry, ...args], { env, timeout: 15000 });
  const access = { clientId: randomUUID(), clientSecret: randomUUID() };
  let launches = 0;
  host.server.on("request", req => { if (req.method === "POST" && req.url === "/api/sessions") launches++; });
  const pair = cli("pair", origin, "--machine", machineId, "--token-file", keyFile, "--project", "rehearsal",
    "--access-id", access.clientId, "--access-secret-file", "-");
  pair.child.stdin!.end(access.clientSecret + "\n");
  const { stdout, stderr } = await pair;
  for (const secret of [host.tokens.owner, access.clientSecret]) assert.ok(!(stdout + stderr).includes(secret));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const config = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(config, { origin, token: host.tokens.owner, projectId: "rehearsal", relay: { machineId }, access });
  assert.equal(upgrades.length, 1);
  assert.ok(upgrades[0].headers["cf-access-client-id"] === access.clientId);
  assert.ok(upgrades[0].headers["cf-access-client-secret"] === access.clientSecret);
  for (const [url, args, error] of [
    [origin, ["--machine", "invalid"], /UUID/],
    ["http://relay.example.com", ["--machine", machineId], /HTTPS/],
    [origin, ["--machine", machineId, "--access-id", access.clientId], /--access-secret-file/],
    [origin, ["--project", "--machine", machineId], /--machine/],
  ] as const) {
    await assert.rejects(cli("pair", url, "--token-file", keyFile, ...args), (failure: { stderr: string }) => error.test(failure.stderr));
  }
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), config);

  const proxy = await wireProxy(origin);
  t.after(() => proxy.close());
  const api = createClientApi({ ...config, origin: proxy.url });
  const { transport } = api;
  assert.equal(transport.kind, "relay");
  assert.throws(() => requireDirect(transport), /direct connection/);
  t.after(() => transport.remote.close());
  const response = await api.request("/me");
  assert.ok(response instanceof Response);
  assert.equal((await response.json()).role, "owner");
  await assert.rejects(api.json("/sessions", { title: "" }), (error: HttpError) =>
    error instanceof HttpError && error.status === 400 && error.code === "invalid-create" && /Inspect the current state/.test(error.message));
  await assert.rejects(api.request("/projects/rehearsal/sync/blobs", new Uint8Array([1]), undefined, {}, "PUT"), /direct connection/);
  launches = 0;
  const requestId = randomUUID();
  proxy.loseResponse();
  await assert.rejects(api.json("/sessions", { requestId, projectId: "rehearsal", provider: "demo", title: "Relay terminal", prompt: "Relay rehearsal" }),
    (error: unknown) => error instanceof NoAnswerError && !("status" in error) && error.code === "delivery-unknown" && /uncertain/i.test(error.message));
  const listed = JSON.parse((await cli("list", "--json")).stdout);
  assert.equal(listed[0].id, requestId);
  assert.deepEqual(JSON.parse((await cli("team", "status", "--json")).stdout), []);
  const beforeSync = upgrades.length;
  for (const action of ["--stop", "--apply"])
    await assert.rejects(cli("sync", action), (error: { stderr: string }) => /--project ID/.test(error.stderr));
  assert.equal(upgrades.length, beforeSync);
  const stopped = await cli("sync", "--stop", "--project", "selected");
  assert.match(stopped.stdout, /No sync service was running/);
  assert.match(stopped.stderr, /Sync project selected/);
  assert.match((await cli("sync", "--apply", "--project", "rehearsal")).stderr, /Sync project rehearsal/);
  for (const args of [["evidence", "status"], ["sync"], ["pull"], ["--laptop", "codex"]]) {
    await assert.rejects(cli(...args), (error: { code: number; stderr: string }) => error.code === 1 && /direct connection/.test(error.stderr));
  }

  for (const mode of ["resume", "monitor"]) {
    const before = upgrades.length;
    const child = spawn(process.execPath, [...entry, mode, requestId], { env, timeout: 22000 });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    try {
      const expected = mode === "resume" ? "Live session connected. Interactive." : "Live session connected. Monitoring";
      await waitFor(async () => output, text => text.includes(expected));
      if (mode === "resume") child.stdin.write("through the relay\r");
      await waitFor(async () => output, text => text.includes("You: through the relay"));
      assert.equal(upgrades.length, before + 1);
      if (mode === "resume") {
        child.stdin.write("\x1d");
        assert.equal((await once(child, "exit"))[0], 0);
      } else {
        dropHostOnNextHello();
        upgrades.at(-1)!.socket.destroy();
        await waitFor(async () => output, text => text.includes("Reconnected to the same session"));
        assert.equal(hosts.length, 2);
        assert.doesNotMatch(output, /Check the paired device key/);
        const beforeClosures = upgrades.length;
        const reopenHellos = closeHellos();
        upgrades.at(-1)!.socket.destroy();
        try {
          assert.equal((await once(child, "close"))[0], 1, output);
          const attempts = upgradeTimes.slice(beforeClosures);
          assert.equal(attempts.length, 3);
          assert.ok(attempts[1] - attempts[0] >= 1400 && attempts[2] - attempts[1] >= 1400);
          assert.match(output, /authentication three times\. Check the paired device key/);
          assert.match((await cli("sync", "--status")).stdout, /host unreachable/);
        } finally { reopenHellos(); }
      }
    } finally { if (child.exitCode === null) child.kill(); }
  }
  const saved = host.config.tokens;
  const revoked = spawn(process.execPath, [...entry, "monitor", requestId], { env, timeout: 22000 });
  let revokedOutput = "";
  for (const stream of [revoked.stdout, revoked.stderr]) stream.on("data", chunk => { revokedOutput += chunk; });
  try {
    await waitFor(async () => revokedOutput, text => text.includes("Live session connected. Monitoring"));
    const beforeRevocation = upgrades.length;
    host.config.tokens = saved.filter(device => device.role !== "owner");
    assert.equal((await once(revoked, "close"))[0], 1, revokedOutput);
    assert.equal(upgrades.length, beforeRevocation + 1);
    assert.match(revokedOutput, /Terminal access was refused\. Check the paired device key/);
    await assert.rejects(createClientApi(config).json("/missions", { requestId: randomUUID() }), (error: unknown) =>
      error instanceof NoAnswerError && error.code === "device-refused" && !("status" in error));
  } finally { host.config.tokens = saved; if (revoked.exitCode === null) revoked.kill(); }
  const connection = terminalConnection(transport, requestId, 0, new AbortController().signal,
    { control: true, clientId: api.clientId });
  const pages = connection.pages();
  try {
    assert.equal((await pages.next()).done, false);
    await assert.rejects(connection.raw("no lease"), { code: "control-lost" });
    const lease = await connection.control("claim", true);
    assert.ok(lease);
    assert.equal((await connection.control("renew"))?.id, lease.id);
    proxy.loseResponse();
    await assert.rejects(connection.input("unconfirmed draft", randomUUID()), /Input delivery is uncertain/);
    await assert.rejects(async () => { for await (const _ of pages) {} }, /disconnected/);
  } finally { connection.close(); }
  assert.equal((await api.json<{ sessions: unknown[] }>("/sessions")).sessions.length, 1);
  assert.equal(launches, 1);
  for (const text of [host.tokens.owner, "unconfirmed draft", "Relay rehearsal"]) assert.ok(!proxy.frames.join("").includes(text));
  await cli("pair", origin, "--machine", machineId, "--token-file", keyFile);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { origin, token: host.tokens.owner, projectId: "rehearsal", relay: { machineId } });
  await cli("pair", host.origin, "--token-file", keyFile);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { origin: host.origin, token: host.tokens.owner, projectId: "rehearsal" });
});

async function pairedCli(t: TestContext, answer: Parameters<typeof httpRunner>[0]) {
  const registration = await testRelay(t);
  const runner = await httpRunner(answer, registration);
  t.after(() => runner.close());
  await registration.ready();
  const file = join(registration.root, "client.json");
  writeFileSync(file, JSON.stringify({ origin: registration.origin, token: runner.token, relay: { machineId: runner.machineId } }), { mode: 0o600 });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [...hostEntryArgs("client-entry"), "--client-config", file, ...args], { timeout: 15000 });
  return { cli, requests: runner.requests };
}

test("the terminal workbench goes live over the relay, so decisions unlock, and recovers after a dropped channel", { timeout: 60000 }, async t => {
  const { machineId, origin, relay, ready, upgrades } = await testRelay(t);
  const host = await inProcessHost({ configure(config) {
    config.machine = { id: machineId, label: "Test machine" };
    config.remote = { enabled: true, relay };
  } });
  t.after(() => host.stop());
  await ready();
  const api = createClientApi({ origin, token: host.tokens.owner, relay: { machineId } });
  const { transport } = api;
  assert.equal(transport.kind, "relay");
  t.after(() => transport.remote.close());

  const seen: FreshnessState[] = [], topics: string[] = [];
  const engine = new LiveSyncEngine({
    api,
    context: { decisionsVisible: true, boardVisible: false, resourcesVisible: false },
    callbacks: { onFreshness: state => { seen.push(state); }, onSseUpdate: update => { topics.push(update.topic); } },
  });
  t.after(() => engine.stop());
  engine.start();
  await waitFor(async () => topics, list => list.includes("sessions"));
  await waitFor(async () => engine.getFreshness(), state => state.mutationsAllowed);
  assert.deepEqual(seen.filter(state => state.lastError).map(state => state.lastError), []);

  topics.length = 0;
  await api.json("/sessions", { requestId: randomUUID(), projectId: "rehearsal", provider: "demo", title: "Live over relay", prompt: "Relay rehearsal" });
  await waitFor(async () => topics, list => list.includes("sessions"));

  upgrades.at(-1)!.socket.destroy();
  await waitFor(async () => engine.getFreshness(), state => !state.mutationsAllowed);
  topics.length = 0;
  await waitFor(async () => topics, list => list.includes("sessions"));
  await waitFor(async () => engine.getFreshness(), state => state.mutationsAllowed);
  engine.stop();

  for (let index = 0; index < 6; index++) {
    const abort = new AbortController();
    const response = await api.request("/events?topics=sessions", undefined, abort.signal, { Accept: "text/event-stream" }, "GET");
    const reader = response.body!.getReader();
    assert.equal((await reader.read()).done, false);
    abort.abort();
    await assert.rejects(async () => { while (!(await reader.read()).done); });
    await api.request("/me");
  }
});

test("native UI resume requires a direct connection before asking for an owner key", { timeout: 30000 }, async t => {
  const id = randomUUID();
  const { cli, requests } = await pairedCli(t, ({ path }) => path === "/api/me" ? { role: "controller" }
    : { sessions: [{ id, status: "running", runtime: { nativeUi: "codex" } }] });
  await assert.rejects(cli("resume", id), (error: { stderr: string }) => /direct connection/.test(error.stderr));
  assert.deepEqual(requests.map(req => req.path), ["/api/me", "/api/sessions"]);
});

test("a relay denial leaves no pending team mutation that blocks continue", { timeout: 30000 }, async t => {
  const id = randomUUID();
  const { cli, requests } = await pairedCli(t, () => ({ id, revision: 1, status: "blocked", continuable: true }));
  await assert.rejects(cli("team", "reconcile-delivery", id, "Inspect the delivery"), (error: { stderr: string }) => /direct connection/.test(error.stderr));
  const requestId = randomUUID();
  await cli("team", "continue", id, "--request-id", requestId, "--json");
  assert.deepEqual(requests.map(req => req.path), [`/api/teams/${id}`, `/api/teams/${id}`, `/api/teams/${id}/continue`]);
  assert.deepEqual(requests.at(-1)!.body, { requestId, revision: 1 });
});

test("the 30 second relay deadline leaves a concurrent poll on the same channel", { timeout: 15000 }, async t => {
  const registration = await testRelay(t);
  const runner = await httpRunner(undefined, registration);
  t.after(() => runner.close());
  await registration.ready();
  const api = createClientApi({ origin: registration.origin, token: runner.token, relay: { machineId: runner.machineId } });
  const { transport } = api;
  assert.equal(transport.kind, "relay");
  t.after(() => transport.remote.close());
  const deadline = new AbortController(), timeout = AbortSignal.timeout;
  const holdBrief = runner.holdNext();
  const timer = t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 30000 ? deadline.signal : timeout(ms));
  const brief = api.json(`/sessions/${randomUUID()}/summary?after=0`, undefined, undefined, undefined, undefined, 180000);
  timer.mock.restore();
  const releaseBrief = await holdBrief;
  const holdPoll = runner.holdNext();
  const poll = api.json<{ path: string }>("/teams");
  const releasePoll = await holdPoll;
  deadline.abort();
  await assert.rejects(brief, (error: unknown) => error instanceof NoAnswerError && error.code === "aborted" && /timed out/.test(error.message));
  releaseBrief();
  releasePoll();
  assert.equal((await poll).path, "/api/teams");
  await api.json("/me");
  assert.equal(registration.upgrades.length, 1);
});

type Held = { path: string; release: () => void };
async function relayedApi(t: TestContext, answer: Parameters<typeof httpRunner>[0]) {
  const registration = await testRelay(t);
  const runner = await httpRunner(answer, registration);
  t.after(() => runner.close());
  await registration.ready();
  const api = createClientApi({ origin: registration.origin, token: runner.token, relay: { machineId: runner.machineId } });
  const { transport } = api;
  if (transport.kind !== "relay") throw new Error("Expected a relay transport");
  t.after(() => transport.remote.close());
  const flight = { now: 0, peak: 0 };
  const send = transport.remote.request;
  transport.remote.request = ((path, init) => {
    flight.peak = Math.max(flight.peak, ++flight.now);
    return send(path, init).finally(() => { flight.now -= 1; });
  }) as typeof send;
  return { api, flight, requests: runner.requests };
}

test("relayed requests wait in order for one of eight slots, and a request that leaves the queue is never sent", { timeout: 30000 }, async t => {
  const held: Held[] = [];
  const { api, flight, requests } = await relayedApi(t, ({ path }) => new Promise(resolve => { held.push({ path, release: () => resolve({ path }) }); }));
  const timeout = AbortSignal.timeout;
  let deadlines = 0;
  t.mock.method(AbortSignal, "timeout", (ms: number) => { if (ms === 30000) deadlines += 1; return timeout(ms); });
  const leaving = new AbortController();
  const read = (index: number) => `/sessions?n=${index}`, served = (index: number) => `/api${read(index)}`;
  const results = Array.from({ length: 12 }, (_, index) => api
    .json<{ path: string }>(read(index), undefined, index === 9 ? leaving.signal : undefined, undefined, undefined, index === 10 ? 200 : undefined)
    .then(value => value.path, (error: unknown) => error));
  await waitUntil(() => held.length === 8, "eight requests at the host");
  const timedOut = await results[10];
  assert.ok(timedOut instanceof NoAnswerError && timedOut.code === "aborted" && timedOut.message === "Relay request timed out. Request canceled before delivery", String(timedOut));
  leaving.abort();
  const left = await results[9];
  assert.ok(left instanceof NoAnswerError && left.code === "aborted" && left.message === "Request canceled before delivery", String(left));
  assert.deepEqual([held.length, requests.length, flight.now, flight.peak, deadlines], [8, 8, 8, 8, 8], "eight requests are in flight, and the rest wait without a deadline");
  assert.deepEqual(held.map(item => item.path).sort(), Array.from({ length: 8 }, (_, index) => served(index)));
  held[0]!.release();
  await waitUntil(() => held.length === 9, "the first waiting request takes the freed slot");
  held[1]!.release();
  await waitUntil(() => held.length === 10, "the next request still waiting takes the next slot");
  assert.deepEqual([held[8]!.path, held[9]!.path, deadlines, flight.peak], [served(8), served(11), 10, 8], "requests that left the queue are skipped and start no deadline");
  for (const item of held) item.release();
  assert.deepEqual((await Promise.all(results)).filter(value => typeof value === "string"), [0, 1, 2, 3, 4, 5, 6, 7, 8, 11].map(served));
  assert.deepEqual([requests.length, flight.now], [10, 0]);
});

test("a swarm board refresh over the relay answers every read and keeps request slots free for an answer", { timeout: 30000 }, async t => {
  const fixture = branched(withoutPrompt(swarmFixture(Date.now())));
  const team = teamOf(fixture, "fix-login");
  const posts = entriesOf(team).map(entry => ({ ...entry, entryId: randomUUID() }));
  const teamPath = `/api/teams/${team.id}`, answerPath = `${teamPath}/decisions/${team.decisions[0]!.id}/answer`;
  const firstReads = ["/api/goals", "/api/me", "/api/missions", "/api/routines", "/api/sessions", "/api/teams?view=list"];
  const held: Held[] = [];
  let hold = false, oversized = false;
  const { api, flight, requests } = await relayedApi(t, ({ path }) => {
    const reply = () => {
      if (path !== answerPath) return hostReply(fixture, path.slice(4), () => posts);
      if (!oversized) return {};
      oversized = false;
      return { value: "x".repeat(MAX_RESPONSE_BYTES) };
    };
    return hold ? new Promise(resolve => { held.push({ path, release: () => resolve(reply()) }); }) : reply();
  });
  await withScreen(api as never, { teamId: team.id, pollIntervalMs: 60000 }, async ({ raw, latest, press, screen }) => {
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3") && latest().includes(`Summary: Body of ${posts[2]!.entryId}.`) && latest().includes(BOARD_ANSWER_KEYS),
      "the board with its posts, the latest message and the answer key");
    const served = requests.map(request => request.path);
    for (const path of [...firstReads, "/api/machine/resources", "/api/decision-queue", teamPath, `${teamPath}/entries?limit=100`, `${teamPath}/entries/${posts[2]!.entryId}`])
      assert.ok(served.includes(path), `the host served ${path}`);
    assert.ok(flight.peak <= 6, `a refresh keeps at most six reads in flight, and this one had ${flight.peak}`);

    hold = true;
    press("\x1b[A");
    await waitUntil(() => held.length === 6, "six refresh reads at the host");
    await sleep(100);
    assert.deepEqual([held.map(item => item.path).sort(), flight.now], [firstReads, 6], "the other refresh reads wait for a refresh slot");
    press("a");
    press("Ship");
    press("\r");
    await waitUntil(() => held.length === 7, "the answer's check at the host while the refresh is held");
    assert.equal(held[6]!.path, teamPath);
    held[6]!.release();
    await waitUntil(() => held.length === 8, "the answer at the host while the refresh is held");
    assert.deepEqual([held[7]!.path, flight.now], [answerPath, 7]);
    held[7]!.release();
    await waitUntil(() => latest().includes("Answer submitted."), "the answer confirmed before the refresh finishes");
    assert.equal(held.length, 8);
    hold = false;
    for (const item of held) item.release();
    await waitUntil(() => latest().includes("> #2") && latest().includes(`Body of ${posts[1]!.entryId}.`), "the held refresh completes with the selected post's message");

    oversized = true;
    press("a");
    press("Hold");
    press("\r");
    await waitUntil(() => latest().includes("Answer not confirmed: Host returned HTTP 413 (response-too-large)") && latest().includes("enter retry the same answer · esc stop"),
      "a reply too large for the relay leaves the answer unconfirmed");
    assert.ok(!latest().includes(STALE));
    press("\r");
    await waitUntil(() => latest().includes("Answer submitted.") && !latest().includes("Answer not confirmed"), "the retry confirmed");
    const sent = requests.filter(request => request.path === answerPath).map(request => request.body as { requestId: string; text: string });
    assert.deepEqual(sent.map(item => item.text), ["Ship", "Hold", "Hold"]);
    assert.ok(sent[2]!.requestId === sent[1]!.requestId && sent[1]!.requestId !== sent[0]!.requestId, "the retry reuses the request ID of the unconfirmed answer");
    press("q");
    assert.equal(await screen, undefined);
    assert.ok(!raw.some(chunk => chunk === SENT_WARNING || strip(chunk).includes("Update failed")), "no read failed and no answer stayed unconfirmed");
  });
  assert.equal(flight.peak, 7, "six refresh reads and one answer request were the most in flight");
});
