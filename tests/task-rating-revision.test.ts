import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TeamTask } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { inProcessHost } from "./helpers.js";

type Fixture = ReturnType<typeof schedulerFixture>;

const STALE = { code: "stale-task-revision", error: "This task changed. Refresh before rating." };

function integrated(id: string, revision?: number): TeamTask {
  return { id, title: id, instructions: "Edit", paths: [`${id}.ts`], dependsOn: [], ...(revision === undefined ? {} : { revision }), reviewRounds: 0, status: "integrated" } as TeamTask;
}

async function hostFor(f: Fixture) {
  f.run.status = "ready-for-review";
  f.run.members[0]!.status = "stopped";
  f.run.revision = 2;
  return inProcessHost({ configure(config) {
    config.projects = f.config.projects;
    config.teams = f.config.teams;
    writeSealed(join(config.stateDir, "teams", `${f.run.id}.sealed`), readFileSync(config.keyFile), `team:${f.run.id}`, { run: f.run, prepared: true, fingerprint: "fixture", receipts: {} });
  } });
}

const record = (host: { teams: unknown }, id: string) => (host.teams as { record(id: string): Stored }).record(id);

function replace(stored: Stored, taskId: string) {
  const current = stored.run.tasks.find(task => task.id === taskId)!;
  const next = { ...current, revision: 3 } as TeamTask;
  delete next.ownerRating;
  stored.run.tasks = stored.run.tasks.map(task => task.id === taskId ? next : task);
  stored.run.revision = 3;
}

const ratingEvents = (stored: Stored, text: string) => stored.run.events.filter(event => event.text === text).length;

