import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  buildTeamPendingOperation,
  deliveryReconciliationReportSchema,
  permissionDecisionReportSchema,
  recordedTeamReportEnvelopeSchema,
  recordedTeamReportSchema,
  teamLineupSchema,
  teamModelProfileSchema,
  teamProjectSchema,
  teamReportEnvelopeSchema,
  teamReportSchema,
  type DeliveryReconciliationReport,
  type PermissionDecisionReport,
  type TeamCheck,
  type TeamMemberSavedWork,
  type TeamPendingOperation,
  type TeamPermissionAgentDecision,
  type TeamPublication,
} from "../packages/host/src/team-types.js";
import type { BoardItem, MissionFollowUp } from "../packages/host/src/mission-types.js";
import {
  createGoalSchema,
  goalOutcomeSchema,
  parseCreateGoal,
  type GoalOutcomeInput,
} from "../packages/host/src/goal-types.js";
import {
  sessionHeadlessSchema,
  sessionRuntimeSchema,
  teamAnswerWorkerRequestSchema,
  workerControlRequestSchema,
  workerWorkspaceExportRequestSchema,
  type ExecutionState,
  type SessionHeadless,
  type SessionRuntime,
  type TeamAnswerWorkerRequest,
  type WorkerControlRequestState,
  type WorkerRequest,
  type WorkerWorkspaceExportRequestState,
} from "../packages/host/src/types.js";

const AT = "2026-11-25T12:00:00.000Z";
const LATER = "2026-11-25T12:05:00.000Z";
const HASH = "a".repeat(40);
const BASE_HASH = "b".repeat(40);
const SHA256 = "c".repeat(64);
const UUID = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";
const CMD = { command: "npm", args: ["test"] };

test("TeamMemberSavedWork couples fields at compile time", () => {
  const published: TeamMemberSavedWork = {
    revision: 1,
    state: "published",
    repository: "example/app",
    branch: "infinite/run-wip-m1",
    commit: HASH,
    at: AT,
  };
  const nothingToSave: TeamMemberSavedWork = {
    revision: 1,
    state: "nothing-to-save",
    at: AT,
  };
  const retrying: TeamMemberSavedWork = {
    revision: 1,
    state: "retrying",
    repository: "example/app",
    branch: "infinite/run-wip-m1",
    at: AT,
    failure: { category: "network", attempts: 2, at: AT, retryAt: LATER },
  };
  const gaveUp: TeamMemberSavedWork = {
    revision: 1,
    state: "gave-up",
    repository: "example/app",
    branch: "infinite/run-wip-m1",
    commit: HASH,
    at: AT,
    failure: { category: "auth", attempts: 5, at: AT, retryAt: LATER },
  };

  assert.ok(published && nothingToSave && retrying && gaveUp);

  if (published.state === "published") {
    const commit: string = published.commit;
    assert.equal(commit, HASH);
  }

  // @ts-expect-error published savedWork cannot carry failure
  const invalidPublishedWithFailure: TeamMemberSavedWork = {
    revision: 1,
    state: "published",
    repository: "example/app",
    branch: "main",
    commit: HASH,
    at: AT,
    failure: retrying.failure,
  };
  // @ts-expect-error nothing-to-save savedWork cannot carry repository
  const invalidNothingWithRepo: TeamMemberSavedWork = {
    revision: 1,
    state: "nothing-to-save",
    at: AT,
    repository: "example/app",
  };
  // @ts-expect-error retrying savedWork requires failure
  const invalidRetryingWithoutFailure: TeamMemberSavedWork = {
    revision: 1,
    state: "retrying",
    repository: "example/app",
    branch: "main",
    at: AT,
  };
  assert.ok(invalidPublishedWithFailure && invalidNothingWithRepo && invalidRetryingWithoutFailure);
});

