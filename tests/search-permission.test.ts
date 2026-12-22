import test from "node:test";
import assert from "node:assert/strict";
import type { PermissionAgentServices } from "../packages/host/src/permission-agent-types.js";
import type { PermissionHost } from "../packages/host/src/team-permission-agent.js";
import { TeamPermissionReview } from "../packages/host/src/team-permission-review.js";
import type { Stored } from "../packages/host/src/teams.js";

test("a search challenger can never use either permission reviewer, even after a late dialog", async () => {
  const members = ["primary", "second"].map(memberId => ({
    memberId, sessionId: "session-" + memberId, revision: 2, status: "running", role: "implementer", taskId: "parse",
  }));
  const search = { id: "search", mode: "live", state: "wide", decisionKey: "parse",
    contestants: members.map(({ memberId }) => ({ memberId })) };
  const stored = { run: { id: "run", projectId: "project", revision: 2, status: "implementing",
    members, searches: [search], permissions: { mode: "delegate" } } } as unknown as Stored;
  const reads: string[] = [];
  const service = new TeamPermissionReview({ records: new Map([["run", stored]]),
    manager: { state: async (id: string) => { reads.push(id); throw new Error("no dialog"); } } } as unknown as PermissionHost);
  const alive = (i: number) => service.permissionAgentLive({ id: members[i]!.sessionId, team: {
    runId: "run", memberId: members[i]!.memberId, taskId: "parse", revision: 2, role: "implementer",
  } } as Parameters<typeof service.permissionAgentLive>[0]);
  await service.maybeStartPermissionReview(stored, stored.run.members[0]!);
  await service.maybeStartPermissionReview(stored, stored.run.members[1]!);
  assert.deepEqual(reads, ["session-primary"]);
  service.usePermissionAgent({ pipeline: { serves: () => ({ served: true }) }, delivery: {} } as unknown as PermissionAgentServices);
  service.agentSwitched.add("run");
  assert.equal(alive(0), true);
  assert.equal(alive(1), false);
  search.state = "resolved";
  assert.equal(alive(1), false);
});
