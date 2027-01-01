import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergePersistedProvenance, recordInitialEntityProvenance } from "../packages/host/src/authority/egress-provenance.js";
import {
  acquireIntakeEffect,
  captureIntakeSlackStamp,
  createIntakeDispatchGuard,
  prepareIntakeEgress,
  verifyMcpEgressProvenance,
} from "../packages/host/src/authority/intake-fence.js";
import { ProvenanceFlowState } from "../packages/host/src/authority/provenance.js";
import { acquireAndVerifyLaunchSink, prepareSessionProvenance } from "../packages/host/src/authority/session-provenance.js";
import { acquireSpriteDispatchPermit } from "../packages/host/src/authority/team-launch-fence.js";
import { AuthorityFenceError } from "../packages/host/src/authority/types.js";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import type { HaltActor } from "../packages/host/src/halt/record.js";
import { slackAudienceIdentity } from "../packages/host/src/intake-audience.js";
import { IntakeLinear } from "../packages/host/src/intake-linear.js";
import { IntakeSlackSurface } from "../packages/host/src/intake-slack.js";
import { IntakeStore } from "../packages/host/src/intake-store.js";
import { IntakeService } from "../packages/host/src/intake.js";
import type { IntakeRecord } from "../packages/host/src/intake-types.js";
import { LinearService } from "../packages/host/src/linear.js";
import { McpRequestService } from "../packages/host/src/mcp-requests.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { SlackClient, type SlackEnvelope } from "../packages/host/src/slack-client.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SPRITE_HOME, SPRITE_PATH, SPRITE_TMP, SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { VirtualClock, createSimConfig, openSimHost } from "./authority-fence-sim-harness.js";
import { waitFor } from "./helpers.js";

const OWNER_ACTOR: HaltActor = { deviceId: "owner", label: "Owner" };

function withTempDir<T>(fn: (root: string, clock: VirtualClock) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "infinite-authority-egress-"));
  const clock = new VirtualClock();
  return Promise.resolve()
    .then(() => fn(root, clock))
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

test("High 7: recovered Sprite forked operation acquires permit before unlockFork/seedRepository and forwards signal", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const prepared = prepareSessionProvenance({
        authority: authorityDeps,
        projectContexts: host.projectContexts,
        projectId: "alpha",
        automatic: true,
        kind: "team-member-launch",
      }).prepared;

      const ledger = new SpriteLedger(setup.config.stateDir, setup.key, "inf-");
      const commit = setup.rootCommits.alpha;
      const goldenRecord = ledger.begin({ kind: "golden", key: "alpha-golden" });
      const spriteUser = { uid: 1000, gid: 1000, name: "agent" as const, home: SPRITE_HOME as "/home/agent" };
      ledger.activateGolden(goldenRecord.name, {
        commit,
        checkpoint: "golden-0123456789abcdef",
        user: spriteUser,
        identity: {
          projectId: "alpha",
          setupHash: "0".repeat(64),
          runtimeDigest: "1".repeat(64),
          recipeVersion: 1,
        },
      });
      const owner = { kind: "team-member" as const, runId: randomUUID(), memberId: "m1" };
      const record = ledger.begin(owner);
      const spriteName = record.name;
      ledger.bindSource(spriteName, goldenRecord.name);
      ledger.markLive(spriteName);
      const gate = { reserve: (o: typeof owner) => ({ admitted: true as const, record: ledger.begin(o) }) };

      const store = new SpriteLaunchStore(setup.config.stateDir, setup.key);
      store.save({
        owner,
        name: spriteName,
        source: goldenRecord.name,
        checkpoint: "golden-0123456789abcdef",
        goldenCommit: commit,
        seed: { baseCommit: commit },
        spec: {
          provider: "claude",
          argv: ["/bin/true"],
          cwd: SPRITE_WORK,
          scratch: SPRITE_TMP,
          cols: 80,
          rows: 24,
          hookToken: "a".repeat(32),
          env: { INFINITE_PROJECT_ID: "alpha", PATH: SPRITE_PATH },
          user: spriteUser,
        },
        context: {},
        authorityStamp: prepared.authorityStamp,
        provenance: prepared.persisted,
        phase: "forked",
      });

      let execCalls = 0;
      let putServiceCalls = 0;
      const fakeApi = {
        getSprite: async () => ({ name: spriteName, status: "running", labels: ["infinite-owner-test"], autoIdle: false }),
        exec: async () => { execCalls += 1; return { exitStatus: 0, stdout: "", stderr: "", truncated: false }; },
        openExec: async () => { throw new Error("unexpected"); },
        putService: async () => { putServiceCalls += 1; },
        getService: async () => undefined,
        deleteService: async () => {},
        deleteSprite: async () => {},
        serviceLogs: async () => "",
      };
      const launches = new SpriteLaunches(
        { api: fakeApi as never, ledger, gate, ownerLabel: "infinite-owner-test", launches: { active: new Set(), recovered: false } } as never,
        store,
        {
          beforeDispatch: op => acquireSpriteDispatchPermit(authorityDeps, op, op.spec.env.INFINITE_PROJECT_ID),
        },
      );

      await host.halt.engage({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR);
      await launches.recover();
      assert.equal(execCalls, 0);
      assert.equal(putServiceCalls, 0);
      assert.equal(store.get(owner)?.phase, "failed");
    } finally {
      host.close();
    }
  });
});

