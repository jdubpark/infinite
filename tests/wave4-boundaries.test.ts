import test from "node:test";
import assert from "node:assert/strict";
import { createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import { HandoffService } from "../packages/host/src/handoffs.js";
import { IntakeStore } from "../packages/host/src/intake-store.js";
import type { IntakeRecord } from "../packages/host/src/intake-types.js";
import type { Manager } from "../packages/host/src/manager.js";
import type { TeamService } from "../packages/host/src/teams.js";
import {
  handoffLifecycle,
  IllegalStateTransitionError,
  type HandoffLifecycleStatus,
} from "../packages/host/src/state-machine.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

test("handoffLifecycle enforces valid transitions and terminal states", () => {
  const valid: [HandoffLifecycleStatus, HandoffLifecycleStatus][] = [
    ["requested", "waiting-for-control"],
    ["requested", "stopping"],
    ["requested", "started"],
    ["requested", "blocked"],
    ["waiting-for-control", "waiting-for-control"],
    ["waiting-for-control", "stopping"],
    ["waiting-for-control", "started"],
    ["waiting-for-control", "blocked"],
    ["stopping", "waiting-for-control"],
    ["stopping", "stopping"],
    ["stopping", "creating"],
    ["stopping", "started"],
    ["stopping", "blocked"],
    ["creating", "waiting-for-control"],
    ["creating", "stopping"],
    ["creating", "creating"],
    ["creating", "started"],
    ["creating", "blocked"],
  ];
  for (const [from, to] of valid) {
    assert.equal(handoffLifecycle.transition(from, to), to);
  }

  assert.equal(handoffLifecycle.isTerminal("requested"), false);
  assert.equal(handoffLifecycle.isTerminal("waiting-for-control"), false);
  assert.equal(handoffLifecycle.isTerminal("stopping"), false);
  assert.equal(handoffLifecycle.isTerminal("creating"), false);
  assert.equal(handoffLifecycle.isTerminal("started"), true);
  assert.equal(handoffLifecycle.isTerminal("blocked"), true);

  for (const terminal of ["started", "blocked"] as const) {
    for (const target of handoffLifecycle.states) {
      assert.throws(
        () => handoffLifecycle.transition(terminal, target),
        (error: unknown) =>
          error instanceof IllegalStateTransitionError
          && error.from === terminal
          && error.to === target,
      );
    }
  }

  for (const from of ["requested", "waiting-for-control"] as const) {
    assert.throws(
      () => handoffLifecycle.transition(from, "creating"),
      (error: unknown) =>
        error instanceof IllegalStateTransitionError
        && error.from === from
        && error.to === "creating",
    );
  }
});

test("HandoffService constructor rejects malformed sealed handoff records", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave4-handoff-"));
  const key = randomBytes(32);
  const manager = {
    reserveHandoff() {},
    releaseHandoff() {},
  } as unknown as Manager;

  const validRecord = (sessionId: string) => ({
    sessionId,
    projectId: "proj-1",
    teamId: randomUUID(),
    stopId: randomUUID(),
    acceptedAt: "2026-10-18T10:00:00.000Z",
    deadlineAt: "2026-10-18T11:00:00.000Z",
    status: "requested",
    request: {
      backgroundWorkStopped: true,
      objective: "Continue task",
      reason: "Parallel work",
      summary: "Summary",
      checkpointHead: "a".repeat(40),
      parallelism: 2,
    },
    policy: {
      sourceSessionId: sessionId,
      projectId: "proj-1",
      path: "/home/dev/projects/infinite",
    },
  });

  try {
    const id = randomUUID();
    const otherId = randomUUID();
    const malformedPayloads: unknown[] = [
      null,
      [],
      { ...validRecord(id), status: "available" },
      { ...validRecord(id), status: "bogus" },
      (() => {
        const { policy: _policy, ...rest } = validRecord(id);
        return rest;
      })(),
      { ...validRecord(id), policy: { sourceSessionId: id, projectId: "proj-1" } },
      validRecord(otherId),
    ];

    for (const payload of malformedPayloads) {
      const stateDir = mkdtempSync(join(root, "case-"));
      const handoffsDir = join(stateDir, "handoffs");
      mkdirSync(handoffsDir, { recursive: true, mode: 0o700 });
      writeSealed(join(handoffsDir, `${id}.sealed`), key, `handoff:${id}`, payload);
      assert.throws(
        () => new HandoffService({ stateDir } as Config, key, manager, {} as never, {} as never),
        /Invalid handoff record/,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("localDraftStore.restore reports recovery unavailable on malformed sealed payloads", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave4-draft-"));
  const configFile = join(root, "client.json");
  const identity = {
    origin: "https://host.example",
    token: randomBytes(32).toString("hex"),
    sessionId: randomUUID(),
    projectId: "proj-1",
    runtimeId: randomUUID(),
  };
  const scope = JSON.stringify([
    "cli-draft-v1",
    identity.origin,
    identity.sessionId,
    identity.projectId,
    identity.runtimeId,
  ]);
  const key = Buffer.from(hkdfSync("sha256", identity.token, scope, "infinite-local-draft", 32));
  const bucket = createHash("sha256").update(key).digest("hex");
  const parentDir = join(root, "drafts");
  const bucketDir = join(parentDir, bucket);

  try {
    const malformedPayloads: unknown[] = [
      null,
      "not-an-object",
      42,
      [],
      { text: "hello", state: "draft", pid: -1, updatedAt: Date.now() },
      { text: "hello", state: "uncertain", pid: 0, updatedAt: Date.now() },
      { text: 123, state: "draft", pid: 0, updatedAt: Date.now() },
      { text: "hello", state: "bogus", pid: 0, updatedAt: Date.now() },
      { text: "hello", state: "draft", pid: 0, updatedAt: "bad" },
    ];

    for (const payload of malformedPayloads) {
      rmSync(parentDir, { recursive: true, force: true });
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      mkdirSync(bucketDir, { recursive: true, mode: 0o700 });
      writeSealed(join(bucketDir, `${randomUUID()}.sealed`), key, scope, payload);
      const notices: string[] = [];
      const store = localDraftStore(configFile, identity, message => notices.push(message));
      assert.equal(store.restore(), undefined);
      assert.match(notices.at(-1) ?? "", /Local draft recovery is unavailable/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("IntakeStore skips malformed sealed records and rejects malformed metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave4-intake-"));
  const stateDir = join(root, "state");
  const recordsDir = join(stateDir, "intake", "records");
  const metaFile = join(stateDir, "intake", "meta.sealed");
  const key = randomBytes(32);
  const config = { stateDir } as Config;
  mkdirSync(recordsDir, { recursive: true, mode: 0o700 });

  const validId = randomUUID();
  const validRecord: IntakeRecord = {
    issueId: validId,
    identifier: "INF-1",
    url: "https://example.invalid/issue",
    title: "Valid issue",
    description: "Valid description",
    issueCreatedAt: "2026-10-18T10:00:00.000Z",
    issueUpdatedAt: "2026-10-18T10:00:00.000Z",
    comments: {},
    messages: [],
    questions: [],
    inbound: [],
    createdAt: "2026-10-18T10:00:00.000Z",
    updatedAt: "2026-10-18T10:00:00.000Z",
    state: "queued",
  };

  try {
    writeSealed(join(recordsDir, `${validId}.sealed`), key, `intake-record:${validId}`, validRecord);

    const otherId = randomUUID();
    const malformedCases: [string, unknown][] = [
      [randomUUID(), null],
      [randomUUID(), []],
      [randomUUID(), { ...validRecord, state: "bogus" }],
      [
        randomUUID(),
        (() => {
          const { messages: _messages, ...rest } = validRecord;
          return rest;
        })(),
      ],
      [otherId, validRecord],
    ];
    for (const [fileId, payload] of malformedCases) {
      const target = payload && typeof payload === "object" && !Array.isArray(payload) && "issueId" in payload && fileId !== otherId
        ? { ...payload, issueId: fileId }
        : payload;
      writeSealed(join(recordsDir, `${fileId}.sealed`), key, `intake-record:${fileId}`, target);
    }

    const store = new IntakeStore(config, key);
    assert.deepEqual(store.list(), [validRecord]);

    for (const badMeta of [null, { enabledAt: 123 }]) {
      writeSealed(metaFile, key, "intake:meta", badMeta);
      assert.throws(() => new IntakeStore(config, key).enabledAt(), /Invalid intake metadata/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("HandoffService tick survives releaseHandoff failure after terminal commit without aborting sibling records", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "inf-wave4-handoff-tick-"));
  const handoffsDir = join(stateDir, "handoffs");
  mkdirSync(handoffsDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  const firstTeam = randomUUID();
  const secondTeam = randomUUID();
  const makeRecord = (sessionId: string, projectId: string, teamId: string) => ({
    sessionId,
    projectId,
    teamId,
    stopId: randomUUID(),
    acceptedAt: "2026-10-18T10:00:00.000Z",
    deadlineAt: "2026-10-18T11:00:00.000Z",
    status: "creating",
    request: {
      backgroundWorkStopped: true,
      objective: "Finish task",
      reason: "Parallel work",
      summary: "Clean checkpoint",
      checkpointHead: "a".repeat(40),
      parallelism: 2,
    },
    policy: {
      sourceSessionId: sessionId,
      projectId,
      path: "/home/dev/projects/infinite",
      userRequest: "Ship feature",
      lineup: {},
      project: {},
      workspaceDir: "/home/dev/projects/infinite/teams",
      maxMinutes: 60,
      maxMembers: 16,
      parallelism: 2,
    },
  });

  try {
    writeSealed(join(handoffsDir, `${firstSession}.sealed`), key, `handoff:${firstSession}`, makeRecord(firstSession, "proj-1", firstTeam));
    writeSealed(join(handoffsDir, `${secondSession}.sealed`), key, `handoff:${secondSession}`, makeRecord(secondSession, "proj-2", secondTeam));

    let failedProject: string | undefined;
    const releasedProjects: string[] = [];
    const manager = {
      async list() { return []; },
      reserveHandoff() {},
      releaseHandoff(projectId: string) {
        releasedProjects.push(projectId);
        if (failedProject === undefined) {
          failedProject = projectId;
          throw new Error("transient release failure");
        }
      },
      metaRevision: () => undefined,
    };
    const teams = {
      get(teamId: string) {
        if (teamId === firstTeam) return { projectId: "proj-1", baseCommit: "b".repeat(40), status: "running", handoff: { sourceSessionId: firstSession } };
        if (teamId === secondTeam) return { projectId: "proj-2", baseCommit: "c".repeat(40), status: "running", handoff: { sourceSessionId: secondSession } };
        throw Object.assign(new Error("missing"), { code: "team-not-found" });
      },
    };
    const service = new HandoffService(
      { stateDir, projects: [] } as unknown as Config,
      key,
      manager as unknown as Manager,
      teams as unknown as TeamService,
      async (_projectId, action) => action(),
    );
    (service as unknown as { running: boolean }).running = true;
    await (service as unknown as { tick(): Promise<void> }).tick();

    assert.equal(service.view(firstSession).status, "started");
    assert.equal(service.view(secondSession).status, "started");
    assert.ok(failedProject === "proj-1" || failedProject === "proj-2");
    const siblingProject = failedProject === "proj-1" ? "proj-2" : "proj-1";
    assert.deepEqual(releasedProjects, [failedProject, failedProject, siblingProject]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
