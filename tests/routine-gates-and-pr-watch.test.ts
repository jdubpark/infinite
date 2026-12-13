import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { CreateGoal, ProductGoal } from "../packages/host/src/goal-types.js";
import { PrWatchService, type FetchPrComments, type PrComment } from "../packages/host/src/pr-watch.js";
import type { CreateRoutine, Routine } from "../packages/host/src/routine-types.js";
import { RoutineService, type GateScriptInput, type GateScriptResult } from "../packages/host/src/routines.js";
import { SignalService } from "../packages/host/src/signals/service.js";
import { addToPendingWake, signalKinds, type ProjectSignal, type SignalKind, type SignalReader } from "../packages/host/src/signals/types.js";
import { TeamError } from "../packages/host/src/teams.js";
import type { Config } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import {
  PR_WATCH_MAX_COMMENT_WAKES,
  PR_WATCH_POLL_INTERVAL_MS,
  prWatchRegisterSchema,
} from "../packages/host/src/wave-p2-types.js";

const LINEUP = {
  coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "model", effort: "high", tier: "strong" },
  implementers: [],
  escalations: [],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "model", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "model", effort: "high", tier: "strong" },
} as Config["teams"] extends { lineup?: infer T } ? T : never;

function setupRoutine(overrides: {
  runGateScript?: (input: GateScriptInput) => Promise<GateScriptResult>;
  withPrefix?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "routine-gate-test-")));
  const stateDir = join(root, "state");
  const projectDir = join(root, "repo");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const config = {
    stateDir,
    projects: [{ id: "demo", name: "Demo", path: projectDir, team: { checks: [{ command: "node", args: ["check.js"] }] } }],
    teams: {
      lineup: LINEUP,
      trustWorkspaces: true,
      ...(overrides.withPrefix ? { commandPrefix: { command: "safe", args: [] } } : {}),
    },
    agents: { claude: { command: "claude", args: [] } },
  } as unknown as Config;
  const key = Buffer.alloc(32, 11);
  const goals = new Map<string, ProductGoal>();
  const launched: CreateGoal[] = [];
  const createService = (hookOverride?: { runGateScript?: (input: GateScriptInput) => Promise<GateScriptResult> }) =>
    new RoutineService(
      config,
      key,
      {
        get: (id: string) => {
          const goal = goals.get(id);
          if (!goal) throw new TeamError(404, "goal-not-found", "missing");
          return structuredClone(goal);
        },
      } as never,
      {
        isProjectBusy: async () => false,
        startGoal: async (request, admit) => {
          admit();
          launched.push(structuredClone(request));
          const goal = {
            ...request,
            id: request.requestId,
            requestId: undefined,
            revision: 1,
            status: "running",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            lineup: LINEUP,
            cycles: [],
            memberCount: 0,
            steering: [],
            events: [],
            outcomes: [],
          } as unknown as ProductGoal;
          goals.set(goal.id, goal);
          return structuredClone(goal);
        },
        ...(hookOverride ? hookOverride : overrides.runGateScript ? { runGateScript: overrides.runGateScript } : {}),
      },
    );
  const makeRequest = (fields: Partial<CreateRoutine> = {}): CreateRoutine => ({
    requestId: randomUUID(),
    goal: {
      projectId: "demo",
      title: "Gate task",
      objective: "Run bounded work when gate passes",
      successCriteria: "The requested change is available",
      allowedPaths: ["src"],
      maxRuns: 1,
      maxMinutes: 5,
      maxMembers: 4,
    } as CreateRoutine["goal"],
    intervalMinutes: 5,
    maxOccurrences: 3,
    startsAt: new Date(Date.now() + 20).toISOString(),
    expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
    ...fields,
  });
  return { root, stateDir, projectDir, config, key, goals, launched, createService, makeRequest };
}

