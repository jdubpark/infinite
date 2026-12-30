import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { prepareOperation, validateOperationLookup, type OperationLookupResponse } from "@infinite/remote";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { removeFeedMaterial } from "../packages/host/src/feed-retention.js";
import { GoalService } from "../packages/host/src/goals.js";
import { OperationConflictError, OperationForbiddenError, OperationLookupIncompleteError, runWithOperationContext } from "../packages/host/src/operation-context.js";
import {
  canonicalReceiptAction,
  inspectSealedReceipt,
  lookupSealedEntityOperation,
  matchOrMigrateSealedReceipt,
  workerOperationIdentity,
  type SealedReceiptsMap,
} from "../packages/host/src/operation-receipt-helpers.js";
import { registerOperationRoutes } from "../packages/host/src/operation-routes.js";
import type { Config, Event, Role } from "../packages/host/src/types.js";
import { Journal, verifyJournalContinuity } from "../packages/host/src/vault.js";
import { listen } from "./remote-fixture.js";

test("H1/H2/H3/H4 operation routes enforce cross-target conflict, disconnect-safe locking, role vs subject errors, and 503 incomplete lookups", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-oc-hard-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const receipts = new OperationReceiptStore(store);
  const feed = new FeedStore(store);
  feed.useOperationReceipts(receipts);
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const deletedSessionId = randomUUID();
  let corruptDeleted = false;
  let archiveCalls = 0;
  let activeSlowCalls = 0;
  let maxConcurrentSlowCalls = 0;
  let slowEntered!: () => void;
  const slowEnteredPromise = new Promise<void>(resolve => { slowEntered = resolve; });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  let queuedHandlerEntered = false;

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.deviceId = String(req.get("x-test-device") ?? "owner-1");
    res.locals.role = String(req.get("x-test-role") ?? "owner");
    next();
  });
  const requireRole = (roles: Role[]) => (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!roles.includes(res.locals.role as Role)) return void res.status(403).json({ error: "forbidden" });
    next();
  };
  registerOperationRoutes(app, {
    teams: { lookupOperation: () => ({ found: false, operationId: "", target: { kind: "team", id: "" }, entityExists: false }) },
    goals: { lookupOperation: () => ({ found: false, operationId: "", target: { kind: "goal", id: "" }, entityExists: false }) },
    missions: { lookupOperation: () => ({ found: false, operationId: "", target: { kind: "mission", id: "" }, entityExists: false }) },
    manager: {
      meta: id => {
        if (id === deletedSessionId) throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return {
          session: { id, provider: "demo", projectId: "p1", title: "S", cwd: root, createdAt: new Date().toISOString() },
          fingerprint: "fp",
        };
      },
      events: (_id, after) => ({ events: [], cursor: after, more: false }),
      deletedReceipt: () => undefined,
      readDeletedReceipt: id => {
        if (id === deletedSessionId && corruptDeleted) {
          throw new OperationLookupIncompleteError("Corrupt deleted.sealed");
        }
        return undefined;
      },
    },
    receipts,
    evidence: store,
    requireRole,
  });

  app.post("/api/sessions/:id/archive", (req, res) => {
    archiveCalls += 1;
    res.json({ id: req.params.id, archivedAt: req.body.archived ? new Date().toISOString() : undefined });
  });

  app.post("/api/sessions/:id/stop", async (req, res) => {
    if (req.body.mode === "slow") {
      activeSlowCalls += 1;
      maxConcurrentSlowCalls = Math.max(maxConcurrentSlowCalls, activeSlowCalls);
      slowEntered();
      await slowGate;
      activeSlowCalls -= 1;
      return void res.json({ id: req.params.id, state: "delivered" });
    }
    if (req.body.mode === "queued-abort") {
      queuedHandlerEntered = true;
    }
    activeSlowCalls += 1;
    maxConcurrentSlowCalls = Math.max(maxConcurrentSlowCalls, activeSlowCalls);
    activeSlowCalls -= 1;
    res.json({ id: req.params.id, state: "delivered" });
  });

  const server = createServer(app);
  const url = await listen(server);
  try {
    const sharedOpId = randomUUID();
    const resA = await fetch(`${url}/api/sessions/${sessionA}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": sharedOpId, "x-test-device": "owner-1", "x-test-role": "owner" },
      body: JSON.stringify({ requestId: sharedOpId, archived: true }),
    });
    assert.equal(resA.status, 200);
    assert.equal(archiveCalls, 1);

    const resCrossTarget = await fetch(`${url}/api/sessions/${sessionB}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": sharedOpId, "x-test-device": "owner-1", "x-test-role": "owner" },
      body: JSON.stringify({ requestId: sharedOpId, archived: true }),
    });
    assert.equal(resCrossTarget.status, 409, "H1 reusing operationId on a different targetId must return 409 request-conflict");
    assert.equal(((await resCrossTarget.json()) as { code?: string }).code, "request-conflict");
    assert.equal(archiveCalls, 1, "H1 cross-target conflict must not invoke second handler");

    const resRoleMismatch = await fetch(`${url}/api/sessions/${sessionA}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": sharedOpId, "x-test-device": "ctrl-1", "x-test-role": "controller" },
      body: JSON.stringify({ requestId: sharedOpId, archived: true }),
    });
    assert.equal(resRoleMismatch.status, 403, "H3 different role must return 403");

    const resSubjectMismatch = await fetch(`${url}/api/sessions/${sessionA}/archive`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": sharedOpId, "x-test-device": "owner-2", "x-test-role": "owner" },
      body: JSON.stringify({ requestId: sharedOpId, archived: true }),
    });
    assert.equal(resSubjectMismatch.status, 409, "H3 different device with same role on mutation must return 409 request-conflict");

    const lookupRoleMismatch = await fetch(`${url}/api/operations/session/${sessionA}/${sharedOpId}`, {
      headers: { "x-test-device": "ctrl-1", "x-test-role": "controller" },
    });
    assert.equal(lookupRoleMismatch.status, 403, "H3 lookup with wrong role must return 403");

    const lookupSubjectMismatch = await fetch(`${url}/api/operations/session/${sessionA}/${sharedOpId}`, {
      headers: { "x-test-device": "owner-2", "x-test-role": "owner" },
    });
    assert.equal(lookupSubjectMismatch.status, 403, "H3 lookup from another device must return 403");

    const slowOpId = randomUUID();
    const slowController = new AbortController();
    const slowReq = fetch(`${url}/api/sessions/${sessionA}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": slowOpId },
      body: JSON.stringify({ requestId: slowOpId, mode: "slow" }),
      signal: slowController.signal,
    }).catch(() => undefined);
    await slowEnteredPromise;

    const queuedAbortController = new AbortController();
    const queuedAbortReq = fetch(`${url}/api/sessions/${sessionA}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": randomUUID() },
      body: JSON.stringify({ mode: "queued-abort" }),
      signal: queuedAbortController.signal,
    }).catch(() => undefined);
    await delay(30);

    slowController.abort();
    queuedAbortController.abort();
    await delay(30);

    const followUpOpId = randomUUID();
    const followUpReq = fetch(`${url}/api/sessions/${sessionA}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": followUpOpId },
      body: JSON.stringify({ requestId: followUpOpId, mode: "fast" }),
    });
    await delay(30);
    assert.equal(maxConcurrentSlowCalls, 1, "H2 client disconnect during active handler must NOT release lock early");

    releaseSlow();
    await Promise.all([slowReq, queuedAbortReq]);
    const followUpRes = await followUpReq;
    assert.equal(followUpRes.status, 200, "H2 follow-up request must proceed cleanly once slow handler completes");
    assert.equal(queuedHandlerEntered, false, "H2 queued request that disconnected before lock acquisition must not execute");
    assert.equal(maxConcurrentSlowCalls, 1);

    corruptDeleted = true;
    const corruptLookup = await fetch(`${url}/api/operations/session/${deletedSessionId}/${randomUUID()}`);
    assert.equal(corruptLookup.status, 503, "H4 corrupt deleted.sealed must return 503 operation-lookup-incomplete");
    assert.equal(((await corruptLookup.json()) as { code?: string }).code, "operation-lookup-incomplete");

    const feedPostOpId = randomUUID();
    const preparedPost = prepareOperation({
      operationId: feedPostOpId,
      action: "create-post",
      method: "POST",
      path: "/feed/posts",
      target: { kind: "feed-post", id: feedPostOpId },
      body: { requestId: feedPostOpId, body: "hello world" },
    });
    runWithOperationContext(
      {
        operationId: feedPostOpId,
        requestDigest: preparedPost.requestDigest,
        action: "create-post",
        target: preparedPost.target,
        subject: "owner-1",
        role: "owner",
      },
      () => {
        feed.completeRequest(feedPostOpId, { body: "hello world" }, () => ({ post: { id: "post-1" } }));
      },
    );
    const feedReceipt = receipts.lookup(preparedPost.target, feedPostOpId, preparedPost.requestDigest);
    assert.equal(feedReceipt.found, true, "B2 Feed completeRequest must atomically record operation_receipts in SQLite");
    if (feedReceipt.found) assert.equal(feedReceipt.digestMatches, true);

    const legacyFeedOpId = randomUUID();
    store.write(tx => {
      const reqHash = tx.index("feed-request", legacyFeedOpId);
      tx.run(
        "INSERT INTO feed_requests (request_id, fingerprint, created_at, sealed) VALUES (?, ?, ?, ?)",
        reqHash,
        "legacy-fp",
        new Date().toISOString(),
        tx.seal("feed_requests", reqHash, { response: { post: { id: "p-legacy" } } }),
      );
    });
    const legacyFeedLookup = await fetch(`${url}/api/operations/feed-post/${legacyFeedOpId}/${legacyFeedOpId}?digest=${"b".repeat(64)}`);
    assert.equal(legacyFeedLookup.status, 503, "B2 legacy feed_requests row without op identity must return 503");
    assert.equal(((await legacyFeedLookup.json()) as { code?: string }).code, "operation-lookup-incomplete");

    store.close();
    const closedStoreLookup = await fetch(`${url}/api/operations/session/${sessionA}/${sharedOpId}`);
    assert.equal(closedStoreLookup.status, 503, "H4 unavailable receipt store must return 503 operation-lookup-incomplete");
    assert.equal(((await closedStoreLookup.json()) as { code?: string }).code, "operation-lookup-incomplete");
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("B3 failed GoalService persistence leaves zero phantom receipts and M1/M2 legacy sealed receipts migrate cleanly with canonical answer action", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-oc-b3m1-"));
  const stateDir = join(root, "state");
  const goalsDir = join(stateDir, "goals");
  mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);

  const config = {
    stateDir,
    projects: [{
      id: "p1",
      name: "P1",
      path: root,
      team: { checks: [{ id: "c1", label: "check", command: "true" }] },
    }],
    teams: {
      lineup: {
        coordinator: { provider: "demo", tier: "strong" },
        reviewer: { provider: "demo", tier: "strong" },
        workers: [{ provider: "demo", tier: "light" }],
      },
    },
  } as unknown as Config;

  const mockTeams = {
    useGoalRecords() {},
    get() { throw new Error("not-used"); },
    goalIdOf() { return undefined; },
  } as never;

  const goals = new GoalService(config, key, mockTeams);
  try {
    const goalId = randomUUID();
    const blockingTarget = join(goalsDir, `${goalId}.sealed`);
    mkdirSync(blockingTarget);
    await assert.rejects(
      goals.create({
        requestId: goalId,
        projectId: "p1",
        title: "Fail save",
        objective: "Verify B3 persistence ordering",
        successCriteria: "Checks pass",
        maxMinutes: 30,
      }),
    );
    rmdirSync(blockingTarget);
    const lookupAfterFail = goals.lookupOperation(goalId, goalId);
    assert.equal(lookupAfterFail.found, false, "B3 failed GoalService.create save must not expose phantom receipt");
    assert.equal(lookupAfterFail.entityExists, false, "B3 failed GoalService.create save must not retain entity in records");

    await goals.create({
      requestId: goalId,
      projectId: "p1",
      title: "Saved goal",
      objective: "Verify B3 steer rollback",
      successCriteria: "Checks pass",
      maxMinutes: 30,
    });
    const steerOpId = randomUUID();
    rmSync(goalsDir, { recursive: true, force: true });
    writeFileSync(goalsDir, "block-not-a-dir");
    await assert.rejects(
      goals.steer(goalId, { requestId: steerOpId, revision: 1, text: "unpersisted steer" }),
    );
    rmSync(goalsDir, { force: true });
    mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
    const steerLookup = goals.lookupOperation(goalId, steerOpId);
    assert.equal(steerLookup.found, false, "B3 failed GoalService.steer save must not leave uncommitted receipt in memory");
    assert.equal(goals.get(goalId).revision, 1, "B3 failed GoalService.steer save must preserve prior revision");
  } finally {
    goals.close();
    rmSync(root, { recursive: true, force: true });
  }

  const receipts: SealedReceiptsMap = {};
  const legacyOpId = randomUUID();
  const decId = randomUUID();
  const domainFp = "domain-fp-legacy-123";
  receipts[legacyOpId] = domainFp;

  const wireDigest = "a".repeat(64);
  const preMigrateInspect = inspectSealedReceipt(receipts, legacyOpId, wireDigest, undefined, undefined, "owner-1", "owner", "mutation");
  assert.equal(preMigrateInspect.found, true);
  if (preMigrateInspect.found) {
    assert.equal(preMigrateInspect.hasRequestDigest, false, "M1 legacy string receipt reports hasRequestDigest:false");
  }

  const migrated = runWithOperationContext(
    {
      operationId: legacyOpId,
      requestDigest: wireDigest,
      action: "answer",
      target: { kind: "team", id: randomUUID(), subresourceId: decId },
      subject: "owner-1",
      role: "owner",
    },
    () => matchOrMigrateSealedReceipt(receipts, legacyOpId, domainFp, `answer:${decId}`, 2, "conflict"),
  );
  assert.equal(migrated, true, "M1 legacy string receipt matching domain fingerprint must replay and migrate");
  const afterMigrate = inspectSealedReceipt(receipts, legacyOpId, wireDigest, undefined, undefined, "owner-1", "owner", "lookup");
  assert.equal(afterMigrate.found, true);
  if (afterMigrate.found) {
    assert.equal(afterMigrate.hasRequestDigest, true, "M1 migrated receipt now carries wire requestDigest");
    assert.equal(afterMigrate.digestMatches, true);
    assert.equal(afterMigrate.action, "answer", "M2 migrated answer receipt stores canonical action 'answer'");
    assert.equal(afterMigrate.subresourceId, decId, "M2 migrated answer receipt preserves decision subresourceId");
  }
  assert.deepEqual(
    canonicalReceiptAction(`answer:${decId}`),
    { action: "answer", subresourceId: decId },
    "M2 canonicalReceiptAction normalizes answer:<uuid>",
  );

  const entityId = randomUUID();
  assert.throws(
    () => lookupSealedEntityOperation({
      targetKind: "team",
      targetId: entityId,
      operationId: legacyOpId,
      expectedDigest: wireDigest,
      callerSubject: "ctrl-1",
      callerRole: "controller",
      mode: "lookup",
      record: { id: entityId, revision: 2, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), receipts },
    }),
    error => error instanceof OperationForbiddenError && error.status === 403,
    "H3 sealed lookup enforces 403 on role mismatch",
  );

  assert.throws(
    () => lookupSealedEntityOperation({
      targetKind: "team",
      targetId: entityId,
      operationId: legacyOpId,
      expectedDigest: wireDigest,
      callerSubject: "owner-2",
      callerRole: "owner",
      mode: "mutation",
      record: { id: entityId, revision: 2, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), receipts },
    }),
    error => error instanceof OperationConflictError && error.status === 409,
    "H3 sealed mutation enforces 409 on cross-device subject mismatch",
  );
});

