import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { failedStart, type RunnerActions, type RunnerStore } from "./runner-store.js";
import type { lockdown } from "./sandbox.js";

interface Account {
  uid: number;
  gid: number;
  name: string;
  home: string;
}

export class LaunchError extends Error {}

export function providerAccount(uid: number, launch: { user?: Account; testOwnAccount?: true }) {
  if (uid === 0) {
    if (!launch.user || launch.testOwnAccount) throw new LaunchError("Root requires a separate Sprite provider account");
    return launch.user;
  }
  if (launch.user) throw new LaunchError("Sprite provider account requires a root runner");
  if (!launch.testOwnAccount) throw new LaunchError("Expected explicit test account opt-in");
  return undefined;
}

function checkParents(path: string, uid: number) {
  if (uid !== 0) return;
  const parents: string[] = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    parents.push(parent);
    if (parent === dirname(parent)) break;
  }
  for (const parent of parents.reverse()) {
    const info = lstatSync(parent);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) {
      throw new LaunchError("Expected root-controlled Sprite runner parents");
    }
  }
}

export function privateDirectory(path: string, uid: number, create = false) {
  const dir = resolve(path);
  checkParents(dir, uid);
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) {
    throw new LaunchError("Expected a private Sprite runner directory");
  }
  return dir;
}

export function readLaunch(path: string, uid: number): unknown {
  const file = resolve(path);
  checkParents(file, uid);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077)) {
      throw new LaunchError("Expected a private Sprite launch file");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

export function providerCommand(user: Account | undefined, cwd: string, argv: string[]) {
  return {
    file: "/bin/sh", args: ["-c", 'cd -P -- "$0" && exec "$@"', cwd, ...argv],
    options: { cwd: "/", ...(user ? { uid: user.uid, gid: user.gid } : {}) },
  };
}

export function remaining(deadline: number) {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) throw new LaunchError("Sprite provider start timed out");
  return timeout;
}

export async function bootProvider(
  store: RunnerStore, argv: string[], user: Account | undefined, secure: typeof lockdown,
  spawn: (argv: string[], deadline: number) => ReturnType<RunnerActions["start"]>,
): Promise<RunnerActions["start"]> {
  const protect = async (deadline: number) => {
    if (!user) return true;
    try {
      await secure({ uid: user.uid, gid: user.gid }, deadline);
      remaining(deadline);
      return true;
    } catch { return false; }
  };
  const start = async (command: string[]) => {
    const deadline = performance.now() + 10_000;
    if (!await protect(deadline)) return failedStart("Sandbox lockdown failed");
    return spawn(command, deadline);
  };
  if (!store.lastOut) await store.start(argv, start);
  else if (!await protect(performance.now() + 10_000)) store.append(failedStart("Sandbox lockdown failed"));
  return start;
}
