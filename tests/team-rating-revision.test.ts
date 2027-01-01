import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { TeamTask } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { inProcessHost } from "./helpers.js";

const buildTask = (revision?: number): TeamTask => ({
  id: "build", title: "build", instructions: "Edit", paths: ["a.ts"], dependsOn: [], reviewRounds: 0, status: "integrated",
  ...(revision === undefined ? {} : { revision }),
});

test("a rating names the task revision that the owner saw, and a replaced task is not rated", async () => {
  const f = schedulerFixture();
  f.run.status = "ready-for-review";
  f.run.members[0]!.status = "stopped";
  f.run.revision = 1;
  f.run.tasks = [buildTask(1)];
  const host = await inProcessHost({ configure(config) {
    config.projects = f.config.projects;
    config.teams = f.config.teams;
    writeSealed(join(config.stateDir, "teams", `${f.run.id}.sealed`), readFileSync(config.keyFile), `team:${f.run.id}`, { run: f.run, prepared: true, fingerprint: "fixture", receipts: {} });
  } });
  try {
    const record = (host.teams as unknown as { record(id: string): Stored }).record(f.run.id), run = record.run;
    const rate = (body: Record<string, unknown>) => host.fetchApi(`/teams/${f.run.id}/tasks/build/rating`, "owner", { requestId: randomUUID(), score: 4, ...body });
    const shown = async () => (await host.fetchApi(`/teams/${f.run.id}`, "owner")).body.tasks[0] as TeamTask;
    const replace = (task: TeamTask) => {
      run.continuations = [...(run.continuations ?? []), {
        revision: run.revision, requestId: randomUUID(), at: new Date().toISOString(), reason: "Continued by the owner.", headCommit: "a".repeat(40), tasks: structuredClone(run.tasks),
      }];
      run.revision++;
      run.tasks = [task];
    };
    const refused = async (body: Record<string, unknown>, status: number, code: string) => {
      const requestId = randomUUID(), events = run.events.length, answer = await rate({ requestId, ...body });
      assert.deepEqual([answer.status, answer.body.code], [status, code]);
      assert.equal(record.ratings?.[requestId], undefined);
      assert.equal(run.tasks[0]!.ownerRating, undefined);
      assert.equal(run.events.length, events);
    };
    assert.equal((await host.fetchApi("/me", "owner")).body.teams.ratingRevision, 1);

    const earlier = await rate({ score: 2 });
    assert.deepEqual([earlier.status, earlier.body.ownerRating.score], [200, 2], "a run at revision 1 takes a rating from an app that does not send the revision");

    const seen = (await shown()).revision;
    replace(buildTask(2));
    await refused({ expectedRevision: seen }, 409, "stale-task-revision");
    await refused({}, 400, "task-revision-required");
    assert.equal((run.continuations![0]!.tasks[0] as TeamTask).ownerRating?.score, 2, "the replaced task keeps its own rating");

    const body = { requestId: randomUUID(), expectedRevision: 2 };
    const first = await rate(body);
    assert.deepEqual([first.status, first.body.revision, first.body.ownerRating.score], [200, 2, 4]);
    replace(buildTask());
    const again = await rate(body);
    assert.deepEqual([again.status, again.body.revision, again.body.ownerRating.at], [200, 2, first.body.ownerRating.at], "a retry gets its receipt after the task was replaced");

    assert.equal((await shown()).revision, 3, "a task without its own revision is shown with the revision of the run");
    await refused({ expectedRevision: 2 }, 409, "stale-task-revision");
    for (const expectedRevision of [0, 1.5, "3"]) assert.equal((await rate({ expectedRevision })).status, 400);
    const unrevised = { requestId: randomUUID(), expectedRevision: 3 };
    const rated = await rate(unrevised);
    assert.deepEqual([rated.status, rated.body.title, rated.body.revision, rated.body.ownerRating.score], [200, "build", 3, 4]);
    assert.deepEqual((await rate(unrevised)).body, rated.body, "a retry gets the same answer");
    replace(buildTask(4));
    assert.deepEqual((await rate(unrevised)).body, rated.body, "a retry gets the same answer after the task was replaced");
  } finally {
    await host.stop();
    f.close();
  }
});

test("every place that clears the tasks of a run raises its revision, and only a plan sets them", () => {
  const root = fileURLToPath(new URL("../packages/host/src/", import.meta.url));
  const cleared: string[] = [], unraised: string[] = [], set: string[] = [];
  const text = (node: ts.Node) => node.getText().replaceAll("!", "");
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts"))) {
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      ts.forEachChild(node, visit);
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !/(^|\.)run\.tasks$/.test(text(node.left))) return;
      if (!ts.isArrayLiteralExpression(node.right) || node.right.elements.length) { set.push(`${file}: ${text(node)}`); return; }
      const run = text(node.left).slice(0, -".tasks".length), statement = node.parent, block = statement.parent;
      assert.ok(ts.isExpressionStatement(statement) && ts.isBlock(block), `${file}: ${text(node)} is a statement of a block`);
      const before = block.statements.slice(0, block.statements.indexOf(statement)).map(text);
      cleared.push(file);
      if (!before.some(line => line === `${run}.revision++;` || line === `${run}.revision = nextRevision;`)) unraised.push(`${file}: ${text(node)}`);
    };
    visit(source);
  }
  assert.deepEqual(unraised, []);
  assert.deepEqual(set, ["team-consumer.ts: run.tasks = tasks"]);
  assert.ok(cleared.length >= 6, `the check found ${cleared.length} places`);
});
