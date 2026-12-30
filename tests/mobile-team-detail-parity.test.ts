import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  compactAssignments, finalEvidenceOf, isAwaitingExitMember, recordedLabel, resolveMissionChild, subtaskMetaLine, unlinkedChildText, workerTone,
} from "../apps/mobile/src/features/board/mission-subtask-model.ts";
import { linearCheckedLine, linearIssueDescription, linearIssueLink } from "../apps/mobile/src/features/teams/linear-model.ts";
import { readUsageRollup, usageFigure, usageProvenance, usageRollupLines, type UsageTotalsView } from "../apps/mobile/src/features/teams/usage-model.ts";
import type { MissionProgressMember, MissionProgressSnapshot, MissionSubtask } from "../apps/mobile/src/api/client.ts";
import type { LinearTracking } from "../apps/mobile/src/features/teams/model.ts";
import { searchAttempts, type SearchRecord } from "@infinite/attention";
import { searchStateSchema } from "../packages/host/src/search-engine.js";
import { teamLineupSchema } from "../packages/host/src/team-types.js";
import { MissionProgressService, projectMissionChild } from "../packages/host/src/mission-progress.js";
import type { TeamRun } from "../packages/host/src/team-types.js";

const totals = (cost: number, messages: number, pricing: Partial<UsageTotalsView["pricing"]> = {}): UsageTotalsView => ({
  cost, messages, pricing: { configured: 0, provider: 0, unknown: 0, ...pricing },
});

test("usage figures say when a price is partial or missing", () => {
  assert.deepEqual(usageFigure(totals(1.5, 4, { configured: 4 })), { text: "$1.50", atLeast: false, unpriced: false, provenance: "4 steps (4 configured price)" });
  assert.equal(usageFigure(totals(1.5, 4, { configured: 3, unknown: 1 })).atLeast, true);
  assert.deepEqual(usageFigure(totals(0, 3, { unknown: 3 })), { text: "No price available", atLeast: false, unpriced: true, provenance: "3 steps · 3 steps unpriced" });
  assert.equal(usageProvenance(totals(0.2, 1, { provider: 1, catalog: 0 })), "1 step (1 reported by OpenCode)");
  assert.equal(usageProvenance(totals(0.2, 3, { catalog: 2, configured: 1 })), "3 steps (1 configured price, 2 catalog price)");
});

test("a team rollup hides the total when only unmeasured members ran and lists providers before profiles", () => {
  const empty = { total: totals(0, 0), byProfile: {}, byProvider: {}, unmeasuredMembers: 2 };
  const lines = usageRollupLines(empty, name => name);
  assert.equal(lines.figure, null);
  assert.equal(lines.missing, "Unmeasured");
  assert.match(lines.unmeasured ?? "", /^2 members unmeasured\./);
  const mixed = usageRollupLines({
    total: totals(3, 6, { configured: 6 }), unmeasuredMembers: 0,
    byProvider: { opencode: totals(3, 6, { configured: 6 }), codex: undefined },
    byProfile: { fast: totals(1, 2, { configured: 2 }), strong: totals(2, 4, { configured: 4 }) },
  }, name => name === "opencode" ? "OpenCode" : name);
  assert.equal(mixed.figure?.text, "$3.00");
  assert.equal(mixed.unmeasured, null);
  assert.deepEqual(mixed.rows.map(row => row.label), ["OpenCode", "Profile fast", "Profile strong"]);
});

