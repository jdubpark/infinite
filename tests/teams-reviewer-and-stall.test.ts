import test from "node:test";
import type { Prompt } from "@infinite/attention";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { waitFor } from "./helpers.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { TeamError, memberStallReason } from "../packages/host/src/teams.js";
import { createTeamSchema, teamLineupSchema, type TeamMember, type TeamModelProfile, type TeamRun } from "../packages/host/src/team-types.js";
import { permissionAuthorityHash, permissionEvidenceHash, permissionReuseKey } from "../packages/host/src/team-permissions.js";
import { collectPermissionEvidence } from "../packages/host/src/team-permission-evidence.js";
import { limitLineup as fallbackLineup, mixedLineup, fixture } from "./team-fixture.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";

function permissionWorkspaceEvidenceHash(prompt: Prompt, cwd: string, changedPaths: string[]) {
  const evidence = collectPermissionEvidence({ prompt, cwd, changedPaths });
  return createHash("sha256").update(JSON.stringify({ changedPaths, evidence: evidence.digest })).digest("hex");
}

test("an identical approved permission request reuses the review and delivers once", async () => {
  const f = schedulerFixture();
  try {
    const target = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    const priorPrompt = { ...prompt, id: 99, hash: "c".repeat(64) };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
    const policyHash = createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex");
    const sourceCoordinatorId = randomUUID();
    const prior = { id: randomUUID(), revision: 1, policyHash, targetMemberId: target.memberId, targetSessionId: target.sessionId,
      targetCwd: target.cwd, promptId: priorPrompt.id, promptHash: priorPrompt.hash!, evidenceHash: permissionEvidenceHash(priorPrompt),
      workspaceEvidenceHash: permissionWorkspaceEvidenceHash(priorPrompt, target.cwd, []),
      reuseKey: permissionReuseKey({ policyHash, prompt: priorPrompt, option: 0, changedPaths: [], acceptedChecks: null }), prompt: priorPrompt,
      reviewerProfileHash: createHash("sha256").update(JSON.stringify(f.run.lineup.coordinator)).digest("hex"), authorityHash: permissionAuthorityHash(f.run.permissions, []),
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: sourceCoordinatorId,
      answerRequestId: randomUUID(), status: "answered" as const, verdict: "approve-once" as const };
    f.run.permissionDecisions = [prior];
    (f.manager as any).meta = () => ({ session: { cwd: target.cwd, team: { runId: f.run.id, memberId: target.memberId,
      revision: target.revision, role: target.role } } });
    let deliveries = 0;
    let deliveredCoordinatorId: string | undefined;
    (f.manager as any).answerTeamPermission = async (_sessionId: string, _requestId: string, _assignment: unknown, decision: { coordinatorMemberId?: string }, _current?: unknown, sourceCoordinatorMemberId?: string) => {
      deliveries++; assert.equal(decision.coordinatorMemberId, undefined); deliveredCoordinatorId = sourceCoordinatorMemberId;
      return { requestId: _requestId, state: "delivered", result: "closed", seq: 1 };
    };
    f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { record(id: string): unknown; maybeStartPermissionReview(stored: unknown, member: typeof target): Promise<boolean> };
    assert.equal(await scheduler.maybeStartPermissionReview(scheduler.record(f.run.id), target), true);
    const result = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[1]?.status === "answered");
    assert.equal(result.members.length, 1, "reuse does not start another reviewer");
    assert.equal(result.permissionDecisions?.[1].reusedFromDecisionId, prior.id);
    assert.equal(result.permissionDecisions?.[1].coordinatorMemberId, undefined, "the persisted reused decision has no coordinator assignment");
    assert.equal(result.permissionDecisions?.[1].verdict, undefined);
    assert.equal(deliveries, 1);
    assert.equal(deliveredCoordinatorId, sourceCoordinatorId, "delivery carries the linked reviewer's identity transiently");
    assert.ok(result.events.some(event => event.text === "An identical one-shot request was approved from the recorded review."));
  } finally { f.close(); }
});

test("reused approval observes invalidation during manager preflight", async () => {
  const f = schedulerFixture();
  try {
    const target = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    const priorPrompt = { ...prompt, id: 99, hash: "c".repeat(64) };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
    const policyHash = createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex");
    const prior = { id: randomUUID(), revision: 1, policyHash, targetMemberId: target.memberId, targetSessionId: target.sessionId,
      targetCwd: target.cwd, promptId: priorPrompt.id, promptHash: priorPrompt.hash!, evidenceHash: permissionEvidenceHash(priorPrompt),
      workspaceEvidenceHash: permissionWorkspaceEvidenceHash(priorPrompt, target.cwd, []),
      reuseKey: permissionReuseKey({ policyHash, prompt: priorPrompt, option: 0, changedPaths: [], acceptedChecks: null }), prompt: priorPrompt,
      reviewerProfileHash: createHash("sha256").update(JSON.stringify(f.run.lineup.coordinator)).digest("hex"), authorityHash: permissionAuthorityHash(f.run.permissions, []),
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: randomUUID(),
      answerRequestId: randomUUID(), status: "answered" as const, verdict: "approve-once" as const };
    f.run.permissionDecisions = [prior]; f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { record(id: string): { run: TeamRun }; maybeStartPermissionReview(stored: unknown, member: typeof target): Promise<boolean> };
    const stored = scheduler.record(f.run.id);
    (f.manager as any).meta = () => ({ session: { cwd: target.cwd, team: { runId: f.run.id, memberId: target.memberId,
      revision: target.revision, role: target.role } } });
    let preflights = 0, sends = 0;
    (f.manager as any).answerTeamPermission = async (_sessionId: string, requestId: string, _assignment: unknown, decision: { status: string }) => {
      preflights++;
      assert.equal(decision.status, "answering");
      stored.run.permissionDecisions![1]!.status = "uncertain";
      await Promise.resolve();
      if (decision.status !== "answering") throw Object.assign(new Error("The decision was invalidated before send"), { code: "control-lost" });
      sends++;
      return { requestId, state: "delivered", result: "closed", seq: 1 };
    };
    assert.equal(await scheduler.maybeStartPermissionReview(stored, target), true);
    const result = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[1]?.status === "uncertain");
    assert.equal(preflights, 1);
    assert.equal(sends, 0, "an invalidated reused decision cannot pass the manager's final preflight");
    assert.equal(result.permissionDecisions?.[1].reusedFromDecisionId, prior.id);
  } finally { f.close(); }
});

