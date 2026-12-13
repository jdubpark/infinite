import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import express from "express";
import { hashToken } from "../packages/host/src/config.js";
import { markHandoffDelivered } from "../packages/host/src/context-handoffs.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { budgetHandoff, countTokenRuns, estimateHandoffTokens } from "../packages/host/src/handoff-budget.js";
import { createMcpServer } from "../packages/host/src/mcp-server.js";
import type { McpRequestApi } from "../packages/host/src/mcp-types.js";
import { ProviderAccountRegistry } from "../packages/host/src/provider-accounts.js";
import { nativeArgsForSelection } from "../packages/host/src/provider-conversations.js";
import { QuotaPoolStore } from "../packages/host/src/quota-pools.js";
import { createWaveP2Runtime, registerWaveP2Routes } from "../packages/host/src/server-wave-p2.js";
import { ContentError } from "../packages/host/src/session-content.js";
import { SignalService } from "../packages/host/src/signals/service.js";
import { ThreadService, type ThreadExecutionHooks, type ThreadLaunchParams } from "../packages/host/src/threads.js";
import type { Config, Project, Session } from "../packages/host/src/types.js";
import { providerAccountsConfigSchema } from "../packages/host/src/wave-p0-types.js";
import type { Thread, ThreadHistoryPage } from "../packages/host/src/wave-p1-types.js";
import { inProcessHost, waitFor } from "./helpers.js";

const usage = { confidence: "corroborated", limit: "usage", message: "Subscription limit reached" } as const;
const header = {
  objective: "Preserve the review history", acceptedConstraints: ["Keep the public contract", "Retain raw input"],
  activeFiles: ["src/reader.ts"], currentBranch: "work",
};

