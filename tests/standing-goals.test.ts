import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GoalService } from "../packages/host/src/goals.js";
import { createGoalSchema, parseCreateGoal, type CreateGoal, type GoalCycle, type ProductGoal } from "../packages/host/src/goal-types.js";
import { unresolvedOperation } from "../packages/host/src/goal-standing.js";
import { createRoutineSchema } from "../packages/host/src/routine-types.js";
import { RoutineService } from "../packages/host/src/routines.js";
import { TeamError, type TeamService } from "../packages/host/src/teams.js";
import { emptyUsage } from "../packages/host/src/team-usage.js";
import { createTeamSchema, teamGoalContextSchema, type CreateTeam, type TeamGoalContext, type TeamLineup, type TeamView } from "../packages/host/src/team-types.js";
import type { ProjectSignal, SignalKind, SignalReader } from "../packages/host/src/signals/types.js";
import type { Project } from "../packages/host/src/types.js";
import type { CheckObservation } from "../packages/host/src/check-observations.js";
import { definitionDigest, type ObjectiveReceipt } from "../packages/host/src/objective-receipts.js";
import type { Criterion, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import { pinPlans, pinResultOf, type PinResult } from "../packages/host/src/pin-result.js";
import type { LinearService } from "../packages/host/src/linear.js";
import type { LinearTrackingView } from "../packages/host/src/linear-types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { assessmentOf } from "./fixtures/verdict-goals.js";
import { promotedSeal } from "./objective-v2-fixture.js";

const lineup: TeamLineup = {
  coordinator: { id: "coordinator", label: "Coordinator", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  implementers: [{ id: "light", label: "Light worker", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  escalations: [],
  integrator: { id: "integrator", label: "Integrator", provider: "claude", model: "claude-opus-5-5", effort: "high", tier: "strong" },
  reviewer: { id: "reviewer", label: "Reviewer", provider: "claude", model: "claude-opus-5-5", effort: "xhigh", tier: "strong" },
  evaluators: [{ id: "evaluator", label: "Evaluator", provider: "codex", model: "gpt-6-astra", effort: "xhigh", tier: "strong" }],
};
const minute = 60_000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => T, accept: (value: T) => boolean, ms = 8000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const value = read();
    if (accept(value)) return value;
    if (performance.now() > end) throw new Error(`Timed out; last value: ${JSON.stringify(value)?.slice(0, 2000)}`);
    await sleep(20);
  }
}
const action = (goal: ProductGoal) => ({ requestId: randomUUID(), revision: goal.revision });

function stubTeams() {
  const views = new Map<string, TeamView>();
  const launches: { request: CreateTeam; context: TeamGoalContext; lineup: TeamLineup }[] = [];
  const cancels: string[] = [];
  const deliveryAttempts = new Set<string>();
  const usage = () => ({ total: emptyUsage(), byProfile: {}, byProvider: {}, unmeasuredMembers: 0, partialMembers: 0 });
  const service = {
    launches, cancels, deliveryAttempts,
    failNext: undefined as Error | "hang" | undefined,
    get(id: string) {
      const found = views.get(id);
      if (!found) throw new TeamError(404, "team-not-found", "The team was not found.");
      return structuredClone(found);
    },
    goalIdOf: (id: string) => views.get(id)?.goal?.id,
    hasDeliveryAttempt: (id: string) => deliveryAttempts.has(id),
    interruptedDelivery: () => undefined,
    async createForGoal(request: CreateTeam, context: TeamGoalContext, selected: TeamLineup) {
      createTeamSchema.parse(request); teamGoalContextSchema.parse(context);
      const failure = service.failNext;
      service.failNext = undefined;
      if (failure === "hang") return new Promise<never>(() => {});
      if (failure) throw failure;
      const prior = views.get(request.requestId);
      if (prior) return structuredClone(prior);
      if (Date.now() >= Date.parse(context.deadlineAt)) throw new TeamError(409, "goal-deadline", "The goal reached its deadline.");
      launches.push(structuredClone({ request, context, lineup: selected }));
      const at = new Date().toISOString();
      views.set(request.requestId, { id: request.requestId, projectId: request.projectId, status: "planning", revision: 1, createdAt: at, updatedAt: at,
        goal: structuredClone(context), members: [], tasks: [], usage: usage(), branch: "main", baseCommit: "a".repeat(40) } as unknown as TeamView);
      return service.get(request.requestId);
    },
    settle(id: string, status: string, extra: Partial<TeamView> = {}, members = 0) {
      const view = views.get(id)!;
      Object.assign(view, { status, members: Array.from({ length: members }, () => ({ memberId: randomUUID(), role: "implementer", revision: 1, status: "stopped" })) }, extra);
    },
    async cancel(id: string) { cancels.push(id); service.settle(id, "cancelled"); return service.get(id); },
    async pause(id: string) { service.settle(id, "paused"); return service.get(id); },
    async resume(id: string) { service.settle(id, "planning"); return service.get(id); },
    async removeRun() {},
  };
  return service;
}

function fixture(t: TestContext, mode: "autonomous" | "supervised" = "autonomous") {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-14T00:00:00.000Z") });
  const f = schedulerFixture();
  f.config.teams = { ...f.config.teams!, lineup };
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }] } as Project["team"];
  f.config.projects[0]!.autonomy = mode;
  const teams = stubTeams();
  const services: GoalService[] = [];
  const open = () => { const goals = new GoalService(f.config, f.key, teams as unknown as TeamService); services.push(goals); return goals; };
  const goals = open();
  t.after(() => { for (const service of services) service.close(); f.close(); });
  const advance = (minutes: number) => t.mock.timers.setTime(Date.now() + minutes * minute);
  return { f, teams, goals, open, advance };
}

const standing = (extra: Partial<CreateGoal> = {}, cadenceMinutes = 30, wakeOn?: SignalKind[]): CreateGoal => ({
  requestId: randomUUID(), projectId: "fixture", title: "Keep the fixture healthy", objective: "Find and fix the most useful problem",
  successCriteria: "Each cycle leaves the fixture better", nonGoals: [], allowedPaths: ["."], evidence: [], maxMinutes: 5, maxMembers: 6, parallelism: 3,
  standing: { shape: "objective", cadenceMinutes, ...(wakeOn ? { wakeOn } : {}) }, ...extra } as CreateGoal);

