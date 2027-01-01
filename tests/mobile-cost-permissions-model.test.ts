import test, { type TestContext } from "node:test";
import * as nodeModule from "node:module";
import assert from "node:assert/strict";
import { buildRepairMetricsViewModel, type RepairLoopReport } from "@infinite/attention/repair-metrics";
import { RATING_UNAVAILABLE, ratingConfirmed, ratingFailure, ratingRequest, ratingTarget, type RatingRequest } from "../apps/mobile/src/features/cost/model.ts";
import { refusedRepairLoad, repairCostSub, repairFoot, repairHeading, repairOverhead, sampleLines, unmeasuredNotice } from "../apps/mobile/src/features/cost/repair-model.ts";
import {
  aboveUsualRate, allVerdicts, decisionFlags, decisionRows, filtered, flagSummary, learnWorkspaces, logPath, NO_FILTERS, rateBreakdown, refusedStatus, STATUS_UNAVAILABLE, toggleFilter, workspaceChoices,
} from "../apps/mobile/src/features/permissions/filters.ts";

const failure = (status: number, code?: string, message = "") => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

test("only the two relay refusals replace the host's rating error", () => {
  assert.equal(ratingFailure(failure(403, "remote-endpoint-denied", "This endpoint is unavailable through remote machine access")), RATING_UNAVAILABLE);
  assert.equal(ratingFailure(failure(404, "route-not-found", "Endpoint not found")), RATING_UNAVAILABLE);
  for (const [status, code, message] of [
    [403, "forbidden", "Permission denied."],
    [403, "route-not-found", "The host refused this request."],
    [404, "remote-endpoint-denied", "The endpoint changed."],
    [404, undefined, "Not found"],
    [404, "task-not-found", "The team task was not found."],
    [409, "mission-managed", "Run by its mission coordinator."],
    [500, "write-error", "Could not save your rating."],
    [0, undefined, "The host did not respond. Input delivery may be uncertain."],
  ] as const) assert.equal(ratingFailure(failure(status, code, message)), message);
  assert.match(ratingFailure(new Error("")), /did not confirm/);
});

test("retrying a score reuses the request ID and changing the score starts a new request", () => {
  const first = { baseline: "original", request: ratingRequest(undefined, "original", 2, 4, () => "first") };
  assert.deepEqual(ratingRequest(first, "original", 2, 4, () => "retry"), { requestId: "first", score: 4, expectedRevision: 2 });
  assert.deepEqual(ratingRequest(first, "original", 2, 5, () => "changed"), { requestId: "changed", score: 5, expectedRevision: 2 });
  assert.deepEqual(ratingRequest(first, "updated", 2, 4, () => "new"), { requestId: "new", score: 4, expectedRevision: 2 });
  assert.deepEqual(ratingRequest(first, "original", undefined, 4, () => "older host"), first.request);
});

const receipt = { id: "build", revision: 2, ownerRating: { score: 4, at: "2026-12-18T12:00:00.000Z" } };

test("a rating requires a task revision and a receipt for that task, revision and score", () => {
  const task = { id: "build", revision: 2 };
  assert.equal(ratingTarget("machine", "team", { id: "build" }), null);
  const target = ratingTarget("machine", "team", task)!;
  assert.notEqual(target.key, ratingTarget("other", "team", task)?.key);
  assert.notEqual(target.key, ratingTarget("machine", "other", task)?.key);
  const request = ratingRequest(undefined, target.baseline, target.revision, 4, () => "request");
  assert.equal(ratingConfirmed(target, request, { ...receipt, revision: 1 }), false);
  assert.equal(ratingConfirmed(target, request, { ...receipt, id: "test" }), false);
  assert.equal(ratingConfirmed(target, request, { ...receipt, ownerRating: { score: 3 } }), false);
  assert.equal(ratingConfirmed(target, request, task), false);
  assert.equal(ratingConfirmed(target, request, receipt), true);
});

