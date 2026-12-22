import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { ROUTING_DEFAULTS } from "../packages/host/src/routing-policy.js";
import { decisionKey, insertDecision, routingModule, settleStart } from "../packages/host/src/routing-store.js";
import { searchPolicy, type AdmissionFacts, type SearchClass, type SearchState } from "../packages/host/src/search-engine.js";
import { SearchProjects, searchModule } from "../packages/host/src/search-projects.js";

const projectId = "parser", revision = 1;
const target = "c1", profileId = "primary", command = "check";
const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

function facts(n: number): AdmissionFacts {
  return {
    id: "s" + n, now: time(n), policy: searchPolicy({ mode: "live", share: 0.25 }),
    routing: { mode: "auto", coversStart: true, revoked: false },
    run: { goalCycle: true, recordDigest: true, requiredChecks: [command], searches: 0, wideSearch: false },
    task: { role: "implementer", risk: "normal", firstAttempt: true, criterionId: target, criterionShared: false,
      duel: false, exploratoryStart: false, baseCommit: "b".repeat(40), decisionKey: "parse" },
    champion: { memberId: "primary-" + n, profileId },
    criterion: { id: target, origin: "owner", statement: "Check the parser", check: { kind: "command", command },
      producer: "host", threshold: { kind: "pass" }, pinned: [{ path: "test.ts", mode: "100644", blob: "a".repeat(40) }], state: "active" },
    pins: { atBase: true, owned: false }, project: { paused: false, starts: [] },
  };
}
const run = (n: number) => ({ id: "run-" + n, projectId, revision });

function routed(store: EvidenceStore, n: number, pending = false, explore = false, risk: "normal" | "elevated" = "normal") {
  const id = run(n).id, taskId = "parse";
  store.write(tx => {
    const taskKey = tx.index("task", taskId);
    const key = decisionKey(id, revision, taskKey, "start", 1);
    assert.equal(insertDecision(tx, {
      key, runId: id, projectRef: tx.index("project", projectId), revision, taskKey, point: "start", ordinal: 1,
      role: "implementer", areaRef: null, kind: null, risk, featureVersion: 1, featureMapRef: tx.index("feature-map", "default"),
      mode: "auto", algorithmVersion: 1, rewardVersion: 1, policyDigest: "d".repeat(64), seed: "seed",
      basis: "greedy-risk", chosenProfileId: profileId, chosenIdentity: "identity", greedyProfileId: profileId,
      coordinatorProfileId: null, explore, state: "pending", memberId: null, decidedAt: time(n),
    }, {
      projectId, taskId, area: "core", featureMap: "default", coordinatorProfileId: null, knobs: ROUTING_DEFAULTS,
      costs: { lightUsd: 0.4, strongUsd: 2.2, rescueUsd: 1.5, basis: "tier-default" }, headroom: "not-modelled",
      chosenWeight: 0.5, current: [], candidates: [], elapsedMs: 1,
    }), true);
    if (!pending) settleStart(tx, key, facts(n).champion.memberId, profileId);
  });
}