test("TeamPendingOperation couples failure, source, and process census fields", () => {
  const active = buildTeamPendingOperation({ id: UUID, kind: "check", revision: 2 });
  const failedWithSource = buildTeamPendingOperation({
    id: UUID,
    kind: "result",
    revision: 2,
    failure: { code: "workspace-operation-failed" },
    source: { memberId: UUID2, role: "delivery" },
    census: { state: "ended", at: AT },
  });

  assert.deepEqual(active, { id: UUID, kind: "check", revision: 2, failed: false });
  assert.deepEqual(failedWithSource, {
    id: UUID,
    kind: "result",
    revision: 2,
    failed: true,
    failureCode: "workspace-operation-failed",
    sourceMemberId: UUID2,
    sourceRole: "delivery",
    processes: "ended",
    processesCheckedAt: AT,
  });

  if (failedWithSource.failed) {
    assert.equal(failedWithSource.failureCode, "workspace-operation-failed");
  }

  // @ts-expect-error non-failed operation cannot include failureCode
  const invalidUnfailedCode: TeamPendingOperation = {
    id: UUID,
    kind: "check",
    revision: 1,
    failed: false,
    failureCode: "workspace-operation-failed",
  };
  // @ts-expect-error sourceMemberId requires sourceRole
  const invalidHalfSource: TeamPendingOperation = {
    id: UUID,
    kind: "result",
    revision: 1,
    failed: false,
    sourceMemberId: UUID2,
  };
  // @ts-expect-error processes requires processesCheckedAt
  const invalidHalfCensus: TeamPendingOperation = {
    id: UUID,
    kind: "result",
    revision: 1,
    failed: false,
    processes: "ended",
  };
  assert.ok(invalidUnfailedCode && invalidHalfSource && invalidHalfCensus);
});

test("PermissionDecisionReport and DeliveryReconciliationReport enforce variant coupling", () => {
  const approve: PermissionDecisionReport = { kind: "permission-decision", decisionId: UUID, verdict: "approve-once", summary: "In scope." };
  const requestEvidence: PermissionDecisionReport = {
    kind: "permission-decision",
    decisionId: UUID,
    verdict: "request-evidence",
    summary: "Inspect build script.",
    requestedPaths: ["scripts/build.mjs"],
  };
  assert.equal(permissionDecisionReportSchema.safeParse(approve).success, true);
  assert.equal(permissionDecisionReportSchema.safeParse(requestEvidence).success, true);
  assert.equal(permissionDecisionReportSchema.safeParse({ ...approve, requestedPaths: ["a.ts"] }).success, false);
  assert.equal(permissionDecisionReportSchema.safeParse({ kind: "permission-decision", decisionId: UUID, verdict: "request-evidence", summary: "Need files" }).success, false);
  assert.equal(teamReportSchema.safeParse({ ...approve, requestedPaths: ["a.ts"] }).success, false);

  const noPub: DeliveryReconciliationReport = {
    kind: "delivery-reconciliation",
    headCommit: HASH,
    repository: "example/app",
    branch: "infinite/feat",
    baseHeadCommit: BASE_HASH,
    disposition: "no-publication",
    summary: "Remote branch does not exist.",
  };
  const ownedBranch: DeliveryReconciliationReport = {
    kind: "delivery-reconciliation",
    headCommit: HASH,
    repository: "example/app",
    branch: "infinite/feat",
    baseHeadCommit: BASE_HASH,
    disposition: "owned-branch",
    remoteHeadCommit: HASH,
    summary: "Branch exists at reviewed head.",
  };
  const pullRequest: DeliveryReconciliationReport = {
    kind: "delivery-reconciliation",
    headCommit: HASH,
    repository: "example/app",
    branch: "infinite/feat",
    baseHeadCommit: BASE_HASH,
    disposition: "pull-request",
    remoteHeadCommit: HASH,
    pullRequestUrl: "https://github.com/example/app/pull/42",
    summary: "Open PR matches reviewed head.",
  };

  for (const valid of [noPub, ownedBranch, pullRequest]) {
    assert.equal(deliveryReconciliationReportSchema.safeParse(valid).success, true);
    assert.equal(teamReportSchema.safeParse(valid).success, true);
  }
  for (const invalid of [
    { ...noPub, remoteHeadCommit: HASH },
    { ...noPub, pullRequestUrl: "https://github.com/example/app/pull/42" },
    { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "infinite/feat", baseHeadCommit: BASE_HASH, disposition: "owned-branch", summary: "Missing head" },
    { ...ownedBranch, pullRequestUrl: "https://github.com/example/app/pull/42" },
    { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "infinite/feat", baseHeadCommit: BASE_HASH, disposition: "pull-request", remoteHeadCommit: HASH, summary: "Missing PR URL" },
    { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "infinite/feat", baseHeadCommit: BASE_HASH, disposition: "pull-request", pullRequestUrl: "https://github.com/example/app/pull/42", summary: "Missing remote head" },
  ]) {
    assert.equal(deliveryReconciliationReportSchema.safeParse(invalid).success, false);
    assert.equal(teamReportSchema.safeParse(invalid).success, false);
  }
  const legacyOwnedBranch = { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "infinite/feat", baseHeadCommit: BASE_HASH, disposition: "owned-branch", summary: "Pre-upgrade worker report without remote head." };
  const legacyPullRequest = { kind: "delivery-reconciliation", headCommit: HASH, repository: "example/app", branch: "infinite/feat", baseHeadCommit: BASE_HASH, disposition: "pull-request", remoteHeadCommit: HASH, summary: "Pre-upgrade worker report without PR URL." };
  assert.equal(teamReportSchema.safeParse(legacyOwnedBranch).success, false);
  assert.equal(recordedTeamReportSchema.safeParse(legacyOwnedBranch).success, true);
  assert.equal(recordedTeamReportSchema.safeParse(legacyPullRequest).success, true);
  assert.equal(teamReportEnvelopeSchema.safeParse({ requestId: UUID, runId: UUID, memberId: UUID2, revision: 1, report: legacyOwnedBranch }).success, false);
  assert.equal(recordedTeamReportEnvelopeSchema.safeParse({ requestId: UUID, runId: UUID, memberId: UUID2, revision: 1, report: legacyOwnedBranch }).success, true);

  // @ts-expect-error approve-once cannot specify requestedPaths
  const invalidApprovePaths: PermissionDecisionReport = {
    kind: "permission-decision",
    decisionId: UUID,
    verdict: "approve-once",
    summary: "In scope.",
    requestedPaths: ["package.json"],
  };
  // @ts-expect-error no-publication cannot specify remoteHeadCommit
  const invalidNoPubRemote: DeliveryReconciliationReport = {
    kind: "delivery-reconciliation",
    headCommit: HASH,
    repository: "example/app",
    branch: "infinite/feat",
    baseHeadCommit: BASE_HASH,
    disposition: "no-publication",
    summary: "None.",
    remoteHeadCommit: HASH,
  };
  // @ts-expect-error pull-request requires pullRequestUrl
  const invalidPrMissingUrl: DeliveryReconciliationReport = {
    kind: "delivery-reconciliation",
    headCommit: HASH,
    repository: "example/app",
    branch: "infinite/feat",
    baseHeadCommit: BASE_HASH,
    disposition: "pull-request",
    remoteHeadCommit: HASH,
    summary: "Missing URL.",
  };
  assert.ok(invalidApprovePaths && invalidNoPubRemote && invalidPrMissingUrl);
});

