import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Blackboard, MEMBER_COUNT_SQL, type MemberPostRecord } from "../packages/host/src/evidence/blackboard.js";
import { listForMember } from "../packages/host/src/evidence/entry-reads.js";
import {
  buildEntryVisibility,
  buildEntryVisibilityFromAuthors,
  normalizeSearchAuthors,
  type EntryVisibilityRow,
  type EntryVisibilityViewer,
} from "../packages/host/src/evidence/entry-visibility.js";
import { memberEntryId, memberEntryPostSchema, memberScopeOf, type MemberEntryPost } from "../packages/host/src/evidence/member-entry.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { EvidenceError } from "../packages/host/src/evidence/types.js";
import { FeedEngine } from "../packages/host/src/feed-engine.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import type { FeedAgentTurnRunner } from "../packages/host/src/feed-runner.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import type { SearchAuthor } from "../packages/host/src/team-search-visibility.js";
import type { TeamMember, TeamRun, TeamView } from "../packages/host/src/team-types.js";
import { hostEntryIds, hostEntryRun } from "./fixtures/host-entry-run.js";
import { addLiveSearch, SEARCH_MARKERS } from "./fixtures/search-visibility-run.js";

const AT = "2026-12-29T10:00:00.000Z";

function makeStore(t: TestContext): { store: EvidenceStore; board: Blackboard } {
  const root = mkdtempSync(join(tmpdir(), "inf-vis-"));
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(join(root, "state")), vaultKey: randomBytes(32) });
  const board = new Blackboard(store);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { store, board };
}

function findingPost(member: TeamMember, summary: string, taskId?: string): MemberPostRecord {
  const entry: MemberEntryPost = memberEntryPostSchema.parse({
    kind: "finding",
    summary,
    paths: [],
    ...(taskId ? { taskId } : {}),
    body: { items: [{ source: "test", observation: summary }] },
  });
  const binding = { runId: member.runId, memberId: member.memberId, revision: member.revision };
  return { seq: 1, at: AT, envelope: { op: "post", ...binding, requestId: memberEntryId(binding, entry), entry } };
}

test("normalizeSearchAuthors deduplicates, sorts deterministically, and collapses null revisions", () => {
  const authors: SearchAuthor[] = [
    { memberId: "m-b", revision: 2 },
    { memberId: "m-a", revision: 3 },
    { memberId: "m-b", revision: 1 },
    { memberId: "m-a" },
    { memberId: "m-b", revision: 2 },
    { memberId: "m-a", revision: 1 },
    { memberId: "m-c", revision: 4 },
  ];
  assert.deepEqual(normalizeSearchAuthors(authors), [
    { memberId: "m-a", revision: null },
    { memberId: "m-b", revision: 1 },
    { memberId: "m-b", revision: 2 },
    { memberId: "m-c", revision: 4 },
  ]);
});

