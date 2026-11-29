import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialAttention, type Prompt } from "@infinite/attention";
import { createRemoteClient, RemoteError } from "@infinite/remote";
import { hashToken } from "../packages/host/src/config.js";
import { TeamStopRefused, type Manager } from "../packages/host/src/manager.js";
import { MissionService, type ProjectGroupLookup } from "../packages/host/src/missions.js";
import { connectRemoteAccess } from "../packages/host/src/remote-access.js";
import { STOP_REFUSED_REASON } from "../packages/host/src/stall-recovery.js";
import { TeamService } from "../packages/host/src/teams.js";
import { permissionEvidenceHash } from "../packages/host/src/team-permissions.js";
import type { TeamMember, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { listen } from "./remote-fixture.js";

test("stalled implementer with active control lease avoids stop retry storm and clears stopRefusedReason on recovery", async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0]!;
    member.role = "implementer";
    member.taskId = "task-1";
    f.run.status = "implementing";
    f.run.tasks = [{ id: "task-1", title: "Task 1", instructions: "Implement task 1", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId: member.memberId }];
    f.state.control = { id: randomUUID(), label: "Owner", expiresAt: Date.now() + 30_000 };

    let stops = 0;
    f.manager.stopTeamSession = async () => {
      stops++;
      if (f.state.control && f.state.control.expiresAt > Date.now()) {
        throw Object.assign(new Error("Input control is held"), { code: "control-busy" });
      }
      f.state.status = "exited";
      return f.manager.state();
    };
    f.writeTeam();
    const teams = f.openTeam();
    const internals = teams as unknown as {
      records: Map<string, { run: TeamRun }>;
      step(stored: unknown): Promise<void>;
    };
    const stored = internals.records.get(f.run.id)!;

    await internals.step(stored);
    await internals.step(stored);
    await internals.step(stored);
    assert.equal(stops, 0);

    stored.run.reason = STOP_REFUSED_REASON;
    await internals.step(stored);
    await internals.step(stored);
    assert.equal(stops, 0);
    assert.equal(teams.get(f.run.id).reason, STOP_REFUSED_REASON);

    f.state.control = { id: randomUUID(), label: "Owner", expiresAt: Date.now() - 1000 };
    await internals.step(stored);
    const updated = await waitFor(
      () => Promise.resolve(teams.get(f.run.id)),
      run => run.members.length === 2 && !run.pendingOperation,
    );
    assert.equal(stops, 1);
    assert.equal(updated.reason, undefined);
    assert.equal(updated.members.length, 2);
    assert.equal(updated.members[1]!.stalledSourceMemberId, member.memberId);
  } finally {
    f.close();
  }
});

test("remote events() handles null server.address() during server.close() drain without unhandledRejection", async () => {
  const token = randomBytes(32).toString("base64url");
  const machineId = randomUUID();
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  const config = {
    origin: "http://127.0.0.1",
    port: 0,
    environment: "local",
    machine: { id: machineId, label: "Test runner" },
    remote: { enabled: true },
    tokens: [{ id: "owner", label: "Owner", role: "owner", hash: hashToken(token) }],
  } as Config;
  const closeRemote = connectRemoteAccess(server, config);
  const url = await listen(server);
  const client = createRemoteClient({ url, token });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    await client.request("/me");
    server.close();
    assert.equal(server.address(), null);
    await assert.rejects(
      client.openEvents({ topics: ["sessions"], onEvent: () => {}, onClose: () => {} }),
      (error: RemoteError) => (error.status === 502 && error.code === "upstream-unavailable") || error.code === "disconnected" || error.code === "closed",
    );
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    client.close();
    closeRemote();
    server.closeAllConnections();
  }
});

