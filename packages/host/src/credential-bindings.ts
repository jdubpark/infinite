import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AMBIENT_PROVIDER_HOME_ENV_VARS,
  FORBIDDEN_API_KEY_ENV_VARS,
  isForbiddenSubscriptionEnvKey,
} from "./wave-p0-types.js";
import type { Config } from "./types.js";
import { ProviderAccountError, type ResolvedProviderLaunch } from "./provider-accounts.js";

const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

const BOUND_PROVIDER_HOME_VARS = new Set<string>([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "ANTIGRAVITY_DATA_DIR",
  "OPENCODE_DATA_DIR",
]);

const FORBIDDEN_API_KEY_SET = new Set<string>(FORBIDDEN_API_KEY_ENV_VARS.map(name => name.toUpperCase()));
const AMBIENT_PROVIDER_HOME_SET = new Set<string>(AMBIENT_PROVIDER_HOME_ENV_VARS.map(name => name.toUpperCase()));

function canonicalExistingOrAncestor(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    let cursor = resolved;
    const suffixes: string[] = [];
    for (;;) {
      const parent = dirname(cursor);
      if (parent === cursor) return resolved;
      suffixes.unshift(basename(cursor));
      cursor = parent;
      try {
        return join(realpathSync(cursor), ...suffixes);
      } catch {}
    }
  }
}

