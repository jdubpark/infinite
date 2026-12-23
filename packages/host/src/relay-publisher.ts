import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { githubBoundary, mintGithubGrant, readGithubGrantKey, validGrantRef, validGrantRepository, type GithubKeyOwner } from "./github-grants.js";
import { readNativeResponse } from "./native-http.js";
import { commitHashSchema as oid, gitBranchSchema, type TeamDelivery } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Config } from "./types.js";

type BoundaryConfig = Pick<Config, "autonomy">;
export type RelayPublisherScope = {
  projectId: string; sessionId: string; delivery: TeamDelivery; branch: string; headCommit: string; baseCommit: string;
  pullRequestUrl?: string;
};
export type RelayPublisherOperation = "inspect" | "create" | "merge";
export type RelayPublication = { baseHeadCommit: string; headCommit: string } & (
  | { state: "absent" }
  | { state: "open"; pullRequestUrl: string; checks: "passing" | "pending" | "blocked" }
  | { state: "merged"; pullRequestUrl: string; mergeCommit: string }
);

const refused = () => new TeamError(409, "relay-publisher-refused", "GitHub did not confirm the pinned delivery conditions. Inspect the remote state before any write.");
const nonce = () => randomBytes(32).toString("hex");
const sign = (key: Buffer, value: string) => createHmac("sha256", key).update(value).digest();

function verify(proof: unknown, expected: Buffer) {
  if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof) || !timingSafeEqual(Buffer.from(proof, "hex"), expected)) throw refused();
}