function memoryInbox() {
  const signals: ProjectSignal[] = [];
  const reader: SignalReader = {
    head: () => signals.at(-1)?.seq ?? 0,
    after: (projectId, seq, options) =>
      signals
        .filter(signal => signal.projectId === projectId && signal.seq > seq && (!options?.kinds || options.kinds.includes(signal.kind)))
        .slice(0, options?.limit ?? 50),
  };
  const add = (kind: SignalKind) => {
    const base = { seq: signals.length + 1, id: randomUUID(), projectId: "demo", key: randomUUID(), at: new Date().toISOString() };
    const signal: ProjectSignal =
      kind === "owner"
        ? { ...base, kind, text: "owner wake" }
        : kind === "pr-comment"
          ? { ...base, kind, branch: "feat/gate", prNumber: 7, commentId: `c-${signals.length + 1}`, summary: "review comment" }
          : { ...base, kind };
    signals.push(signal);
    return signal;
  };
  return { reader, add };
}

test("gateScript default sh -c runner skips on non-zero exit with 0 tokens and launches when exit 0", async () => {
  const f = setupRoutine();
  const service = f.createService();
  const realNow = Date.now;
  const base = realNow();
  let offsetMs = 0;
  Date.now = () => base + offsetMs;
  try {
    const created = await service.create(
      f.makeRequest({
        gateScript: { script: "test -f ready.flag", timeoutSeconds: 10 },
      }),
    );
    offsetMs = 50;
    await service.tick();
    assert.equal(f.launched.length, 0);
    const skipped = service.get(created.id);
    assert.equal(skipped.occurrences.length, 0);
    assert.equal(skipped.gateSkips?.length, 1);
    assert.equal(skipped.gateSkips![0]!.exitCode, 1);
    assert.equal(skipped.gateSkips![0]!.timedOut, false);
    assert.equal(skipped.gateSkips![0]!.tokensSpent, 0);
    assert.match(skipped.gateSkips![0]!.summary, /^\[host receipt\]/);

    writeFileSync(join(f.projectDir, "ready.flag"), "ok\n", "utf8");
    offsetMs = 60_000;
    await service.tick();
    assert.equal(f.launched.length, 0);

    offsetMs = 6 * 60_000;
    await service.tick();
    assert.equal(f.launched.length, 1);
    const running = service.get(created.id);
    assert.equal(running.status, "running");
    assert.equal(running.occurrences.length, 1);
  } finally {
    Date.now = realNow;
    await service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("gateScript non-zero and timeout skips consume pendingWake without tight-looping and retain last 32 receipts", async () => {
  const gateCalls: GateScriptInput[] = [];
  let nextResult: GateScriptResult = { exitCode: 1, timedOut: false };
  const f = setupRoutine({
    runGateScript: async input => {
      gateCalls.push(input);
      return nextResult;
    },
  });
  const service = f.createService();
  const inbox = memoryInbox();
  service.useSignals(inbox.reader, () => []);
  const realNow = Date.now;
  const base = realNow();
  let offsetMs = 0;
  Date.now = () => base + offsetMs;
  try {
    const created = await service.create(
      f.makeRequest({
        intervalMinutes: 60,
        wakeOn: ["pr-comment"],
        gateScript: { script: "check-pr-ready", timeoutSeconds: 60 },
        expiresAt: new Date(base + 48 * 3_600_000).toISOString(),
      }),
    );

    offsetMs = 1_000;
    inbox.add("pr-comment");
    await service.tick();
    assert.equal(gateCalls.length, 1);
    assert.equal(gateCalls[0]!.projectPath, f.projectDir);
    assert.equal(gateCalls[0]!.timeoutMs, 60_000);
    assert.equal(f.launched.length, 0);
    let current = service.get(created.id);
    assert.equal(current.pendingWake, undefined);
    assert.equal(current.wakeDeferred, undefined);
    assert.equal(current.gateSkips?.length, 1);
    assert.equal(current.gateSkips![0]!.tokensSpent, 0);
    assert.match(current.gateSkips![0]!.summary, /^\[host receipt\]/);

    for (let second = 1; second <= 5; second += 1) {
      offsetMs += 1_000;
      await service.tick();
    }
    assert.equal(gateCalls.length, 1);
    assert.equal(f.launched.length, 0);

    nextResult = { exitCode: null, timedOut: true };
    inbox.add("pr-comment");
    offsetMs += 1_000;
    await service.tick();
    assert.equal(gateCalls.length, 2);
    assert.equal(f.launched.length, 0);
    current = service.get(created.id);
    assert.equal(current.gateSkips?.length, 2);
    assert.equal(current.gateSkips![1]!.timedOut, true);
    assert.equal(current.gateSkips![1]!.exitCode, null);
    assert.equal(current.gateSkips![1]!.tokensSpent, 0);
    assert.match(current.gateSkips![1]!.summary, /^\[host receipt\]/);

    for (let second = 1; second <= 3; second += 1) {
      offsetMs += 1_000;
      await service.tick();
    }
    assert.equal(gateCalls.length, 2);

    nextResult = { exitCode: 2, timedOut: false };
    for (let i = 0; i < 34; i += 1) {
      inbox.add("pr-comment");
      offsetMs += 1_000;
      await service.tick();
    }
    current = service.get(created.id);
    assert.equal(current.gateSkips?.length, 32);
    assert.equal(f.launched.length, 0);

    nextResult = { exitCode: 0, timedOut: false };
    const passingSignal = inbox.add("pr-comment");
    offsetMs += 1_000;
    await service.tick();
    assert.equal(f.launched.length, 1);
    current = service.get(created.id);
    assert.equal(current.status, "running");
    assert.deepEqual(current.occurrences[0]!.wake, { signalIds: [passingSignal.id], dropped: 0 });
  } finally {
    Date.now = realNow;
    await service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("tampering with gateScript on disk fails Routine.authority and blocks the routine", async () => {
  let gateRan = 0;
  const f = setupRoutine({
    runGateScript: async () => {
      gateRan += 1;
      return { exitCode: 0, timedOut: false };
    },
  });
  const first = f.createService();
  const realNow = Date.now;
  const base = realNow();
  let offsetMs = 0;
  Date.now = () => base + offsetMs;
  try {
    const edited = await first.create(f.makeRequest({ gateScript: { script: "test -f ok", timeoutSeconds: 10 } }));
    const removed = await first.create(f.makeRequest({ gateScript: { script: "test -f ok", timeoutSeconds: 10 } }));
    const injected = await first.create(f.makeRequest());
    const untouched = await first.create(f.makeRequest());
    await first.close();

    const tamper = (id: string, mutate: (routine: Routine) => void) => {
      const file = join(f.stateDir, "routines", `${id}.sealed`);
      const stored = unseal<{ routine: Routine; fingerprint: string; authority: string; receipts: Record<string, string> }>(
        f.key,
        `routine:${id}`,
        readFileSync(file, "utf8"),
      );
      mutate(stored.routine);
      writeSealed(file, f.key, `routine:${id}`, stored);
    };

    tamper(edited.id, routine => {
      routine.gateScript = { script: "echo tampered", timeoutSeconds: 10 };
    });
    tamper(removed.id, routine => {
      delete routine.gateScript;
    });
    tamper(injected.id, routine => {
      routine.gateScript = { script: "echo injected", timeoutSeconds: 10 };
    });

    const restarted = f.createService();
    try {
      offsetMs = 50;
      await restarted.tick();
      assert.equal(restarted.get(edited.id).status, "blocked");
      assert.equal(restarted.get(removed.id).status, "blocked");
      assert.equal(restarted.get(injected.id).status, "blocked");
      assert.equal(restarted.get(untouched.id).status, "running");
      assert.equal(gateRan, 0);
      assert.equal(f.launched.length, 1);
      await assert.rejects(
        restarted.resume(edited.id, { requestId: randomUUID(), revision: restarted.get(edited.id).revision }),
        /approval policy changed/,
      );
    } finally {
      await restarted.close();
    }
  } finally {
    Date.now = realNow;
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("pr-comment signal kind validates fields, stores in SignalService, and propagates to PendingWake", () => {
  assert.ok(signalKinds.includes("pr-comment"));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-comment-sig-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: randomBytes(32) });
  try {
    const signals = new SignalService({ store, now: () => Date.parse("2026-12-13T09:00:00.000Z") });
    const badRevert = signals.record({ projectId: "demo", kind: "revert", key: "r1", prNumber: 5 });
    assert.equal(badRevert.recorded, false);
    assert.ok("failure" in badRevert && badRevert.failure === "invalid");

    const badPrWorkflow = signals.record({ projectId: "demo", kind: "pr-comment", key: "p1", workflow: "CI" });
    assert.equal(badPrWorkflow.recorded, false);
    assert.ok("failure" in badPrWorkflow && badPrWorkflow.failure === "invalid");

    const recorded = signals.record({
      projectId: "demo",
      kind: "pr-comment",
      key: "pr-42-c1",
      branch: "feat/watch",
      prNumber: 42,
      commentId: "c1",
      summary: "reviewer: please add a boundary check",
    });
    assert.equal(recorded.recorded, true);

    const read = signals.reader().after("demo", 0, { kinds: ["pr-comment"] });
    assert.equal(read.length, 1);
    assert.equal(read[0]!.kind, "pr-comment");
    if (read[0]!.kind === "pr-comment") {
      assert.equal(read[0]!.branch, "feat/watch");
      assert.equal(read[0]!.prNumber, 42);
      assert.equal(read[0]!.commentId, "c1");
      assert.equal(read[0]!.summary, "reviewer: please add a boundary check");
    }

    const pending = addToPendingWake(undefined, read, "2026-12-13T09:00:00.000Z");
    assert.ok(pending);
    assert.equal(pending.signals.length, 1);
    assert.equal(pending.signals[0]!.kind, "pr-comment");
    if (pending.signals[0]!.kind === "pr-comment") {
      assert.equal(pending.signals[0]!.prNumber, 42);
      assert.equal(pending.signals[0]!.commentId, "c1");
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PrWatchService enforces 2-min cadence, 10-wake cap, deduplication, prePushConfirmed gate, and key fallback", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-test-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const key = randomBytes(32);
  let clock = Date.parse("2026-12-13T10:00:00.000Z");
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: randomBytes(32) });
  const signals = new SignalService({ store, now: () => clock });
  let fetchCalls = 0;
  let nextComments: PrComment[] = [];
  const fetchComments: FetchPrComments = async () => {
    fetchCalls += 1;
    return nextComments;
  };
  const service = new PrWatchService({ stateDir, key, signals, fetchComments, now: () => clock });
  try {
    assert.equal(
      prWatchRegisterSchema.safeParse({
        requestId: randomUUID(),
        projectId: "demo",
        repoSlug: "acme/infinite",
        branch: "feat/pr",
        prNumber: 12,
        pollIntervalMs: PR_WATCH_POLL_INTERVAL_MS - 1,
      }).success,
      false,
    );
    assert.equal(
      prWatchRegisterSchema.safeParse({
        requestId: randomUUID(),
        projectId: "demo",
        repoSlug: "acme/infinite",
        branch: "feat/pr",
        prNumber: 12,
        maxCommentWakes: PR_WATCH_MAX_COMMENT_WAKES + 1,
      }).success,
      false,
    );

    const requestId = randomUUID();
    const watch = await service.register({
      requestId,
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/pr",
      prNumber: 12,
    });
    assert.equal(watch.prePushConfirmed, false);
    assert.equal(watch.pollIntervalMs, PR_WATCH_POLL_INTERVAL_MS);
    assert.equal(watch.maxCommentWakes, PR_WATCH_MAX_COMMENT_WAKES);
    assert.equal(watch.active, true);

    const replay = await service.register({
      requestId,
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/pr",
      prNumber: 12,
    });
    assert.deepEqual(replay, watch);

    await assert.rejects(
      service.register({
        requestId,
        projectId: "demo",
        repoSlug: "acme/infinite",
        branch: "feat/other",
        prNumber: 12,
      }),
      { status: 409, code: "request-conflict" },
    );

    assert.throws(() => service.assertPrePushConfirmed("demo", "feat/pr"), { status: 409, code: "pre-push-unconfirmed" });
    assert.throws(() => service.assertPrePushConfirmed("demo", "unknown"), { status: 409, code: "pre-push-unconfirmed" });

    const confirmed = await service.confirmPrePush(watch.id, true);
    assert.equal(confirmed.prePushConfirmed, true);
    assert.equal(service.assertPrePushConfirmed("demo", "feat/pr").id, watch.id);

    await service.confirmPrePush(watch.id, false);
    assert.throws(() => service.assertPrePushConfirmed("demo", "feat/pr"), { status: 409, code: "pre-push-unconfirmed" });
    await service.confirmPrePush(watch.id, true);

    nextComments = [
      { id: "c1", author: "alice", body: "First comment" },
      { id: "c2", author: "bob", body: "Second comment" },
      { id: "c2", author: "bob", body: "Duplicate in same poll" },
    ];
    const [firstPoll, concurrentPoll] = await Promise.all([service.pollOne(watch.id), service.pollOne(watch.id)]);
    assert.equal(fetchCalls, 1);
    assert.equal(firstPoll.checked, true);
    assert.equal(firstPoll.emitted, 2);
    assert.equal(firstPoll.registration.commentWakesEmitted, 2);
    assert.equal(concurrentPoll.checked, false);
    assert.equal(concurrentPoll.skippedReason, "interval-not-elapsed");

    clock += PR_WATCH_POLL_INTERVAL_MS - 1;
    const tooEarly = await service.pollOne(watch.id);
    assert.equal(tooEarly.checked, false);
    assert.equal(tooEarly.skippedReason, "interval-not-elapsed");
    assert.equal(fetchCalls, 1);

    clock += 1;
    nextComments = [
      { id: "c1", author: "alice", body: "First comment" },
      { id: "c2", author: "bob", body: "Second comment" },
      { id: "c3", author: "carol", body: "Third comment" },
    ];
    const secondPoll = await service.pollOne(watch.id);
    assert.equal(fetchCalls, 2);
    assert.equal(secondPoll.checked, true);
    assert.equal(secondPoll.emitted, 1);
    assert.equal(secondPoll.registration.commentWakesEmitted, 3);
    assert.equal(secondPoll.registration.lastSeenCommentId, "c3");

    await service.close();

    const reloaded = new PrWatchService({ stateDir, key, signals, fetchComments, now: () => clock });
    try {
      const persisted = reloaded.get(watch.id);
      assert.equal(persisted.commentWakesEmitted, 3);
      assert.equal(persisted.prePushConfirmed, true);

      clock += PR_WATCH_POLL_INTERVAL_MS;
      nextComments = [{ id: "c3", author: "carol", body: "Third comment replayed" }];
      const dedupAfterRestart = await reloaded.pollOne(watch.id);
      assert.equal(dedupAfterRestart.checked, true);
      assert.equal(dedupAfterRestart.emitted, 0);
      assert.equal(dedupAfterRestart.registration.commentWakesEmitted, 3);

      clock += PR_WATCH_POLL_INTERVAL_MS;
      nextComments = Array.from({ length: 12 }, (_, idx) => ({
        id: `c${idx + 4}`,
        author: "reviewer",
        body: `Burst comment ${idx + 4}`,
      }));
      const burstPoll = await reloaded.pollOne(watch.id);
      assert.equal(burstPoll.checked, true);
      assert.equal(burstPoll.emitted, 7);
      assert.equal(burstPoll.exhausted, true);
      assert.equal(burstPoll.registration.commentWakesEmitted, 10);
      assert.equal(burstPoll.registration.active, false);
      assert.ok(burstPoll.registration.exhaustedReason);

      const callsBeforeInactive = fetchCalls;
      clock += PR_WATCH_POLL_INTERVAL_MS * 2;
      const afterExhausted = await reloaded.pollOne(watch.id);
      assert.equal(afterExhausted.checked, false);
      assert.equal(afterExhausted.skippedReason, "inactive");
      assert.equal(fetchCalls, callsBeforeInactive);

      const recordedSignals = signals.reader().after("demo", 0, { kinds: ["pr-comment"], limit: 50 });
      assert.equal(recordedSignals.length, 10);

      assert.equal(await reloaded.remove(watch.id), true);
      assert.equal(await reloaded.remove(watch.id), false);
      assert.deepEqual(reloaded.list("demo"), []);
    } finally {
      await reloaded.close();
    }

    const wrongKeyService = new PrWatchService({ stateDir, key: randomBytes(32), signals, now: () => clock });
    try {
      assert.deepEqual(wrongKeyService.list(), []);
    } finally {
      await wrongKeyService.close();
    }
  } finally {
    await service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PrWatchService pr-comment signal wakes RoutineService through gateScript preflight", async () => {
  const f = setupRoutine({
    runGateScript: async () => ({ exitCode: 0, timedOut: false }),
  });
  const realNow = Date.now;
  const base = realNow();
  let offsetMs = 0;
  Date.now = () => base + offsetMs;
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.stateDir), vaultKey: randomBytes(32) });
  const signals = new SignalService({ store, now: () => Date.now() });
  const routines = f.createService();
  routines.useSignals(signals.reader(), () => []);
  const prWatch = new PrWatchService({
    stateDir: f.stateDir,
    key: randomBytes(32),
    signals,
    fetchComments: async () => [{ id: "rev-1", author: "reviewer", body: "Fix edge case" }],
    now: () => Date.now(),
  });
  try {
    const routine = await routines.create(
      f.makeRequest({
        intervalMinutes: 60,
        startsAt: new Date(base).toISOString(),
        wakeOn: ["pr-comment"],
        gateScript: { script: "true", timeoutSeconds: 5 },
      }),
    );
    const watch = await prWatch.register({
      requestId: randomUUID(),
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/wake",
      prNumber: 99,
      prePushConfirmed: true,
    });
    const poll = await prWatch.pollOne(watch.id);
    assert.equal(poll.emitted, 1);

    offsetMs = 1_000;
    await routines.tick();
    assert.equal(f.launched.length, 1);
    const updated = routines.get(routine.id);
    assert.equal(updated.occurrences.length, 1);
    assert.equal(updated.occurrences[0]!.wake?.signalIds.length, 1);
  } finally {
    Date.now = realNow;
    await prWatch.close();
    await routines.close();
    store.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("gateScript treats leftover background children holding pipes open as timed-out zero-token skip", async () => {
  const f = setupRoutine();
  const service = f.createService();
  try {
    const created = await service.create(
      f.makeRequest({
        startsAt: new Date(Date.now() + 5).toISOString(),
        gateScript: { script: "(sleep 3) & exit 0", timeoutSeconds: 10 },
      }),
    );
    await new Promise(resolve => setTimeout(resolve, 25));
    await service.tick();
    assert.equal(f.launched.length, 0);
    const skipped = service.get(created.id);
    assert.equal(skipped.occurrences.length, 0);
    assert.equal(skipped.gateSkips?.length, 1);
    assert.equal(skipped.gateSkips![0]!.exitCode, 0);
    assert.equal(skipped.gateSkips![0]!.timedOut, true);
    assert.equal(skipped.gateSkips![0]!.tokensSpent, 0);
    assert.match(skipped.gateSkips![0]!.summary, /^\[host receipt\]/);
  } finally {
    await service.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("PrWatchService persists disk-first and never caches failed mutations in memory", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-disk-first-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const key = randomBytes(32);
  const service = new PrWatchService({ stateDir, key });
  const sealedPath = join(stateDir, "pr-watch.sealed");
  try {
    const initial = await service.register({
      requestId: randomUUID(),
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/atomic",
      prNumber: 10,
    });
    const backup = readFileSync(sealedPath, "utf8");
    rmSync(sealedPath, { force: true });
    mkdirSync(sealedPath);

    const retryReqId = randomUUID();
    const retryPayload = {
      requestId: retryReqId,
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/second",
      prNumber: 11,
    };
    await assert.rejects(() => service.register(retryPayload));
    assert.equal(service.list().length, 1);
    await assert.rejects(() => service.register(retryPayload));
    assert.equal(service.list().length, 1);

    await assert.rejects(() => service.confirmPrePush(initial.id, true));
    assert.equal(service.get(initial.id).prePushConfirmed, false);

    await assert.rejects(() => service.deactivate(initial.id, "owner stop"));
    assert.equal(service.get(initial.id).active, true);

    await assert.rejects(() => service.remove(initial.id));
    assert.equal(service.get(initial.id).id, initial.id);

    rmSync(sealedPath, { recursive: true, force: true });
    writeFileSync(sealedPath, backup, "utf8");

    const registeredAfterRecovery = await service.register(retryPayload);
    assert.equal(registeredAfterRecovery.id, retryReqId);
    assert.equal(service.list().length, 2);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PrWatchService persists 10th wake before signals.record so crash cannot emit 11th wake and rolls back on throw", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-crash-cap-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const key = randomBytes(32);
  let clock = Date.parse("2026-12-13T11:00:00.000Z");
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: randomBytes(32) });
  const signals = new SignalService({ store, now: () => clock });
  const sealedPath = join(stateDir, "pr-watch.sealed");
  let diskSnapshotDuringTenthRecord = "";
  let recordCalls = 0;
  let throwNextRecord = false;
  const wrappedSignals = {
    record: (input: Parameters<SignalService["record"]>[0]) => {
      if (throwNextRecord) {
        throwNextRecord = false;
        throw new Error("transient signal sink error");
      }
      recordCalls += 1;
      const result = signals.record(input);
      if (recordCalls === 10) {
        diskSnapshotDuringTenthRecord = readFileSync(sealedPath, "utf8");
      }
      return result;
    },
  };
  let nextComments: PrComment[] = [];
  const service = new PrWatchService({
    stateDir,
    key,
    signals: wrappedSignals,
    fetchComments: async () => nextComments,
    now: () => clock,
  });
  try {
    const watch = await service.register({
      requestId: randomUUID(),
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/crash-cap",
      prNumber: 77,
    });

    throwNextRecord = true;
    nextComments = [{ id: "c1", author: "alice", body: "First comment" }];
    await assert.rejects(() => service.pollOne(watch.id), /transient signal sink error/);
    assert.equal(service.get(watch.id).commentWakesEmitted, 0);
    assert.equal(service.get(watch.id).active, true);
    const afterRollback = new PrWatchService({ stateDir, key, signals, now: () => clock });
    try {
      assert.equal(afterRollback.get(watch.id).commentWakesEmitted, 0);
    } finally {
      await afterRollback.close();
    }

    nextComments = Array.from({ length: 9 }, (_, idx) => ({
      id: `c${idx + 1}`,
      author: "alice",
      body: `Comment ${idx + 1}`,
    }));
    const firstNine = await service.pollOne(watch.id);
    assert.equal(firstNine.emitted, 9);
    assert.equal(firstNine.registration.active, true);

    clock += PR_WATCH_POLL_INTERVAL_MS;
    nextComments = [
      { id: "c10", author: "bob", body: "Tenth comment" },
      { id: "c11", author: "carol", body: "Eleventh comment" },
    ];
    const tenthPoll = await service.pollOne(watch.id);
    assert.equal(tenthPoll.emitted, 1);
    assert.equal(tenthPoll.exhausted, true);
    assert.ok(diskSnapshotDuringTenthRecord.length > 0);

    const crashStateDir = join(root, "crash-state");
    mkdirSync(crashStateDir, { recursive: true });
    writeFileSync(join(crashStateDir, "pr-watch.sealed"), diskSnapshotDuringTenthRecord, "utf8");
    const recovered = new PrWatchService({
      stateDir: crashStateDir,
      key,
      signals,
      fetchComments: async () => [
        { id: "c10", author: "bob", body: "Tenth comment" },
        { id: "c11", author: "carol", body: "Eleventh comment" },
      ],
      now: () => clock + PR_WATCH_POLL_INTERVAL_MS * 2,
    });
    try {
      const persisted = recovered.get(watch.id);
      assert.equal(persisted.commentWakesEmitted, 10);
      assert.equal(persisted.active, false);
      const afterCrashPoll = await recovered.pollOne(watch.id);
      assert.equal(afterCrashPoll.checked, false);
      assert.equal(afterCrashPoll.skippedReason, "inactive");
      assert.equal(afterCrashPoll.emitted, 0);
      const allSignals = signals.reader().after("demo", 0, { kinds: ["pr-comment"], limit: 50 });
      assert.equal(allSignals.length, 10);
    } finally {
      await recovered.close();
    }
  } finally {
    await service.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PrWatchService preserves lastCheckedAt cursor across fetch errors while throttling retries", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-watch-cursor-")));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  let clock = Date.parse("2026-12-13T12:00:00.000Z");
  const seenSince: (string | undefined)[] = [];
  let shouldFail = false;
  let comments: PrComment[] = [{ id: "c-init", author: "alice", body: "Initial review" }];
  const service = new PrWatchService({
    stateDir,
    key: randomBytes(32),
    fetchComments: async ({ since }) => {
      seenSince.push(since);
      if (shouldFail) throw new Error("github 502 bad gateway");
      return comments;
    },
    now: () => clock,
  });
  try {
    const watch = await service.register({
      requestId: randomUUID(),
      projectId: "demo",
      repoSlug: "acme/infinite",
      branch: "feat/cursor",
      prNumber: 108,
    });
    const first = await service.pollOne(watch.id);
    assert.equal(first.emitted, 1);
    const firstSuccessCursor = first.registration.lastCheckedAt;
    assert.ok(firstSuccessCursor);

    clock += PR_WATCH_POLL_INTERVAL_MS;
    shouldFail = true;
    await assert.rejects(() => service.pollOne(watch.id), /502 bad gateway/);
    assert.equal(service.get(watch.id).lastCheckedAt, firstSuccessCursor);

    clock += 1_000;
    const throttled = await service.pollOne(watch.id);
    assert.equal(throttled.checked, false);
    assert.equal(throttled.skippedReason, "interval-not-elapsed");

    clock += PR_WATCH_POLL_INTERVAL_MS;
    shouldFail = false;
    comments = [{ id: "c-outage", author: "bob", body: "Posted during outage" }];
    const recoveredPoll = await service.pollOne(watch.id);
    assert.equal(recoveredPoll.emitted, 1);
    assert.equal(seenSince.at(-1), firstSuccessCursor);
    assert.notEqual(recoveredPoll.registration.lastCheckedAt, firstSuccessCursor);
  } finally {
    await service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
