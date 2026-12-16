import { commitId } from "./team-kernel.js";
import type { TeamCommand } from "./team-types.js";
import { TeamError, teamCommand, teamGitArgs, teamHead, type CommandResult } from "./team-workspace.js";

const GIT_TIMEOUT_MS = 30000;
const treeId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export type CarryResult = { status: "merged"; head: string } | { status: "conflict" } | { status: "unavailable" } | { status: "contained" };

function runGit(workspace: string, args: string[], prefix?: TeamCommand, signal?: AbortSignal): Promise<CommandResult> {
  return teamCommand({ command: "git", args: teamGitArgs(workspace, args) }, workspace, signal, GIT_TIMEOUT_MS, prefix);
}

function succeeded(result: CommandResult) {
  return result.exitCode === 0 && !result.interrupted && !result.truncated;
}

function assertCommit(value: string, label: string) {
  if (!commitId.test(value)) throw new TeamError(409, "invalid-commit", `The ${label} must be a full commit id.`);
}

export async function isAncestorCommit(workspace: string, ancestor: string, descendant: string, prefix?: TeamCommand, signal?: AbortSignal): Promise<boolean | undefined> {
  if (!commitId.test(ancestor) || !commitId.test(descendant)) return undefined;
  const result = await runGit(workspace, ["merge-base", "--is-ancestor", ancestor, descendant], prefix, signal);
  if (result.interrupted || result.truncated) return undefined;
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  return undefined;
}

async function checkoutMerged(workspace: string, commit: string, branch: string | undefined, prefix?: TeamCommand, signal?: AbortSignal) {
  const failure = () => new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
  const checkout = await runGit(workspace, branch ? ["checkout", "-B", branch, commit] : ["checkout", "--detach", commit], prefix, signal);
  if (!succeeded(checkout)) throw failure();
  if (await teamHead(workspace, prefix, signal) !== commit) throw failure();
  const status = await runGit(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], prefix, signal);
  if (!succeeded(status) || status.stdout !== "") throw failure();
}

async function writeMergeCommit(workspace: string, tree: string, reviewedHead: string, baseHead: string, message: string, prefix?: TeamCommand, signal?: AbortSignal) {
  const result = await runGit(workspace, ["commit-tree", tree, "-p", reviewedHead, "-p", baseHead, "-m", message], prefix, signal);
  const commit = result.stdout.trim();
  return succeeded(result) && commitId.test(commit) ? commit : undefined;
}

export async function carryReviewedHead(options: { workspace: string; sourceWorkspace: string; reviewedHead: string; baseHead: string; branch?: string; prefix?: TeamCommand; signal?: AbortSignal }): Promise<CarryResult> {
  const { workspace, sourceWorkspace, reviewedHead, baseHead, branch, prefix, signal } = options;
  assertCommit(reviewedHead, "reviewed head");
  assertCommit(baseHead, "base head");
  const fetched = await runGit(workspace, ["fetch", "--no-tags", "--", sourceWorkspace, reviewedHead], prefix, signal);
  if (!succeeded(fetched)) return { status: "unavailable" };
  const ancestor = await isAncestorCommit(workspace, reviewedHead, baseHead, prefix, signal);
  if (ancestor === true) return { status: "contained" };
  if (ancestor === undefined) return { status: "unavailable" };
  const merged = await runGit(workspace, ["merge-tree", "--write-tree", reviewedHead, baseHead], prefix, signal);
  if (merged.interrupted || merged.truncated) return { status: "unavailable" };
  if (merged.exitCode === 1) return { status: "conflict" };
  if (merged.exitCode !== 0) return { status: "unavailable" };
  const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
  if (!treeId.test(tree)) return { status: "unavailable" };
  const baseTree = await runGit(workspace, ["rev-parse", `${baseHead}^{tree}`], prefix, signal);
  if (!succeeded(baseTree)) return { status: "unavailable" };
  if (baseTree.stdout.trim().toLowerCase() === tree.toLowerCase()) return { status: "contained" };
  const commit = await writeMergeCommit(workspace, tree, reviewedHead, baseHead, `Merge base ${baseHead} into reviewed head ${reviewedHead}`, prefix, signal);
  if (!commit) return { status: "unavailable" };
  await checkoutMerged(workspace, commit, branch, prefix, signal);
  return { status: "merged", head: commit };
}

export async function recordCarriedMerge(options: { workspace: string; reviewedHead: string; baseHead: string; integratedHead: string; branch?: string; prefix?: TeamCommand; signal?: AbortSignal }): Promise<{ head: string; merged: boolean }> {
  const { workspace, reviewedHead, baseHead, integratedHead, branch, prefix, signal } = options;
  assertCommit(reviewedHead, "reviewed head");
  assertCommit(baseHead, "base head");
  assertCommit(integratedHead, "integrated head");
  const unchanged = { head: integratedHead, merged: false };
  const known = await runGit(workspace, ["cat-file", "-e", `${reviewedHead}^{commit}`], prefix, signal);
  if (!succeeded(known)) return unchanged;
  if (await isAncestorCommit(workspace, baseHead, integratedHead, prefix, signal) !== true) return unchanged;
  const tree = await runGit(workspace, ["rev-parse", `${integratedHead}^{tree}`], prefix, signal);
  const treeHash = tree.stdout.trim();
  if (!succeeded(tree) || !treeId.test(treeHash)) return unchanged;
  const commit = await writeMergeCommit(workspace, treeHash, reviewedHead, baseHead, `Merge base ${baseHead} into reviewed head ${reviewedHead} with the integrator's resolution`, prefix, signal);
  if (!commit) return unchanged;
  await checkoutMerged(workspace, commit, branch, prefix, signal);
  return { head: commit, merged: true };
}