test("permission reuse rejects changed evidence, task, role, and revision mismatches", async () => {
  for (const mismatch of ["changed paths", "task id", "changed source contents", "role", "revision", "working directory", "reviewer profile", "owner answer"] as const) {
    const f = schedulerFixture();
    try {
      const target = f.run.members[0];
      const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
        title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
        options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
      const priorPrompt = { ...prompt, id: 99, hash: "c".repeat(64) };
      f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
      f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
      if (mismatch === "changed paths") writeFileSync(join(target.cwd, "new-source.ts"), "export {}\n");
      if (mismatch === "changed source contents") {
        writeFileSync(join(target.cwd, "package.json"), JSON.stringify({ scripts: { check: "node check.js" } }));
        writeFileSync(join(target.cwd, "check.js"), "process.exitCode = 0;\n");
        prompt.detail = "Environment: local\n$ npm run check";
        priorPrompt.detail = prompt.detail;
      }
      else if (mismatch === "task id") target.taskId = "current-task";
      else if (mismatch === "revision") { f.run.revision = 2; target.revision = 2; }
      const sourceTarget = mismatch === "role"
        ? { ...target, memberId: randomUUID(), sessionId: randomUUID(), role: "integrator" as const }
        : target;
      if (sourceTarget !== target) f.run.members.push(sourceTarget);
      f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
      const policyHash = createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex");
      const priorChangedPaths = mismatch === "changed source contents" ? ["check.js", "package.json"] : [];
      const priorKey = permissionReuseKey({ policyHash, prompt: priorPrompt, option: 0,
        ...(mismatch === "task id" ? { targetTaskId: "earlier-task" } : {}), changedPaths: priorChangedPaths, acceptedChecks: null });
      const reviewerProfileHash = createHash("sha256").update(JSON.stringify(f.run.lineup.coordinator)).digest("hex");
      const prior = { id: randomUUID(), revision: 1, policyHash, targetMemberId: sourceTarget.memberId,
        targetSessionId: sourceTarget.sessionId, targetCwd: mismatch === "working directory" ? join(sourceTarget.cwd, "..", "elsewhere") : sourceTarget.cwd,
        promptId: priorPrompt.id, promptHash: priorPrompt.hash!,
        evidenceHash: permissionEvidenceHash(priorPrompt), workspaceEvidenceHash: permissionWorkspaceEvidenceHash(priorPrompt, sourceTarget.cwd, priorChangedPaths),
        reuseKey: priorKey, prompt: priorPrompt, option: 0,
        reviewerProfileHash: mismatch === "reviewer profile" ? "d".repeat(64) : reviewerProfileHash,
        authorityHash: permissionAuthorityHash(f.run.permissions, []),
        expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: randomUUID(), answerRequestId: randomUUID(),
        status: "answered" as const, verdict: "approve-once" as const };
      f.run.permissionDecisions = [prior];
      if (mismatch === "owner answer") f.run.decisions.push({ id: randomUUID(), memberId: target.memberId, revision: 1, question: "Run the check again?",
        options: ["yes", "no"], createdAt: new Date().toISOString(), answer: "No. Do not run that command again.", answeredBy: "owner", answeredAt: new Date().toISOString() });
      if (mismatch === "changed source contents") writeFileSync(join(target.cwd, "check.js"), "process.exitCode = 1;\n");
      f.writeTeam();
      const teams = f.openTeam();
      const scheduler = teams as unknown as { record(id: string): unknown; maybeStartPermissionReview(stored: unknown, member: typeof target): Promise<boolean> };
      assert.equal(await scheduler.maybeStartPermissionReview(scheduler.record(f.run.id), target), false);
      const result = teams.get(f.run.id), fresh = result.permissionDecisions?.[1];
      assert.equal(result.members.length, mismatch === "role" ? 2 : 1);
      assert.equal(fresh?.status, "escalated");
      assert.equal(fresh?.reusedFromDecisionId, undefined);
      assert.equal(fresh?.verdict, undefined, "a host-side provider configuration failure is not a reviewer verdict");
      assert.equal(fresh?.reuseKey === priorKey, ["changed source contents", "role", "revision", "working directory", "reviewer profile", "owner answer"].includes(mismatch));
      assert.match(fresh?.reason ?? "", /provider is not configured/);
    } finally { f.close(); }
  }
});

test("an identical reviewer escalation is recorded and reused directly", async () => {
  const f = schedulerFixture();
  try {
    const target = f.run.members[0];
    const prompt: Prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] };
    const priorPrompt = { ...prompt, id: 99, hash: "c".repeat(64) };
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
    const policyHash = createHash("sha256").update(JSON.stringify(f.run.permissions)).digest("hex"), reviewerId = randomUUID();
    const prior = { id: randomUUID(), revision: 1, policyHash, targetMemberId: target.memberId, targetSessionId: target.sessionId,
      targetCwd: target.cwd, promptId: priorPrompt.id, promptHash: priorPrompt.hash!, evidenceHash: permissionEvidenceHash(priorPrompt),
      workspaceEvidenceHash: permissionWorkspaceEvidenceHash(priorPrompt, target.cwd, []),
      reuseKey: permissionReuseKey({ policyHash, prompt: priorPrompt, option: 0, changedPaths: [], acceptedChecks: null }), prompt: priorPrompt,
      option: 0, expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: reviewerId,
      reviewerProfileHash: createHash("sha256").update(JSON.stringify(f.run.lineup.coordinator)).digest("hex"), authorityHash: permissionAuthorityHash(f.run.permissions, []),
      answerRequestId: randomUUID(), status: "escalated" as const, verdict: "escalate" as const };
    f.run.permissionDecisions = [prior]; f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { record(id: string): unknown; maybeStartPermissionReview(stored: unknown, member: typeof target): Promise<boolean> };
    assert.equal(await scheduler.maybeStartPermissionReview(scheduler.record(f.run.id), target), false);
    const result = teams.get(f.run.id), reused = result.permissionDecisions?.[1];
    assert.equal(result.members.length, 1);
    assert.equal(reused?.status, "escalated");
    assert.equal(reused?.verdict, undefined);
    assert.equal(reused?.reusedFromDecisionId, prior.id);
    assert.match(reused?.reason ?? "", new RegExp(prior.id));
    assert.ok(result.events.some(event => event.text === "An identical request was already escalated by the reviewer; it remains with the user."));
  } finally { f.close(); }
});

test("a member back from an outage into a delegable prompt runs again and gets a permission decision", async () => {
  const f = schedulerFixture();
  try {
    f.run.members[0].status = "unavailable";
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of the accepted checks.", maxDecisions: 2 };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" } };
    f.state.attention.state = "needs-you";
    f.state.attention.prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" }] };
    f.writeTeam();
    const teams = f.openTeam(); teams.start();
    const result = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated");
    assert.equal(result.members[0].status, "running");
    assert.equal(result.permissionDecisions?.[0].status, "escalated");
    assert.match(result.permissionDecisions?.[0].reason ?? "", /permission reviewer provider is not configured/);
  } finally { f.close(); }
});

