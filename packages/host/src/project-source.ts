import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Config } from "./types.js";
import { gitBranchSchema, type TeamCommand } from "./team-types.js";
import { syncFailure, type SyncFailureCategory } from "./project-sync.js";
import { TeamError, chmodDirectoryNoFollow, teamCommand, teamGitArgs } from "./team-workspace.js";
import { hostGithubGrantEnvironment } from "./github-grants.js";

const FETCH_TIMEOUT_MS = 120_000;
const MAX_FETCH_RETRY_MS = 60 * 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
const STAGED_EDITS_MESSAGE = "Staged edits left in the host checkout before a refresh from GitHub";
const SAVED_CHANGES_MESSAGE = "Edits left in the host checkout before a refresh from GitHub";
const NOT_GIT_ROOT_MESSAGE = "the host checkout is not a Git repository root";
const FETCH_MESSAGES: Record<Exclude<SourceFetchCategory, "auth">, string> = {
  network: "the host could not reach GitHub",
  "not-found": "GitHub reports no such repository or branch for the configured source",
  other: "the fetch from GitHub failed",
};

export function fetchCategory(output: string): SourceFetchCategory {
  if (/authentication|403|401|could not read Username/i.test(output)) return "auth";
  if (/could not resolve|unable to access|timed out|connection/i.test(output)) return "network";
  if (/not found|repository .* does not exist/i.test(output)) return "not-found";
  return "other";
}

export const GITHUB_ACCESS_URL = "https://github.com/settings/installations";

