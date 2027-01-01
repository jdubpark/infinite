import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { initialAttention } from "@infinite/attention";
import { MemoryTraceSink } from "../packages/host/src/conformance/trace.js";
import { relayStartGuard } from "../packages/host/src/goal-relay-isolation.js";
import { LaunchHeldError } from "../packages/host/src/host-load.js";
import { SpriteBudget } from "../packages/host/src/sprites/budget.js";
import { CodexReviewLink } from "../packages/host/src/sprites/codex-link.js";
import { sealedIdleBreaker, SpriteIdleBreaker } from "../packages/host/src/sprites/idle-breaker.js";
import { MEMBER_SERVICE, SpriteSetupError } from "../packages/host/src/sprites/launch-guest.js";
import { SpriteLaunchDeferredError, SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "../packages/host/src/sprites/ledger.js";
import { SpriteLinkClient } from "../packages/host/src/sprites/link-client.js";
import { encodeLine, LEGACY_LINK_VERSION, LINK_VERSION, type OutRecord, type WatchdogAckFrame } from "../packages/host/src/sprites/link-protocol.js";
import { admissionSessions, liveSessions, sessionSlotCount } from "../packages/host/src/sprites/member-liveness.js";
import { SpritePty } from "../packages/host/src/sprites/member-pty.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { Sandbox } from "../packages/host/src/sprites/sandbox.js";
import type { SpriteHost, SpritesService } from "../packages/host/src/sprites/service.js";
import type { SpritesApi, SpriteWatchdogState } from "../packages/host/src/sprites/types.js";
import { SpriteInputs } from "../packages/host/src/sprites/worker-input.js";
import { SpriteWorkerRecovery } from "../packages/host/src/sprites/worker-resume.js";
import { TeamStepper } from "../packages/host/src/team-stepper.js";
import type { TeamMember } from "../packages/host/src/team-types.js";
import { prepareMemberScratch } from "../packages/host/src/team-workspace.js";
import type { WorkerState } from "../packages/host/src/types.js";
import {
  buildStepperHost, createRetentionHarness, createSubstrateApi, GOLDEN_USER, initRepoPair, makeSpritesConfig,
  makeTeamRunAndMember, seedRecoverySession,
} from "./fixtures/sprite-cost-sim-harness.js";

async function waitUntil(check: () => boolean, label: string, waitMs = 15_000) {
  const end = performance.now() + waitMs;
  while (!check()) {
    if (performance.now() > end) throw new Error("Timed out waiting for " + label);
    await delay(20);
  }
}

test("Codex SpritePty synchronous welcome and replayComplete start cleanly without client TDZ disconnect or SIGTERM", async t => {
  const sent: Record<string, unknown>[] = [];
  const boot = "11111111-1111-4111-8111-111111111111";
  const pins = ["a".repeat(40), "b".repeat(40), "c".repeat(64)];
  let streamCount = 0;
  const open = () => {
    streamCount += 1;
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const parsed = JSON.parse(chunk.toString("utf8")) as Record<string, unknown>;
        sent.push(parsed);
        if ("hello" in parsed) {
          stream.push(Buffer.from(
            encodeLine({ hello: { v: 3, lastApplied: 0, lastOut: 2, pending: [], caps: ["watchdog"], guestBoot: boot, attempt: 1 } })
            + encodeLine({ k: "started", n: 1, t: 100, pid: 44, cols: 80, rows: 24, attempt: 1 })
            + encodeLine({ k: "o", n: 2, t: 101, d: Buffer.from(JSON.stringify({ pins }) + "\n").toString("base64") }),
          ));
        }
        done();
      },
    });
    return stream;
  };

  let reviewStarted = false;
  const connectedChanges: boolean[] = [];
  const review = new CodexReviewLink(
    async () => {
      reviewStarted = true;
      return {
        id: "thread-1",
        async run() { await delay(500); },
      };
    },
    { runId: randomUUID(), memberId: "reviewer-1", revision: 1, role: "reviewer" },
    pins,
    "Review diff",
    { hooks: { url: "http://127.0.0.1:1", token: "tok" }, append: () => ({ seq: 1, at: new Date().toISOString(), type: "lifecycle", data: {} }) },
  );
  const pty = new SpritePty({
    name: "cost-m-codex",
    dir: "/var/lib/infinite-runner/codex",
    token: randomUUID(),
    epoch: 1,
    apiUrl: "https://example.invalid",
    apiVersion: "2026-12-01",
    linkVersion: LINK_VERSION,
    idleTimeoutMs: 30 * 60_000,
    watchdog: { disconnectBudgetMs: 60_000, inactivityBudgetMs: 120_000, stopGraceMs: 5_000 },
    codexReviewer: { url: "http://127.0.0.1:1", token: "tok", model: "gpt-5.4" },
  }, {
    url: "",
    token: randomUUID(),
    teamRunId: randomUUID(),
    channelRun: () => 1,
    review,
  }, {
    started() {},
    async flush() {},
    checkpoint() {},
    link() {},
    connected: up => connectedChanges.push(up),
    missing() {},
  }, open);
  t.after(() => pty.close());
  pty.onData(() => {});
  pty.onExit(() => {});

  await waitUntil(() => reviewStarted && sent.some(f => f.k === "wd"), "codex review start and grant");
  assert.equal(streamCount, 1);
  assert.equal(pty.online, true);
  assert.equal(sent.some(f => f.k === "s" && f.signal === "SIGTERM"), false);
  assert.equal(connectedChanges.includes(false), false);
});

