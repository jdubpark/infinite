import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CRITERION_JUDGES, CRITERION_STATE_LABELS, PROMOTION_REQUIRED, commandDigest, commandKey, correctionOps, creationCriteria, criterionInput, draftOf, draftOfInput, editOp, emptyDraft, isRefusal, objectiveRefusal, type CriterionDraft, type RecordCriterion } from "../packages/attention/src/goal-criteria.ts";
import { commandDigest as hostCommandDigest } from "../packages/host/src/objective-input";

const checks = [{ command: "npm", args: ["test"] }, { command: "npm", args: ["run", "bench"] }];
const sha256 = async (text: string) => createHash("sha256").update(text).digest("hex");
const refused = (code: string, message = "x") => Object.assign(new Error(message), { status: 409, code });
const metric = (overrides: Partial<CriterionDraft> = {}): CriterionDraft => ({ ...emptyDraft("metric"), statement: "Cold start stays under 900 ms", check: commandKey(checks[1]), metricName: "cold_start_ms", target: "900", unit: "ms", pins: "bench/cold.ts\n", ...overrides });
const c1: RecordCriterion = { id: "c1", origin: "owner", statement: "The bench stays fast.", check: { kind: "artifact", path: "reports/bench.json" }, producer: "host", threshold: { kind: "pass" },
  pinned: [{ path: "bench/cold.ts", blob: "a".repeat(40), mode: "100644" }], state: "active" };

test("a metric draft becomes the host's criterion input with a bound and pins", () => {
  assert.deepEqual(criterionInput(metric(), checks), { value: { statement: "Cold start stays under 900 ms", check: { kind: "metric", run: { command: "npm", args: ["run", "bench"] }, name: "cold_start_ms" }, threshold: { kind: "bound", atMost: 900, unit: "ms" }, pins: ["bench/cold.ts"] } });
  assert.deepEqual(criterionInput(metric({ direction: "at-least", unit: "" }), checks).value?.threshold, { kind: "bound", atLeast: 900 });
  assert.deepEqual(criterionInput({ ...emptyDraft("artifact"), statement: "Report lists passes", artifactPath: "out/r.json", artifactCount: "/passed", countMin: "3" }, checks).value, { statement: "Report lists passes", check: { kind: "artifact", path: "out/r.json", count: "/passed" }, threshold: { kind: "count", min: 3 } });
  assert.deepEqual(criterionInput({ ...emptyDraft("judgement"), statement: "Users see the new menu" }, checks).value?.check, { kind: "judgement", item: "owner-text" });
  assert.deepEqual(criterionInput({ ...emptyDraft("judgement"), statement: "Uses TDD", rubric: "method-applied" }, checks).value?.check, { kind: "judgement", item: "method-applied" });
  assert.deepEqual(criterionInput(metric({ direction: "between", low: "100" }), checks).value?.threshold, { kind: "bound", atLeast: 100, atMost: 900, unit: "ms" });
  assert.match(criterionInput(metric({ direction: "between", low: "1000" }), checks).error ?? "", /lower end/);
});

test("drafts the host would refuse get a plain reason before sending", () => {
  assert.match(criterionInput(metric({ pins: "" }), checks).error ?? "", /at least one pinned file/);
  assert.match(criterionInput(metric({ pins: "." }), checks).error ?? "", /cannot be pinned/);
  assert.match(criterionInput(metric({ pins: "bench/" }), checks).error ?? "", /cannot be pinned/);
  assert.match(criterionInput(metric({ pins: "a.ts\na.ts" }), checks).error ?? "", /once/);
  assert.match(criterionInput(metric({ pins: Array.from({ length: 9 }, (_, i) => `f${i}.ts`).join("\n") }), checks).error ?? "", /at most 8/);
  assert.match(criterionInput(metric({ metricName: "Cold Start" }), checks).error ?? "", /Name the metric/);
  assert.match(criterionInput(metric({ target: "" }), checks).error ?? "", /target number/);
  assert.match(criterionInput(metric({ check: "" }), []).error ?? "", /no configured checks/);
  assert.match(criterionInput({ ...emptyDraft(), statement: "x".repeat(1001) }, checks).error ?? "", /1,000 bytes/);
});