test("High 8: Slack and Linear dispatch recheck provenance after async prerequisites, rejecting unauthorized drift and reacquiring authorized scopes", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      host.projectContexts.setContext("alpha", "a", 0);
      host.projectContexts.setContext("beta", "b", 0);
      host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Reads" }] });
      await host.coordinator.settlePendingDrains();
      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const slackCap = captureIntakeSlackStamp(setup.config, host.coordinator);
      assert.equal(slackCap.ok, true);
      if (!slackCap.ok) return;

      const missionId = randomUUID();
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "mission", missionId, ["alpha"]);
      const issueId = randomUUID();
      const nowIso = host.coordinator.nowIso();
      host.intakeStore.create({
        issueId,
        identifier: "DRIFT-1",
        url: "https://linear.app/sim/DRIFT-1",
        slackAudienceId: "sim",
        authorityStamp: slackCap.stamp,
        title: "Drift check",
        description: "d",
        issueCreatedAt: nowIso,
        issueUpdatedAt: nowIso,
        state: "started",
        missionId,
        thread: { channelId: "CSIM001", threadTs: "1700000000.000600" },
        comments: {},
        messages: [],
        questions: [],
        inbound: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const subteamGamma = randomUUID();
      recordInitialEntityProvenance(authorityDeps, host.projectContexts, "team-run", subteamGamma, ["gamma"]);
      let currentSubtasks: Array<{ teamId?: string }> = [];
      const getMission = () => ({ id: missionId, subtasks: currentSubtasks } as unknown as Mission);
      const dest = { kind: "intake-slack-egress" as const, audienceScope: "slack" as const, automatic: true };
      const record = host.intakeStore.get(issueId)!;
      const prepared = prepareIntakeEgress(authorityDeps, record, { destination: dest, mission: getMission(), textForDigest: "hi" });
      const fenced = await acquireIntakeEffect(authorityDeps, host.intakeStore, record, {
        preparedEgress: prepared,
        mission: getMission(),
        textForDigest: "hi",
      });
      assert.equal(fenced.ok, true);
      if (!fenced.ok) return;

      let slackPostSent = 0;
      const server = createServer((req, res) => {
        if (req.url?.endsWith("/conversations.info")) {
          currentSubtasks = [{ teamId: subteamGamma }];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            channel: {
              id: "CSIM001", is_channel: true, is_group: false, is_private: false, is_im: false, is_mpim: false,
              context_team_id: "TSIM001", shared_team_ids: ["TSIM001"], is_shared: false, is_ext_shared: false,
              is_org_shared: false, is_pending_ext_shared: false, pending_shared: [], pending_connected_team_ids: [], is_member: true,
            },
          }));
          return;
        }
        if (req.url?.endsWith("/chat.postMessage")) {
          slackPostSent += 1;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ts: "1700000002.000100" }));
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      const slackClient = new SlackClient({
        botTokenFile: setup.tokenFile,
        appTokenFile: setup.tokenFile,
        endpoint: `http://127.0.0.1:${port}`,
        teamId: "TSIM001",
        organizationScope: setup.config.intake!.slack!.organizationScope,
        workspaceAllowed: () => true,
      });
      const guard = createIntakeDispatchGuard({
        deps: authorityDeps,
        store: host.intakeStore,
        issueId,
        destination: dest,
        initialPermit: fenced.permit,
        initialSnapshot: fenced.snapshot,
        getMission,
        textForDigest: "hi",
      });
      try {
        await assert.rejects(() =>
          slackClient.post(
            { channelId: "CSIM001", threadTs: "1700000000.000600" },
            "hi",
            "k1",
            undefined,
            guard.initialSignal,
            () => guard.beforeSend(),
          ),
        );
        assert.equal(slackPostSent, 0);
        assert.equal(host.effectGate.activeEffectCount(), 0);

        const subteamBeta = randomUUID();
        recordInitialEntityProvenance(authorityDeps, host.projectContexts, "team-run", subteamBeta, ["beta"]);
        currentSubtasks = [];
        const issueOk = randomUUID();
        host.intakeStore.create({
          issueId: issueOk,
          identifier: "DRIFT-2",
          url: "https://linear.app/sim/DRIFT-2",
          slackAudienceId: "sim",
          authorityStamp: slackCap.stamp,
          title: "Authorized drift",
          description: "d",
          issueCreatedAt: nowIso,
          issueUpdatedAt: nowIso,
          state: "started",
          missionId,
          thread: { channelId: "CSIM001", threadTs: "1700000000.000601" },
          comments: {},
          messages: [],
          questions: [],
          inbound: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        const recOk = host.intakeStore.get(issueOk)!;
        const prepOk = prepareIntakeEgress(authorityDeps, recOk, { destination: dest, mission: getMission(), textForDigest: "ok" });
        const fencedOk = await acquireIntakeEffect(authorityDeps, host.intakeStore, recOk, {
          preparedEgress: prepOk,
          mission: getMission(),
          textForDigest: "ok",
        });
        assert.equal(fencedOk.ok, true);
        if (fencedOk.ok) {
          const guardOk = createIntakeDispatchGuard({
            deps: authorityDeps,
            store: host.intakeStore,
            issueId: issueOk,
            destination: dest,
            initialPermit: fencedOk.permit,
            initialSnapshot: fencedOk.snapshot,
            getMission: () => ({ id: missionId, subtasks: [{ teamId: subteamBeta }] } as unknown as Mission),
            textForDigest: "ok",
          });
          try {
            const newSignal = await guardOk.beforeSend();
            assert.ok(newSignal && !newSignal.aborted);
            assert.notEqual(newSignal, fencedOk.permit?.signal);
            assert.equal(host.effectGate.activeEffectCount({ kind: "enrollment", scopeId: "beta" }), 1);
          } finally {
            guardOk.release();
          }
          assert.equal(host.effectGate.activeEffectCount(), 0);
        }

        const linearDest = { kind: "intake-linear-egress" as const, audienceScope: "slack" as const, automatic: true };
        const linRec = host.intakeStore.get(issueOk)!;
        const linPrep = prepareIntakeEgress(authorityDeps, linRec, { destination: linearDest, mission: getMission(), textForDigest: "lin" });
        const linFenced = await acquireIntakeEffect(authorityDeps, host.intakeStore, linRec, {
          preparedEgress: linPrep,
          mission: getMission(),
          textForDigest: "lin",
        });
        assert.equal(linFenced.ok, true);
        if (linFenced.ok) {
          let linFetches = 0;
          const linServer = createServer((_req, res) => {
            linFetches += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ data: {} }));
          });
          await new Promise<void>(resolve => linServer.listen(0, "127.0.0.1", resolve));
          const linPort = (linServer.address() as { port: number }).port;
          const linConfig = { ...setup.config, linear: { apiKeyFile: join(root, "never-read-token"), endpoint: `http://127.0.0.1:${linPort}/graphql` } };
          const linSvc = new LinearService(linConfig, setup.key);
          let linSubtasks: Array<{ teamId?: string }> = [];
          const linGuard = createIntakeDispatchGuard({
            deps: authorityDeps,
            store: host.intakeStore,
            issueId: issueOk,
            destination: linearDest,
            initialPermit: linFenced.permit,
            initialSnapshot: linFenced.snapshot,
            getMission: () => ({ id: missionId, subtasks: linSubtasks } as unknown as Mission),
            textForDigest: "lin",
          });
          try {
            let releaseProbe!: () => void;
            (linSvc as unknown as { recovering: boolean; probe?: Promise<void> }).recovering = true;
            (linSvc as unknown as { probe?: Promise<void> }).probe = new Promise<void>(resolve => { releaseProbe = resolve; });
            const linReq = new IntakeLinear(linSvc).comment(issueOk, { id: randomUUID(), body: "lin" }, linGuard.initialSignal, () => linGuard.beforeSend());
            await new Promise(resolve => setTimeout(resolve, 15));
            linSubtasks = [{ teamId: subteamGamma }];
            (linSvc as unknown as { probe?: Promise<void> }).probe = undefined;
            releaseProbe();
            await assert.rejects(() => linReq, (err: unknown) => err instanceof AuthorityFenceError);
            assert.equal(linFetches, 0);
            assert.equal(host.effectGate.activeEffectCount(), 0);
          } finally {
            linGuard.release();
            linSvc.close();
            linServer.closeAllConnections();
            await new Promise<void>(resolve => linServer.close(() => resolve()));
          }
        }
      } finally {
        guard.release();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      host.close();
    }
  });
});

