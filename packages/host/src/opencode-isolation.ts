import { execFile } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { isSudoLaunch } from "./reviewer-isolation.js";
import { ContentError } from "./session-content.js";
import type { Bootstrap } from "./types.js";

export interface OpenCodeLaunchCommand { command: string; prefix: readonly string[] }

export type IsolationVerdict = { ok: true } | { ok: false; reason: string };

export function openCodeSecondArgs(command: readonly string[], rest: readonly string[] = []): string[] {
  return [...command, "--standalone", ...rest.filter(arg => arg !== "--standalone")];
}

export function openCodeIsolationEnv(configDir: string) {
  return { OPENCODE_CONFIG_DIR: configDir, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" };
}

export function createOpenCodeConfigDir(parent: string): string {
  const directory = join(parent, "opencode-config");
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

const CHECK_ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

export function openCodeCheckEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHECK_ENV_NAMES) if (source[name]) env[name] = source[name]!;
  return env;
}

interface SourceEntry { type?: unknown; path?: unknown; info?: unknown }

export function parseOpenCodeConfigSources(stdout: string): SourceEntry[] | undefined {
  for (const match of stdout.matchAll(/^\[/gm)) {
    try {
      const parsed: unknown = JSON.parse(stdout.slice(match.index));
      if (Array.isArray(parsed)) return parsed.every(item => item !== null && typeof item === "object" && !Array.isArray(item)) ? parsed as SourceEntry[] : undefined;
    } catch {}
  }
  return undefined;
}

function rootOwnedChain(path: string, trustedUids: readonly number[], { publicDirectories = false } = {}): string | undefined {
  let current = path;
  for (;;) {
    const stat = lstatSync(current);
    if (!trustedUids.includes(stat.uid)) return `${current} is owned by uid ${stat.uid}`;
    if (publicDirectories) {
      const requiredMode = current === path ? 0o055 : 0o011;
      if (!stat.isDirectory()) return `${current} is not a real directory`;
      if ((stat.mode & requiredMode) !== requiredMode) return `${current} is not accessible to the OpenCode account`;
    }
    const sharedAncestor = current !== path && stat.isDirectory() && (stat.mode & 0o1000) !== 0;
    if ((stat.mode & 0o022) !== 0 && !sharedAncestor) return `${current} is writable by its group or others`;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function judgeEntry(entry: SourceEntry, hostDir: string | undefined, trustedUids: readonly number[]): string | undefined {
  if (entry.type !== "document" && entry.type !== "directory") return `an entry of unknown type ${JSON.stringify(entry.type)}`;
  if (entry.path === undefined) return undefined;
  if (typeof entry.path !== "string") return "an entry has a path that is not text";
  try {
    const real = realpathSync(entry.path);
    if (hostDir !== undefined && real === realpathSync(hostDir)) return undefined;
    const problem = rootOwnedChain(real, trustedUids);
    return problem ? `${entry.path}: ${problem}` : undefined;
  } catch {
    return `${entry.path} cannot be inspected`;
  }
}

export interface IsolationOptions { hostDir?: string; trustedUids?: readonly number[]; hostUid?: number; content?: readonly unknown[]; memberPolicyDir?: string }

function privateDirectoryProblem(directory: string, owner: number | undefined, ancestorOwners?: readonly number[]) {
  try {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== owner || (stat.mode & 0o777) !== 0o700) return "the host's configuration directory is not private to the host";
    if (readdirSync(directory).length) return "the host's configuration directory is not empty";
    return ancestorOwners && rootOwnedChain(directory, ancestorOwners);
  } catch { return "the host's configuration directory cannot be inspected"; }
}

export function openCodeConfigIsolation(stdout: string, options: IsolationOptions = {}): IsolationVerdict {
  const entries = parseOpenCodeConfigSources(stdout);
  if (!entries || entries.length === 0) return { ok: false, reason: "the configuration sources could not be read" };
  const trusted = options.trustedUids ?? [0];
  if (options.hostDir) {
    const problem = privateDirectoryProblem(options.hostDir, options.hostUid ?? process.getuid?.(), options.memberPolicyDir ? trusted : undefined);
    if (problem) return { ok: false, reason: problem };
  }
  let pathless = 0;
  for (const entry of entries) {
    if (options.memberPolicyDir && typeof entry.path === "string" && entry.path !== options.hostDir &&
      entry.path !== options.memberPolicyDir && entry.path !== join(options.memberPolicyDir, "opencode.json"))
      return { ok: false, reason: `unexpected configuration source ${entry.path}` };
    const problem = judgeEntry(entry, options.hostDir, options.memberPolicyDir ? [0] : trusted);
    if (problem) return { ok: false, reason: problem };
    if (entry.path !== undefined) continue;
    pathless += 1;
    const allowed = entry.type === "document" && Object.keys(entry).every(key => key === "type" || key === "info")
      && (options.content ?? []).some(candidate => isDeepStrictEqual(candidate, entry.info));
    if (!allowed) return { ok: false, reason: "a configuration document without a path is not the one the host passed (a well-known source or a cached remote configuration)" };
    if (pathless > 1) return { ok: false, reason: "more than one configuration document without a path" };
  }
  return { ok: true };
}

export function openCodeMemberContent(cwd: string): unknown[] {
  let physical = cwd;
  try { physical = realpathSync(cwd); } catch {}
  return [...new Set([cwd, physical])].flatMap(directory => {
    const agents = join(directory, "AGENTS.md"), claude = join(directory, "CLAUDE.md");
    return [{ instructions: [agents] }, { instructions: [claude] }, { instructions: [agents, claude] }];
  });
}

const WRAPPER_EXPORT = /^\s*export OPENCODE_CONFIG_DIR=(\/\S+) OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1$/m;
const DEPLOY = "install deploy/ubuntu/agent-wrapper.sh as the opencode launcher and create its empty root-owned configuration directory (deploy/ubuntu/README.md)";
const REVIEWER_DEPLOY = "install deploy/ubuntu/reviewer-wrapper.sh as the opencode launcher and create the empty root-owned /opt/infinite-reviewer/v1/opencode-config directory (deploy/ubuntu/README.md)";

export function checkOpenCodeWrapper(launch: OpenCodeLaunchCommand, trustedUids: readonly number[] = [0], isolatedReviewer = false): IsolationVerdict {
  const refuse = (reason: string): IsolationVerdict => ({ ok: false, reason: `${reason}; ${isolatedReviewer ? REVIEWER_DEPLOY : DEPLOY}` });
  const executable = launch.prefix.at(-1);
  if (!executable) return refuse("the sudo launch names no executable");
  try {
    const real = realpathSync(executable);
    const chain = rootOwnedChain(real, trustedUids);
    if (chain) return refuse(`${executable}: ${chain}`);
    const match = WRAPPER_EXPORT.exec(readFileSync(real, "utf8"));
    if (!match) return refuse(`${executable} does not set the OpenCode isolation variables`);
    const directory = realpathSync(match[1]);
    const problem = rootOwnedChain(directory, trustedUids);
    if (problem) return refuse(`${match[1]}: ${problem}`);
    if (!lstatSync(directory).isDirectory() || readdirSync(directory).length > 0) return refuse(`${match[1]} is not an empty directory`);
    return { ok: true };
  } catch {
    return refuse("the OpenCode wrapper or its configuration directory cannot be inspected");
  }
}

const MANAGED_POLICY_DIR = "/etc/opencode";
const MANAGED_POLICY_ACTIONS = ["integration.use", "plugin.use"] as const;
const managedPolicySchema = z.strictObject({
  policies: z.array(z.strictObject({
    action: z.enum([...MANAGED_POLICY_ACTIONS, "integration.connect", "provider.use", "tool.use", "mcp.use", "skill.use", "websearch.use"]),
    resource: z.string(), effect: z.literal("deny"),
  })),
});

function hasManagedDenials(source: string): boolean {
  if (/\{(?:env|file):/.test(source)) return false;
  const document: unknown = JSON.parse(source);
  const whitespace = /[ \t\r\n]/g;
  if (source.replace(whitespace, "") !== JSON.stringify(document).replace(whitespace, "")) return false;
  const parsed = managedPolicySchema.safeParse(document);
  if (!parsed.success) return false;
  return MANAGED_POLICY_ACTIONS.every(action =>
    parsed.data.policies.some(rule => rule.action === action && rule.resource === "*")
  );
}

async function checkOpenCodeManagedPolicy(directory: string, trustedUids: readonly number[], sudo: boolean): Promise<IsolationVerdict> {
  const dir = resolve(directory);
  const file = join(dir, "opencode.json");
  const refuse = (reason: string): IsolationVerdict => ({
    ok: false,
    reason: `${reason}. Install deploy/ubuntu/opencode.json in ${MANAGED_POLICY_DIR} as described in deploy/ubuntu/README.md`,
  });
  try {
    const chain = rootOwnedChain(dir, trustedUids, { publicDirectories: true });
    if (chain) return refuse(chain);
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== "opencode.json") return refuse(`${dir} must contain only opencode.json`);
    const stat = lstatSync(file);
    if (!stat.isFile()) return refuse(`${file} is not a regular file`);
    if (!trustedUids.includes(stat.uid)) return refuse(`${file} is owned by uid ${stat.uid}`);
    if ((stat.mode & 0o066) !== 0o044) return refuse(`${file} must be readable by the OpenCode account and writable only by its owner`);
    if (!hasManagedDenials(readFileSync(file, "utf8"))) return refuse(`${file} must contain static wildcard denials for integration.use and plugin.use`);
    if (sudo && process.platform === "linux") {
      const acl = await runCheck("/usr/bin/python3", ["-I", "-S", "-c", [
        "import os, sys",
        "from pathlib import Path",
        "policy = Path(sys.argv[1])",
        "sys.exit(any('system.posix_acl_access' in os.listxattr(path) for path in (policy, *policy.parents)))",
      ].join("\n"), file], { cwd: "/", env: {} });
      if (acl.code !== 0) return refuse(`cannot verify ACL-free access to ${file} for the sudo account`);
    }
    return { ok: true };
  } catch {
    return refuse(`the OpenCode managed policy at ${file} cannot be read or parsed`);
  }
}

function runCheck(command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string }): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    try {
      execFile(command, args, { env: options.env, cwd: options.cwd, timeout: 60_000, maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: true }, (error, stdout) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException).code === "number" ? (error as NodeJS.ErrnoException).code as unknown as number : 1) : 0;
        resolve({ code, stdout: String(stdout) });
      });
    } catch {
      resolve({ code: 1, stdout: "" });
    }
  });
}

