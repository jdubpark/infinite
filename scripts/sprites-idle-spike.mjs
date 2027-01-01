import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { retrySpriteRead } from "../packages/host/dist/sprites/api.js";
import { collectBundle, collectManifest } from "../packages/host/dist/sprites/collect.js";
import { collectScratch } from "../packages/host/dist/sprites/collect-scratch.js";
import { spritesConfigSchema } from "../packages/host/dist/sprites/config.js";
import { GoldenBuildError } from "../packages/host/dist/sprites/golden-recipe.js";
import { lockMember, memberCommands } from "../packages/host/dist/sprites/guest-boot.js";
import { RUNNER, runnerDirectory } from "../packages/host/dist/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/dist/sprites/launch-spec.js";
import { SpriteLinkClient } from "../packages/host/dist/sprites/link-client.js";
import { SPRITE_SCRATCH } from "../packages/host/dist/sprites/member-types.js";
import { SpritesService } from "../packages/host/dist/sprites/service.js";
import { cleanupSmoke, withSmokeLock } from "../packages/host/dist/sprites/smoke-state.js";
import { isSuspendedSpriteStatus, summarizeSpriteUsage } from "../packages/host/dist/sprites/types.js";
import { applySpriteWork } from "../packages/host/dist/team-workspace.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 * 1024 * 1024 });
const IDLE_TIMEOUT_MS = 300_000;
const SUSPEND_GRACE_MS = 120_000;
const USAGE_WINDOW_MS = 10 * 60_000;
const USAGE_SETTLE_INITIAL_MS = 30_000;
const USAGE_SETTLE_POLL_MS = 30_000;
const USAGE_SETTLE_DEADLINE_MS = 8 * 60_000;
const stop = new AbortController();

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (stop.signal.aborted) return;
    process.exitCode = code;
    stop.abort();
    console.error("Stopping the Sprite idle spike. Cleanup will run after the current operation settles.");
  });
}

