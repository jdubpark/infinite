import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { CheckObservation } from "../packages/host/src/check-observations.js";
import { canonicalJson } from "../packages/host/src/evidence/crypto.js";
import { calibrationPreview, relayEvidence, type RelayReason } from "../packages/host/src/goal-relay-evidence.js";
import { goalRelayIsolation } from "../packages/host/src/goal-relay-isolation.js";
import { optimizationRelaySchema } from "../packages/host/src/goal-relay-policy.js";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import { definitionDigest } from "../packages/host/src/objective-receipts.js";
import type { Stored } from "../packages/host/src/teams.js";
import { relayFixture } from "./helpers/relay-fixture.js";

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

test("only an exact replay of both advisory intent checks proves the same objective", { timeout: 120_000 }, async t => {
  const { calibrationOwner, profile, first, second, older, current, owner, input } = await relayFixture(t, { mixed: true });
  const source = { ...input, goal: calibrationOwner.goal, objective: calibrationOwner.objectiveRecord };
  const before = structuredClone([owner, calibrationOwner, older, current, first, second]);
  for (const [start, end, goal] of [[older, current, owner], [first, second, calibrationOwner]] as const) {
    assert.equal(end.run.goal!.record!.version, start.run.goal!.record!.version + 1);
    assert.equal(goal.objectiveRecord.version, end.run.goal!.record!.version + 1);
  }
  assert.equal(calibrationPreview(source, profile.evaluator).reason, "observed");
  assert.equal(relayEvidence(input).reason, "eligible");
  const cases: ((item: Stored) => void)[] = [
    item => delete item.intentCheck,
    item => item.intentCheck!.status = "skipped",
    item => item.intentCheck!.checkerMemberId = randomUUID(),
    item => item.intentCheck!.revision++,
    item => item.run.goal!.record!.version++,
    item => item.run.goal!.record!.register!.omitted = 1,
    item => item.run.goal!.record!.criteria[1]!.statement = "Other contract",
    item => item.run.members.find(member => member.role === "intent-checker")!.status = "running",
    item => item.run.members.find(member => member.role === "intent-checker")!.modelProfile = item.run.lineup!.coordinator,
    item => {
      const report = item.run.members.find(member => member.role === "intent-checker")!.report;
      assert.ok(report?.kind === "intent-check");
      report.items.push({ dimension: "approach", why: "new approach", disposition: "assume", criticality: "detail",
        assumption: { statement: "Different advice", refutedBy: "Something else", test: { kind: "owner" } } });
    },
  ];
  for (const change of cases) {
    for (const original of [older, current, first, second]) {
      const copy = structuredClone(original);
      change(copy);
      const lookup = (id: string) => id === copy.run.id ? copy : input.lookup(id);
      const result = original.run.goal!.id === owner.goal.id ? relayEvidence({ ...input, lookup })
        : calibrationPreview({ ...source, lookup }, profile.evaluator);
      assert.equal(result.reason, "objective-changed", String(change));
      if (original.run.goal!.id === calibrationOwner.goal.id)
        assert.equal(relayEvidence({ ...input, lookup }).reason, "uncalibrated", String(change));
    }
  }
  const set = (record: typeof owner.objectiveRecord, status: "refuted" | "verified") =>
    applyOwnerOps(record, { version: record.version, ops: [{ op: "assumption.set", id: "a1", status }] },
      { configured: input.configured, requestId: randomUUID(), at: now() });
  const changed = set(owner.objectiveRecord, "refuted");
  assert.equal(relayEvidence({ ...input, objective: changed }).reason, "objective-changed");
  assert.equal(relayEvidence({ ...input, objective: set(changed, "verified") }).reason, "objective-changed");
  assert.deepEqual([owner, calibrationOwner, older, current, first, second], before);
});

test("the owner can inspect calibration evidence without creating or approving a profile", { timeout: 120_000 }, async t => {
  const { calibrationOwner, profile, first, second, input, openTeam } = await relayFixture(t);
  const source = { ...input, goal: calibrationOwner.goal, objective: calibrationOwner.objectiveRecord };
  const snapshot = structuredClone([calibrationOwner, first, second]);
  const { calibration, heldOutApproval: _approval, ...fields } = profile;
  assert.equal(second.run.baseCommit, first.run.headCommit);
  assert.equal(second.run.tasks[0]!.commit, undefined);
  const expected = {
    reason: "observed", fields, baseline: calibration.baseline, teamIds: calibration.teamIds,
    measurements: [first, second].map(stored => ({
      checkId: stored.run.checkReceipts![0]!.id, finishedAt: stored.register!.pass!.finishedAt, value: 120,
    })), observedDifference: 0,
  };
  const teams = openTeam();
  t.after(() => teams.close());
  const request = { owner: calibrationOwner, evaluator: profile.evaluator };
  assert.deepEqual(teams.relayCalibration(request), expected);
  assert.deepEqual(teams.relayCalibration(request), expected);
  assert.deepEqual(calibrationPreview(source, profile.evaluator), expected);
  assert.deepEqual(calibrationPreview(source, "other.mjs"), { reason: "pins-unproven" });
  assert.deepEqual(calibrationPreview(input, profile.evaluator), { reason: "baseline-changed" });
  assert.deepEqual(calibrationPreview({ ...source, lookup: () => undefined }, profile.evaluator), { reason: "cycle-gap" });
  const changed = structuredClone(second);
  changed.run.checkReceipts![0]!.toolchain.nodeVersion = "different";
  assert.deepEqual(calibrationPreview({ ...source, lookup: id => id === second.run.id ? changed : source.lookup(id) },
    profile.evaluator), { reason: "measurement-changed" });
  assert.deepEqual([calibrationOwner, first, second], snapshot);
});

