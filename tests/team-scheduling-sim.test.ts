import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import { persistedDigest, teamSaveSnapshot, TeamSaveTracker, type TeamSaveSnapshot } from "../packages/host/src/team-activity.js";
import { teamExecutionIdentityRequiredReason } from "../packages/host/src/team-creator.js";
import { ENTRY_INGEST_MS } from "../packages/host/src/team-entry-ingest.js";
import { teamSnapshotVersion } from "../packages/host/src/team-list.js";
import { TeamScheduler } from "../packages/host/src/team-scheduler.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { UsageService } from "../packages/host/src/usage-service.js";
import { openStore } from "./fixtures/team-event-store.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { rand } from "./outcome-sim-script.js";

const seed = Number(process.env.TEAM_SCHEDULING_SEED ?? 0x51ced);
const start = Date.parse("2026-11-01T12:00:00Z");

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

type ScheduleFault = "shared-batch" | "overlap" | "overcommit" | "blocked-reconcile" | "blocked-drain" | "late-dispatch";

async function schedule(t: TestContext, stalls: number, fault?: ScheduleFault) {
  const random = rand(seed + stalls);
  const cap = stalls === 2 ? 7 : 16;
  const ids = Array.from({ length: random.int(22, 36) + stalls }, (_, i) => `run-${i}`);
  const slow = new Set(ids.slice(0, stalls));
  const launches = gate(), controls = gate();
  const activeTicks = new Set<Promise<unknown>>();
  const heldControl = fault === "blocked-reconcile" || fault === "blocked-drain";
  const busy = new Set<string>();
  const started = new Map<string, number>();
  const waiting: (() => void)[] = [];
  const errors: unknown[] = [];
  let pause = true, stopping = false, overlap = false;
  let peak = 0, reconciles = 0, drains = 0, ingests = 0;
  const scheduler = new TeamScheduler({
    activeTicks,
    runIds: () => fault === "shared-batch" && busy.size ? [] : ids,
    async step(runId) {
      const id = fault === "overlap" && runId === ids[stalls] ? ids[0]! : runId;
      if (busy.has(id)) overlap = true;
      busy.add(id);
      peak = Math.max(peak, busy.size);
      started.set(id, (started.get(id) ?? 0) + 1);
      if (slow.has(id)) await launches.wait;
      else if (pause) await new Promise<void>(resolve => waiting.push(resolve));
      else if (random.chance(0.5)) await Promise.resolve();
      busy.delete(id);
    },
    async reconcile() {
      reconciles++;
      if (stopping || fault === "blocked-reconcile") await controls.wait;
    },
    async drain(ingest) {
      drains++;
      if (ingest) ingests++;
      if (stopping || fault === "blocked-drain") await controls.wait;
    },
    warn: (_where, error) => { errors.push(error); },
  }, fault === "overcommit" ? cap + 1 : cap === 16 ? undefined : cap);

  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start });
  try {
    scheduler.start();
    scheduler.start();
    await flush();
    assert.equal(overlap, false, "mutual exclusion");
    assert.equal(peak, cap, "concurrency bound");
    waiting.splice(random.int(0, waiting.length - 1), 1)[0]!();
    await flush();
    assert.equal(started.size, cap + 1, "the first free slot immediately starts a waiting run");
    pause = false;
    for (const release of waiting.splice(0)) release();
    for (let tick = 0; tick < 600; tick++) {
      if (tick > 0) t.mock.timers.tick(500);
      await flush();
      const ctx = `seed=${seed} stalls=${stalls} tick=${tick}`;
      assert.equal(overlap, false, `mutual exclusion ${ctx}`);
      assert.ok(peak <= cap, `concurrency bound ${ctx}`);
      assert.equal(reconciles, 1 + Math.floor(tick / 4), `reconciliation cadence ${ctx}`);
      assert.equal(drains, tick + 1, `drain cadence ${ctx}`);
      assert.equal(ingests, 1 + Math.floor(tick * 500 / ENTRY_INGEST_MS), `ingestion cadence ${ctx}`);
      for (const id of ids) {
        assert.equal(started.get(id), slow.has(id) ? 1 : tick + 1, `run progress ${id} ${ctx}`);
      }
      assert.deepEqual(busy, slow, ctx);
      assert.equal(activeTicks.size, stalls + Number(heldControl), `tracked work ${ctx}`);
    }
    pause = stopping = true;
    t.mock.timers.tick(500);
    await flush();
    assert.equal(Date.now() - start, 300_000);
    assert.equal(activeTicks.size, cap + 2, "steps, reconciliation and ingestion must all drain");
    const beforeClose = new Map(started);
    const counts = [reconciles, drains, ingests];
    if (fault !== "late-dispatch") scheduler.close();
    pause = false;
    launches.release();
    for (const release of waiting.splice(0)) release();
    await flush();
    assert.deepEqual(started, beforeClose, "no dispatch after close");
    assert.equal(activeTicks.size, 2);
    controls.release();
    await Promise.allSettled(activeTicks);
    scheduler.start();
    t.mock.timers.tick(4000);
    await flush();
    assert.deepEqual([reconciles, drains, ingests], counts, "all timers stopped");
    assert.deepEqual(started, beforeClose);
    assert.equal(activeTicks.size, 0);
    assert.deepEqual(errors, []);
  } finally {
    scheduler.close();
    launches.release();
    controls.release();
    for (const release of waiting) release();
    await Promise.allSettled(activeTicks);
    t.mock.timers.reset();
  }
}