async function* bundle(commit) {
  if (git(root, "rev-parse", "HEAD").toString().trim() !== commit) throw new Error();
  const child = spawn("git", ["bundle", "create", "-", "HEAD"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(child, "close").catch(() => [1]);
  try {
    yield* child.stdout;
    if ((await closed)[0] !== 0) throw new Error();
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

let phase = "configuration";

function sanitizeValue(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.replace(/[^\x20-\x7e]/g, "?").slice(0, 160);
  if (Array.isArray(value)) return value.slice(0, 20).map(sanitizeValue);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (/token|secret|key|stdout|stderr|password/i.test(k)) continue;
      out[k] = sanitizeValue(v);
    }
    return out;
  }
  return undefined;
}

async function runCheck(name, receipt, action) {
  const prior = phase;
  phase = name;
  const startedAt = new Date().toISOString();
  const start = performance.now();
  try {
    const detail = await action();
    const durationMs = Math.round(performance.now() - start);
    receipt.checks[name] = { status: "pass", startedAt, durationMs, detail: sanitizeValue(detail) };
    console.log("PASS " + name + " " + durationMs + " ms");
    phase = prior;
    return detail;
  } catch (error) {
    const durationMs = Math.round(performance.now() - start);
    receipt.checks[name] = {
      status: "fail",
      startedAt,
      durationMs,
      error: sanitizeValue(error instanceof Error ? error.message : "unknown"),
    };
    console.log("FAIL " + name);
    throw error;
  }
}

async function rootOutput(api, name, argv) {
  const result = await api.exec(name, { user: "root", cwd: "/", argv, signal: stop.signal, maxOutputBytes: 65536 });
  if (result.exitStatus !== 0 || result.truncated) throw new Error("Root command failed");
  return result.stdout;
}

async function waitForSuspend(api, name, deadlineMs) {
  const end = performance.now() + deadlineMs;
  while (performance.now() < end) {
    stop.signal.throwIfAborted();
    const summary = await api.getSprite(name, stop.signal);
    if (summary && isSuspendedSpriteStatus(summary.status)) return summary.status;
    await delay(10_000, undefined, { signal: stop.signal });
  }
  return undefined;
}

async function guestDigest(api, name, filePath) {
  const text = await rootOutput(api, name, ["cat", filePath]);
  return createHash("sha256").update(text).digest("hex");
}

async function reclaimProbe(host, name) {
  if (!name) return true;
  try {
    await host.api.stopSprite(name, { cold: true }).catch(() => {});
    await host.api.deleteSprite(name);
    host.ledger.markDeleted(name);
    return true;
  } catch {
    return false;
  }
}

function openAttachFor(api, name, user, dir) {
  return async signal => {
    await lockMember(api, name, user, signal);
    const session = await api.openExec(name, {
      signal, tty: false, user: "root", cwd: "/", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir],
    });
    session.stderr.resume();
    const stream = Duplex.from({ readable: session.stdout, writable: session.stdin });
    void session.exit.catch(() => stream.destroy());
    stream.on("error", () => {});
    return stream;
  };
}

async function inspectWakeState(api, name, user, dir) {
  const boot = (await rootOutput(api, name, ["cat", "/proc/sys/kernel/random/boot_id"])).trim();
  const sockBefore = (await rootOutput(api, name, ["stat", "-c", "%U:%G %a %i", "/.sprite/api.sock"])).trim();
  await lockMember(api, name, user, stop.signal);
  const sockAfter = (await rootOutput(api, name, ["stat", "-c", "%U:%G %a %i", "/.sprite/api.sock"])).trim();
  const nft = await rootOutput(api, name, ["/usr/sbin/nft", "-j", "list", "ruleset"]);
  const hasInfiniteTable = nft.includes('"infinite"');
  const clockRaw = (await rootOutput(api, name, [
    "/usr/local/bin/node",
    "-e",
    "const os=require('node:os');console.log(JSON.stringify({uptimeMs:Math.round(os.uptime()*1000),monoMs:Math.round(performance.now())}))",
  ])).trim();
  const pidRaw = (await rootOutput(api, name, ["/bin/sh", "-c", "pgrep -f 'runner.js serve' | head -n 1 || true"])).trim();
  let welcomedV3 = false;
  let replayedStarted = false;
  let replayCompleted = false;
  const ready = Promise.withResolvers();
  const link = new SpriteLinkClient({
    linkVersion: 3,
    epoch: Math.floor(Date.now() / 1000),
    outFrom: 0,
    open: openAttachFor(api, name, user, dir),
    onWelcomeV3(welcome) {
      welcomedV3 = welcome.caps.includes("watchdog");
    },
    onReplayComplete() {
      replayCompleted = true;
      ready.resolve(true);
    },
    onState(event) { if (event.state === "failed") ready.resolve(false); },
    onRecord(frame) {
      if (frame.k === "started") replayedStarted = true;
    },
    async onHook() { return { status: 204, type: "", body: "" }; },
  });
  try {
    await Promise.race([ready.promise, delay(30_000, false, { signal: stop.signal })]);
  } finally {
    link.close();
  }
  const clock = JSON.parse(clockRaw);
  return {
    bootId: boot,
    runnerPid: pidRaw || null,
    sockBeforeSafe: sockBefore.startsWith("root:sprite 660 "),
    lockdownRestored: sockAfter.startsWith("root:sprite 660 ") && hasInfiniteTable,
    uptimeMs: Number(clock.uptimeMs),
    monoMs: Number(clock.monoMs),
    replayOk: welcomedV3 && replayCompleted && replayedStarted,
  };
}

async function collectSpriteUsage(api, start, end, spriteNames) {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), USAGE_SETTLE_DEADLINE_MS);
  timer.unref();
  const pollSignal = AbortSignal.any([stop.signal, deadline.signal]);
  let attempts = 0;
  let summaries = Object.fromEntries(
    spriteNames.map(name => [name, summarizeSpriteUsage({ start, end, partial: true, buckets: [] }, name)]),
  );
  try {
    await delay(USAGE_SETTLE_INITIAL_MS, undefined, { signal: pollSignal });
    while (true) {
      pollSignal.throwIfAborted();
      attempts += 1;
      const settledPairs = await Promise.all(spriteNames.map(async name => {
        if (summaries[name].settled) return [name, summaries[name]];
        const report = await retrySpriteRead(
          () => api.usage({ start, end, sprite: name, signal: pollSignal }),
          pollSignal,
        );
        return [name, summarizeSpriteUsage(report, name)];
      }));
      summaries = Object.fromEntries(settledPairs);
      if (spriteNames.every(name => summaries[name].settled)) break;
      await delay(USAGE_SETTLE_POLL_MS, undefined, { signal: pollSignal });
    }
  } catch (error) {
    if (stop.signal.aborted || !deadline.signal.aborted) throw error;
  } finally {
    deadline.abort();
    clearTimeout(timer);
  }
  return { attempts, summaries };
}

