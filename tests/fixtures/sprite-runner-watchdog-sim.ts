import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { checkSpriteSubstrateTrace } from "../../packages/host/src/conformance/sprite-substrate-machine.js";
import { MemoryTraceSink } from "../../packages/host/src/conformance/trace.js";
import { GuestWatchdog, type WatchdogClock } from "../../packages/host/src/sprites/guest-watchdog.js";
import { SpriteLinkClient, type SpriteLinkState } from "../../packages/host/src/sprites/link-client.js";
import {
  encodeLine, LEGACY_LINK_VERSION, LINK_VERSION, watchdogBounds,
  type HostFrame, type LaunchWatchdog, type OutEvent, type OutRecord, type WatchdogAckFrame, type WatchdogGrantFrame,
} from "../../packages/host/src/sprites/link-protocol.js";
import { projectRecordForVersion, serveExpiredReplayOn } from "../../packages/host/src/sprites/runner-link.js";
import { RunnerStore, type RunnerActions } from "../../packages/host/src/sprites/runner-store.js";

export const WATCHDOG_MUTANTS = [
  "grant-binding",
  "monotonic-grant-seq",
  "no-relaunch-after-expiry",
  "wake-grace-window",
  "truthful-drain",
  "v3-no-downgrade",
] as const;

export type WatchdogMutant = typeof WATCHDOG_MUTANTS[number];

const bootA = "11111111-1111-4111-8111-111111111111";
const bootB = "22222222-2222-4222-8222-222222222222";
const inst = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");

class MutantGrantBindingStore extends RunnerStore {
  override validateWatchdogGrant(frame: WatchdogGrantFrame) {
    if (frame.attempt !== this.attempt) return { accepted: false as const, reason: "attempt-mismatch" as const };
    if (this.expiredAttempt >= this.attempt) return { accepted: false as const, reason: "expired" as const };
    if (frame.grantSeq <= this.grantSeq) return { accepted: false as const, reason: "stale-grant" as const };
    return { accepted: true as const, reason: "ok" as const };
  }
}

class MutantMonotonicGrantStore extends RunnerStore {
  override validateWatchdogGrant(frame: WatchdogGrantFrame) {
    if (frame.epoch !== this.currentEpoch || frame.instance !== this.currentInstance) {
      return { accepted: false as const, reason: "epoch-mismatch" as const };
    }
    if (frame.guestBoot !== this.guestBoot) return { accepted: false as const, reason: "boot-mismatch" as const };
    if (frame.attempt !== this.attempt) return { accepted: false as const, reason: "attempt-mismatch" as const };
    if (this.expiredAttempt >= this.attempt) return { accepted: false as const, reason: "expired" as const };
    return { accepted: true as const, reason: "ok" as const };
  }
}

class MutantAllowRelaunchStore extends RunnerStore {
  override get expiredAttempt(): number {
    return 0;
  }
}

function storeClassFor(mutant?: WatchdogMutant): typeof RunnerStore {
  if (mutant === "grant-binding") return MutantGrantBindingStore;
  if (mutant === "monotonic-grant-seq") return MutantMonotonicGrantStore;
  if (mutant === "no-relaunch-after-expiry") return MutantAllowRelaunchStore;
  return RunnerStore;
}

async function waitUntil(check: () => boolean, label: string | (() => string), waitMs = 15_000) {
  const end = performance.now() + waitMs;
  while (!check()) {
    if (performance.now() > end) throw new Error("Timed out waiting for " + (typeof label === "function" ? label() : label));
    await delay(20);
  }
}

class MutantDowngradingLinkClient extends SpriteLinkClient {
  protected override handleProtocolError(error: { code: string; message: string }): void {
    if (error.code === "version") this.linkVersion = LEGACY_LINK_VERSION;
    super.handleProtocolError(error);
  }
}

