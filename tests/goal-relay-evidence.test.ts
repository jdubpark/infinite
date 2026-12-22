import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import type { CheckObservation } from "../packages/host/src/check-observations.js";
import { canonicalJson } from "../packages/host/src/evidence/crypto.js";
import { relayEvidence, type RelayReason } from "../packages/host/src/goal-relay-evidence.js";
import { goalRelayIsolation } from "../packages/host/src/goal-relay-isolation.js";
import { optimizationRelaySchema } from "../packages/host/src/goal-relay-policy.js";
import { definitionDigest } from "../packages/host/src/objective-receipts.js";
import type { Stored } from "../packages/host/src/teams.js";
import { relayFixture } from "./helpers/relay-fixture.js";

const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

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
  projectContexts.setContext(projectId, "An earlier team's strategy", 0, projectContexts.context(projectId).bindingId!);
  assert.equal(withIsolation(isolation), "context");
  projectContexts.setContext(projectId, "", 1, projectContexts.context(projectId).bindingId!);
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