function fixture(t: TestContext, authorizedAccounts?: string[]) {
  const stateDir = mkdtempSync(join(tmpdir(), "thread-service-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const project: Project = { id: "work", name: "Work", path: join(stateDir, "work"), authorizedAccounts };
  mkdirSync(project.path);
  const providerAccounts = providerAccountsConfigSchema.parse({
    accounts: [
      ["claude-a", "claude", "claude-a", "pool-a"],
      ["personal", "claude", "personal", "private"],
      ["claude-shared", "claude", "alternate", "pool-a"],
      ["claude-b", "claude", "claude-b", "pool-b"],
      ["codex-plus-a", "codex", "shared", "plus"],
      ["codex-isolated", "codex", "isolated", "isolated"],
      ["codex-pro-b", "codex", "shared", "pro"],
      ["codex-disabled", "codex", "shared", "disabled"],
    ].map(([id, provider, continuationId, quotaPoolId]) => ({
      id, provider, label: id, quotaPoolId, continuationId, enabled: id !== "codex-disabled",
      ...(continuationId === "shared" ? { codexHomeMode: "shadow", authFile: join(stateDir, id) } : {}),
    })),
  });
  const accounts = new ProviderAccountRegistry({ stateDir, providerAccounts }, key);
  const pools = new QuotaPoolStore(stateDir, key);
  const load = () => new ThreadService(stateDir, key, accounts, pools);
  const sessions = new Map<string, Session>();
  const start = (accountId: string, prompt = "", id: string = randomUUID()): Session => {
    const provider = accounts.getAccount(accountId)!.provider;
    const selection = accounts.resolveLaunchSelection({ provider, accountId })!;
    const session: Session = {
      id, provider, accountId, providerInstanceId: selection.providerInstanceId,
      continuationId: selection.continuationId, quotaPoolId: selection.quotaPoolId, accountBindingVersion: selection.bindingVersion,
      title: "Review", cwd: project.path, projectId: project.id, createdAt: new Date().toISOString(),
      status: "running", contextVersion: 1, context: "", initialPrompt: prompt,
    };
    sessions.set(id, session);
    return session;
  };
  const launches: ThreadLaunchParams[] = [];
  const stopped: string[] = [];
  const inputs: { sessionId: string; requestId: string; text: string }[] = [];
  const hooks: ThreadExecutionHooks = {
    getProject: id => id === project.id ? project : undefined,
    stopSession(id) {
      const session = sessions.get(id)!;
      if (session.status === "exited") return;
      stopped.push(id);
      session.status = "exited";
    },
    launchSession(params) {
      const existing = sessions.get(params.requestId);
      if (existing) {
        assert.deepEqual(JSON.parse(JSON.stringify(params)), JSON.parse(JSON.stringify(launches.find(item => item.requestId === params.requestId))));
        return existing;
      }
      assert.equal(sessions.get(params.previousSessionId)?.status, "exited");
      launches.push(params);
      const session = start(params.accountId!, params.prompt, params.requestId);
      session.threadId = params.threadId;
      session.model = params.model;
      session.effort = params.effort;
      session.resumeNativeSession = params.resumeNativeSession;
      return session;
    },
    sendInput(sessionId, requestId, text) {
      assert.equal(sessions.get(sessionId)?.status, "running");
      const prior = inputs.find(item => item.requestId === requestId);
      if (prior) assert.deepEqual(prior, { sessionId, requestId, text });
      else inputs.push({ sessionId, requestId, text });
      return { requestId, state: "delivered", seq: inputs.length };
    },
  };
  return { stateDir, key, load, start, project, accounts, pools, sessions, hooks, stopped, launches, inputs };
}

test("standalone sessions retain one authenticated thread, native progress and history across restarts", t => {
  const f = fixture(t);
  const first = f.start("claude-a", "Read the prior release.");
  const service = f.load();
  const thread = service.ensureThreadForSession(first);
  assert.equal(thread.id, first.id);
  assert.deepEqual(thread.sessionIds, [first.id]);
  service.recordNativeSession(first.id, { id: "native-1", source: "hook" });
  const answer = { role: "assistant", text: "The release is ready for review.", seq: 5 } as const;
  service.recordTurn(first.id, answer);
  service.recordTurn(first.id, answer);
  const loaded = f.load().ensureThreadForSession(first);
  assert.equal(loaded.activeSessionId, first.id);
  assert.deepEqual(loaded.turns.map(item => [item.turnIndex, item.text]), [[1, first.initialPrompt], [2, answer.text]]);
  assert.equal(loaded.pendingInterruptedPrompt, undefined);
  assert.equal(Object.values(loaded.nativeBindings)[0].lastTurnIndex, 2);
  const dir = join(f.stateDir, "threads");
  const file = join(dir, `${first.id}.sealed`);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const sealed = readFileSync(file, "utf8");
  assert.ok(!sealed.includes(answer.text) && !sealed.includes(first.initialPrompt));
  assert.throws(() => new ThreadService(f.stateDir, randomBytes(32), f.accounts, f.pools).getThread(thread.id));
  writeFileSync(join(dir, "other.sealed"), sealed);
  assert.throws(() => service.getThread("other"));
  assert.throws(() => service.readHistory("../other"));
  assert.throws(() => service.ensureThreadForSession({ ...first, projectId: "other" }), /another project/);
});

test("a pending UTF-8 packet survives lost launch and input acknowledgements without replaying history", async t => {
  const f = fixture(t);
  const first = f.start("claude-a", "First request goes here.");
  const service = f.load();
  service.ensureThreadForSession(first);
  service.setObjectiveHeader(first.id, header);
  service.recordTurn(first.id, { role: "assistant", text: "🙂".repeat(16_000) });
  service.recordTurn(first.id, { role: "system", text: "tool chatter".repeat(10_000) });
  service.recordTurn(first.id, { role: "user", text: "Recent request" });
  const recent = "界".repeat(20_000);
  service.recordTurn(first.id, { role: "assistant", text: recent });
  const prompt = "🪴".repeat(11_999);
  const request = { requestId: "first-switch", accountId: "codex-plus-a", prompt };
  await assert.rejects(service.switchThread(first.id, request, {
    ...f.hooks, async launchSession(params) { await f.hooks.launchSession(params); throw new Error("lost launch"); },
  }), /lost launch/);
  const pending = f.load().getThread(first.id)!.handoffs[0];
  assert.equal(pending.deliveryStatus, "pending");
  assert.equal(pending.byteLength, Buffer.byteLength(pending.renderedText));
  assert.equal(pending.estimatedTokens, Math.ceil(pending.byteLength / 4));
  assert.ok(pending.byteLength <= 64_000 && pending.estimatedTokens <= 16_000);
  assert.ok(pending.renderedText.startsWith("# Objective & Accepted Constraints"));
  for (const text of [header.objective, ...header.acceptedConstraints, ...header.activeFiles, header.currentBranch,
    first.initialPrompt, "read_thread_history", `/api/threads/${first.id}/history`, recent]) assert.ok(pending.renderedText.includes(text));
  assert.doesNotMatch(pending.renderedText, /tool chatter|🪴|🙂/u);
  assert.deepEqual(pending.includedTurnIndices, [4, 5]);
  assert.equal(pending.omittedTurnCount, 2);
  assert.deepEqual(pending.omittedTurnRange, { fromTurnIndex: 1, toTurnIndex: 2 });
  assert.deepEqual(f.load().pendingSwitches(), [first.id]);
  await assert.rejects(f.load().recoverPendingSwitch(first.id, {
    ...f.hooks, async sendInput(...args) { await f.hooks.sendInput(...args); throw new Error("lost input"); },
  }), /lost input/);
  const injected = f.load().getThread(first.id)!.handoffs[0];
  assert.equal(injected.deliveryStatus, "injected");
  const done = await f.load().switchThread(first.id, request, f.hooks);
  await f.load().switchThread(first.id, request, f.hooks);
  assert.deepEqual(f.load().pendingSwitches(), []);
  assert.equal(done.handoff!.deliveredAt, injected.deliveredAt);
  assert.equal(markHandoffDelivered(done.thread, pending.id, done.activeSessionId, "inline", "later").deliveryStatus, "injected");
  assert.deepEqual(f.launches.map(item => item.prompt), [pending.renderedText]);
  assert.deepEqual(f.inputs.map(item => item.text), [prompt]);
  assert.equal(done.thread.turns.at(-1)?.text, prompt);
  assert.equal(done.thread.receipts.filter(item => item.kind === "provider-switched").length, 1);
  await assert.rejects(service.switchThread(first.id, { ...request, prompt: "changed" }, f.hooks), /Conflicting/);
  assert.throws(() => budgetHandoff({
    threadId: first.id, mode: "full-budgeted", toProvider: "codex", turns: [],
    objectiveHeader: { ...header, acceptedConstraints: ["界".repeat(22_000)] },
  }), RangeError);
});

test("Claude to Codex to Claude resumes the original native conversation with only the intervening Codex turns", async t => {
  const f = fixture(t);
  const service = f.load();
  const first = f.start("claude-a", "original Claude question");
  service.ensureThreadForSession(first);
  service.setObjectiveHeader(first.id, header);
  service.recordTurn(first.id, { role: "assistant", text: "original Claude response" });
  service.recordNativeSession(first.id, { id: "claude-history", source: "hook" });
  const second = await service.switchThread(first.id, {
    requestId: "second", provider: "codex", accountId: "codex-plus-a", prompt: "Codex question",
  }, f.hooks);
  assert.equal(second.resumedMode, "context-handoff");
  assert.equal(second.handoff?.mode, "full-budgeted");
  assert.match(second.handoff!.renderedText, /original Claude response/);
  service.recordTurn(second.activeSessionId, { role: "assistant", text: "Codex response" });
  service.recordNativeSession(second.activeSessionId, { id: "codex-history", source: "protocol" });
  const third = await f.load().switchThread(first.id, {
    requestId: "third", providerInstanceId: "inst-claude-a", model: "model-v2", effort: "high", prompt: "Next Claude question",
  }, f.hooks);
  assert.equal(third.resumedMode, "delta-handoff");
  assert.equal(third.handoff!.deliveryStatus, "inline");
  assert.equal(third.handoff!.mode, "delta-since-native");
  assert.deepEqual(third.handoff!.includedTurnIndices, [3, 4]);
  assert.equal(third.handoff!.omittedTurnCount, 0);
  assert.match(third.handoff!.renderedText, /Preserve the review history/);
  assert.match(third.handoff!.renderedText, /Codex question[\s\S]+Codex response/);
  assert.doesNotMatch(third.handoff!.renderedText, /original Claude|Next Claude/);
  assert.deepEqual(f.launches[1].resumeNativeSession, { id: "claude-history", source: "hook" });
  assert.deepEqual(f.launches[1].nativeArgs, ["--resume", "claude-history", "--model", "model-v2", "--effort", "high"]);
  assert.equal(f.launches[1].resumedFrom, first.id);
  assert.deepEqual(f.inputs.map(input => input.text), ["Codex question", third.handoff!.renderedText, "Next Claude question"]);
  assert.deepEqual(third.thread.sessionIds, [first.id, second.activeSessionId, third.activeSessionId]);
  assert.equal(third.thread.turns.at(-1)?.model, "model-v2");
  assert.equal(third.thread.currentSelection.effort, "high");
  assert.equal(f.load().ensureThreadForSession(first).activeSessionId, third.activeSessionId);
  assert.equal(f.load().recordNativeSession(second.activeSessionId, { id: "late", source: "hook" }), undefined);
  assert.deepEqual(nativeArgsForSelection({ provider: "codex", model: "model-v3", effort: "xhigh" },
    ["--model=old", "-m", "older", "-c", "model_reasoning_effort='low'", "--config=model='old'", "--", "tail"]),
  ["--model", "model-v3", "-c", 'model_reasoning_effort="xhigh"', "--", "tail"]);
});

test("model changes keep the active account and isolated subscriptions never inherit its native resume ID", async t => {
  const f = fixture(t);
  const service = f.load();
  const first = f.start("codex-pro-b", "Examine the changes");
  service.ensureThreadForSession(first);
  service.recordNativeSession(first.id, { source: "protocol", id: "private-history" });
  const result = await service.switchThread(first.id, { requestId: "tune", model: "model-v2", effort: "medium" }, f.hooks);
  assert.equal(result.resumedMode, "native");
  assert.equal(result.thread.currentSelection.accountId, "codex-pro-b");
  assert.equal(f.launches[0].resumeNativeSession?.id, "private-history");
  assert.equal(f.sessions.get(result.activeSessionId)?.effort, "medium");
  const isolated = await service.switchThread(first.id, { requestId: "isolated", accountId: "codex-isolated" }, f.hooks);
  assert.equal(isolated.resumedMode, "context-handoff");
  assert.equal(isolated.handoff?.deliveryStatus, "injected");
  assert.equal(f.launches[1].prompt, isolated.handoff!.renderedText);
  assert.deepEqual(f.launches[1].nativeArgs, ["--model", "model-v2", "-c", 'model_reasoning_effort="medium"']);
  assert.deepEqual(f.inputs, []);
  assert.equal(f.launches[1].resumeNativeSession, undefined);
  assert.equal(f.launches[1].resumedFrom, undefined);
  assert.match(isolated.handoff!.renderedText, /Examine the changes/);
  await assert.rejects(service.switchThread(first.id, { requestId: "unconfigured", provider: "grok" }, f.hooks), /configured subscription/);
  const invalid = { requestId: "key", apiKey: "rejected" };
  await assert.rejects(service.switchThread(first.id, invalid, f.hooks), /apiKey/);
  assert.equal(f.stopped.length, 2);
});

test("purging a session removes its turns, bindings and handoffs across reloads and deletes an empty thread", async t => {
  const f = fixture(t);
  const first = f.start("claude-a", "Keep this turn");
  const service = f.load();
  service.ensureThreadForSession(first);
  service.recordNativeSession(first.id, { id: "first", source: "hook" });
  const second = await service.switchThread(first.id, {
    requestId: "second", accountId: "codex-plus-a", prompt: "Remove this turn",
  }, f.hooks);
  service.recordNativeSession(second.activeSessionId, { id: "second", source: "protocol" });
  const restarted = f.load();
  assert.equal(restarted.threadIdForSession(second.activeSessionId), first.id);
  restarted.purgeSession(second.activeSessionId);
  assert.equal(restarted.threadIdForSession(second.activeSessionId), second.activeSessionId);
  const thread = f.load().getThread(first.id)!;
  assert.deepEqual(thread.sessionIds, [first.id]);
  assert.equal(thread.activeSessionId, first.id);
  assert.equal(thread.currentSelection.provider, "claude");
  assert.deepEqual(thread.turns.map(turn => turn.text), [first.initialPrompt]);
  assert.deepEqual(thread.handoffs, []);
  assert.deepEqual(Object.values(thread.nativeBindings).map(binding => binding.sessionId), [first.id]);
  assert.equal(thread.pendingInterruptedPrompt, undefined);
  restarted.purgeSession(first.id);
  restarted.purgeSession(first.id);
  assert.equal(existsSync(join(f.stateDir, "threads", `${first.id}.sealed`)), false);
  assert.deepEqual(f.load().listThreads(), []);
});

test("purge removes omitted request summaries from later handoffs without renumbering surviving turns", async t => {
  const f = fixture(t);
  const first = f.start("claude-a", "Remove this summary " + "x".repeat(65_000));
  const service = f.load();
  service.ensureThreadForSession(first);
  const second = await service.switchThread(first.id, {
    requestId: "second", accountId: "codex-plus-a", prompt: "Keep this turn",
  }, f.hooks);
  const third = await service.switchThread(first.id, { requestId: "third", accountId: "claude-b" }, f.hooks);
  assert.match(third.handoff!.renderedText, /Remove this summary/);
  service.purgeSession(first.id);
  const thread = f.load().getThread(first.id)!;
  assert.deepEqual(thread.sessionIds, [second.activeSessionId, third.activeSessionId]);
  assert.equal(thread.activeSessionId, third.activeSessionId);
  assert.deepEqual(thread.turns.map(turn => [turn.turnIndex, turn.text]), [[2, "Keep this turn"]]);
  assert.doesNotMatch(JSON.stringify(thread), /Remove this summary/);
});

test("a later assistant limit notice preserves the user prompt and does not suppress rotation", async t => {
  const f = fixture(t, ["claude-a", "claude-b"]);
  const first = f.start("claude-a", "Continue the assignment");
  const service = f.load();
  service.ensureThreadForSession(first);
  const since = new Date(Date.parse(first.createdAt) + 10).toISOString();
  service.recordTurn(first.id, {
    role: "assistant", text: "Provider interrupted the turn", preserveInterruptedPrompt: true, at: since,
  });
  service.recordTurn(first.id, {
    role: "assistant", text: "You've hit your usage limit",
    at: new Date(Date.parse(since) + 1).toISOString(),
  });
  const result = await f.load().handleCorroboratedLimit(first, { ...usage, since }, f.hooks);
  assert.equal(result?.toAccountId, "claude-b");
  assert.deepEqual(f.inputs.map(input => input.text), [first.initialPrompt]);
});

test("an automatic launch refusal leaves the limited pool recorded and permits a manual switch", async t => {
  const f = fixture(t, ["claude-a", "claude-b", "codex-plus-a"]);
  const first = f.start("claude-a", "Keep working");
  first.executionLocation = "laptop";
  const service = f.load();
  await assert.rejects(service.handleCorroboratedLimit(first, usage, {
    ...f.hooks, launchSession() { throw new Error("Launch refused"); },
  }), /Launch refused/);
  assert.deepEqual(f.load().pendingSwitches(), []);
  assert.equal(f.pools.get("pool-a")?.status, "limited");
  const result = await service.switchThread(first.id, { requestId: "manual", accountId: "codex-plus-a" }, f.hooks);
  assert.equal(result.thread.currentSelection.executionLocation, "cloud");
  assert.deepEqual(result.thread.handoffs.map(packet => packet.deliveryStatus), ["injected"]);
  assert.deepEqual(f.stopped, [first.id]);
  const sprite = await service.switchThread(first.id, {
    requestId: "sprite", accountId: "claude-b", executionLocation: "sprite",
  }, {
    ...f.hooks,
    async launchSession(params) {
      return { ...await f.hooks.launchSession(params), executionLocation: "sprite", spriteName: "test-sprite" };
    },
  });
  assert.equal(f.load().getThread(first.id)?.currentSelection.spriteName, "test-sprite");
  assert.equal(sprite.receipt.to?.executionLocation, "sprite");
});

test("a manual switch can supersede the sealed state from a crash before automatic launch", async t => {
  const f = fixture(t, ["claude-a", "claude-b", "codex-plus-a"]);
  const first = f.start("claude-a", "Resume the work");
  const file = join(f.stateDir, "threads", `${first.id}.sealed`);
  let beforeLaunch = "";
  await assert.rejects(f.load().handleCorroboratedLimit(first, usage, {
    ...f.hooks,
    launchSession() {
      beforeLaunch = readFileSync(file, "utf8");
      throw new Error("Before launch");
    },
  }), /Before launch/);
  writeFileSync(file, beforeLaunch);
  assert.deepEqual(f.load().pendingSwitches(), [first.id]);
  const result = await f.load().switchThread(first.id, { requestId: "manual", accountId: "codex-plus-a" }, f.hooks);
  assert.equal(result.thread.currentSelection.accountId, "codex-plus-a");
  assert.deepEqual(result.thread.handoffs.map(packet => packet.toSessionId), [result.activeSessionId]);
  assert.deepEqual(f.load().pendingSwitches(), []);
  assert.equal(f.launches.length, 1);
});

test("a launched rotation stays recoverable and cannot be superseded after a lost input reply", async t => {
  const f = fixture(t, ["claude-a", "claude-b", "codex-plus-a"]);
  const first = f.start("claude-a", "Resume the work");
  await assert.rejects(f.load().handleCorroboratedLimit(first, usage, {
    ...f.hooks,
    sendInput() { throw new Error("Reply lost"); },
  }), /Reply lost/);
  const request = { requestId: "manual", accountId: "codex-plus-a" };
  assert.deepEqual(f.load().pendingSwitches(), [first.id]);
  await assert.rejects(f.load().switchThread(first.id, request, f.hooks), /Conflicting/);
  const recovered = await f.load().recoverPendingSwitch(first.id, f.hooks);
  assert.equal(recovered?.activeSessionId, f.launches[0].requestId);
  assert.equal(f.inputs[0].text, first.initialPrompt);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.load().pendingSwitches(), []);
});

test("shadow home rotation is fenced per limited session, reuses native history and resumes the exact interrupted prompt", async t => {
  const f = fixture(t, ["codex-plus-a", "codex-isolated", "codex-pro-b", "claude-a"]);
  const service = f.load();
  const first = f.start("codex-plus-a");
  first.model = "reasoner";
  first.effort = "high";
  service.ensureThreadForSession(first);
  service.recordNativeSession(first.id, { id: "shared-history", source: "protocol" });
  const prompt = "Finish the current turn.\nKeep the tests.";
  service.recordTurn(first.id, { role: "user", text: prompt, requestId: "user-1" });
  assert.equal(await service.handleCorroboratedLimit(first, { confidence: "single-source" }, f.hooks), undefined);
  service.setAutoRotateEnabled(first.id, false);
  assert.equal(await service.handleCorroboratedLimit(first, usage, f.hooks), undefined);
  service.setAutoRotateEnabled(first.id, true);
  assert.deepEqual(f.stopped, []);
  const events = await Promise.all(Array.from({ length: 6 }, () => f.load().handleCorroboratedLimit({ ...first }, usage, f.hooks)));
  const rotations = events.filter(item => item !== undefined);
  assert.equal(rotations.length, 1);
  const [rotation] = rotations;
  assert.equal(rotation.resumedMode, "native");
  assert.equal(rotation.toAccountId, "codex-pro-b");
  assert.equal(rotation.redispatchedPrompt, true);
  assert.equal(rotation.toQuotaPoolId, "pro");
  assert.equal(f.pools.get("plus")?.status, "limited");
  assert.equal(new QuotaPoolStore(f.stateDir, f.key).get("plus")?.status, "limited");
  assert.deepEqual(f.stopped, [first.id]);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0].resumeNativeSession, { id: "shared-history", source: "protocol" });
  assert.equal(f.launches[0].prompt, "");
  assert.deepEqual(f.inputs.map(item => [item.sessionId, item.text]), [[rotation.toSessionId, prompt]]);
  const loaded = f.load();
  loaded.recordTurn(rotation.toSessionId, { role: "user", requestId: f.inputs[0].requestId, text: prompt });
  const thread = loaded.getThread(first.id)!;
  assert.equal(thread.turns.length, 1);
  assert.equal(thread.turns[0].interrupted, true);
  assert.equal(thread.pendingInterruptedPrompt?.text, prompt);
  assert.equal(thread.handoffs.length, 0);
  assert.equal(thread.currentSelection.model, "reasoner");
  const receipt = thread.receipts.at(-1)!;
  assert.equal(receipt.kind, "account-rotated");
  assert.match(receipt.summary, /^\[host receipt\].*codex-plus-a.*codex-pro-b/);
  assert.equal(receipt.reason, usage.message);
  assert.equal(receipt.from?.accountId, "codex-plus-a");
  assert.equal(receipt.to?.accountId, "codex-pro-b");
  assert.equal(receipt.resumedMode, "native");
  assert.equal(await loaded.handleCorroboratedLimit({ ...first, status: "running" }, usage, f.hooks), undefined);
  loaded.recordTurn(rotation.toSessionId, { role: "assistant", text: "Reviewed." });
  assert.equal(f.load().getThread(first.id)?.pendingInterruptedPrompt, undefined);
});

