import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hashToken } from "../packages/host/src/config.js";
import { PermissionMeasurements } from "../packages/host/src/evidence/permission-measurements.js";
import { startHookServer } from "../packages/host/src/hooks.js";
import { permissionChannelPath } from "../packages/host/src/ipc.js";
import { permissionAgentConfigSchema } from "../packages/host/src/permission-agent-config.js";
import type { PermissionAgentServices } from "../packages/host/src/permission-agent-types.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { CLASS_CHECK_MS, DECIDE_MS, channelCall, channelToken, deferredCallOpen, type ChannelReply, type ChannelRequest } from "../packages/host/src/permission-headless.js";
import { INTERRUPT_CLASSES, requesterNotice } from "../packages/host/src/permission-policy.js";
import { pilotDigest } from "../packages/host/src/permission-replay.js";
import { ProjectGroupService } from "../packages/host/src/project-groups.js";
import { createApp } from "../packages/host/src/server.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import type { TeamPermissionDecision } from "../packages/host/src/team-types.js";
import type { Session } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { fakePipeline } from "./headless-rig.js";
import { apiClient, waitFor } from "./helpers.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { bash, workerRig, decides, raise, hostRig } from "./headless-channel-rig.js";

type Worker = ReturnType<typeof workerRig>;
const unavailable = { decision: "deny", reason: requesterNotice("unavailable") };
const failed = (code: string, syscall?: string) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });
const issued = { decisionId: randomUUID(), deliveryKey: "d".repeat(64) };
const owner: ChannelReply = { result: "owner", interruptClass: "production-or-staging", rule: "production-deploy", sessionRoot: "/workspace", ...issued };
const allowed: ChannelReply = { result: "allow", acknowledge: true, ...issued };
const production = { session_id: "native-1", tool_name: "Bash", tool_input: { command: "deploy production" }, tool_use_id: "toolu_1" };
const sent = (w: Worker) => (w.requests as Array<{ op: string; kind?: string }>).filter(request => request.op === "delivery").map(request => request.kind);
async function answered(w: Worker, option = 0) {
  assert.equal((await w.check(production)).decision, "defer");
  assert.equal(w.channel.exited(0), true);
  w.channel.answer({ requestId: "a1", promptId: w.prompts[0]!, option });
}

test("a decision requested while the channel is down reaches the restarted host once", async () => {
  const fake = fakePipeline(), h = hostRig(fake.pipeline);
  let attempts = 0;
  const w = workerRig([], {
    sessionId: h.session.id, token: channelToken(h.key, h.session.id), socket: h.channel.primarySocketPath(), now: Date.now,
    call: (socket, request, ms) => { attempts++; return channelCall(socket, request, ms); },
  });
  try {
    await h.channel.listen();
    h.channel.close();
    const answer = raise(w, "make safe-build", { tool_use_id: "toolu_restart" });
    await delay(250);
    await h.channel.listen();
    assert.deepEqual(await answer, { decision: "allow" });
    assert.ok(attempts > 1);
    assert.deepEqual(fake.decided.map(request => request.id), [`headless:${h.session.id}:toolu_restart`]);
  } finally { h.channel.close(); h.done(); }
});

test("a call is asked again for at most 4 s while the host is away or not ready, and is then denied", async () => {
  for (const away of [true, false]) for (const op of ["decide", "class", "resume"] as const) {
    let elapsed = 0;
    const attempts: Array<{ at: number; timeout: number }> = [];
    const w = workerRig([], { now: () => elapsed, sleep: async ms => { elapsed += ms; }, call: async (_socket, request, timeout) => {
      if (request.op === "delivery") return { result: "recorded" };
      if (request.op !== op) return owner;
      attempts.push({ at: elapsed, timeout });
      elapsed += 10;
      if (away) throw failed("ECONNREFUSED", "connect");
      return { result: "not-ready" };
    } });
    if (op === "resume") await answered(w);
    assert.deepEqual(await (op === "decide" ? w.request(production) : w.check(production)), unavailable);
    assert.equal(attempts.at(-1)!.at, 3_900, `${op}: the last attempt uses the rest of the window`);
    for (const { at, timeout } of attempts) assert.equal(timeout, (op === "decide" ? DECIDE_MS : CLASS_CHECK_MS) - at);
    assert.equal(w.records.at(-1)?.decision, op === "resume" ? "withheld" : undefined);
  }
});