interface OpenCodeIsolationInput {
  launch: OpenCodeLaunchCommand;
  env: NodeJS.ProcessEnv;
  cwd: string;
  hostDir?: string;
  trustedUids?: readonly number[];
  content?: readonly unknown[];
  managedPolicyDir?: string;
  directMember?: boolean;
  isolatedReviewer?: boolean;
}

export async function verifyOpenCodeIsolation(input: OpenCodeIsolationInput): Promise<IsolationVerdict> {
  const sudo = isSudoLaunch(input.launch.command);
  if (sudo) {
    const wrapper = checkOpenCodeWrapper(input.launch, input.trustedUids, input.isolatedReviewer);
    if (!wrapper.ok) return wrapper;
  }
  const verdict = await checkOpenCodeConfiguration(input, sudo);
  if (!verdict.ok && input.isolatedReviewer) return { ok: false, reason: `${verdict.reason}; ${REVIEWER_DEPLOY}` };
  return verdict;
}

async function checkOpenCodeConfiguration(input: OpenCodeIsolationInput, sudo: boolean): Promise<IsolationVerdict> {
  const policyDir = input.managedPolicyDir ?? (process.platform === "linux" ? MANAGED_POLICY_DIR : undefined);
  if (policyDir === undefined) return { ok: false, reason: "OpenCode 2 requires the Linux /etc/opencode managed policy" };
  const policy = await checkOpenCodeManagedPolicy(policyDir, input.trustedUids ?? [0], sudo);
  if (!policy.ok) return policy;
  let content = input.content ?? [];
  if (input.env.OPENCODE_CONFIG_CONTENT) {
    try { content = [JSON.parse(input.env.OPENCODE_CONFIG_CONTENT)]; } catch { return { ok: false, reason: "the host's configuration content is not JSON" }; }
  }
  const direct = input.directMember && !sudo && input.hostDir;
  const trustedUids = direct ? [0, process.getuid!()] : input.trustedUids;
  if (direct) {
    const problem = privateDirectoryProblem(direct, process.getuid?.(), trustedUids);
    if (problem) return { ok: false, reason: problem };
  }
  const result = await runCheck(input.launch.command, [...input.launch.prefix, ...openCodeSecondArgs(["debug", "config"])], { env: input.env, cwd: input.cwd });
  if (result.code !== 0) return { ok: false, reason: "the configuration check did not run" };
  return openCodeConfigIsolation(result.stdout, {
    hostDir: input.hostDir, trustedUids, content,
    ...(direct ? { memberPolicyDir: policyDir } : {}),
  });
}