test("the phone distinguishes incomplete measurement, unavailable usage and missing prices", () => {
  const priced = totals(2, 2, { configured: 2 });
  const read = (fields: Record<string, unknown>) => {
    const rollup = readUsageRollup({ total: priced, unmeasuredMembers: 0, byProvider: { opencode: priced }, ...fields });
    assert.ok(rollup);
    return usageRollupLines(rollup, name => name);
  };
  assert.equal(read({}).figure?.atLeast, false);
  const partial = read({ partialMembers: 1 });
  assert.equal(partial.figure?.atLeast, true);
  assert.equal(read({ partialMembers: 1, total: totals(0.0012, 1, { configured: 1 }) }).figure?.text, "$0.0012");
  assert.equal(partial.rows[0]?.figure.atLeast, true);
  assert.match(partial.unmeasured ?? "", /1 member partially measured/);
  assert.equal(read({ unmeasuredMembers: 1 }).figure?.atLeast, true);
  const mixed = read({ unavailable: true, unmeasuredMembers: 1 });
  assert.equal(mixed.figure?.atLeast, true);
  assert.match(mixed.unmeasured ?? "", /unavailable/);
  const unavailable = read({ total: totals(0, 0), byProvider: {}, unmeasuredMembers: 1, unavailable: true });
  assert.equal(unavailable.figure, null);
  assert.equal(unavailable.missing, "Usage unavailable");
  const unpriced = read({ total: totals(0, 2, { unknown: 2 }), partialMembers: 1 });
  assert.equal(unpriced.figure?.text, "No price available");
  assert.equal(unpriced.figure?.atLeast, false);
});

test("a malformed usage payload renders nothing instead of a wrong figure", () => {
  assert.equal(readUsageRollup(undefined), undefined);
  assert.equal(readUsageRollup({ total: { cost: "1" }, unmeasuredMembers: 0 }), undefined);
  const parsed = readUsageRollup({ total: totals(1, 1), unmeasuredMembers: 0, byProfile: { good: totals(1, 1), bad: { cost: 1 } }, byProvider: null });
  assert.deepEqual(Object.keys(parsed?.byProfile ?? {}), ["good"]);
  assert.deepEqual(parsed?.byProvider, {});
});

const tracking = (issue: Record<string, unknown> | undefined, extra: Partial<LinearTracking> = {}) =>
  ({ status: "synced", ...extra, ...(issue ? { issue: { identifier: "ENG-1", url: "https://linear.app/x/issue/ENG-1", title: "Title", state: { name: "In Progress" }, ...issue } } : {}) }) as LinearTracking;

test("the Linear description is plain text and absent when empty or not a string", () => {
  assert.equal(linearIssueDescription(tracking({ description: "  Line one\r\nLine two\u0007 <b>bold</b>  " })), "Line one\nLine two <b>bold</b>");
  assert.equal(linearIssueDescription(tracking({ description: null })), undefined);
  assert.equal(linearIssueDescription(tracking({ description: "   " })), undefined);
  assert.equal(linearIssueDescription(tracking({ description: { html: "<script>" } })), undefined);
  assert.equal(linearIssueDescription(tracking(undefined)), undefined);
});

test("the Linear link opens only plain https addresses", () => {
  assert.equal(linearIssueLink(tracking({})), "https://linear.app/x/issue/ENG-1");
  assert.equal(linearIssueLink(tracking({ url: "javascript:alert(1)" })), undefined);
  assert.equal(linearIssueLink(tracking({ url: "https://user:pass@linear.app/x" })), undefined);
  assert.equal(linearIssueLink(tracking({ url: "http://linear.app/x" })), undefined);
});

test("the Linear freshness line names cached data and missing checks", () => {
  assert.equal(linearCheckedLine(tracking({}, { checkedAt: "2026-12-01T00:00:00.000Z" }), false, () => "5m ago"), "Last checked 5m ago");
  assert.equal(linearCheckedLine(tracking({}, { checkedAt: "not a date" }), true, () => "x"), "No check recorded · showing cached host data");
});

const member = (overrides: Partial<MissionProgressMember> = {}): MissionProgressMember => ({
  runId: "run", memberId: "m", sessionId: "s", revision: 1, role: "implementer", recordedStatus: "running", workerStatus: "running", ...overrides,
});

