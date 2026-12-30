import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { initialAttention } from "@infinite/attention";
import {
  classifyOperationFailure,
  OperationReconciler,
  prepareOperation,
  validateOperationLookup,
  validateOperationResponse,
  type OperationDisposition,
  type OperationLookupResponse,
  type OperationReconciliationEvent,
} from "@infinite/remote";
import { hashToken } from "../packages/host/src/config.js";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { OperationConflictError, OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { inspectSealedReceipt, putSealedReceipt, workerOperationIdentity, type SealedReceiptsMap } from "../packages/host/src/operation-receipt-helpers.js";
import { registerOperationRoutes } from "../packages/host/src/operation-routes.js";
import { createApp } from "../packages/host/src/server.js";
import type { Config, Event, Role } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { loadMutatedModule } from "./helpers/red-mutant.js";
import { listen } from "./remote-fixture.js";

function createPrng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    },
    int(maxExclusive: number): number {
      return Math.floor(this.next() * maxExclusive);
    },
  };
}

const ALLOWED_TRANSITIONS = new Set([
  "Prepared->InFlight",
  "InFlight->Settled",
  "InFlight->FailedNoEffect",
  "InFlight->Reconciling",
  "Reconciling->Settled",
  "Reconciling->Replayable",
  "Reconciling->Superseded",
  "Reconciling->HeldUncertain",
  "Replayable->InFlight",
  "HeldUncertain->Reconciling",
]);

function assertOC1ConflictOnMutatedPayload(
  attempt: () => unknown,
  label: string,
): void {
  assert.throws(
    attempt,
    error => error instanceof OperationConflictError && error.status === 409 && error.code === "request-conflict",
    `OC-1 mutated payload under existing operationId must throw 409 request-conflict (${label})`,
  );
}

function assertOC2RejectsForeignCorrelation<T>(disposition: OperationDisposition<T>, label: string): void {
  assert.equal(disposition.status, "indeterminate", `OC-2 foreign response must not succeed (${label})`);
  assert.equal(disposition.code, "malformed-correlation", `OC-2 expected malformed-correlation (${label})`);
}

function assertOC3ForbidsBlindReplay(reconciler: OperationReconciler<unknown>, label: string): void {
  assert.throws(
    () => reconciler.beginDispatch(),
    /ForbiddenTransition/,
    `OC-3 blind replay must throw ForbiddenTransition (${label})`,
  );
}

