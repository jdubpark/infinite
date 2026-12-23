import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import test from "node:test";
import { mintGithubGrant } from "../packages/host/src/github-grants.js";
import { relayPublisher, relayPublisherReady, type RelayPublisherOperation } from "../packages/host/src/relay-publisher.js";
import { relayPublisherFixture } from "./fixtures/relay-publisher.js";

type Fixture = Awaited<ReturnType<typeof relayPublisherFixture>>;
const run = (f: Fixture, action: RelayPublisherOperation, current = () => true) =>
  relayPublisher(f.config, f.scope, action, current, undefined, f.owner);
const refused = { code: "relay-publisher-refused" };
const uncertain = { code: "relay-publisher-uncertain" };
const pullRequestUrl = "https://github.com/example/product/pull/12";

test("an isolated publisher creates only the pinned pull request and never merges in PR mode", async t => {
  const f = await relayPublisherFixture(t);
  const { scope, writes } = f;
  scope.delivery = { mode: "pr", repository: "example/product", baseBranch: "main" };
  assert.equal(await relayPublisherReady(f.config, undefined, f.owner), true);
  assert.equal(await relayPublisherReady({}, undefined, f.owner), false);
  assert.equal((await run(f, "inspect")).state, "absent");
  assert.equal(writes.length, 0);
  const result = await run(f, "create");
  assert.deepEqual(result, { state: "open", pullRequestUrl,
    checks: "passing", headCommit: scope.headCommit, baseHeadCommit: scope.baseCommit });
  scope.pullRequestUrl = pullRequestUrl;
  await assert.rejects(run(f, "create"), refused);
  assert.deepEqual(await run(f, "inspect"), result);
  await assert.rejects(run(f, "merge"), refused);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, "/repos/example/product/pulls");
  assert.equal(writes[0].method, "POST");
  assert.deepEqual(Object.keys(writes[0].body as object).sort(), ["base", "body", "head", "title"]);
  assert.equal((writes[0].body as { head: string }).head, scope.branch);
  assert.equal((writes[0].body as { base: string }).base, scope.delivery.baseBranch);
});

test("a merge uses the configured method and exact head, then checks the resulting tree and parents after branch removal", async t => {
  for (const mergeMethod of ["merge", "squash", "rebase"] as const) {
    const f = await relayPublisherFixture(t, { mergeMethod, phase: "open" });
    f.scope.pullRequestUrl = pullRequestUrl;
    const result = await run(f, "merge");
    assert.deepEqual(result, { state: "merged", pullRequestUrl,
      headCommit: f.scope.headCommit, baseHeadCommit: f.state.mergeCommit, mergeCommit: f.state.mergeCommit });
    await assert.rejects(run(f, "merge"), refused);
    assert.deepEqual(await run(f, "inspect"), result);
    assert.deepEqual(f.writes, [{ method: "PUT", path: "/repos/example/product/pulls/12/merge",
      body: { sha: f.scope.headCommit, merge_method: mergeMethod } }]);
    const { tree, history } = f.remote.merged;
    f.state.baseCommit = "9".repeat(40);
    await assert.rejects(run(f, "inspect"), refused);
    f.remote.baseHistory.push(f.state.mergeCommit);
    assert.deepEqual(await run(f, "inspect"), { ...result, baseHeadCommit: f.state.baseCommit });
    const expected = tree.oid;
    tree.oid = "f".repeat(40);
    await assert.rejects(run(f, "inspect"), refused);
    tree.oid = expected;
    history.nodes[0].parents.nodes.at(-1)!.oid = "e".repeat(40);
    await assert.rejects(run(f, "inspect"), refused);
  }
});

test("a clean PR waits for GitHub to report checks on the reviewed commit", async t => {
  const f = await relayPublisherFixture(t, { phase: "open" });
  f.scope.pullRequestUrl = pullRequestUrl;
  f.remote.rollup = null;
  const observed = await run(f, "inspect");
  await assert.rejects(run(f, "merge"), refused);
  assert.deepEqual(f.writes, []);
  assert.equal(observed.state, "open");
  assert.equal(observed.checks, "pending");
  f.remote.rollup = { state: "SUCCESS" };
  assert.equal((await run(f, "merge")).state, "merged");
  assert.equal(f.writes.length, 1);
});

