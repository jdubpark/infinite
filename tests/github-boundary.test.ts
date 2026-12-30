import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { githubProxyDoctorLine, hostGithubGrantEnvironment, mintGithubGrant, projectGithubRepository, sessionGithubGrant, sessionGithubScope, sessionGithubScopeFor, type GithubGrantScope } from "../packages/host/src/github-grants.js";
import { teamCommandEnvironment } from "../packages/host/src/team-workspace.js";
import { createGithubProxy, validateProxyConfig, verifyGrant } from "../scripts/github-proxy.mjs";
import { deliveryInternals, deliveryRecord } from "./fixtures/team-delivery-record.js";
import { mkdtempSecure } from "./helpers.js";

const repository = "example/product";

test("without autonomy.boundary.github no session or host Git operation gets a grant, and the environment is unchanged", () => {
  const config = { autonomy: { defaultMode: "supervised" as const } };
  const session = { sessionId: "session-1", projectId: "product-web" };
  assert.equal(sessionGithubGrant(config, sessionGithubScope({ kind: "owner", repository }), session), undefined);
  const hostEnv = hostGithubGrantEnvironment(config, { sid: "publish:run-1", project: "product-web", repo: repository, ops: ["push"], refs: ["refs/heads/infinite/team-1"] });
  assert.deepEqual(hostEnv, {});
  assert.deepEqual(teamCommandEnvironment(hostEnv), teamCommandEnvironment());
  assert.equal(sessionGithubGrant({}, sessionGithubScope({ kind: "owner", repository }), session), undefined);
});

test("each session gets the grant its role allows", () => {
  const delivery = (mode: "merge" | "pr", baseBranch = "main") => ({ mode, repository, headBranch: "infinite/team-abc", baseBranch });
  assert.deepEqual(sessionGithubScope({ kind: "owner", repository }), { sub: "owner", repo: repository, ops: ["fetch", "push", "pr", "merge"], refs: ["refs/heads/*"] });
  assert.equal(sessionGithubScope({ kind: "owner" }), undefined);
  for (const role of ["project-manager", "scout", "implementer", "integrator", "reviewer"] as const)
    assert.deepEqual(sessionGithubScope({ kind: "team", role, repository, delivery: delivery("merge") }), { sub: `team:${role}`, repo: repository, ops: ["fetch"] });
  assert.deepEqual(sessionGithubScope({ kind: "team", role: "delivery", repository, delivery: delivery("merge") }),
    { sub: "team:delivery", repo: repository, ops: ["fetch", "push", "pr", "merge"], refs: ["refs/heads/infinite/team-abc"], base: "main" });
  assert.deepEqual(sessionGithubScope({ kind: "team", role: "delivery", repository, delivery: delivery("pr") }),
    { sub: "team:delivery", repo: repository, ops: ["fetch", "push", "pr"], refs: ["refs/heads/infinite/team-abc"], base: "main" });
  assert.equal(sessionGithubScope({ kind: "team", role: "delivery", repository, delivery: delivery("merge", "release/2.x") })?.base, "release/2.x");
  assert.deepEqual(sessionGithubScope({ kind: "team", role: "scout", repository }), { sub: "team:scout", repo: repository, ops: ["fetch"] });
  for (const role of ["intent-checker", "evaluator"] as const) {
    assert.equal(sessionGithubScope({ kind: "team", role, repository }), undefined);
    assert.equal(sessionGithubScope({ kind: "team", role, repository, delivery: delivery("merge") }), undefined);
  }
  assert.equal(sessionGithubScope({ kind: "team", role: "mission-coordinator", repository }), undefined);
  assert.equal(sessionGithubScope({ kind: "team", role: "permission-coordinator", repository, delivery: delivery("merge") }), undefined);
  assert.equal(sessionGithubScope({ kind: "team", role: "implementer" }), undefined);

  assert.equal(projectGithubRepository({ source: { mode: "github", repository, baseBranch: "main" } }), repository);
  assert.equal(projectGithubRepository({ source: { mode: "laptop" }, team: { checks: [], delivery: { mode: "pr", repository: "example/delivered", baseBranch: "main" } } }), "example/delivered");
  assert.equal(projectGithubRepository({ source: { mode: "laptop" } }), undefined);
});