function adoptionFailure(repository: string, baseBranch: string | undefined, output: string): TeamError {
  if (baseBranch && /couldn't find remote ref/i.test(output))
    return new TeamError(409, "github-branch-missing", `${repository} has no branch named ${baseBranch} on GitHub.`);
  const category = fetchCategory(output);
  if (category === "auth" || category === "not-found")
    return new TeamError(409, "github-access-required", `The host cannot read ${repository}. Check the name, then give the host's GitHub App access to it at ${GITHUB_ACCESS_URL}.`);
  return category === "network"
    ? new TeamError(503, "github-unreachable", "The host could not reach GitHub. Try again.")
    : new TeamError(409, "github-fetch-failed", `The host could not fetch ${repository} from GitHub.`);
}

function commandSucceeded(result: { exitCode: number | null; interrupted: boolean; truncated: boolean }) {
  return result.exitCode === 0 && !result.interrupted && !result.truncated;
}

function withoutPending(status: ProjectSourceStatus): ProjectSourceStatus {
  const next = { ...status };
  delete next.pending;
  return next;
}

const PENDING_REASONS: ReadonlySet<string> = new Set(["session-running", "fetch-failed", "diverged", "apply-failed"]);
const SOURCE_STRING_KEYS = ["repository", "baseBranch", "mirrorHead", "appliedHead"] as const;
const SOURCE_TIMESTAMP_KEYS = ["fetchStamp", "mirrorHeadSince", "fetchedAt", "appliedAt", "attemptedAt"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isValidSavedSourceStatus(value: unknown): value is Partial<ProjectSourceStatus> {
  if (!isRecord(value)) return false;
  if (value.mode !== undefined && value.mode !== "github" && value.mode !== "laptop") return false;
  for (const key of SOURCE_STRING_KEYS) {
    if (value[key] !== undefined && typeof value[key] !== "string") return false;
  }
  for (const key of SOURCE_TIMESTAMP_KEYS) {
    if (value[key] !== undefined && !isTimestamp(value[key])) return false;
  }
  if (value.fetchFailures !== undefined && (typeof value.fetchFailures !== "number" || !Number.isSafeInteger(value.fetchFailures) || value.fetchFailures < 0)) {
    return false;
  }
  if (value.savedBranches !== undefined && (!Array.isArray(value.savedBranches) || value.savedBranches.some(branch => typeof branch !== "string"))) {
    return false;
  }
  if (value.pending !== undefined) {
    if (!isRecord(value.pending)) return false;
    if (typeof value.pending.reason !== "string" || !PENDING_REASONS.has(value.pending.reason)) return false;
    if (!isTimestamp(value.pending.since)) return false;
    if (value.pending.category !== undefined && typeof value.pending.category !== "string") return false;
    if (value.pending.message !== undefined && typeof value.pending.message !== "string") return false;
  }
  return true;
}

function writeDurableJson(file: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  const temporary = `${file}.${randomUUID()}.tmp`;
  let fd: number | undefined = openSync(temporary, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("Short project source status write");
      offset += written;
    }
    fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    closeSync(closing);
    renameSync(temporary, file);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  const dir = openSync(dirname(file), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export type SourceFetchCategory = "auth" | "network" | "not-found" | "other";
export type SourcePendingReason = "session-running" | "fetch-failed" | "diverged" | "apply-failed";
export interface ProjectSourceStatus {
  mode: "github" | "laptop";
  repository?: string;
  baseBranch?: string;
  mirrorHead?: string;
  fetchStamp?: string;
  mirrorHeadSince?: string;
  appliedHead?: string;
  fetchedAt?: string;
  appliedAt?: string;
  attemptedAt?: string;
  fetchFailures?: number;
  pending?: { reason: SourcePendingReason; category?: SourceFetchCategory | SyncFailureCategory; message?: string; since: string };
  savedBranches?: string[];
}
export type MirrorFetch = { projectId: string; repository: string; baseBranch: string; head: string; previousHead?: string; previousSince?: string; fetchedAt: string };
export interface ProjectSourceOptions {
  running: (projectId: string) => Promise<boolean>;
  prefix?: TeamCommand;
  onApplied?: (projectId: string, head: string) => void;
  onMirror?: (fetch: MirrorFetch) => void;
}

export class ProjectSourceError extends Error {
  constructor(message: string, readonly code: "source-github" | "source-refreshing" | "source-unavailable" | "unknown-project" | "not-github", readonly status = 409) {
    super(message);
  }
}

export function mirrorRemoteUrl(source: { repository: string }, override?: string) {
  return override ?? `https://github.com/${source.repository}.git`;
}

export class ProjectSourceService {
  private readonly serial = new Map<string, Promise<unknown>>();
  private readonly changing = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private readonly tickListeners = new Set<() => void>();

  constructor(private readonly config: Config, private readonly options: ProjectSourceOptions) {
    if (config.environment === "cloud" && Object.keys(config.source?.remoteOverrides ?? {}).length > 0)
      throw new Error("source.remoteOverrides are only allowed outside cloud hosts");
  }

  private project(projectId: string) {
    const project = this.config.projects.find(p => p.id === projectId);
    if (!project) throw new ProjectSourceError("Unknown project", "unknown-project", 404);
    return project;
  }
  isGithub(projectId: string) {
    return this.config.projects.find(p => p.id === projectId)?.source?.mode === "github";
  }
  mirrorPath(projectId: string) {
    this.project(projectId);
    const base = this.config.source?.mirrorDir ?? join(dirname(this.config.teams?.workspaceDir ?? join(this.config.stateDir, "team-workspaces")), "source-mirrors");
    return join(base, `${projectId}.git`);
  }
  private statusFile(projectId: string) { return join(this.config.stateDir, "projects", projectId, "source", "status.json"); }
  status(projectId: string): ProjectSourceStatus {
    const project = this.project(projectId);
    if (project.source?.mode !== "github") return { mode: "laptop" };
    const file = this.statusFile(projectId);
    let saved: Partial<ProjectSourceStatus> = {};
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!isValidSavedSourceStatus(parsed)) throw new Error("Invalid project source status");
      saved = parsed;
    }
    const status: ProjectSourceStatus = {
      mode: "github",
      repository: project.source.repository,
      baseBranch: project.source.baseBranch,
      ...(saved.savedBranches === undefined ? {} : { savedBranches: [...saved.savedBranches] }),
      ...(saved.fetchStamp === undefined ? {} : { fetchStamp: saved.fetchStamp }),
    };
    if (saved.repository !== project.source.repository || saved.baseBranch !== project.source.baseBranch) return status;

    const { pending } = saved;
    return {
      ...status,
      ...(saved.mirrorHead === undefined ? {} : { mirrorHead: saved.mirrorHead }),
      ...(saved.mirrorHeadSince === undefined ? {} : { mirrorHeadSince: saved.mirrorHeadSince }),
      ...(saved.appliedHead === undefined ? {} : { appliedHead: saved.appliedHead }),
      ...(saved.fetchedAt === undefined ? {} : { fetchedAt: saved.fetchedAt }),
      ...(saved.appliedAt === undefined ? {} : { appliedAt: saved.appliedAt }),
      ...(saved.attemptedAt === undefined ? {} : { attemptedAt: saved.attemptedAt }),
      ...(saved.fetchFailures === undefined ? {} : { fetchFailures: saved.fetchFailures }),
      ...(pending === undefined ? {} : {
        pending: {
          reason: pending.reason,
          ...(pending.category ? { category: pending.category } : {}),
          ...(pending.message ? { message: pending.message } : {}),
          since: pending.since,
        },
      }),
    };
  }
  private writeStatus(projectId: string, status: ProjectSourceStatus, expected?: { repository: string; baseBranch: string }) {
    const project = this.project(projectId);
    const source = project.source?.mode === "github" ? project.source : undefined;
    if (expected && !this.sourceMatches(projectId, expected)) return false;
    const file = this.statusFile(projectId);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeDurableJson(file, source ? { ...status, mode: "github", repository: source.repository, baseBranch: source.baseBranch } : status);
    return true;
  }
  private savePending(projectId: string, status: ProjectSourceStatus, pending: Omit<NonNullable<ProjectSourceStatus["pending"]>, "since">, expected?: { repository: string; baseBranch: string }) {
    if (expected && !this.sourceMatches(projectId, expected)) return this.status(projectId);
    const next: ProjectSourceStatus = {
      ...status,
      pending: {
        ...pending,
        since: status.pending?.reason === pending.reason ? status.pending.since : new Date().toISOString(),
      },
    };
    this.writeStatus(projectId, next);
    return next;
  }
  private async command(cwd: string, args: string[], signal?: AbortSignal, timeoutMs = COMMAND_TIMEOUT_MS, env?: Record<string, string>) {
    return teamCommand({ command: "git", args: teamGitArgs(cwd, args) }, cwd, signal, timeoutMs, this.options.prefix, undefined, env);
  }
  async baseTip(projectId: string, signal?: AbortSignal): Promise<{ mirror: string; commit: string } | undefined> {
    const source = this.project(projectId).source;
    if (source?.mode !== "github" || this.status(projectId).mirrorHead === undefined) return undefined;
    const mirror = this.mirrorPath(projectId);
    const result = await this.command(mirror, ["rev-parse", "--verify", `refs/heads/${source.baseBranch}`], signal);
    const commit = commandSucceeded(result) ? result.stdout.trim() : "";
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? { mirror, commit } : undefined;
  }
  private async git(cwd: string, args: string[], signal?: AbortSignal, timeoutMs = COMMAND_TIMEOUT_MS) {
    const result = await this.command(cwd, args, signal, timeoutMs);
    if (!commandSucceeded(result)) throw new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
    return result.stdout.trim();
  }
  private async ensureMirror(projectId: string, signal?: AbortSignal) {
    const mirror = this.mirrorPath(projectId);
    if (existsSync(mirror)) return mirror;
    const parent = dirname(mirror);
    const parentExisted = existsSync(parent);
    const mode = this.config.sync?.sharedGroup ? 0o2770 : 0o750;
    mkdirSync(parent, { recursive: true, mode });
    if (!parentExisted) chmodSync(parent, mode);
    await this.git(parent, ["init", "--bare", mirror], signal);
    return mirror;
  }
  private async defaultBranch(mirror: string, remote: string, repository: string, grant: Record<string, string>): Promise<string> {
    const listed = await this.command(mirror, ["ls-remote", "--symref", remote, "HEAD"], undefined, COMMAND_TIMEOUT_MS, grant);
    if (!commandSucceeded(listed)) throw adoptionFailure(repository, undefined, `${listed.output}${listed.interrupted ? " timed out" : ""}`);
    const branch = gitBranchSchema.safeParse(/^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed.stdout)?.[1]);
    if (!branch.success || !/^[0-9a-f]{40,64}\tHEAD$/m.test(listed.stdout))
      throw new TeamError(409, "github-empty", `${repository} has no commits on its default branch. Push a first commit, then add it again.`);
    return branch.data;
  }
  adopt(projectId: string, wanted: { repository: string; baseBranch?: string }): Promise<{ repository: string; baseBranch: string; cloned?: string }> {
    return this.queued(projectId, async () => {
      const { path } = this.project(projectId);
      const { repository } = wanted;
      const remote = mirrorRemoteUrl(wanted, this.config.source?.remoteOverrides?.[projectId]);
      const mirror = await this.ensureMirror(projectId);
      const grant = hostGithubGrantEnvironment(this.config, { sid: `source:${projectId}`, project: projectId, repo: repository, ops: ["fetch"] });
      const baseBranch = wanted.baseBranch ?? await this.defaultBranch(mirror, remote, repository, grant);
      const fetched = await this.command(mirror, ["fetch", "--no-tags", remote, `+refs/heads/${baseBranch}:refs/heads/${baseBranch}`], undefined, FETCH_TIMEOUT_MS, grant);
      if (!commandSucceeded(fetched)) throw adoptionFailure(repository, baseBranch, `${fetched.output}${fetched.interrupted ? " timed out" : ""}`);
      const head = await this.git(mirror, ["rev-parse", `refs/heads/${baseBranch}`]);

      const inUse = () => new TeamError(409, "project-path-in-use", `The host folder ${path} already holds other work, so ${repository} was not added there.`);
      if (!readdirSync(path).length) {
        await this.cloneIntoEmpty(path, mirror, baseBranch, head).catch((error: NodeJS.ErrnoException) => {
          throw error.code === "ENOTEMPTY" || error.code === "EEXIST" ? inUse() : error;
        });
        return { repository, baseBranch, cloned: head };
      }
      if (await this.checkoutRootFailure(path)) throw inUse();
      const current = await this.command(path, ["rev-parse", "HEAD"]);
      if (current.interrupted || current.truncated) throw new TeamError(409, "workspace-operation-failed", "The host could not inspect the project folder. Try again.");
      if (current.exitCode !== 0 || !commandSucceeded(await this.command(mirror, ["merge-base", "--is-ancestor", current.stdout.trim(), head]))) throw inUse();
      return { repository, baseBranch };
    });
  }
  discardClone(projectId: string, head: string): Promise<void> {
    return this.queued(projectId, async () => {
      const { path } = this.project(projectId);
      if (await this.git(path, ["rev-parse", "HEAD"]) !== head || await this.git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"])) return;
      const aside = join(dirname(path), `.${basename(path)}.infinite-setup-${randomUUID().slice(0, 8)}`);
      renameSync(path, aside);
      rmSync(aside, { recursive: true, force: true });
    });
  }
  private async cloneIntoEmpty(path: string, mirror: string, baseBranch: string, head: string): Promise<void> {
    const parent = dirname(path), prefix = `.${basename(path)}.infinite-setup-`;
    const discard = (name: string) => { try { rmSync(join(parent, name), { recursive: true, force: true }); } catch { return; } };
    for (const name of readdirSync(parent)) if (name.startsWith(prefix)) discard(name);
    const name = `${prefix}${randomUUID().slice(0, 8)}`, staging = join(parent, name), mode = this.config.sync?.sharedGroup ? 0o2770 : 0o700;
    mkdirSync(staging, { mode });
    try {
      chmodDirectoryNoFollow(staging, mode);
      await this.git(staging, ["init", "--quiet"]);
      await this.git(staging, ["fetch", "--no-tags", mirror, `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`], undefined, FETCH_TIMEOUT_MS);
      await this.git(staging, ["checkout", "--detach", head], undefined, FETCH_TIMEOUT_MS);
      renameSync(staging, path);
    } catch (error) { discard(name); throw error; }
  }
  private noteMirrorHead(projectId: string, status: ProjectSourceStatus, source: { repository: string; baseBranch: string }, head: string, fetched: boolean): ProjectSourceStatus {
    const now = new Date().toISOString();
    const lastStamp = status.fetchStamp === undefined ? Number.NaN : Date.parse(status.fetchStamp);
    const stamp = Number.isNaN(lastStamp) || Date.parse(now) > lastStamp ? now : new Date(lastStamp + 1).toISOString();
    const previousHead = status.mirrorHead;
    const previousSince = previousHead === undefined ? undefined : status.mirrorHeadSince;
    const next: ProjectSourceStatus = {
      ...status,
      mirrorHead: head,
      mirrorHeadSince: previousHead === head && previousSince !== undefined ? previousSince : stamp,
      fetchStamp: stamp,
      ...(fetched ? { fetchedAt: now, attemptedAt: now } : {}),
    };
    if (this.writeStatus(projectId, next, source)) {
      try {
        this.options.onMirror?.({
          projectId, repository: source.repository, baseBranch: source.baseBranch, head,
          ...(previousHead === undefined ? {} : { previousHead }), ...(previousSince === undefined ? {} : { previousSince }), fetchedAt: stamp,
        });
      } catch {}
    }
    return next;
  }
  private fetchFailure(projectId: string, status: ProjectSourceStatus, source: { repository: string; baseBranch: string }, category: SourceFetchCategory) {
    const repository = source.repository;
    const message = category === "auth"
      ? `grant the GitHub App access to ${repository}`
      : FETCH_MESSAGES[category];
    const attempted = { ...status, attemptedAt: new Date().toISOString(), fetchFailures: (status.fetchFailures ?? 0) + 1 };
    return this.savePending(projectId, attempted, { reason: "fetch-failed", category, message }, source);
  }
  private sourceMatches(projectId: string, source: { repository: string; baseBranch: string }) {
    const current = this.config.projects.find(project => project.id === projectId)?.source;
    return current?.mode === "github" && current.repository === source.repository && current.baseBranch === source.baseBranch;
  }
  private async checkoutRootFailure(projectPath: string, signal?: AbortSignal): Promise<{ category: SyncFailureCategory; message: string } | undefined> {
    let projectRealPath: string;
    try {
      projectRealPath = realpathSync(projectPath);
    } catch (error) {
      const failure = syncFailure(error, projectPath);
      return failure.category === "other" ? { category: "other", message: NOT_GIT_ROOT_MESSAGE } : failure;
    }
    try {
      const result = await this.command(projectPath, ["rev-parse", "--show-toplevel"], signal);
      if (!commandSucceeded(result)) return { category: "other", message: NOT_GIT_ROOT_MESSAGE };
      if (realpathSync(result.stdout.trim()) !== projectRealPath) return { category: "other", message: NOT_GIT_ROOT_MESSAGE };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { category: "other", message: NOT_GIT_ROOT_MESSAGE };
    }
    return undefined;
  }
  private async isRunning(projectId: string) {
    try { return await this.options.running(projectId); }
    catch { return true; }
  }
  private async refreshOne(projectId: string, options?: { maxAgeMs?: number; signal?: AbortSignal }): Promise<ProjectSourceStatus> {
    const project = this.project(projectId);
    if (project.source?.mode !== "github") throw new ProjectSourceError("This project is not tracked on GitHub", "not-github");
    const source = { repository: project.source.repository, baseBranch: project.source.baseBranch };
    let status = this.status(projectId);
    if (options?.maxAgeMs !== undefined && status.fetchedAt && Date.now() - Date.parse(status.fetchedAt) < options.maxAgeMs) return status;
    if (options?.maxAgeMs !== undefined && status.fetchFailures && status.attemptedAt) {
      const wait = Math.min(options.maxAgeMs * 2 ** (status.fetchFailures - 1), MAX_FETCH_RETRY_MS);
      if (Date.now() - Date.parse(status.attemptedAt) < wait) return status;
    }

    const remote = mirrorRemoteUrl(source, this.config.source?.remoteOverrides?.[projectId]);
    const mirror = this.mirrorPath(projectId);
    let fetchedHead: string;
    try {
      await this.ensureMirror(projectId, options?.signal);
      if (status.mirrorHead !== undefined) {
        const held = await this.command(mirror, ["rev-parse", `refs/heads/${source.baseBranch}`], options?.signal);
        if (options?.signal?.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
        if (!this.sourceMatches(projectId, source)) return this.status(projectId);
        const heldHead = commandSucceeded(held) ? held.stdout.trim() : undefined;
        if (heldHead === undefined) {
          const unproven = { ...status };
          delete unproven.mirrorHeadSince;
          status = unproven;
          this.writeStatus(projectId, status, source);
        } else if (heldHead !== status.mirrorHead) {
          status = this.noteMirrorHead(projectId, status, source, heldHead, false);
        }
      }
      const grant = hostGithubGrantEnvironment(this.config, { sid: `source:${projectId}`, project: projectId, repo: source.repository, ops: ["fetch"] });
      const fetched = await this.command(mirror, ["fetch", "--no-tags", remote, `+refs/heads/${source.baseBranch}:refs/heads/${source.baseBranch}`], options?.signal, FETCH_TIMEOUT_MS, grant);
      if (options?.signal?.aborted) throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError");
      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      if (!commandSucceeded(fetched)) {
        const output = `${fetched.output}${fetched.interrupted ? " timed out" : ""}`;
        return this.fetchFailure(projectId, status, source, fetchCategory(output));
      }
      fetchedHead = await this.git(mirror, ["rev-parse", `refs/heads/${source.baseBranch}`], options?.signal);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      return this.fetchFailure(projectId, status, source, error instanceof TeamError ? fetchCategory(error.message) : "other");
    }

    if (!this.sourceMatches(projectId, source)) return this.status(projectId);
    const fetchedStatus = status.pending?.reason === "fetch-failed" ? withoutPending(status) : status;
    delete fetchedStatus.fetchFailures;
    status = this.noteMirrorHead(projectId, fetchedStatus, source, fetchedHead, true);

    if (status.mirrorHead === status.appliedHead) {
      const rootFailure = await this.checkoutRootFailure(project.path, options?.signal);
      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      if (rootFailure) return this.savePending(projectId, status, { reason: "apply-failed", ...rootFailure }, source);
      try {
        if (await this.git(project.path, ["rev-parse", "HEAD"], options?.signal) === status.mirrorHead) return status;
      } catch (error) {
        if (options?.signal?.aborted) throw error;
      }
    }
    if (await this.isRunning(projectId)) return this.savePending(projectId, status, { reason: "session-running" }, source);

    this.changing.add(projectId);
    let moved = false;
    try {
      if (await this.isRunning(projectId)) return this.savePending(projectId, status, { reason: "session-running" }, source);
      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      const rootFailure = await this.checkoutRootFailure(project.path, options?.signal);
      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      if (rootFailure) return this.savePending(projectId, status, { reason: "apply-failed", ...rootFailure }, source);
      const treeHead = await this.git(project.path, ["rev-parse", "HEAD"], options?.signal);
      await this.git(project.path, ["fetch", "--no-tags", mirror, `+refs/heads/${source.baseBranch}:refs/remotes/origin/${source.baseBranch}`], options?.signal);
      const ancestry = await this.command(project.path, ["merge-base", "--is-ancestor", treeHead, fetchedHead], options?.signal);
      if (!commandSucceeded(ancestry)) {
        const pending = this.savePending(projectId, status, {
          reason: "diverged",
          message: `the host checkout has commits that are not on ${source.baseBranch}`,
        }, source);
        return pending;
      }

      const dirty = await this.git(project.path, ["status", "--porcelain", "--untracked-files=no"], options?.signal);
      if (dirty) {
        const suffix = randomUUID().slice(0, 8);
        const date = new Date().toISOString().slice(0, 10).replaceAll("-", "");
        const branch = `infinite/saved-${date}-${suffix}`;
        await this.git(project.path, ["checkout", "-b", branch], options?.signal);
        const staged = await this.command(project.path, ["diff", "--cached", "--quiet"], options?.signal);
        if (staged.interrupted || staged.truncated || ![0, 1].includes(staged.exitCode ?? -1))
          throw new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
        if (staged.exitCode === 1) await this.git(project.path, ["commit", "-m", STAGED_EDITS_MESSAGE], options?.signal);
        await this.git(project.path, ["add", "-u"], options?.signal);
        const worktree = await this.command(project.path, ["diff", "--cached", "--quiet"], options?.signal);
        if (worktree.interrupted || worktree.truncated || ![0, 1].includes(worktree.exitCode ?? -1))
          throw new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
        if (worktree.exitCode === 1) await this.git(project.path, ["commit", "-m", SAVED_CHANGES_MESSAGE], options?.signal);
        status = { ...status, savedBranches: [...(status.savedBranches ?? []), branch] };
        this.writeStatus(projectId, status, source);
      }

      if (!this.sourceMatches(projectId, source)) return this.status(projectId);
      await this.git(project.path, ["checkout", "--detach", fetchedHead], options?.signal);
      const applied: ProjectSourceStatus = { ...withoutPending(status), appliedHead: fetchedHead, appliedAt: new Date().toISOString() };
      this.writeStatus(projectId, applied, source);
      moved = treeHead !== fetchedHead;
      return applied;
    } catch (error) {
      const failure = syncFailure(error, project.path);
      return this.savePending(projectId, status, { reason: "apply-failed", ...failure }, source);
    } finally {
      this.changing.delete(projectId);
      if (moved) try { this.options.onApplied?.(projectId, fetchedHead); } catch {}
    }
  }
  private queued<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.serial.get(projectId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const done = next.catch(() => {});
    this.serial.set(projectId, done);
    void done.finally(() => {
      if (this.serial.get(projectId) === done) this.serial.delete(projectId);
    });
    return next;
  }
  refreshing(projectId: string): boolean {
    return this.changing.has(projectId);
  }
  refresh(projectId: string, options?: { maxAgeMs?: number; signal?: AbortSignal }): Promise<ProjectSourceStatus> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    }
    const next = this.queued(projectId, () => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
      }
      return this.refreshOne(projectId, options);
    });
    if (!signal) return next;
    return new Promise<ProjectSourceStatus>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      next.then(
        value => { signal.removeEventListener("abort", onAbort); resolve(value); },
        error => { signal.removeEventListener("abort", onAbort); reject(error); },
      );
    });
  }
  onTick(listener: () => void): () => void {
    this.tickListeners.add(listener);
    return () => { this.tickListeners.delete(listener); };
  }
  start(): void {
    if (this.timer) return;
    const maxAgeMs = (this.config.source?.refreshMinutes ?? 5) * 60_000;
    this.timer = setInterval(() => {
      for (const project of this.config.projects) {
        if (project.source?.mode === "github") void this.refresh(project.id, { maxAgeMs }).catch(() => {});
      }
      for (const listener of this.tickListeners) {
        try { listener(); } catch (error) { console.warn("A source timer listener failed.", error instanceof Error ? error.message : "unknown error"); }
      }
    }, 60_000);
    this.timer.unref();
  }
  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
