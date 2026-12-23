import assert from "node:assert/strict";
import test from "node:test";
import { checkBehaviorModel } from "../packages/host/src/behavior-checker.js";
import { qualify } from "../scripts/bench-behavior-models.js";

test("benchmark refuses wrong counts, reordered counterexamples and lost truncation before scoring", async () => {
  for (const defect of ["count", "order", "truncation", "limit"]) {
    let changed = false;
    await assert.rejects(qualify([async (model, options) => {
      const result = await checkBehaviorModel(model, options);
      const original = JSON.stringify(result);
      if (defect === "count") result.exploredTransitions++;
      if (defect === "order") result.properties.forEach(p => p.trace.reverse());
      if (defect === "truncation") result.properties.forEach(p => p.traceTruncated = false);
      if (defect === "limit" && options?.maxStates === 1) result.exhaustive = true;
      changed = JSON.stringify(result) !== original;
      return result;
    }], [1]), assert.AssertionError, defect);
    assert.equal(changed, true, defect);
  }
});
