import test from "node:test";
import assert from "node:assert/strict";
import { CRITERION_STATE_LABELS, emptyDraft, type GoalRecordView, type RecordCriterion } from "../packages/attention/src/goal-criteria.ts";
import {
  CRITERIA_UNAVAILABLE_NOTE, addState, canEditCriterion, criteriaSummary, criterionNumberError, draftForCheckout, editorNeedsPromotion, latestVerdictText, loadProblem, polledCheckout, sendProblem, verdictRowText,
} from "../apps/mobile/src/features/teams/goal-criteria-view.ts";
import { goalControls, goalExtendable, type ProductGoal } from "../apps/mobile/src/features/teams/model.ts";
import type { GoalVerdictView } from "../apps/mobile/src/api/client.ts";
import { criteriaCorrections, type CorrectionRequest } from "../apps/mobile/src/features/teams/goal-criteria-requests.ts";
import { goalReader } from "../apps/mobile/src/features/teams/goal-verdicts.ts";
import { LIMITS, limitNumber, raiseCeiling } from "../apps/mobile/src/features/teams/goal-limits.ts";

const failure = (status: number, code?: string, message = "Host words.") => Object.assign(new Error(message), { status, code });
const criterion = (overrides: Partial<RecordCriterion> = {}): RecordCriterion => ({
  id: "c1", origin: "owner", statement: "The bench stays fast.", check: { kind: "artifact", path: "reports/bench.json" }, producer: "host", threshold: { kind: "pass" }, state: "active", ...overrides,
});
const record = (criteria: RecordCriterion[], schemaVersion: 1 | 2 = 1): GoalRecordView => ({ version: 3, latestVersion: 3, rebuilt: false, record: { schemaVersion, criteria } });
type VerdictItem = GoalVerdictView["criteria"][number];

test("a missing route or relay refusal reads as not available yet, and a missing record keeps its own words", () => {
  assert.deepEqual(loadProblem(failure(404, "objective-record-absent")), { kind: "absent" });
  assert.deepEqual(loadProblem(failure(403, "remote-endpoint-denied")), { kind: "unavailable" });
  assert.deepEqual(loadProblem(failure(404)), { kind: "unavailable" });
  assert.deepEqual(loadProblem(failure(500, undefined, "Host failed.")), { kind: "error", message: "Host failed." });
  assert.deepEqual(loadProblem(failure(0, undefined, "The host did not respond.")), { kind: "error", message: "The host did not respond." });
});

test("a correction keeps a lost request for retry, and reloads after a stale version", () => {
  assert.deepEqual(sendProblem(failure(403, "remote-endpoint-denied")), { message: CRITERIA_UNAVAILABLE_NOTE, refused: true, reload: false });
  const stale = sendProblem(failure(409, "objective-version-stale"));
  assert.equal(stale.refused, true);
  assert.equal(stale.reload, true);
  assert.match(stale.message, /changed after you opened them/);
  assert.equal(sendProblem(failure(404, "objective-op-target")).reload, true);
  const lost = sendProblem(failure(0, undefined, "The host did not respond."));
  assert.equal(lost.refused, false);
  assert.match(lost.message, /Delivery is unconfirmed\. Retry sends the same request\.$/);
});

test("a criterion shows the host's latest verdict and who judged it, and nothing when the host has none", () => {
  assert.equal(latestVerdictText(criterion()), undefined);
  assert.equal(latestVerdictText(criterion({ producer: "evaluator", latest: { state: "met", verdictId: "v1" } })), "Latest: Met · Agent assessment, provisional");
  assert.equal(latestVerdictText(criterion({ latest: { state: "not-met", verdictId: "v1" } })), "Latest: Not met · Host receipt");
  assert.equal(latestVerdictText(criterion({ producer: "owner", latest: { state: "pending-owner", verdictId: "v1" } })), "Latest: Waiting for you · Your rating");
});