async function verifyV3NoDowngrade(seed: number, mutant?: WatchdogMutant) {
  const context = "v3-no-downgrade seed=" + seed;
  const sentVersions: number[] = [];
  const states: SpriteLinkState[] = [];
  let finished!: () => void;
  const done = new Promise<void>(resolveDone => { finished = resolveDone; });
  const ClientClass = mutant === "v3-no-downgrade" ? MutantDowngradingLinkClient : SpriteLinkClient;
  const client = new ClientClass({
    linkVersion: LINK_VERSION,
    epoch: 1,
    outFrom: 0,
    open() {
      const stream = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          const parsed = JSON.parse(chunk.toString());
          if (parsed.hello) {
            sentVersions.push(parsed.hello.v);
            if (parsed.hello.v === LINK_VERSION) {
              stream.push(encodeLine({ e: { code: "version", message: "Expected Sprite link version 2" } }));
            } else {
              stream.push(encodeLine({ hello: { v: LEGACY_LINK_VERSION, lastApplied: 0, pending: [] } }));
              finished();
            }
          }
          callback();
        },
      });
      return stream;
    },
    onRecord() {},
    async onHook() { return { status: 204, type: "", body: "" }; },
    onState(event) {
      states.push(event);
      if (event.state === "failed" || event.state === "up") finished();
    },
  });
  try {
    await done;
  } finally {
    client.close();
  }
  assert.ok(sentVersions.length >= 3, context);
  assert.ok(sentVersions.every(v => v === LINK_VERSION), context);
  assert.equal(states.at(-1)?.state, "failed", context);
  if (states.at(-1)?.state === "failed") {
    assert.equal((states.at(-1) as { code: string }).code, "version", context);
  }

  const v2Hellos: unknown[] = [];
  let v2Up!: () => void;
  const v2Ready = new Promise<void>(resolveUp => { v2Up = resolveUp; });
  const legacy = new SpriteLinkClient({
    linkVersion: LEGACY_LINK_VERSION,
    epoch: 1,
    outFrom: 0,
    open() {
      const stream = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          const parsed = JSON.parse(chunk.toString());
          if (parsed.hello) {
            v2Hellos.push(parsed.hello);
            stream.push(encodeLine({ hello: { v: LEGACY_LINK_VERSION, lastApplied: 0, pending: [] } }));
          }
          callback();
        },
      });
      return stream;
    },
    onRecord() {},
    async onHook() { return { status: 204, type: "", body: "" }; },
    onState(event) { if (event.state === "up") v2Up(); },
  });
  try {
    await v2Ready;
    assert.equal(legacy.sendWatchdogGrant({
      grantSeq: 1, attempt: 1, guestBoot: bootA, disconnectBudgetMs: 60_000, inactivityBudgetMs: 120_000,
    }), false, context);
    assert.equal((v2Hellos[0] as { v: number }).v, LEGACY_LINK_VERSION, context);
    assert.equal("caps" in (v2Hellos[0] as object), false, context);
  } finally {
    legacy.close();
  }
}