test("a configured permission reviewer launches from its profile and a later profile change escalates its decision", async () => {
  const f = schedulerFixture();
  try {
    f.run.members[0].status = "unavailable";
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of the accepted checks.", maxDecisions: 2 };
    f.run.headCommit = f.run.baseCommit;
    const reviewerProfile: TeamModelProfile = { id: "permission-reviewer", label: "Permission reviewer", provider: "claude",
      model: "claude-haiku-5-5", effort: "high", tier: "light" };
    f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, tier: "light" }, permissionReviewer: reviewerProfile };
    f.config.agents.claude = { command: "claude", args: [] };
    f.state.attention.state = "needs-you";
    f.state.attention.prompt = { id: 1, kind: "permission", source: "screen", hash: "a".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" }] };
    f.writeTeam();
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.status === "blocked" ||
      run.permissionDecisions?.[0]?.status === "reviewing" && run.members.some(member => member.role === "permission-coordinator" && member.status === "running"));
    if (assigned.status === "blocked") {
      const failed = f.readRecord<{ pending?: { failure?: { reason?: string } } }>("team", f.run.id);
      assert.fail(failed.pending?.failure?.reason ?? JSON.stringify(assigned));
    }
    const reviewer = assigned.members.find(member => member.role === "permission-coordinator")!;
    const decision = assigned.permissionDecisions![0];
    assert.equal(reviewer.modelProfile?.id, reviewerProfile.id);
    assert.equal(decision.reviewerProfileId, reviewerProfile.id);
    assert.equal(decision.reviewerProfileHash, createHash("sha256").update(JSON.stringify(reviewerProfile)).digest("hex"));
    assert.equal(f.launches.find(launch => launch.requestId === reviewer.sessionId)?.profile?.id, reviewerProfile.id);

    teams.close(); await teams.idle();
    const stored = f.readRecord<{ run: TeamRun; [key: string]: unknown }>("team", f.run.id);
    stored.run.lineup!.permissionReviewer = { ...reviewerProfile, id: "alternate-reviewer", model: "claude-sonnet-4-5" };
    f.writeRecord("team", f.run.id, stored);

    const restarted = f.openTeam();
    f.report(reviewer.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: reviewer.memberId, revision: reviewer.revision,
      report: { kind: "permission-decision", decisionId: decision.id, verdict: "approve-once", summary: "The one-shot request matches the assigned scope." } });
    restarted.start();
    const escalated = await waitFor(async () => restarted.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated");
    assert.equal(escalated.permissionDecisions?.[0].reason, "The permission reviewer profile changed since this decision was assigned.");
    assert.equal(f.permissionAnswers(), 0, "A changed reviewer profile cannot authorize an answer to the target session");
  } finally { f.close(); }
});

function configurePermissionReviewFixture(f: ReturnType<typeof schedulerFixture>) {
  f.run.members[0].status = "unavailable";
  f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of accepted checks.", maxDecisions: 3 };
  f.run.headCommit = f.run.baseCommit;
  const profile: TeamModelProfile = { id: "permission-reviewer", label: "Permission reviewer", provider: "claude", model: "claude-haiku-5-5", effort: "high", tier: "light" };
  f.run.lineup = { ...fallbackLineup, coordinator: { ...fallbackLineup.coordinator, tier: "light" }, permissionReviewer: profile };
  f.config.agents.claude = { command: "claude", args: [] };
  const prompt = (id: number, command: string): Prompt => ({ id, kind: "permission", source: "screen", hash: String.fromCharCode(96 + id).repeat(64), pinned: true, acceptsText: false,
    title: "Would you like to run the following command?", detail: `Environment: local\n$ ${command}`,
    options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No (esc)", role: "reject" }] });
  f.state.attention.state = "needs-you";
  f.state.attention.prompt = prompt(1, "npm test");
  f.writeTeam();
  return prompt;
}

for (const outcome of ["redraw", "human control", "no change"] as const) {
  test(`collapsed Codex recovery waits for the worker screen scan: ${outcome}`, async t => {
    const f = schedulerFixture();
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    try {
      const prompt = configurePermissionReviewFixture(f);
      f.state.attention.prompt = { ...prompt(1, "npm test"), kind: "menu", title: "[… 4 lines] ^a view all", acceptsText: true,
        options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" },
          { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" }] };
      let expansions = 0;
      Object.assign(f.manager, { expandTeamPermission: async (_sessionId: string, requestId: string) => {
        expansions++;
        return { requestId, state: "delivered", seq: 1 };
      } });
      const teams = f.openTeam();
      const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
      const tick = async (ms: number) => {
        t.mock.timers.tick(ms);
        await scheduler.step(scheduler.record(f.run.id));
      };
      await tick(0);
      await tick(500);
      await tick(500);
      const waiting = teams.get(f.run.id);
      assert.equal(waiting.recovery, undefined, "the worker can still show the original menu at the one-second tick");
      assert.equal(waiting.permissionDecisions?.length ?? 0, 0);
      if (outcome === "redraw") f.state.attention.prompt = prompt(2, "npm test");
      if (outcome === "human control") f.state.control = { id: randomUUID(), label: "Owner", expiresAt: Date.now() + 10_000 };
      await tick(500);
      if (outcome === "no change") {
        await tick(500);
        const run = f.readRecord<{ run: TeamRun }>("team", f.run.id).run;
        assert.equal(run.permissionRecovery?.requests[0].expansion?.rereads, 3);
        assert.equal(run.recovery?.source.code, "permission-recovery");
      } else if (outcome === "human control") {
        const run = teams.get(f.run.id);
        assert.equal(run.permissionRecovery?.outcomes[0]?.decision, "owner-control-took-over");
        assert.equal(run.recovery, undefined);
      } else {
        t.mock.timers.reset();
        const run = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing");
        assert.deepEqual(run.permissionDecisions?.map(item => item.promptId), [2]);
        assert.equal(run.recovery, undefined);
      }
      assert.equal(expansions, 1);
      assert.equal(f.permissionAnswers(), 0);
    } finally { f.close(); }
  });
}

test("sequential permission prompts reuse one reviewer and resume its observed native session", { timeout: 30000 }, async () => {
  const f = schedulerFixture();
  try {
    const prompt = configurePermissionReviewFixture(f);
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing" &&
      run.members.some(member => member.role === "permission-coordinator" && member.status === "running") && f.launches.length > 0);
    const reviewer = assigned.members.find(member => member.role === "permission-coordinator")!;
    const firstDecision = assigned.permissionDecisions![0];
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].continuation?.mode ?? "start", "start");

    const firstNativeId = f.launches[0].continuation!.nativeSessionId;
    f.exposeNativeSession(reviewer.sessionId, firstNativeId);
    f.report(reviewer.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: reviewer.memberId, revision: reviewer.revision,
      report: { kind: "permission-decision", decisionId: firstDecision.id, verdict: "escalate", summary: "The command is outside the approved scope." } });
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated" && run.members.some(member => member.memberId === reviewer.memberId && member.status === "waiting"));

    f.state.attention.prompt = prompt(2, "npm run build");
    const launchesBefore = f.launches.length;
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): { run: TeamRun } };
    scheduler.record(f.run.id).run.headCommit = "f".repeat(40);
    await scheduler.step(scheduler.record(f.run.id));
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.length === 2 && f.launches.length > launchesBefore);

    const result = teams.get(f.run.id);
    const persisted = f.readRecord<{ run: TeamRun }>("team", f.run.id).run;
    const secondDecision = persisted.permissionDecisions![1];
    const sameReviewer = persisted.members.find(member => member.memberId === reviewer.memberId)!;
    assert.equal(result.members.filter(member => member.role === "permission-coordinator" && member.revision === 1).length, 1);
    assert.equal(secondDecision.coordinatorMemberId, reviewer.memberId);
    assert.equal(secondDecision.coordinatorSessionId, f.launches.at(-1)!.requestId);
    assert.equal(f.launches.at(-1)!.continuation?.mode, "resume");
    assert.equal(f.launches.at(-1)!.continuation?.nativeSessionId, firstNativeId);
    assert.match(f.launches.at(-1)!.prompt, /npm run build/);
    assert.match(f.launches.at(-1)!.prompt, /continuing the same assignment/);
    assert.doesNotMatch(f.launches.at(-1)!.prompt, /Owner-authorized permission scope/);
    assert.doesNotMatch(f.launches.at(-1)!.prompt, /npm test/);
    assert.doesNotMatch(f.launches.at(-1)!.prompt, /Codex sandbox guidance/);
    assert.ok(f.launches.at(-1)!.prompt.length < f.launches[0].prompt.length, "A resumed turn receives a short follow-up prompt");
    assert.equal(sameReviewer.turns?.length, 2);
    assert.deepEqual(sameReviewer.turns?.map(turn => turn.decisionId), [firstDecision.id, secondDecision.id]);
    assert.deepEqual(sameReviewer.turns?.map(turn => turn.mode), ["start", "resume"]);
    assert.ok(sameReviewer.turns?.every(turn => turn.sessionId && Number.isFinite(Date.parse(turn.startedAt))));
  } finally { f.close(); }
});

