import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { startHookServer } from "../packages/host/src/hooks.js";
import { channelCall, channelToken, HeadlessPermissionChannel, publicationToken } from "../packages/host/src/permission-headless.js";
import type { RelayPublication, RelayPublisherOperation } from "../packages/host/src/relay-publisher.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { memberSpec, spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { workerReadReportGuard } from "../packages/host/src/team-read-pool.js";
import type { Session } from "../packages/host/src/types.js";
import { Journal, readEvents } from "../packages/host/src/vault.js";
import { createTeamReportRoute } from "../packages/host/src/worker-team-report.js";
import { config, connectors, context, cwd, projectId, run, scratchDirectory } from "./fixtures/sprite-launcher.js";
import { hostEntryArgs } from "./helpers.js";
import { account } from "./sprite-launch-fake.js";

const headCommit = "a".repeat(40), baseHeadCommit = "b".repeat(40), mergeCommit = "c".repeat(40);
const pullRequestUrl = "https://github.com/example/repository/pull/7";
const results = {
  inspect: { state: "absent", headCommit, baseHeadCommit },
  create: { state: "open", headCommit, baseHeadCommit, pullRequestUrl, checks: "passing" },
  merge: { state: "merged", headCommit, baseHeadCommit: mergeCommit, pullRequestUrl, mergeCommit },
} satisfies Record<RelayPublisherOperation, RelayPublication>;
const report = { kind: "delivery", headCommit, pullRequestUrl, mergeCommit, summary: "The host confirmed the merge." };

async function worker(t: TestContext, role: "delivery" | "implementer", beforeReply?: () => Promise<void>) {
  const runDir = mkdtempSync(join(tmpdir(), "relay-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const binding = { runId: randomUUID(), memberId: randomUUID(), revision: 1 };
  const team = { ...binding, role };
  const sprites = spritesConfigSchema.parse({
    tokenPath: "/fixture/token", connectors, members: { projects: [projectId], roles: [role] },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 },
  });
  const member = { cwd, scratchDirectory, prompt: "Read the assigned context." };
  const plan = spritePlan({ ...config, sprites }, { ...run, relayApplied: true }, member, team, context, {});
  assert.ok(plan);
  const { spec } = memberSpec(plan, account, connectors);
  const session: Session = {
    id: randomUUID(), team, provider: spec.provider, projectId, cwd, title: role, status: "running",
    contextVersion: context.version, context: context.text, initialPrompt: member.prompt, createdAt: new Date().toISOString(),
    runtime: { transport: "sprite", location: "cloud", id: randomUUID(), sprite: { name: "member", cwd: spec.cwd, scratch: SPRITE_SCRATCH } },
  };
  const key = randomBytes(32);
  const actions: RelayPublisherOperation[] = [];
  const channel = new HeadlessPermissionChannel({
    key, runDir, services: {},
    sessions: { list: async () => [], meta(id) { assert.equal(id, session.id); return { session }; } },
    async publication(current, action) {
      assert.equal(current.id, session.id);
      actions.push(action);
      if (actions.length === 1) await beforeReply?.();
      return results[action];
    },
  });
  await channel.listen();
  const journal = new Journal(join(runDir, "events"), key, session.id);
  let receipt: { requestId: string; digest: string } | undefined;
  const route = createTeamReportRoute({ session, runDir }, key, {
    running: () => session.status === "running", receipt: () => receipt,
    readRefusal: workerReadReportGuard(runDir, key, team, session.id),
    record(envelope, next) { journal.append("team-report", envelope); receipt = next; },
  });
  const hook = await startHookServer({
    token: spec.hookToken, onError() {},
    onPayload(path, body) { assert.equal(path, "team-report"); return route(body); },
  });
  t.after(() => { hook.close(); channel.close(); });
  async function post(request: object, token = spec.hookToken) {
    const response = await fetch(hook.url + "/team-report", {
      method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify({ ...binding, ...request }),
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel();
    return response.status;
  }
  const events = () => readEvents(journal.directory, key, session.id).events;
  return { post, events, actions, binding, session, spec, key, socket: channel.primarySocketPath(), url: hook.url };
}

async function mcp(t: TestContext, { spec, url }: Awaited<ReturnType<typeof worker>>) {
  const { argv } = spec;
  const server = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.infinite_team;
  assert.deepEqual(server.args, ["/opt/infinite/packages/host/dist/team-mcp.js"]);
  const guest: NodeJS.ProcessEnv = { ...spec.env, INFINITE_HOOK_URL: url, INFINITE_HOOK_TOKEN: spec.hookToken };
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries<string>(server.env))
    env[key] = value.replace(/\$\{(\w+)(?::-)?\}/g, (_, name) => guest[name] ?? "");
  const child = spawn(process.execPath, hostEntryArgs("team-mcp"), { env, stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(child, "close");
  t.after(async () => { child.kill("SIGKILL"); await closed; });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method: string, params: object = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await replies.next();
    assert.ok(!line.done, "The team MCP server exited before replying");
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply;
  }
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "transport", version: "1" } });
  const listing = await rpc("tools/list");
  const tools = listing.result.tools.map((tool: { name: string }) => tool.name).sort();
  const call = (name: string, args: object) => rpc("tools/call", { name, arguments: args });
  return { tools, call };
}

