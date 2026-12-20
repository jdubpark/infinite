import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, lstatSync, realpathSync } from "node:fs";
import { chmod, copyFile, lstat, mkdtemp, readdir, rm, rmdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { EGRESS_ENVIRONMENT_NAMES } from "./egress.js";
import type { NanocodeReviewerConfig } from "./permission-agent-config.js";
import type { PermissionTurnFailure, StreamParser } from "./permission-reviewer.js";
import type { UsageTokens } from "./usage.js";

const description = z.strictObject({ version: z.literal(1), auth: z.literal("chatgpt"), tools: z.array(z.unknown()) });
const init = z.strictObject({ type: z.literal("init"), tools: z.tuple([]) });
const count = z.number().int().nonnegative();
const result = z.strictObject({
  type: z.literal("result"), text: z.string(), tool_calls: z.literal(0),
  usage: z.strictObject({ input_tokens: count, cached_input_tokens: count, output_tokens: count, reasoning_output_tokens: count }),
});

export function nanocodeEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { INFINITE_REVIEWER: "1" };
  for (const key of ["PATH", "LANG", "LC_ALL", ...EGRESS_ENVIRONMENT_NAMES]) {
    if (source[key]) env[key] = source[key];
  }
  return env;
}

function trustedDirectory(path: string, uid: number, rootOnly: boolean): boolean {
  if (realpathSync(dirname(path)) !== dirname(path)) return false;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (stat.uid !== 0 && (rootOnly || stat.uid !== uid))) return false;
    const sharedTemp = !rootOnly && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if ((stat.mode & 0o022) && !sharedTemp) return false;
    if (dir === dirname(dir)) return true;
  }
}

function reviewerBuild({ binaryPath, authFile, sha256 }: NanocodeReviewerConfig, rootOnly: boolean): string | undefined {
  try {
    const uid = process.getuid?.();
    if (uid === undefined || !/^[a-f0-9]{64}$/.test(sha256) || !isAbsolute(binaryPath) || !isAbsolute(authFile)) return;
    if (basename(authFile).toLowerCase() === "auth.json" || dirname(authFile).toLowerCase().split("/").includes(".codex")) return;
    if (!trustedDirectory(binaryPath, uid, rootOnly) || !trustedDirectory(authFile, uid, false)) return;
    const directory = dirname(authFile);
    if (directory === "/" || homedir() === directory || homedir().startsWith(directory + "/")) return;
    const parent = lstatSync(directory);
    const auth = lstatSync(authFile);
    if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o777) !== 0o700) return;
    if (!auth.isFile() || auth.uid !== uid || (auth.mode & 0o777) !== 0o600 || auth.nlink !== 1 || !auth.size) return;
    const binary = lstatSync(binaryPath, { bigint: true });
    if (!binary.isFile() || (binary.uid !== 0n && (rootOnly || binary.uid !== BigInt(uid))) || (binary.mode & 0o6022n)) return;
    accessSync(binaryPath, constants.X_OK);
    return [binaryPath, binary.dev, binary.ino, binary.size, binary.ctimeNs, binary.mtimeNs].join(":");
  } catch {
    return;
  }
}

type ProbeFailure = "unsupported" | "tools-offered";
export interface ReviewerExecutable {
  command: string;
  current(): boolean;
  release(): Promise<void>;
}