test("subtask helpers describe assignments, workers, and plan facts", () => {
  assert.equal(recordedLabel(member({ recordedStatus: "reported" })), "reported, awaiting exit");
  assert.equal(recordedLabel(member({ recordedStatus: "reported", exitConfirmedAt: "2026-12-01T00:00:00.000Z" })), "reported");
  assert.equal(workerTone("starting"), "live");
  assert.equal(workerTone("recording-error"), "error");
  assert.equal(workerTone("unknown"), "attention");
  assert.equal(workerTone("not-sampled"), undefined);
  const subtask = { status: "running", size: "team", parallelism: 3, dependsOn: ["a"] } as const;
  assert.equal(subtaskMetaLine({ ...subtask, dependsOn: ["a"] }, "repo", id => id === "a" ? "First" : id), "repo · running · team · 3 parallel · after First");
  assert.equal(subtaskMetaLine({ status: "queued", size: "solo", parallelism: 1, dependsOn: [] }, "repo", id => id), "repo · queued · solo");
  assert.match(unlinkedChildText({ kind: "mismatched", reason: "Link differs." }), /^Link differs\. Entries and team navigation stay off/);
  const base = { id: "t", repoProjectId: "p", title: "T", objective: "o", size: "team", parallelism: 1, dependsOn: [], status: "done" } as MissionSubtask;
  assert.equal(finalEvidenceOf(base), undefined);
  assert.deepEqual(finalEvidenceOf({ ...base, finalEvidence: { reason: "Cancelled", headCommit: 5 } } as MissionSubtask), { reason: "Cancelled" });
});

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T { return values[Math.floor(random() * values.length)]!; }
const ROLES = ["implementer", "reviewer", "integrator", "project-manager"] as const;
const RECORDED = ["queued", "running", "waiting", "reported", "stopped", "unavailable"] as const;
const WORKERS = ["starting", "running", "exited", "unavailable", "recording-error", "unknown", "mismatched", "not-sampled"] as const;

function generatedMembers(random: () => number): MissionProgressMember[] {
  return Array.from({ length: Math.floor(random() * 9) }, (_, index) => member({
    memberId: `m${index}`, sessionId: `s${index}`, revision: 1 + Math.floor(random() * 3), role: pick(random, ROLES),
    ...(random() < 0.8 ? { taskId: pick(random, ["t1", "t2", "t3"]) } : {}),
    recordedStatus: pick(random, RECORDED), workerStatus: pick(random, WORKERS),
    ...(random() < 0.4 ? { exitConfirmedAt: "2026-12-01T00:00:00.000Z" } : {}),
  }));
}

const slotOf = (item: MissionProgressMember) => item.taskId === undefined ? undefined : `${item.role} ${item.taskId}`;
const exitRecorded = (item: MissionProgressMember) => item.recordedStatus === "stopped" || (item.recordedStatus === "reported" && Boolean(item.exitConfirmedAt));

function assignmentGroups(members: MissionProgressMember[]): string {
  const { active, finished } = compactAssignments(members);
  const groups = active.map(group => [group.member, ...group.priorAttempts].map(item => item.memberId).join("<"));
  return `${groups.join(" ")} | ${finished.map(item => item.memberId).join(" ")}`;
}

