import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createRemoteClient, RemoteError } from "@infinite/remote";
import { LiveSyncEngine } from "@infinite/tui";
import { Blackboard, type MemberPostRecord } from "../packages/host/src/evidence/blackboard.js";
import type { EntryCurrentResponse, EntrySyncResponse } from "../packages/host/src/evidence/blackboard-sync.js";
import { memberEntryId, memberEntryPostSchema, type MemberEntryPost } from "../packages/host/src/evidence/member-entry.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import {
  applyMissionWatchCommand,
  createMissionBoardEntryCache,
  initialMissionWatchState,
  missionWatchCommand,
  missionWatchText,
  runMissionWatch,
  syncMissionEntryCache,
} from "../packages/host/src/mission-watch.js";
import { missionBoardLines } from "../packages/host/src/mission-watch-sync.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { createBoardEntryCache, runTeamWatch, syncBoardEntryCache } from "../packages/host/src/team-watch-board.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { hostEntryIds, hostEntryRun } from "./fixtures/host-entry-run.js";
import { addLiveSearch, SEARCH_MARKERS } from "./fixtures/search-visibility-run.js";
import { inProcessHost } from "./helpers.js";

const AT = "2026-12-29T11:00:00.000Z";

function makeMemberPost(member: TeamMember, entry: MemberEntryPost, seq = 1): MemberPostRecord {
  const binding = { runId: member.runId, memberId: member.memberId, revision: member.revision };
  return { seq, at: AT, envelope: { op: "post", ...binding, requestId: memberEntryId(binding, entry), entry } };
}

function seedSealedRun(stateDir: string, key: Buffer, run: TeamRun): {
  primaryId: string;
  challengerId: string;
  observerId: string;
} {
  mkdirSync(join(stateDir, "teams"), { recursive: true, mode: 0o700 });
  run.blackboard = { tools: true };
  for (const member of run.members) member.entryTools = true;
  const { primary, challenger, task } = addLiveSearch(run);
  primary.entryTools = true;
  challenger.entryTools = true;
  const observer = run.members.find(member => member.memberId === hostEntryIds.implB)!;

  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
  const board = new Blackboard(store);
  assert.equal(board.mirror(run), true);
  const pRec = makeMemberPost(
    primary,
    memberEntryPostSchema.parse({ kind: "finding", summary: SEARCH_MARKERS.primary, taskId: task.id, body: { items: [{ source: "s", observation: "p" }] } }),
    1,
  );
  const cRec = makeMemberPost(
    challenger,
    memberEntryPostSchema.parse({ kind: "finding", summary: SEARCH_MARKERS.challenger, taskId: task.id, body: { items: [{ source: "s", observation: "c" }] } }),
    2,
  );
  const oRec = makeMemberPost(
    observer,
    memberEntryPostSchema.parse({ kind: "finding", summary: "visible-observer-finding", body: { items: [{ source: "s", observation: "o" }] } }),
    3,
  );
  assert.equal(board.ingest(run, primary, [pRec], []).stored, 1);
  assert.equal(board.ingest(run, challenger, [cRec], []).stored, 1);
  assert.equal(board.ingest(run, observer, [oRec], []).stored, 1);
  store.close();

  writeSealed(join(stateDir, "teams", `${run.id}.sealed`), key, `team:${run.id}`, {
    run,
    fingerprint: "fixture",
    receipts: {},
    prepared: true,
  });
  return {
    primaryId: pRec.envelope.requestId,
    challengerId: cRec.envelope.requestId,
    observerId: oRec.envelope.requestId,
  };
}