test("remote drift, ambiguous pull requests, failing checks and loss of authority refuse the write", async t => {
  const f = await relayPublisherFixture(t);
  const { state, remote, scope } = f;
  state.headCommit = "e".repeat(40);
  await assert.rejects(run(f, "create"), refused);
  state.headCommit = scope.headCommit;
  state.baseCommit = "f".repeat(40);
  assert.equal((await run(f, "inspect")).baseHeadCommit, state.baseCommit);
  await assert.rejects(run(f, "create"), refused);
  state.phase = "open";
  scope.pullRequestUrl = pullRequestUrl;
  await assert.rejects(run(f, "merge"), refused);
  state.baseCommit = scope.baseCommit;
  remote.duplicate = true;
  await assert.rejects(run(f, "merge"), refused);
  remote.duplicate = false;
  const valid = { ...remote.pull };
  for (const changes of [
    { headRefOid: "e".repeat(40) }, { baseRefName: "release" }, { headRefName: "other" }, { isCrossRepository: true },
    { headRepository: { nameWithOwner: "other/product" } }, { isInMergeQueue: true }, { isMergeQueueEnabled: true }, { isDraft: true },
    { reviewDecision: "REVIEW_REQUIRED" }, { mergeStateStatus: "BLOCKED" }, { mergeable: "UNKNOWN" },
  ]) {
    Object.assign(remote.pull, changes);
    await assert.rejects(run(f, "merge"), refused);
    Object.assign(remote.pull, valid);
  }
  for (const status of ["PENDING", "FAILURE"]) {
    remote.rollup = { state: status };
    await assert.rejects(run(f, "merge"), refused);
  }
  remote.rollup = { state: "SUCCESS" };
  let current = true;
  remote.onRead = () => { current = false; };
  await assert.rejects(run(f, "merge", () => current), refused);
  assert.equal(current, false);
  assert.deepEqual(f.writes, []);
});

test("only the previously observed PR can be merged, even if its replacement has the same refs and reviewed head", async t => {
  const f = await relayPublisherFixture(t, { phase: "open" });
  await assert.rejects(run(f, "merge"), refused);
  const observed = await run(f, "inspect");
  assert.equal(observed.state, "open");
  f.scope.pullRequestUrl = observed.pullRequestUrl;
  f.remote.pull.number++;
  await assert.rejects(run(f, "merge"), refused);
  await assert.rejects(run(f, "inspect"), refused);
  f.state.phase = "absent";
  await assert.rejects(run(f, "create"), refused);
  assert.deepEqual(f.writes, []);
});

test("an unconfirmed write stays uncertain until the agent inspects the remote outcome", async t => {
  const f = await relayPublisherFixture(t, { loseReply: true });
  await assert.rejects(run(f, "create"), uncertain);
  assert.equal((await run(f, "inspect")).state, "open");
  f.scope.pullRequestUrl = pullRequestUrl;
  await assert.rejects(run(f, "merge"), uncertain);
  assert.equal((await run(f, "inspect")).state, "merged");
  assert.deepEqual(f.writes.map(item => item.method), ["POST", "PUT"]);
});

test("the proxy rejects ordinary grants and refuses reuse of a signed publisher request", async t => {
  const f = await relayPublisherFixture(t);
  const { proxyUrl } = f.config.autonomy.boundary.github;
  const post = (grant: string, body: string) => fetch(`${proxyUrl}/relay-publisher`, {
    method: "POST", body, headers: { "content-type": "application/json", authorization: `Bearer ${grant}` },
  });
  const captured: { grant: string; body: string }[] = [];
  f.proxy.prependListener("request", (req: IncomingMessage) => {
    if (req.method !== "POST") return;
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { captured.push({ grant: req.headers.authorization!.slice(7), body }); });
  });
  await run(f, "create");
  const { grant, body } = captured.find(item => JSON.parse(item.body).action === "create")!;
  for (const sub of ["host", "team:delivery", "owner"]) {
    const ordinary = mintGithubGrant(f.key, { sub, sid: f.scope.sessionId, project: f.scope.projectId,
      repo: f.scope.delivery.repository, ops: ["push", "pr"], refs: [`refs/heads/${f.scope.branch}`], ttlSeconds: 45 });
    assert.equal((await post(ordinary, body)).status, 401);
  }
  assert.equal((await post(grant, body)).status, 403);
  assert.equal((await post(grant, body.replace("main", "release"))).status, 403);
  assert.equal(f.writes.length, 1);
});