test("starting a goal sends promote only with a metric or pin, and only when the owner ticks it", () => {
  assert.deepEqual(creationCriteria([metric()], checks, false), { error: PROMOTION_REQUIRED });
  const promoted = creationCriteria([metric()], checks, true).value!;
  assert.equal(promoted.promote, true);
  assert.equal(promoted.criteria?.length, 1);
  assert.deepEqual(creationCriteria([{ ...emptyDraft(), statement: "Menu is clear" }], checks, true).value, { criteria: [{ statement: "Menu is clear", check: { kind: "judgement", item: "owner-text" }, threshold: { kind: "pass" } }] });
  assert.deepEqual(creationCriteria([], checks, false).value, {});
  assert.match(creationCriteria(Array.from({ length: 8 }, () => metric()), checks, true).error ?? "", /at most 7/);  for (const draft of [metric({ direction: "between", low: "100" }), { ...emptyDraft("artifact"), statement: "R", artifactPath: "out/r.json", artifactCount: "/n", countMax: "4" }, { ...emptyDraft("command"), statement: "Tests pass", check: commandKey(checks[0]), pins: "a b \n" }]) {
    const input = criterionInput(draft, checks).value!;
    assert.deepEqual(criterionInput(draftOfInput(input), checks).value, input);
  }
});