test("rotation skips shared, limited, disabled and ungranted accounts, then stops at exhaustion", async t => {
  const f = fixture(t, ["claude-a", "claude-b", "claude-shared", "codex-plus-a", "codex-disabled"]);
  const service = f.load();
  const first = f.start("claude-a", "Complete the assignment");
  service.ensureThreadForSession(first);
  f.pools.upsert({
    quotaPoolId: "pool-b", provider: "claude", label: "Second", accountIds: ["claude-b"], status: "limited",
    source: "observed", windows: [], fetchedAt: new Date().toISOString(), staleAfterMs: 60_000,
  });
  await assert.rejects(service.switchThread(first.id, { requestId: "forbidden", accountId: "personal" }, f.hooks), /not authorized/);
  await assert.rejects(service.switchThread(first.id, { requestId: "bad-model", model: "--unsafe" }, f.hooks), /Invalid model/);
  await assert.rejects(service.switchThread(first.id, { requestId: "no-account", provider: "grok" }, f.hooks));
  await assert.rejects(service.switchThread(first.id, { requestId: "mismatch", accountId: "claude-a", providerInstanceId: "inst-claude-b" }, f.hooks));
  assert.deepEqual(f.stopped, []);
  const rotated = await service.handleCorroboratedLimit(first, usage, f.hooks);
  assert.equal(rotated?.resumedMode, "context-handoff");
  assert.equal(rotated?.toProvider, "codex");
  assert.equal(rotated?.toAccountId, "codex-plus-a");
  const thread = f.load().getThread(first.id)!;
  assert.equal(thread.handoffs[0].deliveryStatus, "injected");
  assert.equal(thread.handoffs[0].renderedText, f.launches[0].prompt);
  assert.deepEqual(f.inputs.map(item => item.text), [first.initialPrompt]);
  const active = f.sessions.get(thread.activeSessionId)!;
  assert.equal(await f.load().handleCorroboratedLimit(active, usage, f.hooks), undefined);
  assert.equal(f.pools.get("plus")?.status, "limited");
  assert.deepEqual(f.launches.map(item => item.accountId), ["codex-plus-a"]);
  assert.deepEqual(f.stopped, [first.id]);
  assert.equal(f.load().getThread(first.id)?.activeSessionId, active.id);
});