test("TeamService.launch() skips manager.list() when blocked by workerCapacityFull or active provider limit", async () => {
  const f = schedulerFixture();
  try {
    const runningMember = f.run.members[0]!;
    const freshAt = new Date().toISOString();
    runningMember.role = "implementer";
    runningMember.taskId = "task-0";
    runningMember.lastActivityAt = freshAt;
    f.state.attention.lastActivityAt = freshAt;
    f.run.status = "implementing";
    f.run.parallelism = 1;
    f.run.parallelismCeiling = 1;
    const queuedMembers: TeamMember[] = [];
    const tasks: TeamTask[] = [
      { id: "task-0", title: "Task 0", instructions: "Do 0", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId: runningMember.memberId },
    ];
    for (let i = 1; i <= 6; i++) {
      const memberId = randomUUID();
      const cwd = join(f.run.workspace, "..", "members", memberId);
      mkdirSync(cwd, { recursive: true, mode: 0o750 });
      const member: TeamMember = {
        runId: f.run.id,
        memberId,
        revision: 1,
        role: "implementer",
        provider: "demo",
        sessionId: randomUUID(),
        title: `Task ${i}`,
        status: "queued",
        cwd,
        baseCommit: f.run.baseCommit,
        prompt: `Implement ${i}`,
        taskId: `task-${i}`,
        cursor: 0,
        stopRequestId: randomUUID(),
      };
      queuedMembers.push(member);
      tasks.push({ id: `task-${i}`, title: `Task ${i}`, instructions: `Do ${i}`, paths: [`f${i}.txt`], dependsOn: [], revision: 1, status: "running", memberId });
    }
    f.run.members.push(...queuedMembers);
    f.run.tasks = tasks;
    f.writeTeam();

    let listCalls = 0;
    f.manager.list = async () => { listCalls++; return []; };
    const teams = f.openTeam();
    const internals = teams as unknown as {
      records: Map<string, { run: TeamRun }>;
      step(stored: unknown): Promise<void>;
      limits: { observe(input: { provider: "demo"; limit: "usage"; detectedAt: string; resetsAt?: string; sessionId: string; runId: string; confidence: "corroborated" }): void };
    };
    const stored = internals.records.get(f.run.id)!;

    await internals.step(stored);
    assert.equal(listCalls, 0);
    assert.ok(stored.run.members.slice(1).every(member => member.pendingCapacity === true));

    stored.run.members[0]!.status = "stopped";
    stored.run.parallelism = 8;
    stored.run.parallelismCeiling = 8;
    internals.limits.observe({
      provider: "demo",
      limit: "usage",
      detectedAt: new Date().toISOString(),
      resetsAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      sessionId: stored.run.members[0]!.sessionId,
      runId: f.run.id,
      confidence: "corroborated",
    });
    await internals.step(stored);
    assert.equal(listCalls, 0);
    assert.ok(stored.run.members.slice(1).every(member => member.pendingLimit === true));
  } finally {
    f.close();
  }
});

