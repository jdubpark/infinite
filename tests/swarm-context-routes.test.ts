import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { startHost, waitFor } from "./helpers.js";

test("swarm context endpoints answer every role and refuse unknown projects, sessions and teams", { timeout: 60000 }, async () => {
  const host = await startHost();
  try {
    const me = await host.fetchApi("/me", "viewer");
    const meBody = me.body as { capabilities: { swarmContext?: number }; providerCapabilities?: Record<string, { observesToolInputs?: boolean }> };
    assert.equal(meBody.capabilities.swarmContext, 1);
    assert.deepEqual(meBody.providerCapabilities, {
      antigravity: { observesToolInputs: false },
      claude: { observesToolInputs: true },
      codex: { observesToolInputs: true },
      grok: { observesToolInputs: false },
      opencode: { observesToolInputs: false },
      demo: { observesToolInputs: false },
    });

    for (const role of ["owner", "controller", "viewer"] as const) {
      const map = await host.fetchApi("/projects/rehearsal/graph/map", role);
      assert.equal(map.status, 200);
      assert.deepEqual(map.body, { state: "disabled" });
    }
    assert.equal((await host.fetchApi("/projects/rehearsal/graph/map?lane=run-" + randomUUID(), "viewer")).status, 200);
    assert.equal((await host.fetchApi("/projects/missing/graph/map", "viewer")).status, 404);
    assert.equal((await host.fetchApi("/projects/rehearsal/graph/map?lane=../shared", "viewer")).status, 400);
    assert.equal((await host.fetchApi("/projects/rehearsal/graph/map", "owner", {})).status, 404, "the map is GET only");

    const sessionId = randomUUID();
    await host.fetchApi("/sessions", "owner", { requestId: sessionId, provider: "demo", projectId: "rehearsal", title: "Context", prompt: "Initial request" });
    await waitFor(async () => (await host.fetchApi(`/sessions/${sessionId}`)).status, status => status === 200);
    const touches = await host.fetchApi(`/sessions/${sessionId}/context`, "viewer");
    assert.equal(touches.status, 200);
    assert.deepEqual(touches.body, { sessionId, observable: false, complete: true, graphQueries: 0, files: [], truncated: false });

    assert.equal((await host.fetchApi(`/sessions/${randomUUID()}/context`, "viewer")).status, 404);
    assert.equal((await host.fetchApi(`/teams/${randomUUID()}/context`, "viewer")).status, 404);
    assert.equal((await host.fetchApi("/teams/not-a-uuid/context", "viewer")).status, 400);
  } finally { await host.stop(); }
});

async function touched(host: { fetchApi: (path: string, role?: string) => Promise<{ body: unknown }> }, sessionId: string) {
  await waitFor(async () => {
    const page = (await host.fetchApi(`/sessions/${sessionId}/events?types=output`)).body as { events?: { data: { text?: string } }[] };
    return (page.events ?? []).map(event => String(event.data.text ?? "")).join("");
  }, text => text.includes("touched"), 15000);
}

test("a codex agent whose hooks are off is not observable, even when its command records reads", { timeout: 60000 }, async () => {
  const agent = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/touch-agent.mjs", import.meta.url))] };
  const host = await startHost({ agents: { codex: agent } });
  try {
    const sessionId = randomUUID();
    await host.fetchApi("/sessions", "owner", { requestId: sessionId, provider: "codex", projectId: "rehearsal", title: "Codex", prompt: "touch" });
    await waitFor(async () => (await host.fetchApi(`/sessions/${sessionId}`)).status, status => status === 200);
    await touched(host, sessionId);
    const touches = await host.fetchApi(`/sessions/${sessionId}/context`, "viewer");
    assert.equal(touches.status, 200);
    assert.deepEqual(touches.body, { sessionId, observable: false, complete: true, graphQueries: 0, files: [], truncated: false });
  } finally { await host.stop(); }
});

test("a session started with native arguments is not observable even when its provider hooks are on", { timeout: 60000 }, async () => {
  const agent = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/touch-agent.mjs", import.meta.url))] };
  const host = await startHost({ agents: { claude: agent }, config: { attention: { idleAfterMs: 3000, hooks: { claude: true, codex: true } } } });
  try {
    const sessionId = randomUUID();
    await host.fetchApi("/sessions", "owner", { requestId: sessionId, provider: "claude", projectId: "rehearsal", title: "Native args", prompt: "touch", nativeArgs: ["initial prompt"] });
    await waitFor(async () => (await host.fetchApi(`/sessions/${sessionId}`)).status, status => status === 200);
    await touched(host, sessionId);
    const touches = await host.fetchApi(`/sessions/${sessionId}/context`, "viewer");
    assert.equal(touches.status, 200);
    assert.deepEqual(touches.body, { sessionId, observable: false, complete: true, graphQueries: 0, files: [], truncated: false });
  } finally { await host.stop(); }
});

test("an agent's recorded tool inputs come back as its touched files", { timeout: 60000 }, async () => {
  const agent = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/touch-agent.mjs", import.meta.url))] };
  const host = await startHost({ agents: { claude: agent }, config: { attention: { idleAfterMs: 3000, hooks: { claude: true, codex: true } } } });
  try {
    const sessionId = randomUUID();
    await host.fetchApi("/sessions", "owner", { requestId: sessionId, provider: "claude", projectId: "rehearsal", title: "Touches", prompt: "touch" });
    type Touches = { observable: boolean; complete: boolean; graphQueries: number; truncated: boolean; files: { path: string; reads: number; edits: number }[] };
    const touches = await waitFor(async () => (await host.fetchApi(`/sessions/${sessionId}/context`, "viewer")).body as Touches, body => body.graphQueries === 1, 15000);
    assert.equal(touches.observable, true);
    assert.equal(touches.complete, true);
    assert.equal(touches.truncated, false);
    assert.deepEqual(touches.files.map(file => [file.path, file.reads, file.edits]).sort(), [["src/app.ts", 2, 0], ["src/lib/http.ts", 0, 1]]);
  } finally { await host.stop(); }
});
