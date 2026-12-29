import test from "node:test";
import assert from "node:assert/strict";
import { MUTANTS, runSeed, type MutantId, type SeedResult } from "./permission-delivery-sim-world.js";
import type { TraceViolationCode } from "./helpers/permission-delivery-trace.js";

const DEFAULT_SEEDS = 50;
const ONLY = process.env.PERM_DELIVERY_SIM_SEED;
const COUNT = Number(process.env.PERM_DELIVERY_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.PERM_DELIVERY_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "PERM_DELIVERY_SIM_SEED, PERM_DELIVERY_SIM_SEEDS and PERM_DELIVERY_SIM_BASE take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

const TARGETS: Record<MutantId, { invariant: string; trace: TraceViolationCode }> = {
  "M1-split-commit2-journal-drop": { invariant: "I1", trace: "StateMismatch" },
  "M2-audit-outside-tx": { invariant: "I2", trace: "StateMismatch" },
  "M3-replay-unresolved-intent": { invariant: "I3", trace: "DuplicateDispatch" },
  "M4-send-before-commit1": { invariant: "I4", trace: "IllegalTransition" },
  "M5-clear-unknown-on-failed-commit2": { invariant: "I5", trace: "UnknownClearedWithoutCommit" },
  "M6-claim-receipt-when-commit2-fails": { invariant: "I6", trace: "FalseReceipt" },
  "M7-skip-live-applicable-recheck": { invariant: "I7", trace: "AuthorityStale" },
  "M8-allow-destructive-on-light-tier": { invariant: "I8", trace: "ForbiddenTransition" },
};

const replay = (seed: number) => `replay with PERM_DELIVERY_SIM_SEED=${seed}`;

test("the delivery ledger, journal, audit chain and worker agree after every generated step, fault and crash", async () => {
  const totals: Record<string, number> = {};
  for (const seed of SEEDS) {
    let result: SeedResult;
    try { result = await runSeed(seed); }
    catch (error) { assert.fail(`seed ${seed} threw (${replay(seed)}): ${error instanceof Error ? error.stack : String(error)}`); }
    assert.deepEqual(result.violations, [], `seed ${seed} broke an invariant (${replay(seed)})`);
    assert.deepEqual(result.trace, [], `seed ${seed} produced a nonconforming trace (${replay(seed)})`);
    for (const [name, value] of Object.entries(result.stats)) totals[name] = (totals[name] ?? 0) + value;
  }
  console.log(`permission delivery simulator: ${SEEDS.length} seeds from ${SEEDS[0]}, ${JSON.stringify(totals)}`);
  if (!DEFAULT_CORPUS) return;
  for (const name of ["cut:C0a", "cut:C0b", "cut:C2", "cut:C3a", "cut:C3b", "cut:C4a", "cut:C4b", "cut:C4c", "cut:C6", "cut:idle",
    "commit1:failed", "commit2:failed", "commit2:receipt", "commit2:refusal", "commit2:uncertain", "pre-intent:refusal", "pre-intent:stale",
    "retire:revoke", "retire:halt", "retire:audit", "authority:direction", "evict", "kind:class", "kind:destructive-light"]) {
    assert.ok((totals[name] ?? 0) > 0, `the default corpus never reached ${name}`);
  }
});

for (const mutant of MUTANTS) {
  test(`red mutant ${mutant} fails ${TARGETS[mutant].invariant} and the trace checker within the seed corpus`,
    { skip: ONLY === undefined ? false : "a single-seed replay does not judge the mutant corpus" }, async () => {
    const target = TARGETS[mutant];
    for (const seed of SEEDS) {
      const result = await runSeed(seed, mutant, target.invariant);
      const invariant = result.violations.some(entry => entry.invariant === target.invariant);
      const trace = result.trace.some(entry => entry.code === target.trace);
      if (invariant && trace) {
        console.log(`${mutant}: seed ${seed} fails ${target.invariant} and ${target.trace}`);
        return;
      }
    }
    assert.fail(`${mutant} survived ${SEEDS.length} seeds: no seed failed both ${target.invariant} and ${target.trace}`);
  });
}
