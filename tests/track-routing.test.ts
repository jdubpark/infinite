import test from "node:test";
import assert from "node:assert/strict";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import { assertTaskProfiles } from "../packages/host/src/routing-rules.js";
import { limitFallbackEligibility, roleRoutingOptions } from "../packages/host/src/team-diagnostics.js";
import { lineupProfiles, resolveLimitFallback, selectLineupRoleProfile, teamLineupSchema, type TeamLineup } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { fixture, limitLineup } from "./team-fixture.js";

const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "opus", effort: "high", tier: "strong" },
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "sonnet", effort: "high" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "codex", model: "gpt-review", effort: "high", tier: "strong" },
  implementers: [{ id: "implementer", label: "Implementer", provider: "codex", model: "gpt-implement", effort: "high" }],
};
const ui = "track4-product-ui";
const architecture = "track1-intent-arch";

test("role selection prefers explicit tracks and respects review independence and strength", () => {
  const exact = { ...lineup.reviewer, id: "ui-reviewer", tracks: [ui] };
  const wildcard = { id: "other-reviewer", label: "Other reviewer", provider: "opencode", model: "google/gemini-review", tier: "strong" } as const;
  const weak = { ...lineup.coordinator, id: "light-reviewer", tier: "light", tracks: [ui] } as const;
  const tracked = teamLineupSchema.parse({ ...lineup, reviewers: [wildcard, exact, weak] });
  const gptAuthors = new Set(["gpt"]);
  assert.equal(selectLineupRoleProfile(tracked, "reviewer", ui)?.id, exact.id);
  assert.equal(selectLineupRoleProfile(tracked, "reviewer", architecture)?.id, wildcard.id);
  assert.equal(selectLineupRoleProfile(tracked, "reviewer", ui, gptAuthors)?.id, weak.id);
  assert.equal(selectLineupRoleProfile(tracked, "reviewer", ui, gptAuthors, true)?.id, wildcard.id);
  assert.equal(selectLineupRoleProfile(tracked, "reviewer", ui, new Set(["gpt", "claude", "gemini"]))?.id, exact.id);

  const coordinator = { ...lineup.coordinator, tracks: [architecture] };
  const narrow = teamLineupSchema.parse({ ...lineup, coordinator, coordinators: [coordinator] });
  assert.equal(selectLineupRoleProfile(narrow, "coordinator", ui), undefined);
  assert.equal(selectLineupRoleProfile(narrow, "coordinator")?.id, coordinator.id);
  assert.equal(selectLineupRoleProfile(lineup, "coordinator", architecture)?.id, lineup.coordinator.id);
  assert.equal(selectLineupRoleProfile(lineup, "reviewer", ui, gptAuthors)?.id, lineup.reviewer.id);
});

test("untracked roles prefer pool wildcards, then canonical wildcards, before specialists", () => {
  const run = smallRun({ brief: { title: "UI review", problem: "Review the interface", evidence: [{ source: "UI", observation: "Changed" }],
    dataShape: "Screen", acceptance: ["Check the screen"], expectedOutcome: "Reviewed", uiChanges: true, track: ui } });
  for (const role of ["coordinator", "reviewer"] as const) {
    const pool = role === "coordinator" ? "coordinators" : "reviewers";
    const specialist = { ...lineup[role], id: "specialist", tracks: [ui] };
    const wildcard = { ...lineup[role], id: "wildcard" };
    const configured = teamLineupSchema.parse({ ...lineup, [pool]: [specialist] });
    assert.equal(selectLineupRoleProfile(configured, role)?.id, lineup[role].id);
    const mixed = teamLineupSchema.parse({ ...lineup, [pool]: [specialist, wildcard] });
    assert.equal(selectLineupRoleProfile(mixed, role)?.id, wildcard.id);
    const { track } = roleRoutingOptions(run, role === "coordinator" ? "project-manager" : "reviewer");
    assert.equal(selectLineupRoleProfile(mixed, role, track)?.id, role === "coordinator" ? wildcard.id : specialist.id);
  }
});

