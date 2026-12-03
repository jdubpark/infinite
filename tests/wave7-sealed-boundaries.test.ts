import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCodexEnvironmentStore, type PersistedCodexEnvironmentState } from "../packages/host/src/codex-environment-store.js";
import { LinearService } from "../packages/host/src/linear.js";
import type { Manager } from "../packages/host/src/manager.js";
import { MissionService, type ProjectGroupLookup } from "../packages/host/src/missions.js";
import type { Mission, MissionLineup } from "../packages/host/src/mission-types.js";
import { TeamError, type TeamService } from "../packages/host/src/teams.js";
import { readTerminalSizeIndex } from "../packages/host/src/terminal-size.js";
import type { Config } from "../packages/host/src/types.js";
import { seal, writeSealed } from "../packages/host/src/vault.js";

const testLineup: MissionLineup = {
  coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
  implementers: [{ id: "imp", label: "Implementer", provider: "codex", model: "gpt-6-luna", effort: "high", tier: "light" }],
  integrator: { id: "int", label: "Integrator", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
  reviewer: { id: "rev", label: "Reviewer", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
};

test("MissionService rejects malformed sealed mission records and restores valid records cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave7-mission-"));
  const id = randomUUID();
  const otherId = randomUUID();
  const key = randomBytes(32);
  const at = "2026-11-01T10:00:00.000Z";
  const later = "2026-11-01T11:00:00.000Z";

  const validMission = (missionId: string): Mission => ({
    id: missionId,
    groupId: "shop",
    groupName: "Shop",
    repoProjectIds: ["api"],
    title: "Valid mission",
    objective: "Verify sealed mission boundaries",
    maxSubtasks: 4,
    maxMinutes: 60,
    deadlineAt: later,
    revision: 2,
    status: "working",
    createdAt: at,
    updatedAt: at,
    lineup: testLineup,
    subtasks: [
      { id: "sub-1", repoProjectId: "api", title: "Subtask 1", objective: "Do work", size: "solo", parallelism: 1, dependsOn: [], status: "queued" },
    ],
    decisions: [],
    steering: [],
    events: [{ at, text: "Mission started." }],
    origin: { kind: "intake", issueId: randomUUID(), identifier: "TEST-1", url: "https://linear.app/example/issue/TEST-1", rule: "default" },
    followUps: [{ id: "fu-1", dueAt: later, reason: "Recheck", check: "Inspect status", createdAt: at, state: "open" }],
  });

  const validStored = (missionId: string) => ({
    mission: validMission(missionId),
    fingerprint: "fp-valid",
    receipts: { [randomUUID()]: "digest-1" },
    ownerHalt: { haltId: "halt-1", revision: 2, token: "tok-1", children: [] },
    folder: "/home/dev/projects/infinite",
    repos: [{ projectId: "api", name: "API", path: "/home/dev/projects/infinite", teamReady: true }],
    attempts: [],
    inbox: [],
    notes: [],
    notified: [],
    launches: {},
    ops: [],
    refusals: 0,
    coordinatorNotes: [{ at, text: "Kept note" }],
  });

  const makeTeams = () => ({
    useMissionReservations() {},
    useMissionReviews() {},
    isActiveRun() { return false; },
    ensureMissionCapacityCeiling() { return 1; },
  }) as unknown as TeamService;
  const groups: ProjectGroupLookup = { get: () => { throw new Error("unused"); } };

  try {
    const base = validStored(id);
    const { mission: _missingMission, ...withoutMission } = base;
    const { launches: _missingLaunches, ...withoutLaunches } = base;
    const { receipts: _missingReceipts, ...withoutReceipts } = base;
    const malformedPayloads: unknown[] = [
      null,
      [],
      withoutMission,
      validStored(otherId),
      { ...base, mission: { ...base.mission, subtasks: "not-an-array" } },
      { ...base, launches: [] },
      { ...base, launches: "bad" },
      withoutLaunches,
      { ...base, receipts: [] },
      { ...base, receipts: "bad" },
      withoutReceipts,
      { ...base, mission: { ...base.mission, revision: -1 } },
      { ...base, mission: { ...base.mission, revision: 1.5 } },
      { ...base, refusals: -1 },
    ];

    for (const payload of malformedPayloads) {
      const stateDir = mkdtempSync(join(root, "bad-"));
      mkdirSync(join(stateDir, "missions"), { recursive: true, mode: 0o700 });
      writeSealed(join(stateDir, "missions", `${id}.sealed`), key, `mission:${id}`, payload);
      const config = { stateDir, projects: [], teams: { workspaceDir: join(stateDir, "teams"), lineup: testLineup } } as unknown as Config;
      assert.throws(
        () => new MissionService(config, key, {} as Manager, makeTeams(), groups),
        (error: unknown) => error instanceof TeamError && error.code === "invalid-mission-record",
      );
    }

    const validStateDir = mkdtempSync(join(root, "good-"));
    mkdirSync(join(validStateDir, "missions"), { recursive: true, mode: 0o700 });
    const missionWithProto = JSON.parse(`{"__proto__":{"polluted":true},${JSON.stringify(base.mission).slice(1)}`);
    const sealedWithProto = JSON.parse(
      `{"__proto__":{"polluted":true},"mission":${JSON.stringify(missionWithProto)},${JSON.stringify({ ...base, mission: undefined }).slice(1)}`,
    );
    writeSealed(join(validStateDir, "missions", `${id}.sealed`), key, `mission:${id}`, sealedWithProto);
    const config = { stateDir: validStateDir, projects: [], teams: { workspaceDir: join(validStateDir, "teams"), lineup: testLineup } } as unknown as Config;
    const service = new MissionService(config, key, {} as Manager, makeTeams(), groups);
    try {
      const restored = service.peek(id);
      assert.ok(restored);
      assert.equal(restored.id, id);
      assert.equal(restored.title, "Valid mission");
      assert.equal(restored.origin?.identifier, "TEST-1");
      assert.equal(restored.followUps?.length, 1);
      assert.equal(Object.hasOwn(restored, "__proto__"), false);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    } finally {
      await service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LinearService rejects malformed sealed goal and team records and restores valid records cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave7-linear-"));
  const key = randomBytes(32);
  const goalId = randomUUID();
  const teamId = randomUUID();
  const otherId = randomUUID();
  const linearTeamId = randomUUID();
  const endpoint = "https://api.linear.app/graphql";

  const validStored = (kind: "goal" | "team", id: string) => ({
    kind,
    id,
    projectId: "proj-1",
    teamId: linearTeamId,
    endpoint,
    lookup: id,
    existing: false,
    create: { id, title: `Valid ${kind}`, description: "Track work", teamId: linearTeamId },
    attempted: true,
    issue: {
      id,
      identifier: "TEST-42",
      url: "https://linear.app/example/issue/TEST-42",
      title: `Valid ${kind}`,
      description: "Track work",
      updatedAt: "2026-11-01T10:00:00.000Z",
      archivedAt: null,
      team: { id: linearTeamId },
      project: null,
      parent: null,
      state: { id: randomUUID(), name: "Todo", type: "unstarted" },
    },
    checkedAt: new Date().toISOString(),
    failures: 0,
    retryAt: 0,
    terminal: false,
    comments: {},
  });

  const makeConfig = (stateDir: string): Config => ({
    stateDir,
    linear: { apiKeyFile: join(root, "linear-key"), endpoint },
    projects: [{ id: "proj-1", name: "Proj 1", path: "/home/dev/projects/infinite", linear: { teamId: linearTeamId } }],
  }) as unknown as Config;

  try {
    for (const [kind, id] of [["goal", goalId], ["team", teamId]] as const) {
      const base = validStored(kind, id);
      const { projectId: _noProj, ...missingProjectId } = base;
      const { teamId: _noTeam, ...missingTeamId } = base;
      const { endpoint: _noEndpoint, ...missingEndpoint } = base;
      const oppositeKind = kind === "goal" ? "team" : "goal";

      const malformed: unknown[] = [
        null,
        [],
        { ...base, kind: oppositeKind },
        { ...base, id: otherId },
        missingProjectId,
        missingTeamId,
        missingEndpoint,
        { ...base, terminal: "false" },
        { ...base, comments: [] },
        { ...base, create: null },
      ];

      for (const payload of malformed) {
        const stateDir = mkdtempSync(join(root, `bad-${kind}-`));
        mkdirSync(join(stateDir, "linear"), { recursive: true, mode: 0o700 });
        writeSealed(join(stateDir, "linear", `${kind}-${id}.sealed`), key, `linear:${kind}:${id}`, payload);
        assert.throws(
          () => new LinearService(makeConfig(stateDir), key),
          /Linear tracking record cannot be authenticated/,
        );
      }
    }

    const validStateDir = mkdtempSync(join(root, "good-"));
    mkdirSync(join(validStateDir, "linear"), { recursive: true, mode: 0o700 });
    writeSealed(join(validStateDir, "linear", `goal-${goalId}.sealed`), key, `linear:goal:${goalId}`, validStored("goal", goalId));
    writeSealed(join(validStateDir, "linear", `team-${teamId}.sealed`), key, `linear:team:${teamId}`, validStored("team", teamId));
    const service = new LinearService(makeConfig(validStateDir), key);
    try {
      const goalView = service.getGoal(goalId);
      const teamView = service.getTeam(teamId);
      assert.equal(goalView?.status, "pending");
      assert.equal(goalView?.issue?.identifier, "TEST-42");
      assert.equal(teamView?.status, "pending");
      assert.equal(teamView?.issue?.identifier, "TEST-42");
    } finally {
      service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readTerminalSizeIndex handles valid multi-entry, truncated, empty-line, non-monotonic, null, and corrupt payloads", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave7-termsize-"));
  const key = randomBytes(32);
  const sessionId = randomUUID();
  const sealEntry = (index: number, payload: unknown) => seal(key, `${sessionId}:terminal-size:${index}`, payload);

  try {
    const validFile = join(root, "valid.sealed");
    const line0 = sealEntry(0, { seq: 1, cols: 80, rows: 24 });
    const line1 = sealEntry(1, { seq: 5, cols: 120, rows: 40 });
    writeFileSync(validFile, `${line0}\n${line1}\n`);
    assert.deepEqual(readTerminalSizeIndex(validFile, key, sessionId), {
      entries: [{ seq: 1, cols: 80, rows: 24 }, { seq: 5, cols: 120, rows: 40 }],
      intact: true,
    });

    const missingNlFile = join(root, "missing-nl.sealed");
    writeFileSync(missingNlFile, `${line0}\n${line1}\n{"v":1,"partial":true`);
    assert.deepEqual(readTerminalSizeIndex(missingNlFile, key, sessionId), {
      entries: [{ seq: 1, cols: 80, rows: 24 }, { seq: 5, cols: 120, rows: 40 }],
      intact: false,
    });

    const emptyMiddleFile = join(root, "empty-middle.sealed");
    writeFileSync(emptyMiddleFile, `${line0}\n\n${sealEntry(2, { seq: 9, cols: 100, rows: 30 })}\n`);
    assert.deepEqual(readTerminalSizeIndex(emptyMiddleFile, key, sessionId), {
      entries: [{ seq: 1, cols: 80, rows: 24 }],
      intact: false,
    });

    const nonMonotonicFile = join(root, "non-monotonic.sealed");
    writeFileSync(nonMonotonicFile, `${sealEntry(0, { seq: 5, cols: 80, rows: 24 })}\n${sealEntry(1, { seq: 5, cols: 100, rows: 30 })}\n`);
    assert.deepEqual(readTerminalSizeIndex(nonMonotonicFile, key, sessionId), {
      entries: [{ seq: 5, cols: 80, rows: 24 }],
      intact: false,
    });

    const nullPayloadFile = join(root, "null-payload.sealed");
    writeFileSync(nullPayloadFile, `${line0}\n${sealEntry(1, null)}\n`);
    assert.deepEqual(readTerminalSizeIndex(nullPayloadFile, key, sessionId), {
      entries: [{ seq: 1, cols: 80, rows: 24 }],
      intact: false,
    });

    const singleNullFile = join(root, "single-null.sealed");
    writeFileSync(singleNullFile, `${sealEntry(0, null)}\n`);
    assert.deepEqual(readTerminalSizeIndex(singleNullFile, key, sessionId), {
      entries: [],
      intact: false,
    });

    const corruptFile = join(root, "corrupt.sealed");
    writeFileSync(corruptFile, `${line0}\nnot-valid-sealed-line\n`);
    assert.deepEqual(readTerminalSizeIndex(corruptFile, key, sessionId), {
      entries: [{ seq: 1, cols: 80, rows: 24 }],
      intact: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("openCodexEnvironmentStore distinguishes corrupt ciphertext from schema or scope mismatch", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave7-codexenv-"));
  const key = randomBytes(32);
  const scope = `session-${randomUUID()}:codex-environments`;
  const file = join(root, "codex-environments.sealed");
  const store = openCodexEnvironmentStore({ file, key, scope });

  try {
    writeFileSync(file, "not-valid-ciphertext", { mode: 0o600 });
    assert.deepEqual(store.read(), {
      state: "unreadable",
      reason: "Persisted execution environment state could not be decrypted or verified",
    });

    writeSealed(file, randomBytes(32), scope, { version: 1, scope, threads: {} });
    assert.deepEqual(store.read(), {
      state: "unreadable",
      reason: "Persisted execution environment state could not be decrypted or verified",
    });

    writeSealed(file, key, scope, null);
    assert.deepEqual(store.read(), {
      state: "unreadable",
      reason: "Persisted execution environment state is invalid or mismatched",
    });

    writeSealed(file, key, scope, { version: 2, scope, threads: {} });
    assert.deepEqual(store.read(), {
      state: "unreadable",
      reason: "Persisted execution environment state is invalid or mismatched",
    });

    writeSealed(file, key, scope, { version: 1, scope: "different-scope", threads: {} });
    assert.deepEqual(store.read(), {
      state: "unreadable",
      reason: "Persisted execution environment state is invalid or mismatched",
    });

    const validRecord: PersistedCodexEnvironmentState = {
      version: 1,
      scope,
      threads: {
        "thread-1": {
          status: "verified",
          generation: 1,
          revision: 1,
          placement: {
            environmentId: "env-1",
            cwd: "/home/dev/projects/infinite",
            runtimeWorkspaceRoots: ["/home/dev/projects/infinite"],
          },
          usedEnvironmentIds: ["env-1"],
          verifiedAt: "2026-11-01T10:00:00.000Z",
          updatedAt: "2026-11-01T10:00:00.000Z",
        },
      },
    };
    store.write(validRecord);
    assert.deepEqual(store.read(), { state: "readable", record: validRecord });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
