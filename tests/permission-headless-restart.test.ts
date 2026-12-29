import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PermissionMeasurements } from "../packages/host/src/evidence/permission-measurements.js";
import { startHookServer } from "../packages/host/src/hooks.js";
import { permissionChannelPath } from "../packages/host/src/ipc.js";
import { permissionAgentConfigSchema } from "../packages/host/src/permission-agent-config.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { CLASS_CHECK_MS, DECIDE_MS, channelCall, channelToken, type ChannelReply, type ChannelRequest } from "../packages/host/src/permission-headless.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { pilotDigest } from "../packages/host/src/permission-replay.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import { createApp } from "../packages/host/src/server.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import type { TeamPermissionDecision } from "../packages/host/src/team-types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { fakePipeline } from "./headless-rig.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { workerRig, decides, raise, hostRig } from "./headless-channel-rig.js";

const unavailable = { decision: "deny", reason: requesterNotice("unavailable") };
const refused = (code = "ECONNREFUSED") => Object.assign(new Error("not connected"), { code, syscall: "connect" });
const issued = { decisionId: randomUUID(), deliveryKey: "d".repeat(64) };
const owner: ChannelReply = { result: "owner", interruptClass: "production-or-staging", rule: "production-deploy", sessionRoot: "/workspace", ...issued };
const allowed: ChannelReply = { result: "allow", acknowledge: true, ...issued };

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

test("a worker that wakes after its retry window sends nothing, though the call's own deadline is still ahead", async () => {
  for (const { ask, wakes } of [
    { ask: (w: ReturnType<typeof workerRig>) => raise(w, "make safe-build"), wakes: 6_000 },
    { ask: (w: ReturnType<typeof workerRig>) => w.pre("make safe-build", "toolu_1"), wakes: 9_000 },
  ]) {
    let elapsed = 0, attempts = 0;
    const w = workerRig([], {
      now: () => elapsed, sleep: async () => { elapsed = wakes; },
      call: async () => { attempts++; throw refused("ENOENT"); },
    });
    assert.deepEqual(await ask(w), unavailable);
    assert.equal(attempts, 1);
  }
});