function ratingHarness(t: TestContext, team: string) {
  if (typeof nodeModule.registerHooks !== "function") { t.skip("module.registerHooks requires Node 22.15+"); return; }
  const hooks = nodeModule.registerHooks({
    resolve(specifier, context, next) {
      const fixture = specifier === "react" ? "mobile-focus-native" : specifier === "expo-crypto" ? "mobile-native"
        : specifier === "../../api/client" || specifier === "../../api/usePoll" ? "mobile-mission-steer-stubs" : null;
      if (fixture) return { url: new URL(`./fixtures/${fixture}.ts`, import.meta.url).href, shortCircuit: true };
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const require = nodeModule.createRequire(import.meta.url);
  const { renderHook } = require("./fixtures/mobile-focus-native.ts") as typeof import("./fixtures/mobile-focus-native.ts");
  const { setRunRequestApiHandler } = require("./fixtures/mobile-mission-steer-stubs.ts") as typeof import("./fixtures/mobile-mission-steer-stubs.ts");
  const { useTaskRating, observeRating } = require("../apps/mobile/src/features/cost/useCost.ts") as typeof import("../apps/mobile/src/features/cost/useCost.ts");
  let recorded = 0;
  const mount = (sendRevision = true) => renderHook(() => useTaskRating({ id: "machine", url: "", token: "" }, team, sendRevision, () => { recorded++; }));
  return { mount, observeRating, setRunRequestApiHandler, recorded: () => recorded };
}

test("after a lost response the phone retries across remounts and starts a new request for a replacement task", async t => {
  const harness = ratingHarness(t, "team");
  if (!harness) return;
  const { mount, setRunRequestApiHandler, recorded } = harness;
  const requests: RatingRequest[] = [];
  setRunRequestApiHandler(async body => {
    requests.push(body as RatingRequest);
    if (requests.length <= 2) throw new Error("Connection lost");
    return requests.length === 3 ? receipt : { ...receipt, revision: 3 };
  });
  const original = { id: "build", revision: 1 };
  const replacement = { id: "build", revision: 2 };
  const first = mount();
  await first.read().forTask(original, true).onRate(4);
  first.unmount();
  const second = mount();
  t.after(second.unmount);
  await second.read().forTask(original, true).onRate(4);
  assert.ok(requests[0]?.requestId);
  assert.deepEqual(requests[1], requests[0]);
  await second.read().forTask(replacement, true).onRate(4);
  assert.notEqual(requests[2]?.requestId, requests[0]?.requestId);
  assert.deepEqual(requests.map(request => request.expectedRevision), [1, 1, 2]);
  assert.equal(recorded(), 1);
  await second.read().forTask(replacement, true).onRate(4);
  assert.notEqual(requests[3]?.requestId, requests[2]?.requestId);
  assert.equal(recorded(), 1);
  assert.match(second.read().forTask(replacement, true).error, /did not confirm/);
  assert.equal(second.read().forTask({ id: "build", revision: 3 }, true).error, "");
});

test("a rating of a replaced task shows the host's message, and an older host gets no revision", async t => {
  const harness = ratingHarness(t, "replaced");
  if (!harness) return;
  const message = "The task changed. Refresh the team before rating it.", requests: RatingRequest[] = [];
  harness.setRunRequestApiHandler(async body => { requests.push(body as RatingRequest); throw failure(409, "stale-task-revision", message); });
  const task = { id: "build", revision: 2 };
  for (const sendRevision of [true, false]) {
    const hook = harness.mount(sendRevision);
    await hook.read().forTask(task, true).onRate(4);
    assert.equal(hook.read().forTask(task, true).error, message);
    hook.unmount();
  }
  assert.deepEqual(requests.map(request => request.expectedRevision), [2, undefined]);
  assert.equal(harness.recorded(), 0);
});

test("an unconfirmed rating is sent again unchanged after a host update, and a clear refusal starts a new request", async t => {
  const harness = ratingHarness(t, "updated");
  if (!harness) return;
  const requests: RatingRequest[] = [], task = { id: "build", revision: 2 };
  const answers = [new Error("Connection lost"), failure(403, "remote-endpoint-denied"), failure(400, "task-revision-required", "Update the app."), failure(400, "invalid-request"), null];
  harness.setRunRequestApiHandler(async body => {
    const answer = answers[requests.push(body as RatingRequest) - 1];
    if (answer) throw answer;
    return receipt;
  });
  for (const sendRevision of [false, true, true, true, false]) {
    const hook = harness.mount(sendRevision);
    await hook.read().forTask(task, true).onRate(4);
    hook.unmount();
  }
  assert.deepEqual(requests.slice(1, 3), [requests[0], requests[0]], "a refused retry leaves the first attempt unconfirmed");
  assert.deepEqual(requests.map(request => request.expectedRevision), [undefined, undefined, undefined, 2, undefined]);
  assert.equal(new Set(requests.map(request => request.requestId)).size, 3);
  assert.equal(harness.recorded(), 1);
});

test("a new host score or timestamp ends an uncertain rating retry across remounts", async t => {
  const harness = ratingHarness(t, "baseline");
  if (!harness) return;
  const requests: RatingRequest[] = [];
  harness.setRunRequestApiHandler(async body => {
    requests.push(body as RatingRequest);
    throw new Error("Connection lost");
  });
  const first = harness.mount();
  const task = { id: "build", revision: 2 };
  await first.read().forTask(task, true).onRate(4);
  first.unmount();
  const second = harness.mount();
  t.after(second.unmount);
  const changed = { ...task, ownerRating: { score: 2 as const, at: "2026-12-18T12:01:00.000Z" } };
  await second.read().forTask(changed, true).onRate(4);
  assert.notEqual(requests[1].requestId, requests[0].requestId);
  await second.read().forTask(changed, true).onRate(4);
  assert.deepEqual(requests[2], requests[1]);
  const newer = { ...task, ownerRating: { score: 2 as const, at: "2026-12-18T12:02:00.000Z" } };
  await second.read().forTask(newer, true).onRate(4);
  assert.notEqual(requests[3].requestId, requests[2].requestId);
  const recorded = { ...task, ownerRating: { ...receipt.ownerRating, score: 4 as const } };
  assert.equal(second.read().forTask(recorded, false).freshTarget, null);
  const target = second.read().forTask(recorded, true).freshTarget!;
  harness.observeRating(target.key, target.baseline);
  assert.equal(second.read().forTask(recorded, true).error, "");
  await second.read().forTask(newer, true).onRate(4);
  assert.notEqual(requests[4].requestId, requests[3].requestId);
});

test("an unsettled rating locks the same target across taps and remounts until the POST settles", async t => {
  const harness = ratingHarness(t, "unsettled");
  if (!harness) return;
  let finish!: (value: typeof receipt) => void;
  const delivery = new Promise<typeof receipt>(resolve => { finish = resolve; });
  const requests: RatingRequest[] = [];
  harness.setRunRequestApiHandler(async body => {
    requests.push(body as RatingRequest);
    return delivery;
  });
  const task = { id: "build", revision: 2 };
  const first = harness.mount();
  const tap = first.read().forTask(task, true).onRate;
  const sending = tap(4);
  const duplicate = tap(2);
  first.unmount();
  const second = harness.mount();
  t.after(second.unmount);
  const reopened = second.read().forTask(task, true);
  assert.equal(reopened.busy, true);
  assert.equal(reopened.disabled, true);
  assert.equal(second.read().forTask({ ...task, revision: 3 }, true).disabled, false);
  const blocked = reopened.onRate(2);
  assert.equal(requests.length, 1);
  finish(receipt);
  await Promise.all([sending, duplicate, blocked]);
  assert.equal(harness.recorded(), 0);
  assert.equal(second.read().forTask(task, true).busy, false);
  await second.read().forTask(task, true).onRate(4);
  assert.notEqual(requests[1].requestId, requests[0].requestId);
  assert.equal(harness.recorded(), 1);
});

const report = (overrides: Partial<RepairLoopReport["totals"]> = {}, loops: RepairLoopReport["loops"] = []): RepairLoopReport => ({
  windowDays: 30,
  totals: {
    runsExamined: 1, eventCoverage: "complete", incompleteRuns: 0, loopsTotal: loops.length, resolved: 0, unresolved: 0, inProgress: 0,
    byCause: { review: 0, check: 0, delivery: 0 }, coldReplacements: 0, failedResumes: 1, measuredLoops: 0, unmeasuredLoops: 0, unfinishedLoops: 0,
    unmeasuredMembers: 0, medianMinutes: null, p90Minutes: null, medianTokens: null, medianUsd: null, ...overrides,
  },
  loops,
});
const loop = (overrides: Partial<RepairLoopReport["loops"][number]> = {}): RepairLoopReport["loops"][number] => ({
  runId: "abcdef1234567890", projectId: "proj-alpha", revision: 2, cause: "review", outcome: "resolved", rounds: 2, attempts: 3,
  coldReplacements: 0, failedResumes: 0, startedAt: "2026-12-01T10:00:00.000Z", durationMs: 870_000, measured: true, tokens: 45_200, usd: 0.42, ...overrides,
});

test("repair-loop refusals become a calm note and other failures stay failures", () => {
  assert.deepEqual(refusedRepairLoad(failure(403, "remote-endpoint-denied")), { kind: "refused", error: { kind: "unsupported", status: 403, message: "Repair-loop metrics are not available on this host." } });
  assert.equal(refusedRepairLoad(failure(404))?.kind, "refused");
  assert.equal(refusedRepairLoad(failure(503))?.kind, "refused");
  assert.equal(refusedRepairLoad(failure(500)), null);
  assert.equal(refusedRepairLoad(failure(403, "forbidden")), null);
});

test("repair-loop phone text keeps unmeasured work out of $0 and names every loop field", () => {
  assert.equal(repairHeading(null, 30, "proj-alpha"), "last 30 days · project");
  assert.equal(repairHeading(report(), 30), "last 30 days · 1 run examined");
  const vm = buildRepairMetricsViewModel(report({ loopsTotal: 4, measuredLoops: 1, unmeasuredLoops: 2, unmeasuredMembers: 1, unfinishedLoops: 1, medianTokens: 45_200, medianUsd: 0.42 }));
  assert.equal(unmeasuredNotice(vm), "Token and USD medians exclude 2 of 4 loops with incomplete pricing (1 unmeasured member).");
  assert.equal(unmeasuredNotice(buildRepairMetricsViewModel(report({ unmeasuredMembers: 2 }))), "2 unmeasured members across these runs lack complete pricing and are never counted as $0.");
  assert.equal(unmeasuredNotice(buildRepairMetricsViewModel(report())), null);
  assert.equal(repairCostSub(vm), "45.2K median tokens · 2 unmeasured · 1 unfinished");
  assert.equal(repairCostSub(buildRepairMetricsViewModel(report())), "Unmeasured tokens");
  assert.equal(repairOverhead(vm), "0 cold · 1 failed resume");
  assert.equal(repairFoot(vm), "1 measured · 2 unmeasured · 1 unfinished. Unmeasured work never counts as $0.");

  const samples = buildRepairMetricsViewModel(report({}, [loop({ failedCommit: "1234567890", passingCommit: "abcdef0000", coldReplacements: 1, failedResumes: 2 }), loop({ runId: "fedcba9876543210" })])).samples;
  assert.deepEqual(sampleLines(samples[0]!, true), { title: "abcdef12 · r2", work: "Review · 2 rounds · 3 attempts · 1 cold · 2 failed resumes · 14.5 min", place: "proj-alpha · 1234567 -> abcdef0" });
  assert.deepEqual(sampleLines(samples[1]!, false), { title: "fedcba98 · r2", work: "Review · 2 rounds · 3 attempts · 14.5 min", place: "2026-12-01" });
});

test("permission filters build the permission log query", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");
  assert.equal(logPath(NO_FILTERS, undefined, now), "/permissions/log");
  const both = toggleFilter(toggleFilter(NO_FILTERS, "rejected"), "raised");
  assert.equal(logPath({ ...both, workspace: "ws 1/a", since: "24h" }, "cursor 2", now),
    "/permissions/log?rejected=1&raised=1&workspace=ws%201%2Fa&since=2026-12-17T12%3A00%3A00.000Z&before=cursor%202");
  assert.equal(logPath({ ...NO_FILTERS, since: "1h" }, undefined, now), "/permissions/log?since=2026-12-18T11%3A00%3A00.000Z");
  assert.equal(logPath({ ...NO_FILTERS, since: "7d" }, undefined, now), "/permissions/log?since=2026-12-11T12%3A00%3A00.000Z");
  assert.deepEqual(allVerdicts({ ...both, workspace: "ws-1", since: "1h" }), { rejected: false, raised: false, workspace: "ws-1", since: "1h" });
  assert.equal(filtered(NO_FILTERS), false);
  assert.equal(filtered({ ...NO_FILTERS, since: "7d" }), true);
  assert.equal(filtered({ ...NO_FILTERS, workspace: "ws-1" }), true);
});

test("a refresh drops expired older decisions and keeps the latest copy at the time boundary", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");
  const latest = { id: "a", at: "2026-12-18T11:30:00.000Z", marked: true };
  const boundary = { id: "b", at: "2026-12-18T11:00:00.000Z", marked: false };
  const expired = { id: "c", at: "2026-12-18T10:59:59.999Z", marked: false };
  const older = [{ ...latest, marked: false }, boundary, expired];
  assert.deepEqual(decisionRows([latest], older, "1h", now), [latest, boundary]);
  assert.deepEqual(decisionRows([latest], older, "", now), [latest, boundary, expired]);
});

test("the workspace picker keeps every workspace it has seen, prefers host names, and keeps the selection", () => {
  const seen = learnWorkspaces([], [{ workspaceId: "ws-2", workspaceName: "Beta" }, { workspaceId: "ws-2", workspaceName: "Beta" }, { workspaceId: "ws-9" }]);
  assert.deepEqual(seen, [{ workspaceId: "ws-2", name: "Beta" }, { workspaceId: "ws-9", name: "ws-9" }]);
  assert.equal(learnWorkspaces(seen, [{ workspaceId: "ws-2", workspaceName: "Beta" }]), seen);
  assert.deepEqual(workspaceChoices([{ workspaceId: "ws-2", name: "Beta host" }, { workspaceId: "ws-1", name: "Alpha" }], seen, "ws-7").map(item => `${item.workspaceId}=${item.name}`),
    ["ws-1=Alpha", "ws-2=Beta host", "ws-7=ws-7", "ws-9=ws-9"]);
  assert.deepEqual(workspaceChoices(undefined, [], ""), []);
});

test("permission status refusals and rate text use the expected wording", () => {
  assert.deepEqual(refusedStatus(failure(403, "remote-endpoint-denied")), { kind: "refused", message: STATUS_UNAVAILABLE });
  assert.deepEqual(refusedStatus(failure(404)), { kind: "refused", message: STATUS_UNAVAILABLE });
  assert.deepEqual(refusedStatus(failure(503)), { kind: "refused", message: "Permission delegation is unavailable on this host." });
  assert.equal(refusedStatus(failure(500)), null);
  assert.equal(refusedStatus(new Error("offline")), null);
  assert.equal(rateBreakdown({ decisions: 7, byVerdict: { allow: 4, reject: 2, owner: 1 }, replays: 0, medianDecisionMs: null }), "4 allowed · 2 rejected · 1 sent to you");
  assert.equal(rateBreakdown({ decisions: 7, byVerdict: { allow: 4, reject: 2, owner: 1 }, replays: 3, medianDecisionMs: null }), "4 allowed · 2 rejected · 1 sent to you · 3 replayed");
  assert.equal(flagSummary(null), "The rate check is unavailable.");
  assert.equal(flagSummary([]), "No session is above its workspace's usual rate.");
  assert.equal(flagSummary([{ sessionId: "s", workspaceId: "w", lastHour: 70, baselineMedian: 3, threshold: 20 }]), "");
});

test("the newest successful rate snapshot drives badges and the summary even when responses arrive out of order", () => {
  const flags = [{ sessionId: "s", workspaceId: "w", lastHour: 70, baselineMedian: 3, threshold: 20 }];
  const entry = { sessionId: "s", workspaceId: "w" };
  const status = decisionFlags(null, 1, []);
  const log = decisionFlags(status, 3, flags);
  const delayed = decisionFlags(log, 2, []);
  assert.equal(aboveUsualRate(delayed?.flags, entry), true);
  assert.equal(aboveUsualRate(delayed?.flags, { ...entry, workspaceId: "other" }), false);
  assert.equal(flagSummary(delayed?.flags), "");
  const unavailable = decisionFlags(delayed, 4, null);
  assert.equal(aboveUsualRate(unavailable?.flags, entry), false);
  assert.equal(flagSummary(unavailable?.flags), "The rate check is unavailable.");
  const clear = decisionFlags(unavailable, 5, []);
  assert.equal(aboveUsualRate(clear?.flags, entry), false);
  assert.equal(flagSummary(decisionFlags(clear, 6, undefined)?.flags), "No session is above its workspace's usual rate.");
  assert.equal(flagSummary(decisionFlags(null, 1, undefined)?.flags), "");
});