async function cleanRun(host, stateDir, config) {
  await host.close();
  await cleanupSmoke(host, config);
  rmSync(stateDir, { force: true, recursive: true });
}

async function cleanSaved(config, parent) {
  let failures = 0;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
    const dir = join(parent, entry.name);
    try {
      const file = join(dir, "key");
      const info = lstatSync(file);
      if (!info.isFile() || info.size !== 32 || (info.mode & 0o077) || info.uid !== process.getuid()) throw new Error();
      await cleanRun(new SpritesService(config, dir, readFileSync(file), { smoke: true }), dir, config);
    } catch {
      console.error("Could not finish cleanup for " + entry.name);
      failures += 1;
    }
  }
  if (failures) throw new Error();
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--cleanup")) throw new Error("Expected no arguments or --cleanup");
  const { INFINITE_SPRITES_TOKEN_FILE: tokenPath, INFINITE_SPRITES_PREFIX: namePrefix, INFINITE_CONFIG } = process.env;
  if (!tokenPath || !namePrefix) {
    throw new Error("Set INFINITE_SPRITES_TOKEN_FILE and INFINITE_SPRITES_PREFIX to run the Phase 0 idle spike");
  }
  const settings = !args.length && INFINITE_CONFIG ? JSON.parse(readFileSync(INFINITE_CONFIG, "utf8")).sprites : undefined;
  const config = spritesConfigSchema.parse({
    tokenPath,
    namePrefix,
    maxSprites: Math.min(4, settings?.maxSprites ?? 4),
    monthlyBudgetUsd: settings?.monthlyBudgetUsd,
    pricing: settings?.pricing ?? { cpuPerHour: 0, ramPerGibHour: 0, hotStoragePerGibHour: 0, coldStoragePerGibHour: 0 },
    golden: settings?.golden ?? { claudeVersion: "2.1.325" },
  });
  const parent = join(root, ".local", "sprites-idle-spike", config.namePrefix);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  phase = "prefix lock";
  await withSmokeLock(parent, () => run(parent, args, config));
}

