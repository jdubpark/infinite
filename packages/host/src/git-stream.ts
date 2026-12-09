import { spawn, type ChildProcess } from "node:child_process";
import { COMMIT_ID } from "./outcome-hold.js";
import { isScopedPath } from "./goal-types.js";
import type { TeamCommand } from "./team-types.js";
import { commandScope, teamGitArgs, teamGitEnvironment } from "./team-workspace.js";
import { leaderExited, signalGroup, watchLeader } from "./process-group.js";

export type StreamRead = { state: "read"; bytes: Buffer } | { state: "too-large" } | { state: "failed" };
export type GitStreamRead =
  | { state: "read"; bytes: Buffer }
  | { state: "empty" }
  | { state: "missing" }
  | { state: "too-large" }
  | { state: "failed" };
export const BLOB_MAX_BYTES = 1_048_576, BLOB_READ_MS = 30_000, BLOB_RELEASE_MS = 1_000, BLOB_PATH_CHARS = 300;
const STDERR_MAX_BYTES = 4_096;
const MISSING_REF_FATAL = /^fatal:\s*(?:bad object\b|bad revision\b|ambiguous argument\b.*\bunknown revision\b|invalid object name\b|not a valid object name\b|could not parse object\b)/i;

function isMissingRefStderr(stderr: string, refs: readonly string[] | undefined): boolean {
  if (refs === undefined || refs.length === 0) return false;
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  let lastFatal: string | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (/^fatal:/i.test(lines[index]!)) {
      lastFatal = lines[index]!;
      break;
    }
  }
  return lastFatal !== undefined && MISSING_REF_FATAL.test(lastFatal) && refs.some(ref => lastFatal.includes(ref));
}

export function stopGroup(child: ChildProcess): boolean {
  return signalGroup(child, "SIGKILL") !== "refused";
}

export type GitStreamInput = {
  cwd: string; args: readonly string[]; prefix: TeamCommand | undefined; maxBytes: number; timeoutMs: number; signal: AbortSignal;
  stop: (child: ChildProcess) => boolean; releaseMs: number; env?: Record<string, string>;
  decided?: (read: GitStreamRead, stopped: boolean) => void;
  missingRefs?: readonly string[];
};

export async function readGitStream(input: GitStreamInput): Promise<GitStreamRead> {
  const { cwd, args, prefix, maxBytes, timeoutMs, signal, stop, releaseMs, env, decided: report, missingRefs } = input;
  if (signal.aborted) return { state: "failed" };
  const scope = commandScope.getStore();
  const ready = scope?.starting();
  if (ready) await ready;
  return new Promise(resolveRead => {
    let child: ChildProcess | undefined;
    try {
      if (signal.aborted) {
        resolveRead({ state: "failed" });
        return;
      }
      child = spawn(prefix?.command ?? "git", prefix ? [...prefix.args, "git", ...args] : args, { cwd, env: teamGitEnvironment(env), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch {
      resolveRead({ state: "failed" });
      return;
    } finally {
      scope?.started(child?.pid);
    }
    const leader = watchLeader(child);
    const chunks: Buffer[] = [];
    let stderrTail = Buffer.alloc(0);
    let total = 0, decided: GitStreamRead | undefined, resolved = false, timer: NodeJS.Timeout | undefined, release: NodeJS.Timeout | undefined;
    const finish = (read: GitStreamRead) => {
      if (resolved) return;
      resolved = true;
      resolveRead(read);
    };
    const clear = () => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const decide = (read: GitStreamRead) => {
      if (decided) return;
      decided = read;
      clear();
      child.stdout?.destroy();
      child.stderr?.destroy();
      const stopped = leaderExited(child) || stop(child);
      if (!stopped) {
        release = setTimeout(() => child.unref(), releaseMs);
        release.unref();
      }
      report?.(read, stopped);
    };
    const onAbort = () => decide({ state: "failed" });
    timer = setTimeout(() => decide({ state: "failed" }), timeoutMs);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout!.on("data", (chunk: Buffer) => {
      if (decided) return;
      total += chunk.length;
      if (total > maxBytes) { decide({ state: "too-large" }); return; }
      chunks.push(chunk);
    });
    child.stdout!.on("error", () => decide({ state: "failed" }));
    child.stderr!.on("data", (chunk: Buffer) => {
      if (decided || chunk.length === 0) return;
      if (chunk.length >= STDERR_MAX_BYTES) {
        stderrTail = Buffer.from(chunk.subarray(chunk.length - STDERR_MAX_BYTES));
        return;
      }
      const combined = Buffer.concat([stderrTail, chunk]);
      stderrTail = combined.length > STDERR_MAX_BYTES
        ? Buffer.from(combined.subarray(combined.length - STDERR_MAX_BYTES))
        : combined;
    });
    child.stderr!.on("error", () => decide({ state: "failed" }));
    child.once("error", () => {
      decide({ state: "failed" });
      clear();
      if (release) clearTimeout(release);
      finish(decided ?? { state: "failed" });
    });
    child.once("close", (exitCode, closeSignal) => {
      clear();
      if (release) clearTimeout(release);
      if (decided || leader.leftover) {
        finish(decided ?? { state: "failed" });
        return;
      }
      if (exitCode === 0 && closeSignal === null && child.stdout!.readableEnded) {
        finish(total === 0 ? { state: "empty" } : { state: "read", bytes: Buffer.concat(chunks) });
        return;
      }
      const stderr = stderrTail.toString("utf8");
      finish(exitCode === 128 && closeSignal === null && isMissingRefStderr(stderr, missingRefs) ? { state: "missing" } : { state: "failed" });
    });
    if (signal.aborted) onAbort();
  });
}

function toBlobRead(read: GitStreamRead): StreamRead {
  if (read.state === "empty") return { state: "read", bytes: Buffer.alloc(0) };
  if (read.state === "missing") return { state: "failed" };
  return read;
}

const REVISION_SYNTAX = /[\^~{}@]|-g[0-9A-Fa-f]+$/;

function checkedTarget(commit: string, path: string, what: string): void {
  if (!COMMIT_ID.test(commit)) throw new TypeError(`${what} needs a full commit id.`);
  if (!isScopedPath(path) || path === "." || path.length > BLOB_PATH_CHARS || /[\u0000-\u001f\u007f]/.test(path) || REVISION_SYNTAX.test(path)) throw new TypeError(`${what} needs one repository path.`);
}

export function blobArgs(commit: string, path: string): string[] {
  checkedTarget(commit, path, "A blob read");
  return ["cat-file", "blob", `${commit}:${path}`];
}

export const PIN_MAX_BYTES = 1_024;

export function pinEntryArgs(commit: string, path: string): string[] {
  checkedTarget(commit, path, "A pin lookup");
  return ["ls-tree", "-z", "--full-tree", commit, "--", path];
}

export type PinMode = "100644" | "100755";
export type PinLookup =
  | { state: "regular"; commit: string; path: string; mode: PinMode; blob: string }
  | { state: "missing" | "not-regular" | "unreadable" };

const PIN_HEADER = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64})$/;

export function parsePinEntry(bytes: Buffer, commit: string, path: string): PinLookup {
  if (bytes.length === 0) return { state: "missing" };
  if (bytes[bytes.length - 1] !== 0) return { state: "unreadable" };
  const records: Buffer[] = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] !== 0) continue;
    records.push(bytes.subarray(start, index));
    start = index + 1;
  }
  if (records.length !== 1) return { state: "missing" };
  const record = records[0]!;
  const tab = record.indexOf(9);
  if (tab < 0) return { state: "unreadable" };
  const header = PIN_HEADER.exec(record.subarray(0, tab).toString("latin1"));
  if (header === null) return { state: "unreadable" };
  if (!record.subarray(tab + 1).equals(Buffer.from(path, "utf8"))) return { state: "missing" };
  const [, mode, type, blob] = header as unknown as [string, string, string, string];
  if (mode === "100644" || mode === "100755") {
    return type === "blob" ? { state: "regular", commit, path, mode, blob } : { state: "unreadable" };
  }
  return { state: "not-regular" };
}