test("sqlFilter and rowVisible agree on 100% of rows across every viewer type", t => {
  const { store } = makeStore(t);
  const runId = randomUUID();
  const privateA = "member-private-a";
  const privateNull = "member-private-null";
  const visibleC = "member-visible-c";

  const rows: { id: string; row: EntryVisibilityRow }[] = [];
  const scopes = ["run", "mission"] as const;
  const states = ["active", "superseded", "withdrawn"] as const;
  const kinds = ["finding", "report", "contract", "direction"] as const;
  const revisions = [1, 2] as const;
  const authors: (string | null)[] = [null, privateA, privateNull, visibleC];

  store.write(tx => {
    for (const scope of scopes) {
      for (const state of states) {
        for (const kind of kinds) {
          for (const revision of revisions) {
            for (const authorMemberId of authors) {
              const id = randomUUID();
              tx.run(
                "INSERT INTO entries (entry_id, scope, run_id, mission_id, revision, at, kind, author, authority, author_member_id, "
                + "task_key, state, body_bytes, encrypted_head, encrypted_body) "
                + "VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 'claim', ?, NULL, ?, 12, ?, ?)",
                id,
                scope,
                runId,
                revision,
                AT,
                kind,
                authorMemberId === null ? "host" : "member",
                authorMemberId,
                state,
                tx.seal("entries", `${id}:head`, { paths: [], summary: "s" }),
                tx.seal("entries", `${id}:body`, { ok: true }),
              );
              rows.push({ id, row: { scope, state, kind, revision, authorMemberId } });
            }
          }
        }
      }
    }
  });

  const searchAuthors: SearchAuthor[] = [
    { memberId: privateA, revision: 1 },
    { memberId: privateNull },
  ];

  const viewers: EntryVisibilityViewer[] = [
    { kind: "member", memberId: privateA },
    { kind: "member", memberId: privateNull },
    { kind: "member", memberId: visibleC },
    { kind: "paired-client", role: "viewer", includePrivateSearch: false },
    { kind: "paired-client", role: "controller", includePrivateSearch: true },
    { kind: "paired-client", role: "owner", includePrivateSearch: false },
    { kind: "paired-client", role: "owner", includePrivateSearch: true },
    { kind: "feed-projector" },
    { kind: "mission-projection" },
    { kind: "settle-supersedes", posterMemberId: privateA, posterRevision: 1 },
    { kind: "settle-supersedes", posterMemberId: privateNull, posterRevision: 1 },
    { kind: "settle-supersedes", posterMemberId: visibleC, posterRevision: 1 },
  ];

  for (const viewer of viewers) {
    const policy = buildEntryVisibilityFromAuthors(searchAuthors, viewer);
    const pred = policy.sqlFilter("e.");
    const sqlIds = new Set(
      store.read(db => db.all<{ entry_id: string }>(
        `SELECT e.entry_id FROM entries AS e WHERE e.run_id=?${pred.sql}`,
        runId,
        ...pred.params,
      )).map(item => item.entry_id),
    );
    const jsIds = new Set(rows.filter(item => policy.rowVisible(item.row)).map(item => item.id));
    assert.deepEqual(sqlIds, jsIds, `SQL and JS parity failed for viewer ${JSON.stringify(viewer)}`);
  }

  const selfPolicy = buildEntryVisibilityFromAuthors(searchAuthors, { kind: "member", memberId: privateA });
  assert.equal(selfPolicy.rowVisible({ scope: "run", state: "active", kind: "finding", revision: 1, authorMemberId: privateA }), true);
  assert.equal(selfPolicy.rowVisible({ scope: "run", state: "active", kind: "report", revision: 1, authorMemberId: privateA }), false);
  assert.equal(selfPolicy.rowVisible({ scope: "run", state: "withdrawn", kind: "finding", revision: 1, authorMemberId: privateA }), false);

  const nullSelfPolicy = buildEntryVisibilityFromAuthors(searchAuthors, { kind: "member", memberId: privateNull });
  assert.equal(nullSelfPolicy.rowVisible({ scope: "run", state: "active", kind: "finding", revision: 1, authorMemberId: privateNull }), false);

  const ownerAll = buildEntryVisibilityFromAuthors(searchAuthors, { kind: "paired-client", role: "owner", includePrivateSearch: true });
  const ownerDefault = buildEntryVisibilityFromAuthors(searchAuthors, { kind: "paired-client", role: "owner", includePrivateSearch: false });
  assert.notEqual(ownerAll.visibilityGeneration, ownerDefault.visibilityGeneration);
  assert.match(ownerDefault.visibilityGeneration, /^vis1:[0-9a-f]{64}$/);
  assert.equal(ownerDefault.visibilityGeneration.includes(privateA), false);
});