test("team entry GET, sync, and current routes enforce visibility, incremental deltas, fences, and run-deleted", { timeout: 45_000 }, async t => {
  const run = hostEntryRun();
  run.status = "cancelled";
  let seeded!: { primaryId: string; challengerId: string; observerId: string };
  const host = await inProcessHost({
    configure(config) {
      config.machine = { id: randomUUID() };
      config.remote = { enabled: true };
      const hostKey = readFileSync(config.keyFile);
      seeded = seedSealedRun(config.stateDir, hostKey, run);
    },
  });
  t.after(() => host.stop());

  const base = `/teams/${run.id}/entries`;
  const getDefault = await host.fetchApi(base, "owner");
  assert.equal(getDefault.status, 200);
  const defaultIds = getDefault.body.entries.map((entry: { entryId: string }) => entry.entryId);
  assert.equal(defaultIds.includes(seeded.observerId), true);
  assert.equal(defaultIds.includes(seeded.primaryId), false);
  assert.equal(defaultIds.includes(seeded.challengerId), false);

  const getPrivateViewer = await host.fetchApi(`${base}?includePrivateSearch=1`, "viewer");
  assert.equal(getPrivateViewer.status, 403);
  const getPrivateController = await host.fetchApi(`${base}?includePrivateSearch=1`, "controller");
  assert.equal(getPrivateController.status, 403);
  const getPrivateOwner = await host.fetchApi(`${base}?includePrivateSearch=1`, "owner");
  assert.equal(getPrivateOwner.status, 200);
  assert.equal(getPrivateOwner.body.entries.some((e: { entryId: string }) => e.entryId === seeded.primaryId), true);

  assert.equal((await host.fetchApi(`${base}/${seeded.primaryId}`, "owner")).status, 404);
  assert.equal((await host.fetchApi(`${base}/${seeded.primaryId}?includePrivateSearch=1`, "viewer")).status, 403);
  assert.equal((await host.fetchApi(`${base}/${seeded.primaryId}?includePrivateSearch=1`, "owner")).status, 200);

  const badBoth = await host.fetchApi(`${base}/sync`, "owner", { checkpoint: "a", cursor: "b" });
  assert.equal(badBoth.status, 400);
  assert.equal(badBoth.body.code, "sync-invalid");
  assert.equal((await host.fetchApi(`${base}/sync`, "viewer", { filter: { includePrivateSearch: true } })).status, 403);
  assert.equal((await host.fetchApi(`${base}/sync`, null, {})).status, 401);

  const page1 = await host.fetchApi(`${base}/sync`, "owner", { limit: 2 });
  assert.equal(page1.status, 200);
  const body1 = page1.body as EntrySyncResponse;
  assert.equal(body1.resync.required, true);
  if (body1.resync.required) assert.equal(body1.resync.reason, "initial");
  assert.equal(body1.more, true);
  assert.ok(body1.nextCursor);
  assert.equal(body1.checkpoint, null);

  let cursor = body1.nextCursor;
  const collected = new Map(body1.changes.map(c => [c.entryId, c]));
  let checkpoint: string | null = null;
  while (cursor) {
    const next = await host.fetchApi(`${base}/sync`, "owner", { cursor, limit: 10 });
    assert.equal(next.status, 200);
    const nextBody = next.body as EntrySyncResponse;
    assert.equal(nextBody.resync.required, false);
    for (const c of nextBody.changes) collected.set(c.entryId, c);
    cursor = nextBody.nextCursor;
    checkpoint = nextBody.checkpoint;
  }
  assert.ok(checkpoint);
  assert.equal(collected.has(seeded.observerId), true);
  assert.equal(collected.has(seeded.primaryId), false);
  assert.equal(collected.has(seeded.challengerId), false);

  const wrongFilter = await host.fetchApi(`${base}/sync`, "owner", { checkpoint, filter: { kinds: ["finding"] } });
  assert.equal(wrongFilter.status, 200);
  assert.deepEqual(wrongFilter.body.resync, { required: true, reason: "invalid-cursor" });

  const wrongDevice = await host.fetchApi(`${base}/sync`, "viewer", { checkpoint });
  assert.equal(wrongDevice.status, 200);
  assert.deepEqual(wrongDevice.body.resync, { required: true, reason: "invalid-cursor" });

  const wrongKind = await host.fetchApi(`${base}/sync`, "owner", { cursor: checkpoint });
  assert.equal(wrongKind.status, 200);
  assert.deepEqual(wrongKind.body.resync, { required: true, reason: "invalid-cursor" });

  const withdraw = await host.fetchApi(`${base}/${seeded.observerId}/withdraw`, "owner", { requestId: randomUUID() });
  assert.equal(withdraw.status, 200);

  const delta = await host.fetchApi(`${base}/sync`, "owner", { checkpoint });
  assert.equal(delta.status, 200);
  const deltaBody = delta.body as EntrySyncResponse;
  assert.equal(deltaBody.resync.required, false);
  assert.equal(deltaBody.changes.length, 1);
  assert.equal(deltaBody.changes[0]!.type, "upsert");
  if (deltaBody.changes[0]!.type === "upsert") {
    assert.equal(deltaBody.changes[0]!.entryId, seeded.observerId);
    assert.equal(deltaBody.changes[0]!.head.state, "withdrawn");
  }
  assert.ok(deltaBody.checkpoint);
  checkpoint = deltaBody.checkpoint;

  const missingId = randomUUID();
  const currentRes = await host.fetchApi(`${base}/current`, "owner", {
    entryIds: [seeded.observerId, seeded.primaryId, missingId],
  });
  assert.equal(currentRes.status, 200);
  const currentBody = currentRes.body as EntryCurrentResponse;
  assert.deepEqual(currentBody.results.map(r => [r.entryId, r.type]), [
    [seeded.observerId, "upsert"],
    [seeded.primaryId, "remove"],
    [missingId, "remove"],
  ]);

  const dupCurrent = await host.fetchApi(`${base}/current`, "owner", { entryIds: [seeded.observerId, seeded.observerId] });
  assert.equal(dupCurrent.status, 400);
  assert.equal(dupCurrent.body.code, "sync-invalid");

  const remoteClient = createRemoteClient({ url: host.origin, token: host.tokens.owner });
  t.after(() => remoteClient.close());
  const remoteSync = await remoteClient.request<EntrySyncResponse>(`${base}/sync`, { method: "POST", body: { checkpoint } });
  assert.equal(remoteSync.version, 1);
  const remoteCurrent = await remoteClient.request<EntryCurrentResponse>(`${base}/current`, {
    method: "POST",
    body: { entryIds: [seeded.observerId] },
  });
  assert.equal(remoteCurrent.results.length, 1);
  await assert.rejects(
    remoteClient.request(`${base}/sync`, { method: "GET" }),
    (error: RemoteError) => error.status === 403 && error.code === "remote-endpoint-denied",
  );
  await assert.rejects(
    remoteClient.request(`/missions/${randomUUID()}/entries/sync`, { method: "GET" }),
    (error: RemoteError) => error.status === 403 && error.code === "remote-endpoint-denied",
  );
  await assert.rejects(
    remoteClient.request(`/missions/${randomUUID()}/entries`, { method: "GET" }),
    (error: RemoteError) => error.status === 404 && error.code !== "remote-endpoint-denied",
  );

  rmSync(join(host.config.stateDir, "teams", `${run.id}.sealed`), { force: true });
  const deletedWithValidToken = await host.fetchApi(`${base}/sync`, "owner", { checkpoint });
  assert.equal(deletedWithValidToken.status, 200);
  assert.deepEqual(deletedWithValidToken.body.resync, { required: true, reason: "run-deleted" });
  assert.equal(deletedWithValidToken.body.checkpoint, null);

  const deletedNoToken = await host.fetchApi(`${base}/sync`, "owner", {});
  assert.equal(deletedNoToken.status, 404);
  const deletedBadToken = await host.fetchApi(`${base}/sync`, "owner", { checkpoint: "tampered.token" });
  assert.equal(deletedBadToken.status, 404);
});

