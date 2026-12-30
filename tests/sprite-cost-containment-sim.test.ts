import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import test from "node:test";
import { initialAttention } from "@infinite/attention";
import { checkSpriteSubstrateTrace } from "../packages/host/src/conformance/sprite-substrate-machine.js";
import { armSeam, MemoryTraceSink, type ConformanceTracer } from "../packages/host/src/conformance/trace.js";
import { SpriteAlertFeed } from "../packages/host/src/sprites/alerts.js";
import { SpriteBudget } from "../packages/host/src/sprites/budget.js";
import { spriteCostContainmentSchema, spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import { isUnexpectedSuspend, sealedIdleBreaker, SpriteIdleBreaker } from "../packages/host/src/sprites/idle-breaker.js";
import { assertSpriteIdlePolicy, forkMember, MEMBER_SERVICE, SpriteSetupError } from "../packages/host/src/sprites/launch-guest.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "../packages/host/src/sprites/ledger.js";
import { encodeLine, LINK_VERSION, type RunnerFrame, type WelcomeV3 } from "../packages/host/src/sprites/link-protocol.js";
import { admissionSessions, sessionSlotCount, spriteAdmissionLive } from "../packages/host/src/sprites/member-liveness.js";
import { SpritePty } from "../packages/host/src/sprites/member-pty.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import type { SpriteHost, SpritesService } from "../packages/host/src/sprites/service.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { isSuspendedSpriteStatus, type SpriteIdlePolicy, type SpritesApi, type SpriteWatchdogState } from "../packages/host/src/sprites/types.js";
import { SpriteWorkerRecovery } from "../packages/host/src/sprites/worker-resume.js";
import { canAdmitSpriteReplacement, TeamStepper } from "../packages/host/src/team-stepper.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import type { Bootstrap, WorkerState } from "../packages/host/src/types.js";
import {
  buildStepperHost, createRetentionHarness, createSubstrateApi, git, GOLDEN_USER, initRepoPair, makeSpritesConfig,
  makeTeamRunAndMember, seedRecoverySession,
} from "./fixtures/sprite-cost-sim-harness.js";

const COST_MUTANTS = [
  "no-time-based-replacement",
  "no-auto-discard-on-suspend",
  "slot-retained-while-unconfirmed",
  "lockdown-before-wake-collect",
  "idle-config-fail-closed",
  "budget-ordering",
  "sweep-preserves-suspended",
] as const;

type CostMutant = typeof COST_MUTANTS[number];

async function simulateCostContainment(seed: number, mutant?: CostMutant) {
  let rng = seed;
  const nextRand = (bound: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * bound);
  };

  const dir = mkdtempSync(join(tmpdir(), "sprite-cost-sim-"));
  const key = randomBytes(32);
  let clockMs = Date.parse("2026-12-29T12:00:00.000Z");
  const now = () => clockMs;
  const sink = new MemoryTraceSink();

  try {
    const misordered = {
      watchdog: { enabled: true, disconnectMinutes: 20, inactivityMinutes: 60, codexDisconnectSeconds: 3600, stopGraceSeconds: 15, drainGraceSeconds: 15 },
      substrateIdle: { mode: "opt-in", projects: ["proj-a"], idleTimeoutMinutes: 30, onUnexpectedSuspend: "hold" },
    };
    const parsedBad = mutant === "budget-ordering"
      ? {
          success: spriteCostContainmentSchema.shape.watchdog.safeParse(misordered.watchdog).success
            && spriteCostContainmentSchema.shape.substrateIdle.safeParse(misordered.substrateIdle).success,
        }
      : spriteCostContainmentSchema.safeParse(misordered);
    assert.equal(parsedBad.success, false, "budget-ordering seed=" + seed);

    const config = makeSpritesConfig(dir, "opt-in", "hold");
    const ledger = new SpriteLedger(dir, key, config.namePrefix, now, sink);
    const breaker = new SpriteIdleBreaker(sealedIdleBreaker(dir, key), now);
    let corruptScratch = "";
    const fake = createSubstrateApi(now, { corruptScratch: () => corruptScratch });
    const ownerLabel = spriteOwnerLabel(key);
    const gate = new SpriteBudget(config, ledger, fake.api, now, undefined, breaker);
    await gate.refresh();
    const host: SpriteHost = {
      api: fake.api,
      ledger,
      gate,
      ownerLabel,
      launches: { recovered: true, active: new Set() },
      smoke: undefined,
    };

    const goldenRec = ledger.begin({ kind: "golden", key: "golden-proj-a" });
    await fake.api.createSprite({ name: goldenRec.name, labels: [ownerLabel], autoIdle: false });
    const repoRoot = join(dir, "repos");
    mkdirSync(repoRoot, { recursive: true });
    const { hostCwd, guestCwd, scratchDir, baseCommit } = initRepoPair(repoRoot);
    ledger.activateGolden(goldenRec.name, {
      commit: baseCommit,
      checkpoint: "golden-1111111111111111",
      user: GOLDEN_USER,
      identity: { projectId: "proj-a", setupHash: "1".repeat(64), runtimeDigest: "2".repeat(64), recipeVersion: 6 },
    });

    const warmFake = createSubstrateApi(now, { tamperWarmOnUpdate: true });
    const badCheckLedger = new SpriteLedger(mkdtempSync(join(dir, "failclosed-")), key, config.namePrefix, now);
    const badGolden = badCheckLedger.begin({ kind: "golden", key: "g" });
    await warmFake.api.createSprite({ name: badGolden.name, labels: [ownerLabel], autoIdle: false });
    badCheckLedger.activateGolden(badGolden.name, {
      commit: baseCommit,
      checkpoint: "golden-1111111111111111",
      user: GOLDEN_USER,
      identity: { projectId: "proj-a", setupHash: "1".repeat(64), runtimeDigest: "2".repeat(64), recipeVersion: 6 },
    });
    const badMember = badCheckLedger.begin({ kind: "team-member", runId: "r-bad", memberId: "m-bad" });
    badCheckLedger.bindSource(badMember.name, badGolden.name);
    const badHost: SpriteHost = {
      api: warmFake.api,
      ledger: badCheckLedger,
      gate,
      ownerLabel,
      launches: { recovered: true, active: new Set() },
      smoke: undefined,
    };
    const policy: SpriteIdlePolicy = { mode: "suspend", idleTimeoutMs: 30 * 60_000 };
    await assert.rejects(
      forkMember(
        badHost,
        { name: badMember.name, source: badGolden.name, checkpoint: "golden-1111111111111111", idlePolicy: policy },
        "infinite-member",
        sink,
        mutant === "idle-config-fail-closed" ? () => {} : assertSpriteIdlePolicy,
      ),
      SpriteSetupError,
      "idle-config-fail-closed seed=" + seed,
    );
    const readback = await warmFake.api.getSprite(badMember.name);
    assert.ok(readback);
    assert.throws(() => assertSpriteIdlePolicy(readback, policy), SpriteSetupError, "idle-config-fail-closed seed=" + seed);

    const runId = randomUUID();
    const memberId = "member-main";
    const sessionId = randomUUID();
    const reservation = gate.reserve({ kind: "team-member", runId, memberId }, { substrateIdle: true });
    assert.equal(reservation.admitted, true);
    const spriteName = reservation.record.name;
    ledger.bindSource(spriteName, goldenRec.name);
    await forkMember(
      host,
      { name: spriteName, source: goldenRec.name, checkpoint: "golden-1111111111111111", idlePolicy: policy },
      "infinite-member",
      sink,
    );
    ledger.markLive(spriteName);
    ledger.setIdlePolicy(spriteName, policy);
    fake.bindWorkdirs(spriteName, guestCwd, scratchDir);
    writeFileSync(join(guestCwd, "tracked.txt"), "guest-change\n");
    writeFileSync(join(scratchDir, "note.txt"), "evidence-note\n");

    const runWorkspace = join(dir, "team-ws", runId, "integration");
    mkdirSync(runWorkspace, { recursive: true, mode: 0o700 });
    const hostScratch = prepareMemberScratch(runWorkspace, memberId);
    const { run, member } = makeTeamRunAndMember({
      runId,
      memberId,
      sessionId,
      spriteName,
      cwd: hostCwd,
      workspace: runWorkspace,
      scratchDirectory: hostScratch,
      baseCommit,
      nowIso: new Date(now()).toISOString(),
    });
    const stored = { run };
    const records = new Map([[runId, stored]]);

    const memberWork = new SpriteMemberWork(
      { api: fake.api, ledger, idleBreaker: breaker, ownerLabel, tracer: sink },
      undefined,
      60,
      now,
      {
        records: records as unknown as Map<string, { run: TeamRun }>,
        save() {},
        closed: false,
        block() {},
        enqueue: async (_id, work) => work(),
        commands: new Map(),
      } as unknown as ConstructorParameters<typeof SpriteMemberWork>[4],
      sink,
    );

    const sweep = new SpriteSweep(
      config,
      ledger,
      fake.api,
      ownerLabel,
      now,
      () => false,
      async (name, missing) => {
        if (mutant === "sweep-preserves-suspended" && !missing) {
          const summary = await fake.api.getSprite(name);
          if (summary && isSuspendedSpriteStatus(summary.status)) {
            ledger.retire(name, new Date(now()).toISOString());
            return;
          }
        }
        await memberWork.reconcile(name, missing);
      },
      sink,
      breaker,
    );

    const advisoryExpiryAt = new Date(now() + 15 * 60_000).toISOString();
    let currentWorkerState: WorkerState = {
      status: "unavailable",
      seq: 0,
      screen: "",
      attention: initialAttention(new Date(now()).toISOString(), false),
      runtime: { transport: "sprite", id: randomUUID(), location: "cloud", sprite: { name: spriteName, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } },
      spriteWatchdog: {
        phase: "lease-expired-unconfirmed",
        attempt: 1,
        grantSeq: 2,
        disconnectBudgetMs: 15 * 60_000,
        inactivityBudgetMs: 60 * 60_000,
        disconnectedAt: new Date(now()).toISOString(),
        advisoryExpiryAt,
      },
    };
    const blocks: unknown[] = [];
    const { host: stepperHost, stored: stepperStored } = buildStepperHost({
      run,
      memberWork,
      workerState: () => currentWorkerState,
      tracer: sink,
      now,
      onBlock: error => blocks.push(error),
    });
    const stepper = new TeamStepper(stepperHost);

    clockMs += 20 * 60_000;
    await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
    assert.equal(member.status, "unavailable", "slot-retained-while-unconfirmed seed=" + seed);
    assert.equal(run.members.length, 1, "no-time-based-replacement seed=" + seed);
    assert.equal(ledger.get(spriteName)?.watchdog?.phase, "lease-expired-unconfirmed", "slot-retained-while-unconfirmed seed=" + seed);

    const workerRow = {
      id: sessionId,
      ...currentWorkerState,
      team: { runId, memberId, revision: 1, role: "implementer" as const },
    };
    const checkSprite: typeof spriteAdmissionLive = mutant === "slot-retained-while-unconfirmed"
      ? (session, record) => (session.spriteWatchdog?.phase === "lease-expired-unconfirmed" ? false : spriteAdmissionLive(session, record))
      : spriteAdmissionLive;
    const admittedRows = admissionSessions([workerRow], { ledger }, false, checkSprite);
    assert.equal(admittedRows.length, 1, "slot-retained-while-unconfirmed seed=" + seed);
    const slots = sessionSlotCount([workerRow], [], new Map(), { ledger }, undefined, checkSprite);
    assert.equal(slots, 1, "slot-retained-while-unconfirmed seed=" + seed);
    assert.equal(gate.status().liveCount, 2, "slot-retained-while-unconfirmed seed=" + seed);

    run.decisions.push({
      id: randomUUID(),
      revision: 1,
      memberId,
      question: "Proceed?",
      createdAt: new Date(now()).toISOString(),
      answer: "yes",
      answeredAt: new Date(now()).toISOString(),
      answeredBy: "owner",
    });
    if (mutant === "no-time-based-replacement") {
      sink.record("sprite-substrate", spriteName, "watchdog.host-unconfirmed", {
        spriteName, sessionId, runId, memberId, grantSeq: 2, advisoryExpiryAt,
      });
      const baseTree = git(hostCwd, "rev-parse", "HEAD^{tree}");
      member.status = "waiting";
      member.report = { kind: "question", question: "Proceed?" };
      member.sprite!.collected = { head: baseCommit, tree: baseTree };
      delete member.sprite!.watchdog;
      await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
      const check = checkSpriteSubstrateTrace(sink.steps(), {
        name: "mutant-no-time-based-replacement",
        machine: "sprite-substrate",
        outcome: "terminal",
        required: [{ kind: "watchdog.host-unconfirmed" }],
      });
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.failure.class, "ForbiddenTransition");
    } else {
      await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
    }
    assert.equal(run.members.length, 1, "no-time-based-replacement seed=" + seed);
    assert.equal(canAdmitSpriteReplacement(member), false, "no-time-based-replacement seed=" + seed);
    run.decisions.length = 0;

    fake.suspend(spriteName);
    await sweep.sweep();
    assert.equal(ledger.get(spriteName)?.state, "live", "sweep-preserves-suspended seed=" + seed);
    assert.equal(member.savedWork, undefined, "no-auto-discard-on-suspend seed=" + seed);

    if (mutant === "no-auto-discard-on-suspend") {
      ledger.markDeleted(spriteName);
      const check = checkSpriteSubstrateTrace(sink.steps(), {
        name: "mutant-no-auto-discard-on-suspend",
        machine: "sprite-substrate",
        outcome: "terminal",
        required: [{ kind: "substrate.suspended" }],
      });
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.failure.class, "IllegalTransition");
    }
    assert.equal(ledger.get(spriteName)?.state, "live", "no-auto-discard-on-suspend seed=" + seed);

    for (let step = 0; step < 8; step += 1) {
      const action = nextRand(4);
      if (action === 0) {
        fake.setOutage(true);
        await assert.rejects(fake.api.getSprite(spriteName));
        fake.setOutage(false);
        assert.equal(ledger.get(spriteName)?.state, "live", "no-auto-discard-on-suspend seed=" + seed);
      } else if (action === 1) {
        fake.suspend(spriteName);
        await sweep.sweep();
        assert.equal(ledger.get(spriteName)?.state, "live", "sweep-preserves-suspended seed=" + seed);
      }
    }

    currentWorkerState = {
      ...currentWorkerState,
      status: "exited",
      exitCode: 1,
      spriteOutSeq: 4,
      spriteWatchdog: {
        ...currentWorkerState.spriteWatchdog!,
        phase: "expired-confirmed",
        expiredCause: "disconnect",
        expiredElapsedMs: 15 * 60_000,
        confirmedAt: new Date(now()).toISOString(),
      },
    };
    await stepper.step(stepperStored as unknown as Parameters<TeamStepper["step"]>[0]);
    assert.equal(member.status, "stopped");
    assert.ok(blocks.some(err => err instanceof TeamError && err.code === "sprite-watchdog-expired"));

    fake.suspend(spriteName);
    await sweep.sweep();
    if (mutant === "lockdown-before-wake-collect") {
      await fake.api.exec(spriteName, { user: "agent", cwd: SPRITE_WORK, argv: ["git", "rev-parse", "HEAD"] });
      sink.harness("sprite-substrate", spriteName, "guest.action", { spriteName, operation: "collect-manifest" });
      const check = checkSpriteSubstrateTrace(sink.steps(), {
        name: "mutant-lockdown-before-wake-collect",
        machine: "sprite-substrate",
        outcome: "terminal",
        required: [{ kind: "substrate.suspended" }],
      });
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.failure.class, "MissingObservation");
      assert.equal(fake.sprites.get(spriteName)?.lockedDown, true, "lockdown-before-wake-collect seed=" + seed);
    } else {
      corruptScratch = JSON.stringify({ entries: [["../escape", "YWJj"]], truncated: false });
      await assert.rejects(
        memberWork.collect(stored, member),
        error => error instanceof TeamError && error.code === "sprite-scratch-incomplete",
      );
      assert.equal(member.sprite?.collected, undefined);
      assert.equal(member.sprite?.scratchIssue, "unavailable");
      assert.equal(canAdmitSpriteReplacement(member), false);
      assert.equal(readFileSync(join(hostCwd, "tracked.txt"), "utf8"), "guest-change\n");

      corruptScratch = "";
      fake.suspend(spriteName);
      await sweep.sweep();
      await memberWork.collect(stored, member);
      assert.equal(fake.sprites.get(spriteName)?.lockedDown, true, "lockdown-before-wake-collect seed=" + seed);
      assert.ok(member.sprite?.collected);
      assert.equal(member.sprite?.scratchIssue, undefined);
      assert.equal(readFileSync(join(hostScratch, "note.txt"), "utf8"), "evidence-note\n");
    }

    assert.equal(canAdmitSpriteReplacement(member), true, "replacement allowed after confirmed exit and clean final collect");
    await memberWork.retire(stored, member, false);
    assert.equal(ledger.get(spriteName)?.state, "retiring");

    const missingRec = gate.reserve({ kind: "team-member", runId, memberId: "member-missing" });
    assert.equal(missingRec.admitted, true);
    ledger.bindSource(missingRec.record.name, goldenRec.name);
    await fake.api.forkSprite(goldenRec.name, "golden-1111111111111111", { name: missingRec.record.name, labels: [ownerLabel] });
    ledger.markLive(missingRec.record.name);
    await fake.api.deleteSprite(missingRec.record.name);
    const missingMember: TeamMember = {
      ...member,
      memberId: "member-missing",
      sessionId: randomUUID(),
      status: "unavailable",
      sprite: { name: missingRec.record.name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH },
      savedWork: undefined,
    };
    run.members.push(missingMember);
    await sweep.sweep();
    assert.equal(ledger.get(missingRec.record.name)?.state, "deleted");
    assert.equal(missingMember.savedWork?.state, "lost");
    assert.equal(canAdmitSpriteReplacement(missingMember), true);

    const traceCheck = checkSpriteSubstrateTrace(sink.steps(), {
      name: "sprite-cost-containment-sim",
      machine: "sprite-substrate",
      outcome: "terminal",
      required: [
        { kind: "substrate.idle-configured", where: { mode: "suspend" } },
        { kind: "substrate.suspended" },
        { kind: "substrate.wake-lockdown", where: { passed: true } },
        { kind: "watchdog.exit-confirmed" },
        { kind: "work.collected" },
        { kind: "sprite.absence-confirmed" },
        { kind: "ledger.deleted" },
      ],
    });
    assert.equal(
      traceCheck.ok,
      true,
      traceCheck.ok ? "" : `${traceCheck.failure.class}:${traceCheck.failure.rule}:${traceCheck.failure.detail}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Sprite cost containment invariants hold under seeded simulator and catch every mandatory red mutant", async t => {
  const seed = Number(process.env.SPRITE_COST_SEED ?? 742);
  t.diagnostic("SPRITE_COST_SEED=" + seed);
  assert.ok(Number.isSafeInteger(seed));
  await simulateCostContainment(seed);
  for (const mutant of COST_MUTANTS) {
    await assert.rejects(simulateCostContainment(seed, mutant), new RegExp(mutant + " seed="));
  }
});

test("stopReview rejects suspended as a cold stop and retains slot until cold confirmation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-b1-review-"));
  const key = randomBytes(32);
  const now = () => Date.parse("2026-12-29T12:00:00.000Z");
  try {
    let refuseCold = true;
    const fake = createSubstrateApi(now, { refuseColdStop: () => refuseCold });
    const ownerLabel = spriteOwnerLabel(key);
    const ledger = new SpriteLedger(dir, key, "cost-", now);
    const runId = randomUUID();
    const memberId = "reviewer-1";
    const sessionId = randomUUID();
    const rec = ledger.begin({ kind: "team-member", runId, memberId });
    await fake.api.createSprite({ name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    fake.suspend(rec.name);

    const { run, member } = makeTeamRunAndMember({
      runId,
      memberId,
      sessionId,
      spriteName: rec.name,
      cwd: dir,
      workspace: dir,
      baseCommit: "a".repeat(40),
      nowIso: new Date(now()).toISOString(),
    });
    const stored = { run };
    const work = new SpriteMemberWork({ api: fake.api, ledger, ownerLabel }, undefined, 60, now);
    const stoppedWhileSuspended = await work.stopReview(stored, member, () => true);
    assert.equal(stoppedWhileSuspended, false);
    assert.equal(member.status, "unavailable");
    assert.equal(ledger.get(rec.name)?.state, "live");

    refuseCold = false;
    const stoppedCold = await work.stopReview(stored, member, () => true);
    assert.equal(stoppedCold, true);
    assert.equal(fake.sprites.get(rec.name)?.status, "cold");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SpriteLaunches preserves running service across crash and recipe change, and recovers original linkVersion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-b2-launch-"));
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
      identity: { projectId: "proj-a", setupHash: "1".repeat(64), runtimeDigest: "2".repeat(64), recipeVersion: 5 },
    });

    const owner = { kind: "team-member" as const, runId: "run-b2", memberId: "member-b2" };
    const memberRec = ledger.begin(owner);
    ledger.bindSource(memberRec.name, golden.name);
    await fake.api.forkSprite(golden.name, "golden-1111111111111111", { name: memberRec.name, labels: [ownerLabel] });
    ledger.markLive(memberRec.name);
    await fake.api.putService(memberRec.name, MEMBER_SERVICE, { process: { argv: ["node"] }, restart: "always" });

    let outContent = "";
    const api: SpritesApi = {
      ...fake.api,
      async exec(name, input) {
        if (input.argv[0] === "head") return { exitStatus: 0, stdout: outContent, stderr: "", truncated: false };
        return fake.api.exec(name, input);
      },
    };
    const gate = new SpriteBudget(config, ledger, api, now);
    await gate.refresh();
    const host: SpriteHost = { api, ledger, gate, ownerLabel, launches: { recovered: false, active: new Set() }, smoke: undefined };
    const store = new SpriteLaunchStore(dir, key);
    store.save({
      phase: "written",
      owner,
      name: memberRec.name,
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

    const launches = new SpriteLaunches(host, store, {
      startedTimeoutMs: 100,
      assertRuntime: async () => { throw new Error("recipe upgraded"); },
    });
    await assert.rejects(launches.recover(), /incomplete/);
    assert.equal(ledger.get(memberRec.name)?.state, "live");
    assert.equal(launches.held(memberRec.name), true);
    assert.ok(await api.getService(memberRec.name, MEMBER_SERVICE));

    outContent = JSON.stringify({ k: "started", n: 1, t: 1000, pid: 55, cols: 80, rows: 24 }) + "\n";
    await launches.recover();
    const recovered = store.get(owner);
    assert.ok(recovered?.phase === "started");
    assert.equal(recovered.linkVersion, 2);
    assert.equal(recovered.provider, "claude");
    assert.equal(ledger.get(memberRec.name)?.state, "live");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SpritePty rejects unmatched wda, gates renewal on replay, halts cleanly, and preserves advisory deadline", async t => {
  const sent: Record<string, unknown>[] = [];
  const streams: Duplex[] = [];
  let peerSend!: (...frames: (RunnerFrame | WelcomeV3)[]) => void;
  const open = () => {
    const out = new PassThrough({ objectMode: true });
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        const parsed = JSON.parse(chunk.toString("utf8")) as Record<string, unknown>;
        sent.push(parsed);
        out.write(parsed);
        done();
      },
    });
    streams.push(stream);
    peerSend = (...frames) => stream.push(Buffer.from(frames.map(f => encodeLine(f)).join("")));
    return stream;
  };
  const bootA = "11111111-1111-4111-8111-111111111111";
  const bootB = "22222222-2222-4222-8222-222222222222";
  const watchdogs: SpriteWatchdogState[] = [];
  const priorDisconnectedAt = new Date(Date.now() - 60_000).toISOString();
  const priorAdvisoryExpiryAt = new Date(Date.now() + 300_000).toISOString();
  const pty = new SpritePty({
    name: "cost-m-pty",
    dir: "/var/lib/infinite-runner/m1",
    token: randomUUID(),
    epoch: 1,
    apiUrl: "https://example.invalid",
    apiVersion: "2026-12-01",
    linkVersion: LINK_VERSION,
    watchdog: { disconnectBudgetMs: 60_000, inactivityBudgetMs: 120_000, stopGraceMs: 5_000 },
    initialWatchdog: {
      phase: "disconnected",
      attempt: 1,
      grantSeq: 3,
      disconnectBudgetMs: 60_000,
      inactivityBudgetMs: 120_000,
      disconnectedAt: priorDisconnectedAt,
      advisoryExpiryAt: priorAdvisoryExpiryAt,
    },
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
    watchdog: wd => watchdogs.push(wd),
  }, open);
  t.after(() => pty.close());
  pty.onData(() => {});
  pty.onExit(() => {});

  assert.equal(pty.watchdog.advisoryExpiryAt, priorAdvisoryExpiryAt);
  await new Promise(resolveWait => setTimeout(resolveWait, 30));
  peerSend({ hello: { v: 3, lastApplied: 0, lastOut: 1, pending: [], caps: ["watchdog"], guestBoot: bootA, attempt: 1 } });
  await new Promise(resolveWait => setTimeout(resolveWait, 30));
  assert.equal(sent.some(f => f.k === "wd"), false, "renewal must wait until replay reaches lastOut");

  peerSend({ k: "started", n: 1, t: 100, pid: 12, cols: 80, rows: 24, attempt: 1 });
  await new Promise(resolveWait => setTimeout(resolveWait, 30));
  const wdFrame = sent.find(f => f.k === "wd");
  assert.ok(wdFrame && wdFrame.grantSeq === 4);

  peerSend({ wda: { grantSeq: 4, attempt: 1, guestBoot: bootB, accepted: true, reason: "ok" } });
  await new Promise(resolveWait => setTimeout(resolveWait, 20));
  assert.equal(pty.watchdog.grantSeq, 3, "mismatched guestBoot wda must be ignored");

  peerSend({ wda: { grantSeq: 4, attempt: 1, guestBoot: bootA, accepted: true, reason: "ok" } });
  await new Promise(resolveWait => setTimeout(resolveWait, 20));
  assert.equal(pty.watchdog.grantSeq, 4, "matching wda must confirm grantSeq");

  pty.detachForHalt();
  assert.equal(streams[0]!.destroyed, true);
  assert.equal(pty.online, false);
});

test("unexpected suspend latches sealed idle breaker and scopes holds only to substrateIdle launches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-breaker-"));
  const key = randomBytes(32);
  const clockMs = Date.parse("2026-12-29T12:00:00.000Z");
  const now = () => clockMs;
  try {
    assert.equal(isUnexpectedSuspend("suspended", 30 * 60_000, clockMs - 5 * 60_000, clockMs), true);
    assert.equal(isUnexpectedSuspend("suspended", 30 * 60_000, clockMs - 20 * 60_000, clockMs), false);
    assert.equal(isUnexpectedSuspend("running", 30 * 60_000, clockMs - 1_000, clockMs), false);

    const store = sealedIdleBreaker(dir, key);
    const breaker = new SpriteIdleBreaker(store, now);
    breaker.trip({ spriteName: "cost-m-01", observedStatus: "suspended", idleTimeoutMs: 30 * 60_000 });
    const reopened = new SpriteIdleBreaker(sealedIdleBreaker(dir, key), now);
    assert.equal(reopened.isTripped(), true);

    const holdConfig = makeSpritesConfig(dir, "opt-in", "hold");
    const ledger = new SpriteLedger(dir, key, holdConfig.namePrefix, now);
    const fake = createSubstrateApi(now);
    const holdBudget = new SpriteBudget(holdConfig, ledger, fake.api, now, undefined, reopened);
    await holdBudget.refresh();

    const blocked = holdBudget.admit({ kind: "team-member", runId: "r1", memberId: "m1" }, { substrateIdle: true });
    assert.equal(blocked.admitted, false);
    if (!blocked.admitted) assert.equal(blocked.cause, "idle-policy");

    assert.equal(holdBudget.admit({ kind: "team-member", runId: "r1", memberId: "m2" }, { substrateIdle: false }).admitted, true);
    assert.equal(holdBudget.admit({ kind: "golden", key: "g1" }).admitted, true);

    const holdFeed = new SpriteAlertFeed(holdBudget, undefined, undefined, reopened);
    const holdAlerts = holdFeed.alerts();
    assert.equal(holdAlerts.length, 1);
    assert.equal(holdAlerts[0]!.kind, "hold");

    const fallbackConfig = makeSpritesConfig(dir, "opt-in", "fallback-watchdog-only");
    const fallbackBudget = new SpriteBudget(fallbackConfig, ledger, fake.api, now, undefined, reopened);
    await fallbackBudget.refresh();
    assert.equal(fallbackBudget.admit({ kind: "team-member", runId: "r1", memberId: "m1" }, { substrateIdle: true }).admitted, true);

    reopened.clear();
    assert.equal(holdBudget.admit({ kind: "team-member", runId: "r1", memberId: "m1" }, { substrateIdle: true }).admitted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sprite-substrate conformance checker enforces exact failure classes for all five trace invariants and coverage guards", () => {
  const spriteName = "cost-m-01";
  const runId = "run-01";
  const memberId = "member-01";
  const sessionId = "sess-01";
  const bootA = "11111111-1111-4111-8111-111111111111";
  const bootB = "22222222-2222-4222-8222-222222222222";
  const instA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const nextHead = "b".repeat(40);
  const nextTree = "c".repeat(40);

  const timeReplace = new MemoryTraceSink();
  timeReplace.record("sprite-substrate", spriteName, "watchdog.host-unconfirmed", {
    spriteName, sessionId, runId, memberId, grantSeq: 1, advisoryExpiryAt: "2026-12-29T12:15:00.000Z",
  });
  timeReplace.record("sprite-substrate", spriteName, "member.replacement-admitted", {
    runId, taskId: "t1", previousMemberId: memberId, nextMemberId: "member-02", cause: "timeout",
  });
  const r1 = checkSpriteSubstrateTrace(timeReplace.steps(), {
    name: "no-time-replace", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "watchdog.host-unconfirmed" }],
  });
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.failure.class, "ForbiddenTransition");
    assert.equal(r1.failure.rule, "NoTimeBasedReplacement");
  }

  const wrongOpLockdown = new MemoryTraceSink();
  wrongOpLockdown.record("sprite-substrate", spriteName, "substrate.suspended", {
    spriteName, observedStatus: "suspended", duringActiveLink: false,
  });
  wrongOpLockdown.record("sprite-substrate", spriteName, "substrate.wake-lockdown", {
    spriteName, operation: "attach", passed: true, bootChanged: false,
  });
  wrongOpLockdown.record("sprite-substrate", spriteName, "work.collected", {
    spriteName, runId, memberId, head: nextHead, tree: nextTree,
  });
  const r2 = checkSpriteSubstrateTrace(wrongOpLockdown.steps(), {
    name: "wrong-op-lockdown", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "substrate.suspended" }],
  });
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.equal(r2.failure.class, "MissingObservation");
    assert.equal(r2.failure.rule, "LockdownBeforeWakeAction");
  }

  const unrequestedAck = new MemoryTraceSink();
  unrequestedAck.record("sprite-substrate", spriteName, "watchdog.negotiated", {
    spriteName, sessionId, runId, memberId, protocolVersion: 3, caps: "watchdog", attempt: 1, guestBoot: bootA, epoch: 1, instance: instA,
  });
  unrequestedAck.record("sprite-substrate", spriteName, "watchdog.grant-ack", {
    spriteName, sessionId, attempt: 1, guestBoot: bootA, grantSeq: 1, accepted: true, reason: "ok",
  });
  const r3 = checkSpriteSubstrateTrace(unrequestedAck.steps(), {
    name: "unrequested-ack", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "watchdog.negotiated" }],
  });
  assert.equal(r3.ok, false);
  if (!r3.ok) {
    assert.equal(r3.failure.class, "StateMismatch");
    assert.equal(r3.failure.rule, "GrantBindingStrict");
  }

  const badGrant = new MemoryTraceSink();
  badGrant.record("sprite-substrate", spriteName, "watchdog.negotiated", {
    spriteName, sessionId, runId, memberId, protocolVersion: 3, caps: "watchdog", attempt: 1, guestBoot: bootA, epoch: 1, instance: instA,
  });
  badGrant.record("sprite-substrate", spriteName, "watchdog.grant-sent", {
    spriteName, sessionId, attempt: 1, guestBoot: bootA, epoch: 1, instance: instA, grantSeq: 1,
    disconnectBudgetMs: 900_000, inactivityBudgetMs: 3_600_000, resetInactivity: false,
  });
  badGrant.record("sprite-substrate", spriteName, "watchdog.grant-ack", {
    spriteName, sessionId, attempt: 1, guestBoot: bootB, grantSeq: 1, accepted: true, reason: "ok",
  });
  const r4 = checkSpriteSubstrateTrace(badGrant.steps(), {
    name: "grant-binding", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "watchdog.negotiated" }],
  });
  assert.equal(r4.ok, false);
  if (!r4.ok) {
    assert.equal(r4.failure.class, "StateMismatch");
    assert.equal(r4.failure.rule, "GrantBindingStrict");
  }

  const unnegotiatedEpoch = new MemoryTraceSink();
  const instB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  unnegotiatedEpoch.record("sprite-substrate", spriteName, "watchdog.negotiated", {
    spriteName, sessionId, runId, memberId, protocolVersion: 3, caps: "watchdog", attempt: 1, guestBoot: bootA, epoch: 1, instance: instA,
  });
  unnegotiatedEpoch.record("sprite-substrate", spriteName, "watchdog.grant-sent", {
    spriteName, sessionId, attempt: 1, guestBoot: bootA, epoch: 2, instance: instB, grantSeq: 1,
    disconnectBudgetMs: 900_000, inactivityBudgetMs: 3_600_000, resetInactivity: false,
  });
  unnegotiatedEpoch.record("sprite-substrate", spriteName, "watchdog.grant-ack", {
    spriteName, sessionId, attempt: 1, guestBoot: bootA, grantSeq: 1, accepted: true, reason: "ok",
  });
  const r4b = checkSpriteSubstrateTrace(unnegotiatedEpoch.steps(), {
    name: "unnegotiated-epoch-grant", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "watchdog.negotiated" }],
  });
  assert.equal(r4b.ok, false);
  if (!r4b.ok) {
    assert.equal(r4b.failure.class, "StateMismatch");
    assert.equal(r4b.failure.rule, "GrantBindingStrict");
  }

  const silent = new MemoryTraceSink();
  const guard = armSeam(silent as ConformanceTracer, "sprite-substrate", spriteName, "test.seam");
  guard.tracer.record("other-machine", spriteName, "other.step", {});
  guard.close();
  const r5 = checkSpriteSubstrateTrace(silent.steps(), {
    name: "silent-seam", machine: "sprite-substrate", outcome: "terminal", required: [{ kind: "watchdog.negotiated" }],
  });
  assert.equal(r5.ok, false);
  if (!r5.ok) assert.equal(r5.failure.class, "CoverageBreach");

  const missingProject = spritesConfigSchema.safeParse({
    tokenPath: "/home/dev/token",
    pricing: { cpuPerHour: 0.1, ramPerGibHour: 0.05, hotStoragePerGibHour: 0.01, coldStoragePerGibHour: 0.002 },
    members: { projects: ["proj-a"] },
    costContainment: { substrateIdle: { mode: "opt-in", projects: ["proj-unknown"], idleTimeoutMinutes: 30 } },
  });
  assert.equal(missingProject.success, false);
});

test("TeamRetention pauses and cold-stops after three final scratch refusals without auto-discarding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-b4-retention-"));
  const key = randomBytes(32);
  let clockMs = Date.parse("2026-12-29T12:00:00.000Z");
  const now = () => clockMs;
  try {
    const ownerLabel = spriteOwnerLabel(key);
    const ledger = new SpriteLedger(dir, key, "cost-", now);
    const fake = createSubstrateApi(now, { corruptScratch: () => '{"entries":[["../bad","YQ=="]],"truncated":false}' });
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
    const memberId = "m-refusal";
    const sessionId = randomUUID();
    const rec = ledger.begin({ kind: "team-member", runId, memberId });
    ledger.bindSource(rec.name, golden.name);
    await fake.api.forkSprite(golden.name, "golden-1111111111111111", { name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    fake.bindWorkdirs(rec.name, guestCwd, scratchDir);
    writeFileSync(join(guestCwd, "tracked.txt"), "keep-me\n");
    const runWorkspace = join(dir, "team-ws", runId, "integration");
    mkdirSync(runWorkspace, { recursive: true, mode: 0o700 });
    const hostScratch = prepareMemberScratch(runWorkspace, memberId);
    const { run, member } = makeTeamRunAndMember({
      runId, memberId, sessionId, spriteName: rec.name, cwd: hostCwd, workspace: runWorkspace,
      scratchDirectory: hostScratch, baseCommit, nowIso: new Date(now()).toISOString(),
    });
    member.status = "stopped";
    run.status = "cancelled";
    const memberWork = new SpriteMemberWork({ api: fake.api, ledger, ownerLabel }, undefined, 60, now);
    const { retention, stored } = createRetentionHarness({
      stateDir: dir, run, memberWork, sprites: { ledger, launches: { active: new Set() } }, now,
    });
    for (let i = 0; i < 3; i += 1) {
      await retention.retire(stored as unknown as Parameters<typeof retention.retire>[0]);
      await Promise.all([...retention.retiringSprites.values()]);
      clockMs += 61_000;
    }
    assert.equal(fake.sprites.get(rec.name)?.status, "cold");
    assert.equal(ledger.get(rec.name)?.state, "live");
    assert.equal(member.sprite?.collected, undefined);
    assert.equal(member.savedWork, undefined);
    assert.ok(run.events.some(event => event.text.includes("three refusals")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SpriteWorkerRecovery wakes suspended Sprites, preserves advisory deadline, and trips breaker via transport timestamp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sprite-h6-h9-resume-"));
  const key = randomBytes(32);
  const nowMs = Date.now();
  try {
    const config = makeSpritesConfig(dir, "opt-in", "hold");
    const ownerLabel = spriteOwnerLabel(key);
    const ledger = new SpriteLedger(dir, key, config.namePrefix, () => nowMs);
    const breaker = new SpriteIdleBreaker(sealedIdleBreaker(dir, key), () => nowMs);
    const fake = createSubstrateApi(() => nowMs);
    const runId = randomUUID();
    const memberId = "m-resume";
    const sessionId = randomUUID();
    const rec = ledger.begin({ kind: "team-member", runId, memberId });
    await fake.api.createSprite({ name: rec.name, labels: [ownerLabel] });
    ledger.markLive(rec.name);
    ledger.setIdlePolicy(rec.name, { mode: "suspend", idleTimeoutMs: 30 * 60_000 });
    fake.suspend(rec.name);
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
      runId, memberId, sessionId, spriteName: rec.name, cwd: dir, workspace: dir,
      baseCommit: "a".repeat(40), nowIso: new Date(nowMs - 25 * 60_000).toISOString(),
    });
    const priorExpiry = new Date(nowMs - 1_000).toISOString();
    const watchdog: SpriteWatchdogState = {
      phase: "disconnected",
      attempt: 1,
      grantSeq: 2,
      disconnectBudgetMs: 15 * 60_000,
      inactivityBudgetMs: 60 * 60_000,
      disconnectedAt: new Date(nowMs - 16 * 60_000).toISOString(),
      advisoryExpiryAt: priorExpiry,
      lastTransportAt: new Date(nowMs - 2 * 60_000).toISOString(),
    };
    const session = seedRecoverySession({
      stateDir: dir, key, run, member, spriteName: rec.name, watchdog,
      lastActivityAt: new Date(nowMs - 25 * 60_000).toISOString(),
    });
    const started: Bootstrap["sprite"][] = [];
    const stored = { run };
    const recovery = new SpriteWorkerRecovery(
      {
        manager: {
          config: { stateDir: dir, agents: { claude: { command: "claude", args: [] } } },
          key,
          meta: () => ({ session }),
          socketTarget: { runDir: dir },
        },
        records: new Map([[runId, stored]]),
        closed: false,
        enqueue: async (_id, work) => work(),
        save() {},
        event(_s, text) { run.events.push({ at: new Date(nowMs).toISOString(), text }); },
        sealedRun: () => run,
      } as unknown as ConstructorParameters<typeof SpriteWorkerRecovery>[0],
      {
        config,
        api: fake.api,
        ledger,
        ownerLabel,
        launches: { recovered: true, active: new Set<string>() },
        operations: { store: launchStore },
        idleBreaker: breaker,
        workerBootstrap: async () => ({
          name: rec.name, dir: "/var/lib/infinite-runner/" + memberId, apiUrl: "https://example.invalid",
          apiVersion: "2026-12-01", linkVersion: LINK_VERSION, idleTimeoutMs: 30 * 60_000, token: "tok", epoch: 1,
        }),
      } as unknown as SpritesService,
      async input => { started.push(input.sprite); },
      async () => true,
    );
    await recovery.detect(sessionId);
    assert.equal(started.length, 1);
    assert.equal(started[0]!.waking, true);
    assert.equal(started[0]!.initialWatchdog?.phase, "lease-expired-unconfirmed");
    assert.equal(started[0]!.initialWatchdog?.advisoryExpiryAt, priorExpiry);
    assert.equal(ledger.get(rec.name)?.watchdog?.phase, "lease-expired-unconfirmed");
    assert.equal(breaker.isTripped(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