test("a delivered permission decision returns its reviewer to waiting", { timeout: 30000 }, async () => {
  const f = schedulerFixture();
  try {
    configurePermissionReviewFixture(f);
    const target = f.run.members[0], meta = f.manager.meta;
    f.manager.meta = (sessionId => sessionId === target.sessionId ? { session: { team: {
      runId: target.runId, memberId: target.memberId, revision: target.revision, role: target.role,
    }, cwd: target.cwd } } : meta(sessionId)) as typeof f.manager.meta;
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing" &&
      run.members.some(member => member.role === "permission-coordinator" && member.status === "running") && f.launches.length > 0);
    const reviewer = assigned.members.find(member => member.role === "permission-coordinator")!;
    f.exposeNativeSession(reviewer.sessionId, f.launches[0].continuation!.nativeSessionId);
    f.report(reviewer.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: reviewer.memberId, revision: reviewer.revision,
      report: { kind: "permission-decision", decisionId: assigned.permissionDecisions![0].id, verdict: "approve-once", summary: "The one-time check is in scope." } });

    const delivered = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "answered" &&
      run.members.some(member => member.memberId === reviewer.memberId && member.status === "waiting"));
    assert.equal(f.permissionAnswers(), 1);
    assert.equal(delivered.members.filter(member => member.role === "permission-coordinator").length, 1);
  } finally { f.close(); }
});

test("a failed reviewer resume retries the same turn once with a fresh start and complete assignment", { timeout: 30000 }, async () => {
  const f = schedulerFixture();
  try {
    const prompt = configurePermissionReviewFixture(f);
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing" &&
      run.members.some(member => member.role === "permission-coordinator" && member.status === "running") && f.launches.length > 0);
    const reviewer = assigned.members.find(member => member.role === "permission-coordinator")!;
    const firstDecision = assigned.permissionDecisions![0], nativeId = f.launches[0].continuation!.nativeSessionId;
    f.exposeNativeSession(reviewer.sessionId, nativeId);
    f.report(reviewer.sessionId, { requestId: randomUUID(), runId: f.run.id, memberId: reviewer.memberId, revision: reviewer.revision,
      report: { kind: "permission-decision", decisionId: firstDecision.id, verdict: "escalate", summary: "Escalated to the owner." } });
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated" && run.members.some(member => member.memberId === reviewer.memberId && member.status === "waiting"));
    f.state.attention.prompt = prompt(2, "npm run build");

    const before = f.launches.length;
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    await scheduler.step(scheduler.record(f.run.id));
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.length === 2 && f.launches.length >= before + 1);
    const attempts = f.launches.slice(before);
    assert.equal(attempts[0].continuation?.mode, "resume");
    const resumedSessionId = attempts[0].requestId;
    f.exitWithoutNativeSession(resumedSessionId);
    await scheduler.step(scheduler.record(f.run.id));
    await waitFor(async () => teams.get(f.run.id), run => f.launches.length >= before + 2 && f.launches.at(-1)?.continuation?.mode === "start");
    const retried = f.launches.at(-1)!;
    assert.notEqual(retried.continuation?.nativeSessionId, nativeId);
    assert.match(retried.prompt, /targetAssignment/);
    assert.match(retried.prompt, /npm run build/);
    const persisted = f.readRecord<{ run: TeamRun }>("team", f.run.id).run;
    assert.equal(persisted.permissionDecisions?.[1].coordinatorSessionId, retried.requestId);
    assert.equal(persisted.permissionDecisions?.[1].status, "reviewing");
    assert.equal(teams.get(f.run.id).members.filter(member => member.memberId === reviewer.memberId).length, 1);
  } finally { f.close(); }
});

test("an expired reviewer turn waits, and the next qualifying prompt starts a new turn", { timeout: 30000 }, async () => {
  const f = schedulerFixture();
  try {
    const prompt = configurePermissionReviewFixture(f);
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing" &&
      run.members.some(member => member.role === "permission-coordinator" && member.status === "running") && f.launches.length > 0);
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    const stored = scheduler.record(f.run.id) as { run: TeamRun };
    const reviewer = stored.run.members.find(member => member.role === "permission-coordinator")!;
    const nativeSessionId = f.launches[0].continuation!.nativeSessionId;
    f.exposeNativeSession(reviewer.sessionId, nativeSessionId);
    reviewer.startedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    await scheduler.step(stored);
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "escalated" && run.members.some(member => member.memberId === reviewer.memberId && member.status === "waiting"));

    f.state.attention.prompt = prompt(2, "npm run build");
    const before = f.launches.length;
    await scheduler.step(scheduler.record(f.run.id));
    await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.length === 2 && f.launches.length > before);
    const persisted = f.readRecord<{ run: TeamRun }>("team", f.run.id).run;
    const currentReviewer = persisted.members.find(member => member.memberId === reviewer.memberId)!;
    const result = teams.get(f.run.id);
    assert.equal(result.members.filter(member => member.role === "permission-coordinator" && member.revision === 1).length, 1);
    assert.deepEqual(currentReviewer.turns?.map(turn => turn.mode), ["start", "resume"]);
    assert.equal(currentReviewer.turns?.length, 2);
    assert.equal(currentReviewer.turns?.[1].decisionId, persisted.permissionDecisions?.[1].id);
    assert.equal(f.launches.at(-1)!.continuation?.mode, "resume");
    assert.equal(f.launches.at(-1)!.continuation?.nativeSessionId, nativeSessionId);
  } finally { f.close(); }
});