function isWithinDirectory(candidateReal: string, directoryPath: string): boolean {
  const baseReal = canonicalExistingOrAncestor(directoryPath);
  const rel = relative(baseReal, candidateReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateAuthFile(
  config: Pick<Config, "stateDir" | "projects" | "runDir" | "socketDir" | "teams">,
  authFile: string,
): Buffer {
  if (!isAbsolute(authFile)) {
    throw new ProviderAccountError(400, "invalid-auth-file", "Credential authFile must be an absolute path");
  }
  let info;
  try {
    info = lstatSync(authFile);
  } catch {
    throw new ProviderAccountError(400, "invalid-auth-file", `Credential authFile "${authFile}" does not exist`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ProviderAccountError(400, "invalid-auth-file", `Credential authFile "${authFile}" must be a regular file`);
  }
  if ((info.mode & 0o777) !== 0o600) {
    throw new ProviderAccountError(400, "invalid-auth-file", `Credential authFile "${authFile}" must have mode 0600`);
  }
  const actual = realpathSync(authFile);
  const forbiddenDirectories = [
    ...config.projects.flatMap(project => [project.path, project.teamworkDir]),
    config.teams?.workspaceDir,
    config.runDir,
    config.socketDir,
    join(config.stateDir, "provider-homes"),
    join(config.stateDir, "provider-continuations"),
  ].filter((value): value is string => Boolean(value));

  for (const directory of forbiddenDirectories) {
    if (isWithinDirectory(actual, directory)) {
      throw new ProviderAccountError(
        400,
        "invalid-auth-file",
        `Credential authFile "${authFile}" must reside outside project workspaces and runtime directories`,
      );
    }
  }
  return readFileSync(authFile);
}

function ensurePrivateDirectory(dirPath: string): void {
  try {
    const info = lstatSync(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ProviderAccountError(400, "invalid-provider-home", `Provider directory "${dirPath}" must be a real directory`);
    }
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ProviderAccountError(500, "provider-home-error", `Unable to inspect provider directory "${dirPath}"`);
    }
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  chmodSync(dirPath, 0o700);
}

function ensurePrivateRegularFile(filePath: string): void {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new ProviderAccountError(400, "invalid-provider-home", `Continuation history file "${filePath}" must be a regular file`);
    }
    chmodSync(filePath, 0o600);
    return;
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ProviderAccountError(500, "provider-home-error", `Unable to inspect continuation file "${filePath}"`);
    }
  }
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(filePath, "wx", 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  chmodSync(filePath, 0o600);
}

function writePrivateFileAtomic(destPath: string, bytes: Buffer): void {
  try {
    const existing = lstatSync(destPath);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw new ProviderAccountError(409, "invalid-auth-target", `Target credential path "${destPath}" must not be a symlink or directory`);
    }
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const temporary = `${destPath}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      let offset = 0;
      while (offset < bytes.length) {
        offset += writeSync(fd, bytes, offset);
      }
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, destPath);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {}
    throw error;
  }
  chmodSync(destPath, 0o600);
}

function ensureShadowSymlink(linkPath: string, targetPath: string): void {
  try {
    const info = lstatSync(linkPath);
    if (!info.isSymbolicLink()) {
      throw new ProviderAccountError(
        409,
        "shadow-link-conflict",
        `Codex shadow home entry "${linkPath}" already exists and is not a symlink`,
      );
    }
    const currentTarget = readlinkSync(linkPath);
    if (currentTarget === targetPath) return;
    try {
      if (realpathSync(linkPath) === realpathSync(targetPath)) return;
    } catch {}
    unlinkSync(linkPath);
  } catch (error) {
    if (error instanceof ProviderAccountError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  try {
    symlinkSync(targetPath, linkPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = lstatSync(linkPath);
    if (!info.isSymbolicLink() || readlinkSync(linkPath) !== targetPath) {
      throw new ProviderAccountError(
        409,
        "shadow-link-conflict",
        `Codex shadow home entry "${linkPath}" could not be linked to "${targetPath}"`,
      );
    }
  }
}

export function prepareProviderLaunchEnv(
  config: Pick<Config, "stateDir" | "projects" | "runDir" | "socketDir" | "teams">,
  selection: ResolvedProviderLaunch,
): { env: Record<string, string>; bindingVersion: number } {
  const { account, continuation, provider, bindingVersion } = selection;
  const env: Record<string, string> = {};
  const authBytes = account.authFile ? validateAuthFile(config, account.authFile) : undefined;

  if (provider === "claude") {
    const dir = account.homeDir ?? join(config.stateDir, "provider-homes", "claude", account.id);
    ensurePrivateDirectory(dir);
    env.CLAUDE_CONFIG_DIR = dir;
  } else if (provider === "antigravity") {
    const dir = account.homeDir ?? join(config.stateDir, "provider-homes", "antigravity", account.id);
    ensurePrivateDirectory(dir);
    env.ANTIGRAVITY_DATA_DIR = dir;
  } else if (provider === "opencode") {
    const dir = account.homeDir ?? join(config.stateDir, "provider-homes", "opencode", account.id);
    ensurePrivateDirectory(dir);
    env.OPENCODE_DATA_DIR = dir;
  } else if (provider === "codex") {
    const mode = account.codexHomeMode ?? continuation.codexHomeMode ?? "isolated";
    if (mode === "shadow") {
      if (!authBytes) {
        throw new ProviderAccountError(
          400,
          "missing-auth-file",
          `Codex shadow account "${account.id}" requires an authFile credential binding`,
        );
      }
      const continuationRoot = continuation.rootDir;
      ensurePrivateDirectory(continuationRoot);
      const sessionsDir = join(continuationRoot, "sessions");
      const archivedSessionsDir = join(continuationRoot, "archived_sessions");
      const historyFile = join(continuationRoot, "history.jsonl");
      ensurePrivateDirectory(sessionsDir);
      ensurePrivateDirectory(archivedSessionsDir);
      ensurePrivateRegularFile(historyFile);

      const shadowHome = account.homeDir ?? join(config.stateDir, "provider-homes", "codex-shadow", `${account.id}-v${bindingVersion}`);
      ensurePrivateDirectory(shadowHome);
      writePrivateFileAtomic(join(shadowHome, "auth.json"), authBytes);
      ensureShadowSymlink(join(shadowHome, "sessions"), sessionsDir);
      ensureShadowSymlink(join(shadowHome, "archived_sessions"), archivedSessionsDir);
      ensureShadowSymlink(join(shadowHome, "history.jsonl"), historyFile);
      env.CODEX_HOME = shadowHome;
    } else {
      const codexHome = account.homeDir ?? join(config.stateDir, "provider-homes", "codex", account.id);
      ensurePrivateDirectory(codexHome);
      if (authBytes) {
        writePrivateFileAtomic(join(codexHome, "auth.json"), authBytes);
      }
      env.CODEX_HOME = codexHome;
    }
  } else if (account.homeDir) {
    ensurePrivateDirectory(account.homeDir);
  }

  if (account.env) {
    for (const [key, value] of Object.entries(account.env)) {
      if (isForbiddenSubscriptionEnvKey(key)) {
        throw new ProviderAccountError(
          400,
          "forbidden-subscription-env",
          `Subscription account "${account.id}" cannot configure forbidden environment variable "${key}"`,
        );
      }
      env[key] = value;
    }
  }

  return { env, bindingVersion };
}

function isAmbientForbiddenKey(key: string): boolean {
  const upper = key.toUpperCase();
  return FORBIDDEN_API_KEY_SET.has(upper) || AMBIENT_PROVIDER_HOME_SET.has(upper) || isForbiddenSubscriptionEnvKey(key);
}

export function buildWorkerLaunchEnv(input: {
  baseEnv: NodeJS.ProcessEnv;
  openCodeMemberEnv?: Record<string, string>;
  providerAccountEnv?: Record<string, string>;
}): Record<string, string> {
  const env: Record<string, string> = {};

  if (input.openCodeMemberEnv) {
    for (const [key, value] of Object.entries(input.openCodeMemberEnv)) {
      if (typeof value !== "string") continue;
      const upper = key.toUpperCase();
      if (upper === "OPENCODE_CONFIG_DIR") {
        env[key] = value;
        continue;
      }
      if (isAmbientForbiddenKey(key)) continue;
      env[key] = value;
    }
  } else {
    for (const key of SAFE_BASE_ENV_KEYS) {
      if (isAmbientForbiddenKey(key)) continue;
      const value = input.baseEnv[key];
      if (value) env[key] = value;
    }
  }

  if (input.providerAccountEnv) {
    for (const [key, value] of Object.entries(input.providerAccountEnv)) {
      if (typeof value !== "string") continue;
      const upper = key.toUpperCase();
      if (BOUND_PROVIDER_HOME_VARS.has(upper)) {
        env[key] = value;
        continue;
      }
      if (isAmbientForbiddenKey(key)) continue;
      env[key] = value;
    }
  }

  return env;
}
