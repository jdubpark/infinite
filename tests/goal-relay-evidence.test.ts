import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { metricObserver, type CheckObservation } from "../packages/host/src/check-observations.js";
import { canonicalJson } from "../packages/host/src/evidence/crypto.js";
import { relayEvidence, type RelayEvidenceInput, type RelayReason } from "../packages/host/src/goal-relay-evidence.js";
import { optimizationRelaySchema, relayProfileDigest, type RelayProfile } from "../packages/host/src/goal-relay-policy.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import { goalRecordDigest, goalRecordPort } from "../packages/host/src/objective-goals.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import { addCreationCriteria } from "../packages/host/src/objective-ops.js";
import { goalRecord } from "../packages/host/src/objective-record.js";
import { definitionDigest } from "../packages/host/src/objective-receipts.js";
import { familyOf } from "../packages/host/src/permission-families.js";
import { pinDigest } from "../packages/host/src/pin-result.js";
import { SpriteChecks } from "../packages/host/src/sprites/check-run.js";
import { TeamRegister } from "../packages/host/src/team-register.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { lineup } from "./fixtures/verdict-goals.js";
import { fixture } from "./sprite-launch-fake.js";

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const command = { command: "node", args: ["measure.mjs", "inputs.json"] };
const configured = [command];