test("Round 4 hardening: SQLite-miss session ownership, UUID case normalization, cross-target domain fallback, goal waiting rollback & pending extension, journal continuity, answerResult, and Feed deletion redaction", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-oc-r4-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const receipts = new OperationReceiptStore(store);
  const feed = new FeedStore(store);
  feed.useOperationReceipts(receipts);
  const sessionA = randomUUID();
  const teamA = randomUUID();
  const teamB = randomUUID();
  const eventsDir = join(root, "sessions", sessionA, "events");
  mkdirSync(eventsDir, { recursive: true });
  const vaultKey = randomBytes(32);
  const journal = new Journal(eventsDir, vaultKey, sessionA);
  const sessionEvents: Event[] = [];
  const workerSeenRequestIds: string[] = [];
  const domainOwnedOps = new Map<string, { kind: "team"; id: string }>();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.deviceId = String(req.get("x-test-device") ?? "owner-1");
    res.locals.role = String(req.get("x-test-role") ?? "owner");
    next();
  });
  const requireRole = (roles: Role[]) => (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!roles.includes(res.locals.role as Role)) return void res.status(403).json({ error: "forbidden" });
    next();
  };
  registerOperationRoutes(app, {
    teams: {
      lookupOperation: () => ({ found: false, operationId: "", target: { kind: "team", id: "" }, entityExists: true }),
      findOperationTarget: opId => domainOwnedOps.get(opId.toLowerCase()),
    },
    goals: { lookupOperation: () => ({ found: false, operationId: "", target: { kind: "goal", id: "" }, entityExists: false }) },
    missions: { lookupOperation: () => ({ found: false, operationId: "", target: { kind: "mission", id: "" }, entityExists: false }) },
    manager: {
      meta: id => ({
        session: { id, provider: "demo", projectId: "p1", title: "S", cwd: root, createdAt: new Date().toISOString() },
        fingerprint: "fp",
      }),
      events: (_id, after) => {
        const filtered = sessionEvents.filter(ev => ev.seq > after);
        return { events: filtered, cursor: filtered.length ? filtered[filtered.length - 1]!.seq : after, more: false };
      },
      verifyJournal: () => verifyJournalContinuity(eventsDir),
      deletedReceipt: () => undefined,
      readDeletedReceipt: () => undefined,
    },
    receipts,
    evidence: store,
    requireRole,
  });
  app.post("/api/sessions/:id/input", (req, res) => {
    const reqId = String(req.body.requestId);
    workerSeenRequestIds.push(reqId);
    const identity = workerOperationIdentity();
    const ev1 = { seq: sessionEvents.length + 1, at: new Date().toISOString(), type: "input-intent" as const, data: { op: "input", requestId: reqId, ...(identity.operationIdentity ? { operationIdentity: identity.operationIdentity } : {}) } };
    const ev2 = { seq: sessionEvents.length + 2, at: new Date().toISOString(), type: "input-result" as const, data: { requestId: reqId, state: "delivered" } };
    sessionEvents.push(ev1, ev2);
    res.json({ requestId: reqId, state: "delivered", seq: ev2.seq });
  });
  app.post("/api/sessions/:id/answer", (req, res) => {
    const reqId = String(req.body.requestId);
    const identity = workerOperationIdentity();
    const ev1 = { seq: sessionEvents.length + 1, at: new Date().toISOString(), type: "input-intent" as const, data: { op: "answer", requestId: reqId, ...(identity.operationIdentity ? { operationIdentity: identity.operationIdentity } : {}) } };
    const ev2 = { seq: sessionEvents.length + 2, at: new Date().toISOString(), type: "input-result" as const, data: { requestId: reqId, state: "delivered", result: "still-open" } };
    sessionEvents.push(ev1, ev2);
    res.json({ requestId: reqId, state: "delivered", seq: ev2.seq, result: "still-open" });
  });
  let teamSteerCalls = 0;
  app.post("/api/teams/:id/steer", (req, res) => {
    teamSteerCalls += 1;
    res.json({ id: req.params.id, revision: 2 });
  });
  let feedPostHandlerCalls = 0;
  app.post("/api/feed/posts", (req, res) => {
    feedPostHandlerCalls += 1;
    const reqId = String(req.body.requestId);
    const out = feed.completeRequest(reqId, req.body, () => ({ post: { id: "post-linked-1", linkedEntity: { kind: "session", id: sessionA } } }));
    if ((out as { removed?: boolean }).removed) return void res.status(410).json({ code: "feed-removed", error: "deleted" });
    res.json(out);
  });

  const server = createServer(app);
  const url = await listen(server);
  try {
    const mixedOpId = randomUUID().toUpperCase();
    const res1 = await fetch(`${url}/api/sessions/${sessionA}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": mixedOpId, "x-test-device": "owner-1", "x-test-role": "owner" },
      body: JSON.stringify({ requestId: mixedOpId, text: "hello" }),
    });
    assert.equal(res1.status, 200);
    assert.equal(workerSeenRequestIds[0], mixedOpId.toLowerCase(), "OC-1 middleware must canonicalize body.requestId to lowercase before dispatch");

    store.write(tx => { tx.run("DELETE FROM operation_receipts"); });
    const countBeforeForeign = workerSeenRequestIds.length;
    const resForeignDev = await fetch(`${url}/api/sessions/${sessionA}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": mixedOpId.toLowerCase(), "x-test-device": "owner-2", "x-test-role": "owner" },
      body: JSON.stringify({ requestId: mixedOpId.toLowerCase(), text: "hello" }),
    });
    assert.equal(resForeignDev.status, 409, "B2/H3 SQLite miss must reject foreign device via journal identity before worker dispatch");
    assert.equal(workerSeenRequestIds.length, countBeforeForeign);

    const resForeignRole = await fetch(`${url}/api/sessions/${sessionA}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": mixedOpId.toLowerCase(), "x-test-device": "ctrl-1", "x-test-role": "controller" },
      body: JSON.stringify({ requestId: mixedOpId.toLowerCase(), text: "hello" }),
    });
    assert.equal(resForeignRole.status, 403, "B2/H3 SQLite miss must reject mismatched role before worker dispatch");
    assert.equal(workerSeenRequestIds.length, countBeforeForeign);

    const ansOpId = randomUUID();
    const preparedAns = prepareOperation({
      operationId: ansOpId,
      action: "answer",
      method: "POST",
      path: `/sessions/${sessionA}/answer`,
      target: { kind: "session", id: sessionA },
      body: { requestId: ansOpId, promptId: 1, option: 0 },
    });
    const ansRes = await fetch(`${url}/api${preparedAns.path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": ansOpId, "x-test-device": "owner-1", "x-test-role": "owner" },
      body: preparedAns.frozenBodyJson,
    });
    assert.equal(ansRes.status, 200);
    const ansLookupRes = await fetch(`${url}/api/operations/session/${sessionA}/${ansOpId}?digest=${preparedAns.requestDigest}`, {
      headers: { "x-test-device": "owner-1", "x-test-role": "owner" },
    });
    assert.equal(ansLookupRes.status, 200);
    const ansLookupBody = await ansLookupRes.json() as OperationLookupResponse;
    const validatedAns = validateOperationLookup(preparedAns, ansLookupBody);
    assert.equal(validatedAns.ok, true);
    if (validatedAns.ok && validatedAns.lookup.found) {
      assert.equal(validatedAns.lookup.answerResult, "still-open", "B4 lookup must preserve still-open answerResult");
    }

    const domainOpId = randomUUID();
    domainOwnedOps.set(domainOpId, { kind: "team", id: teamA });
    const crossTargetDomain = await fetch(`${url}/api/teams/${teamB}/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": domainOpId },
      body: JSON.stringify({ requestId: domainOpId, text: "cross-target" }),
    });
    assert.equal(crossTargetDomain.status, 409, "H1 domain owner index must reject cross-target reuse after SQLite miss");
    assert.equal(teamSteerCalls, 0);

    const feedOpId = randomUUID();
    const feedRes1 = await fetch(`${url}/api/feed/posts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": feedOpId },
      body: JSON.stringify({ requestId: feedOpId, body: "linked post" }),
    });
    assert.equal(feedRes1.status, 200);
    assert.equal(receipts.lookup({ kind: "feed-post", id: feedOpId }, feedOpId).found, true);
    store.write(tx => { removeFeedMaterial(tx, { sessions: new Set([sessionA]) }); });
    assert.equal(receipts.lookup({ kind: "feed-post", id: feedOpId }, feedOpId).found, false, "Feed deletion redaction must remove duplicate SQLite operation_receipts row");
    const feedLookupAfterDelete = await fetch(`${url}/api/operations/feed-post/${feedOpId}/${feedOpId}`);
    assert.equal(feedLookupAfterDelete.status, 200);
    const feedLookupBody = await feedLookupAfterDelete.json() as { found: boolean; entityDeleted?: boolean };
    assert.equal(feedLookupBody.found, false);
    assert.equal(feedLookupBody.entityDeleted, true);
    assert.equal(feedPostHandlerCalls, 1);

    journal.append("input-intent", { requestId: randomUUID() });
    writeFileSync(join(eventsDir, "0000000001.journal"), "");
    rmSync(join(eventsDir, "0000000000.journal"));
    const gapLookup = await fetch(`${url}/api/operations/session/${sessionA}/${randomUUID()}`);
    assert.equal(gapLookup.status, 503, "H4 missing earlier journal segment must return 503 operation-lookup-incomplete");
    assert.equal(((await gapLookup.json()) as { code?: string }).code, "operation-lookup-incomplete");

    const goalsStateDir = join(root, "goals-state");
    const goalsDir = join(goalsStateDir, "goals");
    mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
    const goalCfg = {
      stateDir: goalsStateDir,
      projects: [{ id: "p1", name: "P1", path: root, team: { checks: [{ id: "c1", label: "check", command: "true" }] } }],
      teams: { lineup: { coordinator: { provider: "demo", tier: "strong" }, reviewer: { provider: "demo", tier: "strong" }, workers: [{ provider: "demo", tier: "light" }] } },
    } as unknown as Config;
    const goalSvc = new GoalService(goalCfg, vaultKey, {
      useGoalRecords() {},
      get() { throw new Error("unused"); },
      goalIdOf() { return undefined; },
      goalExtension() { return undefined; },
      async extendGoalTime() { throw new Error("transient-team-error"); },
    } as never);
    try {
      const gId = randomUUID();
      await goalSvc.create({ requestId: gId, projectId: "p1", title: "Waiting", objective: "B3 pause", successCriteria: "ok", maxMinutes: 30 });
      const internalRecords = (goalSvc as unknown as { records: Map<string, { control?: { action: string; teamId: string; waiting?: true }; goal: { events: unknown[] }; extensionIntent?: { requestId: string; fingerprint: string; revision: number; minutes: number; requestDigest?: string; subject?: string; role?: string } }> }).records;
      const rec = internalRecords.get(gId)!;
      rec.control = { action: "steer", teamId: teamA, waiting: true };
      const eventsBeforePause = rec.goal.events.length;
      rmSync(goalsDir, { recursive: true, force: true });
      writeFileSync(goalsDir, "block-not-a-dir");
      await assert.rejects(goalSvc.pause(gId, { requestId: randomUUID(), revision: 1 }));
      rmSync(goalsDir, { force: true });
      mkdirSync(goalsDir, { recursive: true, mode: 0o700 });
      assert.equal(rec.control?.waiting, true, "B3 failed pause save must preserve waiting control in memory");
      assert.equal(rec.goal.events.length, eventsBeforePause, "B3 failed pause save must not append supersede event");

      const extOpId = randomUUID();
      const extDigest = "c".repeat(64);
      rec.extensionIntent = { requestId: extOpId, fingerprint: "fp-ext", revision: 1, minutes: 15, requestDigest: extDigest, subject: "owner-1", role: "owner" };
      const extLookup = goalSvc.lookupOperation(gId, extOpId, extDigest, "owner-1", "owner", "lookup");
      assert.equal(extLookup.found, true, "H3 pending extensionIntent must appear in lookupOperation");
      if (extLookup.found) assert.equal(extLookup.state, "intent-pending");
      assert.throws(
        () => goalSvc.lookupOperation(gId, extOpId, extDigest, "owner-2", "owner", "lookup"),
        error => error instanceof OperationForbiddenError && error.status === 403,
        "H3 pending extensionIntent lookup must reject another device",
      );
      await assert.rejects(
        () => runWithOperationContext(
          { operationId: extOpId, requestDigest: extDigest, action: "extend", target: { kind: "goal", id: gId }, subject: "owner-2", role: "owner" },
          () => goalSvc.extend(gId, { requestId: extOpId, revision: 1, minutes: 15 }),
        ),
        error => error instanceof OperationConflictError && error.status === 409 || (error as { code?: string }).code === "goal-extension-pending",
      );
    } finally {
      goalSvc.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
