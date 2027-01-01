import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GoalService } from "../packages/host/src/goals.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import { TeamError } from "../packages/host/src/teams.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { deliveryInternals, deliveryRecord, endedSession } from "./fixtures/team-delivery-record.js";
import { waitFor } from "./helpers.js";
import { limitLineup } from "./team-fixture.js";

type Kind = "finite" | "standing";
type Held = { goal: ProductGoal; control?: unknown };
type Internals = { records: Map<string, Held>; step(stored: Held): Promise<void> };

const DIRECTION = "Write the summary in plain words.";
const LATE = /had already started its delivery, so it did not receive the direction\. The direction stays in the goal's steering\. If another run starts, it reads it\./;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function delivering(kind: Kind, extra: Partial<ProductGoal> = {}) {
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
    steer: () => goals.steer(id, { requestId: randomUUID(), revision: held().goal.revision, text: DIRECTION }),
    async delivered() {
      h.consume({ kind: "pull-request", headCommit: h.headCommit, pullRequestUrl: "https://github.com/example/app/pull/1", summary: "Opened the reviewed head for owner review." });
      await waitFor(() => Promise.resolve(h.stored.pending), pending => pending === undefined || Boolean(pending.failure), 20_000);
      h.member.status = "stopped";
      assert.deepEqual([h.run.status, h.stored.deliveryAttempt], ["ready-for-review", undefined], h.run.reason);
    },
    async close() { await goals.close(); await h.teams.idle(); await h.f.close(); } };
}
type Harness = Awaited<ReturnType<typeof delivering>>;

async function tooLate(h: Harness) {
  const attempt = h.stored.deliveryAttempt;
  h.stored.deliveryAttempt = undefined;
  assert.equal((await h.steer()).steering.at(-1)?.text, DIRECTION);
  h.stored.deliveryAttempt = attempt;
}
async function received(h: Harness) {
  const next = h.runs().at(-1)!;
  assert.notEqual(next, h.id, "the goal started its next run");
  await waitFor(async () => { await h.step(); return h.held().control; }, control => control === undefined, 20_000);
  assert.equal(h.goal().status, "running", h.goal().reason);
  const run = h.teams.get(next);
  return [run.objective, ...run.steering.map(item => item.text)].some(text => text.includes(DIRECTION));
}

for (const kind of ["finite", "standing"] as const)
test(`a direction to a ${kind} goal during its delivery is refused, changes nothing, and is accepted after the delivery`, { timeout: 120_000 }, async () => {
  const h = await delivering(kind, { revision: 2 });
  try {
    const before = structuredClone(h.held());
    await assert.rejects(h.goals.steer(h.goal().id, { requestId: randomUUID(), revision: 1, text: DIRECTION }), { code: "stale-goal-revision" });
    assert.deepEqual(h.held(), before);
    await assert.rejects(h.steer(), (error: unknown) => error instanceof TeamError && error.status === 409 && error.code === "delivery-reconciliation-required"
      && /has started its delivery, so this direction cannot change it\. If the goal still runs when the delivery has ended, send the direction again\. Otherwise start a new goal/.test(error.message));
    assert.deepEqual(h.held(), before);
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().activeTeamId, h.run.status, h.run.steering], ["running", h.id, "delivering", []], h.goal().reason);
    await h.delivered();
    if (kind === "standing") h.goal().cycles[0]!.startedAt = ago(0);
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().cycles[0]!.status], ["running", "ready-for-review"], h.goal().reason);
    assert.equal((await h.steer()).steering.at(-1)?.text, DIRECTION);
    if (kind === "standing") h.goal().cycles[0]!.startedAt = ago(40);
    await h.step();
    assert.equal(await received(h), true);
  } finally { await h.close(); }
});

