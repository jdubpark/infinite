import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTHORITY_EPOCHS_FILE } from "../packages/host/src/authority/epochs-store.js";
import {
  mergeEntityProjectProvenance,
  mergeSessionIntoEntityProvenance,
  recordInitialEntityProvenance,
} from "../packages/host/src/authority/egress-provenance.js";
import {
  acquireIntakeEffect,
  captureIntakeSlackStamp,
} from "../packages/host/src/authority/intake-fence.js";
import {
  persistSessionProvenanceToLedger,
  prepareSessionProvenance,
} from "../packages/host/src/authority/session-provenance.js";
import { AuthorityFenceError, sha256Utf8 } from "../packages/host/src/authority/types.js";
import { FeedEngine } from "../packages/host/src/feed-engine.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { HALT_EPOCHS_FILE, type HaltActor } from "../packages/host/src/halt/record.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import { IntakeLinear } from "../packages/host/src/intake-linear.js";
import { IntakeService } from "../packages/host/src/intake.js";
import { LinearService } from "../packages/host/src/linear.js";
import {
  VirtualClock,
  createSimConfig,
  invokeAuthorityRollbackRoute,
  openSimHost,
} from "./authority-fence-sim-harness.js";

const OWNER_ACTOR: HaltActor = { deviceId: "owner", label: "Owner" };

function withTempDir<T>(fn: (root: string, clock: VirtualClock) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "infinite-authority-reg-"));
  const clock = new VirtualClock();
  return Promise.resolve()
    .then(() => fn(root, clock))
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

test("Blocker 1: failed rollback alarm write stays held across emergency engage, release, and restart until owner recovery", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    let host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const epochsFile = join(setup.config.stateDir, HALT_EPOCHS_FILE);
      const gen1Sealed = readFileSync(epochsFile, "utf8");

      await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
      await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
      assert.equal(host.ledger.getScope({ kind: "host-halt", scopeId: "host" })?.generation, 3);

      writeFileSync(epochsFile, gen1Sealed, { mode: 0o600 });
      host = host.restart();

      const origAlarm = host.ledger.recordRollbackAlarm.bind(host.ledger);
      host.ledger.recordRollbackAlarm = () => false;
      const report = host.reconcileStartup();
      assert.equal(report.holdPersistenceFailed, true);
      assert.equal(host.coordinator.rollbackStatus().holdPersistenceFailed, true);

      await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
      await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
      host.ledger.recordRollbackAlarm = origAlarm;

      host = host.restart();
      const afterRestart = host.reconcileStartup();
      assert.ok(afterRestart.rollbacks.some(r => r.scope.kind === "host-halt"));
      assert.throws(
        () => host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]),
        (err: unknown) => err instanceof AuthorityFenceError && err.code === "authority-rollback-detected",
      );

      const recoverRes = await invokeAuthorityRollbackRoute(
        host.coordinator,
        "POST",
        "/api/authority/rollback/recover",
        "owner",
        { kind: "host-halt", scopeId: "host" },
      );
      assert.equal(recoverRes.status, 200);
      assert.equal(recoverRes.body.recovered, true);

      const fresh = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]);
      assert.equal(host.coordinator.verifyStamp(fresh).ok, true);

      host = host.restart();
      const cleanRestart = host.reconcileStartup();
      assert.equal(cleanRestart.rollbacks.length, 0);
      assert.equal(host.coordinator.verifyStamp(fresh).ok, true);
    } finally {
      host.close();
    }
  });
});