for (const stalls of [1, 2, 3]) {
  test(`team scheduling keeps healthy runs on time during ${stalls} stalled launches`, async t => {
    t.diagnostic(`seed=${seed}`);
    await schedule(t, stalls);
  });
}

const scheduleFaults: [ScheduleFault, RegExp][] = [
  ["shared-batch", /run progress/],
  ["overlap", /mutual exclusion/],
  ["overcommit", /concurrency bound/],
  ["blocked-reconcile", /reconciliation cadence/],
  ["blocked-drain", /drain cadence/],
  ["late-dispatch", /no dispatch after close/],
];

for (const [fault, invariant] of scheduleFaults) {
  test(`the scheduler simulator detects ${fault}`, async t => {
    await assert.rejects(schedule(t, 1, fault), invariant);
  });
}

test("TeamService keeps polling entries, usage and limits while a launch holds its run queue", async t => {
  const f = schedulerFixture();
  const store = openStore(f, f.key);
  const teams = f.openTeam({ entries: new Blackboard(store) });
  const usage = new UsageService(f.config, f.key, teams["manager"], store);
  teams.useUsage(usage);
  const ticks = t.mock.method(usage, "tick");
  const failed = t.mock.method(usage, "markReconciliationFailed");
  const limits = t.mock.method(teams["limits"], "reconcile");
  const objectives = teams["objectiveTests"];
  const drains = t.mock.method(objectives, "drain");
  const launch = gate(), listing = gate(), shutdown = gate(), objectiveRead = gate(), limitRead = gate();
  let reading = false;
  const readBlobs = objectives["readBlobs"].bind(objectives);
  objectives["readBlobs"] = async (plan, signal) => {
    reading = true;
    await objectiveRead.wait;
    return readBlobs(plan, signal);
  };
  let lists = 0, fastSteps = 0, slowSteps = 0;
  f.manager.list = async () => {
    lists++;
    if (lists === 2) throw new Error("Listing failed");
    if (lists === 3) await listing.wait;
    if (Date.now() === start + 300_000) await shutdown.wait;
    return [];
  };
  f.manager.events = (_session, after) => ({ events: [], cursor: after + 1, more: false });
  teams["stepper"].step = async stored => {
    if (stored.run.id === "slow") {
      slowSteps++;
      await launch.wait;
    } else {
      fastSteps++;
    }
  };
  function add(id: string) {
    const member: TeamMember = { ...f.run.members[0]!, runId: id, memberId: id, entryTools: true };
    const run: TeamRun = { ...f.run, id, members: [member], blackboard: { tools: true } };
    teams["records"].set(id, { run, prepared: true, receipts: {}, fingerprint: id });
    teams["entryQueue"].add(id, member.memberId);
    return member;
  }
  const slow = add("slow"), fast = add("fast");
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: start });
  try {
    teams.start();
    await flush();
    const initialCursor = slow.entryCursor;
    for (let i = 1; i <= 600; i++) {
      if (i === 16) {
        limits.mock.mockImplementationOnce(async () => { throw new Error("Limit write failed"); });
      }
      if (i === 20) limits.mock.mockImplementationOnce(() => limitRead.wait);
      if (i === 55) limitRead.release();
      if (i === 60) ticks.mock.mockImplementationOnce(async () => { throw new Error("Usage read failed"); });
      if (i === 600) {
        const holder = teams["records"].get("fast")!;
        holder.register = { pass: { state: "pending", kind: "check", revision: 1, markedAt: new Date().toISOString() } };
        objectives.restore([holder]);
      }
      t.mock.timers.tick(500);
      if (i === 14) listing.release();
      await flush();
      assert.equal(fastSteps, i + 1, `healthy step at tick ${i}`);
      assert.equal(slowSteps, 1);
      assert.equal(drains.mock.callCount(), i + 1);
      assert.equal(slow.entryCursor, initialCursor, "ingestion must wait for its own run");
      assert.equal(fast.entryCursor, 1 + Math.floor(i * 500 / ENTRY_INGEST_MS), `healthy ingest at tick ${i}`);
      const expectedLists = 1 + Math.floor(i / 4) - Number(i >= 12);
      const pending = (i >= 8 && i < 14) || i === 600;
      const successes = expectedLists - Number(i >= 4) - Number(pending);
      assert.equal(lists, expectedLists, "the slow list must not overlap another list");
      assert.equal(failed.mock.callCount(), Number(i >= 4) + Number(i >= 60));
      assert.equal(ticks.mock.callCount(), successes);
      const skippedLimits = Math.max(0, Math.floor(Math.min(i, 55) / 4) - 5);
      assert.equal(limits.mock.callCount(), successes - skippedLimits, "only one limits pass runs at a time");
      if ([4, 16, 54, 60, 64].includes(i)) {
        const sample = usage.spendWindow({ scope: "host", sinceMs: start, now: Date.now() });
        assert.equal(sample.available, i !== 4 && i !== 60, `spend availability at tick ${i}`);
      }
    }
    assert.equal(reading, true);
    let idle = false, closed = false;
    const settled = teams.idle().then(() => { idle = true; });
    const closing = teams.close().then(() => { closed = true; });
    await flush();
    assert.deepEqual([idle, closed], [false, false]);
    launch.release();
    await flush();
    assert.deepEqual([idle, closed], [false, false], "the final listing still owns a tick");
    shutdown.release();
    await flush();
    assert.deepEqual([idle, closed], [false, false], "the objective read is still pending outside the run queue");
    objectiveRead.release();
    await Promise.all([settled, closing]);
    t.mock.timers.tick(4000);
    await flush();
    assert.equal(fastSteps, 601);
    assert.equal(lists, 150);
    assert.equal(teams["activeTicks"].size, 0);
    assert.equal(teams["queues"].size, 0);
    assert.equal(teams.diagnostics().idle.unsettled, 0);
  } finally {
    launch.release();
    listing.release();
    shutdown.release();
    objectiveRead.release();
    limitRead.release();
    await teams.close();
    usage.close();
    store.close();
    f.close();
    t.mock.timers.reset();
  }
});