test("a task rating is refused when the task was replaced after the owner saw it", async () => {
  const f = schedulerFixture();
  f.run.tasks = ["build", "match", "omit", "replay", "bare", "legacy-a", "legacy-b", "malformed"].map(id => integrated(id, 2));
  for (const id of ["legacy-a", "legacy-b"]) delete (f.run.tasks.find(task => task.id === id) as { revision?: number }).revision;
  const host = await hostFor(f);
  try {
    const rate = (taskId: string, body: Record<string, unknown>) => host.fetchApi(`/teams/${f.run.id}/tasks/${taskId}/rating`, "owner", { requestId: randomUUID(), score: 4, ...body });
    const stored = record(host, f.run.id);

    const matched = await rate("match", { expectedRevision: 2 });
    assert.equal(matched.status, 200);
    assert.equal(matched.body.id, "match");
    assert.equal(matched.body.revision, 2);
    assert.equal(matched.body.ownerRating.score, 4);
    assert.equal(host.teams.get(f.run.id).tasks.find(task => task.id === "match")?.ownerRating?.score, 4);

    const omitted = await rate("omit", {});
    assert.equal(omitted.status, 200);
    assert.equal(omitted.body.ownerRating.score, 4);

    for (const value of [0, -1, 1.5, "2", null]) {
      const bad = await rate("malformed", { expectedRevision: value });
      assert.equal(bad.status, 400, `expectedRevision ${JSON.stringify(value)}`);
      assert.equal(bad.body.error, "Invalid request");
    }
    assert.equal(stored.run.tasks.find(task => task.id === "malformed")?.ownerRating, undefined);
    assert.deepEqual(Object.keys(stored.ratings ?? {}).length, 2);

    const legacyMatch = await rate("legacy-a", { expectedRevision: stored.run.revision });
    assert.equal(legacyMatch.status, 200);
    assert.equal(legacyMatch.body.ownerRating.score, 4);
    const legacyStale = await rate("legacy-b", { expectedRevision: stored.run.revision + 1 });
    assert.equal(legacyStale.status, 409);
    assert.deepEqual(legacyStale.body, STALE);
    assert.equal(stored.run.tasks.find(task => task.id === "legacy-b")?.ownerRating, undefined);

    const replayId = randomUUID();
    const replayBody = { requestId: replayId, score: 5, expectedRevision: 2 };
    const first = await host.fetchApi(`/teams/${f.run.id}/tasks/replay/rating`, "owner", replayBody);
    assert.equal(first.status, 200);
    const bareId = randomUUID();
    const bareBody = { requestId: bareId, score: 3, expectedRevision: 2 };
    const bareFirst = await host.fetchApi(`/teams/${f.run.id}/tasks/bare/rating`, "owner", bareBody);
    assert.equal(bareFirst.status, 200);
    delete stored.ratings![bareId]!.target;

    for (const id of ["build", "replay", "bare"]) replace(stored, id);
    const outbox = stored.outbox?.length ?? 0;
    const events = ratingEvents(stored, "The owner rated task build.");
    const ratingsBefore = Object.keys(stored.ratings ?? {}).length;

    const requestId = randomUUID();
    const stale = await host.fetchApi(`/teams/${f.run.id}/tasks/build/rating`, "owner", { requestId, score: 4, expectedRevision: 2 });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, STALE);
    assert.equal(stored.run.tasks.find(task => task.id === "build")?.ownerRating, undefined);
    assert.equal(stored.ratings?.[requestId], undefined);
    assert.equal(Object.keys(stored.ratings ?? {}).length, ratingsBefore);
    assert.equal(ratingEvents(stored, "The owner rated task build."), events);
    assert.equal(stored.outbox?.length ?? 0, outbox);
    const retried = await host.fetchApi(`/teams/${f.run.id}/tasks/build/rating`, "owner", { requestId, score: 4, expectedRevision: 3 });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.revision, 3);
    assert.equal(retried.body.ownerRating.score, 4);

    const replayed = await host.fetchApi(`/teams/${f.run.id}/tasks/replay/rating`, "owner", replayBody);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.revision, 2);
    assert.equal(replayed.body.ownerRating.at, first.body.ownerRating.at);
    assert.equal(stored.run.tasks.find(task => task.id === "replay")?.ownerRating, undefined);
    assert.equal(ratingEvents(stored, "The owner rated task replay."), 1);
    const reused = await host.fetchApi(`/teams/${f.run.id}/tasks/replay/rating`, "owner", { ...replayBody, expectedRevision: 3 });
    assert.equal(reused.status, 409);
    assert.equal(reused.body.code, "request-id-reused");

    const bareReplay = await host.fetchApi(`/teams/${f.run.id}/tasks/bare/rating`, "owner", bareBody);
    assert.equal(bareReplay.status, 200);
    assert.equal(bareReplay.body.ownerRating.at, bareFirst.body.ownerRating.at);
    assert.notEqual(bareReplay.body.revision, 3);
    assert.equal(stored.run.tasks.find(task => task.id === "bare")?.ownerRating, undefined);
  } finally {
    await host.stop();
    f.close();
  }
});

test("a scout rating compares expectedRevision with the run revision", async () => {
  const f = schedulerFixture();
  const scoutId = randomUUID();
  f.run.tasks = [integrated("build", 2)];
  f.run.revision = 2;
  f.run.discovery = { revision: 2, summary: "Discovery", tasks: [{ id: "look", title: "Look", instructions: "Read", status: "complete", memberId: scoutId }] };
  const host = await hostFor(f);
  try {
    const rate = (body: Record<string, unknown>) => host.fetchApi(`/teams/${f.run.id}/tasks/${encodeURIComponent("scout:look")}/rating`, "owner", { requestId: randomUUID(), score: 4, ...body });
    const stored = record(host, f.run.id);
    const stale = await rate({ expectedRevision: stored.run.revision + 1 });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.body, STALE);
    assert.equal(Object.keys(stored.ratings ?? {}).length, 0);
    const matched = await rate({ expectedRevision: stored.run.revision });
    assert.equal(matched.status, 200);
    assert.equal(matched.body.memberId, scoutId);
    assert.equal(matched.body.ownerRating.score, 4);
  } finally {
    await host.stop();
    f.close();
  }
});
