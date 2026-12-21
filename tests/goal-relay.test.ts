import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replayGoalRelay } from "../packages/host/src/goal-relay.js";
import example from "./fixtures/eval-relay/job.json" with { type: "json" };

function trace() {
  const job = structuredClone(example);
  const [older, current] = job.cycles, [request] = job.requests;
  return { job, older, current, request, profile: job.profile, observation: current.observations[0] };
}

test("the CLI reports only offline decisions and counts and rejects invalid or oversized traces without echoing input", t => {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "private-marker.json");
  const run = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/eval-relay.ts", path], { encoding: "utf8", timeout: 30_000 });
  const body = JSON.stringify({ ...example, goalId: "private-marker" });
  writeFileSync(path, body);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    basis: "offline-declarations", decisions: ["eligible"], eligibleBoundaries: 1, firstProposals: 1, simulatedUses: 1,
    declaredCreates: { confirmed: 1, failed: 0, cancelled: 0, pending: 0 }, skips: {},
  });
  assert.equal(readFileSync(path, "utf8"), body);
  for (const bad of [JSON.stringify({ ...example, program: "private-marker" }), body.padEnd(1_048_577)]) {
    writeFileSync(path, bad);
    const rejected = run();
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, "");
    assert.match(rejected.stderr, /valid offline relay trace/);
    assert.doesNotMatch(rejected.stderr, /private-marker/);
  }
});

test("both inclusive directions use signed misses and require progress strictly larger than noise", () => {
  for (const [direction, unit] of [["atMost", "%"], ["atLeast", "ops/s"]]) {
    for (const [before, after, reason] of [
      [14, 0, "target-met"], [14, -1, "target-met"], [14, 2, "within-tolerance"], [2, 14, "within-tolerance"],
      [14, 7, "progress"], [14, 12, "eligible"], [14, 14, "eligible"], [14, 16, "eligible"],
    ] as const) {
      const { job, older, current } = trace();
      job.profile.unit = unit;
      for (const row of [...job.cycles, ...job.requests]) {
        Object.assign(row.activeMetrics[0], { bound: { kind: "bound", unit, [direction]: 100 } });
      }
      older.observations[0].value = direction === "atMost" ? 100 + before : 100 - before;
      current.observations[0].value = direction === "atMost" ? 100 + after : 100 - after;
      assert.deepEqual(replayGoalRelay(job).decisions, [reason], JSON.stringify({ direction, before, after }));
    }
  }
  const { job, profile, observation } = trace();
  profile.calibration.tolerance = 0;
  observation.value = 114;
  assert.deepEqual(replayGoalRelay(job).decisions, ["uncalibrated"]);
  profile.calibration.deterministic = true;
  assert.deepEqual(replayGoalRelay(job).decisions, ["eligible"]);
});

test("a missing or conflicting prerequisite skips the handoff at the first applicable rule", () => {
  const cases: [string, (row: ReturnType<typeof trace>) => void][] = [
    ["profile-unavailable", ({ profile }) => profile.approved = false],
    ["profile-unavailable", ({ profile }) => Reflect.deleteProperty(profile.versions, "evaluator")],
    ["uncalibrated", ({ profile }) => Reflect.deleteProperty(profile.calibration, "id")],
    ["uncalibrated", ({ profile }) => profile.calibration.tolerance = -1],
    ["uncalibrated", ({ profile }) => profile.calibration.repeatedUnchangedBaseline = false],
    ["uncalibrated", ({ profile }) => profile.calibration.frozenBeforeWork = false],
    ["objective-unsupported", ({ request }) => request.activeMetrics.push(request.activeMetrics[0])],
    ["objective-unsupported", ({ request }) => request.activeMetrics[0].origin = "derived"],
    ["objective-unsupported", ({ request }) => Object.assign(request.activeMetrics[0].bound, { atLeast: 0 })],
    ["evaluator-in-scope", ({ request }) => request.allowedPaths = ["."]],
    ["evaluator-in-scope", ({ request }) => request.allowedPaths = ["bench"]],
    ["evaluator-in-scope", ({ request }) => request.allowedPaths = ["bench/measure.ts/subpath"]],
    ["risk", ({ request }) => Object.assign(request, { risk: "unknown", repair: true })],
    ["risk", ({ request }) => request.risk = "elevated"],
    ["scope-changed", ({ older }) => older.allowedPaths = ["other"]],
    ["experiment", ({ request }) => request.experiment = true],
    ["permission", ({ request }) => request.pendingPermission = true],
    ["repair", ({ request }) => request.repair = true],
    ["cycle-gap", ({ job }) => job.cycles.splice(0, 1)],
    ["revision-changed", ({ current }) => current.goalRevision++],
    ["parent-changed", ({ current }) => current.parentRunId = "wrong"],
    ["parent-changed", ({ current }) => current.baseCommit = current.headCommit],
    ["parent-changed", ({ request, older }) => request.baseCommit = older.headCommit],
    ["unreviewed", ({ current }) => current.status = "no-change"],
    ["unreviewed", ({ current }) => current.review.revision--],
    ["checks-unproven", ({ older }) => older.review.checksPassed = false],
    ["objective-changed", ({ older }) => older.objectiveVersion++],
    ["objective-changed", ({ current }) => current.activeMetrics[0].bound.atMost++],
    ["objective-changed", ({ current }) => current.activeMetrics[0].bound.unit = "s"],
    ["objective-changed", ({ current }) => current.activeMetrics[0].digest = "e".repeat(64)],
    ["measurement-changed", ({ current }) => current.versions.evaluator = "bench-v2"],
    ["measurement-changed", ({ older }) => older.versions.inputs = "other"],
    ["measurement-changed", ({ current }) => current.versions.runnerClass = "fast"],
    ["measurement-changed", ({ older }) => older.versions.toolchain = "other"],
    ["pins-unproven", ({ older }) => older.pins.entries = []],
    ["pins-unproven", ({ current }) => current.pins.entries[0].state = "changed"],
    ["pins-unproven", ({ current, older }) => current.pins.head = older.headCommit],
    ["pins-unproven", ({ current }) => current.pins.pinDigest = "f".repeat(64)],
    ["missing-observation", ({ current }) => current.observations = []],
    ["invalid-observation", ({ observation }) => observation.value = Number.POSITIVE_INFINITY],
    ["ambiguous-observation", ({ observation }) => observation.state = "ambiguous"],
    ["ambiguous-observation", ({ current, observation }) => current.observations.push(observation)],
    ["stale-observation", ({ observation }) => observation.round--],
    ["stale-observation", ({ observation }) => observation.revision--],
    ["stale-observation", ({ older, observation }) => observation.head = older.headCommit],
    ["isolation", ({ request }) => request.isolatedProvider = false],
    ["history", ({ request }) => request.completeHistory = false],
    ["review", ({ request }) => request.independentReview = false],
    ["authority", ({ request }) => Reflect.deleteProperty(request, "authorityIntact")],
    ["context", ({ request }) => request.separableContext = false],
  ];
  for (const [reason, change] of cases) {
    const row = trace();
    change(row);
    const result = replayGoalRelay(row.job);
    assert.deepEqual(result.skips, { [reason]: 1 });
    assert.equal(result.simulatedUses, 0);
  }
});