test("a host that is not ready leaves the owner's answer unused, and the confirmed answer is used once", async () => {
  const replies: ChannelReply[] = [{ result: "not-ready" }, { result: "not-ready" }, { result: "ok" }];
  const w = workerRig([], { sleep: async () => {
    assert.equal(w.records.at(-1)?.event, "answer");
    assert.equal((await w.check(production)).decision, "deny", "a second hook cannot take the answer meanwhile");
  }, call: async (_socket, request) => request.op === "class" ? owner : request.op === "resume" ? replies.shift()! : { result: "recorded" } });
  await answered(w);
  assert.deepEqual(await w.check(production), { decision: "allow" });
  assert.deepEqual(w.records.at(-1), { event: "delivered", callId: "toolu_1", decision: "allow" });
  assert.deepEqual(await w.check(production), { decision: "deny", reason: requesterNotice("needs-owner") });
  assert.equal(replies.length, 0);
});

test("a request is sent once when it may have reached the host, cannot connect at all, or is overtaken by a stall or an exit", async () => {
  for (const [failure, wake] of [
    [failed("ECONNRESET", "read")], [failed("ENOENT")], [failed("EACCES", "connect")],
    [failed("ENOENT", "connect"), "late"], [failed("ENOENT", "connect"), "late in the hook check"], [failed("ENOENT", "connect"), "exited"],
  ] as Array<[Error, string?]>) {
    let elapsed = 0;
    const w = workerRig([failure], { now: () => elapsed, sleep: async () => {
      if (wake === "late") elapsed = 4_500;
      if (wake === "late in the hook check") setImmediate(() => { elapsed = 4_500; });
      if (wake === "exited") w.channel.exited(0);
    } });
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(decides(w).length, 1, `${failure.message} ${wake}`);
  }
  const h = hostRig(fakePipeline().pipeline), socket = h.channel.primarySocketPath();
  let received = 0, reply = "";
  const server = createServer(peer => peer.once("data", () => { received++; peer.end(reply); }));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const w = workerRig([], { socket, call: channelCall, now: Date.now });
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    reply = "invalid\n";
    assert.deepEqual(await raise(w, "make safe-build"), unavailable);
    assert.equal(received, 2);
  } finally { server.close(); h.done(); }
});

test("a retry stops once another call waits for the owner, and nothing permissive decided meanwhile is returned", async () => {
  const w: Worker = workerRig([failed("ECONNREFUSED", "connect"), owner, allowed], {
    sleep: async () => { assert.equal((await w.check(production)).decision, "defer"); },
  });
  assert.deepEqual(await raise(w, "make safe-build"), unavailable);
  assert.deepEqual([decides(w).length, w.channel.exited(0)], [1, true]);
  for (const [route, reply] of [["request", allowed], ["request", { result: "not-served" }], ["check", { result: "none" }], ["resume", { result: "ok" }]] as Array<[string, ChannelReply]>) {
    const late = Promise.withResolvers<ChannelReply>(), r = workerRig(route === "resume" ? [owner, owner] : [late.promise, owner]);
    r.answerResume(late.promise);
    if (route === "resume") await answered(r);
    const answer = route === "request" ? raise(r, "make safe-build") : route === "check" ? r.pre("ls", "toolu_0") : r.check(production);
    assert.equal((await r.pre("deploy staging", "toolu_2")).decision, "defer");
    late.resolve(reply);
    assert.deepEqual(await answer, route === "resume" ? { decision: "allow" } : unavailable, `${route}: only the owner's own allow is still returned`);
    assert.equal(sent(r).at(-1), reply === allowed ? "refusal" : route === "resume" ? "receipt" : "intent", route);
  }
});