test("MissionService.reportHeld() and willWake() use projectHolders without calling teams.list()", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "infinite-holders-")));
  const repoPath = join(root, "repo-a");
  mkdirSync(repoPath, { recursive: true });
  const key = randomBytes(32);
  const config: Config = {
    port: 0,
    origin: "http://127.0.0.1",
    keyFile: join(root, "key"),
    stateDir: join(root, "state"),
    runDir: join(root, "run"),
    tokens: [],
    environment: "local",
    enableDemo: true,
    maxSessions: 8,
    projects: [{ id: "repo-a", name: "Repo A", path: repoPath }],
    agents: {},
    teams: { workspaceDir: join(root, "teams") },
  };
  const manager = { hostLoad: { held: () => undefined } } as unknown as Manager;
  const teams = new TeamService(config, key, manager, (_project, start) => start());
  const groups: ProjectGroupLookup = {
    get: id => ({
      id,
      name: "Group",
      kind: "owner",
      hidden: false,
      implicit: false,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      repos: [{ projectId: "repo-a", name: "Repo A", path: repoPath, checkouts: [] }],
    }),
  };
  const missions = new MissionService(config, key, manager, teams, groups);
  try {
    const teamInternals = teams as unknown as { records: Map<string, { run: TeamRun; fingerprint: string; receipts: Record<string, string>; prepared: boolean }> };
    const at = new Date().toISOString();
    const makeRun = (status: TeamRun["status"], reason?: string): TeamRun => ({
      id: randomUUID(),
      projectId: "repo-a",
      provider: "demo",
      title: "Run",
      objective: "Obj",
      parallelism: 1,
      revision: 1,
      status,
      ...(reason ? { reason } : {}),
      createdAt: at,
      updatedAt: at,
      workspace: join(config.teams!.workspaceDir, randomUUID(), "integration"),
      branch: "main",
      baseCommit: "a".repeat(40),
      tasks: [],
      members: [],
      decisions: [],
      checks: [],
      steering: [],
      events: [],
      round: 0,
    });
    for (let i = 0; i < 50; i++) {
      const done = makeRun("ready-for-review");
      teamInternals.records.set(done.id, { run: done, fingerprint: "f", receipts: {}, prepared: true });
    }
    const paused = makeRun("paused", "Paused by owner");
    teamInternals.records.set(paused.id, { run: paused, fingerprint: "f", receipts: {}, prepared: true });

    let listCalls = 0;
    const origList = teams.list.bind(teams);
    teams.list = () => { listCalls++; return origList(); };

    const missionId = randomUUID();
    const stored = {
      mission: {
        id: missionId,
        groupId: "g1",
        groupName: "Group",
        title: "Mission",
        objective: "Obj",
        status: "working" as const,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        lineup: {
          coordinator: { id: "coord", label: "Coord", provider: "demo", model: "demo", tier: "strong" },
          implementers: [{ id: "imp", label: "Imp", provider: "demo", model: "demo", tier: "light" }],
          integrator: { id: "int", label: "Int", provider: "demo", model: "demo", tier: "strong" },
          reviewer: { id: "rev", label: "Rev", provider: "demo", model: "demo", tier: "strong" },
        },
        subtasks: [
          { id: "sub-1", title: "Sub 1", repoProjectId: "repo-a", objective: "Do work", dependsOn: [], parallelism: 1, status: "queued" as const },
        ],
        decisions: [],
        steering: [],
        events: [],
      },
      fingerprint: "m",
      receipts: {},
      folder: join(config.stateDir, "missions", missionId),
      repos: [],
      attempts: [{ memberId: randomUUID(), sessionId: randomUUID(), revision: 1, prompt: "p", cursor: 0, stopRequestId: randomUUID(), status: "stopped" as const }],
      inbox: [] as unknown[],
      notes: [],
      notified: [] as string[],
      launches: {},
      ops: [],
      refusals: 0,
    };

    const missionInternals = missions as unknown as {
      reportHeld(stored: unknown, subtask: unknown): void;
      willWake(stored: unknown): boolean;
    };
    missionInternals.reportHeld(stored, stored.mission.subtasks[0]!);
    const wakes = missionInternals.willWake(stored);

    assert.equal(listCalls, 0);
    assert.equal(wakes, false);
    assert.deepEqual(stored.inbox, [
      {
        type: "repository-held",
        subtaskId: "sub-1",
        repoProjectId: "repo-a",
        teamId: paused.id,
        teamStatus: "paused",
        reason: "Paused by owner",
      },
    ]);
  } finally {
    missions.close();
    teams.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reported member under active control lease does not flap run.reason or hammer stopTeamSession and clears STOP_REFUSED_REASON on recovery", async () => {
  const f = schedulerFixture();
  try {
    const member = f.run.members[0]!;
    const freshAt = new Date().toISOString();
    member.role = "implementer";
    member.taskId = "task-1";
    member.lastActivityAt = freshAt;
    member.report = { kind: "result", summary: "Completed task 1" };
    f.state.attention.lastActivityAt = freshAt;
    f.state.control = { id: randomUUID(), label: "Owner", expiresAt: Date.now() + 30_000 };
    f.run.status = "implementing";
    f.run.tasks = [{ id: "task-1", title: "Task 1", instructions: "Implement task 1", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId: member.memberId }];

    let stops = 0;
    f.manager.stopTeamSession = async () => {
      stops++;
      if (f.state.control && f.state.control.expiresAt > Date.now()) {
        throw Object.assign(new Error("Input control is held"), { code: "control-busy" });
      }
      f.state.status = "exited";
      return f.manager.state();
    };
    f.writeTeam();
    const teams = f.openTeam();
    const internals = teams as unknown as {
      records: Map<string, { run: TeamRun }>;
      step(stored: unknown): Promise<void>;
      activity: { commit(...args: unknown[]): boolean };
    };
    const stored = internals.records.get(f.run.id)!;
    let writes = 0;
    const origCommit = internals.activity.commit.bind(internals.activity);
    internals.activity.commit = (...args: unknown[]) => {
      const wrote = origCommit(...args);
      if (wrote) writes++;
      return wrote;
    };

    const reasons: (string | undefined)[] = [];
    for (let i = 0; i < 3; i++) {
      await internals.step(stored);
      reasons.push(teams.get(f.run.id).reason);
    }
    assert.equal(stops, 0);
    assert.deepEqual(reasons, [STOP_REFUSED_REASON, STOP_REFUSED_REASON, STOP_REFUSED_REASON]);
    assert.equal(teams.get(f.run.id).members[0]!.status, "unavailable");
    assert.equal(writes, 1);

    f.state.control = null;
    await internals.step(stored);
    const recovered = await waitFor(() => Promise.resolve(teams.get(f.run.id)), run => !run.pendingOperation);
    assert.equal(stops, 1);
    assert.equal(recovered.reason, undefined);
  } finally {
    f.close();
  }
});

