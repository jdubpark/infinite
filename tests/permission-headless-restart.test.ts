import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PermissionMeasurements } from "../packages/host/src/evidence/permission-measurements.js";
import { permissionChannelPath } from "../packages/host/src/ipc.js";
import { permissionAgentConfigSchema } from "../packages/host/src/permission-agent-config.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { CLASS_CHECK_MS, DECIDE_MS, channelCall, channelToken, type ChannelRequest } from "../packages/host/src/permission-headless.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { pilotDigest } from "../packages/host/src/permission-replay.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import { createApp } from "../packages/host/src/server.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { fakePipeline } from "./headless-rig.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { workerRig, decides, raise, hostRig } from "./headless-channel-rig.js";

const unavailable = { decision: "deny", reason: requesterNotice("unavailable") };
const refused = (code = "ECONNREFUSED") => Object.assign(new Error("not connected"), { code, syscall: "connect" });

test("a decision requested while the channel is down reaches the restarted host once", async () => {
  const fake = fakePipeline(), h = hostRig(fake.pipeline);
  const attempts: ChannelRequest[] = [];
  const w = workerRig([], {
    sessionId: h.session.id, token: channelToken(h.key, h.session.id), socket: h.channel.primarySocketPath(), now: Date.now,
    call: (socket, request, ms) => { attempts.push(request); return channelCall(socket, request, ms); },
  });
  try {
    await h.channel.listen();
    h.channel.close();
    const answer = raise(w, "make safe-build", { tool_use_id: "toolu_restart" });
    await delay(250);
    await h.channel.listen();
    assert.deepEqual(await answer, { decision: "allow" });
    assert.ok(attempts.length > 1);
    assert.deepEqual(fake.decided.map(request => request.id), [`headless:${h.session.id}:toolu_restart`]);
  } finally { h.channel.close(); h.done(); }
});

test("a call that never connects is retried inside its own deadline and then denied", async () => {
  for (const { ask, retry, deadline } of [
    { ask: (w: ReturnType<typeof workerRig>) => raise(w, "make safe-build"), retry: 4_000, deadline: DECIDE_MS },
    { ask: (w: ReturnType<typeof workerRig>) => w.pre("make safe-build", "toolu_1"), retry: 8_000, deadline: CLASS_CHECK_MS },
  ]) {
    let elapsed = 0;
    const attempts: Array<{ at: number; timeout: number }> = [];
    const w = workerRig([], {
      now: () => elapsed, sleep: async ms => { elapsed += ms; },
      call: async (_socket, _request, timeout) => { attempts.push({ at: elapsed, timeout }); elapsed += 10; throw refused(); },
    });
    assert.deepEqual(await ask(w), unavailable);
    assert.ok(attempts.length > 2);
    assert.equal(attempts.at(-1)!.at, retry);
    for (const { at, timeout } of attempts) assert.equal(timeout, deadline - at);
  }
});

test("a worker that sleeps past the deadline sends nothing afterwards", async () => {
  let elapsed = 0, attempts = 0;
  const w = workerRig([], {
    now: () => elapsed, sleep: async () => { elapsed = CLASS_CHECK_MS; },
    call: async () => { attempts++; throw refused("ENOENT"); },
  });
  assert.deepEqual(await w.pre("make safe-build", "toolu_1"), unavailable);
  assert.equal(attempts, 1);
});

test("a provider that exits while its call waits for the host cancels the call", async () => {
  const w = workerRig([refused("ENOENT")], { sleep: async () => { w.channel.exited(0); } });
  assert.deepEqual(await raise(w, "make safe-build"), unavailable);
  assert.equal(decides(w).length, 1);
});

test("a request that may have reached the host is never sent twice", async () => {
  for (const failure of [
    Object.assign(new Error("reset"), { code: "ECONNRESET", syscall: "read" }),
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  ]) {
    const w = workerRig([failure], { sleep: async () => {} });
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(decides(w).length, 1);
  }
  const h = hostRig(fakePipeline().pipeline), socket = h.channel.primarySocketPath();
  let received = 0, reply = "";
  const server = createServer(peer => peer.once("data", () => { received++; peer.end(reply); }));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const w = workerRig([], { socket, call: channelCall, now: Date.now });
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(received, 1);
    reply = "invalid\n";
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(received, 2);
  } finally { server.close(); h.done(); }
});