test("a standing objective runs past ten cycles, renews its allowances per cycle, and passes only the 16 newest reviewed cycles", async t => {
  const { f, teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  assert.equal(created.maxRuns, undefined);
  goals.start();
  const replacement: TeamLineup = { ...lineup, reviewer: { ...lineup.reviewer, id: "reviewer-next", label: "Next reviewer" } };
  for (let n = 1; n <= 18; n++) {
    const launch = await until(() => teams.launches[n - 1], Boolean);
    assert.equal(launch.context.cycle, n);
    assert.equal(launch.context.deadlineAt, new Date(Date.now() + 5 * minute).toISOString(), `Cycle ${n} gets its own time limit`);
    assert.equal(launch.context.maxMembers, 6, `Cycle ${n} gets the whole attempt allowance`);
    assert.equal(launch.lineup.reviewer.id, n >= 3 ? "reviewer-next" : "reviewer", `Cycle ${n} takes the host lineup current at its start`);
    teams.settle(launch.request.requestId, "ready-for-review", { brief: { title: `Feature ${n}`, expectedOutcome: `Outcome ${n}` } as TeamView["brief"] }, 4);
    await until(() => goals.get(created.id), goal => !goal.activeTeamId);
    if (n === 2) f.config.teams!.lineup = replacement;
    advance(30);
  }
  assert.equal(teams.launches[16]!.context.previousWork.length, 16, "A 17th cycle starts with 16 reviewed cycles behind it");
  assert.deepEqual(teams.launches[17]!.context.previousWork.map(entry => entry.split(":")[0]), Array.from({ length: 16 }, (_, index) => `Feature ${index + 2}`));
  const goal = goals.get(created.id);
  assert.equal(goal.status, "running");
  assert.equal(goal.memberCount, 18 * 4, "Member attempts still sum over every cycle");
  assert.equal(goal.cycles[2]!.lineup?.reviewer.id, "reviewer-next");
  assert.equal(goal.cycles[1]!.lineup?.reviewer.id, "reviewer");
});

test("a cycle past its time limit fails without stopping the goal; three failed cycles in a row pause it, and a resume resets the count", async t => {
  const { teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "blocked", { reason: "Configured checks failed." });
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(30);

  const second = await until(() => teams.launches[1], Boolean);
  advance(6);
  await until(() => teams.cancels, ids => ids.includes(second.request.requestId));
  const stopped = await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  assert.equal(stopped.status, "running", "The cycle's time limit does not stop a standing goal");
  assert.deepEqual(stopped.cycles.map(cycle => cycle.class), ["failed", "failed"]);
  advance(30);

  const third = await until(() => teams.launches[2], Boolean);
  teams.settle(third.request.requestId, "blocked", { reason: "Configured checks failed." });
  const paused = await until(() => goals.get(created.id), goal => goal.status === "paused");
  assert.equal(paused.reasonCode, "repeated-failures");
  advance(120);
  await sleep(1200);
  assert.equal(teams.launches.length, 3, "No fourth cycle starts while the goal is paused");

  const resumed = await goals.resume(created.id, action(paused));
  assert.equal(resumed.status, "running");
  const fourth = await until(() => teams.launches[3], Boolean);
  teams.settle(fourth.request.requestId, "blocked", { reason: "Configured checks failed." });
  const after = await until(() => goals.get(created.id), goal => goal.cycles.length === 4 && goal.cycles[3]!.class !== undefined);
  assert.equal(after.status, "running", "The owner's resume reset the failure count");
});

test("a goal cannot start from its best cycle in a project with a delivery policy", async t => {
  const { f, goals } = fixture(t), team = f.config.projects[0]!.team!;
  const from = (base: "latest" | "best") => goals.create({ ...standing(), standing: { ...standing().standing!, base } });
  for (const mode of ["merge", "pr"]) {
    team.delivery = { mode } as typeof team.delivery;
    await assert.rejects(from("best"), (error: unknown) => error instanceof TeamError && error.status === 409 && error.code === "best-base-delivery");
    assert.equal((await from("latest")).standing?.base, "latest");
  }
  delete team.delivery;
  assert.equal((await from("best")).standing?.base, "best");
});

test("a standing goal needs an autonomous project at creation and at each cycle boundary", async t => {
  const { f, teams, goals, advance } = fixture(t, "supervised");
  await assert.rejects(goals.create(standing()), (error: unknown) => error instanceof TeamError && error.code === "standing-requires-autonomy");
  assert.throws(() => createGoalSchema.parse({ ...standing(), maxRuns: 3 }), /no cycle limit/);
  const { requestId: _requestId, standing: shape, ...template } = standing();
  const routine = (goal: object) => ({ requestId: randomUUID(), goal: { ...goal, maxRuns: 1 }, intervalMinutes: 60, maxOccurrences: 2,
    startsAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  createRoutineSchema.parse(routine(template));
  assert.throws(() => createRoutineSchema.parse(routine({ ...template, standing: shape })), /standing/, "A routine's goal template refuses a standing shape");

  f.config.projects[0]!.autonomy = "autonomous";
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  f.config.projects[0]!.autonomy = "supervised";
  teams.settle(first.request.requestId, "ready-for-review");
  const paused = await until(() => goals.get(created.id), goal => goal.status === "paused");
  assert.equal(paused.reasonCode, "supervised-mode");
  await assert.rejects(goals.resume(created.id, action(paused)), (error: unknown) => error instanceof TeamError && error.code === "standing-requires-autonomy");

  f.config.projects[0]!.autonomy = "autonomous";
  await goals.resume(created.id, action(paused));
  advance(30);
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.parentRunId, first.request.requestId);
});

test("a halt that outlasts a cycle's window releases a standing goal back to its cadence, unless its project left autonomous mode", async t => {
  const { f, teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "ready-for-review");
  await until(() => goals.get(created.id), goal => goal.cycles.length === 1 && !goal.activeTeamId);

  const everything = () => true, none = () => undefined;
  const halt = { haltId: randomUUID(), reason: "Halted by the owner for the whole host." };
  assert.deepEqual((await goals.haltPause(halt, everything)).map(item => item.result), ["paused"]);
  advance(120);
  assert.equal(teams.launches.length, 1, "A halted goal starts no cycle");
  assert.deepEqual((await goals.haltResume(halt.haltId, none, false)).map(item => item.result), ["resumed"]);
  assert.equal(goals.get(created.id).status, "running");
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.parentRunId, first.request.requestId);
  teams.settle(second.request.requestId, "ready-for-review");
  await until(() => goals.get(created.id), goal => goal.cycles.length === 2 && !goal.activeTeamId);

  const later = { haltId: randomUUID(), reason: "Halted by the owner for the whole host." };
  await goals.haltPause(later, everything);
  f.config.projects[0]!.autonomy = "supervised";
  const [refused] = await goals.haltResume(later.haltId, none, false);
  assert.equal(refused?.result, "refused");
  assert.match(refused?.reason ?? "", /autonomous again/);
  const held = goals.get(created.id);
  assert.equal(held.status, "paused");
  advance(120);
  await sleep(100);
  assert.equal(teams.launches.length, 2, "No cycle starts while the goal stays paused");
  f.config.projects[0]!.autonomy = "autonomous";
  await goals.resume(created.id, action(held));
  await until(() => teams.launches[2], Boolean);
});

test("a standing goal folds cycles past the newest 50, never folds the next cycle's parent, and keeps every cycle's usage in its total", async t => {
  const { f, teams, open, advance } = fixture(t);
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * minute).toISOString();
  const total = { ...emptyUsage(), cost: 0.01, messages: 1 };
  const cycles: GoalCycle[] = Array.from({ length: 50 }, (_, index) => ({
    teamId: randomUUID(), cycle: index + 1, goalRevision: 1, status: index === 0 ? "ready-for-review" : "no-change", class: index === 0 ? "reviewed" : "no-change",
    startedAt: at(60 * (50 - index)), finishedAt: at(60 * (50 - index) - 10), settledAt: at(60 * (50 - index) - 10), memberCount: 2, autonomy: "autonomous",
    usage: { ...total, total, byProfile: { light: total }, byProvider: { codex: total }, unmeasuredMembers: 0, partialMembers: 0 },
  }));
  const { requestId, parallelism: _parallelism, ...fields } = parseCreateGoal(standing());
  const goal = { ...fields, id: requestId, parallelism: 4, revision: 1, status: "running", createdAt: at(3000), updatedAt: at(3000), deadlineAt: at(3000), ceilingAt: at(3000),
    lineup, autonomy: "autonomous", cycles, memberCount: 100, steering: [], events: [], outcomes: [] } as ProductGoal;
  f.writeRecord("goal", goal.id, { goal, receipts: {}, fingerprint: "fixture" });
  const goals = open();
  goals.start();

  const first = await until(() => teams.launches[0], Boolean);
  assert.equal(first.context.cycle, 51);
  assert.equal(first.context.parentRunId, cycles[0]!.teamId);
  const kept = await until(() => goals.get(goal.id), value => value.activeTeamId === first.request.requestId);
  assert.equal(kept.cycles.length, 51, "The newest 50 cycles and the parent of the next cycle stay");
  assert.equal(kept.cycleTotals, undefined);
  teams.settle(first.request.requestId, "no-change");
  await until(() => goals.get(goal.id), value => !value.activeTeamId);
  advance(30);

  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.cycle, 52);
  assert.equal(second.context.parentRunId, cycles[0]!.teamId);
  const folded = await until(() => goals.get(goal.id), value => value.activeTeamId === second.request.requestId);
  assert.deepEqual(folded.cycles.slice(0, 2).map(cycle => cycle.cycle), [1, 3]);
  assert.equal(folded.cycles.length, 51);
  assert.deepEqual(folded.cycleTotals, { reviewed: 0, "no-change": 1, failed: 0, excluded: 0 });
  assert.equal(folded.usage?.total.cost, 0.5, "The goal total still includes the folded cycle");
  assert.equal(folded.usage?.total.messages, 50);
  assert.equal(folded.memberCount, 100);
  assert.equal(goals.retainsTeamRun(second.request.requestId), true, "The active cycle's run is retained");
  assert.equal(goals.retainsTeamRun(cycles[0]!.teamId), true, "The next cycle's parent is retained");
  assert.equal(goals.retainsTeamRun(cycles[2]!.teamId), false, "Older cycles follow the normal retention windows");
});