test("only a session whose creation path says the owner started it gets the owner's scope; any other caller fetches only", () => {
  const owner = { sub: "owner", repo: repository, ops: ["fetch", "push", "pr", "merge"], refs: ["refs/heads/*"] };
  const fetchOnly = { sub: "unattributed", repo: repository, ops: ["fetch"] };
  assert.deepEqual(sessionGithubScopeFor({ team: false, origin: "owner-started", repository }), owner);
  assert.deepEqual(sessionGithubScopeFor({ team: false, origin: undefined, repository }), fetchOnly);
  assert.deepEqual(sessionGithubScopeFor({ team: false, origin: { team: owner }, repository }), fetchOnly);
  assert.equal(sessionGithubScopeFor({ team: false, origin: undefined, repository: undefined }), undefined);
  const delivery = sessionGithubScope({ kind: "team", role: "delivery", repository, delivery: { mode: "pr", repository, headBranch: "infinite/team-abc", baseBranch: "main" } });
  assert.deepEqual(sessionGithubScopeFor({ team: true, origin: { team: delivery }, repository }), delivery);
  assert.equal(sessionGithubScopeFor({ team: true, origin: "owner-started", repository }), undefined);
  assert.equal(sessionGithubScopeFor({ team: true, origin: undefined, repository }), undefined);
});

