import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ProductGoal } from "../../packages/host/src/goal-types.js";
import { recordDigestFor } from "../../packages/host/src/objective-digest.js";
import { goalRecordPort } from "../../packages/host/src/objective-goals.js";
import { addCreationCriteria } from "../../packages/host/src/objective-ops.js";
import { goalRecord } from "../../packages/host/src/objective-record.js";
import type { Pin } from "../../packages/host/src/objective-types.js";
import type { TeamSearchRuntime } from "../../packages/host/src/team-search-runtime.js";
import type { TeamCommand, TeamRun } from "../../packages/host/src/team-types.js";

export function bindSearchGoal(run: TeamRun, runtime: TeamSearchRuntime, check: TeamCommand, pin: Pin) {
  const at = run.createdAt;
  run.goal ??= { id: randomUUID(), revision: 1, cycle: 1, successCriteria: "Pass the check", nonGoals: [], allowedPaths: ["."],
    evidence: [], previousWork: [], deadlineAt: new Date(Date.parse(at) + 86_400_000).toISOString(), maxMembers: 20 };
  const goal = { ...run.goal, objective: run.objective, steering: [] } as unknown as ProductGoal;
  const original = goalRecord(goal, at, "created");
  assert.ok(typeof original !== "string");
  const objectiveRecord = addCreationCriteria(original, [
    { statement: "Pass the check", check: { kind: "command", run: check }, threshold: { kind: "pass" }, pins: [pin.path] },
  ], { configured: [check], requestId: randomUUID(), at, pins: { commit: run.baseCommit!, entries: new Map([[pin.path, pin]]) } }, true);
  const holder = { goal, objectiveRecord };
  runtime.goals = goalRecordPort(id => id === goal.id ? holder : undefined, () => assert.fail("Search cannot write goal records."));
  run.goal.record = recordDigestFor(objectiveRecord, [check]);
  if (run.tasks[0]) run.tasks[0].criterionRefs = { objectiveVersion: objectiveRecord.version, criteria: ["c1"] };
  return holder;
}
