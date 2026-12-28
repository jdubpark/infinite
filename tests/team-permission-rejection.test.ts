import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { workerCall } from "../packages/host/src/ipc.js";
import { Manager } from "../packages/host/src/manager.js";
import { requesterNotice } from "../packages/host/src/permission-policy.js";
import { permissionEvidenceHash } from "../packages/host/src/team-permissions.js";
import { TeamService } from "../packages/host/src/teams.js";
import { waitFor } from "./helpers.js";
import { permissionAgentFixture } from "./helpers/permission-agent.js";
import { fixture } from "./team-fixture.js";

const cases = [
  { provider: "claude", feedback: false, silent: false, title: "Claude receives the fixed notice and Enter after plain No and starts another turn" },
  { provider: "claude", feedback: false, silent: false, second: true, title: "the notice is not typed into a second Claude dialog, and the rejection is still recorded" },
  { provider: "codex", feedback: true, silent: false, title: "the permission agent leaves a Codex request alone, and the owner's feedback reaches Codex" },
  { provider: "codex", feedback: false, silent: true, title: "the permission agent leaves a Codex request without a feedback option alone, and the owner's No closes it" },
] as const;

for (const { provider, feedback, silent, title, ...rest } of cases) {
  const second = "second" in rest;
  test(title, { timeout: 90_000 }, async t => {
    const f = await fixture("rejection", undefined, {}, { noServer: true });
    const { config } = f.host;
    const inputFile = join(f.receipts, "terminal-input");
    config.agents[provider] = { command: process.execPath, args: [
      resolve("tests/fixtures/team-rejection-agent.mjs"), provider, feedback ? "feedback" : "plain", second ? "second" : silent ? "silent" : "continue", inputFile,
    ] };
    config.attention = { hooks: { claude: true, codex: true }, idleAfterMs: 20_000, limitConfirmMs: 30_000 };
    const agent = permissionAgentFixture(config.projects[0]!);
    const key = readFileSync(config.keyFile);
    const manager = new Manager(config, key);
    const teams = new TeamService(config, key, manager, (_project, start) => start());
    t.after(async () => {
      await teams.close();
      agent.close();
      await f.close();
    });
    const { id } = await teams.create({ ...f.create(), provider });
    const tick = () => teams["enqueue"](id, async () => {
      await teams["step"](teams["record"](id));
      return teams.get(id);
    });
    const started = await waitFor(tick, run => run.members[0]?.status === "running" || run.status === "blocked", 40_000);
    assert.notEqual(started.status, "blocked", started.reason);
    const member = started.members[0]!;
    const session = member.sessionId;
    const state = await waitFor(() => manager.state(session), row => Boolean(row.attention.prompt?.hash), 15_000);
    const prompt = state.attention.prompt!;
    const option = prompt.options.at(-1)!;
    assert.equal(option.label, feedback ? "No, and tell Codex what to do differently (esc)" : "No");
    const notice = requesterNotice("uncertain");
    if (provider === "claude") {
      assert.equal(prompt.commandPanel, "claude-bash");
      assert.equal(prompt.acceptsText, false);
      await assert.rejects(workerCall(manager.socketTarget, session, {
        op: "answer", requestId: randomUUID(), promptId: prompt.id, option: option.index, text: notice,
      }), { code: "text-not-accepted" });
      const evidenceHash = permissionEvidenceHash(prompt);
      await assert.rejects(manager.answerAgentPermission(session, manager.meta(session).session.team!, {
        deliveryId: randomUUID(), requestId: randomUUID(), choice: "reject", option: option.index,
        notice: "An arbitrary message", prompt, evidenceHash, targetCwd: realpathSync(member.cwd),
        expiresAt: new Date(Date.now() + 10_000).toISOString(), authorityHash: evidenceHash, current: () => true,
      }), { code: "text-not-accepted" });
    }

    if (provider === "codex") {
      const evidenceHash = permissionEvidenceHash(prompt);
      await assert.rejects(manager.answerAgentPermission(session, manager.meta(session).session.team!, {
        deliveryId: randomUUID(), requestId: randomUUID(), choice: "reject", option: option.index,
        notice, prompt, evidenceHash, targetCwd: realpathSync(member.cwd),
        expiresAt: new Date(Date.now() + 10_000).toISOString(), authorityHash: evidenceHash, current: () => true,
      }), { message: "Only the owner can answer a Codex request", status: 403 });
      agent.delegation.delegate("workspace-one", { requestId: randomUUID() }, { deviceId: "owner-device" });
      teams.usePermissionAgent(agent);
      for (let step = 0; step < 6; step += 1) {
        const run = await tick();
        assert.equal(run.permissionAgentDecisions?.length ?? 0, 0);
        assert.notEqual(run.status, "blocked", run.reason);
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      assert.equal(existsSync(inputFile), false, "the session receives no key");
      assert.deepEqual(teams.promptAssignment(session, prompt), { owner: "user", reviewReason: "Codex requests are always yours to answer." });
      const text = feedback ? "Use the staging host" : undefined;
      await workerCall(manager.socketTarget, session, { op: "answer", requestId: randomUUID(), promptId: prompt.id, option: option.index, ...(text ? { text } : {}) });
      const typed = "\x1b[B".repeat(option.index) + "\r" + (text ? `${text}\r` : "");
      assert.equal(await waitFor(async () => existsSync(inputFile) ? readFileSync(inputFile, "utf8") : "", bytes => bytes.length >= typed.length), typed);
      return;
    }

    agent.delegation.delegate("workspace-one", { requestId: randomUUID() }, { deviceId: "owner-device" });
    teams.usePermissionAgent(agent);
    const decided = await waitFor(tick, run => Boolean(run.permissionAgentDecisions?.length) || run.status === "blocked", 20_000);
    const decision = decided.permissionAgentDecisions?.[0];
    assert.ok(decision, decided.reason);
    assert.equal(decision.result, "rejected");
    assert.equal(decision.delivery, "receipt");
    assert.equal(decision.code, "uncertain");
    assert.equal(decision.promptId, prompt.id);
    assert.equal(decision.sessionId, session);
    const withText = !second;
    const expected = "\x1b[B".repeat(option.index) + "\r" + (withText ? notice + "\r" : "");
    const input = () => existsSync(inputFile) ? readFileSync(inputFile, "utf8") : "";
    await waitFor(async () => input(), bytes => bytes.length >= expected.length);
    assert.equal(input(), expected);
    const signals = () => manager.events(session, prompt.id, 100, new Set(["signal"])).events;
    const answers = await waitFor(async () => signals().filter(event => event.data.kind === "answer"), list => list.length > 0);
    assert.equal(answers.length, 1);
    assert.equal(answers[0]!.data.result, "closed");
    assert.deepEqual(answers[0]!.data.option, { index: option.index, label: option.label });
    assert.equal(answers[0]!.data.text, withText);
    if (second) {
      assert.equal(input().slice(expected.length, expected.length + notice.length) === notice, false);
      return;
    }
    if (!silent) {
      await waitFor(async () => signals(), events => events.some(event =>
        event.seq > answers[0]!.seq && event.data.kind === "turn-start" && event.data.prompt === notice));
    }

    const settled = await tick();
    assert.notEqual(settled.status, "blocked", settled.reason);
    assert.deepEqual(settled.members.map(item => item.memberId), [member.memberId]);
    assert.equal(settled.permissionAgentDecisions?.length, 1);
    assert.equal(input(), expected);
  });
}