export type BlobReader = {
  read(cwd: string, commit: string, path: string, signal: AbortSignal): Promise<StreamRead>;
  pin(cwd: string, commit: string, path: string, signal: AbortSignal): Promise<PinLookup>;
  stalled(): number;
};

export function blobReader(
  prefix: () => TeamCommand | undefined,
  options: { timeoutMs?: number; stop?: (child: ChildProcess) => boolean; releaseMs?: number } = {},
): BlobReader {
  const { timeoutMs = BLOB_READ_MS, stop = stopGroup, releaseMs = BLOB_RELEASE_MS } = options;
  let stalled = 0;
  const stream = (cwd: string, build: () => string[], maxBytes: number, signal: AbortSignal): Promise<GitStreamRead> => {
    let args: string[];
    try {
      args = teamGitArgs(cwd, build());
    } catch {
      return Promise.resolve({ state: "failed" });
    }
    return new Promise(resolveRead => {
      let answered = false;
      const answer = (read: GitStreamRead) => {
        if (answered) return;
        answered = true;
        resolveRead(read);
      };
      const countedStop = (child: ChildProcess) => {
        const ended = stop(child);
        if (!ended) {
          stalled++;
          child.once("close", () => { stalled--; });
        }
        return ended;
      };
      let command: TeamCommand | undefined;
      try {
        command = prefix();
      } catch {
        answer({ state: "failed" });
        return;
      }
      readGitStream({ cwd, args, prefix: command, maxBytes, timeoutMs, signal, stop: countedStop, releaseMs, env: { GIT_NO_LAZY_FETCH: "1" }, decided: answer })
        .then(answer, () => answer({ state: "failed" }));
    });
  };
  return {
    read: async (cwd, commit, path, signal) => toBlobRead(await stream(cwd, () => blobArgs(commit, path), BLOB_MAX_BYTES, signal)),
    async pin(cwd, commit, path, signal) {
      const read = await stream(cwd, () => pinEntryArgs(commit, path), PIN_MAX_BYTES, signal);
      if (read.state === "read") return parsePinEntry(read.bytes, commit, path);
      return { state: read.state === "empty" || read.state === "missing" ? "missing" : "unreadable" };
    },
    stalled: () => stalled,
  };
}
