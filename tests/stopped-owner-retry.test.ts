import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GoalService } from "../packages/host/src/goals.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";
import type { Manager } from "../packages/host/src/manager.js";
import { MissionService } from "../packages/host/src/missions.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { bootId } from "../packages/host/src/process-census.js";
import { genericOperationFailureReason, interruptedOperationReason } from "../packages/host/src/team-recovery.js";
import type { TeamMember } from "../packages/host/src/team-types.js";
import { TeamError, type TeamService } from "../packages/host/src/teams.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { deliveryInternals, deliveryRecord, type DeliveryStored } from "./fixtures/team-delivery-record.js";
import { waitFor } from "./helpers.js";
import { limitLineup } from "./team-fixture.js";

type Owner = "nobody" | "handoff" | "goal" | "mission";
type Work = "delivery" | "result" | "review" | "deadline" | "setup";
type Harness = Awaited<ReturnType<typeof deliveryRecord>>;

const from = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const request = (revision: number) => ({ requestId: randomUUID(), revision });
const kept = ({ run, deliveryAttempt, pending, halt }: DeliveryStored) => structuredClone({ status: run.status, revision: run.revision, reason: run.reason, blockCode: run.blockCode,
  recovery: run.recovery, deliveryRecovery: run.deliveryRecovery, deliveryAttempt, pending, halt, members: run.members.map(({ memberId, status, report }) => ({ memberId, status, report })) });

function endedSessions(manager: Manager, members: TeamMember[]) {
  const ended = new Map(members.map(member => [member.sessionId, member])), exited = { status: "exited", seq: 0, attention: { state: "idle" } };
  const real = manager as unknown as Record<"meta" | "state" | "stopTeamSession" | "events", (id: string, ...rest: unknown[]) => unknown>;
  const answers = {
    meta: (member: TeamMember) => ({ session: { team: { runId: member.runId, memberId: member.memberId, revision: member.revision, role: member.role }, cwd: member.cwd, provider: member.provider, title: member.title } }),
    state: async () => exited, stopTeamSession: async () => exited,
    events: (_member: TeamMember, cursor: unknown) => ({ cursor, events: [], more: false }),
  };
  for (const name of ["meta", "state", "stopTeamSession", "events"] as const) {
    const original = real[name].bind(manager);
    real[name] = (id, ...rest) => { const member = ended.get(id); return member ? answers[name](member, rest[0]) : original(id, ...rest); };
  }
}

function ownedBy(h: Harness, owner: Owner) {
  const { config } = h.f.host, key = readFileSync(config.keyFile), id = randomUUID(), at = from(-40), lineup = structuredClone(limitLineup), limits = { deadlineAt: from(60), maxMembers: 24 };
  const save = (kind: "goal" | "mission", record: object) => {
    mkdirSync(join(config.stateDir, `${kind}s`), { recursive: true, mode: 0o700 });
    writeSealed(join(config.stateDir, `${kind}s`, `${id}.sealed`), key, `${kind}:${id}`, { fingerprint: "fixture", receipts: {}, ...record });
  };
  if (owner === "handoff") h.run.handoff = { ...limits, sourceSessionId: randomUUID(), checkpointHead: h.headCommit, project: config.projects.find(project => project.id === h.run.projectId)!.team! };
  if (owner === "goal") {
    const scope = { successCriteria: "The summary is better", nonGoals: [], allowedPaths: ["."], evidence: [] };
    h.run.goal = { id, revision: 1, cycle: 1, previousWork: [], ...scope, ...limits };
    const goal: ProductGoal = { id, projectId: h.run.projectId, title: "Improve the summary", objective: "Improve the summary of the fixture", ...scope, ...limits,
      maxMinutes: 60, parallelism: 1, revision: 1, status: "running", createdAt: at, updatedAt: at, maxRuns: 2, lineup, activeTeamId: h.id, memberCount: 0, steering: [], events: [], outcomes: [],
      cycles: [{ teamId: h.id, cycle: 1, goalRevision: 1, status: h.run.status, startedAt: at, memberCount: 0 }] };
    save("goal", { goal });
  }
  if (owner === "mission") {
    h.run.missionId = id;
    const mission: Mission = { id, groupId: "fixture-group", groupName: "Fixture", repoProjectIds: [h.run.projectId], title: "Mission", objective: "Complete one subtask",
      maxSubtasks: 1, maxMinutes: 60, deadlineAt: limits.deadlineAt, revision: 1, status: "working", createdAt: at, updatedAt: at, lineup: lineup as Mission["lineup"],
      subtasks: [{ id: "a", repoProjectId: h.run.projectId, title: "Subteam", objective: "Complete the task", size: "team", parallelism: 2, dependsOn: [], status: "running", teamId: h.id }],
      decisions: [], steering: [], events: [] };
    save("mission", { mission, folder: h.run.workspace, repos: [], attempts: [], inbox: [], notes: [], notified: [], launches: {}, ops: [], refusals: 0 });
  }
  const coordinatorWaits = { list: async () => [], meta: () => { throw Object.assign(new Error("No session."), { code: "ENOENT" }); }, hostLoad: { held: () => "The fixture starts no coordinator." } } as unknown as Manager;
  return { id, open: (teams: TeamService) => owner === "goal" ? new GoalService(config, key, teams)
    : owner === "mission" ? new MissionService(config, key, coordinatorWaits, teams, { get: () => { throw new Error("The test mission has no group."); } }) : undefined };
}