test("a run revision change stops its prior reviewer and assigns a fresh reviewer", { timeout: 30000 }, async () => {
  const f = schedulerFixture();
  try {
    const prompt = configurePermissionReviewFixture(f);
    const teams = f.openTeam(); teams.start();
    const assigned = await waitFor(async () => teams.get(f.run.id), run => run.permissionDecisions?.[0]?.status === "reviewing" &&
      run.members.some(member => member.role === "permission-coordinator" && member.status === "running") && f.launches.length > 0);
    const prior = assigned.members.find(member => member.role === "permission-coordinator")!;
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };

    const stored = scheduler.record(f.run.id) as { run: TeamRun };
    stored.run.revision = 2;
    stored.run.members[0].revision = 2;
    const target = stored.run.members[0];
    (f.manager as any).meta = () => ({ session: { cwd: target.cwd, team: { runId: f.run.id, memberId: target.memberId, revision: 2, role: target.role } } });
    f.state.attention.prompt = prompt(2, "npm run build");
    await scheduler.step(stored);
    await waitFor(async () => teams.get(f.run.id), run => run.members.some(member => member.role === "permission-coordinator" && member.revision === 2 && member.memberId !== prior.memberId));
    const result = teams.get(f.run.id);
    assert.equal(result.members.find(member => member.memberId === prior.memberId)!.status, "stopped");
    assert.equal(result.members.filter(member => member.role === "permission-coordinator" && member.revision === 2).length, 1);
    assert.equal(f.launches.at(-1)!.continuation?.mode ?? "start", "start");
  } finally { f.close(); }
});

for (const [ending, minutes, event] of [
  ["its request is obsolete", 0, /could not be confirmed stopped/],
  ["its review window expires", 6, /exceeded its review window/],
] as const) {
  test(`a permission coordinator that does not exit after ${ending} stays unavailable and is reported once`, async () => {
    const f = schedulerFixture();
    try {
      const at = new Date().toISOString(), manager = f.run.members[0];
      manager.startedAt = at; f.state.attention.lastActivityAt = at;
      const coordinator = { ...manager, memberId: randomUUID(), role: "permission-coordinator" as const, title: "Permission coordinator",
        startedAt: new Date(Date.now() - minutes * 60000).toISOString() };
      f.run.members.push(coordinator);
      f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of the accepted checks.", maxDecisions: 2 };
      f.run.permissionDecisions = [{ id: randomUUID(), revision: 1, policyHash: "a".repeat(64), authorityHash: permissionAuthorityHash(f.run.permissions, []), targetMemberId: randomUUID(), targetSessionId: randomUUID(),
        targetCwd: coordinator.cwd, promptId: 1, promptHash: "b".repeat(64), evidenceHash: "c".repeat(64), option: 0,
        prompt: { id: 1, kind: "permission", source: "screen", hash: "b".repeat(64), pinned: true, acceptsText: false,
          title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
          options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" }, { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" }] },
        expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: coordinator.memberId, answerRequestId: randomUUID(), status: "reviewing" }];
      if (minutes > 0) {
        const decision = f.run.permissionDecisions[0];
        decision.targetMemberId = manager.memberId; decision.targetSessionId = manager.sessionId;
        decision.evidenceHash = permissionEvidenceHash(decision.prompt);
        f.state.attention.state = "needs-you"; f.state.attention.prompt = decision.prompt;
      }
      f.manager.stopTeamSession = async () => f.manager.state();
      f.writeTeam();
      const teams = f.openTeam();
      const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
      for (let pass = 0; pass < 3; pass++) await scheduler.step(scheduler.record(f.run.id));
      const result = teams.get(f.run.id);
      assert.equal(result.members[1].status, "unavailable");
      assert.equal(result.permissionDecisions?.[0].status, "escalated");
      const reported = result.events.filter(item => /permission coordinator/.test(item.text));
      assert.equal(reported.length, 1, JSON.stringify(reported));
      assert.match(reported[0].text, event);
    } finally { f.close(); }
  });
}

test("a permission coordinator back from an outage during a current review runs again", async () => {
  const f = schedulerFixture();
  try {
    const at = new Date().toISOString(), target = f.run.members[0];
    target.startedAt = at; f.state.attention.lastActivityAt = at;
    const idle = structuredClone(f.state);
    const prompt = { id: 1, kind: "permission" as const, source: "screen" as const, hash: "b".repeat(64), pinned: true, acceptsText: false,
      title: "Would you like to run the following command?", detail: "Environment: local\n$ npm run check",
      options: [{ index: 0, label: "Yes, proceed (y)", role: "accept" as const }, { index: 1, label: "No, and tell Codex what to do differently (esc)", role: "reject-with-feedback" as const }] };
    f.state.attention.state = "needs-you"; f.state.attention.prompt = prompt;
    const coordinator = { ...target, memberId: randomUUID(), sessionId: randomUUID(), role: "permission-coordinator" as const,
      title: "Permission coordinator", status: "unavailable" as const };
    f.run.members.push(coordinator);
    f.run.permissions = { mode: "coordinator", scope: "Approve one-time runs of the accepted checks.", maxDecisions: 2 };
    f.run.permissionDecisions = [{ id: randomUUID(), revision: 1, policyHash: "a".repeat(64), authorityHash: permissionAuthorityHash(f.run.permissions, []), targetMemberId: target.memberId, targetSessionId: target.sessionId,
      targetCwd: target.cwd, promptId: prompt.id, promptHash: prompt.hash, evidenceHash: permissionEvidenceHash(prompt), prompt, option: 0,
      expiresAt: new Date(Date.now() + 5 * 60000).toISOString(), coordinatorMemberId: coordinator.memberId, answerRequestId: randomUUID(), status: "reviewing" }];
    const targetState = f.manager.state, targetEvents = f.manager.events;
    f.manager.state = async (sessionId?: string) => sessionId === coordinator.sessionId ? structuredClone(idle) : targetState();
    f.manager.events = (sessionId: string, after: number, limit: number, types?: Set<string>) =>
      sessionId === coordinator.sessionId ? { events: [], cursor: after, more: false } : targetEvents(sessionId, after, limit, types);
    f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    await scheduler.step(scheduler.record(f.run.id));
    const result = teams.get(f.run.id);
    assert.equal(result.members[1].status, "running");
    assert.equal(result.permissionDecisions?.[0].status, "reviewing");
    assert.deepEqual(result.events.filter(item => /permission coordinator/.test(item.text)), []);
  } finally { f.close(); }
});