export type OpenCodeMemberEnv = Record<string, string> & { OPENCODE_CONFIG_DIR: string };
export type OpenCodeMemberBootstrap = Bootstrap & { openCodeMemberEnv?: OpenCodeMemberEnv };

export function removeOpenCodeMemberConfig(env?: OpenCodeMemberEnv) {
  if (!env) return;
  try { rmSync(env.OPENCODE_CONFIG_DIR, { recursive: true, force: true }); }
  catch (error) { process.emitWarning(`Could not remove the OpenCode member configuration directory: ${error}`); }
}

export function removeAbandonedOpenCodePreflights(sessions: string) {
  for (const session of readdirSync(sessions, { withFileTypes: true })) {
    if (!session.isDirectory() || !/^[a-f0-9-]{36}$/i.test(session.name)) continue;
    const parent = join(sessions, session.name);
    if (existsSync(join(parent, "meta.sealed"))) continue;
    try {
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        const pid = /^opencode-config-([1-9]\d{0,8})-[A-Za-z0-9]{6}$/.exec(entry.name)?.[1];
        if (!entry.isDirectory() || !pid) continue;
        try { process.kill(Number(pid), 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH" || existsSync(join(parent, "meta.sealed"))) continue;
          try { rmdirSync(join(parent, entry.name)); rmdirSync(parent); } catch {}
        }
      }
    } catch {}
  }
}