test("Blackboard list, get, count, activeEntryIds, and FeedProjector respect Search Mode visibility and integration transitions", async t => {
  const { store, board } = makeStore(t);
  const run: TeamRun = hostEntryRun();
  run.blackboard = { tools: true };
  for (const member of run.members) member.entryTools = true;
  const { primary, challenger, task } = addLiveSearch(run);
  primary.entryTools = true;
  challenger.entryTools = true;
  const observer = run.members.find(member => member.memberId === hostEntryIds.implB)!;

  assert.equal(board.mirror(run), true);
  const primaryFinding = findingPost(primary, SEARCH_MARKERS.primary, task.id);
  const challengerFinding = findingPost(challenger, SEARCH_MARKERS.challenger, task.id);
  const observerFinding = findingPost(observer, "observer-visible-finding");
  assert.equal(board.ingest(run, primary, [primaryFinding], []).stored, 1);
  assert.equal(board.ingest(run, challenger, [challengerFinding], []).stored, 1);
  assert.equal(board.ingest(run, observer, [observerFinding], []).stored, 1);

  const physicalCount = store.read(db => db.get<{ n: number }>(MEMBER_COUNT_SQL, run.id)?.n ?? 0);
  assert.equal(physicalCount, 3);

  const defaultList = board.list(run, { kinds: ["finding"] }, { kind: "paired-client", role: "owner", includePrivateSearch: false });
  assert.deepEqual(defaultList.entries.map(e => e.entryId), [observerFinding.envelope.requestId]);
  assert.equal(board.count(run, { kinds: ["finding"] }, { kind: "paired-client", role: "owner", includePrivateSearch: false }), 1);
  assert.equal(board.get(run, primaryFinding.envelope.requestId, { kind: "paired-client", role: "owner", includePrivateSearch: false }), undefined);
  assert.equal(board.get(run, challengerFinding.envelope.requestId, { kind: "paired-client", role: "viewer", includePrivateSearch: true }), undefined);

  const ownerAllList = board.list(run, { kinds: ["finding"] }, { kind: "paired-client", role: "owner", includePrivateSearch: true });
  assert.equal(ownerAllList.entries.length, 3);
  assert.equal(board.count(run, { kinds: ["finding"] }, { kind: "paired-client", role: "owner", includePrivateSearch: true }), 3);
  assert.ok(board.get(run, primaryFinding.envelope.requestId, { kind: "paired-client", role: "owner", includePrivateSearch: true }));

  const activeBefore = board.activeEntryIds(run, observer.revision, { kind: "feed-projector" });
  assert.equal(activeBefore.includes(primaryFinding.envelope.requestId), false);
  assert.equal(activeBefore.includes(challengerFinding.envelope.requestId), false);
  assert.equal(activeBefore.includes(observerFinding.envelope.requestId), true);

  const feedStore = new FeedStore(store);
  const feedHost = {
    manager: { list: async () => [], metaRevision: () => undefined, meta: () => ({ session: {} }) },
    cmux: undefined,
    permissions: { holder: () => "owner" },
    missionManagedSession: () => false,
    teams: {
      list: () => [{
        id: run.id,
        projectId: run.projectId,
        provider: run.provider,
        title: run.title,
        revision: run.revision,
        round: run.round,
        status: run.status,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        lastActivityAt: run.updatedAt,
        steering: [],
        waitReasons: [],
        members: run.members.map(m => ({
          memberId: m.memberId, role: m.role, sessionId: m.sessionId, status: m.status, title: m.title, startedAt: m.startedAt,
        })),
      }] as unknown as TeamView[],
      readRunForEntries: (id: string) => (id === run.id ? run : undefined),
      decisionQueueCandidates: () => [],
      decisionQueueSessionOrigin: () => undefined,
      promptOwner: () => "user",
    },
    missions: { list: () => [], decisionQueueCandidates: () => [] },
    goals: { decisionAnswerable: () => false, list: () => [] },
    blackboard: board,
  } as unknown as FeedHost;

  const projector = new FeedProjector(feedStore, feedHost);
  await projector.sync();
  const postsBefore = feedStore.recentPosts(50).map(post => post.body).join("\n");
  assert.equal(postsBefore.includes("observer-visible-finding"), true);
  assert.equal(postsBefore.includes(SEARCH_MARKERS.primary), false);
  assert.equal(postsBefore.includes(SEARCH_MARKERS.challenger), false);

  const visBefore = buildEntryVisibility(run, { kind: "feed-projector" }).visibilityGeneration;
  run.searches![0]!.state = "resolved";
  run.searches![0]!.winner = challenger.memberId;
  task.memberId = challenger.memberId;
  task.status = "integrated";
  task.commit = "e".repeat(40);
  const visAfter = buildEntryVisibility(run, { kind: "feed-projector" }).visibilityGeneration;
  assert.notEqual(visBefore, visAfter);

  await projector.sync();
  const postsAfter = feedStore.recentPosts(50).map(post => post.body).join("\n");
  assert.equal(postsAfter.includes(SEARCH_MARKERS.challenger), true);
  assert.equal(postsAfter.includes(SEARCH_MARKERS.primary), false);

  const suppressed: string[] = [];
  const collectSuppressed = (keys: readonly string[]) => suppressed.push(...keys);

  assert.equal(board.withdraw(run.id, observerFinding.envelope.requestId), "withdrawn");
  await projector.sync(undefined, undefined, collectSuppressed);
  const postsAfterWithdraw = feedStore.recentPosts(50).map(post => post.body).join("\n");
  assert.equal(postsAfterWithdraw.includes("observer-visible-finding"), false);
  assert.equal(suppressed.length, 2);
  assert.equal(suppressed.some(key => key.startsWith("update:")), true);
  assert.deepEqual(feedStore.auditInvariants(), []);

  const replacementEntry = memberEntryPostSchema.parse({
    kind: "finding",
    summary: "challenger-replacement-finding",
    taskId: task.id,
    supersedes: challengerFinding.envelope.requestId,
    paths: [],
    body: { items: [{ source: "test", observation: "replacement" }] },
  });
  const replacementBinding = { runId: challenger.runId, memberId: challenger.memberId, revision: challenger.revision };
  const replacementRec: MemberPostRecord = {
    seq: 2,
    at: AT,
    envelope: { op: "post", ...replacementBinding, requestId: memberEntryId(replacementBinding, replacementEntry), entry: replacementEntry },
  };
  assert.equal(board.ingest(run, challenger, [replacementRec], []).stored, 1);
  await projector.sync(undefined, undefined, collectSuppressed);
  const postsAfterSupersede = feedStore.recentPosts(50).map(post => post.body).join("\n");
  assert.equal(postsAfterSupersede.includes(SEARCH_MARKERS.challenger), false);
  assert.equal(postsAfterSupersede.includes("challenger-replacement-finding"), true);
  assert.equal(suppressed.length, 4);
  assert.deepEqual(feedStore.auditInvariants(), []);

  task.status = "running";
  await projector.sync(undefined, undefined, collectSuppressed);
  const postsAfterHidden = feedStore.recentPosts(50).map(post => post.body).join("\n");
  assert.equal(postsAfterHidden.includes("challenger-replacement-finding"), false);
  assert.equal(suppressed.length, 6);
  assert.deepEqual(feedStore.auditInvariants(), []);
});