test("High 9: thrown verification or provenance reads release EffectGate read permits without wedging drains", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const stamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]);

      assert.throws(() =>
        host.effectGate.tryAcquireEffectSync(stamp, () => { throw new Error("boom-sync"); }),
        /boom-sync/,
      );
      assert.equal(host.effectGate.activeEffectCount(), 0);

      await assert.rejects(() =>
        host.effectGate.acquireEffect(stamp, () => { throw new Error("boom-async"); }),
        /boom-async/,
      );
      assert.equal(host.effectGate.activeEffectCount(), 0);

      const throwingLedger = Object.create(host.ledger) as typeof host.ledger;
      let calls = 0;
      throwingLedger.readProvenanceState = (...args) => {
        calls += 1;
        if (calls >= 2) throw new Error("boom-provenance");
        return host.ledger.readProvenanceState(...args);
      };
      const slackCap = captureIntakeSlackStamp(setup.config, host.coordinator);
      assert.equal(slackCap.ok, true);
      if (slackCap.ok) {
        const issueId = randomUUID();
        const nowIso = host.coordinator.nowIso();
        host.intakeStore.create({
          issueId,
          identifier: "LEAK-1",
          url: "https://linear.app/sim/LEAK-1",
          slackAudienceId: "sim",
          authorityStamp: slackCap.stamp,
          title: "Leak test",
          description: "d",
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
        await assert.rejects(() =>
          acquireIntakeEffect(
            { coordinator: host.coordinator, effectGate: host.effectGate, ledger: throwingLedger },
            host.intakeStore,
            host.intakeStore.get(issueId)!,
            { checkSlackSink: true },
          ),
          /boom-provenance/,
        );
        assert.equal(host.effectGate.activeEffectCount(), 0);
      }

      const prepLaunch = prepareSessionProvenance({
        authority: { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger },
        projectContexts: host.projectContexts,
        projectId: "alpha",
        automatic: true,
        kind: "session-launch",
      }).prepared;
      const throwingCoord = Object.create(host.coordinator) as typeof host.coordinator;
      throwingCoord.resolveScope = () => { throw new Error("boom-resolve"); };
      await assert.rejects(() =>
        acquireAndVerifyLaunchSink(
          { coordinator: throwingCoord, effectGate: host.effectGate, ledger: host.ledger },
          prepLaunch,
        ),
        /boom-resolve/,
      );
      assert.equal(host.effectGate.activeEffectCount(), 0);

      const result = await host.effectGate.withExclusiveBarrier([{ kind: "enrollment", scopeId: "alpha" }], {
        drainTimeoutMs: 500,
        mutate: () => "ok",
      });
      assert.equal(result, "ok");
    } finally {
      host.close();
    }
  });
});