async function connect(config: BoundaryConfig, signal: AbortSignal, owner: GithubKeyOwner) {
  const boundary = githubBoundary(config);
  if (!boundary) throw refused();
  const origin = new URL(boundary.proxyUrl);
  if (!["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname) || !["http:", "https:"].includes(origin.protocol) ||
      origin.origin !== boundary.proxyUrl.replace(/\/$/, "")) throw refused();
  const key = readGithubGrantKey(boundary.keyPath, owner);
  const url = new URL("/relay-publisher", origin);
  const challenge = nonce();
  const response = await fetch(url, { signal, redirect: "error", headers: { "x-infinite-challenge": challenge } });
  if (response.status !== 200) throw refused();
  const { instance, proof } = JSON.parse(await readNativeResponse(response, 1024));
  if (typeof instance !== "string" || !z.uuid().safeParse(instance).success) throw refused();
  verify(proof, sign(key, `relay-publisher:v1:ready:${challenge}:${instance}`));
  return { url, key: sign(key, `relay-publisher:v1:grant:${instance}`) };
}

export async function relayPublisherReady(config: BoundaryConfig, signal?: AbortSignal, owner: GithubKeyOwner = {}): Promise<boolean> {
  try {
    await connect(config, AbortSignal.any([AbortSignal.timeout(3000), ...(signal ? [signal] : [])]), owner);
    return true;
  } catch { return false; }
}

const ref = z.object({ name: z.string(), prefix: z.literal("refs/heads/"), target: z.object({ oid }) });
const commit = z.object({ oid, tree: z.object({ oid }) });
const pull = z.object({
  number: z.number().int().positive(), state: z.enum(["OPEN", "MERGED"]), isCrossRepository: z.literal(false),
  headRepository: z.object({ nameWithOwner: z.string() }), headRefName: z.string(), headRefOid: oid,
  baseRefName: z.string(), baseRefOid: oid, isDraft: z.literal(false), isInMergeQueue: z.literal(false), isMergeQueueEnabled: z.boolean(),
  autoMergeRequest: z.null(), mergeStateStatus: z.string(), mergeable: z.string(), reviewDecision: z.string().nullable(),
  commits: z.object({ totalCount: z.number().int().positive() }),
  mergeCommit: commit.extend({ history: z.object({ nodes: z.array(z.object({
    oid, parents: z.object({ totalCount: z.number().int(), nodes: z.array(z.object({ oid })) }),
  })).max(32) }) }).nullable(),
});
const repository = z.object({
  nameWithOwner: z.string(), head: ref.nullable(),
  base: ref.extend({ target: z.object({ oid, history: z.object({ nodes: z.array(z.object({ oid })).max(32) }) }) }),
  reviewed: commit.extend({ statusCheckRollup: z.object({ state: z.string() }).nullable() }),
  pullRequests: z.object({ totalCount: z.number().int().min(0).max(1), nodes: z.array(pull).max(1) }),
});

function mergedCommit(scope: RelayPublisherScope, pr: z.infer<typeof pull>, tree: string) {
  const { delivery, baseCommit, headCommit } = scope, merged = pr.mergeCommit;
  if (!merged || delivery.mode !== "merge" || merged.tree.oid !== tree) throw refused();
  const count = delivery.mergeMethod === "rebase" ? pr.commits.totalCount : 1;
  if (count > merged.history.nodes.length) throw refused();
  let expected = merged.oid;
  for (const item of merged.history.nodes.slice(0, count)) {
    const { parents } = item;
    if (item.oid !== expected || parents.totalCount !== parents.nodes.length ||
        parents.totalCount !== (delivery.mergeMethod === "merge" ? 2 : 1) ||
        (delivery.mergeMethod === "merge" && parents.nodes[1].oid !== headCommit)) throw refused();
    expected = parents.nodes[0].oid;
  }
  if (expected !== baseCommit) throw refused();
  return merged.oid;
}

function observe(scope: RelayPublisherScope, input: unknown): RelayPublication {
  const { delivery, branch, headCommit } = scope, repo = repository.parse(input);
  const name = delivery.repository.toLowerCase(), baseHeadCommit = repo.base.target.oid;
  const pr = repo.pullRequests.nodes[0];
  if (repo.nameWithOwner.toLowerCase() !== name || repo.base.name !== delivery.baseBranch || repo.reviewed.oid !== headCommit ||
      repo.pullRequests.totalCount !== repo.pullRequests.nodes.length ||
      (repo.head ? repo.head.name !== branch || repo.head.target.oid !== headCommit : pr?.state !== "MERGED")) throw refused();
  if (!pr) {
    if (scope.pullRequestUrl !== undefined) throw refused();
    return { state: "absent", baseHeadCommit, headCommit };
  }
  if (pr.headRepository.nameWithOwner.toLowerCase() !== name || pr.headRefName !== branch ||
      pr.headRefOid !== headCommit || pr.baseRefName !== delivery.baseBranch) throw refused();
  const pullRequestUrl = `https://github.com/${delivery.repository}/pull/${pr.number}`;
  if (scope.pullRequestUrl !== undefined && scope.pullRequestUrl !== pullRequestUrl) throw refused();
  if (pr.state === "MERGED") {
    const mergeCommit = mergedCommit(scope, pr, repo.reviewed.tree.oid);
    if (baseHeadCommit !== mergeCommit && !repo.base.target.history.nodes.some(item => item.oid === mergeCommit)) throw refused();
    return { state: "merged", baseHeadCommit, headCommit, pullRequestUrl, mergeCommit };
  }
  if (pr.mergeCommit || pr.baseRefOid !== baseHeadCommit) throw refused();
  if (delivery.mode === "merge" && delivery.mergeMethod === "rebase" && pr.commits.totalCount > 32) throw refused();
  const rollup = repo.reviewed.statusCheckRollup;
  const passing = !pr.isMergeQueueEnabled && pr.mergeable === "MERGEABLE" && pr.mergeStateStatus === "CLEAN" &&
    (pr.reviewDecision === null || pr.reviewDecision === "APPROVED") && (!rollup || rollup.state === "SUCCESS");
  const pending = pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN" || rollup?.state === "PENDING" || rollup?.state === "EXPECTED";
  return { state: "open", baseHeadCommit, headCommit, pullRequestUrl, checks: passing ? "passing" : pending ? "pending" : "blocked" };
}

export async function relayPublisher(config: BoundaryConfig, scope: RelayPublisherScope, operation: RelayPublisherOperation,
  current: () => boolean, signal?: AbortSignal, owner: GithubKeyOwner = {}): Promise<RelayPublication> {
  const { sessionId: sid, projectId: project, branch, headCommit, baseCommit } = scope;
  const delivery = { ...scope.delivery }, { repository: repo, baseBranch } = delivery;
  const frozen = { ...scope, delivery };
  const deadline = AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]);
  let writing = false;
  try {
    if (!current() || !["inspect", "create", "merge"].includes(operation) ||
        !(delivery.mode === "pr" || delivery.mode === "merge" && ["squash", "merge", "rebase"].includes(delivery.mergeMethod)) ||
        operation === "merge" && (delivery.mode !== "merge" || !frozen.pullRequestUrl) || !validGrantRepository(repo) || headCommit === baseCommit ||
        ![headCommit, baseCommit].every(value => oid.safeParse(value).success) || branch === baseBranch ||
        ![branch, baseBranch].every(value => gitBranchSchema.safeParse(value).success && validGrantRef(`refs/heads/${value}`, false))) throw refused();
    const { url, key } = await connect(config, deadline, owner);

    async function request(action: RelayPublisherOperation, number?: number) {
      const body = JSON.stringify({ nonce: nonce(), action, branch, baseBranch, headCommit, baseCommit,
        method: delivery.mode === "merge" ? delivery.mergeMethod : null, number });
      const sub = `relay:${createHash("sha256").update(body).digest("hex")}`;
      const grant = mintGithubGrant(key, { sub, sid, project, repo, ttlSeconds: 45,
        ...(action === "inspect" ? { ops: ["fetch", "pr"] } : {
          ops: action === "merge" ? ["push", "pr", "merge"] : ["push", "pr"], refs: [`refs/heads/${branch}`],
        }),
      });
      if (!current() || deadline.aborted) throw refused();
      if (action !== "inspect") writing = true;
      const result = await fetch(url, {
        method: "POST", signal: deadline, redirect: "error", body,
        headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
      });
      if (result.status !== 200) throw refused();
      const text = await readNativeResponse(result, 128 * 1024);
      verify(result.headers.get("x-infinite-proof"), sign(key, `reply:${sub}:${text}`));
      if (!current() || deadline.aborted) throw refused();
      return JSON.parse(text);
    }

    const before = observe(frozen, await request("inspect"));
    if (operation === "inspect") return before;
    if (before.baseHeadCommit !== baseCommit) throw refused();
    if (operation === "create") {
      if (before.state !== "absent") throw refused();
      const { number } = z.object({ number: z.number().int().positive() }).parse(await request("create"));
      const after = observe(frozen, await request("inspect"));
      if (after.state !== "open" || after.baseHeadCommit !== baseCommit || after.pullRequestUrl !== `https://github.com/${repo}/pull/${number}`) throw refused();
      return after;
    }
    if (before.state !== "open" || before.checks !== "passing") throw refused();
    const { sha } = z.object({ merged: z.literal(true), sha: oid }).parse(await request("merge", Number(before.pullRequestUrl.split("/").at(-1))));
    const after = observe(frozen, await request("inspect"));
    if (after.state !== "merged" || after.pullRequestUrl !== before.pullRequestUrl || after.mergeCommit !== sha) throw refused();
    return after;
  } catch {
    if (writing) throw new TeamError(409, "relay-publisher-uncertain", "The GitHub write could not be confirmed. Reconcile the remote state before continuing.");
    throw refused();
  }
}
