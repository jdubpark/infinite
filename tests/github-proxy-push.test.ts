import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintGithubGrant } from "../packages/host/src/github-grants.js";
import { TeamPublisher } from "../packages/host/src/team-publisher.js";
import type { Stored } from "../packages/host/src/teams.js";
import { teamCommand, teamGitArgs } from "../packages/host/src/team-workspace.js";
import { createGithubProxy, validateProxyConfig } from "../scripts/github-proxy.mjs";

const TOKEN = "ghs_fixtureInstallationToken0123456789";
const root = realpathSync(mkdtempSync(join(tmpdir(), "gh-push-")));
const bare = join(root, "repos", "example", "product.git");
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe", env: gitEnv }).trim();

const upstreamPosts: string[] = [];
const logs: Record<string, unknown>[] = [];
let upstream: http.Server, proxy: http.Server, proxyPort = 0;
let ws = "", mainCommit = "", published = "", head = "";

function backend(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url!, "http://127.0.0.1");
  if (req.method === "POST") upstreamPosts.push(url.pathname);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", GIT_PROJECT_ROOT: join(root, "repos"), GIT_HTTP_EXPORT_ALL: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    REQUEST_METHOD: req.method!, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "",
    REMOTE_USER: "x-access-token", REMOTE_ADDR: "127.0.0.1", SERVER_PROTOCOL: "HTTP/1.1", GATEWAY_INTERFACE: "CGI/1.1",
  };
  if (req.headers["content-length"]) env.CONTENT_LENGTH = String(req.headers["content-length"]);
  if (req.headers["content-encoding"]) env.HTTP_CONTENT_ENCODING = String(req.headers["content-encoding"]);
  if (req.headers["git-protocol"]) env.HTTP_GIT_PROTOCOL = String(req.headers["git-protocol"]);
  const child = spawn("git", ["http-backend"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const output: Buffer[] = [];
  child.stdout.on("data", chunk => output.push(chunk));
  child.stdin.on("error", () => undefined);
  req.pipe(child.stdin);
  child.once("close", () => {
    const all = Buffer.concat(output);
    const split = all.indexOf("\r\n\r\n");
    const headerText = split < 0 ? "" : all.subarray(0, split).toString("latin1");
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon < 0) continue;
      const name = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim();
      if (name === "status") status = Number.parseInt(value, 10);
      else headers[name] = value;
    }
    res.writeHead(status, headers);
    res.end(split < 0 ? all : all.subarray(split + 4));
  });
}

test.before(async () => {
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "--initial-branch=main");
  writeFileSync(join(source, "a.txt"), "base\n");
  git(source, "add", "a.txt");
  git(source, "commit", "-m", "base");
  mainCommit = git(source, "rev-parse", "HEAD");
  mkdirSync(join(root, "repos", "example"), { recursive: true });
  git(root, "init", "--bare", "--initial-branch=main", bare);
  git(bare, "config", "http.receivepack", "true");
  git(source, "push", bare, "main:refs/heads/main");

  const other = join(root, "other");
  git(root, "clone", `file://${bare}`, other);
  writeFileSync(join(other, "b.txt"), "published\n");
  git(other, "add", "b.txt");
  git(other, "commit", "-m", "published head");
  published = git(other, "rev-parse", "HEAD");
  git(other, "push", bare, `${published}:refs/heads/infinite/team-x`);

  ws = join(root, "ws");
  git(root, "clone", "--depth", "1", "--single-branch", "-b", "main", `file://${bare}`, ws);
  writeFileSync(join(ws, "c.txt"), "re-integrated\n");
  git(ws, "add", "c.txt");
  git(ws, "commit", "-m", "re-integrated head");
  head = git(ws, "rev-parse", "HEAD");

  upstream = http.createServer(backend);
  await new Promise<void>(done => upstream.listen(0, "127.0.0.1", done));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const tokenDirectory = join(root, "tokens");
  mkdirSync(tokenDirectory, { mode: 0o700 });
  writeFileSync(join(tokenDirectory, `${createHash("sha256").update("example/product").digest("hex")}.json`), JSON.stringify({
    schemaVersion: 1, repository: "example/product", repositoryId: 11, installationId: 22, token: TOKEN,
    expiresAt: new Date(Date.now() + 50 * 60_000).toISOString(),
    permissions: { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", metadata: "read" },
  }), { mode: 0o600 });
  chmodSync(tokenDirectory, 0o700);
  const config = validateProxyConfig({
    listen: { host: "127.0.0.1", port: 0 }, grantKeyFile: join(root, "grant.key"), tokenDirectory, githubCli: join(root, "gh"),
    upstream: `http://127.0.0.1:${upstreamPort}`,
  });
  proxy = createGithubProxy({ config, key, log: (record: Record<string, unknown>) => logs.push(record) });
  await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
  proxyPort = (proxy.address() as { port: number }).port;
});