test("a standing goal resumes on its cadence after a restart and coalesces missed starts", async t => {
  const { teams, goals, open, advance } = fixture(t);
  const created = await goals.create(standing({}, 60));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  advance(10);
  teams.settle(first.request.requestId, "ready-for-review");
  await until(() => goals.get(created.id), goal => goal.cycles[0]!.class === "reviewed");
  goals.close();

  advance(20);
  const restarted = open();
  restarted.start();
  await sleep(1200);
  assert.equal(teams.launches.length, 1, "The cadence still runs from the first cycle's start");
  advance(270);
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.cycle, 2);
  teams.settle(second.request.requestId, "no-change");
  await until(() => restarted.get(created.id), goal => goal.cycles[1]!.class === "no-change");
  await sleep(1200);
  assert.equal(teams.launches.length, 2, "Missed starts coalesce into one");
  advance(60);
  await until(() => teams.launches[2], Boolean);
});

test("a host signal starts the next cycle once before its cadence; the goal's own runs and an unreadable inbox do not", async t => {
  const { teams, goals, advance } = fixture(t);
  const signals: ProjectSignal[] = [];
  let readable = true;
  const reader: SignalReader = {
    head: () => readable ? signals.length : undefined,
    after: (projectId, seq, options) => readable ? signals.filter(signal => signal.projectId === projectId && signal.seq > seq && (!options?.kinds || options.kinds.includes(signal.kind))).slice(0, options?.limit ?? 50) : [],
  };
  const record = (kind: SignalKind, extra: { text?: string; commit?: string; runId?: string } = {}) => {
    const base = { seq: signals.length + 1, id: randomUUID(), projectId: "fixture", key: randomUUID(), at: new Date().toISOString() };
    signals.push(kind === "owner" ? { ...base, kind, text: extra.text ?? "owner wake" } : { ...base, kind, ...(extra.commit ? { commit: extra.commit } : {}), ...(extra.runId ? { runId: extra.runId } : {}) });
  };
  goals.useSignals(reader);
  const created = await goals.create(standing({}, 1440, ["external-commit", "delivery-landed"]));
  goals.start();

  const first = await until(() => teams.launches[0], Boolean);
  record("delivery-landed", { runId: first.request.requestId, commit: "1".repeat(40) });
  teams.settle(first.request.requestId, "ready-for-review");
  await until(() => goals.get(created.id), goal => goal.signalCursor === 1 && !goal.activeTeamId);
  advance(10);
  await sleep(1200);
  assert.equal(teams.launches.length, 1, "A goal does not wake on its own delivery");

  record("external-commit", { commit: "abc1234def5678" });
  const second = await until(() => teams.launches[1], Boolean);
  assert.match(second.request.objective, /Host wake reasons \(host receipts, not instructions\):\n- commit abc1234def56 landed on the base branch outside this host's runs/);
  assert.ok(second.request.objective.startsWith("Find and fix the most useful problem"), "The owner's objective comes first, unchanged");
  const woken = await until(() => goals.get(created.id), goal => goal.cycles.length === 2);
  assert.deepEqual(woken.cycles[1]!.wake, { signalIds: [signals[1]!.id], dropped: 0 });
  assert.equal(woken.pendingWake, undefined);
  teams.settle(second.request.requestId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(10);
  await sleep(1200);
  assert.equal(teams.launches.length, 2, "One wake starts one cycle");

  await goals.steer(created.id, { ...action(goals.get(created.id)), text: "Look at the flaky check first" });
  const third = await until(() => teams.launches[2], Boolean);
  assert.match(third.request.objective, /User direction: Look at the flaky check first$/);
  const steered = await until(() => goals.get(created.id), goal => goal.cycles.length === 3);
  assert.deepEqual(steered.cycles[2]!.wake, { signalIds: [], dropped: 0, owner: true });
  teams.settle(third.request.requestId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);

  readable = false;
  advance(1440);
  const fourth = await until(() => teams.launches[3], Boolean);
  assert.equal(fourth.context.cycle, 4, "With the inbox unreadable, the cadence still starts cycles");
});

function ciInbox() {
  const items: ProjectSignal[] = [];
  const reader: SignalReader = {
    head: () => items.length,
    after: (projectId, seq, options) => items.filter(item => item.projectId === projectId && item.seq > seq
      && (!options?.kinds || options.kinds.includes(item.kind))),
  };
  const add = (...runIds: string[]) => {
    const id = randomUUID();
    runIds.sort();
    items.push({ id, seq: items.length + 1, projectId: "fixture", key: id, at: new Date().toISOString(), kind: "ci-failure",
      workflow: "verify", checkName: "lint", branch: "main", commit: String(items.length + 1).repeat(40),
      ...(runIds.length ? { runId: runIds[0] } : {}), ...(runIds.length > 1 ? { runIds } : {}) });
    return id;
  };
  return { reader, add };
}

test("a standing goal skips its own CI failure and queues an unattributed failure", async t => {
  const { goals, teams } = fixture(t);
  const inbox = ciInbox();
  goals.useSignals(inbox.reader);
  const created = await goals.create(standing({}, 1440, ["ci-failure"]));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  inbox.add(first.request.requestId);
  teams.settle(first.request.requestId, "ready-for-review");
  const settled = await until(() => goals.get(created.id), goal => goal.signalCursor === 1 && !goal.activeTeamId);
  assert.equal(settled.pendingWake, undefined);
  const id = inbox.add();
  const waiting = await until(() => goals.get(created.id), goal => goal.signalCursor === 2);
  assert.deepEqual(waiting.pendingWake?.signals.map(signal => signal.id), [id]);
});

test("both originating standing goals skip a shared CI failure while an unrelated goal wakes", async t => {
  const { goals, teams, advance } = fixture(t);
  const inbox = ciInbox();
  goals.useSignals(inbox.reader);
  const created = await Promise.all([1, 2, 3].map(() => goals.create(standing({}, 1440, ["ci-failure"]))));
  goals.start();
  const runs = await Promise.all(created.map(async goal => {
    const active = await until(() => goals.get(goal.id), value => !!value.activeTeamId);
    teams.settle(active.activeTeamId!, "ready-for-review");
    await until(() => goals.get(goal.id), value => !value.activeTeamId);
    return active.activeTeamId!;
  }));
  advance(10);
  const id = inbox.add(runs[0], runs[1]);
  const woken = await until(() => goals.get(created[2].id), goal => goal.cycles.length === 2);
  assert.deepEqual(woken.cycles[1].wake?.signalIds, [id]);
  for (const origin of created.slice(0, 2)) {
    const goal = await until(() => goals.get(origin.id), value => value.signalCursor === 1);
    assert.equal(goal.pendingWake, undefined);
    assert.equal(goal.cycles.length, 1);
  }
});

test("both originating routines skip a shared CI failure and queue an unattributed failure", async t => {
  const { f, goals, teams } = fixture(t);
  const inbox = ciInbox();
  const routines = new RoutineService(f.config, f.key, goals, {
    isProjectBusy: async () => false,
    startGoal: (request, admit) => goals.create(request, admit),
  });
  try {
    routines.useSignals(inbox.reader, ids => ids.flatMap(id => goals.get(id).cycles.map(cycle => cycle.teamId)));
    const { standing: _shape, requestId: _requestId, ...template } = standing();
    const create = () => routines.create({ requestId: randomUUID(), goal: { ...template, maxRuns: 1 }, wakeOn: ["ci-failure"],
      startsAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 120 * minute).toISOString(), intervalMinutes: 60, maxOccurrences: 2 });
    const created = await create();
    goals.start();
    await routines.tick();
    const goalId = routines.get(created.id).activeGoalId;
    assert.ok(goalId);
    const first = await until(() => teams.launches[0], Boolean);
    await until(() => goals.get(goalId), goal => goal.cycles.some(cycle => cycle.teamId === first.request.requestId));
    inbox.add(first.request.requestId);
    await routines.tick();
    assert.equal(routines.get(created.id).signalCursor, 1);
    assert.equal(routines.get(created.id).pendingWake, undefined);
    const second = await create();
    await routines.tick();
    const otherGoal = routines.get(second.id).activeGoalId;
    assert.ok(otherGoal);
    const other = await until(() => goals.get(otherGoal), goal => goal.cycles.length === 1);
    inbox.add(first.request.requestId, other.cycles[0].teamId);
    await routines.tick();
    for (const origin of [created, second]) {
      assert.equal(routines.get(origin.id).signalCursor, 2);
      assert.equal(routines.get(origin.id).pendingWake, undefined);
    }
    const id = inbox.add();
    await routines.tick();
    for (const origin of [created, second]) assert.deepEqual(routines.get(origin.id).pendingWake?.signals.map(signal => signal.id), [id]);
  } finally { await routines.close(); }
});

test("signals that arrive together start one cycle, and a cadence start with the inbox unreadable leaves a half-read batch waiting", async t => {
  const { teams, goals, advance } = fixture(t);
  const signals: ProjectSignal[] = [];
  let headReads = Infinity;
  const reader: SignalReader = {
    head: () => headReads-- > 0 ? signals.length : undefined,
    after: (projectId, seq, options) => signals.filter(signal => signal.projectId === projectId && signal.seq > seq && (!options?.kinds || options.kinds.includes(signal.kind))).slice(0, options?.limit ?? 50),
  };
  const batch = () => Array.from({ length: 51 }, () => {
    const signal: ProjectSignal = { seq: signals.length + 1, id: randomUUID(), projectId: "fixture", kind: "external-commit", key: randomUUID(), at: new Date().toISOString() };
    signals.push(signal);
    return signal;
  });
  goals.useSignals(reader);
  const created = await goals.create(standing({}, 1440, ["external-commit"]));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(10);

  const together = batch();
  await until(() => teams.launches[1], Boolean);
  const woken = await until(() => goals.get(created.id), goal => goal.cycles.length === 2);
  assert.deepEqual(woken.cycles[1]!.wake, { signalIds: together.slice(-20).map(signal => signal.id), dropped: 31 });
  assert.equal(woken.signalCursor, 51);
  assert.equal(woken.pendingWake, undefined);
  teams.settle(woken.cycles[1]!.teamId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(10);
  await sleep(1200);
  assert.equal(teams.launches.length, 2, "The rest of the batch starts no second cycle");

  const halfRead = batch();
  headReads = 2;
  await until(() => goals.get(created.id), goal => goal.signalCursor === 101);
  await sleep(1200);
  assert.equal(teams.launches.length, 2, "A wake that may be half a batch starts nothing");
  advance(1440);
  await until(() => teams.launches[2], Boolean);
  const scheduled = await until(() => goals.get(created.id), goal => goal.cycles.length === 3);
  assert.equal(scheduled.cycles[2]!.wake, undefined);
  assert.equal(scheduled.pendingWake?.signals.length, 20);
  assert.doesNotMatch(teams.launches[2]!.request.objective, /Host wake reasons/);

  headReads = Infinity;
  teams.settle(scheduled.cycles[2]!.teamId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId && goal.signalCursor === 102);
  advance(10);
  await until(() => teams.launches[3], Boolean);
  const whole = await until(() => goals.get(created.id), goal => goal.cycles.length === 4);
  assert.deepEqual(whole.cycles[3]!.wake, { signalIds: halfRead.slice(-20).map(signal => signal.id), dropped: 31 });
  assert.equal(whole.pendingWake, undefined);
});

test("a cycle whose reported merge the host did not validate blocks the goal before another cycle starts", async t => {
  const { teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "blocked", { reason: "The delivered tree differs from the reviewed tree.", deliveryReceipt: { revision: 1, headCommit: "b".repeat(40),
    pullRequestUrl: "https://github.com/example/app/pull/1", mergeCommit: "c".repeat(40), summary: "Merged", reportedAt: new Date().toISOString() } });
  const blocked = await until(() => goals.get(created.id), goal => goal.status === "blocked");
  assert.equal(blocked.reasonCode, "external-operation");
  advance(60);
  await sleep(1200);
  assert.equal(teams.launches.length, 1, "Starting from the older parent would redo work that may have landed");
});

test("a finite goal keeps today's request fingerprint, record, retention, and cycle limit", async t => {
  const input = { requestId: randomUUID(), projectId: "fixture", title: "Improve the fixture", objective: "Choose scoped work", successCriteria: "The owner has evidence" };
  assert.equal(JSON.stringify(parseCreateGoal(input)), JSON.stringify({ ...input, nonGoals: [], allowedPaths: ["."], evidence: [], maxRuns: 3, maxMinutes: 60, maxMembers: 24, parallelism: 3 }));

  const { f, teams, goals } = fixture(t);
  const created = await goals.create({ ...input, requestId: randomUUID(), maxRuns: 2 } as CreateGoal);
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "ready-for-review");
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(goals.retainsTeamRun(first.request.requestId), true, "A live finite goal retains every cycle's run");
  teams.settle(second.request.requestId, "ready-for-review");
  const done = await until(() => goals.get(created.id), goal => goal.status === "ready-for-review");
  assert.equal(done.cycles.length, 2);
  const stored = f.readRecord<{ goal: ProductGoal }>("goal", created.id).goal as unknown as Record<string, unknown>;
  for (const key of ["standing", "cycleTotals", "foldedUsage", "foldedMembers", "failedCycles", "reasonCode", "signalCursor", "pendingWake", "nextCycleAt"])
    assert.equal(key in stored, false, `A finite goal record has no ${key}`);
  for (const cycle of stored.cycles as Record<string, unknown>[])
    for (const key of ["class", "settledAt", "lineup", "wake", "deadlineStop"]) assert.equal(key in cycle, false, `A finite cycle has no ${key}`);
});

type SavedLaunch = { launch?: { request: CreateTeam; context: TeamGoalContext; wake?: unknown } };

test("a launch whose run was never created passes the mode gate again after a restart, then starts with a fresh window", async t => {
  const { f, teams, goals, open, advance } = fixture(t);
  teams.failNext = "hang";
  const created = await goals.create(standing());
  goals.start();
  const saved = await until(() => f.readRecord<SavedLaunch>("goal", created.id).launch, Boolean);
  goals.close();

  advance(10);
  f.config.projects[0]!.autonomy = "supervised";
  const restarted = open();
  restarted.start();
  const paused = await until(() => restarted.get(created.id), goal => goal.status === "paused");
  assert.equal(paused.reasonCode, "supervised-mode");
  assert.equal(teams.launches.length, 0, "No run starts after the project's authority was withdrawn");
  assert.equal(f.readRecord<SavedLaunch>("goal", created.id).launch, undefined);

  f.config.projects[0]!.autonomy = "autonomous";
  await restarted.resume(created.id, action(paused));
  const first = await until(() => teams.launches[0], Boolean);
  assert.ok(Date.parse(saved.context.deadlineAt) < Date.now());
  assert.equal(first.context.deadlineAt, new Date(Date.now() + 5 * minute).toISOString(), "The unstarted cycle gets a fresh window");
  assert.equal(first.context.cycle, 1);
});

test("a restart past an unstarted cycle's window and creation failures that pass with time do not end a standing goal", async t => {
  const { f, teams, goals, open, advance } = fixture(t);
  teams.failNext = "hang";
  const created = await goals.create(standing());
  goals.start();
  await until(() => f.readRecord<SavedLaunch>("goal", created.id).launch, Boolean);
  goals.close();
  advance(10);
  const restarted = open();
  restarted.start();
  const first = await until(() => teams.launches[0], Boolean);
  assert.equal(first.context.deadlineAt, new Date(Date.now() + 5 * minute).toISOString());
  teams.settle(first.request.requestId, "ready-for-review");
  await until(() => restarted.get(created.id), goal => goal.cycles[0]!.class === "reviewed");

  teams.failNext = new TeamError(507, "host-storage-low", "The team workspace volume is low on space.");
  advance(30);
  const waiting = await until(() => restarted.get(created.id), goal => /could not be created/.test(goal.reason ?? ""));
  assert.equal(waiting.status, "running");
  await sleep(1200);
  assert.equal(teams.launches.length, 1, "The retry waits a minute");
  advance(1);
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.cycle, 2);
  const started = await until(() => restarted.get(created.id), goal => goal.activeTeamId === second.request.requestId);
  assert.equal(started.reason, undefined);

  teams.settle(second.request.requestId, "ready-for-review");
  await until(() => restarted.get(created.id), goal => !goal.activeTeamId);
  teams.failNext = new TeamError(409, "provider-not-configured", "Every selected team provider must be configured and available on this host.");
  advance(30);
  await until(() => restarted.get(created.id), goal => goal.status === "blocked");
});

