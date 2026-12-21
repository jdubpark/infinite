import test from "node:test";
import assert from "node:assert/strict";
import { teamContext } from "../packages/host/src/team-prompts.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

type Internal = { record(id: string): unknown; step(stored: unknown): Promise<void> };

async function waitFor(check: () => boolean, message: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

test("a project manager recovery lists an implementer's working copy and not an evaluator's", async () => {
  const f = schedulerFixture();
  try {
    const manager = f.run.members[0]!;
    manager.status = "stopped";
    const member = { ...structuredClone(manager), memberId: "implementer-1", role: "implementer" as const, cwd: "/implementer/working/copy" };
    const evaluator = { ...structuredClone(manager), memberId: "evaluator-1", role: "evaluator" as const, cwd: "/evaluator/working/copy" };
    f.run.members.push(member, evaluator);
    const reason = "A change left the assigned scope.";
    f.run.recovery = { attempts: 1, status: "stopping", source: { code: "task-scope-violation", memberId: manager.memberId, revision: 1, reason, at: new Date().toISOString() } };
    f.run.status = "planning"; f.run.blockCode = "task-scope-violation"; f.run.reason = reason;
    f.run.headCommit = f.run.baseCommit;
    Object.assign(f.config.projects[0]!, { team: { checks: [], establishChecks: true } });
    f.writeTeam();
    const scheduler = f.openTeam() as unknown as TeamService & Internal;
    await scheduler.step(scheduler.record(f.run.id));
    const members = () => f.readRecord<{ run: TeamRun }>("team", f.run.id).run.members;
    await waitFor(() => members().some(item => item.role === "project-manager" && item.revision === 2), "the recovery manager is queued");
    const feedback = members().find(item => item.role === "project-manager" && item.contextFeedback)?.contextFeedback ?? "";
    assert.ok(feedback.includes(member.cwd), "the implementer's working copy is listed");
    assert.equal(feedback.includes(evaluator.cwd), false, "the evaluator's working copy is not listed");
  } finally { f.close(); }
});


test("recovery from a private contestant preserves safe working-copy and authority guidance", async () => {
  const f = schedulerFixture();
  try {
    const manager = f.run.members[0]!;
    manager.status = "stopped";
    const ordinary = { ...structuredClone(manager), memberId: "ordinary-implementer", role: "implementer" as const, cwd: "/ordinary/working/copy" };
    const contestant = { ...structuredClone(manager), memberId: "private-contestant", taskId: "private-task", role: "implementer" as const, cwd: "/private/working/copy" };
    const reason = "Private failed-result evidence";
    f.run.members.push(ordinary, contestant);
    f.run.tasks = [{ id: contestant.taskId, revision: 1, title: "Work", instructions: "Do the work", paths: ["src"], dependsOn: [], status: "blocked", memberId: contestant.memberId, summary: reason }];
    f.run.searches = [{ id: "private-search", mode: "live", start: "after-fail", state: "exhausted", decisionKey: contestant.taskId,
      criterionId: "criterion", command: "check-digest", baseCommit: f.run.baseCommit, contestants: [{ memberId: contestant.memberId, profileId: "profile" }] }];
    f.run.recovery = { attempts: 1, status: "stopping", source: { code: "task-scope-violation", memberId: contestant.memberId, revision: 1, reason, at: f.run.createdAt } };
    f.run.status = "planning";
    f.run.blockCode = "task-scope-violation";
    f.run.reason = reason;
    f.run.headCommit = f.run.baseCommit;
    Object.assign(f.config.projects[0]!, { team: { checks: [], establishChecks: true } });
    f.writeTeam();
    const scheduler = f.openTeam() as unknown as TeamService & Internal;
    await scheduler.step(scheduler.record(f.run.id));
    const record = () => f.readRecord<{ run: TeamRun }>("team", f.run.id).run;
    await waitFor(() => record().members.some(item => item.role === "project-manager" && item.revision === 2), "the recovery manager is queued");
    const run = record();
    const next = run.members.find(item => item.role === "project-manager" && item.revision === 2)!;
    const context = teamContext(run, next.contextFeedback, undefined, "project-manager");
    assert.ok(next.contextFeedback);
    assert.equal(context.feedback, next.contextFeedback);
    for (const visible of [next.prompt, JSON.stringify(context)]) {
      assert.ok(visible.includes(ordinary.cwd));
      assert.ok(visible.includes("The integration workspace matched the recorded head and was clean."));
      assert.ok(visible.includes("Do not bypass a provider denial or infer owner approval"));
      for (const hidden of [reason, contestant.memberId, contestant.cwd]) assert.equal(visible.includes(hidden), false, hidden);
    }
    assert.equal(run.recovery?.source.reason, reason);
  } finally { f.close(); }
});
