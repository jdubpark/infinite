import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { buildSwarm, findUnit, type SwarmTeam } from "@infinite/attention/swarm";
import { buildDecisionQueue } from "../packages/host/src/decision-queue.js";
import type { HaltTargets } from "../packages/host/src/halt/rules.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

const owner = { deviceId: "owner-device", label: "Owner phone" };
const scope = { scope: "project", projectId: "fixture" } as const;
const noTargets: HaltTargets = { haltPause: async () => [], haltResume: async () => [] };

test("the open decisions of a paused team count exactly while the host's queue holds them", async () => {
  const f = schedulerFixture();
  const write = (title: string) => {
    const id = randomUUID(), memberId = randomUUID(), decisionId = randomUUID();
    const run: TeamRun = {
      ...structuredClone(f.run), id, title, status: "needs-input",
      members: [{ ...f.run.members[0]!, runId: id, memberId, sessionId: randomUUID(), status: "waiting" }],
      decisions: [{ id: decisionId, memberId, revision: 1, question: "Which file should change?", options: ["a.txt", "b.txt"], createdAt: new Date().toISOString() }],
    };
    f.writeRecord("team", id, { run, prepared: true, fingerprint: "fixture", receipts: {} });
    return { id, decisionId };
  };
  const parked = write("Paused by its owner"), stopped = write("Paused by the emergency stop");
  const teams = f.openTeam(), halt = new HaltService({ config: f.config, key: f.key });
  halt.useServices({ routines: noTargets, goals: noTargets, missions: noTargets, teams }, () => false);
  const rows = () => JSON.parse(JSON.stringify(teams.listItems())) as (SwarmTeam & { held?: boolean })[];
  const counted = (list = rows()) => {
    const model = buildSwarm({ sessions: [], teams: list, missions: [], now: Date.now() });
    return [parked, stopped].map(({ id }) => findUnit(model, id)?.waiting);
  };
  const queued = () => {
    const { decisions } = buildDecisionQueue({ sessions: [], missions: [], teams: teams.decisionQueueCandidates().map(candidate => ({ ...candidate, goalCanAnswer: true })) });
    return [parked, stopped].map(({ id }) => decisions.filter(decision => decision.origin.id === id).length);
  };
  const agree = (expected: number[], label: string) => {
    assert.deepEqual(queued(), expected, `${label}: the host's queue`);
    assert.deepEqual(counted(), expected, `${label}: the shared model`);
  };
  const text = (id: string) => teams.answer(id, id === parked.id ? parked.decisionId : stopped.decisionId, { requestId: randomUUID(), revision: 1, text: "Change a.txt" });
  try {
    agree([1, 1], "both teams wait for input");
    assert.ok(rows().every(row => !("held" in row)), "only a paused team carries the field, so other rows keep their size");

    await teams.pause(parked.id, { requestId: randomUUID(), revision: 1 });
    assert.equal(teams.get(parked.id).status, "paused");
    agree([0, 1], "the owner paused one team");
    await assert.rejects(text(parked.id), { code: "team-paused" });

    await halt.engage(scope, { requestId: randomUUID() }, owner);
    assert.equal(teams.get(stopped.id).status, "paused");
    agree([0, 1], "the emergency stop paused the other team");
    assert.deepEqual([parked, stopped].map(({ id }) => rows().find(row => row.id === id)?.held), [false, true]);
    assert.deepEqual([parked, stopped].map(({ id }) => teams.get(id).held), [false, true], "the full view says the same");
    assert.deepEqual(counted(rows().map(({ held: _held, ...row }) => row)), [1, 1], "an older host sends no answer, so its count stays");

    await halt.release(scope, { requestId: randomUUID(), keepPaused: true }, owner);
    assert.equal(teams.get(stopped.id).status, "paused");
    agree([0, 1], "the stop ended and the team stays paused where it waits");

    await text(stopped.id);
    agree([0, 0], "the host took the answer");
  } finally { halt.stop(); f.close(); }
});