test("listForMember applies private-author visibility before SQL LIMIT on runScan and taskScan", t => {
  const { store, board } = makeStore(t);
  const run: TeamRun = hostEntryRun();
  run.blackboard = { tools: true };
  for (const member of run.members) member.entryTools = true;
  const { primary, task } = addLiveSearch(run);
  primary.entryTools = true;
  const observer = run.members.find(member => member.memberId === hostEntryIds.implB)!;

  const hiddenBatch = Array.from({ length: 5 }, (_, idx) => ({
    ...findingPost(primary, `hidden-before-visible-${idx}`, task.id),
    seq: idx + 1,
  }));
  assert.equal(board.ingest(run, primary, hiddenBatch, []).stored, 5);
  const visibleBatch = Array.from({ length: 2 }, (_, idx) => ({
    ...findingPost(observer, `visible-after-hidden-${idx}`),
    seq: idx + 1,
  }));
  assert.equal(board.ingest(run, observer, visibleBatch, []).stored, 2);
  const visibleTaskId = randomUUID();
  store.write(tx => {
    tx.run(
      "INSERT INTO entries (entry_id, scope, run_id, mission_id, revision, at, kind, author, authority, author_member_id, "
      + "task_key, state, body_bytes, encrypted_head, encrypted_body) "
      + "VALUES (?, 'run', ?, NULL, ?, ?, 'finding', 'member', 'claim', ?, ?, 'active', 12, ?, ?)",
      visibleTaskId,
      run.id,
      observer.revision,
      AT,
      observer.memberId,
      tx.index("task", task.id),
      tx.seal("entries", `${visibleTaskId}:head`, { taskId: task.id, authorRole: "implementer", paths: [], summary: "visible-task-after-hidden" }),
      tx.seal("entries", `${visibleTaskId}:body`, { items: [{ source: "test", observation: "visible-task-after-hidden" }] }),
    );
  });

  const scope = memberScopeOf(run, observer, 0);
  const policy = buildEntryVisibility(run, { kind: "member", memberId: observer.memberId });
  const runPage = store.read(db => listForMember(db, scope, { kinds: ["finding"], limit: 10 }, 3, policy));
  assert.equal(runPage.heads.length, 3);
  assert.equal(runPage.more, false);
  assert.equal(runPage.heads.every(h => !h.summary.includes("hidden-before-visible")), true);

  const taskPolicy = buildEntryVisibility(run, { kind: "member", memberId: observer.memberId });
  const taskPage = store.read(db => listForMember(db, scope, { taskId: task.id, limit: 10 }, 3, taskPolicy));
  assert.deepEqual(taskPage.heads.map(h => h.entryId), [visibleTaskId]);
  assert.equal(taskPage.more, false);
});