test("High 10: reconciliation retires revoked handles and intake records without stalling on unrelated active effects with all hints dropped", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock, dropHints: true });
    try {
      host.reconcileStartup();
      const betaStamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "beta" }]);
      const betaPermit = await host.effectGate.acquireEffect(betaStamp, (s, o) => host.coordinator.verifyStamp(s, o));
      assert.equal(betaPermit.ok, true);
      if (!betaPermit.ok) return;

      const alphaStamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]);
      const viewerStamp = host.coordinator.captureStamp([{ kind: "device-auth", scopeId: "viewer" }]);

      let alphaClosed = false;
      let viewerClosed = false;
      host.reconciler.registerHandle({
        id: "h-alpha",
        kind: "sse",
        stamp: alphaStamp,
        close: () => { alphaClosed = true; },
      });
      host.reconciler.registerHandle({
        id: "h-viewer",
        kind: "live-feed",
        stamp: viewerStamp,
        close: () => { viewerClosed = true; },
      });

      const issueId = randomUUID();
      const nowIso = host.coordinator.nowIso();
      host.intakeStore.create({
        issueId,
        identifier: "REC-1",
        url: "https://linear.app/sim/REC-1",
        slackAudienceId: "sim",
        authorityStamp: alphaStamp,
        title: "Alpha intake",
        description: "d",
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

      host.enrollment.beginRetire("alpha", setup.projectDirs.alpha);
      host.enrollment.completeRetire("alpha");
      setup.config.tokens = setup.config.tokens.filter(t => t.id !== "viewer");

      const report = host.reconciler.reconcileNow("timer");
      assert.equal(alphaClosed, true);
      assert.equal(viewerClosed, true);
      assert.ok(report.intakeRetired.includes(issueId));
      assert.equal(betaPermit.permit.signal.aborted, false);
      betaPermit.permit.release();
    } finally {
      host.close();
    }
  });
});

