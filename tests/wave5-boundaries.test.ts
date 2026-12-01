import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CmuxError, CmuxSessions } from "../packages/host/src/cmux/index.js";
import type { GoalService } from "../packages/host/src/goals.js";
import { MirroredProjects } from "../packages/host/src/mirrored-projects.js";
import { ProjectSync, ProjectSyncError } from "../packages/host/src/project-sync.js";
import { RoutineService } from "../packages/host/src/routines.js";
import { TeamReviewFeedback, type ReviewFeedbackHost } from "../packages/host/src/team-review-feedback.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/teams.js";
import type { Config } from "../packages/host/src/types.js";
import { WorkNarrativeStore } from "../packages/host/src/understanding-work-narrative.js";
import { writeSealed } from "../packages/host/src/vault.js";

test("RoutineService rejects malformed sealed routine records with invalid-routine-record", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-routine-"));
  const key = randomBytes(32);
  const id = randomUUID();
  const otherId = randomUUID();
  const validStored = (routineId: string) => ({
    routine: {
      id: routineId,
      revision: 1,
      status: "scheduled",
      goal: {
        projectId: "proj-1",
        title: "Routine title",
        objective: "Do work",
        successCriteria: "Done",
        allowedPaths: ["src"],
        maxRuns: 1,
        maxMinutes: 5,
        maxMembers: 4,
      },
      intervalMinutes: 5,
      maxOccurrences: 2,
      startsAt: "2026-10-18T10:00:00.000Z",
      expiresAt: "2026-10-18T12:00:00.000Z",
      nextRunAt: "2026-10-18T10:00:00.000Z",
      occurrences: [],
      createdAt: "2026-10-18T09:50:00.000Z",
      updatedAt: "2026-10-18T09:50:00.000Z",
    },
    fingerprint: "fp",
    authority: "auth",
    receipts: {},
  });

  try {
    const base = validStored(id);
    const { routine: _routine, ...missingRoutine } = base;
    const { occurrences: _occurrences, ...routineWithoutOccurrences } = base.routine;
    const malformedPayloads: unknown[] = [
      null,
      [],
      missingRoutine,
      { ...base, routine: routineWithoutOccurrences },
      validStored(otherId),
      { ...base, receipts: [] },
      { ...base, receipts: "bad" },
      { ...base, ownerHalt: { haltId: 123 } },
    ];

    for (const payload of malformedPayloads) {
      const stateDir = mkdtempSync(join(root, "case-"));
      const routinesDir = join(stateDir, "routines");
      mkdirSync(routinesDir, { recursive: true, mode: 0o700 });
      writeSealed(join(routinesDir, `${id}.sealed`), key, `routine:${id}`, payload);
      assert.throws(
        () => new RoutineService({ stateDir, projects: [] } as unknown as Config, key, {} as GoalService, {} as never),
        (error: unknown) => error instanceof TeamError && error.code === "invalid-routine-record",
      );
    }

    const validStateDir = mkdtempSync(join(root, "valid-"));
    const validDir = join(validStateDir, "routines");
    mkdirSync(validDir, { recursive: true, mode: 0o700 });
    writeSealed(join(validDir, `${id}.sealed`), key, `routine:${id}`, base);
    const service = new RoutineService({ stateDir: validStateDir, projects: [] } as unknown as Config, key, {} as GoalService, {} as never);
    assert.equal(service.get(id).id, id);
    await service.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ProjectSync rejects malformed sealed lease, received, applied, and export root records", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-psync-"));
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const projectDir = join(root, "project");
  const syncDir = join(stateDir, "projects", "proj-1", "sync");
  const exportsDir = join(syncDir, "exports");
  mkdirSync(join(syncDir, "blobs"), { recursive: true, mode: 0o700 });
  mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true });
  const key = randomBytes(32);
  const config = {
    port: 0,
    origin: "http://127.0.0.1",
    stateDir,
    runDir,
    keyFile: join(root, "key"),
    tokens: [],
    projects: [{ id: "proj-1", name: "Proj 1", path: projectDir }],
    agents: {},
    environment: "local",
    enableDemo: false,
    maxSessions: 4,
  } as unknown as Config;

  try {
    const leaseFile = join(syncDir, "upload-lease.sealed");
    for (const badLease of [
      null,
      [],
      { generation: 123, writer: { deviceId: "d1", publisherId: randomUUID() }, updatedAt: "2026-10-18T10:00:00.000Z", committing: false },
      { generation: randomUUID(), writer: [], updatedAt: "2026-10-18T10:00:00.000Z", committing: false },
    ]) {
      writeSealed(leaseFile, key, "project-sync:proj-1:upload-lease", badLease);
      const sync = new ProjectSync(config, key);
      try {
        await assert.rejects(
          () => sync.begin("proj-1", { deviceId: "d1", publisherId: randomUUID() }),
          /Invalid upload lease record/,
        );
      } finally {
        await sync.close();
      }
    }
    rmSync(leaseFile, { force: true });

    const sync = new ProjectSync(config, key);
    try {
      const receivedFile = join(syncDir, "received.sealed");
      for (const badReceived of [
        null,
        [],
        { manifest: [], receivedAt: "2026-10-18T10:00:00.000Z", generation: randomUUID() },
        { manifest: { id: "m1" }, receivedAt: 123, generation: randomUUID() },
      ]) {
        writeSealed(receivedFile, key, "project-sync:proj-1:received", badReceived);
        assert.throws(() => sync.status("proj-1"), /Invalid project received record/);
      }
      rmSync(receivedFile, { force: true });

      const appliedFile = join(syncDir, "applied.sealed");
      for (const badApplied of [
        null,
        [],
        { manifest: "bad", appliedAt: "2026-10-18T10:00:00.000Z" },
        { manifest: { id: "m1" }, appliedAt: "2026-10-18T10:00:00.000Z", baseline: [] },
      ]) {
        writeSealed(appliedFile, key, "project-sync:proj-1:applied", badApplied);
        assert.throws(() => sync.status("proj-1"), /Invalid project applied record/);
      }
      rmSync(appliedFile, { force: true });

      const hash = "a".repeat(64);
      const exportFile = join(exportsDir, `${hash}.sealed`);
      for (const badExport of [
        null,
        [],
        { version: 2, manifestId: hash, hashes: [], exportedAt: 10, expiresAt: 20 },
        { version: 1, manifestId: hash, hashes: ["not-a-hash"], exportedAt: 10, expiresAt: 20 },
        { version: 1, manifestId: hash, hashes: [], exportedAt: "10", expiresAt: 20 },
      ]) {
        writeSealed(exportFile, key, `project-sync:proj-1:export:${hash}`, badExport);
        await assert.rejects(
          () => (sync as unknown as { readExportRoots(dir: string, projectId: string, nowMs: number): Promise<unknown> })
            .readExportRoots(syncDir, "proj-1", Date.now()),
          /Invalid project export root record/,
        );
        const gc = await sync.collectGarbage();
        assert.equal(gc.prunedProjects, 0);
      }
    } finally {
      await sync.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("WorkNarrativeStore falls back to a fresh empty state when sealed state is malformed", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-narrative-"));
  const stateDir = join(root, "state");
  const dir = join(stateDir, "understanding", "work-narratives");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const file = join(dir, "workspace-1.sealed");
  const run: TeamRun = {
    id: "run-1",
    projectId: "proj-1",
    provider: "codex",
    title: "Title",
    objective: "Objective",
    parallelism: 1,
    revision: 1,
    status: "ready-for-review",
    createdAt: "2026-10-25T12:00:00.000Z",
    updatedAt: "2026-10-25T12:00:00.000Z",
    workspace: root,
    branch: "main",
    baseCommit: "a".repeat(40),
    headCommit: "b".repeat(40),
    tasks: [],
    members: [],
    decisions: [],
    checks: [],
    steering: [],
    events: [],
    round: 1,
  };

  try {
    for (const payload of [
      null,
      [],
      { version: 1, day: "2026-10-25", jobs: 0, records: [], failures: {} },
      { version: 1, day: "2026-10-25", jobs: 0, records: {}, failures: [] },
    ]) {
      writeSealed(file, key, "understanding-work-narrative", payload);
      const store = new WorkNarrativeStore({
        config: { stateDir } as Config,
        key,
        adapter: { explainWork: async () => { throw new Error("unused"); } },
        teams: { understandingRecords: () => [run], pendingOperation: () => false },
        now: () => new Date("2026-10-25T12:00:00.000Z"),
      });
      assert.equal(store.read("workspace-1", "team:run-1"), null);
      assert.deepEqual(store.status("workspace-1", "team:run-1", run), {
        state: "unavailable",
        reason: "No summary writer is configured on this host.",
      });
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CmuxSessions marks malformed records unreadable and skips wrong session.id cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-cmux-"));
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const cmuxDir = join(stateDir, "cmux");
  const key = randomBytes(32);
  const nullId = randomUUID();
  const missingSessionId = randomUUID();
  const wrongId = randomUUID();
  const otherId = randomUUID();

  try {
    for (const id of [nullId, missingSessionId, wrongId]) {
      mkdirSync(join(cmuxDir, id), { recursive: true, mode: 0o700 });
    }
    writeSealed(join(cmuxDir, nullId, "meta.sealed"), key, `cmux:${nullId}:meta`, null);
    writeSealed(join(cmuxDir, missingSessionId, "meta.sealed"), key, `cmux:${missingSessionId}:meta`, {
      screen: "",
      attention: {},
      receipts: {},
    });
    writeSealed(join(cmuxDir, wrongId, "meta.sealed"), key, `cmux:${wrongId}:meta`, {
      session: {
        id: otherId,
        provider: "claude",
        title: "Other",
        projectId: "proj-1",
        cwd: root,
        createdAt: "2026-10-18T10:00:00.000Z",
        status: "exited",
        contextVersion: 0,
        context: "",
        initialPrompt: "",
      },
      screen: "",
      attention: {},
      receipts: {},
    });

    const sessions = new CmuxSessions({
      port: 0,
      origin: "http://127.0.0.1",
      stateDir,
      runDir,
      keyFile: join(root, "key"),
      tokens: [],
      projects: [],
      agents: {},
      environment: "local",
      enableDemo: false,
      maxSessions: 4,
    } as unknown as Config, key);

    try {
      assert.throws(
        () => sessions.requireStored(nullId),
        (error: unknown) => error instanceof CmuxError && error.code === "recording-error",
      );
      assert.throws(
        () => sessions.requireStored(missingSessionId),
        (error: unknown) => error instanceof CmuxError && error.code === "recording-error",
      );
      assert.throws(
        () => sessions.requireStored(wrongId),
        (error: unknown) => !(error instanceof CmuxError) && (error as NodeJS.ErrnoException).code === "ENOENT",
      );
      assert.deepEqual(await sessions.list(), []);
    } finally {
      await sessions.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TeamReviewFeedback rejects malformed sealed marker files", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-feedback-"));
  const key = randomBytes(32);
  const markerFile = join(root, "review-feedback.sealed");
  const host: ReviewFeedbackHost = {
    records: new Map(),
    config: {
      stateDir: root,
      projects: [],
      github: { reviewFeedback: { enabled: true, ownerLogin: "owner" } },
    } as unknown as Config,
    save() {},
    event() {},
    enqueue: async (_id, fn) => fn(),
    key,
    directory: root,
    steer: async () => undefined,
    held: () => false,
    now: () => Date.now(),
  };

  try {
    for (const payload of [null, [], { enabled: "yes" }, { enabled: true, enabledAt: 123 }]) {
      writeSealed(markerFile, key, "team:review-feedback", payload);
      const rawBefore = readFileSync(markerFile, "utf8");
      const feedback = new TeamReviewFeedback(host);
      assert.throws(
        () => (feedback as unknown as { readMarker(): unknown }).readMarker(),
        /Invalid review feedback marker/,
      );
      assert.equal(feedback.start(), undefined);
      assert.equal(readFileSync(markerFile, "utf8"), rawBefore);
      await feedback.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("MirroredProjects rejects malformed v2 sealed entries with invalid-manifest", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-wave5-mirror-"));
  const stateDir = join(root, "state");
  const homeDir = join(root, "home");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const file = join(stateDir, "mirrored-projects.sealed");
  const makeConfig = () => ({
    port: 0,
    origin: "http://127.0.0.1",
    stateDir,
    runDir: join(root, "run"),
    keyFile: join(root, "key"),
    tokens: [],
    projects: [],
    agents: {},
    environment: "local",
    enableDemo: false,
    maxSessions: 4,
    sync: { homeDir },
  } as unknown as Config);

  try {
    for (const payload of [
      null,
      [123],
      { version: 2, entries: [null] },
      { version: 2, entries: [{ path: 123, id: "proj-1" }] },
      { version: 2, entries: [{ path: "Projects/demo", id: 123 }] },
      { version: 2, entries: [{ path: "Projects/demo", id: "demo", forgotten: false }] },
      { version: 2, entries: [{ path: "Projects/demo", id: "demo", forgotten: "yes" }] },
    ]) {
      writeSealed(file, key, "mirrored-projects", payload);
      assert.throws(
        () => new MirroredProjects(makeConfig(), key),
        (error: unknown) => error instanceof ProjectSyncError && error.code === "invalid-manifest",
      );
    }

    writeSealed(file, key, "mirrored-projects", {
      version: 2,
      entries: [
        { path: "Projects/demo", id: "demo" },
        { path: "Projects/old", id: "old", forgotten: true },
      ],
    });
    const mirrored = new MirroredProjects(makeConfig(), key);
    assert.equal(mirrored.isMirrored("demo"), true);
    assert.equal(mirrored.isMirrored("old"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