test("the relay accepts only the final reviewed pair under the owner's frozen calibration", { timeout: 120_000 }, async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const sprite = await fixture(t);
  await sprite.host.gate.refresh();
  const checks = new SpriteChecks({ ...sprite.host, config: sprite.config, golden: sprite.golden });
  const cwd = f.run.workspace;
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();
  const commit = (value: number) => {
    writeFileSync(join(cwd, "engine.txt"), String(value));
    git("add", ".");
    git("commit", "-m", "Record the engine change");
    return git("rev-parse", "HEAD");
  };
  writeFileSync(join(cwd, "measure.mjs"), "export const measure = 1;");
  writeFileSync(join(cwd, "inputs.json"), "[1,2]");
  const baseline = commit(120);
  const pins = command.args.map(path => ({ path, blob: git("rev-parse", baseline + ":" + path), mode: "100644" as const }));
  const makeGoal = () => {
    const goal: ProductGoal = { id: randomUUID(), projectId: f.run.projectId, title: "Improve the engine", objective: "Reduce latency",
      successCriteria: "At most 100 ms", allowedPaths: ["engine.txt"], nonGoals: [], evidence: [], maxRuns: 4, maxMembers: 20,
      maxMinutes: 60, parallelism: 1, revision: 1, createdAt: now(), updatedAt: now(), deadlineAt: new Date(Date.now() + 3600000).toISOString(),
      status: "running", cycles: [], memberCount: 0, lineup, steering: [], events: [], outcomes: [] };
    const original = goalRecord(goal, goal.createdAt, "created");
    assert.ok(original !== "source-invalid");
    const objectiveRecord = addCreationCriteria(original, [{ statement: goal.successCriteria, check: { kind: "metric", run: command, name: "latency" },
      threshold: { kind: "bound", atMost: 100, unit: "ms" }, pins: command.args }], { configured, requestId: goal.id, at: goal.createdAt,
      pins: { commit: baseline, entries: new Map(pins.map(pin => [pin.path, pin])) } }, true);
    return { goal, objectiveRecord };
  };
  async function reviewed(owner: ReturnType<typeof makeGoal>, head: string, value: number, profile?: RelayProfile) {
    const { goal } = owner, previous = goal.cycles.at(-1);
    const pinned = goalRecordDigest(owner, configured, true);
    assert.ok("digest" in pinned);
    const run: TeamRun = { ...structuredClone(f.run), id: randomUUID(), members: [], createdAt: now(), status: "ready-for-review",
      review: { verdict: "approved", summary: "Reviewed", revision: 1 }, headCommit: head, baseCommit: previous?.headCommit ?? (profile ? baseline : f.run.baseCommit),
      goal: { id: goal.id, cycle: goal.cycles.length + 1, revision: 1, successCriteria: goal.successCriteria, nonGoals: [], evidence: [],
        allowedPaths: goal.allowedPaths, deadlineAt: goal.deadlineAt, previousWork: [], maxMembers: 8, parentRunId: previous?.teamId, record: pinned.digest },
      tasks: [{ id: "engine", title: "Engine", instructions: "Tune the engine", revision: 1, paths: goal.allowedPaths,
        dependsOn: [], status: "integrated", commit: head, changedPaths: { paths: goal.allowedPaths, truncated: false },
        criterionRefs: { objectiveVersion: pinned.digest.version, criteria: ["c1"] } }], register: "on" };
    const reviewerMemberId = randomUUID();
    run.members.push({ ...f.run.members[0]!, runId: run.id, memberId: reviewerMemberId, role: "reviewer", baseCommit: head,
      modelProfile: lineup.reviewer, status: "stopped", report: { kind: "review", verdict: "approved", summary: "Reviewed" } });
    run.changes = { headCommit: head, recordedAt: now(), truncated: false, files: [{ path: "engine.txt", status: "modified", added: 1, removed: 1 }] };
    const stored: Stored = { run, fingerprint: "fixture", receipts: {}, prepared: true, checkHead: head,
      deliveryReviewLineage: { headCommit: head, unknown: false, families: [familyOf(lineup.implementers[0]!)!] },
      deliveryReviewApproval: { reviewerMemberId, headCommit: head, revision: run.revision, round: run.round },
      ...(profile && { relayProfileDigest: relayProfileDigest(profile) }) };
    sprite.state.execStdout = ({ argv }) => argv.includes("rev-parse") ? head + "\n" : "";
    sprite.state.streamOutput = ({ argv }) => argv.includes("measure.mjs") ? { stdout: "infinite-metric latency " + value + "\n" } : {};
    const session = await checks.open({ checkId: randomUUID(), runId: run.id, projectId: run.projectId, commit: head,
      cwd, commands: configured, assertPath: () => {}, signal: new AbortController().signal });
    const scanner = metricObserver(), startedAt = now();
    const result = await session.run({ command, context: "verification" }, 30000, scanner.push);
    const receipt = await session.close();
    assert.equal(receipt.outcome, "passed", receipt.reason);
    run.checkReceipts = [{ ...receipt, revision: 1, round: 0 }];
    run.checks.push({ command, startedAt, finishedAt: now(), receiptId: receipt.id, revision: 1, round: 0,
      status: "passed", exitCode: 0, headCommit: head, output: result.output });
    scanner.record(stored, run.checks[0]!);
    const register = new TeamRegister({ holder: () => stored, configured: () => configured, workspace: () => cwd,
      enqueue: async (_, work) => work(), save: () => f.writeRecord("team", run.id, stored), event: () => {}, prefix: () => undefined, now });
    register.goals = goalRecordPort(() => owner, () => assert.fail("This goal has no assumptions to update"));
    register.markReviewed(stored);
    register.drain();
    await register.idle();
    goal.cycles.push({ teamId: run.id, cycle: goal.cycles.length + 1, goalRevision: 1, status: run.status, startedAt: run.createdAt,
      finishedAt: now(), baseCommit: run.baseCommit, headCommit: head, memberCount: 1 });
    return f.readRecord<Stored>("team", run.id);
  }
  const first = await reviewed(makeGoal(), baseline, 120);
  const second = await reviewed(makeGoal(), baseline, 121);
  const { runner, golden, toolchain } = first.run.checkReceipts![0]!;
  const profile: RelayProfile = { command: commandDigest(command), name: "latency", unit: "ms", evaluator: command.args[0]!, inputs: [command.args[1]!],
    pinDigest: pinDigest(pins), environmentDigest: digest({ runner, golden, toolchain }), heldOutApproval: digest("owner approval"),
    calibration: { baseline, teamIds: [first.run.id, second.run.id], frozenAt: now(), tolerance: 2, deterministic: false } };
  const owner = makeGoal();
  const older = await reviewed(owner, commit(114), 114, profile);
  const current = await reviewed(owner, commit(113), 113, profile);
  const records = [first, second, older, current];
  const input: RelayEvidenceInput = { goal: owner.goal, objective: owner.objectiveRecord, configured, cycle: 3, requestId: randomUUID(),
    parentRunId: current.run.id, baseCommit: current.run.headCommit, policy: optimizationRelaySchema.parse({ mode: "auto", profile }),
    lookup: id => records.find(item => item.run.id === id), used: false,
    capabilities: { isolatedCheckout: true, isolatedProvider: true, independentReview: true, completeHistory: true,
      authorityIntact: true, separableContext: true, pendingPermission: false, repair: false, experiment: false } };
  const result = relayEvidence(input);
  assert.equal(result.reason, "eligible");
  assert.deepEqual(result.receiptIds, [older, current].map(item => item.register!.pass!.receipts![0]!.handle));
  assert.equal(result.criterionDigest, definitionDigest(owner.objectiveRecord.criteria[1]!));
  assert.equal(result.pinDigest, profile.pinDigest);
  assert.equal(relayEvidence({ ...input, used: true }).reason, "already-used");
  assert.equal(relayEvidence({ ...input, policy: { mode: "shadow", profile } }).reason, "eligible");
  assert.equal(relayEvidence({ ...input, policy: { mode: "shadow" } }).reason, "profile-unavailable");
  const { heldOutApproval: _approval, ...unapproved } = profile;
  assert.equal(relayEvidence({ ...input, policy: { mode: "auto", profile: unapproved } }).reason, "approval-unavailable");
  for (const invalid of [{ ...profile, scores: [114, 113] }, { ...profile, calibration: { ...profile.calibration, tolerance: 0 } },
    { ...profile, calibration: { ...profile.calibration, teamIds: [first.run.id, first.run.id] } }]) {
    assert.equal(optimizationRelaySchema.safeParse({ mode: "auto", profile: invalid }).success, false);
  }

  const cases: [RelayReason, (record: Stored) => void][] = [
    ["measurement-changed", item => delete item.relayProfileDigest],
    ["measurement-changed", item => item.run.checkReceipts![0]!.toolchain.nodeVersion = "different"],
    ["measurement-changed", item => item.run.checkReceipts![0]!.golden!.checkpoint = "different"],
    ["checks-unproven", item => delete item.run.checks[0]!.receiptId],
    ["checks-unproven", item => item.run.round++],
    ["checks-unproven", item => item.run.checkReceipts![0]!.commands[0]!.status = "failed"],
    ["objective-changed", item => item.run.goal!.record!.version++],
    ["objective-changed", item => item.register!.pass!.receipts![0]!.digest = digest("other")],
    ["pins-unproven", item => item.register!.pass!.pins!.criteria.c1!.entries[0]!.state = "changed"],
    ["unreviewed", item => item.run.review!.revision++],
    ["unreviewed", item => item.deliveryReviewApproval!.round++],
    ["parent-changed", item => item.run.goal!.parentRunId = first.run.id],
    ["cycle-gap", item => item.run.goal!.cycle++],
    ["scope-changed", item => item.run.goal!.allowedPaths = ["other"]],
    ["risk", item => item.run.tasks[0]!.risk = "elevated"],
    ["risk", item => item.run.changes!.truncated = true],
    ["experiment", item => item.run.relayApplied = true],
    ["permission", item => item.unfencedAnswers = ["pending"]],
    ["repair", item => item.run.recovery = { attempts: 1, status: "planning",
      source: { code: "repair", memberId: randomUUID(), revision: 1, reason: "repair", at: now() } }],
    ["ambiguous-observation", item => (item.checkObservations as CheckObservation[]).push(...item.checkObservations as CheckObservation[])],
    ["stale-observation", item => (item.checkObservations as CheckObservation[])[0]!.round++],
    ["invalid-observation", item => (item.checkObservations as CheckObservation[])[0]!.value = Infinity],
  ];
  for (const [reason, change] of cases) {
    const copy = structuredClone(current);
    change(copy);
    assert.equal(relayEvidence({ ...input, lookup: id => id === copy.run.id ? copy : input.lookup(id) }).reason, reason, String(change));
  }
  for (const change of [
    (item: Stored) => item.run.headCommit = current.run.headCommit,
    (item: Stored) => item.run.checkReceipts![0]!.toolchain.runtimeDigest = digest("changed"),
    (item: Stored) => (item.checkObservations as CheckObservation[])[0]!.value = 124,
    (item: Stored) => item.register!.pass!.finishedAt = owner.goal.deadlineAt,
  ]) {
    const copy = structuredClone(first);
    change(copy);
    assert.equal(relayEvidence({ ...input, lookup: id => id === copy.run.id ? copy : input.lookup(id) }).reason, "uncalibrated");
  }
});
