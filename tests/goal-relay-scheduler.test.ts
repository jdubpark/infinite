import test from "node:test";
import { randomUUID } from "node:crypto";
import { HeadlessPermissionChannel } from "../packages/host/src/permission-headless.js";
import { permissionAgentFixture } from "./helpers/permission-agent.js";
import assert from "node:assert/strict";
import { GoalService } from "../packages/host/src/goals.js";
import { beginRelay, type RelayDecision, type RelayJournal } from "../packages/host/src/goal-relay-launch.js";
import { assertRelayPlacement, relayPlacement } from "../packages/host/src/goal-relay-placement.js";
import { resolveLimitFallback, teamLineupSchema } from "../packages/host/src/team-types.js";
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

test("the scheduler narrows only the clean worker pool and runs each checkout setup in an isolated guest", async t => {
  const { f, openTeam, owner, streams, commands, current, sprites } = await relayFixture(t, { mixed: true, setup: true });
  const { goal } = owner;
  const project = f.config.projects[0]!, team = project.team!;
  const relay = beginRelay(team.optimizationRelay);
  f.writeRecord("goal", goal.id, { ...owner, fingerprint: "fixture", receipts: {}, relay });
  const teams = openTeam(), goals = new GoalService(f.config, f.key, teams);
  t.after(async () => { await goals.close(); await teams.close(); });
  assert.deepEqual(teams.relayReadiness(project.id), { ready: true, reasons: [] });
  assert.ok(commands.some(({ argv }) => argv[0] === "sh" && argv.includes("npm ci --ignore-scripts && npm rebuild node-pty --nodedir=/usr/local")));
  const before = streams.length;
  goals.start();
  const started = await waitFor(async () => goals.get(goal.id), value => Boolean(value.activeTeamId) || value.status !== "running", 20000);
  await goals.close();
  assert.ok(started.activeTeamId, started.reason);
  const id = started.activeTeamId;
  const read = async () => f.readRecord<Stored>("team", id);
  const stored = await waitFor(read, value => value.prepared || value.run.status === "blocked", 20000);
  assert.equal(stored.run.relayApplied, true, JSON.stringify(goals.relayStatus(goal.id)));
  assert.equal(current.run.goal?.record?.register?.assumptions[0]?.statement, "Private prior strategy");
  assert.equal(stored.run.goal?.record?.version, current.run.goal!.record!.version + 1);
  assert.equal(stored.run.goal?.record?.version, owner.objectiveRecord.version);
  assert.deepEqual(stored.run.goal?.record?.register?.assumptions, []);
  assert.equal(owner.objectiveRecord.assumptions[0]?.statement, "Private prior strategy");
  assert.ok(stored.prepared, stored.run.reason);
  assert.equal(stored.run.baseCommit, current.run.headCommit);
  assert.deepEqual(stored.run.lineup!.implementers.map(worker => worker.id), ["worker"]);
  assert.deepEqual(stored.run.lineup!.reviewer, goal.lineup.reviewer);
  assert.equal(stored.run.intentCheck, "on");
  assert.deepEqual(stored.run.lineup!.coordinator, goal.lineup.coordinator);
  assert.deepEqual(started.lineup, goal.lineup);
  assert.deepEqual(f.config.teams!.lineup!.implementers.map(worker => worker.id), ["worker", "sol"]);
  assert.equal(stored.run.checks.length, 0);
  await teams.close();
  const placement = () => assertRelayPlacement(stored, f.config, sprites, teams["permissions"]);
  team.search = { mode: "measure", share: 0.1 };
  team.routing = { headroomWeight: 2 };
  team.features = { areas: [{ id: "engine", paths: ["src"] }] };
  team.optimizationRelay = { mode: "off" };
  team.setup = { args: team.setup!.args, command: team.setup!.command };
  assert.doesNotThrow(placement);
  team.routing.allowContributor = true;
  assert.throws(placement, /changed after the handoff/);
  delete team.routing.allowContributor;
  team.features.elevated = ["src"];
  assert.throws(placement, /changed after the handoff/);
  delete team.features.elevated;
  team.objective!.register = "off";
  assert.throws(placement, /changed after the handoff/);
  team.objective!.register = "on";
  sprites.agy!.ready = () => false;
  assert.doesNotThrow(placement);
  const restored = openTeam();
  t.after(() => restored.close());
  restored.start();
  const launched = await waitFor(read, value => value.run.members.some(member => member.status === "running") || value.run.status === "blocked", 30000);
  assert.ok(launched.run.members[0]?.sprite?.name, launched.run.reason);
  assert.equal(launched.run.members[0].role, "project-manager");
  assert.equal(launched.relayIsolationDigest, stored.relayIsolationDigest);
  const guestSetup = streams.slice(before).filter(({ command }) => command.argv[0] === "npm" && command.argv[1] === "ci");
  assert.equal(guestSetup.length, 2);
  assert.ok(guestSetup.every(({ command }) => command.user === "agent" && command.argv.includes("--ignore-scripts")));
  const context = streams.slice(before).find(({ command }) => command.argv.at(-1) === ".git/infinite-team-context.json");
  assert.ok(context);
  const guest = JSON.parse(context.bytes.toString());
  assert.deepEqual(guest.configuredProject, { checks: team.checks, setup: team.setup });
  assert.deepEqual(guest.authority.lineup, stored.run.lineup);
  assert.doesNotMatch(context.bytes.toString(), /isolationDigest|relayApplied|gpt-6.2-sol|infinite-metric latency|Private prior strategy/);
});