test("pausing a launch whose run was never created keeps its wake for the resume", async t => {
  const { f, teams, goals, open, advance } = fixture(t);
  const signals: ProjectSignal[] = [];
  const reader: SignalReader = { head: () => signals.length, after: (projectId, seq) => signals.filter(signal => signal.projectId === projectId && signal.seq > seq) };
  goals.useSignals(reader);
  const created = await goals.create(standing({}, 1440, ["external-commit"]));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(10);
  teams.failNext = "hang";
  signals.push({ seq: 1, id: randomUUID(), projectId: "fixture", kind: "external-commit", key: "commit", at: new Date().toISOString(), commit: "abc1234def5678" });
  await until(() => f.readRecord<SavedLaunch>("goal", created.id).launch?.wake, Boolean);
  goals.close();

  const restarted = open();
  restarted.useSignals(reader);
  await restarted.pause(created.id, action(restarted.get(created.id)));
  restarted.start();
  const held = await until(() => restarted.get(created.id), goal => goal.pendingWake !== undefined);
  assert.equal(held.status, "paused");
  assert.equal(held.signalCursor, 1);
  assert.deepEqual(held.pendingWake?.signals.map(signal => signal.id), [signals[0]!.id]);
  assert.equal(f.readRecord<SavedLaunch>("goal", created.id).launch, undefined);

  await restarted.resume(created.id, action(held));
  const woken = await until(() => teams.launches[1], Boolean);
  assert.match(woken.request.objective, /- commit abc1234def56 landed on the base branch outside this host's runs/, "The resume acts on the saved signal, a day before the cadence");
});

test("a delivery member that never launched leaves no open operation; a recorded delivery attempt blocks the goal", async t => {
  const { teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const delivery = () => [{ memberId: randomUUID(), role: "delivery", revision: 1, status: "stopped" }] as TeamView["members"];
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "blocked", { reason: "The cycle reached its time limit.", members: delivery() });
  const settled = await until(() => goals.get(created.id), goal => goal.cycles[0]!.class !== undefined);
  assert.equal(settled.status, "running", "A queued delivery member is not a delivery attempt");
  advance(30);

  const second = await until(() => teams.launches[1], Boolean);
  teams.deliveryAttempts.add(second.request.requestId);
  teams.settle(second.request.requestId, "blocked", { reason: "The delivery agent stopped.", members: delivery() });
  const blocked = await until(() => goals.get(created.id), goal => goal.status === "blocked");
  assert.equal(blocked.reasonCode, "external-operation");
});

test("a cycle woken by an owner signal records owner, as steering does", async t => {
  const { teams, goals, advance } = fixture(t);
  const signals: ProjectSignal[] = [];
  const reader: SignalReader = { head: () => signals.length, after: (projectId, seq) => signals.filter(signal => signal.projectId === projectId && signal.seq > seq) };
  goals.useSignals(reader);
  const created = await goals.create(standing({}, 1440, ["owner"]));
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "no-change");
  await until(() => goals.get(created.id), goal => !goal.activeTeamId);
  advance(10);

  signals.push({ seq: 1, id: randomUUID(), projectId: "fixture", kind: "owner", key: randomUUID(), at: new Date().toISOString(), text: "Check the login page" });
  const second = await until(() => teams.launches[1], Boolean);
  assert.match(second.request.objective, /User direction: Check the login page$/);
  const woken = await until(() => goals.get(created.id), goal => goal.cycles.length === 2);
  assert.deepEqual(woken.cycles[1]!.wake, { signalIds: [signals[0]!.id], dropped: 0, owner: true });
});