test("the phone assignment grouping lists every assignment once and links prior attempts to their replacement", () => {
  const seed = Number(process.env.SEED ?? 608);
  const random = prng(seed);
  for (let round = 0; round < 400; round += 1) {
    const members = generatedMembers(random);
    const phone = compactAssignments(members);
    const where = `seed ${seed} round ${round}`;
    const listed = [...phone.active.flatMap(group => [group.member, ...group.priorAttempts]), ...phone.finished];
    assert.deepEqual(listed.map(item => item.memberId).sort(), members.map(item => item.memberId).sort(), `every assignment appears once, ${where}`);
    const heads = phone.active.map(group => group.member);
    for (const group of phone.active) {
      assert.equal(exitRecorded(group.member), false, where);
      for (const prior of group.priorAttempts) {
        assert.equal(exitRecorded(prior), true, where);
        assert.notEqual(slotOf(prior), undefined, where);
        assert.equal(slotOf(prior), slotOf(group.member), `a prior attempt shares the role and task of its replacement, ${where}`);
      }
      const revisions = group.priorAttempts.map(item => item.revision);
      assert.deepEqual(revisions, [...revisions].sort((a, b) => a - b), where);
      if (!group.priorAttempts.length) continue;
      for (const other of heads.filter(item => item !== group.member && slotOf(item) === slotOf(group.member))) {
        assert.equal(isAwaitingExitMember(group.member) && !isAwaitingExitMember(other), false, `prior attempts attach to a worker that is not awaiting exit when one exists, ${where}`);
        if (isAwaitingExitMember(other) === isAwaitingExitMember(group.member)) assert.ok(other.revision <= group.member.revision, `prior attempts attach to the latest revision, ${where}`);
      }
    }
    for (const item of phone.finished) {
      assert.equal(exitRecorded(item), true, where);
      assert.equal(heads.some(head => slotOf(head) !== undefined && slotOf(head) === slotOf(item)), false, `a finished assignment with a live replacement is listed under it, ${where}`);
    }
  }
  const pinned = prng(608);
  const linked = Array.from({ length: 400 }, () => assignmentGroups(generatedMembers(pinned))).filter(groups => groups.includes("<"));
  assert.equal(linked.length, 67);
  assert.deepEqual(linked.slice(0, 24), [
    "m0 m1 m3<m2 m4 | ", "m1<m2 m3 m4 m5 m6 | m0", "m0 m1<m2 m3 m4 m5 m6 | ", "m0 m1 m2 m3<m6 m4<m5 | ", "m1<m0 m3 m4 m5 | m2",
    "m0<m5 m1 m2 m3 m6 | m4", "m1<m0 m2 m3 m4 m6 | m5", "m0 m1<m5 m2 m3<m6 m4 m7 | ", "m0<m4 m1 m3 | m2 m5 m6", "m1 m2<m0 m3 m4 | ",
    "m1 m2 m5<m0<m4 | m3", "m0<m1 | ", "m0<m2 m3 m4<m1 m5 m6 | ", "m1<m6 m2 m3 m7 | m0 m4 m5", "m1 m2<m0 m3 | ",
    "m2 m3 m4 m5<m0 m6 m7 | m1", "m0 m2 m3 m4<m1 | m5", "m0 m1 m4 m5 m6<m3 | m2 m7", "m1 m2 m3 m4<m5 m6 | m0", "m1<m0 m2 m3 | ",
    "m0<m4 m1 m2 m3 | ", "m0 m1<m2 m3 m4 m5 m6 | ", "m0 m3<m1 m4<m2<m7 m5 m6 | ", "m2 m3 m4 m5 m6<m0 | m1",
  ]);
});

test("the phone assignment grouping links confirmed prior attempts to the live assignment of the same role and task", () => {
  const stopped = member({ memberId: "m-old-1", taskId: "task-a", recordedStatus: "stopped", workerStatus: "exited", revision: 1 });
  const reported = member({ memberId: "m-old-2", taskId: "task-a", recordedStatus: "reported", exitConfirmedAt: "2026-11-26T00:05:00.000Z", workerStatus: "exited", revision: 2 });
  const live = member({ memberId: "m-active", taskId: "task-a", revision: 3 });
  const reviewer = member({ memberId: "m-rev", role: "reviewer", recordedStatus: "unavailable", workerStatus: "unavailable", revision: 3 });
  const manager = member({ memberId: "m-pm", role: "project-manager", recordedStatus: "queued", workerStatus: "not-sampled", revision: 3 });
  const scout = member({ memberId: "m-scout-done", role: "scout", recordedStatus: "reported", exitConfirmedAt: "2026-11-26T00:04:00.000Z", workerStatus: "exited" });
  const otherTask = member({ memberId: "m-task-b", taskId: "task-b", recordedStatus: "stopped", workerStatus: "exited" });
  const result = compactAssignments([reported, stopped, live, reviewer, manager, scout, otherTask]);
  assert.deepEqual(result.active.map(group => [group.member.memberId, group.priorAttempts.map(item => item.memberId)]), [
    ["m-active", ["m-old-1", "m-old-2"]], ["m-rev", []], ["m-pm", []],
  ]);
  assert.deepEqual(result.finished.map(item => item.memberId), ["m-scout-done", "m-task-b"]);
});

test("a reported worker stays in the active list until the host confirms its exit", () => {
  const awaiting = member({ memberId: "m-reported-live", taskId: "task-a", recordedStatus: "reported", revision: 2 });
  const confirmed = member({ ...awaiting, memberId: "m-reported-confirmed", exitConfirmedAt: "2026-11-26T00:10:00.000Z", workerStatus: "exited" });
  assert.equal(isAwaitingExitMember(awaiting), true);
  assert.equal(isAwaitingExitMember(confirmed), false);
  assert.deepEqual(compactAssignments([awaiting]), { active: [{ member: awaiting, priorAttempts: [] }], finished: [] });
  assert.deepEqual(compactAssignments([confirmed]), { active: [], finished: [confirmed] });
  const replacement = member({ memberId: "m-next", taskId: "task-a", revision: 1 });
  assert.deepEqual(compactAssignments([confirmed, awaiting, replacement]).active.map(group => [group.member.memberId, group.priorAttempts.map(item => item.memberId)]), [
    ["m-reported-live", []], ["m-next", ["m-reported-confirmed"]],
  ]);
});