async function run(parent, args, config) {
  if (args.length) {
    await cleanSaved(config, parent);
    console.log("PASS cleanup");
    return;
  }
  const commit = git(root, "rev-parse", "HEAD").toString().trim();
  const stateDir = mkdtempSync(join(parent, "run-"));
  const key = randomBytes(32);
  writeFileSync(join(stateDir, "key"), key, { mode: 0o600, flag: "wx", flush: true });
  const host = new SpritesService(config, stateDir, key, { smoke: true });
  const receipt = {
    startedAt: new Date().toISOString(),
    commit,
    prefix: config.namePrefix,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    checks: {},
  };
  const receiptFile = join(parent, "receipt-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json");
  const createdProbes = new Set();

  try {
    await host.gate.refresh(stop.signal);
    stop.signal.throwIfAborted();
    if (host.gate.status().hold !== null) throw new Error("Sprite budget gate is held");
    const image = await host.golden.ensure({ projectId: "spike", commit }, () => Readable.from(bundle(commit)), stop.signal);
    if (image.status !== "ready") throw new Error("Golden Sprite unavailable");

    const launchMember = async (memberId, argv, idlePolicy, watchdogOverride) => {
      await host.gate.refresh(stop.signal);
      stop.signal.throwIfAborted();
      const result = await host.operations.launch({
        owner: { kind: "team-member", runId: "spike", memberId },
        source: image.name,
        seed: { baseCommit: commit },
        idlePolicy,
        spec: {
          argv,
          user: image.user,
          provider: "antigravity",
          cwd: SPRITE_WORK,
          scratch: SPRITE_SCRATCH,
          hookToken: randomBytes(32).toString("hex"),
          env: { NO_PROXY: "127.0.0.1,localhost" },
          cols: 80,
          rows: 24,
          gateways: [],
          watchdog: watchdogOverride ?? { enabled: true, disconnectBudgetMs: 30_000, inactivityBudgetMs: 60_000, stopGraceMs: 5_000, drainGraceMs: 5_000 },
        },
        context: { spike: true },
      });
      if (result.status !== "started") throw new Error(result.reason);
      createdProbes.add(result.name);
      return result;
    };

    const deleteTracked = async name => {
      if (!name) return true;
      const deleted = await reclaimProbe(host, name);
      if (deleted) createdProbes.delete(name);
      return deleted;
    };

    const q1Member = await runCheck("Q1-config-echo", receipt, async () => {
      const launched = await launchMember("q1", ["/bin/sh", "-c", "sleep 2"], { mode: "suspend", idleTimeoutMs: IDLE_TIMEOUT_MS });
      const fetched = await host.api.getSprite(launched.name, stop.signal);
      const listed = (await host.api.listSprites(config.namePrefix)).some(item => item.name === launched.name);
      if (!fetched || fetched.idleConfig?.autoIdle !== "suspend" || fetched.idleConfig.idleTimeoutMs !== IDLE_TIMEOUT_MS || !listed) {
        throw new Error("Fly API did not echo auto_idle=suspend and idle_timeout_ms");
      }
      return {
        autoIdle: fetched.idleConfig.autoIdle,
        idleTimeoutMs: fetched.idleConfig.idleTimeoutMs,
        listedBeforeSuspend: listed,
      };
    });
    const q1Name = host.operations.store.get({ kind: "team-member", runId: "spike", memberId: "q1" })?.name;
    if (!q1Name) throw new Error("Missing Q1 Sprite name");

    let q2Result;
    try {
      q2Result = await runCheck("Q2-suspend-behavior", receipt, async () => {
        const status2a = await waitForSuspend(host.api, q1Name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
        if (!status2a) throw new Error("Q2a idle Sprite did not suspend within idleTimeout plus grace");
        const listedAfter = (await host.api.listSprites(config.namePrefix)).some(item => item.name === q1Name);
        if (!listedAfter) throw new Error("Q2a suspended Sprite disappeared from listSprites");
        const longWatchdog = {
          enabled: true,
          disconnectBudgetMs: IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS + 300_000,
          inactivityBudgetMs: 2 * IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS + 600_000,
          stopGraceMs: 5_000,
          drainGraceMs: 5_000,
        };
        let status2b;
        const wedged = await launchMember("q2b", ["/bin/sh", "-c", "trap '' TERM INT; exec sleep 86400"], { mode: "suspend", idleTimeoutMs: IDLE_TIMEOUT_MS }, longWatchdog);
        try {
          status2b = await waitForSuspend(host.api, wedged.name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
        } finally {
          await deleteTracked(wedged.name);
        }
        const linked = await launchMember("q2c", ["/bin/sh", "-c", "trap '' TERM INT; exec sleep 86400"], { mode: "suspend", idleTimeoutMs: IDLE_TIMEOUT_MS }, longWatchdog);
        const useKeepAwake = process.env.INFINITE_SPIKE_KEEP_AWAKE === "1";
        let stayedRunning = true;
        let connectedUp = false;
        let upCount = 0;
        let linkDroppedAfterConnect = false;
        const linkReady = Promise.withResolvers();
        const link = new SpriteLinkClient({
          linkVersion: 3,
          epoch: 1,
          outFrom: 0,
          pingMs: 5_000,
          silenceMs: 30_000,
          open: openAttachFor(host.api, linked.name, image.user, runnerDirectory("q2c")),
          onState(event) {
            if (event.state === "up") {
              upCount += 1;
              if (upCount > 1) {
                linkDroppedAfterConnect = true;
                stayedRunning = false;
              }
              connectedUp = true;
              linkReady.resolve(true);
            }
            if (event.state === "down" && connectedUp) {
              linkDroppedAfterConnect = true;
              stayedRunning = false;
            }
            if (event.state === "failed") {
              if (connectedUp) linkDroppedAfterConnect = true;
              stayedRunning = false;
              linkReady.resolve(false);
            }
          },
          onRecord() {},
          async onHook() { return { status: 204, type: "", body: "" }; },
        });
        try {
          if (await Promise.race([linkReady.promise, delay(30_000, false, { signal: stop.signal })]) !== true || !connectedUp) {
            throw new Error("Q2c protocol link failed to connect");
          }
          const until = performance.now() + 2 * IDLE_TIMEOUT_MS + 60_000;
          while (performance.now() < until) {
            if (linkDroppedAfterConnect) { stayedRunning = false; break; }
            if (useKeepAwake) await host.api.setKeepAwake(linked.name, IDLE_TIMEOUT_MS);
            const cur = await host.api.getSprite(linked.name, stop.signal);
            if (!cur || cur.status !== "running") { stayedRunning = false; break; }
            await delay(30_000, undefined, { signal: stop.signal });
          }
        } finally {
          link.close();
          await deleteTracked(linked.name);
        }
        if (!stayedRunning || linkDroppedAfterConnect || upCount !== 1) {
          throw new Error("Q2c active-link Sprite suspended or dropped its continuous link");
        }
        return {
          q2aStatus: status2a,
          branchBRequired: false,
          listedAfterSuspend: listedAfter,
          q2bWedgedStatus: status2b ?? "stayed-running",
          q2cStayedRunning: stayedRunning,
          q2cUpCount: upCount,
          keepAwakeUsed: useKeepAwake,
        };
      });

      await runCheck("Q3-wake-and-collect", receipt, async () => {
        const dir = runnerDirectory("q1");
        await lockMember(host.api, q1Name, image.user, stop.signal);
        const cmds = memberCommands(host.api, q1Name, image.user);
        const prep = await cmds.exec(q1Name, {
          user: "agent",
          cwd: SPRITE_WORK,
          argv: [
            "/bin/sh", "-eu", "-c",
            'echo committed > .spike-committed && git add .spike-committed && git -c user.name=Spike -c user.email=spike@example.invalid commit -m spike && echo dirty >> .spike-committed && echo untracked > .spike-untracked && echo scratch-data > "$1/evidence.txt"',
            "sh", SPRITE_SCRATCH,
          ],
        });
        if (prep.exitStatus !== 0) throw new Error("Could not prepare workspace artifacts");
        const outHashBefore = await guestDigest(host.api, q1Name, join(dir, "out.jsonl"));
        const inHashBefore = await guestDigest(host.api, q1Name, join(dir, "in.json"));
        const suspendedStatus = await waitForSuspend(host.api, q1Name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
        if (!suspendedStatus) throw new Error("Sprite did not suspend for Q3");
        await delay(180_000, undefined, { signal: stop.signal });
        const wakeStart = performance.now();
        await lockMember(host.api, q1Name, image.user, stop.signal);
        const wakeLockdownMs = Math.round(performance.now() - wakeStart);
        const manifest = await collectManifest(cmds, q1Name, commit, stop.signal);
        const bundleBytes = await collectBundle(cmds, q1Name, commit, manifest, stop.signal);
        const verifyDir = mkdtempSync(join(stateDir, "q3-verify-"));
        const scratchOut = mkdtempSync(join(stateDir, "scratch-"));
        try {
          git(root, "clone", "--no-checkout", root, verifyDir);
          git(verifyDir, "checkout", "-q", commit);
          const placement = { name: q1Name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
          await applySpriteWork(verifyDir, commit, manifest, bundleBytes, undefined, stop.signal, placement, () => {});
          const committedBody = readFileSync(join(verifyDir, ".spike-committed"), "utf8");
          const untrackedBody = readFileSync(join(verifyDir, ".spike-untracked"), "utf8");
          if (committedBody !== "committed\ndirty\n" || untrackedBody !== "untracked\n") {
            throw new Error("Collected Git bundle bytes did not match guest writes");
          }
          const truncated = await collectScratch(cmds, q1Name, scratchOut, verifyDir, undefined, stop.signal);
          const scratchBody = readFileSync(join(scratchOut, "evidence.txt"), "utf8");
          if (truncated || scratchBody !== "scratch-data\n") {
            throw new Error("Collected scratch bytes did not match guest writes");
          }
        } finally {
          rmSync(verifyDir, { recursive: true, force: true });
          rmSync(scratchOut, { recursive: true, force: true });
        }
        const outHashAfter = await guestDigest(host.api, q1Name, join(dir, "out.jsonl"));
        const inHashAfter = await guestDigest(host.api, q1Name, join(dir, "in.json"));
        if (outHashBefore !== outHashAfter || inHashBefore !== inHashAfter) {
          throw new Error("Guest files changed across suspend/wake");
        }
        return { wakeLockdownMs, head: manifest.head, tree: manifest.tree, outHashAfter, inHashAfter, bytesVerified: true };
      });

      await runCheck("Q4-five-cycles", receipt, async () => {
        const dir = runnerDirectory("q1");
        const cycles = [];
        let prevBoot;
        let prevPid;
        let prevUptimeMs;
        for (let i = 0; i < 5; i += 1) {
          const suspended = await waitForSuspend(host.api, q1Name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
          if (!suspended) throw new Error("Cycle " + (i + 1) + " did not suspend");
          const obs = await inspectWakeState(host.api, q1Name, image.user, dir);
          const pathKind = prevBoot === undefined ? "initial" : obs.bootId === prevBoot ? "S-Freeze" : "S-Reboot";
          if (!obs.lockdownRestored || !obs.replayOk) throw new Error("Cycle " + (i + 1) + " failed lockdown or replay");
          if (pathKind === "S-Freeze") {
            if (prevPid && obs.runnerPid !== prevPid) throw new Error("Cycle " + (i + 1) + " S-Freeze changed runner PID");
            if (prevUptimeMs !== undefined && obs.uptimeMs < prevUptimeMs) {
              throw new Error("Cycle " + (i + 1) + " S-Freeze uptime moved backward");
            }
          }
          prevBoot = obs.bootId;
          prevPid = obs.runnerPid;
          prevUptimeMs = obs.uptimeMs;
          cycles.push({
            cycle: i + 1,
            suspended,
            pathKind,
            lockdownRestored: obs.lockdownRestored,
            replayOk: obs.replayOk,
            uptimeMs: obs.uptimeMs,
            monoMs: obs.monoMs,
            pidContinuity: pathKind !== "S-Freeze" || obs.runnerPid === prevPid,
          });
        }
        return { cycles };
      });

      await runCheck("Q5-suspended-lifecycle-ops", receipt, async () => {
        const suspended = await waitForSuspend(host.api, q1Name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
        if (!suspended) throw new Error("Sprite did not suspend before Q5");
        await host.api.checkpoint(q1Name, "infinite-final");
        await host.api.stopSprite(q1Name, { cold: true }, stop.signal);
        await host.api.deleteSprite(q1Name);
        host.ledger.markDeleted(q1Name);
        createdProbes.delete(q1Name);
        return { suspendedStatus: suspended, checkpointOk: true, stopColdOk: true, deleteOk: true };
      });
    } finally {
      await deleteTracked(q1Name);
    }

    await runCheck("Q6-usage-billing-delta", receipt, async () => {
      const suspendedSprite = await launchMember("q6-suspend", ["/bin/sh", "-c", "sleep 2"], { mode: "suspend", idleTimeoutMs: IDLE_TIMEOUT_MS });
      let controlSprite;
      let windowStart;
      let windowEnd;
      let suspendedAtEnd;
      let controlAtEnd;
      let deletedControl = true;
      let deletedSuspended = true;
      try {
        const controlWatchdog = {
          enabled: true,
          disconnectBudgetMs: IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS + USAGE_WINDOW_MS + 600_000,
          inactivityBudgetMs: 2 * (IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS + USAGE_WINDOW_MS) + 600_000,
          stopGraceMs: 5_000,
          drainGraceMs: 5_000,
        };
        controlSprite = await launchMember("q6-control", ["/bin/sh", "-c", "trap '' TERM INT; exec sleep 86400"], { mode: "off" }, controlWatchdog);
        const status = await waitForSuspend(host.api, suspendedSprite.name, IDLE_TIMEOUT_MS + SUSPEND_GRACE_MS);
        if (!status) throw new Error("Q6 suspended Sprite did not suspend");
        windowStart = new Date().toISOString();
        await delay(USAGE_WINDOW_MS, undefined, { signal: stop.signal });
        windowEnd = new Date().toISOString();
        suspendedAtEnd = (await retrySpriteRead(() => host.api.getSprite(suspendedSprite.name, stop.signal), stop.signal))?.status;
        controlAtEnd = (await retrySpriteRead(() => host.api.getSprite(controlSprite.name, stop.signal), stop.signal))?.status;
      } finally {
        deletedControl = await deleteTracked(controlSprite?.name);
        deletedSuspended = await deleteTracked(suspendedSprite.name);
      }
      if (!deletedControl || !deletedSuspended) {
        throw new Error("Could not delete Q6 probe Sprites before billing settlement");
      }
      if (!suspendedAtEnd || !isSuspendedSpriteStatus(suspendedAtEnd)) {
        throw new Error("Q6 suspended Sprite left suspended state during billing window: " + (suspendedAtEnd ?? "missing"));
      }
      if (controlAtEnd !== "running") {
        throw new Error("Q6 control Sprite did not stay running during billing window: " + (controlAtEnd ?? "missing"));
      }
      const { attempts, summaries } = await collectSpriteUsage(
        host.api,
        windowStart,
        windowEnd,
        [suspendedSprite.name, controlSprite.name],
      );
      const suspendedDelta = summaries[suspendedSprite.name];
      const controlDelta = summaries[controlSprite.name];
      if (!suspendedDelta.settled || !controlDelta.settled) {
        throw new Error("Usage billing report did not settle for Q6 Sprites; Q6 inconclusive");
      }
      if (controlDelta.cpuTimeSec <= 0 && controlDelta.reservedMemoryByteSec <= 0) {
        throw new Error("Control Sprite reported zero attributed usage; Q6 positive control failed");
      }
      if (suspendedDelta.cpuTimeSec > 0 || suspendedDelta.reservedMemoryByteSec > 0) {
        throw new Error("Suspended Sprite continued accruing compute or RAM charges");
      }
      return {
        attempts,
        suspendedAtEnd,
        controlAtEnd,
        suspendedDelta,
        controlDelta,
        q1ConfigEcho: q1Member,
        q2Summary: q2Result,
      };
    });

    receipt.finishedAt = new Date().toISOString();
    receipt.verdict = "passed";
  } catch (error) {
    receipt.finishedAt = new Date().toISOString();
    receipt.verdict = "failed";
    receipt.error = sanitizeValue(error instanceof Error ? error.message : "unknown");
    throw error;
  } finally {
    for (const probe of [...createdProbes]) {
      await reclaimProbe(host, probe);
      createdProbes.delete(probe);
    }
    writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    console.log("RECEIPT " + receiptFile);
    await cleanRun(host, stateDir, config);
  }
}

main().catch(error => {
  if (error instanceof GoldenBuildError) console.error(error.message);
  console.error("Sprite idle spike failed during " + phase + (error instanceof Error ? ": " + error.message : ""));
  if (phase === "cleanup") console.error("Retry with node scripts/sprites-idle-spike.mjs --cleanup");
  process.exitCode ||= 1;
});
