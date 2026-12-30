import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, renameSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { TeamCommand } from "./team-types.js";
import type { Provider } from "./types.js";
import { assertMemberReadOnly, cloneMemberWorkspace, ensureMemberWorkspaceParent, teamCommand, TeamError } from "./team-workspace.js";

export function isReadOnlyPinnedScoutProvider(provider: Provider): boolean {
  return provider === "claude" || provider === "codex";
}

export function sharedReadStagingPath(workspace: string, memberId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(memberId))
    throw new TeamError(409, "invalid-workspace", "A scout checkout requires a path-safe member ID.");
  return join(workspace, "..", "read-bases", `.tmp-${memberId}`);
}

export function sharedReadBasePath(workspace: string, baseCommit: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseCommit))
    throw new TeamError(409, "invalid-commit", "A shared scout checkout requires a full Git commit ID.");
  return join(workspace, "..", "read-bases", baseCommit);
}

export function isSharedReadWorkspace(workspace: string, cwd: string): boolean {
  return dirname(resolve(cwd)) === resolve(workspace, "..", "read-bases");
}

const renamedReadBases = new Map<string, { dev: number; ino: number }>();

export function isRenamedReadBase(target: string): boolean {
  const info = lstatSync(target, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return false;
  const renamed = renamedReadBases.get(realpathSync(target));
  return info.dev === renamed?.dev && info.ino === renamed.ino;
}

async function reuseReadBase(target: string, baseCommit: string, prefix: TeamCommand | undefined, signal: AbortSignal) {
  try {
    if (!isRenamedReadBase(target) || !lstatSync(join(target, ".git")).isDirectory()) return undefined;
    await assertMemberReadOnly(target, baseCommit, prefix, signal);
    return isRenamedReadBase(target) ? realpathSync(target) : undefined;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TeamError && !["workspace-operation-failed", "read-only-role-changed-files"].includes(error.code)) throw error;
    return undefined;
  }
}

async function prepareReadBase(workspace: string, target: string, baseCommit: string, prefix: TeamCommand | undefined, signal: AbortSignal, stagingId?: string) {
  const parent = ensureMemberWorkspaceParent(workspace, "read-bases");
  const staging = stagingId === undefined ? join(parent, `.tmp-${randomUUID()}`) : sharedReadStagingPath(workspace, stagingId);
  if (lstatSync(target, { throwIfNoEntry: false })) return reuseReadBase(target, baseCommit, prefix, signal);
  let cleanup = true;
  try {
    await cloneMemberWorkspace(workspace, staging, baseCommit, prefix, signal, { readOnly: true });
    signal.throwIfAborted();
    try {
      const { dev, ino } = lstatSync(staging);
      renameSync(staging, target);
      cleanup = false;
      for (const path of renamedReadBases.keys()) if (!existsSync(path)) renamedReadBases.delete(path);
      const published = realpathSync(target);
      renamedReadBases.set(published, { dev, ino });
      return published;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "ENOTDIR") throw error;
    }
  } catch (error) {
    if (error instanceof TeamError && error.code === "workspace-exists") cleanup = false;
    throw error;
  } finally {
    if (cleanup) {
      if (prefix) await teamCommand({ command: "rm", args: ["-rf", "--", basename(staging)] }, parent, undefined, 30000, prefix).catch(() => {});
      else await rmAsync(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  return undefined;
}

type ReadBasePreparation = {
  result: Promise<string | undefined>;
  controller: AbortController;
  waiters: number;
};
const sharedReadBasePrep = new Map<string, ReadBasePreparation>();

export async function prepareSharedReadWorkspace(workspace: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, stagingId?: string): Promise<string | undefined> {
  signal?.throwIfAborted();
  const target = sharedReadBasePath(workspace, baseCommit);
  const key = `${realpathSync(workspace)}:${baseCommit}`;
  let prep = sharedReadBasePrep.get(key);
  if (prep?.controller.signal.aborted) {
    await prep.result.catch(() => {});
    return prepareSharedReadWorkspace(workspace, baseCommit, prefix, signal, stagingId);
  }
  if (!prep) {
    const controller = new AbortController();
    const result = prepareReadBase(workspace, target, baseCommit, prefix, controller.signal, stagingId)
      .finally(() => sharedReadBasePrep.delete(key));
    prep = { result, controller, waiters: 0 };
    sharedReadBasePrep.set(key, prep);
  }
  prep.waiters++;
  let abort: (() => void) | undefined;
  try {
    if (!signal) return await prep.result;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([prep.result, cancelled]);
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    prep.waiters--;
    if (!prep.waiters && signal?.aborted) {
      prep.controller.abort();
      await prep.result.catch(() => {});
    }
  }
}
