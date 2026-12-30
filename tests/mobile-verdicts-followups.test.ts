import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { outcomeParts } from "../apps/mobile/src/features/teams/goal-verdicts.ts";
import { ROLE_NAMES, evaluatorOverlapText, type TeamRole } from "../apps/mobile/src/features/teams/model.ts";
import { withAskedBrief } from "../apps/mobile/src/features/teams/summary.ts";
import { orderedTeamMembers } from "../packages/attention/src/team-brief.ts";

test("the phone keeps the outcome form below the provisional verdict panel", () => {
  assert.deepEqual(outcomeParts({ provisional: true, stopped: true, role: "owner", reason: "Record your assessment." }), ["provisional-stop", "outcome-form"]);
  assert.deepEqual(outcomeParts({ provisional: true, stopped: false, role: "controller" }), ["provisional-stop", "outcome-form"]);
  assert.deepEqual(outcomeParts({ provisional: false, stopped: true, role: "owner" }), ["outcome-form"]);
  assert.deepEqual(outcomeParts({ provisional: false, stopped: false, role: "owner" }), ["wait-note"]);
  assert.deepEqual(outcomeParts({ provisional: true, stopped: true, role: "viewer", reason: "Met." }), ["reason"]);
  assert.deepEqual(outcomeParts({ provisional: true, stopped: true, role: "viewer" }), []);
  assert.deepEqual(outcomeParts({ provisional: true, stopped: true }), []);
  const detail = readFileSync(new URL("../apps/mobile/src/features/teams/GoalDetail.tsx", import.meta.url), "utf8");
  assert.match(detail, /outcomeParts\(\{ provisional, stopped: goalStopped\(goal\)/, "The goal screen renders its outcome section from outcomeParts");
  assert.match(detail, /part === "provisional-stop" \? <ProvisionalStop /, "The provisional part renders the stop panel");
  assert.match(detail, /part === "outcome-form" \? <OutcomeForm /, "The outcome part renders the ordinary form");
  assert.equal((detail.match(/<OutcomeForm /g) ?? []).length, 1, "The ordinary form renders only through outcomeParts");
  assert.equal((detail.match(/<ProvisionalStop /g) ?? []).length, 1, "The stop panel renders only through outcomeParts");
});

test("the phone lineup warning names every overlapping evaluator profile", () => {
  assert.equal(evaluatorOverlapText(["codex-evaluator"]), "The evaluator profile codex-evaluator uses a model that an implementer or an escalation also uses. Such a profile never assesses a cycle with that model’s work, so a verdict can end without an independent evaluator.");
  assert.match(evaluatorOverlapText(["a", "b"]), /^The evaluator profiles a, b use models/);
  for (const screen of ["TeamCreate.tsx", "GoalCreate.tsx"])
    assert.match(readFileSync(new URL(`../apps/mobile/src/features/teams/${screen}`, import.meta.url), "utf8"), /<EvaluatorOverlapNotice ids=\{me\??\.teams\??\.evaluatorOverlaps\} \/>/, screen);
});

test("every host team role has a phone label and a rank", () => {
  const roles: TeamRole[] = ["permission-coordinator", "project-manager", "scout", "implementer", "integrator", "reviewer", "delivery", "intent-checker", "evaluator", "judge"];
  for (const role of roles) assert.ok(ROLE_NAMES[role], role);
  const member = (memberId: string, role: string) => ({ memberId, sessionId: `s-${memberId}`, role, revision: 1, title: memberId, status: "running" });
  assert.deepEqual(orderedTeamMembers({ revision: 1, members: [member("d", "delivery"), member("e", "evaluator"), member("r", "reviewer"), member("i", "intent-checker"), member("p", "project-manager")] }).map(item => item.role),
    ["project-manager", "intent-checker", "reviewer", "evaluator", "delivery"]);
});

test("the phone drops a requested Brief when its agent is no longer among the agents it reads", () => {
  const row = (sessionId: string, text = "") => ({ sessionId, status: { state: text ? "ready" : "empty", summary: { text } } });
  const asked = row("s-a", "The first revision.");
  assert.deepEqual(withAskedBrief([row("s-a"), row("s-b")], asked, ["s-a", "s-b"]), [row("s-b"), asked]);
  assert.deepEqual(withAskedBrief([row("s-a", "A newer reading.")], asked, ["s-a"]), [row("s-a", "A newer reading.")]);
  assert.deepEqual(withAskedBrief([row("s-b")], asked, ["s-b"]), [row("s-b")]);
});