test("an owner's allow is not recorded as delivered when the session's status cannot be written", async () => {
  let full = false;
  const w = workerRig([owner], { publish: () => { if (full) throw failed("ENOSPC", "write"); } });
  await answered(w);
  full = true;
  await assert.rejects(w.check(production), /ENOSPC/);
  assert.deepEqual([w.records.at(-1)?.event, sent(w)], ["answer", ["intent", "intent"]]);
  assert.equal(deferredCallOpen(() => ({ events: w.records.map(data => ({ data: { permissionChannel: data } })) as never, cursor: 0, more: false })), true);
  assert.deepEqual(await w.check(production), { decision: "deny", reason: requesterNotice("needs-owner") });
});

test("while the agent is not ready an ordinary call goes on at once, and a class call or a call the provider asks about is denied after the attempts", async () => {
  const h = hostRig(fakePipeline({ serves: () => ({ served: false, reason: "not-ready" }) }).pipeline);
  let waited = 0;
  const w = workerRig([], { sessionId: h.session.id, token: channelToken(h.key, h.session.id), now: () => waited,
    sleep: async ms => { waited += ms; }, call: (_socket, request) => h.channel.handle(request) });
  try {
    assert.deepEqual([await w.pre("ls", "toolu_0"), waited], [{ decision: "none" }, 0]);
    assert.deepEqual([await w.pre("deploy production", "toolu_1"), waited], [unavailable, 3_900]);
    assert.deepEqual([await raise(w, "make safe-build"), waited], [unavailable, 7_800]);
  } finally { h.done(); }
});

test("a call that arrives under a halt while the agent is not ready is denied at once, and a release during the backoff changes nothing", async () => {
  for (const op of ["decide", "class"]) for (const unreadable of [false, true]) {
    let clear = false;
    const asked: string[] = [], fake = fakePipeline({
      serves: () => clear ? { served: true } : { served: false, reason: "not-ready" },
      halted: () => { if (!clear && unreadable) throw new Error("unreadable"); return !clear; },
    });
    const h = hostRig(fake.pipeline), w = workerRig([], { sessionId: h.session.id, token: channelToken(h.key, h.session.id),
      sleep: async () => { clear = true; }, call: (_socket, request) => { asked.push(request.op); return h.channel.handle(request); } });
    try {
      assert.deepEqual(await w.pre("ls", "toolu_0"), { decision: "none" });
      assert.deepEqual(await h.ask({ op: "resume", call: bash("deploy production"), sessionRoot: h.session.cwd }), { result: "withheld", reason: "halted" });
      assert.deepEqual(await (op === "decide" ? raise(w, "make safe-build") : w.pre("deploy production", "toolu_1")), unavailable);
      assert.deepEqual([asked, fake.decided.length], [["class", op], 0], "nothing is sent again");
    } finally { h.done(); }
  }
});

test("an agent that is not ready decides no call of an admitted session, and only a project without delegation is left to the provider", async () => {
  const unserved = (reason: "not-ready" | "not-covered") => ({
    serves: () => ({ served: false as const, reason }), decide: async () => ({ kind: "not-served" as const, reason }),
  });
  const team = { runId: "run-1", memberId: "member-1", revision: 1, role: "implementer" } as NonNullable<Session["team"]>;
  const closed = { team, teamLive: () => false, teamTask: () => undefined, delivery: { active: () => false } as unknown as PermissionAgentServices["delivery"] };
  const core = { classify: (request, classes) => {
    assert.deepEqual(classes, INTERRUPT_CLASSES);
    return fakePipeline().pipeline.classOf(request);
  } } as Partial<PermissionAgentServices["core"]> as PermissionAgentServices["core"];
  for (const [pipeline, result, resume, ordinary, extra] of [
    [undefined, "not-ready", "not-ready", "not-ready"],
    [undefined, "not-ready", "not-ready", "none", { core }],
    [fakePipeline({ serves: unserved("not-ready").serves }).pipeline, "not-ready", "not-ready", "none"],
    [fakePipeline().pipeline, "not-ready", "not-ready", "none", closed],
    [fakePipeline({ decide: unserved("not-ready").decide }).pipeline, "not-ready", "withheld", "none"],
    [fakePipeline({ decide: unserved("not-covered").decide }).pipeline, "not-served", "withheld", "none"],
    [fakePipeline(unserved("not-covered")).pipeline, "not-served", "withheld", "not-served", closed],
  ] as Array<[PermissionAgentServices["pipeline"], string, string, string, Parameters<typeof hostRig>[2]?]>) {
    const h = hostRig(pipeline, { channel: true }, extra), call = bash("deploy production");
    try {
      assert.deepEqual(await h.ask({ op: "class", call: bash("ls") }), { result: ordinary });
      assert.deepEqual(await h.ask({ op: "class", call }), { result });
      assert.deepEqual(await h.ask({ op: "decide", call, requestId: `headless:${h.session.id}:toolu_1` }), { result });
      assert.equal((await h.ask({ op: "resume", call, sessionRoot: h.session.cwd })).result, resume);
    } finally { h.done(); }
  }
});