function failed(h: Harness, source: TeamMember) {
  const error = new TeamError(409, "integration-conflict", "The result does not apply to the integration commit.");
  h.run.members = h.run.members.filter(member => member !== h.member);
  h.run.status = "implementing"; h.stored.deliveryAttempt = undefined;
  h.stored.pending = { id: randomUUID(), kind: "result", revision: 1, failure: { code: error.code, reason: error.message, at: from(0) },
    source: { memberId: source.memberId, role: source.role, cwd: source.cwd, baseCommit: source.baseCommit, headCommit: h.headCommit, workspace: "member" } };
  return error;
}

function stopped(h: Harness, work: Work, blocked: boolean) {
  const block = (error: unknown) => (h.teams as unknown as { block(stored: DeliveryStored, error: unknown): void }).block(h.stored, error);
  const decision = { id: randomUUID(), revision: 1, policyHash: "p", targetMemberId: randomUUID(), targetSessionId: randomUUID(), targetCwd: h.member.cwd, promptId: 1, promptHash: "h", evidenceHash: "e",
    authorityHash: "a", prompt: { id: 1, kind: "permission", source: "screen", title: "Allow?", options: [] }, option: 0, expiresAt: from(5), answerRequestId: randomUUID() };
  h.member.status = "stopped";
  if (work === "delivery") h.consume({ kind: "blocked", summary: "The provider refused the publication, and nothing was published." });
  else if (work === "result") {
    const error = failed(h, h.run.members.find(member => member.role === "implementer")!);
    if (!blocked) return deliveryInternals(h.teams).save(h.stored);
    h.run.permissionDecisions = [{ ...decision, status: "pending" } as never];
    block(error);
  } else if (work === "deadline" || work === "setup") {
    failed(h, h.run.members.find(member => member.role === "implementer")!);
    delete h.stored.pending!.failure;
    h.run.goal!.deadlineAt = from(-1);
    try { (h.teams as unknown as { assertBudget(run: DeliveryStored["run"]): void }).assertBudget(h.run); } catch (error) { block(error); }
    if (work === "setup") {
      const error = new TeamError(409, "team-setup-failed", "The member's setup command failed.");
      delete h.stored.pending!.source;
      Object.assign(h.stored.pending!, { kind: "member", failure: { code: error.code, reason: error.message, at: from(0) } });
      block(error);
    }
    assert.equal(h.run.blockCode, "goal-deadline");
  } else {
    const reviewer: TeamMember = { ...h.member, memberId: randomUUID(), sessionId: randomUUID(), role: "permission-coordinator", title: "permission review",
      report: { kind: "permission-decision", decisionId: decision.id, verdict: "escalate", summary: "The owner must answer." } };
    const error = failed(h, reviewer);
    h.run.members.push(reviewer);
    h.run.permissionDecisions = [{ ...decision, status: blocked ? "escalated" : "reviewing", coordinatorMemberId: reviewer.memberId } as never];
    if (blocked) return block(error);
    reviewer.status = "reported";
    Object.assign(h.stored.pending!, { failure: undefined, witness: { boot: bootId(), processes: [{ pid: 999999, start: "1" }], groups: [], sessions: [] } });
    deliveryInternals(h.teams).save(h.stored);
  }
}

async function scenario(owner: Owner, work: Work, blocked: boolean, play: (h: Harness, owned: ReturnType<typeof ownedBy>, reopen: () => Promise<TeamService>) => Promise<void>) {
  const h = await deliveryRecord("pr", undefined, undefined, { reviewLineage: true });
  try {
    const team = h.f.host.config.projects.find(project => project.id === h.run.projectId)!.team!, policy = team.delivery!;
    writeFileSync(join(h.f.receipts, "delivery-branch"), h.run.branch, { mode: 0o600 });
    const owned = ownedBy(h, owner);
    if (blocked) team.delivery = { ...policy, repository: "example/changed" };
    stopped(h, work, blocked);
    assert.equal(h.run.status === "blocked", blocked, h.run.reason);
    await play(h, owned, async () => {
      await h.teams.close();
      team.delivery = policy;
      return h.f.openTeamService({ start: false, manager: manager => endedSessions(manager, h.run.members) });
    });
  } finally { await h.f.close(); }
}

const routes = (teams: TeamService, { id, run }: Harness) => Promise.all([teams.resume(id, request(run.revision)), teams.reconcileDelivery(id, { ...request(run.revision), text: "Nothing was published." })]
  .map(sent => sent.then(() => "accepted", (error: Error) => error.message)));

