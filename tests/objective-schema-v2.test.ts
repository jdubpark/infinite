import test from "node:test";
import assert from "node:assert/strict";
import { commandDigest, correctionSchema, criterionInputSchema, intentCriterionSchema, parseGoalCreateBody } from "../packages/host/src/objective-input.js";
import type { CorrectionOp, CriterionInput } from "../packages/host/src/objective-input.js";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import type { OwnerOpContext } from "../packages/host/src/objective-ops.js";
import { OBJECTIVE_ERRORS, goalRecord, readStoredRecord, rebuildVersion } from "../packages/host/src/objective-record.js";
import { recordDigestFor } from "../packages/host/src/objective-digest.js";
import { objectiveRecordLines } from "../packages/host/src/objective-cli.js";
import { applyIntentReport, screenIntentReport } from "../packages/host/src/objective-intent.js";
import { OBJECTIVE_SCHEMA_READABLE, PINS_RESOLVED_OP, boundSchema, checkSchema, criterionThresholdSchema, objectiveRecordSchema, recordDigest, thresholdFits } from "../packages/host/src/objective-types.js";
import type { Criterion, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import type { IntentCheckReport } from "../packages/host/src/intent-report.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import type { TeamCommand } from "../packages/host/src/team-types.js";

const GOAL_ID = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
const REQUEST = "8b3e4c5a-0d6f-4e7a-9b82-93a4b5c6d7e8";
const AT = "2026-11-28T10:00:00.000Z";
const BENCH: TeamCommand = { command: "npm", args: ["run", "bench"] };
const configured: TeamCommand[] = [BENCH];
const context: OwnerOpContext = { configured, requestId: REQUEST, at: AT };
const PIN_PATH = "scripts/bench-fixture-secret.py";
const BLOB = "3f786850e387550fdab836ed7e6dc881de23001b";
const COMMIT = "9d1c2b3a4f5e60718293a4b5c6d7e8f901234567";
const BOUND_TOP = 4217.5;
const pinCtx: OwnerOpContext = { ...context, pins: { commit: COMMIT, entries: new Map([[PIN_PATH, { path: PIN_PATH, blob: BLOB, mode: "100644" as const }]]) } };
const metricInput = (): CriterionInput => ({
  statement: "The bench stays fast",
  check: { kind: "metric", run: BENCH, name: "bench.ms" },
  threshold: { kind: "bound", atLeast: 3, atMost: BOUND_TOP, unit: "ms" },
  pins: [PIN_PATH],
});
const addMetric: CorrectionOp = { op: "criterion.add", criterion: metricInput() };

const metricCriterion = (overrides: Partial<Criterion> = {}): Omit<Criterion, "id"> => ({
  origin: "owner",
  statement: "The bench stays fast",
  check: { kind: "metric", command: commandDigest(BENCH), name: "bench.ms" },
  producer: "host",
  threshold: { kind: "bound", atLeast: 3, atMost: BOUND_TOP, unit: "ms" },
  pinned: [{ path: PIN_PATH, blob: BLOB, mode: "100644" }],
  state: "active",
  ...overrides,
});
const promote: CorrectionOp = { op: "schema.promote", to: 2 };
const addJudgement = (statement: string): CorrectionOp =>
  ({ op: "criterion.add", criterion: { statement, check: { kind: "judgement", item: "method-applied" }, threshold: { kind: "pass" } } });

function v1(): ObjectiveRecord {
  const goal = { id: GOAL_ID, objective: "Keep the bench fast.", successCriteria: "The bench stays fast enough", nonGoals: [], allowedPaths: ["src"], evidence: [], steering: [] } as unknown as ProductGoal;
  const record = goalRecord(goal, AT, "created");
  if (typeof record === "string") throw new Error(`the fixture record is ${record}`);
  return record;
}

const seal = (body: Omit<ObjectiveRecord, "digest">): ObjectiveRecord => ({ ...body, digest: recordDigest(body) });
const promoted = (): ObjectiveRecord => applyOwnerOps(v1(), { version: 1, ops: [promote, addMetric] }, pinCtx);
const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? "no-code";
  }
  return "no-throw";
};