async function verifyRealRunnerForcedKillAndReplay(seed: number, mutant?: WatchdogMutant) {
  const ctx = "truthful-drain seed=" + seed;
  const dir = mkdtempSync(join(tmpdir(), "sprite-real-runner-"));
  const clockFile = join(dir, "clock.json");
  const childScript = join(dir, "wedged.mjs");
  const harnessScript = join(dir, "serve-harness.mts");
  const runnerUrl = pathToFileURL(resolve("packages/host/src/sprites/runner.ts")).href;
  const cooperativeMutant = mutant === "truthful-drain";
  writeFileSync(clockFile, JSON.stringify({ mono: 1000, boot: 1000 }), { mode: 0o600 });
  writeFileSync(childScript, cooperativeMutant ? `
process.on("SIGTERM", () => process.exit(0));
process.stdout.write("coop-ready\\n");
setInterval(() => {}, 10_000);
` : `
process.on("SIGTERM", () => {});
process.stdout.write("wedged-ready\\n");
setInterval(() => {}, 10_000);
`, { mode: 0o600 });
  writeFileSync(join(dir, "launch.json"), JSON.stringify({
    argv: [process.execPath, childScript],
    cwd: dir,
    cols: 80,
    rows: 24,
    provider: "claude",
    env: { HOME: dir, PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
    testOwnAccount: true,
    hookWaitMs: 250,
    watchdog: {
      enabled: true,
      disconnectBudgetMs: 30_000,
      inactivityBudgetMs: 60_000,
      stopGraceMs: 5_000,
      drainGraceMs: 5_000,
    },
  }), { mode: 0o600 });
  writeFileSync(harnessScript, `
import { readFileSync } from "node:fs";
import { serve } from ${JSON.stringify(runnerUrl)};
const dir = process.argv[2];
const clockFile = process.argv[3];
const mutantFinish = ${cooperativeMutant ? 'async () => ({ tailComplete: true, drain: "failed" })' : "undefined"};
const readClock = () => JSON.parse(readFileSync(clockFile, "utf8"));
serve(dir, dir + "/launch.json", mutantFinish, {
  clock: { monoMs: () => readClock().mono, bootMs: () => readClock().boot },
  watchdogIntervalMs: 25,
  wakeReconnectGraceMs: 60_000,
}).catch(error => {
  console.error(error);
  process.exit(1);
});
`, { mode: 0o600 });

  const child = spawn(process.execPath, ["--import", "tsx", harnessScript, dir, clockFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const readRecords = (): OutRecord[] => {
    const outFile = join(dir, "out.jsonl");
    if (!existsSync(outFile)) return [];
    return readFileSync(outFile, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as OutRecord);
  };

  try {
    await waitUntil(
      () => existsSync(join(dir, "attach.sock")) && readRecords().some(r => r.k === "started"),
      () => "runner start (exit=" + String(child.exitCode) + " stderr=" + stderr.slice(0, 300) + ")",
    );
    let ackedGrant: WatchdogAckFrame["wda"] | undefined;
    let negotiatedBoot: string | undefined;
    let negotiatedAttempt = 1;
    let grantSent = false;
    const link = new SpriteLinkClient({
      linkVersion: LINK_VERSION,
      epoch: 1,
      outFrom: 0,
      open: () => createConnection(join(dir, "attach.sock")),
      onWelcomeV3(welcome) {
        negotiatedBoot = welcome.guestBoot;
        negotiatedAttempt = welcome.attempt;
      },
      onReplayComplete() {
        if (grantSent || !negotiatedBoot) return;
        grantSent = link.sendWatchdogGrant({
          grantSeq: 1,
          attempt: negotiatedAttempt,
          guestBoot: negotiatedBoot,
          disconnectBudgetMs: 30_000,
          inactivityBudgetMs: 60_000,
        });
      },
      onWatchdogAck(ack) { ackedGrant = ack; },
      onRecord() {},
      async onHook() { return { status: 204, type: "", body: "" }; },
    });
    try {
      await waitUntil(() => ackedGrant?.accepted === true && ackedGrant.grantSeq === 1, "watchdog grant ack");
    } finally {
      link.close();
    }

    await delay(100);
    const writeClock = (mono: number, boot: number) => {
      const tmp = clockFile + ".tmp";
      writeFileSync(tmp, JSON.stringify({ mono, boot }), { mode: 0o600 });
      renameSync(tmp, clockFile);
    };
    for (const ms of [11_000, 21_000, 31_000, 41_000]) {
      writeClock(ms, ms);
      await delay(100);
    }
    await waitUntil(() => readRecords().some(r => r.k === "x"), "forced-kill watchdog exit", 15_000);

    const records = readRecords();
    const exitRecord = records.find((r): r is Extract<OutRecord, { k: "x" }> => r.k === "x");
    assert.ok(exitRecord, ctx + " stderr=" + stderr);
    assert.equal(exitRecord.drain, "failed", ctx);
    assert.equal(exitRecord.tailComplete, false, ctx);
    assert.equal(exitRecord.signal, 9, ctx);
    assert.equal(exitRecord.watchdog?.cause, "disconnect", ctx);
    assert.equal(exitRecord.watchdog?.grantSeq, 1, ctx);

    child.kill("SIGKILL");
    await once(child, "exit");

    const v3In = new PassThrough();
    const v3Out = new PassThrough();
    const v3Frames: Record<string, unknown>[] = [];
    const v3Closed = new Promise<void>(resolveClosed => {
      v3Out.on("data", chunk => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          v3Frames.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      const startedReplay = serveExpiredReplayOn(dir, v3In, v3Out, resolveClosed);
      assert.equal(startedReplay, true, "offline expired replay must start");
      v3In.write(encodeLine({
        hello: { v: LINK_VERSION, epoch: 2, instance: inst(2), outFrom: 0, inNext: 1, caps: ["watchdog"] },
      }));
      v3In.write(encodeLine({ k: "i", n: 2, d: Buffer.from("late").toString("base64") }));
    });
    await v3Closed;
    assert.ok(v3Frames.some(f => "hello" in f), "expired replay must send welcome");
    assert.ok(v3Frames.some(f => f.k === "x"), "expired replay must deliver terminal exit");
    assert.equal(v3Frames.some(f => "ack" in f), false, "expired replay must never fabricate acks");

    const v2In = new PassThrough();
    const v2Out = new PassThrough();
    const v2Frames: Record<string, unknown>[] = [];
    const v2Closed = new Promise<void>(resolveClosed => {
      v2Out.on("data", chunk => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          v2Frames.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      assert.equal(serveExpiredReplayOn(dir, v2In, v2Out, resolveClosed), true);
      v2In.write(encodeLine({
        hello: { v: LEGACY_LINK_VERSION, epoch: 3, instance: inst(3), outFrom: 0, inNext: 1 },
      }));
    });
    await v2Closed;
    const v2Started = v2Frames.find(f => f.k === "started");
    const v2Exit = v2Frames.find(f => f.k === "x");
    assert.ok(v2Started && !("attempt" in v2Started), "v2 projection must strip started.attempt");
    assert.ok(v2Exit && !("watchdog" in v2Exit), "v2 projection must strip exit.watchdog");
    const projectedRefusal = projectRecordForVersion({
      k: "x", n: 9, t: 100, code: null, signal: null, lost: false, tailComplete: false, drain: "skipped",
      failed: "watchdog", error: "Guest watchdog expired",
      watchdog: { attempt: 1, cause: "disconnect", grantSeq: 1, elapsedMs: 30_000 },
    }, LEGACY_LINK_VERSION);
    assert.equal(projectedRefusal.k === "x" ? projectedRefusal.failed : undefined, "start");
    assert.equal(projectedRefusal.k === "x" ? projectedRefusal.watchdog : "bad", undefined);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function simulateWatchdog(seed: number, mutant?: WatchdogMutant): Promise<void> {
  await verifyV3NoDowngrade(seed, mutant);
  if (mutant === undefined || mutant === "truthful-drain") {
    await verifyRealRunnerForcedKillAndReplay(seed, mutant);
  }

  let state = seed;
  const random = (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * bound);
  };

  const dir = mkdtempSync(join(tmpdir(), "sprite-wd-sim-"));
  const StoreClass = storeClassFor(mutant);
  const sink = new MemoryTraceSink();
  const spriteName = "sim-m-01";
  const sessionId = randomUUID();
  const runId = randomUUID();
  const memberId = "member-1";
  const config: LaunchWatchdog = {
    enabled: true,
    disconnectBudgetMs: 180_000,
    inactivityBudgetMs: 240_000,
    stopGraceMs: 15_000,
    drainGraceMs: 15_000,
  };

  let mono = 10_000;
  let boot = 10_000;
  const clock: WatchdogClock = { monoMs: () => mono, bootMs: () => boot };

  let currentBoot = bootA;
  let epoch = 1;
  let currentInst = inst(epoch);
  let nextN = 0;
  let highestAcceptedGrant = 0;
  let attached = true;
  let providerRunning = true;
  let lockdownChecks = 0;
  let expired = false;
  let store = new StoreClass(dir, {
    guestBoot: currentBoot,
    initialWatchdog: config,
    tracer: sink,
    spriteName,
    sessionId,
  });
  store.acceptEpoch(epoch, currentInst);
  store.append({ k: "started", pid: 100, cols: 80, rows: 24, attempt: 1 });
  sink.record("sprite-substrate", spriteName, "watchdog.negotiated", {
    spriteName, sessionId, runId, memberId, protocolVersion: 3, caps: "watchdog", attempt: 1, guestBoot: currentBoot, epoch, instance: currentInst,
  });

  const watchdog = new GuestWatchdog(store, config, {
    isAttached: () => attached,
    isProviderRunning: () => providerRunning,
    onSuspendWake: () => { lockdownChecks += 1; },
    async onExpire(info) {
      if (!watchdog.isExpiryStillCurrent(info)) return;
      const recordInfo = {
        attempt: info.attempt,
        cause: info.cause,
        grantSeq: info.grantSeq,
        elapsedMs: info.elapsedMs,
      };
      store.recordPendingExpiry(recordInfo);
      const forcedKill = info.cause === "disconnect" || random(2) === 0;
      const tail = { tailComplete: false, drain: "failed" as const };
      store.append({
        k: "x",
        code: forcedKill ? null : 0,
        signal: forcedKill ? 9 : null,
        lost: false,
        ...tail,
        watchdog: recordInfo,
      });
      store.clearPendingExpiry();
      providerRunning = false;
      expired = true;
    },
  }, {
    clock,
    wakeReconnectGraceMs: mutant === "wake-grace-window" ? 0 : watchdogBounds.wakeReconnectGraceMs,
  });

  const actions: RunnerActions = {
    apply(frame) {
      if (frame.k === "wd") watchdog.applyGrant(frame);
      else watchdog.noteActivity();
    },
    async start() {
      providerRunning = true;
      return { k: "started", pid: 200 + store.attempt, cols: 80, rows: 24, attempt: store.attempt };
    },
  };

  const sendGrant = async (
    grant: Omit<WatchdogGrantFrame, "k" | "n">,
    expectAccepted: boolean,
    invariant: string,
    step: number,
  ) => {
    const n = ++nextN;
    const frame: WatchdogGrantFrame = { k: "wd", n, ...grant };
    if (expectAccepted) {
      sink.record("sprite-substrate", spriteName, "watchdog.grant-sent", {
        spriteName,
        sessionId,
        attempt: grant.attempt,
        guestBoot: grant.guestBoot,
        epoch: grant.epoch,
        instance: grant.instance,
        grantSeq: grant.grantSeq,
        disconnectBudgetMs: grant.disconnectBudgetMs,
        inactivityBudgetMs: grant.inactivityBudgetMs,
        resetInactivity: grant.resetInactivity === true,
      });
    }
    const acks: WatchdogAckFrame[] = [];
    await store.accept([frame], actions, () => {}, ack => acks.push(ack));
    assert.equal(acks.length, 1, invariant + " seed=" + seed + " step=" + step);
    assert.equal(acks[0].wda.accepted, expectAccepted, invariant + " seed=" + seed + " step=" + step);
    if (expectAccepted) highestAcceptedGrant = grant.grantSeq;
  };

  try {
    for (let step = 0; step < 80; step += 1) {
      const ctx = " seed=" + seed + " step=" + step;

      if (step === 2) {
        await sendGrant({
          grantSeq: highestAcceptedGrant + 1,
          attempt: store.attempt,
          guestBoot: currentBoot,
          epoch,
          instance: currentInst,
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
          resetInactivity: false,
        }, true, "grant-binding", step);

        await sendGrant({
          grantSeq: highestAcceptedGrant + 1,
          attempt: store.attempt,
          guestBoot: bootB,
          epoch,
          instance: currentInst,
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
        }, false, "grant-binding", step);

        await sendGrant({
          grantSeq: highestAcceptedGrant + 1,
          attempt: store.attempt,
          guestBoot: currentBoot,
          epoch: epoch + 5,
          instance: inst(epoch + 5),
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
        }, false, "grant-binding", step);

        await sendGrant({
          grantSeq: highestAcceptedGrant,
          attempt: store.attempt,
          guestBoot: currentBoot,
          epoch,
          instance: currentInst,
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
        }, false, "monotonic-grant-seq", step);

        const queuedInfo = {
          cause: "inactivity" as const,
          attempt: store.attempt,
          grantSeq: highestAcceptedGrant,
          elapsedMs: 240_000,
          activityVersion: watchdog.currentActivityVersion,
        };
        watchdog.noteActivity();
        assert.equal(watchdog.isExpiryStillCurrent(queuedInfo), false, "queued-expiry-revalidation" + ctx);
      }

      if (step === 10 && !expired) {
        attached = false;
        watchdog.onDetach();
        mono += 5_000;
        boot += 5_000;
        await watchdog.tick();
        const beforeLockdown = lockdownChecks;
        mono += 5_000;
        boot += 5_000 + 600_000;
        const fired = await watchdog.tick();
        assert.ok(lockdownChecks > beforeLockdown, "wake-grace-window" + ctx);
        assert.equal(fired, undefined, "wake-grace-window" + ctx);
        assert.equal(expired, false, "wake-grace-window" + ctx);
        assert.ok(
          config.disconnectBudgetMs - watchdog.disconnectElapsed >= watchdogBounds.wakeReconnectGraceMs,
          "wake-grace-window" + ctx,
        );
        for (let t = 0; t < 6; t += 1) {
          mono += 5_000;
          boot += 5_000;
          assert.equal(await watchdog.tick(), undefined, "wake-grace-window" + ctx);
        }
        attached = true;
        watchdog.onAttach();
        await sendGrant({
          grantSeq: highestAcceptedGrant + 1,
          attempt: store.attempt,
          guestBoot: currentBoot,
          epoch,
          instance: currentInst,
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
          resetInactivity: true,
        }, true, "grant-binding", step);
      }

      if (step === 25 && !expired) {
        attached = false;
        watchdog.onDetach();
        mono += 5_000;
        boot += 5_000 + 600_000;
        assert.equal(await watchdog.tick(), undefined, "wake-grace-window" + ctx);
        let cause: string | undefined;
        for (let t = 0; t < watchdogBounds.wakeReconnectGraceMs / 5_000; t += 1) {
          mono += 5_000;
          boot += 5_000;
          cause = await watchdog.tick();
          if (t < watchdogBounds.wakeReconnectGraceMs / 5_000 - 1) {
            assert.equal(cause, undefined, "wake-grace-window" + ctx);
          }
        }
        assert.equal(cause, "disconnect", "truthful-drain" + ctx);
        assert.equal(expired, true, "truthful-drain" + ctx);
      }

      if (step === 30) {
        store.close();
        appendFileSync(join(dir, "out.jsonl"), '{"k":"o","n":9999');
        currentBoot = bootB;
        store = new StoreClass(dir, {
          guestBoot: currentBoot,
          initialWatchdog: config,
          tracer: sink,
          spriteName,
          sessionId,
        });
        assert.equal(store.acceptEpoch(epoch, currentInst), true, "grant-binding" + ctx);
        const published: OutEvent[] = [];
        const relaunchFrame: HostFrame = { k: "relaunch", n: ++nextN, argv: ["provider"] };
        await store.accept([relaunchFrame], actions, record => published.push(record));
        assert.equal(published.length, 1, "no-relaunch-after-expiry" + ctx);
        assert.equal(published[0].k, "x", "no-relaunch-after-expiry" + ctx);
        if (published[0].k === "x") {
          assert.equal(published[0].failed, "watchdog", "no-relaunch-after-expiry" + ctx);
        }
        assert.equal(store.isRunning, false, "no-relaunch-after-expiry" + ctx);

        await sendGrant({
          grantSeq: highestAcceptedGrant + 1,
          attempt: store.attempt,
          guestBoot: currentBoot,
          epoch,
          instance: currentInst,
          disconnectBudgetMs: 180_000,
          inactivityBudgetMs: 240_000,
        }, false, "no-relaunch-after-expiry", step);
      }

      if (step === 45) {
        const subDir = mkdtempSync(join(tmpdir(), "sprite-wd-midcrash-"));
        try {
          let mid = new StoreClass(subDir, { guestBoot: bootA, initialWatchdog: config });
          mid.acceptEpoch(1, inst(1));
          mid.append({ k: "started", pid: 77, cols: 80, rows: 24, attempt: 1 });
          mid.recordPendingExpiry({ attempt: 1, cause: "inactivity", grantSeq: 0, elapsedMs: 240_000 });
          mid.close();
          mid = new StoreClass(subDir, { guestBoot: bootB, initialWatchdog: config });
          assert.equal(mid.expiredAttempt, 1, "no-relaunch-after-expiry" + ctx);
          assert.ok(mid.pendingExpiry, "no-relaunch-after-expiry" + ctx);
          assert.equal(mid.isRunning, true, "no-relaunch-after-expiry" + ctx);
          mid.append({
            k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped",
            watchdog: mid.pendingExpiry,
          });
          mid.clearPendingExpiry();
          assert.equal(mid.pendingExpiry, undefined, "no-relaunch-after-expiry" + ctx);
          const pub: OutEvent[] = [];
          await mid.accept([{ k: "relaunch", n: 1, argv: ["provider"] }], actions, r => pub.push(r));
          assert.equal(pub[0]?.k, "x", "no-relaunch-after-expiry" + ctx);
          mid.close();
        } finally {
          rmSync(subDir, { recursive: true, force: true });
        }
      }

      if (step > 30 && random(5) === 0) {
        epoch += 1;
        currentInst = inst(epoch);
        assert.equal(store.acceptEpoch(epoch, currentInst), true, "grant-binding" + ctx);
      }
    }

    const result = checkSpriteSubstrateTrace(sink.steps(), {
      name: "sprite-runner-watchdog-sim",
      machine: "sprite-substrate",
      outcome: "terminal",
      required: [
        { kind: "watchdog.negotiated" },
        { kind: "watchdog.grant-ack", where: { accepted: true } },
        { kind: "watchdog.guest-expired" },
        { kind: "watchdog.relaunch-refused" },
      ],
    });
    assert.equal(result.ok, true, result.ok ? "" : `${result.failure.class}:${result.failure.rule}:${result.failure.detail}`);
  } finally {
    watchdog.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
