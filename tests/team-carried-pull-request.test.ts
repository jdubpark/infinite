import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriedPullRequest, deliveryPromptStale, teamDeliveryBranch, teamPrompt } from "../packages/host/src/team-prompts.js";
import { TeamPublisher } from "../packages/host/src/team-publisher.js";
import { deliveryBranchMatches } from "../packages/host/src/team-recovery.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";

const URL = "https://github.com/example/app/pull/7";
const BRANCH = "infinite/team-x";
const H = "1".repeat(40), M = "2".repeat(40), BASE = "3".repeat(40);

function carriedRun(overrides: Partial<TeamRun> = {}): TeamRun {
  const at = "2026-12-15T00:00:00.000Z";
  return {
    id: "00000000-0000-4000-8000-000000000007", projectId: "app", provider: "codex", title: "Carry", objective: "Carry a pull request",
    parallelism: 1, revision: 2, status: "delivering", createdAt: at, updatedAt: at, workspace: "/unused", branch: BRANCH,
    baseCommit: BASE, headCommit: M, tasks: [], members: [], decisions: [], checks: [], steering: [], events: [], round: 0,
    delivery: { mode: "merge", repository: "example/app", baseBranch: "main", mergeMethod: "squash" },
    observedPullRequest: { revision: 1, headCommit: H, pullRequestUrl: URL, branch: BRANCH, summary: "Inspection found the pull request", reportedAt: at },
    publication: { repository: "example/app", branch: `${BRANCH}-${M.slice(0, 8)}`, commit: M, publishedAt: at },
    ...overrides,
  } as TeamRun;
}

test("merge delivery targets the observed pull request branch and keeps the carried head in its prompt", () => {
  const run = carriedRun();
  assert.equal(carriedPullRequest(run)?.pullRequestUrl, URL);
  assert.equal(teamDeliveryBranch(run), BRANCH);
  assert.equal(deliveryBranchMatches(run, BRANCH), true);
  assert.equal(deliveryBranchMatches(run, `${BRANCH}-${M.slice(0, 8)}`), false);
  assert.equal(deliveryBranchMatches(run, "infinite/other"), false);

  const prompt = teamPrompt(run, "delivery");
  assert.ok(prompt.includes(`Use deterministic head branch ${BRANCH}, base branch`));
  assert.ok(prompt.includes(`This run continues its pull request ${URL} on branch ${BRANCH}`));
  assert.ok(prompt.includes(JSON.stringify([H])), "the head the pull request had is in the fast-forward list");
  assert.ok(prompt.includes("the head its pull request had when the base moved"));
  assert.ok(prompt.includes(`${BRANCH}-${M.slice(0, 8)} as a checkpoint`));
  assert.ok(prompt.includes("Never open another pull request. If that pull request is closed or merged, report blocked."));
  assert.ok(!prompt.includes("The host has already published"));
  assert.ok(prompt.includes(`inspect the pull request ${URL} and its branch ${BRANCH}`));
  assert.ok(!prompt.includes("When the base moved and no publication occurred"));

  const member = { role: "delivery", prompt: "An older delivery prompt" } as TeamMember;
  assert.equal(deliveryPromptStale(run, member), true);
  assert.equal(deliveryPromptStale(run, { ...member, prompt }), false);
});

test("a pull request observed in the same revision, or in pr mode, is not carried", () => {
  const same = carriedRun({ revision: 1 });
  assert.equal(carriedPullRequest(same), undefined);
  assert.ok(teamPrompt(same, "delivery").includes("The host has already published"));
  const pr = carriedRun({ delivery: { mode: "pr", repository: "example/app", baseBranch: "main" } });
  assert.equal(carriedPullRequest(pr), undefined);
  assert.equal(teamDeliveryBranch(pr), `${BRANCH}-${M.slice(0, 8)}`);
});

test("reconciliation text names the base move rule in merge mode and keeps the pr text", () => {
  const merge = carriedRun({ observedPullRequest: undefined });
  const mergePrompt = teamPrompt(merge, "delivery");
  assert.ok(mergePrompt.includes("The host then merges the new base into the reviewed head, or assigns an integrator when that merge conflicts"));
  assert.ok(mergePrompt.includes("Do not merge the base into the branch yourself."));
  assert.ok(!mergePrompt.includes("bounded clean-base recovery"));
  const pr = carriedRun({ observedPullRequest: undefined, delivery: { mode: "pr", repository: "example/app", baseBranch: "main" } });
  const prPrompt = teamPrompt(pr, "delivery");
  assert.ok(prPrompt.includes("The host may start bounded clean-base recovery only for no-publication evidence; subsequent work must pass checks and independent review again."));
  assert.ok(!prPrompt.includes("Do not merge the base into the branch yourself."));
});

