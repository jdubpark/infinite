import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthorityStamp, ScopeKey } from "../packages/host/src/authority/types.js";
import type { HaltActor } from "../packages/host/src/halt/record.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { activeMutant, assertMutantHookApplied, installMutantHook } from "./authority-fence-sim-mutant-hook.js";

const SEED = process.env.SIM_SEED !== undefined
  ? Number(process.env.SIM_SEED)
  : Math.floor(Math.random() * 0x7fffffff);
assert.ok(Number.isSafeInteger(SEED), "SIM_SEED must be a safe integer");
const MUTANT = activeMutant();
installMutantHook(MUTANT);
const OWNER_ACTOR: HaltActor = { deviceId: "owner", label: "Owner" };

test(`authority fence seeded simulator (SIM_SEED=${SEED}${MUTANT ? `, SIM_MUTANT=${MUTANT}` : ""})`, async t => {
  console.log(`SIM_SEED=${SEED}${MUTANT ? ` SIM_MUTANT=${MUTANT}` : ""}`);
  const [
    { AUTHORITY_EPOCHS_FILE },
    { ProvenanceFlowState },
    { acquireIntakeEffect, captureIntakeSlackStamp, prepareIntakeEgress },
    { acquireAndVerifyLaunchSink, prepareSessionProvenance },
    { AuthorityFenceError, sha256Utf8 },
    { Blackboard },
    { HALT_EPOCHS_FILE, HALT_FILE },
    { KeyedQueue },
    { LiveFeed },
    { unseal, writeSealed },
    {
      VirtualClock,
      createRng,
      createSimConfig,
      createSimMissionService,
      invokeAuthorityRollbackRoute,
      openSimHost,
      runDelayedIntakeConsumers,
      runDelayedPermissionDelivery,
      runSimFeedProjection,
    },
  ] = await Promise.all([
    import("../packages/host/src/authority/epochs-store.js"),
    import("../packages/host/src/authority/provenance.js"),
    import("../packages/host/src/authority/intake-fence.js"),
    import("../packages/host/src/authority/session-provenance.js"),
    import("../packages/host/src/authority/types.js"),
    import("../packages/host/src/evidence/blackboard.js"),
    import("../packages/host/src/halt/record.js"),
    import("../packages/host/src/keyed-queue.js"),
    import("../packages/host/src/live.js"),
    import("../packages/host/src/vault.js"),
    import("./authority-fence-sim-harness.js"),
  ]);
  assertMutantHookApplied(MUTANT);

  const withTempSim = (
    fn: (ctx: { root: string; rng: ReturnType<typeof createRng>; clock: InstanceType<typeof VirtualClock> }) => Promise<void> | void,
  ) => {
    const root = mkdtempSync(join(tmpdir(), "infinite-authority-sim-"));
    const rng = createRng(SEED);
    const clock = new VirtualClock();
    return Promise.resolve()
      .then(() => fn({ root, rng, clock }))
      .finally(() => {
        rmSync(root, { recursive: true, force: true });
      });
  };

  await t.test("Scenario 1: Revoke and identical regrant across all five domains (INV-1, INV-2, INV-3)", async () => {
    await withTempSim(async ({ root, clock }) => {
      const setup = createSimConfig(root);
      let host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();

        const actor = { deviceId: "owner" };
        host.delegation.delegate("alpha", { requestId: randomUUID(), direction: "Stay inside alpha." }, actor);
        const delegStamp1 = host.coordinator.captureStamp([{ kind: "delegation", scopeId: "alpha" }]);
        const hash1 = host.coverageHash("alpha");
        const delegGen1 = delegStamp1.scopes.find(ref => ref.kind === "delegation")!.generation;

        host.delegation.revoke("alpha", { requestId: randomUUID() }, actor);
        host.delegation.delegate("alpha", { requestId: randomUUID(), direction: "Stay inside alpha." }, actor);
        const hashZeroMs = host.coverageHash("alpha");
        assert.notEqual(hashZeroMs, hash1, "INV-2: 0ms revoke + identical re-delegate must produce a distinct authorityHash");

        clock.jump(-60_000);
        host.delegation.revoke("alpha", { requestId: randomUUID() }, actor);
        host.delegation.delegate("alpha", { requestId: randomUUID(), direction: "Stay inside alpha." }, actor);
        const hashBackward = host.coverageHash("alpha");
        assert.notEqual(hashBackward, hash1, "INV-2: backward clock revoke + identical re-delegate must produce a distinct authorityHash");
        assert.notEqual(hashBackward, hashZeroMs, "INV-2: repeated identical re-delegate must remain unique");

        const delegStamp2 = host.coordinator.captureStamp([{ kind: "delegation", scopeId: "alpha" }]);
        const delegGen2 = delegStamp2.scopes.find(ref => ref.kind === "delegation")!.generation;
        assert.ok(delegGen2 > delegGen1, "INV-3: delegation generation strictly increases");
        const oldDelegCheck = host.verifyStamp(delegStamp1);
        assert.equal(oldDelegCheck.ok, false, "INV-1: work from pre-revoke delegation must stay retired after identical regrant");
        if (!oldDelegCheck.ok) assert.equal(oldDelegCheck.code, "authority-retired");
        assert.equal(host.verifyStamp(delegStamp2).ok, true, "INV-1: fresh delegation work under g2 succeeds");

        const slackStamp1 = host.coordinator.captureStamp([{ kind: "audience-slack", scopeId: "slack" }]);
        const savedWorkspaces = structuredClone(setup.config.intake!.slack!.organizationScope.workspaces);
        setup.config.intake!.slack!.organizationScope.workspaces = [savedWorkspaces[0]!];
        host.coordinator.reconcileLiveConfig(["audience-slack"]);
        clock.jump(-60_000);
        setup.config.intake!.slack!.organizationScope.workspaces = savedWorkspaces;
        host.coordinator.reconcileLiveConfig(["audience-slack"]);
        const slackStamp2 = host.coordinator.captureStamp([{ kind: "audience-slack", scopeId: "slack" }]);
        assert.ok(
          slackStamp2.scopes.find(ref => ref.kind === "audience-slack")!.generation
            > slackStamp1.scopes.find(ref => ref.kind === "audience-slack")!.generation,
          "INV-3: audience-slack generation strictly advances across identical restore",
        );
        assert.equal(host.verifyStamp(slackStamp1).ok, false, "INV-1: old Slack stamp must not revive after identical regrant");
        assert.equal(host.verifyStamp(slackStamp2).ok, true);

        const connStamp1 = host.coordinator.captureStamp([{ kind: "connector", scopeId: "conn-1" }]);
        const savedProjects = [...setup.config.mcp!.connectors[0]!.projectIds];
        setup.config.mcp!.connectors[0]!.projectIds = ["alpha"];
        host.coordinator.reconcileLiveConfig(["connector"]);
        setup.config.mcp!.connectors[0]!.projectIds = savedProjects;
        host.coordinator.reconcileLiveConfig(["connector"]);
        const connStamp2 = host.coordinator.captureStamp([{ kind: "connector", scopeId: "conn-1" }]);
        assert.equal(host.verifyStamp(connStamp1).ok, false, "INV-1: old connector stamp must not revive after identical regrant");
        assert.equal(host.verifyStamp(connStamp2).ok, true);

        const mirrorProject = host.mirrored.resolve("Projects/delta");
        const deltaStamp1 = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: mirrorProject.id }]);
        const deltaGen1 = deltaStamp1.scopes.find(ref => ref.kind === "enrollment")!.generation;
        host.retireEnrollment(mirrorProject.id, mirrorProject.path);
        host = host.restart();
        host.reconcileStartup();
        const restored = host.mirrored.resolve("Projects/delta");
        host.enrollment.restore(restored.id);
        const deltaStamp2 = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: restored.id }]);
        const deltaGen2 = deltaStamp2.scopes.find(ref => ref.kind === "enrollment")!.generation;
        assert.ok(deltaGen2 > deltaGen1 && deltaGen2 !== 1, "INV-3: mirror forget + resolve must never reset enrollment generation to 1");
        assert.equal(host.verifyStamp(deltaStamp1).ok, false, "INV-1: pre-forget enrollment work must stay retired after resolve");
        assert.equal(host.verifyStamp(deltaStamp2).ok, true);

        host.projectContexts.setContext("alpha", "alpha context", 0);
        host.projectContexts.setContext("beta", "beta context", 0);
        host.setLinksMutantAware("alpha", 0, [{ projectId: "beta", relationship: "Uses API" }]);
        const linkStamp1 = host.coordinator.captureStamp([{ kind: "context-link", scopeId: "alpha->beta" }]);
        const linkGen1 = linkStamp1.scopes.find(ref => ref.kind === "context-link")!.generation;
        host.setLinksMutantAware("alpha", 1, []);
        host.setLinksMutantAware("alpha", 2, [{ projectId: "beta", relationship: "Uses API" }]);
        const linkStamp2 = host.coordinator.captureStamp([{ kind: "context-link", scopeId: "alpha->beta" }]);
        const linkGen2 = linkStamp2.scopes.find(ref => ref.kind === "context-link")!.generation;
        assert.ok(linkGen2 > linkGen1 && linkGen2 !== 1, "INV-3: removing and re-adding identical link must never reset linkGen to 1");
        assert.equal(host.verifyStamp(linkStamp1).ok, false, "INV-1: old link stamp must stay retired after identical re-link");
        assert.equal(host.verifyStamp(linkStamp2).ok, true);
      } finally {
        host.close();
      }
    });
  });

  await t.test("Scenario 2: Delayed delivery under halt, revocation, and link removal (INV-1, INV-6)", async () => {
    await withTempSim(async ({ root, rng, clock }) => {
      const setup = createSimConfig(root);
      const host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT, dropHints: true });
      const authorityDeps = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
      let consumers: Awaited<ReturnType<typeof runDelayedIntakeConsumers>> | undefined;
      try {
        host.reconcileStartup();
        consumers = await runDelayedIntakeConsumers(host);
        host.delegation.delegate("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
        host.projectContexts.setContext("alpha", "alpha", 0);
        host.projectContexts.setContext("beta", "beta", 0);
        host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Reads" }] });

        const slackCaptured = captureIntakeSlackStamp(setup.config, host.coordinator);
        assert.equal(slackCaptured.ok, true);
        if (!slackCaptured.ok) return;
        const slackStamp = slackCaptured.stamp;
        const { prepared: linkedLaunch } = prepareSessionProvenance({
          authority: authorityDeps,
          projectContexts: host.projectContexts,
          projectId: "alpha",
          automatic: true,
          kind: "team-member-launch",
        });
        assert.equal(host.verifyStamp(slackStamp).ok, true);
        assert.equal(host.verifyStamp(linkedLaunch.authorityStamp).ok, true);

        const issueId = randomUUID();
        const at = clock.now();
        host.intakeStore.create({
          issueId,
          identifier: "SIM-1",
          url: "https://linear.app/sim/SIM-1",
          slackAudienceId: "sim",
          authorityStamp: slackStamp,
          title: "Queued Slack work",
          description: "body",
          issueCreatedAt: new Date(at).toISOString(),
          issueUpdatedAt: new Date(at).toISOString(),
          state: "queued",
          thread: { channelId: "CSIM001", threadTs: "1700000000.000100" },
          comments: {},
          messages: [{ key: "ack", kind: "ack", text: "Started", createdAt: new Date(at).toISOString(), status: "pending", attempts: 0 }],
          questions: [],
          inbound: [],
          createdAt: new Date(at).toISOString(),
          updatedAt: new Date(at).toISOString(),
        });

        const isolatedChecks = ["revoke-delegation", "remove-link", "retire-connector", "retire-slack"];
        for (let i = isolatedChecks.length - 1; i > 0; i -= 1) {
          const j = rng.int(0, i);
          [isolatedChecks[i], isolatedChecks[j]] = [isolatedChecks[j]!, isolatedChecks[i]!];
        }
        for (const ev of isolatedChecks) {
          if (ev === "revoke-delegation") {
            const { handled, answerCalls } = await runDelayedPermissionDelivery(host, "alpha", () => {
              host.delegation.revoke("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
            });
            assert.equal(handled.handled, false, "INV-6: delayed permission delivery must refuse after revocation without hints");
            assert.equal(answerCalls, 0, "INV-6: revoked permission delivery must not invoke transport");
          } else if (ev === "remove-link") {
            host.projectContexts.setLinks("alpha", { expectedVersion: 1, links: [] });
            await assert.rejects(
              () => acquireAndVerifyLaunchSink(authorityDeps, linkedLaunch),
              (err: unknown) => err instanceof AuthorityFenceError && (err.code === "authority-retired" || err.code === "link-revoked"),
              "INV-6: delayed team launch must fail after link removal without hints",
            );
          } else if (ev === "retire-connector") {
            setup.config.mcp!.connectors = [];
            host.coordinator.reconcileLiveConfig(["connector"]);
            await consumers.runLinearFile();
            assert.equal(consumers.linearCalls(), 0, "INV-6: retired connector must not invoke Linear filing transport");
            assert.throws(() => consumers.mcp.getRequest("conn-1", consumers.mcpRunId), /unavailable/);
          } else if (ev === "retire-slack") {
            host.workspacesAllowedFlag = false;
            host.coordinator.reconcileLiveConfig(["audience-slack"]);
            await consumers.runSlackDeliver();
            assert.equal(consumers.slackPostCalls(), 0, "INV-6: retired Slack audience must not invoke Slack post transport");
          }
        }

        const { prepared: preHaltLaunch } = prepareSessionProvenance({
          authority: authorityDeps,
          projectContexts: host.projectContexts,
          projectId: "alpha",
          automatic: true,
          kind: "team-member-launch",
        });
        await host.halt.engage({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR);
        await assert.rejects(
          () => acquireAndVerifyLaunchSink(authorityDeps, preHaltLaunch),
          (err: unknown) => err instanceof AuthorityFenceError && err.code === "halt-active",
        );
        await host.halt.release({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR);
        await assert.rejects(
          () => acquireAndVerifyLaunchSink(authorityDeps, preHaltLaunch),
          (err: unknown) => err instanceof AuthorityFenceError && err.code === "authority-retired",
          "INV-1: pre-halt launch stamp stays retired after halt release",
        );
      } finally {
        consumers?.close();
        host.close();
      }
    });
  });

  await t.test("Scenario 3: Quiescence barrier race and bounded timeout (INV-4, INV-5)", async () => {
    await withTempSim(async ({ root, rng, clock }) => {
      const setup = createSimConfig(root);
      const host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();
        const scope: ScopeKey = { kind: "enrollment", scopeId: "alpha" };
        const stamp = host.coordinator.captureStamp([scope]);
        const readerCount = rng.int(2, 5);
        const permits = [];
        for (let i = 0; i < readerCount; i += 1) {
          const res = await host.acquireEffect(stamp);
          assert.equal(res.ok, true);
          if (res.ok) permits.push(res.permit);
        }

        let teardownRan = false;
        let readersAtTeardown = -1;
        const drainPromise = host.fenceAfterCommit([scope], {
          drainTimeoutMs: 5_000,
          teardown: info => {
            teardownRan = true;
            if (!info.timedOut) readersAtTeardown = host.effectGate.activeEffectCount(scope);
          },
        });

        for (const permit of permits) {
          assert.equal(permit.signal.aborted, true, "active pre-fence permits must receive abort signal synchronously");
        }

        const postFence = await host.acquireEffect(stamp);
        assert.equal(postFence.ok, false, "INV-5: post-fence admission must fail immediately while draining");
        if (!postFence.ok) assert.equal(postFence.code, "authority-draining");
        assert.equal(teardownRan, false, "INV-4: teardown must not run while pre-fence permits remain active");

        for (const permit of permits) permit.release();
        const drainResult = await drainPromise;
        assert.equal(drainResult.fenced, true);
        assert.equal(teardownRan, true);
        assert.equal(readersAtTeardown, 0, "INV-4: teardown must execute strictly when activeReaders === 0");

        const hung = await host.acquireEffect(stamp);
        assert.equal(hung.ok, true);
        assert.ok(hung.ok);
        let timeoutTeardownSawTimeout = false;
        const hungDrain = host.fenceAfterCommit([scope], {
          drainTimeoutMs: 5_000,
          teardown: info => { timeoutTeardownSawTimeout = info.timedOut; },
        });
        const whileHung = await host.acquireEffect(stamp);
        assert.equal(whileHung.ok, false, "INV-5: admissions during hung drain must fail closed");
        clock.advance(5_000);
        const hungResult = await hungDrain;
        assert.equal(hungResult.fenced, false, "hung permit triggers bounded timeout without deadlocking");
        if (!hungResult.fenced) {
          assert.equal(hungResult.authorityFence, "uncertain");
          assert.ok(hungResult.remainingEffectIds.includes(hung.permit.id));
        }
        assert.equal(timeoutTeardownSawTimeout, true);
        hung.permit.release();
      } finally {
        host.close();
      }
    });
  });

  await t.test("Scenario 4: KeyedQueue + EffectGate lock-order fuzzing (zero deadlock)", async () => {
    await withTempSim(async ({ root, rng, clock }) => {
      const setup = createSimConfig(root);
      const host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();
        const goalQueue = new KeyedQueue();
        const teamQueue = new KeyedQueue();
        const realMissions = createSimMissionService(host, setup.config, setup.key);
        const yieldMicro = () => new Promise<void>(resolve => queueMicrotask(resolve));
        let pausedViaHalt = 0;

        host.halt.useServices({
          routines: { haltPause: async () => [], haltResume: async () => [] },
          goals: {
            haltPause: async () => goalQueue.enqueue("alpha", async () => { await yieldMicro(); pausedViaHalt += 1; return []; }),
            haltResume: async () => goalQueue.enqueue("alpha", async () => { await yieldMicro(); return []; }),
          },
          missions: {
            haltPause: (mark, covers) => realMissions.haltPause(mark, covers),
            haltResume: (haltId, heldBy, keep) => realMissions.haltResume(haltId, heldBy, keep),
          },
          teams: {
            haltPause: async () => teamQueue.enqueue("alpha", async () => { await yieldMicro(); return []; }),
            haltResume: async () => teamQueue.enqueue("alpha", async () => { await yieldMicro(); return []; }),
          },
        }, () => false);

        host.delegation.delegate("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
        const ops: Promise<unknown>[] = [
          host.halt.engage({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR),
          host.halt.release({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR),
        ];
        for (let step = 0; step < 30; step += 1) {
          const choice = rng.int(0, 4);
          if (choice === 0) {
            ops.push(host.halt.engage({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR));
          } else if (choice === 1) {
            ops.push(host.halt.release({ scope: "project", projectId: "alpha" }, { requestId: randomUUID() }, OWNER_ACTOR));
          } else if (choice === 2) {
            ops.push(goalQueue.enqueue("alpha", async () => {
              await yieldMicro();
              return teamQueue.enqueue("alpha", async () => {
                let stamp: AuthorityStamp | undefined;
                try { stamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]); } catch { return; }
                const res = await host.acquireEffect(stamp);
                if (!res.ok) return;
                try { await yieldMicro(); } finally { res.permit.release(); }
              });
            }));
          } else if (choice === 3) {
            ops.push(realMissions.create(
              { requestId: randomUUID(), groupId: "alpha", objective: "Fuzz mission lock order", maxSubtasks: 1, maxMinutes: 30 },
              undefined,
              undefined,
              async () => {
                await yieldMicro();
                let stamp: AuthorityStamp | undefined;
                try { stamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]); } catch { return; }
                const res = await host.acquireEffect(stamp);
                if (!res.ok) return;
                return () => res.permit.release();
              },
            ).catch(() => {}));
          } else {
            ops.push(Promise.resolve().then(() => {
              if (rng.chance(0.5)) host.delegation.revoke("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
              else host.delegation.delegate("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
            }));
          }
        }

        const settled = await Promise.race([
          Promise.all(ops).then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 5_000)),
        ]);
        assert.equal(settled, true, "KeyedQueue + EffectGate concurrent fuzzing must settle with zero deadlocks");
        assert.equal(host.effectGate.activeEffectCount(), 0, "all leaf permits released");
        assert.ok(pausedViaHalt > 0, "haltPause must have executed through KeyedQueue without deadlocking");
      } finally {
        host.close();
      }
    });
  });

  await t.test("Scenario 5: Compare-before-sink snapshot() drift and continuation provenance (INV-8, INV-9)", async () => {
    await withTempSim(async ({ root, clock }) => {
      const setup = createSimConfig(root);
      let host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();
        host.projectContexts.setContext("alpha", "alpha secret", 0);
        host.projectContexts.setContext("beta", "beta secret", 0);
        host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Calls API" }] });

        const snapWithProv = host.projectContexts.snapshotWithProvenance("alpha", host.coordinator);
        const flow = new ProvenanceFlowState();
        for (const entry of snapWithProv.provenanceEntries) flow.observe(entry);
        const preCheck = flow.snapshot(host.coordinator);

        const cleanCheck = host.compareSink(flow, preCheck, {
          kind: "session-launch",
          targetProjectId: "alpha",
          automatic: false,
        });
        assert.equal(cleanCheck.ok, true);

        flow.observe({
          sourceKind: "memory-lesson",
          projectId: "alpha",
          enrollmentGen: 1,
          contextGen: 1,
          contentDigest: sha256Utf8("late injected lesson"),
          capturedAt: host.coordinator.nowIso(),
        });
        const drifted = host.compareSink(flow, preCheck, {
          kind: "session-launch",
          targetProjectId: "alpha",
          automatic: true,
        });
        assert.equal(drifted.ok, false, "INV-8: observe() after snapshot() must reject with provenance-drifted");
        if (!drifted.ok) assert.equal(drifted.code, "provenance-drifted");

        const parentFlow = new ProvenanceFlowState();
        for (const entry of snapWithProv.provenanceEntries) parentFlow.observe(entry);
        const parentPersisted = parentFlow.toPersisted();

        const sessionAuthority = { coordinator: host.coordinator, effectGate: host.effectGate, ledger: host.ledger };
        const builtLaunch = prepareSessionProvenance({
          authority: sessionAuthority,
          projectContexts: host.projectContexts,
          projectId: "alpha",
          automatic: true,
          kind: "team-member-launch",
        });
        assert.ok(
          builtLaunch.prepared.authorityStamp.scopes.some(ref => ref.kind === "context-self" && ref.scopeId === "beta"),
          "prepared launch stamp must cover linked project context-self",
        );
        host.projectContexts.setContext("beta", "beta updated", 1);
        await assert.rejects(
          () => acquireAndVerifyLaunchSink(sessionAuthority, builtLaunch.prepared),
          (err: { code?: string }) => err.code === "authority-retired",
          "updating linked project context-self must abort prepared launch",
        );

        host.projectContexts.setLinks("alpha", { expectedVersion: 1, links: [] });
        assert.doesNotMatch(host.projectContexts.snapshot("alpha").text, /beta secret/, "new snapshot omits revoked link");

        const resumedFlow = ProvenanceFlowState.forContinuation(parentPersisted, host.coordinator, host.coordinator.nowIso());
        assert.equal(resumedFlow.carriedRetiredLink, true, "continuation marks carriedRetiredLink when parent link was revoked");
        assert.ok(resumedFlow.entries().length >= 2, "recorded parent history provenance stays preserved");

        const sameProjectResume = host.compareSink(
          resumedFlow,
          resumedFlow.snapshot(host.coordinator, [{ kind: "enrollment", scopeId: "alpha" }]),
          { kind: "session-continuation", targetProjectId: "alpha", automatic: false },
        );
        assert.equal(sameProjectResume.ok, true, "same-project manual resume succeeds while preserving history");

        for (const dest of [
          { kind: "blackboard-cross-project" as const, targetProjectId: "gamma", automatic: true },
          { kind: "intake-slack-egress" as const, audienceScope: "slack" as const, automatic: true },
          { kind: "feed-projection" as const, targetProjectId: "alpha", automatic: true },
        ]) {
          const blocked = host.compareSink(
            resumedFlow,
            resumedFlow.snapshot(host.coordinator, [{ kind: "enrollment", scopeId: "alpha" }]),
            dest,
          );
          assert.equal(blocked.ok, false, `INV-9: automatic ${dest.kind} egress with carriedRetiredLink must fail closed`);
          if (!blocked.ok) assert.equal(blocked.code, "link-revoked");
        }

        const legacyFlow = ProvenanceFlowState.fromPersisted(undefined);
        assert.equal(legacyFlow.unresolvedInput, true);
        const legacySnap = legacyFlow.snapshot(host.coordinator, [{ kind: "enrollment", scopeId: "alpha" }]);
        const legacyAuto = host.compareSink(legacyFlow, legacySnap, {
          kind: "feed-projection",
          targetProjectId: "alpha",
          automatic: true,
        });
        assert.equal(legacyAuto.ok, false, "INV-9: legacy session with unknown provenance must fail closed for automatic sharing");
        if (!legacyAuto.ok) assert.equal(legacyAuto.code, "provenance-unknown");

        const bb = new Blackboard(host.evidence);
        const bbResult = bb.listForCrossProjectSink("run-1", "alpha", "gamma", host.coordinator);
        assert.equal(bbResult.ok, false);
        if (!bbResult.ok) assert.equal(bbResult.resync, true);

        host.projectContexts.setLinks("alpha", { expectedVersion: 2, links: [{ projectId: "beta", relationship: "Shares" }] });
        await host.coordinator.settlePendingDrains();
        host.ledger.saveProvenance("team-run", "run-retired-carry", resumedFlow.toPersisted());
        const bbCarried = bb.listForCrossProjectSink("run-retired-carry", "alpha", "beta", host.coordinator);
        assert.equal(bbCarried.ok, false, "INV-9: Blackboard cross-project sink must fail closed when upstream run carries retired link");
        if (!bbCarried.ok) assert.equal(bbCarried.check.code, "link-revoked");

        const slackCap = captureIntakeSlackStamp(setup.config, host.coordinator);
        assert.equal(slackCap.ok, true);
        if (slackCap.ok) {
          const carryMissionId = randomUUID();
          host.ledger.saveProvenance("mission", carryMissionId, resumedFlow.toPersisted());
          const carryIssue = randomUUID();
          const nowIso = host.coordinator.nowIso();
          host.intakeStore.create({
            issueId: carryIssue,
            identifier: "SIM-CARRY",
            url: "https://linear.app/sim/SIM-CARRY",
            slackAudienceId: "sim",
            authorityStamp: slackCap.stamp,
            title: "Carried retired link",
            description: "body",
            issueCreatedAt: nowIso,
            issueUpdatedAt: nowIso,
            state: "started",
            missionId: carryMissionId,
            thread: { channelId: "CSIM001", threadTs: "1700000000.000200" },
            comments: {},
            messages: [],
            questions: [],
            inbound: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          const egress = prepareIntakeEgress(sessionAuthority, host.intakeStore.get(carryIssue)!, {
            destination: { kind: "intake-slack-egress", audienceScope: "slack", automatic: true },
            textForDigest: "summary",
          });
          const slackAttempt = await acquireIntakeEffect(sessionAuthority, host.intakeStore, host.intakeStore.get(carryIssue)!, {
            preparedEgress: egress,
          });
          assert.equal(slackAttempt.ok, false, "INV-9: Slack egress must inherit mission carriedRetiredLink and fail closed");
          if (!slackAttempt.ok) assert.equal(slackAttempt.code, "link-revoked");

          const unknownMissionId = randomUUID();
          const unknownIssue = randomUUID();
          host.intakeStore.create({
            issueId: unknownIssue,
            identifier: "SIM-UNKNOWN",
            url: "https://linear.app/sim/SIM-UNKNOWN",
            slackAudienceId: "sim",
            authorityStamp: slackCap.stamp,
            title: "Missing upstream provenance",
            description: "body",
            issueCreatedAt: nowIso,
            issueUpdatedAt: nowIso,
            state: "started",
            missionId: unknownMissionId,
            thread: { channelId: "CSIM001", threadTs: "1700000000.000300" },
            comments: {},
            messages: [],
            questions: [],
            inbound: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          const unknownAttempt = await acquireIntakeEffect(sessionAuthority, host.intakeStore, host.intakeStore.get(unknownIssue)!, {
            checkSlackSink: true,
          });
          assert.equal(unknownAttempt.ok, false, "INV-9: missing upstream mission provenance must fail closed on Slack egress");
          if (!unknownAttempt.ok) assert.equal(unknownAttempt.code, "provenance-unknown");

          const linkedSnap = host.projectContexts.snapshotWithProvenance("alpha", host.coordinator);
          const linkedFlow = new ProvenanceFlowState();
          for (const entry of linkedSnap.provenanceEntries) linkedFlow.observe(entry);
          const activeMissionId = randomUUID();
          host.ledger.saveProvenance("mission", activeMissionId, linkedFlow.toPersisted());
          const linkedIssue = randomUUID();
          host.intakeStore.create({
            issueId: linkedIssue,
            identifier: "SIM-LINKED",
            url: "https://linear.app/sim/SIM-LINKED",
            slackAudienceId: "sim",
            authorityStamp: slackCap.stamp,
            title: "Linked egress permit",
            description: "body",
            issueCreatedAt: nowIso,
            issueUpdatedAt: nowIso,
            state: "started",
            missionId: activeMissionId,
            thread: { channelId: "CSIM001", threadTs: "1700000000.000400" },
            comments: {},
            messages: [],
            questions: [],
            inbound: [],
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          const linkedPre = prepareIntakeEgress(sessionAuthority, host.intakeStore.get(linkedIssue)!, {
            destination: { kind: "intake-slack-egress", audienceScope: "slack", automatic: true },
            textForDigest: "linked summary",
          });
          const linkedPermit = await acquireIntakeEffect(sessionAuthority, host.intakeStore, host.intakeStore.get(linkedIssue)!, {
            preparedEgress: linkedPre,
            textForDigest: "linked summary",
          });
          assert.equal(linkedPermit.ok, true);
          if (linkedPermit.ok && linkedPermit.permit) {
            assert.equal(linkedPermit.permit.signal.aborted, false);
            host.projectContexts.setLinks("alpha", { expectedVersion: 3, links: [] });
            assert.equal(linkedPermit.permit.signal.aborted, true, "retiring accumulated context-link must cancel in-flight delivery permit");
            linkedPermit.permit.release();
          }
          await host.coordinator.settlePendingDrains();

          const makeFeedMission = (id: string): Mission => ({
            id,
            groupId: "alpha",
            groupName: "Alpha",
            repoProjectIds: ["alpha"],
            title: "Feed mission",
            objective: "Check feed provenance",
            maxSubtasks: 1,
            maxMinutes: 60,
            deadlineAt: nowIso,
            revision: 1,
            status: "needs-input",
            createdAt: nowIso,
            updatedAt: nowIso,
            lineup: {
              coordinator: { id: "c", label: "Coord", provider: "claude", tier: "strong" },
              implementers: [{ id: "i", label: "Impl", provider: "codex", tier: "light" }],
              integrator: { id: "g", label: "Int", provider: "claude", tier: "strong" },
              reviewer: { id: "r", label: "Rev", provider: "claude", tier: "strong" },
            },
            subtasks: [],
            steering: [],
            events: [],
            decisions: [{ id: randomUUID(), question: "Approve share?", answerMode: "single", options: ["Yes"], createdAt: nowIso }],
          });
          const knownFeedMissionId = randomUUID();
          const cleanAlphaSnap = host.projectContexts.snapshotWithProvenance("alpha", host.coordinator);
          const cleanAlphaFlow = new ProvenanceFlowState();
          for (const entry of cleanAlphaSnap.provenanceEntries) cleanAlphaFlow.observe(entry);
          host.ledger.saveProvenance("mission", knownFeedMissionId, cleanAlphaFlow.toPersisted());
          const { store: feedStore, projector } = await runSimFeedProjection(host, [
            makeFeedMission(unknownMissionId),
            makeFeedMission(knownFeedMissionId),
          ]);
          const feedPosts = feedStore.recentPosts(50);
          assert.equal(feedPosts.some(p => p.linkedEntity?.id === unknownMissionId), false, "INV-9: FeedProjector must withhold posts and decisions when provenance is unknown");
          assert.equal(feedStore.openDecisions().some(p => p.linkedEntity?.id === unknownMissionId), false, "INV-9: FeedProjector must withhold decision attachments when provenance is unknown");
          assert.equal(feedStore.openDecisions().some(p => p.linkedEntity?.id === knownFeedMissionId), true, "FeedProjector projects decision attachments when recorded provenance is valid");
          assert.equal(projector.provenanceAllows({ kind: "mission", id: unknownMissionId, label: "Feed mission", revision: 1 }).ok, false);
        }
      } finally {
        host.close();
      }
    });
  });

  await t.test("Scenario 6: Crash-cut recovery and rollback detection fail-closed (INV-10)", async () => {
    await withTempSim(async ({ root, clock }) => {
      const setup = createSimConfig(root);
      let host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();
        const epochsFile = join(setup.config.stateDir, HALT_EPOCHS_FILE);
        const haltFile = join(setup.config.stateDir, HALT_FILE);
        const sealedAtGen1 = readFileSync(epochsFile, "utf8");

        await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
        await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
        const genAfterRelease = host.halt.currentEpochs();
        assert.equal(genAfterRelease.readable, true);
        if (genAfterRelease.readable) assert.equal(genAfterRelease.epochs.hostGen, 3);

        const sealedAtGen3 = readFileSync(epochsFile, "utf8");
        host.evidence.write(tx => {
          const hmac = tx.index("authority-scope", "host-halt:host");
          tx.run("UPDATE authority_scopes SET generation=2 WHERE scope_key_hmac=?", hmac);
        });
        host = host.restart();
        const fastFwd = host.reconcileStartup();
        assert.ok(fastFwd.fastForwarded.some(s => s.kind === "host-halt"), "crash between sealed commit and SQLite fast-forwards SQLite");
        assert.equal(host.ledger.getScope({ kind: "host-halt", scopeId: "host" })?.generation, 3);

        writeFileSync(epochsFile, sealedAtGen3, { mode: 0o600 });
        rmSync(haltFile, { force: true });
        host = host.restart();
        const crashCutReport = host.reconcileStartup();
        assert.equal(crashCutReport.rollbacks.length, 0, "halt.sealed missing after halt-epochs.sealed write recovers monotonically");

        writeFileSync(epochsFile, sealedAtGen1, { mode: 0o600 });
        host = host.restart();
        const rollbackReport = host.reconcileStartup();
        assert.ok(
          rollbackReport.rollbacks.some(entry => entry.scope.kind === "host-halt"),
          "INV-10: rolled-back halt-epochs.sealed below SQLite generation must trigger rollback detection",
        );
        assert.equal(host.coordinator.isRollbackLatched({ kind: "host-halt", scopeId: "host" }), true, "INV-10: host-halt must be latched");
        assert.ok(
          host.auditEntries.some(entry => entry.action === "authority.rollback-detected"),
          "INV-10: audit hook must record authority.rollback-detected",
        );
        assert.throws(
          () => host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]),
          (err: { code?: string }) => err.code === "authority-rollback-detected",
          "INV-10: admissions must fail closed with authority-rollback-detected",
        );

        const emergencyHalt = await host.halt.engage({ scope: "host", reason: "Emergency halt during rollback" }, { requestId: randomUUID() }, OWNER_ACTOR);
        assert.equal(emergencyHalt.engaged, true, "HaltService.engage() remains operational even under rollback latch");
        await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);
        await host.halt.engage({ scope: "host", reason: "Second halt" }, { requestId: randomUUID() }, OWNER_ACTOR);
        await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, OWNER_ACTOR);

        host = host.restart();
        const postRestartReport = host.reconcileStartup();
        assert.ok(
          postRestartReport.rollbacks.some(entry => entry.scope.kind === "host-halt"),
          "INV-10: persisted rollback hold must survive emergency engage/release and restart until owner recovery",
        );
        assert.equal(host.coordinator.isRollbackLatched({ kind: "host-halt", scopeId: "host" }), true);
        assert.throws(
          () => host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]),
          (err: { code?: string }) => err.code === "authority-rollback-detected",
          "INV-10: admissions must stay blocked after restart until explicit owner recovery",
        );
        const deniedRecover = await invokeAuthorityRollbackRoute(
          host.coordinator,
          "POST",
          "/api/authority/rollback/recover",
          "viewer",
          { kind: "host-halt", scopeId: "host" },
        );
        assert.equal(deniedRecover.status, 403, "non-owner cannot invoke rollback recovery route");
        const listHolds = await invokeAuthorityRollbackRoute(host.coordinator, "GET", "/api/authority/rollback", "owner");
        assert.equal(listHolds.status, 200);
        assert.ok(Array.isArray(listHolds.body.holds) && listHolds.body.holds.length >= 1);
        const recovered = await invokeAuthorityRollbackRoute(
          host.coordinator,
          "POST",
          "/api/authority/rollback/recover",
          "owner",
          { kind: "host-halt", scopeId: "host" },
        );
        assert.equal(recovered.status, 200);
        assert.equal(recovered.body.recovered, true);
        assert.equal(host.coordinator.isRollbackLatched({ kind: "host-halt", scopeId: "host" }), false);

        const crashMirror = host.mirrored.resolve("Projects/interrupted-forget");
        const crashMirrorStamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: crashMirror.id }]);
        host.enrollment.beginRetire(crashMirror.id, crashMirror.path);
        const otherEnroll = await host.enrollment.enroll("alpha", {
          requestId: randomUUID(),
          revision: 0,
          team: { checks: [{ command: process.execPath, args: ["-e", "process.exit(0)"] }] },
        });
        assert.ok(otherEnroll.view.revision >= 1);
        assert.ok(
          host.enrollment.listPendingRetirements().some(item => item.projectId === crashMirror.id),
          "unrelated persistUpdate must preserve pendingRetirements for other projects",
        );
        host = host.restart();
        host.reconcileStartup();
        assert.equal(host.mirrored.isMirrored(crashMirror.id), false, "interrupted mirror forget completes on restart before admissions");
        assert.equal(host.verifyStamp(crashMirrorStamp).ok, false, "interrupted mirror forget permanently retires pre-crash stamp");
      } finally {
        host.close();
      }
    });
  });

  await t.test("Scenario 7: Dropped-hint reconciliation and ScopedDisconnect (INV-6, INV-7)", async () => {
    await withTempSim(async ({ root, clock }) => {
      const setup = createSimConfig(root);
      const host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT, dropHints: true });
      const feed = new LiveFeed({
        sessions: async () => ({ sessions: [{ id: "s1", tick: clock.now() }] }),
        teams: () => ({ teams: [] }),
        session: async () => ({}),
        events: async () => ({ events: [], cursor: 0, more: false }),
      }, 5000);
      try {
        host.reconcileStartup();
        const stampOld = host.coordinator.captureStamp([{ kind: "device-auth", scopeId: "owner" }], { allowHalted: true });
        assert.equal(host.verifyStamp(stampOld, { allowHalted: true }).ok, true);

        let oldClosed = false;
        let oldFramesAfterRevoke = 0;
        let revoked = false;
        const unsubOld = feed.subscribe(
          ["sessions"],
          0,
          () => { if (revoked) oldFramesAfterRevoke += 1; },
          {
            stamp: stampOld,
            verify: s => host.verifyStamp(s, { allowHalted: true }),
            effectGate: host.effectGate,
            reconciler: host.reconciler,
            allowHalted: true,
            onRevoked: () => { oldClosed = true; },
          },
        );
        await new Promise<void>(resolve => setImmediate(resolve));

        const savedOwner = setup.config.tokens.find(t => t.id === "owner")!;
        setup.config.tokens = setup.config.tokens.filter(t => t.id !== "owner");
        host.coordinator.reconcileLiveConfig(["device-auth"]);
        revoked = true;

        const immediateVerdict = host.verifyStamp(stampOld, { allowHalted: true });
        assert.equal(immediateVerdict.ok, false, "INV-6: immediate revocation holds before drain and with 100% hints dropped");
        await host.coordinator.settlePendingDrains();
        assert.ok(host.hintBus.dropped > 0, "100% of WorkChangeBus hints were dropped");

        setup.config.tokens.push({ ...savedOwner });
        host.coordinator.reconcileLiveConfig(["device-auth"]);
        await host.coordinator.settlePendingDrains();
        const stampFresh = host.coordinator.captureStamp([{ kind: "device-auth", scopeId: "owner" }], { allowHalted: true });
        let freshClosed = false;
        const unsubFresh = feed.subscribe(
          ["sessions"],
          0,
          () => {},
          {
            stamp: stampFresh,
            verify: s => host.verifyStamp(s, { allowHalted: true }),
            effectGate: host.effectGate,
            reconciler: host.reconciler,
            allowHalted: true,
            onRevoked: () => { freshClosed = true; },
          },
        );

        const report = host.reconcileNow("timer");
        assert.equal(oldClosed, true, "INV-7: periodic reconciler closes retired handle");
        assert.equal(freshClosed, false, "INV-7: ScopedDisconnect keeps fresh regrant handle open");
        assert.equal(oldFramesAfterRevoke, 0, "INV-6: zero stale frames emitted after revocation");
        assert.equal(report.handlesClosed.length, 1, "INV-7: exactly the retired handle was closed");
        unsubOld();
        unsubFresh();
      } finally {
        feed.close();
        host.close();
      }
    });
  });

  await t.test("Scenario 8: Unreadable authority storage fails closed with authority-unavailable", async () => {
    await withTempSim(async ({ root, clock }) => {
      const setup = createSimConfig(root);
      let host = openSimHost({ config: setup.config, key: setup.key, clock, mutant: MUTANT });
      try {
        host.reconcileStartup();
        host.delegation.delegate("alpha", { requestId: randomUUID() }, { deviceId: "owner" });
        host.projectContexts.setContext("alpha", "hello", 0);

        const slackStamp = host.coordinator.captureStamp([{ kind: "audience-slack", scopeId: "slack" }]);
        const delegStamp = host.coordinator.captureStamp([{ kind: "delegation", scopeId: "alpha" }]);
        const ctxStamp = host.coordinator.captureStamp([{ kind: "context-self", scopeId: "alpha" }]);
        const enrollStamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: "alpha" }]);

        host.workspaceBindingsThrow = true;
        const wbVerdict = host.verifyStamp(slackStamp);
        assert.equal(wbVerdict.ok, false);
        if (!wbVerdict.ok) assert.equal(wbVerdict.code, "authority-unavailable");
        const wbCtx = host.verifyStamp(ctxStamp);
        assert.equal(wbCtx.ok, false);
        if (!wbCtx.ok) assert.equal(wbCtx.code, "authority-unavailable");
        host.workspaceBindingsThrow = false;

        const targets: Array<{ file: string; stamp: AuthorityStamp; label: string }> = [
          { file: join(setup.config.stateDir, AUTHORITY_EPOCHS_FILE), stamp: slackStamp, label: "authority-epochs.sealed" },
          { file: join(setup.config.stateDir, "permission-delegations", "state.sealed"), stamp: delegStamp, label: "permission-delegations/state.sealed" },
          { file: join(setup.config.stateDir, "contexts", "alpha.sealed"), stamp: ctxStamp, label: "contexts/alpha.sealed" },
          { file: join(setup.config.stateDir, HALT_EPOCHS_FILE), stamp: enrollStamp, label: "halt-epochs.sealed" },
        ];

        for (const target of targets) {
          const backup = readFileSync(target.file, "utf8");
          try {
            writeFileSync(target.file, "tampered-ciphertext", { mode: 0o600 });
            const verdict = host.verifyStamp(target.stamp);
            assert.equal(verdict.ok, false, `tampered ${target.label} must fail closed`);
            if (!verdict.ok) {
              assert.equal(verdict.code, "authority-unavailable", `tampered ${target.label} must report authority-unavailable`);
              assert.equal(verdict.retryable, true);
            }
          } finally {
            writeFileSync(target.file, backup, { mode: 0o600 });
            host.coordinator.epochsStore.reload();
          }
        }

        const enrollFile = join(setup.config.stateDir, "repo-enrollments.sealed");
        const m = host.mirrored.resolve("Projects/tamper-check");
        const mStamp = host.coordinator.captureStamp([{ kind: "enrollment", scopeId: m.id }]);
        host.enrollment.retire(m.id, m.path);
        const enrollBackup = readFileSync(enrollFile, "utf8");
        try {
          writeFileSync(enrollFile, "tampered-enrollments", { mode: 0o600 });
          const verdict = host.verifyStamp(mStamp);
          assert.equal(verdict.ok, false);
          if (!verdict.ok) assert.equal(verdict.code, "authority-unavailable");
          rmSync(enrollFile, { force: true });
          const missing1 = host.verifyStamp(mStamp);
          const missing2 = host.verifyStamp(mStamp);
          assert.equal(missing1.ok, false);
          assert.equal(missing2.ok, false, "missing previously loaded repo-enrollments.sealed must keep failing closed on consecutive reads");
          if (!missing2.ok) assert.equal(missing2.code, "authority-unavailable");
        } finally {
          writeFileSync(enrollFile, enrollBackup, { mode: 0o600 });
        }

        const haltFile = join(setup.config.stateDir, HALT_FILE);
        rmSync(haltFile, { force: true });
        mkdirSync(haltFile);
        try {
          const ioVerdict = host.verifyStamp(enrollStamp);
          assert.equal(ioVerdict.ok, false, "unreadable halt.sealed (I/O error) must fail closed");
          if (!ioVerdict.ok) {
            assert.equal(ioVerdict.code, "authority-unavailable");
            assert.equal(ioVerdict.retryable, true);
          }
        } finally {
          rmSync(haltFile, { recursive: true, force: true });
        }

        const epochsFile = join(setup.config.stateDir, AUTHORITY_EPOCHS_FILE);
        const epochsAtGen1 = readFileSync(epochsFile, "utf8");
        setup.config.mcp!.connectors[0]!.projectIds = ["alpha"];
        host.coordinator.reconcileLiveConfig(["connector"]);
        const connGen2Stamp = host.coordinator.captureStamp([{ kind: "connector", scopeId: "conn-1" }]);
        const deviceGen1Stamp = host.coordinator.captureStamp([{ kind: "device-auth", scopeId: "owner" }]);
        writeFileSync(epochsFile, "corrupt-during-outage", { mode: 0o600 });
        const duringOutage = host.verifyStamp(connGen2Stamp);
        assert.equal(duringOutage.ok, false);
        if (!duringOutage.ok) assert.equal(duringOutage.code, "authority-unavailable");
        writeFileSync(epochsFile, epochsAtGen1, { mode: 0o600 });
        const deviceLookupFirst = host.verifyStamp(deviceGen1Stamp);
        assert.equal(deviceLookupFirst.ok, true, "unchanged device-auth scope still passes after recovery");
        const afterRolledBackRecovery = host.verifyStamp(connGen2Stamp);
        assert.equal(afterRolledBackRecovery.ok, false, "recovering from unreadable with rolled-back file must trigger rollback detection even after a different scope lookup");
        if (!afterRolledBackRecovery.ok) assert.equal(afterRolledBackRecovery.code, "authority-rollback-detected");

        host.projectContexts.setContext("beta", "beta legacy check", 0);
        host.projectContexts.setLinks("alpha", { expectedVersion: 0, links: [{ projectId: "beta", relationship: "Initial" }] });
        const linksFile = join(setup.config.stateDir, "context-links", "alpha.sealed");
        const storedLinks = unseal<{ version: number; root: string; binding: unknown; links: Array<Record<string, unknown>> }>(
          setup.key,
          "context-links:alpha",
          readFileSync(linksFile, "utf8"),
        );
        delete storedLinks.links[0]!.linkGen;
        writeSealed(linksFile, setup.key, "context-links:alpha", storedLinks);
        host.projectContexts.setLinks("alpha", { expectedVersion: 1, links: [{ projectId: "beta", relationship: "Updated" }] });
        const replacedLinkState = host.projectContexts.linkScopeState("alpha", "beta");
        assert.equal(replacedLinkState?.generation, 2, "replacing a legacy link without linkGen must advance to generation 2");

        assert.ok(
          host.tracer.events.some(event => event.kind === "authority.advanced"),
          "conformance tracer must record authority.advanced events",
        );
      } finally {
        host.close();
      }
    });
  });
});
