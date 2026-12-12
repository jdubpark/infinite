import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, createWriteStream, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ClientApi, ClientConfig } from "./client-api.js";
import { boundTeamProject } from "./tui-project-helpers.js";
import type { TeamRun } from "./team-types.js";

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

function gitEnv(overrides: NodeJS.ProcessEnv = {}) {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), ...overrides };
}

function isolatedGitEnv(overrides: NodeJS.ProcessEnv = {}) {
  return gitEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", ...overrides });
}

function git(cwd: string, args: string[], timeout = 10000) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "ignore"],
    env: gitEnv({ GIT_OPTIONAL_LOCKS: "0" }),
  }).trim();
}

function gitStatus(cwd: string, args: string[]) {
  try {
    execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
      env: isolatedGitEnv({ LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" }),
    });
    return 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException & { status?: number }).status ?? 128;
  }
}

function canonicalRoot(directory: string) {
  const path = realpathSync(directory);
  if (!statSync(path).isDirectory()) throw new Error("Choose a repository directory.");
  const root = realpathSync(git(path, ["rev-parse", "--show-toplevel"]));
  if (root === realpathSync(homedir()) || root === dirname(root)) {
    throw new Error("Run this inside a project repository; the home directory and filesystem root are not supported.");
  }
  return root;
}

export interface PullTeamBranchResult {
  teamId: string;
  branch: string;
  head: string;
  upToDate?: true;
}

export async function pullTeamBranch(
  api: ClientApi,
  config: ClientConfig,
  configPath: string,
  id: string,
  cwd = process.cwd(),
): Promise<PullTeamBranchResult> {
  const team = await api.json<TeamRun>(`/teams/${encodeURIComponent(id)}`);
  if (team.status !== "ready-for-review") throw new Error("This team is not ready to pull.");
  const localProject = boundTeamProject(config, configPath, cwd);
  if (localProject !== team.projectId) {
    throw new Error(
      `This repository is bound to project ${localProject ?? "<unbound>"}, but team ${id} belongs to project ${clean(team.projectId)}.`,
    );
  }
  const root = canonicalRoot(cwd);
  const branch = String(team.branch ?? "");
  const teamHead = String(team.headCommit ?? "");
  if (!branch || !teamHead || !/^[a-f0-9]{40,64}$/.test(teamHead)) {
    throw new Error("This team has no recorded result to pull.");
  }
  const ref = `refs/heads/${branch}`;
  try {
    execFileSync("git", ["-C", root, "check-ref-format", ref], {
      stdio: "ignore",
      timeout: 10000,
      env: isolatedGitEnv(),
    });
  } catch {
    throw new Error("The team reported an invalid integration branch.");
  }
  if (
    gitStatus(root, ["show-ref", "--verify", "--quiet", ref]) === 0 &&
    gitStatus(root, ["cat-file", "-e", `${teamHead}^{commit}`]) === 0 &&
    gitStatus(root, ["merge-base", "--is-ancestor", teamHead, ref]) === 0
  ) {
    return { teamId: id, branch, head: teamHead, upToDate: true };
  }

  const response = await api.request(`/teams/${encodeURIComponent(id)}/bundle`);
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
    throw new Error(body.error ?? `Could not download team result (${response.status}).`);
  }
  const headerBranch = response.headers.get("X-Infinite-Branch");
  const headerHead = response.headers.get("X-Infinite-Head");
  if (headerBranch !== branch || headerHead !== teamHead) {
    await response.body?.cancel();
    throw new Error("The team result changed while it was being prepared. Refresh team status and retry.");
  }
  const identity = createHash("sha256").update(`${new URL(config.origin).origin}\n${config.token}`).digest("hex");
  const stateDir = join(dirname(configPath), "team-cli", identity);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temporary = mkdtempSync(join(stateDir, "pull-"));
  chmodSync(temporary, 0o700);
  const bundlePath = join(temporary, "team.bundle");
  try {
    if (!response.body) throw new Error("The host returned an empty team bundle.");
    await pipeline(
      Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
      createWriteStream(bundlePath, { flags: "wx", mode: 0o600 }),
    );
    try {
      execFileSync("git", ["-C", root, "bundle", "verify", bundlePath], {
        encoding: "utf8",
        timeout: 30000,
        stdio: ["ignore", "pipe", "pipe"],
        env: isolatedGitEnv({ LC_ALL: "C" }),
      });
    } catch (error) {
      throw new Error(
        `The downloaded team bundle failed verification: ${clean(String((error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr ?? (error as Error).message))}.`,
      );
    }
    let heads = "";
    try {
      heads = execFileSync("git", ["-C", root, "bundle", "list-heads", bundlePath, ref], {
        encoding: "utf8",
        timeout: 30000,
        stdio: ["ignore", "pipe", "pipe"],
        env: isolatedGitEnv({ LC_ALL: "C" }),
      });
    } catch {
      throw new Error("The team result changed while it was being prepared. Refresh team status and retry.");
    }
    if (heads.trim().split(/\r?\n/).length !== 1 || heads.trim() !== `${teamHead} ${ref}`) {
      throw new Error("The team result changed while it was being prepared. Refresh team status and retry.");
    }
    try {
      execFileSync("git", ["-C", root, "fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `${ref}:${ref}`], {
        encoding: "utf8",
        timeout: 120000,
        stdio: ["ignore", "pipe", "pipe"],
        env: isolatedGitEnv({ LC_ALL: "C" }),
      });
    } catch (error) {
      const detail = clean(
        String((error as NodeJS.ErrnoException & { stderr?: Buffer | string }).stderr ?? (error as Error).message),
      );
      throw new Error(
        `Git refused to update ${branch}; it may be checked out or have diverged. The local branch was left unchanged. ${detail}`,
      );
    }
    const localHead = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
    if (localHead !== headerHead || localHead !== teamHead) {
      throw new Error("The fetched branch did not resolve to the recorded team result.");
    }
    return { teamId: id, branch, head: teamHead };
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
