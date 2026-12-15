import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { configurationModule, configurationProjector } from "../packages/host/src/configuration-store.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { outcomeModule } from "../packages/host/src/outcome-store.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { pinRouting } from "../packages/host/src/routing-policy.js";
import { RoutingRecorder } from "../packages/host/src/routing-recorder.js";
import { registerRouting, taskDecisions } from "../packages/host/src/routing-store.js";
import { spritesConfigSchema } from "../packages/host/src/sprites/config.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import type { CapabilityTrack } from "../packages/host/src/task-features.js";
import type { TeamLauncher } from "../packages/host/src/team-launcher.js";
import type { TeamLineup, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import type { TeamService } from "../packages/host/src/teams.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { limitLineup } from "./team-fixture.js";

type Fixture = ReturnType<typeof schedulerFixture>;
type Stored = { run: TeamRun; pending?: unknown };
type Internal = { record(id: string): Stored; step(stored: unknown): Promise<void>; launcher: TeamLauncher };

const internal = (teams: TeamService) => teams as unknown as Internal;
const spriteProfile = "haiku", hostProfile = "codex-light";
const spriteTrack: CapabilityTrack = "track7a-workhorse", hostTrack: CapabilityTrack = "track7b-utility";
const routedLineup: TeamLineup = { ...structuredClone(limitLineup), implementers: [
  { id: "haiku", label: "Claude implementer", provider: "claude", model: "claude-haiku-5-5", effort: "medium", tier: "light", tracks: [spriteTrack] },
  { id: "flash", label: "Flash implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "medium", tier: "light", tracks: [hostTrack] },
] };

async function waitFor(check: () => boolean, message: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

function plan(f: Fixture, profiles: Record<string, string>) {
  f.config.projects[0]!.team = { checks: [] };
  f.run.lineup = structuredClone(limitLineup);
  f.run.parallelism = 2;
  f.run.parallelismCeiling = 4;
  f.run.status = "implementing";
  f.run.headCommit = f.run.baseCommit;
  f.run.members = [];
  f.run.tasks = Object.entries(profiles).map(([id, agentProfileId]): TeamTask => ({ id, title: `Write ${id}`, instructions: `Write ${id}.txt`,
    agentProfileId, paths: [`${id}.txt`], dependsOn: [], revision: f.run.revision, status: "pending" }));
}

function routedPlan(f: Fixture, tracks: Record<string, CapabilityTrack>) {
  plan(f, {});
  f.run.lineup = structuredClone(routedLineup);
  f.run.tasks = Object.entries(tracks).map(([id, track]): TeamTask => ({ id, title: `Write ${id}`, instructions: `Write ${id}.txt`,
    track, paths: [`${id}.txt`], dependsOn: [], revision: f.run.revision, status: "pending" }));
  f.run.routing = pinRouting({ mode: "auto" }, "autonomous", f.run.lineup, "2026-11-16T00:00:00.000Z");
  assert.equal(f.run.routing?.mode, "auto");
}

function routedTeam(f: Fixture, service: SpritesService) {
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: f.key });
  const outbox = new EventOutbox(store);
  store.register(configurationModule());
  outbox.registerProjector(configurationProjector());
  store.register(outcomeModule());
  registerRouting(store, outbox);
  outbox.registerProjector(outcomeProjector(store));
  const teams = f.openTeam({ events: outbox, sprites: service });
  teams.useRouter(new RoutingRecorder({ store }));
  return { store, teams };
}

function routedTasks(store: EvidenceStore, run: TeamRun) {
  return run.tasks.filter(task => store.read(db => taskDecisions(db, run.id, task.id)).rows.length > 0 || task.routing !== undefined).map(task => task.id);
}

function sprites(f: Fixture, projects = [f.run.projectId]) {
  const config = spritesConfigSchema.parse({ tokenPath: join(dirname(f.config.stateDir), "token"), connectors: { claude: "claude-test" },
    members: { projects, roles: ["implementer"] },
    pricing: { cpuPerHour: 1, ramPerGibHour: 1, hotStoragePerGibHour: 1, coldStoragePerGibHour: 1 } });
  return { config, bindMembers: () => undefined } as Partial<SpritesService> as SpritesService;
}

function countOperations(teams: TeamService) {
  const kinds: string[] = [];
  const service = teams as unknown as { operation: (stored: unknown, kind: string, ...rest: unknown[]) => unknown };
  const original = service.operation.bind(teams);
  service.operation = (stored, kind, ...rest) => { kinds.push(kind); return original(stored, kind, ...rest); };
  return kinds;
}

function implementers(stored: Stored) {
  return stored.run.members.filter(member => member.role === "implementer");
}

test("the stepper prepares two planned Sprite implementer tasks in one operation and hands both to one concurrent launch", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, { a: spriteProfile, b: spriteProfile });
    f.writeTeam();
    const teams = f.openTeam({ sprites: sprites(f) });
    const operations = countOperations(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    const batches: string[][] = [];
    scheduler.launcher.launchTogether = async (_stored, members) => { batches.push(members.map(member => member.memberId)); };
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length === 2 && stored.pending === undefined, "both implementers are prepared");
    assert.deepEqual(operations, ["member"]);
    const prepared = implementers(stored);
    assert.notEqual(prepared[0]!.cwd, prepared[1]!.cwd);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "running"]);
    assert.deepEqual(batches, [], "no launch starts in the preparing step");

    await scheduler.step(stored);
    await teams.idle();
    assert.deepEqual(batches, [prepared.map(member => member.memberId)]);
    assert.deepEqual(f.launches, []);
  } finally { f.close(); }
});