test("SpritePty detachForHalt pauses renewals and reprobes in-process to replay guest exit", async t => {
  const sent: Record<string, unknown>[] = [];
  let opens = 0;
  let replayedExit = false;
  const open = () => {
    opens += 1;
    const currentOpen = opens;
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const parsed = JSON.parse(chunk.toString("utf8")) as Record<string, unknown>;
        sent.push(parsed);
        if ("hello" in parsed) {
          if (currentOpen === 1) {
            stream.push(Buffer.from(encodeLine({ hello: { v: 2, lastApplied: 0, lastOut: 0, pending: [] } })));
          } else {
            stream.push(Buffer.from(
              encodeLine({ hello: { v: 2, lastApplied: 0, lastOut: 2, pending: [] } })
              + encodeLine({ k: "started", n: 1, t: 100, pid: 12, cols: 80, rows: 24 })
              + encodeLine({ k: "x", n: 2, t: 200, code: null, signal: 9, lost: false, tailComplete: false, drain: "failed" }),
            ));
          }
        }
        done();
      },
    });
    return stream;
  };
  const pty = new SpritePty({
    name: "cost-m-halt",
    dir: "/var/lib/infinite-runner/halt",
    token: randomUUID(),
    epoch: 1,
    apiUrl: "https://example.invalid",
    apiVersion: "2026-12-01",
    linkVersion: LEGACY_LINK_VERSION,
  }, {
    url: "",
    token: randomUUID(),
    teamRunId: randomUUID(),
    channelRun: () => 1,
  }, {
    started() {},
    async flush() {},
    checkpoint() {},
    link() {},
    connected() {},
    missing() {},
  }, open);
  t.after(() => pty.close());
  pty.onData(() => {});
  pty.onExit(() => { replayedExit = true; });

  await waitUntil(() => pty.online, "v2 online");
  let reprobed = false;
  pty.detachForHalt(() => { reprobed = true; });
  assert.equal(pty.online, false);
  await waitUntil(() => reprobed && replayedExit && opens >= 2, "halt reprobe and guest exit replay", 5_000);
  assert.equal(sent.some(f => f.k === "wd"), false);

  const inputs = new SpriteInputs();
  inputs.restore({ seq: 1, at: new Date().toISOString(), type: "input-intent", data: { op: "stop", requestId: "req-stop" } }, () => "d");
  inputs.restore({ seq: 2, at: new Date().toISOString(), type: "input-result", data: { requestId: "req-stop", state: "delivered", spriteFrame: 1, spriteFinal: true } }, () => "d");
  inputs.welcome(1, () => ({ seq: 3, at: new Date().toISOString(), type: "input-result", data: {} }));
  assert.equal(inputs.retryStop("req-stop"), false);
  assert.equal(inputs.hasStop(), true);
});

