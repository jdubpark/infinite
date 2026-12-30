import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import type { OutEvent, OutRecord } from "./link-protocol.js";
import { failedStart, type RunnerActions, type RunnerStore } from "./runner-store.js";
import type { Sandbox } from "./sandbox.js";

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

interface LaunchStats {
  lstat(path: string): Pick<Stats, "uid" | "mode" | "isDirectory">;
  fstat(fd: number): Pick<Stats, "uid" | "mode" | "isFile">;
}
const stats: LaunchStats = { lstat: lstatSync, fstat: fstatSync };

function checkParents(path: string, uid: number, fs: LaunchStats) {
  if (uid !== 0) return;
  const parents: string[] = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    parents.push(parent);
    if (parent === dirname(parent)) break;
  }
  for (const parent of parents.reverse()) {
    const info = fs.lstat(parent);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) {
      throw new LaunchError("Expected root-controlled Sprite runner parents");
    }
  }
}

export function privateDirectory(path: string, uid: number, create = false, fs = stats) {
  const dir = resolve(path);
  checkParents(dir, uid, fs);
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
  const info = fs.lstat(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) {
    throw new LaunchError("Expected a private Sprite runner directory");
  }
  return dir;
}

export function readLaunch(path: string, uid: number, fs = stats): unknown {
  const file = resolve(path);
  checkParents(file, uid, fs);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fs.fstat(fd);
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
  store: RunnerStore, argv: string[], sandbox: Pick<Sandbox, "lockdown"> | undefined,
  spawn: (argv: string[], deadline: number) => ReturnType<RunnerActions["start"]>,
): Promise<RunnerActions["start"]> {
  const protect = async (deadline: number, boot: boolean) => {
    if (!sandbox) return true;
    try {
      await sandbox.lockdown(deadline, boot ? "fork" : "normal");
      remaining(deadline);
      return true;
    } catch { return false; }
  };
  const start = async (command: string[], boot = false) => {
    const deadline = performance.now() + 10_000;
    if (!await protect(deadline, boot)) return failedStart("Sandbox lockdown failed");
    return spawn(command, deadline);
  };
  if (!store.lastOut) await store.start(argv, command => start(command, true));
  else if (!store.pendingExpiry && !await protect(performance.now() + 10_000, true)) store.append(failedStart("Sandbox lockdown failed"));
  return start;
}

export function providerEvents(store: RunnerStore) {
  const pending: OutEvent[] = [];
  let send: ((record: OutRecord) => void) | undefined;
  return {
    emit(event: OutEvent) {
      if (send) send(store.append(event));
      else pending.push(event);
    },
    bind(publish: (record: OutRecord) => void) {
      send = publish;
      for (const event of pending) publish(store.append(event));
      pending.length = 0;
    },
  };
}

export function watchSandbox(
  sandbox: Pick<Sandbox, "intact" | "lockdown">,
  enqueue: (work: () => Promise<void>) => Promise<void>,
  detach: () => void,
  emit: (event: OutEvent) => void,
  intervalMs = 5000,
  controller?: { paused: boolean },
) {
  let pending = false;
  const check = async () => {
    if (controller?.paused) return;
    const intact = await sandbox.intact().catch(() => false);
    if (intact || controller?.paused) return;
    detach();
    await sandbox.lockdown(performance.now() + 10_000).catch(() => {});
    if (controller?.paused) return;
    if (intact === false) emit(failedStart("Sandbox changed"));
  };
  const timer = setInterval(() => {
    if (pending || controller?.paused) return;
    pending = true;
    void Promise.resolve().then(() => enqueue(check)).catch(() => {
      console.error("Sprite sandbox watchdog failed");
    }).finally(() => { pending = false; });
  }, intervalMs);
  timer.unref?.();
  return timer;
}
