import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Manager } from "../packages/host/src/manager.js";
import { type CensusResult, hostProcesses } from "../packages/host/src/process-census.js";
import type { HandoffPolicy } from "../packages/host/src/handoff-types.js";
import type { TeamCheck, TeamProject, TeamView } from "../packages/host/src/team-types.js";
import { TeamError, TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { hostEntryArgs, waitFor } from "./helpers.js";
import { fixture, mixedLineup } from "./team-fixture.js";

const exec = promisify(execFile);
const AUTHORS = new Set(["project-manager", "implementer", "integrator"]);

test("the owner corrects a blocked run's checks with repo init, and Resume runs the checks again on the same commit", { timeout: 240000 }, async () => {
  const f = await fixture("repeat-failed-check");
  const clientFile = join(f.host.root, "correction-client.json");
  writeFileSync(clientFile, JSON.stringify({ origin: f.host.origin, token: f.host.tokens.owner }), { mode: 0o600 });
  const check = (...args: string[]) => ({ command: process.execPath, args: ["check.mjs", ...args] });
  const setup = { command: process.execPath, args: ["-e", "0"] };
  const init = (args: string[], ...flags: string[]) => exec(process.execPath, [...hostEntryArgs("client-entry"), "--client-config", clientFile,
    "repo", "init", f.source, "--project", "rehearsal", "--check-json", JSON.stringify([check(...args)]), ...flags, "--json"]);
  const refusal = (args: string[], ...flags: string[]) => init(args, ...flags).then(
    () => assert.fail("The host accepted a change that it must refuse"), (error: { stderr?: string }) => String(error.stderr));
  const saved = async () => (await f.host.fetchApi("/projects/rehearsal/team", "owner")).body as { revision: number; team: TeamProject };
  try {
    await init(["--fail"], "--permissions", "off", "--handoff", "off", "--setup-json", JSON.stringify([setup]));
    const enrolled = await saved();
    assert.deepEqual([enrolled.team.handoff, enrolled.team.setup], ["off", setup]);
    const created = await f.host.fetchApi("/teams", "owner", f.create());
    const running = await waitFor(() => f.get(created.body.id), run => run.members.length > 0, 60000);
    const early = await f.host.fetchApi("/projects/rehearsal/team", "owner",
      { requestId: randomUUID(), revision: enrolled.revision, team: { ...enrolled.team, checks: [check()] } }, {}, "PUT");
    assert.deepEqual([early.status, early.body.code], [409, "project-busy"], JSON.stringify(early.body));
    assert.ok(early.body.error.includes(running.id), `the refusal names the run in the way: ${early.body.error}`);

    await f.settled(running.id);
    const blocked = await waitFor(() => f.get(running.id), run => run.status === "blocked" && run.continuable && run.members.every(member => member.status === "stopped"), 30000);
    assert.equal(blocked.blockCode, "repeated-check-failure");
    assert.equal(blocked.resumable, false, "the failed list is still configured, so the same checks would fail again");
    assert.match(await refusal([], "--handoff", "auto"), /team\.handoff/);
    assert.deepEqual((await saved()).team, enrolled.team, "a refused change leaves the settings alone");

    await init([]);
    const corrected = await saved();
    assert.deepEqual(corrected.team, { ...enrolled.team, checks: [check()] });
    const ready = await f.get(blocked.id);
    assert.equal(ready.events.filter(event => /The owner changed the project's checks\./.test(event.text)).length, 1, JSON.stringify(ready.events.slice(-3)));
    assert.deepEqual([ready.resumable, ready.continuable], [true, true]);

    const request = { requestId: randomUUID(), revision: blocked.revision };
    const resumed = await f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", request);
    assert.deepEqual([resumed.status, resumed.body.status, resumed.body.blockCode, resumed.body.reason], [200, "verifying", undefined, undefined], JSON.stringify(resumed.body));
    const done: TeamView = await f.settled(blocked.id);
    assert.equal(done.status, "ready-for-review", JSON.stringify(done.reason));
    assert.deepEqual([done.revision, done.headCommit, done.round], [blocked.revision, blocked.headCommit, blocked.round + 1]);
    assert.equal(done.members.filter(member => AUTHORS.has(member.role)).length, blocked.members.filter(member => AUTHORS.has(member.role)).length,
      "no new plan, task or correction was started");
    assert.deepEqual(done.checks.slice(blocked.checks.length).map(row => [row.command, row.status, row.round]), [[setup, "passed", blocked.round + 1], [check(), "passed", blocked.round + 1]]);
    const replay = await f.host.fetchApi(`/teams/${blocked.id}/resume`, "owner", request);
    assert.deepEqual([replay.status, replay.body.status, replay.body.round], [200, "ready-for-review", done.round], "a retry of the same request runs nothing again");
  } finally { await f.close(); }
});

const RUNNING: CensusResult = { ok: true, findings: [{ pid: 101, reason: "recorded-group" }] };
const ENDED: CensusResult = { ok: true, findings: [] };
const UNKNOWN: CensusResult = { ok: false, problem: "prefix-unsupported" };

function setupFixture() {
  const f = schedulerFixture(), log = join(f.config.stateDir, "..", "setup.log");
  const setup = (name: string, exitCode = 0) => ({ command: process.execPath, args: ["-e", `require("node:fs").appendFileSync(${JSON.stringify(log)}, "${name} "); process.exitCode = ${exitCode}`] });
  const checks = [{ command: "git", args: ["status"] }];
  let census = ENDED;
  f.run.members = [];
  f.run.headCommit = f.run.baseCommit;
  const open = () => {
    const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { processes: { ...hostProcesses, census: async () => census } });
    teams.start();
    return teams;
  };
  return { f, setup, checks, open, ran: () => readFileSync(log, "utf8").trim().split(" "), census: (next: CensusResult) => { census = next; } };
}

for (const settled of ["the census finds no process", "the owner states that the processes ended", "the host restarted and the census finds no process"] as const) {
  test(`a run blocked by a failed member setup continues with the corrected setup once ${settled}`, { timeout: 60000 }, async () => {
    const { f, setup, checks, open, ran, census } = setupFixture();
    f.config.projects[0]!.team = { checks, setup: setup("old", 1) };
    f.writeTeam();
    census(RUNNING);
    let teams = open();
    const id = f.run.id;
    const go = () => teams.continueRun(id, { requestId: randomUUID(), revision: 1 });
    const unavailable = (error: unknown) => error instanceof TeamError && error.code === "team-continuation-unavailable";
    const settledBlock = () => waitFor(async () => teams.get(id), run => run.status === "blocked" && !(teams as unknown as { records: Map<string, { halt?: string }> }).records.get(id)!.halt, 30000);
    const failed = (run: TeamView) => [run.blockCode, run.pendingOperation?.failureCode, run.reason, run.continuable];
    try {
      const blocked = await settledBlock();
      assert.deepEqual(failed(blocked), ["team-setup-failed", "team-setup-failed", "A member's configured setup command failed. Its isolated workspace was preserved.", false]);
      if (settled.startsWith("the host restarted")) {
        await teams.close();
        teams = open();
        assert.deepEqual(failed(await settledBlock()), failed(blocked), "a restart keeps the reason of an operation that had already failed");
      }
      await assert.rejects(go(), unavailable, "a process of the setup still runs");
      census(UNKNOWN);
      await assert.rejects(go(), unavailable, "the host cannot tell whether a process of the setup still runs");
      if (settled !== "the owner states that the processes ended") census(ENDED);
      else assert.equal((await teams.processesEnded(id, { requestId: randomUUID() })).continuable, true);
      f.config.projects[0]!.team = { checks, setup: setup("new") };
      const continued = await go();
      assert.deepEqual([continued.status, continued.revision, continued.pendingOperation, continued.blockCode], ["planning", 2, undefined, undefined]);
      await waitFor(async () => f.launches.length, count => count === 1, 30000);
      assert.equal(ran().at(-1), "new");
    } finally { await teams.close(); f.close(); }
  });
}

test("a handoff run keeps the commands that it recorded when it started, and every other change of its project still stops it", { timeout: 60000 }, async () => {
  const { f, setup, checks, open, ran } = setupFixture();
  const recorded: TeamProject = { checks, setup: setup("recorded") };
  const profile = { command: process.execPath, args: [] };
  f.config.agents = { claude: profile, codex: profile, opencode: profile };
  f.config.projects[0]!.team = { checks: [{ command: "git", args: ["diff"] }], setup: setup("corrected") };
  f.run.handoff = { sourceSessionId: randomUUID(), checkpointHead: f.run.baseCommit, deadlineAt: new Date(Date.now() + 3600000).toISOString(), maxMembers: 8, project: recorded };
  const policy: HandoffPolicy = { sourceSessionId: f.run.handoff.sourceSessionId, projectId: f.run.projectId, path: f.run.workspace, userRequest: f.run.objective, lineup: mixedLineup,
    project: recorded, workspaceDir: f.config.teams!.workspaceDir, maxMinutes: 60, maxMembers: 16, parallelism: 2 };
  f.writeTeam({ handoffPolicy: policy });
  const teams = open(), changed = (error: unknown) => error instanceof TeamError && error.code === "handoff-policy-changed";
  try {
    const run = await waitFor(async () => teams.get(f.run.id), current => current.status === "blocked" || f.launches.length === 1, 30000);
    assert.equal(run.blockCode, undefined);
    assert.deepEqual(ran(), ["recorded"]);
    assert.throws(() => teams.assertHandoffPolicy(policy), changed, "a handoff that has not started a run needs the commands that it recorded");
    f.config.projects[0]!.team = { ...f.config.projects[0]!.team, handoff: "off" };
    assert.throws(() => (teams as unknown as { assertBudget(run: unknown): void }).assertBudget(run), changed);
  } finally { await teams.close(); f.close(); }
});

test("a retry of an interrupted check in the same round does not make an unchanged list look changed", async () => {
  const f = schedulerFixture(), at = (minute: number) => `2026-11-02T00:${String(minute).padStart(2, "0")}:00.000Z`, lint = { command: "npm", args: ["run", "lint"] }, unit = { command: "npm", args: ["test"] };
  const row = (command: typeof lint, status: "passed" | "failed" | "interrupted", minute: number): TeamCheck => ({ command, status, headCommit: f.run.baseCommit, startedAt: at(minute), finishedAt: at(minute), output: "", revision: 1, round: 0 }) as TeamCheck;
  f.config.projects[0]!.team = { checks: [lint, unit] };
  Object.assign(f.run, { status: "blocked", blockCode: "repeated-check-failure", reason: "The same required verification command failed again.", headCommit: f.run.baseCommit, members: [],
    checks: [row(lint, "passed", 1), row(unit, "interrupted", 2), row(lint, "passed", 4), row(unit, "failed", 5)],
    verificationReconciliations: [{ requestId: randomUUID(), pendingId: randomUUID(), revision: 1, round: 0, headCommit: f.run.baseCommit, interruptedChecks: 1, attestation: "The check stopped.", at: at(3) }] });
  f.writeTeam();
  const teams = f.openTeam();
  try {
    assert.equal(teams.get(f.run.id).resumable, false);
    f.config.projects[0]!.team = { checks: [lint, { command: "npm", args: ["run", "unit"] }] };
    teams.checksCorrected("fixture", "checks");
    assert.equal(teams.get(f.run.id).resumable, true);
  } finally { f.close(); }
});
