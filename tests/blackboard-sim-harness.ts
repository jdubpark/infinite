import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BLACKBOARD_READ_VERSION,
  Blackboard,
  type MemberPostRecord,
} from "../packages/host/src/evidence/blackboard.js";
import {
  buildMissionProjectionContext,
  type MissionEntryHead,
  type MissionEntrySyncFilter,
  type MissionEntrySyncResponse,
  type MissionProjectionContext,
  type MissionSyncTokenPayload,
} from "../packages/host/src/evidence/blackboard-mission.js";
import {
  SYNC_TOKEN_DOMAIN,
  type EntrySyncFilter,
  type EntrySyncResponse,
  type RunSyncTokenPayload,
  type SyncResyncReason,
} from "../packages/host/src/evidence/blackboard-sync.js";
import type { EntryHead } from "../packages/host/src/evidence/entry-types.js";
import {
  buildEntryVisibility,
  type EntryVisibilityViewer,
} from "../packages/host/src/evidence/entry-visibility.js";
import {
  memberEntryId,
  memberEntryPostSchema,
  type MemberEntryEnvelope,
  type MemberEntryPost,
} from "../packages/host/src/evidence/member-entry.js";
import { EvidenceReader } from "../packages/host/src/evidence/reader.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { ProjectContexts } from "../packages/host/src/project-context.js";
import { RepoEnrollmentService } from "../packages/host/src/repo-enrollment.js";
import { createEntryRoute } from "../packages/host/src/team-entry-route.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";

export type SimRand = {
  next(): number;
  int(min: number, max: number): number;
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  uuid(): string;
};