test.after(async () => {
  await new Promise(done => proxy.close(done));
  await new Promise(done => upstream.close(done));
  rmSync(root, { recursive: true, force: true });
});

const key = randomBytes(32);
const remoteUrl = () => {
  const grant = mintGithubGrant(key, { sub: "host", sid: "publish:test", project: "product-web", repo: "example/product", ops: ["fetch", "push"], refs: ["refs/heads/infinite/*"] });
  return `http://x-infinite-grant:${grant}@127.0.0.1:${proxyPort}/example/product.git`;
};
const remoteRef = (ref: string) => {
  try { return git(bare, "rev-parse", "--verify", "-q", ref); } catch { return ""; }
};

test("a shallow re-integrated head rejected by git reaches a sibling branch through the proxy without a force push", { timeout: 60000 }, async () => {
  const postsBefore = upstreamPosts.length, logsBefore = logs.length;
  const result = await teamCommand({ command: "git", args: teamGitArgs(ws, ["push", remoteUrl(), `${head}:refs/heads/infinite/team-x`]) }, ws);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.output, /\[rejected\].*\(fetch first\)/);
  assert.doesNotMatch(result.output, /HTTP 403|RPC failed/);
  const empty = logs.slice(logsBefore).find(entry => entry.reason === "command-list-empty");
  assert.deepEqual([empty?.decision, empty?.status], ["allow", 200]);
  assert.equal(upstreamPosts.length, postsBefore);
  assert.equal(remoteRef("refs/heads/infinite/team-x"), published);

  const run = {
    id: "run-push", projectId: "product-web", provider: "demo", title: "Publish", objective: "Publish a re-integrated head", parallelism: 1, revision: 1,
    status: "reviewing", createdAt: "2026-12-15T00:00:00.000Z", updatedAt: "2026-12-15T00:00:00.000Z", workspace: ws, branch: "infinite/team-x",
    baseCommit: mainCommit, headCommit: head, tasks: [], members: [], decisions: [], checks: [], steering: [], events: [] as { text: string }[], round: 0,
  };
  const stored = { run, fingerprint: "push", receipts: {}, prepared: true } as unknown as Stored;
  const config = {
    projects: [{ id: "product-web", name: "Product", path: ws, source: { mode: "github", repository: "example/product", baseBranch: "main" } }],
    source: { remoteOverrides: { "product-web": remoteUrl() } },
    teams: { publishHeads: true },
  };
  const publisher = new TeamPublisher({
    records: new Map([[run.id, stored]]), config: config as never, save: () => undefined,
    event: (_stored, text) => { run.events.push({ text }); }, enqueue: async (_id, fn) => fn(), options: undefined, retentionNow: () => "2026-12-15T00:00:00.000Z",
  } as never);
  assert.equal(publisher.startPublication(stored), true);
  await Promise.all([...publisher.publicationTasks]);
  const publication = (run as { publication?: { branch?: string; commit?: string; failure?: unknown } }).publication;
  assert.equal(publication?.branch, `infinite/team-x-${head.slice(0, 8)}`);
  assert.equal(publication?.commit, head);
  assert.equal(publication?.failure, undefined);
  assert.equal(remoteRef("refs/heads/infinite/team-x"), published);
  assert.equal(remoteRef(`refs/heads/infinite/team-x-${head.slice(0, 8)}`), head);
});