test("Blocker 2: context-links recovery checks graph, links, and ledger tombstones; timer halt reload triggers rollback check", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      host.projectContexts.setContext("alpha", "a", 0);
      host.projectContexts.setContext("beta", "b", 0);
      host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Reads" }] });
      const linksFile = join(setup.config.stateDir, "context-links", "alpha.sealed");
      const snapV1 = readFileSync(linksFile, "utf8");

      host.projectContexts.setLinks("alpha", { expectedVersion: 1, links: [] });
      host.projectContexts.setLinks("alpha", { expectedVersion: 2, links: [{ projectId: "beta", relationship: "Reads v2" }] });
      host.ledger.recordScope(
        {
          kind: "context-link",
          scopeId: "alpha->gamma",
          generation: 3,
          retiredThrough: 3,
          active: false,
          bindingDigest: sha256Utf8("tombstone"),
          updatedAt: host.coordinator.nowIso(),
        },
        { fromGeneration: 0, action: "revoke" },
      );

      writeFileSync(linksFile, "corrupt", { mode: 0o600 });
      assert.equal(host.coordinator.resolveScope({ kind: "context-graph", scopeId: "alpha" }).ok, false);

      writeFileSync(linksFile, snapV1, { mode: 0o600 });
      const graphAfter = host.coordinator.resolveScope({ kind: "context-graph", scopeId: "alpha" });
      assert.equal(graphAfter.ok, false);
      if (!graphAfter.ok) assert.equal(graphAfter.code, "authority-rollback-detected");

      const linkAfter = host.coordinator.resolveScope({ kind: "context-link", scopeId: "alpha->beta" });
      assert.equal(linkAfter.ok, false);
      if (!linkAfter.ok) assert.equal(linkAfter.code, "authority-rollback-detected");

      const tombstoneAfter = host.coordinator.resolveScope({ kind: "context-link", scopeId: "alpha->gamma" });
      assert.equal(tombstoneAfter.ok, false);
      if (!tombstoneAfter.ok) assert.equal(tombstoneAfter.code, "authority-rollback-detected");

      const epochsFile = join(setup.config.stateDir, HALT_EPOCHS_FILE);
      const haltV1 = readFileSync(epochsFile, "utf8");
      await host.halt.engage({ scope: "project", projectId: "beta" }, { requestId: randomUUID() }, OWNER_ACTOR);
      await host.halt.release({ scope: "project", projectId: "beta" }, { requestId: randomUUID() }, OWNER_ACTOR);

      const timerHalt = new HaltService({ config: setup.config, key: setup.key, now: clock.now, retryMs: 20 });
      try {
        writeFileSync(epochsFile, "corrupt", { mode: 0o600 });
        assert.equal(timerHalt.currentEpochs().readable, false);
        await timerHalt.start();
        writeFileSync(epochsFile, haltV1, { mode: 0o600 });
        await new Promise(resolve => setTimeout(resolve, 60));
        const reloaded = timerHalt.currentEpochs();
        assert.equal(reloaded.readable, true);
        if (reloaded.readable) assert.equal(reloaded.recovered, true);
      } finally {
        timerHalt.stop();
      }
    } finally {
      host.close();
    }
  });
});

test("Blocker 3: startup and useAuthority do not mutate rolled-back connector or enrollment generations before SQLite comparison", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    let host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const epochsFile = join(setup.config.stateDir, AUTHORITY_EPOCHS_FILE);
      const enrollFile = join(setup.config.stateDir, "repo-enrollments.sealed");

      const connOld = readFileSync(epochsFile, "utf8");
      host.enrollment.beginRetire("alpha", setup.projectDirs.alpha);
      host.enrollment.completeRetire("alpha");
      const enrollOld = readFileSync(enrollFile, "utf8");

      setup.config.mcp!.connectors[0]!.projectIds = ["alpha"];
      host.coordinator.reconcileLiveConfig(["connector"]);
      host.enrollment.beginRetire("alpha", setup.projectDirs.alpha);
      host.enrollment.completeRetire("alpha");
      assert.ok((host.ledger.getScope({ kind: "connector", scopeId: "conn-1" })?.generation ?? 0) >= 2);
      assert.ok((host.ledger.getScope({ kind: "enrollment", scopeId: "alpha" })?.generation ?? 0) >= 3);

      const legacyIssue = randomUUID();
      const nowIso = host.coordinator.nowIso();
      host.intakeStore.create({
        issueId: legacyIssue,
        identifier: "LEG-1",
        url: "https://linear.app/sim/LEG-1",
        slackAudienceId: "sim",
        title: "Legacy record",
        description: "desc",
        issueCreatedAt: nowIso,
        issueUpdatedAt: nowIso,
        state: "queued",
        comments: {},
        messages: [],
        questions: [],
        inbound: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      writeFileSync(epochsFile, connOld, { mode: 0o600 });
      writeFileSync(enrollFile, enrollOld, { mode: 0o600 });
      setup.config.projects[0]!.path = setup.projectDirs.gamma;

      host = host.restart();
      const intake = new IntakeService(setup.config, host.intakeStore, { peek: () => undefined, onChange: () => () => {} } as never, {} as never);
      intake.useAuthority({ coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger });
      assert.equal(host.intakeStore.get(legacyIssue)?.authorityStamp, undefined);
      assert.equal(host.intakeStore.get(legacyIssue)?.retiredReason, undefined);

      const report = host.reconcileStartup();
      assert.ok(report.rollbacks.some(r => r.scope.kind === "connector" && r.scope.scopeId === "conn-1"));
      assert.ok(report.rollbacks.some(r => r.scope.kind === "enrollment" && r.scope.scopeId === "alpha"));
    } finally {
      host.close();
    }
  });
});