test("Transient getSprite failure during written launch recovery defers safely across halt and retention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-b2ab-"));
  const key = randomBytes(32);
  const now = () => Date.parse("2026-12-29T12:00:00.000Z");
  try {
    const config = makeSpritesConfig(dir, "opt-in", "hold");
    const ledger = new SpriteLedger(dir, key, config.namePrefix, now);
    const fake = createSubstrateApi(now);
    const ownerLabel = spriteOwnerLabel(key);
    const baseCommit = "a".repeat(40);
    const golden = ledger.begin({ kind: "golden", key: "g" });
    await fake.api.createSprite({ name: golden.name, labels: [ownerLabel], autoIdle: false });
    ledger.activateGolden(golden.name, {
      commit: baseCommit,
      checkpoint: "golden-1111111111111111",
      user: GOLDEN_USER,
      identity: { projectId: "proj-a", setupHash: "1".repeat(64), runtimeDigest: "2".repeat(64), recipeVersion: 6 },
    });
    const runId = randomUUID();
    const memberId = "member-b2";
    const owner = { kind: "team-member" as const, runId, memberId };
    const rec = ledger.begin(owner);
    ledger.bindSource(rec.name, golden.name);
    await fake.api.forkSprite(golden.name, "golden-1111111111111111", { name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    await fake.api.putService(rec.name, MEMBER_SERVICE, { process: { argv: ["node"] }, restart: "always" });

    const gate = new SpriteBudget(config, ledger, fake.api, now);
    await gate.refresh();
    const launchesState = { recovered: false, active: new Set<string>() };
    const store = new SpriteLaunchStore(dir, key);
    store.save({
      phase: "written",
      owner,
      name: rec.name,
      source: golden.name,
      seed: { baseCommit },
      goldenCommit: baseCommit,
      checkpoint: "golden-1111111111111111",
      spec: {
        argv: ["claude", "-p", "hi"],
        cwd: SPRITE_WORK,
        scratch: SPRITE_SCRATCH,
        provider: "claude",
        env: {},
        cols: 80,
        rows: 24,
        user: GOLDEN_USER,
        hookToken: "a".repeat(32),
      },
      context: { ok: true },
    });

    const host: SpriteHost = { api: fake.api, ledger, gate, ownerLabel, launches: launchesState, smoke: undefined };
    const operations = new SpriteLaunches(host, store, { startedTimeoutMs: 100 });
    fake.setOutage(true);
    await assert.rejects(
      operations.launch({
        owner,
        source: golden.name,
        seed: { baseCommit },
        spec: store.get(owner)!.phase === "written" ? (store.get(owner) as Extract<ReturnType<typeof store.get>, { phase: "written" }>).spec : undefined!,
        context: { ok: true },
      }),
      error => error instanceof SpriteLaunchDeferredError && error instanceof LaunchHeldError,
    );
    assert.equal(ledger.get(rec.name)?.state, "live");
    assert.equal(store.get(owner)?.phase, "written");
    assert.equal(operations.held(rec.name), true);

    const { run, member } = makeTeamRunAndMember({
      runId,
      memberId,
      sessionId: randomUUID(),
      spriteName: rec.name,
      cwd: dir,
      workspace: dir,
      baseCommit,
      nowIso: new Date(now()).toISOString(),
    });
    member.status = "queued";
    const memberWork = new SpriteMemberWork(
      { api: fake.api, ledger, ownerLabel, operations, launches: launchesState },
      undefined,
      60,
      now,
    );
    assert.equal(memberWork.launchHeld(rec.name), true);

    const { host: stepperHost, stored: stepperStored } = buildStepperHost({
      run,
      memberWork,
      workerState: () => ({
        status: "unavailable",
        seq: 0,
        screen: "",
        attention: initialAttention(new Date(now()).toISOString(), false),
      }),
      tracer: new MemoryTraceSink(),
      now,
      onBlock() {},
    });
    (stepperStored as { halt?: "pause" }).halt = "pause";
    const guard = relayStartGuard({
      records: new Map([[runId, stepperStored]]) as unknown as Parameters<typeof relayStartGuard>[0]["records"],
      config: {} as Parameters<typeof relayStartGuard>[0]["config"],
      options: undefined,
      manager: { projectContexts: { snapshot: () => undefined } } as unknown as Parameters<typeof relayStartGuard>[0]["manager"],
      relayPermissions: {} as Parameters<typeof relayStartGuard>[0]["relayPermissions"],
    });
    assert.throws(() => guard(owner, rec.name, "claude"), SpriteSetupError);

    const stepper = new TeamStepper(stepperHost);
    await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
    assert.equal(member.status, "unavailable");
    assert.equal((stepperStored as { halt?: "pause" }).halt, "pause");

    member.status = "stopped";
    run.status = "cancelled";
    const { retention, stored: retStored } = createRetentionHarness({
      stateDir: dir,
      run,
      memberWork,
      sprites: { ledger, launches: launchesState, operations } as unknown as Parameters<typeof createRetentionHarness>[0]["sprites"],
      now,
    });
    await retention.retire(retStored as unknown as Parameters<typeof retention.retire>[0]);
    await Promise.all([...retention.retiringSprites.values()]);
    assert.equal(ledger.get(rec.name)?.state, "live");

    member.status = "unavailable";
    (stepperStored as { halt?: "pause" }).halt = "pause";
    ledger.retire(rec.name, new Date(now()).toISOString());
    store.save({ phase: "failed", owner, name: rec.name, reason: "Missing member Sprite", cleanup: "none" });
    fake.setOutage(false);
    await fake.api.deleteSprite(rec.name);
    await operations.recover();
    await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
    assert.equal(member.status, "stopped");
    assert.equal((stepperStored as { halt?: "pause" }).halt, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real runner attached inactivity drain completes without deadlock and marks failed transcript transfer untruthful-free", async () => {
  for (const transcriptStatus of [200, 503] as const) {
    const dir = mkdtempSync(join(tmpdir(), "sprite-h4-drain-"));
    const clockFile = join(dir, "clock.json");
    const transcriptFile = join(dir, "session.jsonl");
    const childScript = join(dir, "coop.mjs");
    const harnessScript = join(dir, "serve-harness.mts");
    const runnerUrl = pathToFileURL(resolve("packages/host/src/sprites/runner.ts")).href;
    const transcriptBody = '{"type":"assistant","text":"hello"}\n';
    writeFileSync(transcriptFile, transcriptBody, { mode: 0o600 });
    writeFileSync(clockFile, JSON.stringify({ mono: 1000, boot: 1000 }), { mode: 0o600 });
    writeFileSync(childScript, `
process.on("SIGTERM", () => process.exit(0));
process.stdout.write("ready\\n");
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
      hookWaitMs: 2_000,
      watchdog: {
        enabled: true,
        disconnectBudgetMs: 60_000,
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
const readClock = () => JSON.parse(readFileSync(clockFile, "utf8"));
serve(dir, dir + "/launch.json", undefined, {
  clock: { monoMs: () => readClock().mono, bootMs: () => readClock().boot },
  watchdogIntervalMs: 25,
}).catch(error => {
  console.error(error);
  process.exit(1);
});
`, { mode: 0o600 });

    const child = spawn(process.execPath, ["--import", "tsx", harnessScript, dir, clockFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const readRecords = (): OutRecord[] => {
      const outFile = join(dir, "out.jsonl");
      if (!existsSync(outFile)) return [];
      return readFileSync(outFile, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as OutRecord);
    };
    let link: SpriteLinkClient | undefined;
    try {
      await waitUntil(() => existsSync(join(dir, "attach.sock")) && readRecords().some(r => r.k === "started"), "runner start");
      let acked: WatchdogAckFrame["wda"] | undefined;
      let negotiatedBoot = "";
      let negotiatedAttempt = 1;
      let grantSent = false;
      const hookPaths: string[] = [];
      link = new SpriteLinkClient({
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
          grantSent = link!.sendWatchdogGrant({
            grantSeq: 1,
            attempt: negotiatedAttempt,
            guestBoot: negotiatedBoot,
            disconnectBudgetMs: 60_000,
            inactivityBudgetMs: 60_000,
          });
        },
        onWatchdogAck(ack) { acked = ack; },
        onRecord() {},
        async onHook(frame) {
          hookPaths.push(frame.path);
          if (frame.path === "/hook/drain") {
            return {
              status: 200,
              type: "application/json",
              body: JSON.stringify({ transcript: { path: transcriptFile, after: 0, drain: 1 } }),
            };
          }
          if (frame.path === "/hook/transcript") {
            if (transcriptStatus !== 200) return { status: transcriptStatus, type: "", body: "" };
            const parsed = JSON.parse(frame.body) as { offset: number; text?: string };
            const after = parsed.offset + (parsed.text ? Buffer.byteLength(parsed.text, "utf8") : 0);
            return { status: 200, type: "application/json", body: JSON.stringify({ after }) };
          }
          return { status: 204, type: "", body: "" };
        },
      });
      await waitUntil(() => acked?.accepted === true, "grant ack");
      await delay(80);
      const writeClock = (mono: number, boot: number) => {
        const tmp = clockFile + ".tmp";
        writeFileSync(tmp, JSON.stringify({ mono, boot }), { mode: 0o600 });
        renameSync(tmp, clockFile);
      };
      writeClock(25_000, 25_000);
      await delay(80);
      writeClock(50_000, 50_000);
      await delay(80);
      writeClock(75_000, 75_000);
      await waitUntil(() => readRecords().some(r => r.k === "x"), "inactivity drain exit", 10_000);
      const exitRecord = readRecords().find((r): r is Extract<OutRecord, { k: "x" }> => r.k === "x");
      assert.ok(exitRecord);
      assert.equal(exitRecord.watchdog?.cause, "inactivity");
      assert.ok(hookPaths.includes("/hook/drain"));
      assert.ok(hookPaths.includes("/hook/transcript"));
      if (transcriptStatus === 200) {
        assert.equal(exitRecord.drain, "complete");
        assert.equal(exitRecord.tailComplete, true);
      } else {
        assert.equal(exitRecord.drain, "failed");
        assert.equal(exitRecord.tailComplete, false);
      }
    } finally {
      link?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit").catch(() => {});
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("Sandbox process inspection fails closed on error and runner retries containment until verified", async () => {
  let inspectCalls = 0;
  const failingSandbox = new Sandbox({ uid: 1201, gid: 1202 }, {
    async run(cmd) {
      if (cmd.argv.includes("-e") && cmd.argv[2]?.includes("/proc")) {
        inspectCalls += 1;
        throw new Error("EACCES reading /proc");
      }
      return "";
    },
  });
  await assert.rejects(failingSandbox.hasAgentProcesses(performance.now() + 1_000));
  assert.equal(await failingSandbox.terminateAndVerifyAgentProcesses(performance.now() + 1_000), false);
  assert.ok(inspectCalls >= 1);

  const dir = mkdtempSync(join(tmpdir(), "sprite-b3-retry-"));
  const clockFile = join(dir, "clock.json");
  const flagFile = join(dir, "allow-verify.flag");
  const childScript = join(dir, "coop.mjs");
  const harnessScript = join(dir, "serve-harness.mts");
  const runnerUrl = pathToFileURL(resolve("packages/host/src/sprites/runner.ts")).href;
  const sandboxUrl = pathToFileURL(resolve("packages/host/src/sprites/sandbox.ts")).href;
  writeFileSync(clockFile, JSON.stringify({ mono: 1000, boot: 1000 }), { mode: 0o600 });
  writeFileSync(childScript, `
process.on("SIGTERM", () => process.exit(0));
process.stdout.write("ready\\n");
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
    watchdog: {
      enabled: true,
      disconnectBudgetMs: 30_000,
      inactivityBudgetMs: 60_000,
      stopGraceMs: 5_000,
      drainGraceMs: 5_000,
    },
  }), { mode: 0o600 });
  writeFileSync(harnessScript, `
import { existsSync, readFileSync } from "node:fs";
import { serve } from ${JSON.stringify(runnerUrl)};
import { Sandbox } from ${JSON.stringify(sandboxUrl)};
const dir = process.argv[2];
const clockFile = process.argv[3];
const flagFile = process.argv[4];
const readClock = () => JSON.parse(readFileSync(clockFile, "utf8"));
const sandbox = new Sandbox({ uid: 1201, gid: 1202 }, {
  async run(cmd) {
    if (cmd.argv.includes("-e") && cmd.argv[2]?.includes("/proc")) {
      if (!existsSync(flagFile)) throw new Error("inspection failed");
      return "0";
    }
    return "";
  },
});
sandbox.lockdown = async () => {};
sandbox.intact = async () => !existsSync(dir + "/in.json");
serve(dir, dir + "/launch.json", undefined, {
  clock: { monoMs: () => readClock().mono, bootMs: () => readClock().boot },
  watchdogIntervalMs: 25,
  containmentRetryMs: 40,
  sandbox,
}).catch(error => {
  console.error(error);
  process.exit(1);
});
`, { mode: 0o600 });

  const child = spawn(process.execPath, ["--import", "tsx", harnessScript, dir, clockFile, flagFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const readRecords = (): OutRecord[] => {
    const outFile = join(dir, "out.jsonl");
    if (!existsSync(outFile)) return [];
    return readFileSync(outFile, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as OutRecord);
  };
  try {
    await waitUntil(() => existsSync(join(dir, "attach.sock")) && readRecords().some(r => r.k === "started"), "b3 runner start");
    await delay(100);
    const writeClock = (mono: number, boot: number) => {
      const tmp = clockFile + ".tmp";
      writeFileSync(tmp, JSON.stringify({ mono, boot }), { mode: 0o600 });
      renameSync(tmp, clockFile);
    };
    for (const ms of [11_000, 21_000, 31_000, 41_000, 51_000]) {
      writeClock(ms, ms);
      await delay(100);
    }
    const readCheckpoint = () => {
      const inPath = join(dir, "in.json");
      if (!existsSync(inPath)) return undefined;
      try {
        return JSON.parse(readFileSync(inPath, "utf8")) as { watchdog?: { pendingExpiry?: unknown; expiredAttempt?: number } };
      } catch {
        return undefined;
      }
    };
    await waitUntil(() => Boolean(readCheckpoint()?.watchdog?.pendingExpiry), "pendingExpiry recorded");
    await delay(700);
    assert.equal(readRecords().some(r => r.k === "x"), false, "terminal exit must wait for verified containment");

    writeFileSync(flagFile, "ok", { mode: 0o600 });
    await waitUntil(
      () => readRecords().some(r => r.k === "x") && readCheckpoint()?.watchdog?.pendingExpiry === undefined,
      "verified containment terminal exit and cleared pendingExpiry",
      10_000,
    );
    const exitRecord = readRecords().find((r): r is Extract<OutRecord, { k: "x" }> => r.k === "x");
    assert.ok(exitRecord && exitRecord.watchdog?.cause === "disconnect");
    const checkpoint = readCheckpoint();
    assert.equal(checkpoint?.watchdog?.pendingExpiry, undefined);
    assert.equal(checkpoint?.watchdog?.expiredAttempt, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TeamStepper collects before retrying a Sprite scout and syncs watchdog plus breaker on report arrival", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-b4-h6-stepper-"));
  const key = randomBytes(32);
  const now = () => Date.parse("2026-12-29T12:00:00.000Z");
  try {
    const config = makeSpritesConfig(dir, "opt-in", "hold");
    const ownerLabel = spriteOwnerLabel(key);
    const ledger = new SpriteLedger(dir, key, config.namePrefix, now);
    const breaker = new SpriteIdleBreaker(sealedIdleBreaker(dir, key), now);
    const fake = createSubstrateApi(now);
    const repoRoot = join(dir, "repos");
    mkdirSync(repoRoot, { recursive: true });
    const { hostCwd, guestCwd, scratchDir, baseCommit } = initRepoPair(repoRoot);
    const golden = ledger.begin({ kind: "golden", key: "g" });
    await fake.api.createSprite({ name: golden.name, labels: [ownerLabel], autoIdle: false });
    ledger.activateGolden(golden.name, {
      commit: baseCommit,
      checkpoint: "golden-1111111111111111",
      user: GOLDEN_USER,
      identity: { projectId: "proj-a", setupHash: "1".repeat(64), runtimeDigest: "2".repeat(64), recipeVersion: 6 },
    });

    const runId = randomUUID();
    const scoutId = "scout-1";
    const scoutSession = randomUUID();
    const scoutRec = ledger.begin({ kind: "team-member", runId, memberId: scoutId });
    ledger.bindSource(scoutRec.name, golden.name);
    await fake.api.forkSprite(golden.name, "golden-1111111111111111", { name: scoutRec.name, labels: [ownerLabel] });
    ledger.markLive(scoutRec.name);
    fake.bindWorkdirs(scoutRec.name, guestCwd, scratchDir);
    const runWs = join(dir, "team-ws", runId, "integration");
    mkdirSync(runWs, { recursive: true, mode: 0o700 });
    const scoutScratch = prepareMemberScratch(runWs, scoutId);
    const { run, member: scout } = makeTeamRunAndMember({
      runId,
      memberId: scoutId,
      sessionId: scoutSession,
      spriteName: scoutRec.name,
      cwd: hostCwd,
      workspace: runWs,
      scratchDirectory: scoutScratch,
      baseCommit,
      nowIso: new Date(now()).toISOString(),
    });
    scout.role = "scout";
    scout.taskId = "read-1";

    const memberWork = new SpriteMemberWork({ api: fake.api, ledger, idleBreaker: breaker, ownerLabel }, undefined, 60, now);
    let preparedRetry = false;
    let failedRead = false;
    const { host: scoutHost, stored: scoutStored } = buildStepperHost({
      run,
      memberWork,
      workerState: () => ({
        status: "exited",
        exitCode: 1,
        seq: 0,
        screen: "",
        attention: initialAttention(new Date(now()).toISOString(), false),
      }),
      tracer: new MemoryTraceSink(),
      now,
      onBlock() {},
    });
    (scoutHost as unknown as { readPool: unknown }).readPool = {
      findMemberStep: () => ({ request: { id: "req-1" }, step: { id: "step-1" } }),
      findScoutTask: () => ({ id: "read-1", prompt: "inspect" }),
      canRetry: () => true,
      markStarted: () => ({ ok: true as const }),
      failMemberStep: () => { failedRead = true; },
      nextLeadResume: () => undefined,
      nextReadySteps: () => [],
      formatFindingsFeedback: () => undefined,
    };
    (scoutHost as unknown as { prepareMember: (s: unknown, r: string, t: unknown, f: string, cb?: (m: TeamMember) => void) => void }).prepareMember = (_s, _r, _t, _f, cb) => {
      preparedRetry = true;
      const next: TeamMember = { ...scout, memberId: "scout-2", sessionId: randomUUID(), status: "queued" };
      run.members.push(next);
      cb?.(next);
    };
    const scoutStepper = new TeamStepper(scoutHost);
    await scoutStepper.step(scoutStored as unknown as Parameters<TeamStepper["step"]>[0]);
    assert.equal(preparedRetry, true);
    assert.equal(failedRead, false);
    assert.ok(scout.sprite?.collected);

    const implId = "impl-report";
    const implSession = randomUUID();
    const implRec = ledger.begin({ kind: "team-member", runId, memberId: implId });
    ledger.bindSource(implRec.name, golden.name);
    await fake.api.forkSprite(golden.name, "golden-1111111111111111", { name: implRec.name, labels: [ownerLabel] });
    ledger.markLive(implRec.name);
    fake.bindWorkdirs(implRec.name, guestCwd, scratchDir);
    const implScratch = prepareMemberScratch(runWs, implId);
    const { run: run2, member: impl } = makeTeamRunAndMember({
      runId,
      memberId: implId,
      sessionId: implSession,
      spriteName: implRec.name,
      cwd: hostCwd,
      workspace: runWs,
      scratchDirectory: implScratch,
      baseCommit,
      nowIso: new Date(now()).toISOString(),
    });
    impl.sprite!.watchdog = {
      phase: "disconnected",
      attempt: 1,
      grantSeq: 2,
      disconnectedAt: new Date(now() - 60_000).toISOString(),
      advisoryExpiryAt: new Date(now() + 60_000).toISOString(),
    };
    impl.report = { kind: "question", question: "Continue?" };
    impl.status = "reported";
    run2.decisions.push({
      id: randomUUID(),
      revision: 1,
      memberId: implId,
      question: "Continue?",
      createdAt: new Date(now()).toISOString(),
      answer: "yes",
      answeredAt: new Date(now()).toISOString(),
      answeredBy: "owner",
    });
    const exitedState: WorkerState = {
      status: "exited",
      exitCode: 0,
      seq: 3,
      screen: "",
      attention: initialAttention(new Date(now()).toISOString(), false),
      spriteUnexpectedSuspend: { spriteName: implRec.name, observedStatus: "suspended", idleTimeoutMs: 30 * 60_000, at: new Date(now()).toISOString() },
    };
    const { host: implHost, stored: implStored } = buildStepperHost({
      run: run2,
      memberWork,
      workerState: () => exitedState,
      tracer: new MemoryTraceSink(),
      now,
      onBlock() {},
    });
    (implHost as unknown as { stopped: () => Promise<WorkerState> }).stopped = async () => exitedState;
    (implHost as unknown as { consume: (s: unknown, m: TeamMember) => void }).consume = (_s, m) => {
      m.status = "waiting";
      m.exitConfirmedAt = new Date(now()).toISOString();
    };
    const implStepper = new TeamStepper(implHost);
    const nextStep = () => implStepper.step(implStored as unknown as Parameters<TeamStepper["step"]>[0]);
    await nextStep();
    assert.equal(breaker.isTripped(), true);
    assert.equal(impl.sprite?.watchdog?.phase, "active");
    await waitUntil(() => Boolean(impl.sprite?.collected), "the final collect of the exited member");
    await nextStep();
    assert.equal(run2.members.length, 2, "answered question after confirmed exit and collect must admit replacement");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("member-liveness releases slots on confirmed exit, retiring, deleted, or confirmed absence despite stale unconfirmed phase", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-liveness-r3-"));
  const key = randomBytes(32);
  const now = () => Date.parse("2026-12-29T12:00:00.000Z");
  try {
    const ledger = new SpriteLedger(dir, key, "cost-", now);
    const fake = createSubstrateApi(now);
    const ownerLabel = spriteOwnerLabel(key);
    const runId = randomUUID();
    const memberId = "m-live";
    const rec = ledger.begin({ kind: "team-member", runId, memberId });
    await fake.api.createSprite({ name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    const runtime = {
      transport: "sprite" as const,
      location: "cloud" as const,
      id: randomUUID(),
      sprite: { name: rec.name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH },
    };
    const staleWatchdog: SpriteWatchdogState = {
      phase: "lease-expired-unconfirmed",
      attempt: 1,
      grantSeq: 2,
      disconnectedAt: new Date(now() - 20 * 60_000).toISOString(),
      advisoryExpiryAt: new Date(now() - 5 * 60_000).toISOString(),
    };
    const baseRow = {
      id: randomUUID(),
      status: "unavailable" as const,
      seq: 1,
      runtime,
      spriteWatchdog: staleWatchdog,
      attention: initialAttention(new Date(now()).toISOString(), false),
      team: { runId, memberId, revision: 1, role: "implementer" as const },
    };

    assert.equal(admissionSessions([baseRow], { ledger }, false).length, 1);
    assert.equal(sessionSlotCount([baseRow], [], new Map(), { ledger }), 1);

    const exitedRow = { ...baseRow, status: "exited" as const, exitCode: 0 };
    assert.equal(admissionSessions([exitedRow], { ledger }, false).length, 0);
    assert.equal((await liveSessions([exitedRow], { ledger, api: fake.api }, false)).length, 0);

    ledger.retire(rec.name, new Date(now() + 60_000).toISOString());
    assert.equal(admissionSessions([baseRow], { ledger }, false).length, 0);
    assert.equal(sessionSlotCount([baseRow], [], new Map(), { ledger }), 0);

    await fake.api.deleteSprite(rec.name);
    assert.equal((await liveSessions([baseRow], { ledger, api: fake.api }, false)).length, 0);
    ledger.markDeleted(rec.name);
    assert.equal(admissionSessions([baseRow], { ledger }, false).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SpriteWorkerRecovery advances persisted active watchdog to disconnected and lease-expired-unconfirmed during API outage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-h9-outage-"));
  const key = randomBytes(32);
  const nowMs = Date.now();
  try {
    const config = makeSpritesConfig(dir, "opt-in", "hold");
    const ownerLabel = spriteOwnerLabel(key);
    const ledger = new SpriteLedger(dir, key, config.namePrefix, () => nowMs);
    const fake = createSubstrateApi(() => nowMs);
    const sink = new MemoryTraceSink();
    const runId = randomUUID();
    const memberId = "m-outage";
    const sessionId = randomUUID();
    const rec = ledger.begin({ kind: "team-member", runId, memberId });
    await fake.api.createSprite({ name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    const launchStore = new SpriteLaunchStore(dir, key);
    launchStore.save({
      phase: "started",
      owner: { kind: "team-member", runId, memberId },
      name: rec.name,
      record: { k: "started", n: 1, t: nowMs, pid: 55, cols: 80, rows: 24, attempt: 1 },
      linkVersion: LINK_VERSION,
      provider: "claude",
    });
    const { run, member } = makeTeamRunAndMember({
      runId,
      memberId,
      sessionId,
      spriteName: rec.name,
      cwd: dir,
      workspace: dir,
      baseCommit: "a".repeat(40),
      nowIso: new Date(nowMs - 25 * 60_000).toISOString(),
    });
    const session = seedRecoverySession({
      stateDir: dir,
      key,
      run,
      member,
      spriteName: rec.name,
      watchdog: {
        phase: "active",
        attempt: 1,
        grantSeq: 3,
        disconnectBudgetMs: 15 * 60_000,
        inactivityBudgetMs: 60 * 60_000,
        lastTransportAt: new Date(nowMs - 20 * 60_000).toISOString(),
      },
      lastActivityAt: new Date(nowMs - 20 * 60_000).toISOString(),
    });
    const statusPath = join(dir, "sessions", sessionId, "status.sealed");
    const savedState = readFileSync(statusPath, "utf8");
    assert.ok(savedState.length > 0);
    run.status = "cancelled";
    run.revision = 2;
    const haltedSession = seedRecoverySession({
      stateDir: dir,
      key,
      run: { ...run, revision: 1 },
      member,
      spriteName: rec.name,
      watchdog: {
        phase: "active",
        attempt: 1,
        grantSeq: 3,
        disconnectBudgetMs: 15 * 60_000,
        inactivityBudgetMs: 60 * 60_000,
        lastTransportAt: new Date(nowMs - 20 * 60_000).toISOString(),
      },
      lastActivityAt: new Date(nowMs - 20 * 60_000).toISOString(),
    });
    void session;
    const statusFile = join(dir, "sessions", sessionId, "status.sealed");
    const { unseal, writeSealed } = await import("../packages/host/src/vault.js");
    const sealed = unseal<WorkerState>(key, sessionId + ":status", readFileSync(statusFile, "utf8"));
    writeSealed(statusFile, key, sessionId + ":status", { ...sealed, spriteHaltRequested: true });
    fake.setOutage(true);
    const stored = { run };
    const recovery = new SpriteWorkerRecovery(
      {
        manager: {
          config: { stateDir: dir, agents: { claude: { command: "claude", args: [] } } },
          key,
          meta: () => ({ session: haltedSession }),
          socketTarget: { runDir: dir },
        },
        records: new Map([[runId, stored]]),
        closed: false,
        enqueue: async (_id, work) => work(),
        save() {},
        event() {},
        sealedRun: () => run,
      } as unknown as ConstructorParameters<typeof SpriteWorkerRecovery>[0],
      {
        config,
        api: fake.api as SpritesApi,
        ledger,
        ownerLabel,
        launches: { recovered: true, active: new Set<string>() },
        operations: { store: launchStore },
        tracer: sink,
        workerBootstrap: async () => { throw new Error("unreachable during outage"); },
      } as unknown as SpritesService,
      async () => {},
      async () => true,
      sink,
    );
    await recovery.detect(sessionId);
    assert.equal(ledger.get(rec.name)?.watchdog?.phase, "lease-expired-unconfirmed");
    assert.ok(ledger.get(rec.name)?.watchdog?.advisoryExpiryAt);
    assert.ok(sink.steps().some(step => step.kind === "watchdog.host-unconfirmed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
