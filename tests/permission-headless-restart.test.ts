import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { InteractivePermissionDelivery } from "../packages/host/src/permission-delivery.js";
import { CLASS_CHECK_MS, DECIDE_MS, HeadlessPermissionChannel, channelCall, channelToken, type ChannelRequest } from "../packages/host/src/permission-headless.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { assignment } from "../packages/host/src/team-kernel.js";
import { permissionAuthorityHash } from "../packages/host/src/team-permissions.js";
import type { Session } from "../packages/host/src/types.js";
import { fakePipeline } from "./headless-rig.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { workerRig, decides, raise, hostRig, bash } from "./headless-channel-rig.js";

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
    assert.ok(attempts.every(request => request === attempts[0]));
    assert.deepEqual(fake.decided.map(request => request.id), [`headless:${h.session.id}:toolu_restart`]);
  } finally { h.channel.close(); h.done(); }
});

test("a refused connection consumes at most four seconds of the decision deadline and tries once more at the end", async () => {
  let elapsed = 0;
  const attempts: Array<{ at: number; timeout: number }> = [];
  const w = workerRig([], {
    now: () => elapsed, sleep: async ms => { elapsed += ms; },
    call: async (_socket, _request, timeout) => {
      attempts.push({ at: elapsed, timeout });
      elapsed += 10;
      throw Object.assign(new Error("refused"), { code: "ECONNREFUSED", syscall: "connect" });
    },
  });
  assert.deepEqual(await raise(w, "make safe-build"), { decision: "deny", reason: requesterNotice("unavailable") });
  assert.equal(attempts.at(-1)!.at, 4_000);
  assert.equal(elapsed, 4_010);
  assert.ok(attempts.length > 2);
  for (const { at, timeout } of attempts) {
    assert.ok(at <= 4_000);
    assert.equal(timeout, DECIDE_MS - at);
  }
});

test("a reset after the server read the request, or a missing socket error without a connect syscall, is never retried", async () => {
  for (const failure of [
    Object.assign(new Error("reset"), { code: "ECONNRESET", syscall: "read" }),
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  ]) {
    const w = workerRig([failure], { sleep: async () => {} });
    assert.deepEqual(await raise(w, "make safe-build"), { decision: "deny", reason: requesterNotice("unavailable") });
    assert.equal(decides(w).length, 1);
  }
});

test("a class reply after the original deadline cannot succeed on the final attempt", async () => {
  let elapsed = 0;
  const attempts: Array<{ at: number; timeout: number }> = [];
  const w = workerRig([], {
    now: () => elapsed, sleep: async ms => { elapsed += ms; },
    call: async (_socket, _request, timeout) => {
      attempts.push({ at: elapsed, timeout });
      if (attempts.length === 1) {
        elapsed += 6_500;
        throw Object.assign(new Error("missing"), { code: "ENOENT", syscall: "connect" });
      }
      elapsed = CLASS_CHECK_MS + 1;
      return { result: "none" };
    },
  });
  assert.deepEqual(await w.pre("make safe-build", "toolu_1"), { decision: "deny", reason: requesterNotice("unavailable") });
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1]!.at > 6_500);
  assert.equal(attempts[1]!.timeout, CLASS_CHECK_MS - attempts[1]!.at);
});

test("a provider exit during backoff cancels the pending decision", async () => {
  const missing = Object.assign(new Error("missing"), { code: "ENOENT", syscall: "connect" });
  const w = workerRig([missing], { sleep: async () => { w.channel.exited(0); } });
  assert.deepEqual(await raise(w, "make safe-build"), { decision: "deny", reason: requesterNotice("unavailable") });
  assert.equal(decides(w).length, 1);
});

test("the worker never repeats a decision when the server reads the request and closes without a valid reply", async () => {
  const h = hostRig(fakePipeline().pipeline), socket = h.channel.primarySocketPath();
  let received = 0, reply = "";
  const server = createServer(peer => peer.once("data", () => { received++; peer.end(reply); }));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    const w = workerRig([], { socket, call: channelCall, now: Date.now });
    assert.deepEqual(await raise(w, "make safe-build"), { decision: "deny", reason: requesterNotice("unavailable") });
    assert.equal(received, 1);
    reply = "invalid\n";
    assert.deepEqual(await raise(w, "make safe-build"), { decision: "deny", reason: requesterNotice("unavailable") });
    assert.equal(received, 2);
  } finally { server.close(); h.done(); }
});

test("the first headless decision after team restore serves only runs clear of coordinator reviews", async () => {
  const f = schedulerFixture();
  const member = f.run.members[0]!;
  const session: Session = {
    id: member.sessionId, team: assignment(member), projectId: f.run.projectId, provider: "claude", cwd: member.cwd,
    title: member.title, createdAt: f.run.createdAt, status: "running", contextVersion: 0, context: "", initialPrompt: member.prompt, headless: { channel: true },
  };
  const { pipeline, decided } = fakePipeline();
  const services = { pipeline, delivery: new InteractivePermissionDelivery({ pipeline: () => pipeline, ledger: new Map() }) };
  try {
    f.writeTeam();
    const before = f.openTeam();
    before.usePermissionAgent(services);
    await before.permissionAuthorityChanged();
    assert.equal(before.permissionAgentLive(session), true);
    await before.close();
    for (const status of [undefined, "pending", "reviewing", "approved", "answering"] as const) {
      if (status) {
        f.run.permissions = { mode: "coordinator", scope: "Run checks", maxDecisions: 2 };
        f.run.permissionDecisions = [{
          id: randomUUID(), revision: member.revision, targetMemberId: member.memberId, targetSessionId: session.id, targetCwd: session.cwd,
          policyHash: "a".repeat(64), authorityHash: permissionAuthorityHash(f.run.permissions, []), promptId: 1, promptHash: "b".repeat(64),
          evidenceHash: "c".repeat(64), option: 0, expiresAt: new Date(Date.now() + 60_000).toISOString(), answerRequestId: randomUUID(), status,
          prompt: { id: 1, kind: "permission", source: "screen", title: "Run checks?", acceptsText: false, options: [{ index: 0, label: "Yes", role: "accept" }] },
        }];
        f.writeTeam();
      }
      const teams = f.openTeam();
      teams.usePermissionAgent(services);
      const channel = new HeadlessPermissionChannel({
        key: f.key, runDir: f.config.stateDir, services, sessions: { meta: () => ({ session }), list: async () => [] },
        teamLive: s => teams.permissionAgentLive(s), teamTask: s => teams.permissionAgentTask(s),
      });
      try {
        await channel.listen();
        const reply = await channelCall(channel.primarySocketPath(), {
          v: 1, op: "decide", sessionId: session.id, token: channelToken(f.key, session.id),
          call: bash("make safe-build"), requestId: `headless:${session.id}:toolu_1`,
        }, CLASS_CHECK_MS);
        assert.equal(reply.result, status ? "not-served" : "allow", status);
        assert.equal(decided.length, 1);
        assert.equal(teams.get(f.run.id).permissionDecisions?.[0]?.status, status === "answering" ? "uncertain" : status);
      } finally { channel.close(); await teams.close(); }
    }
  } finally { f.close(); }
});
