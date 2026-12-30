import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import headless from "@xterm/headless";
import {
  BLACKBOARD_READ_VERSION,
  Blackboard,
  MAX_MEMBER_ENTRIES,
  type MemberPostRecord,
} from "../packages/host/src/evidence/blackboard.js";
import {
  buildMissionProjectionContext,
  MissionProjectionError,
  type MissionEntryCurrentResponse,
  type MissionEntryListResponse,
  type MissionEntrySyncResponse,
} from "../packages/host/src/evidence/blackboard-mission.js";
import { memberEntryId, memberEntryPostSchema, type MemberEntryPost } from "../packages/host/src/evidence/member-entry.js";
import { EvidenceReader } from "../packages/host/src/evidence/reader.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { HookPayloadError } from "../packages/host/src/hooks.js";
import { registerMissionReadRoutes } from "../packages/host/src/mission-read-routes.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { ProjectContexts } from "../packages/host/src/project-context.js";
import { RepoEnrollmentService } from "../packages/host/src/repo-enrollment.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { restoreSprite } from "../packages/host/src/sprites/worker-recording.js";
import { SpriteWorkerStarts } from "../packages/host/src/sprites/worker-resume-state.js";
import { ENTRY_UNRESOLVED_SUPERSEDE_TEXT, EntryIngestQueue, ingestRunEntries } from "../packages/host/src/team-entry-ingest.js";
import { createEntryRoute, ENTRY_REFUSALS } from "../packages/host/src/team-entry-route.js";
import { TeamOutbox, type OutboxHost } from "../packages/host/src/team-outbox.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { TerminalSnapshots } from "../packages/host/src/terminal-snapshot.js";
import type { Bootstrap, Config, Event, Session } from "../packages/host/src/types.js";
import { Journal, writeSealed } from "../packages/host/src/vault.js";
import { hostEntryIds, hostEntryRun } from "./fixtures/host-entry-run.js";
import { addLiveSearch, SEARCH_MARKERS } from "./fixtures/search-visibility-run.js";
import { fixture as spriteFixture } from "./sprite-launch-fake.js";

const AT = "2026-12-29T12:00:00.000Z";
const SIZES = { launchSeq: 0, promptBytes: 1000, contextBytes: 2000 };

function contractPost(summary: string, extra: Record<string, unknown> = {}): MemberEntryPost {
  return memberEntryPostSchema.parse({
    kind: "contract",
    summary,
    paths: [],
    body: { interface: "Route", change: summary },
    ...extra,
  });
}

function findingPost(summary: string, extra: Record<string, unknown> = {}): MemberEntryPost {
  return memberEntryPostSchema.parse({
    kind: "finding",
    summary,
    paths: [],
    body: { items: [{ source: "test", observation: summary }] },
    ...extra,
  });
}

function envelopeOf(member: TeamMember, entry: MemberEntryPost) {
  const binding = { runId: member.runId, memberId: member.memberId, revision: member.revision };
  return { op: "post" as const, ...binding, requestId: memberEntryId(binding, entry), entry };
}