test("a reviewer limit fallback prefers a reachable independent family and otherwise keeps review available", () => {
  const claude = { ...lineup.coordinator, id: "claude-review", limitFallback: "independent" };
  const independent = { id: "independent", label: "Independent", provider: "opencode", model: "google/gemini-review", tier: "strong" };
  const reviewer = { ...lineup.reviewer, limitFallback: claude.id };
  const configured = teamLineupSchema.parse({ ...lineup, reviewer, reviewers: [reviewer, claude, independent] });
  const run = smallRun({ lineup: configured, headCommit: "a".repeat(40) });
  const eligible = limitFallbackEligibility(run, "reviewer", undefined, undefined, { headCommit: run.headCommit!, families: ["gpt", "claude"], unknown: false });
  assert.equal(resolveLimitFallback(configured, reviewer.id, new Set(["codex"]), eligible)?.id, independent.id);
  assert.equal(resolveLimitFallback(configured, reviewer.id, new Set(["codex", "opencode"]), eligible)?.id, claude.id);
});

test("merge holds for human review after both configured reviewer families contributed", { timeout: 90000 }, async () => {
  const claude = { ...lineup.coordinator, id: "claude-reviewer" };
  const f = await fixture("delivery-fast", { ...limitLineup, reviewers: [claude, limitLineup.reviewer] });
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.equal(created.status, 200);
    const run = await f.settled(created.body.id);
    assert.equal(run.members.find(member => member.role === "reviewer")?.modelProfile?.id, claude.id);
    assert.equal(run.review?.verdict, "approved");
    assert.deepEqual([run.status, run.reason], ["ready-for-review", "reviewer-family-required"]);
    assert.equal(run.members.some(member => member.role === "delivery"), false);
  } finally { await f.close(); }
});

test("an auto plan rejects a track covered only by the reviewer's model", () => {
  const configured = teamLineupSchema.parse({ ...lineup, implementers: [
    { ...lineup.implementers[0], tracks: [architecture] },
    { ...lineup.reviewer, id: "ui-worker", tracks: [ui] },
  ] });
  const run = smallRun({ lineup: configured, routing: pinRouting({ mode: "auto" }, "supervised", configured, "2026-11-01T00:00:00Z") });
  assert.doesNotThrow(() => assertTaskProfiles(run, [{ track: architecture }, {}], "plan"));
  assert.throws(() => assertTaskProfiles(run, [{ track: architecture }, { track: ui, agentProfileId: "ui-worker" }], "plan"),
    (error: unknown) => error instanceof TeamError && error.status === 409 && error.code === "routing-no-eligible-profile" && error.message.includes(ui));
});

test("lineup validates track pools as part of profile identity and limit fallback chains", () => {
  const planner = { ...lineup.coordinator, id: "ui-planner", tracks: [ui] };
  const reviewer = { ...lineup.reviewer, id: "ui-reviewer", tracks: [ui], limitFallback: planner.id };
  const tracked = { ...lineup, coordinators: [planner], reviewers: [reviewer], judge: { ...lineup.reviewer, id: "judge" } };
  const parsed = teamLineupSchema.parse(tracked);
  assert.deepEqual(lineupProfiles(parsed).slice(-2).map(profile => profile.id), [planner.id, reviewer.id]);
  assert.equal(Object.keys(parsed).at(-1), "judge");

  const invalid = [
    { reviewers: [] },
    { coordinators: Array.from({ length: 9 }, (_, index) => ({ ...planner, id: `planner-${index}` })) },
    { reviewers: [reviewer, reviewer] },
    { coordinator: { ...planner, tracks: [architecture] } },
    { coordinators: [{ ...planner, tracks: [] }] },
    { coordinators: [{ ...planner, tracks: Array.from({ length: 10 }, () => ui) }] },
    { reviewers: [{ ...reviewer, tracks: ["unknown"] }] },
    { reviewers: [{ ...reviewer, limitFallback: "judge" }] },
  ];
  for (const override of invalid) assert.equal(teamLineupSchema.safeParse({ ...tracked, ...override }).success, false, JSON.stringify(override));
});
