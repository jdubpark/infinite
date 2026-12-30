import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { recordDigestFor } from "../packages/host/src/objective-digest.js";
import { goalRecordPort } from "../packages/host/src/objective-goals.js";
import type { CorrectionOp } from "../packages/host/src/objective-input.js";
import { applyOwnerOps } from "../packages/host/src/objective-ops.js";
import type { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import { memberScope, promptProject } from "../packages/host/src/team-planning.js";
import { teamReportSchema, type TeamMember, type TeamProject, type TeamReport, type TeamRun } from "../packages/host/src/team-types.js";
import { prepareMemberWorkspace } from "../packages/host/src/team-workspace.js";
import type { Stored, TeamService } from "../packages/host/src/teams.js";
import { holdFetch } from "./fixtures/held-fetch.js";
import { bindSearchGoal } from "./fixtures/search-goal.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { git } from "./team-fixture.js";

type Internals = {
  record(id: string): Stored;
  consume(stored: Stored, member: TeamMember): void;
  block(stored: Stored, error: unknown, member?: TeamMember): void;
  prepareMember(stored: Stored, role: TeamMember["role"]): void;
  replaceStalledMember(stored: Stored, member: TeamMember): Promise<void>;
  step(stored: Stored): Promise<void>;
};
const internals = (teams: TeamService) => teams as unknown as Internals;
const check = { command: process.execPath, args: ["gate.cjs"] };

async function repair(t: TestContext, frozen: string[] | undefined, edits: Record<string, string>, prepare?: (run: TeamRun) => TeamSearchRuntime["goals"]) {
  const f = schedulerFixture(), { run, config } = f, { workspace } = run;
  t.after(() => f.close());
  config.projects[0]!.team = { checks: [check], ...(frozen ? { frozen } : {}) } as TeamProject;
  for (const [name, text] of Object.entries({ value: "wrong", "gate.cjs": "process.exit(1);\n", "other.txt": "other\n" })) writeFileSync(join(workspace, name), text);
  git(workspace, "add", "-A");
  git(workspace, "-c", "user.name=Example Developer", "-c", "user.email=dev@example.invalid", "commit", "-qm", "Integrate a change that fails its check");
  const base = run.baseCommit = run.headCommit = git(workspace, "rev-parse", "HEAD");
  run.status = "implementing";
  run.round = 1;
  const goals = prepare?.(run);
  const cwd = await prepareMemberWorkspace(workspace, randomUUID(), base);
  for (const [name, text] of Object.entries(edits)) writeFileSync(join(cwd, name), text);
  Object.assign(run.members[0]!, { role: "integrator", title: "Integrator", cwd, baseCommit: base });
  f.writeTeam();
  const teams = f.openTeam(), scheduler = internals(teams);
  if (goals) teams.useGoalRecords(goals);
  const stored = scheduler.record(run.id), member = stored.run.members[0]!;
  const settled = () => waitFor(async () => stored.pending?.failure ?? stored.pending, pending => !pending || "code" in pending, 20000);
  const report = async () => {
    member.report = { kind: "result", summary: "Repaired the failing check." };
    scheduler.consume(stored, member);
    await settled();
    await teams.idle();
  };
  const retained = () => {
    assert.equal(stored.run.headCommit, base);
    assert.equal(git(workspace, "rev-parse", "HEAD"), base);
    for (const [name, text] of Object.entries(edits)) assert.equal(readFileSync(join(cwd, name), "utf8"), text, "the refused edit stays in the member's copy");
  };
  const refused = (path: string) => {
    const source = stored.run.recovery?.source;
    assert.equal(source?.code, "task-scope-violation", stored.run.reason);
    assert.ok(source!.reason.includes(`An agent changed "${path}", which the owner froze.`), source!.reason);
    assert.ok(stored.run.members.slice(1).every(item => item.role === "project-manager"), "no other editor continues the refused work");
    retained();
  };
  const integrated = () => {
    assert.equal(stored.run.status, "implementing", stored.run.reason);
    assert.notEqual(stored.run.headCommit, base);
    for (const [name, text] of Object.entries(edits)) assert.equal(git(workspace, "show", `HEAD:${name}`), text.trim());
  };
  return { f, teams, scheduler, stored, member, workspace, settled, report, refused, retained, integrated };
}

const weakened = { "gate.cjs": "process.exit(0);\n" };

test("without frozen paths a repair integrator in a run without a goal may still rewrite the check that judges it", async t => {
  const r = await repair(t, undefined, weakened);
  await r.report();
  r.integrated();
});

test("a repair integrator in a run without a goal cannot integrate an edit to a frozen file", async t => {
  const r = await repair(t, ["gate.cjs"], { ...weakened, value: "correct" });
  await r.report();
  r.refused("gate.cjs");
});

test("a repair that leaves the frozen file alone is integrated", async t => {
  const r = await repair(t, ["gate.cjs"], { value: "correct" });
  await r.report();
  r.integrated();
});

test("a stalled integrator's frozen edit does not pass to its replacement", async t => {
  const r = await repair(t, ["gate.cjs"], weakened);
  await r.scheduler.replaceStalledMember(r.stored, r.member);
  await r.settled();
  await r.teams.idle();
  r.refused("gate.cjs");
});

test("a released search champion's refusal names the frozen file instead of its assigned paths", async t => {
  const r = await repair(t, ["gate.cjs"], weakened), { stored, member } = r, at = stored.run.createdAt;
  Object.assign(member, { role: "implementer", taskId: "edit", status: "stopped" });
  stored.run.tasks = [{ id: "edit", revision: 1, title: "Edit", instructions: "Edit the check.", paths: ["gate.cjs"], dependsOn: [], status: "running", memberId: member.memberId }];
  stored.run.searches = [{ id: randomUUID(), mode: "live", start: "after-fail", state: "exhausted", criterionId: "c1", command: "check", decisionKey: "edit",
    baseCommit: member.baseCommit, contestants: [{ memberId: member.memberId, profileId: "worker", resultAt: at, captured: 1, gate: { result: "fail-scope", ms: 0, at } }] }];
  await r.report();
  r.refused("gate.cjs");
});

test("a handoff team keeps the frozen list of its handoff for both the check and the prompt", () => {
  const project = (frozen?: string[]) => ({ checks: [check], ...(frozen ? { frozen } : {}) }) as TeamProject;
  const host = (team: TeamProject) => ({ config: { projects: [{ id: "fixture", name: "Fixture", path: "/home/dev/projects/fixture", team }] }, searchRuntime: {} });
  const run = (handoff: TeamProject) => ({ projectId: "fixture", handoff: { project: handoff } }) as unknown as TeamRun;
  for (const [saved, live] of [[["gate.cjs"], undefined], [undefined, ["gate.cjs"]]] as const) {
    const current = host(project(live && [...live])), handoff = run(project(saved && [...saved]));
    assert.deepEqual(memberScope(handoff, undefined, current).frozen, saved);
    assert.deepEqual(promptProject(handoff, current)?.frozen, saved);
  }
});

type GoalState = { retired?: "before the cycle" | "during the cycle"; added?: string; addedAndRetired?: string; record?: "unreadable" | "missing" | "older than the cycle"; unlinked?: true };

function goalRecordOf(run: TeamRun) {
  const runtime = {} as TeamSearchRuntime;
  const pin = (path: string) => ({ path, mode: "100644" as const, blob: git(run.workspace, "rev-parse", `HEAD:${path}`) });
  const holder = bindSearchGoal(run, runtime, check, pin("gate.cjs"));
  const correct = (op: CorrectionOp, pins: ReturnType<typeof pin>[] = []) => {
    holder.objectiveRecord = applyOwnerOps(holder.objectiveRecord, { version: holder.objectiveRecord.version, ops: [op] }, { configured: [check], requestId: randomUUID(),
      at: run.updatedAt, pins: { commit: run.baseCommit!, entries: new Map(pins.map(item => [item.path, item])) } });
  };
  return { holder, goals: runtime.goals!, retire: (id: string) => correct({ op: "criterion.retire", id }),
    add: (path: string) => correct({ op: "criterion.add", criterion: { statement: `Keep ${path}.`, check: { kind: "command", run: check }, threshold: { kind: "pass" }, pins: [path] } }, [pin(path)]) };
}

function pinned(state: GoalState = {}) {
  return (run: TeamRun) => {
    const { holder, goals, retire, add } = goalRecordOf(run), goal = run.goal!;
    if (state.retired) retire("c1");
    if (state.retired === "before the cycle") goal.record = recordDigestFor(holder.objectiveRecord, [check]);
    if (state.added) add(state.added);
    if (state.addedAndRetired) { add(state.addedAndRetired); retire("c2"); }
    if (state.record === "older than the cycle") goal.record!.version = holder.objectiveRecord.version + 1;
    if (state.unlinked) delete goal.record;
    if (state.record === "missing") return goalRecordPort(() => undefined, () => assert.fail("A scope check cannot write goal records."));
    return state.record === "unreadable" ? { ...goals, read: () => ({ kind: "unavailable" as const, reason: "record-invalid" as const }) } : goals;
  };
}

for (const [when, state, edits, path] of [
  ["when the cycle starts", {}, weakened, "gate.cjs"],
  ["when the cycle starts, although the owner retired the criterion during it", { retired: "during the cycle" }, weakened, "gate.cjs"],
  ["by a criterion that the owner added during the cycle", { added: "value" }, { value: "correct" }, "value"],
] as [string, GoalState, Record<string, string>, string][]) test(`a project's frozen list also freezes the files pinned ${when}`, async t => {
  const r = await repair(t, ["other.txt"], edits, pinned(state));
  await r.report();
  r.refused(path);
});

test("a repair does not integrate a file that the owner pins while Git fetches the result", async t => {
  let record!: ReturnType<typeof goalRecordOf>;
  const r = await repair(t, ["other.txt"], { value: "correct" }, run => (record = goalRecordOf(run)).goals), fetch = holdFetch(dirname(r.workspace));
  r.f.config.teams!.commandPrefix = fetch.prefix;
  const reported = r.report();
  await fetch.held();
  record.add("value");
  fetch.release();
  await reported;
  r.refused("value");
});

for (const [when, frozen, state, edits] of [
  ["the project sets no frozen list", undefined, {}, weakened],
  ["the owner retired the criterion before the cycle", ["other.txt"], { retired: "before the cycle" }, weakened],
  ["the owner added the criterion during the cycle and retired it again", ["other.txt"], { addedAndRetired: "value" }, { value: "correct" }],
  ["the goal never had an objective record", ["other.txt"], { record: "missing", unlinked: true }, weakened],
] as [string, string[] | undefined, GoalState, Record<string, string>][]) test(`a goal's files stay editable when ${when}`, async t => {
  const r = await repair(t, frozen, edits, pinned(state));
  await r.report();
  r.integrated();
});

for (const record of ["unreadable", "missing", "older than the cycle"] as const) test(`a frozen project refuses a goal result when the record behind the cycle's pins is ${record}`, async t => {
  const r = await repair(t, ["other.txt"], weakened, pinned({ record }));
  await r.report();
  assert.deepEqual([r.stored.run.status, r.stored.run.blockCode], ["blocked", "goal-criteria-pin-unavailable"], r.stored.run.reason);
  assert.match(r.stored.run.reason ?? "", /objective record cannot be read/);
  r.retained();
});
test("a new planner in a frozen project reads the frozen list and the goal's pinned files", async t => {
  const r = await repair(t, ["other.txt"], {}, pinned());
  r.scheduler.prepareMember(r.stored, "project-manager");
  await r.settled();
  await r.teams.idle();
  assert.match(r.stored.run.members.at(-1)!.prompt, /Frozen paths: \["other\.txt","gate\.cjs"\]/);
  r.member.status = "stopped";
  await r.scheduler.step(r.stored);
  await r.settled();
  await r.teams.idle();
  assert.equal(r.f.launches.length, 1, r.stored.run.reason);
  assert.match(r.f.launches[0]!.prompt, /Frozen paths: \["other\.txt","gate\.cjs"\]/);
});

const plan = (paths: string[], dependsOn: string[] = [], extra: object = {}): Extract<TeamReport, { kind: "plan" }> => teamReportSchema.parse({ kind: "plan", summary: "Split the work.", tasks: [
  { id: "first", title: "First part", instructions: "Edit the value.", paths: ["value"], dependsOn },
  { id: "second", title: "Second part", instructions: "Edit the other file.", paths, dependsOn: [] },
], ...extra }) as Extract<TeamReport, { kind: "plan" }>;
const brief = { title: "Fix the value", problem: "The value is wrong.", evidence: [{ source: "value", observation: "It reads wrong." }],
  dataShape: "One file.", acceptance: ["The check passes."], expectedOutcome: "The value is correct.", uiChanges: false };

for (const [fault, report] of [
  ["overlapping tasks", () => plan(["value"])],
  ["a path outside the goal", () => plan(["other.txt"], [], { brief })],
  ["checks that the project did not authorize", () => plan(["other.txt"], [], { brief, verification: { checks: [check] } })],
  ["credential-shaped text", () => plan(["other.txt"], [], { summary: ["fm2", "w".repeat(19)].join("_") })],
] as const) test(`a planner that edited its checkout gets no correction for ${fault}`, async t => {
  const r = await repair(t, undefined, {}, run => {
    const goals = pinned({ unlinked: true })(run);
    run.goal!.allowedPaths = ["value"];
    return goals;
  });
  const { scheduler, stored } = r;
  scheduler.prepareMember(stored, "project-manager");
  await r.settled();
  await r.teams.idle();
  const planner = stored.run.members.at(-1)!, started = stored.run.members.length;
  writeFileSync(join(planner.cwd, "value"), "planned");
  planner.report = report();
  scheduler.consume(stored, planner);
  await r.settled();
  await r.teams.idle();
  assert.equal(stored.run.recovery?.source.code, "read-only-role-changed-files", stored.run.reason);
  assert.match(stored.run.recovery!.source.reason, /"value"/);
  assert.equal(stored.run.members.length, started, "no other planner starts");
  assert.deepEqual([stored.goalPlanCorrectionRevision, stored.run.verificationCorrections, stored.run.credentialCorrections], [undefined, undefined, undefined], "no correction is spent");
  assert.deepEqual(stored.run.tasks, []);
});

test("a run without a goal corrects one invalid plan per revision and blocks on the second", async t => {
  const r = await repair(t, undefined, {});
  const { scheduler, stored, teams } = r, planner = async (report: TeamReport) => {
    const member = stored.run.members.at(-1)!;
    member.report = report;
    scheduler.consume(stored, member);
    await r.settled();
    await teams.idle();
  };
  scheduler.prepareMember(stored, "project-manager");
  await r.settled();
  await planner(plan(["value"]));
  assert.equal(stored.run.status, "planning", stored.run.reason);
  assert.equal(stored.run.members.length, 3);
  assert.match(stored.run.members.at(-1)!.prompt, /Parallel tasks must have separate owned paths/);
  assert.deepEqual(stored.run.tasks, []);

  let error: unknown;
  try { await planner(plan(["other.txt"], ["absent"])); } catch (caught) { error = caught; }
  scheduler.block(stored, error, stored.run.members.at(-1));
  assert.equal(stored.run.status, "blocked");
  assert.equal(stored.run.blockCode, "invalid-plan");
  assert.equal(stored.run.members.length, 3, "the second invalid plan starts no third planner");
  assert.deepEqual(stored.run.tasks, []);
});
