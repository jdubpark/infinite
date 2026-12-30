import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { spawn, type IPty } from "node-pty";
import { z } from "zod";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { GuestWatchdog, type WatchdogClock, type WatchdogExpiryEvent } from "./guest-watchdog.js";
import { gatewaysSchema } from "./launch-spec.js";
import { argvSchema, launchWatchdogSchema, PING_MS, SILENCE_MS, terminalSize, type ExitRecord, type OutEvent } from "./link-protocol.js";
import {
  bootProvider, LaunchError, privateDirectory, providerAccount, providerCommand, providerEvents, readLaunch, remaining, watchSandbox,
} from "./runner-account.js";
import { serveHooks } from "./runner-hooks.js";
import { attach, claimRunner, serveLink } from "./runner-link.js";
import { replacePrivateFile, RunnerStore, type PendingWatchdogExpiry, type RunnerActions } from "./runner-store.js";
import { Sandbox } from "./sandbox.js";

const folder = z.string().refine(path => isAbsolute(path) && !path.includes("\0"));
const accountId = z.int().positive().max(0x7fffffff);
const launchSchema = z.strictObject({
  argv: argvSchema,
  cwd: folder,
  scratch: folder.optional(),
  user: z.strictObject({
    uid: accountId, gid: accountId, home: folder, name: z.string().min(1).refine(name => !name.includes("\0")),
  }).optional(),
  testOwnAccount: z.literal(true).optional(),
  gateways: gatewaysSchema.optional(),
  provider: z.enum(["claude", "antigravity", "codex"]).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().refine(value => !value.includes("\0"))),
  ...terminalSize,
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/).optional(),
  hookWaitMs: z.int().min(1).max(5000).default(5000),
  silenceMs: z.int().min(2 * PING_MS).max(0x7fffffff).default(SILENCE_MS),
  watchdog: launchWatchdogSchema.optional(),
});

type RunChild = (file: string, args: string[]) => Promise<void>;
export type Finish = (pty: IPty, env: Record<string, string>, run: RunChild) => Promise<Pick<ExitRecord, "tailComplete" | "drain">>;
const execute = promisify(execFile);

interface ActiveExpiry {
  info: WatchdogExpiryEvent;
  recordInfo: PendingWatchdogExpiry;
  forcedKill: boolean;
  drainGraceMs: number;
  onProcessExit: () => void;
  done: (result: { confirmed: boolean; pendingExit?: OutEvent }) => void;
}

export interface ServeOptions {
  tracer?: ConformanceTracer;
  spriteName?: string;
  sessionId?: string;
  clock?: WatchdogClock;
  watchdogIntervalMs?: number;
  wakeReconnectGraceMs?: number;
  containmentRetryMs?: number;
  sandbox?: Sandbox;
}

async function trustClaude(cwd: string, env: Record<string, string>, run: RunChild) {
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("Claude requires a Sprite home");
  const source = import.meta.url.endsWith(".ts");
  const cli = fileURLToPath(new URL(source ? "../workspace-trust.ts" : "../workspace-trust.js", import.meta.url));
  const loader = source ? ["--import", import.meta.resolve("tsx")] : [];
  env.INFINITE_TRUSTED_WORKSPACE = cwd;
  await run(process.execPath, [...loader, cli, "claude"]);
}

async function runGuestDrain(run: RunChild): Promise<void> {
  const source = import.meta.url.endsWith(".ts");
  const relay = fileURLToPath(new URL(source ? "../hook-relay.ts" : "../hook-relay.js", import.meta.url));
  const loader = source ? ["--import", import.meta.resolve("tsx")] : [];
  await run(process.execPath, [...loader, relay, "drain"]);
}

async function requireExecutable(command: string, path: string | undefined, run: RunChild) {
  const candidates = command.includes("/") ? [command]
    : (path ?? "/usr/bin:/bin").split(delimiter).map(dir => dir ? dir + "/" + command : command);
  const check = 'for file in "$@"; do [ -f "$file" ] && [ -x "$file" ] && exit 0; done; exit 1';
  await run("/bin/sh", ["-c", check, "sh", ...candidates]);
}

