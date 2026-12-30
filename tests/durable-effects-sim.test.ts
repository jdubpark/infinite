import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import {
  DurableEffectQueue,
  effectLeaseMarginMs,
  MIN_EFFECT_DEFER_MS,
  MIN_EFFECT_LEASE_MS,
  type ClaimedDurableEffect,
  type EffectGateCheck,
  type EffectHandlerOutcome,
  type EffectPolicy,
  type EffectTickReport,
} from "../packages/host/src/evidence/effect-outbox.js";
import { MAX_OUTBOX_EVENTS } from "../packages/host/src/run-events.js";
import { TeamOutbox, type OutboxHost } from "../packages/host/src/team-outbox.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { loadMutatedModule } from "./helpers/red-mutant.js";

function createPrng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    },
    int(maxExclusive: number): number {
      return Math.floor(this.next() * maxExclusive);
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(items.length)]!;
    },
  };
}

function basePolicy(overrides: Partial<EffectPolicy> = {}): EffectPolicy {
  return {
    kind: "sim.delivery",
    batch: 8,
    leaseMs: MIN_EFFECT_LEASE_MS,
    pollIntervalMs: 100,
    backoffBaseMs: 250,
    backoffMaxMs: 2_000,
    maxAttemptsDefault: 4,
    keepDone: true,
    doneRetentionMs: 60 * 60 * 1000,
    failedRetentionMs: 60 * 60 * 1000,
    pruneIntervalMs: 60 * 60 * 1000,
    dbBackoffMaxMs: 1_000,
    refusedSkipMs: 2_000,
    ...overrides,
  };
}

type RowSnapshot = {
  effect_id: string;
  scope_key: string;
  state: string;
  attempt: number;
  max_attempts: number;
};

function assertDE1NonEviction(committedIds: ReadonlySet<string>, rows: readonly RowSnapshot[], stepLabel: string): void {
  const byId = new Map(rows.map(row => [row.effect_id, row]));
  for (const id of committedIds) {
    assert.ok(byId.has(id), `DE-1 committed effect ${id} disappeared at ${stepLabel}`);
  }
}

function assertDE2DeferPreservesBudget(
  deferredOnlyIds: ReadonlySet<string>,
  rows: readonly RowSnapshot[],
  stepLabel: string,
): void {
  for (const row of rows) {
    if (!deferredOnlyIds.has(row.effect_id)) continue;
    assert.equal(row.attempt, 0, `DE-2 deferred effect ${row.effect_id} incremented attempt at ${stepLabel}`);
    assert.notEqual(row.state, "exhausted", `DE-2 deferred effect ${row.effect_id} exhausted at ${stepLabel}`);
  }
}

function assertDE3HealthyScopeServed(deliveredScopes: readonly string[], healthyScope: string): void {
  assert.ok(
    deliveredScopes.includes(healthyScope),
    `DE-3 healthy scope ${healthyScope} starved by refused scopes`,
  );
}

function assertDE4TickConservation(report: EffectTickReport, label: string): void {
  const accounted = report.done
    + report.retried
    + report.deferred
    + report.released
    + report.failed
    + report.exhausted
    + report.lost
    + report.pending;
  assert.equal(report.claimed + report.recovered, accounted, `DE-4 conservation violated (${label}): ${JSON.stringify(report)}`);
}

function assertDE4StateProtected(actualState: string | undefined, expectedState: string, label: string): void {
  assert.equal(actualState, expectedState, `DE-4 stale claim overwrote ${expectedState} with ${actualState} (${label})`);
}

function makeRealTeamOutbox(): { outbox: TeamOutbox; stored: Stored } {
  const run = {
    id: randomUUID(),
    projectId: "proj-sim",
    title: "Overflow run",
    objective: "Exercise TeamOutbox eviction",
    status: "implementing",
    revision: 1,
    members: [],
    tasks: [],
    checks: [],
    steering: [],
    decisions: [],
    events: [],
  } as unknown as TeamRun;
  const stored: Stored = { run, receipts: {} };
  const host = {
    records: new Map([[run.id, stored]]),
    manager: {} as never,
    closed: false,
    options: { events: {} as never },
    entryBacklog: new Set<string>(),
    entryQueue: {} as never,
    deletingRuns: new Set<string>(),
    diag: {
      warnDroppedEventKind() {},
      warnUnexpected() {},
      warnUnbuiltEventKind() {},
    },
    objectiveTests: { propose() {} },
    stopBackoff: { clear() {} },
    searchRuntime: { onMemberLeft() {} },
    save() {},
    event() {},
    enqueue<T>(_id: string, fn: () => Promise<T> | T) { return Promise.resolve().then(fn); },
    sealedRun() { return run; },
  } as unknown as OutboxHost;
  return { outbox: new TeamOutbox(host), stored };
}