test("non-control TeamStopRefused respects retry backoff across ticks while preserving earlierStop next-tick retry", async () => {
  const f = schedulerFixture();
  let teams: TeamService | undefined;
  try {
    let nowMs = Date.now();
    const member = f.run.members[0]!;
    member.role = "implementer";
    member.taskId = "task-1";
    f.state.control = null;
    f.run.status = "implementing";
    f.run.tasks = [{ id: "task-1", title: "Task 1", instructions: "Implement task 1", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId: member.memberId }];

    let stops = 0;
    let refuseStop = true;
    f.manager.stopTeamSession = async () => {
      stops++;
      if (refuseStop) throw new TeamStopRefused("This session does not belong to the team assignment", 403);
      f.state.status = "exited";
      return f.manager.state();
    };
    f.writeTeam();
    teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { now: () => nowMs });
    const internals = teams as unknown as {
      records: Map<string, { run: TeamRun }>;
      step(stored: unknown): Promise<void>;
      activity: { commit(...args: unknown[]): boolean };
    };
    const stored = internals.records.get(f.run.id)!;
    let writes = 0;
    const origCommit = internals.activity.commit.bind(internals.activity);
    internals.activity.commit = (...args: unknown[]) => {
      const wrote = origCommit(...args);
      if (wrote) writes++;
      return wrote;
    };

    await internals.step(stored);
    const writesAfterFirstTick = writes;
    assert.equal(stops, 1);
    assert.equal(teams.get(f.run.id).reason, STOP_REFUSED_REASON);
    assert.equal(teams.get(f.run.id).members[0]!.status, "unavailable");

    nowMs += 500;
    await internals.step(stored);
    nowMs += 500;
    await internals.step(stored);
    assert.equal(stops, 1);
    assert.equal(writes, writesAfterFirstTick);
    assert.equal(teams.get(f.run.id).reason, STOP_REFUSED_REASON);

    nowMs += 31_000;
    refuseStop = false;
    await internals.step(stored);
    const recovered = await waitFor(
      () => Promise.resolve(teams!.get(f.run.id)),
      run => run.members.length === 2 && !run.pendingOperation,
    );
    assert.equal(stops, 2);
    assert.equal(recovered.reason, undefined);
    assert.equal(recovered.members[1]!.stalledSourceMemberId, member.memberId);

    const fEarlier = schedulerFixture();
    let teamsEarlier: TeamService | undefined;
    try {
      const mEarlier = fEarlier.run.members[0]!;
      mEarlier.role = "implementer";
      mEarlier.taskId = "task-1";
      mEarlier.stalledAt = new Date(nowMs - 1000).toISOString();
      fEarlier.state.control = null;
      fEarlier.run.status = "implementing";
      fEarlier.run.tasks = [{ id: "task-1", title: "Task 1", instructions: "Implement task 1", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId: mEarlier.memberId }];
      let earlierStops = 0;
      fEarlier.manager.stopTeamSession = async () => {
        earlierStops++;
        throw new TeamStopRefused("This session does not belong to the team assignment", 403);
      };
      fEarlier.writeTeam();
      teamsEarlier = new TeamService(fEarlier.config, fEarlier.key, fEarlier.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { now: () => nowMs });
      const earlierInternals = teamsEarlier as unknown as {
        records: Map<string, { run: TeamRun }>;
        step(stored: unknown): Promise<void>;
      };
      const earlierStored = earlierInternals.records.get(fEarlier.run.id)!;
      await earlierInternals.step(earlierStored);
      nowMs += 500;
      await earlierInternals.step(earlierStored);
      assert.equal(earlierStops, 2);
    } finally {
      await teamsEarlier?.close();
      fEarlier.close();
    }
  } finally {
    await teams?.close();
    f.close();
  }
});

