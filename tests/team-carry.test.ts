import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carryReviewedHead, isAncestorCommit, recordCarriedMerge } from "../packages/host/src/team-carry.js";
import { TeamError } from "../packages/host/src/team-workspace.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

function commitFile(cwd: string, name: string, content: string, message: string) {
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function scenario() {
  const root = mkdtempSync(join(tmpdir(), "team-carry-"));
  const workspace = join(root, "workspace");
  const source = join(root, "source");
  git(root, "init", "--initial-branch=main", workspace);
  commitFile(workspace, "shared.txt", "one\ntwo\nthree\n", "base");
  const fork = git(workspace, "rev-parse", "HEAD");
  git(root, "clone", "--quiet", workspace, source);
  return { root, workspace, source, fork };
}

const prefixScript = `
const { spawnSync } = require("node:child_process");
const [command, ...args] = process.argv.slice(1);
if (command === "git" && args.includes("merge-tree")) process.exit(126);
const result = spawnSync(command, args, { cwd: process.cwd(), stdio: "inherit" });
process.exit(result.status ?? 128);
`;

test("a clean carry merges the reviewed head with the moved base and checks out the merge", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  git(workspace, "checkout", "-b", "team/run");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  const result = await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base, branch: "team/run" });
  assert.equal(result.status, "merged");
  if (result.status !== "merged") return;
  assert.equal(git(workspace, "rev-parse", "HEAD"), result.head);
  assert.equal(git(workspace, "rev-parse", "refs/heads/team/run"), result.head);
  assert.equal(git(workspace, "rev-list", "--parents", "-n", "1", result.head), `${result.head} ${reviewed} ${base}`);
  assert.equal(readFileSync(join(workspace, "feature.txt"), "utf8"), "feature\n");
  assert.equal(readFileSync(join(workspace, "base.txt"), "utf8"), "base\n");
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("a clean carry without a branch leaves a detached head at the merge", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  const result = await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base });
  assert.equal(result.status, "merged");
  if (result.status !== "merged") return;
  assert.equal(git(workspace, "rev-parse", "HEAD"), result.head);
  assert.equal(git(workspace, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
});

test("overlapping edits report a conflict and leave the workspace at the base", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "shared.txt", "one\nreviewed\nthree\n", "reviewed edit");
  const base = commitFile(workspace, "shared.txt", "one\nmoved\nthree\n", "moved edit");
  const result = await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base });
  assert.deepEqual(result, { status: "conflict" });
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("a reviewed head already in the base is contained", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  git(workspace, "fetch", "--quiet", source, reviewed);
  git(workspace, "merge", "--ff-only", reviewed);
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  assert.deepEqual(await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base }), { status: "contained" });
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
});

test("a base that already holds the change by cherry-pick is contained", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  commitFile(workspace, "feature.txt", "feature\n", "same change, new commit");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  assert.deepEqual(await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base }), { status: "contained" });
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
});

test("a source workspace without the reviewed head is unavailable", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  const other = mkdtempSync(join(tmpdir(), "team-carry-empty-"));
  git(other, "init", "--initial-branch=main");
  const result = await carryReviewedHead({ workspace, sourceWorkspace: other, reviewedHead: reviewed, baseHead: base });
  assert.deepEqual(result, { status: "unavailable" });
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
});

test("a refused merge-tree command is unavailable and changes nothing", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  const prefix = { command: process.execPath, args: ["-e", prefixScript] };
  const result = await carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: reviewed, baseHead: base, prefix });
  assert.deepEqual(result, { status: "unavailable" });
  assert.equal(git(workspace, "rev-parse", "HEAD"), base);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("carrying rejects ids that are not full commits", async () => {
  const { workspace, source } = scenario();
  await assert.rejects(carryReviewedHead({ workspace, sourceWorkspace: source, reviewedHead: "--upload-pack=x", baseHead: "a".repeat(40) }),
    (error: unknown) => error instanceof TeamError && error.code === "invalid-commit");
});

test("recording a carried merge keeps the integrator's tree under parents of the reviewed head and base", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "shared.txt", "one\nreviewed\nthree\n", "reviewed edit");
  const base = commitFile(workspace, "shared.txt", "one\nmoved\nthree\n", "moved edit");
  git(workspace, "checkout", "-b", "team/run");
  const integrated = commitFile(workspace, "shared.txt", "one\nresolved\nthree\n", "integrator resolution");
  git(workspace, "fetch", "--quiet", source, reviewed);
  const result = await recordCarriedMerge({ workspace, reviewedHead: reviewed, baseHead: base, integratedHead: integrated, branch: "team/run" });
  assert.equal(result.merged, true);
  assert.equal(git(workspace, "rev-list", "--parents", "-n", "1", result.head), `${result.head} ${reviewed} ${base}`);
  assert.equal(git(workspace, "rev-parse", `${result.head}^{tree}`), git(workspace, "rev-parse", `${integrated}^{tree}`));
  assert.equal(git(workspace, "rev-parse", "HEAD"), result.head);
  assert.equal(git(workspace, "rev-parse", "refs/heads/team/run"), result.head);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("recording a carried merge changes nothing when the reviewed head is missing or the base is not an ancestor", async () => {
  const { workspace, source } = scenario();
  const reviewed = commitFile(source, "feature.txt", "feature\n", "feature");
  const base = commitFile(workspace, "base.txt", "base\n", "moved base");
  const integrated = commitFile(workspace, "feature.txt", "feature\n", "integrated");
  const missing = await recordCarriedMerge({ workspace, reviewedHead: reviewed, baseHead: base, integratedHead: integrated });
  assert.deepEqual(missing, { head: integrated, merged: false });
  git(workspace, "fetch", "--quiet", source, reviewed);
  const unrelated = await recordCarriedMerge({ workspace, reviewedHead: reviewed, baseHead: reviewed, integratedHead: base });
  assert.deepEqual(unrelated, { head: base, merged: false });
  git(workspace, "checkout", "--quiet", integrated);
  assert.equal(git(workspace, "rev-parse", "HEAD"), integrated);
});

test("isAncestorCommit separates ancestors, non-ancestors and unknown objects", async () => {
  const { workspace, fork } = scenario();
  const next = commitFile(workspace, "next.txt", "next\n", "next");
  assert.equal(await isAncestorCommit(workspace, fork, next), true);
  assert.equal(await isAncestorCommit(workspace, next, fork), false);
  assert.equal(await isAncestorCommit(workspace, "b".repeat(40), next), undefined);
  assert.equal(await isAncestorCommit(workspace, "not-a-commit", next), undefined);
});