test("an edit sends only the changed fields, and an empty pin list clears pins", () => {
  assert.deepEqual(editOp(c1, { ...draftOf(c1), pins: "" }, checks).value, { op: "criterion.edit", id: "c1", pins: [] });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), repin: true }, checks).value, { op: "criterion.edit", id: "c1", pins: ["bench/cold.ts"] });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), statement: "Bench", repin: false }, checks).value, { op: "criterion.edit", id: "c1", statement: "Bench" });
  assert.deepEqual(editOp(c1, { ...draftOf(c1), statement: "Bench is fast" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Bench is fast" });
  assert.match(editOp(c1, draftOf(c1), checks).error ?? "", /Change at least one field/);
  const m: RecordCriterion = { id: "c2", origin: "owner", statement: "Fast", check: { kind: "metric", command: "f".repeat(64), name: "cold_ms" }, producer: "host", threshold: { kind: "bound", atMost: 900 }, pinned: c1.pinned, state: "active" };
  assert.deepEqual(editOp(m, { ...draftOf(m), target: "800" }, checks).value, { op: "criterion.edit", id: "c2", threshold: { kind: "bound", atMost: 800 } });
  assert.match(editOp(m, { ...draftOf(m), pins: "" }, checks).error ?? "", /at least one pinned file/);
  assert.match(editOp(m, { ...draftOf(m), metricName: "warm_ms" }, checks).error ?? "", /Choose the check/);
});

test("an edit never weakens a stored threshold or re-sends an unchanged check", async () => {
  const digest = await commandDigest(checks[1], sha256), digests = new Map([[commandKey(checks[0]), await commandDigest(checks[0], sha256)], [commandKey(checks[1]), digest]]);
  const range: RecordCriterion = { id: "c2", origin: "owner", statement: "Fast", check: { kind: "metric", command: digest, name: "cold_ms" }, producer: "host", threshold: { kind: "bound", atLeast: 100, atMost: 900, unit: "ms" }, pinned: c1.pinned, state: "active" };
  const draft = draftOf(range, digests);
  assert.equal(draft.check, commandKey(checks[1]));
  assert.deepEqual(editOp(range, { ...draft, statement: "Faster" }, checks, digests).value, { op: "criterion.edit", id: "c2", statement: "Faster" });
  assert.deepEqual(editOp(range, { ...draft, check: commandKey(checks[0]) }, checks, digests).value?.check, { kind: "metric", run: checks[0], name: "cold_ms" });
  assert.match(editOp(range, { ...draft, statement: "Faster" }, checks, new Map()).error ?? "", /still being matched/);
  const counted: RecordCriterion = { ...c1, check: { kind: "artifact", path: "out/r.json", count: "/n" }, threshold: { kind: "count", max: 5 } };
  assert.deepEqual(editOp(counted, { ...draftOf(counted), statement: "Few failures" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Few failures" });
  const receipt: RecordCriterion = { ...c1, check: { kind: "receipt", receipt: "merged" } };
  assert.deepEqual(editOp(receipt, { ...draftOf(receipt), statement: "Merged soon", pins: "" }, checks).value, { op: "criterion.edit", id: "c1", statement: "Merged soon", pins: [] });
  const spaced: RecordCriterion = { ...c1, pinned: [{ path: "docs/a b ", blob: "a".repeat(40), mode: "100644" }] };
  assert.match(editOp(spaced, draftOf(spaced), checks).error ?? "", /Change at least one field/);
});

test("a version 1 record needs schema.promote in the same correction as its first pin", () => {
  const add = { op: "criterion.add" as const, criterion: criterionInput(metric(), checks).value! };
  assert.deepEqual(correctionOps(1, [add], false), { error: PROMOTION_REQUIRED });
  assert.deepEqual(correctionOps(1, [add], true).value, [{ op: "schema.promote", to: 2 }, add]);
  assert.deepEqual(correctionOps(2, [add], true).value, [add]);
  assert.deepEqual(correctionOps(1, [{ op: "criterion.edit", id: "c1", pins: [] }], true).value, [{ op: "criterion.edit", id: "c1", pins: [] }]);
});

test("host refusals read as plain actions, and unknown ones keep the host's words", () => {
  assert.match(objectiveRefusal(refused("objective-pins-unavailable")), /local folder cannot pin files/);
  assert.match(objectiveRefusal(refused("objective-pin-unresolved")), /could not read a pinned path as a regular file/);
  assert.match(objectiveRefusal(refused("objective-promotion-unneeded")), /Untick/);
  assert.match(objectiveRefusal(refused("objective-version-stale")), /send your change again/);
  assert.equal(objectiveRefusal(refused("objective-record-newer", "Host words.")), "Host words.");
});

test("the command digest matches the host's, so stored checks show their command", async () => {
  for (const run of checks) assert.equal(await commandDigest(run, sha256), hostCommandDigest(run));
});

test("statement length counts UTF-8 bytes the way the host does", () => {
  assert.equal(criterionInput({ ...emptyDraft(), statement: "é".repeat(500) }, checks).error, undefined);
  assert.match(criterionInput({ ...emptyDraft(), statement: "é".repeat(501) }, checks).error ?? "", /1,000 bytes/);
  assert.equal(criterionInput({ ...emptyDraft(), statement: "😀".repeat(250) }, checks).error, undefined);
  assert.match(criterionInput({ ...emptyDraft(), statement: "😀".repeat(250) + "a" }, checks).error ?? "", /1,000 bytes/);
});

test("any client's error shape maps to a refusal, and only 4xx counts as refused", () => {
  assert.equal(isRefusal(refused("objective-version-stale")), true);
  assert.equal(isRefusal(Object.assign(new Error("down"), { status: 0 })), false);
  assert.equal(isRefusal(new Error("lost")), false);
  assert.equal(isRefusal(undefined), false);
  assert.equal(objectiveRefusal({ code: "objective-secret" }), "The criterion looks like it contains a secret, such as a token or key. Remove it. Nothing was saved.");
  assert.equal(objectiveRefusal({ code: "toString", message: "Host words." }), "Host words.");
  assert.equal(objectiveRefusal(null), "The host did not accept the change.");
});

test("a criterion verdict is labelled with who judged it, and only the evaluator's is provisional", () => {
  assert.deepEqual(CRITERION_STATE_LABELS, { met: "Met", "not-met": "Not met", inconclusive: "Inconclusive", "pending-owner": "Waiting for you" });
  assert.equal(CRITERION_JUDGES.evaluator, "Agent assessment, provisional");
  assert.equal(CRITERION_JUDGES.host, "Host receipt");
  assert.equal(CRITERION_JUDGES.owner, "Your rating");
  assert.ok(!Object.values(CRITERION_STATE_LABELS).some(label => /achieved|passed|verified|done/i.test(label)));
});