test("a frozen profile cannot combine unrelated calibration cycles or replay a changed goal", { timeout: 120_000 }, async t => {
  const { calibrationOwner, input, owner, first, second } = await relayFixture(t);
  assert.equal(relayEvidence(input).reason, "eligible");
  for (const change of [
    (row: Stored) => row.run.goal!.id = randomUUID(),
    (row: Stored) => row.run.goal!.parentRunId = randomUUID(),
    (row: Stored) => row.run.goal!.allowedPaths = ["other"],
    (row: Stored) => row.deliveryReviewApproval!.round++,
    (row: Stored) => row.register!.pass!.receipts![0]!.digest = digest("unrelated"),
    (row: Stored) => row.run.checkReceipts![0]!.id = first.run.checkReceipts![0]!.id,
    (row: Stored) => row.run.permissionsRevokedAt = now(),
  ]) {
    const changed = structuredClone(second);
    change(changed);
    const lookup = (id: string) => id === changed.run.id ? changed : input.lookup(id);
    assert.equal(relayEvidence({ ...input, lookup }).reason, "uncalibrated", String(change));
  }
  assert.equal(relayEvidence({ ...input, calibrationOwner: () => owner }).reason, "uncalibrated");
  assert.equal(relayEvidence({ ...input, calibrationOwner: () => undefined }).reason, "uncalibrated");
  assert.equal(relayEvidence({ ...input, calibrationOwner: () => ({
    ...calibrationOwner, goal: { ...calibrationOwner.goal, status: "cancelled" },
  }) }).reason, "uncalibrated");
  calibrationOwner.goal.revision++;
  assert.equal(relayEvidence(input).reason, "uncalibrated");
});