test("TeamCheck, TeamPermissionAgentDecision, TeamPublication, and TeamProject preserve state constraints", () => {
  const runningCheck: TeamCheck = { command: CMD, status: "running", startedAt: AT, output: "", revision: 1, round: 0 };
  const passedCheck: TeamCheck = { command: CMD, status: "passed", startedAt: AT, finishedAt: LATER, exitCode: 0, output: "ok", revision: 1, round: 0 };
  const failedCheck: TeamCheck = {
    command: CMD,
    status: "failed",
    startedAt: AT,
    finishedAt: LATER,
    exitCode: 1,
    output: "fail",
    revision: 1,
    round: 1,
    scan: { bytes: 4, failureCount: 1, failures: [{ line: "not ok 1", detail: "boom" }] },
  };
  assert.ok(runningCheck && passedCheck && failedCheck);

  // @ts-expect-error running check cannot carry finishedAt
  const invalidRunningFinished: TeamCheck = {
    command: CMD,
    status: "running",
    startedAt: AT,
    output: "",
    revision: 1,
    finishedAt: LATER,
  };
  // @ts-expect-error passed check cannot carry scan
  const invalidPassedScan: TeamCheck = {
    command: CMD,
    status: "passed",
    startedAt: AT,
    finishedAt: LATER,
    output: "ok",
    revision: 1,
    scan: failedCheck.scan,
  };
  assert.ok(invalidRunningFinished && invalidPassedScan);

  const allowedAgent: TeamPermissionAgentDecision = {
    decisionId: "pd-1",
    requestId: "req-1",
    memberId: UUID,
    sessionId: UUID2,
    role: "implementer",
    promptId: 1,
    result: "allowed",
    delivery: "receipt",
    at: AT,
  };
  const ownerAgent: TeamPermissionAgentDecision = {
    decisionId: "pd-2",
    requestId: "req-2",
    memberId: UUID,
    sessionId: UUID2,
    role: "implementer",
    promptId: 2,
    result: "owner",
    interruptClass: "credentials",
    at: AT,
  };
  assert.ok(allowedAgent && ownerAgent);

  // @ts-expect-error allowed permission agent decision cannot carry reject code
  const invalidAllowedCode: TeamPermissionAgentDecision = {
    ...allowedAgent,
    code: "unsafe",
  };
  assert.ok(invalidAllowedCode);

  const publishedPub: TeamPublication = { repository: "example/app", branch: "infinite/feat", commit: HASH, publishedAt: AT };
  const failedPub: TeamPublication = {
    repository: "example/app",
    branch: "infinite/feat",
    failure: { commit: HASH, category: "network", attempts: 1, at: AT, retryAt: LATER },
  };
  assert.ok(publishedPub && failedPub);

  const parsedEstablish = teamProjectSchema.parse({ checks: [], establishChecks: true });
  assert.deepEqual(parsedEstablish, { checks: [], establishChecks: true });
  assert.equal(teamProjectSchema.safeParse({ checks: [CMD], establishChecks: true }).success, false);
  assert.equal(teamProjectSchema.safeParse({ checks: [], establishChecks: true, mainCheck: {} }).success, false);

  const claudeProfile = teamModelProfileSchema.parse({ id: "lead", label: "Lead", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" });
  const codexProfile = teamModelProfileSchema.parse({ id: "impl", label: "Impl", provider: "codex", model: "gpt-5.4", effort: "medium", tier: "light" });
  assert.deepEqual(Object.keys(claudeProfile), ["id", "label", "provider", "model", "effort", "tier"]);
  const lineup = teamLineupSchema.parse({
    coordinator: claudeProfile,
    integrator: claudeProfile,
    reviewer: claudeProfile,
    implementers: [codexProfile],
    judge: { id: "judge", label: "Judge", provider: "codex", model: "gpt-5.4-pro", effort: "high", tier: "strong" },
  });
  assert.equal(Object.keys(lineup).at(-1), "judge");
});

test("MissionFollowUp and BoardItem enforce state constraints at compile time", () => {
  const openFollowUp: MissionFollowUp = {
    id: UUID,
    dueAt: LATER,
    reason: "CI should finish",
    check: "Inspect PR checks",
    createdAt: AT,
    state: "open",
  };
  const firedFollowUp: MissionFollowUp = {
    id: UUID,
    dueAt: LATER,
    reason: "CI should finish",
    check: "Inspect PR checks",
    createdAt: AT,
    state: "fired",
    settledAt: LATER,
  };
  assert.ok(openFollowUp && firedFollowUp);

  // @ts-expect-error open follow-up cannot have settledAt
  const invalidOpenSettled: MissionFollowUp = {
    ...openFollowUp,
    settledAt: LATER,
  };
  // @ts-expect-error cancelled follow-up requires settledAt
  const invalidCancelledUnsettled: MissionFollowUp = {
    id: UUID,
    dueAt: LATER,
    reason: "x",
    check: "y",
    createdAt: AT,
    state: "cancelled",
  };
  assert.ok(invalidOpenSettled && invalidCancelledUnsettled);

  const missionRow: BoardItem = {
    kind: "mission",
    id: UUID,
    title: "Ship API",
    groupId: "core",
    projectName: "Core",
    column: "working",
    status: "working",
    detail: "Running subtask",
    createdAt: AT,
    updatedAt: LATER,
    subtasks: { total: 2, running: 1, done: 1 },
  };
  const teamRow: BoardItem = {
    kind: "team",
    id: UUID2,
    title: "Fix tests",
    groupId: "core",
    projectName: "Core",
    column: "review",
    status: "ready-for-review",
    detail: "Ready",
    createdAt: AT,
    updatedAt: LATER,
  };
  assert.ok(missionRow && teamRow);

  // @ts-expect-error goal board items cannot carry subtasks
  const invalidGoalSubtasks: BoardItem = {
    kind: "goal",
    id: UUID,
    title: "Goal",
    groupId: "core",
    projectName: "Core",
    column: "working",
    status: "running",
    detail: "Working",
    createdAt: AT,
    updatedAt: LATER,
    subtasks: { total: 1, running: 1, done: 0 },
  };
  // @ts-expect-error board items require canonical groupId
  const missingGroupBoardItem: BoardItem = {
    kind: "team",
    id: UUID2,
    title: "Missing group",
    projectName: "Core",
    column: "working",
    status: "implementing",
    detail: "Implementing",
    createdAt: AT,
    updatedAt: LATER,
  };
  assert.ok(invalidGoalSubtasks && missingGroupBoardItem);
});

test("GoalOutcomeInput and CreateGoal enforce outcome and standing constraints", () => {
  const plainOutcome: GoalOutcomeInput = {
    requestId: UUID,
    revision: 1,
    result: "achieved",
    summary: "Verified in production-like check",
    evidence: "All acceptance checks passed",
  };
  const continueOutcome: GoalOutcomeInput = {
    requestId: UUID,
    revision: 1,
    result: "not-achieved",
    summary: "Add edge-case coverage",
    evidence: "Missing retry case",
    verdictId: UUID2,
    continue: true,
  };
  assert.equal(goalOutcomeSchema.safeParse(plainOutcome).success, true);
  assert.equal(goalOutcomeSchema.safeParse(continueOutcome).success, true);
  assert.equal(goalOutcomeSchema.safeParse({ ...plainOutcome, verdictId: UUID2, continue: true }).success, false);
  assert.equal(goalOutcomeSchema.safeParse({ requestId: UUID, revision: 1, result: "not-achieved", summary: "s", evidence: "e", continue: true }).success, false);
  const parsedPlain = goalOutcomeSchema.parse({ summary: plainOutcome.summary, evidence: plainOutcome.evidence, revision: plainOutcome.revision, requestId: plainOutcome.requestId, result: plainOutcome.result });
  const parsedContinue = goalOutcomeSchema.parse({ continue: true, evidence: continueOutcome.evidence, summary: continueOutcome.summary, verdictId: continueOutcome.verdictId, result: continueOutcome.result, revision: continueOutcome.revision, requestId: continueOutcome.requestId });
  assert.deepEqual(Object.keys(parsedPlain), ["requestId", "revision", "result", "summary", "evidence"]);
  assert.deepEqual(Object.keys(parsedContinue), ["requestId", "revision", "result", "summary", "evidence", "verdictId", "continue"]);
  const digest = (body: GoalOutcomeInput) => createHash("sha256").update(JSON.stringify({ action: "outcome", ...body })).digest("hex");
  assert.equal(digest(parsedPlain), digest(plainOutcome));
  assert.equal(digest(parsedContinue), digest(continueOutcome));

  if (continueOutcome.continue === true) {
    const verdict: string = continueOutcome.verdictId;
    const result: "not-achieved" = continueOutcome.result;
    assert.equal(verdict, UUID2);
    assert.equal(result, "not-achieved");
  }

  const invalidContinueAchieved: GoalOutcomeInput = {
    requestId: UUID,
    revision: 1,
    result: "achieved",
    summary: "Done",
    evidence: "Proof",
    verdictId: UUID2,
    // @ts-expect-error continue outcome requires result not-achieved
    continue: true,
  };
  // @ts-expect-error continue outcome requires verdictId
  const invalidContinueNoVerdict: GoalOutcomeInput = {
    requestId: UUID,
    revision: 1,
    result: "not-achieved",
    summary: "Retry",
    evidence: "Gap",
    continue: true,
  };
  assert.ok(invalidContinueAchieved && invalidContinueNoVerdict);

  const finite = parseCreateGoal({
    requestId: UUID,
    projectId: "core",
    title: "Improve parser",
    objective: "Harden wire parser",
    successCriteria: "Reject invalid payloads",
  });
  assert.equal(finite.maxRuns, 3);
  assert.equal(finite.standing, undefined);
  const standing = parseCreateGoal({
    requestId: UUID2,
    projectId: "core",
    title: "Watch health",
    objective: "Keep checks green",
    successCriteria: "Checks stay green",
    standing: { shape: "objective", cadenceMinutes: 60 },
  });
  assert.deepEqual(standing.standing, { shape: "objective", cadenceMinutes: 60 });
  assert.equal(standing.maxRuns, undefined);
  assert.equal(createGoalSchema.safeParse({ ...standing, maxRuns: 2 }).success, false);
});

test("SessionHeadless, ExecutionState, SessionRuntime, and WorkerRequest enforce wire states", () => {
  const servedHeadless: SessionHeadless = { channel: true, allowlist: ["Read"] };
  const unservedHeadless: SessionHeadless = { channel: false, reason: "No hooks configured." };
  assert.equal(sessionHeadlessSchema.safeParse(servedHeadless).success, true);
  assert.equal(sessionHeadlessSchema.safeParse(unservedHeadless).success, true);
  assert.equal(sessionHeadlessSchema.safeParse({ channel: true, reason: "Unexpected" }).success, false);
  assert.equal(sessionHeadlessSchema.safeParse({ channel: false }).success, false);

  // @ts-expect-error served headless record cannot carry refusal reason
  const invalidServedReason: SessionHeadless = {
    channel: true,
    reason: "Unexpected",
  };
  // @ts-expect-error unserved headless record requires reason
  const invalidUnservedNoReason: SessionHeadless = { channel: false };
  assert.ok(invalidServedReason && invalidUnservedNoReason);

  const cloudOnline: ExecutionState = { location: "cloud", state: "online", cloudReady: true, reconciliation: "available" };
  const cloudPaused: ExecutionState = { location: "cloud", state: "paused", cloudReady: false, reason: "Reconnect failed." };
  const laptopPreparing: ExecutionState = { location: "laptop", state: "preparing", cloudReady: false, reason: "Syncing checkpoint" };
  assert.ok(cloudOnline && cloudPaused && laptopPreparing);

  const invalidLaptopReconcile: ExecutionState = {
    location: "laptop",
    state: "online",
    cloudReady: true,
    // @ts-expect-error laptop execution cannot carry reconciliation
    reconciliation: "available",
  };
  // @ts-expect-error cloud execution cannot enter connecting state
  const invalidCloudConnecting: ExecutionState = {
    location: "cloud",
    state: "connecting",
    cloudReady: false,
  };
  assert.ok(invalidLaptopReconcile && invalidCloudConnecting);

  const ptyRuntime: SessionRuntime = { id: UUID, location: "local", transport: "pty", nativeUi: "codex" };
  const cmuxRuntime: SessionRuntime = { id: UUID, location: "local", transport: "cmux" };
  assert.equal(sessionRuntimeSchema.safeParse(ptyRuntime).success, true);
  assert.equal(sessionRuntimeSchema.safeParse(cmuxRuntime).success, true);
  assert.equal(sessionRuntimeSchema.safeParse({ ...cmuxRuntime, nativeUi: "codex" }).success, false);
  const invalidCmuxNative: SessionRuntime = {
    id: UUID,
    location: "local",
    transport: "cmux",
    // @ts-expect-error cmux runtime cannot carry nativeUi
    nativeUi: "codex",
  };
  assert.ok(invalidCmuxNative);

  const actor = { id: `team-permission:${UUID}`, label: "Team permission" };
  const baseTeamAnswer = {
    op: "team-answer" as const,
    requestId: randomUUID(),
    decisionId: UUID,
    targetSessionId: UUID2,
    assignment: { runId: UUID, memberId: UUID2, revision: 1, role: "implementer" as const },
    targetCwd: "/home/dev/projects/example",
    expiresAt: LATER,
    policyHash: SHA256,
    promptId: 1,
    promptHash: SHA256,
    evidenceHash: SHA256,
    option: 1,
    actor,
    leaseId: "lease-1",
  };
  const reviewerAnswer: TeamAnswerWorkerRequest = { ...baseTeamAnswer, coordinatorMemberId: randomUUID() };
  const agentAccept: TeamAnswerWorkerRequest = { ...baseTeamAnswer, choice: "accept" };
  const agentReject: TeamAnswerWorkerRequest = { ...baseTeamAnswer, choice: "reject", text: "Rejected by policy." };
  const workerReviewer: WorkerRequest = reviewerAnswer;
  const workerAccept: WorkerRequest = agentAccept;
  const workerReject: WorkerRequest = agentReject;
  assert.ok(workerReviewer && workerAccept && workerReject);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse(reviewerAnswer).success, true);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse({ ...reviewerAnswer, requestId: "req-1" }).success, true);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse(agentAccept).success, true);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse(agentReject).success, true);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse({ ...reviewerAnswer, choice: "accept" }).success, false);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse({ ...agentAccept, text: "Not allowed on accept" }).success, false);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse({ ...agentReject, text: "bad\x00text" }).success, false);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse({ ...reviewerAnswer, assignment: { ...baseTeamAnswer.assignment, role: "mission-coordinator" } }).success, false);
  assert.equal(teamAnswerWorkerRequestSchema.safeParse(baseTeamAnswer).success, false);

  const invalidMixedTeamAnswer: TeamAnswerWorkerRequest = {
    ...baseTeamAnswer,
    coordinatorMemberId: UUID,
    // @ts-expect-error reviewer team-answer cannot also specify permission-agent choice
    choice: "accept",
  };
  // @ts-expect-error permission-agent accept cannot carry reject text
  const invalidAcceptText: WorkerRequest = { ...baseTeamAnswer, choice: "accept", text: "Not allowed on accept" };
  const invalidMissionCoordinatorAnswer: WorkerRequest = {
    ...baseTeamAnswer,
    coordinatorMemberId: UUID,
    // @ts-expect-error mission-coordinator cannot be targeted by team-answer
    assignment: { ...baseTeamAnswer.assignment, role: "mission-coordinator" },
  };
  assert.ok(invalidMixedTeamAnswer && invalidAcceptText && invalidMissionCoordinatorAnswer);

  const claimReq: WorkerControlRequestState = { op: "control", action: "claim", actor, takeover: true };
  const renewReq: WorkerControlRequestState = { op: "control", action: "renew", actor, leaseId: "lease-1" };
  const workerClaim: WorkerRequest = claimReq;
  const workerRenew: WorkerRequest = renewReq;
  assert.ok(workerClaim && workerRenew);
  assert.equal(workerControlRequestSchema.safeParse(claimReq).success, true);
  assert.equal(workerControlRequestSchema.safeParse(renewReq).success, true);
  assert.equal(workerControlRequestSchema.safeParse({ op: "control", action: "renew", actor }).success, false);
  assert.equal(workerControlRequestSchema.safeParse({ op: "control", action: "release", actor, leaseId: "lease-1", takeover: true }).success, false);
  // @ts-expect-error WorkerRequest renew requires leaseId
  const invalidWorkerRenew: WorkerRequest = { op: "control", action: "renew", actor };
  // @ts-expect-error WorkerRequest release forbids takeover
  const invalidWorkerReleaseTakeover: WorkerRequest = { op: "control", action: "release", actor, leaseId: "lease-1", takeover: true };
  assert.ok(invalidWorkerRenew && invalidWorkerReleaseTakeover);

  const exportReq: WorkerWorkspaceExportRequestState = { op: "workspace-export", method: "sync/export" };
  const blobReq: WorkerWorkspaceExportRequestState = { op: "workspace-export", method: "sync/blob", hash: SHA256 };
  const workerExport: WorkerRequest = exportReq;
  const workerBlob: WorkerRequest = blobReq;
  assert.ok(workerExport && workerBlob);
  assert.equal(workerWorkspaceExportRequestSchema.safeParse(exportReq).success, true);
  assert.equal(workerWorkspaceExportRequestSchema.safeParse(blobReq).success, true);
  assert.equal(workerWorkspaceExportRequestSchema.safeParse({ op: "workspace-export", method: "sync/export", hash: SHA256 }).success, false);
  assert.equal(workerWorkspaceExportRequestSchema.safeParse({ op: "workspace-export", method: "sync/blob" }).success, false);
  // @ts-expect-error WorkerRequest sync/export forbids hash
  const invalidWorkerExportHash: WorkerRequest = { op: "workspace-export", method: "sync/export", hash: SHA256 };
  // @ts-expect-error WorkerRequest sync/blob requires hash
  const invalidWorkerBlobNoHash: WorkerRequest = { op: "workspace-export", method: "sync/blob" };
  assert.ok(invalidWorkerExportHash && invalidWorkerBlobNoHash);
});