test("High 11: temporary startup halt or storage unavailability defers legacy external intake instead of permanently retiring it", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      const fakeMissions = { peek: () => undefined, onChange: () => () => {} };
      const intake = new IntakeService(setup.config, host.intakeStore, fakeMissions as never, {} as never);
      const mcp = new McpRequestService(setup.config, host.intakeStore, intake, fakeMissions as never, host.groups);
      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };

      const validView = mcp.startRequest("conn-1", { requestId: randomUUID(), projectId: "alpha", objective: "Legacy valid" });
      const invalidView = mcp.startRequest("conn-1", { requestId: randomUUID(), projectId: "alpha", objective: "Legacy invalid" });
      const validRecord = host.intakeStore.list().find(r => r.request?.requestId === validView.runId)!;
      const invalidRecord = host.intakeStore.list().find(r => r.request?.requestId === invalidView.runId)!;
      host.intakeStore.update(invalidRecord.issueId, draft => {
        draft.external!.connectorId = "removed-connector";
      });

      mcp.useAuthority(authorityDeps);
      intake.useAuthority(authorityDeps);

      await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
      assert.equal(intake.migrateLegacyRecord(host.intakeStore.get(validRecord.issueId)!), "deferred");
      assert.equal(host.intakeStore.get(validRecord.issueId)?.retiredReason, undefined);
      assert.equal(intake.migrateLegacyRecord(host.intakeStore.get(invalidRecord.issueId)!), "retired");
      assert.ok(host.intakeStore.get(invalidRecord.issueId)?.retiredReason);
      await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);

      const enrollFile = join(setup.config.stateDir, "repo-enrollments.sealed");
      host.enrollment.beginRetire("alpha", setup.projectDirs.alpha);
      host.enrollment.completeRetire("alpha");
      host.enrollment.restore("alpha");
      await host.coordinator.settlePendingDrains();
      const savedEnroll = readFileSync(enrollFile, "utf8");
      unlinkSync(enrollFile);
      assert.equal(intake.migrateLegacyRecord(host.intakeStore.get(validRecord.issueId)!), "deferred");
      assert.equal(host.intakeStore.get(validRecord.issueId)?.retiredReason, undefined);

      writeFileSync(enrollFile, savedEnroll, { mode: 0o600 });
      assert.equal(intake.migrateLegacyRecord(host.intakeStore.get(validRecord.issueId)!), "migrated");
      assert.ok(host.intakeStore.get(validRecord.issueId)?.authorityStamp);
    } finally {
      host.close();
    }
  });
});