test("Blocker 4: merging into untracked historical entity preserves unknown provenance and failed saveProvenance fails admission", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const preExistingMissionId = randomUUID();

      const mergedProj = mergeEntityProjectProvenance(authorityDeps, host.projectContexts, "mission", preExistingMissionId, ["alpha"]);
      assert.equal(mergedProj.ok, true);
      assert.equal(host.ledger.readProvenanceState("mission", preExistingMissionId)?.unresolvedInput, true);

      const sessionId = randomUUID();
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "session", sessionId, ["alpha"]);
      const mergedSess = mergeSessionIntoEntityProvenance(host.ledger, "mission", preExistingMissionId, sessionId);
      assert.equal(mergedSess.ok, true);
      assert.equal(host.ledger.readProvenanceState("mission", preExistingMissionId)?.unresolvedInput, true);

      const slackCap = captureIntakeSlackStamp(setup.config, host.coordinator);
      assert.equal(slackCap.ok, true);
      if (slackCap.ok) {
        const issueId = randomUUID();
        const nowIso = host.coordinator.nowIso();
        host.intakeStore.create({
          issueId,
          identifier: "HIST-1",
          url: "https://linear.app/sim/HIST-1",
          slackAudienceId: "sim",
          authorityStamp: slackCap.stamp,
          title: "Historical",
          description: "d",
          issueCreatedAt: nowIso,
          issueUpdatedAt: nowIso,
          state: "started",
          missionId: preExistingMissionId,
          thread: { channelId: "CSIM001", threadTs: "1700000000.000500" },
          comments: {},
          messages: [],
          questions: [],
          inbound: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        const egress = await acquireIntakeEffect(authorityDeps, host.intakeStore, host.intakeStore.get(issueId)!, {
          checkSlackSink: true,
        });
        assert.equal(egress.ok, false);
        if (!egress.ok) assert.equal(egress.code, "provenance-unknown");
      }

      const failingLedger = Object.create(host.ledger) as typeof host.ledger;
      failingLedger.saveProvenance = () => false;
      const prepared = prepareSessionProvenance({
        authority: authorityDeps,
        projectContexts: host.projectContexts,
        projectId: "alpha",
        automatic: true,
        kind: "session-launch",
      }).prepared;
      assert.throws(
        () => persistSessionProvenanceToLedger(
          { coordinator: host.coordinator, effectGate: host.effectGate, ledger: failingLedger },
          "session",
          randomUUID(),
          prepared.persisted,
          { allowCreate: true },
        ),
        (err: unknown) => err instanceof AuthorityFenceError && err.code === "authority-unavailable",
      );
    } finally {
      host.close();
    }
  });
});

