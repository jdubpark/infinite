import test from "node:test";
import assert from "node:assert/strict";
import { seal, unseal } from "../packages/host/src/vault.js";
import { beginRelay, planRelay, confirmRelay, recheckRelay, type RelayDecision } from "../packages/host/src/goal-relay-launch.js";
import type { OptimizationRelay, RelayProfile } from "../packages/host/src/goal-relay-policy.js";

const profile: RelayProfile = {
  name: "cost", unit: "ms", evaluator: "tests/probe.ts", inputs: ["test.data"],
  command: "a".repeat(64), environmentDigest: "b".repeat(64), pinDigest: "c".repeat(64), heldOutApproval: "d".repeat(64),
  calibration: { deterministic: true, tolerance: 0, baseline: "1".repeat(40), frozenAt: "2026-01-01T00:00:00.000Z",
    teamIds: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"] },
};
const auto: OptimizationRelay = { mode: "auto", profile }, shadow: OptimizationRelay = { mode: "shadow", profile };
const identity = (revision = 1, cycle = 3) => ({ goalId: "goal", revision, cycle, requestId: "request-" + cycle,
  parentRunId: "team-" + (cycle - 1), baseCommit: "1".repeat(40) });
const eligible = () => ({ reason: "eligible" as const });

test("off has no journal, and a project change cannot expand an earlier goal", () => {
  assert.equal(beginRelay(undefined), undefined);
  assert.equal(beginRelay({ mode: "off" }), undefined);
  const pinned = beginRelay(shadow)!;
  assert.equal(planRelay(pinned, identity(), auto, eligible).mode, "shadow");
  assert.equal(planRelay(beginRelay(auto)!, identity(), shadow, eligible).effective, "ordinary");
  const skip = () => assert.fail("a missing, revoked or changed policy must not inspect history");
  assert.equal(planRelay(pinned, identity(), undefined, skip).reason, "revoked");
  assert.equal(planRelay(pinned, identity(), { ...auto, profile: { ...profile, unit: "s" } }, skip).reason, "measurement-changed");
  assert.equal(planRelay(beginRelay({ mode: "auto" })!, identity(), auto, skip).reason, "profile-unavailable");
});

test("before use, a changed decision may downgrade to ordinary but it can never upgrade", () => {
  const journal = beginRelay(auto)!;
  const planned = planRelay(journal, identity(), auto, eligible);
  const denied = planRelay(journal, identity(), undefined, eligible);
  const revised = recheckRelay(planned, denied);
  assert.equal(revised.proposed, "clean");
  assert.equal(revised.effective, "ordinary");
  assert.equal(revised.reason, "revoked");
  assert.equal(recheckRelay(denied, planned).effective, "ordinary");
  assert.equal(recheckRelay(planned, { ...planned, receiptIds: ["different"] }).effective, "ordinary");
  assert.equal(recheckRelay(planned, { ...planned, requestId: "other" }).effective, "ordinary");
  assert.equal(recheckRelay(planned, structuredClone(planned)).effective, "clean");
  confirmRelay(journal, revised, { id: revised.requestId });
  assert.equal(journal.usedRevision, undefined);
  assert.equal(planRelay(journal, identity(1, 4), auto, eligible).effective, "clean");
});

type Mutation = "authority" | "once" | "counts" | "history" | "placement" | "source";
function simulate(seed: number, policy: OptimizationRelay, mutation?: Mutation) {
  let n = seed;
  const next = () => (n = (Math.imul(n, 1664525) + 1013904223) >>> 0);
  const key = Buffer.alloc(32, 7);
  let journal = beginRelay(policy)!, revision = 1, used = 0, applied = 0, simulated = 0, boundaries = 0, confirmed = 0;
  for (let cycle = 3; cycle < 160; cycle++) {
    const fault = next();
    if (cycle > 80 && fault % 7 === 0) revision++;
    const qualifies = fault % 5 !== 0;
    const revoked = fault % 13 === 0;
    const cancelled = fault % 11 === 0;
    const changed = used !== revision && (cycle === 3 || fault % 17 === 0);
    const source = { ...identity(revision, cycle), ...(fault % 2 && { reviewedHead: "2".repeat(40) }) };
    const proposal = planRelay(journal, source, policy, () => ({
      reason: qualifies ? "eligible" : "progress", ...(qualifies && { isolationDigest: "a".repeat(64) }),
    }));
    const fresh = revoked ? planRelay(journal, source, undefined, eligible)
      : changed && qualifies ? { ...proposal, isolationDigest: "b".repeat(64) } : proposal;
    const pending = recheckRelay(proposal, fresh);
    const resumed = unseal<RelayDecision>(key, "launch", seal(key, "launch", pending));
    if (mutation === "source" && resumed.reviewedHead) resumed.baseCommit = resumed.reviewedHead;
    assert.deepEqual([resumed.baseCommit, resumed.reviewedHead], [source.baseCommit, source.reviewedHead], "source");
    const authorized = mutation === "placement" && changed ? proposal : resumed;
    assert.ok(!changed || authorized.effective === "ordinary", "placement");
    const live = mutation === "authority" && revoked ? true : resumed.effective === "clean";
    const wouldUse = qualifies && !revoked && !changed && used !== revision;
    assert.equal(live, policy.mode === "auto" && wouldUse, "authority");
    const team = { id: resumed.requestId, ...(live ? { relayApplied: true as const } : {}) };
    if (!cancelled) {
      confirmed++;
      if (qualifies && !revoked && !changed) boundaries++;
      if (wouldUse) {
        used = revision;
        if (policy.mode === "auto") applied++; else simulated++;
      }
      confirmRelay(journal, resumed, team);
    }
    if (fault % 3 !== 0) journal = unseal(key, "journal", seal(key, "journal", journal));
    if (!cancelled && fault % 2 === 0) confirmRelay(journal, resumed, team);
    if (mutation === "once" && used) delete journal.usedRevision;
    if (mutation === "counts") journal.eligibleBoundaries++;
    if (mutation === "history") journal.recent.length = 0;
    assert.equal(journal.usedRevision ?? 0, used, "once");
    assert.deepEqual([journal.applied, journal.simulatedUses, journal.eligibleBoundaries], [applied, simulated, boundaries], "counts");
    assert.equal(journal.recent.length, Math.min(confirmed, 50), "history");
  }
}

test("goal launch receipts survive restart, duplicate confirmation, cancellation and history folding", t => {
  t.diagnostic("seed 1 through 12, auto and shadow");
  for (let seed = 1; seed <= 12; seed++) for (const policy of [auto, shadow]) simulate(seed, policy);
});
for (const mutation of ["authority", "once", "counts", "history", "placement", "source"] as const) {
  test(`launch simulator catches a broken ${mutation} invariant`, () => {
    assert.throws(() => simulate(1, auto, mutation), new RegExp(mutation));
  });
}