test("a call made while the host restarts waits for the reviewer check and reaches its restored run before any team step", { timeout: 60_000 }, async t => {
  const f = schedulerFixture();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-restart-reviewer-")));
  const binaryPath = join(dir, "infinite-nanocode-reviewer"), authFile = join(dir, "login", "reviewer.json"), checked = join(dir, "checked");
  const binary = `#!/bin/sh\nwhile [ ! -e '${checked}' ]; do sleep 0.05; done\necho '{"version":1,"auth":"chatgpt","tools":[]}'\n`;
  writeFileSync(binaryPath, binary, { mode: 0o755 });
  mkdirSync(join(dir, "login"), { mode: 0o700 });
  writeFileSync(authFile, "{}", { mode: 0o600 });
  f.config.agents = { claude: { command: "claude", args: [] } };
  f.config.permissionAgent = permissionAgentConfigSchema.parse({
    light: { id: "light", label: "Light", provider: "claude", model: "haiku", effort: "low" },
    strong: [
      { id: "strong-claude", label: "Strong Claude", provider: "claude", model: "opus", effort: "high" },
      { id: "strong-gpt", label: "Strong GPT", provider: "nanocode", model: "gpt-6.3-astra", effort: "high" },
    ],
    nanocode: { binaryPath, authFile, sha256: createHash("sha256").update(binary).digest("hex") },
  });
  const family = { allowed: 30, rejected: 30, referred: 60, modelReferred: 10, strong: 40, unavailable: 0 };
  t.mock.method(PermissionMeasurements.prototype, "latest", (binding: string) => ({
    id: "pilot", binding, setDigest: pilotDigest(), startedAt: f.run.createdAt, finishedAt: f.run.createdAt, cases: 240,
    missRate: { count: 0, relevant: 180, rate: 0, lower: 0, upper: 0.03 }, pilot: { claude: family, gpt: family }, result: {},
  }));
  new PermissionDelegationService(f.config, f.key, new ProjectGroupService(f.config, f.key))
    .coverProject("fixture", { requestId: randomUUID() }, { deviceId: "owner" });
  const member = f.run.members[0]!, id = member.sessionId, stored = join(f.config.stateDir, "sessions", id);
  mkdirSync(stored, { recursive: true, mode: 0o700 });
  writeSealed(join(stored, "meta.sealed"), f.key, `${id}:meta`, { fingerprint: "fixture", session: {
    id, team: assignment(member), projectId: f.run.projectId, provider: "claude", cwd: member.cwd, title: member.title,
    createdAt: f.run.createdAt, status: "running", contextVersion: 0, context: "", initialPrompt: member.prompt, headless: { channel: true },
  } });
  f.writeTeam();
  const socket = permissionChannelPath(f.config);
  const start = async () => {
    const host = createApp(f.config, f.key);
    host.teams.start = () => {};
    await new Promise<void>(resolve => host.server.listen(0, "127.0.0.1", resolve));
    return async () => {
      const closing = host.closeConnections();
      await new Promise<void>(resolve => host.server.close(() => resolve()));
      await closing;
    };
  };
  let stop: (() => Promise<void>) | undefined;
  try {
    await (await start())();
    writeFileSync(checked, "");
    await delay(500);
    assert.equal(existsSync(socket), false, "a host that stopped during its reviewer check never opens the channel");
    rmSync(checked);
    const w = workerRig([], { sessionId: id, token: channelToken(f.key, id), socket, call: channelCall, now: Date.now });
    const answer = w.pre("cat ~/.ssh/id_ed25519", "toolu_1");
    stop = await start();
    await delay(200);
    assert.equal(existsSync(socket), false, "the channel stays closed until the host knows whether its reviewers work");
    writeFileSync(checked, "");
    assert.equal((await answer).decision, "defer", "the restored run's call waits for the owner");
  } finally {
    writeFileSync(checked, "");
    await stop?.();
    f.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
