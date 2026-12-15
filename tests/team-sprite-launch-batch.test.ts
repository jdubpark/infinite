import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import type { TeamTask } from "../packages/host/src/team-types.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

type Fixture = ReturnType<typeof schedulerFixture>;
type Stored = { run: Fixture["run"]; pending?: unknown };
type Internal = { record(id: string): Stored; step(stored: unknown): Promise<void> };
type Launcher = { spriteTask: (stored: unknown, task: TeamTask) => boolean; launchesOnSprite: () => boolean };

const internal = (teams: TeamService) => teams as unknown as Internal;

async function waitFor(check: () => boolean, message: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

function plan(f: Fixture, ids: string[]) {
  f.config.projects[0]!.team = { checks: [] };
  f.run.parallelism = 2;
  f.run.status = "implementing";
  f.run.headCommit = f.run.baseCommit;
  f.run.members = [];
  f.run.tasks = ids.map(id => ({ id, title: `Write ${id}`, instructions: `Write ${id}.txt`, paths: [`${id}.txt`], dependsOn: [], status: "pending" as const }));
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

function countOperations(teams: TeamService) {
  const kinds: string[] = [];
  const service = teams as unknown as { operation: (stored: unknown, kind: string, ...rest: unknown[]) => unknown };
  const original = service.operation.bind(teams);
  service.operation = (stored, kind, ...rest) => { kinds.push(kind); return original(stored, kind, ...rest); };
  return kinds;
}

function placeOnSprites(teams: TeamService, onSprite: (task: TeamTask) => boolean = () => true) {
  const launcher = (teams as unknown as { launcher: Record<string, unknown> }).launcher as unknown as Launcher;
  launcher.spriteTask = (_stored, task) => onSprite(task);
  launcher.launchesOnSprite = () => true;
}

function implementers(stored: Stored) {
  return stored.run.members.filter(member => member.role === "implementer");
}

test("the stepper prepares two planned Sprite implementer tasks in one operation and starts both launches before either finishes", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, ["a", "b"]);
    f.writeTeam();
    const entered: string[] = [], release = gate();
    const create = f.manager.createTeamSession;
    f.manager.createTeamSession = async (...args: Parameters<typeof create>) => {
      entered.push(args[0].requestId);
      await release.opened;
      return create(...args);
    };
    const teams = f.openTeam();
    const operations = countOperations(teams);
    placeOnSprites(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length === 2, "both implementers are prepared");
    await waitFor(() => stored.pending === undefined, "the preparation operation completes");
    assert.equal(operations.filter(kind => kind === "member").length, 1);
    const [first, second] = implementers(stored);
    assert.notEqual(first!.cwd, second!.cwd);
    assert.equal(entered.length, 0, "no launch starts before the next step");

    let settled = false;
    const step = scheduler.step(stored).finally(() => { settled = true; });
    await waitFor(() => entered.length === 2, "both launches reach the session start");
    assert.equal(settled, false, "the step is still waiting for the launches");
    assert.equal(new Set(entered).size, 2);
    release.open();
    await step;
    await teams.idle();
    assert.deepEqual(implementers(stored).map(member => member.status), ["running", "running"]);
  } finally { f.close(); }
});

test("a ready host task between two Sprite tasks leaves the second Sprite task in the batch", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, ["a", "b", "c"]);
    f.writeTeam();
    const teams = f.openTeam();
    const operations = countOperations(teams);
    placeOnSprites(teams, task => task.id !== "b");
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.equal(operations.filter(kind => kind === "member").length, 1);
    assert.deepEqual(implementers(stored).map(member => member.taskId).sort(), ["a", "c"]);
    assert.equal(stored.run.tasks.find(task => task.id === "b")!.status, "pending");
  } finally { f.close(); }
});

test("a host-local run prepares one implementer per step", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, ["a", "b"]);
    f.writeTeam();
    const teams = f.openTeam();
    const operations = countOperations(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.equal(operations.length, 1);
    assert.deepEqual(implementers(stored).map(member => member.taskId), ["a"]);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "pending"]);
  } finally { f.close(); }
});

test("a failed setup in a batch preparation blocks the run and queues no implementer", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, ["a", "b"]);
    const lock = join(dirname(f.config.stateDir), "setup-lock");
    f.config.projects[0]!.team = { checks: [], setup: { command: process.execPath, args: ["-e", "require('node:fs').mkdirSync(process.argv[1])", lock] } };
    f.writeTeam();
    const teams = f.openTeam();
    const operations = countOperations(teams);
    placeOnSprites(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => stored.run.status === "blocked", "the run blocks on the failed setup");
    assert.equal(implementers(stored).length, 0);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["pending", "pending"]);
    assert.equal(operations.length, 1);
    const reported = [stored.run.reason ?? "", ...stored.run.events.map(event => event.text)].join("\n");
    assert.match(reported, /configured setup command failed/);
  } finally { f.close(); }
});