function hostIsRunning(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function sweepReviewerCopies(config: NanocodeReviewerConfig) {
  const parent = dirname(config.authFile);
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const match = /^\.reviewer-(?:([1-9]\d*)-)?[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match || (match[1] && hostIsRunning(Number(match[1])))) continue;
    const directory = join(parent, entry.name);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) continue;
      const entries = await readdir(directory, { withFileTypes: true });
      if (entries.length === 1 && entries[0].isFile() && /^[a-f0-9]{64}$/.test(entries[0].name)) {
        const copy = join(directory, entries[0].name);
        if (copy === config.binaryPath) continue;
        await unlink(copy);
      } else if (entries.length) continue;
      await rmdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function verifiedExecutable(config: NanocodeReviewerConfig, rootOnly: boolean, build: string): Promise<ReviewerExecutable> {
  let directory: string | undefined;
  const release = async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  };
  try {
    let command = config.binaryPath;
    if (!rootOnly) {
      directory = await mkdtemp(join(dirname(config.authFile), `.reviewer-${process.pid}-`));
      command = join(directory, config.sha256);
      await copyFile(config.binaryPath, command, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      await chmod(command, 0o500);
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(command)) hash.update(chunk);
    const current = () => reviewerBuild(config, rootOnly) === build;
    if (hash.digest("hex") !== config.sha256 || !current()) throw new Error("Reviewer build changed");
    return { command, current, release };
  } catch (error) {
    await release();
    throw error;
  }
}

async function describe(config: NanocodeReviewerConfig, rootOnly: boolean, build: string, workRoot: string): Promise<ProbeFailure | undefined> {
  const executable = await verifiedExecutable(config, rootOnly, build);
  try {
    const cwd = await mkdtemp(join(workRoot, "infinite-permission-probe-"));
    try {
      const { stdout } = await promisify(execFile)(executable.command, ["--describe"], {
        cwd, env: nanocodeEnvironment({ PATH: process.env.PATH }), encoding: "utf8",
        timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 4096,
      });
      const parsed = description.safeParse(JSON.parse(stdout));
      if (!parsed.success || !executable.current()) return "unsupported";
      return parsed.data.tools.length ? "tools-offered" : undefined;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  } finally {
    await executable.release();
  }
}

export function nanocodeProbe(config: NanocodeReviewerConfig | undefined, rootOnly: boolean, workRoot = tmpdir()) {
  let cached: { build: string; failure?: ProbeFailure; checkedAt: number } | undefined;
  let pending: Promise<void> | undefined;
  let rejected = false;
  const prepare = (): Promise<void> => {
    if (!config || rejected) return Promise.resolve();
    if (pending) return pending;
    const build = reviewerBuild(config, rootOnly);
    if (build && cached?.build === build && (!cached.failure || Date.now() - cached.checkedAt < 10_000)) return Promise.resolve();
    cached = undefined;
    if (!build) return Promise.resolve();
    pending = sweepReviewerCopies(config)
      .then(() => describe(config, rootOnly, build, workRoot))
      .catch(() => "unsupported" as const)
      .then(failure => {
        if (failure === "tools-offered") rejected = true;
        if (reviewerBuild(config, rootOnly) === build) cached = { build, failure, checkedAt: Date.now() };
      })
      .finally(() => { pending = undefined; });
    return pending;
  };
  return {
    prepare,
    supports: (sha256: string) => !rejected && !!cached && !cached.failure && sha256 === config?.sha256,
    reject: () => { rejected = true; },
    async acquire(): Promise<ReviewerExecutable | ProbeFailure> {
      await prepare();
      if (cached?.failure) return cached.failure;
      if (!config || !cached || rejected) return "unsupported";
      try {
        const executable = await verifiedExecutable(config, rootOnly, cached.build);
        return {
          ...executable,
          current() {
            if (rejected) return false;
            if (executable.current()) return true;
            cached = undefined;
            return false;
          },
        };
      } catch {
        cached = undefined;
        return "unsupported";
      }
    },
  };
}

export function strictReviewerSchema(schema: Record<string, unknown>) {
  const required = new Set(schema.required as string[]);
  const fields = Object.entries(schema.properties as Record<string, unknown>);
  return {
    ...schema,
    required: fields.map(([key]) => key),
    properties: Object.fromEntries(fields.map(([key, field]) =>
      [key, required.has(key) ? field : { anyOf: [field, { type: "null" }] }])),
  };
}

export function nanocodeParser(model: string, jsonReport: (text: string) => unknown, reject: () => void): StreamParser {
  let initialized = false;
  let failure: PermissionTurnFailure | undefined;
  let tokens: UsageTokens | undefined;
  let output: unknown;
  const stop = (reason: PermissionTurnFailure) => {
    if (reason === "tools-offered" || reason === "tool-used") reject();
    failure = reason;
    return "stop" as const;
  };
  return {
    line(line) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(line); } catch { return stop("provider-error"); }
      if (!event || typeof event !== "object") return stop("provider-error");
      if ((Array.isArray(event.tools) && event.tools.length) || event.type === "tools_offered" || event.type === "tools-offered") return stop("tools-offered");
      if ((typeof event.type === "string" && /^tool/.test(event.type)) || (typeof event.tool_calls === "number" && event.tool_calls > 0)) return stop("tool-used");
      if (event.type === "provider_error") return stop("provider-error");
      if (!initialized) {
        if (!init.safeParse(event).success) return stop("provider-error");
        initialized = true;
        return "continue";
      }
      const parsed = result.safeParse(event);
      if (!parsed.success || tokens) return stop("provider-error");
      const { input_tokens: input, cached_input_tokens: cached, output_tokens: total, reasoning_output_tokens: reasoning } = parsed.data.usage;
      if (cached > input || reasoning > total) return stop("provider-error");
      tokens = { input: input - cached, output: total - reasoning, cacheRead: cached, cacheWrite: 0, reasoning };
      output = jsonReport(parsed.data.text);
      if (output === undefined) return stop("no-report");
      return "continue";
    },
    result() {
      if (failure) return { ok: false, failure };
      return tokens ? { ok: true, output } : { ok: false, failure: "no-report" };
    },
    usage: () => tokens && { model, tokens },
  };
}

export function reviewerPathFacts(config: NanocodeReviewerConfig | undefined): { reviewerBinary?: string; reviewerAuthDir?: string } {
  return config ? { reviewerBinary: config.binaryPath, reviewerAuthDir: dirname(config.authFile) } : {};
}