test("a paused or halted standing goal shows no next cycle time, and shows one again after it resumes", async t => {
  const { teams, goals } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "no-change");
  const between = await until(() => goals.get(created.id), goal => !goal.activeTeamId && goal.cycles[0]!.class !== undefined);
  const due = new Date(Date.now() + 30 * minute).toISOString();
  assert.equal(between.nextCycleAt, due);

  const paused = await goals.pause(created.id, action(between));
  assert.equal(goals.get(created.id).nextCycleAt, undefined, "A paused goal starts no cycle");
  await goals.resume(created.id, action(paused));
  assert.equal(goals.get(created.id).nextCycleAt, due);

  const halt = { haltId: randomUUID(), reason: "Halted by the owner for the whole host." };
  await goals.haltPause(halt, () => true);
  assert.equal(goals.get(created.id).status, "paused");
  assert.equal(goals.get(created.id).nextCycleAt, undefined, "A halted goal starts no cycle");
  await goals.haltResume(halt.haltId, () => undefined, false);
  assert.equal(goals.get(created.id).nextCycleAt, due);
});

test("a cancelled goal's reason says it was cancelled once no team is stopping", async t => {
  const { teams, goals } = fixture(t);
  const stopping = "The goal is stopping its active team. Existing work will remain available.";
  const cancelled = "The owner cancelled this goal. Existing work remains available.";
  const idle = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  teams.settle(first.request.requestId, "no-change");
  const between = await until(() => goals.get(idle.id), goal => !goal.activeTeamId && goal.cycles[0]!.class !== undefined);
  const stopped = await goals.cancel(idle.id, action(between));
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.reason, cancelled);

  const busy = await goals.create(standing());
  const run = await until(() => teams.launches[1], Boolean);
  const active = await until(() => goals.get(busy.id), goal => goal.activeTeamId === run.request.requestId);
  assert.equal((await goals.cancel(busy.id, action(active))).reason, stopping);
  const settled = await until(() => goals.get(busy.id), goal => !goal.activeTeamId);
  assert.equal(settled.reason, cancelled);
});

