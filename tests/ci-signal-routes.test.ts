import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { acceptServerHello, createCipherChannel, createClientHello, tokenKey } from "@infinite/remote/protocol";
import { WebSocket } from "ws";
import { hashToken } from "../packages/host/src/config.js";
import type { Config } from "../packages/host/src/types.js";
import { startIntakeLinearServer } from "./fixtures/intake-linear-server.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { httpRunner } from "./remote-fixture.js";
import { git } from "./team-fixture.js";

const projectId = "rehearsal";
const path = "/projects/rehearsal/ci-signals";
const signed = "/ci/v1/report";
const repository = "example/rehearsal";
const check = { workflow: "verify", checkName: "test" };
const enrollmentSha256 = "d".repeat(64);
const secret = randomBytes(32);
const credential = (id: string, secretFile: string) => ({ id, secretFile, enrollmentSha256 });

function configure(config: Config) {
  const root = dirname(config.keyFile);
  const file = join(root, "ci.key");
  writeFileSync(file, secret, { mode: 0o600 });
  config.projects[0].source = { mode: "github", repository, baseBranch: "main" };
  config.source = { remoteOverrides: { [projectId]: join(root, "remote.git") } };
  config.ciSignals = { projects: [{ projectId, checks: [check], producers: [credential("worker", file)] }] };
}

function failure(headSha = "a".repeat(40)) {
  return { v: 1, reportId: randomUUID(), projectId, repository, ref: "refs/heads/main", headSha, ...check,
    executionAttempt: 1, conclusion: "failure", failureClass: "check-failed", completedAt: Math.floor(Date.now() / 1000) };
}

function post(origin: string, raw: string, extra: Record<string, string> = {}, sent = raw) {
  const stamp = String(Math.floor(Date.now() / 1000));
  const hash = createHash("sha256").update(raw).digest("hex");
  const signature = createHmac("sha256", secret).update("infinite-ci-v1\nworker\n" + stamp + "\n" + hash).digest("hex");
  return fetch(origin + signed, { method: "POST", body: sent, headers: {
    "Content-Type": "application/json", "X-Infinite-CI-Producer": "worker", "X-Infinite-CI-Timestamp": stamp,
    "X-Infinite-CI-Signature": "v1=" + signature, ...extra,
  } });
}

test("CI routes return 404 when CI signals are off", async t => {
  const host = await inProcessHost();
  t.after(host.stop);
  assert.equal((await post(host.origin, "{}")).status, 404);
  assert.equal((await host.fetchApi(path)).status, 404);
  assert.equal((await host.fetchApi(path, "owner", failure())).status, 404);
  assert.equal((await host.fetchApi(path + "/reset", "owner", {})).status, 404);
});

test("CI reports require a producer signature or a local owner device with the configured trust mode", async t => {
  const linear = await startIntakeLinearServer();
  t.after(() => linear.close());
  const token = randomBytes(32).toString("base64url");
  const host = await inProcessHost({ configure(config) {
    configure(config);
    config.linear = { apiKeyFile: linear.apiKeyFile, endpoint: linear.endpoint };
    config.intake = {
      linear: { teamIds: [linear.teamId], creatorId: linear.ownerId, label: "infinite", admitIssues: false },
      mission: { groupId: projectId, maxSubtasks: 2, maxMinutes: 30 }, maxActive: 1, requireSlackThread: false,
    };
    config.mcp = { port: 0, origin: "https://connector.example.invalid", connectors: [
      { id: "assistant", name: "Assistant", tokenHash: hashToken(token), projectIds: [projectId] },
    ] };
  } });
  t.after(host.stop);
  const raw = JSON.stringify({ ...failure(), enrollmentSha256 });
  const bearer = { Authorization: "Bearer " + host.tokens.owner };
  assert.equal((await fetch(host.origin + signed, { method: "POST", body: raw, headers: bearer })).status, 401);
  assert.equal((await post(host.origin, raw, bearer)).status, 401);
  for (const [route, body] of [[path, undefined], [path, failure()], [path + "/reset", { ...check, requestId: randomUUID() }]] as const) {
    for (const role of ["controller", "viewer"] as const) assert.equal((await host.fetchApi(route, role, body)).status, 403);
    assert.equal((await host.fetchApi(route, null, body, { Authorization: "Bearer " + token })).status, 401);
  }
  const response = await post(host.origin, raw);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: "same-identity" });
  assert.equal((await host.fetchApi(path, "owner", failure())).body.code, "same-identity");
  assert.equal((await host.fetchApi(path)).body.trust, "same-identity-refused");
  assert.deepEqual((await host.fetchApi(path)).body.recent, []);
});