test("a squash uses the merge as the next base and keeps the approved head on the checks", { timeout: 120_000 }, async t => {
  const { f, openTeam, owner, older, current, input } = await relayFixture(t, { delivery: true });
  const { goal } = owner;
  const base = current.run.deliveryReceipt!.mergeCommit;
  assert.notEqual(base, current.run.headCommit);
  assert.equal(current.run.baseCommit, older.run.deliveryReceipt!.mergeCommit);
  const teams = openTeam();
  f.writeRecord("goal", goal.id, { ...owner, fingerprint: "fixture", receipts: {}, relay: beginRelay(input.policy) });
  const goals = new GoalService(f.config, f.key, teams);
  t.after(async () => { await goals.close(); await teams.close(); });
  goals.start();
  const next = await waitFor(async () => goals.get(goal.id), state => Boolean(state.activeTeamId) || state.status !== "running", 20_000);
  await goals.close();
  assert.ok(next.activeTeamId, next.reason);
  const id = next.activeTeamId;
  const stored = await waitFor(async () => f.readRecord<Stored>("team", id), value => value.prepared || value.run.status === "blocked", 20_000);
  assert.ok(stored.prepared, stored.run.reason);
  assert.equal(stored.run.baseCommit, base);
  assert.equal(stored.source?.head, current.run.headCommit);
  assert.equal(stored.source?.startCommit, base);
  assert.equal(stored.run.relayApplied, undefined);
  assert.deepEqual(stored.run.delivery, input.delivery);
  const [receipt] = f.readRecord<GoalState>("goal", goal.id).relay.recent;
  assert.equal(receipt.reason, "isolation");
  assert.equal(receipt.baseCommit, base);
  assert.equal(receipt.reviewedHead, current.run.headCommit);
  assert.equal(receipt.effective, "ordinary");
  assert.deepEqual(receipt.receiptIds, [older, current].map(item => item.register!.pass!.receipts![0]!.handle));
});