test("an answered implementer waits for a slot under a lowered worker limit, then continues", async () => {
  const f = schedulerFixture();
  try {
    f.run.missionId = randomUUID();
    f.run.parallelismCeiling = 4;
    const original = f.run.members[0], at = new Date().toISOString();
    const active = { ...original, role: "implementer" as const, taskId: "a", startedAt: at, lastActivityAt: at };
    const waiting = { ...original, memberId: randomUUID(), sessionId: randomUUID(), role: "implementer" as const, taskId: "b", status: "waiting" as const,
      report: { kind: "question" as const, question: "Continue?", options: ["Yes"] } };
    f.run.members = [active, waiting]; f.run.status = "implementing"; f.run.parallelism = 2;
    f.run.tasks = ["a", "b"].map((id, index) => ({ id, title: id, instructions: "Write the assigned file", paths: [`${id}.txt`], dependsOn: [],
      status: index ? "waiting" as const : "running" as const, memberId: index ? waiting.memberId : active.memberId }));
    f.run.decisions = [{ id: randomUUID(), memberId: waiting.memberId, revision: 1, question: "Continue?", options: ["Yes"], createdAt: at }];
    f.state.attention.lastActivityAt = at;
    f.writeTeam();
    const teams = f.openTeam();
    const scheduler = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): unknown };
    await teams.setMissionParallelism(f.run.id, { requestId: randomUUID(), revision: 1, parallelism: 1 });
    await teams.answer(f.run.id, f.run.decisions[0].id, { requestId: randomUUID(), revision: 1, text: "Yes" });
    await scheduler.step(scheduler.record(f.run.id));
    const held = teams.get(f.run.id);
    assert.deepEqual([held.workers.limit, held.workers.running], [1, 1]);
    assert.deepEqual(held.members.map(member => [member.taskId, member.status]), [["a", "running"], ["b", "waiting"]]);
    assert.equal(held.decisions[0].answer, "Yes");

    await teams.setMissionParallelism(f.run.id, { requestId: randomUUID(), revision: 1, parallelism: 2 });
    await scheduler.step(scheduler.record(f.run.id));
    const resumed = teams.get(f.run.id);
    assert.deepEqual(resumed.members.map(member => [member.taskId, member.status]), [["a", "running"], ["b", "stopped"], ["b", "queued"]]);
    assert.match(f.readRecord<{ run: TeamRun }>("team", f.run.id).run.members[2].prompt, /User answered: Yes$/);
    assert.equal(resumed.members[2].cwd, waiting.cwd);
    assert.equal(resumed.tasks[1].memberId, resumed.members[2].memberId);
  } finally { f.close(); }
});

test("restoring an active legacy solo mission subteam enforces its size ceiling", async () => {
  const f = schedulerFixture();
  try {
    const missionId = randomUUID();
    f.run.missionId = missionId;
    f.run.parallelism = 4;
    delete f.run.parallelismCeiling;
    f.run.status = "implementing";
    f.writeTeam();
    const teams = f.openTeam();
    assert.equal(teams.ensureMissionCapacityCeiling(f.run.id, missionId, 1), 1);
    const migrated = teams.get(f.run.id);
    assert.deepEqual([migrated.parallelism, migrated.workers.max], [1, 1]);
    assert.ok(migrated.events.some(event => /Mission capacity was reconciled from ceiling unset to 1/.test(event.text)));
    assert.equal(teams.ensureMissionCapacityCeiling(f.run.id, randomUUID(), 4), undefined, "A different mission cannot migrate this run");
  } finally { f.close(); }
});

test("restoring an active legacy standalone run moves its owner-selected limit to the host ceiling", async () => {
  const f = schedulerFixture();
  try {
    f.run.parallelism = 1;
    delete f.run.parallelismCeiling;
    f.run.status = "implementing";
    f.writeTeam();
    const migrated = f.openTeam().get(f.run.id);
    assert.deepEqual([migrated.parallelism, migrated.workers.max], [4, 4]);
    assert.ok(migrated.events.some(event => /Legacy worker capacity was moved to agent management: 1 to 4/.test(event.text)));
  } finally { f.close(); }
});

test("a persisted mission team replays a legacy create identity when capacity ceiling becomes derived", { timeout: 60000 }, async () => {
  const f = await fixture("success", fallbackLineup, {}, { noServer: true });
  let teams: import("../packages/host/src/teams.js").TeamService | undefined;
  try {
    const missionId = randomUUID(), request = { ...f.create(), parallelism: 1 };
    const parsed = createTeamSchema.parse(request), pinnedLineup = teamLineupSchema.parse(fallbackLineup);
    teams = await f.openTeamService({ start: false });
    const created = await teams.createForMission(request, missionId, fallbackLineup, { parallelismCeiling: 1 });
    await teams.idle();
    teams.close();
    const file = join(f.host.config.stateDir, "teams", `${created.id}.sealed`), key = readFileSync(f.host.config.keyFile);
    const persisted = unseal<any>(key, `team:${created.id}`, readFileSync(file, "utf8"));
    persisted.fingerprint = createHash("sha256").update(JSON.stringify({ request: parsed, missionId, lineup: pinnedLineup })).digest("hex");
    persisted.run.parallelism = 4;
    delete persisted.run.parallelismCeiling;
    writeSealed(file, key, `team:${created.id}`, persisted);

    teams = await f.openTeamService({ start: false });
    const replay = await teams.createForMission(request, missionId, fallbackLineup, { parallelismCeiling: 1 });
    assert.equal(replay.id, created.id);
    assert.equal(replay.missionId, missionId);
    assert.deepEqual([replay.parallelism, replay.workers.max], [1, 1], "Replaying a pending solo launch restores its one-worker ceiling");
    await assert.rejects(teams.setMissionParallelism(created.id, { requestId: randomUUID(), revision: replay.revision, parallelism: 2 }),
      (error: unknown) => error instanceof TeamError && error.code === "team-parallelism-limit", "The mission coordinator cannot grow the adopted solo child above one worker");
    assert.equal(teams.list().filter(run => run.id === created.id).length, 1, "Replaying parent launch adoption does not create a second child");
  } finally { teams?.close(); await f.close(); }
});

test("an old member that still shows activity is not stalled after a restart", { timeout: 60000 }, async () => {
  const f = await fixture("mcp");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id;
    await waitFor(() => f.get(id), run => run.members.some(member => member.status === "running" && member.startedAt), 30000);
    await f.host.stopApi();
    const key = readFileSync(f.host.config.keyFile);
    const file = join(f.host.config.stateDir, "teams", `${id}.sealed`);
    const stored = unseal<{ run: { members: { startedAt?: string }[] } }>(key, `team:${id}`, readFileSync(file, "utf8"));
    const startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    for (const member of stored.run.members) member.startedAt = startedAt;
    writeSealed(file, key, `team:${id}`, stored);
    await f.host.start();
    const observed = await waitFor(() => f.get(id), run => run.members.some(member => member.lastActivityAt), 30000);
    assert.notEqual(observed.status, "blocked", JSON.stringify(observed));
    assert.ok(observed.members.some(member => member.status === "running"), JSON.stringify(observed.members));
  } finally { await f.close(); }
});

