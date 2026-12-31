import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createClientApi } from "../packages/host/src/client-api.js";
import { adaptClientApiToWorkbenchApi } from "../packages/host/src/tui-bridge.js";
import type { Config } from "../packages/host/src/types.js";
import { openPanels } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";
import { type ApiResponse, inProcessHost, waitFor } from "./helpers.js";

async function demoSession(t: TestContext, configure?: (config: Config) => void) {
  const host = await inProcessHost({ configure });
  t.after(() => host.stop());
  const id = randomUUID();
  const create = (requestId: string, projectId = "rehearsal") => host.fetchApi("/sessions", "owner", { requestId, provider: "demo", projectId, title: "Release notes", prompt: "" });
  assert.equal((await create(id)).status, 201);
  const { body } = await waitFor(() => host.fetchApi(`/sessions/${id}`), reply => reply.body.status === "running" && reply.body.pid > 0);
  const worker = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(body.pid)], { encoding: "utf8" }));
  return {
    host, id, create,
    send: (requestId: string, text: string) => host.fetchApi(`/sessions/${id}/input`, "owner", { requestId, text, submit: true }),
    inputs: async () => (await host.fetchApi(`/sessions/${id}/events?types=input-result`)).body.events.length as number,
    whilePaused: async <T>(run: () => Promise<T>) => {
      process.kill(worker, "SIGSTOP");
      try { return await run(); } finally { process.kill(worker, "SIGCONT"); }
    },
  };
}

test("a message that the worker types too late reaches the terminal once, also after a second Enter", { timeout: 120_000 }, async t => {
  const { host, id, inputs, whilePaused } = await demoSession(t);
  const ui = await openPanels(t, {
    api: adaptClientApiToWorkbenchApi(createClientApi({ origin: host.origin, token: host.tokens.owner })), view: { kind: "session", sessionId: id, tab: "chat" },
  });
  const entries = () => Object.values(ui.state().mutations.entries);
  await whilePaused(async () => {
    ui.send("Ship the release notes\r");
    await waitForCondition(() => entries().length === 1);
    await waitForCondition(() => entries().every(entry => entry.state !== "in-flight"), 20_000);
  });
  await waitFor(inputs, count => count === 1);
  await waitForCondition(() => ui.state().freshness.mutationsAllowed, 20_000);
  ui.send("\r");
  await waitForCondition(() => Boolean(ui.state().statusMessage?.startsWith("Delivered to terminal")), 10_000);
  assert.equal(await inputs(), 1);
  assert.deepEqual(entries(), []);
});

test("an installed client that takes every 4xx for a refusal delivers a late message once", { timeout: 60_000 }, async t => {
  const { send, inputs, whilePaused } = await demoSession(t);
  const requestId = randomUUID(), text = "Ship the release notes";
  const first = await whilePaused(() => send(requestId, text));
  await waitFor(inputs, count => count === 1);
  const refused = first.status >= 400 && first.status < 500;
  assert.equal((await send(refused ? randomUUID() : requestId, text)).status, 200);
  assert.equal(await inputs(), 1);
  assert.deepEqual([first.status, first.body.code], [502, "delivery-unknown"]);
});

test("an answer whose letter brought up the next question is unknown, and the same request says so again", { timeout: 120_000 }, async t => {
  const agent = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/terminal-worker-agent.mjs", import.meta.url))] };
  const { host, id } = await demoSession(t, config => { config.agents.demo = agent; });
  const post = (action: string, body: object) => host.fetchApi(`/sessions/${id}/${action}`, "owner", body);
  const session = (ready: (session: ApiResponse["body"]) => boolean) => waitFor(async () => (await host.fetchApi(`/sessions/${id}`)).body, ready, 20_000);
  const step = (screen: string) => Number(/Step (\d+)/.exec(screen)?.[1]);
  const bound = 10;
  await session(({ screen }) => screen.includes("READY"));
  const pages = Array.from({ length: 2 * bound + 1 }, (_, index) => [`Step ${index} of the install. Continue? [Y/n]`]);
  assert.equal((await post("raw", { requestId: randomUUID(), text: `queue ${JSON.stringify(pages)}\n` })).status, 200);
  for (let attempt = 1; ; attempt++) {
    assert.ok(attempt <= bound, `the next question was drawn too late in all ${bound} attempts, so the host never held an Enter back and this run proves nothing`);
    const asked = await session(({ screen, attention }) => attention.prompt?.hash && screen.trimEnd().endsWith(attention.prompt.title));
    const answer = { requestId: randomUUID(), promptId: asked.attention.prompt.id, option: 0 };
    const first = await post("answer", answer);
    if (first.status === 200) continue;
    t.diagnostic(`the Enter was held back in attempt ${attempt}`);
    assert.deepEqual([first.status, first.body.code], [502, "delivery-unknown"], JSON.stringify(first.body));
    assert.doesNotMatch(first.body.error, /prompt-changed/);
    const again = await post("answer", answer);
    assert.deepEqual([again.status, again.body.state], [200, "uncertain"], JSON.stringify(again.body));
    const other = await post("answer", { ...answer, option: 1 });
    assert.deepEqual([other.status, other.body.code], [409, "request-conflict"], JSON.stringify(other.body));
    const { screen } = await session(() => true);
    assert.equal(step(screen), step(asked.screen) + 1, "a key followed the letter");
    return;
  }
});

test("a read, and a request that the host refused before it did anything, is not reported as uncertain", { timeout: 60_000 }, async t => {
  const { host, id, create, send } = await demoSession(t, config => { config.maxSessions = 1; });
  const requestId = randomUUID();
  assert.equal((await send(requestId, "one")).status, 200);
  for (const [reply, code, error] of [
    [await host.fetchApi("/sessions/%zz"), undefined, /could not be completed/],
    [await create(randomUUID()), undefined, /session limit/],
    [await create(randomUUID(), "missing"), undefined, /Unknown project/],
    [await create(id, "missing"), "request-conflict", /belongs to a different request/],
    [await send(requestId, "two"), "request-conflict", /belongs to a different request/],
    [await send(randomUUID(), "one\ntwo"), "text-not-accepted", /multiline paste/],
  ] as const) {
    assert.deepEqual([reply.status, reply.body.code], [409, code], JSON.stringify(reply.body));
    assert.match(reply.body.error, error);
  }
});

test("launch options that the host cannot use are refused with the reason", { timeout: 60_000 }, async t => {
  const { host } = await demoSession(t);
  for (const [options, error] of [
    [{ provider: "claude", localUi: true }, /available for Codex and OpenCode/],
    [{ provider: "claude", workspace: { cwd: "/srv/example", roots: ["/srv/example"], token: "a".repeat(64) } }, /requires the Codex native interface/],
    [{ provider: "codex", localUi: true, nativeArgs: ["--unknown"] }, /Local Codex UI supports/],
    [{ provider: "opencode", localUi: true, nativeArgs: ["--unknown"] }, /Local OpenCode UI supports/],
  ] as const) {
    const reply = await host.fetchApi("/sessions", "owner", { requestId: randomUUID(), projectId: "rehearsal", title: "Release notes", ...options });
    assert.equal(reply.status, 400, JSON.stringify(reply.body));
    assert.match(reply.body.error, error);
  }
});
