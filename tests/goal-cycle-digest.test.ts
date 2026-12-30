import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { advanceGoalDigest, buildCrossingDigest, formatPreviousWork, normalizeStoredGoalDigest, readGoalDigest, recordGoalDigest, type GoalDigestOrigin } from "../packages/host/src/goal-cycle-digest.js";
import type { GoalCycle, ProductGoal } from "../packages/host/src/goal-types.js";
import { GOAL_DIGEST_LIMIT_BYTES, goalDigestSchema } from "../packages/host/src/goal-digest.js";
import type { TeamCommand, TeamLineup, TeamView } from "../packages/host/src/team-types.js";

const COMMIT_B = "b".repeat(40);
const COMMIT_C = "c".repeat(40);
const NOW = "2026-11-28T10:00:00.000Z";

const LINEUP: TeamLineup = {
  coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  implementers: [
    { id: "imp-codex", label: "Codex Light", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" },
    { id: "imp-claude", label: "Claude Light", provider: "claude", model: "claude-sonnet-5", effort: "high", tier: "light" },
    { id: "imp-gemini", label: "Gemini Light", provider: "antigravity", model: "gemini-4-hydrogen", effort: "high", tier: "light" },
  ],
  integrator: { id: "integ", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "rev", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  evaluators: [{ id: "eval-codex", label: "Codex Eval", provider: "codex", model: "gpt-6-astra", effort: "high", tier: "strong" }],
};

const TEST_CHECK: TeamCommand = { command: "npm", args: ["test"] };

function baseGoal(cycles: GoalCycle[] = []): ProductGoal {
  return {
    id: randomUUID(),
    projectId: "alpha",
    revision: 1,
    status: "running",
    title: "Multi-cycle improvement",
    objective: "Ship checked changes across cycles",
    successCriteria: "Checks pass and criteria are met",
    nonGoals: [],
    allowedPaths: ["src"],
    evidence: [],
    maxRuns: 4,
    maxMinutes: 60,
    maxMembers: 24,
    parallelism: 2,
    createdAt: NOW,
    updatedAt: NOW,
    deadlineAt: "2026-11-28T12:00:00.000Z",
    lineup: LINEUP,
    cycles,
    memberCount: 0,
    steering: [],
    events: [],
    outcomes: [],
  };
}

test("goal-cycle-digest advances CrossingDigest -> GoalDigest and bounds previousWork without leaking scores", () => {
  const goal = baseGoal();
  const team1Id = randomUUID();
  const cycle1: GoalCycle = {
    teamId: team1Id,
    cycle: 1,
    goalRevision: 1,
    status: "ready-for-review",
    startedAt: NOW,
    finishedAt: NOW,
    headCommit: COMMIT_B,
    brief: {
      title: "Feature 1",
      problem: "Missing cache",
      evidence: [{ source: "src/cache.ts", observation: "No cache layer" }],
      dataShape: "Map<string, string>",
      acceptance: ["Cache stores values"],
      expectedOutcome: "Cache speeds up repeated lookups",
      uiChanges: false,
    },
    assessment: {
      verdictId: randomUUID(),
      revision: 1,
      head: COMMIT_B,
      kind: "reviewed",
      result: "not-met",
      counts: { met: 0, notMet: 1, inconclusive: 0, pendingOwner: 0 },
      criteria: [{ id: "c1", state: "not-met" }],
      at: NOW,
      progress: 42,
    },
    memberCount: 3,
    class: "reviewed",
    settledAt: NOW,
  };
  goal.cycles.push(cycle1);
  const team1 = {
    status: "ready-for-review",
    revision: 1,
    headCommit: COMMIT_B,
    checks: [{ command: TEST_CHECK, status: "passed", startedAt: NOW, finishedAt: NOW, exitCode: 0, output: "", revision: 1 }],
    changes: { headCommit: COMMIT_B, recordedAt: NOW, files: [{ path: "src/cache.ts", status: "added", added: 30, removed: 0 }], truncated: false },
    tasks: [],
    decisions: [{ id: "d1", memberId: "m1", revision: 1, question: "Keep TTL?", options: ["Yes", "No"], answer: "Yes, 60s", createdAt: NOW }],
  } as unknown as TeamView;

  const d1 = advanceGoalDigest(goal, cycle1, team1);
  assert.ok(d1);
  assert.equal(goalDigestSchema.safeParse(d1).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(d1), "utf8") <= GOAL_DIGEST_LIMIT_BYTES);
  goal.digest = d1;

  const team2Id = randomUUID();
  const cycle2: GoalCycle = {
    teamId: team2Id,
    cycle: 2,
    goalRevision: 1,
    status: "blocked",
    startedAt: NOW,
    finishedAt: NOW,
    reason: "Tests failed on edge case",
    memberCount: 2,
    class: "failed",
    settledAt: NOW,
  };
  goal.cycles.push(cycle2);
  const team2 = {
    status: "blocked",
    revision: 1,
    blockCode: "check-failed",
    reason: "Tests failed on edge case",
    checks: [{ command: TEST_CHECK, status: "failed", startedAt: NOW, finishedAt: NOW, exitCode: 1, output: "fail", revision: 1 }],
    changes: { headCommit: COMMIT_B, recordedAt: NOW, files: [{ path: "src/edge.ts", status: "modified", added: 5, removed: 2 }], truncated: false },
    tasks: [],
    decisions: [{ id: "d2", memberId: "m2", revision: 1, question: "Handle empty input?", intentQuestions: [2], options: ["Throw", "Return null"], createdAt: NOW }],
    review: { verdict: "changes-requested", summary: "Fix empty input", revision: 1 },
  } as unknown as TeamView;

  const crossing2 = buildCrossingDigest(cycle2, team2);
  assert.equal(crossing2.outcome, "failed");
  assert.ok(crossing2.failures.some(item => item.by === "receipt" && item.class === "check"));
  assert.ok(crossing2.open.some(item => item.includes("intent check's questions 2")));

  const punctuationBlockTeam = { ...team2, blockCode: "---" } as unknown as TeamView;
  assert.ok(advanceGoalDigest(goal, { ...cycle2, brief: undefined }, punctuationBlockTeam));

  const d2 = advanceGoalDigest(goal, cycle2, team2);
  assert.ok(d2);
  assert.equal(goalDigestSchema.safeParse(d2).success, true);
  assert.ok(d2.failures.length > 0, "unresolved blocked cycle keeps failure receipts");
  assert.ok(d2.touched.some(item => item.path === "src/cache.ts"));
  assert.ok(d2.touched.some(item => item.path === "src/edge.ts"));
  goal.digest = d2;

  const previous = formatPreviousWork(goal);
  assert.ok(previous.length >= 2 && previous.length <= 16);
  assert.ok(previous[0]!.startsWith("Feature 1:"));
  const carry = previous.at(-1)!;
  assert.ok(carry.length <= 2000);
  assert.match(carry, /src\/cache\.ts/);
  assert.match(carry, /src\/edge\.ts/);
  assert.match(carry, /Unresolved failures:/);
  assert.ok(!carry.includes("Criteria:"), "evaluator criteria section must never leak into prompt previousWork");
  assert.ok(!carry.includes("not-met"), "evaluator criterion verdicts must never leak into prompt previousWork");
  assert.ok(!carry.includes("c1:"), "evaluator criterion ids must never leak into prompt previousWork");
  assert.ok(!carry.includes("42"), "assessment progress/scores must never leak into prompt previousWork");

  const best = (value: ProductGoal): ProductGoal => ({ ...value, standing: { shape: "objective", cadenceMinutes: 30, base: "best" } });
  assert.deepEqual(formatPreviousWork(best(goal), undefined, team1Id), previous, "a start from the newest reviewed cycle changes no text");
  const commit = (cycle: number) => String(cycle).padStart(40, "0");
  const older = Array.from({ length: 16 }, (_, index): GoalCycle => ({ ...cycle1, teamId: `older-${index}`, cycle: index + 1, headCommit: commit(index + 1), brief: { ...cycle1.brief!, title: `Older ${index}` } }));
  const later = { ...goal, cycles: [...older, { ...cycle1, cycle: 17 }, { ...cycle2, cycle: 18 }], digest: { ...d2, cycle: 18, history: d2.history.map(item => ({ ...item, cycle: item.cycle + 16 })) } };
  const branched = formatPreviousWork(best(later), undefined, "older-15");
  assert.deepEqual([branched.length, branched[0], branched[1]!.split(":")[0], branched.at(-2), branched.at(-1)!.split(":")[0]],
    [16, "This checkout starts from the commit of cycle 16. It does not contain the changes of cycle 17.", "Older 3", previous[0], "Carry-forward digest (cycle 18)"]);

  const legacyGoal = baseGoal([cycle1]);
  assert.deepEqual(formatPreviousWork(legacyGoal), ["Feature 1: Cache speeds up repeated lookups"]);
  const reviewed = baseGoal([1, 2, 3, 4].map(cycle => ({ ...cycle1, teamId: `run-${cycle}`, cycle, headCommit: commit(cycle), ...(cycle === 3 ? { status: "blocked" } : {}) })));
  const line = "Feature 1: Cache speeds up repeated lookups";
  assert.deepEqual(formatPreviousWork(best(reviewed), undefined, "run-4"), [line, line, line]);
  assert.deepEqual(formatPreviousWork(reviewed, undefined, "run-1"), [line, line, line], "a goal without the setting has no note");
  assert.deepEqual(formatPreviousWork(best(reviewed), undefined, "run-1"), ["This checkout starts from the commit of cycle 1. It does not contain the changes of cycles 2, 4.", line, line, line]);

  const started = (parents: Record<number, number>, parent: number, unchanged?: number) => {
    const cycles = Object.entries(parents).map(([cycle, from]): GoalCycle => ({ ...cycle1, teamId: `run-${cycle}`, cycle: Number(cycle), baseCommit: commit(from), headCommit: commit(Number(cycle) === unchanged ? from : Number(cycle)), brief: { ...cycle1.brief!, title: `Feature ${cycle}` }, ...(from ? { startedFrom: from } : {}) }));
    const work = formatPreviousWork(best(baseGoal(cycles)), undefined, `run-${parent}`);
    return [work[0]!.startsWith("This checkout") ? work.shift() : undefined, ...work.map(entry => Number(/^Feature (\d+): /.exec(entry)![1]))];
  };
  const note = (from: number, absent: string) => `This checkout starts from the commit of cycle ${from}. It does not contain the changes of ${absent}.`;
  assert.deepEqual(started({ 1: 0, 2: 1, 3: 1 }, 3), [note(3, "cycle 2"), 1, 2, 3], "a cycle that an earlier start left behind stays named");
  assert.deepEqual(started({ 1: 0, 2: 1, 3: 1, 4: 3, 5: 3 }, 4), [note(4, "cycles 2, 5"), 1, 2, 3, 4, 5]);
  assert.deepEqual(started({ 1: 0, 2: 1, 3: 1 }, 3, 2), [undefined, 1, 2, 3], "a cycle with the commit that it started from has no changes that could be missing");
  assert.deepEqual(started({ 1: 0, 2: 1, 3: 1, 4: 0, 5: 4, 6: 4 }, 6), [note(6, "cycle 5"), 1, 2, 3, 4, 5, 6], "the base branch in a cycle without a recorded parent can hold the older ones");
  assert.deepEqual(started({ 1: 0, 4: 3, 5: 3, 6: 5 }, 6), [note(6, "cycle 4"), 1, 4, 5, 6], "a folded parent still separates the newer cycles; nothing is said about the older ones");
  const long = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [index + 1, index === 2 ? 1 : index]));
  assert.deepEqual(started(long, 17), [undefined, ...Array.from({ length: 15 }, (_, index) => index + 3)], "the note names no cycle that the list leaves out");

  const bloatedGoal = baseGoal([cycle1, cycle2]);
  bloatedGoal.digest = {
    ...d2,
    history: [
      ...d2.history,
      ...Array.from({ length: 20 }, (_, index) => ({ cycle: 1, status: "blocked", line: `dup-${index}` })),
    ],
    open: Array.from({ length: 10 }, (_, index) => `open-item-${index}-${"x".repeat(200)}`),
  } as unknown as ProductGoal["digest"];
  normalizeStoredGoalDigest({ goal: bloatedGoal });
  assert.ok(bloatedGoal.digest);
  assert.equal(goalDigestSchema.safeParse(bloatedGoal.digest).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bloatedGoal.digest), "utf8") <= GOAL_DIGEST_LIMIT_BYTES);
  assert.ok(bloatedGoal.digest.touched.some(item => item.path === "src/cache.ts"));
  assert.ok(formatPreviousWork(bloatedGoal).at(-1)!.includes("src/cache.ts"));

  const claimFailureRow = { signal: "Hidden claim failure", where: "claim-place", class: "claim" as const, by: "claim" as const };
  const claimBearingDigest = {
    ...d2,
    decisions: [{ what: "Hidden decision", why: "Must not render" }],
    open: ["Hidden open item"],
    failures: [...d2.failures.filter(item => item.by === "receipt"), claimFailureRow],
  };
  const availableClaimsGoal = baseGoal([cycle1, cycle2]);
  availableClaimsGoal.digest = claimBearingDigest as unknown as ProductGoal["digest"];
  assert.equal(readGoalDigest(availableClaimsGoal)?.failures.some(item => item.by === "claim" && item.signal === "Hidden claim failure"), true);

  const unavailableClaimsGoal = baseGoal([cycle1, cycle2]);
  unavailableClaimsGoal.digest = { ...claimBearingDigest, claimsUnavailable: true } as unknown as ProductGoal["digest"];
  const fittedUnavailable = readGoalDigest(unavailableClaimsGoal);
  assert.ok(fittedUnavailable);
  assert.equal(fittedUnavailable.claimsUnavailable, true);
  assert.deepEqual([fittedUnavailable.decisions, fittedUnavailable.open], [[], []]);
  assert.equal(fittedUnavailable.failures.every(item => item.by === "receipt"), true);
  const unavailableCarry = formatPreviousWork(unavailableClaimsGoal).at(-1)!;
  assert.ok(!unavailableCarry.includes("Hidden decision") && !unavailableCarry.includes("Hidden open item") && !unavailableCarry.includes("Hidden claim failure"));

  const reviewedFailuresGoal = baseGoal([cycle1]);
  reviewedFailuresGoal.digest = {
    ...d1,
    failures: [{ signal: "stale failure", where: "npm test", class: "check", by: "receipt" }],
    omitted: { ...d1.omitted, failures: 3 },
  } as unknown as ProductGoal["digest"];
  const fittedReviewed = readGoalDigest(reviewedFailuresGoal);
  assert.ok(fittedReviewed);
  assert.deepEqual(fittedReviewed.failures, []);
  assert.equal(fittedReviewed.omitted.failures, 0);
  assert.equal(formatPreviousWork(reviewedFailuresGoal).join("\n").includes("Unresolved failures:"), false);

  const missingReviewedHeadGoal = baseGoal([cycle1]);
  missingReviewedHeadGoal.digest = {
    ...d1,
    handles: { runId: team1Id },
    failures: [{ signal: "stale failure", where: "npm test", class: "check", by: "receipt" }],
  } as unknown as ProductGoal["digest"];
  assert.equal(readGoalDigest(missingReviewedHeadGoal), undefined);
  assert.equal(formatPreviousWork(missingReviewedHeadGoal).join("\n").includes("Unresolved failures:"), false);

  const unsupportedHeadMissingCommit = baseGoal([{ ...cycle1, headCommit: undefined }]);
  unsupportedHeadMissingCommit.digest = d1;
  assert.equal(readGoalDigest(unsupportedHeadMissingCommit), undefined);

  const unsupportedHeadMalformedCommit = baseGoal([{ ...cycle1, headCommit: "not-a-sha" }]);
  unsupportedHeadMalformedCommit.digest = d1;
  assert.equal(readGoalDigest(unsupportedHeadMalformedCommit), undefined);

  const recoveredFiniteStored: { goal: ProductGoal; digestOrigin?: GoalDigestOrigin } = { goal: baseGoal([cycle1, { ...cycle2, status: "planning", finishedAt: NOW }]) };
  recoveredFiniteStored.goal.digest = d2;
  assert.deepEqual(readGoalDigest(recoveredFiniteStored.goal), d2);
  normalizeStoredGoalDigest(recoveredFiniteStored);
  assert.deepEqual(recoveredFiniteStored.goal.digest, d2);
  const recoveredCycle2: GoalCycle = { ...cycle2, status: "ready-for-review", headCommit: COMMIT_C, finishedAt: NOW };
  recoveredFiniteStored.goal.cycles[1] = recoveredCycle2;
  assert.deepEqual(readGoalDigest(recoveredFiniteStored.goal, recoveredFiniteStored.digestOrigin), d2);
  normalizeStoredGoalDigest(recoveredFiniteStored);
  assert.deepEqual(recoveredFiniteStored.goal.digest, d2);
  assert.deepEqual(advanceGoalDigest(recoveredFiniteStored.goal, recoveredCycle2, { ...team1, headCommit: COMMIT_C } as unknown as TeamView, recoveredFiniteStored.digestOrigin), d2);

  const carriedPaths = Array.from({ length: 23 }, (_, index) => ({ path: `c${index.toString().padStart(2, "0")}/${"p".repeat(278)}.ts`, op: "changed" as const, by: "receipt" as const }));
  const evictedCycle2: GoalCycle = {
    ...cycle2,
    brief: { ...cycle1.brief!, title: "Evicted blocked", expectedOutcome: '"'.repeat(200) },
  };
  const evictedStored: { goal: ProductGoal; digestOrigin?: GoalDigestOrigin } = {
    goal: { ...baseGoal([cycle1, evictedCycle2]), digest: { ...d1, touched: carriedPaths } },
    digestOrigin: { cycle: 1, status: "ready-for-review" },
  };
  const evictedDigest = recordGoalDigest(evictedStored, evictedCycle2, team2);
  assert.ok(evictedDigest);
  assert.deepEqual(evictedDigest.history, []);
  assert.equal(evictedDigest.omitted.cycles, 2);
  assert.deepEqual(evictedStored.digestOrigin, { cycle: 2, status: "blocked" });
  evictedStored.goal.cycles[1] = { ...evictedCycle2, status: "planning", finishedAt: NOW };
  assert.deepEqual(readGoalDigest(evictedStored.goal, evictedStored.digestOrigin), evictedDigest);
  evictedStored.goal.cycles[1] = recoveredCycle2;
  assert.deepEqual(readGoalDigest(evictedStored.goal, evictedStored.digestOrigin), evictedDigest);
  normalizeStoredGoalDigest(evictedStored);
  normalizeStoredGoalDigest(evictedStored);
  assert.deepEqual(evictedStored.goal.digest, evictedDigest);
  assert.deepEqual(recordGoalDigest(evictedStored, recoveredCycle2, { ...team1, headCommit: COMMIT_C } as unknown as TeamView), evictedDigest);
  assert.deepEqual(evictedStored.digestOrigin, { cycle: 2, status: "blocked" });
  assert.equal(readGoalDigest(evictedStored.goal), undefined);
  assert.equal(readGoalDigest(evictedStored.goal, { cycle: 2, status: "ready-for-review" }), undefined);

  const rawEvictedRecovered: { goal: ProductGoal; digestOrigin?: GoalDigestOrigin } = {
    goal: {
      ...baseGoal([cycle1, recoveredCycle2]),
      digest: { ...evictedDigest, history: [{ cycle: 2, status: "blocked", line: `blocked ${'"'.repeat(200)}` }] },
    },
  };
  normalizeStoredGoalDigest(rawEvictedRecovered);
  assert.deepEqual(rawEvictedRecovered.goal.digest, evictedDigest);
  assert.deepEqual(rawEvictedRecovered.digestOrigin, { cycle: 2, status: "blocked" });
  normalizeStoredGoalDigest(rawEvictedRecovered);
  assert.deepEqual(rawEvictedRecovered.goal.digest, evictedDigest);
  assert.deepEqual(rawEvictedRecovered.digestOrigin, { cycle: 2, status: "blocked" });

  const foldedContradictionGoal = {
    ...baseGoal([]),
    cycleTotals: { reviewed: 1, "no-change": 0, failed: 0, excluded: 0 },
    digest: d1,
  };
  assert.equal(readGoalDigest(foldedContradictionGoal, { cycle: 1, status: "blocked" }), undefined);

  const malformedGoal = baseGoal([cycle1, cycle2]);
  malformedGoal.digest = { v: 1, cycle: 5, handles: { runId: "bad" }, outsideContent: "nope" } as unknown as ProductGoal["digest"];
  assert.equal(readGoalDigest(malformedGoal), undefined);
  assert.deepEqual(formatPreviousWork(malformedGoal), ["Feature 1: Cache speeds up repeated lookups"]);
  normalizeStoredGoalDigest({ goal: malformedGoal });
  assert.ok(malformedGoal.digest, "malformed digest stays recorded to preserve replay refusal");
  assert.equal(advanceGoalDigest(malformedGoal, cycle2, team2), undefined, "older or new cycle must not overwrite a malformed prior digest");

  const aheadGoal = baseGoal([cycle1]);
  aheadGoal.digest = d2;
  assert.equal(readGoalDigest(aheadGoal), undefined);
  assert.deepEqual(formatPreviousWork(aheadGoal), ["Feature 1: Cache speeds up repeated lookups"]);
  assert.equal(advanceGoalDigest(aheadGoal, cycle2, team2), undefined);

  const activeCycle2: GoalCycle = { teamId: team2Id, cycle: 2, goalRevision: 1, status: "implementing", startedAt: NOW, memberCount: 1 };
  const prematureGoal = baseGoal([cycle1, activeCycle2]);
  prematureGoal.digest = d2;
  assert.equal(readGoalDigest(prematureGoal), undefined);
  normalizeStoredGoalDigest({ goal: prematureGoal });
  prematureGoal.cycles[1] = cycle2;
  assert.equal(readGoalDigest(prematureGoal), undefined);
  assert.equal(advanceGoalDigest(prematureGoal, cycle2, team2), undefined);

  const mismatchedRunGoal = baseGoal([cycle1, { ...cycle2, teamId: randomUUID() }]);
  mismatchedRunGoal.digest = d2;
  assert.equal(readGoalDigest(mismatchedRunGoal), undefined);
});
