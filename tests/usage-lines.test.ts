import test from "node:test";
import assert from "node:assert/strict";
import { formatUsd } from "../packages/host/src/usage.js";

test("sub-cent costs are never shown as zero", () => {
  assert.deepEqual([0, 0.003, 0.00004, 0.01, 1.234].map(formatUsd), ["0.00", "0.0030", "<0.0001", "0.01", "1.23"]);
});