test("a ready host task between two Sprite tasks leaves the second Sprite task in the batch", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, { a: spriteProfile, b: hostProfile, c: spriteProfile });
    f.writeTeam();
    const teams = f.openTeam({ sprites: sprites(f) });
    const operations = countOperations(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.deepEqual(operations, ["member"]);
    assert.deepEqual(implementers(stored).map(member => [member.taskId, member.provider]), [["a", "claude"], ["c", "claude"]]);
    assert.equal(stored.run.tasks.find(task => task.id === "b")!.status, "pending");
  } finally { f.close(); }
});

test("a batch scan in a project without Sprite members routes only the task it prepares", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  let store: EvidenceStore | undefined;
  try {
    routedPlan(f, { a: spriteTrack, b: spriteTrack, c: spriteTrack, d: spriteTrack });
    f.writeTeam();
    const opened = routedTeam(f, sprites(f, ["another-project"]));
    store = opened.store;
    const operations = countOperations(opened.teams);
    const scheduler = internal(opened.teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.deepEqual(operations, ["member"]);
    assert.deepEqual(implementers(stored).map(member => [member.taskId, member.modelProfile?.id]), [["a", "haiku"]]);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "pending", "pending", "pending"]);
    assert.deepEqual(routedTasks(store, stored.run), ["a"]);
  } finally { store?.close(); f.close(); }
});

test("a mixed batch routes only the Sprite tasks it prepares and leaves the skipped host task unrouted", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  let store: EvidenceStore | undefined;
  try {
    routedPlan(f, { a: spriteTrack, b: hostTrack, c: spriteTrack, d: spriteTrack });
    f.writeTeam();
    const opened = routedTeam(f, sprites(f));
    store = opened.store;
    const operations = countOperations(opened.teams);
    const scheduler = internal(opened.teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.deepEqual(operations, ["member"]);
    assert.deepEqual(implementers(stored).map(member => [member.taskId, member.provider, member.modelProfile?.id]), [["a", "claude", "haiku"], ["c", "claude", "haiku"]]);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "pending", "running", "pending"]);
    assert.deepEqual(routedTasks(store, stored.run), ["a", "c"]);
  } finally { store?.close(); f.close(); }
});

test("a host-local run prepares one implementer per step", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, { a: spriteProfile, b: spriteProfile });
    f.writeTeam();
    const teams = f.openTeam();
    const operations = countOperations(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => implementers(stored).length > 0 && stored.pending === undefined, "the preparation operation completes");
    assert.deepEqual(operations, ["member"]);
    assert.deepEqual(implementers(stored).map(member => member.taskId), ["a"]);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["running", "pending"]);
  } finally { f.close(); }
});

test("a failed setup in a batch preparation blocks the run and queues no implementer", { timeout: 120000 }, async () => {
  const f = schedulerFixture();
  try {
    plan(f, { a: spriteProfile, b: spriteProfile });
    const lock = join(dirname(f.config.stateDir), "setup-lock");
    f.config.projects[0]!.team = { checks: [], setup: { command: process.execPath, args: ["-e", "require('node:fs').mkdirSync(process.argv[1])", lock] } };
    f.writeTeam();
    const teams = f.openTeam({ sprites: sprites(f) });
    const operations = countOperations(teams);
    const scheduler = internal(teams), stored = scheduler.record(f.run.id);
    await scheduler.step(stored);
    await waitFor(() => stored.run.status === "blocked", "the run blocks on the failed setup");
    assert.equal(implementers(stored).length, 0);
    assert.deepEqual(stored.run.tasks.map(task => task.status), ["pending", "pending"]);
    assert.deepEqual(operations, ["member"]);
    const reported = [stored.run.reason ?? "", ...stored.run.events.map(event => event.text)].join("\n");
    assert.match(reported, /configured setup command failed/);
  } finally { f.close(); }
});