export function createRand(seed: number): SimRand {
  let state = (seed >>> 0) || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const hexByte = () => Math.floor(next() * 256).toString(16).padStart(2, "0");
  return {
    next,
    int: (min, max) => min + Math.floor(next() * (max - min + 1)),
    chance: p => next() < p,
    pick: items => items[Math.floor(next() * items.length)]!,
    uuid: () => {
      const b = Array.from({ length: 16 }, hexByte);
      b[6] = ((parseInt(b[6]!, 16) & 0x0f) | 0x40).toString(16).padStart(2, "0");
      b[8] = ((parseInt(b[8]!, 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
      return `${b.slice(0, 4).join("")}-${b.slice(4, 6).join("")}-${b.slice(6, 8).join("")}-${b.slice(8, 10).join("")}-${b.slice(10).join("")}`;
    },
  };
}

export type MutantKind =
  | "none"
  | "M1-no-changes-guard"
  | "M2-skip-withdraw-journal"
  | "M2b-drop-delta-change"
  | "M3-stall-empty-page"
  | "M4-ignore-vis-gen"
  | "M5-leak-search-remove"
  | "M6-pending-bypass-withdraw"
  | "M7-transitive-mission-link"
  | "M8-bump-read-version";

export type RunClientState = {
  id: string;
  runId: string;
  deviceId: string;
  role: "owner" | "controller" | "viewer";
  filter?: EntrySyncFilter;
  entries: Map<string, EntryHead>;
  checkpoint: string | null;
  cursor: string | null;
  lastScannedCursorSeq: number;
  lastVisGen: string | null;
  lastEpoch: string | null;
  lastFloorCheck: number;
  inFlight: boolean;
  inFlightEntries: Map<string, EntryHead>;
  inFlightIsInitial: boolean;
  deleted: boolean;
  pagesThisPass: number;
};

export type MissionClientState = {
  id: string;
  deviceId: string;
  role: "owner" | "controller" | "viewer";
  filter?: MissionEntrySyncFilter;
  entries: Map<string, MissionEntryHead>;
  checkpoint: string | null;
  cursor: string | null;
  lastScannedCursorSeq: number;
  lastPolicyDigest: string | null;
  lastVisGen: string | null;
  inFlight: boolean;
  inFlightEntries: Map<string, MissionEntryHead>;
  inFlightIsInitial: boolean;
  pagesThisPass: number;
};

export type SimRunSlot = {
  run: TeamRun;
  repoProjectId: string;
  subtaskId?: string;
  deleted: boolean;
  postedIds: string[];
  handoffCount: number;
  searchArmed: boolean;
  searchIntegrated: boolean;
  challengerId?: string;
  workerPending: MemberPostRecord[];
  workerCursor: number;
  workerSeq: number;
  route: ReturnType<typeof createEntryRoute>;
  reader: EvidenceReader;
};

export type JournalSnapshot = {
  runIdByEntryId: Map<string, string>;
  seqByEntryId: Map<string, number>;
  stateByEntryId: Map<string, string>;
  changeSeqs: number[];
  changeCountByRun: Map<string, number>;
  opByChangeSeq: Map<number, { runId: string; entryId: string | null; op: string }>;
};

export function makeSimRun(
  r: SimRand,
  projectId: string,
  missionId: string | undefined,
  at: string,
): TeamRun {
  const run = hostEntryRun();
  run.id = r.uuid();
  run.projectId = projectId;
  run.revision = 2;
  if (missionId !== undefined) run.missionId = missionId;
  else delete run.missionId;
  run.createdAt = at;
  run.updatedAt = at;
  run.blackboard = { tools: true };
  run.steering = [];
  run.decisions = [];
  run.checks = [];
  for (const member of run.members) {
    member.runId = run.id;
    member.entryTools = true;
    member.memberId = r.uuid();
    member.sessionId = r.uuid();
    delete member.report;
  }
  run.tasks[0]!.paths = ["src/a"];
  run.tasks[0]!.status = "pending";
  delete run.tasks[0]!.memberId;
  run.tasks[1]!.paths = ["src/b"];
  return run;
}

export function buildContract(summary: string, extra: Record<string, unknown> = {}): MemberEntryPost {
  return memberEntryPostSchema.parse({
    kind: "contract",
    summary,
    paths: ["src/a"],
    body: { interface: "Iface", change: summary },
    ...extra,
  });
}

export function buildFinding(summary: string, extra: Record<string, unknown> = {}): MemberEntryPost {
  return memberEntryPostSchema.parse({
    kind: "finding",
    summary,
    paths: ["src/a"],
    body: { items: [{ source: "sim", observation: summary }] },
    ...extra,
  });
}

export function buildHandoff(summary: string, taskId: string): MemberEntryPost {
  return memberEntryPostSchema.parse({
    kind: "handoff",
    summary,
    paths: [],
    taskId,
    body: { done: [summary], remaining: [], commands: [] },
  });
}

export function envelopeFor(member: TeamMember, entry: MemberEntryPost): Extract<MemberEntryEnvelope, { op: "post" }> {
  const binding = { runId: member.runId, memberId: member.memberId, revision: member.revision };
  return { op: "post", ...binding, requestId: memberEntryId(binding, entry), entry };
}

export function readJournalSnapshot(store: EvidenceStore): JournalSnapshot {
  return store.read(db => {
    const entryRows = db.all<{ run_id: string; seq: number; entry_id: string; state: string }>(
      "SELECT run_id, seq, entry_id, state FROM entries",
    );
    const runIdByEntryId = new Map<string, string>();
    const seqByEntryId = new Map<string, number>();
    const stateByEntryId = new Map<string, string>();
    for (const row of entryRows) {
      runIdByEntryId.set(row.entry_id, row.run_id);
      seqByEntryId.set(row.entry_id, row.seq);
      stateByEntryId.set(row.entry_id, row.state);
    }
    const changeRows = db.all<{ change_seq: number; run_id: string; entry_id: string | null; op: string }>(
      "SELECT change_seq, run_id, entry_id, op FROM entry_changes ORDER BY change_seq ASC",
    );
    const changeSeqs: number[] = [];
    const changeCountByRun = new Map<string, number>();
    const opByChangeSeq = new Map<number, { runId: string; entryId: string | null; op: string }>();
    for (const row of changeRows) {
      changeSeqs.push(row.change_seq);
      changeCountByRun.set(row.run_id, (changeCountByRun.get(row.run_id) ?? 0) + 1);
      opByChangeSeq.set(row.change_seq, { runId: row.run_id, entryId: row.entry_id, op: row.op });
    }
    return { runIdByEntryId, seqByEntryId, stateByEntryId, changeSeqs, changeCountByRun, opByChangeSeq };
  });
}

export function assertB1JournalExactness(
  where: string,
  prev: JournalSnapshot,
  curr: JournalSnapshot,
  expectedDeltaOps: { runId: string; expectedNewOps: number; deletedRunId?: string; prunedTombstones?: number },
): void {
  for (let i = 1; i < curr.changeSeqs.length; i += 1) {
    if (curr.changeSeqs[i]! <= curr.changeSeqs[i - 1]!) {
      assert.fail(`${where}: B1: entry_changes.change_seq not strictly increasing`);
    }
  }
  for (const [entryId, oldSeq] of prev.seqByEntryId) {
    const newSeq = curr.seqByEntryId.get(entryId);
    if (newSeq !== undefined && newSeq !== oldSeq) {
      assert.fail(`${where}: B1: entries.seq mutated for ${entryId} (${oldSeq} -> ${newSeq})`);
    }
  }
  const prevMax = prev.changeSeqs.at(-1) ?? 0;
  const newlyAdded = curr.changeSeqs.filter(seq => seq > prevMax);
  if (expectedDeltaOps.deletedRunId !== undefined) {
    assert.equal(newlyAdded.length, 1, `${where}: B1: deleteRun must emit exactly one tombstone`);
    const op = curr.opByChangeSeq.get(newlyAdded[0]!);
    assert.deepEqual(
      op,
      { runId: expectedDeltaOps.deletedRunId, entryId: null, op: "run-deleted" },
      `${where}: B1: deleteRun tombstone tuple mismatch`,
    );
    return;
  }
  if (expectedDeltaOps.prunedTombstones !== undefined) {
    assert.equal(newlyAdded.length, 0, `${where}: B1: pruneTombstones must not append journal rows`);
    return;
  }
  const expectedOps: { runId: string; entryId: string | null; op: string }[] = [];
  for (const [entryId, state] of curr.stateByEntryId) {
    const runId = curr.runIdByEntryId.get(entryId)!;
    const oldState = prev.stateByEntryId.get(entryId);
    if (oldState === undefined) {
      expectedOps.push({ runId, entryId, op: "insert" });
      if (state === "superseded") expectedOps.push({ runId, entryId, op: "supersede" });
      else if (state === "withdrawn") expectedOps.push({ runId, entryId, op: "withdraw" });
    } else if (oldState !== state) {
      expectedOps.push({ runId, entryId, op: state === "withdrawn" ? "withdraw" : "supersede" });
    }
  }
  const actualOps = newlyAdded.map(seq => curr.opByChangeSeq.get(seq)!);
  const sortKey = (row: { runId: string; entryId: string | null; op: string }) =>
    `${row.runId}\0${row.entryId ?? ""}\0${row.op}`;
  assert.deepEqual(
    [...actualOps].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
    [...expectedOps].sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
    `${where}: B1: entry_changes (runId, entryId, op) delta mismatch (hint=${expectedDeltaOps.expectedNewOps})`,
  );
}

export function referenceRunEntries(
  board: Blackboard,
  run: TeamRun,
  role: "owner" | "controller" | "viewer",
  filter?: EntrySyncFilter,
): Map<string, EntryHead> {
  const allowPrivate = role === "owner" && filter?.includePrivateSearch === true;
  const viewer: EntryVisibilityViewer = { kind: "paired-client", role, includePrivateSearch: allowPrivate };
  const out = new Map<string, EntryHead>();
  let since = 0;
  for (;;) {
    const page = board.list(
      run,
      {
        ...(filter?.kinds ? { kinds: filter.kinds } : {}),
        ...(filter?.taskId ? { taskId: filter.taskId } : {}),
        since,
        limit: 100,
      },
      viewer,
    );
    for (const head of page.entries) {
      if (filter?.states && !filter.states.includes(head.state)) continue;
      out.set(head.entryId, head);
    }
    if (!page.more) break;
    since = page.cursor;
  }
  return out;
}

export function referenceMissionEntries(
  board: Blackboard,
  context: MissionProjectionContext,
  filter?: MissionEntrySyncFilter,
): Map<string, MissionEntryHead> {
  const out = new Map<string, MissionEntryHead>();
  let since = 0;
  for (;;) {
    const page = board.listMission(context, {
      ...(filter?.kinds ? { kinds: filter.kinds } : {}),
      ...(filter?.subtaskId ? { subtaskId: filter.subtaskId } : {}),
      ...(filter?.repoProjectId ? { repoProjectId: filter.repoProjectId } : {}),
      since,
      limit: 100,
    });
    for (const head of page.entries) {
      if (filter?.taskId && head.taskId !== filter.taskId) continue;
      if (filter?.states && !filter.states.includes(head.state)) continue;
      out.set(head.entryId, head);
    }
    if (!page.more) break;
    since = page.cursor;
  }
  return out;
}

export function assertB5VisibilityParity(where: string, store: EvidenceStore, run: TeamRun): void {
  const privateIds = new Set(buildEntryVisibility(run, { kind: "paired-client", role: "viewer" }).privateAuthors.map(a => a.memberId));
  const memberIds = run.members.map(m => m.memberId);
  const viewers: EntryVisibilityViewer[] = [
    { kind: "paired-client", role: "viewer", includePrivateSearch: false },
    { kind: "paired-client", role: "owner", includePrivateSearch: false },
    { kind: "paired-client", role: "owner", includePrivateSearch: true },
    { kind: "feed-projector" },
    { kind: "mission-projection" },
    ...memberIds.slice(0, 4).map(memberId => ({ kind: "member" as const, memberId })),
  ];
  const allRows = store.read(db => db.all<{
    entry_id: string;
    scope: string;
    state: string;
    kind: string;
    revision: number;
    author_member_id: string | null;
  }>("SELECT entry_id, scope, state, kind, revision, author_member_id FROM entries WHERE run_id=?", run.id));

  for (const viewer of viewers) {
    const policy = buildEntryVisibility(run, viewer);
    const pred = policy.sqlFilter("e.");
    const sqlIds = new Set(
      store.read(db => db.all<{ entry_id: string }>(
        `SELECT e.entry_id FROM entries AS e WHERE e.run_id=?${pred.sql}`,
        run.id,
        ...pred.params,
      )).map(row => row.entry_id),
    );
    const jsIds = new Set(
      allRows
        .filter(row => policy.rowVisible({
          scope: row.scope,
          state: row.state,
          kind: row.kind,
          revision: row.revision,
          authorMemberId: row.author_member_id,
        }))
        .map(row => row.entry_id),
    );
    assert.deepEqual(sqlIds, jsIds, `${where}: B5: SQL and JS visibility mismatch for ${JSON.stringify(viewer)}`);
    if (viewer.kind === "member" && privateIds.has(viewer.memberId)) {
      const priv = policy.privateAuthors.find(a => a.memberId === viewer.memberId)!;
      const ownReportVisible = policy.rowVisible({
        scope: "run",
        state: "active",
        kind: "report",
        revision: priv.revision ?? run.revision,
        authorMemberId: viewer.memberId,
      });
      assert.equal(ownReportVisible, false, `${where}: B5: private contestant report leaked to self`);
    }
  }
}

export function decodeRunCursorSeq(store: EvidenceStore, cursor: string): number {
  const payload = store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, cursor);
  assert.ok(payload, "B3: cursor token failed verification");
  return payload.phase === "initial" ? payload.scannedEntrySeq : payload.scannedChangeSeq;
}

export function decodeMissionCursorSeq(store: EvidenceStore, cursor: string): number {
  const payload = store.verifyToken<MissionSyncTokenPayload>(SYNC_TOKEN_DOMAIN, cursor);
  assert.ok(payload, "B3: mission cursor token failed verification");
  return payload.phase === "initial" ? payload.scannedEntrySeq : payload.scannedChangeSeq;
}

export function verifyV2Migration(where: string, seed: number, mutant: MutantKind): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `inf-b8-${seed}-`)));
  const dbPath = evidenceDatabasePath(join(root, "state"));
  const key = createHash("sha256").update(`b8:${seed}`).digest();
  try {
    const first = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const r = createRand(seed + 9001);
    const runId = r.uuid();
    const missionId = r.uuid();
    const memberId = r.uuid();
    const insertedIds: { id: string; state: "active" | "superseded" | "withdrawn"; seq: number }[] = [];
    first.register({
      name: "blackboard",
      version: 2,
      readVersion: 2,
      migrate(tx) {
        tx.exec(
          "CREATE TABLE entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, "
          + "run_id TEXT NOT NULL, mission_id TEXT, revision INTEGER NOT NULL, at TEXT NOT NULL, kind TEXT NOT NULL, "
          + "author TEXT NOT NULL, authority TEXT NOT NULL, author_member_id TEXT, task_key TEXT, state TEXT NOT NULL DEFAULT 'active', "
          + "body_bytes INTEGER NOT NULL, supersedes TEXT, encrypted_head TEXT NOT NULL, encrypted_body TEXT)",
        );
        tx.exec("CREATE INDEX entries_by_run ON entries (run_id, seq)");
        tx.exec("CREATE INDEX entries_by_task ON entries (run_id, task_key, seq)");
        tx.exec("CREATE INDEX entries_by_mission ON entries (mission_id, seq) WHERE mission_id IS NOT NULL");
        tx.exec("CREATE INDEX entries_by_supersedes ON entries (supersedes) WHERE supersedes IS NOT NULL");
        tx.exec(
          "CREATE TABLE member_scopes (member_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, mission_id TEXT, role TEXT NOT NULL, "
          + "launch_seq INTEGER NOT NULL, prompt_bytes INTEGER NOT NULL, context_bytes INTEGER NOT NULL, digest_bytes INTEGER NOT NULL, "
          + "served_bytes INTEGER NOT NULL DEFAULT 0, list_calls INTEGER NOT NULL DEFAULT 0, get_calls INTEGER NOT NULL DEFAULT 0, "
          + "read_seq INTEGER NOT NULL DEFAULT 0, encrypted_scope TEXT NOT NULL)",
        );
        tx.exec("CREATE INDEX member_scopes_by_run ON member_scopes (run_id)");
      },
    });
    const states: ("active" | "superseded" | "withdrawn")[] = ["active", "superseded", "withdrawn"];
    first.write(tx => {
      tx.run(
        "INSERT INTO member_scopes (member_id, run_id, mission_id, role, launch_seq, prompt_bytes, context_bytes, digest_bytes, encrypted_scope) "
        + "VALUES (?, ?, ?, 'implementer', 0, 100, 200, 50, ?)",
        memberId,
        runId,
        missionId,
        tx.seal("member_scopes", memberId, { taskId: "a", paths: ["src/a"] }),
      );
      for (let i = 0; i < 6; i += 1) {
        const entryId = r.uuid();
        const state = states[i % 3]!;
        const res = tx.run(
          "INSERT INTO entries (entry_id, scope, run_id, mission_id, revision, at, kind, author, authority, author_member_id, "
          + "task_key, state, body_bytes, encrypted_head, encrypted_body) "
          + "VALUES (?, 'run', ?, ?, 1, '2026-12-29T10:00:00.000Z', 'finding', 'member', 'claim', ?, NULL, ?, 12, ?, ?)",
          entryId,
          runId,
          missionId,
          memberId,
          state,
          tx.seal("entries", `${entryId}:head`, { paths: [], summary: `v2-${i}` }),
          tx.seal("entries", `${entryId}:body`, { items: [{ source: "v2", observation: `o-${i}` }] }),
        );
        insertedIds.push({ id: entryId, state, seq: res.lastInsertRowid });
      }
    });
    first.close();

    const migrated = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const board = new Blackboard(migrated);
    if (mutant === "M8-bump-read-version") {
      migrated.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare("UPDATE schema_modules SET read_version=3 WHERE name='blackboard'").run();
      raw.close();
    } else {
      const schemaRow = migrated.read(db => db.get<{ version: number; read_version: number }>(
        "SELECT version, read_version FROM schema_modules WHERE name='blackboard'",
      ));
      assert.deepEqual({ ...schemaRow }, { version: 3, read_version: 2 }, `${where}: B8: schema version mismatch`);
      const backfilled = migrated.read(db => db.all<{ entry_id: string; op: string }>(
        "SELECT entry_id, op FROM entry_changes ORDER BY change_seq ASC",
      ));
      assert.deepEqual(
        backfilled.map(row => [row.entry_id, row.op]),
        insertedIds.map(item => [
          item.id,
          item.state === "withdrawn" ? "withdraw" : item.state === "superseded" ? "supersede" : "insert",
        ]),
        `${where}: B8: v2->v3 backfill did not preserve exact seq order`,
      );
      assert.equal(board.list(runId).entries.length, 6, `${where}: B8: migrated entries count mismatch`);
      assert.equal(board.contextUsage(runId).length, 1, `${where}: B8: migrated member_scopes count mismatch`);
      migrated.close();
    }

    const reader = new EvidenceReader({
      databasePath: dbPath,
      vaultKey: key,
      modules: { blackboard: BLACKBOARD_READ_VERSION },
    });
    try {
      const count = reader.read(db => db.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE run_id=?", runId)?.n ?? 0);
      assert.equal(count, 6, `${where}: B8: readVersion=2 reader failed to read migrated v3 entries`);
    } catch (error) {
      assert.fail(`${where}: B8: readVersion=2 worker reader failed on migrated v3 DB (${String(error)})`);
    } finally {
      reader.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function createSimEnvironment(seed: number, mutant: MutantKind) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `inf-bsim-${seed}-`)));
  const stateDir = join(root, "state");
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  const projC = join(root, "proj-c");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(projC, { recursive: true });
  const key = createHash("sha256").update(`blackboard-sim:${seed}`).digest();
  const keyFile = join(root, "key");
  writeFileSync(keyFile, key, { mode: 0o600 });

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
      { id: "proj-a", name: "Proj A", path: projA },
      { id: "proj-b", name: "Proj B", path: projB },
      { id: "proj-c", name: "Proj C", path: projC },
    ],
    tokens: [],
  };

  writeSealed(join(stateDir, "repo-enrollments.sealed"), key, "repo-enrollments", {
    version: 1,
    projects: {
      "proj-a": { path: projA, team: {}, revision: 1 },
      "proj-b": { path: projB, team: {}, revision: 1 },
      "proj-c": { path: projC, team: {}, revision: 1 },
    },
    requests: {},
  });

  let slackEnabled = false;
  let enrolledDisabled = new Set<string>();
  const enrollmentBase = new RepoEnrollmentService(config, key);
  const enrollment = {
    verifyBinding(projectId: string): { ok: true; revision: number } | { ok: false } {
      if (enrolledDisabled.has(projectId)) return { ok: false };
      return enrollmentBase.verifyBinding(projectId);
    },
  };
  const projectContexts = new ProjectContexts(config, key, () => {
    if (!slackEnabled) return undefined;
    return new Map([
      ["proj-a", { companyId: "co-1", repositoryId: "remote:a" }],
      ["proj-b", { companyId: "co-1", repositoryId: "remote:b" }],
    ]);
  });

  const dbPath = evidenceDatabasePath(stateDir);
  const r = createRand(seed);
  const scanRows = r.int(2, 5);
  let clockMs = Date.parse("2026-12-29T10:00:00.000Z");
  let store = new EvidenceStore({ databasePath: dbPath, vaultKey: key, busyTimeoutMs: 50 });
  let board = new Blackboard(store, { now: () => clockMs, syncScanRows: scanRows });

  const reopen = () => {
    store.close();
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key, busyTimeoutMs: 50 });
    board = new Blackboard(store, { now: () => clockMs, syncScanRows: scanRows });
  };

  const toggleSlack = (enable: boolean) => {
    slackEnabled = enable;
    if (enable) {
      config.intake = {
        mission: { groupId: "g-sim" },
        slack: {
          appTokenFile: "/tmp/unused-app",
          botTokenFile: "/tmp/unused-bot",
          teamId: "T1",
          ownerUserId: "U1",
          organizationScope: {
            workspaces: [
              { projectId: "proj-a", path: projA, repository: "org/a" },
              { projectId: "proj-b", path: projB, repository: "org/b" },
            ],
          },
        },
      } as unknown as Config["intake"];
    } else {
      delete config.intake;
    }
  };

  const buildMissionContext = (
    mission: Mission,
    runsById: ReadonlyMap<string, TeamRun>,
    targetProjectId?: string,
  ): MissionProjectionContext => {
    if (mutant === "M7-transitive-mission-link" && targetProjectId !== undefined) {
      const linksA = projectContexts.links(targetProjectId);
      const transitiveProjects = new Set<string>(linksA.links.map(l => l.projectId));
      for (const mid of [...transitiveProjects]) {
        for (const hop of projectContexts.links(mid).links) {
          if (hop.projectId !== targetProjectId) transitiveProjects.add(hop.projectId);
        }
      }
      const fakeContexts: Pick<ProjectContexts, "bindingSnapshot" | "links"> = {
        bindingSnapshot: id => projectContexts.bindingSnapshot(id),
        links: id => id === targetProjectId
          ? {
              version: linksA.version,
              root: linksA.root,
              links: [...transitiveProjects].map(projectId => ({ projectId, relationship: "transitive", root: "" })),
            }
          : projectContexts.links(id),
      };
      return buildMissionProjectionContext(
        mission,
        { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts: fakeContexts },
        { targetProjectId },
      );
    }
    return buildMissionProjectionContext(
      mission,
      { config, readRunForEntries: id => runsById.get(id), enrollment, projectContexts },
      ...(targetProjectId === undefined ? [] : [{ targetProjectId }]),
    );
  };

  const assertExpectedResync = (
    where: string,
    actual: EntrySyncResponse["resync"] | MissionEntrySyncResponse["resync"],
    expected: SyncResyncReason,
  ) => {
    if (!actual.required || actual.reason !== expected) {
      assert.fail(`${where}: B4: expected resync=${expected}, got ${JSON.stringify(actual)}`);
    }
  };

  return {
    root,
    dbPath,
    key,
    r,
    config,
    enrollment,
    enrolledDisabled,
    projectContexts,
    get store() { return store; },
    get board() { return board; },
    get clockMs() { return clockMs; },
    advanceClock(ms: number) { clockMs += ms; },
    nowIso: () => new Date(clockMs).toISOString(),
    reopen,
    toggleSlack,
    isSlackEnabled: () => slackEnabled,
    buildMissionContext,
    assertExpectedResync,
    close: () => {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
