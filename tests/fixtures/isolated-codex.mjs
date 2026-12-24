import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const scenario = process.argv[2];
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const threadId = randomUUID(), turnId = randomUUID();
const invoke = (id, tool, args) => send({ method: "item/tool/call", id, params: {
  threadId, turnId, callId: String(id), namespace: null, tool, arguments: args,
} });
const approved = () => invoke(3, "report", { report: { kind: "review", verdict: "approved", summary: "Read the committed change." } });
const routingReady = { method: "account/updated", params: {
  reason: "workspaceRoutingReady", authMode: "chatgpt", planType: "plus",
} };
let accounts = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize") {
    if (scenario === "premature") send(routingReady);
    send({ id, result: { userAgent: "infinite_reviewer/0.179.0 (Linux)", codexHome: "/var/lib/infinite-codex-reviewer/login" } });
  } else if (method === "account/read") {
    assert.equal(params.refreshToken, false);
    if (!accounts) {
      if (["reviewer", "switched", "other", "duplicate"].includes(scenario)) send(routingReady);
      if (scenario === "wrong-plan") send({ ...routingReady, params: { ...routingReady.params, planType: "other" } });
      if (scenario === "wrong-auth") send({ ...routingReady, params: { ...routingReady.params, authMode: "apikey" } });
      if (scenario === "unknown") send({ ...routingReady, params: { ...routingReady.params, reason: "unknown" } });
      if (scenario === "request") send({ ...routingReady, id });
    } else if (scenario === "changed") send({ ...routingReady, params: { ...routingReady.params, reason: null } });
    const userId = scenario === "other" || (scenario === "switched" && accounts) ? "other" : "user";
    accounts++;
    send({ id, result: { userId, requiresOpenaiAuth: true,
      account: { type: scenario === "api" ? "apiKey" : "chatgpt", planType: "plus", workspaceName: null } } });
  } else if (method === "thread/start") {
    if (scenario === "intent-checker" || scenario === "duplicate") send(routingReady);
    if (scenario === "late-plan") send({ ...routingReady, params: { ...routingReady.params, planType: "other" } });
    assert.deepEqual(params.dynamicTools.map(tool => tool.name).sort(), ["inspect", "report"]);
    assert.ok(params.baseInstructions && params.developerInstructions);
    const model = { model: scenario === "fallback" ? "other" : params.model, modelProvider: params.modelProvider,
      reasoningEffort: params.config.model_reasoning_effort };
    send({ id, result: {
      ...model, isolatedDynamicTools: scenario === "legacy" ? undefined : params.isolatedDynamicTools,
      instructionSources: scenario === "memory" ? ["AGENTS.md"] : [], runtimeWorkspaceRoots: [],
      approvalPolicy: params.approvalPolicy, sandbox: { type: "readOnly", networkAccess: false },
      thread: { ...model, id: threadId, sessionId: threadId, ephemeral: params.ephemeral, cliVersion: "0.179.0",
        environments: params.environments, path: null, turns: [], forkedFromId: null, attachedToThreadId: null,
        parentThreadId: null, projectId: null, gitInfo: null, cwd: "/var/lib/infinite-codex-reviewer/turn.ABCDEFGHIJKL" },
    } });
  } else if (method === "turn/start") {
    if (scenario === "paged") send(routingReady);
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    invoke(0, scenario === "shell" ? "exec_command" : "inspect", { op: "context" });
  } else if (!method && id === 0) {
    assert.match(result.contentItems[0].text, /assigned evidence/);
    if (scenario === "limit") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } } } });
    } else if (scenario === "no-diff") approved();
    else if (scenario === "paged") invoke(10, "inspect", { op: "context", offset: JSON.parse(result.contentItems[0].text).next });
    else if (scenario === "split") invoke(11, "inspect", { op: "read", path: "file" });
    else invoke(1, "inspect", { op: "read", path: "../other" });
  } else if (!method && id === 10) {
    assert.equal(JSON.parse(result.contentItems[0].text).next, null);
    invoke(2, "inspect", { op: "diff" });
  } else if (!method && id === 11) {
    assert.equal(result.success, false);
    invoke(3, "report", { report: { kind: "blocked", summary: "Unable to read the file." } });
  } else if (!method && id === 1) {
    assert.equal(result.success, false);
    invoke(2, "inspect", { op: "diff", ...(scenario === "filtered" && { path: "file" }) });
  } else if (!method && id === 2) {
    const patch = result.contentItems[0].text;
    assert.match(patch, /committed change/);
    assert.doesNotMatch(patch, /uncommitted/);
    if (scenario === "intent-checker") invoke(3, "report", { report: { kind: "intent-check", items: [], summary: "Compared the plan." } });
    else if (scenario === "paged") invoke(12, "inspect", { op: "diff", offset: JSON.parse(patch).next });
    else approved();
  } else if (!method && id === 12) {
    assert.equal(JSON.parse(result.contentItems[0].text).next, null);
    approved();
  } else if (!method && id === 3) {
    if (scenario === "cancel") continue;
    const usage = { inputTokens: 5, outputTokens: 3, cachedInputTokens: 2, cacheWriteInputTokens: 0, reasoningOutputTokens: 1, totalTokens: 8 };
    send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: usage, total: usage } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: scenario === "failed" ? "failed" : "completed", error: null } } });
  }
}