test("Medium 13: Blackboard.listForCrossProjectSink defaults to requiring recorded provenance", async () => {
  await withTempDir(async (root, clock) => {
    const setup = createSimConfig(root);
    const host = openSimHost({ config: setup.config, key: setup.key, clock });
    try {
      host.reconcileStartup();
      host.projectContexts.setContext("alpha", "a", 0);
      host.projectContexts.setContext("beta", "b", 0);
      host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Reads" }] });
      await host.coordinator.settlePendingDrains();

      const bb = new Blackboard(host.evidence);
      const untracked = bb.listForCrossProjectSink("untracked-run", "alpha", "beta", host.coordinator);
      assert.equal(untracked.ok, false);
      if (!untracked.ok) assert.equal(untracked.check.code, "provenance-unknown");

      const snap = host.projectContexts.snapshotWithProvenance("alpha", host.coordinator);
      const flow = new ProvenanceFlowState();
      for (const entry of snap.provenanceEntries.filter(item => item.sourceKind === "project-context")) {
        flow.observe(entry);
      }
      host.ledger.saveProvenance("team-run", "tracked-run", flow.toPersisted());

      const tracked = bb.listForCrossProjectSink("tracked-run", "alpha", "beta", host.coordinator);
      assert.equal(tracked.ok, true);
    } finally {
      host.close();
    }
  });
});

const settled = () => new Promise(resolve => setTimeout(resolve, 150));
const openMission = (id: string, question: string) => ({
  id, revision: 1, status: "needs-input", subtasks: [], decisions: [{ id: "d1", question, options: [] }],
}) as unknown as Mission;

