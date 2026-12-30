import { fetchCategory } from "./project-source.js";
import type { TeamCommand, TeamPublicationCategory } from "./team-types.js";
import { teamCommand, teamGitArgs } from "./team-workspace.js";

export async function publishTeamHeadDetailed(workspace: string, remoteUrl: string, commit: string, branch: string, prefix?: TeamCommand, signal?: AbortSignal, grantEnv?: (ref: string) => Record<string, string>, timeoutMs = 120000, forceSettleAfterMs?: number, createOnly = false): Promise<{ published: true } | { published: false; category: TeamPublicationCategory; remoteOutcome: "refused" | "uncertain" }> {
  try {
    const ref = `refs/heads/${branch}`;
    const result = await teamCommand({ command: "git", args: teamGitArgs(workspace, ["push", ...(createOnly ? [`--force-with-lease=${ref}:`] : []), remoteUrl, `${commit}:${ref}`]) }, workspace, signal, timeoutMs, prefix, undefined, grantEnv?.(ref), forceSettleAfterMs);
    if (result.exitCode === 0 && !result.interrupted && !result.truncated) return { published: true };
    const rejected = /^\s*!\s+\[rejected\]\s.*\((?:non-fast-forward|fetch first)\)\s*$/m.test(result.output);
    const category: TeamPublicationCategory = rejected ? "rejected" : fetchCategory(result.output);
    const refused = !result.interrupted && !result.truncated && result.exitCode !== null
      && (rejected || category === "auth" || category === "not-found" || /^\s*!\s+\[(?:rejected|remote rejected)\]/m.test(result.output) || /does not appear to be a git repository/i.test(result.output));
    return { published: false, category, remoteOutcome: refused ? "refused" : "uncertain" };
  } catch {
    return { published: false, category: "other", remoteOutcome: "uncertain" };
  }
}

export async function publishTeamHead(...args: Parameters<typeof publishTeamHeadDetailed>): Promise<{ published: true } | { published: false; category: TeamPublicationCategory }> {
  const res = await publishTeamHeadDetailed(...args);
  return res.published ? res : { published: false, category: res.category };
}

export async function observeRemoteBranchCommit(workspace: string, remoteUrl: string, branch: string, prefix?: TeamCommand, signal?: AbortSignal, grantEnv?: (ref: string) => Record<string, string>, timeoutMs = 30000): Promise<{ ok: true; commit?: string } | { ok: false; category: TeamPublicationCategory }> {
  try {
    const ref = `refs/heads/${branch}`;
    const result = await teamCommand({ command: "git", args: teamGitArgs(workspace, ["ls-remote", "--heads", remoteUrl, ref]) }, workspace, signal, timeoutMs, prefix, undefined, grantEnv?.(ref));
    if (result.exitCode !== 0 || result.interrupted || result.truncated) return { ok: false, category: fetchCategory(result.output) };
    const line = result.stdout.trim().split("\n").find(entry => entry.endsWith(`\t${ref}`));
    const commit = line?.split("\t")[0];
    return { ok: true, ...(commit && /^[a-f0-9]{40,64}$/i.test(commit) ? { commit } : {}) };
  } catch { return { ok: false, category: "other" }; }
}
