import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GoalService } from "../../packages/host/src/goals.js";
import type { ProductGoal } from "../../packages/host/src/goal-types.js";
import { writeSealed } from "../../packages/host/src/vault.js";
import { waitFor } from "../helpers.js";
import { limitLineup } from "../team-fixture.js";
import { deliveryRecord } from "./team-delivery-record.js";

export type Kind = "finite" | "standing";
type Held = { goal: ProductGoal; control?: unknown };
type Internals = { records: Map<string, Held>; step(stored: Held): Promise<void> };

export const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export async function delivering(kind: Kind, extra: Partial<ProductGoal> = {}) {
  const h = await deliveryRecord("pr", undefined, undefined, { reviewLineage: true }), { config } = h.f.host;
  const key = readFileSync(config.keyFile), id = randomUUID(), startedAt = ago(40), deadlineAt = ago(-60);
  config.projects.find(project => project.id === h.run.projectId)!.autonomy = "autonomous";
  const goal: ProductGoal = { id, projectId: h.run.projectId, title: "Improve the summary", objective: "Improve the summary of the fixture", successCriteria: "The summary is better",
    nonGoals: [], allowedPaths: ["."], evidence: [], maxMinutes: 60, maxMembers: 24, parallelism: 1, revision: 1, status: "running", createdAt: startedAt, updatedAt: startedAt, deadlineAt,
    ...(kind === "standing" ? { standing: { shape: "objective", cadenceMinutes: 30 } } : { maxRuns: 2 }),
    lineup: structuredClone(limitLineup), autonomy: "autonomous", activeTeamId: h.id, memberCount: 0, steering: [], events: [], outcomes: [],
    cycles: [{ teamId: h.id, cycle: 1, goalRevision: 1, status: "delivering", startedAt, memberCount: 0 }], ...extra };
  h.run.goal = { id, revision: 1, cycle: 1, successCriteria: goal.successCriteria, nonGoals: [], allowedPaths: ["."], evidence: [], previousWork: [], deadlineAt, maxMembers: 24 };
  h.member.status = "running";
  mkdirSync(join(config.stateDir, "goals"), { recursive: true, mode: 0o700 });
  writeSealed(join(config.stateDir, "goals", `${id}.sealed`), key, `goal:${id}`, { goal, receipts: {}, fingerprint: "fixture" });
  const goals = new GoalService(config, key, h.teams), internals = goals as unknown as Internals;
  const held = () => internals.records.get(id)!;
  return { ...h, goals, held, goal: () => held().goal, runs: () => held().goal.cycles.map(cycle => cycle.teamId),
    step: () => internals.step(held()),
    act: <T extends object>(extra = {} as T) => ({ requestId: randomUUID(), revision: held().goal.revision, ...extra }),
    async delivered() {
      h.consume({ kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: "https://github.com/example/app/pull/1", summary: "Opened the reviewed head for owner review." });
      await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 20_000);
      h.member.status = "stopped";
      assert.deepEqual([h.run.status, h.stored.deliveryAttempt], ["ready-for-review", undefined], h.run.reason);
    },
    async close() { await goals.close(); await h.teams.idle(); await h.f.close(); } };
}
export type Harness = Awaited<ReturnType<typeof delivering>>;
