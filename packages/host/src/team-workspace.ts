import type { SpriteCollectManifest, SpriteMemberPlacement } from "./sprites/member-types.js";
import { spawn } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { closeSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from "node:fs";
import { rm as rmAsync } from "node:fs/promises";
import { basename, dirname, join, resolve, relative, isAbsolute, parse, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { TeamCommand, TeamPublicationCategory, TeamTaskPlan } from "./team-types.js";
import { fetchCategory } from "./project-source.js";
import { hostEgressEnvironment } from "./egress.js";
import { teamAnchored } from "./group-supervisor.js";
import { credentialClass } from "./sprites/guest-credentials.js";

export class TeamError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export interface CommandResult { exitCode: number | null; output: string; stdout: string; interrupted: boolean; notStarted?: true; truncated: boolean; leftover: boolean }
export function teamCommandEnvironment(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"])
    if (process.env[name]) env[name] = process.env[name];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  Object.assign(env, hostEgressEnvironment());
  return extra ? { ...env, ...extra } : env;
}
export function teamGitEnvironment(extra?: Record<string, string>): NodeJS.ProcessEnv { return { ...teamCommandEnvironment(extra), GIT_NO_REPLACE_OBJECTS: "1" }; }
export function teamGitArgs(cwd: string, args: string[]) {
  return ["-c", `safe.directory=${cwd}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "user.name=Infinite", "-c", "user.email=agent@example.invalid", ...args];
}
export interface CommandScope {
  starting(): Promise<void> | undefined;
  started(pid: number | undefined): void;
}
export const commandScope = new AsyncLocalStorage<CommandScope>();
export const EXIT_DRAIN_MS = 1_000;
const EXIT_DRAIN_TURNS = 3;
export const STOP_GRACE_MS = 5_000;
export const STOP_SETTLE_MS = 10_000;
export const COMMAND_STOP_UNCONFIRMED_REASON = "The host stopped a configured team command but cannot confirm that it ended, so it may still be running. The host starts nothing more for this run until a process census finds none of that operation's processes; Resume is accepted after that.";
export class CommandStopUnconfirmed extends TeamError {
  constructor(readonly output: string, readonly exitCode?: number | null) { super(409, "command-stop-unconfirmed", COMMAND_STOP_UNCONFIRMED_REASON); }
}
export async function teamOperationCommand(command: TeamCommand, cwd: string, signal: AbortSignal | undefined, timeoutMs: number, prefix?: TeamCommand, input?: string, onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void): Promise<CommandResult> {
  const result = await teamCommand(prefix ? teamAnchored(command, STOP_GRACE_MS) : command, cwd, signal, timeoutMs, prefix, input, undefined, STOP_SETTLE_MS, onOutput);
  if (prefix && result.interrupted && !result.notStarted) throw new CommandStopUnconfirmed(result.output, result.exitCode);
  return result;
}
export function teamCommand(command: TeamCommand, cwd: string, signal?: AbortSignal, timeoutMs = 600000, prefix?: TeamCommand, input?: string | Buffer, extraEnv?: Record<string, string>, forceSettleAfterMs?: number, onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void, authorize?: () => void): Promise<CommandResult> {
  const scope = commandScope.getStore(), ready = scope?.starting();
  const run = () => runTeamCommand(scope, command, cwd, signal, timeoutMs, prefix, input, extraEnv, forceSettleAfterMs, onOutput, authorize);
  return ready ? ready.then(run) : run();
}
function runTeamCommand(scope: CommandScope | undefined, command: TeamCommand, cwd: string, signal: AbortSignal | undefined, timeoutMs: number, prefix: TeamCommand | undefined, input: string | Buffer | undefined, extraEnv: Record<string, string> | undefined, forceSettleAfterMs: number | undefined, onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void, authorize?: () => void): Promise<CommandResult> {
  return new Promise((resolveResult, reject) => {
    if (signal?.aborted) {
      scope?.started(undefined);
      resolveResult({ exitCode: null, output: "", stdout: "", interrupted: true, notStarted: true, truncated: false, leftover: false });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      authorize?.();
      const env = command.command === "git" ? teamGitEnvironment(extraEnv) : teamCommandEnvironment(extraEnv);
      child = spawn(prefix?.command ?? command.command, prefix ? [...prefix.args, command.command, ...command.args] : command.args, { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (error) {
      scope?.started(undefined);
      throw error;
    }
    scope?.started(child.pid);
    let output = "", stdout = "", interrupted = false, settled = false, truncated = false, stopRequested = false, stopTimer: NodeJS.Timeout | undefined;
    let leaderExit: { code: number | null } | undefined, drainTimer: NodeJS.Timeout | undefined, chunks = 0;
    const observe = (chunk: Buffer, stream: "stdout" | "stderr") => {
      chunks += 1;
      try { onOutput?.(chunk, stream); } catch {}
    };
    const decoder = new StringDecoder("utf8");
    const onStdoutData = (chunk: Buffer) => { observe(chunk, "stdout"); capture(chunk); stdout = (stdout + decoder.write(chunk)).slice(-65536); };
    const onStderrData = (chunk: Buffer) => { observe(chunk, "stderr"); capture(chunk); };
    const onInputError = (error: Error) => {
      truncated = true;
      if ((error as NodeJS.ErrnoException).code !== "EPIPE") capture(Buffer.from("\n[The host could not send configured team input.]\n"));
    };
    const onChildError = () => {
      if (settled) return;
      settled = true;
      finish();
      reject(new TeamError(409, "command-unavailable", "A configured team command could not be started."));
    };
    const onChildClose = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      finish();
      resolveResult({ exitCode, output, stdout, interrupted, truncated, leftover: false });
    };
    const abandon = () => {
      child.stdout?.off("data", onStdoutData);
      child.stderr?.off("data", onStderrData);
      child.stdin?.off("error", onInputError);
      child.off("close", onChildClose);
      child.off("error", onChildError);
      child.on("error", () => {});
      child.unref();
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
    };
    const outputEnded = () => child.stdout!.readableEnded && child.stderr!.readableEnded;
    const settleAtLeaderExit = () => {
      if (settled || !leaderExit) return;
      settled = true;
      finish();
      const left = !outputEnded();
      abandon();
      resolveResult({ exitCode: leaderExit.code, output, stdout, interrupted, truncated: truncated || left, leftover: left });
    };
    const decideAtDrain = (turn: number, read: number) => {
      if (settled) return;
      if (outputEnded() || chunks === read || turn >= EXIT_DRAIN_TURNS) settleAtLeaderExit();
      else setImmediate(decideAtDrain, turn + 1, chunks);
    };
    const onChildExit = (code: number | null) => {
      if (settled || stopRequested) return;
      leaderExit = { code };
      drainTimer = setTimeout(() => setImmediate(decideAtDrain, 1, chunks), EXIT_DRAIN_MS);
      drainTimer.unref();
    };
    const leaderRuns = () => child.exitCode === null && child.signalCode === null;
    const signalGroup = (name: NodeJS.Signals) => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, name);
        else child.kill(name);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") capture(Buffer.from("\n[The host could not stop this command (EPERM); it was left to finish and its result is not used.]\n"));
        return false;
      }
    };
    const stop = () => {
      if (stopRequested || settled) return;
      if (leaderExit) {
        settleAtLeaderExit();
        return;
      }
      stopRequested = true;
      interrupted = true;
      if (!prefix) signalGroup("SIGKILL");
      else if (signalGroup("SIGTERM")) {
        const graceTimer = setTimeout(() => {
          if (leaderRuns()) signalGroup("SIGKILL");
        }, STOP_GRACE_MS);
        graceTimer.unref();
      }
      if (forceSettleAfterMs !== undefined) {
        stopTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          finish();
          abandon();
          reject(new CommandStopUnconfirmed(output));
        }, forceSettleAfterMs);
        stopTimer.unref();
      }
    };
    const capture = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      truncated ||= output.length + text.length > 65536;
      output = (output + text).slice(-65536);
    };
    child.stdout!.on("data", onStdoutData); child.stderr!.on("data", onStderrData);
    child.stdout!.on("end", () => { stdout += decoder.end(); });
    if (input !== undefined) {
      child.stdin!.on("error", onInputError);
      child.stdin!.end(input);
    }
    const timer = setTimeout(stop, timeoutMs); timer.unref();
    const finish = () => { clearTimeout(timer); if (stopTimer) clearTimeout(stopTimer); if (drainTimer) clearTimeout(drainTimer); signal?.removeEventListener("abort", stop); };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    child.once("error", onChildError);
    child.once("close", onChildClose);
    child.once("exit", onChildExit);
  });
}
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
export function spawnTeamBundle(workspace: string, branch: string, prefix?: TeamCommand) {
  const args = teamGitArgs(workspace, ["bundle", "create", "-", `refs/heads/${branch}`]);
  return spawn(prefix?.command ?? "git", prefix ? [...prefix.args, "git", ...args] : args, { cwd: workspace, env: teamGitEnvironment(), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
}
export const memberRead = new AsyncLocalStorage<{ cwd: string; collect(signal?: AbortSignal): Promise<void> }>();
async function git(cwd: string, args: string[], prefix?: TeamCommand, timeoutMs = 30000, signal?: AbortSignal, forceSettleAfterMs?: number) {
  const result = await teamCommand({ command: "git", args: teamGitArgs(cwd, args) }, cwd, signal, timeoutMs, prefix, undefined, undefined, forceSettleAfterMs);
  if (result.exitCode !== 0 || result.interrupted || result.truncated) throw new TeamError(409, "workspace-operation-failed", "A team Git operation failed. The isolated workspace was preserved for inspection.");
  return args.includes("-z") ? result.stdout : result.stdout.trim();
}
function lines(value: string) { return value.split("\0").filter(Boolean); }
export function teamWorkspacePath(root: string, directoryName: string) { return join(root, directoryName, "integration"); }
function strictlyInside(root: string, target: string) {
  const rel = relative(root, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function checkedRemovalDirectory(runDirectory: string, configuredRoot: string) {
  const root = resolve(configuredRoot), target = resolve(runDirectory);
  if (!strictlyInside(root, target)) throw unsafeTeamRoot();
  let info: ReturnType<typeof lstatSync>;
  try { info = lstatSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink() || !hostOwned(info)) throw unsafeTeamRoot();
  let rootInfo: ReturnType<typeof lstatSync>, canonicalRoot: string, canonicalTarget: string;
  try {
    rootInfo = lstatSync(root);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw unsafeTeamRoot();
    canonicalRoot = realpathSync(root);
    canonicalTarget = realpathSync(target);
  } catch { throw unsafeTeamRoot(); }
  if (!strictlyInside(canonicalRoot, canonicalTarget)) throw unsafeTeamRoot();
  return { root: canonicalRoot, target: canonicalTarget };
}
function removalFailed(result: CommandResult) {
  if (result.exitCode === 0 && !result.interrupted && !result.truncated) return;
  throw new TeamError(409, "workspace-removal-failed", "The host could not remove the agent-owned team workspace through its configured command prefix.");
}
function safeRemovalName(name: string) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || basename(name) !== name || isAbsolute(name))
    throw new TeamError(409, "team-root-unsafe", "Team workspace removal found an unsafe top-level entry name.");
  return name;
}
export async function removeTeamWorkspace(runDirectory: string, prefix?: TeamCommand, signal?: AbortSignal, configuredRoot?: string) {
  if (!configuredRoot) throw new TeamError(409, "team-root-unsafe", "Team workspace removal requires its configured team root.");
  const safe = checkedRemovalDirectory(runDirectory, configuredRoot);
  if (!safe) return;
  if (prefix) {
    const entries = readdirSync(safe.target).map(safeRemovalName);
    if (entries.length) {
      const result = await teamCommand({ command: "rm", args: ["-rf", "--", ...entries] }, safe.target, signal, 600000, prefix);
      if (result.interrupted) removalFailed(result);
    }
  } else {
    await rmAsync(join(safe.target, "integration"), { recursive: true, force: true });
    await rmAsync(join(safe.target, "members"), { recursive: true, force: true });
    await rmAsync(join(safe.target, "read-bases"), { recursive: true, force: true });
  }
  await rmAsync(safe.target, { recursive: true, force: true }).catch(() => undefined);
  let remaining: string[] | undefined;
  try { remaining = readdirSync(safe.target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw new TeamError(409, "workspace-removal-failed", `The team workspace could not be removed completely; remaining entries: ${remaining.slice(0, 8).join(", ") || "(directory)"}.`);
}
export async function removeMemberWorkspace(runDirectory: string, memberCwd: string, prefix?: TeamCommand, signal?: AbortSignal, configuredRoot?: string): Promise<boolean> {
  if (!configuredRoot) throw new TeamError(409, "team-root-unsafe", "Member workspace removal requires its configured team root.");
  const safe = checkedRemovalDirectory(runDirectory, configuredRoot);
  if (!safe) return false;
  return removeWorkspaceCopy(safe, memberCwd, "members", prefix, signal);
}
export async function removeVerificationWorkspace(runDirectory: string, workspace: string, prefix: TeamCommand | undefined, configuredRoot: string) {
  if (!configuredRoot) throw new TeamError(409, "team-root-unsafe", "Verification workspace removal requires its configured team root.");
  const safe = checkedRemovalDirectory(runDirectory, configuredRoot);
  if (safe) await removeWorkspaceCopy(safe, workspace, "verification", prefix);
}
function workspaceCopyParts(root: string, target: string, kind: "members" | "verification") {
  const parts = relative(root, target).split(sep);
  if (!strictlyInside(root, target) || !parts.every(part => safeRemovalName(part))) throw unsafeTeamRoot();
  const allowedLayout = (parts.length === 2 && parts[0] === kind) ||
    (kind === "members" && parts[0] === "recovery" && (parts.length === 3 || parts.length === 4) && parts.at(-2) === kind);
  if (!allowedLayout) throw unsafeTeamRoot();
  if (parts[0] === "recovery" && parts.length === 4) safeWorkspaceId(parts[1]!);
  safeWorkspaceId(parts.at(-1)!);
  return parts;
}
async function removeWorkspaceCopy(safe: { root: string; target: string }, cwd: string, kind: "members" | "verification", prefix?: TeamCommand, signal?: AbortSignal) {
  const target = resolve(cwd), parts = workspaceCopyParts(safe.target, target, kind);
  const parent = dirname(target);
  let current = safe.target;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    let info: ReturnType<typeof lstatSync>;
    try { info = lstatSync(current); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink() || !hostOwned(info)) throw unsafeTeamRoot();
    let canonical: string;
    try { canonical = realpathSync(current); } catch { throw unsafeTeamRoot(); }
    if (canonical !== current || !strictlyInside(safe.root, canonical)) throw unsafeTeamRoot();
  }
  if (current !== parent) throw unsafeTeamRoot();
  const memberName = safeRemovalName(basename(target));
  let memberInfo: ReturnType<typeof lstatSync>;
  try { memberInfo = lstatSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  if (!memberInfo.isDirectory() || memberInfo.isSymbolicLink() || !prefix && !hostOwned(memberInfo)) throw unsafeTeamRoot();
  if (prefix) {
    const result = await teamCommand({ command: "rm", args: ["-rf", "--", memberName] }, parent, signal, 600000, prefix);
    removalFailed(result);
  } else await rmAsync(join(parent, memberName), { recursive: true, force: true });
  return true;
}
const hostOwned = (stat: ReturnType<typeof lstatSync>) => {
  if (!stat) return false;
  return typeof process.getuid !== "function" || stat.uid === process.getuid() || stat.uid === 0;
};
const unsafeTeamRoot = () => new TeamError(409, "team-root-unsafe", "Team roots must contain only host-owned real directories that are not writable by group or others.");
export function assertSecureAncestors(path: string) {
  try {
    const canonical = realpathSync(path), root = parse(canonical).root;
    let current = root;
    for (const part of ["", ...relative(root, canonical).split(/[\\/]/).filter(Boolean)]) {
      current = join(current, part);
      const info = lstatSync(current);
      if (!info.isDirectory() || !hostOwned(info) || ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)) throw unsafeTeamRoot();
    }
  } catch { throw unsafeTeamRoot(); }
}
function ensureHostDirectoryComponent(path: string, mode: number, create: boolean) {
  if (mode & 0o022) throw unsafeTeamRoot();
  let info, created = false;
  try { info = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw unsafeTeamRoot();
    try { mkdirSync(path, { mode }); created = true; } catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError; }
    try { info = lstatSync(path); } catch { throw unsafeTeamRoot(); }
  }
  if (!info.isDirectory() || info.isSymbolicLink() || !hostOwned(info) || (info.mode & 0o022) !== 0) throw unsafeTeamRoot();
  if (created) chmodDirectoryNoFollow(path, (mode & 0o777) | (info.mode & 0o2000));
}
export function ensureDefaultTeamRoot(root: string, create = false) {
  let anchor = dirname(resolve(root));
  while (true) {
    try { lstatSync(anchor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create || dirname(anchor) === anchor) throw unsafeTeamRoot();
      anchor = dirname(anchor);
    }
  }
  return ensureHostDirectory(anchor, root, 0o750, create);
}
export function ensureHostDirectory(anchor: string, target: string, mode: number, create = true) {
  let base: string;
  try { base = realpathSync(anchor); } catch { throw unsafeTeamRoot(); }
  assertSecureAncestors(base);
  const rel = relative(resolve(anchor), resolve(target));
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) throw unsafeTeamRoot();
  let current = base;
  for (const part of rel.split(/[\\/]/)) {
    current = join(current, part);
    ensureHostDirectoryComponent(current, mode, create);
  }
  return realpathSync(current);
}
export function chmodDirectoryNoFollow(path: string, mode: number) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isDirectory() || !hostOwned(info)) throw unsafeTeamRoot();
    fchmodSync(fd, mode);
  } finally { if (fd !== undefined) closeSync(fd); }
}
export async function cleanTeamCheckpoint(source: string, expectedHead: string, prefix?: TeamCommand) {
  const canonical = realpathSync(source);
  const top = await git(canonical, ["rev-parse", "--show-toplevel"], prefix);
  if (realpathSync(top) !== canonical) throw new TeamError(409, "project-not-git-root", "Handoff requires the configured Git repository root.");
  await assertMemberReadOnly(canonical, expectedHead, prefix);
  return expectedHead;
}
export async function prepareTeamWorkspace(source: string, root: string, directoryName: string, branch: string, prefix?: TeamCommand, signal?: AbortSignal, expectedHead?: string, anchor?: string, startCommit?: string) {
  let canonical: string, top: string;
  try { canonical = realpathSync(source); top = await git(canonical, ["rev-parse", "--show-toplevel"], prefix, 30000, signal); }
  catch { throw new TeamError(409, "project-not-git-root", "The configured team project must be an accessible Git repository with a committed HEAD."); }
  if (realpathSync(top) !== canonical) throw new TeamError(409, "project-not-git-root", "The configured team project must be a Git repository root.");
  if (await git(canonical, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], prefix, 30000, signal))
    throw new TeamError(409, "project-dirty", "Commit or separately preserve the configured project's changes before starting a team.");
  const sourceHead = await git(canonical, ["rev-parse", "HEAD"], prefix, 30000, signal);
  const baseCommit = startCommit ?? sourceHead;
  if (startCommit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(startCommit)) throw new TeamError(409, "invalid-delivery-baseline", "The recorded merge baseline is invalid.");
  if (expectedHead !== undefined && sourceHead !== expectedHead)
    throw new TeamError(409, "parent-workspace-changed", "The previous goal run no longer matches its recorded integration commit. Its workspace must be reconciled before continuing.");
  if (anchor) ensureHostDirectory(anchor, root, 0o750);
  else ensureDefaultTeamRoot(root, true);
  const canonicalRoot = realpathSync(root);
  const directory = join(canonicalRoot, directoryName);
  if (existsSync(directory)) throw new TeamError(409, "workspace-exists", "This team workspace already exists and needs explicit reconciliation.");
  mkdirSync(directory, { mode: 0o700 });
  const members = join(directory, "members");
  mkdirSync(members, { mode: 0o700 });
  chmodDirectoryNoFollow(members, 0o2770);
  chmodDirectoryNoFollow(directory, 0o2770);
  const workspace = join(directory, "integration");
  await git(directory, ["clone", "--no-local", "--no-hardlinks", "--", canonical, workspace], prefix, 120000, signal);
  await git(workspace, ["remote", "remove", "origin"], prefix, 30000, signal);
  if (startCommit) await git(workspace, ["fetch", "--no-tags", "--", canonical, startCommit], prefix, 30000, signal);
  await git(workspace, ["checkout", "-b", branch, baseCommit], prefix, 30000, signal);
  if (await git(canonical, ["rev-parse", "HEAD"], prefix, 30000, signal) !== sourceHead || await git(canonical, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], prefix, 30000, signal))
    throw new TeamError(409, "project-changed", "The source project changed during capture. The team remains blocked with its isolated copy preserved.");
  return { workspace, branch, baseCommit };
}
export async function prepareTeamWorkspaceFromMirror(mirror: string, head: string, root: string, directoryName: string, branch: string, prefix?: TeamCommand, signal?: AbortSignal, anchor?: string): Promise<{ workspace: string; branch: string; baseCommit: string }> {
  if (anchor) ensureHostDirectory(anchor, root, 0o750);
  else ensureDefaultTeamRoot(root, true);
  const canonicalRoot = realpathSync(root);
  const directory = join(canonicalRoot, directoryName);
  if (existsSync(directory)) throw new TeamError(409, "workspace-exists", "This team workspace already exists and needs explicit reconciliation.");
  mkdirSync(directory, { mode: 0o700 });
  const members = join(directory, "members");
  mkdirSync(members, { mode: 0o700 });
  chmodDirectoryNoFollow(members, 0o2770);
  chmodDirectoryNoFollow(directory, 0o2770);
  const workspace = join(directory, "integration");
  await git(directory, ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--", mirror, workspace], prefix, 120000, signal);
  await git(workspace, ["remote", "remove", "origin"], prefix, 30000, signal);
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head) || (await git(workspace, ["cat-file", "-t", head], prefix, 30000, signal)) !== "commit")
    throw new TeamError(409, "source-unavailable", "The host has no copy of this repository from GitHub yet; check the project's source status.");
  await git(workspace, ["checkout", "-b", branch, head], prefix, 30000, signal);
  return { workspace, branch, baseCommit: head };
}
export function ensureMemberWorkspaceParent(workspace: string, kind: "members" | "read-bases") {
  const parent = join(workspace, "..", kind);
  let info;
  try { mkdirSync(parent, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  try { info = lstatSync(parent); } catch { throw unsafeTeamRoot(); }
  if (!info.isDirectory() || info.isSymbolicLink() || !hostOwned(info)) throw unsafeTeamRoot();
  chmodDirectoryNoFollow(parent, 0o2770);
  return parent;
}
export async function prepareMemberWorkspace(workspace: string, memberId: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, options?: { readOnly?: boolean }) {
  safeWorkspaceId(memberId);
  const parent = ensureMemberWorkspaceParent(workspace, "members");
  return cloneMemberWorkspace(workspace, join(parent, memberId), baseCommit, prefix, signal, options);
}
export async function cloneMemberWorkspace(workspace: string, cwd: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, options?: { readOnly?: boolean }) {
  const parent = dirname(cwd);
  try { lstatSync(cwd); throw new TeamError(409, "workspace-exists", "A member workspace already exists and needs explicit reconciliation."); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (options?.readOnly && !prefix) {
    try {
      await git(parent, ["clone", "--local", "--no-checkout", "--", workspace, cwd], prefix, 120000, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      await rmAsync(cwd, { recursive: true, force: true }).catch(() => {});
      await git(parent, ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--", workspace, cwd], prefix, 120000, signal);
    }
  } else {
    await git(parent, ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--", workspace, cwd], prefix, 120000, signal);
  }
  await git(cwd, ["remote", "remove", "origin"], prefix, 30000, signal);
  await git(cwd, ["checkout", "--detach", baseCommit], prefix, 30000, signal);
  return realpathSync(cwd);
}
export function prepareMemberScratch(workspace: string, memberId: string) {
  safeWorkspaceId(memberId);
  const anchor = dirname(realpathSync(workspace));
  const parent = join(anchor, "scratch");
  try { mkdirSync(parent, { mode: 0o750 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const parentInfo = lstatSync(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || !hostOwned(parentInfo) || (parentInfo.mode & 0o022) !== 0 || realpathSync(parent) !== parent)
    throw unsafeTeamRoot();
  chmodDirectoryNoFollow(parent, 0o2750);
  const target = join(parent, memberId);
  try { mkdirSync(target, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = lstatSync(target);
  if (!info.isDirectory() || info.isSymbolicLink() || !hostOwned(info) || realpathSync(target) !== target)
    throw unsafeTeamRoot();
  chmodDirectoryNoFollow(target, 0o2770);
  return target;
}
export function memberContextFileName(memberId?: string): string {
  return memberId === undefined ? "infinite-team-context.json" : `infinite-team-context-${safeWorkspaceId(memberId)}.json`;
}
export function memberContextPath(memberId?: string): string {
  return `.git/${memberContextFileName(memberId)}`;
}
const writeTeamContextScript = `
const fs = require("node:fs");
const path = require("node:path");
const metadata = path.join(process.cwd(), ".git");
const name = process.argv[1];
const fileName = process.argv[2] || "infinite-team-context.json";
const chunks = [];
let directoryFd, fileFd, temporary;
function fail() { throw new Error("unsafe context destination"); }
function targetInfo(target) {
  try {
    const info = fs.lstatSync(target);
    if (info.isSymbolicLink() || !info.isFile()) fail();
    return info;
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
process.stdin.on("data", chunk => chunks.push(chunk));
process.stdin.on("end", () => {
  try {
    const noFollow = fs.constants.O_NOFOLLOW;
    if (!noFollow) fail();
    const metadataInfo = fs.lstatSync(metadata);
    if (!metadataInfo.isDirectory() || metadataInfo.isSymbolicLink() || fs.realpathSync(metadata) !== metadata) fail();
    directoryFd = fs.openSync(metadata, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | noFollow);
    const openedInfo = fs.fstatSync(directoryFd);
    if (!openedInfo.isDirectory() || openedInfo.dev !== metadataInfo.dev || openedInfo.ino !== metadataInfo.ino) fail();
    if (!/^infinite-team-context(?:-[A-Za-z0-9_-]{1,120})?\\.json$/.test(fileName)) fail();
    const target = path.join(metadata, fileName);
    targetInfo(target);
    temporary = path.join(metadata, ".infinite-team-context." + name + ".tmp");
    fileFd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
    const content = Buffer.concat(chunks);
    JSON.parse(content.toString("utf8"));
    fs.writeFileSync(fileFd, content);
    fs.fchmodSync(fileFd, 0o400);
    fs.fsyncSync(fileFd);
    fs.closeSync(fileFd);
    fileFd = undefined;
    const currentMetadata = fs.lstatSync(metadata);
    if (!currentMetadata.isDirectory() || currentMetadata.isSymbolicLink() || currentMetadata.dev !== openedInfo.dev || currentMetadata.ino !== openedInfo.ino || fs.realpathSync(metadata) !== metadata) fail();
    targetInfo(target);
    fs.renameSync(temporary, target);
    temporary = undefined;
    fs.fsyncSync(directoryFd);
    fs.closeSync(directoryFd);
    directoryFd = undefined;
    process.stdout.write("INFINITE_TEAM_CONTEXT_WRITTEN:" + name);
  } catch {
    try { if (fileFd !== undefined) fs.closeSync(fileFd); } catch {}
    try { if (temporary) fs.unlinkSync(temporary); } catch {}
    try { if (directoryFd !== undefined) fs.closeSync(directoryFd); } catch {}
    process.stderr.write("The host refused an unsafe Git metadata context write.\\n");
    process.exitCode = 1;
  }
});
`;
export async function writeTeamContext(cwd: string, context: unknown, prefix?: TeamCommand, signal?: AbortSignal, memberId?: string): Promise<number> {
  const filename = memberContextFileName(memberId);
  let serialized: string | undefined;
  try { serialized = JSON.stringify(context, null, 2); } catch { throw new TeamError(409, "team-context-invalid", "The team context could not be serialized safely."); }
  if (serialized === undefined) throw new TeamError(409, "team-context-invalid", "The team context must be a JSON value.");
  let info: ReturnType<typeof lstatSync>, canonical: string;
  try { info = lstatSync(cwd); canonical = realpathSync(cwd); }
  catch { throw new TeamError(409, "invalid-workspace", "The member workspace must be an accessible real Git repository."); }
  if (!info.isDirectory() || info.isSymbolicLink() || canonical !== resolve(cwd))
    throw new TeamError(409, "invalid-workspace", "The member workspace must be a real directory without a symlink path.");
  if (await git(canonical, ["rev-parse", "--show-toplevel"], prefix, 30000, signal) !== canonical)
    throw new TeamError(409, "invalid-workspace", "The member workspace must be a Git repository root.");
  const text = `${serialized}\n`;
  const nonce = randomUUID();
  const result = await teamCommand({ command: process.execPath, args: ["-e", writeTeamContextScript, nonce, filename] }, canonical, signal, 30000, prefix, text);
  if (result.exitCode !== 0 || result.interrupted || result.truncated || !result.stdout.includes(`INFINITE_TEAM_CONTEXT_WRITTEN:${nonce}`))
    throw new TeamError(409, "team-context-write-failed", "The complete team context could not be stored safely in Git metadata; do not launch this member.");
  return Buffer.byteLength(text, "utf8");
}
export async function captureDeliveryBaseline(workspace: string, memberCwd: string, reviewedHead: string, mergeCommit: string, prefix?: TeamCommand, signal?: AbortSignal) {
  await git(workspace, ["fetch", "--no-tags", "--", memberCwd, mergeCommit], prefix, 30000, signal);
  if (await git(workspace, ["cat-file", "-t", mergeCommit], prefix, 30000, signal) !== "commit")
    throw new TeamError(409, "invalid-delivery-baseline", "The reported merge must identify a commit. Its receipt is retained for reconciliation.");
  const reviewedTree = await git(workspace, ["rev-parse", `${reviewedHead}^{tree}`], prefix, 30000, signal);
  const mergedTree = await git(workspace, ["rev-parse", `${mergeCommit}^{tree}`], prefix, 30000, signal);
  if (reviewedTree !== mergedTree)
    throw new TeamError(409, "delivery-baseline-changed", "The reported merge includes changes beyond the reviewed tree. Its receipt is retained; inspect the merged baseline before another goal cycle.");
  await git(workspace, ["update-ref", "refs/infinite/delivery", mergeCommit], prefix, 30000, signal);
}
export async function teamHead(cwd: string, prefix?: TeamCommand, signal?: AbortSignal) {
  const read = memberRead.getStore();
  if (read?.cwd === cwd) await memberRead.exit(() => read.collect(signal));
  return git(cwd, ["rev-parse", "HEAD"], prefix, 30000, signal);
}
export type ReadOnlyWorkspaceContext = "verification" | "setup" | "integration" | "member";
export const LEGACY_READ_ONLY_ROLE_CHANGED_FILES_REASON = "A read-only agent changed its working copy. Its report cannot advance the team.";
const readOnlyContextCode: Record<ReadOnlyWorkspaceContext, string> = {
  verification: "verification-changed-files",
  setup: "setup-changed-files",
  integration: "integration-changed-files",
  member: "read-only-role-changed-files",
};
const readOnlyContextLabel: Record<ReadOnlyWorkspaceContext, string> = {
  verification: "verification workspace",
  setup: "setup workspace",
  integration: "integration workspace",
  member: "read-only member workspace",
};
const MAX_DIAGNOSTIC_PATHS = 8;
const MAX_DIAGNOSTIC_PATH_LENGTH = 96;
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
function quotedDiagnosticPath(path: string) {
  if (credentialClass({ path })) return "a file with a withheld name";
  const safe = path.replace(CONTROL_OR_BIDI, character => `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`);
  const bounded = [...safe].length > MAX_DIAGNOSTIC_PATH_LENGTH ? `${[...safe].slice(0, MAX_DIAGNOSTIC_PATH_LENGTH - 1).join("")}…` : safe;
  return JSON.stringify(bounded);
}
function changedPathsFromStatus(status: string) {
  const records = status.split("\0").filter(Boolean), paths: string[] = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.length < 4 || record[2] !== " ") continue;
    paths.push(record.slice(3));
    if (/[RC]/.test(record.slice(0, 2)) && records[index + 1] !== undefined) paths.push(records[++index]);
  }
  return paths;
}
function shortCommit(commit: string) { return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit) ? commit.slice(0, 12) : "unknown"; }
function readOnlyDiagnostic(context: ReadOnlyWorkspaceContext, base: string, head: string, paths: string[]) {
  const headDrift = head !== base
    ? `HEAD changed from ${shortCommit(base)} to ${shortCommit(head)}.`
    : `HEAD still matches pinned commit ${shortCommit(base)}.`;
  const shown = paths.slice(0, MAX_DIAGNOSTIC_PATHS).map(quotedDiagnosticPath);
  const omitted = Math.max(0, paths.length - shown.length);
  const changed = paths.length
    ? `Changed paths (${paths.length}): ${shown.join(", ")}${omitted ? `; ${omitted} additional changed path${omitted === 1 ? "" : "s"} omitted` : ""}.`
    : "There are no working-tree paths in the change; the difference is in HEAD only.";
  return `The ${readOnlyContextLabel[context]} is not read-only. ${headDrift} ${changed} Its report cannot advance the team.`;
}
export async function assertMemberReadOnly(cwd: string, base: string, prefix?: TeamCommand, signal?: AbortSignal, context: ReadOnlyWorkspaceContext = "member") {
  const head = await teamHead(cwd, prefix, signal);
  const repositoryRoot = await git(cwd, ["rev-parse", "--show-toplevel"], prefix, 30000, signal);
  const status = await git(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], prefix, 30000, signal);
  const changed = changedPathsFromStatus(status);
  if (head !== base || changed.length)
    throw new TeamError(409, readOnlyContextCode[context], readOnlyDiagnostic(context, base, head, changed));
}

type SiblingWorkspaceKind = "verification" | "recovery";
function safeWorkspaceId(id: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new TeamError(409, "invalid-workspace", "A copied workspace needs a path-safe identity.");
  return id;
}
function ensureSiblingWorkspaceParent(workspace: string, kind: SiblingWorkspaceKind, id: string) {
  safeWorkspaceId(id);
  let workspaceInfo: ReturnType<typeof lstatSync>, canonicalWorkspace: string;
  try { workspaceInfo = lstatSync(workspace); canonicalWorkspace = realpathSync(workspace); }
  catch { throw new TeamError(409, "invalid-workspace", "The source workspace is not an accessible real directory."); }
  if (!workspaceInfo.isDirectory() || workspaceInfo.isSymbolicLink())
    throw new TeamError(409, "invalid-workspace", "The source workspace must be a real directory.");
  const sourceParent = dirname(canonicalWorkspace);
  const parentName = basename(sourceParent);
  const runDirectory = basename(canonicalWorkspace) === "integration"
    ? sourceParent
    : parentName === "recovery" || parentName === "verification"
      ? dirname(sourceParent)
      : undefined;
  if (!runDirectory) throw new TeamError(409, "invalid-workspace", "A copied workspace must be an integration or recovery checkout inside its original run.");
  if (runDirectory !== sourceParent) {
    let copiedParent: ReturnType<typeof lstatSync>;
    try { copiedParent = lstatSync(sourceParent); } catch { throw unsafeTeamRoot(); }
    if (!copiedParent.isDirectory() || copiedParent.isSymbolicLink() || !hostOwned(copiedParent)) throw unsafeTeamRoot();
  }
  let runInfo: ReturnType<typeof lstatSync>;
  try { runInfo = lstatSync(runDirectory); } catch { throw unsafeTeamRoot(); }
  if (!runInfo.isDirectory() || runInfo.isSymbolicLink() || !hostOwned(runInfo)) throw unsafeTeamRoot();

  const parent = join(runDirectory, kind);
  let parentInfo: ReturnType<typeof lstatSync> | undefined;
  try { parentInfo = lstatSync(parent); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw unsafeTeamRoot();
    try { mkdirSync(parent, { mode: 0o700 }); } catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError; }
    try { parentInfo = lstatSync(parent); } catch { throw unsafeTeamRoot(); }
  }
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink() || !hostOwned(parentInfo)) throw unsafeTeamRoot();
  chmodDirectoryNoFollow(parent, 0o2770);

  const destination = join(parent, id);
  try { lstatSync(destination); throw new TeamError(409, "workspace-exists", `A ${kind} workspace already exists and needs explicit reconciliation.`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { source: canonicalWorkspace, destination };
}
async function preparePinnedWorkspaceClone(workspace: string, kind: SiblingWorkspaceKind, id: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, branch?: string, allocated?: (path: string) => void) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) throw new TeamError(409, "invalid-workspace-baseline", "The copied workspace baseline is invalid.");
  const { source, destination } = ensureSiblingWorkspaceParent(workspace, kind, id);
  const top = await git(source, ["rev-parse", "--show-toplevel"], prefix, 30000, signal);
  if (realpathSync(top) !== source) throw new TeamError(409, "project-not-git-root", "The copied workspace source must be a Git repository root.");
  if (await git(source, ["cat-file", "-t", baseCommit], prefix, 30000, signal) !== "commit")
    throw new TeamError(409, "invalid-workspace-baseline", "The copied workspace baseline must identify a commit.");
  allocated?.(destination);
  await git(dirname(destination), ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--", source, destination], prefix, 120000, signal);
  await git(destination, ["remote", "remove", "origin"], prefix, 30000, signal);
  if (branch) {
    await git(destination, ["check-ref-format", "--branch", branch], prefix, 30000, signal);
    await git(destination, ["checkout", "-B", branch, baseCommit], prefix, 30000, signal);
  } else await git(destination, ["checkout", "--detach", baseCommit], prefix, 30000, signal);
  if (await teamHead(destination, prefix, signal) !== baseCommit || await git(destination, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], prefix, 30000, signal))
    throw new TeamError(409, "workspace-copy-changed", `The ${kind} workspace did not match its requested clean baseline. The copy was preserved for inspection.`);
  return { workspace: realpathSync(destination), ...(branch ? { branch } : {}), baseCommit };
}
export async function prepareVerificationWorkspace(workspace: string, id: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, allocated?: (path: string) => void) {
  const prepared = await preparePinnedWorkspaceClone(workspace, "verification", id, baseCommit, prefix, signal, undefined, allocated);
  return { workspace: prepared.workspace, baseCommit: prepared.baseCommit };
}
export async function assertSearchMemberWorkspace(runDirectory: string, cwd: string, prefix?: TeamCommand, signal?: AbortSignal) {
  workspaceCopyParts(runDirectory, cwd, "members");
  assertTeamPath(runDirectory, join(cwd, ".git"));
  if (!lstatSync(join(cwd, ".git")).isDirectory() || await git(cwd, ["rev-parse", "--show-toplevel"], prefix, 30000, signal) !== cwd)
    throw new TeamError(409, "invalid-workspace", "The captured result must come from a member checkout.");
}
export async function checkoutVerificationCandidate(verification: { workspace: string; baseCommit: string }, memberCwd: string, commit: string, tree: string, prefix?: TeamCommand, signal?: AbortSignal) {
  const { workspace, baseCommit } = verification;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || await git(memberCwd, ["cat-file", "-t", commit], prefix, 30000, signal) !== "commit")
    throw new TeamError(409, "invalid-commit", "The captured member commit is unavailable.");
  await git(workspace, ["fetch", "--no-tags", "--no-write-fetch-head", "--", memberCwd, commit], prefix, 30000, signal);
  const identity = await git(workspace, ["show", "-s", "--format=%H %T %P", commit, "--"], prefix, 30000, signal);
  if (identity !== `${commit} ${tree} ${baseCommit}`)
    throw new TeamError(409, "invalid-commit", "The captured member commit does not match its recorded tree and sole parent.");
  await git(workspace, ["checkout", "--detach", commit], prefix, 30000, signal);
  await assertMemberReadOnly(workspace, commit, prefix, signal, "verification");
}
export async function prepareRecoveredWorkspace(workspace: string, id: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, branch?: string) {
  const prepared = await preparePinnedWorkspaceClone(workspace, "recovery", id, baseCommit, prefix, signal, branch);
  return { workspace: prepared.workspace, ...(prepared.branch ? { branch: prepared.branch } : {}), baseCommit: prepared.baseCommit };
}
export async function prepareRecoveryWorkspaceFromSource(workspace: string, source: string, id: string, baseCommit: string, prefix?: TeamCommand, signal?: AbortSignal, branch?: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(baseCommit)) throw new TeamError(409, "invalid-workspace-baseline", "The copied workspace baseline is invalid.");
  const { destination } = ensureSiblingWorkspaceParent(workspace, "recovery", id);
  await git(dirname(destination), ["clone", "--no-local", "--no-hardlinks", "--no-checkout", "--", source, destination], prefix, 120000, signal);
  await git(destination, ["remote", "remove", "origin"], prefix, 30000, signal);
  if (await git(destination, ["cat-file", "-t", baseCommit], prefix, 30000, signal) !== "commit")
    throw new TeamError(409, "invalid-workspace-baseline", "The refreshed source must contain the recorded base commit. The copy was preserved for inspection.");
  if (branch) {
    await git(destination, ["check-ref-format", "--branch", branch], prefix, 30000, signal);
    await git(destination, ["checkout", "-B", branch, baseCommit], prefix, 30000, signal);
  } else await git(destination, ["checkout", "--detach", baseCommit], prefix, 30000, signal);
  if (await teamHead(destination, prefix, signal) !== baseCommit || await git(destination, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], prefix, 30000, signal))
    throw new TeamError(409, "workspace-copy-changed", "The source recovery workspace did not match its requested clean baseline. The copy was preserved for inspection.");
  return { workspace: realpathSync(destination), ...(branch ? { branch } : {}), baseCommit };
}
export function teamPathAllowed(path: string, allowed: string[]) { return allowed.some(prefix => prefix === "." || path === prefix || path.startsWith(`${prefix}/`)); }
export async function memberChangedPaths(cwd: string, base: string, prefix?: TeamCommand, signal?: AbortSignal) {
  if (prefix) {
    const changed = [
      ...lines(await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, "--"], prefix, 30000, signal)),
      ...lines(await git(cwd, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, "--"], prefix, 30000, signal)),
      ...lines(await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], prefix, 30000, signal)),
    ];
    return [...new Set(changed)].sort();
  }
  const [unstaged, staged, untracked] = await Promise.all([
    git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, "--"], undefined, 30000, signal),
    git(cwd, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base, "--"], undefined, 30000, signal),
    git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], undefined, 30000, signal),
  ]);
  return [...new Set([...lines(unstaged), ...lines(staged), ...lines(untracked)])].sort();
}
export function assertSpriteManifest(manifest: SpriteCollectManifest) {
  if (!manifest.baseIsAncestor)
    throw new TeamError(409, "workspace-operation-failed", "The Sprite member's HEAD does not descend from its assigned base.");
  if (manifest.untrackedNested.length)
    throw new TeamError(409, "nested-repository", "The Sprite has changes inside a nested repository or submodule that the host cannot save.");
}

const fetchSpriteBundle = `
bundle=$(mktemp)
trap 'rm -f "$bundle"' EXIT
ref=$1
shift
cat > "$bundle"
git "$@" -c fetch.fsckObjects=true fetch --no-tags --no-recurse-submodules --no-auto-maintenance -- "$bundle" "$ref"
`;

const spriteWorkingTree = `
tmp=$(mktemp -d)
trap 'rm -f "$tmp/index" "$tmp/index.lock"; rmdir "$tmp"' EXIT
export GIT_INDEX_FILE="$tmp/index"
git "$@" read-tree HEAD
git "$@" add -A -- .
git "$@" write-tree
`;

const spriteGit = ["-c", "core.excludesFile=/dev/null"];
type SpriteSnapshot = Pick<SpriteCollectManifest, "head" | "tree">;
const sameSnapshot = (current: SpriteSnapshot, expected?: SpriteSnapshot) =>
  current.head === expected?.head && current.tree === expected.tree;
const spriteDrift = () => new TeamError(409, "sprite-workspace-changed", "The host workspace no longer matches the Sprite's seed or its last collect. The host preserved the unexpected changes and stopped collection.");
const snapshotDrift = () => new TeamError(409, "sprite-snapshot-changed", "The host workspace no longer matches the Sprite's final snapshot.");

async function spriteIndex(cwd: string, prefix?: TeamCommand, signal?: AbortSignal, changed = spriteDrift) {
  const run = (args: string[]) => git(cwd, [...spriteGit, ...args], prefix, 30_000, signal);
  const diff = await teamCommand({ command: "git", args: teamGitArgs(cwd, [...spriteGit,
    "diff", "--quiet", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--"]) }, cwd, signal, 30_000, prefix);
  if (diff.interrupted || diff.truncated || (diff.exitCode !== 0 && diff.exitCode !== 1))
    throw new TeamError(409, "sprite-workspace-unreadable", "The host could not inspect the member's working tree. Its files were preserved.");
  if (diff.exitCode === 1 || await run(["ls-files", "--others", "--exclude-standard", "-z"])) throw changed();
  return { head: await run(["rev-parse", "HEAD"]), tree: await run(["write-tree"]) };
}

async function hostSeed(cwd: string, prefix?: TeamCommand) {
  const result = await teamCommand({ command: "/bin/sh", args: ["-eu", "-c", spriteWorkingTree, "snapshot", ...teamGitArgs(cwd, spriteGit)] },
    cwd, undefined, 60_000, prefix, undefined, { GIT_NO_REPLACE_OBJECTS: "1" });
  const tree = result.stdout.trim();
  if (result.exitCode !== 0 || result.interrupted || result.truncated || !/^[0-9a-f]{40}$/.test(tree))
    throw new TeamError(409, "sprite-workspace-unreadable", "The host could not inspect the member's working tree. Its files were preserved.");
  return tree;
}

export async function captureSpriteSeed(cwd: string, base: string, prefix?: TeamCommand, previous?: SpriteMemberPlacement) {
  const run = (args: string[]) => git(cwd, [...spriteGit, ...args], prefix);
  if (realpathSync(cwd) !== cwd || await run(["rev-parse", "--show-toplevel"]) !== cwd)
    throw new TeamError(409, "invalid-workspace", "The replacement's working copy must be a Git repository root.");
  const head = await run(["rev-parse", "HEAD"]);
  await run(["merge-base", "--is-ancestor", base, head]);
  const headTree = await run(["rev-parse", head + "^{tree}"]);
  let tree: string;
  if (previous) {
    const current = await spriteIndex(cwd, prefix);
    const expected = previous.collected ?? previous.applied ?? previous.seed ?? { head: base, tree: await run(["rev-parse", base + "^{tree}"]) };
    if (current.head !== head || !sameSnapshot(current, expected)) throw spriteDrift();
    tree = current.tree;
  } else {
    const index = await run(["write-tree"]);
    tree = await hostSeed(cwd, prefix);
    if (index !== tree) {
      if (index !== headTree) await run(["update-ref", "--no-deref", "refs/infinite/seed-index", index]);
      await run(["read-tree", "--reset", tree]);
    }
  }
  const treeChanged = headTree !== tree;
  if (treeChanged) {
    const commit = await run(["commit-tree", tree, "-p", head, "-m", "Collect team member work"]);
    await run(["update-ref", "--no-deref", "refs/infinite/collect", commit]);
  }
  return { head, tree, treeChanged };
}

export async function applySpriteWork(cwd: string, base: string, manifest: SpriteCollectManifest, bundle: Buffer | undefined,
  prefix: TeamCommand | undefined, signal: AbortSignal | undefined, placement: SpriteMemberPlacement, save: () => void) {
  assertSpriteManifest(manifest);
  const { head, tree, treeChanged } = manifest;
  const invalid = () => new TeamError(409, "sprite-collect-invalid", "The Sprite bundle does not match the member's workspace manifest.");
  const run = (args: string[]) => git(cwd, [...spriteGit, ...args], prefix, 60_000, signal);
  if (realpathSync(cwd) !== cwd || await run(["rev-parse", "--show-toplevel"]) !== cwd) throw invalid();
  if (bundle) {
    const ref = treeChanged ? "refs/infinite/collect" : "HEAD";
    const result = await teamCommand({ command: "/bin/sh", args: ["-eu", "-c", fetchSpriteBundle, "collect", ref, ...teamGitArgs(cwd, spriteGit)] },
      cwd, signal, 120_000, prefix, bundle, { GIT_NO_REPLACE_OBJECTS: "1" });
    if (result.exitCode !== 0 || result.interrupted || result.truncated) throw invalid();
    const tip = await run(["rev-parse", "--verify", "FETCH_HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(tip)) throw invalid();
    if (treeChanged) {
      if (await run(["rev-list", "--parents", "-1", tip]) !== `${tip} ${head}` || await run(["rev-parse", `${tip}^{tree}`]) !== tree) throw invalid();
    } else if (tip !== head) throw invalid();
  }
  if (await run(["cat-file", "-t", head]) !== "commit" || await run(["cat-file", "-t", tree]) !== "tree") throw invalid();
  await run(["merge-base", "--is-ancestor", base, head]);
  const headTree = await run(["rev-parse", `${head}^{tree}`]);
  if ((tree !== headTree) !== treeChanged) throw invalid();
  const current = await spriteIndex(cwd, prefix, signal);
  if (sameSnapshot(current, manifest)) return;
  const seed = placement.seed ?? { head: base, tree: await run(["rev-parse", base + "^{tree}"]) };
  const stable = [seed, placement.applied];
  const pending = placement.applying;
  const mutate = (args: string[]) => git(cwd, [...spriteGit, ...args], prefix, 60_000);
  if (!stable.some(state => sameSnapshot(current, state))) {
    if (pending?.head !== current.head || current.tree !== pending.tree && !stable.some(state => state?.tree === current.tree))
      throw spriteDrift();
    if (!sameSnapshot(manifest, pending)) {
      if (current.tree !== pending.tree) {
        signal?.throwIfAborted();
        save();
        signal?.throwIfAborted();
        await mutate(["read-tree", "--reset", "-u", pending.tree]);
        current.tree = pending.tree;
      }
      placement.applied = pending;
    }
  }
  signal?.throwIfAborted();
  placement.applying = { head, tree };
  try { save(); }
  catch (error) {
    if (pending) placement.applying = pending;
    else delete placement.applying;
    throw error;
  }
  signal?.throwIfAborted();
  await mutate(["read-tree", "--reset", current.tree]);
  await mutate(["update-ref", "--no-deref", "HEAD", head, current.head]);
  await mutate(["read-tree", "--reset", "-u", tree]);
}

export async function assertSpriteSnapshot(cwd: string, snapshot: SpriteSnapshot, prefix?: TeamCommand, signal?: AbortSignal) {
  if (realpathSync(cwd) !== cwd || await git(cwd, [...spriteGit, "rev-parse", "--show-toplevel"], prefix, 30_000, signal) !== cwd ||
      !sameSnapshot(await spriteIndex(cwd, prefix, signal, snapshotDrift), snapshot)) throw snapshotDrift();
}

export type MemberWriteScope = { allowed?: string[]; frozen?: string[] };
export function assertPathsInScope(changed: string[], { allowed, frozen = [] }: MemberWriteScope) {
  const locked = changed.find(path => frozen.some(item => teamPathAllowed(path, [item]) || teamPathAllowed(item, [path])));
  if (locked !== undefined)
    throw new TeamError(409, "task-scope-violation", `An agent changed ${quotedDiagnosticPath(locked)}, which the owner froze. Its changes were retained in its isolated workspace.`);
  if (allowed && changed.some(path => !teamPathAllowed(path, allowed)))
    throw new TeamError(409, "task-scope-violation", "An agent changed files outside its assigned paths. Its changes were retained in its isolated workspace.");
}
export async function assertMemberScope(cwd: string, base: string, scope: MemberWriteScope, prefix?: TeamCommand, signal?: AbortSignal) {
  await git(cwd, ["merge-base", "--is-ancestor", base, "HEAD"], prefix, 30000, signal);
  assertPathsInScope(await memberChangedPaths(cwd, base, prefix, signal), scope);
}
async function resultChangedPaths(cwd: string, revisions: string[], prefix?: TeamCommand, signal?: AbortSignal) {
  return lines(await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", ...revisions, "--"], prefix, 30000, signal));
}
export async function captureMemberResult(cwd: string, base: string, scope: MemberWriteScope, prefix?: TeamCommand, signal?: AbortSignal, options?: { retainForSearch: boolean }) {
  await assertMemberScope(cwd, base, scope, prefix, signal);
  await git(cwd, ["add", "-A", "--", "."], prefix, 30000, signal);
  const tree = await git(cwd, ["write-tree"], prefix, 30000, signal);
  assertPathsInScope(await resultChangedPaths(cwd, [base, tree], prefix, signal), scope);
  const baseTree = await git(cwd, ["rev-parse", `${base}^{tree}`], prefix, 30000, signal);
  if (tree === baseTree) return undefined;
  const commit = await git(cwd, ["commit-tree", tree, "-p", base, "-m", "Implement assigned team work"], prefix, 30000, signal);
  if (options?.retainForSearch) await git(cwd, ["update-ref", `refs/infinite/results/${commit}`, commit], prefix, 30000, signal);
  await git(cwd, ["update-ref", "refs/heads/infinite-result", commit], prefix, 30000, signal);
  return commit;
}
export type MemberWorkSnapshot = { commit?: string; tree: string; nestedRepository: boolean };
function hasNestedSubmoduleWork(status: string) {
  return status.split("\n").some(line => {
    if (!line.startsWith("1 ") && !line.startsWith("2 ")) return false;
    const submodule = line.split(" ", 4)[2];
    return submodule?.startsWith("S") && (submodule[2] === "M" || submodule[3] === "U");
  });
}
function hasChangedGitlink(diff: string) {
  return diff.split("\n").some(line => {
    const modes = /^:([0-7]{6}) ([0-7]{6}) /.exec(line);
    return modes?.[1] === "160000" || modes?.[2] === "160000";
  });
}
export async function snapshotMemberWork(cwd: string, base: string, options: { skipIfResultTree?: boolean; collectedTree?: string }, prefix?: TeamCommand, signal?: AbortSignal, commandTimeoutMs = 30000, forceSettleAfterMs?: number): Promise<MemberWorkSnapshot | undefined> {
  const runGit = (args: string[]) => git(cwd, options.collectedTree ? [...spriteGit, ...args] : args, prefix, commandTimeoutMs, signal, forceSettleAfterMs);
  if (!options.collectedTree) await runGit(["add", "-A", "--", "."]);
  const tree = await runGit(["write-tree"]);
  if (options.collectedTree && tree !== options.collectedTree) throw snapshotDrift();
  const baseTree = await runGit(["rev-parse", `${base}^{tree}`]);
  let nestedRepository = hasNestedSubmoduleWork(await runGit(["status", "--porcelain=v2", "--ignore-submodules=none"]));
  if (tree !== baseTree)
    nestedRepository ||= hasChangedGitlink(await runGit(["diff-tree", "--no-commit-id", "--raw", "-r", "--no-renames", "--ignore-submodules=none", baseTree, tree]));
  if (tree === baseTree && !nestedRepository) return undefined;
  if (options.skipIfResultTree) {
    const resultRefs = lines(await runGit(["for-each-ref", "--format=%(refname)", "refs/heads/infinite-result"]));
    if (resultRefs.includes("refs/heads/infinite-result") && tree === await runGit(["rev-parse", "refs/heads/infinite-result^{tree}"]))
      return nestedRepository ? { tree, nestedRepository } : undefined;
  }
  if (tree === baseTree) return { tree, nestedRepository };
  const headTree = await runGit(["rev-parse", "HEAD^{tree}"]);
  const commit = tree === headTree ? await runGit(["rev-parse", "HEAD"])
    : await runGit(["commit-tree", tree, "-p", "HEAD", "-m", `Unfinished work of team member ${basename(cwd)}, saved before workspace removal`]);
  await runGit(["update-ref", "refs/heads/infinite-wip", commit]);
  return { commit, tree, nestedRepository };
}
export async function integrateMemberResult(workspace: string, memberCwd: string, commit: string, scope: () => MemberWriteScope, prefix?: TeamCommand, signal?: AbortSignal) {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new TeamError(409, "invalid-commit", "The task commit is invalid.");
  await git(workspace, ["fetch", "--no-tags", "--", memberCwd, commit], prefix, 30000, signal);
  const changed = await resultChangedPaths(workspace, [`${commit}^!`], prefix, signal);
  const result = await teamCommand({ command: "git", args: teamGitArgs(workspace, ["cherry-pick", commit]) }, workspace, signal, 30000, prefix,
    undefined, undefined, undefined, undefined, () => assertPathsInScope(changed, scope()));
  if (result.exitCode !== 0 || result.interrupted || result.truncated) {
    throw new TeamError(409, "integration-conflict", "Task integration encountered a conflict. The team is blocked with the isolated conflict preserved.");
  }
  return teamHead(workspace, prefix, signal);
}
export function validateTeamPlan(tasks: TeamTaskPlan[]) {
  if (Buffer.byteLength(JSON.stringify(tasks)) > 48 * 1024) throw new TeamError(409, "plan-too-large", "The project manager produced a plan larger than the 48 KiB limit.");
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new TeamError(409, "invalid-plan", "The project manager repeated a task ID.");
  const ancestors = (id: string, visiting = new Set<string>()): Set<string> => {
    if (visiting.has(id)) throw new TeamError(409, "invalid-plan", "The project manager proposed a dependency cycle.");
    const task = byId.get(id);
    if (!task) throw new TeamError(409, "invalid-plan", "A task depends on an unknown task.");
    const next = new Set(visiting).add(id), result = new Set<string>();
    for (const dependency of task.dependsOn) { result.add(dependency); for (const ancestor of ancestors(dependency, next)) result.add(ancestor); }
    return result;
  };
  const ancestry = new Map(tasks.map(task => [task.id, ancestors(task.id)]));
  for (let first = 0; first < tasks.length; first++) for (let second = first + 1; second < tasks.length; second++) {
    const a = tasks[first], b = tasks[second];
    const overlap = a.paths.some(path => b.paths.some(other => teamPathAllowed(path, [other]) || teamPathAllowed(other, [path])));
    if (overlap && !ancestry.get(a.id)!.has(b.id) && !ancestry.get(b.id)!.has(a.id))
      throw new TeamError(409, "invalid-plan", "Parallel tasks must have separate owned paths, or an explicit dependency ordering.");
  }
}
export function assertTeamPath(root: string, path: string) {
  const rel = relative(realpathSync(root), resolve(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new TeamError(409, "invalid-workspace", "The team workspace is outside its configured root.");
  let current = realpathSync(root);
  for (const part of rel.split(/[\\/]/)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new TeamError(409, "invalid-workspace", "A team workspace path contains a symbolic link.");
  }
}