test("FeedProjector retains sync cursor past 100 pages and never drops page 101", async t => {
  const { store } = makeStore(t);
  const feedStore = new FeedStore(store);
  const run = hostEntryRun();
  run.blackboard = { tools: true };
  const totalPages = 102;
  const seenRequests: { checkpoint?: string; cursor?: string }[] = [];
  const headFor = (pageNum: number) => ({
    entryId: randomUUID(),
    seq: pageNum,
    scope: "run" as const,
    runId: run.id,
    revision: run.revision,
    at: AT,
    kind: "finding" as const,
    author: "member" as const,
    authority: "claim" as const,
    paths: [],
    summary: `paged-entry-${pageNum}`,
    bodyBytes: 32,
    state: "active" as const,
  });
  const allHeads = Array.from({ length: totalPages }, (_, i) => headFor(i + 1));

  const mockHost = {
    manager: { list: async () => [], metaRevision: () => undefined, meta: () => ({ session: {} }) },
    cmux: undefined,
    permissions: { holder: () => "owner" },
    missionManagedSession: () => false,
    teams: {
      list: () => [{
        id: run.id, projectId: run.projectId, provider: run.provider, title: run.title,
        revision: run.revision, round: run.round, status: run.status,
        createdAt: run.createdAt, updatedAt: run.updatedAt, lastActivityAt: run.updatedAt,
        steering: [], waitReasons: [], members: [],
      }] as unknown as TeamView[],
      readRunForEntries: () => run,
      decisionQueueCandidates: () => [],
      decisionQueueSessionOrigin: () => undefined,
      promptOwner: () => "user",
    },
    missions: { list: () => [], decisionQueueCandidates: () => [] },
    goals: { decisionAnswerable: () => false, list: () => [] },
    blackboard: {
      list: () => ({ entries: [], cursor: 0, more: false }),
      get: () => undefined,
      activeEntryIds: () => allHeads.map(h => h.entryId),
      syncRun: (_run: TeamRun, req: { checkpoint?: string; cursor?: string }) => {
        seenRequests.push({ ...(req.checkpoint ? { checkpoint: req.checkpoint } : {}), ...(req.cursor ? { cursor: req.cursor } : {}) });
        if (req.checkpoint === "cp-final") {
          return {
            version: 1 as const, runId: run.id, headChangeSeq: totalPages, visibilityGeneration: "vis1:p",
            resync: { required: false as const }, changes: [], more: false, nextCursor: null, checkpoint: "cp-final",
          };
        }
        const pageNum = req.cursor ? Number(req.cursor.replace("cur-", "")) + 1 : 1;
        const head = allHeads[pageNum - 1]!;
        const more = pageNum < totalPages;
        return {
          version: 1 as const, runId: run.id, headChangeSeq: totalPages, visibilityGeneration: "vis1:p",
          resync: pageNum === 1 ? { required: true as const, reason: "initial" as const } : { required: false as const },
          changes: [{ type: "upsert" as const, entryId: head.entryId, changeSeq: pageNum, head }],
          more,
          nextCursor: more ? `cur-${pageNum}` : null,
          checkpoint: more ? null : "cp-final",
        };
      },
    },
  } as unknown as FeedHost;

  const projector = new FeedProjector(feedStore, mockHost);
  await projector.sync();
  assert.equal(seenRequests.length, 100);
  assert.equal(feedStore.recentPosts(200).some(p => p.body.includes("paged-entry-101")), false);

  await projector.sync();
  assert.equal(seenRequests[100]?.cursor, "cur-100");
  const allBodies = feedStore.recentPosts(200).map(p => p.body).join("\n");
  assert.equal(allBodies.includes("paged-entry-101"), true);
  assert.equal(allBodies.includes("paged-entry-102"), true);

  await projector.sync();
  assert.equal(seenRequests.at(-1)?.checkpoint, "cp-final");
});