test("block persists retired permission decisions synchronously before awaiting agent delivery fencing", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const now = Date.parse("2026-11-27T12:00:00.000Z");
  const target = f.run.members[0]!;
  target.role = "implementer";
  target.status = "running";
  target.startedAt = new Date(now).toISOString();
  const prompt: Prompt = {
    id: 9,
    kind: "permission",
    source: "screen",
    title: "Run checks?",
    detail: "$ npm test",
    options: [
      { index: 0, label: "Yes, once", role: "accept" },
      { index: 1, label: "No", role: "reject" },
    ],
    acceptsText: false,
    hash: "prompt-hash-9",
  };
  f.run.status = "implementing";
  f.run.headCommit = f.run.baseCommit;
  f.run.permissions = { mode: "coordinator", scope: "Routine tests", maxDecisions: 5 };
  f.run.permissionDecisions = [{
    id: randomUUID(),
    revision: 1,
    policyHash: "p",
    targetMemberId: target.memberId,
    targetSessionId: target.sessionId,
    targetCwd: f.run.workspace,
    promptId: prompt.id,
    promptHash: prompt.hash!,
    evidenceHash: permissionEvidenceHash(prompt),
    prompt,
    option: 0,
    expiresAt: new Date(now + 60_000).toISOString(),
    answerRequestId: randomUUID(),
    status: "approved",
  }];
  f.writeTeam();

  const teams = new TeamService(f.config, f.key, f.manager as unknown as Manager, (_project, start) => start(), undefined, undefined, { now: () => now });
  t.after(() => teams.close());
  const internal = teams as unknown as {
    records: Map<string, { run: TeamRun }>;
    block(stored: { run: TeamRun }, error: unknown): void;
    permissions: { fenceAgentDeliveries(runId: string): Promise<boolean> };
  };
  const stored = internal.records.get(f.run.id)!;

  let fenceStarted = false;
  let resolveFence!: (fenced: boolean) => void;
  internal.permissions.fenceAgentDeliveries = () => {
    fenceStarted = true;
    return new Promise<boolean>(resolve => {
      resolveFence = resolve;
    });
  };

  internal.block(stored, new Error("blocked while fencing"));
  assert.equal(fenceStarted, true);

  const sealedBeforeFence = f.readRecord<{ run: TeamRun }>("team", f.run.id);
  assert.equal(sealedBeforeFence.run.status, "blocked");
  assert.equal(sealedBeforeFence.run.permissionDecisions?.[0]?.status, "stale");

  resolveFence(true);
  await Promise.resolve();
  await teams.idle();

  const sealedAfterFence = f.readRecord<{ run: TeamRun }>("team", f.run.id);
  assert.equal(sealedAfterFence.run.status, "blocked");
  assert.equal(sealedAfterFence.run.permissionDecisions?.[0]?.status, "stale");
});