test("a delivery that finds no host is not sent again, so it cannot arrive after a newer one", async () => {
  const w = workerRig([], { now: Date.now, call: async (_socket, request) => {
    w.requests.push(request);
    if (request.op === "delivery") throw failed("ECONNREFUSED", "connect");
    return allowed;
  } });
  assert.deepEqual(await w.request(production), { decision: "allow" });
  await delay(250);
  assert.deepEqual(sent(w), ["receipt"]);
});

test("a verdict for a hook that left while the worker was stalled is recorded as never returned", async () => {
  const leave = `const { request } = require("node:http");
    request(process.argv[1], { method: "POST", headers: { Authorization: "Bearer hook" } }).on("error", () => {})
      .end(process.argv[2], () => setTimeout(() => process.exit(0), 50));`;
  for (const { route, reply, option } of [
    { route: "check", reply: owner }, { route: "request", reply: allowed }, { route: "check", reply: owner, option: 0 }, { route: "check", reply: owner, option: 1 },
    { route: "request", reply: failed("ECONNREFUSED", "connect") },
  ]) {
    const w = workerRig([reply]), name = `${route} ${option}`;
    if (option !== undefined) await answered(w, option);
    const answer = Promise.withResolvers<unknown>();
    const hooks = await startHookServer({ token: "hook", onError() {}, onPayload: (path, body, run) => {
      const verdict = path === "permission-check" ? w.channel.check(body, run) : w.channel.request(body, run);
      answer.resolve(verdict);
      return verdict;
    } });
    try {
      execFileSync(process.execPath, ["-e", leave, `${hooks.url}/permission-${route}/${w.channel.run}`, JSON.stringify(production)]);
      assert.deepEqual(await answer.promise, unavailable, name);
      assert.deepEqual(sent(w), reply instanceof Error ? [] : option === undefined ? ["refusal"] : ["intent", "intent", "refusal"], name);
      assert.equal(decides(w).length, route === "request" ? 1 : 0, "a hook that left is not asked for again");
      assert.equal(w.records.at(-1)?.reason, option === undefined ? undefined : "hook-left", name);
      assert.equal(w.channel.exited(0), false, `${name} leaves nothing for the owner to answer`);
    } finally { hooks.close(); }
  }
});

test("a verdict read after a stall counts only while its hook can still be waiting", async () => {
  for (const [route, limit] of [["check", 13_000], ["request", 343_000]] as const) for (const left of [false, true]) {
    let elapsed = 0;
    const w = workerRig([], { now: () => elapsed, call: async (_socket, request) => {
      w.requests.push(request);
      if (request.op === "delivery") return { result: "recorded" };
      elapsed += left ? limit : limit - 1;
      return route === "check" ? owner : allowed;
    } });
    const { decision } = await (route === "check" ? w.check(production) : w.request(production));
    assert.deepEqual([decision, sent(w)], left ? ["deny", ["refusal"]] : route === "check" ? ["defer", ["intent"]] : ["allow", ["receipt"]]);
  }
});