for (const kind of ["finite", "standing"] as const)
test(`a ${kind} goal keeps running and takes the delivery's result when the delivery starts before a direction reaches the run`, { timeout: 120_000 }, async () => {
  const h = await delivering(kind);
  try {
    await tooLate(h);
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().activeTeamId, h.held().control], ["running", h.id, undefined], h.goal().reason);
    assert.deepEqual([h.run.status, h.run.revision, h.run.steering], ["delivering", 1, []]);
    await h.step();
    assert.equal(h.goal().events.filter(event => LATE.test(event.text)).length, 1, JSON.stringify(h.goal().events));
    await h.delivered();
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().cycles[0]!.status], ["running", "ready-for-review"], h.goal().reason);
    assert.equal(await received(h), true);
  } finally { await h.close(); }
});

test("a direction that came too late starts no run beyond the goal's limit", { timeout: 60_000 }, async () => {
  const h = await delivering("finite", { maxRuns: 1 });
  try {
    await tooLate(h);
    await h.step();
    await h.delivered();
    await h.step();
    assert.deepEqual([h.goal().status, h.goal().stopReason, h.runs()], ["ready-for-review", undefined, [h.id]], h.goal().reason);
    await assert.rejects(h.steer(), (error: unknown) => error instanceof TeamError && error.code === "goal-not-running" && /start a new goal/.test(error.message));
  } finally { await h.close(); }
});

test("a halt pauses a goal whose direction came too late for its run", { timeout: 60_000 }, async () => {
  const h = await delivering("finite");
  try {
    await tooLate(h);
    const [outcome] = await h.goals.haltPause({ haltId: randomUUID(), reason: "Halted by the owner for this project." }, () => true);
    assert.deepEqual([outcome?.result, h.goal().status, h.goal().events.filter(event => LATE.test(event.text)).length], ["paused", "paused", 1], outcome?.reason);
  } finally { await h.close(); }
});

test("a direction that waited for a stopped command leaves no wait in the goal when it comes too late", { timeout: 60_000 }, async () => {
  const h = await delivering("finite"), { steer } = h.teams, goals = h.goals as unknown as { save(stored: unknown): void }, save = goals.save, saved: { control?: unknown; goal: ProductGoal }[] = [];
  try {
    await tooLate(h);
    h.teams.steer = async () => { throw new TeamError(409, "team-command-running", "A stopped command can still run."); };
    await h.step();
    assert.match(h.goal().reason ?? "", /^The goal's steer waits for its team\./);
    h.teams.steer = steer;
    goals.save = stored => { saved.push(structuredClone(stored) as typeof saved[number]); save.call(h.goals, stored); };
    await h.step();
    const dropped = saved.find(item => item.control === undefined);
    assert.deepEqual([dropped?.goal.status, dropped?.goal.reason, dropped?.goal.events.filter(event => LATE.test(event.text)).length], ["running", undefined, 1]);
  } finally { await h.close(); }
});

async function unreportedDelivery(direction: boolean) {
  const h = await delivering("finite"), inside = deliveryInternals(h.teams);
  endedSession(h);
  try {
    if (direction) {
      await tooLate(h);
      await h.step();
      assert.equal(h.goal().events.filter(event => LATE.test(event.text)).length, 1);
    }
    Object.assign((h.teams as unknown as { manager: object }).manager, { state: async () => ({ status: "exited", seq: 0, attention: { state: "idle" } }) });
    for (let pass = 0; pass < 2; pass++) {
      await inside.step(h.stored);
      await h.teams.idle();
      await h.step();
    }
    const { status, reason, stopReason, cycles } = h.goal(), [cycle] = cycles;
    return { status, reason, stopReason, runs: cycles.length, cycle: [cycle!.status, cycle!.class, cycle!.reason], run: [h.run.status, h.run.reason] };
  } finally { await h.close(); }
}
test("a delivery that ends blocked after a late direction has the same result as without the direction", { timeout: 120_000 }, async t => {
  const without = await unreportedDelivery(false), after = await unreportedDelivery(true);
  t.diagnostic(JSON.stringify(without));
  assert.deepEqual(after, without);
  assert.deepEqual([after.run[0], after.cycle[0], after.runs], ["blocked", "blocked", 1]);
});