test("stall detection drains the report tail before replacing a member", { timeout: 90000 }, async () => {
  const root = mkdtempSync("/tmp/inf-stall-tail-");
  const offset = join(root, "offset"), preload = join(root, "clock.mjs");
  writeFileSync(offset, "0");
  writeFileSync(preload, `import { readFileSync } from "node:fs";
const offsetFile = process.env.INFINITE_TEST_CLOCK_FILE;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  static now() { return RealDate.now() + Number(readFileSync(offsetFile, "utf8")); }
  constructor(...args) { super(...(args.length ? args : [globalThis.Date.now()])); }
};
`);
  const env = { INFINITE_TEST_CLOCK_FILE: offset, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(" ") };
  const f = await fixture("mcp", undefined, { teams: { stallMinutes: 5 } }, { env });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create()), id = created.body.id;
    const initial = await waitFor(() => f.get(id), run => run.members.some(member => member.status === "running" && member.startedAt), 30000);
    const member = initial.members[0];
    const capabilityFile = join(f.receipts, "mcp-capability.json");
    await waitFor(async () => existsSync(capabilityFile), Boolean, 10000);
    const capability = JSON.parse(readFileSync(capabilityFile, "utf8"));
    await f.host.stopApi();
    for (let index = 0; index < 110; index++) {
      for (const hook_event_name of ["PreToolUse", "PostToolUse"]) {
        const response = await fetch(`${capability.url}/claude`, { method: "POST", headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ hook_event_name, tool_name: "Read", tool_input: { file_path: "original.txt" }, tool_response: { type: "text" } }) });
        assert.equal(response.status, 204);
      }
    }
    writeFileSync(offset, String(6 * 60 * 1000));
    const report = { requestId: randomUUID(), runId: member.runId, memberId: member.memberId, revision: member.revision,
      report: { kind: "plan", summary: "Read the project and prepare two scoped tasks", tasks: [
        { id: "a", title: "Build the first file", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [] },
        { id: "b", title: "Build the second file", instructions: "Write b.txt", paths: ["b.txt"], dependsOn: [] },
      ] } };
    const reported = await fetch(`${capability.url}/team-report`, { method: "POST", headers: { Authorization: `Bearer ${capability.token}`, "Content-Type": "application/json" }, body: JSON.stringify(report) });
    assert.equal(reported.status, 204);
    await f.host.start();
    const drained = await waitFor(() => f.get(id), run => Boolean(run.members[0]?.report) || run.members.length > initial.members.length || run.status === "blocked", 30000);
    assert.equal(drained.members.length, initial.members.length, "An unread event tail must not trigger a replacement");
    assert.equal(drained.members[0].report?.kind, "plan", JSON.stringify(drained));
    assert.notEqual(drained.status, "blocked", JSON.stringify(drained));
  } finally { await f.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a stalled member is replaced once, and a second stall blocks a resumable run", { timeout: 90000 }, async () => {
  const root = mkdtempSync("/tmp/inf-stall-clock-");
  const offset = join(root, "offset");
  const preload = join(root, "clock.mjs");
  writeFileSync(offset, "0");
  writeFileSync(preload, `import { readFileSync } from "node:fs";
const offsetFile = process.env.INFINITE_TEST_CLOCK_FILE;
const RealDate = Date;
globalThis.Date = class extends RealDate {
  static now() { return RealDate.now() + Number(readFileSync(offsetFile, "utf8")); }
  constructor(...args) { super(...(args.length ? args : [globalThis.Date.now()])); }
};
`);
  const env = {
    INFINITE_TEST_CLOCK_FILE: offset,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(" "),
  };
  const f = await fixture("stall-slow-stop", undefined, { teams: { stallMinutes: 5 } }, { env });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const id = created.body.id;
    const first = await waitFor(() => f.get(id), run => run.members.some(member => member.status === "running" && member.startedAt), 30000);
    await f.host.stopApi();
    const key = readFileSync(f.host.config.keyFile);
    const file = join(f.host.config.stateDir, "teams", `${id}.sealed`);
    const scope = `team:${id}`;
    const stored = unseal<{ run: { members: { startedAt?: string; lastActivityAt?: string }[] } }>(key, scope, readFileSync(file, "utf8"));
    const lastActivityAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    for (const member of stored.run.members) { member.startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); member.lastActivityAt = lastActivityAt; }
    writeSealed(file, key, scope, stored);
    writeFileSync(offset, String(6 * 60 * 1000));
    await f.host.start();
    const stopping = await waitFor(() => f.get(id), run => Boolean(run.members[0]?.stalledAt) && run.members.length === first.members.length, 10000);
    const stillRunning = await f.host.fetchApi(`/sessions/${first.members[0].sessionId}`);
    assert.equal(stillRunning.status, 200);
    assert.equal(stillRunning.body.status, "running", "The stall intent is durable while SIGTERM is still settling");
    assert.ok(stopping.members[0].stalledAt);
    const replaced = await waitFor(() => f.get(id), run => run.members.length === first.members.length + 1, 30000);
    const replacement = replaced.members.at(-1)!;
    assert.equal(replacement.role, first.members[0].role);
    assert.equal(replacement.taskId, first.members[0].taskId);
    assert.equal(replacement.cwd, first.members[0].cwd, "The replacement uses the preserved workspace");
    const saved = unseal<{ run: { members: { memberId: string; prompt: string }[] } }>(key, scope, readFileSync(file, "utf8"));
    assert.match(saved.run.members.find(member => member.memberId === replacement.memberId)!.prompt, /stalled with no activity for 5 minutes.*workspace was preserved/);
    assert.ok(replaced.members[0].stalledAt);
    assert.ok(replaced.events.some(event => event.text.includes("workspace was preserved")));

    await waitFor(() => f.get(id), run => run.members.some(member => member.memberId === replacement.memberId && member.status === "running" && member.startedAt), 30000);
    writeFileSync(offset, String(12 * 60 * 1000));
    const blocked = await waitFor(() => f.get(id), run => run.status === "blocked" && run.reason === memberStallReason && run.resumable && run.members.every(member => ["stopped", "waiting"].includes(member.status)), 30000);
    assert.equal(blocked.members.filter(member => member.taskId === replacement.taskId).length, 2);
    assert.equal(blocked.resumable, true);
    const body = { requestId: randomUUID(), revision: blocked.revision };
    const resumed = await waitFor(() => f.host.fetchApi(`/teams/${id}/resume`, "owner", body), response => response.status === 200, 30000);
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.status, "planning");
    assert.equal(resumed.body.revision, blocked.revision + 1);
  } finally { await f.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a quiet reviewer uses the bounded review window before the configured general stall window", { timeout: 90000 }, async () => {
  const root = mkdtempSync("/tmp/inf-review-stall-clock-");
  const offset = join(root, "offset");
  const preload = join(root, "clock.mjs");
  writeFileSync(offset, "0");
  writeFileSync(preload, [
    "import { readFileSync } from 'node:fs';",
    "const offsetFile = process.env.INFINITE_TEST_CLOCK_FILE;",
    "const RealDate = Date;",
    "globalThis.Date = class extends RealDate {",
    "  static now() { return RealDate.now() + Number(readFileSync(offsetFile, 'utf8')); }",
    "  constructor(...args) { super(...(args.length ? args : [globalThis.Date.now()])); }",
    "};",
  ].join("\n"));
  const env = {
    INFINITE_TEST_CLOCK_FILE: offset,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, "--import=" + pathToFileURL(preload).href].filter(Boolean).join(" "),
  };
  const f = await fixture("reviewer-stall", undefined, {}, { env });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const id = created.body.id;
    const before = await waitFor(() => f.get(id), run => existsSync(join(f.receipts, id + ".reviewer-stall")) &&
      run.members.some(member => member.role === "reviewer" && member.status === "running"), 90000);
    await f.host.stopApi();
    const key = readFileSync(f.host.config.keyFile);
    const file = join(f.host.config.stateDir, "teams", id + ".sealed");
    const scope = "team:" + id;
    const stored = unseal<{ run: { members: TeamMember[] } }>(key, scope, readFileSync(file, "utf8"));
    const reviewer = stored.run.members.find(member => member.role === "reviewer")!;
    reviewer.startedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    reviewer.lastActivityAt = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    writeSealed(file, key, scope, stored);
    writeFileSync(offset, String(6 * 60 * 1000));
    await f.host.start();
    await new Promise(resolve => setTimeout(resolve, 2500));
    const replaced = await f.get(id);
    assert.equal(replaced.members.length, before.members.length + 1,
      "the reviewer must enter bounded replacement before the configured 30-minute stall limit");
    const previous = replaced.members.find(member => member.memberId === reviewer.memberId)!;
    const replacement = replaced.members.at(-1)!;
    assert.equal(previous.stalledAt !== undefined, true);
    assert.equal(replacement.role, "reviewer");
    assert.equal(replacement.cwd, reviewer.cwd);
    assert.equal(replacement.baseCommit, reviewer.baseCommit);
    assert.ok(replaced.events.some(event => event.text.includes("stalled with no activity for 5 minutes")),
      "review recovery uses the five-minute cap while the configured general window remains 30 minutes");
    const saved = unseal<{ run: { members: TeamMember[] } }>(key, scope, readFileSync(file, "utf8"));
    assert.match(saved.run.members.find(member => member.memberId === replacement.memberId)!.prompt,
      /stalled with no activity for 5 minutes.*working copy was checked unchanged/);
  } finally { await f.close(); rmSync(root, { recursive: true, force: true }); }
});