test("Blocker 5: FeedEngine blocks halted or retired-link context before model calls and aborts in-flight turns on revocation", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      host.projectContexts.setContext("alpha", "alpha ctx", 0);
      host.projectContexts.setContext("beta", "beta ctx", 0);
      host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Reads" }] });

      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const teamAId = randomUUID();
      const teamBId = randomUUID();
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "team-run", teamAId, ["alpha"]);
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "team-run", teamBId, ["beta"]);

      const store = new FeedStore(host.evidence);
      const feedHost: FeedHost = {
        manager: { list: async () => [], meta: () => ({ session: { id: "s" } }), metaRevision: () => undefined } as never,
        cmux: undefined,
        permissions: { holder: () => "undecided" },
        teams: {
          list: () => [],
          hasRecordFile: () => true,
          decisionQueueCandidates: () => [],
          decisionQueueSessionOrigin: () => undefined,
          promptOwner: () => undefined,
        } as never,
        missions: { list: () => [], peek: () => undefined, hasRecordFile: () => false, decisionQueueCandidates: () => [] } as never,
        goals: { list: () => [], get: () => undefined, decisionAnswerable: () => true } as never,
        blackboard: { list: () => ({ entries: [], cursor: 0, more: false }), get: () => undefined },
        missionManagedSession: () => false,
        authority: authorityDeps,
      };
      const projector = new FeedProjector(store, feedHost);

      let runCalls = 0;
      let writeCalls = 0;
      let capturedSignal: AbortSignal | undefined;
      let releaseTurn!: () => void;
      let enteredTurn!: () => void;
      const turnEntered = new Promise<void>(r => { enteredTurn = r; });
      const turnGate = new Promise<void>(r => { releaseTurn = r; });

      const engine = new FeedEngine({
        store,
        projector,
        runner: {
          runtime: "llm",
          model: "test-model",
          async run(input) {
            runCalls += 1;
            capturedSignal = input.signal;
            enteredTurn();
            await turnGate;
            input.signal.throwIfAborted();
            return { body: "Debate response", stance: "support", likes: [], follows: [] };
          },
          async writePost(_input, signal) {
            writeCalls += 1;
            signal.throwIfAborted();
            return [1];
          },
        },
        halt: host.halt,
        fuse: { check: () => ({ state: "closed" as const }) },
        config: { feed: { enabled: true, speed: "paused" }, projects: setup.config.projects },
        host: feedHost as never,
      });

      const actor = store.listProfiles().find(p => p.origin === "swarm-persona")!;
      const ancestor = store.createPost({
        authorId: actor.id,
        kind: "post",
        body: "Alpha update referencing beta",
        authority: "host-receipt",
        stance: "neutral",
        linkedEntity: { kind: "team", id: teamAId, projectId: "alpha", revision: 1, label: "Team A" },
      });
      const reply = store.createPost({
        authorId: actor.id,
        kind: "reply",
        parentId: ancestor.id,
        body: "Beta follow-up",
        authority: "host-receipt",
        stance: "neutral",
        linkedEntity: { kind: "team", id: teamBId, projectId: "beta", revision: 1, label: "Team B" },
      });

      host.projectContexts.setLinks("alpha", { expectedVersion: 1, links: [] });
      await host.coordinator.settlePendingDrains();
      const blockedByRetiredAncestor = await engine.tick();
      assert.equal(blockedByRetiredAncestor.length, 0);
      assert.equal(runCalls, 0);
      assert.equal(writeCalls, 0);

      const cleanTeam = randomUUID();
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "team-run", cleanTeam, ["beta"]);
      const cleanPost = store.createPost({
        authorId: actor.id,
        kind: "post",
        body: "Clean beta post",
        authority: "host-receipt",
        stance: "neutral",
        linkedEntity: { kind: "team", id: cleanTeam, projectId: "beta", revision: 1, label: "Clean B" },
      });

      await host.halt.engage({ scope: "project", projectId: "beta" }, { requestId: randomUUID() }, OWNER_ACTOR);
      assert.equal(projector.provenanceAllows({ kind: "team", id: cleanTeam, projectId: "beta", revision: 1, label: "Clean B" }).ok, false);
      const haltedModel = await projector.acquireModelEffect([{ kind: "team", id: cleanTeam, projectId: "beta", revision: 1, label: "Clean B" }], { extraProjectIds: ["beta"] });
      assert.equal(haltedModel.ok, false);
      await host.halt.release({ scope: "project", projectId: "beta" }, { requestId: randomUUID() }, OWNER_ACTOR);

      const liveTurn = (engine as unknown as { turn: (...args: unknown[]) => Promise<unknown> }).turn(
        actor,
        [store.getPost(cleanPost.id)],
        undefined,
        "support",
        undefined,
        `burst:${randomUUID()}:0`,
      );
      await turnEntered;
      assert.ok(capturedSignal && !capturedSignal.aborted);
      const haltEngage = host.halt.engage({ scope: "project", projectId: "beta" }, { requestId: randomUUID() }, OWNER_ACTOR);
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(capturedSignal.aborted, true);
      releaseTurn();
      const abortedResult = await liveTurn.catch(() => undefined);
      await haltEngage;
      assert.equal(abortedResult, undefined);
      assert.equal(reply.parentId, ancestor.id);
      await engine.stop();
    } finally {
      host.close();
    }
  });
});

