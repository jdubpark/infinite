import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import type { TeamLineup, TeamTask } from "../packages/host/src/team-types.js";
import { GoalService } from "../packages/host/src/goals.js";
import { TeamService } from "../packages/host/src/teams.js";
import type { Manager } from "../packages/host/src/manager.js";

const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [{ id: "strong", label: "Strong worker", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
};

test("each goal task carries the revision of its team task, with legacy tasks at the run revision", async () => {
  const f = schedulerFixture(), at = new Date().toISOString();
  const goal: ProductGoal = { id: randomUUID(), projectId: f.run.projectId, title: "Inspect the fixture", objective: "Choose scoped work",
    successCriteria: "The owner has evidence", nonGoals: [], allowedPaths: ["."], evidence: [], maxRuns: 1, maxMinutes: 60,
    maxMembers: 4, parallelism: 1, revision: 1, status: "running", createdAt: at, updatedAt: at,
    deadlineAt: new Date(Date.now() + 60 * 60000).toISOString(), lineup, activeTeamId: f.run.id, memberCount: 1,
    cycles: [{ teamId: f.run.id, cycle: 1, goalRevision: 1, status: "ready-for-review", startedAt: at, memberCount: 1 }],
    steering: [], events: [], outcomes: [] };
  f.run.goal = { id: goal.id, revision: 1, cycle: 1, successCriteria: goal.successCriteria, nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt: goal.deadlineAt, maxMembers: 1 };
  f.run.status = "ready-for-review";
  f.run.revision = 3;
  f.run.tasks = [
    { id: "build", title: "Build", instructions: "Build the feature", paths: ["packages/host/src"], dependsOn: [], revision: 2, status: "integrated" },
    { id: "legacy", title: "Legacy", instructions: "Keep the stored task", paths: ["packages/host/src"], dependsOn: [], status: "integrated" } as TeamTask,
  ];
  f.writeTeam();
  f.writeRecord("goal", goal.id, { goal, receipts: {}, fingerprint: "fixture" });
  let goals: GoalService | undefined;
  let teams: TeamService | undefined;
  try {
    teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { ownerActive: () => false });
    goals = new GoalService(f.config, f.key, teams);
    const payload = goals.get(goal.id);
    assert.deepEqual(payload.tasks.map(({ taskId, revision }) => ({ taskId, revision })),
      [{ taskId: "build", revision: 2 }, { taskId: "legacy", revision: 3 }]);
  } finally { goals?.close(); teams?.close(); f.close(); }
});
