import test from "node:test";
import assert from "node:assert/strict";
import { teamContext, teamPrompt } from "../packages/host/src/team-prompts.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { addLiveSearch, SEARCH_MARKERS } from "./fixtures/search-visibility-run.js";

test("search assignment history reveals only the integrated author's result", () => {
  const run = hostEntryRun();
  const { primary, challenger, task } = addLiveSearch(run);
  const search = run.searches![0];
  run.recovery = { attempts: 1, status: "planning", source: { code: "agent-blocked", memberId: primary.memberId, revision: primary.revision, reason: SEARCH_MARKERS.primary, at: run.createdAt } };
  const check = (winnerVisible: boolean) => {
    const context = JSON.stringify(teamContext(run, undefined, undefined, "implementer"));
    const reviewer = teamPrompt(run, "reviewer");
    const planner = teamPrompt(run, "project-manager");
    const assignment = teamPrompt(run, "implementer", task);
    for (const result of [context, reviewer, planner, assignment]) {
      for (const secret of [SEARCH_MARKERS.search, SEARCH_MARKERS.primary, primary.memberId]) assert.equal(result.includes(secret), false, secret);
      if (!winnerVisible) for (const secret of [SEARCH_MARKERS.challenger, challenger.memberId]) assert.equal(result.includes(secret), false, secret);
    }
    assert.equal(context.includes(SEARCH_MARKERS.challenger), winnerVisible);
    assert.ok(context.includes("Keep the API stable"));
    assert.ok(assignment.includes(task.instructions));
  };
  check(false);
  search.state = "resolved";
  search.winner = challenger.memberId;
  task.memberId = challenger.memberId;
  check(false);
  task.status = "integrated";
  task.summary = SEARCH_MARKERS.challenger;
  task.commit = "e".repeat(40);
  run.continuations = [{ revision: task.revision, requestId: "continued", at: run.createdAt, reason: "Continue", headCommit: task.commit, tasks: [structuredClone(task)] }];
  run.revision += 1;
  run.tasks = [{ ...task, revision: run.revision, status: "pending", memberId: undefined, summary: undefined, commit: undefined }];
  check(true);
});

test("later feedback remains available after a private recovery while stale recovery feedback is redacted", () => {
  const run = hostEntryRun();
  const { primary } = addLiveSearch(run);
  run.recovery = { attempts: 1, status: "complete", source: { code: "agent-blocked", memberId: primary.memberId, revision: primary.revision, reason: SEARCH_MARKERS.primary, at: run.createdAt } };
  const feedback = "The new integration check failed because the response is missing the required field.";
  for (const role of ["reviewer", "integrator", "project-manager"] as const) {
    assert.equal(teamContext(run, feedback, undefined, role).feedback, feedback);
    assert.ok(teamPrompt(run, role, undefined, feedback).includes(feedback));
  }
  const stale = `Automatic PM recovery 1 of 2. Diagnose and resolve the reported agent-blocked from member ${primary.memberId} at revision ${primary.revision}. The original report and every sibling report remain in team history. Replan only within the existing objective, pinned verification, permissions, and parent scope. Do not bypass a provider denial or infer owner approval; ask the owner if a material decision is needed. Source evidence: ${SEARCH_MARKERS.primary}\nprivate follow-up`;
  const recovered = teamContext(run, stale, undefined, "project-manager");
  for (const text of [JSON.stringify(recovered), teamPrompt(run, "project-manager", undefined, stale)]) {
    assert.ok(text.includes("Do not bypass a provider denial or infer owner approval"));
    assert.ok(!text.includes("private follow-up"));
    assert.ok(!text.includes(primary.memberId));
    assert.ok(!text.includes(SEARCH_MARKERS.primary));
  }
});