for (const [owner, stop, work] of [["goal", "cancel", "delivery"], ["goal", "pause", "delivery"], ["goal", "cancel", "result"], ["goal", "cancel", "review"], ["goal", "pause", "deadline"], ["goal", "pause", "setup"], ["mission", "none", "delivery"], ["mission", "pause", "result"]] as const)
test(`a restart leaves the blocked run of a ${owner} as it was (${stop}, ${work})`, { timeout: 120_000 }, () => scenario(owner, work, true, async (h, owned, reopen) => {
  const before = { ...kept(h.stored), halt: undefined }, first = owned.open(h.teams)!;
  const settled = (goal: ProductGoal) => stop === "pause" && work === "delivery"
    ? goal.activeTeamId === h.id && Boolean(goal.reason?.includes(`\`infinite goal cancel ${owned.id}\``)) : goal.activeTeamId === undefined;
  let second: ReturnType<typeof owned.open>;
  try {
    if (stop === "pause") await first.pause(owned.id, request(1));
    h.teams.start(); first.start();
    if (first instanceof GoalService) await waitFor(async () => first.get(owned.id), settled);
    else await waitFor(async () => first.get(owned.id), mission => mission.subtasks[0]!.status === "blocked");
    if (stop === "cancel") await first.cancel(owned.id, request(1));
    await waitFor(async () => h.stored.halt, halt => halt === undefined);
    await first.close();
    assert.deepEqual(kept(h.stored), before);
    const refused = await routes(h.teams, h);

    const teams = await reopen(), stored = deliveryInternals(teams).records.get(h.id)!;
    assert.deepEqual({ ...kept(stored), halt: undefined }, before);
    second = owned.open(teams)!;
    second.start();
    for (let pass = 0; pass < 2; pass += 1) { await deliveryInternals(teams).step(stored); await second.idle(); }
    assert.deepEqual(kept(stored), before);
    if (second instanceof GoalService) assert.ok(settled(second.get(owned.id)), second.get(owned.id).reason);
    assert.deepEqual(await routes(teams, h), refused);
  } finally { await first.close(); await second?.close(); }
}));

test("a pass that cannot save the end of its halt revives no blocked run of a goal", { timeout: 120_000 }, () => scenario("goal", "result", true, async (h, _owned, reopen) => {
  const teams = await reopen(), internals = deliveryInternals(teams), stored = internals.records.get(h.id)!, save = internals.save.bind(teams), before = kept(stored);
  let failures = 0;
  internals.save = record => {
    if (!record.halt && failures === 0) { failures += 1; throw new Error("The disk is full."); }
    save(record);
  };
  for (let pass = 0; pass < 3; pass += 1) await internals.step(stored);
  assert.equal(failures, 1);
  assert.deepEqual({ ...kept(stored), halt: before.halt }, before);
  assert.ok(stored.run.events.some(event => event.text === genericOperationFailureReason), "the failed save is in the run's history");
}));

for (const owner of ["goal", "mission"] as const)
test(`the run of a ${owner} that a restart interrupts during a permission review stays blocked for its owner over a second restart`, { timeout: 120_000 }, () => scenario(owner, "review", false, async (h, owned, reopen) => {
  const seen: unknown[] = [], review = h.stored.pending!.id;
  for (let restart = 0; restart < 2; restart += 1) {
    const teams = await reopen(), internals = deliveryInternals(teams), stored = internals.records.get(h.id)!, save = internals.save.bind(teams), second = owned.open(teams)!;
    Object.assign((teams as unknown as { options: object }).options, { processes: { table: async () => ({ boot: bootId(), rows: [] }), start: async () => undefined, census: async () => ({ ok: true, findings: [] }) } });
    const note = () => seen.push([stored.run.status, stored.run.reason, stored.pending?.id]);
    note();
    internals.save = record => { note(); save(record); };
    try {
      second.start(); await second.idle();
      for (let pass = 0; pass < 3; pass += 1) { await internals.step(stored); await second.idle(); note(); }
      await waitFor(async () => second instanceof GoalService ? second.get(owned.id).status : second.get(owned.id).subtasks[0]!.status, status => status === "blocked");
    } finally { await second.close(); await teams.close(); }
  }
  for (const state of seen) assert.deepEqual(state, ["blocked", interruptedOperationReason, review]);
}));

for (const [owner, work, blocked] of [["nobody", "delivery", true], ["nobody", "result", true], ["handoff", "delivery", true], ["goal", "delivery", false], ["goal", "result", false], ["mission", "delivery", false]] as const)
test(`a restart goes on with the ${blocked ? "blocked" : "active"} run of ${owner === "nobody" ? owner : `a ${owner}`} (${work})`, { timeout: 120_000 }, () => scenario(owner, work, blocked, async (h, owned, reopen) => {
  const known = new Set(h.run.members.map(member => member.memberId)), teams = await reopen(), second = owned.open(teams);
  try {
    assert.equal(teams.get(h.id).status, "planning");
    teams.start(); second?.start();
    await waitFor(async () => teams.get(h.id).members.filter(member => !known.has(member.memberId) && member.startedAt), members => members.length > 0, 30_000);
  } finally { await second?.close(); }
}));