for (const changed of [false, true]) test(`a clean handoff checks the ${changed ? "replaced" : "unchanged"} delegation after restart`, { timeout: 120_000 }, async t => {
  const { f, openTeam, owner, records, streams } = await relayFixture(t);
  const { goal } = owner, project = f.config.projects[0]!, team = project.team!;
  team.permissions = { mode: "coordinator", scope: "Inspect only the assigned engine.", maxDecisions: 3 };
  const agent = permissionAgentFixture(project);
  t.after(() => agent.close());
  const enroll = (direction: string) => agent.delegation.delegate("workspace-one", { requestId: randomUUID(), direction }, { deviceId: "owner-device" });
  const open = () => {
    const teams = openTeam();
    teams.usePermissionAgent(agent);
    Object.assign(f.manager, { headlessChannel: new HeadlessPermissionChannel({
      services: agent, key: f.key, runDir: f.config.runDir,
      sessions: { meta() { throw new Error("No active request"); }, list: async () => [] },
      teamLive: session => teams.permissionAgentLive(session),
    }) });
    t.after(() => teams.close());
    return teams;
  };
  const start = async (teams: ReturnType<typeof open>) => {
    f.writeRecord("goal", goal.id, { ...owner, fingerprint: "fixture", receipts: {}, relay: beginRelay(team.optimizationRelay) });
    const goals = new GoalService(f.config, f.key, teams);
    t.after(() => goals.close());
    goals.start();
    const next = await waitFor(async () => goals.get(goal.id), state => Boolean(state.activeTeamId) || state.status !== "running", 20_000);
    await goals.close();
    assert.ok(next.activeTeamId, next.reason);
    const id = next.activeTeamId;
    const stored = await waitFor(async () => f.readRecord<Stored>("team", id), state => state.prepared || state.run.status === "blocked", 20_000);
    assert.ok(stored.prepared, stored.run.reason);
    return stored;
  };
  const ordinary = open();
  assert.ok(ordinary.relayReadiness(project.id).reasons.includes("permission-isolation"));
  enroll("Inspect files for the task.");
  assert.deepEqual(ordinary.relayReadiness(project.id), { ready: true, reasons: [] });
  const prior = await start(ordinary);
  await ordinary.cancel(prior.run.id, { requestId: randomUUID(), revision: prior.run.revision });
  await ordinary.close();
  assert.ok(!prior.run.relayApplied, "prior cycles did not have this delegation");
  assert.ok(prior.relayAuthorityDigest);
  for (const saved of records) {
    saved.run.permissions = prior.run.permissions;
    saved.run.permissionDecisions = [];
    saved.relayAuthorityDigest = prior.relayAuthorityDigest;
    f.writeRecord("team", saved.run.id, saved);
  }
  const clean = open(), stored = await start(clean);
  await clean.close();
  assert.equal(stored.run.relayApplied, true);
  assert.deepEqual(stored.run.permissions, team.permissions);
  assert.equal(stored.relayAuthorityDigest, prior.relayAuthorityDigest);
  assert.equal(stored.run.goal?.previousWork.length, 0);
  const read = async () => f.readRecord<Stored>("team", stored.run.id);
  const before = streams.length;
  if (changed) enroll("Keep every change with the owner.");
  const restored = open();
  assert.deepEqual(restored.relayReadiness(project.id), { ready: true, reasons: [] });
  restored.start();
  const next = await waitFor(read, state => state.run.status === "blocked" || state.run.members.some(m => m.status === "running"), 20_000);
  assert.equal(next.relayAuthorityDigest, stored.relayAuthorityDigest);
  assert.equal(agent.turns.length, 0);
  const contexts = streams.slice(before).filter(s => s.command.argv.at(-1) === ".git/infinite-team-context.json");
  if (changed) {
    assert.equal(next.run.status, "blocked");
    assert.equal(next.run.blockCode, "relay-isolation-required");
    assert.equal(contexts.length, 0);
  } else {
    assert.ok(next.run.members[0]?.sprite?.name, next.run.reason);
    assert.equal(contexts.length, 1);
    const text = contexts[0].bytes.toString(), context = JSON.parse(text);
    assert.equal(context.runId, stored.run.id);
    assert.deepEqual(context.authority.permissions, team.permissions);
    assert.equal(context.configuredProject.permissions, undefined);
    assert.equal(text.includes(prior.relayAuthorityDigest), false);
    assert.doesNotMatch(text, /Inspect files for the task|Private prior strategy|relayApplied|infinite-metric latency/);
  }
});

test("a coordinator limit switch uses the same configured profile in placement and fallback resolution", async t => {
  const { isolation } = await relayFixture(t);
  const { coordinator, reviewer } = isolation.lineup;
  const lineup = teamLineupSchema.parse({
    ...isolation.lineup,
    coordinator: { ...coordinator, id: "primary", limitFallback: reviewer.id },
    evaluators: [{ ...reviewer, label: "Evaluator" }],
  });
  const placement = relayPlacement({ ...isolation, lineup });
  assert.deepEqual(placement.reasons, []);
  const next = resolveLimitFallback(lineup, lineup.coordinator.id, new Set([coordinator.provider]));
  assert.deepEqual(next, reviewer);
  assert.deepEqual(placement.roles.get("project-manager"), [lineup.coordinator, next]);
});
