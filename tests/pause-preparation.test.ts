import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInTheWay } from "../packages/host/src/check-correction.js";
import { GoalService } from "../packages/host/src/goals.js";
import type { Manager } from "../packages/host/src/manager.js";
import { hostProcesses, newWitness, processStart, type CensusResult, type HostProcesses } from "../packages/host/src/process-census.js";
import { TeamError, TeamService } from "../packages/host/src/teams.js";
import type { Project } from "../packages/host/src/types.js";
import { deliveryInternals, deliveryRecord } from "./fixtures/team-delivery-record.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { finite, lineup, until } from "./fixtures/verdict-goals.js";

type Operation = { kind: string; recording?: true; source?: { role: string }; failure?: { code?: string } };
type Saved = { halt?: string; pending?: Operation; run: { blockCode?: string } };
type Fixture = ReturnType<typeof schedulerFixture>;

const POSIX = { timeout: 120_000, skip: process.platform === "win32" && "process groups are POSIX" };
const HOLD_OUTPUT = `const { existsSync, writeFileSync } = require("node:fs"), file = process.argv[1]; writeFileSync(file + ".held", "");
setInterval(() => { if (existsSync(file + ".release") || !existsSync(file)) process.exit(0); }, 50);`;
const hangingSetup = (file: string, hangs: number) => ({ command: process.execPath, args: ["-e", `const { appendFileSync, readFileSync } = require("node:fs"), file = process.argv[1];
appendFileSync(file, "x");
if (readFileSync(file, "utf8").length === ${hangs}) {
  require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(HOLD_OUTPUT)}, file], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
  setTimeout(() => {}, 120000);
}`, file] });
const held = (starts: string) => until(() => existsSync(`${starts}.held`), Boolean, "the agent's setup that holds its output", 30_000);
const release = (starts: string) => writeFileSync(`${starts}.release`, "");
const refusalOf = (action: Promise<unknown>) => action.then(() => "accepted", (error: unknown) => {
  if (error instanceof TeamError) return `${error.code}: ${error.message}`;
  throw error;
});

function open(f: Fixture, processes: HostProcesses) {
  const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined,
    { processes, ownerActive: run => goals.retainsTeamRun(run.id) });
  const goals: GoalService = new GoalService(f.config, f.key, teams);
  goals.start();
  teams.start();
  return { teams, goals };
}

async function preparing(census?: () => CensusResult) {
  const f = schedulerFixture(), starts = join(f.config.stateDir, "..", "setup-starts");
  const processes: HostProcesses = census ? { ...hostProcesses, census: async () => census() } : hostProcesses;
  f.config.agents = { claude: { command: process.execPath, args: [] }, codex: { command: process.execPath, args: [] } } as typeof f.config.agents;
  f.config.teams = { ...f.config.teams!, lineup };
  f.config.projects[0]!.team = { checks: [{ command: process.execPath, args: ["-e", "0"] }], setup: hangingSetup(starts, 2) } as Project["team"];
  let services = open(f, processes);
  const { id } = await services.goals.create(finite({ maxMinutes: 60 }));
  await held(starts);
  const run = services.goals.get(id).activeTeamId!;
  const saved = () => f.readRecord<Saved>("team", run);
  const h = { run, saved, goal: () => services.goals.get(id), team: () => services.teams.get(run),
    get teams() { return services.teams; }, get goals() { return services.goals; },
    act: () => ({ requestId: randomUUID(), revision: services.goals.get(id).revision }),
    release: () => release(starts),
    paused: () => until(() => services.teams.get(run).status, status => status === "paused", "the paused run"),
    settled: () => until(saved, record => !record.pending && !record.halt, "the settled pause", 30_000),
    async resumed() {
      await until(() => [services.goals.get(id).status, services.teams.get(run)] as const,
        ([goal, team]) => goal === "blocked" || team.members.some(member => member.role === "project-manager" && member.revision === 2), "the resumed run", 30_000);
      const goal = h.goal(), team = h.team();
      assert.deepEqual([goal.status, goal.cycles.length, goal.activeTeamId], ["running", 1, run], goal.reason);
      assert.deepEqual([team.revision, team.blockCode, team.members.filter(member => member.role === "project-manager").length], [2, undefined, 1], team.reason);
    },
    async stop() { await services.goals.close(); await services.teams.close(); },
    async restart() { await h.stop(); services = open(f, processes); },
    async close() { await h.stop(); f.close(); } };
  await until(saved, record => record.pending?.kind === "member" && !record.pending.recording, "the complete record of the setup's process");
  return h;
}