test("only two independent reviewed checks on the exact settled merge can calibrate delivery", { timeout: 120_000 }, async t => {
  const fixture = await relayFixture(t, { delivery: true, mixed: true });
  const { calibrationOwner, input, profile, anchor, first, second } = fixture;
  assert.ok(anchor?.run.deliveryReceipt);
  const baseline = anchor.run.deliveryReceipt.mergeCommit;
  assert.notEqual(anchor.run.headCommit, baseline);
  const source = { ...input, goal: calibrationOwner.goal, objective: calibrationOwner.objectiveRecord };
  const pair = [first, second];
  for (const row of pair) {
    assert.equal(row.run.members.find(member => member.role === "implementer")!.provider, "codex");
    assert.equal(row.run.headCommit, baseline);
    assert.deepEqual(row.deliveryReviewLineage?.families, []);
    assert.equal(row.run.reason, "reviewer-family-required");
    assert.equal(row.run.deliveryReceipt, undefined);
  }
  const result = calibrationPreview(source, profile.evaluator);
  assert.equal(result.reason, "observed");
  assert.equal(result.baseline, baseline);
  assert.deepEqual(result.teamIds, profile.calibration.teamIds);
  assert.deepEqual(result.measurements?.map(item => item.checkId), pair.map(item => item.run.checkReceipts![0]!.id));
  const { older, current, isolation } = fixture;
  const evidence = relayEvidence(input);
  assert.equal(evidence.reason, "isolation");
  assert.deepEqual(evidence.receiptIds, [older, current].map(item => item.register!.pass!.receipts![0]!.handle));
  assert.equal(relayEvidence({ ...input, baseCommit: current.run.headCommit }).reason, "parent-changed");
  assert.equal(relayEvidence({ ...input, capabilities: { ...input.capabilities, isolatedProvider: true } }).reason, "isolation");
  const capabilities = goalRelayIsolation(isolation);
  assert.equal(capabilities.completeHistory, true);
  assert.equal(capabilities.independentReview, true);
  assert.equal(capabilities.isolatedProvider, false);
  assert.equal(capabilities.authorityIntact, true);
  const mutations: [Stored, (row: Stored) => void][] = [
    [older, row => row.run.deliveryReceipt!.headCommit = baseline],
    [older, row => row.run.deliveryReceipt!.mergeCommit = baseline],
    [older, row => row.run.deliveryReceipt!.pullRequestUrl = "https://github.com/example/different/pull/1"],
    [current, row => row.run.deliveryReceipt!.revision++],
    [current, row => row.run.delivery!.baseBranch = "moved"],
    [current, row => delete row.source!.startCommit],
    [current, row => row.source!.head = baseline],
    [current, row => row.source!.path = "other-workspace"],
    [current, row => row.run.members.find(member => member.role === "delivery")!.baseCommit = baseline],
    [current, row => delete row.deliveryReviewApproval],
    [current, row => row.deliveryReviewLineage!.unknown = true],
  ];
  for (const [original, change] of mutations) {
    const copy = structuredClone(original);
    change(copy);
    const lookup = (id: string) => id === copy.run.id ? copy : input.lookup(id);
    const result = relayEvidence({ ...input, lookup });
    assert.notEqual(result.reason, "eligible", String(change));
    assert.equal(result.receiptIds, undefined, String(change));
    const history = isolation.history.map(row => lookup(row.run.id)!);
    assert.equal(goalRelayIsolation({ ...isolation, history }).completeHistory, false, String(change));
  }
  const previous = { ...source, goal: { ...source.goal, cycles: source.goal.cycles.slice(0, 2) } };
  assert.equal(calibrationPreview(previous, profile.evaluator).reason, "baseline-changed");
  const permissionHistory = (records: readonly Stored[]) => !records.includes(anchor);
  assert.equal(calibrationPreview({ ...source, permissionHistory }, profile.evaluator).reason, "authority");
  assert.equal(relayEvidence({ ...input, permissionHistory }).reason, "uncalibrated");
  for (const delivery of [undefined, { ...input.delivery!, baseBranch: "other" }]) {
    assert.equal(calibrationPreview({ ...source, delivery }, profile.evaluator).reason, "authority");
    assert.equal(relayEvidence({ ...input, delivery }).reason, "uncalibrated");
  }
  const cases: [Stored, (row: Stored) => void][] = [
    [anchor, row => row.run.status = "ready-for-review"],
    [anchor, row => row.run.deliveryReceipt!.headCommit = baseline],
    [anchor, row => row.run.deliveryReceipt!.mergeCommit = anchor.run.headCommit!],
    [anchor, row => row.run.deliveryReceipt!.revision++],
    [anchor, row => row.run.branch = "other"],
    [anchor, row => row.run.deliveryReceipt!.reportedAt = second.run.createdAt],
    [anchor, row => row.run.members = row.run.members.filter(member => member.role !== "delivery")],
    [anchor, row => row.deliveryReviewLineage!.unknown = true],
    [anchor, row => row.run.checkReceipts![0]!.outcome = "failed"],
    [anchor, row => row.deliveryAttempt = { headCommit: anchor.run.headCommit!, revision: 1, memberId: randomUUID() }],
    [first, row => delete row.source!.startCommit],
    [first, row => row.source!.head = baseline],
    [first, row => row.run.goal!.parentRunId = second.run.id],
    [first, row => row.run.delivery!.repository = "example/other"],
    [first, row => row.run.tasks[0]!.commit = baseline],
    [second, row => row.source!.path = anchor.run.workspace],
    [second, row => row.deliveryReviewLineage!.families.push("claude")],
    [second, row => row.run.goal!.cycle++],
    [second, row => row.run.deliveryReceipt = anchor.run.deliveryReceipt],
    [second, row => {
      const writer = row.run.members.find(member => member.role === "implementer")!;
      writer.modelProfile = row.run.lineup!.reviewer;
      writer.provider = writer.modelProfile.provider;
    }],
  ];
  for (const original of [anchor, ...pair]) {
    cases.push([original, row => delete row.deliveryReviewApproval], [original, row => row.deliveryReviewApproval!.round++],
      [original, row => {
        const reviewer = row.run.members.find(member => member.role === "reviewer")!;
        reviewer.modelProfile = row.run.lineup!.coordinator;
        reviewer.provider = reviewer.modelProfile.provider;
      }]);
  }
  for (const [original, change] of cases) {
    const copy = structuredClone(original);
    change(copy);
    const lookup = (id: string) => id === copy.run.id ? copy : input.lookup(id);
    assert.notEqual(calibrationPreview({ ...source, lookup }, profile.evaluator).reason, "observed", String(change));
    assert.equal(relayEvidence({ ...input, lookup }).reason, "uncalibrated", String(change));
  }
});

test("the relay accepts only the final reviewed pair under the owner's frozen calibration", { timeout: 120_000 }, async t => {
  const { owner, input, first, older, current, profile, isolation } = await relayFixture(t);
  const result = relayEvidence(input);
  assert.equal(result.reason, "eligible");
  const withIsolation = (next: typeof isolation) => relayEvidence({
    ...input, capabilities: { ...input.capabilities, ...goalRelayIsolation(next) },
  }).reason;
  const { lineup, projectContexts, projectId, sprites } = isolation;
  assert.equal(withIsolation({ ...isolation, history: [current] }), "history");
  assert.equal(withIsolation({ ...isolation, lineup: { ...lineup, reviewer: lineup.coordinator } }), "review");
  const roles = sprites.config.members!.roles;
  sprites.config.members!.roles = roles.filter(role => role !== "reviewer");
  assert.equal(withIsolation(isolation), "isolation");
  sprites.config.members!.roles = roles;
  projectContexts.setContext(projectId, "An earlier team's strategy", 0);
  assert.equal(withIsolation(isolation), "context");
  projectContexts.setContext(projectId, "", 1);
  assert.equal(withIsolation(isolation), "eligible");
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
