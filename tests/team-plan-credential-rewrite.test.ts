import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { checkCredentials } from "../packages/host/src/sprites/guest-input.js";
import { teamContext } from "../packages/host/src/team-prompts.js";
import { accessToken, flaggedTaskId, keyHeader, planCredentialRun, type PlanCredentialRun } from "./fixtures/plan-credential-team.js";

const header = keyHeader(), taskId = flaggedTaskId();
const flagged = { taskId, instructions: `The test writes a file that starts with ${header} and checks the context pack drops it.` };

function planner(r: PlanCredentialRun, revision: number) {
  const member = r.manager2(revision);
  assert.ok(member, `a revision ${revision} project manager exists (status ${r.run().status}, block ${r.run().blockCode ?? "none"}, reason ${r.run().reason ?? "none"})`);
  return member;
}

async function rewritten() {
  const r = planCredentialRun(flagged);
  await r.advance(() => Boolean(r.manager2(2)) || r.wasBlocked(), "a revision 2 project manager or a block appears");
  return r;
}

test("a plan task with credential-shaped data in its instructions and id goes back to the project manager and never reaches the Sprite", { timeout: 120000 }, async () => {
  const r = await rewritten();
  try {
    const pm = planner(r, 2);
    assert.equal(r.implementerSeen().length, 0, "the Sprite image stage never saw the implementer");
    assert.equal(r.implementerLaunches().length, 0, "no implementer session launched");
    assert.equal(r.wasBlocked(), false, "the run never blocked");
    assert.equal(r.run().recovery?.attempts, 1);
    assert.equal(r.run().recovery?.source.code, "plan-credential-refused");
    const feedback = pm.contextFeedback ?? "";
    assert.ok(feedback.includes("private-key"), "the feedback names the kind of match");
    assert.ok(feedback.includes("task 1 of 1"), "the feedback names where the match was");
    assert.equal(feedback.includes(header), false, "the feedback leaves out the matched header");
    assert.equal(feedback.includes(taskId), false, "the feedback leaves out the flagged task id");
    assert.doesNotThrow(() => checkCredentials({ prompt: pm.prompt, context: teamContext(r.run(), pm.contextFeedback, undefined, "project-manager") }));
    await r.advance(() => r.passedCheck(pm) || r.wasBlocked(), "the revision 2 project manager reaches the Sprite image stage");
    assert.equal(r.wasBlocked(), false, "the run never blocked");
    assert.ok(r.passedCheck(pm), "the revision 2 project manager passed the credential check");
  } finally { r.f.close(); }
});

test("a plan that fails the credential scan after every rewrite blocks the run once the bound is reached", { timeout: 120000 }, async () => {
  const r = await rewritten();
  try {
    const first = planner(r, 2);
    r.feedPlan(first);
    await r.advance(() => Boolean(r.manager2(3)) || r.wasBlocked(), "a revision 3 project manager or a block appears");
    assert.equal(r.run().recovery?.attempts, 2);
    const second = planner(r, 3);
    r.feedPlan(second);
    await r.advance(() => r.run().status === "blocked", "the run blocks after the second rewrite");
    const run = r.run();
    assert.equal(run.status, "blocked");
    assert.equal(run.blockCode, "plan-credential-refused");
    assert.equal(run.recovery?.status, "exhausted");
    assert.equal(run.recovery?.attempts, 2);
    assert.equal(r.manager2(4), undefined, "no fourth project manager starts");
    assert.equal(r.implementerSeen().length, 0, "the Sprite image stage never saw the implementer");
    assert.equal(r.implementerLaunches().length, 0, "no implementer session launched");
    const reason = run.reason ?? "";
    assert.equal(reason.includes(header), false, "the block reason leaves out the matched header");
    assert.equal(reason.includes(taskId), false, "the block reason leaves out the flagged task id");
  } finally { r.f.close(); }
});

test("an access token in the owner's objective is still refused as a Sprite launch failure and is not returned to the project manager", { timeout: 120000 }, async () => {
  const r = planCredentialRun({ objective: `Deploy with ${accessToken()} as the credential.` });
  try {
    await r.advance(() => r.run().status === "blocked", "the run blocks on the refused launch");
    const run = r.run();
    assert.equal(run.blockCode, "sprite-launch-failed");
    assert.equal(run.recovery, undefined);
    assert.equal(r.members("project-manager").length, 1, "no new project manager starts");
    assert.equal(r.implementerSeen().length, 0, "the Sprite image stage never saw the implementer");
  } finally { r.f.close(); }
});

test("a steer re-plans without the earlier plan's credential-shaped text in the project manager's launch input", { timeout: 120000 }, async () => {
  const r = planCredentialRun({ ...flagged, replan: { title: `Check ${header} handling` } });
  try {
    await r.teams.steer(r.run().id, { requestId: randomUUID(), revision: r.run().revision, text: "Describe the test data in words." });
    await r.advance(() => Boolean(r.manager2(2)) && (r.passedCheck(r.manager2(2)!) || r.wasBlocked()), "the next project manager launches or the run blocks");
    const pm = planner(r, 2);
    assert.equal(r.wasBlocked(), false, `the run never blocked (${r.run().blockCode ?? "none"})`);
    assert.ok(r.passedCheck(pm), "the next project manager passed the credential check");
    const visible = [pm.prompt, JSON.stringify(teamContext(r.run(), pm.contextFeedback, undefined, "project-manager"))];
    for (const text of visible) {
      assert.equal(text.includes(header), false, "the launch input leaves out the header");
      assert.equal(text.includes(`Check ${header} handling`), false, "the launch input leaves out the title");
    }
  } finally { r.f.close(); }
});