test("merge delivery allows a fast-forward from heads of earlier revisions and pr delivery does not", () => {
  const H0 = "a".repeat(40), H1 = "b".repeat(40);
  const continuation = (revision: number, headCommit: string) => ({ revision, requestId: `request-${revision}`, at: "2026-12-15T00:00:00.000Z", reason: "More work", headCommit, tasks: [] });
  const phrase = "a head this run recorded in an earlier revision";
  const run = carriedRun({ observedPullRequest: undefined, publication: undefined, revision: 3, continuations: [continuation(1, H0), continuation(2, H1), continuation(3, M)] });
  const merge = teamPrompt(run, "delivery");
  assert.ok(merge.includes(`${phrase}: ${JSON.stringify([H0, H1])}`));
  assert.ok(merge.includes("a fast-forward from an earlier repair head recorded for this run or a head this run recorded in an earlier revision:"));
  assert.ok(merge.includes(`${JSON.stringify([H0, H1])}. Otherwise block`), "the run head is not in the list");
  const pr = teamPrompt({ ...run, delivery: { mode: "pr", repository: "example/app", baseBranch: "main" } }, "delivery");
  assert.ok(!pr.includes(phrase));
  assert.ok(!pr.includes(H0));
  const carried = teamPrompt(carriedRun({ continuations: [continuation(1, H)] }), "delivery");
  assert.ok(carried.includes(`an earlier repair head recorded for this run, ${phrase} or the head its pull request had when the base moved: ${JSON.stringify([H])}`));
});

const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe",
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Example Developer", GIT_AUTHOR_EMAIL: "dev@example.invalid",
    GIT_COMMITTER_NAME: "Example Developer", GIT_COMMITTER_EMAIL: "dev@example.invalid" } }).trim();

test("the publisher puts the carried head on a checkpoint branch and leaves the pull request branch alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "carried-pr-"));
  try {
    const workspace = join(root, "workspace"), remote = join(root, "remote.git");
    gitIn(root, "init", "--initial-branch=main", workspace);
    writeFileSync(join(workspace, "a.txt"), "base\n");
    gitIn(workspace, "add", "a.txt");
    gitIn(workspace, "commit", "-m", "Base");
    const base = gitIn(workspace, "rev-parse", "HEAD");
    writeFileSync(join(workspace, "a.txt"), "reviewed\n");
    gitIn(workspace, "commit", "-am", "Reviewed change");
    const reviewed = gitIn(workspace, "rev-parse", "HEAD");
    gitIn(workspace, "checkout", "-b", "carried");
    gitIn(workspace, "merge", "--no-ff", "-m", "Carry onto the moved base", base);
    writeFileSync(join(workspace, "b.txt"), "carried\n");
    gitIn(workspace, "add", "b.txt");
    gitIn(workspace, "commit", "-m", "Carried change");
    const carried = gitIn(workspace, "rev-parse", "HEAD");
    gitIn(root, "clone", "--bare", workspace, remote);
    gitIn(remote, "config", "receive.denyNonFastForwards", "true");
    gitIn(remote, "update-ref", `refs/heads/${BRANCH}`, reviewed);

    const run = carriedRun({ workspace, baseCommit: base, headCommit: carried, publication: undefined,
      observedPullRequest: { revision: 1, headCommit: reviewed, pullRequestUrl: URL, branch: BRANCH, summary: "Found", reportedAt: "2026-12-15T00:00:00.000Z" } });
    const stored = { run, fingerprint: "carried", prepared: true, receipts: {} } as unknown as Stored;
    const config = { stateDir: join(root, "state"), projects: [{ id: "app", name: "App", path: workspace, source: { mode: "github", repository: "example/app", baseBranch: "main" } }],
      teams: { workspaceDir: root, publishHeads: true }, source: { remoteOverrides: { app: remote } } } as unknown as Config;
    const publisher = new TeamPublisher({
      records: new Map([[run.id, stored]]), config, save: () => {}, event: () => {},
      enqueue: async (_id, fn) => fn(), retentionNow: () => new Date().toISOString(),
    } as unknown as ConstructorParameters<typeof TeamPublisher>[0]);
    assert.equal(publisher.startPublication(stored), true);
    await Promise.all([...publisher.publicationTasks]);

    const checkpoint = `${BRANCH}-${carried.slice(0, 8)}`;
    assert.equal(run.publication?.branch, checkpoint);
    assert.equal(run.publication?.commit, carried);
    assert.equal(gitIn(remote, "rev-parse", `refs/heads/${checkpoint}`), carried);
    assert.equal(gitIn(remote, "rev-parse", `refs/heads/${BRANCH}`), reviewed, "only delivery moves the pull request branch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