test("a bound has at least one side, in order, with a plain unit", () => {
  const ok = (value: unknown) => boundSchema.safeParse(value).success;
  assert.ok(ok({ kind: "bound", atMost: 10 }));
  assert.ok(ok({ kind: "bound", atLeast: 0.5, atMost: 0.5, unit: "%" }));
  assert.equal(ok({ kind: "bound" }), false);
  assert.equal(ok({ kind: "bound", atLeast: 5, atMost: 4 }), false);
  assert.equal(ok({ kind: "bound", atMost: Number.POSITIVE_INFINITY }), false);
  assert.equal(ok({ kind: "bound", atMost: 1e16 }), false);
  assert.equal(ok({ kind: "bound", atMost: 1, unit: "x".repeat(17) }), false);
  assert.equal(ok({ kind: "bound", atMost: 1, unit: "m s" }), false);
  assert.equal(ok({ kind: "bound", atMost: 1, extra: true }), false);
  assert.ok(criterionThresholdSchema.safeParse({ kind: "pass" }).success);
  assert.ok(criterionThresholdSchema.safeParse({ kind: "bound", atMost: 1 }).success);
});

test("a metric check names a command digest and a metric name, and fits only a bound", () => {
  const command = commandDigest(BENCH);
  assert.ok(checkSchema.safeParse({ kind: "metric", command, name: "bench.ms" }).success);
  assert.equal(checkSchema.safeParse({ kind: "metric", command, name: "Bench" }).success, false);
  assert.equal(checkSchema.safeParse({ kind: "metric", command: "npm run bench", name: "bench" }).success, false);
  const metric = { kind: "metric" as const, command, name: "bench" };
  const bound = { kind: "bound" as const, atMost: 1 };
  assert.ok(thresholdFits(metric, bound));
  assert.equal(thresholdFits(metric, { kind: "pass" }), false);
  assert.equal(thresholdFits({ kind: "command", command }, bound), false);
  assert.equal(thresholdFits({ kind: "artifact", path: "a.json" }, bound), false);
  assert.equal(thresholdFits({ kind: "owner-rating", subject: "s" }, bound), false);
});

test("a version 1 record holds no metric, bound or pins", () => {
  const base = v1();
  const withPins = seal({ ...base, criteria: [...base.criteria, { ...metricCriterion({ check: { kind: "command", command: commandDigest(BENCH) }, threshold: { kind: "pass" } }), id: "c1" }] });
  assert.equal(objectiveRecordSchema.safeParse(withPins).success, false, "pins");
  const withMetric = seal({ ...base, criteria: [...base.criteria, { ...metricCriterion({ pinned: undefined }), id: "c1" }] });
  assert.equal(objectiveRecordSchema.safeParse(withMetric).success, false, "metric and bound");
  assert.deepEqual(readStoredRecord(JSON.parse(JSON.stringify(withPins)), base.owner), { kind: "unavailable", reason: "record-invalid" });
  assert.equal(objectiveRecordSchema.safeParse(base).success, true);
});

test("a version 2 record reads back, and a newer one is refused as newer", () => {
  const record = promoted();
  assert.equal(record.schemaVersion, 2);
  assert.equal(record.version, 2);
  const state = readStoredRecord(JSON.parse(JSON.stringify(record)), record.owner);
  assert.equal(state.kind, "ready");
  assert.equal(OBJECTIVE_SCHEMA_READABLE, 2);
  assert.deepEqual(readStoredRecord({ ...JSON.parse(JSON.stringify(record)), schemaVersion: 3 }, record.owner), { kind: "unavailable", reason: "record-newer" });
  const entries = record.log.filter(entry => entry.op === "schema.promoted");
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.version, 2);
  assert.deepEqual(entries[0]!.before, { inline: { schemaVersion: 1 } });
  assert.deepEqual(entries[0]!.after, { inline: { schemaVersion: 2 } });
  assert.equal(entries[0]!.actor, "owner");
});

