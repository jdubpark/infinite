import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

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

function namesPlugin(info: unknown): boolean {
  if (info === null || typeof info !== "object") return false;
  return ["plugins", "plugin"].some(key => {
    const value = (info as Record<string, unknown>)[key];
    return value !== undefined && !(Array.isArray(value) && value.length === 0);
  });
}

function rootOwnedChain(path: string, trustedUids: readonly number[]): string | undefined {
  let current = path;
  for (;;) {
    const stat = lstatSync(current);
    if (!trustedUids.includes(stat.uid)) return `${current} is owned by uid ${stat.uid}`;
    const sharedAncestor = current !== path && stat.isDirectory() && (stat.mode & 0o1000) !== 0;
    if ((stat.mode & 0o022) !== 0 && !sharedAncestor) return `${current} is writable by its group or others`;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function judgeEntry(entry: SourceEntry, hostDir: string | undefined, trustedUids: readonly number[], hostUid: number | undefined): string | undefined {
  if (entry.type !== "document" && entry.type !== "directory") return `an entry of unknown type ${JSON.stringify(entry.type)}`;
  if (namesPlugin(entry.info)) return "the configuration names a plugin";
  if (entry.path === undefined) return entry.type === "document" ? undefined : "a directory entry has no path";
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

export function openCodeConfigIsolation(stdout: string, options: { hostDir?: string; trustedUids?: readonly number[]; hostUid?: number } = {}): IsolationVerdict {
  const entries = parseOpenCodeConfigSources(stdout);
  if (!entries || entries.length === 0) return { ok: false, reason: "the configuration sources could not be read" };
  const trusted = options.trustedUids ?? [0];
  const hostUid = options.hostUid ?? process.getuid?.();
  for (const entry of entries) {
    const problem = judgeEntry(entry, options.hostDir, trusted, hostUid);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true };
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

const CACHE_MS = 30_000;
const verified = new Map<string, { at: number; verdict: Promise<IsolationVerdict> }>();

export async function verifyOpenCodeIsolation(input: { launch: OpenCodeLaunchCommand; env: NodeJS.ProcessEnv; cwd: string; hostDir?: string; trustedUids?: readonly number[] }): Promise<IsolationVerdict> {
  const key = JSON.stringify([input.launch, input.hostDir, input.cwd, Object.entries(input.env).sort()]);
  const cached = verified.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.verdict;
  const verdict = runCheck(input.launch.command, [...input.launch.prefix, ...openCodeSecondArgs(["debug", "config"])], { env: input.env, cwd: input.cwd }).then((result): IsolationVerdict =>
    result.code === 0 ? openCodeConfigIsolation(result.stdout, { hostDir: input.hostDir, trustedUids: input.trustedUids }) : { ok: false, reason: "the configuration check did not run" });
  verified.set(key, { at: Date.now(), verdict });
  const result = await verdict;
  if (!result.ok) verified.delete(key);
  return result;
}