test("team rotation requires an eligible profile and never crosses a rejected reviewer family", async t => {
  const f = fixture(t, ["claude-a", "claude-b", "codex-plus-a"]);
  const first = f.start("claude-a");
  first.teamModelProfile = {
    id: "review", label: "Review", provider: "claude", tier: "strong", model: "reviewer", effort: "high",
  };
  const service = f.load();
  assert.equal(await service.handleCorroboratedLimit(first, usage, f.hooks), undefined);
  assert.equal(await service.handleCorroboratedLimit(first, usage, { ...f.hooks, canSelectFallback: () => false }), undefined);
  assert.deepEqual(f.stopped, []);
  const result = await service.handleCorroboratedLimit(first, usage, {
    ...f.hooks, canSelectFallback: candidate => candidate.provider === "codex" && candidate.accountId === "codex-plus-a",
  });
  assert.equal(result?.toAccountId, "codex-plus-a");
  assert.equal(f.inputs[0].text, "Continue the interrupted work from the current workspace and conversation state.");
});

test("the automatic account cap survives restarts and resets for a new user request", async t => {
  const f = fixture(t);
  const first = f.start("codex-plus-a", "One assignment");
  let active = first;
  for (let step = 0; step < 3; step++) {
    const receipt = await f.load().handleCorroboratedLimit(active, usage, f.hooks);
    assert.ok(receipt);
    active = f.sessions.get(receipt.toSessionId)!;
    if (step === 1) {
      assert.equal(receipt.resumedMode, "context-handoff");
      assert.equal(receipt.toAccountId, "codex-isolated");
    }
  }
  assert.equal(await f.load().handleCorroboratedLimit(active, usage, f.hooks), undefined);
  assert.equal(new Set([first.accountId, ...f.launches.map(item => item.accountId)]).size, 4);
  assert.deepEqual(f.inputs.map(input => input.text), Array(3).fill(first.initialPrompt));
  f.load().recordTurn(active.id, { role: "user", text: "Fresh assignment", requestId: "fresh" });
  const next = await f.load().handleCorroboratedLimit(active, usage, f.hooks);
  assert.ok(next);
  assert.equal(f.inputs.at(-1)?.text, "Fresh assignment");
});