test("record rules: a metric criterion is the owner's, has pins and a bound, and the log agrees with the version", () => {
  const record = promoted();
  const rebuild = (criteria: Criterion[], log = record.log) => seal({ ...record, criteria, log });
  const metric = record.criteria.find(item => item.check.kind === "metric")!;
  const others = record.criteria.filter(item => item !== metric);
  const valid = (candidate: ObjectiveRecord) => objectiveRecordSchema.safeParse(candidate).success;
  assert.ok(valid(rebuild([...others, metric])));
  assert.equal(valid(rebuild([...others, { ...metric, pinned: undefined }])), false, "no pins");
  assert.equal(valid(rebuild([...others, { ...metric, pinned: [] }])), false, "empty pins");
  assert.equal(valid(rebuild([...others, { ...metric, threshold: { kind: "pass" } }])), false, "no bound");
  assert.equal(valid(rebuild([...others, { ...metric, origin: "derived", derivedFrom: "Keep the bench fast." }])), false, "derived metric");
  const derivedPins: Criterion = { ...metric, check: { kind: "command", command: commandDigest(BENCH) }, threshold: { kind: "pass" }, origin: "derived", derivedFrom: "Keep the bench fast." };
  assert.equal(valid(rebuild([...others, derivedPins])), false, "derived with pins");
  const ownerPins: Criterion = { ...derivedPins, origin: "owner" };
  delete ownerPins.derivedFrom;
  assert.ok(valid(rebuild([...others, ownerPins])), "pins on an owner criterion of a version 2 record");
  assert.equal(valid(rebuild([...others, metric], record.log.filter(entry => entry.op !== "schema.promoted"))), false, "version 2 with no promotion entry");
  assert.equal(valid(rebuild([...others, metric], record.log.filter(entry => entry.op !== PINS_RESOLVED_OP))), false, "a pinned criterion with no pins.resolved entry");
  const otherPaths = record.log.map(entry => (entry.op === PINS_RESOLVED_OP ? { ...entry, after: { inline: { commit: COMMIT, paths: ["scripts/other.py"] } } } : entry));
  assert.equal(valid(rebuild([...others, metric], otherPaths)), false, "pins.resolved that names other paths");
  const doubled = [...record.log, { ...record.log.find(entry => entry.op === "schema.promoted")!, seq: record.log[record.log.length - 1]!.seq + 1 }];
  assert.equal(valid(rebuild([...others, metric], doubled)), false, "two promotion entries");
  const base = v1();
  const stray = { ...base, log: [...base.log, { ...record.log.find(entry => entry.op === "schema.promoted")!, seq: 99, version: base.version }] };
  assert.equal(valid(seal(stray)), false, "version 1 with a promotion entry");
});

test("a promotion goes with a metric criterion in the same correction", () => {
  const base = v1();
  const apply = (record: ObjectiveRecord, ops: CorrectionOp[]) => applyOwnerOps(record, { version: record.version, ops }, pinCtx);
  assert.equal(codeOf(() => apply(base, [addMetric])), "objective-promotion-required");
  assert.equal(codeOf(() => apply(base, [promote])), "objective-promotion-unneeded");
  assert.equal(codeOf(() => apply(base, [promote, addJudgement("Say why")])), "objective-promotion-unneeded");
  const both = apply(base, [addMetric, promote]);
  assert.equal(both.schemaVersion, 2, "the promotion may follow the criterion");
  assert.equal(codeOf(() => apply(promoted(), [promote, addMetric])), "objective-promotion-unneeded", "a promoted record is not promoted twice");
  const again = apply(promoted(), [addMetric]);
  assert.equal(again.schemaVersion, 2);
  assert.equal(again.log.filter(entry => entry.op === "schema.promoted").length, 1);
  const pinnedPlain: CorrectionOp = { op: "criterion.add", criterion: { statement: "Pinned plain", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [PIN_PATH] } };
  assert.equal(codeOf(() => apply(base, [pinnedPlain])), "objective-promotion-required", "pins on a version 1 record need a promotion");
  for (const code of ["objective-promotion-required", "objective-promotion-unneeded"] as const) {
    assert.equal(OBJECTIVE_ERRORS[code].status, 409);
    assert.ok(OBJECTIVE_ERRORS[code].message.endsWith("."), code);
  }
  assert.equal(base.schemaVersion, 1, "the input record is untouched");
});