test("same-attempt pending supersedes succeeds for same kind, rejects wrong kind, and refuses owner-withdrawn targets fail-closed", t => {
  const root = mkdtempSync(join(tmpdir(), "inf-pending-sup-"));
  const dbPath = evidenceDatabasePath(join(root, "state"));
  const key = randomBytes(32);
  const store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
  const board = new Blackboard(store);
  const reader = new EvidenceReader({ databasePath: dbPath, vaultKey: key, modules: { blackboard: BLACKBOARD_READ_VERSION } });
  t.after(() => {
    reader.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const run = hostEntryRun();
  run.blackboard = { tools: true };
  const implA = run.members.find(m => m.memberId === hostEntryIds.implA)!;
  implA.entryTools = true;
  assert.equal(board.recordLaunch(run, implA, SIZES), true);

  const appended: { type: string; data: Record<string, unknown> }[] = [];
  const route = createEntryRoute({
    team: { runId: implA.runId, memberId: implA.memberId, revision: implA.revision, role: implA.role, taskId: implA.taskId, entryTools: true },
    own: () => ({ token: "tok", url: "http://127.0.0.1:1/h" }),
    reader: () => reader,
    readRun: () => run,
    running: () => true,
    reported: () => false,
    append: (type, data) => appended.push({ type, data }),
  });

  const firstEnv = envelopeOf(implA, contractPost("Pending first"));
  assert.deepEqual(route.handle(firstEnv), { entry: { entryId: firstEnv.requestId, state: "pending" } });

  const wrongKindEnv = envelopeOf(implA, findingPost("Wrong kind supersede", { supersedes: firstEnv.requestId }));
  assert.throws(
    () => route.handle(wrongKindEnv),
    (err: unknown) => err instanceof HookPayloadError && err.status === 403 && err.message === ENTRY_REFUSALS["entry-supersede-forbidden"],
  );

  const secondEnv = envelopeOf(implA, contractPost("Pending second", { supersedes: firstEnv.requestId }));
  assert.deepEqual(route.handle(secondEnv), { entry: { entryId: secondEnv.requestId, state: "pending" } });

  const ingestOutcome = board.ingest(run, implA, [{ seq: 1, at: AT, envelope: firstEnv }], []);
  assert.equal(ingestOutcome.stored, 1);
  assert.equal(board.withdraw(run.id, firstEnv.requestId), "withdrawn");

  const thirdEnv = envelopeOf(implA, contractPost("After withdraw", { supersedes: firstEnv.requestId }));
  assert.throws(
    () => route.handle(thirdEnv),
    (err: unknown) => err instanceof HookPayloadError && err.status === 404 && err.message === ENTRY_REFUSALS["entry-not-found"],
  );
});

test("restoreSprite validates team-entry receipts fail-closed and enables post-resume pending supersedes", async t => {
  const { dir, key, apiUrl, config } = await spriteFixture(t);
  const id = randomUUID();
  const team = { memberId: randomUUID(), runId: randomUUID(), revision: 1, role: "implementer", taskId: "a", entryTools: true } as const;
  const session: Session = {
    id, team, provider: "claude", title: "Member", projectId: "fixture", cwd: dir, status: "starting",
    createdAt: AT, contextVersion: 1, context: "", initialPrompt: "Work",
    runtime: { id: randomUUID(), location: "cloud", transport: "sprite", sprite: { name: "member", cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } },
  };
  const plan = { profile: { command: "claude", args: [] }, hooks: { claude: true, codex: false } };
  const starts = new SpriteWorkerStarts(dir, key, id);
  await assert.rejects(starts.launch({ session, ...plan }, async () => { throw new Error("interrupt"); }), /interrupt/);
  const reopened = new SpriteWorkerStarts(dir, key, id);
  reopened.reserve(reopened.read(), 1, plan);
  const bootstrap: Bootstrap = {
    session, stateDir: dir, runDir: dir, key: "", executionIdentity: "production", codeMode: false, prompt: "", profile: plan.profile,
    attention: { hooks: plan.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
    sprite: { name: "member", apiUrl, apiVersion: config.apiVersion, token: randomUUID(), dir: runnerDirectory(team.memberId), resume: true, epoch: 1, outFrom: 0 },
  };
  await reopened.starting(process.pid, bootstrap);
  const terminal = new headless.Terminal({ allowProposedApi: true });
  t.after(() => terminal.dispose());
  const journal = new Journal(join(dir, "events"), key, id);

  const entry1 = contractPost("Pre-crash pending");
  const binding = { runId: team.runId, memberId: team.memberId, revision: team.revision };
  const env1 = { op: "post" as const, ...binding, requestId: memberEntryId(binding, entry1), entry: entry1 };
  journal.append("team-entry", env1);

  const recovered = await restoreSprite(bootstrap, dir, journal, terminal, new TerminalSnapshots(terminal), () => "");
  assert.ok(recovered);
  assert.equal(recovered.entries.posts.get(env1.requestId)?.entry.kind, "contract");

  const dbPath = evidenceDatabasePath(join(dir, "ev-state"));
  const store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
  const board = new Blackboard(store);
  const run = hostEntryRun();
  run.id = team.runId;
  run.blackboard = { tools: true };
  run.members = [{ ...run.members[0]!, runId: team.runId, memberId: team.memberId, revision: team.revision, role: "implementer", taskId: "a", entryTools: true }];
  assert.equal(board.recordLaunch(run, run.members[0]!, SIZES), true);
  const reader = new EvidenceReader({ databasePath: dbPath, vaultKey: key, modules: { blackboard: BLACKBOARD_READ_VERSION } });
  t.after(() => { reader.close(); store.close(); });

  const route = createEntryRoute({
    team,
    history: recovered.entries,
    own: () => ({ token: "tok", url: "http://127.0.0.1:1/h" }),
    reader: () => reader,
    readRun: () => run,
    running: () => true,
    reported: () => false,
    append: () => {},
  });
  const entry2 = contractPost("Post-resume pending supersede", { supersedes: env1.requestId });
  const env2 = { op: "post" as const, ...binding, requestId: memberEntryId(binding, entry2), entry: entry2 };
  assert.deepEqual(route.handle(env2), { entry: { entryId: env2.requestId, state: "pending" } });

  journal.append("team-entry", { ...env1, requestId: randomUUID() });
  await assert.rejects(
    restoreSprite(bootstrap, dir, journal, terminal, new TerminalSnapshots(terminal), () => ""),
    /Invalid Sprite entry receipt/,
  );
});

test("host ingest tracks dropped targets and unresolved supersedes across 400-cap, out-of-order cap, and readStepRefusal", t => {
  const root = mkdtempSync(join(tmpdir(), "inf-cap-honesty-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(join(root, "state")), vaultKey: randomBytes(32) });
  const board = new Blackboard(store);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const run = hostEntryRun();
  run.blackboard = { tools: true };
  const implA = run.members.find(m => m.memberId === hostEntryIds.implA)!;
  implA.entryTools = true;
  implA.startedAt = AT;
  const { report: _implReport, ...implBase } = implA;
  const scout: TeamMember = {
    ...implBase,
    memberId: randomUUID(),
    sessionId: randomUUID(),
    status: "running",
    role: "scout",
    taskId: "read-1",
    entryTools: true,
    startedAt: AT,
  };
  run.members.push(scout);
  run.reads = {
    requests: [{
      id: "read-1",
      revision: scout.revision,
      depth: 1,
      requester: { role: "project-manager", memberId: hostEntryIds.pm },
      status: "running",
      createdAt: AT,
      phases: [{
        id: "phase-1",
        steps: [{
          id: "step-1",
          key: "key-1",
          status: "running",
          memberIds: [scout.memberId],
        }],
      }],
    }],
  } as unknown as TeamRun["reads"];

  const refusedEntry = findingPost("Contains secret", {
    body: { items: [{ source: "env", observation: `gh${"p_"}${"a".repeat(36)}` }] },
  });
  const refusedEnv = envelopeOf(scout, refusedEntry);
  const validFollowup = findingPost("Cleaned finding", { supersedes: refusedEnv.requestId });
  const followupEnv = envelopeOf(scout, validFollowup);
  const events: Event[] = [
    { seq: 1, at: AT, type: "team-entry", data: refusedEnv },
    { seq: 2, at: AT, type: "team-entry", data: followupEnv },
  ];
  const ingestRes = ingestRunEntries(run, {
    events: (_sid, after) => {
      const slice = events.filter(e => e.seq > after);
      return { events: slice, cursor: slice.at(-1)?.seq ?? after, more: false };
    },
    entries: board,
    done: new Set(),
    members: [scout],
  });
  assert.equal(ingestRes.unresolvedSupersedes, 1);
  const refusedUnresolved = store.read(db => db.all<{ entry_id: string; target_entry_id: string; reason: string }>(
    "SELECT entry_id, target_entry_id, reason FROM entry_unresolved_supersedes WHERE run_id=?",
    run.id,
  ));
  assert.deepEqual(refusedUnresolved.map(row => ({ ...row })), [{
    entry_id: followupEnv.requestId,
    target_entry_id: refusedEnv.requestId,
    reason: "target-host-refused",
  }]);

  const crashRun = hostEntryRun();
  crashRun.id = randomUUID();
  crashRun.blackboard = { tools: true };
  const crashBase = { ...implBase, runId: crashRun.id, memberId: randomUUID(), sessionId: randomUUID(), status: "running" as const, role: "scout" as const, taskId: "read-1", entryTools: true, startedAt: AT };
  crashRun.members = [crashBase];
  crashRun.reads = {
    requests: [{
      id: "read-crash",
      revision: crashBase.revision,
      depth: 1,
      requester: { role: "project-manager", memberId: hostEntryIds.pm },
      status: "running",
      createdAt: AT,
      phases: [{ id: "p1", steps: [{ id: "s1", key: "k1", status: "running", memberIds: [crashBase.memberId] }] }],
    }],
  } as unknown as TeamRun["reads"];
  const crashRefused = envelopeOf(crashBase, findingPost("Secret crash", { body: { items: [{ source: "env", observation: `gh${"p_"}${"b".repeat(36)}` }] } }));
  const crashFollowup = envelopeOf(crashBase, findingPost("Followup crash", { supersedes: crashRefused.requestId }));
  const crashEvents: Event[] = [
    { seq: 1, at: AT, type: "team-entry", data: crashRefused },
    { seq: 2, at: AT, type: "team-entry", data: crashFollowup },
  ];
  let savedSnapshot: Stored | undefined;
  let crashSave = true;
  const makeOutboxHost = (stored: Stored, queue: EntryIngestQueue): OutboxHost => ({
    records: new Map([[crashRun.id, stored]]),
    manager: {
      events: (_sid: string, after: number) => {
        const slice = crashEvents.filter(e => e.seq > after);
        return { events: slice, cursor: slice.at(-1)?.seq ?? after, more: false };
      },
    } as unknown as OutboxHost["manager"],
    closed: false,
    save: item => {
      if (crashSave) throw new Error("simulated crash before sealed save");
      savedSnapshot = structuredClone(item);
    },
    event: (item, text) => { item.run.events.push({ at: AT, text }); },
    enqueue: async (_id, task) => task(),
    options: { entries: board },
    entryBacklog: new Set(),
    entryQueue: queue,
    deletingRuns: new Set(),
    diag: { warnDroppedEventKind: () => {}, warnUnexpected: () => {}, warnUnbuiltEventKind: () => {} },
    objectiveTests: { propose: () => {} },
    stopBackoff: { clear: () => {} },
    searchRuntime: { onMemberLeft: () => false },
    sealedRun: () => stored.run,
  });

  const initialStored: Stored = { run: structuredClone(crashRun), fingerprint: "fp", receipts: {}, prepared: true };
  const q1 = new EntryIngestQueue();
  q1.add(crashRun.id, crashBase.memberId);
  assert.throws(() => new TeamOutbox(makeOutboxHost(initialStored, q1)).ingestEntries(), /simulated crash before sealed save/);
  assert.equal(savedSnapshot, undefined);
  assert.equal(board.hasUnresolvedSupersedes(crashRun.id), true);

  crashSave = false;
  const restartedStored: Stored = { run: structuredClone(crashRun), fingerprint: "fp", receipts: {}, prepared: true };
  const q2 = new EntryIngestQueue();
  q2.add(crashRun.id, crashBase.memberId);
  new TeamOutbox(makeOutboxHost(restartedStored, q2)).ingestEntries();
  assert.ok(savedSnapshot);
  assert.equal(savedSnapshot.unresolvedSupersedeWarned, true);
  assert.equal(savedSnapshot.run.events.filter(e => e.text === ENTRY_UNRESOLVED_SUPERSEDE_TEXT).length, 1);

  const q3 = new EntryIngestQueue();
  q3.add(crashRun.id, crashBase.memberId);
  new TeamOutbox(makeOutboxHost(savedSnapshot, q3)).ingestEntries();
  assert.equal(savedSnapshot.run.events.filter(e => e.text === ENTRY_UNRESOLVED_SUPERSEDE_TEXT).length, 1);

  const filler: MemberPostRecord[] = Array.from({ length: MAX_MEMBER_ENTRIES - 2 }, (_, idx) => ({
    seq: idx + 1,
    at: AT,
    envelope: envelopeOf(implA, contractPost(`filler-${idx}`)),
  }));
  assert.equal(board.ingest(run, implA, filler, []).stored, MAX_MEMBER_ENTRIES - 2);

  const lateTargetEnv = envelopeOf(implA, contractPost("late-target-A"));
  const outOfOrderBEnv = envelopeOf(implA, contractPost("out-of-order-B", { supersedes: lateTargetEnv.requestId }));
  const bOutcome = board.ingest(run, implA, [{ seq: 500, at: AT, envelope: outOfOrderBEnv }], []);
  assert.equal(bOutcome.stored, 1);
  assert.equal(bOutcome.unresolvedSupersedes, 0);

  const aOutcome = board.ingest(run, implA, [{ seq: 501, at: AT, envelope: lateTargetEnv }], []);
  assert.equal(aOutcome.dropped, 1);
  assert.equal(aOutcome.unresolvedSupersedes, 1);

  const capPairA = envelopeOf(implA, contractPost("cap-A"));
  const capPairB = envelopeOf(implA, contractPost("cap-B", { supersedes: capPairA.requestId }));
  const pairOutcome = board.ingest(run, implA, [
    { seq: 502, at: AT, envelope: capPairA },
    { seq: 503, at: AT, envelope: capPairB },
  ], []);
  assert.equal(pairOutcome.dropped, 2);
  assert.equal(pairOutcome.unresolvedSupersedes, 1);
  assert.equal(store.describe().counts["blackboard.unresolvedSupersedes"], 4);

  assert.equal(store.deleteRun(crashRun.id), true);
  const firstTombstone = store.read(db => db.get<{ change_seq: number; mission_id: string | null }>(
    "SELECT change_seq, mission_id FROM entry_changes WHERE run_id=? AND op='run-deleted'",
    crashRun.id,
  ));
  assert.ok(firstTombstone);
  assert.equal(store.deleteRun(crashRun.id), true);
  const secondTombstone = store.read(db => db.get<{ change_seq: number; mission_id: string | null }>(
    "SELECT change_seq, mission_id FROM entry_changes WHERE run_id=? AND op='run-deleted'",
    crashRun.id,
  ));
  assert.deepEqual({ ...secondTombstone }, { ...firstTombstone });
});

test("mission projection enforces enrollment, Slack audience, directional non-transitive ProjectContext links, Search Mode, and zero temp B-tree", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inf-mission-proj-")));
  const stateDir = join(root, "state");
  const projT = join(root, "proj-t");
  const projM = join(root, "proj-m");
  const projS = join(root, "proj-s");
  const projU = join(root, "proj-u");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(projT, { recursive: true });
  mkdirSync(projM, { recursive: true });
  mkdirSync(projS, { recursive: true });
  mkdirSync(projU, { recursive: true });
  const key = randomBytes(32);
  const keyFile = join(root, "key");
  writeFileSync(keyFile, key, { mode: 0o600 });

  writeSealed(join(stateDir, "repo-enrollments.sealed"), key, "repo-enrollments", {
    version: 1,
    projects: {
      "proj-t": { path: projT, team: {}, revision: 1 },
      "proj-m": { path: projM, team: {}, revision: 2 },
      "proj-s": { path: projS, team: {}, revision: 3 },
    },
    requests: {},
  });

  const config: Config = {
    port: 0,
    origin: "http://127.0.0.1",
    keyFile,
    stateDir,
    runDir: join(root, "run"),
    environment: "local",
    enableDemo: true,
    maxSessions: 8,
    agents: {},
    projects: [
      { id: "proj-t", name: "T", path: projT },
      { id: "proj-m", name: "M", path: projM },
      { id: "proj-s", name: "S", path: projS },
      { id: "proj-u", name: "U", path: projU },
    ],
    tokens: [],
  };

  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
  const board = new Blackboard(store);
  const enrollment = new RepoEnrollmentService(config, key);
  const projectContexts = new ProjectContexts(config, key);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  projectContexts.setLinks("proj-t", { expectedVersion: 0, links: [{ projectId: "proj-m", relationship: "depends on M" }] });
  projectContexts.setLinks("proj-m", { expectedVersion: 0, links: [{ projectId: "proj-s", relationship: "depends on S" }] });

  const missionId = randomUUID();
  const makeSubRun = (projectId: string, withSearch = false): { run: TeamRun; visibleId: string; hiddenId?: string } => {
    const r = hostEntryRun();
    r.id = randomUUID();
    r.missionId = missionId;
    r.projectId = projectId;
    r.blackboard = { tools: true };
    for (const member of r.members) {
      member.runId = r.id;
      member.entryTools = true;
    }
    let hiddenId: string | undefined;
    if (withSearch) {
      const { primary, task } = addLiveSearch(r);
      primary.entryTools = true;
      const hiddenEnv = envelopeOf(primary, findingPost(SEARCH_MARKERS.primary, { taskId: task.id }));
      assert.equal(board.ingest(r, primary, [{ seq: 1, at: AT, envelope: hiddenEnv }], []).stored, 1);
      hiddenId = hiddenEnv.requestId;
    }
    const observer = r.members.find(m => m.memberId === hostEntryIds.implB)!;
    const visEnv = envelopeOf(observer, findingPost(`finding-in-${projectId}`));
    assert.equal(board.ingest(r, observer, [{ seq: 2, at: AT, envelope: visEnv }], []).stored, 1);
    return { run: r, visibleId: visEnv.requestId, hiddenId };
  };

  const subT = makeSubRun("proj-t", true);
  const subM = makeSubRun("proj-m");
  const subS = makeSubRun("proj-s");
  const runsById = new Map<string, TeamRun>([
    [subT.run.id, subT.run],
    [subM.run.id, subM.run],
    [subS.run.id, subS.run],
  ]);

  const mission: Mission = {
    id: missionId,
    groupId: "g1",
    groupName: "Platform",
    repoProjectIds: ["proj-t", "proj-m", "proj-s"],
    title: "Cross-project mission",
    objective: "Verify mission projection",
    maxSubtasks: 8,
    maxMinutes: 120,
    deadlineAt: AT,
    revision: 1,
    status: "working",
    createdAt: AT,
    updatedAt: AT,
    lineup: {} as Mission["lineup"],
    subtasks: [
      { id: "sub-t", title: "T", repoProjectId: "proj-t", objective: "T", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId: subT.run.id },
      { id: "sub-m", title: "M", repoProjectId: "proj-m", objective: "M", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId: subM.run.id },
      { id: "sub-s", title: "S", repoProjectId: "proj-s", objective: "S", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId: subS.run.id },
      { id: "sub-unstarted", title: "U", repoProjectId: "proj-t", objective: "U", size: "solo", parallelism: 1, dependsOn: [], status: "queued" },
    ],
    decisions: [],
    steering: [],
    events: [],
  };

  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.role = "owner";
    res.locals.deviceId = "dev-owner";
    next();
  });
  registerMissionReadRoutes(app, {
    missions: {
      list: () => [mission],
      get: () => mission,
      peek: id => (id === missionId ? mission : undefined),
      hasRecordFile: id => id === missionId,
      progressSource: () => ({ id: missionId, title: mission.title, status: mission.status, revision: 1, updatedAt: AT, subtasks: [] }),
    },
    teams: {
      missionProgressChild: () => ({ kind: "missing" }),
      readRunForEntries: id => runsById.get(id),
    },
    manager: { meta: () => ({ session: {} }), state: async () => ({ status: "running" }) } as never,
    blackboard: board,
    config,
    enrollment,
    projectContexts,
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const getOverview = await fetch(`${origin}/api/missions/${missionId}/entries?targetProjectId=proj-t`);
  assert.equal(getOverview.status, 200);
  const overview = await getOverview.json() as MissionEntryListResponse;
  assert.deepEqual(overview.entries.map(e => [e.entryId, e.repoProjectId, e.contextRelationship ?? null]), [
    [subT.visibleId, "proj-t", null],
    [subM.visibleId, "proj-m", "depends on M"],
  ]);
  assert.equal(overview.entries.some(e => e.entryId === subT.hiddenId), false);
  assert.equal(overview.entries.some(e => e.entryId === subS.visibleId), false);
  assert.deepEqual(overview.withheldSubtasks, [
    { subtaskId: "sub-s", repoProjectId: "proj-s", reason: "no-project-context-link" },
    { subtaskId: "sub-unstarted", repoProjectId: "proj-t", reason: "not-created" },
  ]);

  const reverseDir = await fetch(`${origin}/api/missions/${missionId}/entries?targetProjectId=proj-m`);
  const reverseBody = await reverseDir.json() as MissionEntryListResponse;
  assert.equal(reverseBody.entries.some(e => e.repoProjectId === "proj-t"), false);
  assert.equal(reverseBody.entries.some(e => e.repoProjectId === "proj-s"), true);

  const syncBadPrivate = await fetch(`${origin}/api/missions/${missionId}/entries/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filter: { includePrivateSearch: true } }),
  });
  assert.equal(syncBadPrivate.status, 400);

  const syncInit = await fetch(`${origin}/api/missions/${missionId}/entries/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filter: { targetProjectId: "proj-t" } }),
  });
  assert.equal(syncInit.status, 200);
  const syncInitBody = await syncInit.json() as MissionEntrySyncResponse;
  assert.ok(syncInitBody.checkpoint);
  assert.equal(syncInitBody.changes.length, 2);

  projectContexts.setLinks("proj-t", { expectedVersion: 1, links: [] });
  const syncAfterRevoke = await fetch(`${origin}/api/missions/${missionId}/entries/sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filter: { targetProjectId: "proj-t" }, checkpoint: syncInitBody.checkpoint }),
  });
  assert.equal(syncAfterRevoke.status, 200);
  const revokeBody = await syncAfterRevoke.json() as MissionEntrySyncResponse;
  assert.deepEqual(revokeBody.resync, { required: true, reason: "policy-changed" });

  const currentAfterRevoke = await fetch(`${origin}/api/missions/${missionId}/entries/current`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filter: { targetProjectId: "proj-t" },
      entryIds: [subT.visibleId, subM.visibleId, subT.hiddenId!],
    }),
  });
  assert.equal(currentAfterRevoke.status, 200);
  const curBody = await currentAfterRevoke.json() as MissionEntryCurrentResponse;
  assert.deepEqual(curBody.results.map(r => [r.entryId, r.type]), [
    [subT.visibleId, "upsert"],
    [subM.visibleId, "remove"],
    [subT.hiddenId, "remove"],
  ]);

  assert.throws(
    () => buildMissionProjectionContext(
      mission,
      { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts },
      { targetProjectId: "unknown-proj" },
    ),
    (err: unknown) => err instanceof MissionProjectionError && err.status === 403 && err.code === "project-enrollment-unverified",
  );

  assert.throws(
    () => buildMissionProjectionContext(
      mission,
      { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts },
      { targetProjectId: "proj-u" },
    ),
    (err: unknown) => err instanceof MissionProjectionError && err.status === 403 && err.code === "project-enrollment-unverified",
  );

  const subU = makeSubRun("proj-u");
  const runsWithU = new Map(runsById);
  runsWithU.set(subU.run.id, subU.run);
  const missionWithU: Mission = {
    ...mission,
    repoProjectIds: [...mission.repoProjectIds, "proj-u"],
    subtasks: [
      ...mission.subtasks,
      { id: "sub-u", title: "Unenrolled", repoProjectId: "proj-u", objective: "U", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId: subU.run.id },
    ],
  };
  const ctxWithU = buildMissionProjectionContext(
    missionWithU,
    { config, readRunForEntries: id => runsWithU.get(id), enrollment, projectContexts },
  );
  assert.equal(ctxWithU.withheldSubtasks.some(w => w.subtaskId === "sub-u" && w.reason === "enrollment-unverified"), true);
  assert.equal(board.listMission(ctxWithU).entries.some(e => e.repoProjectId === "proj-u"), false);

  const noTargetSubtasksMission: Mission = {
    ...mission,
    subtasks: mission.subtasks.filter(s => s.repoProjectId !== "proj-t"),
  };
  const emptyTargetBefore = buildMissionProjectionContext(
    noTargetSubtasksMission,
    { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts },
    { targetProjectId: "proj-t" },
  );
  projectContexts.setLinks("proj-t", { expectedVersion: projectContexts.links("proj-t").version, links: [{ projectId: "proj-m", relationship: "relinked" }] });
  const emptyTargetAfter = buildMissionProjectionContext(
    noTargetSubtasksMission,
    { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts },
    { targetProjectId: "proj-t" },
  );
  assert.notEqual(emptyTargetBefore.policyDigestFor("owner"), emptyTargetAfter.policyDigestFor("owner"));

  const planEntries = store.read(db => db.all<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT entry_id FROM entries WHERE mission_id=? AND seq > ? AND seq <= ? AND ((run_id=? AND scope='run') OR (run_id=? AND scope='run')) ORDER BY seq ASC LIMIT ?",
    missionId, 0, 100, subT.run.id, subM.run.id, 50,
  )).map(row => row.detail);
  assert.ok(planEntries.some(line => line.includes("entries_by_mission")), planEntries.join(" | "));
  assert.equal(planEntries.some(line => line.includes("USE TEMP B-TREE")), false, planEntries.join(" | "));

  const planChanges = store.read(db => db.all<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT change_seq FROM entry_changes WHERE mission_id=? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq ASC LIMIT ?",
    missionId, 0, 100, 50,
  )).map(row => row.detail);
  assert.ok(planChanges.some(line => line.includes("entry_changes_by_mission")), planChanges.join(" | "));
  assert.equal(planChanges.some(line => line.includes("USE TEMP B-TREE")), false, planChanges.join(" | "));
});