test("with the boundary configured, session and host grants verify in the proxy with their scope", () => {
  const root = mkdtempSecure("github-boundary-test-");
  const trustedUid = process.getuid!();
  try {
    const key = randomBytes(32);
    const keyPath = join(root, "grant.key");
    writeFileSync(keyPath, `${key.toString("hex")}\n`);
    chmodSync(keyPath, 0o640);
    const config = { autonomy: { boundary: { github: { proxyUrl: "http://127.0.0.1:8417", keyPath } } } };
    const now = Math.floor(Date.now() / 1000);

    const session = sessionGithubGrant(config, sessionGithubScope({ kind: "team", role: "delivery", repository, delivery: { mode: "pr", repository, headBranch: "infinite/team-abc", baseBranch: "main" } }),
      { sessionId: "session-9", projectId: "product-web", trustedUid });
    assert.equal(session?.proxy, "http://127.0.0.1:8417");
    const verified = verifyGrant(session!.grant, key, now);
    assert.equal(verified.ok, true);
    assert.deepEqual({ ...verified.claims, exp: undefined }, { sub: "team:delivery", sid: "session-9", project: "product-web", repo: repository, ops: ["fetch", "push", "pr"], refs: ["refs/heads/infinite/team-abc"], base: "main", exp: undefined });
    assert.ok(verified.claims.exp <= now + 24 * 3600 + 1);

    const hostEnv = hostGithubGrantEnvironment(config, { sid: "publish:run-1", project: "product-web", repo: repository, ops: ["push"], refs: ["refs/heads/infinite/team-1"] }, { trustedUid });
    const host = verifyGrant(hostEnv.INFINITE_GITHUB_GRANT, key, now);
    assert.equal(host.ok, true);
    assert.deepEqual(host.claims.refs, ["refs/heads/infinite/team-1"]);
    assert.equal(host.claims.project, "product-web");
    assert.ok(host.claims.exp <= now + 15 * 60 + 1);
    assert.equal(hostEnv.INFINITE_GITHUB_PROXY, "http://127.0.0.1:8417");
    assert.equal(hostEnv.GIT_CONFIG_VALUE_0, "https://github.com/");
    assert.equal(teamCommandEnvironment(hostEnv).INFINITE_GITHUB_GRANT, hostEnv.INFINITE_GITHUB_GRANT);

    if (trustedUid !== 0) assert.equal(sessionGithubGrant(config, sessionGithubScope({ kind: "owner", repository }), { sessionId: "session-10", projectId: "product-web" }), undefined);
    chmodSync(keyPath, 0o644);
    assert.equal(sessionGithubGrant(config, sessionGithubScope({ kind: "owner", repository }), { sessionId: "session-10", projectId: "product-web", trustedUid }), undefined);
    assert.deepEqual(hostGithubGrantEnvironment(config, { sid: "source:p1", project: "product-web", repo: repository, ops: ["fetch"] }, { trustedUid }), {});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function healthServer(t: TestContext, answer: http.RequestListener) {
  const server = http.createServer(answer);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const oldHealth: http.RequestListener = (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, grantKey: "loaded", tokenCache: "proxy-only" }));
};

async function currentProxy(t: TestContext) {
  const root = mkdtempSecure("github-boundary-proxy-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = validateProxyConfig({ listen: { host: "127.0.0.1", port: 0 }, grantKeyFile: join(root, "grant.key"), tokenDirectory: root, githubCli: join(root, "gh") });
  const server = createGithubProxy({ config, key: randomBytes(32), log: () => {} });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => server.close(done)));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function launchedDeliveryScope(proxyUrl: string) {
  const h = await deliveryRecord("merge", undefined, undefined, { reviewLineage: true });
  try {
    h.f.host.config.autonomy = { boundary: { github: { proxyUrl, keyPath: join(h.f.host.root, "missing.key") } } };
    for (const policy of [h.run.delivery!, h.f.host.config.projects[0]!.team!.delivery!]) policy.baseBranch = "release/2.x";
    h.member.status = "queued";
    delete h.member.startedAt;
    h.stored.deliveryAttempt = undefined;
    const scopes: unknown[] = [];
    const { manager } = h.teams as unknown as { manager: { createTeamSession: (...args: unknown[]) => Promise<{ status: string }> } };
    manager.createTeamSession = async (...args) => { scopes.push(args[7]); return { status: "running" }; };
    await deliveryInternals(h.teams).step(h.stored);
    await h.teams.idle();
    assert.equal(scopes.length, 1, JSON.stringify(h.run.events.slice(-3)));
    return { scope: scopes[0] as GithubGrantScope, branch: h.run.branch };
  } finally { await h.f.close(); }
}

test("a delivery launch names the policy's base branch unless the installed proxy answers without knowing it", { timeout: 60000 }, async t => {
  const key = randomBytes(32);
  const mint = (scope: GithubGrantScope) => mintGithubGrant(key, { ...scope, sid: "session-1", project: "product-web" });
  const warn = t.mock.method(console, "warn", () => {});

  const old = await launchedDeliveryScope(await healthServer(t, oldHealth));
  assert.deepEqual(old.scope, { sub: "team:delivery", repo: "example/app", ops: ["fetch", "push", "pr", "merge"], refs: [`refs/heads/${old.branch}`], base: undefined });
  assert.equal(Object.keys(JSON.parse(Buffer.from(mint(old.scope).split(".")[1]!, "base64url").toString())).sort().join(","), "exp,ops,project,refs,repo,sid,sub");
  assert.equal(warn.mock.calls.filter(call => /base branch/.test(String(call.arguments[0]))).length, 1);

  const current = await launchedDeliveryScope(await currentProxy(t));
  assert.equal(current.scope.base, "release/2.x");
  assert.equal(verifyGrant(mint(current.scope), key).ok, true);

  const failing = await healthServer(t, (_req, res) => { res.writeHead(503); res.end("{}"); });
  for (const proxyUrl of [failing, "http://127.0.0.1:9"])
    assert.equal((await launchedDeliveryScope(proxyUrl)).scope.base, "release/2.x", "a proxy that does not answer leaves the check in the grant");
  assert.equal(warn.mock.calls.filter(call => /base branch/.test(String(call.arguments[0]))).length, 1);
});

test("doctor says when the installed proxy cannot check the base branch of a merge", async t => {
  const line = (proxyUrl: string) => githubProxyDoctorLine({ autonomy: { boundary: { github: { proxyUrl, keyPath: "/missing/grant.key" } } } });
  assert.match((await line(await healthServer(t, oldHealth)))!, / reachable, but it cannot check the base branch of a merge \(install the proxy of this release\) · grant key /);
  assert.match((await line(await currentProxy(t)))!, / reachable · grant key /);
  assert.match((await line("http://127.0.0.1:9"))!, / unreachable · grant key /);
});