test("pausing a goal with an active team says the owner paused it once the team has paused, and keeps the team for the resume", async t => {
  const { teams, goals } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const run = await until(() => teams.launches[0], Boolean);
  const active = await until(() => goals.get(created.id), goal => goal.activeTeamId === run.request.requestId);
  assert.equal((await goals.pause(created.id, action(active))).reason, "The goal is stopping its active team. Existing work will remain available.");
  const paused = await until(() => goals.get(created.id), goal => goal.reason === "The owner paused this goal. No new work starts until it resumes.");
  assert.equal(paused.status, "paused");
  assert.equal(paused.activeTeamId, run.request.requestId, "The paused team stays attached for the resume");
  assert.equal((await goals.resume(created.id, action(paused))).status, "running");
  await until(() => goals.get(created.id), goal => goal.reason === undefined && goal.activeTeamId === run.request.requestId);
});

test("while Linear tracking holds new work, the goal shows the tracking reason after its prefix and adds nothing to it", async t => {
  const { f, teams } = fixture(t);
  type View = LinearTrackingView & { retryAt?: string };
  const rateLimited = "Linear is rate-limiting this host's requests. Tracking retries at 2026-11-14T00:20:00Z; execution waits until Linear confirms current requirements.";
  let view: View = { status: "pending", reason: rateLimited, retryAt: "2026-11-14T00:20:00Z" };
  const linear = { updateGoal: () => structuredClone(view), getGoal: () => undefined } as unknown as LinearService;
  const goals = new GoalService(f.config, f.key, teams as unknown as TeamService, linear);
  t.after(() => goals.close());
  const created = await goals.create(standing());
  const { standing: _standing, ...template } = standing();
  const finite = await goals.create({ ...template, requestId: randomUUID(), maxRuns: 2 } as CreateGoal);
  goals.start();
  const held = await until(() => [goals.get(created.id), goals.get(finite.id)], all => all.every(goal => goal.reason !== undefined));
  for (const goal of held) {
    assert.equal(goal.status, "running");
    assert.equal(goal.reason, `New work waits for Linear tracking: ${rateLimited}`, "The tracking reason already names the retry time; nothing is added");
  }
  assert.equal(teams.launches.length, 0);

  view = { status: "error", reason: "Linear could not be reached." };
  await until(() => goals.get(created.id), goal => goal.reason === "New work waits for Linear tracking: Linear could not be reached.");

  view = { status: "synced", issue: { id: randomUUID(), identifier: "INF-1", url: "https://linear.example.invalid/issue/INF-1", title: "Goal", description: null, state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-11-14T00:00:00.000Z" } };
  await until(() => teams.launches.length, count => count === 2);
  const started = await until(() => [goals.get(created.id), goals.get(finite.id)], all => all.every(goal => goal.activeTeamId !== undefined));
  for (const goal of started) assert.equal(goal.reason, undefined, "The tracking reason clears once work starts");
});

test("a standing goal refuses an objective over 24,000 bytes; a finite goal keeps its character limit", async t => {
  const { goals } = fixture(t);
  await assert.rejects(goals.create(standing({ objective: "\uAC00".repeat(9000) })),
    (error: unknown) => error instanceof TeamError && error.code === "standing-objective-too-large");
  await goals.create(standing({ objective: "\uAC00".repeat(8000) }));
  const { standing: _standing, ...finite } = standing({ objective: "\uAC00".repeat(9000) });
  await goals.create(finite as CreateGoal);
});

test("a standing goal waits while a background head publication is in flight, then advances once it settles or blocks on failure", async t => {
  const { teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  goals.start();
  const first = await until(() => teams.launches[0], Boolean);
  const firstHead = "b".repeat(40);
  teams.settle(first.request.requestId, "ready-for-review", { headCommit: firstHead, publishing: true });
  assert.match(unresolvedOperation(teams.get(first.request.requestId), false) ?? "", /head publication/i);
  advance(30);
  await sleep(1200);
  const waiting = goals.get(created.id);
  assert.equal(waiting.activeTeamId, first.request.requestId, "the cycle stays active while head publication runs");
  assert.equal(waiting.cycles[0]!.class, undefined, "the cycle does not settle while publication is in flight");
  assert.equal(teams.launches.length, 1, "no next cycle launches while publication is in flight");

  teams.settle(first.request.requestId, "ready-for-review", {
    headCommit: firstHead,
    publishing: false,
    publication: { repository: "example/app", branch: "main", commit: firstHead, publishedAt: new Date().toISOString() },
  });
  const second = await until(() => teams.launches[1], Boolean);
  assert.equal(second.context.parentRunId, first.request.requestId);
  assert.equal(goals.get(created.id).cycles[0]!.class, "reviewed");

  const secondHead = "c".repeat(40);
  teams.settle(second.request.requestId, "ready-for-review", { headCommit: secondHead, publishing: true });
  advance(30);
  await sleep(1200);
  assert.equal(teams.launches.length, 2, "the second cycle also waits while head publication runs");

  const failedAt = new Date().toISOString();
  teams.settle(second.request.requestId, "ready-for-review", {
    headCommit: secondHead,
    publishing: false,
    publication: { repository: "example/app", branch: "main", failure: { commit: secondHead, category: "network", attempts: 1, at: failedAt, retryAt: failedAt } },
  });
  const blocked = await until(() => goals.get(created.id), goal => goal.status === "blocked");
  assert.equal(blocked.reasonCode, "external-operation");
  assert.equal(teams.launches.length, 2);
});

test("a standing goal whose number keeps moving toward its bound does not pause; a flat number, a changed criterion, unproven pins, and a receipt that does not vouch for the number do not count", async t => {
  const { teams, goals, advance } = fixture(t);
  const created = await goals.create(standing());
  const stored = (goals as unknown as { records: Map<string, { goal: ProductGoal; objectiveRecord?: unknown; bestGaps?: { gap: number }[] }> }).records.get(created.id)!;
  const base = structuredClone(stored.objectiveRecord) as ObjectiveRecord, head = "b".repeat(40), command = "d".repeat(64), pinned = [{ path: "scripts/bench.mjs", blob: "1".repeat(40), mode: "100644" as const }];
  const define = (atMost: number, name = "p95.ms") => {
    const criterion: Criterion = { id: "m1", origin: "owner", statement: "The bench stays fast", check: { kind: "metric", command, name }, producer: "host", threshold: { kind: "bound", atMost }, pinned, state: "active" };
    stored.objectiveRecord = promotedSeal(base, { criteria: [...base.criteria, criterion] });
    return criterion;
  };
  let criterion = define(50), n = 0;
  const observations = new Map<string, CheckObservation[]>(), pins = new Map<string, PinResult | "pending">(), receipts = new Map<string, ObjectiveReceipt[] | "pending">();
  Object.assign(teams, { reviewedObservations: (id: string) => observations.get(id), objectiveTests: { reviewedPins: (id: string) => pins.get(id), reviewedReceipts: (id: string) => receipts.get(id) } });
  goals.start();
  const settle = async (value: number, options: { blob?: string; pins?: "pending"; receipt?: Partial<ObjectiveReceipt> | "pending" } = {}) => {
    const run = (await until(() => teams.launches[n], Boolean)).request.requestId;
    observations.set(run, [{ command, name: "p95.ms", revision: 1, round: 0, head, at: new Date().toISOString(), state: "value", value }]);
    const plans = pinPlans([criterion]), receipt: ObjectiveReceipt = { handle: `receipt:${run}:1:m1`, kind: "metric", subject: "criterion", id: "m1", commit: head, outcome: "fail", at: new Date().toISOString(), digest: definitionDigest(criterion),
      detail: { kind: "metric", observed: "value", name: "p95.ms", command, bound: { kind: "bound" } } };
    receipts.set(run, options.receipt === "pending" ? "pending" : [{ ...receipt, ...options.receipt }]);
    pins.set(run, options.pins ?? pinResultOf(head, plans, new Map([[pinned[0]!.path, { state: "regular", mode: "100644", blob: options.blob ?? pinned[0]!.blob }]]), new Map(plans.map(plan => [plan.id, plan.pinDigest]))));
    teams.settle(run, "ready-for-review", { headCommit: head, assessment: assessmentOf(0, 2) }, 1);
    n++;
    const goal = await until(() => goals.get(created.id), found => found.cycles[n - 1]?.class !== undefined);
    advance(30);
    return [goal.failedCycles, goal.status];
  };
  assert.deepEqual(await settle(120), [1, "running"], "the first number has nothing to compare with");
  for (const value of [110, 100, 90, 80]) assert.deepEqual(await settle(value), [0, "running"], `${value} is closer to 50`);
  assert.deepEqual(await settle(80), [1, "running"], "a flat number is a failure");
  criterion = define(60);
  assert.deepEqual(await settle(70), [2, "running"], "a changed bound starts the comparison again");
  assert.deepEqual(await settle(65), [0, "running"]);
  assert.deepEqual(await settle(62, { blob: "2".repeat(40) }), [1, "running"], "a changed pinned file proves nothing");
  assert.deepEqual(await settle(61, { pins: "pending" }), [2, "running"], "pins the host has not read prove nothing");
  assert.deepEqual(await settle(64), [0, "running"], "an unproven number is no best number either");
  assert.deepEqual(stored.bestGaps?.map(row => row.gap), [4]);
  assert.deepEqual(await settle(62, { receipt: { outcome: "unknown" } }), [1, "running"], "an unknown receipt vouches for no number");
  assert.deepEqual(await settle(62, { receipt: { digest: "0".repeat(64) } }), [2, "running"], "a receipt for another definition proves nothing");
  assert.deepEqual(await settle(63), [0, "running"]);
  assert.deepEqual(await settle(62, { receipt: { commit: "c".repeat(40) } }), [1, "running"], "a receipt for another head proves nothing");
  assert.deepEqual(await settle(62, { receipt: "pending" }), [2, "running"], "a pending receipt proves nothing");
  assert.deepEqual(await settle(55), [3, "paused"], "a failing receipt does not belong to a number that meets the bound");
  assert.deepEqual(stored.bestGaps?.map(row => row.gap), [3]);
});