test("FeedProjector reconciles pre-upgrade posts, older completed teams past 12, and derived update:<postId> posts", async t => {
  const { store, board } = makeStore(t);
  const feedStore = new FeedStore(store);

  const oldRun = hostEntryRun();
  oldRun.id = randomUUID();
  oldRun.status = "ready-for-review";
  oldRun.createdAt = "2026-12-01T00:00:00.000Z";
  oldRun.updatedAt = "2026-12-01T00:00:00.000Z";
  oldRun.blackboard = { tools: true };
  for (const m of oldRun.members) {
    m.runId = oldRun.id;
    m.entryTools = true;
  }
  oldRun.checks.push({
    command: { command: "npm", args: ["test"] },
    status: "passed",
    headCommit: oldRun.baseCommit,
    startedAt: "2026-12-01T00:00:00.000Z",
    finishedAt: "2026-12-01T00:01:00.000Z",
    exitCode: 0,
    output: "old-check-ok\n",
    revision: oldRun.revision,
    round: 0,
  });
  assert.equal(board.mirror(oldRun), true);
  const author = oldRun.members.find(m => m.memberId === hostEntryIds.implB)!;
  const oldFinding = findingPost(author, "pre-upgrade-older-team-finding");
  assert.equal(board.ingest(oldRun, author, [oldFinding], []).stored, 1);
  const checkHead = board.list(oldRun, { kinds: ["check"] }).entries[0]!;

  const toView = (run: TeamRun): TeamView => ({
    id: run.id, projectId: run.projectId, provider: run.provider, title: run.title,
    revision: run.revision, round: run.round, status: run.status,
    createdAt: run.createdAt, updatedAt: run.updatedAt, lastActivityAt: run.updatedAt,
    steering: [], waitReasons: [],
    members: run.members.map(m => ({
      memberId: m.memberId, sessionId: m.sessionId, role: m.role, title: m.title,
      revision: m.revision, status: m.status, provider: m.provider, startedAt: m.startedAt,
    })),
  } as unknown as TeamView);

  const runs = new Map<string, TeamRun>([[oldRun.id, oldRun]]);
  const teamViews: TeamView[] = [toView(oldRun)];
  const host = {
    manager: { list: async () => [], metaRevision: () => undefined, meta: () => ({ session: {} }) },
    cmux: undefined,
    permissions: { holder: () => "owner" },
    missionManagedSession: () => false,
    teams: {
      list: () => teamViews,
      readRunForEntries: (id: string) => runs.get(id),
      hasRecordFile: (id: string) => runs.has(id),
      decisionQueueCandidates: () => [],
      decisionQueueSessionOrigin: () => undefined,
      promptOwner: () => "user",
    },
    missions: { list: () => [], decisionQueueCandidates: () => [] },
    goals: { decisionAnswerable: () => false, list: () => [] },
    blackboard: board,
  } as unknown as FeedHost;

  const projector = new FeedProjector(feedStore, host);
  await projector.sync();

  const initialPosts = feedStore.recentPosts(50);
  const trackedKeys = feedStore.teamEntryKeys(oldRun.id);
  const findingPostRow = initialPosts.find(p => p.body.includes("pre-upgrade-older-team-finding"));
  const checkPostRow = trackedKeys[checkHead.entryId] ? feedStore.postBySourceKey(trackedKeys[checkHead.entryId]!) : undefined;
  assert.ok(findingPostRow);
  assert.ok(checkPostRow);

  const persona = feedStore.listProfiles().find(p => p.origin === "swarm-persona")!;
  const derivedUpdate = feedStore.createPost({
    authorId: persona.id,
    kind: "post",
    authority: "swarm-debate",
    stance: "support",
    body: `"pre-upgrade-older-team-finding" I agree. Worth checking.`,
    sourceKey: `update:${findingPostRow.id}`,
    linkedEntity: findingPostRow.linkedEntity,
  });
  const updateReply = feedStore.createPost({
    authorId: persona.id,
    kind: "reply",
    parentId: derivedUpdate.id,
    authority: "swarm-debate",
    stance: "challenge",
    body: "Follow-up on quoted finding.",
    linkedEntity: findingPostRow.linkedEntity,
  });
  assert.ok(feedStore.hasPost(derivedUpdate.id));
  assert.ok(feedStore.hasPost(updateReply.id));

  store.write(tx => {
    tx.run("DELETE FROM feed_meta WHERE meta_key=?", `team-entry-keys:${oldRun.id}`);
  });

  for (let i = 0; i < 13; i += 1) {
    const newer = hostEntryRun();
    newer.id = randomUUID();
    newer.status = "ready-for-review";
    const ts = new Date(Date.parse("2026-12-10T00:00:00.000Z") + i * 3600_000).toISOString();
    newer.createdAt = ts;
    newer.updatedAt = ts;
    for (const m of newer.members) m.runId = newer.id;
    runs.set(newer.id, newer);
    teamViews.push(toView(newer));
  }

  assert.equal(board.withdraw(oldRun.id, oldFinding.envelope.requestId), "withdrawn");
  assert.equal(board.withdraw(oldRun.id, checkHead.entryId), "withdrawn");

  const suppressed: string[] = [];
  await projector.sync(undefined, undefined, keys => suppressed.push(...keys));

  const remainingBodies = feedStore.recentPosts(100).map(p => p.body).join("\n");
  assert.equal(remainingBodies.includes("pre-upgrade-older-team-finding"), false);
  assert.equal(feedStore.hasPost(findingPostRow.id), false);
  assert.equal(feedStore.hasPost(checkPostRow.id), false);
  assert.equal(feedStore.hasPost(derivedUpdate.id), false);
  assert.equal(feedStore.hasPost(updateReply.id), false);
  assert.equal(suppressed.includes(`update:${findingPostRow.id}`), true);
  assert.equal(feedStore.recentPosts(100).some(p => p.linkedEntity?.id === oldRun.id && p.authority === "host-receipt"), true);
  assert.deepEqual(feedStore.auditInvariants(), []);

  const liveRun = hostEntryRun();
  liveRun.id = randomUUID();
  liveRun.blackboard = { tools: true };
  for (const m of liveRun.members) {
    m.runId = liveRun.id;
    m.entryTools = true;
  }
  const liveAuthor = liveRun.members.find(m => m.memberId === hostEntryIds.implB)!;
  const raceFinding = findingPost(liveAuthor, "in-flight-update-race-finding");
  assert.equal(board.ingest(liveRun, liveAuthor, [raceFinding], []).stored, 1);
  runs.set(liveRun.id, liveRun);
  teamViews.splice(0, teamViews.length, toView(liveRun));

  await projector.sync();
  const racePost = feedStore.recentPosts(50).find(p => p.body.includes("in-flight-update-race-finding"));
  assert.ok(racePost);

  const raceRunner: FeedAgentTurnRunner = {
    runtime: "reactor",
    async run() {
      assert.equal(board.withdraw(liveRun.id, raceFinding.envelope.requestId), "withdrawn");
      return { body: `"in-flight-update-race-finding" quoted after withdraw.`, stance: "support", likes: [], follows: [] };
    },
  };
  const engine = new FeedEngine({
    store: feedStore,
    projector,
    runner: raceRunner,
    halt: { check: () => ({ state: "clear" }) },
    fuse: { check: () => ({ state: "closed" }) },
    config: { feed: { enabled: true, speed: "normal" }, projects: [{ id: liveRun.projectId, name: "P", path: "/tmp" }] },
    host: host as unknown as Parameters<typeof FeedEngine>[0]["host"],
  });
  const debated = await engine.tick();
  assert.equal(debated.some(p => p.body.includes("in-flight-update-race-finding")), false);
  assert.equal(feedStore.postBySourceKey(`update:${racePost.id}`), undefined);
  assert.deepEqual(feedStore.auditInvariants(), []);
  await engine.stop();

  const retryRun = hostEntryRun();
  retryRun.id = randomUUID();
  retryRun.blackboard = { tools: true };
  for (const m of retryRun.members) {
    m.runId = retryRun.id;
    m.entryTools = true;
  }
  const retryAuthor = retryRun.members.find(m => m.memberId === hostEntryIds.implB)!;
  const retryFinding = findingPost(retryAuthor, "retry-after-unavailable-and-rollback");
  assert.equal(board.ingest(retryRun, retryAuthor, [retryFinding], []).stored, 1);
  runs.set(retryRun.id, retryRun);
  teamViews.splice(0, teamViews.length, toView(retryRun));

  await projector.sync();
  const retryPost = feedStore.recentPosts(50).find(p => p.body.includes("retry-after-unavailable-and-rollback"));
  assert.ok(retryPost);
  store.write(tx => {
    tx.run("DELETE FROM feed_meta WHERE meta_key=?", `team-entry-keys:${retryRun.id}`);
  });
  assert.equal(board.withdraw(retryRun.id, retryFinding.envelope.requestId), "withdrawn");

  let failUnavailable = true;
  const flakyHost = {
    ...host,
    blackboard: {
      list: board.list.bind(board),
      get: board.get.bind(board),
      syncRun: board.syncRun.bind(board),
      activeEntryIds: (...args: Parameters<Blackboard["activeEntryIds"]>) => {
        if (failUnavailable) throw new EvidenceError("unavailable", "temporarily unavailable");
        return board.activeEntryIds(...args);
      },
      allEntryIds: board.allEntryIds.bind(board),
    },
  } as unknown as FeedHost;
  const retryProjector = new FeedProjector(feedStore, flakyHost);
  await retryProjector.sync();
  assert.equal(feedStore.hasPost(retryPost.id), true);

  failUnavailable = false;
  const origRunAtomic = feedStore.runAtomic.bind(feedStore);
  let failCommit = true;
  feedStore.runAtomic = (<T>(fn: () => T): T => {
    if (failCommit) {
      failCommit = false;
      throw new Error("simulated feed rollback");
    }
    return origRunAtomic(fn);
  }) as typeof feedStore.runAtomic;
  await assert.rejects(() => retryProjector.sync(), /simulated feed rollback/);
  assert.equal(feedStore.hasPost(retryPost.id), true);

  feedStore.runAtomic = origRunAtomic;
  await retryProjector.sync();
  assert.equal(feedStore.hasPost(retryPost.id), false);
  assert.deepEqual(feedStore.auditInvariants(), []);
});