test("full and compact snapshots agree on execution identity, isolate edits and refresh after a save or usage write", async t => {
  const f = schedulerFixture();
  f.run.status = "blocked";
  f.run.reason = teamExecutionIdentityRequiredReason;
  f.run.blockCode = "team-execution-identity-required";
  f.run.members[0]!.status = "stopped";
  f.writeTeam();
  const teams = f.openTeam();
  const store = openStore(f, f.key);
  const usage = new UsageService(f.config, f.key, teams["manager"], store);
  teams.useUsage(usage);
  const reads = t.mock.method(usage, "member");
  const snapshots = () => [teams.list(), teams.listItems()] as const;
  const versions = () => snapshots().map(items => teamSnapshotVersion("teams", { teams: items }));
  try {
    for (const items of snapshots()) assert.equal(items[0]!.resumable, true);
    const initial = versions();
    f.config.teams!.splitIdentity = true;
    const blocked = versions();
    assert.ok(blocked.every(version => version !== undefined));
    assert.notDeepEqual(blocked, initial);
    for (const items of snapshots()) {
      assert.deepEqual([items[0]!.resumable, items[0]!.continuable], [false, false]);
      items[0]!.members[0]!.title = "Local edit";
      assert.equal(teamSnapshotVersion("teams", { teams: items }), undefined);
    }
    assert.deepEqual(versions(), blocked);
    for (const items of snapshots()) assert.equal(items[0]!.members[0]!.title, f.run.members[0]!.title);
    assert.equal(reads.mock.callCount(), 2, "each version reads member usage once across both lists");
    const stored = teams["records"].get(f.run.id)!;
    const member = stored.run.members[0]!;
    member.title = "Saved edit";
    stored.run.blockCode = "agent-blocked";
    stored.run.reason = "The agent needs new instructions.";
    teams["save"](stored);
    assert.equal(teams.listItems()[0]!.members[0]!.title, member.title);
    member.title = "Unsaved edit";
    assert.equal(teams.get(f.run.id).members[0]!.title, "Saved edit");
    member.title = "Saved edit";
    assert.notDeepEqual(versions(), blocked);
    for (const items of snapshots()) assert.equal(items[0]!.continuable, false);
    f.config.teams!.splitIdentity = false;
    for (const items of snapshots()) assert.equal(items[0]!.continuable, true);
    f.journal.append("usage", {
      provider: "opencode", providerId: "test", modelId: "model", modelSource: "reported", messageId: "message", partId: "part",
      completedAt: new Date().toISOString(), reportedCost: 0.01, tokens: { input: 7, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    });
    await usage.tick([{
      ...f.state, id: member.sessionId, provider: "opencode", projectId: f.run.projectId, createdAt: f.run.createdAt,
      title: member.title, contextVersion: 1, cwd: member.cwd, team: member,
      teamModelProfile: { provider: "opencode", id: "test", label: "Test", model: "test/model" },
    }]);
    for (const items of snapshots()) assert.equal(items[0]!.usage.total.tokens.input, 7);
  } finally {
    await teams.close();
    usage.close();
    store.close();
    f.close();
  }
});

function originalSnapshot(stored: Stored): TeamSaveSnapshot {
  const hash = (value: object) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const { updatedAt: _updatedAt, lastActivityAt: _lastActivityAt, ...persistedRun } = stored.run;
  const { members, linear, ...run } = persistedRun;
  const {
    run: _run, census, receipts: _receipts, retention: _retention, outbox: _outbox,
    ledgerStatus: _status, ledgerBlockSource: _source, ledgerGap: _gap, ledgerReplaces: _replaces,
    permissionTaskEnded: _ended, answersMarked: _marked, unfencedAnswers: _answers,
    checkObservations: _observations, ...state
  } = stored;
  function normalizedMembers(spinners: boolean) {
    return members.map(member => {
      const { cursor: _cursor, entryCursor: _entryCursor, spinnerOnlySince, pendingLimit, pendingCapacity, ...rest } = member;
      return {
        ...rest,
        ...(spinners && spinnerOnlySince ? { spinnerOnlySince } : {}),
        ...(pendingLimit ? { pendingLimit: true } : {}),
        ...(pendingCapacity ? { pendingCapacity: true } : {}),
      };
    });
  }
  function tracking() {
    if (!linear) return undefined;
    if (run.status !== "blocked" && (linear.status === "synced" || (linear.status === "pending" && linear.issue))) {
      return { status: "synced", issue: linear.issue };
    }
    const { checkedAt: _checkedAt, retryAt: _retryAt, ...rest } = linear;
    return rest;
  }
  const censusState = { ...census };
  delete censusState.at;
  return {
    status: run.status,
    persisted: hash({ ...stored, run: persistedRun }),
    runState: hash({
      ...state,
      ...(census ? { census: censusState } : {}),
      run: { ...run, members: normalizedMembers(true), ...(linear ? { linear: tracking() } : {}) },
    }),
    activity: hash({ ...run, members: normalizedMembers(false) }),
  };
}

function checkpoint({ run }: Stored) {
  return `Checkpoint for ${run.status} at event ${run.events.length}`;
}

function originalCommit(stored: Stored, prior: TeamSaveSnapshot | undefined, now: string, fail: boolean) {
  const { run } = stored;
  const { events, updatedAt, lastActivityAt } = run;
  if (prior && prior.status !== run.status && !run.replay && !run.workspaceRemovedAt &&
      ["paused", "blocked", "cancelled", "ready-for-review", "merged", "no-change"].includes(run.status)) {
    run.events = [...events, { at: new Date().toISOString(), text: checkpoint(stored) }].slice(-300);
  }
  const next = originalSnapshot(stored);
  if (prior && next.persisted === prior.persisted) return { snapshot: prior, wrote: false, writes: [] };
  if (next.activity !== prior?.activity) {
    const times = [
      now, lastActivityAt, run.createdAt, run.workspaceRemovedAt,
      ...run.members.flatMap(member => [member.startedAt, member.lastActivityAt]),
      ...run.events.map(event => event.at),
      ...run.tasks.map(task => task.ownerRating?.at),
    ];
    run.lastActivityAt = times.filter((at): at is string => !!at).sort().at(-1)!;
  }
  if (next.runState !== prior?.runState) {
    run.updatedAt = [now, updatedAt, run.lastActivityAt ?? ""].sort().at(-1)!;
  }
  const writes = [JSON.stringify(stored)];
  if (fail) {
    Object.assign(run, { events, updatedAt, lastActivityAt });
    return { snapshot: prior && { ...prior, persisted: undefined }, wrote: false, writes };
  }
  return { snapshot: next, wrote: true, writes };
}

function initialRecord(): Stored {
  const run = smallRun();
  run.lastActivityAt = run.createdAt;
  run.members = Array.from({ length: 3 }, (_, i): TeamMember => ({
    runId: run.id, memberId: `member-${i}`, sessionId: `session-${i}`, revision: 1, role: "implementer",
    status: "running", title: "Worker", cwd: run.workspace, baseCommit: run.baseCommit, prompt: "Check the task",
    startedAt: run.createdAt, cursor: i, stopRequestId: `stop-${i}`,
  }));
  run.tasks.push({
    id: "task", revision: 1, status: "running", title: "Task", instructions: "Check the task", paths: [], dependsOn: [],
  });
  run.linear = {
    status: "synced",
    issue: {
      id: "issue", identifier: "EXAMPLE-1", url: "https://example.invalid/issue", title: "Task",
      description: null, state: { name: "Active", type: "started" }, updatedAt: run.createdAt,
    },
    checkedAt: run.createdAt,
  };
  run.events.push({ text: "Started", at: run.createdAt });
  return {
    run, prepared: true, fingerprint: "fixture", receipts: {},
    census: { pendingId: "check", at: run.createdAt, state: "ended" },
  };
}

const operations = [
  "no-change", "no-change", "member", "cursor", "entry-cursor", "spinner", "checked", "pause", "failed-checkpoint", "retry",
  "spinner-clear", "pending-limit", "pending-capacity", "false-flag", "linear-state", "issue", "status", "event",
  "edit-event", "task", "receipt", "stored", "census-clock", "census-state", "observations", "ledger", "order",
  "member-order", "omitted", "removed", "replay", "failed-write", "reseed", "no-change",
] as const;
type Operation = typeof operations[number];

function mutate(stored: Stored, op: Operation, index: number, at: string, status: TeamRun["status"]) {
  const { run } = stored;
  const member = run.members[index]!;
  const linear = run.linear!;
  switch (op) {
    case "member":
      member.title = `Worker ${at}`;
      member.lastActivityAt = new Date(Date.parse(at) + 1000).toISOString();
      break;
    case "cursor": member.cursor++; break;
    case "entry-cursor": member.entryCursor = (member.entryCursor ?? 0) + 1; break;
    case "spinner": member.spinnerOnlySince = at; break;
    case "spinner-clear": delete member.spinnerOnlySince; break;
    case "pending-limit": member.pendingLimit = !member.pendingLimit; break;
    case "pending-capacity": member.pendingCapacity = !member.pendingCapacity; break;
    case "false-flag": member.pendingLimit = false; break;
    case "checked": linear.checkedAt = at; break;
    case "linear-state":
      run.linear = linear.status === "synced"
        ? { status: "pending", issue: linear.issue, reason: "Waiting", checkedAt: at, retryAt: at }
        : { status: "synced", issue: linear.issue!, checkedAt: at };
      break;
    case "issue": linear.issue!.state.name = at; break;
    case "pause": run.status = "paused"; break;
    case "failed-checkpoint": run.status = run.status === "blocked" ? "cancelled" : "blocked"; break;
    case "status": run.status = status; break;
    case "event": run.events.push({ at, text: `Change ${at}` }); break;
    case "edit-event": run.events[0]!.text = at; break;
    case "task": run.tasks[0]!.ownerRating = { score: 4, at }; break;
    case "receipt": stored.receipts[at] = "saved"; break;
    case "stored": stored.prepared = !stored.prepared; break;
    case "census-clock": stored.census!.at = at; break;
    case "census-state": stored.census!.state = stored.census!.state === "ended" ? "running" : "ended"; break;
    case "observations": stored.checkObservations = [{ at }]; break;
    case "ledger": stored.ledgerGap = { dropped: index + 1, firstAt: at }; break;
    case "order":
      delete run.linear;
      run.linear = linear;
      break;
    case "member-order": {
      const cursor = member.cursor;
      const { cursor: _cursor, ...rest } = member;
      run.members[index] = { ...rest, cursor };
      break;
    }
    case "omitted": member.pendingFeedback = undefined; break;
    case "removed":
      if (run.workspaceRemovedAt) delete run.workspaceRemovedAt;
      else run.workspaceRemovedAt = at;
      run.status = status;
      break;
    case "replay":
      if (run.replay) delete run.replay;
      else run.replay = { jobId: "job", trialId: "trial", purpose: "replay" };
      run.status = status;
      break;
    case "failed-write": run.objective = at; break;
    case "retry":
    case "reseed":
    case "no-change": break;
  }
}

type SaveFault = "missed-edit" | "redundant-write" | "cursor-churn" | "spinner-activity" | "no-checkpoint" | "lost-version";

function simulateSaves(t: TestContext, fault?: SaveFault) {
  const random = rand(seed);
  const expected = initialRecord(), actual = structuredClone(expected);
  const id = actual.run.id;
  let tracker = new TeamSaveTracker(fault === "no-checkpoint" ? undefined : checkpoint);
  let prior: TeamSaveSnapshot | undefined;
  let version = 0;
  const script = [...operations, ...Array.from({ length: 400 }, () => random.pick(operations))];
  t.mock.timers.enable({ apis: ["Date"], now: start });
  try {
    assert.equal(tracker.version(id), 0);
    for (const [i, op] of script.entries()) {
      t.mock.timers.tick(5000);
      const at = new Date().toISOString();
      const now = i > operations.length && random.chance(0.2) ? new Date(Date.now() - 30_000).toISOString() : at;
      const status = random.pick(["implementing", "paused", "blocked", "ready-for-review", "merged", "no-change", "cancelled"] as const);
      const index = random.int(0, actual.run.members.length - 1);
      const ctx = `seed=${seed} step=${i} op=${op}`;
      mutate(expected, op, index, at, status);
      mutate(actual, op, index, at, status);
      if (op === "reseed") {
        prior = originalSnapshot(expected);
        if (fault === "lost-version") tracker = new TeamSaveTracker(checkpoint);
        tracker.seed(actual);
      }
      const fail = op === "failed-write" || op === "failed-checkpoint";
      const result = originalCommit(expected, prior, now, fail);
      prior = result.snapshot;
      if (result.wrote) version++;
      const writes: string[] = [];
      const failure = new Error("Failed to sync the write");
      const write = () => {
        if (fault === "cursor-churn" && op === "cursor") actual.run.updatedAt = now;
        if (fault === "spinner-activity" && op === "spinner") actual.run.lastActivityAt = now;
        writes.push(JSON.stringify(actual));
        if (fail) throw failure;
      };
      let wrote = false;
      try {
        if (fault !== "missed-edit" || op !== "member") wrote = tracker.commit(actual, write, () => now);
        if (fault === "redundant-write" && !wrote) write();
        assert.equal(fail, false, `failed write must throw ${ctx}`);
      } catch (error) {
        if (error !== failure) throw error;
      }
      assert.equal(wrote, result.wrote, `write decision ${ctx}`);
      assert.equal(actual.run.updatedAt, expected.run.updatedAt, `updatedAt ${ctx}`);
      assert.equal(actual.run.lastActivityAt, expected.run.lastActivityAt, `lastActivityAt ${ctx}`);
      assert.deepEqual(actual.run.events, expected.run.events, `checkpoints ${ctx}`);
      assert.deepEqual(writes, result.writes, `write payload ${ctx}`);
      assert.equal(tracker.version(id), version, `version ${ctx}`);
      assert.equal(tracker.version("other"), 0, ctx);
      const snapshot = originalSnapshot(expected);
      assert.deepEqual(teamSaveSnapshot(actual), snapshot, `public snapshot ${ctx}`);
      assert.equal(persistedDigest(actual), snapshot.persisted, `public persisted digest ${ctx}`);
    }
  } finally {
    t.mock.timers.reset();
  }
}

test("in-place team saves agree with the original three digests, including failed checkpoints and retries", t => {
  t.diagnostic(`seed=${seed}`);
  simulateSaves(t);
});

test("the save tracker visits shared member, event and task content once per commit", () => {
  const stored = initialRecord();
  const tracker = new TeamSaveTracker();
  tracker.seed(stored);
  const reads = { prompt: 0, text: 0, instructions: 0 };
  function countRead(source: object, key: keyof typeof reads) {
    Object.defineProperty(source, key, {
      enumerable: true,
      get() {
        reads[key]++;
        return "Changed content";
      },
    });
  }
  countRead(stored.run.members[0]!, "prompt");
  countRead(stored.run.events[0]!, "text");
  countRead(stored.run.tasks[0]!, "instructions");
  originalSnapshot(stored);
  assert.deepEqual(reads, { prompt: 3, text: 3, instructions: 3 });
  for (const changed of [true, false]) {
    reads.prompt = reads.text = reads.instructions = 0;
    assert.equal(tracker.commit(stored, () => {}, () => stored.run.createdAt), changed);
    assert.deepEqual(reads, { prompt: 1, text: 1, instructions: 1 });
  }
});

test("the save tracker keeps the snapshot of a team that is not in the list yet, and drops those of deleted teams", () => {
  const tracker = new TeamSaveTracker(checkpoint);
  const records = new Map<string, Stored>();
  const named = (id: string) => {
    const stored = initialRecord();
    stored.run.id = id;
    return stored;
  };
  const save = (stored: Stored) => tracker.commit(stored, () => {}, () => stored.run.createdAt, records);
  const deleted = Array.from({ length: 64 }, (_, i) => named(`deleted-${i}`));
  for (const stored of deleted) save(stored);
  const created = named("created");
  save(created);
  assert.equal(tracker.version("created"), 1);
  assert.deepEqual(deleted.filter(({ run }) => tracker.version(run.id) !== 0), []);
  records.set("created", created);
  created.run.status = "cancelled";
  const text = checkpoint(created);
  save(created);
  assert.equal(created.run.events.at(-1)?.text, text);
  assert.equal(tracker.version("created"), 2);
});

const saveFaults: [SaveFault, RegExp][] = [
  ["missed-edit", /write decision .*op=member/],
  ["redundant-write", /write payload .*op=no-change/],
  ["cursor-churn", /updatedAt .*op=cursor/],
  ["spinner-activity", /lastActivityAt .*op=spinner/],
  ["no-checkpoint", /checkpoints .*op=pause/],
  ["lost-version", /version .*op=reseed/],
];

for (const [fault, invariant] of saveFaults) {
  test(`the save simulator detects ${fault}`, t => {
    assert.throws(() => simulateSaves(t, fault), invariant);
  });
}