function database() {
  const dir = mkdtempSync(join(tmpdir(), "search-policy-"));
  const open = () => {
    const db = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: Buffer.alloc(32, 7) });
    db.register(routingModule());
    db.register(searchModule());
    return db;
  };
  let store = open();
  return {
    get store() { return store; },
    get policy() { return new SearchProjects(store); },
    restart() { store.close(); store = open(); },
    close() { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("one pending search reserves the last share slot across competing runs and a restart", t => {
  const db = database();
  t.after(() => db.close());
  for (let i = 0; i < 3; i++) routed(db.store, i);
  routed(db.store, 3, true);
  routed(db.store, 4, true);
  assert.equal(db.policy.admit(run(3), facts(3)).admitted, true);
  db.restart();
  assert.equal(db.policy.admit(run(4), facts(4)).admitted, false);
  assert.equal(db.policy.admit(run(3), { ...facts(3), id: "duplicate" }).admitted, false);
  assert.equal(db.policy.status(projectId).pending, 1);
  assert.deepEqual([db.policy.status(projectId, 0.25).appliedStartsNeeded, db.policy.status(projectId, 0.01).appliedStartsNeeded], [4, null]);
  assert.equal(db.policy.status("another").pending, 0);
  db.store.write(tx => settleStart(tx, decisionKey(run(3).id, revision, tx.index("task", "parse"), "start", 1), "m", "different"));
  assert.equal(db.policy.admit(run(4), facts(4)).admitted, true);
  for (let i = 5; i < 20; i++) routed(db.store, i);
  routed(db.store, 20, false, true);
  assert.equal(db.policy.admit(run(20), facts(20)).admitted, false);
  routed(db.store, 21, false, false, "elevated");
  assert.deepEqual(db.policy.admit(run(21), facts(21)), { admitted: false, condition: 2 });
  assert.equal(db.policy.admit(run(99), facts(99)).admitted, false);
  assert.equal(db.policy.admit({ ...run(19), projectId: "another" }, facts(19)).admitted, false);
});

test("a failed outcome write blocks the project until all missing search records are stored exactly once", t => {
  const db = database();
  t.after(() => db.close());
  for (let i = 0; i < 12; i++) routed(db.store, i);
  const policy = db.policy;
  const result = policy.admit(run(3), facts(3));
  assert.ok(result.admitted);
  const terminal: SearchState = { ...result.search, state: "exhausted", class: "none", widened: true, armedAt: time(3) };
  const fault = t.mock.method(db.store, "write", () => { throw new Error("write interrupted"); });
  assert.throws(() => policy.record(projectId, terminal));
  assert.throws(() => policy.control(projectId, false));
  assert.equal(policy.status(projectId).reason, "records-unavailable");
  assert.equal(policy.status(projectId).paused, true);
  assert.equal(policy.status("unrelated").paused, false);
  fault.mock.restore();
  assert.deepEqual(policy.admit(run(7), facts(7)), { admitted: false, condition: 6 });
  policy.control(projectId, false);
  assert.equal(policy.status(projectId).paused, false);
  policy.record(projectId, terminal);
  db.restart();
  assert.deepEqual(db.policy.status(projectId).widened, ["none"]);
  assert.equal(db.policy.admit(run(7), facts(7)).admitted, true);
});

test("readiness releases the oldest live start exactly when it falls out of the next share window", t => {
  const db = database();
  t.after(() => db.close());
  for (let n = 0; n < 103; n++) {
    routed(db.store, n);
    if (n === 3 || n === 7) assert.ok(db.policy.admit(run(n), facts(n)).admitted);
    if (n === 101) {
      const state = db.policy.status(projectId, 0.02);
      assert.equal(state.shareAvailable, false);
      assert.equal(state.appliedStartsNeeded, 1);
    }
    if (n === 102) {
      const state = db.policy.status(projectId, 0.02);
      assert.equal(state.of, 100);
      assert.equal(state.live, 2);
      assert.equal(state.shareAvailable, true);
      assert.equal(state.appliedStartsNeeded, 0);
      assert.equal(db.policy.status(projectId, 0).appliedStartsNeeded, null);
    }
  }
});

type Fault = "share" | "brake" | "receipts";
function simulate(seed: number, mutate?: Fault) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  const db = database(), applied: boolean[] = [], history: SearchClass[] = [];
  let paused = false, resumed = false;
  try {
    for (let i = 0; i < 165; i++) {
      if (next() % 13 === 0) db.restart();
      if (paused && next() % 4 === 0) {
        db.policy.control(projectId, false);
        history.length = 0;
        paused = false;
        resumed = true;
      }
      routed(db.store, i);
      const attempt = i < 65 || next() % 3 !== 0;
      const recent = applied.slice(-99);
      const fits: boolean = !paused && attempt && (recent.filter(Boolean).length + 1) * 4 <= recent.length + 1;
      const request = facts(i);
      if (mutate === "share" && i === 3) request.policy.share = 0;
      const decision = attempt ? db.policy.admit(run(i), request) : undefined;
      const admitted = Boolean(decision?.admitted);
      assert.equal(admitted, fits, "share");
      applied.push(fits);
      if (decision?.admitted) {
        const result: SearchClass = i < 65 || next() % 3 ? "none" : "rescued";
        const closed: SearchState = { ...decision.search, state: "exhausted", class: result, armedAt: time(i) };
        db.policy.record(projectId, closed);
        if (mutate !== "receipts") closed.widened = true;
        db.policy.record(projectId, closed);
        db.policy.record(projectId, closed);
        history.push(result);
        paused ||= history.length >= 10 && history.slice(-10).filter(value => value === "rescued").length < 2;
      }
      if (mutate === "brake" && paused) db.policy.control(projectId, false);
      const status = db.policy.status(projectId);
      assert.equal(status.paused, paused, "brake");
      assert.deepEqual(status.widened, history.slice(-10), "receipts");
      assert.equal(status.of, Math.min(applied.length, 100));
      assert.equal(status.live, applied.slice(-100).filter(Boolean).length);
    }
    assert.ok(resumed);
  } finally { db.close(); }
}

test("project admission, brake and receipt identities survive generated interleavings", t => {
  for (const seed of [804, 1789]) {
    t.diagnostic("seed " + seed);
    simulate(seed);
  }
  for (const fault of ["share", "brake", "receipts"] as const) assert.throws(() => simulate(804, fault), new RegExp(fault));
});