test("a replaced implementer in the host's projection reaches the phone as one live assignment with its prior attempt", async () => {
  const missionId = "11111111-1111-4111-8111-111111111111";
  const childRunId = randomUUID();
  const replacedId = randomUUID();
  const replacementId = randomUUID();
  const replacementSession = randomUUID();
  const run = {
    id: childRunId,
    projectId: "repo-api",
    missionId,
    revision: 2,
    status: "implementing",
    updatedAt: "2026-11-26T02:00:00.000Z",
    tasks: [{ id: "task-api", revision: 2, memberId: replacementId }],
    members: [
      { runId: childRunId, memberId: replacedId, sessionId: randomUUID(), revision: 2, role: "implementer", taskId: "task-api", status: "stopped", exitConfirmedAt: "2026-11-26T01:55:00.000Z" },
      { runId: childRunId, memberId: replacementId, sessionId: replacementSession, revision: 2, role: "implementer", taskId: "task-api", status: "running" },
    ],
    checks: [],
  } as unknown as TeamRun;
  const service = new MissionProgressService({
    missions: {
      progressSource: () => ({
        id: missionId,
        title: "Mission with replacement",
        status: "working",
        revision: 2,
        updatedAt: "2026-11-26T02:00:00.000Z",
        subtasks: [{ id: "api", title: "API", repoProjectId: "repo-api", status: "running", teamId: childRunId }],
      }),
    },
    teams: { missionProgressChild: () => projectMissionChild(run, missionId, "repo-api") },
    manager: {
      meta: (sessionId: string) => ({
        session: {
          team: sessionId === replacementSession
            ? { runId: childRunId, memberId: replacementId, revision: 2, role: "implementer", taskId: "task-api" }
            : undefined,
        },
      }),
      state: async () => ({ status: "running" }),
    },
  } as unknown as ConstructorParameters<typeof MissionProgressService>[0]);

  const page = await service.read(missionId);
  const snapshot = page.snapshot as unknown as MissionProgressSnapshot;
  const resolved = resolveMissionChild(missionId, { id: "api", repoProjectId: "repo-api", teamId: childRunId }, snapshot);
  assert.equal(resolved.kind, "linked");
  if (resolved.kind !== "linked") return;
  assert.equal(resolved.verifiedTeamId, childRunId);
  const assignments = resolved.child.assignments;
  assert.deepEqual(assignments.map(item => item.memberId).sort(), [replacedId, replacementId].sort());
  const grouped = compactAssignments(assignments);
  assert.deepEqual(grouped.active.map(group => [group.member.memberId, group.priorAttempts.map(item => item.memberId)]), [[replacementId, [replacedId]]]);
  assert.deepEqual(grouped.finished, []);

  const reviewer = member({ runId: childRunId, memberId: randomUUID(), sessionId: randomUUID(), revision: 2, role: "reviewer" });
  const withReviewer = compactAssignments([...assignments, reviewer]);
  assert.deepEqual(withReviewer.active.map(group => [group.member.memberId, group.priorAttempts.map(item => item.memberId)]), [
    [replacementId, [replacedId]], [reviewer.memberId, []],
  ]);
  assert.deepEqual(withReviewer.finished, []);

  assert.equal(resolveMissionChild(missionId, { id: "api", repoProjectId: "repo-api", teamId: randomUUID() }, snapshot).kind, "mismatched");
  assert.equal(resolveMissionChild(missionId, { id: "api", repoProjectId: "repo-web", teamId: childRunId }, snapshot).kind, "mismatched");
});