export async function serve(
  directory: string,
  file: string,
  finish?: Finish,
  options: ServeOptions = {},
): Promise<void> {
  const uid = process.geteuid!();
  const dir = privateDirectory(directory, uid, true);
  const launch = launchSchema.parse(readLaunch(file, uid));
  const user = providerAccount(uid, launch);
  const { cwd } = launch;
  const path = await claimRunner(dir);
  const tracer = options.tracer ?? NOOP_TRACER;
  const spriteName = options.spriteName ?? "sprite";
  const store = new RunnerStore(dir, {
    initialWatchdog: launch.watchdog,
    tracer,
    spriteName,
    sessionId: options.sessionId,
  });
  const token = launch.hookToken ?? randomBytes(32).toString("hex");
  replacePrivateFile(join(dir, "hook.token"), token);
  let watchdog: GuestWatchdog | undefined;
  const hooks = await serveHooks(token, launch.hookWaitMs, launch.gateways, undefined, {
    onActivity: () => watchdog?.noteActivity(),
  });
  const env: Record<string, string> = {
    ...launch.env, ...hooks.gatewayEnv, TERM: "xterm-256color", INFINITE_HOOK_URL: hooks.url, INFINITE_HOOK_TOKEN: token,
  };
  if (user) {
    env.HOME = user.home;
    env.USER = env.LOGNAME = user.name;
  }
  if (launch.scratch) env.TMPDIR = launch.scratch;
  const childRunner = (deadline: number): RunChild => async (file, args) => {
    const child = providerCommand(user, cwd, [file, ...args]);
    await execute(child.file, child.args, { ...child.options, env, timeout: remaining(deadline), killSignal: "SIGKILL" });
  };
  let provider: IPty | undefined;
  let activeOutput: { dispose(): void } | undefined;
  let finishing = false;
  let activeExpiry: ActiveExpiry | undefined;
  let sandboxTimer: NodeJS.Timeout | undefined;
  let containmentTimer: NodeJS.Timeout | undefined;
  let containmentBusy = false;
  const sandbox = options.sandbox ?? (user && new Sandbox(user));
  const events = providerEvents(store);

  let linkIsAttached = () => false;

  const productionDrain: Finish = async (_pty, _env, run) => {
    if (!launch.watchdog?.enabled && !activeExpiry) {
      return { tailComplete: true, drain: "skipped" };
    }
    if (launch.provider !== "claude" && launch.provider !== "antigravity") {
      return { tailComplete: true, drain: "skipped" };
    }
    if (!linkIsAttached()) {
      return { tailComplete: false, drain: "failed" };
    }
    const before = hooks.getDrainSuccessCount();
    try {
      await runGuestDrain(run);
      if (hooks.getDrainSuccessCount() > before) {
        return { tailComplete: true, drain: "complete" };
      }
      return { tailComplete: false, drain: "failed" };
    } catch {
      return { tailComplete: false, drain: "failed" };
    }
  };

  const runDrain: Finish = finish ?? productionDrain;

  function stopSandboxWatcher() {
    if (sandboxTimer) {
      clearInterval(sandboxTimer);
      sandboxTimer = undefined;
    }
  }

  function stopContainmentRetry() {
    if (containmentTimer) {
      clearInterval(containmentTimer);
      containmentTimer = undefined;
    }
  }

  function scheduleContainmentRetry(
    recordInfo: PendingWatchdogExpiry,
    pendingExit: OutEvent,
    straggler?: IPty,
  ) {
    stopSandboxWatcher();
    if (containmentTimer) return;
    const retryMs = options.containmentRetryMs ?? 2_000;
    const attempt = async () => {
      if (containmentBusy) return;
      containmentBusy = true;
      try {
        if (straggler && provider === straggler) {
          try { straggler.kill("SIGKILL"); } catch {}
          if (straggler.pid > 1) {
            try { process.kill(-straggler.pid, "SIGKILL"); } catch {}
          }
        }
        const verified = await verifyDescendantsStopped(performance.now() + 5_000);
        if (!verified) return;
        stopContainmentRetry();
        await link.enqueue(async () => {
          if (straggler && provider === straggler) {
            activeOutput?.dispose();
            activeOutput = undefined;
            provider = undefined;
            finishing = false;
            activeExpiry = undefined;
          }
          if (store.isRunning) {
            events.emit(pendingExit);
          } else if (store.latestRecord?.k !== "x" || store.latestRecord.watchdog?.attempt !== recordInfo.attempt) {
            const terminal: OutEvent = pendingExit.k === "x" && pendingExit.failed === "watchdog"
              ? pendingExit
              : {
                  k: "x",
                  code: null,
                  signal: null,
                  lost: false,
                  tailComplete: true,
                  drain: "skipped",
                  failed: "watchdog",
                  error: "Guest watchdog expired",
                  watchdog: recordInfo,
                };
            events.emit(terminal);
          }
          store.clearPendingExpiry();
          stopSandboxWatcher();
          watchdog?.close();
        });
      } finally {
        containmentBusy = false;
      }
    };
    containmentTimer = setInterval(() => { void attempt(); }, retryMs);
    containmentTimer.unref?.();
  }

  function startSandboxWatcher(enqueue: (work: () => Promise<void>) => Promise<void>) {
    if (!sandbox || sandboxTimer || store.pendingExpiry) return;
    sandboxTimer = watchSandbox(sandbox, enqueue, () => {
      provider = undefined;
      activeOutput?.dispose();
      activeOutput = undefined;
      finishing = false;
    }, events.emit, 5000, {
      get paused() {
        return Boolean(activeExpiry || containmentTimer || store.pendingExpiry);
      },
    });
  }

  async function verifyDescendantsStopped(deadline: number): Promise<boolean> {
    if (!sandbox) return true;
    return sandbox.terminateAndVerifyAgentProcesses(deadline);
  }

  async function spawnProvider(argv: string[], deadline: number) {
    const run = childRunner(deadline);
    await requireExecutable(argv[0], env.PATH, run);
    if (launch.provider === "claude") await trustClaude(cwd, env, run);
    const { cols, rows } = store.lastSize ?? launch;
    const child = providerCommand(user, cwd, argv);
    remaining(deadline);
    const pty = spawn(child.file, child.args, {
      name: "xterm-256color", ...child.options, env, cols, rows, encoding: null,
    });
    provider = pty;
    if (link) startSandboxWatcher(link.enqueue);
    watchdog?.noteActivity();
    const output = pty.onData(data => {
      if (provider === pty) {
        watchdog?.noteActivity();
        events.emit({ k: "o", d: Buffer.from(data).toString("base64") });
      }
    });
    activeOutput = output;
    pty.onExit(async ({ exitCode, signal }) => {
      if (provider !== pty) return output.dispose();
      finishing = true;
      const expiry = activeExpiry;
      expiry?.onProcessExit();
      const forcedSigkill = expiry?.forcedKill === true || signal === 9;
      let tail: Pick<ExitRecord, "tailComplete" | "drain">;
      if (forcedSigkill) {
        tail = { tailComplete: false, drain: "failed" };
      } else {
        const drainMs = expiry?.drainGraceMs ?? launch.watchdog?.drainGraceMs ?? 15_000;
        tail = await runDrain(pty, env, childRunner(performance.now() + drainMs))
          .catch(() => ({ tailComplete: false, drain: "failed" as const }));
      }
      output.dispose();
      if (provider !== pty) return;
      const exitEvent: OutEvent = {
        k: "x",
        code: exitCode,
        signal: signal || null,
        lost: false,
        ...tail,
        ...(expiry ? { watchdog: expiry.recordInfo } : {}),
      };
      const serialize = (work: () => Promise<void>) => (link ? link.enqueue(work) : work());
      if (expiry) {
        const cleanDescendants = await verifyDescendantsStopped(performance.now() + 5_000);
        if (!cleanDescendants) {
          await serialize(async () => {
            if (provider === pty) {
              provider = undefined;
              activeOutput = undefined;
              finishing = false;
              activeExpiry = undefined;
            }
          });
          expiry.done({ confirmed: false, pendingExit: exitEvent });
          return;
        }
      }
      await serialize(async () => {
        if (provider !== pty) return;
        provider = undefined;
        activeOutput = undefined;
        finishing = false;
        activeExpiry = undefined;
        events.emit(exitEvent);
      });
      expiry?.done({ confirmed: true });
    });
    return { k: "started" as const, pid: pty.pid, cols, rows, attempt: store.attempt };
  }

  let link!: ReturnType<typeof serveLink>;
  const actions: RunnerActions = {
    start: await bootProvider(store, launch.argv, sandbox, spawnProvider),
    apply(frame) {
      if (frame.k === "wd") {
        watchdog?.applyGrant(frame);
        return;
      }
      watchdog?.noteActivity();
      if (frame.k === "hr") return hooks.reply(frame);
      if (!provider || finishing) return;
      switch (frame.k) {
        case "i": provider.write(Buffer.from(frame.d, "base64")); break;
        case "z": provider.resize(frame.cols, frame.rows); break;
        case "s": provider.kill(frame.signal); break;
      }
    },
  };

  link = serveLink(path, store, hooks, actions, launch.silenceMs, {
    onAttach: () => watchdog?.onAttach(),
    onDetach: () => watchdog?.onDetach(),
    tracer,
    spriteName,
    sessionId: options.sessionId,
  });
  linkIsAttached = link.isAttached;
  events.bind(link.publish);

  if (sandbox && !store.pendingExpiry && !(store.expiredAttempt >= store.attempt && !provider)) {
    startSandboxWatcher(link.enqueue);
  }

  if (store.pendingExpiry) {
    const recoveredPending = store.pendingExpiry;
    stopSandboxWatcher();
    hooks.disableAllHooks();
    const recoveredExit: OutEvent = store.isRunning
      ? {
          k: "x",
          code: null,
          signal: null,
          lost: true,
          tailComplete: false,
          drain: "skipped",
          watchdog: recoveredPending,
        }
      : {
          k: "x",
          code: null,
          signal: null,
          lost: false,
          tailComplete: true,
          drain: "skipped",
          failed: "watchdog",
          error: "Guest watchdog expired",
          watchdog: recoveredPending,
        };
    void (async () => {
      const verified = await verifyDescendantsStopped(performance.now() + 5_000);
      if (verified) {
        await link.enqueue(async () => {
          if (store.isRunning) {
            events.emit(recoveredExit);
          } else if (store.latestRecord?.k !== "x" || store.latestRecord.watchdog?.attempt !== recoveredPending.attempt) {
            events.emit({
              k: "x",
              code: null,
              signal: null,
              lost: false,
              tailComplete: true,
              drain: "skipped",
              failed: "watchdog",
              error: "Guest watchdog expired",
              watchdog: recoveredPending,
            });
          }
          store.clearPendingExpiry();
          stopSandboxWatcher();
          watchdog?.close();
        });
      } else {
        scheduleContainmentRetry(recoveredPending, recoveredExit);
      }
    })();
  }

  if (launch.watchdog?.enabled) {
    const wdConfig = launch.watchdog;
    watchdog = new GuestWatchdog(store, wdConfig, {
      isAttached: () => link.isAttached(),
      isProviderRunning: () => provider !== undefined,
      onSuspendWake() {
        if (!sandbox) return;
        void link.enqueue(async () => {
          const intact = await sandbox.intact().catch(() => false);
          if (!intact) {
            await sandbox.lockdown(performance.now() + 10_000).catch(() => {});
          }
        });
      },
      async onExpire(info) {
        let phase1: {
          recordInfo: PendingWatchdogExpiry;
          targetPty?: IPty;
          expiry?: ActiveExpiry;
          processExitedWait?: Promise<boolean>;
          exitWait?: Promise<{ confirmed: boolean; pendingExit?: OutEvent }>;
        } | undefined;
        await link.enqueue(async () => {
          if (!watchdog?.isExpiryStillCurrent(info)) return;
          if (info.cause === "inactivity" && !provider) return;
          const recordInfo: PendingWatchdogExpiry = {
            attempt: info.attempt,
            cause: info.cause,
            grantSeq: info.grantSeq,
            elapsedMs: info.elapsedMs,
          };
          store.recordPendingExpiry(recordInfo);
          stopSandboxWatcher();
          hooks.disableGateways("watchdog-expired", { allowDrain: info.cause === "inactivity" && link.isAttached() });
          if (provider) {
            let resolveProcessExited!: (exited: boolean) => void;
            const processExitedWait = new Promise<boolean>(resolve => { resolveProcessExited = resolve; });
            let resolveExit!: (result: { confirmed: boolean; pendingExit?: OutEvent }) => void;
            const exitWait = new Promise<{ confirmed: boolean; pendingExit?: OutEvent }>(resolve => { resolveExit = resolve; });
            const expiry: ActiveExpiry = {
              info,
              recordInfo,
              forcedKill: false,
              drainGraceMs: wdConfig.drainGraceMs,
              onProcessExit: () => resolveProcessExited(true),
              done: result => resolveExit(result),
            };
            activeExpiry = expiry;
            phase1 = { recordInfo, targetPty: provider, expiry, processExitedWait, exitWait };
          } else {
            phase1 = { recordInfo };
          }
        });
        if (!phase1) return;

        const { recordInfo, targetPty, expiry, processExitedWait, exitWait } = phase1;
        const fallbackForcedExit: OutEvent = {
          k: "x",
          code: null,
          signal: 9,
          lost: false,
          tailComplete: false,
          drain: "failed",
          watchdog: recordInfo,
        };
        const fallbackIdleExit: OutEvent = {
          k: "x",
          code: null,
          signal: null,
          lost: false,
          tailComplete: true,
          drain: "skipped",
          failed: "watchdog",
          error: "Guest watchdog expired",
          watchdog: recordInfo,
        };
        let confirmedContainment = false;
        let pendingExit: OutEvent | undefined;

        if (targetPty && expiry && processExitedWait && exitWait) {
          try { targetPty.kill("SIGTERM"); } catch {}
          if (targetPty.pid > 1) {
            try { process.kill(-targetPty.pid, "SIGTERM"); } catch {}
          }
          const processExitedInGrace = await Promise.race([
            processExitedWait,
            delay(wdConfig.stopGraceMs).then(() => false),
          ]);
          if (processExitedInGrace) {
            const graceOutcome = await Promise.race([
              exitWait,
              delay(wdConfig.drainGraceMs + 10_000).then(() => undefined),
            ]);
            if (graceOutcome?.confirmed) {
              confirmedContainment = true;
            } else if (graceOutcome) {
              confirmedContainment = false;
              pendingExit = graceOutcome.pendingExit ?? fallbackForcedExit;
            } else {
              expiry.forcedKill = true;
              confirmedContainment = await verifyDescendantsStopped(performance.now() + 5_000);
              pendingExit = fallbackForcedExit;
              if (confirmedContainment) {
                await link.enqueue(async () => {
                  if (provider === targetPty) {
                    activeOutput?.dispose();
                    activeOutput = undefined;
                    provider = undefined;
                    finishing = false;
                    activeExpiry = undefined;
                    events.emit(fallbackForcedExit);
                  }
                });
              }
            }
          } else {
            expiry.forcedKill = true;
            if (sandbox) {
              await sandbox.terminateAndVerifyAgentProcesses(performance.now() + 5_000);
            } else {
              try { targetPty.kill("SIGKILL"); } catch {}
              if (targetPty.pid > 1) {
                try { process.kill(-targetPty.pid, "SIGKILL"); } catch {}
              }
            }
            const forceOutcome = await Promise.race([
              exitWait,
              delay(5_000).then(() => undefined),
            ]);
            if (forceOutcome?.confirmed) {
              confirmedContainment = true;
            } else if (forceOutcome) {
              confirmedContainment = false;
              pendingExit = forceOutcome.pendingExit ?? fallbackForcedExit;
            } else {
              confirmedContainment = await verifyDescendantsStopped(performance.now() + 5_000);
              pendingExit = fallbackForcedExit;
              if (confirmedContainment) {
                await link.enqueue(async () => {
                  if (provider === targetPty) {
                    activeOutput?.dispose();
                    activeOutput = undefined;
                    provider = undefined;
                    finishing = false;
                    activeExpiry = undefined;
                    events.emit(fallbackForcedExit);
                  }
                });
              }
            }
          }
        } else if (!store.isRunning) {
          confirmedContainment = await verifyDescendantsStopped(performance.now() + 5_000);
          pendingExit = fallbackIdleExit;
          if (confirmedContainment) {
            await link.enqueue(async () => {
              if (!store.isRunning) events.emit(fallbackIdleExit);
            });
          }
        }

        await link.enqueue(async () => {
          hooks.disableAllHooks();
          if (confirmedContainment) {
            stopContainmentRetry();
            store.clearPendingExpiry();
            stopSandboxWatcher();
            watchdog?.close();
          } else {
            console.error("Sprite watchdog could not verify termination of all agent processes; retrying containment.");
            watchdog?.pause();
            scheduleContainmentRetry(recordInfo, pendingExit ?? (store.isRunning ? fallbackForcedExit : fallbackIdleExit), targetPty);
          }
        });
      },
    }, {
      clock: options.clock,
      intervalMs: options.watchdogIntervalMs,
      wakeReconnectGraceMs: options.wakeReconnectGraceMs,
    });
    if (store.pendingExpiry || (store.expiredAttempt >= store.attempt && !provider)) {
      stopSandboxWatcher();
    } else {
      watchdog.start();
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { dir: { type: "string" }, "argv-file": { type: "string" } },
  });
  if (!values.dir || positionals.length !== 1) throw new Error("Expected runner serve|attach --dir D");
  const dir = resolve(values.dir);
  if (positionals[0] === "attach") return attach(join(privateDirectory(dir, process.geteuid!()), "attach.sock"));
  if (positionals[0] === "serve") return serve(dir, values["argv-file"] ?? join(dir, "launch.json"));
  throw new Error("Unknown runner command");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof LaunchError ? error.message : "Could not start Sprite runner");
    process.exit(1);
  });
}