test("seeded operation correlation simulator verifies OC-1..OC-3 under faults, replays, conflicts, and revision races", { timeout: 60000 }, async () => {
  const seed = Number(process.env.SIM_SEED ?? 0x51a70003);
  console.log(`[operation-correlation-sim] seed=${seed}`);
  const rng = createPrng(seed);

  const root = mkdtempSync(join(tmpdir(), "inf-oc-sim-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const receipts = new OperationReceiptStore(store);

  const entities = new Map<string, { revision: number; mutations: number; sealedReceipts: SealedReceiptsMap }>();
  const entityIds = Array.from({ length: 6 }, () => randomUUID());
  for (const id of entityIds) entities.set(id, { revision: 1, mutations: 0, sealedReceipts: {} });

  try {
    for (let step = 0; step < 80; step += 1) {
      const targetId = entityIds[rng.int(entityIds.length)]!;
      const entity = entities.get(targetId)!;
      const expectedRevision = entity.revision;
      const opId = randomUUID();
      const text = `steer-${step}-${rng.int(1000)}`;
      const prepared = prepareOperation({
        operationId: opId.toUpperCase(),
        action: "steer",
        method: "POST",
        path: `/teams/${targetId}/steer`,
        target: { kind: "team", id: targetId },
        body: { requestId: opId.toUpperCase(), revision: expectedRevision, text },
      });
      assert.equal(prepared.operationId, opId.toLowerCase());

      const trace: OperationReconciliationEvent[] = [];
      const reconciler = new OperationReconciler<{ id: string; revision: number }>(prepared, {
        expectedRevision,
        observer: event => {
          assert.ok(
            ALLOWED_TRANSITIONS.has(`${event.from}->${event.to}`),
            `OC-3 forbidden transition ${event.from}->${event.to}`,
          );
          trace.push(event);
        },
      });

      const fault = rng.int(7);
      const executeServer = (bodyJson: string, operationId: string, requestDigest: string) => {
        const parsed = JSON.parse(bodyJson) as { revision: number; text: string };
        return store.write(tx => {
          const existing = receipts.lookup({ kind: "team", id: targetId }, operationId, requestDigest);
          if (existing.found) {
            return receipts.recordInTx(tx, {
              scope: { kind: "team", id: targetId },
              operationId,
              requestDigest,
              action: prepared.action,
              response: existing.response,
            });
          }
          if (parsed.revision !== entity.revision) {
            throw Object.assign(new Error("Stale revision"), { status: 409, code: "stale-team-revision" });
          }
          entity.revision += 1;
          entity.mutations += 1;
          putSealedReceipt(entity.sealedReceipts, operationId, {
            digest: requestDigest,
            requestDigest,
            action: prepared.action,
            revision: entity.revision,
            at: new Date().toISOString(),
          });
          return receipts.recordInTx(tx, {
            scope: { kind: "team", id: targetId },
            operationId,
            requestDigest,
            action: prepared.action,
            entityRevision: entity.revision,
            response: {
              id: targetId,
              revision: entity.revision,
              correlation: {
                operationId,
                action: prepared.action,
                target: prepared.target,
                replayed: false,
              },
            },
          });
        });
      };

      const lookupServer = (): OperationLookupResponse => {
        const found = receipts.lookup({ kind: "team", id: targetId }, prepared.operationId, prepared.requestDigest);
        if (found.found) {
          return {
            found: true,
            operationId: found.operationId,
            digestMatches: found.digestMatches,
            state: "applied",
            action: found.action,
            target: found.target,
            entityRevision: found.entityRevision,
            recordedAt: found.recordedAt,
          };
        }
        return {
          found: false,
          operationId: prepared.operationId,
          target: prepared.target,
          entityExists: true,
          currentEntityRevision: entity.revision,
        };
      };

      const mutationsBefore = entity.mutations;
      const bodyJson = reconciler.beginDispatch();

      if (fault === 0) {
        const res = executeServer(bodyJson, prepared.operationId, prepared.requestDigest);
        const disp = validateOperationResponse(prepared, res.response);
        assert.equal(disp.status, "succeeded");
        reconciler.recordResponse(disp);
        assert.equal(reconciler.state, "Settled");
        assert.equal(entity.mutations, mutationsBefore + 1);

        const replay = executeServer(bodyJson, prepared.operationId, prepared.requestDigest);
        assert.equal(replay.replayed, true, "OC-1 replay must return replayed:true");
        assert.equal(entity.mutations, mutationsBefore + 1, "OC-1 replay must execute mutation at most once");

        const altered = prepareOperation({
          operationId: prepared.operationId,
          action: "steer",
          method: "POST",
          path: `/teams/${targetId}/steer`,
          target: { kind: "team", id: targetId },
          body: { requestId: prepared.operationId, revision: expectedRevision, text: `${text}-mutated` },
        });
        assertOC1ConflictOnMutatedPayload(
          () => executeServer(altered.frozenBodyJson, altered.operationId, altered.requestDigest),
          `step-${step}`,
        );
        assert.equal(entity.mutations, mutationsBefore + 1, "OC-1 conflict must not mutate entity");
      } else if (fault === 1) {
        const disp = classifyOperationFailure(0, "delivery-unknown", "disconnected before forward");
        assert.equal(disp.status, "indeterminate");
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
        assertOC3ForbidsBlindReplay(reconciler, `step-${step}-reconciling`);

        const nextState = reconciler.applyReconciliation(lookupServer());
        assert.equal(nextState, "Replayable");
        const replayBody = reconciler.beginDispatch();
        assert.equal(replayBody, prepared.frozenBodyJson);
        const res = executeServer(replayBody, prepared.operationId, prepared.requestDigest);
        reconciler.recordResponse(validateOperationResponse(prepared, res.response));
        assert.equal(reconciler.state, "Settled");
        assert.equal(entity.mutations, mutationsBefore + 1);
      } else if (fault === 2) {
        executeServer(bodyJson, prepared.operationId, prepared.requestDigest);
        const disp = classifyOperationFailure(502, "delivery-unknown", "dropped after commit");
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
        assert.equal(reconciler.applyReconciliation(lookupServer()), "Settled");
        assert.equal(reconciler.dispatchCount, 1, "OC-3 must not resend when reconciliation finds applied");
        assert.equal(entity.mutations, mutationsBefore + 1);
      } else if (fault === 3) {
        executeServer(bodyJson, prepared.operationId, prepared.requestDigest);
        const disp = classifyOperationFailure(413, "response-too-large", "response > 4MiB");
        assert.equal(disp.status, "indeterminate");
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
        assert.equal(reconciler.applyReconciliation(lookupServer()), "Settled");
        assert.equal(reconciler.dispatchCount, 1, "OC-3 413 response-too-large settles without replay");
      } else if (fault === 4) {
        const foreignId = entityIds.find(id => id !== targetId)!;
        const swapped = {
          id: foreignId,
          revision: expectedRevision + 1,
          correlation: {
            operationId: prepared.operationId,
            action: prepared.action,
            target: { kind: "team" as const, id: foreignId },
            replayed: false,
          },
        };
        const disp = validateOperationResponse(prepared, swapped);
        assertOC2RejectsForeignCorrelation(disp, `step-${step}`);
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
      } else if (fault === 5) {
        const disp = classifyOperationFailure(0, "disconnected", "ws drop before commit");
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
        entity.revision += 1;
        assert.equal(reconciler.applyReconciliation(lookupServer()), "Superseded", "OC-3 revision advance must supersede");
        assertOC3ForbidsBlindReplay(reconciler, `step-${step}-superseded`);
      } else {
        const disp = classifyOperationFailure(503, "outcome-unknown", "mid-operation error");
        assert.equal(reconciler.recordResponse(disp), "Reconciling");
        assert.equal(reconciler.applyReconciliation({
          found: true,
          operationId: prepared.operationId,
          digestMatches: true,
          state: "intent-pending",
          action: prepared.action,
          target: prepared.target,
          recordedAt: new Date().toISOString(),
        }), "HeldUncertain");
        assertOC3ForbidsBlindReplay(reconciler, `step-${step}-held-uncertain`);
      }

      const sealed = inspectSealedReceipt(entity.sealedReceipts, prepared.operationId, prepared.requestDigest);
      if (entity.mutations > mutationsBefore) {
        assert.equal(sealed.found, true);
        if (sealed.found) assert.equal(sealed.digestMatches, true);
      }
    }
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("B1/H1/B3 real HTTP archive A -> unarchive B -> replay A does not re-archive, rejects altered payload and cross-subject reuse, and survives host restart", { timeout: 60000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inf-oc-http-")));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const key = randomBytes(32);
  const keyFile = join(root, "key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  const owner1Token = randomBytes(32).toString("base64url");
  const owner2Token = randomBytes(32).toString("base64url");
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const config: Config = {
    port: 0,
    origin: "http://127.0.0.1",
    keyFile,
    stateDir,
    runDir,
    environment: "local",
    enableDemo: true,
    maxSessions: 24,
    machine: { id: randomUUID(), label: "Op correlation test host" },
    agents: { demo: { command: process.execPath, args: [] } },
    projects: [{ id: "rehearsal", name: "Rehearsal", path: workspace }],
    tokens: [
      { id: "owner-1", label: "owner-1", role: "owner", hash: hashToken(owner1Token) },
      { id: "owner-2", label: "owner-2", role: "owner", hash: hashToken(owner2Token) },
    ],
  };

  const sessionId = randomUUID();
  const sessionDir = join(stateDir, "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const nowIso = new Date().toISOString();
  writeSealed(join(sessionDir, "meta.sealed"), key, `${sessionId}:meta`, {
    session: {
      id: sessionId,
      provider: "demo",
      projectId: "rehearsal",
      title: "Archived fixture",
      cwd: workspace,
      createdAt: nowIso,
      status: "exited",
      contextVersion: 0,
      context: "",
      initialPrompt: "fixture",
    },
    fingerprint: "fixture-fingerprint",
  });
  writeSealed(join(sessionDir, "status.sealed"), key, `${sessionId}:status`, {
    status: "exited",
    seq: 1,
    screen: "",
    attention: initialAttention(nowIso, false),
  });

  const startHost = async () => {
    const app = createApp(config, key);
    await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
    const port = (app.server.address() as { port: number }).port;
    config.port = port;
    const origin = `http://127.0.0.1:${port}`;
    return {
      app,
      origin,
      async stop() {
        const closing = app.closeConnections();
        await new Promise<void>(resolve => app.server.close(() => resolve()));
        await closing;
        await app.missions.idle();
        await app.teams.idle();
      },
    };
  };

  const call = async (origin: string, token: string, path: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const response = await fetch(`${origin}/api${path}`, {
      method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(init?.headers ?? {}),
      },
      ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };

  let host = await startHost();
  try {
    const opAId = randomUUID();
    const preparedA = prepareOperation({
      operationId: opAId,
      action: "archive",
      method: "POST",
      path: `/sessions/${sessionId}/archive`,
      target: { kind: "session", id: sessionId },
      body: { requestId: opAId, archived: true },
    });
    const resA = await call(host.origin, owner1Token, preparedA.path, {
      method: "POST",
      headers: { "X-Infinite-Operation-Id": preparedA.operationId },
      body: JSON.parse(preparedA.frozenBodyJson),
    });
    assert.equal(resA.status, 200, JSON.stringify(resA.body));
    const dispA = validateOperationResponse(preparedA, resA.body);
    assert.equal(dispA.status, "succeeded");
    assert.ok(resA.body.archivedAt, "archive A must set archivedAt");

    const opBId = randomUUID();
    const resB = await call(host.origin, owner1Token, `/sessions/${sessionId}/archive`, {
      method: "POST",
      headers: { "X-Infinite-Operation-Id": opBId },
      body: { requestId: opBId, archived: false },
    });
    assert.equal(resB.status, 200);
    assert.equal(resB.body.archivedAt, undefined, "unarchive B must clear archivedAt");

    const replayA = await call(host.origin, owner1Token, preparedA.path, {
      method: "POST",
      headers: { "X-Infinite-Operation-Id": preparedA.operationId },
      body: JSON.parse(preparedA.frozenBodyJson),
    });
    assert.equal(replayA.status, 200);
    assert.equal((replayA.body.correlation as { replayed?: boolean })?.replayed, true, "B1 replay A must return replayed:true");

    const currentDetail = await call(host.origin, owner1Token, `/sessions/${sessionId}`);
    assert.equal(currentDetail.status, 200);
    assert.equal(currentDetail.body.archivedAt, undefined, "B1 replaying A after unarchive B must NOT re-archive the session");

    const alteredA = await call(host.origin, owner1Token, preparedA.path, {
      method: "POST",
      headers: { "X-Infinite-Operation-Id": preparedA.operationId },
      body: { requestId: preparedA.operationId, archived: false },
    });
    assert.equal(alteredA.status, 409);
    assert.equal(alteredA.body.code, "request-conflict");

    const foreignReplay = await call(host.origin, owner2Token, preparedA.path, {
      method: "POST",
      headers: { "X-Infinite-Operation-Id": preparedA.operationId },
      body: JSON.parse(preparedA.frozenBodyJson),
    });
    assert.equal(foreignReplay.status, 409);
    assert.equal(foreignReplay.body.code, "request-conflict");

    const foreignLookup = await call(host.origin, owner2Token, `/operations/session/${sessionId}/${preparedA.operationId}?digest=${preparedA.requestDigest}`);
    assert.equal(foreignLookup.status, 403);

    await host.stop();
    host = await startHost();

    const reconciler = new OperationReconciler(preparedA);
    reconciler.beginDispatch();
    reconciler.recordResponse(classifyOperationFailure(413, "response-too-large", "too big"));
    assert.equal(reconciler.state, "Reconciling");
    const afterRestartLookup = await call(
      host.origin,
      owner1Token,
      `/operations/session/${sessionId}/${preparedA.operationId}?digest=${preparedA.requestDigest}`,
    );
    assert.equal(afterRestartLookup.status, 200);
    assert.equal(reconciler.applyReconciliation(afterRestartLookup.body as unknown as OperationLookupResponse), "Settled");
    assert.equal(reconciler.dispatchCount, 1, "B3 413 response-too-large settles via restart-durable lookup without replay");
  } finally {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("B2 uncertain session input stays uncertain until input-result confirms delivered and incomplete journal read returns 503", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-oc-b2-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const receipts = new OperationReceiptStore(store);
  const sessionId = randomUUID();
  const events: Event[] = [];
  let failEventsRead = false;

  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.deviceId = "owner-1";
    res.locals.role = "owner";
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
      meta: id => ({
        session: { id, provider: "demo", projectId: "p1", title: "S", cwd: root, createdAt: new Date().toISOString() },
        fingerprint: "fp",
      }),
      events: (_id, after) => {
        if (failEventsRead) throw new Error("journal-io-failure");
        const filtered = events.filter(ev => ev.seq > after);
        return { events: filtered, cursor: filtered.length ? filtered[filtered.length - 1]!.seq : after, more: false };
      },
      deletedReceipt: () => undefined,
      readDeletedReceipt: () => undefined,
    },
    receipts,
    evidence: store,
    requireRole,
  });
  app.post("/api/sessions/:id/input", (req, res) => {
    const reqId = String(req.body.requestId);
    const identity = workerOperationIdentity();
    events.push({
      seq: events.length + 1,
      at: new Date().toISOString(),
      type: "input-intent",
      data: { op: "input", requestId: reqId, ...(identity ? { operationIdentity: identity } : {}) },
    });
    res.json({ requestId: reqId, state: "uncertain", seq: events.length, accepted: true });
  });

  const server = createServer(app);
  const url = await listen(server);
  try {
    const opId = randomUUID();
    const prepared = prepareOperation({
      operationId: opId,
      action: "input",
      method: "POST",
      path: `/sessions/${sessionId}/input`,
      target: { kind: "session", id: sessionId },
      body: { requestId: opId, text: "run tests", submit: true },
    });
    const reconciler = new OperationReconciler(prepared);
    reconciler.beginDispatch();

    const postRes = await fetch(`${url}/api${prepared.path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Infinite-Operation-Id": prepared.operationId },
      body: prepared.frozenBodyJson,
    });
    assert.equal(postRes.status, 200);
    const postBody = await postRes.json() as Record<string, unknown>;
    const disp = validateOperationResponse(prepared, postBody);
    assert.equal(disp.status, "indeterminate", "B2 accepted:true uncertain input must never classify as succeeded");
    assert.equal(reconciler.recordResponse(disp), "Reconciling");

    const lookupUncertain = await fetch(`${url}/api/operations/session/${sessionId}/${prepared.operationId}?digest=${prepared.requestDigest}`);
    assert.equal(lookupUncertain.status, 200);
    const uncertainBody = await lookupUncertain.json() as OperationLookupResponse;
    assert.equal(uncertainBody.found, true);
    if (uncertainBody.found) assert.equal(uncertainBody.state, "uncertain");
    assert.equal(reconciler.applyReconciliation(uncertainBody), "HeldUncertain");

    failEventsRead = true;
    const lookupIncomplete = await fetch(`${url}/api/operations/session/${sessionId}/${prepared.operationId}?digest=${prepared.requestDigest}`);
    assert.equal(lookupIncomplete.status, 503);
    assert.equal(((await lookupIncomplete.json()) as { code?: string }).code, "operation-lookup-incomplete");

    failEventsRead = false;
    events.push({ seq: 2, at: new Date().toISOString(), type: "input-result", data: { requestId: opId, state: "delivered" } });
    const lookupDelivered = await fetch(`${url}/api/operations/session/${sessionId}/${prepared.operationId}?digest=${prepared.requestDigest}`);
    assert.equal(lookupDelivered.status, 200);
    const deliveredBody = await lookupDelivered.json() as OperationLookupResponse;
    assert.equal(deliveredBody.found, true);
    if (deliveredBody.found) assert.equal(deliveredBody.state, "applied");
    reconciler.beginReconcile();
    assert.equal(reconciler.applyReconciliation(deliveredBody), "Settled");

    const legacyOpId = randomUUID();
    events.push({ seq: 3, at: new Date().toISOString(), type: "input-intent", data: { op: "input", requestId: legacyOpId } });
    events.push({ seq: 4, at: new Date().toISOString(), type: "input-result", data: { requestId: legacyOpId, state: "delivered" } });
    const legacyLookup = await fetch(`${url}/api/operations/session/${sessionId}/${legacyOpId}?digest=${"a".repeat(64)}`);
    assert.equal(legacyLookup.status, 503, "B2 unauthenticated legacy journal event without identity proof must return 503");
    assert.equal(((await legacyLookup.json()) as { code?: string }).code, "operation-lookup-incomplete");
  } finally {
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("M3/H9 strict subresourceId, exact action match, verified creation replayable, and entityDeleted superseded", () => {
  const targetId = randomUUID();
  const subId = randomUUID();
  const opId = randomUUID();
  const ansOp = prepareOperation({
    operationId: opId,
    action: "answer",
    method: "POST",
    path: `/teams/${targetId}/decisions/${subId}/answer`,
    target: { kind: "team", id: targetId, subresourceId: subId },
    body: { requestId: opId, text: "yes" },
  });

  assert.equal(
    validateOperationLookup(ansOp, {
      found: true,
      operationId: opId,
      digestMatches: true,
      state: "applied",
      action: "answer",
      target: { kind: "team", id: targetId },
      recordedAt: new Date().toISOString(),
    }).ok,
    false,
    "M3 found lookup omitting expected subresourceId must be rejected",
  );

  const steerOpId = randomUUID();
  const steerOp = prepareOperation({
    operationId: steerOpId,
    action: "steer",
    method: "POST",
    path: `/teams/${targetId}/steer`,
    target: { kind: "team", id: targetId },
    body: { requestId: steerOpId },
  });
  assert.equal(
    validateOperationLookup(steerOp, {
      found: true,
      operationId: steerOp.operationId,
      digestMatches: true,
      state: "applied",
      action: "steer",
      target: { kind: "team", id: targetId, subresourceId: subId },
      recordedAt: new Date().toISOString(),
    }).ok,
    false,
    "M3 found lookup with unexpected extra subresourceId must be rejected",
  );

  const actionRec = new OperationReconciler(ansOp);
  actionRec.beginDispatch();
  actionRec.recordResponse(classifyOperationFailure(502, "delivery-unknown", "drop"));
  assert.equal(
    actionRec.applyReconciliation({
      found: true,
      operationId: ansOp.operationId,
      digestMatches: true,
      state: "applied",
      action: "steer",
      target: ansOp.target,
      recordedAt: new Date().toISOString(),
    }),
    "Superseded",
    "M3 mismatched action on found lookup must supersede",
  );

  const createId = randomUUID();
  const createOp = prepareOperation({
    operationId: createId,
    action: "create",
    method: "POST",
    path: "/sessions",
    target: { kind: "session", id: createId },
    body: { requestId: createId, provider: "demo", projectId: "p1", title: "C", prompt: "go" },
  });
  const createRec1 = new OperationReconciler(createOp);
  createRec1.beginDispatch();
  createRec1.recordResponse(classifyOperationFailure(0, "disconnected", "drop"));
  assert.equal(
    createRec1.applyReconciliation({
      found: false,
      operationId: createId,
      target: createOp.target,
      entityExists: false,
    }),
    "Replayable",
    "H9 verified non-creation absence must be Replayable",
  );

  const createRec2 = new OperationReconciler(createOp);
  createRec2.beginDispatch();
  createRec2.recordResponse(classifyOperationFailure(0, "disconnected", "drop"));
  assert.equal(
    createRec2.applyReconciliation({
      found: false,
      operationId: createId,
      target: createOp.target,
      entityExists: false,
      entityDeleted: true,
    }),
    "Superseded",
    "H9 deleted entity absence must be Superseded",
  );
});

test("red mutants M-OC-1..M-OC-3 mutate real production code paths and fail their shared target invariants", { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-oc-mutants-"));
  const cleanups: (() => void)[] = [];
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });

  try {
    const mOc1Loaded = await loadMutatedModule<typeof import("../packages/host/src/evidence/operation-receipts.js")>(
      "packages/host/src/evidence/operation-receipts.ts",
      [{
        target: "|| existing.request_digest !== input.requestDigest",
        replacement: "|| false",
        all: true,
      }],
    );
    cleanups.push(mOc1Loaded.cleanup);
    const mutatedReceipts = new mOc1Loaded.mod.OperationReceiptStore(store);

    const targetId = randomUUID();
    const opId = randomUUID();
    const op1 = prepareOperation({
      operationId: opId,
      action: "steer",
      method: "POST",
      path: `/teams/${targetId}/steer`,
      target: { kind: "team", id: targetId },
      body: { requestId: opId, text: "original" },
    });
    const op2 = prepareOperation({
      operationId: opId,
      action: "steer",
      method: "POST",
      path: `/teams/${targetId}/steer`,
      target: { kind: "team", id: targetId },
      body: { requestId: opId, text: "mutated" },
    });
    store.write(tx => mutatedReceipts.recordInTx(tx, {
      scope: { kind: "team", id: targetId },
      operationId: op1.operationId,
      requestDigest: op1.requestDigest,
      action: op1.action,
      entityRevision: 2,
      response: { id: targetId, revision: 2 },
    }));
    assert.throws(
      () => assertOC1ConflictOnMutatedPayload(
        () => store.write(tx => mutatedReceipts.recordInTx(tx, {
          scope: { kind: "team", id: targetId },
          operationId: op2.operationId,
          requestDigest: op2.requestDigest,
          action: op2.action,
          entityRevision: 3,
          response: { id: targetId, revision: 3 },
        })),
        "M-OC-1",
      ),
      /OC-1 mutated payload/,
      "M-OC-1 mutated production OperationReceiptStore.recordInTx must violate OC-1",
    );

    const mOc2Loaded = await loadMutatedModule<typeof import("../packages/remote/src/operation.js")>(
      "packages/remote/src/operation.ts",
      [
        {
          target: `  const echoed = validateEchoedIdentities(prepared, record);
  if (!echoed.ok) {
    return { status: "indeterminate", code: "malformed-correlation", message: echoed.message };
  }`,
          replacement: "  void record;",
        },
        {
          target: "&& parsed.target.id === prepared.target.id",
          replacement: "&& true",
        },
      ],
    );
    cleanups.push(mOc2Loaded.cleanup);
    const foreignId = randomUUID();
    const swappedResponse = {
      id: foreignId,
      revision: 2,
      correlation: { operationId: op1.operationId, action: op1.action, target: { kind: "team" as const, id: foreignId }, replayed: false },
    };
    assertOC2RejectsForeignCorrelation(validateOperationResponse(op1, swappedResponse), "healthy-validator");
    assertOC2RejectsForeignCorrelation(validateOperationResponse(op1, {}, { legacyHost: false }), "empty-body-v2");
    assert.throws(
      () => assertOC2RejectsForeignCorrelation(mOc2Loaded.mod.validateOperationResponse(op1, swappedResponse), "M-OC-2"),
      /OC-2 foreign response/,
      "M-OC-2 mutated production validateOperationResponse must violate OC-2",
    );

    const mOc3Loaded = await loadMutatedModule<typeof import("../packages/remote/src/operation.js")>(
      "packages/remote/src/operation.ts",
      [{
        target: `    if (this.currentState !== "Prepared" && this.currentState !== "Replayable") {
      throw new Error(\`ForbiddenTransition: cannot dispatch from state \${this.currentState}\`);
    }`,
        replacement: "    void this.currentState;",
      }],
    );
    cleanups.push(mOc3Loaded.cleanup);
    const healthyRec = new OperationReconciler(op1, { expectedRevision: 1 });
    healthyRec.beginDispatch();
    healthyRec.recordResponse(classifyOperationFailure(502, "delivery-unknown", "lost"));
    assertOC3ForbidsBlindReplay(healthyRec, "healthy-reconciler");
    assert.equal(
      healthyRec.applyReconciliation({
        found: false,
        operationId: op1.operationId,
        target: op1.target,
        entityExists: true,
      }),
      "HeldUncertain",
      "missing currentEntityRevision when expectedRevision is set must hold uncertain",
    );

    const mutatedRec = new mOc3Loaded.mod.OperationReconciler(op1, { expectedRevision: 1 });
    mutatedRec.beginDispatch();
    mutatedRec.recordResponse(classifyOperationFailure(502, "delivery-unknown", "lost"));
    assert.throws(
      () => assertOC3ForbidsBlindReplay(mutatedRec as unknown as OperationReconciler<unknown>, "M-OC-3"),
      /OC-3 blind replay/,
      "M-OC-3 mutated production OperationReconciler must violate OC-3",
    );
  } finally {
    for (const cleanup of cleanups) cleanup();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