test("a refused promotion changes nothing", () => {
  const base = v1();
  const before = JSON.stringify(base);
  assert.equal(codeOf(() => applyOwnerOps(base, { version: 1, ops: [promote] }, pinCtx)), "objective-promotion-unneeded");
  assert.equal(JSON.stringify(base), before);
});

test("the owner route takes a metric criterion only with pins, and nothing else gains a field", () => {
  const bound = { kind: "bound", atMost: 1 };
  const parses = (op: unknown) => correctionSchema.safeParse({ requestId: REQUEST, version: 1, ops: [op] }).success;
  const add = (criterion: Record<string, unknown>) => ({ op: "criterion.add", criterion: { statement: "s", threshold: bound, ...criterion } });
  const metric = { kind: "metric", run: BENCH, name: "bench" };
  assert.ok(parses(add({ check: metric, pins: [PIN_PATH] })), "a metric criterion with a bound and one pin");
  const refused: [string, unknown][] = [
    ["a metric criterion with no pins", add({ check: metric })],
    ["an empty pin list on an add", add({ check: metric, pins: [] })],
    ["a duplicate pin", add({ check: metric, pins: [PIN_PATH, PIN_PATH] })],
    ["nine pins", add({ check: metric, pins: Array.from({ length: 9 }, (_, index) => `scripts/p${index}.py`) })],
    ["a pin that names the whole project", add({ check: metric, pins: ["."] })],
    ["a metric name in capitals", add({ check: { kind: "metric", run: BENCH, name: "Bench" }, pins: [PIN_PATH] })],
    ["a stored pin object", add({ check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pinned: [{ path: PIN_PATH, blob: BLOB, mode: "100644" }] })],
    ["a duplicate pin on an edit", { op: "criterion.edit", id: "c1", pins: [PIN_PATH, PIN_PATH] }],
    ["the removed placement op", { op: "criterion.place", criterion: metricCriterion() }],
  ];
  for (const [name, op] of refused) assert.equal(parses(op), false, name);
  assert.ok(parses({ op: "criterion.edit", id: "c1", pins: [] }), "an empty list on an edit removes pins");
  assert.ok(parses({ op: "criterion.edit", id: "c1", pins: [PIN_PATH] }));
  const goalBody = {
    requestId: GOAL_ID, projectId: "p", title: "Bench", objective: "Keep the bench fast.", successCriteria: "The bench stays fast", nonGoals: [], allowedPaths: ["src"],
    evidence: [], maxRuns: 2, maxMinutes: 60, maxMembers: 4, parallelism: 2,
  };
  const create = { ...goalBody, criteria: [{ statement: "s", check: metric, threshold: bound }] };
  assert.equal(codeOf(() => parseGoalCreateBody(create)), "objective-op-invalid", "a creation metric criterion with no pins");
  const pinned = { ...create, criteria: [{ ...create.criteria[0], pins: [PIN_PATH] }] };
  assert.equal(codeOf(() => parseGoalCreateBody({ ...pinned, promote: "yes" })), "objective-op-invalid");
  assert.equal(parseGoalCreateBody({ ...pinned, promote: true }).promote, true);
  assert.equal(parseGoalCreateBody(pinned).promote, undefined);
  assert.equal(criterionInputSchema.safeParse(pinned.criteria[0]).success, true);
  assert.ok(correctionSchema.safeParse({ requestId: REQUEST, version: 1, ops: [promote] }).success, "the promotion op parses and is then refused for want of a metric criterion");
});