test("MCP and HTTP history share authentication, pagination and live project grants", async t => {
  const f = fixture(t);
  const service = f.load();
  const first = f.start("claude-a", "First message");
  const second = f.start("claude-a", "Private message");
  second.projectId = "other";
  service.ensureThreadForSession(first);
  service.ensureThreadForSession(second);
  for (const text of ["two", "three", "four"]) service.recordTurn(first.id, { role: "assistant", text });
  const token = randomBytes(32).toString("hex");
  const connector = { id: "reader", name: "Reader", tokenHash: hashToken(token), projectIds: ["work"] };
  const config = { projects: [f.project], mcp: { port: 0, origin: "https://connector.example", connectors: [connector] } } as Config;
  const unused = (): never => { throw new Error("Unexpected request"); };
  const api: McpRequestApi = {
    listProjects: unused, getRequest: unused, startRequest: unused, controlRequest: unused, replyToRequest: unused,
  };
  let revoke = false;
  const host = createMcpServer(config, api, {
    readThreadHistory: args => {
      if (args.threadId === "invalid-page") throw new ContentError("Internal page detail", 400);
      const page = service.readThreadHistory({ ...args, projectId: undefined });
      if (revoke) connector.projectIds = [];
      return page;
    },
  });
  const client = new Client({ name: "thread-reader", version: "1" });
  t.after(async () => { await client.close(); await host.close(); });
  await new Promise<void>(resolve => host.server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(host.server.address() as { port: number }).port}`;
  const headers = { authorization: `Bearer ${token}` };
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin), { requestInit: { headers } }));
  assert.ok((await client.listTools()).tools.some(item => item.name === "read_thread_history"));
  const read = (args: object) => client.callTool({ name: "read_thread_history", arguments: { ...args } });
  const page = (await read({ threadId: first.id, limit: 2 })).structuredContent as unknown as ThreadHistoryPage;
  assert.deepEqual(page.turns.map(item => item.text), ["three", "four"]);
  assert.equal(page.totalTurns, 4);
  assert.equal(page.nextBeforeTurnIndex, 3);
  assert.equal(page.hasMoreBefore, true);
  const earlier = (await read({ threadId: first.id, beforeTurnIndex: 3, limit: 2 })).structuredContent as unknown as ThreadHistoryPage;
  assert.deepEqual(earlier.turns.map(item => item.text), ["First message", "two"]);
  assert.equal(earlier.nextBeforeTurnIndex, null);
  for (const args of [{ threadId: second.id }, { threadId: second.id, projectId: "work" }, { threadId: first.id, projectId: "other" }]) {
    const denied = await read(args);
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /Private message/);
  }
  const url = (id: string) => `${origin}/api/threads/${id}/history`;
  assert.equal((await fetch(url(first.id))).status, 401);
  assert.equal((await fetch(url(second.id), { headers })).status, 404);
  assert.equal((await fetch(url(first.id) + "?limit=101", { headers })).status, 400);
  for (const field of ["beforeTurnIndex", "limit"]) {
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    assert.equal((await read({ threadId: first.id, [field]: unsafe })).isError, true);
    assert.equal((await fetch(url(first.id) + `?${field}=${unsafe}`, { headers })).status, 400);
  }
  const invalid = await fetch(url("invalid-page"), { headers });
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(await invalid.text(), /Internal page detail/);
  const response = await fetch(url(first.id) + "?beforeTurnIndex=4&limit=1", { headers });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as ThreadHistoryPage).turns.map(item => item.text), ["three"]);
  revoke = true;
  assert.equal((await read({ threadId: first.id })).isError, true);
});

test("stale limits, invalid worker input, and unconfirmed exits cannot launch a replacement", async t => {
  const f = fixture(t);
  const first = f.start("claude-a", "Active turn");
  const service = f.load();
  service.ensureThreadForSession(first);
  assert.equal(await service.handleCorroboratedLimit(first, { ...usage, since: new Date(0).toISOString() }, f.hooks), undefined);
  f.accounts.rotateBinding("claude-a");
  assert.equal(await service.handleCorroboratedLimit(first, usage, f.hooks), undefined);
  assert.equal(f.pools.get("pool-a"), undefined);
  await assert.rejects(service.switchThread(first.id, { requestId: "invalid", provider: "codex", prompt: "go\x1b" }, f.hooks), /control/);
  assert.deepEqual(f.stopped, []);
  await assert.rejects(service.switchThread(first.id, { requestId: "wait", provider: "codex" }, {
    ...f.hooks, stopSession: () => ({ status: "running" }),
  }), /confirmed exit/);
  assert.deepEqual(f.launches, []);
  f.project.authorizedAccounts = [];
  await assert.rejects(f.load().recoverPendingSwitch(first.id, f.hooks), /not authorized/);
  f.project.authorizedAccounts = undefined;
  f.project.path = f.stateDir;
  await assert.rejects(f.load().recoverPendingSwitch(first.id, f.hooks), /binding changed/);
  const rebound = new ThreadService({ stateDir: f.stateDir, projects: [f.project] }, f.key, f.accounts, f.pools);
  assert.equal(rebound.readHistory(first.id), undefined);
  assert.deepEqual(f.stopped, []);
});

test("inline history fits the worker limit and includes the final source response before shutdown", async t => {
  const f = fixture(t);
  const service = f.load();
  const first = f.start("codex-plus-a", "Initial question");
  service.ensureThreadForSession(first);
  service.recordNativeSession(first.id, { id: "native", source: "protocol" });
  const second = await service.switchThread(first.id, { requestId: "away", accountId: "claude-a" }, f.hooks);
  service.setObjectiveHeader(first.id, {
    objective: "Inspect\r\nthis", acceptedConstraints: ["Keep\ttabs\x7f"], activeFiles: ["a\x08.ts"], currentBranch: "x\x01",
  });
  service.recordTurn(second.activeSessionId, { role: "user", text: "Inspect\x1b the result" });
  service.recordTurn(second.activeSessionId, { role: "assistant", text: "x".repeat(40_000) });
  const result = await service.switchThread(first.id, { requestId: "late", accountId: "codex-plus-a", model: "reasoner" }, {
    ...f.hooks,
    stopSession(id, requestId) {
      service.recordTurn(id, { role: "assistant", text: "\x1b[32mFinal response\r before exit\x00" });
      return f.hooks.stopSession(id, requestId);
    },
  });
  assert.equal(result.resumedMode, "delta-handoff");
  assert.deepEqual(result.handoff?.includedTurnIndices, [4]);
  assert.equal(result.handoff?.omittedTurnCount, 2);
  assert.ok(f.inputs[0].text.length <= 32_000);
  assert.match(f.inputs[0].text, /Final response before exit/);
  assert.match(f.inputs[0].text, /Inspect\nthis/);
  assert.match(f.inputs[0].text, /Keep\ttabs/);
  assert.match(f.inputs[0].text, /Inspect the result/);
  assert.doesNotMatch(f.inputs[0].text, /[\x00-\x08\x0b-\x1f\x7f]/);
  assert.equal(result.handoff?.byteLength, Buffer.byteLength(f.inputs[0].text));
  assert.match(result.thread.turns.at(-1)!.text, /\x1b/);
  assert.equal(f.inputs[0].requestId, result.handoff?.id);
  const replacement = f.sessions.get(result.activeSessionId)!;
  delete replacement.threadId;
  assert.equal(f.load().ensureThreadForSession(replacement).id, first.id);
  assert.equal(f.load().listThreads().length, 1);
});

test("seeded delivery faults preserve one active session, ordered turns and acknowledged handoffs", async t => {
  const seed = Number(process.env.THREAD_SIM_SEED ?? 582);
  t.diagnostic(`THREAD_SIM_SEED=${seed}`);
  let state = seed;
  const draw = (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * size);
  };
  const f = fixture(t, ["claude-a", "codex-plus-a"]);
  const first = f.start("claude-a", "Start");
  f.load().ensureThreadForSession(first);
  const texts = [first.initialPrompt];
  const expectedSessions = [first.id];
  const expectedDelivery: string[] = [];
  const nativeAccounts = new Set<string>();
  const checkMembership = (thread: Thread) => {
    assert.deepEqual(thread.sessionIds, expectedSessions, "session membership");
    assert.equal(thread.activeSessionId, expectedSessions.at(-1), "active session");
    assert.deepEqual(thread.receipts.filter(item => item.kind === "provider-switched").map(item => item.to?.sessionId),
      expectedSessions.slice(1), "switch receipts");
  };
  const checkTurns = (thread: Thread) => {
    assert.deepEqual(thread.turns.map(turn => [turn.turnIndex, turn.text]), texts.map((text, i) => [i + 1, text]), "ordered turns");
  };
  const checkDelivery = (thread: Thread) => {
    assert.deepEqual(thread.handoffs.map(packet => packet.deliveryStatus), expectedDelivery, "packet acknowledgements");
    assert.equal(new Set(thread.handoffs.map(item => item.id)).size, expectedDelivery.length, "unique packets");
  };
  const check = () => {
    const thread = f.load().getThread(first.id)!;
    checkMembership(thread);
    checkTurns(thread);
    checkDelivery(thread);
    assert.equal(f.launches.length, expectedSessions.length - 1);
    assert.deepEqual(f.inputs.filter(item => item.text.startsWith("request-")).map(item => item.text),
      texts.filter(text => text.startsWith("request-")));
    assert.equal(f.inputs.filter(item => item.text.startsWith("# Objective")).length,
      expectedDelivery.filter(mode => mode === "inline").length);
    return thread;
  };
  for (let step = 0; step < 18; step++) {
    const service = f.load();
    const active = expectedSessions.at(-1)!;
    if (draw(3) === 0 && step > 0) {
      const text = `answer-${step}`;
      const input = { role: "assistant", text, seq: step + 1 } as const;
      service.recordTurn(active, input);
      f.load().recordTurn(active, input);
      texts.push(text);
    } else {
      const current = f.sessions.get(active)!;
      if (draw(2) === 1) {
        service.recordNativeSession(active, { id: `history-${step}`, source: "protocol" });
        nativeAccounts.add(current.accountId!);
      }
      const accountId = current.provider === "claude" ? "codex-plus-a" : "claude-a";
      const inline = nativeAccounts.has(accountId);
      const fault = draw(inline ? 4 : 3);
      const prompt = `request-${step}`;
      const request = { requestId: randomUUID(), accountId, prompt };
      const faulty: ThreadExecutionHooks = {
        ...f.hooks,
        async stopSession(...args) {
          await f.hooks.stopSession(...args);
          if (fault === 0) throw new Error("lost stop");
        },
        async launchSession(params) {
          const session = await f.hooks.launchSession(params);
          if (fault === 1) throw new Error("lost launch");
          return session;
        },
        async sendInput(...args) {
          const receipt = await f.hooks.sendInput(...args);
          if (fault === (args[2] === prompt ? 2 : 3)) throw new Error("lost delivery");
          return receipt;
        },
      };
      await assert.rejects(service.switchThread(first.id, request, faulty), /lost/);
      const during = f.load().getThread(first.id)!;
      assert.equal(during.handoffs.at(-1)?.deliveryStatus, fault === 2 ? (inline ? "inline" : "injected") : "pending");
      assert.equal(during.turns.length, texts.length);
      if (fault === 1) {
        const launched = f.sessions.get(f.launches.at(-1)!.requestId)!;
        assert.equal(f.load().ensureThreadForSession({ ...launched, threadId: undefined }).id, first.id);
      }
      await f.load().recoverPendingSwitch(first.id, f.hooks);
      await f.load().switchThread(first.id, request, f.hooks);
      assert.deepEqual(f.load().pendingSwitches(), []);
      expectedSessions.push(f.launches.at(-1)!.requestId);
      expectedDelivery.push(inline ? "inline" : "injected");
      texts.push(prompt);
    }
    check();
  }
  const final = check();
  assert.throws(() => checkMembership({ ...final, activeSessionId: first.id }), /active session/);
  assert.throws(() => checkTurns({ ...final, turns: final.turns.slice(1) }), /ordered turns/);
  assert.throws(() => checkDelivery({ ...final, handoffs: final.handoffs.slice(1) }), /packet acknowledgements/);
});

test("transcript handoff echo suppression handles provider UUIDs, strips prefixes, and preserves later genuine repeats", async t => {
  const f = fixture(t);
  const service = f.load();
  const first = f.start("claude-a", "Initial Claude prompt");
  service.ensureThreadForSession(first);
  service.setObjectiveHeader(first.id, header);
  service.recordTurn(first.id, { id: "claude-a1", role: "assistant", text: "Initial Claude answer" });
  service.recordNativeSession(first.id, { id: "claude-native-1", source: "hook" });

  const toCodex = await service.switchThread(first.id, { requestId: "sw-1", accountId: "codex-plus-a" }, f.hooks);
  const injectedText = toCodex.handoff!.renderedText;
  assert.equal(service.recordTurn(toCodex.activeSessionId, { id: "codex-uuid-echo", role: "user", text: injectedText, seq: 2 }), undefined);
  assert.equal(f.load().recordTurn(toCodex.activeSessionId, { id: "codex-uuid-echo", role: "user", text: injectedText, seq: 2 }), undefined);
  assert.equal(f.load().getThread(first.id)!.turns.length, 2);

  const genuineRepeat = f.load().recordTurn(toCodex.activeSessionId, { id: "codex-uuid-genuine", role: "user", text: injectedText, seq: 5 });
  assert.equal(genuineRepeat?.text, injectedText);
  f.load().recordTurn(toCodex.activeSessionId, { id: "codex-a1", role: "assistant", text: "Codex reply" });

  const backToClaude = await f.load().switchThread(first.id, { requestId: "sw-2", accountId: "claude-a" }, f.hooks);
  const deltaText = backToClaude.handoff!.renderedText;
  assert.equal(f.load().recordTurn(backToClaude.activeSessionId, {
    id: `input:${backToClaude.handoff!.id}`, requestId: backToClaude.handoff!.id, role: "user", text: deltaText,
  }), undefined);
  const stripped = f.load().recordTurn(backToClaude.activeSessionId, {
    id: "claude-uuid-prefixed", role: "user", text: `${deltaText}\n\nFollow-up after delta`, seq: 3,
  });
  assert.equal(stripped?.text, "Follow-up after delta");
  assert.equal(f.load().recordTurn(backToClaude.activeSessionId, {
    id: "claude-a1", role: "assistant", text: "Initial Claude answer", seq: 1,
  })?.id, "claude-a1");
  const turnsNow = f.load().getThread(first.id)!.turns;
  assert.equal(turnsNow.filter(item => item.text === "Initial Claude answer").length, 1);
  assert.equal(turnsNow.at(-1)?.text, "Follow-up after delta");
});

test("budgetHandoff enforces conservative token-run bound on alternating alphanumeric and symbol payloads", () => {
  const alternating = "a!b@c#d$".repeat(2_500);
  assert.equal(Buffer.byteLength(alternating, "utf8"), 20_000);
  assert.equal(countTokenRuns(alternating), 20_000);
  assert.equal(estimateHandoffTokens(alternating), 20_000);
  const chunk = "a!1@".repeat(1_200);
  const turns = Array.from({ length: 5 }, (_, idx) => ({
    turnIndex: idx + 1, id: `t-${idx + 1}`, sessionId: "s-1", provider: "claude" as const,
    role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: idx === 4 ? alternating : chunk, at: "2026-12-13T12:00:00.000Z",
  }));
  const packet = budgetHandoff({
    threadId: "thread-alt", objectiveHeader: header, turns, mode: "full-budgeted", toProvider: "codex",
  });
  assert.ok(packet.estimatedTokens <= 16_000);
  assert.ok(countTokenRuns(packet.renderedText) <= 16_000);
  assert.ok(packet.byteLength <= 64_000);
  assert.equal(packet.includedTurnIndices.includes(5), false);
  assert.throws(() => budgetHandoff({
    threadId: "thread-alt", mode: "full-budgeted", toProvider: "codex", turns: [],
    objectiveHeader: { ...header, objective: "a!b@".repeat(4_001) },
  }), RangeError);
});

test("native-resume thread switch preserves Claude hook transcript observation without duplicating handoff", { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "thread-native-hooks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const transcriptFile = join(root, "claude-session.jsonl");
  const agentScript = join(root, "hook-claude.mjs");
  const relayPath = fileURLToPath(new URL("../packages/host/src/hook-relay.ts", import.meta.url));
  const nativeId = "claude-native-obs-1";
  writeFileSync(agentScript, [
    'import { execFileSync } from "node:child_process";',
    'import { appendFileSync } from "node:fs";',
    `const transcriptPath = ${JSON.stringify(transcriptFile)};`,
    `const nativeId = ${JSON.stringify(nativeId)};`,
    `const relay = ["--import", ${JSON.stringify(import.meta.resolve("tsx"))}, ${JSON.stringify(relayPath)}, "claude"];`,
    'const args = process.argv.slice(2);',
    'const isResume = args.includes("--resume");',
    'const hasSettings = args.includes("--settings");',
    'if (process.env.INFINITE_HOOK_URL && hasSettings) {',
    '  const ts = new Date().toISOString();',
    '  const rows = isResume',
    '    ? [{ type: "assistant", uuid: "resumed-reply-1", timestamp: ts, message: { content: "Resumed transcript reply observed" } }]',
    '    : [{ type: "user", uuid: "orig-u-1", timestamp: ts, message: { content: "Start native obs" } }, { type: "assistant", uuid: "orig-a-1", timestamp: ts, message: { content: "Initial transcript reply" } }];',
    '  for (const row of rows) appendFileSync(transcriptPath, JSON.stringify(row) + "\\n");',
    '  execFileSync(process.execPath, relay, { input: JSON.stringify({ hook_event_name: "Stop", session_id: nativeId, transcript_path: transcriptPath }) });',
    '}',
    'setInterval(() => {}, 1000);',
  ].join("\n"), "utf8");

  let host: Awaited<ReturnType<typeof inProcessHost>>;
  try {
    host = await inProcessHost({
      configure(config) {
        const accountsDir = join(config.stateDir, "..", "accounts");
        mkdirSync(join(accountsDir, "c-a"), { recursive: true, mode: 0o700 });
        mkdirSync(join(accountsDir, "x-a"), { recursive: true, mode: 0o700 });
        const profile = { command: process.execPath, args: [agentScript] };
        config.agents = { demo: profile, claude: profile, codex: profile };
        config.attention = { idleAfterMs: 500, limitConfirmMs: 30_000, hooks: { claude: true, codex: true } };
        config.projects[0]!.authorizedAccounts = ["claude-a", "codex-a"];
        config.providerAccounts = {
          continuations: [
            { id: "c-dom", provider: "claude", rootDir: join(accountsDir, "c-a") },
            { id: "x-dom", provider: "codex", rootDir: join(accountsDir, "x-a") },
          ],
          quotaPools: [
            { id: "c-pool", provider: "claude", label: "Claude" },
            { id: "x-pool", provider: "codex", label: "Codex" },
          ],
          accounts: [
            { id: "claude-a", provider: "claude", label: "Claude A", kind: "subscription", quotaPoolId: "c-pool", continuationId: "c-dom", homeDir: join(accountsDir, "c-a"), enabled: true },
            { id: "codex-a", provider: "codex", label: "Codex A", kind: "subscription", quotaPoolId: "x-pool", continuationId: "x-dom", homeDir: join(accountsDir, "x-a"), enabled: true },
          ],
          instances: [
            { id: "c-inst", provider: "claude", label: "Claude A", accountId: "claude-a", continuationId: "c-dom", quotaPoolId: "c-pool", enabled: true, default: true },
            { id: "x-inst", provider: "codex", label: "Codex A", accountId: "codex-a", continuationId: "x-dom", quotaPoolId: "x-pool", enabled: true, default: true },
          ],
        };
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES" || code === "EADDRINUSE" || code === "EADDRNOTAVAIL") {
      t.skip(`loopback listen unavailable (${code})`);
      return;
    }
    throw error;
  }

  try {
    const firstId = randomUUID();
    const created = await host.fetchApi("/sessions", "owner", {
      requestId: firstId, provider: "claude", accountId: "claude-a", projectId: "rehearsal", title: "Obs", prompt: "Start native obs",
    });
    assert.equal(created.status, 201);
    await waitFor(
      async () => (await host.fetchApi(`/threads/${firstId}`, "owner")).body as Thread,
      thread => thread.turns.some(item => item.text === "Initial transcript reply") && Object.keys(thread.nativeBindings).length > 0,
      10_000,
    );
    const toCodex = await host.fetchApi(`/threads/${firstId}/switch`, "owner", {
      requestId: randomUUID(), provider: "codex", accountId: "codex-a", effort: "high",
    });
    assert.equal(toCodex.status, 200);
    const backToClaude = await host.fetchApi(`/threads/${firstId}/switch`, "owner", {
      requestId: randomUUID(), provider: "claude", accountId: "claude-a",
    });
    assert.equal(backToClaude.status, 200);
    assert.equal(backToClaude.body.resumedMode, "native");
    const resumedThread = await waitFor(
      async () => (await host.fetchApi(`/threads/${firstId}`, "owner")).body as Thread,
      thread => thread.turns.some(item => item.text === "Resumed transcript reply observed"),
      10_000,
    );
    assert.equal(resumedThread.turns.filter(item => item.text === "Initial transcript reply").length, 1);
  } finally {
    await host.stop();
  }
});

test("rewind invalidateAfterTurn filters team checks by cutoffMs and /api/swarm/timeline filters stale check receipts", async t => {
  const root = mkdtempSync(join(tmpdir(), "wave-p2-stale-checks-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const repoDir = join(root, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const git = (args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }).trim();
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "dev@example.invalid"]);
  writeFileSync(join(repoDir, "a.txt"), "v1\n");
  git(["add", "a.txt"]);
  git(["commit", "-m", "init"]);

  const key = randomBytes(32);
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: randomBytes(32) });
  t.after(() => store.close());
  const signals = new SignalService({ store });
  const threads = new ThreadService({ stateDir, projects: [{ id: "demo", name: "Demo", path: repoDir }] }, key);
  const sessionId = randomUUID();
  const sess: Session = {
    id: sessionId, threadId: sessionId, provider: "claude", title: "Stale check test", projectId: "demo", cwd: repoDir,
    createdAt: "2026-12-13T10:00:00.000Z", status: "exited", contextVersion: 1, context: "", initialPrompt: "",
  };
  threads.ensureThreadForSession(sess);
  threads.recordTurn(sessionId, { id: "u1", role: "user", text: "turn 1", at: "2026-12-13T10:05:00.000Z" });
  threads.recordTurn(sessionId, { id: "u2", role: "user", text: "turn 2", at: "2026-12-13T10:15:00.000Z" });

  const oldRun = {
    id: randomUUID(), projectId: "demo", title: "Earlier Check Run", createdAt: "2026-12-13T10:01:00.000Z",
    updatedAt: "2026-12-13T10:10:00.000Z", checks: [{ status: "passed", revision: 1 }],
  };
  const newRun = {
    id: randomUUID(), projectId: "demo", title: "Later Check Run", createdAt: "2026-12-13T10:16:00.000Z",
    updatedAt: "2026-12-13T10:20:00.000Z", checks: [{ status: "passed", revision: 1 }],
  };
  const fakeManager = {
    meta: () => ({ session: sess }),
    state: async () => ({ status: "exited", seq: 1, screen: "", attention: { state: "idle", since: "2026-12-13T10:20:00.000Z" } }),
    list: async () => [],
  };
  const fakeWaveP1 = {
    threads,
    ensureThreadBySessionOrThreadId: async () => threads.getThread(sessionId)!,
  };
  const waveP2 = createWaveP2Runtime({
    config: { stateDir, projects: [{ id: "demo", name: "Demo", path: repoDir }], agents: {} } as unknown as Config,
    key,
    manager: fakeManager as never,
    waveP1: fakeWaveP1 as never,
    signals,
    teams: { usePrePushGuard: () => {}, list: () => [oldRun, newRun], activeForProject: () => false } as never,
    goals: { activeForProject: () => false } as never,
    isProjectBusy: async () => false,
  });
  t.after(() => waveP2.close());

  const app = express();
  app.use(express.json());
  registerWaveP2Routes(app, {
    config: { stateDir, projects: [{ id: "demo", name: "Demo", path: repoDir }], agents: {} } as unknown as Config,
    manager: fakeManager as never,
    waveP1: fakeWaveP1 as never,
    waveP2,
    requireRole: () => (_req, _res, next) => next(),
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise<void>(resolve => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;

  const rewindRes = await fetch(`http://127.0.0.1:${port}/api/threads/${sessionId}/rewind`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: randomUUID(), turnIndex: 2, mode: "conversation-only" }),
  });
  assert.equal(rewindRes.status, 200);
  const receipt = await rewindRes.json() as { invalidatedCheckReceiptIds: string[] };
  assert.ok(receipt.invalidatedCheckReceiptIds.includes(`team-check:${newRun.id}:1:0`));
  assert.equal(receipt.invalidatedCheckReceiptIds.includes(`team-check:${oldRun.id}:1:0`), false);

  const timelineRes = await fetch(`http://127.0.0.1:${port}/api/swarm/timeline`);
  assert.equal(timelineRes.status, 200);
  const timeline = await timelineRes.json() as { frames: { id: string }[] };
  assert.ok(timeline.frames.some(frame => frame.id === `team-check:${oldRun.id}:1:0`));
  assert.equal(timeline.frames.some(frame => frame.id === `team-check:${newRun.id}:1:0`), false);
});