test("Blocker 6: Linear createIssue authorizes before label lookup, aborts without fallback, and defers token load until after probe admission", async () => {
  await withTempDir(async root => {
    const order: string[] = [];
    const controller = new AbortController();
    const fakeLinear = {
      request: async (op: string, _q: string, _v: unknown, signal?: AbortSignal) => {
        order.push(op);
        assert.ok(signal, `expected signal on ${op}`);
        if (op === "InfiniteIntakeLabel") {
          return { issueLabels: { nodes: [{ id: randomUUID(), team: null }] } };
        }
        if (op === "InfiniteIntakeIssueCreate") {
          controller.abort("revoked");
          throw new Error("aborted");
        }
        if (op === "InfiniteIntakeCommentCreate") {
          controller.abort("revoked");
          throw new Error("aborted");
        }
        throw new Error(`Unexpected fallback operation: ${op}`);
      },
    };
    const intakeLinear = new IntakeLinear(fakeLinear as never);
    let released = false;
    await assert.rejects(() =>
      intakeLinear.createIssue(
        { id: randomUUID(), teamId: randomUUID(), title: "T", description: "D", label: "infinite" },
        async () => {
          order.push("authorize");
          return {
            signal: controller.signal,
            assertLive: () => { if (controller.signal.aborted) throw new AuthorityFenceError("authority-retired", "revoked"); },
            release: () => { released = true; },
          };
        },
      ),
    );
    assert.equal(released, true);
    assert.deepEqual(order, ["authorize", "InfiniteIntakeLabel", "InfiniteIntakeIssueCreate"]);

    const commentCtrl = new AbortController();
    const commentOps: string[] = [];
    const commentLinear = new IntakeLinear({
      request: async (op: string, _q: string, _v: unknown, signal?: AbortSignal) => {
        commentOps.push(op);
        if (op === "InfiniteIntakeCommentCreate") {
          commentCtrl.abort("revoked");
          throw new Error("aborted");
        }
        assert.fail(`Fallback query ${op} must not run after abort (signal=${String(signal?.aborted)})`);
      },
    } as never);
    await assert.rejects(() => commentLinear.comment(randomUUID(), { id: randomUUID(), body: "hi" }, commentCtrl.signal));
    assert.deepEqual(commentOps, ["InfiniteIntakeCommentCreate"]);

    let fetchCount = 0;
    const server = createServer((_req, res) => {
      fetchCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const keyFile = join(root, "missing-linear-token");
    const setup = createSimConfig(root);
    setup.config.linear = { apiKeyFile: keyFile, endpoint: `http://127.0.0.1:${port}/graphql` };
    const linear = new LinearService(setup.config, setup.key);
    try {
      let releaseProbe!: () => void;
      (linear as unknown as { recovering: boolean; probe?: Promise<void> }).recovering = true;
      (linear as unknown as { probe?: Promise<void> }).probe = new Promise<void>(resolve => { releaseProbe = resolve; });
      const abortProbe = new AbortController();
      const pending = linear.request("ProbeWaitTest", "query { viewer { id } }", {}, abortProbe.signal);
      await new Promise(resolve => setTimeout(resolve, 15));
      abortProbe.abort("permit-revoked");
      await assert.rejects(() => pending);
      releaseProbe();
      assert.equal(fetchCount, 0);
    } finally {
      linear.close();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