test("editing a metric criterion keeps its pins unless it names new ones", () => {
  const record = promoted();
  const metric = record.criteria.find(item => item.check.kind === "metric")!;
  const edit = (source: ObjectiveRecord, op: CorrectionOp) => applyOwnerOps(source, { version: source.version, ops: [op] }, pinCtx);
  const edited = edit(record, { op: "criterion.edit", id: metric.id, statement: "The bench stays quick" });
  const after = edited.criteria.find(item => item.id === metric.id)!;
  assert.equal(after.statement, "The bench stays quick");
  assert.deepEqual(after.pinned, metric.pinned);
  assert.deepEqual(after.check, metric.check);
  assert.deepEqual(after.threshold, metric.threshold);
  assert.equal(edited.log.filter(entry => entry.op === PINS_RESOLVED_OP).length, 1, "an edit that names no pins resolves none");
  const repinned = edit(edited, { op: "criterion.edit", id: metric.id, pins: [PIN_PATH] });
  assert.equal(repinned.log.filter(entry => entry.op === PINS_RESOLVED_OP).length, 2, "new pins write a new entry");
  assert.equal(repinned.log.at(-1)!.version, repinned.version);
  assert.equal(codeOf(() => edit(record, { op: "criterion.edit", id: metric.id, pins: [] })), "objective-pin-required", "a metric criterion keeps at least one pin");
  assert.equal(codeOf(() => edit(record, { op: "criterion.edit", id: metric.id, pins: ["scripts/unresolved.py"] })), "objective-pin-unresolved");
  assert.equal(codeOf(() => edit(record, { op: "criterion.edit", id: metric.id, check: { kind: "judgement", item: "method-applied" }, threshold: { kind: "pass" } })), "objective-criterion-misfit", "a metric check does not turn into another kind");
  assert.equal(codeOf(() => edit(record, { op: "criterion.edit", id: metric.id, threshold: { kind: "pass" } })), "objective-criterion-misfit");
});

test("the intent check never writes a metric criterion, a bound or pins", () => {
  const quote = "Keep the bench fast.";
  const criteria = [
    { derivedFrom: quote, statement: "s1", check: { kind: "metric", run: BENCH, name: "bench" }, threshold: { kind: "bound", atMost: 1 }, pins: [PIN_PATH] },
    { derivedFrom: quote, statement: "s2", check: { kind: "command", run: BENCH }, threshold: { kind: "bound", atMost: 1 } },
    { derivedFrom: quote, statement: "s3", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pinned: [{ path: PIN_PATH, blob: BLOB, mode: "100644" }] },
    { derivedFrom: quote, statement: "s4", check: { kind: "command", run: BENCH }, threshold: { kind: "pass" }, pins: [PIN_PATH] },
    { derivedFrom: quote, statement: "plain", check: { kind: "judgement", item: "method-applied" }, threshold: { kind: "pass" } },
  ];
  for (const criterion of criteria.slice(0, 4)) {
    const { derivedFrom: _quote, ...rest } = criterion;
    assert.equal(intentCriterionSchema.safeParse(rest).success, false, criterion.statement);
  }
  const input = { kind: "intent-check", summary: "The plan is clear.", items: [], criteria } as unknown as IntentCheckReport;
  const screened = screenIntentReport(input, { statement: { objective: quote, directions: [] }, configured });
  assert.equal(screened.dropped.shape, 4);
  assert.equal(screened.kept.criteria?.length, 1);
  const applied = applyIntentReport(v1(), input, {
    runId: "7a2d3b4f-9c5e-4d6f-8a71-8293a4b5c6d7", revision: 1, checkerMemberId: "checker", decisionId: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    mode: "autonomous", goal: true, configured, at: AT,
  });
  assert.equal(applied.dropped.shape, 4);
  assert.equal(applied.record.schemaVersion, 1);
  const text = JSON.stringify(applied.record);
  for (const word of ["metric", "bound", "pinned", PIN_PATH]) assert.equal(text.includes(word), false, word);
  assert.equal(applied.record.criteria.filter(item => item.origin === "derived").length, 1);
});