for (const how of ["pause", "halt", "pause and a host restart"] as const)
test(`a goal goes on after a ${how} while an agent of its run is prepared (INF-795)`, POSIX, async () => {
  const h = await preparing(), haltId = randomUUID();
  try {
    if (how === "halt") await h.goals.haltPause({ haltId, reason: "Halted by the owner." }, () => true);
    else await h.goals.pause(h.goal().id, h.act());
    await h.paused();
    if (how === "pause and a host restart") {
      assert.deepEqual([h.saved().pending?.kind, h.saved().pending?.failure], ["member", undefined], "the host stops before the setup has ended");
      await h.restart();
      assert.deepEqual([h.team().status, h.saved().pending?.failure?.code, h.team().blockCode], ["paused", "preparation-interrupted", undefined]);
    }
    h.release();
    await h.settled();
    assert.deepEqual([h.team().status, h.team().blockCode, h.team().reason], ["paused", undefined, how === "halt" ? "Halted by the owner." : undefined],
      "a stopped setup is not shown as a failed one");
    if (how === "halt") await h.goals.haltResume(haltId, () => undefined, false);
    else await h.goals.resume(h.goal().id, h.act());
    await h.resumed();
  } finally { await h.close(); }
});

test("a goal's resume that arrives while the stopped setup still ends waits for it (INF-795)", POSIX, async () => {
  const h = await preparing();
  try {
    await h.goals.pause(h.goal().id, h.act());
    await h.paused();
    await h.goals.resume(h.goal().id, h.act());
    assert.deepEqual([h.saved().pending?.kind, h.saved().pending?.failure], ["member", undefined], "the stopped setup has not ended when the resume arrives");
    h.release();
    await h.resumed();
  } finally { await h.close(); }
});

for (const restarted of [false, true])
test(`a paused goal${restarted ? " after a host restart" : ""} names the owner's statement while the host cannot tell whether the stopped setup ended, and goes on after it (INF-795)`, POSIX, async () => {
  const h = await preparing(() => ({ ok: false, problem: "prefix-unsupported" }));
  try {
    await h.goals.pause(h.goal().id, h.act());
    await h.paused();
    if (restarted) await h.restart();
    h.release();
    await until(h.saved, record => Boolean(record.pending?.failure) && !record.halt, "the stopped setup", 30_000);
    assert.match(h.team().reason ?? "", /`infinite team processes-ended RUN_ID`/, "the paused run names the statement before anyone tries to resume it");
    await h.goals.resume(h.goal().id, h.act());
    await until(h.goal, goal => goal.status === "blocked" || Boolean(goal.reason?.includes(`\`infinite team processes-ended ${h.run}\``)), "the goal's reason");
    assert.deepEqual([h.goal().status, h.team().status, h.saved().pending?.kind], ["running", "paused", "member"], h.goal().reason);
    await h.teams.processesEnded(h.run, { requestId: randomUUID() });
    await h.resumed();
  } finally { await h.close(); }
});

async function stoppedDelivery(earlier: boolean) {
  const h = await deliveryRecord("merge"), internals = deliveryInternals(h.teams), starts = join(h.f.host.root, "delivery-setup");
  const prepare = (h.teams as unknown as { prepareMember(stored: unknown, role: string, task: undefined, feedback: string): void }).prepareMember.bind(h.teams);
  h.f.host.config.projects.find(project => project.id === h.run.projectId)!.team!.setup = hangingSetup(starts, 1);
  h.member.status = "stopped";
  if (!earlier) {
    h.stored.deliveryAttempt = undefined;
    h.run.members = h.run.members.filter(member => member !== h.member);
  }
  prepare(h.stored, "delivery", undefined, "Deliver the reviewed head.");
  await held(starts);
  const agents = h.run.members.length;
  await h.teams.pause(h.id, { requestId: randomUUID(), revision: 1 });
  release(starts);
  await until(() => internals.commands.has(h.id), running => !running, "the stopped setup", 30_000);
  for (let pass = 0; pass < 20 && (h.stored.pending || h.stored.halt); pass++) await internals.step(h.stored);
  assert.deepEqual([h.run.status, h.stored.pending, h.stored.halt, h.run.members.length], ["paused", undefined, undefined, agents], h.run.reason);
  return { ...h, resume: () => refusalOf(h.teams.resume(h.id, { requestId: randomUUID(), revision: 1 })) };
}

test("a run paused while its first delivery agent is prepared, before any launch recorded an attempt, resumes with a fresh plan (INF-795)", POSIX, async () => {
  const h = await stoppedDelivery(false);
  try {
    assert.equal(h.stored.deliveryAttempt, undefined, "no launch recorded a delivery attempt");
    assert.equal(await h.resume(), "accepted");
    assert.deepEqual([h.run.status, h.run.revision, h.run.review, h.stored.checkHead], ["planning", 2, undefined, undefined], "the delivery needs new checks and a new review");
  } finally { await h.f.close(); }
});

test("a run paused while another delivery agent is prepared keeps the earlier attempt and still needs the owner's text (INF-795)", POSIX, async () => {
  const h = await stoppedDelivery(true);
  try {
    assert.equal(h.stored.deliveryAttempt?.memberId, h.member.memberId);
    assert.match(await h.resume(), new RegExp(`^team-reconciliation-required: The host recorded no report from the delivery agent before the stop\\..*\`infinite team reconcile-delivery ${h.id} "TEXT"\``));
    assert.deepEqual([h.run.status, h.run.revision], ["paused", 1]);
  } finally { await h.f.close(); }
});