export async function prepareOpenCodeMemberIsolation(launch: OpenCodeLaunchCommand, cwd: string, parent: string, source = process.env): Promise<OpenCodeMemberEnv | undefined> {
  const base = openCodeCheckEnv(source);
  if (isSudoLaunch(launch.command)) {
    const verdict = await verifyOpenCodeIsolation({ launch, cwd, env: base, content: openCodeMemberContent(cwd) });
    if (!verdict.ok) throw new ContentError(`OpenCode 2 member refused: ${verdict.reason}`);
    return undefined;
  }
  const workspace = realpathSync(cwd);
  const instructions = /^[A-Za-z0-9_./-]+$/.test(workspace)
    ? ["AGENTS.md", "CLAUDE.md"].map(name => join(workspace, name)).filter(path => lstatSync(path, { throwIfNoEntry: false })?.isFile())
    : [];
  const created = mkdirSync(parent, { recursive: true, mode: 0o700 });
  let env: OpenCodeMemberEnv | undefined;
  try {
    const hostDir = mkdtempSync(join(realpathSync(parent), `opencode-config-${process.pid}-`));
    env = { ...base, ...openCodeIsolationEnv(hostDir),
      ...(instructions.length ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions }) } : {}),
    };
    chmodSync(hostDir, 0o700);
    const verdict = await verifyOpenCodeIsolation({ launch, cwd, env, hostDir, directMember: true });
    if (!verdict.ok) throw new ContentError(`OpenCode 2 member refused: ${verdict.reason}`);
    return env;
  } catch (error) {
    removeOpenCodeMemberConfig(env);
    if (created) {
      try { rmdirSync(parent); } catch {}
    }
    throw error;
  }
}
