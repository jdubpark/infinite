import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readsStateSchema } from "../packages/host/src/read-phases.js";
import { finite, stubFixture, until } from "./fixtures/verdict-goals.js";

test("a goal carries its remaining member budget across cycles and keeps usage for every reader", async t => {
  const { goals, teams } = stubFixture(t);
  const goal = await goals.create(finite({ maxMembers: 4 }));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean, "first cycle");
  const id = first.request.requestId;
  teams.settle(id, "planning", {}, 4);
  const { members, usage } = teams.get(id);
  members[0]!.role = "project-manager";
  for (const scout of members.slice(1)) scout.role = "scout";
  const reads = readsStateSchema.parse({ v: 1, requests: [{
    id: randomUUID(), revision: 1, requester: { role: "project-manager", memberId: members[0]!.memberId },
    depth: 1, digest: "a".repeat(64), status: "ended", phases: [{ id: "inspect", status: "settled", steps: [{
      id: "find", key: "b".repeat(64), status: "complete", output: randomUUID(), memberIds: members.slice(2).map(scout => scout.memberId),
    }] }],
  }] });
  teams.settle(id, "ready-for-review", { members, reads, usage: { ...usage, unmeasuredMembers: 4 } });
  const settled = await until(() => goals.get(goal.id), value => value.activeTeamId !== id, "first cycle to settle");
  assert.equal(settled.memberCount, 2, "the planner and the scout outside the read pool use the ordinary allowance");
  assert.equal(teams.launches[1]?.context.maxMembers, 2);
  teams.forget(id);
  assert.equal(goals.get(goal.id).usage?.unmeasuredMembers, 4, "a removed team's usage includes both pool attempts");
});