test("a paused scheduler never proposes a handoff or counts a start, and an interrupted create consumes no use", () => {
  const { job, request } = trace();
  for (const schedule of ["owner-paused", "repeated-failures", "wait"]) {
    job.requests = [{ ...request, schedule }];
    Reflect.deleteProperty(job.requests[0], "creation");
    const result = replayGoalRelay(job);
    assert.deepEqual(result.decisions, [schedule]);
    assert.equal(result.declaredCreates.confirmed, 0);
    assert.equal(result.firstProposals, 0);
  }
  job.requests = [{ ...request, creation: "pending" }];
  const interrupted = replayGoalRelay(job);
  assert.equal(interrupted.declaredCreates.pending, 1);
  assert.equal(interrupted.simulatedUses, 0);
});

test("only a confirmed request uses the revision and a later gap never falls back to a qualifying pair", () => {
  const { job, current, request } = trace();
  const third = structuredClone(current), head = "3".repeat(40);
  Object.assign(third, { cycle: 3, teamId: request.requestId, parentRunId: current.teamId, baseCommit: current.headCommit, headCommit: head });
  third.review.head = third.pins.head = third.observations[0].head = head;
  job.cycles.push(third);
  job.requests = [
    { ...request, requestId: "cancel", creation: "cancelled" }, { ...request, requestId: "fail", creation: "failed" },
    request, { ...request, cycle: 4, requestId: "team-4", parentRunId: third.teamId, baseCommit: head },
  ];
  const result = replayGoalRelay(job);
  assert.deepEqual(result.decisions, ["eligible", "eligible", "eligible", "already-used"]);
  assert.deepEqual(result.declaredCreates, { confirmed: 2, failed: 1, cancelled: 1, pending: 0 });
  assert.equal(result.firstProposals, 1);
  assert.equal(result.simulatedUses, 1);
  assert.equal(result.eligibleBoundaries, 4);
  for (const creation of ["cancelled", "failed", "pending"]) {
    request.creation = creation;
    assert.throws(() => replayGoalRelay(job), /Inconsistent launch history/);
  }
  request.creation = "confirmed";
  job.cycles.pop();
  assert.equal(replayGoalRelay(job).decisions.at(-1), "cycle-gap");
  job.requests.push(request);
  assert.throws(() => replayGoalRelay(job), /Duplicate identity/);
});

test("the first qualifying start of a later goal revision has its own allowance", () => {
  const { job, older, current, request } = trace();
  job.cycles.push({ ...older, cycle: 4, goalRevision: 2, teamId: "four" },
    { ...current, cycle: 5, goalRevision: 2, teamId: "five", parentRunId: "four" });
  job.requests.push({ ...request, cycle: 6, goalRevision: 2, requestId: "six", parentRunId: "five" });
  const result = replayGoalRelay(job);
  assert.deepEqual(result.decisions, ["eligible", "eligible"]);
  assert.equal(result.simulatedUses, 2);
});
