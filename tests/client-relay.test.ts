import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClientApi, HttpError } from "../packages/host/src/client-api.js";
import { terminalConnection } from "../packages/host/src/client-transport.js";
import { hashToken } from "../packages/host/src/config.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import { hostEntryArgs, inProcessHost, waitFor } from "./helpers.js";
import { listen, wireProxy } from "./remote-fixture.js";

test("the paired CLI shares a relay channel for session requests and terminal control without replaying writes", { timeout: 60000 }, async t => {
  const machineId = randomUUID(), registration = randomUUID();
  const relay = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registration) }] });
  const origin = await listen(relay.server);
  t.after(() => relay.close());
  const host = await inProcessHost({ configure(config) {
    const tokenFile = join(config.runDir, "..", "registration.key");
    writeFileSync(tokenFile, registration, { mode: 0o600 });
    config.machine = { id: machineId, label: "Test machine" };
    config.remote = { enabled: true, relay: { url: origin, tokenFile } };
  } });
  t.after(() => host.stop());
  const file = join(host.root, "client.json"), keyFile = join(host.root, "device.key");
  writeFileSync(keyFile, host.tokens.owner, { mode: 0o600 });
  const entry = hostEntryArgs("client-entry"), env = { ...process.env, INFINITE_CLIENT_CONFIG: file };
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [...entry, ...args], { env, timeout: 15000 });
  const access = { clientId: randomUUID(), clientSecret: randomUUID() };
  const upgrades: boolean[] = [];
  let httpRequests = 0, launches = 0;
  relay.server.on("request", () => httpRequests++);
  relay.server.on("upgrade", req => {
    if (req.url === "/relay/clients/" + machineId) upgrades.push(
      !req.headers.authorization && req.headers["cf-access-client-id"] === access.clientId &&
      req.headers["cf-access-client-secret"] === access.clientSecret);
  });
  host.server.on("request", req => { if (req.method === "POST" && req.url === "/api/sessions") launches++; });
  const pair = cli("pair", origin, "--machine", machineId, "--token-file", keyFile, "--project", "rehearsal",
    "--access-id", access.clientId, "--access-secret-file", "-");
  pair.child.stdin!.end(access.clientSecret + "\n");
  const { stdout, stderr } = await pair;
  for (const secret of [host.tokens.owner, access.clientSecret]) assert.ok(!(stdout + stderr).includes(secret));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const config = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(config, { origin, token: host.tokens.owner, projectId: "rehearsal", relay: { machineId }, access });
  assert.deepEqual(upgrades, [true]);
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
  t.after(() => api.remote?.close());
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
    (error: HttpError) => error instanceof HttpError && error.code === "delivery-unknown" && /uncertain/i.test(error.message));
  const listed = JSON.parse((await cli("list", "--json")).stdout);
  assert.equal(listed[0].id, requestId);
  assert.deepEqual(JSON.parse((await cli("team", "status", "--json")).stdout), []);
  assert.match((await cli("sync", "--stop")).stdout, /No sync service was running/);
  for (const args of [["evidence", "status"], ["sync"], ["pull"], ["--laptop", "codex"], ["cmux"]]) {
    await assert.rejects(cli(...args), (error: { code: number; stderr: string }) => error.code === 1 && /direct connection/.test(error.stderr));
  }

  for (const mode of ["resume", "monitor"]) {
    const before = upgrades.length;
    const child = spawn(process.execPath, [...entry, mode, requestId], { env, timeout: 15000 });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    try {
      const expected = mode === "resume" ? "Live session connected. Interactive." : "Live session connected. Monitoring";
      await waitFor(async () => output, text => text.includes(expected));
      if (mode === "resume") child.stdin.write("through the relay\r");
      await waitFor(async () => output, text => text.includes("You: through the relay"));
      assert.equal(upgrades.length, before + 1);
      child.stdin.write("\x1d");
      assert.equal((await once(child, "exit"))[0], 0);
    } finally { if (child.exitCode === null) child.kill(); }
  }
  const connection = terminalConnection(proxy.url, config.token, requestId, 0, new AbortController().signal,
    { remote: api.remote, control: true, clientId: api.clientId });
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
  assert.equal(httpRequests, 0);
});
