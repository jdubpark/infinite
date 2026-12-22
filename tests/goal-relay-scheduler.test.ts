import test from "node:test";
import assert from "node:assert/strict";
import { GoalService } from "../packages/host/src/goals.js";
import { beginRelay, type RelayDecision, type RelayJournal } from "../packages/host/src/goal-relay-launch.js";
import type { Stored } from "../packages/host/src/teams.js";
import { waitFor } from "./helpers.js";
import { relayFixture } from "./helpers/relay-fixture.js";

type GoalState = { relay: RelayJournal; launch?: { relay: RelayDecision } };

for (const mode of ["auto", "shadow", "revoked", "without-profile", "legacy"] as const) {
  test(`the scheduler creates exactly one next cycle and preserves the ${mode} policy on recovery`, async t => {
    const { f, openTeam, owner, current, input } = await relayFixture(t);
    const { goal } = owner;
    const project = f.config.projects[0]!;
    const policy = project.team!.optimizationRelay!;
    if (mode === "shadow") policy.mode = "shadow";
    if (mode === "without-profile") delete policy.profile;
    const relay = mode === "legacy" ? undefined : beginRelay(policy);
    f.writeRecord("goal", goal.id, { ...owner, fingerprint: "fixture", receipts: {}, ...(relay && { relay }) });
    const read = () => f.readRecord<GoalState>("goal", goal.id);
    const teams = openTeam();
    const create = teams.createForGoal.bind(teams);
    let saved: GoalState | undefined, starts = 0;
    teams.createForGoal = async (...args) => {
      starts++;
      saved = read();
      if (mode === "revoked") project.team!.optimizationRelay = { mode: "off" };
      return create(...args);
    };
    const goals = new GoalService(f.config, f.key, teams);
    t.after(async () => { await goals.close(); await teams.close(); });
    goals.start();
    const after = await waitFor(async () => goals.get(goal.id), state => Boolean(state.activeTeamId) || state.status !== "running", 20000);
    await goals.close();
    assert.ok(after.activeTeamId, after.reason);
    assert.equal(starts, 1);
    assert.equal(after.cycles.length, 3);
    const id = after.activeTeamId, team = teams.get(id);
    assert.equal(team.goal?.parentRunId, current.run.id);
    assert.equal(team.relayApplied, mode === "auto" ? true : undefined);
    assert.equal(team.goal?.previousWork.length, mode === "auto" ? 0 : 2);
    assert.equal(team.goal?.record?.version, current.run.goal!.record!.version);
    assert.ok(!("relay" in after) && !("relay" in team.goal!));
    const storedTeam = await waitFor(async () => f.readRecord<Stored>("team", id), result => result.prepared || result.run.status === "blocked", 20000);
    assert.ok(storedTeam.prepared, storedTeam.run.reason);
    assert.equal(storedTeam.run.baseCommit, input.baseCommit);
    assert.deepEqual(storedTeam.deliveryReviewLineage, current.deliveryReviewLineage);
    if (mode === "legacy") {
      assert.ok(!read().relay && !saved?.launch?.relay);
      assert.deepEqual(goals.relayStatus(goal.id), { mode: "off" });
      return;
    }
    const pending = saved?.launch?.relay;
    assert.equal(pending?.requestId, id);
    assert.equal(pending?.reason, mode === "without-profile" ? "profile-unavailable" : "eligible");
    assert.equal(saved?.relay.usedRevision, undefined);
    const state = read();
    assert.equal(state.launch, undefined);
    const receipt = state.relay.recent[0]!;
    assert.equal(receipt.reason, mode === "revoked" ? "revoked" : pending?.reason);
    assert.equal(receipt.effective, mode === "auto" ? "clean" : "ordinary");
    assert.equal(state.relay.applied, Number(mode === "auto"));
    assert.equal(state.relay.simulatedUses, Number(mode === "shadow"));
    assert.deepEqual(goals.relayStatus(goal.id), state.relay);
    if (mode !== "auto") return;
    assert.equal(receipt.receiptIds?.length, 2);
    assert.ok(!("criteria" in team.goal!));
    assert.ok(saved);
    f.writeRecord("goal", goal.id, saved);
    project.team!.optimizationRelay = { mode: "off" };
    const recovered = new GoalService(f.config, f.key, teams);
    t.after(() => recovered.close());
    recovered.start();
    const again = await waitFor(async () => recovered.get(goal.id), value => Boolean(value.activeTeamId) || value.status !== "running", 20000);
    await recovered.close();
    assert.equal(again.activeTeamId, id, again.reason);
    assert.equal(again.cycles.length, 3);
    assert.deepEqual(read().relay, state.relay);
    assert.equal(teams.get(id).relayApplied, true);
    assert.equal(teams.get(id).goal?.previousWork.length, 0);
  });
}