test("the phone child resolution requires the mission, the repository and the recorded team to match", () => {
  const linkedChild = { kind: "linked" as const, runId: "run-api", missionId: "mission", projectId: "repo-api", revision: 3, status: "implementing", assignments: [], checks: [] };
  const withChild = (child: Record<string, unknown>, missionId = "mission"): MissionProgressSnapshot => ({
    mission: { id: missionId, title: "M", status: "working", revision: 3 },
    subtasks: [{ id: "api", title: "Update API", repoProjectId: "repo-api", status: "running", child }],
  }) as MissionProgressSnapshot;
  const recorded = { id: "api", repoProjectId: "repo-api", teamId: "run-api" };
  const unrecorded = { id: "api", repoProjectId: "repo-api" };
  const kind = (subtask: Pick<MissionSubtask, "id" | "repoProjectId" | "teamId">, snapshot?: MissionProgressSnapshot, options = {}) => resolveMissionChild("mission", subtask, snapshot, options).kind;

  assert.equal(kind(recorded, undefined, { progressLoading: true }), "loading");
  assert.equal(kind(unrecorded, undefined, { progressLoading: true }), "loading");
  const failed = resolveMissionChild("mission", recorded, undefined, { progressError: "timeout", progressLoading: true });
  assert.equal(failed.kind, "unavailable");
  assert.match(failed.kind === "unavailable" ? failed.reason : "", /timeout/);
  assert.equal(kind(recorded), "unavailable");

  const verified = resolveMissionChild("mission", recorded, withChild(linkedChild));
  assert.equal(verified.kind, "linked");
  assert.equal(verified.kind === "linked" ? verified.verifiedTeamId : "", "run-api");

  assert.equal(kind(recorded, withChild({ kind: "mismatched" })), "mismatched");
  assert.equal(kind(recorded, withChild({ kind: "missing" })), "missing");
  assert.equal(kind(recorded, withChild({ ...linkedChild, runId: "run-other-team" })), "mismatched");
  assert.equal(kind(recorded, withChild({ ...linkedChild, runId: "" })), "mismatched");
  assert.equal(kind(recorded, withChild({ ...linkedChild, projectId: "repo-other" })), "mismatched");
  assert.equal(kind(recorded, withChild({ ...linkedChild, missionId: "other-mission" })), "mismatched");
  assert.equal(kind(unrecorded, withChild(linkedChild)), "mismatched");
  assert.equal(kind(recorded, withChild(linkedChild, "other-mission")), "unavailable");

  assert.equal(kind(unrecorded, withChild({ kind: "not-created" })), "not-created");
  assert.equal(kind(recorded, withChild({ kind: "not-created" })), "unavailable");
  assert.equal(kind({ id: "unlisted", repoProjectId: "repo-api" }, withChild(linkedChild)), "unavailable");
});

function generatedChild(random: () => number) {
  const subtask = { id: "sub", repoProjectId: "repo", ...(random() < 0.7 ? { teamId: pick(random, ["run-a", "run-b"]) } : {}) };
  const childKind = pick(random, ["not-created", "missing", "mismatched", "linked", "absent"] as const);
  const snapshot: MissionProgressSnapshot | undefined = random() < 0.15 ? undefined : {
    mission: { id: random() < 0.9 ? "mission" : "other", title: "M", status: "working", revision: 1 },
    subtasks: childKind === "absent" ? [] : [{
      id: "sub", title: "Sub", repoProjectId: "repo", status: "running",
      child: childKind === "linked"
        ? { kind: "linked", runId: pick(random, ["run-a", "run-b", ""]), missionId: random() < 0.9 ? "mission" : "other", projectId: random() < 0.9 ? "repo" : "elsewhere", revision: 1, status: "implementing", assignments: [], checks: [] }
        : { kind: childKind },
    }],
    ...(random() < 0.3 ? { subtasksTruncated: true as const } : {}),
  };
  const options = { ...(random() < 0.3 ? { progressError: "offline" } : {}), progressLoading: random() < 0.5 };
  const observed = !snapshot ? "no snapshot" : snapshot.mission.id === "mission" ? childKind : "other mission";
  return { subtask, snapshot, options, observed };
}