test("startup disables unsafe CI secrets and reports reasons without file paths", async t => {
  const host = await inProcessHost({ configure(config) {
    configure(config);
    const producers = config.ciSignals!.projects[0].producers;
    const file = producers[0].secretFile;
    chmodSync(file, 0o640);
    symlinkSync(file, file + ".link");
    const inside = join(config.projects[0].path, "secret");
    writeFileSync(inside, secret, { mode: 0o600 });
    writeFileSync(file + ".short", randomBytes(31), { mode: 0o600 });
    producers.push(credential("link", file + ".link"), credential("inside", inside), credential("short", file + ".short"));
  } });
  t.after(host.stop);
  const view = await host.fetchApi(path);
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.producers, [
    { id: "worker", ready: false, reason: "secret-permissions" },
    { id: "link", ready: false, reason: "secret-symlink" },
    { id: "inside", ready: false, reason: "secret-workspace-path" },
    { id: "short", ready: false, reason: "secret-too-short" },
  ]);
  assert.equal(JSON.stringify(view.body).includes(host.root), false);
  assert.equal((await post(host.origin, JSON.stringify({ ...failure(), enrollmentSha256 }))).status, 401);
});

test("the signed CI route authenticates raw bytes, enforces 8 KiB and rejects untrusted fields", async t => {
  const host = await inProcessHost({ configure(config) {
    configure(config);
    config.ciSignals!.allowSameIdentity = true;
  } });
  t.after(host.stop);
  const report = { ...failure(), enrollmentSha256 };
  const raw = JSON.stringify(report, null, 2);
  assert.equal((await post(host.origin, raw, {}, raw + "\n")).status, 401);
  assert.equal((await post(host.origin, raw.padEnd(8193))).status, 413);
  const exact = await post(host.origin, raw.padEnd(8192));
  assert.equal(exact.status, 409);
  assert.deepEqual(await exact.json(), { code: "revision-unknown", retryAfterSeconds: 60 });
  for (const patch of [{ runId: "run" }, { runIds: ["run-r", "run-u"] }, { branch: "main" }, { note: "untrusted" }, { failureClass: undefined },
    { conclusion: "success" }, { headSha: "A".repeat(40) }, { executionAttempt: 1001 }, { ref: "refs/heads/../other" },
    { enrollmentSha256: undefined }]) {
    const response = await post(host.origin, JSON.stringify({ ...report, ...patch }));
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { code: "invalid-report" });
  }
  assert.equal((await host.fetchApi(path, "owner", report)).status, 400);
  assert.equal((await host.fetchApi(path, "owner", { ...failure(), projectId: "another" })).status, 400);
  for (const [patch, code] of [[{ enrollmentSha256: "b".repeat(64) }, "enrollment-mismatch"], [{ projectId: "other" }, "project-not-enrolled"],
    [{ repository: "example/other" }, "repository-mismatch"], [{ ref: "refs/heads/next" }, "ref-not-base"], [{ workflow: "other" }, "check-not-allowed"]] as const) {
    const response = await post(host.origin, JSON.stringify({ ...report, ...patch }));
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { code });
  }
  assert.equal((await host.fetchApi(path)).body.recent.length, 1);
});