async function withStatusThread(run: (world: {
  host: ReturnType<typeof openSimHost>;
  missions: Map<string, Mission>;
  sent: string[];
  request(label: string, n: number, known: boolean): IntakeRecord;
  forget(record: IntakeRecord): void;
  open(options?: { store?: IntakeStore; authority?: false; onPost?: () => void }): Promise<{ close(): void; status(eventId: string): Promise<void> }>;
}) => Promise<void>) {
  await withTempDir(async (root, clock) => {
    const thread = { channelId: "CSIM001", threadTs: "1700000000.000700" };
    const { config, key } = createSimConfig(root);
    config.intake!.slack!.requestChannelIds = [thread.channelId];
    const host = openSimHost({ config, key, clock });
    const surfaces: IntakeSlackSurface[] = [];
    try {
      host.reconcileStartup();
      host.projectContexts.setContext("alpha", "a", 0);
      await host.coordinator.settlePendingDrains();
      const authority = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const captured = captureIntakeSlackStamp(config, host.coordinator);
      assert.ok(captured.ok);
      const missions = new Map<string, Mission>(), sent: string[] = [];
      await run({
        host, missions, sent,
        request(label, n, known) {
          const missionId = randomUUID(), at = new Date(Date.parse(host.coordinator.nowIso()) + n * 1000).toISOString();
          const posted = { createdAt: at, attempts: 1, status: "sent" as const };
          missions.set(missionId, openMission(missionId, `What does ${label} export?`));
          if (known) recordInitialEntityProvenance(authority, host.projectContexts, "mission", missionId, ["alpha"]);
          return host.intakeStore.create({
            issueId: randomUUID(), identifier: label, url: `https://linear.app/sim/${label}`, title: label, description: "d",
            slackAudienceId: slackAudienceIdentity(config), authorityStamp: captured.stamp, issueCreatedAt: at, issueUpdatedAt: at,
            state: "started", rule: "owner Slack request", missionId, thread, comments: {}, questions: [{ decisionId: "d1", n }], inbound: [],
            messages: [{ key: "ack", kind: "ack", text: `Started on ${label}.`, ts: "1700000000.000701", ...posted },
              { key: "q:d1", kind: "question", text: `What does ${label} export?`, ts: "1700000000.000702", ...posted }],
            createdAt: at, updatedAt: at,
          });
        },
        forget(record) {
          mergePersistedProvenance(host.ledger, "mission", record.missionId!, [undefined], [], { treatMissingIncomingAsUnknown: true });
        },
        async open(options = {}) {
          let receive!: (envelope: SlackEnvelope) => Promise<void>;
          const client = {
            authTest: async () => ({ teamId: "TSIM001", userId: "UBOT", botId: "BBOT" }),
            connect(handle: typeof receive) { receive = handle; return { close() {}, connected: () => true }; },
            organizationChannelAllowed: async () => true,
            thread: async () => [],
            async post(_thread: unknown, text: string, _key: string, _blocks: unknown, _signal: unknown, beforeSend?: () => Promise<unknown>) {
              options.onPost?.();
              await beforeSend?.();
              sent.push(text);
              return { ts: `1700001000.${String(sent.length).padStart(6, "0")}` };
            },
          };
          const surface = new IntakeSlackSurface(config, options.store ?? host.intakeStore,
            { peek: (id: string) => missions.get(id), onChange: () => () => {} } as never, {} as never, client as never,
            { audience: { recordAllowed: () => true }, direct: () => "accepted", log: () => {}, ...(options.authority === false ? {} : { authority }) });
          surfaces.push(surface);
          await surface.start();
          return {
            close: () => surface.close(),
            status: eventId => receive({ envelopeId: randomUUID(), eventId, teamId: "TSIM001", event: { type: "message", channelType: "channel",
              channel: thread.channelId, threadTs: thread.threadTs, ts: "1700000900.000001", user: "USIMOWNER", text: "status" } }),
          };
        },
      });
    } finally {
      for (const surface of surfaces) surface.close();
      host.close();
    }
  });
}

const statusOf = (label: string, n: number) => `${label} · Waiting for owner input\n1 open decision\nQ${n}: What does ${label} export?`;

for (const refused of ["older", "newer"] as const) for (const when of ["before the status request", "at the send"] as const)
  test(`a thread status leaves out the ${refused} request when its own check refuses it ${when}, and still reports the other one (INF-807)`, async () => {
    await withStatusThread(async world => {
      const later = when === "at the send";
      const older = world.request("SIM-1", 1, later || refused === "newer"), newer = world.request("SIM-2", 2, later || refused === "older");
      const slack = await world.open(later ? { onPost: () => world.forget(refused === "older" ? older : newer) } : {});
      await slack.status("Ev-status");
      await waitFor(async () => world.sent, sent => sent.length > 0, 5000);
      await settled();
      assert.deepEqual(world.sent, [refused === "older" ? statusOf("SIM-2", 2) : statusOf("SIM-1", 1)]);
    });
  });

test("a thread status that a host stop cut in two is completed by the repeated event, and answers each request once (INF-807)", async () => {
  await withStatusThread(async world => {
    const older = world.request("SIM-1", 1, true), newer = world.request("SIM-2", 2, true), done = world.request("SIM-3", 3, true);
    world.host.intakeStore.update(done.issueId, draft => { draft.state = "finished"; });
    const stopping = new Proxy(world.host.intakeStore, { get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (name === "update" && args[0] === newer.issueId) throw new Error("The host stopped.");
        return Reflect.apply(value, target, args) as unknown;
      };
    } });
    const before = await world.open({ store: stopping });
    await assert.rejects(before.status("Ev-status"), /The host stopped/);
    await waitFor(async () => world.sent, sent => sent.length === 1, 5000);
    await settled();
    before.close();

    world.missions.set(older.missionId!, openMission(older.missionId!, "A longer question. ".repeat(200)));
    const store = new IntakeStore(world.host.config, world.host.key), after = await world.open({ store });
    await after.status("Ev-status");
    await waitFor(async () => world.sent, sent => sent.length === 2, 5000);
    for (const record of [older, newer]) store.update(record.issueId, draft => { draft.state = "finished"; });
    await after.status("Ev-status");
    await after.status("Ev-mention-of-the-same-message");
    await settled();
    assert.deepEqual([...world.sent].sort(), [statusOf("SIM-1", 1), statusOf("SIM-2", 2)]);
  });
});