test("seeded durable effects simulator satisfies DE-1..DE-4 across crashes, leases, fairness, and real TeamOutbox overflow", { timeout: 60000 }, async () => {
  const seed = Number(process.env.SIM_SEED ?? 0x51a70001);
  console.log(`[durable-effects-sim] seed=${seed}`);
  const rng = createPrng(seed);
  const root = mkdtempSync(join(tmpdir(), "inf-de-sim-"));
  const dbPath = join(root, "evidence.sqlite3");
  const vaultKey = randomBytes(32);
  let clockMs = 1_700_000_000_000;

  let store = new EvidenceStore({ databasePath: dbPath, vaultKey });
  let queue = new DurableEffectQueue(store, { now: () => clockMs });

  const scopes = Array.from({ length: 22 }, (_, i) => `scope-${String(i).padStart(2, "0")}`);
  const haltedScopes = new Set<string>(["scope-00", "scope-01"]);
  const drainingScopes = new Set<string>(["scope-02"]);
  const revokedGenerations = new Set<number>([1]);
  const committedIds = new Set<string>();
  const deferredOnlyIds = new Set<string>();
  const activeHandlers = new Set<string>();
  const deferredTracker = new Set<string>();

  const gate: EffectGateCheck = {
    acquire(scopeKey, authority) {
      if (drainingScopes.has(scopeKey)) return { state: "draining", afterMs: MIN_EFFECT_DEFER_MS };
      if (authority && revokedGenerations.has(authority.generation)) {
        return { state: "superseded", error: "authority-revoked" };
      }
      return { state: "granted", permit: { release() {} } };
    },
  };

  const makeWorker = (q: DurableEffectQueue) => q.registerWorker<{ seq: number; mode: string }>(
    basePolicy(),
    {
      admitScope: scope => !haltedScopes.has(scope),
      async handle(item: ClaimedDurableEffect<{ seq: number; mode: string }>): Promise<EffectHandlerOutcome> {
        assert.equal(activeHandlers.has(item.effectId), false, `DE-4 concurrent execution on ${item.effectId}`);
        activeHandlers.add(item.effectId);
        try {
          if (item.payload.mode === "defer-twice" && !deferredTracker.has(`${item.effectId}:1`)) {
            deferredTracker.add(`${item.effectId}:1`);
            return { kind: "defer", afterMs: MIN_EFFECT_DEFER_MS };
          }
          if (item.payload.mode === "defer-twice" && !deferredTracker.has(`${item.effectId}:2`)) {
            deferredTracker.add(`${item.effectId}:2`);
            return { kind: "defer", afterMs: MIN_EFFECT_DEFER_MS };
          }
          if (item.payload.mode === "flaky" && item.attempt < 2) {
            return { kind: "retry", error: "transient-network", afterMs: 200 };
          }
          if (item.payload.mode === "perm-fail") {
            return { kind: "fail", error: "permanent-rejection" };
          }
          if (item.payload.mode === "always-retry") {
            return { kind: "retry", error: "always-down", afterMs: 150 };
          }
          return { kind: "done" };
        } finally {
          activeHandlers.delete(item.effectId);
        }
      },
    },
    { autoStart: false, gate, now: () => clockMs },
  );

  let worker = makeWorker(queue);

  const checkInvariants = (stepLabel: string, report?: EffectTickReport) => {
    if (report) assertDE4TickConservation(report, stepLabel);
    const rows = store.read(db => db.all<RowSnapshot>(
      "SELECT effect_id, scope_key, state, attempt, max_attempts FROM durable_effects",
    ));
    assertDE1NonEviction(committedIds, rows, stepLabel);
    assertDE2DeferPreservesBudget(deferredOnlyIds, rows, stepLabel);
    for (const row of rows) {
      assert.ok(row.attempt <= row.max_attempts, `attempt bound exceeded for ${row.effect_id}`);
    }
    const telemetry = queue.telemetry();
    const age = telemetry.ageSeconds["sim.delivery"];
    if (age) {
      assert.ok(age.max >= 0 && age.p50 >= 0 && age.p95 >= 0 && age.p99 >= 0, `DE-4 negative age at ${stepLabel}`);
    }
  };

  try {
    const { outbox: realTeamOutbox, stored: teamStored } = makeRealTeamOutbox();
    for (let step = 0; step < 90; step += 1) {
      if (step === 25) {
        for (let i = 0; i < MAX_OUTBOX_EVENTS + 150; i += 1) {
          realTeamOutbox.emit(teamStored, "run.tick", [i], {}, { index: i });
        }
        assert.equal(teamStored.outbox?.length, MAX_OUTBOX_EVENTS);
        assert.equal(teamStored.ledgerGap?.dropped, 150);
      }

      const action = rng.int(10);
      if (action < 4) {
        const scopeKey = rng.pick(scopes);
        const mode = rng.pick(["ok", "ok", "defer-twice", "flaky", "perm-fail", "always-retry"]);
        const maxAttempts = mode === "defer-twice" ? 2 : 3;
        const authority = rng.int(8) === 0 ? { generation: 1, scope: "project-halt" } : { generation: 2, scope: "project-halt" };
        const dedupKey = `step-${step}-${rng.int(100000)}`;
        const res = store.write(tx => queue.enqueueInTx(tx, {
          kind: "sim.delivery",
          scopeKey,
          dedupKey,
          maxAttempts,
          dueAtMs: clockMs,
          authority,
          payload: { seq: step, mode },
        }));
        assert.equal(res.inserted, true);
        const dup = store.write(tx => queue.enqueueInTx(tx, {
          kind: "sim.delivery",
          scopeKey,
          dedupKey,
          maxAttempts,
          dueAtMs: clockMs,
          authority,
          payload: { seq: step, mode },
        }));
        assert.equal(dup.inserted, false);
        assert.equal(dup.effectId, res.effectId);
        committedIds.add(res.effectId);
        if (mode === "defer-twice" && authority.generation !== 1) deferredOnlyIds.add(res.effectId);
        checkInvariants(`enqueue-${step}`);
      } else if (action === 4) {
        const synced = queue.syncSealedIntents([{
          kind: "sim.delivery",
          scopeKey: rng.pick(scopes),
          dedupKey: `sealed-${step}`,
          maxAttempts: 2,
          dueAtMs: clockMs,
          payload: { seq: step, mode: "defer-twice" },
        }]);
        assert.equal(synced.length, 1);
        committedIds.add(synced[0]!.effectId);
        deferredOnlyIds.add(synced[0]!.effectId);
        checkInvariants(`sealed-${step}`);
      } else if (action === 5 && step > 10) {
        await worker.close();
        await queue.close();
        store.close();
        clockMs += MIN_EFFECT_LEASE_MS + 500;
        store = new EvidenceStore({ databasePath: dbPath, vaultKey });
        queue = new DurableEffectQueue(store, { now: () => clockMs });
        worker = makeWorker(queue);
        const report = await worker.tick();
        checkInvariants(`restart-${step}`, report);
      } else {
        clockMs += 1_200;
        const report = await worker.tick();
        checkInvariants(`tick-${step}`, report);
      }
    }

    haltedScopes.clear();
    drainingScopes.clear();
    for (let drain = 0; drain < 60; drain += 1) {
      clockMs += 2_500;
      const report = await worker.tick();
      checkInvariants(`drain-${drain}`, report);
      const pending = store.read(db =>
        db.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE state IN ('due', 'claimed')")?.n ?? 0,
      );
      if (pending === 0) break;
    }

    const finalRows = store.read(db => db.all<RowSnapshot>(
      "SELECT effect_id, scope_key, state, attempt, max_attempts FROM durable_effects",
    ));
    assertDE1NonEviction(committedIds, finalRows, "final");
    assertDE2DeferPreservesBudget(deferredOnlyIds, finalRows, "final");
    for (const row of finalRows) {
      assert.ok(
        row.state === "done" || row.state === "failed" || row.state === "exhausted",
        `DE-1 non-terminal effect ${row.effect_id} left in ${row.state}`,
      );
    }

    const described = store.describe();
    assert.ok(described.effects, "EvidenceStore.describe() must include effect telemetry");
    assert.ok((described.effects!.itemsTotal["sim.delivery"]?.done ?? 0) > 0);
  } finally {
    await worker.close();
    await queue.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("DE-1 bridged sealed intents resist keepDone:false pruning until acknowledged, and policy defaults use injected clock", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-de-bridge-"));
  const dbPath = join(root, "evidence.sqlite3");
  const vaultKey = randomBytes(32);
  let clockMs = 1_710_000_000_000;
  let store = new EvidenceStore({ databasePath: dbPath, vaultKey });
  let queue = new DurableEffectQueue(store, { now: () => clockMs });
  let executions = 0;

  try {
    const policy = basePolicy({
      kind: "sealed.bridge",
      keepDone: false,
      doneRetentionMs: 0,
      pruneIntervalMs: 0,
      maxAttemptsDefault: 7,
    });
    let worker = queue.registerWorker(
      policy,
      {
        async handle() {
          executions += 1;
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );

    const defaulted = store.write(tx => queue.enqueueInTx(tx, {
      kind: "sealed.bridge",
      scopeKey: "default-clock",
      dedupKey: "default-1",
      payload: { check: true },
    }));
    const defaultRow = store.read(db => db.get<{ max_attempts: number; due_at_ms: number }>(
      "SELECT max_attempts, due_at_ms FROM durable_effects WHERE effect_id = ?",
      defaulted.effectId,
    ));
    assert.equal(defaultRow?.max_attempts, 7, "M5 registered policy maxAttemptsDefault must be applied");
    assert.equal(defaultRow?.due_at_ms, clockMs, "M5 injected clock must be used for default dueAtMs");

    const synced = queue.syncSealedIntents([{
      kind: "sealed.bridge",
      scopeKey: "run-1",
      dedupKey: "pub-intent-1",
      dueAtMs: clockMs,
      payload: { commit: "abc123" },
    }]);
    assert.equal(synced.length, 1);
    assert.equal(synced[0]!.inserted, true);

    const tick1 = await worker.tick();
    assertDE4TickConservation(tick1, "bridged-done");
    assert.equal(executions, 2);

    clockMs += 120_000;
    await worker.tick();
    await worker.close();
    await queue.close();
    store.close();

    store = new EvidenceStore({ databasePath: dbPath, vaultKey });
    queue = new DurableEffectQueue(store, { now: () => clockMs });
    worker = queue.registerWorker(
      policy,
      {
        async handle() {
          executions += 1;
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );

    const resynced = queue.syncSealedIntents([{
      kind: "sealed.bridge",
      scopeKey: "run-1",
      dedupKey: "pub-intent-1",
      dueAtMs: clockMs,
      payload: { commit: "abc123" },
    }]);
    assert.equal(resynced[0]!.inserted, false, "H6 completed bridged intent must remain deduplicated before acknowledgement");
    await worker.tick();
    assert.equal(executions, 2, "H6 unacknowledged bridged intent must not re-execute after restart and prune");

    const acked = queue.acknowledgeSealedIntents("sealed.bridge", ["pub-intent-1"]);
    assert.equal(acked, 1);
    const remaining = store.read(db => db.get<{ n: number }>(
      "SELECT count(*) AS n FROM durable_effects WHERE kind='sealed.bridge' AND scope_key='run-1'",
    )?.n ?? 0);
    assert.equal(remaining, 0, "acknowledged bridged intent with keepDone:false must be deleted");
    await worker.close();
  } finally {
    await queue.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("DE-3 fairness: 2x 5,000 due items in refused scopes do not starve healthy scopes beyond one tick", { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-de-fair-"));
  const dbPath = join(root, "evidence.sqlite3");
  const vaultKey = randomBytes(32);
  let clockMs = 1_700_000_000_000;
  const store = new EvidenceStore({ databasePath: dbPath, vaultKey });
  const queue = new DurableEffectQueue(store, { now: () => clockMs });
  try {
    store.write(tx => {
      for (let i = 0; i < 5_000; i += 1) {
        queue.enqueueInTx(tx, {
          kind: "fair.kind",
          scopeKey: "aaa-halted-1",
          dedupKey: `h1-${i}`,
          dueAtMs: clockMs - 20_000,
          payload: { i },
        });
        queue.enqueueInTx(tx, {
          kind: "fair.kind",
          scopeKey: "aaa-halted-2",
          dedupKey: `h2-${i}`,
          dueAtMs: clockMs - 10_000,
          payload: { i },
        });
      }
      queue.enqueueInTx(tx, {
        kind: "fair.kind",
        scopeKey: "zzz-healthy-scope",
        dedupKey: "healthy-1",
        dueAtMs: clockMs,
        payload: { healthy: true },
      });
    });

    const delivered: string[] = [];
    const refused = new Set(["aaa-halted-1", "aaa-halted-2"]);
    const worker = queue.registerWorker(
      basePolicy({ kind: "fair.kind", batch: 4 }),
      {
        admitScope: scope => !refused.has(scope),
        async handle(item) {
          delivered.push(item.scopeKey);
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );

    const report = await worker.tick();
    assertDE4TickConservation(report, "fairness-2x5000");
    assertDE3HealthyScopeServed(delivered, "zzz-healthy-scope");
    await worker.close();
  } finally {
    await queue.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("DE-4 lease split-brain prevention enforces B1 single-owner fence, H7 SQLITE_BUSY recovery, and H8 pre-handle close release", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-de-lease-"));
  const dbPath = join(root, "evidence.sqlite3");
  const vaultKey = randomBytes(32);
  let clockMs = 1_700_000_000_000;
  const store = new EvidenceStore({ databasePath: dbPath, vaultKey, busyTimeoutMs: 25 });
  const queue = new DurableEffectQueue(store, { now: () => clockMs });
  try {
    const effectId = store.write(tx => queue.enqueueInTx(tx, {
      kind: "lease.kind",
      scopeKey: "scope-lease",
      dedupKey: "lease-1",
      maxAttempts: 3,
      dueAtMs: clockMs,
      payload: { task: "push" },
    })).effectId;

    let releaseFirstEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { releaseFirstEntered = resolve; });
    let unblockFirst!: () => void;
    const firstWait = new Promise<void>(resolve => { unblockFirst = resolve; });
    let permitReleased = false;
    let concurrentHandlers = 0;
    let maxConcurrentHandlers = 0;
    let workerAObservedAbort = false;
    const gateA: EffectGateCheck = {
      acquire() {
        return {
          state: "granted",
          permit: {
            release() {
              permitReleased = true;
            },
          },
        };
      },
    };

    const workerA = queue.registerWorker(
      basePolicy({ kind: "lease.kind", leaseMs: MIN_EFFECT_LEASE_MS }),
      {
        async handle(item, signal) {
          concurrentHandlers += 1;
          maxConcurrentHandlers = Math.max(maxConcurrentHandlers, concurrentHandlers);
          try {
            assert.equal(item.deadlineMs, item.leaseUntilMs - effectLeaseMarginMs(MIN_EFFECT_LEASE_MS));
            releaseFirstEntered();
            await firstWait;
            workerAObservedAbort = signal.aborted;
            return { kind: "fail", error: "stale-handler-late-failure" };
          } finally {
            concurrentHandlers -= 1;
          }
        },
      },
      { autoStart: false, gate: gateA, now: () => clockMs },
    );

    const firstTickPromise = workerA.tick();
    await firstEntered;

    clockMs += MIN_EFFECT_LEASE_MS + 1_000;
    await delay(25);
    assert.equal(permitReleased, false, "B1 permit must remain held until late handler settles");

    let workerBCalls = 0;
    const symlinkDbPath = join(root, "evidence-symlink.sqlite3");
    symlinkSync(dbPath, symlinkDbPath);
    const store2 = new EvidenceStore({ databasePath: symlinkDbPath, vaultKey });
    const queue2 = new DurableEffectQueue(store2, { now: () => clockMs });
    const workerB = queue2.registerWorker(
      basePolicy({ kind: "lease.kind", leaseMs: MIN_EFFECT_LEASE_MS }),
      {
        async handle() {
          concurrentHandlers += 1;
          maxConcurrentHandlers = Math.max(maxConcurrentHandlers, concurrentHandlers);
          workerBCalls += 1;
          try {
            return { kind: "done" };
          } finally {
            concurrentHandlers -= 1;
          }
        },
      },
      { autoStart: false, now: () => clockMs },
    );

    const fenceTick = await workerB.tick();
    assertDE4TickConservation(fenceTick, "workerB-fenced-expiry");
    assert.equal(fenceTick.expired, 1, "B1 worker B must expire stale lease in SQLite");
    assert.equal(fenceTick.claimed, 0, "B1 worker B must not claim while worker A is still running in-process");
    assert.equal(workerBCalls, 0, "B1 worker B must not enter handle concurrently with worker A");
    assert.equal(maxConcurrentHandlers, 1, "B1 concurrent executions per effectId must never exceed 1");
    assert.equal(permitReleased, false, "B1 permit must remain held until worker A finishes");

    const rowAfterFence = store2.read(db => db.get<{ state: string; lease_token: string | null; attempt: number }>(
      "SELECT state, lease_token, attempt FROM durable_effects WHERE effect_id=?",
      effectId,
    ));
    assert.equal(rowAfterFence?.state, "due");
    assert.equal(rowAfterFence?.lease_token, null);
    assert.equal(rowAfterFence?.attempt, 1);

    unblockFirst();
    const firstReport = await firstTickPromise;
    assertDE4TickConservation(firstReport, "workerA-stale-finish");
    assert.equal(firstReport.lost, 1, "DE-4 stale handler finish must record lost");
    assert.equal(workerAObservedAbort, true, "B1 worker B expiry must abort worker A signal");
    assert.equal(permitReleased, true, "B1 permit must release after worker A settles");

    const rowAfterWorkerASettle = store2.read(db => db.get<{ state: string }>(
      "SELECT state FROM durable_effects WHERE effect_id=?",
      effectId,
    ));
    assertDE4StateProtected(rowAfterWorkerASettle?.state, "due", "stale-worker-A-late-fail");

    const secondReport = await workerB.tick();
    assertDE4TickConservation(secondReport, "workerB-complete");
    assert.equal(secondReport.done, 1);
    assert.equal(workerBCalls, 1);
    assert.equal(maxConcurrentHandlers, 1);
    const finishedRow = store2.read(db => db.get<{ state: string }>("SELECT state FROM durable_effects WHERE effect_id=?", effectId));
    assertDE4StateProtected(finishedRow?.state, "done", "worker-B-done");

    await workerB.close();
    await queue2.close();
    store2.close();
    await workerA.close();

    store.write(tx => {
      queue.enqueueInTx(tx, { kind: "prestart.kind", scopeKey: "s-pre", dedupKey: "p1", dueAtMs: clockMs, payload: { n: 1 } });
      queue.enqueueInTx(tx, { kind: "prestart.kind", scopeKey: "s-pre", dedupKey: "p2", dueAtMs: clockMs, payload: { n: 2 } });
    });
    let allowScope = true;
    const prestartWorker = queue.registerWorker<{ n: number }>(
      basePolicy({ kind: "prestart.kind", batch: 4 }),
      {
        admitScope: () => allowScope,
        async handle(item) {
          if (item.payload.n === 1) allowScope = false;
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );
    const prestartReport = await prestartWorker.tick();
    assertDE4TickConservation(prestartReport, "pre-start-admission-recheck");
    assert.equal(prestartReport.done, 1);
    assert.equal(prestartReport.released, 1, "second pre-claimed item must be released when admission flips before start");
    await prestartWorker.close();

    store.write(tx => {
      queue.enqueueInTx(tx, { kind: "close.kind", scopeKey: "s-close", dedupKey: "c1", dueAtMs: clockMs, payload: { n: 1 } });
    });
    let closeHandleCalls = 0;
    const closeWorker = queue.registerWorker<{ n: number }>(
      basePolicy({ kind: "close.kind", batch: 2 }),
      {
        async handle() {
          closeHandleCalls += 1;
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );
    const closeTickPromise = closeWorker.tick();
    const closeDonePromise = closeWorker.close();
    const closeReport = await closeTickPromise;
    await closeDonePromise;
    assertDE4TickConservation(closeReport, "H8-close-before-microtask");
    assert.equal(closeHandleCalls, 0, "H8 close() before microtask start must not invoke handler");
    const closeRow = store.read(db => db.get<{ state: string; attempt: number; lease_token: string | null }>(
      "SELECT state, attempt, lease_token FROM durable_effects WHERE kind='close.kind'",
    ));
    assert.equal(closeRow?.state, "due");
    assert.equal(closeRow?.attempt, 0);
    assert.equal(closeRow?.lease_token, null);

    store.write(tx => {
      queue.enqueueInTx(tx, { kind: "busy.kind", scopeKey: "s-busy", dedupKey: "b1", dueAtMs: clockMs, payload: { n: 1 } });
      queue.enqueueInTx(tx, { kind: "busy.kind", scopeKey: "s-busy", dedupKey: "b2", dueAtMs: clockMs, payload: { n: 2 } });
    });
    const blocker = new DatabaseSync(dbPath);
    let busyLocked = false;
    const busyHandled: { n: number; attempt: number }[] = [];
    const busyWorker = queue.registerWorker<{ n: number }>(
      basePolicy({ kind: "busy.kind", batch: 4 }),
      {
        async handle(item) {
          busyHandled.push({ n: item.payload.n, attempt: item.attempt });
          if (item.payload.n === 1 && !busyLocked) {
            busyLocked = true;
            blocker.exec("BEGIN IMMEDIATE");
          }
          return { kind: "done" };
        },
      },
      { autoStart: false, now: () => clockMs },
    );
    try {
      const busyReport = await busyWorker.tick();
      assertDE4TickConservation(busyReport, "H7-sqlite-busy-finish");
      assert.equal(busyReport.claimed, 2);
      assert.equal(busyReport.pending, 2, "H7 SQLITE_BUSY must retain both b1 finish and b2 release in pendingFinishes");
      assert.equal(busyReport.lost, 0);
      assert.deepEqual(busyHandled, [{ n: 1, attempt: 0 }], "H7 b2 must not start while DB is busy");

      const stillLockedReport = await busyWorker.tick();
      assertDE4TickConservation(stillLockedReport, "H7-still-locked");
      assert.equal(stillLockedReport.claimed, 0, "H7 must not claim new work before pending finishes drain");
      assert.equal(stillLockedReport.recovered, 0);

      blocker.exec("ROLLBACK");
      busyLocked = false;

      clockMs += MIN_EFFECT_LEASE_MS + 1_000;
      const storePeer = new EvidenceStore({ databasePath: symlinkDbPath, vaultKey });
      const queuePeer = new DurableEffectQueue(storePeer, { now: () => clockMs });
      let peerBusyCalls = 0;
      const peerWorker = queuePeer.registerWorker(
        basePolicy({ kind: "busy.kind", batch: 4 }),
        { async handle() { peerBusyCalls += 1; return { kind: "done" }; } },
        { autoStart: false, now: () => clockMs },
      );
      const peerReport = await peerWorker.tick();
      assertDE4TickConservation(peerReport, "H7-peer-fenced-pending-settlement");
      assert.equal(peerReport.claimed, 0, "H7 peer worker must not reclaim pending settlement across symlinked DB");
      assert.equal(peerReport.expired, 0, "H7 peer worker must not expire pending settlement lease");
      assert.equal(peerBusyCalls, 0);
      await peerWorker.close();
      await queuePeer.close();
      storePeer.close();

      const recoverReport = await busyWorker.tick();
      assertDE4TickConservation(recoverReport, "H7-sqlite-busy-recover");
      assert.equal(recoverReport.recovered, 2, "H7 recovery tick must drain both pending finishes");
      assert.equal(recoverReport.released, 1, "H7 unstarted b2 must release without consuming attempts");
      assert.equal(recoverReport.done, 2, "H7 b1 recovers done and b2 claims and completes in recovery tick");
      assert.deepEqual(busyHandled, [{ n: 1, attempt: 0 }, { n: 2, attempt: 0 }], "H7 b2 must execute with attempt 0");
      const busyRows = store.read(db => db.all<{ state: string; attempt: number }>(
        "SELECT state, attempt FROM durable_effects WHERE kind='busy.kind'",
      )).map(row => ({ state: row.state, attempt: row.attempt }));
      assert.deepEqual(busyRows, [{ state: "done", attempt: 0 }, { state: "done", attempt: 0 }]);
    } finally {
      if (busyLocked) blocker.exec("ROLLBACK");
      blocker.close();
      await busyWorker.close();
    }

    let hungNowCalls = 0;
    let hungClock = clockMs;
    const hungNow = () => {
      hungNowCalls += 1;
      if (hungNowCalls === 3) hungClock += MIN_EFFECT_LEASE_MS - effectLeaseMarginMs(MIN_EFFECT_LEASE_MS) - 40;
      return hungClock;
    };
    store.write(tx => {
      queue.enqueueInTx(tx, { kind: "hung.kind", scopeKey: "s-hung", dedupKey: "h1", maxAttempts: 3, dueAtMs: hungClock, payload: {} });
    });
    let releaseHung!: () => void;
    const hungGate = new Promise<void>(resolve => { releaseHung = resolve; });
    let hungPeerCalls = 0;
    const hungWorker = queue.registerWorker(
      basePolicy({ kind: "hung.kind", leaseMs: MIN_EFFECT_LEASE_MS }),
      { async handle() { await hungGate; return { kind: "done" }; } },
      { autoStart: false, now: hungNow },
    );
    const hungStart = Date.now();
    const hungReport = await hungWorker.tick();
    assertDE4TickConservation(hungReport, "hung-lease-timeout");
    assert.equal(hungReport.retried, 1, "uncooperative handler must resolve tick as handler-lease-timeout");
    assert.ok(Date.now() - hungStart < 2_000, "tick must not block indefinitely on uncooperative handler");
    const storeHungPeer = new EvidenceStore({ databasePath: symlinkDbPath, vaultKey });
    const queueHungPeer = new DurableEffectQueue(storeHungPeer, { now: () => hungClock + 60_000 });
    const hungPeer = queueHungPeer.registerWorker(
      basePolicy({ kind: "hung.kind", leaseMs: MIN_EFFECT_LEASE_MS }),
      { async handle() { hungPeerCalls += 1; return { kind: "done" }; } },
      { autoStart: false, now: () => hungClock + 60_000 },
    );
    await hungPeer.tick();
    assert.equal(hungPeerCalls, 0, "hung handler fence must hold until handler actually settles");
    const closeStart = Date.now();
    await hungWorker.close();
    assert.ok(Date.now() - closeStart < 2_000, "worker.close() must not hang on uncooperative handler");
    releaseHung();
    await delay(20);
    await hungPeer.tick();
    assert.equal(hungPeerCalls, 1, "peer worker may execute once hung handler settles and releases fence");
    await hungPeer.close();
    await queueHungPeer.close();
    storeHungPeer.close();
  } finally {
    await queue.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("red mutants M-DE-1..M-DE-4 mutate real production code paths and fail their shared target invariants", { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-de-mutants-"));
  const vaultKey = randomBytes(32);
  let clockMs = 1_700_000_000_000;
  const cleanups: (() => void)[] = [];

  try {
    const mDe1Loaded = await loadMutatedModule<typeof import("../packages/host/src/evidence/effect-outbox.js")>(
      "packages/host/src/evidence/effect-outbox.ts",
      [{
        target: `    if (insert.changes === 1) {
      return { effectId: validated.effectId, inserted: true };
    }`,
        replacement: `    if (insert.changes === 1) {
      const cnt = tx.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE kind=?", item.kind)?.n ?? 0;
      if (cnt > 64) {
        tx.run("DELETE FROM durable_effects WHERE effect_id IN (SELECT effect_id FROM durable_effects WHERE kind=? ORDER BY created_at_ms ASC, rowid ASC LIMIT 1)", item.kind);
      }
      return { effectId: validated.effectId, inserted: true };
    }`,
      }],
    );
    cleanups.push(mDe1Loaded.cleanup);
    const store1 = new EvidenceStore({ databasePath: join(root, "mde1.sqlite3"), vaultKey });
    const queue1 = new mDe1Loaded.mod.DurableEffectQueue(store1, { now: () => clockMs });
    try {
      const committedMDe1 = new Set<string>();
      store1.write(tx => {
        for (let i = 0; i < 80; i += 1) {
          const res = queue1.enqueueInTx(tx, { kind: "mutant.de1", scopeKey: "s1", dedupKey: `m1-${i}`, dueAtMs: clockMs + i, payload: { i } });
          committedMDe1.add(res.effectId);
        }
      });
      const mDe1Rows = store1.read(db => db.all<RowSnapshot>(
        "SELECT effect_id, scope_key, state, attempt, max_attempts FROM durable_effects WHERE kind='mutant.de1'",
      ));
      assert.throws(
        () => assertDE1NonEviction(committedMDe1, mDe1Rows, "M-DE-1"),
        /DE-1 committed effect/,
        "M-DE-1 mutated production enqueueInTx evicting durable rows must violate DE-1",
      );
    } finally {
      await queue1.close();
      store1.close();
    }

    const mDe2Loaded = await loadMutatedModule<typeof import("../packages/host/src/evidence/effect-outbox.js")>(
      "packages/host/src/evidence/effect-outbox.ts",
      [{
        target: `      if (action.kind === "defer") {
        const waitMs = Math.max(action.afterMs, this.policy.pollIntervalMs, MIN_EFFECT_DEFER_MS);
        const res = tx.run(
          "UPDATE durable_effects SET state='due', due_at_ms=?, lease_token=NULL, lease_until_ms=NULL "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nowMs + waitMs,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "deferred" : "lost";
      }`,
        replacement: `      if (action.kind === "defer") {
        const waitMs = Math.max(action.afterMs, this.policy.pollIntervalMs, MIN_EFFECT_DEFER_MS);
        const nextAttempt = existing.attempt + 1;
        const res = nextAttempt >= existing.max_attempts
          ? tx.run("UPDATE durable_effects SET state='exhausted', attempt=?, lease_token=NULL, lease_until_ms=NULL, finished_at_ms=? WHERE effect_id=? AND state='claimed' AND lease_token=?", nextAttempt, nowMs, item.effectId, item.leaseToken)
          : tx.run("UPDATE durable_effects SET state='due', attempt=?, due_at_ms=?, lease_token=NULL, lease_until_ms=NULL WHERE effect_id=? AND state='claimed' AND lease_token=?", nextAttempt, nowMs + waitMs, item.effectId, item.leaseToken);
        return res.changes === 1 ? "deferred" : "lost";
      }`,
      }],
    );
    cleanups.push(mDe2Loaded.cleanup);
    const store2 = new EvidenceStore({ databasePath: join(root, "mde2.sqlite3"), vaultKey });
    const queue2 = new mDe2Loaded.mod.DurableEffectQueue(store2, { now: () => clockMs });
    try {
      const mDe2Id = store2.write(tx => queue2.enqueueInTx(tx, { kind: "mutant.de2", scopeKey: "s2", dedupKey: "de2-1", maxAttempts: 2, dueAtMs: clockMs, payload: {} })).effectId;
      const w2 = queue2.registerWorker(basePolicy({ kind: "mutant.de2" }), { async handle() { return { kind: "defer", afterMs: MIN_EFFECT_DEFER_MS }; } }, { autoStart: false, now: () => clockMs });
      await w2.tick();
      clockMs += MIN_EFFECT_DEFER_MS + 100;
      await w2.tick();
      await w2.close();
      const mDe2Rows = store2.read(db => db.all<RowSnapshot>("SELECT effect_id, scope_key, state, attempt, max_attempts FROM durable_effects WHERE effect_id = ?", mDe2Id));
      assert.throws(() => assertDE2DeferPreservesBudget(new Set([mDe2Id]), mDe2Rows, "M-DE-2"), /DE-2 deferred effect/, "M-DE-2 mutated production EffectWorker must violate DE-2");
    } finally {
      await queue2.close();
      store2.close();
    }

    const mDe3Loaded = await loadMutatedModule<typeof import("../packages/host/src/evidence/effect-outbox.js")>(
      "packages/host/src/evidence/effect-outbox.ts",
      [{
        target: `  private skipScope(scopeKey: string, nowMs: number): void {
    const duration = Math.max(this.policy.refusedSkipMs, this.policy.pollIntervalMs * 2);
    if (!this.skippedScopes.has(scopeKey) && this.skippedScopes.size >= EFFECT_MAX_SKIPPED_SCOPES) {
      const oldest = this.skippedScopes.keys().next().value;
      if (oldest !== undefined) this.skippedScopes.delete(oldest);
    }
    this.skippedScopes.set(scopeKey, nowMs + duration);
  }`,
        replacement: "  private skipScope(_scopeKey: string, _nowMs: number): void {}",
      }],
    );
    cleanups.push(mDe3Loaded.cleanup);
    const store3 = new EvidenceStore({ databasePath: join(root, "mde3.sqlite3"), vaultKey });
    const queue3 = new mDe3Loaded.mod.DurableEffectQueue(store3, { now: () => clockMs });
    try {
      store3.write(tx => {
        for (let i = 0; i < 5_000; i += 1) {
          queue3.enqueueInTx(tx, { kind: "mutant.de3", scopeKey: "aaa-halted-1", dedupKey: `m3-h1-${i}`, dueAtMs: clockMs - 20_000, payload: { i } });
          queue3.enqueueInTx(tx, { kind: "mutant.de3", scopeKey: "aaa-halted-2", dedupKey: `m3-h2-${i}`, dueAtMs: clockMs - 10_000, payload: { i } });
        }
        queue3.enqueueInTx(tx, { kind: "mutant.de3", scopeKey: "zzz-healthy", dedupKey: "m3-ok", dueAtMs: clockMs, payload: {} });
      });
      const deliveredM3: string[] = [];
      const w3 = queue3.registerWorker(
        basePolicy({ kind: "mutant.de3", batch: 4 }),
        { admitScope: scope => scope !== "aaa-halted-1" && scope !== "aaa-halted-2", async handle(item) { deliveredM3.push(item.scopeKey); return { kind: "done" }; } },
        { autoStart: false, now: () => clockMs },
      );
      await w3.tick();
      await w3.close();
      assert.throws(() => assertDE3HealthyScopeServed(deliveredM3, "zzz-healthy"), /DE-3 healthy scope/, "M-DE-3 mutated production EffectWorker without skipScope must violate DE-3");
    } finally {
      await queue3.close();
      store3.close();
    }

    const mDe4Loaded = await loadMutatedModule<typeof import("../packages/host/src/evidence/effect-outbox.js")>(
      "packages/host/src/evidence/effect-outbox.ts",
      [
        { target: "getPendingSettlement(this.dbKey, row.effect_id)", replacement: "undefined" },
        { target: "getActiveEffect(this.dbKey, row.effect_id)", replacement: "undefined" },
        { target: "isEffectFenced(this.dbKey, item.effectId)", replacement: "false", all: true },
        {
          target: `      const existing = tx.get<{ encrypted_payload: string; attempt: number; max_attempts: number; sealed_bridge: number }>(
        "SELECT encrypted_payload, attempt, max_attempts, sealed_bridge FROM durable_effects WHERE effect_id=? AND state='claimed' AND lease_token=?",
        item.effectId,
        item.leaseToken,
      );`,
          replacement: `      const existing = tx.get<{ encrypted_payload: string; attempt: number; max_attempts: number; sealed_bridge: number }>(
        "SELECT encrypted_payload, attempt, max_attempts, sealed_bridge FROM durable_effects WHERE effect_id=? AND state='claimed'",
        item.effectId,
      );`,
        },
        {
          target: `      if (action.kind === "fail") {
        const res = tx.run(
          "UPDATE durable_effects SET state='failed', lease_token=NULL, lease_until_ms=NULL, finished_at_ms=?, encrypted_payload=? "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nowMs,
          updatedSealed,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "failed" : "lost";
      }`,
          replacement: `      if (action.kind === "fail") {
        const res = tx.run("UPDATE durable_effects SET state='failed', lease_token=NULL, lease_until_ms=NULL, finished_at_ms=?, encrypted_payload=? WHERE effect_id=? AND state='claimed'", nowMs, updatedSealed, item.effectId);
        return res.changes === 1 ? "failed" : "lost";
      }`,
        },
      ],
    );
    cleanups.push(mDe4Loaded.cleanup);
    const dbPath4 = join(root, "mde4.sqlite3");
    const store4a = new EvidenceStore({ databasePath: dbPath4, vaultKey });
    const store4b = new EvidenceStore({ databasePath: dbPath4, vaultKey });
    const queue4a = new mDe4Loaded.mod.DurableEffectQueue(store4a, { now: () => clockMs });
    const queue4b = new mDe4Loaded.mod.DurableEffectQueue(store4b, { now: () => clockMs });
    try {
      const mDe4Id = store4a.write(tx => queue4a.enqueueInTx(tx, { kind: "mutant.de4", scopeKey: "s4", dedupKey: "de4-1", maxAttempts: 3, dueAtMs: clockMs, payload: {} })).effectId;
      let aEntered!: () => void; const aReady = new Promise<void>(r => { aEntered = r; });
      let aRelease!: () => void; const aGate = new Promise<void>(r => { aRelease = r; });
      let bEntered!: () => void; const bReady = new Promise<void>(r => { bEntered = r; });
      let bRelease!: () => void; const bGate = new Promise<void>(r => { bRelease = r; });
      const w4a = queue4a.registerWorker(basePolicy({ kind: "mutant.de4", leaseMs: MIN_EFFECT_LEASE_MS }), { async handle() { aEntered(); await aGate; return { kind: "fail", error: "stale-overwrite" }; } }, { autoStart: false, now: () => clockMs });
      const w4b = queue4b.registerWorker(basePolicy({ kind: "mutant.de4", leaseMs: MIN_EFFECT_LEASE_MS }), { async handle() { bEntered(); await bGate; return { kind: "done" }; } }, { autoStart: false, now: () => clockMs });
      const tickA = w4a.tick(); await aReady;
      clockMs += MIN_EFFECT_LEASE_MS + 1_000;
      const tickB = w4b.tick(); await bReady;
      aRelease(); await tickA;
      const mDe4Row = store4b.read(db => db.get<{ state: string }>("SELECT state FROM durable_effects WHERE effect_id=?", mDe4Id));
      bRelease(); await tickB;
      await w4a.close(); await w4b.close();
      assert.throws(() => assertDE4StateProtected(mDe4Row?.state, "claimed", "M-DE-4"), /DE-4 stale claim overwrote/, "M-DE-4 mutated production EffectWorker without lease_token predicate must violate DE-4");
    } finally {
      await queue4a.close(); await queue4b.close(); store4a.close(); store4b.close();
    }
  } finally {
    for (const cleanup of cleanups) cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
