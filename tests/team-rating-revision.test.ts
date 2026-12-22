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

const ratedEvent = "The owner rated task build.";

function buildTask(revision: number | undefined, id = "build"): TeamTask {
  return {
    id, title: id, instructions: "Edit", paths: ["a.ts"], dependsOn: [], reviewRounds: 0, status: "integrated",
    ...(revision === undefined ? {} : { revision }),
  };
}

test("a task rating is refused when the task was replaced after the owner saw it", async () => {
  const f = schedulerFixture();
  f.run.status = "ready-for-review";
  f.run.members[0]!.status = "stopped";
  f.run.revision = 2;
  f.run.tasks = [buildTask(2)];
  const host = await inProcessHost({ configure(config) {
    config.projects = f.config.projects;
    config.teams = f.config.teams;
    writeSealed(join(config.stateDir, "teams", `${f.run.id}.sealed`), readFileSync(config.keyFile), `team:${f.run.id}`, { run: f.run, prepared: true, fingerprint: "fixture", receipts: {} });
  } });
  try {
    const record = (host.teams as unknown as { record(id: string): Stored }).record(f.run.id);
    const run = record.run;
    const path = `/teams/${f.run.id}/tasks/build/rating`;
    const rate = (body: Record<string, unknown>, taskPath = path) => host.fetchApi(taskPath, "owner", body);
    const view = async () => (await host.fetchApi(`/teams/${f.run.id}`, "owner")).body;
    const replace = (from: number) => {
      run.continuations = [...(run.continuations ?? []), {
        revision: from, requestId: randomUUID(), at: new Date().toISOString(), reason: "Continued by the owner.",
        headCommit: "a".repeat(40), tasks: structuredClone(run.tasks),
      }];
      run.revision = from + 1;
      run.tasks = [buildTask(from + 1)];
    };
    const ratedEvents = () => run.events.filter(event => event.text === ratedEvent).length;

    assert.equal((await view()).tasks.find((task: TeamTask) => task.id === "build").revision, 2);
    replace(2);

    const stale = randomUUID();
    const refused = await rate({ requestId: stale, score: 4, expectedRevision: 2 });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "stale-task-revision");
    const shown = (await view()).tasks.find((task: TeamTask) => task.id === "build");
    assert.equal(shown.revision, 3);
    assert.equal(shown.ownerRating, undefined);
    assert.equal(run.continuations![0]!.tasks[0]!.ownerRating, undefined);
    assert.equal(record.ratings?.[stale], undefined);
    assert.equal(ratedEvents(), 0);

    const requestId = randomUUID();
    const body = { requestId, score: 4, expectedRevision: 3 };
    const first = await rate(body);
    assert.equal(first.status, 200);
    assert.equal(first.body.id, "build");
    assert.equal(first.body.revision, 3);
    assert.equal(first.body.ownerRating.score, 4);
    const at = first.body.ownerRating.at;
    assert.equal((await rate(body)).body.ownerRating.at, at);

    replace(3);
    for (const retry of [body, { requestId, score: 4 }]) {
      const again = await rate(retry);
      assert.equal(again.status, 200);
      assert.equal(again.body.revision, 3);
      assert.equal(again.body.ownerRating.at, at);
    }
    assert.equal(ratedEvents(), 1);

    const before = ratedEvents();
    const missing = randomUUID();
    const required = await rate({ requestId: missing, score: 4 });
    assert.equal(required.status, 400);
    assert.equal(required.body.code, "task-revision-required");
    assert.equal(record.ratings?.[missing], undefined);
    assert.equal(run.tasks[0]!.ownerRating, undefined);
    assert.equal(ratedEvents(), before);
    for (const expectedRevision of [0, 1.5, "4"]) {
      const invalid = randomUUID();
      assert.equal((await rate({ requestId: invalid, score: 4, expectedRevision })).status, 400);
      assert.equal(record.ratings?.[invalid], undefined);
    }
    assert.equal(run.tasks[0]!.ownerRating, undefined);

    run.tasks = [buildTask(undefined, "legacy")];
    const legacyPath = `/teams/${f.run.id}/tasks/legacy/rating`;
    assert.equal(run.revision, 4);
    assert.equal((await view()).tasks.find((task: TeamTask) => task.id === "legacy").revision, 4);
    const staleLegacy = randomUUID();
    const legacyStale = await rate({ requestId: staleLegacy, score: 3, expectedRevision: 3 }, legacyPath);
    assert.equal(legacyStale.status, 409);
    assert.equal(legacyStale.body.code, "stale-task-revision");
    assert.equal(record.ratings?.[staleLegacy], undefined);
    assert.equal(run.tasks[0]!.ownerRating, undefined);
    const legacyOk = await rate({ requestId: randomUUID(), score: 5, expectedRevision: 4 }, legacyPath);
    assert.equal(legacyOk.status, 200);
    assert.equal(legacyOk.body.ownerRating.score, 5);
  } finally {
    await host.stop();
    f.close();
  }
});