test("the phone child resolution links only the recorded team and keeps its outcome for each generated snapshot", () => {
  const seed = Number(process.env.SEED ?? 1608);
  const random = prng(seed);
  for (let round = 0; round < 400; round += 1) {
    const { subtask, snapshot, options } = generatedChild(random);
    const phone = resolveMissionChild("mission", subtask, snapshot, options);
    const child = snapshot?.subtasks[0]?.child;
    const bound = snapshot?.mission.id === "mission" && child?.kind === "linked" && child.missionId === "mission" && child.projectId === "repo" && child.runId !== "" && child.runId === subtask.teamId;
    assert.equal(phone.kind === "linked", Boolean(bound), `a child links only when the mission, repository and recorded team all match, seed ${seed} round ${round}`);
    if (phone.kind === "linked") assert.equal(phone.verifiedTeamId, subtask.teamId, "entries only load for the subtask's recorded team");
  }
  const pinned = prng(1608);
  const outcomes: Record<string, number> = {};
  for (let round = 0; round < 400; round += 1) {
    const { subtask, snapshot, options, observed } = generatedChild(pinned);
    const outcome = `${observed}, ${subtask.teamId ? "team recorded" : "no team"}: ${resolveMissionChild("mission", subtask, snapshot, options).kind}`;
    outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  assert.deepEqual(outcomes, {
    "absent, no team: unavailable": 21, "absent, team recorded: unavailable": 52, "linked, no team: mismatched": 18,
    "linked, team recorded: linked": 12, "linked, team recorded: mismatched": 32, "mismatched, no team: mismatched": 23,
    "mismatched, team recorded: mismatched": 38, "missing, no team: missing": 13, "missing, team recorded: missing": 42,
    "no snapshot, no team: loading": 5, "no snapshot, no team: unavailable": 13, "no snapshot, team recorded: loading": 14,
    "no snapshot, team recorded: unavailable": 26, "not-created, no team: not-created": 17, "not-created, team recorded: unavailable": 40,
    "other mission, no team: unavailable": 11, "other mission, team recorded: unavailable": 23,
  });
});

const searchRecord = (over: Partial<SearchRecord> = {}): SearchRecord => searchStateSchema.parse({
  id: "search-1", mode: "live", start: "after-fail", state: "wide", criterionId: "c1", command: "parser-test", decisionKey: "task-1", revision: 1, baseCommit: "b".repeat(40),
  contestants: [{ memberId: "m1", profileId: "p-first" }, { memberId: "m2", profileId: "p-second" }], ...over,
});
const gate = (result: "pass" | "fail-scope" | "fail-empty" | "fail-check") => ({ result, ms: 10, at: "2026-01-01T00:00:00.000Z" });
const searchedTeam = (...searches: SearchRecord[]) => ({
  revision: 1, searches, tasks: [{ id: "task-1", title: "Parse dates" }],
  members: [{ memberId: "m1", revision: 1, status: "running", modelProfile: { id: "p-first", label: "Claude" } }, { memberId: "m2", revision: 1, status: "running" }],
});
const lastPart = (line: string) => line.split(" · ").at(-1);

test("search attempts name both agents, what each did and which one won", () => {
  assert.deepEqual(searchAttempts({ revision: 1 }), []);
  const won = searchRecord({ state: "resolved", winner: "m2", contestants: [
    { memberId: "m1", profileId: "p-first", gate: gate("fail-check") }, { memberId: "m2", profileId: "p-second", gate: gate("pass") },
  ] });
  assert.deepEqual(searchAttempts(searchedTeam(won)), [{
    id: "search-1", title: "Parse dates", state: "Attempt 2 won",
    attempts: ["Attempt 1 · Claude · check failed", "Attempt 2 · p-second · check passed, winner"],
  }]);
});

test("an open search says who is still working, and a closed one never does", () => {
  const contestants = [{ memberId: "m1", profileId: "p-first", resultAt: "2026-01-01T00:00:00.000Z" }, { memberId: "m2", profileId: "p-second" }];
  const [open] = searchAttempts(searchedTeam(searchRecord({ contestants })));
  assert.equal(open!.state, "In progress");
  assert.deepEqual(open!.attempts.map(line => line.split(" · ").at(-1)), ["waiting for its check", "working"]);
  const [closed] = searchAttempts(searchedTeam(searchRecord({ state: "abandoned", endReason: "champion-question", contestants })));
  assert.equal(closed!.state, "Ended early: the first attempt left the search (question)");
  assert.deepEqual(closed!.attempts.map(line => line.split(" · ").at(-1)), ["not checked", "not checked"]);
  const [late] = searchAttempts(searchedTeam(searchRecord({ state: "exhausted", endReason: "wait", contestants: [
    { memberId: "m1", profileId: "p-first", gate: gate("fail-scope") }, { memberId: "m2", profileId: "p-second", left: "wait" },
  ] })));
  assert.equal(late!.state, "No attempt won: time ran out");
  assert.deepEqual(late!.attempts.map(line => line.split(" · ").at(-1)), ["changed files outside its scope", "left the search: time ran out"]);
});

test("a search keeps the task it ran for after a new plan reuses the task ID", () => {
  const { revision: _revision, ...unmarked } = searchRecord({ state: "resolved", winner: "m1" });
  for (const search of [searchRecord({ state: "resolved", winner: "m1" }), unmarked]) {
    const steered = { ...searchedTeam(search), revision: 2, tasks: [{ id: "task-1", title: "Update exporter" }] };
    assert.equal(searchAttempts(steered)[0]!.title, "task-1 · revision 1");
    const continued = { ...steered, continuations: [{ revision: 1, tasks: [{ id: "task-1", title: "Repair parser" }] }] };
    assert.equal(searchAttempts(continued)[0]!.title, "Repair parser · revision 1");
  }
  const current = { ...searchedTeam(searchRecord({ revision: 2 })), revision: 2, tasks: [{ id: "task-1", title: "Update exporter" }] };
  assert.equal(searchAttempts(current)[0]!.title, "Update exporter");
  assert.equal(searchAttempts({ ...current, searches: [unmarked], members: [] })[0]!.title, "task-1", "an unknown revision never borrows a title");
});

test("an attempt keeps the profile it started with after its agent switches to a fallback", () => {
  const team = searchedTeam(searchRecord({ state: "abandoned", endReason: "block" }));
  team.members[0]!.modelProfile = { id: "backup", label: "Backup" };
  assert.equal(searchAttempts(team)[0]!.attempts[0], "Attempt 1 · p-first · not checked");
  const lineup = { implementers: [{ id: "p-first", label: "Claude" }], fallbacks: [{ id: "backup", label: "Backup" }] };
  assert.equal(searchAttempts({ ...team, lineup })[0]!.attempts[0], "Attempt 1 · Claude · not checked");
});

test("an attempt is credited to its own worker when the coordinator shares the profile ID under another label", () => {
  const shared = (label: string) => ({ id: "p-first", label, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" });
  const lineup = teamLineupSchema.parse({ coordinator: shared("Coordinator"), integrator: shared("Integrator"), reviewer: shared("Reviewer"), implementers: [shared("Worker")] });
  const { members, ...team } = searchedTeam(searchRecord());
  const lead = { memberId: "lead", revision: 1, status: "running", modelProfile: lineup.coordinator };
  const first = (modelProfile: { id: string; label: string }, known: object = { lineup }) =>
    searchAttempts({ ...team, ...known, members: [lead, { ...members[0]!, modelProfile }, members[1]!] })[0]!.attempts[0];
  assert.equal(first(lineup.implementers[0]!, {}), "Attempt 1 · Worker · working");
  assert.equal(first({ id: "backup", label: "Backup" }), "Attempt 1 · Worker · working");
  assert.equal(first({ id: "backup", label: "Backup" }, {}), "Attempt 1 · p-first · working", "another role's label is never borrowed");
});

test("an open attempt reports what its agent is doing, and a queued agent is not working", () => {
  const states = { queued: "queued", running: "working", waiting: "waiting", unavailable: "unreachable" };
  for (const [status, text] of Object.entries(states)) {
    const team = searchedTeam(searchRecord());
    team.members[1]!.status = status;
    assert.deepEqual(searchAttempts(team)[0]!.attempts.map(lastPart), ["working", text]);
  }
  assert.deepEqual(searchAttempts({ ...searchedTeam(searchRecord()), members: [] })[0]!.attempts.map(lastPart), ["state unknown", "state unknown"]);
});