test("a connection that fails for a lasting reason is tried once", async () => {
  for (const code of ["EACCES", "ENOTDIR", "EINVAL"]) {
    const w = workerRig([refused(code)], { sleep: async () => {} });
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(decides(w).length, 1, code);
  }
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

const sent = (w: ReturnType<typeof workerRig>) => (w.requests as Array<{ op: string; kind?: string }>)
  .filter(request => request.op === "delivery").map(request => request.kind);
async function answered(w: ReturnType<typeof workerRig>, option: number) {
  assert.equal((await w.pre("deploy production", "toolu_1")).decision, "defer");
  assert.equal(w.channel.exited(0), true);
  w.channel.answer({ requestId: "a1", promptId: w.prompts[0]!, option });
}
const production = { session_id: "native-1", tool_name: "Bash", tool_input: { command: "deploy production" }, tool_use_id: "toolu_1" };
const verdicts = [
  { name: "a class call that would wait for the owner", route: "check", replies: [owner], kinds: ["refusal"], last: undefined },
  { name: "an allow", route: "request", replies: [allowed], kinds: ["refusal"], last: undefined },
  { name: "the owner's allow", route: "check", option: 0, replies: [owner], kinds: ["intent", "intent", "refusal"], last: ["retired", "hook-left"] },
  { name: "the owner's refusal", route: "check", option: 1, replies: [owner], kinds: ["intent", "intent", "refusal"], last: ["retired", "hook-left"] },
] as const;

test("a verdict for a hook that left while the worker was stalled is recorded as never returned", async () => {
  const leave = `const { request } = require("node:http");
    request(process.argv[1], { method: "POST", headers: { Authorization: "Bearer hook" } }).on("error", () => {})
      .end(process.argv[2], () => setTimeout(() => process.exit(0), 50));`;
  for (const { name, route, replies, kinds, last, ...rest } of verdicts) {
    const w = workerRig([...replies]);
    if ("option" in rest) await answered(w, rest.option);
    let took!: (answer: Promise<unknown>) => void;
    const answer = new Promise<unknown>(resolve => { took = resolve; });
    const hooks = await startHookServer({ token: "hook", onError() {}, onPayload: (path, body, run) => {
      const reply = path === "permission-check" ? w.channel.check(body, run) : w.channel.request(body, run);
      took(reply);
      return reply;
    } });
    try {
      execFileSync(process.execPath, ["-e", leave, `${hooks.url}/permission-${route}/${w.channel.run}`, JSON.stringify(production)]);
      assert.deepEqual(await answer, unavailable, name);
      await w.channel.drained();
      assert.deepEqual(sent(w), kinds, name);
      const record = w.records.at(-1);
      assert.deepEqual(record && [record.event, record.reason], last, name);
      assert.equal(w.channel.exited(0), false, `${name} leaves nothing for the owner to answer`);
    } finally { hooks.close(); }
  }
});

test("a verdict read after a stall is used while its hook still waits and is recorded as never returned once the hook has given up", async () => {
  for (const { route, waits, left } of [{ route: "check", waits: 12_000, left: 13_000 }, { route: "request", waits: 342_000, left: 343_000 }] as const) {
    for (const stall of [waits, left]) {
      for (const { name, replies, last, ...rest } of verdicts.filter(verdict => verdict.route === route)) {
        if ("option" in rest && rest.option === 1) continue;
        let elapsed = 0, armed = false;
        const queue: ChannelReply[] = [...replies], kinds: string[] = [];
        const w = workerRig([], { now: () => elapsed, call: async (_socket, request) => {
          if (request.op === "delivery") { kinds.push(request.kind); return { result: "recorded" }; }
          if (armed) elapsed += stall;
          return request.op === "resume" ? { result: "ok" } : queue.shift()!;
        } });
        if ("option" in rest) await answered(w, rest.option);
        armed = true;
        const answer = await (route === "check" ? w.check(production) : w.request(production));
        await w.channel.drained();
        if (stall === left) {
          assert.deepEqual([answer, kinds.at(-1)], [unavailable, "refusal"], name);
          assert.deepEqual(w.records.at(-1)?.reason, last?.[1], name);
        } else {
          assert.equal(answer.decision, "option" in rest || route === "request" ? "allow" : "defer", name);
          assert.equal(kinds.at(-1), "option" in rest || route === "request" ? "receipt" : "intent", name);
        }
      }
    }
  }
});

test("the deliveries of one decision reach a restarted host in the order they happened", async () => {
  let up = false, wake!: () => void;
  const woken = new Promise<void>(resolve => { wake = resolve; }), arrived: string[] = [];
  const w = workerRig([], { sleep: () => woken, call: async (_socket, request) => {
    if (request.op === "class") return owner;
    if (request.op === "resume") return { result: "ok" };
    if (!up) throw refused();
    if (request.op === "delivery") arrived.push(request.kind);
    return { result: "recorded" };
  } });
  await answered(w, 0);
  up = true;
  assert.deepEqual(await w.pre("deploy production", "toolu_1"), { decision: "allow" });
  wake();
  await w.channel.drained();
  assert.deepEqual(arrived, ["intent", "intent", "receipt"]);
});

function restartRig(t: TestContext) {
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
  let stop: (() => Promise<void>) | undefined;
  return {
    f, member, socket, checked,
    worker: () => workerRig([], { sessionId: id, token: channelToken(f.key, id), socket, call: channelCall, now: Date.now }),
    stop: async () => { await stop?.(); stop = undefined; },
    start: async (fence?: () => Promise<"invalidated" | "uncertain">) => {
      const host = createApp(f.config, f.key);
      host.teams.start = () => {};
      if (fence) host.manager.invalidateTeamPermission = fence;
      await new Promise<void>(resolve => host.server.listen(0, "127.0.0.1", resolve));
      stop = async () => {
        const closing = host.closeConnections();
        await new Promise<void>(resolve => host.server.close(() => resolve()));
        await closing;
      };
    },
    close: async () => {
      writeFileSync(checked, "");
      await stop?.();
      f.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a call made while the host restarts waits for the reviewer check and reaches its restored run before any team step", { timeout: 60_000 }, async t => {
  const r = restartRig(t);
  try {
    await r.start();
    await r.stop();
    writeFileSync(r.checked, "");
    await delay(500);
    assert.equal(existsSync(r.socket), false, "a host that stopped during its reviewer check never opens the channel");
    rmSync(r.checked);
    const answer = r.worker().pre("cat ~/.ssh/id_ed25519", "toolu_1");
    await r.start();
    await delay(200);
    assert.equal(existsSync(r.socket), false, "the channel stays closed until the host knows whether its reviewers work");
    writeFileSync(r.checked, "");
    assert.equal((await answer).decision, "defer", "the restored run's call waits for the owner");
  } finally { await r.close(); }
});

test("a call of a restored run waits while the host fences an older coordinator answer, and is denied when the fence is not confirmed", { timeout: 90_000 }, async t => {
  const r = restartRig(t), { member } = r;
  const decision: TeamPermissionDecision = {
    id: randomUUID(), revision: 1, policyHash: "a".repeat(64), targetMemberId: member.memberId, targetSessionId: member.sessionId, targetCwd: member.cwd,
    promptId: 1, promptHash: "b".repeat(64), evidenceHash: "c".repeat(64), prompt: { id: 1, kind: "permission", title: "Run a command", options: [] } as never,
    option: 0, expiresAt: r.f.run.createdAt, answerRequestId: randomUUID(), status: "uncertain",
  };
  const unfenced = () => { r.f.run.permissionDecisions = [decision]; r.f.writeTeam({ unfencedAnswers: [decision.id] }); };
  const approved = async (command: string) => {
    const w = r.worker();
    assert.equal((await w.pre(command, "toolu_owner")).decision, "defer");
    assert.equal(w.channel.exited(0), true);
    w.channel.answer({ requestId: "a1", promptId: w.prompts[0]!, option: 0 });
    return { w, resume: () => w.pre(command, "toolu_owner") };
  };
  try {
    writeFileSync(r.checked, "");
    await r.start();
    const first = await approved("cat ~/.ssh/id_ed25519"), second = await approved("cat ~/.ssh/id_rsa");
    await Promise.all([first.w.channel.drained(), second.w.channel.drained()]);
    await r.stop();

    unfenced();
    let fences = 0, confirm!: (result: "invalidated") => void;
    const fence = new Promise<"invalidated">(resolve => { confirm = resolve; });
    await r.start(() => { fences++; return fence; });
    let settled = 0;
    const count = <T>(answer: Promise<T>) => answer.finally(() => { settled++; });
    const calls = [count(first.resume()), count(r.worker().pre("cat ~/.aws/credentials", "toolu_2")), count(raise(r.worker(), "cat ~/.aws/credentials"))] as const;
    await delay(1_000);
    assert.deepEqual([settled, fences], [0, 1], "every call waits for the one fence");
    confirm("invalidated");
    const [resumed, checked, requested] = await Promise.all(calls);
    assert.deepEqual(resumed, { decision: "allow" });
    assert.equal(checked.decision, "defer");
    assert.deepEqual(requested, { decision: "deny", reason: requesterNotice("needs-owner") });
    await r.stop();

    unfenced();
    let tries = 0;
    await r.start(async () => { tries++; await delay(500); return "uncertain"; });
    const refusedCalls = await Promise.all([r.worker().pre("cat ~/.aws/credentials", "toolu_3"), raise(r.worker(), "make build"), second.resume()]);
    assert.deepEqual([refusedCalls, tries], [[unavailable, unavailable, unavailable], 1], "one attempt to fence answers every waiting call");
  } finally { await r.close(); }
});
