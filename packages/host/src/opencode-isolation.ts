import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export interface OpenCodeLaunchCommand { command: string; prefix: readonly string[] }

export type IsolationVerdict = { ok: true } | { ok: false; reason: string };

export function openCodeSecondArgs(command: readonly string[], rest: readonly string[] = []): string[] {
  return [...command, "--standalone", ...rest.filter(arg => arg !== "--standalone")];
}

export function openCodeIsolationEnv(configDir: string): Record<string, string> {
  return { OPENCODE_CONFIG_DIR: configDir, OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_CLAUDE_CODE: "1" };
}

export function createOpenCodeConfigDir(parent: string): string {
  const directory = join(parent, "opencode-config");
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  return directory;
}

const CHECK_ENV_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

export function openCodeCheckEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of CHECK_ENV_NAMES) if (source[name]) env[name] = source[name];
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

function judgeEntry(entry: SourceEntry, hostDir: string | undefined, trustedUids: readonly number[], hostUid: number | undefined): string | undefined {
  if (entry.type !== "document" && entry.type !== "directory") return `an entry of unknown type ${JSON.stringify(entry.type)}`;
  if (entry.path === undefined) return undefined;
  if (typeof entry.path !== "string") return "an entry has a path that is not text";
  try {
    const real = realpathSync(entry.path);
    if (hostDir !== undefined && real === realpathSync(hostDir)) {
      const stat = lstatSync(real);
      if (!stat.isDirectory() || stat.uid !== hostUid || (stat.mode & 0o077) !== 0) return "the host's configuration directory is not private to the host";
      return readdirSync(real).length === 0 ? undefined : "the host's configuration directory is not empty";
    }
    const problem = rootOwnedChain(real, trustedUids);
    return problem ? `${entry.path}: ${problem}` : undefined;
  } catch {
    return `${entry.path} cannot be inspected`;
  }
}

export interface IsolationOptions { hostDir?: string; trustedUids?: readonly number[]; hostUid?: number; content?: readonly unknown[] }

export function openCodeConfigIsolation(stdout: string, options: IsolationOptions = {}): IsolationVerdict {
  const entries = parseOpenCodeConfigSources(stdout);
  if (!entries || entries.length === 0) return { ok: false, reason: "the configuration sources could not be read" };
  const trusted = options.trustedUids ?? [0];
  const hostUid = options.hostUid ?? process.getuid?.();
  let pathless = 0;
  for (const entry of entries) {
    const problem = judgeEntry(entry, options.hostDir, trusted, hostUid);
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

export function checkOpenCodeWrapper(launch: OpenCodeLaunchCommand, trustedUids: readonly number[] = [0]): IsolationVerdict {
  const executable = launch.prefix.at(-1);
  if (!executable) return { ok: false, reason: `the sudo launch names no executable; ${DEPLOY}` };
  try {
    const real = realpathSync(executable);
    const chain = rootOwnedChain(real, trustedUids);
    if (chain) return { ok: false, reason: `${executable}: ${chain}; ${DEPLOY}` };
    const match = WRAPPER_EXPORT.exec(readFileSync(real, "utf8"));
    if (!match) return { ok: false, reason: `${executable} does not set the OpenCode isolation variables; ${DEPLOY}` };
    const directory = realpathSync(match[1]);
    const problem = rootOwnedChain(directory, trustedUids);
    if (problem) return { ok: false, reason: `${match[1]}: ${problem}; ${DEPLOY}` };
    if (!lstatSync(directory).isDirectory() || readdirSync(directory).length > 0) return { ok: false, reason: `${match[1]} is not an empty directory; ${DEPLOY}` };
    return { ok: true };
  } catch {
    return { ok: false, reason: `the OpenCode wrapper or its configuration directory cannot be inspected; ${DEPLOY}` };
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

export async function verifyOpenCodeIsolation(input: { launch: OpenCodeLaunchCommand; env: NodeJS.ProcessEnv; cwd: string; hostDir?: string; trustedUids?: readonly number[]; content?: readonly unknown[]; managedPolicyDir?: string }): Promise<IsolationVerdict> {
  const sudo = /(^|\/)sudo$/.test(input.launch.command);
  if (sudo) {
    const wrapper = checkOpenCodeWrapper(input.launch, input.trustedUids);
    if (!wrapper.ok) return wrapper;
  }
  const policyDir = input.managedPolicyDir ?? (process.platform === "linux" ? MANAGED_POLICY_DIR : undefined);
  if (policyDir === undefined) return { ok: false, reason: "OpenCode 2 requires the Linux /etc/opencode managed policy" };
  const policy = await checkOpenCodeManagedPolicy(policyDir, input.trustedUids ?? [0], sudo);
  if (!policy.ok) return policy;
  let content = input.content ?? [];
  if (input.env.OPENCODE_CONFIG_CONTENT) {
    try { content = [JSON.parse(input.env.OPENCODE_CONFIG_CONTENT)]; } catch { return { ok: false, reason: "the host's configuration content is not JSON" }; }
  }
  const result = await runCheck(input.launch.command, [...input.launch.prefix, ...openCodeSecondArgs(["debug", "config"])], { env: input.env, cwd: input.cwd });
  return result.code === 0 ? openCodeConfigIsolation(result.stdout, { hostDir: input.hostDir, trustedUids: input.trustedUids, content }) : { ok: false, reason: "the configuration check did not run" };
}