test("a host without the authority answers a thread status with one message for all its requests, once (INF-807)", async () => {
  await withStatusThread(async world => {
    world.request("SIM-1", 1, false);
    world.request("SIM-2", 2, false);
    const slack = await world.open({ authority: false });
    for (const eventId of ["Ev-status", "Ev-status", "Ev-mention-of-the-same-message"]) await slack.status(eventId);
    await waitFor(async () => world.sent, sent => sent.length > 0, 5000);
    await settled();
    assert.deepEqual(world.sent, [`${statusOf("SIM-1", 1)}\n\n${statusOf("SIM-2", 2)}`]);
  });
});

for (const path of ["read", "repeated start"] as const)
  test(`the first ${path} of an old connector request withholds what the next one withholds (INF-807)`, async t => {
    await withTempDir(async (root, clock) => {
      const { config, key } = createSimConfig(root);
      const host = openSimHost({ config, key, clock });
      try {
        host.reconcileStartup();
        host.projectContexts.setContext("alpha", "a", 0);
        await host.coordinator.settlePendingDrains();
        const authority = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
        const missions = new Map<string, Mission>();
        const source = { peek: (id: string) => missions.get(id), onChange: () => () => {} } as never;
        const mcp = new McpRequestService(config, host.intakeStore, new IntakeService(config, host.intakeStore, source, {} as never), source, host.groups);
        const oldRequest = (known: boolean) => {
          const input = { requestId: randomUUID(), projectId: "alpha", objective: "Inspect alpha" };
          const { runId } = mcp.startRequest("conn-1", input);
          missions.set(runId, { ...openMission(runId, "Which table?"), result: { summary: "The table is orders.", revision: 1 } } as unknown as Mission);
          if (known) recordInitialEntityProvenance(authority, host.projectContexts, "mission", runId, ["alpha"]);
          return () => {
            const view = path === "read" ? mcp.getRequest("conn-1", runId) : mcp.startRequest("conn-1", input);
            return { questions: view.questions.map(item => item.question), result: view.result?.summary };
          };
        };
        const refused = oldRequest(false), allowed = oldRequest(true), unsaved = oldRequest(true);
        assert.ok(host.intakeStore.list().every(record => !record.authorityStamp));
        mcp.useAuthority(authority);

        assert.deepEqual([refused(), refused()], [{ questions: [], result: undefined }, { questions: [], result: undefined }]);
        assert.deepEqual(allowed(), { questions: ["Which table?"], result: "The table is orders." });
        t.mock.method(host.intakeStore, "update", () => { throw new Error("The disk is full."); });
        assert.throws(unsaved, { code: "request-unavailable" });
      } finally {
        host.close();
      }
    });
  });

test("a connector record without a stamp shows no mission content while the authority is on (INF-807)", async () => {
  await withTempDir(async (root, clock) => {
    const { config, key } = createSimConfig(root);
    const host = openSimHost({ config, key, clock });
    try {
      host.reconcileStartup();
      const authority = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      const mission = openMission(randomUUID(), "Which table?");
      const record = { issueId: randomUUID(), title: "Inspect alpha", external: { connectorId: "conn-1" } } as unknown as IntakeRecord;
      assert.equal(verifyMcpEgressProvenance(authority, record, mission), false);
      assert.equal(verifyMcpEgressProvenance(undefined, record, mission), true);
    } finally {
      host.close();
    }
  });
});