test("every per-cycle verdict row starts with the host's own state for that criterion", () => {
  const states = ["met", "not-met", "inconclusive", "pending-owner"] as const;
  const labels = ["host receipt", "agent assessment", "waiting for you", "your rating"] as const;
  for (const state of states) for (const label of labels) {
    const text = verdictRowText({ id: "c4", producer: "host", state, label });
    assert.ok(text.startsWith(`c4 · ${CRITERION_STATE_LABELS[state]}`), text);
    if (state !== "met") assert.ok(!/· Met\b/.test(text), text);
  }
  assert.equal(verdictRowText({ id: "c1", producer: "host", state: "met", label: "host receipt", receipt: { handle: "h", outcome: "pass" } }), "c1 · Met · Host receipt · receipt pass");
  assert.equal(verdictRowText({ id: "c2", producer: "owner", state: "pending-owner", label: "waiting for you" }), "c2 · Waiting for you");
  assert.equal(verdictRowText({ id: "c3", producer: "evaluator", state: "inconclusive", label: "agent assessment" } satisfies VerdictItem), "c3 · Inconclusive · Agent assessment, provisional");
});

test("c0 and retired criteria cannot be edited, and the add control respects the record limits", () => {
  assert.equal(canEditCriterion(criterion({ id: "c0" })), false);
  assert.equal(canEditCriterion(criterion({ state: "retired" })), false);
  assert.equal(canEditCriterion(criterion()), true);
  const active = (count: number) => Array.from({ length: count }, (_, index) => criterion({ id: `c${index}` }));
  assert.equal(addState(record(active(7))), "can-add");
  assert.equal(addState(record(active(8))), "active-full");
  assert.equal(addState(record([...active(2), ...Array.from({ length: 62 }, (_, index) => criterion({ id: `r${index}`, state: "retired" }))])), "history-full");
  assert.equal(criteriaSummary(record([criterion(), criterion({ id: "c2", state: "retired" })])), "1 active · record version 3");
});

test("the upgrade toggle appears only for a version 1 record gaining a metric or a pin", () => {
  const pinned = criterion({ pinned: [{ path: "bench/cold.ts", blob: "a".repeat(40), mode: "100644" }] });
  assert.equal(editorNeedsPromotion(record([]), { kind: "add" }, emptyDraft("metric")), true);
  assert.equal(editorNeedsPromotion(record([]), { kind: "add" }, emptyDraft("judgement")), false);
  assert.equal(editorNeedsPromotion(record([], 2), { kind: "add" }, emptyDraft("metric")), false);
  const edit = { kind: "edit" as const, criterion: pinned, version: 3 };
  assert.equal(editorNeedsPromotion(record([pinned]), edit, { ...emptyDraft("artifact"), pins: "bench/cold.ts" }), false);
  assert.equal(editorNeedsPromotion(record([pinned]), edit, { ...emptyDraft("artifact"), pins: "bench/cold.ts", repin: true }), true);
  assert.equal(editorNeedsPromotion(record([pinned]), edit, { ...emptyDraft("artifact"), pins: "" }), false);
});

test("checkout changes clear pinned criteria and consent while retries keep the original checkout", () => {
  const pinned = { ...emptyDraft("metric"), pins: "bench/cold.ts" };
  const draft = { projectId: "a", criteria: [pinned], promote: true, linearIssueId: "ISSUE-1" };
  const pending = Object.freeze({ projectId: "a", promote: true, requestId: "first" });
  assert.equal(draftForCheckout(draft, "a"), draft);
  assert.equal(draftForCheckout(draft, "b", pending), draft);
  assert.equal(draftForCheckout(draft, undefined, pending), draft);
  for (const id of ["b", undefined]) {
    const next = draftForCheckout(draft, id);
    assert.deepEqual(next, { projectId: id, criteria: [], promote: false, linearIssueId: "" });
    assert.deepEqual(draftForCheckout(next, "a").criteria, []);
  }
  assert.equal(draft.criteria[0].pins, "bench/cold.ts");
  assert.equal(draft.promote, true);
});

test("a poll keeps the edited checkout or leaves the goal without a submit target until the owner selects one", () => {
  const edited = { projectId: "a", fixed: true, criteria: [emptyDraft("metric")], promote: true, linearIssueId: "ISSUE-1" };
  const both = new Set(["a", "b"]);
  assert.equal(polledCheckout(edited, "b", both), edited);
  assert.equal(polledCheckout(edited, "b", new Set(["b"]), { projectId: "a" }), edited);
  for (const fallback of ["b", undefined]) {
    const missing = polledCheckout(edited, fallback, new Set(["b"]));
    assert.equal(missing.projectId, undefined);
    assert.deepEqual(missing.criteria, []);
    assert.equal(missing.promote, false);
    assert.equal(missing.linearIssueId, "");
    assert.equal(polledCheckout(missing, "b", both).projectId, undefined);
    assert.equal(polledCheckout(missing, "a", both).projectId, undefined);
    const selected = { ...draftForCheckout(missing, "b"), fixed: true };
    assert.equal(polledCheckout(selected, "a", both).projectId, "b");
  }
});