test("syncBoardEntryCache handles resync with /current chunk splitting, run-deleted, and 404 legacy fallback", async () => {
  const teamId = randomUUID();
  const idA = randomUUID();
  const idB = randomUUID();
  const idC = randomUUID();
  const headOf = (entryId: string, seq: number, state: "active" | "withdrawn" = "active") => ({
    entryId,
    seq,
    scope: "run" as const,
    runId: teamId,
    revision: 1,
    at: AT,
    kind: "finding" as const,
    author: "member" as const,
    authority: "claim" as const,
    paths: [],
    summary: `entry ${seq}`,
    bodyBytes: 32,
    state,
  });

  const currentBatches: string[][] = [];
  let stage = 0;
  const api = {
    json: async <T>(path: string, body?: unknown): Promise<T> => {
      if (path === `/teams/${teamId}/entries/sync`) {
        const req = (body ?? {}) as { checkpoint?: string };
        if (stage === 0) {
          stage = 1;
          return {
            version: 1, runId: teamId, headChangeSeq: 2, visibilityGeneration: "vis1:a",
            resync: { required: true, reason: "initial" },
            changes: [
              { type: "upsert", entryId: idA, changeSeq: 2, head: headOf(idA, 1) },
              { type: "upsert", entryId: idB, changeSeq: 2, head: headOf(idB, 2) },
            ],
            more: false, nextCursor: null, checkpoint: "cp-1",
          } as T;
        }
        if (stage === 1 && req.checkpoint === "cp-1") {
          stage = 2;
          return {
            version: 1, runId: teamId, headChangeSeq: 3, visibilityGeneration: "vis1:b",
            resync: { required: true, reason: "visibility-changed" },
            changes: [], more: false, nextCursor: null, checkpoint: null,
          } as T;
        }
        if (stage === 2 && !req.checkpoint) {
          stage = 3;
          return {
            version: 1, runId: teamId, headChangeSeq: 3, visibilityGeneration: "vis1:b",
            resync: { required: true, reason: "initial" },
            changes: [{ type: "upsert", entryId: idC, changeSeq: 3, head: headOf(idC, 3) }],
            more: false, nextCursor: null, checkpoint: "cp-2",
          } as T;
        }
        return {
          version: 1, runId: teamId, headChangeSeq: 0, visibilityGeneration: "",
          resync: { required: true, reason: "run-deleted" },
          changes: [], more: false, nextCursor: null, checkpoint: null,
        } as T;
      }
      if (path === `/teams/${teamId}/entries/current`) {
        const ids = (body as { entryIds: string[] }).entryIds;
        currentBatches.push(ids);
        if (ids.length > 1) {
          const err = new Error("too large") as Error & { status?: number; code?: string };
          err.status = 413;
          err.code = "sync-limit";
          throw err;
        }
        return {
          version: 1, runId: teamId, headChangeSeq: 3, visibilityGeneration: "vis1:b",
          results: ids.map(entryId => entryId === idA
            ? { type: "upsert", entryId, head: headOf(idA, 1, "withdrawn") }
            : { type: "remove", entryId }),
        } as T;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  };

  let cache = createBoardEntryCache();
  cache = await syncBoardEntryCache(api, teamId, cache, new AbortController().signal);
  assert.deepEqual(cache.entries.map(e => e.entryId), [idA, idB]);
  assert.equal(cache.checkpoint, "cp-1");

  cache = await syncBoardEntryCache(api, teamId, cache, new AbortController().signal);
  assert.deepEqual(currentBatches, [[idA, idB], [idA], [idB]]);
  assert.deepEqual(cache.entries.map(e => [e.entryId, e.state]), [[idA, "withdrawn"], [idC, "active"]]);
  assert.equal(cache.checkpoint, "cp-2");

  cache = await syncBoardEntryCache(api, teamId, cache, new AbortController().signal);
  assert.equal(cache.deleted, true);
  assert.deepEqual(cache.entries, []);
  assert.equal(cache.checkpoint, null);

  let legacyCalls = 0;
  const legacyApi = {
    json: async <T>(path: string): Promise<T> => {
      if (path.endsWith("/entries/sync")) {
        const err = new Error("Not found") as Error & { status?: number };
        err.status = 404;
        throw err;
      }
      legacyCalls += 1;
      return { entries: [headOf(idA, 1)], cursor: 1, more: false } as T;
    },
  };
  const fallback = await syncBoardEntryCache(legacyApi, teamId, createBoardEntryCache(), new AbortController().signal);
  assert.equal(fallback.syncSupported, false);
  assert.equal(legacyCalls, 1);
  assert.equal(fallback.entries[0]!.entryId, idA);
});

test("syncBoardEntryCache retains inFlight cursor past 100 pages, rejects mixed /current generations, and revalidates legacy tail", async () => {
  const teamId = randomUUID();
  const makeHead = (entryId: string, seq: number, state: "active" | "withdrawn" = "active") => ({
    entryId, seq, scope: "run" as const, runId: teamId, revision: 1, at: AT,
    kind: "finding" as const, author: "member" as const, authority: "claim" as const,
    paths: [], summary: `entry-${seq}`, bodyBytes: 16, state,
  });

  const ids = Array.from({ length: 102 }, () => randomUUID());
  const pagedApi = {
    json: async <T>(_path: string, body?: unknown): Promise<T> => {
      const req = (body ?? {}) as { cursor?: string; checkpoint?: string };
      const pageNum = req.cursor ? Number(req.cursor.replace("cur-", "")) + 1 : 1;
      const entryId = ids[pageNum - 1]!;
      const more = pageNum < 102;
      return {
        version: 1, runId: teamId, headChangeSeq: 102, visibilityGeneration: "vis1:p",
        resync: pageNum === 1 ? { required: true, reason: "initial" } : { required: false },
        changes: [{ type: "upsert", entryId, changeSeq: 102, head: makeHead(entryId, pageNum) }],
        more,
        nextCursor: more ? `cur-${pageNum}` : null,
        checkpoint: more ? null : "cp-102",
      } as T;
    },
  };
  let pagedCache = await syncBoardEntryCache(pagedApi, teamId, createBoardEntryCache(), new AbortController().signal);
  assert.equal(pagedCache.checkpoint, null);
  assert.equal(pagedCache.inFlight?.cursor, "cur-100");
  assert.equal(pagedCache.inFlight?.staged.length, 100);
  pagedCache = await syncBoardEntryCache(pagedApi, teamId, pagedCache, new AbortController().signal);
  assert.equal(pagedCache.checkpoint, "cp-102");
  assert.equal(pagedCache.inFlight, undefined);
  assert.equal(pagedCache.entries.length, 102);
  assert.equal(pagedCache.entries[100]!.entryId, ids[100]);
  assert.equal(pagedCache.entries[101]!.entryId, ids[101]);

  const oldId = randomUUID();
  const newId = randomUUID();
  let recoveryAttempts = 0;
  const mismatchApi = {
    json: async <T>(path: string, body?: unknown): Promise<T> => {
      if (path.endsWith("/entries/sync")) {
        const req = (body ?? {}) as { checkpoint?: string };
        if (req.checkpoint === "cp-old") {
          return {
            version: 1, runId: teamId, headChangeSeq: 2, visibilityGeneration: "vis1:v2",
            resync: { required: true, reason: "visibility-changed" },
            changes: [], more: false, nextCursor: null, checkpoint: null,
          } as T;
        }
        recoveryAttempts += 1;
        const gen = recoveryAttempts === 1 ? "vis1:v2" : "vis1:v3";
        return {
          version: 1, runId: teamId, headChangeSeq: recoveryAttempts + 1, visibilityGeneration: gen,
          resync: { required: true, reason: "initial" },
          changes: [{ type: "upsert", entryId: newId, changeSeq: recoveryAttempts + 1, head: makeHead(newId, 2) }],
          more: false, nextCursor: null, checkpoint: `cp-${gen}`,
        } as T;
      }
      const req = (body ?? {}) as { entryIds: string[] };
      const gen = recoveryAttempts === 1 ? "vis1:stale-mismatch" : "vis1:v3";
      return {
        version: 1, runId: teamId, headChangeSeq: recoveryAttempts + 1, visibilityGeneration: gen,
        results: req.entryIds.map(entryId => ({ type: "remove", entryId })),
      } as T;
    },
  };
  const recovered = await syncBoardEntryCache(
    mismatchApi,
    teamId,
    { entries: [makeHead(oldId, 1)], checkpoint: "cp-old", legacyCursor: 1, syncSupported: true },
    new AbortController().signal,
  );
  assert.equal(recoveryAttempts, 2);
  assert.equal(recovered.checkpoint, "cp-vis1:v3");
  assert.deepEqual(recovered.entries.map(e => e.entryId), [newId]);

  let legacyState: "active" | "withdrawn" = "active";
  const legacyTailApi = {
    json: async <T>(path: string): Promise<T> => {
      if (path.endsWith("/entries/sync")) throw Object.assign(new Error("Not found"), { status: 404 });
      if (path.includes("since=1")) return { entries: [], cursor: 1, more: false } as T;
      return { entries: [makeHead(oldId, 1, legacyState)], cursor: 1, more: false } as T;
    },
  };
  let leg = createBoardEntryCache();
  for (let tick = 1; tick <= 5; tick += 1) {
    if (tick === 5) legacyState = "withdrawn";
    leg = await syncBoardEntryCache(legacyTailApi, teamId, leg, new AbortController().signal);
  }
  assert.equal(leg.syncSupported, false);
  assert.equal(leg.entries[0]!.state, "withdrawn");
});

test("syncMissionEntryCache rejects mixed /current generations and runMissionWatch toggles mission board with provenance", async () => {
  const missionId = randomUUID();
  const teamId = randomUUID();
  const oldId = randomUUID();
  const freshId = randomUUID();
  const makeMissionHead = (entryId: string, seq: number) => ({
    entryId, seq, scope: "run" as const, runId: teamId, missionId, subtaskId: "sub-1",
    repoProjectId: "proj-a", enrollmentRevision: 2, contextRelationship: "depends on A",
    revision: 1, at: AT, kind: "finding" as const, author: "member" as const,
    authority: "claim" as const, paths: [], summary: `mission-entry-${seq}`, bodyBytes: 24, state: "active" as const,
  });

  let attempts = 0;
  const missionApi = {
    json: async <T>(path: string, body?: unknown): Promise<T> => {
      if (path.endsWith("/entries/sync")) {
        const req = (body ?? {}) as { checkpoint?: string };
        if (req.checkpoint === "mcp-old") {
          return {
            version: 1, missionId, headChangeSeq: 2, visibilityGeneration: "mvis1:2",
            withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
            resync: { required: true, reason: "policy-changed" },
            changes: [], more: false, nextCursor: null, checkpoint: null,
          } as T;
        }
        if (req.checkpoint === "mcp-v2" || req.checkpoint === "mcp-v3") {
          return {
            version: 1, missionId, headChangeSeq: 3, visibilityGeneration: req.checkpoint === "mcp-v2" ? "mvis1:changed" : "mvis1:3",
            withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
            resync: { required: false }, changes: [], more: false, nextCursor: null, checkpoint: req.checkpoint,
          } as T;
        }
        attempts += 1;
        const gen = attempts === 1 ? "mvis1:2" : "mvis1:3";
        const cp = attempts === 1 ? "mcp-v2" : "mcp-v3";
        return {
          version: 1, missionId, headChangeSeq: attempts + 1, visibilityGeneration: gen,
          withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
          resync: { required: true, reason: "initial" },
          changes: [{ type: "upsert", entryId: freshId, runId: teamId, changeSeq: attempts + 1, head: makeMissionHead(freshId, 2) }],
          more: false, nextCursor: null, checkpoint: cp,
        } as T;
      }
      const req = (body ?? {}) as { entryIds: string[] };
      const gen = attempts === 1 ? "mvis1:2" : "mvis1:3";
      return {
        version: 1, missionId, headChangeSeq: attempts + 1, visibilityGeneration: gen,
        withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
        results: req.entryIds.map(entryId => ({ type: "remove", entryId })),
      } as T;
    },
  };

  const synced = await syncMissionEntryCache(
    missionApi,
    missionId,
    { entries: [makeMissionHead(oldId, 1)], withheldSubtasks: [], checkpoint: "mcp-old" },
    new AbortController().signal,
  );
  assert.equal(attempts, 2);
  assert.equal(synced.checkpoint, "mcp-v3");
  assert.deepEqual(synced.entries.map(e => e.entryId), [freshId]);

  assert.equal(missionWatchCommand("m"), "toggleMissionBoard");
  const toggled = applyMissionWatchCommand(initialMissionWatchState(), "toggleMissionBoard", 1);
  assert.equal(toggled.showMissionBoard, true);

  const mission: Mission = {
    id: missionId, groupId: "g1", groupName: "Platform", repoProjectIds: ["proj-a", "proj-b"],
    title: "Mission Watch Board", objective: "Render mission board", maxSubtasks: 4, maxMinutes: 60,
    deadlineAt: AT, revision: 1, status: "working", createdAt: AT, updatedAt: AT,
    lineup: { coordinator: { provider: "claude", model: "sonnet" } } as unknown as Mission["lineup"],
    subtasks: [{ id: "sub-1", title: "Sub 1", repoProjectId: "proj-a", objective: "Work", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId }],
    decisions: [], steering: [], events: [],
  };
  const frames: string[] = [];
  await runMissionWatch(
    {
      json: async <T>(path: string): Promise<T> => {
        if (path === `/missions/${missionId}`) return mission as T;
        if (path.startsWith(`/missions/${missionId}/progress`)) {
          return {
            version: 1, generation: randomUUID(), missionId, instance: randomUUID(),
            cursor: `mp1.${randomUUID()}.${missionId}.${randomUUID()}.1`,
            resync: { required: true, reason: "initial" },
            snapshot: { mission: { id: missionId, title: mission.title, status: "working", revision: 1, updatedAt: AT }, subtasks: [] },
            observations: [], more: false,
          } as T;
        }
        if (path === `/missions/${missionId}/entries/sync`) {
          return {
            version: 1, missionId, headChangeSeq: 2, visibilityGeneration: "mvis1:ok",
            withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
            resync: { required: true, reason: "initial" },
            changes: [{ type: "upsert", entryId: freshId, runId: teamId, changeSeq: 2, head: makeMissionHead(freshId, 2) }],
            more: false, nextCursor: null, checkpoint: "mcp-ok",
          } as T;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    },
    missionId,
    { tty: false, interactive: false, once: true, initialState: { showMissionBoard: true }, onFrame: f => frames.push(f) },
  );
  assert.match(frames[0]!, /MISSION BLACKBOARD/);
  assert.match(frames[0]!, /subtask:sub-1\s+repo:proj-a\s+enroll:r2\s+link:depends on A/);
  assert.match(frames[0]!, /Withheld subtasks \(1\)/);
  assert.match(frames[0]!, /sub-2\s+repo:proj-b\s+reason:no-project-context-link/);
  assert.match(missionWatchText(mission, null, createMissionBoardEntryCache() ? { ...toggled, missionBoard: synced } : toggled, { interactive: true }), /m mission board/);

  const team404Id = randomUUID();
  let teamPolls = 0;
  const watchChunks: string[] = [];
  const abortWatch = new AbortController();
  const watchPromise = runTeamWatch({
    subcommand: "watch",
    id: team404Id,
    options: {
      json: false, logs: false, board: true, pollIntervalMs: 5,
      raise: () => {},
      signal: abortWatch.signal,
      onOut: chunk => {
        watchChunks.push(chunk);
        if (chunk.includes("This team is not on the host.")) abortWatch.abort();
      },
    },
    api: {
      request: async () => { throw new Error("unused"); },
      json: async <T>(path: string): Promise<T> => {
        if (path === `/teams/${team404Id}`) {
          teamPolls += 1;
          if (teamPolls === 1) {
            return {
              id: team404Id, title: "Vanishing team", status: "implementing", projectId: "proj-a",
              revision: 1, round: 0, members: [], decisions: [], waitReasons: [], steering: [],
            } as T;
          }
          throw Object.assign(new Error("Team not found"), { status: 404, code: "team-not-found" });
        }
        if (path === `/teams/${team404Id}/entries/sync`) {
          return {
            version: 1, runId: team404Id, headChangeSeq: 1, visibilityGeneration: "vis1:1",
            resync: { required: true, reason: "initial" },
            changes: [{
              type: "upsert", entryId: oldId, changeSeq: 1,
              head: {
                entryId: oldId, seq: 1, scope: "run", runId: team404Id, revision: 1, at: AT,
                kind: "finding", author: "member", authority: "claim", paths: [], summary: "vanish-entry", bodyBytes: 12, state: "active",
              },
            }],
            more: false, nextCursor: null, checkpoint: "cp-1",
          } as T;
        }
        throw new Error(`Unexpected watch path: ${path}`);
      },
    },
  });
  await watchPromise;
  assert.equal(watchChunks.some(chunk => chunk.includes("vanish-entry")), true);
  assert.equal(watchChunks.some(chunk => chunk.includes("This team is not on the host.")), true);
});

test("visibility/policy resync failure fails closed, mission watch preserves child inFlight across transient errors, and TUI clears 404 entries", { timeout: 30_000 }, async () => {
  const teamId = randomUUID();
  const missionId = randomUUID();
  const secretId = randomUUID();
  const makeHead = (entryId: string, seq: number) => ({
    entryId, seq, scope: "run" as const, runId: teamId, revision: 1, at: AT,
    kind: "finding" as const, author: "member" as const, authority: "claim" as const,
    paths: [], summary: `secret-entry-${seq}`, bodyBytes: 12, state: "active" as const,
  });
  const makeMissionHead = (entryId: string, seq: number) => ({
    ...makeHead(entryId, seq),
    missionId, subtaskId: "sub-1", repoProjectId: "proj-a", enrollmentRevision: 1,
  });

  const boardExhaustApi = {
    json: async <T>(path: string, body?: unknown): Promise<T> => {
      if (path.endsWith("/entries/sync")) {
        const req = (body ?? {}) as { checkpoint?: string };
        if (req.checkpoint === "cp-old") {
          return {
            version: 1, runId: teamId, headChangeSeq: 2, visibilityGeneration: "vis1:v2",
            resync: { required: true, reason: "visibility-changed" },
            changes: [], more: false, nextCursor: null, checkpoint: null,
          } as T;
        }
        return {
          version: 1, runId: teamId, headChangeSeq: 2, visibilityGeneration: "vis1:v2",
          resync: { required: true, reason: "initial" },
          changes: [], more: false, nextCursor: null, checkpoint: "cp-v2",
        } as T;
      }
      return {
        version: 1, runId: teamId, headChangeSeq: 3, visibilityGeneration: "vis1:v3-mismatch",
        results: [{ type: "remove", entryId: secretId }],
      } as T;
    },
  };
  const boardFailed = await syncBoardEntryCache(
    boardExhaustApi,
    teamId,
    { entries: [makeHead(secretId, 1)], checkpoint: "cp-old", legacyCursor: 1, syncSupported: true },
    new AbortController().signal,
  );
  assert.deepEqual(boardFailed.entries, []);
  assert.equal(boardFailed.checkpoint, null);
  assert.ok(boardFailed.error && boardFailed.error.includes("visibility changed"));

  const boardPendingApi = {
    json: async <T>(_path: string, body?: unknown): Promise<T> => {
      const req = (body ?? {}) as { checkpoint?: string; cursor?: string };
      if (req.checkpoint === "cp-old") {
        return {
          version: 1, runId: teamId, headChangeSeq: 102, visibilityGeneration: "vis1:v2",
          resync: { required: true, reason: "visibility-changed" },
          changes: [], more: false, nextCursor: null, checkpoint: null,
        } as T;
      }
      const pageNum = req.cursor ? Number(req.cursor.replace("cur-", "")) + 1 : 1;
      const more = pageNum < 102;
      return {
        version: 1, runId: teamId, headChangeSeq: 102, visibilityGeneration: "vis1:v2",
        resync: pageNum === 1 ? { required: true, reason: "initial" } : { required: false },
        changes: [{ type: "upsert", entryId: randomUUID(), changeSeq: pageNum, head: makeHead(randomUUID(), pageNum) }],
        more, nextCursor: more ? `cur-${pageNum}` : null, checkpoint: more ? null : "cp-102",
      } as T;
    },
  };
  const boardPending = await syncBoardEntryCache(
    boardPendingApi,
    teamId,
    { entries: [makeHead(secretId, 1)], checkpoint: "cp-old", legacyCursor: 1, syncSupported: true },
    new AbortController().signal,
  );
  assert.deepEqual(boardPending.entries, []);
  assert.equal(boardPending.checkpoint, null);
  assert.equal(boardPending.syncPending, true);
  assert.equal(boardPending.inFlight?.invalidated, true);

  const missionExhaustApi = {
    json: async <T>(path: string, body?: unknown): Promise<T> => {
      if (path.endsWith("/entries/sync")) {
        const req = (body ?? {}) as { checkpoint?: string };
        if (req.checkpoint === "mcp-old") {
          return {
            version: 1, missionId, headChangeSeq: 2, visibilityGeneration: "mvis1:v2",
            withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
            resync: { required: true, reason: "policy-changed" },
            changes: [], more: false, nextCursor: null, checkpoint: null,
          } as T;
        }
        return {
          version: 1, missionId, headChangeSeq: 2, visibilityGeneration: "mvis1:v2",
          withheldSubtasks: [{ subtaskId: "sub-2", repoProjectId: "proj-b", reason: "no-project-context-link" }],
          resync: { required: true, reason: "initial" },
          changes: [], more: false, nextCursor: null, checkpoint: "mcp-v2",
        } as T;
      }
      return {
        version: 1, missionId, headChangeSeq: 3, visibilityGeneration: "mvis1:v3-mismatch",
        withheldSubtasks: [],
        results: [{ type: "remove", entryId: secretId }],
      } as T;
    },
  };
  const missionFailed = await syncMissionEntryCache(
    missionExhaustApi,
    missionId,
    { entries: [makeMissionHead(secretId, 1)], withheldSubtasks: [], checkpoint: "mcp-old" },
    new AbortController().signal,
  );
  assert.deepEqual(missionFailed.entries, []);
  assert.equal(missionFailed.checkpoint, null);
  assert.ok(missionFailed.error && missionFailed.error.includes("policy or visibility changed"));
  assert.equal(missionBoardLines(missionFailed).join("\n").includes("secret-entry-1"), false);

  const missionPendingApi = {
    json: async <T>(_path: string, body?: unknown): Promise<T> => {
      const req = (body ?? {}) as { checkpoint?: string; cursor?: string };
      if (req.checkpoint === "mcp-old") {
        return {
          version: 1, missionId, headChangeSeq: 102, visibilityGeneration: "mvis1:v2",
          withheldSubtasks: [], resync: { required: true, reason: "policy-changed" },
          changes: [], more: false, nextCursor: null, checkpoint: null,
        } as T;
      }
      const pageNum = req.cursor ? Number(req.cursor.replace("mcur-", "")) + 1 : 1;
      const more = pageNum < 102;
      return {
        version: 1, missionId, headChangeSeq: 102, visibilityGeneration: "mvis1:v2",
        withheldSubtasks: [],
        resync: pageNum === 1 ? { required: true, reason: "initial" } : { required: false },
        changes: [{ type: "upsert", entryId: randomUUID(), runId: teamId, changeSeq: pageNum, head: makeMissionHead(randomUUID(), pageNum) }],
        more, nextCursor: more ? `mcur-${pageNum}` : null, checkpoint: more ? null : "mcp-102",
      } as T;
    },
  };
  const missionPending = await syncMissionEntryCache(
    missionPendingApi,
    missionId,
    { entries: [makeMissionHead(secretId, 1)], withheldSubtasks: [], checkpoint: "mcp-old" },
    new AbortController().signal,
  );
  assert.deepEqual(missionPending.entries, []);
  assert.equal(missionPending.syncPending, true);
  assert.equal(missionPending.inFlight?.invalidated, true);
  assert.match(missionBoardLines(missionPending).join("\n"), /Resyncing mission blackboard/);

  const childAbort = new AbortController();
  const childFrames: string[] = [];
  const childSyncCursors: (string | undefined)[] = [];
  let childPollCalls = 0;
  let injectedTransientError = false;
  const missionForChild: Mission = {
    id: missionId, groupId: "g1", groupName: "Platform", repoProjectIds: ["proj-a"],
    title: "Child Continuation", objective: "Keep inFlight", maxSubtasks: 2, maxMinutes: 30,
    deadlineAt: AT, revision: 1, status: "working", createdAt: AT, updatedAt: AT,
    lineup: { coordinator: { provider: "claude", model: "sonnet" } } as unknown as Mission["lineup"],
    subtasks: [{ id: "sub-1", title: "Sub 1", repoProjectId: "proj-a", objective: "Work", size: "solo", parallelism: 1, dependsOn: [], status: "running", teamId }],
    decisions: [], steering: [], events: [],
  };
  const childHeads = Array.from({ length: 102 }, (_, idx) => makeHead(randomUUID(), idx + 1));
  await runMissionWatch(
    {
      json: async <T>(path: string, body?: unknown): Promise<T> => {
        if (path === `/missions/${missionId}`) return missionForChild as T;
        if (path.startsWith(`/missions/${missionId}/progress`)) {
          childPollCalls += 1;
          if (childPollCalls >= 10) childAbort.abort();
          return {
            version: 1, generation: randomUUID(), missionId, instance: randomUUID(),
            cursor: `mp1.${randomUUID()}.${missionId}.${randomUUID()}.${childPollCalls}`,
            resync: { required: childPollCalls === 1, ...(childPollCalls === 1 ? { reason: "initial" } : {}) },
            snapshot: {
              mission: { id: missionId, title: missionForChild.title, status: "working", revision: 1, updatedAt: AT },
              subtasks: [{
                id: "sub-1", title: "Sub 1", repoProjectId: "proj-a", status: "running", teamId,
                child: { kind: "linked", runId: teamId, missionId, projectId: "proj-a", status: "implementing", revision: 1, assignments: [], checks: [] },
              }],
            },
            observations: [], more: false,
          } as T;
        }
        if (path === `/teams/${teamId}/entries/sync`) {
          const req = (body ?? {}) as { cursor?: string };
          childSyncCursors.push(req.cursor);
          if (req.cursor === "ccur-100" && !injectedTransientError) {
            injectedTransientError = true;
            throw Object.assign(new Error("Temporary 503"), { status: 503 });
          }
          const pageNum = req.cursor ? Number(req.cursor.replace("ccur-", "")) + 1 : 1;
          const head = childHeads[pageNum - 1]!;
          const more = pageNum < 102;
          return {
            version: 1, runId: teamId, headChangeSeq: 102, visibilityGeneration: "vis1:c",
            resync: pageNum === 1 ? { required: true, reason: "initial" } : { required: false },
            changes: [{ type: "upsert", entryId: head.entryId, changeSeq: pageNum, head }],
            more, nextCursor: more ? `ccur-${pageNum}` : null, checkpoint: more ? null : "ccp-102",
          } as T;
        }
        throw new Error(`Unexpected path: ${path}`);
      },
    },
    missionId,
    {
      tty: false, interactive: false, pollIntervalMs: 5, signal: childAbort.signal,
      initialState: { showEntries: true },
      onFrame: frame => {
        childFrames.push(frame);
        if (frame.includes("secret-entry-102")) childAbort.abort();
      },
    },
  );
  assert.equal(injectedTransientError, true);
  assert.equal(childSyncCursors[100], "ccur-100");
  assert.equal(childSyncCursors[101], "ccur-100");
  assert.equal(childFrames.some(f => f.includes("secret-entry-102")), true);

  let tuiPoll = 0;
  const receivedEntries: number[] = [];
  let lastError: string | null = null;
  const syncEngine = new LiveSyncEngine({
    api: {
      request: async () => { throw new Error("unused"); },
      json: async <T>(): Promise<T> => {
        tuiPoll += 1;
        if (tuiPoll === 1) return { entries: [makeHead(secretId, 1)], cursor: 1, more: false } as T;
        throw Object.assign(new Error("Team not found"), { status: 404, code: "team-not-found" });
      },
    },
    context: { decisionsVisible: false, boardVisible: false, resourcesVisible: false, teamEntriesTeamId: teamId },
    callbacks: {
      onTeamEntries: (_id, cache) => receivedEntries.push(cache.entries.length),
      onFreshness: state => { lastError = state.lastError; },
    },
  });
  await syncEngine.runPollJob({ id: "team-entries", path: `/teams/${teamId}/entries`, intervalMs: 2000, teamId });
  await syncEngine.runPollJob({ id: "team-entries", path: `/teams/${teamId}/entries`, intervalMs: 2000, teamId });
  assert.deepEqual(receivedEntries, [1, 0]);
  assert.equal(lastError, "Team not found");

  const board503Api = {
    json: async <T>(_path: string, body?: unknown): Promise<T> => {
      const req = (body ?? {}) as { checkpoint?: string };
      if (req.checkpoint === "cp-old") {
        return {
          version: 1, runId: teamId, headChangeSeq: 2, visibilityGeneration: "vis1:v2",
          resync: { required: true, reason: "visibility-changed" },
          changes: [], more: false, nextCursor: null, checkpoint: null,
        } as T;
      }
      throw Object.assign(new Error("Host busy 503"), { status: 503 });
    },
  };
  const board503 = await syncBoardEntryCache(
    board503Api,
    teamId,
    { entries: [makeHead(secretId, 1)], checkpoint: "cp-old", legacyCursor: 1, syncSupported: true },
    new AbortController().signal,
  );
  assert.deepEqual(board503.entries, []);
  assert.equal(board503.checkpoint, null);
  assert.match(board503.error ?? "", /visibility changed/);

  const mission503Api = {
    json: async <T>(_path: string, body?: unknown): Promise<T> => {
      const req = (body ?? {}) as { checkpoint?: string };
      if (req.checkpoint === "mcp-old") {
        return {
          version: 1, missionId, headChangeSeq: 2, visibilityGeneration: "mvis1:v2",
          withheldSubtasks: [], resync: { required: true, reason: "policy-changed" },
          changes: [], more: false, nextCursor: null, checkpoint: null,
        } as T;
      }
      throw Object.assign(new Error("Mission host 503"), { status: 503 });
    },
  };
  const mission503 = await syncMissionEntryCache(
    mission503Api,
    missionId,
    { entries: [makeMissionHead(secretId, 1)], withheldSubtasks: [], checkpoint: "mcp-old" },
    new AbortController().signal,
  );
  assert.deepEqual(mission503.entries, []);
  assert.equal(mission503.checkpoint, null);
  assert.match(mission503.error ?? "", /policy or visibility changed/);

  const json503Frames: string[] = [];
  await runMissionWatch(
    {
      json: async <T>(path: string): Promise<T> => {
        if (path === `/missions/${missionId}`) return missionForChild as T;
        if (path.startsWith(`/missions/${missionId}/progress`)) {
          return {
            version: 1, generation: randomUUID(), missionId, instance: randomUUID(),
            cursor: `mp1.${randomUUID()}.${missionId}.${randomUUID()}.1`,
            resync: { required: true, reason: "initial" },
            snapshot: { mission: { id: missionId, title: missionForChild.title, status: "working", revision: 1, updatedAt: AT }, subtasks: [] },
            observations: [], more: false,
          } as T;
        }
        throw Object.assign(new Error("Mission sync 503"), { status: 503 });
      },
    },
    missionId,
    {
      json: true, once: true,
      initialState: {
        showMissionBoard: true,
        missionBoard: {
          entries: [makeMissionHead(secretId, 1)],
          withheldSubtasks: [],
          checkpoint: "mcp-old",
          syncPending: true,
          inFlight: { cursor: "mcur-1", isInitial: true, visibilityGeneration: "mvis1:v2", withheldSubtasks: [], staged: [], invalidated: true },
        },
      },
      onFrame: frame => json503Frames.push(frame),
    },
  );
  const parsedJson503 = JSON.parse(json503Frames[0]!) as { missionBoard?: { entries: unknown[]; checkpoint: string | null; error?: string } };
  assert.deepEqual(parsedJson503.missionBoard?.entries, []);
  assert.equal(parsedJson503.missionBoard?.checkpoint, null);
  assert.match(parsedJson503.missionBoard?.error ?? "", /503/);
});