test("Only an explicit delivery report records a result after the guest inspects, opens and merges a PR", { timeout: 30_000 }, async t => {
  const host = await worker(t, "delivery");
  const { tools, call } = await mcp(t, host);
  assert.deepEqual(tools, ["publication", "report"]);
  assert.equal((await call("publication", { action: "create", branch: "other" })).result.isError, true);
  for (const action of ["inspect", "create", "merge"] as const) {
    const { result } = await call("publication", { action });
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), results[action]);
  }
  assert.deepEqual(host.events(), []);
  const { result } = await call("report", { report });
  assert.equal(result.isError, false);
  const { requestId } = result.structuredContent;
  assert.equal((await call("publication", { action: "merge" })).result.isError, true);
  assert.equal(await host.post({ publication: "inspect" }), 409);
  assert.deepEqual(host.actions, ["inspect", "create", "merge"]);
  assert.deepEqual(host.events().map(event => event.data), [{ ...host.binding, requestId, report }]);
});

test("Publication requires the current assignment and a separate session capability", { timeout: 15_000 }, async t => {
  const { post, session, actions, socket, key } = await worker(t, "delivery");
  const request = { publication: "create" };
  assert.equal(await post(request, randomBytes(32).toString("base64url")), 401);
  for (const field of [{ runId: randomUUID() }, { memberId: randomUUID() }, { revision: 2 }])
    assert.equal(await post({ ...request, ...field }), 403);
  assert.equal(await post({ ...request, repository: "example/other" }), 400);
  const ipc = { v: 1, op: "relay-publication", sessionId: session.id, token: publicationToken(key, session.id), action: "create" } as const;
  for (const invalid of [{ token: channelToken(key, session.id) }, { token: publicationToken(key, randomUUID()) }, { branch: "other" }])
    await assert.rejects(channelCall(socket, { ...ipc, ...invalid }, 5_000), /refused/);
  assert.deepEqual(actions, []);
  assert.equal(await post(request), 200);
  session.runtime = { id: randomUUID(), location: "cloud", transport: "pty" };
  assert.equal(await post(request), 403);
  await assert.rejects(channelCall(socket, ipc, 5_000), /refused/);
  assert.deepEqual(actions, ["create"]);
});

test("An implementer has no publication tool or direct hook and socket access to publication", { timeout: 30_000 }, async t => {
  const host = await worker(t, "implementer");
  const { tools, call } = await mcp(t, host);
  assert.deepEqual(tools, ["report"]);
  assert.equal((await call("publication", { action: "inspect" })).error.code, -32602);
  assert.equal(await host.post({ publication: "inspect" }), 403);
  const sessionId = host.session.id;
  await assert.rejects(channelCall(host.socket, {
    v: 1, op: "relay-publication", sessionId, token: publicationToken(host.key, sessionId), action: "inspect",
  }, 5_000), /refused/);
  assert.deepEqual(host.actions, []);
});

test("A pending publication excludes a second write and a final report, and a stopped worker withholds the reply", { timeout: 15_000 }, async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const host = await worker(t, "delivery", () => { started.resolve(); return release.promise; });
  const pending = host.post({ publication: "create" });
  await Promise.race([started.promise, pending.then(status => assert.fail("Publication returned early with " + status))]);
  try {
    assert.equal(await host.post({ publication: "merge" }), 409);
    assert.equal(await host.post({ requestId: randomUUID(), report }), 409);
    host.session.status = "exited";
  } finally { release.resolve(); }
  assert.equal(await pending, 409);
  assert.equal(await host.post({ publication: "create" }), 409);
  assert.deepEqual(host.actions, ["create"]);
  assert.deepEqual(host.events(), []);
});
