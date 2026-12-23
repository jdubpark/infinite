import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createGithubProxy, validateProxyConfig } from "../../scripts/github-proxy.mjs";
import type { RelayPublisherScope } from "../../packages/host/src/relay-publisher.js";
import { mkdtempSecure } from "../helpers.js";

interface RemoteState {
  repository: string; branch: string; baseBranch: string; mergeMethod: "squash" | "merge" | "rebase";
  baseCommit: string; headCommit: string | null; mergeCommit: string; phase: "absent" | "open" | "merged";
  refuse?: boolean; loseReply?: boolean;
}

async function listen(server: http.Server, t: TestContext) {
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function relayPublisherFixture(t: TestContext, overrides: Partial<RemoteState> = {}) {
  const state: RemoteState = {
    repository: "example/product", branch: "infinite/team-1", baseBranch: "main", mergeMethod: "squash",
    baseCommit: "a".repeat(40), headCommit: "b".repeat(40), mergeCommit: "c".repeat(40), phase: "absent", ...overrides,
  };
  const { repository, branch, baseBranch, mergeMethod, headCommit, baseCommit } = state;
  if (!headCommit) throw new Error("The fixture needs a published commit.");
  const scope: RelayPublisherScope = { projectId: "product", sessionId: "session-1", branch, baseCommit, headCommit,
    delivery: { mode: "merge", repository, baseBranch, mergeMethod } };
  const tree = { oid: "d".repeat(40) };
  const pull = {
    number: 12, isCrossRepository: false, headRepository: { nameWithOwner: repository },
    headRefName: branch, headRefOid: headCommit, baseRefName: baseBranch, isDraft: false, isInMergeQueue: false, isMergeQueueEnabled: false,
    autoMergeRequest: null, mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", reviewDecision: "APPROVED", commits: { totalCount: 1 },
  };
  const parents = mergeMethod === "merge" ? [baseCommit, headCommit] : [baseCommit];
  const merged = { oid: state.mergeCommit, tree: { ...tree }, history: { nodes: [
    { oid: state.mergeCommit, parents: { totalCount: parents.length, nodes: parents.map(oid => ({ oid })) } },
  ] } };
  const remote = {
    rollup: { state: "SUCCESS" } as { state: string } | null, duplicate: false, reads: 0,
    onRead: undefined as (() => void) | undefined, pull, merged, baseHistory: [] as string[],
  };
  const writes: { method: string; path: string; body: unknown }[] = [];
  const token = randomBytes(32).toString("hex");
  const upstream = await listen(http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const respond = (code: number, data: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${token}`) return respond(401, {});
    if (req.method === "POST" && req.url === "/graphql") {
      remote.reads++;
      remote.onRead?.();
      const vars = body.variables;
      if (`${vars.owner}/${vars.repo}` !== repository || vars.oid !== headCommit || vars.head !== `refs/heads/${branch}` ||
          vars.base !== `refs/heads/${baseBranch}` || vars.branch !== branch) return respond(400, {});
      const ref = (name: string, oid: string) => ({ prefix: "refs/heads/", name, target: { oid,
        history: { nodes: [oid, ...remote.baseHistory].map(oid => ({ oid })) },
      } });
      const nodes = state.phase === "absent" ? [] : [{ ...pull, baseRefOid: state.baseCommit,
        state: state.phase.toUpperCase(), mergeCommit: state.phase === "merged" ? merged : null }];
      if (remote.duplicate) nodes.push({ ...nodes[0], number: 13 });
      return respond(200, { data: { repository: {
        nameWithOwner: state.repository, base: ref(state.baseBranch, state.baseCommit),
        head: state.headCommit && ref(state.branch, state.headCommit),
        reviewed: { oid: headCommit, tree, statusCheckRollup: remote.rollup },
        pullRequests: { totalCount: nodes.length, nodes },
      } } });
    }
    writes.push({ method: req.method!, path: req.url!, body });
    if (state.refuse) return respond(403, { message: "Upstream refusal" });
    if (req.method === "POST" && req.url === `/repos/${repository}/pulls` && state.phase === "absent") {
      state.phase = "open";
      if (state.loseReply) return res.destroy();
      return respond(201, { number: pull.number, state: "open",
        head: { ref: branch, sha: state.headCommit, repo: { full_name: repository } },
        base: { ref: baseBranch, sha: state.baseCommit, repo: { full_name: repository } },
      });
    }
    if (req.method === "PUT" && req.url === `/repos/${repository}/pulls/${pull.number}/merge` && state.phase === "open") {
      if (body.sha !== state.headCommit) return respond(409, {});
      state.phase = "merged";
      state.baseCommit = state.mergeCommit;
      state.headCommit = null;
      if (state.loseReply) return res.destroy();
      return respond(200, { merged: true, sha: state.mergeCommit });
    }
    return respond(404, {});
  }), t);

  const root = mkdtempSecure("relay-publisher-");
  const tokenDirectory = mkdtempSync(join(tmpdir(), "relay-upstream-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(tokenDirectory, { recursive: true, force: true });
  });
  const key = randomBytes(32), keyPath = join(root, "grant.key");
  writeFileSync(keyPath, key.toString("hex"), { mode: 0o400 });
  writeFileSync(join(tokenDirectory, `${createHash("sha256").update(repository.toLowerCase()).digest("hex")}.json`), JSON.stringify({
    schemaVersion: 1, repository, repositoryId: 1, installationId: 2, token, expiresAt: new Date(Date.now() + 600_000).toISOString(),
    permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", metadata: "read" },
  }), { mode: 0o600 });
  const settings = validateProxyConfig({ listen: { host: "127.0.0.1", port: 0 }, grantKeyFile: keyPath, tokenDirectory,
    githubCli: "/usr/bin/false", upstream });
  const options = { config: settings, key, log() {} };
  const proxy = createGithubProxy(options);
  const proxyUrl = await listen(proxy, t);
  const config = { autonomy: { boundary: { github: { proxyUrl, keyPath } } } };
  return { config, scope, owner: { trustedUid: process.getuid!() }, state, remote, writes, proxy, key };
}