test("every version rebuilds to what it was across a promotion", () => {
  const r1 = v1();
  const r2 = applyOwnerOps(r1, { version: 1, ops: [addJudgement("Say why")] }, context);
  const r3 = applyOwnerOps(r2, { version: 2, ops: [promote, addMetric] }, pinCtx);
  const r4 = applyOwnerOps(r3, { version: 3, ops: [addJudgement("Cite it")] }, context);
  assert.deepEqual([r1, r2, r3, r4].map(item => item.schemaVersion), [1, 1, 2, 2]);
  for (const source of [r3, r4]) {
    const promotion = source.log.find(entry => entry.op === "schema.promoted")!.version;
    assert.equal(promotion, 3);
    assert.deepEqual(rebuildVersion(source, 1), r1);
    assert.deepEqual(rebuildVersion(source, 2), r2, "the version before the promotion");
    assert.equal(rebuildVersion(source, 2).digest, r2.digest);
    assert.equal(rebuildVersion(source, 2).schemaVersion, 1);
    assert.deepEqual(rebuildVersion(source, 3), r3, "the promotion version");
  }
  assert.deepEqual(rebuildVersion(r4, 4), r4);
});

test("the member prompt digest names the command and the metric, never the bound or the pins", () => {
  const record = promoted();
  const digest = recordDigestFor(record, configured);
  const text = JSON.stringify(digest);
  assert.ok(text.includes("metric:npm run bench bench.ms"), text);
  for (const hidden of [String(BOUND_TOP), PIN_PATH, BLOB, "atMost", "atLeast"]) assert.equal(text.includes(hidden), false, hidden);
  const unconfigured = JSON.stringify(recordDigestFor(record, []));
  assert.ok(unconfigured.includes(`metric:${commandDigest(BENCH).slice(0, 12)} (not configured) bench.ms`), unconfigured);
});

test("the CLI prints a metric check and its bound", () => {
  const record = promoted();
  const body: Partial<ObjectiveRecord> = { ...record };
  delete body.log;
  const lines = objectiveRecordLines({ owner: record.owner, version: record.version, latestVersion: record.version, rebuilt: false, record: body as Omit<ObjectiveRecord, "log">, log: record.log }, GOAL_ID);
  const line = lines.find(item => item.includes("c1 "))!;
  assert.ok(line.includes(`metric ${commandDigest(BENCH).slice(0, 12)} bench.ms`), line);
  assert.ok(line.includes(`bound 3 to ${BOUND_TOP} ms`), line);
  const pinLine = lines.find(item => item.includes("pinned at"))!;
  assert.ok(pinLine.includes(`pinned at ${COMMIT.slice(0, 12)}`) && pinLine.includes(PIN_PATH), pinLine);
  const text = (threshold: Criterion["threshold"]) => objectiveRecordLines({
    owner: record.owner, version: 2, latestVersion: 2, rebuilt: false,
    record: { ...body, criteria: [{ ...record.criteria[1]!, threshold }] } as Omit<ObjectiveRecord, "log">, log: record.log,
  }, GOAL_ID).find(item => item.includes("c1 "))!;
  assert.ok(text({ kind: "bound", atLeast: 2 }).includes("bound at least 2"));
  assert.ok(text({ kind: "bound", atMost: 9, unit: "%" }).includes("bound at most 9 %"));
});