test("numeric validation rejects separators and malformed counts without changing their meaning", () => {
  const metric = { ...emptyDraft("metric"), target: "0,5" };
  assert.match(criterionNumberError(metric)!, /decimal point/);
  assert.match(criterionNumberError({ ...metric, direction: "between", low: "0,5", target: "1" })!, /decimal point/);
  assert.match(criterionNumberError({ ...metric, target: "-1.5e3 ms" })!, /unit/);
  assert.equal(criterionNumberError({ ...metric, target: "-1.5e3" }), undefined);
  assert.equal(criterionNumberError({ ...metric, target: "0.5" }), undefined);
  const artifact = { ...emptyDraft("artifact"), artifactCount: "/passed", countMin: "0" };
  assert.equal(criterionNumberError(artifact), undefined);
  for (const value of ["1.5", "1,5", "1 5", "-1", "1e2", "0x10", "1000000.5"]) {
    assert.match(criterionNumberError({ ...artifact, countMin: value })!, /digits/);
    assert.match(criterionNumberError({ ...artifact, countMax: value })!, /digits/);
    assert.ok(Number.isNaN(limitNumber(value)));
  }
});

const goal = (overrides: Partial<ProductGoal> = {}): ProductGoal => ({
  id: "g1", projectId: "p1", title: "Goal", objective: "Do it", successCriteria: "Done", nonGoals: [], allowedPaths: ["."], evidence: [],
  maxRuns: 3, maxMinutes: 60, maxMembers: 24, parallelism: 2, revision: 1, status: "running", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  deadlineAt: "2026-01-01T01:00:00.000Z", lineup: {} as ProductGoal["lineup"], activeTeamId: "t1", cycles: [], memberCount: 3, steering: [], events: [], outcomes: [], ...overrides,
});

test("time extension follows the host's rule: live goals, or a goal stopped by its deadline", () => {
  for (const status of ["running", "needs-input", "paused"] as const) assert.equal(goalExtendable(goal({ status })), true, status);
  assert.equal(goalExtendable(goal({ status: "limit-reached", stopReason: "deadline", activeTeamId: undefined })), true);
  assert.equal(goalExtendable(goal({ status: "limit-reached", stopReason: "member-limit", activeTeamId: undefined })), false);
  assert.equal(goalExtendable(goal({ status: "blocked" })), false);
  assert.equal(goalExtendable(goal({ standing: { shape: "objective", cadenceMinutes: 60 }, activeTeamId: undefined })), false);
  assert.equal(goalExtendable(goal({ standing: { shape: "objective", cadenceMinutes: 60 } })), true);
  assert.equal(goalControls(goal(), "owner", true).extend, true);
  assert.equal(goalControls(goal(), "controller", true).extend, false);
  assert.equal(goalControls(goal(), "owner", false).extend, false);
  assert.equal(goalControls(goal({ status: "limit-reached", stopReason: "deadline", activeTeamId: undefined }), "owner", true).extend, true);
});

test("raising the time limit lifts a lower total ceiling and leaves a higher one", () => {
  const limits = { maxRuns: "3", maxMinutes: "60", extendMinutes: "0", maxTotalMinutes: "60", maxMembers: "24" };
  assert.deepEqual(raiseCeiling(limits, "maxMinutes", "90.5"), { ...limits, maxMinutes: "90.5" });
  assert.equal(raiseCeiling(limits, "maxMinutes", "90").maxTotalMinutes, "90");
  assert.equal(raiseCeiling({ ...limits, maxTotalMinutes: "120" }, "maxMinutes", "90").maxTotalMinutes, "120");
  assert.equal(raiseCeiling(limits, "maxMinutes", "").maxTotalMinutes, "60");
  assert.equal(raiseCeiling(limits, "extendMinutes", "30").maxTotalMinutes, "60");
  assert.deepEqual(LIMITS.map(limit => limit.key), ["maxRuns", "maxMinutes", "extendMinutes", "maxTotalMinutes", "maxMembers"]);
});