test("a scanned base failure records once and owner reset retries stay bound to one check", async t => {
  let head = "";
  const other = { ...check, checkName: "lint" };
  const host = await inProcessHost({ configure(config) {
    configure(config);
    const root = dirname(config.keyFile);
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    mkdirSync(source);
    git(source, "init", "-q", "--initial-branch=main");
    git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "Initial");
    head = git(source, "rev-parse", "HEAD");
    git(root, "clone", "-q", "--bare", source, remote);
    git(root, "clone", "-q", remote, config.projects[0].path);
    config.teams = { workspaceDir: join(root, "teams") };
    config.ciSignals!.allowSameIdentity = true;
    config.ciSignals!.maxConsecutive = 1;
    config.ciSignals!.projects[0].checks.push(other);
  } });
  t.after(host.stop);
  const refreshed = await host.fetchApi("/projects/rehearsal/source/refresh", "owner", {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  await waitFor(() => host.fetchApi(path), response => response.body.head === head, 20000);
  const ownerReport = failure(head);
  const raw = JSON.stringify({ ...ownerReport, enrollmentSha256 });
  const recorded = await post(host.origin, raw);
  assert.equal(recorded.status, 200);
  const receipt = await recorded.json() as { outcome: string; signalId: string };
  assert.equal(receipt.outcome, "recorded");
  assert.deepEqual(await (await post(host.origin, raw)).json(), { outcome: "duplicate", signalId: receipt.signalId });
  assert.deepEqual((await host.fetchApi(path, "owner", ownerReport)).body, { outcome: "suppressed", reason: "revision-recorded" });
  const state = (await host.fetchApi(path)).body;
  assert.equal(state.trust, "same-identity-allowed");
  assert.deepEqual(state.checks, [
    { ...check, streak: 1, held: true, lastRecordedAt: state.recent[2].at, lastSignalId: receipt.signalId },
    { ...other, streak: 0, held: false },
  ]);
  assert.deepEqual(state.recent.map((item: { outcome: string }) => item.outcome), ["suppressed", "duplicate", "recorded"]);
  const inbox = (await host.fetchApi("/projects/rehearsal/signals")).body.signals;
  assert.equal(inbox.length, 1);
  assert.deepEqual(inbox[0], { seq: inbox[0].seq, id: receipt.signalId, at: state.recent[2].at, projectId, kind: "ci-failure",
    key: "ci1:" + createHash("sha256").update(["worker", enrollmentSha256, repository, ownerReport.ref, head, check.workflow, check.checkName, "1"].join("\0")).digest("hex"),
    commit: head, branch: "main", ...check });
  const reset = { requestId: randomUUID(), ...other };
  assert.deepEqual((await host.fetchApi(path + "/reset", "owner", reset)).body, { outcome: "cleared" });
  assert.equal((await host.fetchApi(path, "owner", { ...failure(head), ...other })).body.outcome, "recorded");
  const held = (await host.fetchApi(path)).body;
  assert.equal(held.checks[1].held, true);
  const replay = await host.fetchApi(path + "/reset", "owner", reset);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { outcome: "cleared" });
  assert.deepEqual((await host.fetchApi(path)).body, held);
  const conflict = await host.fetchApi(path + "/reset", "owner", { ...reset, ...check });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body, { code: "request-conflict" });
  assert.deepEqual((await host.fetchApi(path)).body, held);
  assert.deepEqual((await host.fetchApi(path + "/reset", "owner", { requestId: randomUUID(), ...check })).body, { outcome: "cleared" });
  assert.equal((await host.fetchApi(path)).body.checks[0].held, false);
});

test("remote access refuses the signed and owner CI paths before forwarding", { timeout: 15000 }, async () => {
  const runner = await httpRunner();
  const socket = new WebSocket(runner.url.replace("http:", "ws:") + "/api/remote");
  try {
    await once(socket, "open");
    const exchange = async (frame: unknown) => {
      const response = once(socket, "message");
      socket.send(JSON.stringify(frame));
      return JSON.parse(String((await response)[0]));
    };
    const key = tokenKey(runner.token);
    const hello = createClientHello(key, "");
    const channel = createCipherChannel(key, hello, acceptServerHello(key, hello, await exchange(hello)), "client");
    const owner = "/api" + path;
    let id = 0;
    for (const [method, url] of [["GET", "/api/me"], ["POST", signed], ["GET", owner], ["POST", owner], ["POST", owner + "/reset"]]) {
      const frame = channel.seal({ type: "request", token: runner.token, id: String(++id), path: url, method });
      const result = channel.open(await exchange(frame)) as { status: number; body: { code?: string } };
      if (url === "/api/me") assert.equal(result.status, 200);
      else {
        assert.equal(result.status, 403);
        assert.equal(result.body.code, "remote-endpoint-denied");
      }
    }
    channel.destroy();
    assert.deepEqual(runner.requests.map(request => request.path), ["/api/me"]);
  } finally { socket.terminate(); runner.close(); }
});