test("removing a run deletes its evidence", async () => {
  const f = schedulerFixture();
  f.run.status = "cancelled";
  f.run.members = [];
  f.writeTeam();
  const teams = f.openTeam();
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  try {
    teams.useEvidence(evidence);
    evidence.write(tx => evidence.appendEvent(tx, {
      key: `${f.run.id}:run.cancelled`, runId: f.run.id, revision: f.run.revision,
      at: new Date().toISOString(), kind: "run.cancelled", data: {},
    }));
    assert.equal(evidence.events({ runId: f.run.id, limit: 10 }).events.length, 1);
    assert.equal(teams.hasRecordFile(f.run.id), true);
    await teams.removeRun(f.run.id);
    assert.equal(teams.hasRecordFile(f.run.id), false);
    assert.equal(evidence.events({ runId: f.run.id, limit: 10 }).events.length, 0);
  } finally { evidence.close(); teams.close(); f.close(); }
});

test("an unreadable record directory keeps the run's evidence", { skip: process.getuid?.() === 0 ? "root reads any directory" : false }, () => {
  const f = schedulerFixture();
  f.writeTeam();
  const teams = f.openTeam();
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  const directory = join(f.config.stateDir, "teams");
  try {
    evidence.write(tx => evidence.appendEvent(tx, {
      key: `${f.run.id}:run.started`, runId: f.run.id, revision: f.run.revision,
      at: new Date().toISOString(), kind: "run.started", data: {},
    }));
    assert.equal(teams.hasRecordFile(randomUUID()), false, "a missing record file is gone");
    chmodSync(directory, 0o000);
    assert.throws(() => teams.hasRecordFile(f.run.id), (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES");
    assert.equal(evidence.sweep(id => teams.hasRecordFile(id)), 0);
    chmodSync(directory, 0o700);
    assert.equal(evidence.events({ runId: f.run.id, limit: 10 }).events.length, 1);
  } finally { chmodSync(directory, 0o700); evidence.close(); teams.close(); f.close(); }
});

test("a steered run keeps its integrated attempts in the scorecard", { timeout: 180000 }, async () => {
  const lineup = structuredClone(mixedLineup);
  lineup.implementers = [lineup.implementers[0]!, { id: "deepseek-high", label: "DeepSeek implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light", dataUse: "contributor" }];
  const f = await fixture("usage", lineup);
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const settled = await f.settled(created.body.id);
    assert.equal(settled.status, "ready-for-review", JSON.stringify(settled));
    const before = await waitFor(() => f.host.fetchApi(`/outcomes/runs/${settled.id}`, "owner"), response => response.status === 200 && response.body.rows.length > 0, 30000);
    const integratedBefore = before.body.rows.filter((row: { integrated: number | null }) => row.integrated === 1).map((row: { memberId: string }) => row.memberId);
    assert.ok(integratedBefore.length > 0);

    const steer = { requestId: randomUUID(), revision: settled.revision, text: "Keep the original acceptance criteria and add nothing new." };
    let steered = await f.host.fetchApi(`/teams/${settled.id}/steer`, "owner", steer);
    for (let attempt = 0; attempt < 40 && steered.status === 409 && steered.body.code === "team-operation-running"; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      steered = await f.host.fetchApi(`/teams/${settled.id}/steer`, "owner", steer);
    }
    assert.equal(steered.status, 200, JSON.stringify(steered.body));
    const finished = await waitFor(() => f.get(settled.id), run => run.revision > settled.revision && ["ready-for-review", "merged", "blocked"].includes(run.status), 90000);

    const view = await waitFor(() => f.host.fetchApi(`/outcomes/runs/${settled.id}`, "owner"), response => response.status === 200, 30000);
    for (const memberId of integratedBefore) {
      const row = view.body.rows.find((candidate: { memberId: string }) => candidate.memberId === memberId);
      assert.equal(row?.integrated, 1, `row ${memberId} stays integrated after the steer`);
    }
    const integratedRows = view.body.rows.filter((row: { integrated: number | null }) => row.integrated === 1).length;
    const summed = (models: { rows: { integrated: number }[] }) => models.rows.reduce((sum, row) => sum + row.integrated, 0);
    const models = await waitFor(() => f.host.fetchApi("/usage/models"), response => response.status === 200 && summed(response.body) === integratedRows, 30000);
    assert.equal(summed(models.body), integratedRows);
    const currentIntegrated = finished.tasks.filter(task => task.status === "integrated").length;
    assert.ok(integratedRows > currentIntegrated, `${integratedRows} integrated rows against ${currentIntegrated} in the current revision`);
  } finally { await f.close(); }
});