test("reopening a goal cannot duplicate or discard a correction during delivery", () => {
  const key = "machine/goal";
  const body: CorrectionRequest = { requestId: "first", version: 3, ops: [{ op: "criterion.retire", id: "c1" }], done: "Retired." };
  const start = criteriaCorrections.read(key);
  assert.equal(criteriaCorrections.begin(key, start, body), true);
  const reopened = criteriaCorrections.read(key);
  assert.equal(reopened.inFlightId, body.requestId);
  assert.equal(criteriaCorrections.begin(key, reopened, body), false);
  assert.equal(criteriaCorrections.discard(key, reopened), false);
  criteriaCorrections.fail(key, body.requestId, "Unconfirmed", false);
  const uncertain = criteriaCorrections.read(key);
  assert.equal(uncertain.inFlightId, undefined);
  assert.equal(uncertain.pending, body);
  assert.equal(criteriaCorrections.begin(key, uncertain, { ...body, version: 4 }), false);
  assert.equal(criteriaCorrections.begin(key, uncertain, body), true);
  assert.equal(criteriaCorrections.discard(key, uncertain), false);
  criteriaCorrections.fail(key, body.requestId, "Unconfirmed", false);
  assert.equal(criteriaCorrections.discard(key, uncertain), false);
  assert.equal(criteriaCorrections.discard(key, criteriaCorrections.read(key)), true);
  assert.equal(criteriaCorrections.begin(key, uncertain, body), false);
  const second = { ...body, requestId: "second" };
  assert.equal(criteriaCorrections.begin(key, criteriaCorrections.read(key), second), true);
  assert.equal(criteriaCorrections.complete(key, body.requestId, "Late", record([])), false);
  assert.equal(criteriaCorrections.complete(key, second.requestId, "Recorded", record([])), true);
  assert.equal(criteriaCorrections.begin(key, start, body), false);
  assert.equal(criteriaCorrections.read(key).pending, undefined);
});

test("only a successful correction publishes the host record to a reopened panel", t => {
  const key = "machine/refresh";
  const request: CorrectionRequest = { requestId: "one", version: 3, ops: [{ op: "criterion.retire", id: "c1" }], done: "Retired." };
  const updates: GoalRecordView[] = [];
  const view = { ...record([criterion({ state: "retired" })]), version: 4, latestVersion: 4 };
  assert.equal(criteriaCorrections.begin(key, criteriaCorrections.read(key), request), true);
  t.after(criteriaCorrections.subscribe(key, next => { if (next) updates.push(next); }));
  assert.equal(criteriaCorrections.complete(key, "one", "Recorded", view), true);
  assert.deepEqual(updates, [view]);
  const next = { ...request, version: 4, requestId: "two" };
  assert.equal(criteriaCorrections.begin(key, criteriaCorrections.read(key), next), true);
  assert.equal(criteriaCorrections.complete(key, "one", "Late", view), false);
  criteriaCorrections.fail(key, "two", "Lost", false);
  assert.equal(criteriaCorrections.discard(key, criteriaCorrections.read(key)), true);
  assert.deepEqual(updates, [view]);
});

test("record reads share a GET and defer a newer version until it settles while visible", async () => {
  const read = goalReader<GoalRecordView>();
  let visible = false;
  let calls = 0;
  let finish!: (view: GoalRecordView) => void;
  const initial = new Promise<GoalRecordView>(resolve => { finish = resolve; });
  const load = async () => ++calls === 1 ? initial : { ...record([]), version: 4, latestVersion: 4 };
  const refresh = (version: string) => read("machine", "goal", () => visible, load, version);
  await refresh("old");
  assert.equal(calls, 0);
  visible = true;
  const first = refresh("old");
  const duplicate = refresh("old");
  const newer = refresh("new");
  const again = refresh("new");
  assert.equal(calls, 1);
  finish(record([]));
  const views = await Promise.all([first, duplicate, newer, again]);
  assert.deepEqual(views.map(view => view?.version), [3, 3, 4, 4]);
  assert.equal(calls, 2);
  const last = refresh("new");
  const deferred = refresh("later");
  visible = false;
  await Promise.all([last, deferred]);
  assert.equal(calls, 3);
});