function stopped(pending: Operation, extra: object = {}) {
  const f = schedulerFixture(), at = new Date(Date.now() - 60 * 60_000).toISOString(), id = randomUUID();
  const reviewer = { ...f.run.members[0]!, role: "permission-coordinator" as const, status: "stopped" as const };
  f.run.members = pending.source ? [reviewer] : [];
  const source = { memberId: reviewer.memberId, role: reviewer.role, cwd: reviewer.cwd, baseCommit: f.run.baseCommit, headCommit: f.run.baseCommit, workspace: "member" };
  Object.assign(f.run, { status: "paused", headCommit: f.run.baseCommit, ...extra });
  f.writeTeam({ halt: "pause", census: { pendingId: id, at, state: "ended" },
    pending: { id, revision: 1, prefixed: false, witness: newWitness(), ...pending, ...(pending.source ? { source } : {}), ...(pending.failure ? { failure: { reason: "A team Git operation failed.", at, ...pending.failure } } : {}) } });
  const teams = f.openTeam({ processes: { ...hostProcesses, census: async () => ({ ok: true, findings: [] }) } });
  const internals = deliveryInternals(teams), stored = internals.records.get(f.run.id)!;
  return { stored, blocksCorrection: () => Boolean(runInTheWay([stored] as unknown as Parameters<typeof runInTheWay>[0])), step: () => internals.step(stored), resume: () => refusalOf(teams.resume(f.run.id, { requestId: randomUUID(), revision: 1 })),
    async close() { await teams.close(); f.close(); } };
}

for (const code of ["workspace-operation-failed", "team-setup-failed"])
test(`a run that an earlier host left paused with ${code} becomes free after the update (INF-795)`, async () => {
  const h = stopped({ kind: "member", failure: { code } }, { blockCode: code, reason: "A member's configured setup command failed." });
  try {
    assert.equal(h.blocksCorrection(), true, "before the first look the project's checks cannot be corrected");
    await h.step();
    assert.deepEqual([h.stored.run.status, h.stored.pending, h.stored.halt, h.stored.run.blockCode, h.stored.run.reason], ["paused", undefined, undefined, undefined, undefined]);
    assert.equal(h.blocksCorrection(), false, "the first look frees the correction without a resume");
    assert.equal(await h.resume(), "accepted");
    assert.deepEqual([h.stored.run.status, h.stored.run.revision], ["planning", 2]);
  } finally { await h.close(); }
});

for (const [name, pending] of [
  ["a failed further turn of the permission reviewer", { kind: "member", source: { role: "permission-coordinator" }, failure: { code: "workspace-operation-failed" } }],
  ["a further turn of the permission reviewer, interrupted by a restart,", { kind: "member", source: { role: "permission-coordinator" } }],
  ["a preparation that found an unsafe team root", { kind: "member", failure: { code: "team-root-unsafe" } }],
  ["a failed integration", { kind: "result", failure: { code: "workspace-operation-failed" } }],
  ["a failed check", { kind: "check", failure: { code: "workspace-operation-failed" } }],
] as const)
test(`a paused run keeps ${name} and its resume stays refused (INF-795)`, async () => {
  const h = stopped(pending), code = "failure" in pending ? pending.failure.code : undefined;
  try {
    await h.step();
    assert.match(await h.resume(), /^team-reconciliation-required: /);
    assert.deepEqual([h.stored.pending?.kind, h.stored.pending?.failure?.code, h.stored.halt, h.stored.run.status], [pending.kind, code, "pause", "paused"]);
  } finally { await h.close(); }
});

test("a host that restarts twice still stops the setup that outlived it, and the paused run becomes free (INF-795)", { timeout: 60_000, skip: process.platform !== "linux" && "the host stops a surviving process only on Linux" }, async () => {
  const f = schedulerFixture(), child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }), exited = once(child, "exit");
  try {
    const start = await processStart(child.pid!);
    assert.ok(start, "the surviving process runs");
    f.run.members = [];
    Object.assign(f.run, { status: "paused", headCommit: f.run.baseCommit });
    f.writeTeam({ halt: "pause", pending: { id: randomUUID(), kind: "member", revision: 1, prefixed: false, witness: { ...newWitness(), processes: [{ pid: child.pid!, start }] } } });
    await f.openTeam().close();
    const recorded = f.readRecord<Saved>("team", f.run.id).pending?.failure?.code;
    assert.deepEqual([child.exitCode, child.signalCode], [null, null], "the first host closed before it stopped the process");
    const teams = f.openTeam(), internals = deliveryInternals(teams), stored = internals.records.get(f.run.id)!;
    for (let pass = 0; pass < 100 && stored.pending; pass++) {
      await internals.step(stored);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2_000, "still runs"))]), [null, "SIGKILL"], "the second host stops the process that outlived the first");
    assert.deepEqual([stored.run.status, stored.pending, stored.halt], ["paused", undefined, undefined], stored.run.reason);
    assert.equal(await refusalOf(teams.resume(f.run.id, { requestId: randomUUID(), revision: 1 })), "accepted");
    assert.equal(recorded, "preparation-interrupted");
  } finally {
    child.kill("SIGKILL");
    f.close();
  }
});