function restartRig(t: TestContext) {
  const f = schedulerFixture(), token = randomUUID();
  f.config.tokens = [{ id: "owner", label: "Owner", role: "owner", hash: hashToken(token) }];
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
  const decision: TeamPermissionDecision = {
    id: randomUUID(), revision: 1, policyHash: "a".repeat(64), targetMemberId: member.memberId, targetSessionId: id, targetCwd: member.cwd,
    promptId: 1, promptHash: "b".repeat(64), evidenceHash: "c".repeat(64), prompt: { id: 1, kind: "permission", title: "Run a command", options: [] } as never,
    option: 0, expiresAt: f.run.createdAt, answerRequestId: randomUUID(), status: "uncertain",
  };
  let stop: (() => Promise<void>) | undefined;
  return {
    f, socket, checked,
    worker: () => workerRig([], { sessionId: id, token: channelToken(f.key, id), socket, call: channelCall, now: Date.now }),
    refused: async (command: string) => {
      for (const [result, extra] of [["not-ready", { op: "class" }], ["not-ready", { op: "resume", sessionRoot: member.cwd }], ["none", { op: "class", call: bash("ls") }]] as const)
        assert.deepEqual(await channelCall(socket, { v: 1, sessionId: id, token: channelToken(f.key, id), call: bash(command), ...extra } as ChannelRequest, 1_000), { result });
    },
    unfenced: () => { f.run.permissionDecisions = [decision]; f.writeTeam({ unfencedAnswers: [decision.id] }); },
    api: async (path: string, body?: object) => {
      const reply = await apiClient(`http://127.0.0.1:${f.config.port}`, { owner: token, controller: token, viewer: token })(path, "owner", body);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return reply.body;
    },
    stop: async () => { await stop?.(); stop = undefined; },
    start: async (fence?: () => Promise<"invalidated" | "uncertain">) => {
      const host = createApp(f.config, f.key);
      host.teams.start = () => {};
      if (fence) host.manager.invalidateTeamPermission = fence;
      await new Promise<void>(resolve => host.server.listen(0, "127.0.0.1", resolve));
      f.config.port = (host.server.address() as AddressInfo).port;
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

test("a call made while the host restarts is not taken before the reviewer check ends, and then reaches its restored run", { timeout: 60_000 }, async t => {
  const r = restartRig(t);
  try {
    const answer = r.worker().pre("cat ~/.ssh/id_ed25519", "toolu_1");
    await r.start();
    await waitFor(async () => existsSync(r.socket), open => open);
    await r.refused("cat ~/.ssh/id_ed25519");
    writeFileSync(r.checked, "");
    assert.equal((await answer).decision, "defer", "the restored run's call waits for the owner");
  } finally { await r.close(); }
});

test("a call whose paths are too long to read is denied, and the host takes the next call", { timeout: 60_000 }, async t => {
  const r = restartRig(t), long = `cd /srv/${"a/".repeat(2_000)}\ncat ${Array.from({ length: 400 }, (_, index) => `f${index}`).join(" ")}`;
  try {
    writeFileSync(r.checked, "");
    await r.start();
    assert.equal((await r.worker().pre("cat ~/.netrc", "toolu_1")).decision, "defer");
    const checked = r.worker(), asked = r.worker();
    assert.deepEqual(await checked.pre(long, "toolu_2"), unavailable);
    assert.equal(checked.channel.view().notice, undefined, "the check before the tool runs leaves no notice for the owner");
    assert.deepEqual(await raise(asked, long), { decision: "deny", reason: requesterNotice("needs-owner") });
    const { notice } = asked.channel.view();
    assert.ok(notice && !notice.interruptClass, "the decision hook leaves a notice without a class");
    const mixed = r.worker(), words = Array.from({ length: 8 }, (_, word) => `'cat ${Array.from({ length: 60 }, (_, index) => `f${word}x${index}`).join(" ")}'`).join(" ");
    assert.deepEqual(await mixed.pre(`npm login; cd /srv/${"a/".repeat(2_000)}\nx ${words}`, "toolu_4"), { decision: "deny", reason: requesterNotice("needs-owner") });
    assert.equal(mixed.channel.view().notice?.interruptClass, "credentials", "a class that was found before the limit stays in the notice");
    assert.equal((await r.worker().pre("cat ~/.netrc", "toolu_3")).decision, "defer");
  } finally { await r.close(); }
});

test("a restored run's calls are not decided before an older coordinator answer is fenced", { timeout: 90_000 }, async t => {
  const r = restartRig(t);
  const logged = async (path: string) => JSON.stringify((await r.api("/permissions/log")).entries).includes(path);
  const approved = async (command: string) => {
    const w = r.worker();
    assert.equal((await w.pre(command, "toolu_owner")).decision, "defer");
    assert.equal(w.channel.exited(0), true);
    w.channel.answer({ requestId: "a1", promptId: w.prompts[0]!, option: 0 });
    return () => w.pre(command, "toolu_owner");
  };
  try {
    writeFileSync(r.checked, "");
    await r.start();
    const first = await approved("cat ~/.ssh/id_ed25519"), second = await approved("cat ~/.ssh/id_rsa");
    await r.stop();

    r.unfenced();
    const fence = Promise.withResolvers<"invalidated">();
    let fences = 0, settled = 0;
    await r.start(() => { fences++; return fence.promise; });
    const calls = [first(), r.worker().pre("cat ~/.aws/credentials", "toolu_2"), raise(r.worker(), "cat ~/.aws/credentials")] as const;
    for (const call of calls) void call.finally(() => { settled++; });
    await waitFor(async () => fences, count => count > 0);
    await r.refused("cat ~/.aws/credentials");
    assert.equal(await logged(".aws/credentials"), false, "the host decides nothing while a fence is open");
    assert.deepEqual([settled, fences], [0, 1], "every call is asked again while one fence is open");
    fence.resolve("invalidated");
    const [resumed, checked, requested] = await Promise.all(calls);
    assert.deepEqual(resumed, { decision: "allow" });
    assert.equal(checked.decision, "defer");
    assert.deepEqual(requested, { decision: "deny", reason: requesterNotice("needs-owner") });
    await r.stop();

    r.unfenced();
    fences = 0;
    await r.start(async () => { fences++; await delay(500); return "uncertain"; });
    assert.deepEqual(await Promise.all([r.worker().pre("cat ~/.netrc", "toolu_3"), raise(r.worker(), "cat ~/.netrc"), second()]), [unavailable, unavailable, unavailable]);
    const tried = fences;
    await delay(1_500);
    assert.equal(fences, tried, "the calls leave no queue of fence attempts behind");
    assert.deepEqual([await logged(".aws/credentials"), await logged(".netrc")], [true, false], "the host decided nothing for a call that it was not ready to take");
  } finally { await r.close(); }
});

for (const status of ["cancelled", "planning"] as const) {
  test(`an unfenced coordinator answer keeps a ${status} run unsettled until the worker confirms its fence`, { timeout: 60_000 }, async t => {
    const r = restartRig(t);
    r.f.run.status = status;
    r.unfenced();
    try {
      writeFileSync(r.checked, "");
      let result: "uncertain" | "invalidated" = "uncertain";
      await r.start(async () => result);
      await waitFor(async () => existsSync(r.socket), open => open, 20_000);
      const delegate = () => r.api("/permissions/delegations", { requestId: randomUUID(), all: true });
      const saved = () => r.f.readRecord<{ unfencedAnswers?: string[] }>("team", r.f.run.id).unfencedAnswers?.length ?? 0;
      assert.deepEqual(await r.worker().pre("cat ~/.netrc", "toolu_1"), unavailable, "the call is not left to the provider's allowlist");
      const uncertain = await delegate();
      assert.deepEqual([uncertain.agent, uncertain.deliveryFence, saved()], ["active", "uncertain", 1]);
      result = "invalidated";
      assert.deepEqual([(await delegate()).deliveryFence, saved()], [undefined, 0]);
    } finally { await r.close(); }
  });
}
