import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { waitFor } from "./helpers.js";
import { fixture } from "./team-fixture.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import type { Attention } from "@infinite/attention";
import type { WorkerState } from "../packages/host/src/types.js";

const exitedAttention: Attention = {
  state: "exited", since: "t", source: "hook", now: "Finished a turn",
  lastActivityAt: "t", hooks: "active", hookErrors: 0, sawTurnEnd: false,
};

test("a member whose Sprite exec session was lost blocks the team with the reason and starts no replacement", { timeout: 120000 }, async () => {
  const f = await fixture("mcp");
  try {
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
    const id = created.body.id as string;
    await waitFor(() => existsSync(join(f.receipts, "mcp-capability.json")), Boolean, 90000);
    const running = await f.get(id);
    const member = running.members.find(candidate => candidate.status === "running");
    assert.ok(member, "a member session is running");
    const file = join(f.host.config.stateDir, "sessions", member.sessionId, "status.sealed");
    const key = readFileSync(f.host.config.keyFile), scope = `${member.sessionId}:status`;
    const before = unseal<WorkerState>(key, scope, readFileSync(file, "utf8"));
    assert.ok(before.workerPid, "the worker records its pid");
    process.kill(before.workerPid, "SIGKILL");
    const reason = "The exec WebSocket closed with code 1006.";
    const lost: WorkerState = { status: "exited", seq: before.seq + 1, screen: "", attention: exitedAttention, executionLost: { reason } };
    writeSealed(file, key, scope, lost);
    const text = `Member ${member.memberId} lost its Sprite exec session. ${reason}`;
    const blocked = await waitFor(() => f.get(id), run => run.status === "blocked", 60000);
    assert.equal(blocked.reason, text);
    assert.equal(blocked.blockCode, "sprite-execution-lost");
    assert.ok(blocked.events.some(event => event.text === text), "the loss is recorded as a run event");
    const stopped = blocked.members.find(candidate => candidate.memberId === member.memberId);
    assert.equal(stopped?.status, "stopped");
    assert.equal(stopped?.stoppedReason, text);
    assert.deepEqual(blocked.members.filter(candidate => candidate.role === member.role && candidate.memberId !== member.memberId), [],
      "no replacement member starts for the lost one");
    assert.notEqual(blocked.reason, "An agent exited without a valid structured report. Its task is unresolved.");
  } finally { await f.close(); }
});
