import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeHaltEpochDigest } from "@infinite/remote";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { AuditChain, permissionAuditPort } from "../packages/host/src/evidence/audit-chain.js";
import { PermissionJournal, permissionJournalModule } from "../packages/host/src/evidence/permission-journal.js";
import { EvidenceDeliveryLedger, InteractivePermissionDelivery, permissionDeliveryModule } from "../packages/host/src/permission-delivery.js";
import { HostPermissionPipeline, openPermissionPipelineState } from "../packages/host/src/permission-pipeline.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import {
  HALT_EPOCHS_FILE,
  HALT_FILE,
  haltEpochsDigest,
  haltRecordDigest,
  MAX_RECEIPTS,
  readHaltEpochs,
  readHaltRecord,
  trimHaltReceipts,
  writeHaltEpochs,
  writeHaltRecord,
  type HaltEntry,
  type HaltReceiptV2,
} from "../packages/host/src/halt/record.js";
import { AuditService } from "../packages/host/src/audit/service.js";
import { readResolvePhase, setRestorePhaseInTx } from "../packages/host/src/audit/ceremony.js";
import { writeRestoreMarker, repairAuditChain } from "../packages/host/src/audit/restore-marker.js";
import { EvidenceError, type EvidenceModule } from "../packages/host/src/evidence/types.js";
import { RelayDelivery } from "../packages/host/src/relay-delivery.js";
import { TeamPublisher } from "../packages/host/src/team-publisher.js";
import { finishPublication, initialPublication, type RelayTarget } from "../packages/host/src/relay-publication-state.js";
import { observeRemoteBranchCommit, publishTeamHeadDetailed, TeamError } from "../packages/host/src/team-workspace.js";
import { createApp } from "../packages/host/src/server.js";
import type { Config } from "../packages/host/src/types.js";
import {
  dropSqliteTrigger,
  installSqliteAbortTrigger,
  makeSimGroups,
  makeSimPermissionRequest,
  OWNER_ACTOR,
  simConfig,
  SimPermissionCore,
} from "./fixtures/audit-chain-sim-helpers.js";
import { AuditSimHarness } from "./fixtures/audit-chain-sim-model.js";

test("B1: interactive permission delivery commits ledger, journal, and audit atomically and returns uncertain on terminal failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-b1-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    const config = simConfig(stateDir);
    const dbPath = evidenceDatabasePath(stateDir);
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    const halt = new HaltService({ config, key, deferEpochMint: true });
    const audit = new AuditService({ stateDir, vaultKey: key, store, chain, halt });
    halt.useAudit(audit.haltAudit());
    await audit.reconcile();

    store.register(permissionJournalModule);
    store.register(permissionDeliveryModule);
    const journal = new PermissionJournal(store);
    const state = openPermissionPipelineState(store)!;
    const delegation = new PermissionDelegationService(config, key, makeSimGroups(stateDir) as never, { audit: { store, chain } });
    delegation.delegate("ws-1", { requestId: randomUUID() }, { deviceId: OWNER_ACTOR.deviceId });
    const pipeline = new HostPermissionPipeline({
      core: new SimPermissionCore(),
      journal,
      delegation,
      state,
      halted: () => false,
      haltEpoch: pid => halt.epoch(pid),
      auditGate: audit.gate,
    });
    const ledger = new EvidenceDeliveryLedger(store, Date.now, permissionAuditPort(chain));
    const delivery = new InteractivePermissionDelivery({
      pipeline: () => pipeline,
      ledger,
      auditGate: audit.gate,
    });

    installSqliteAbortTrigger(dbPath, "fail_b1_receipt", "NEW.action = 'permission.delivery.receipt'");
    let answers = 0;
    const req = makeSimPermissionRequest("req-b1-1", "demo", "npm test");
    const target = {
      request: req,
      check: async () => ({ ok: true as const, accept: 0, reject: 1 }),
      answer: async () => { answers += 1; return "delivered" as const; },
    };
    let handled;
    try {
      handled = await delivery.handle(target);
    } finally {
      dropSqliteTrigger(dbPath, "fail_b1_receipt");
    }

    assert.equal(answers, 1);
    assert.equal(handled.handled, true);
    if (handled.handled) {
      assert.equal(handled.result, "undeliverable");
      assert.equal(handled.delivery, "uncertain", "terminal tx failure must return uncertain, never receipt");
    }
    const ledgerRow = ledger.get("req-b1-1");
    assert.equal(ledgerRow?.state, "intent", "ledger remains intent after rolled-back terminal tx");
    const journalDeliveries = journal.deliveries(ledgerRow!.decisionId);
    assert.deepEqual(journalDeliveries.map(d => d.kind), ["intent"], "journal must not contain receipt when terminal tx fails");
    const auditActions = store.read(db => db.all<{ action: string }>(
      "SELECT action FROM audit_chain WHERE action LIKE 'permission.delivery.%' ORDER BY seq ASC",
    ).map(r => r.action));
    assert.deepEqual(auditActions, ["permission.delivery.intent"]);

    const retry = await delivery.handle(target);
    assert.equal(answers, 1, "retry stays fenced without re-answering");
    assert.equal(retry.handled && retry.delivery, "uncertain");
    audit.stop();
    halt.stop();
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B2: epoch write success followed by halt write failure marks chain-lag, suppresses stale checkpoint, and reconciles live without restart", async () => {
  const sim = new AuditSimHarness(4001);
  try {
    await sim.boot();
    sim.audit.start();
    const beforeCkpt = sim.audit.checkpoint()!;
    assert.ok(beforeCkpt);

    sim.failNextRecordWrite = true;
    await assert.rejects(
      () => sim.halt.engage({ scope: "project", projectId: "demo" }, { requestId: randomUUID(), reason: "b2-live" }, OWNER_ACTOR),
      (err: unknown) => err instanceof TeamError && err.code === "write-failed",
    );
    const gateImmediate = sim.audit.gate.state();
    assert.equal(gateImmediate.state, "held");
    if (gateImmediate.state === "held") assert.ok(gateImmediate.reasons.includes("chain-lag"));
    assert.equal(sim.audit.checkpoint(), undefined, "stale checkpoint must not be served during chain-lag");

    const deadline = Date.now() + 3000;
    while (sim.audit.gate.state().state !== "consistent" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(sim.audit.gate.state().state, "consistent", "live process must reconcile without restart");
    const afterCkpt = sim.audit.checkpoint()!;
    const diskEp = readHaltEpochs(join(sim.stateDir, HALT_EPOCHS_FILE), sim.key);
    assert.equal(diskEp.state, "readable");
    if (diskEp.state === "readable") {
      assert.equal(afterCkpt.checkpoint.haltEpochDigest, computeHaltEpochDigest(diskEp.epochs));
      assert.ok(afterCkpt.checkpoint.haltEpochRevision > beforeCkpt.checkpoint.haltEpochRevision);
    }
    const verified = sim.chain.verifyFromGenesis();
    assert.equal(verified.ok, true);
  } finally {
    sim.cleanup();
  }
});

test("H1: shutdown while slow anchor startup reconciliation is pending prevents post-close service restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-h1-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let appBundle: ReturnType<typeof createApp> | undefined;
  try {
    const slowScript = join(dir, "slow-anchor.mjs");
    const { writeFileSync, chmodSync } = await import("node:fs");
    writeFileSync(slowScript, `#!${process.execPath}\nsetTimeout(() => process.exit(0), 600);\n`, { mode: 0o700 });
    chmodSync(slowScript, 0o700);
    const config: Config = {
      ...simConfig(stateDir),
      audit: { anchor: { command: [slowScript], timeoutMs: 2000 } },
    };
    appBundle = createApp(config, key);
    await new Promise<void>(resolve => appBundle!.server.listen(0, "127.0.0.1", () => resolve()));
    await appBundle.closeConnections();
    await new Promise<void>(resolve => appBundle!.server.close(() => resolve()));
    await appBundle.auditReady.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(appBundle.server.listening, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H2: genesis chunks large active halt sets above 64 KiB and verifyFromGenesis reconstructs every halt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-h2-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    const config = simConfig(stateDir);
    const longReason = "r".repeat(480);
    const halts: HaltEntry[] = Array.from({ length: 200 }, (_, i) => ({
      haltId: randomUUID(),
      scope: "project" as const,
      projectId: `proj-${String(i).padStart(4, "0")}`,
      at: 1_700_000_000_000 + i,
      reason: longReason,
      requestId: randomUUID(),
      by: OWNER_ACTOR,
      settled: true,
    }));
    const epochs = {
      version: 2 as const,
      revision: 0,
      host: randomUUID(),
      hostGen: 1,
      projects: Object.fromEntries(halts.map(h => [h.scope === "project" ? h.projectId : "host", randomUUID()])),
      projectGens: Object.fromEntries(halts.map(h => [h.scope === "project" ? h.projectId : "host", 1])),
    };
    const record = { version: 2 as const, revision: 0, halts, receipts: [] };
    writeHaltEpochs(join(stateDir, HALT_EPOCHS_FILE), key, epochs);
    writeHaltRecord(join(stateDir, HALT_FILE), key, record);

    store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    const halt = new HaltService({ config, key, deferEpochMint: true });
    const audit = new AuditService({ stateDir, vaultKey: key, store, chain, halt });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();

    assert.equal(audit.gate.state().state, "consistent");
    const verified = chain.verifyFromGenesis();
    assert.equal(verified.ok, true);
    if (verified.ok && !verified.empty) {
      assert.ok(verified.head.seq >= 3, "large halt set must split across genesis and chunk rows");
      assert.equal(verified.halt.halts.length, 200, "all 200 halts reconstructed from chunks");
      assert.equal(verified.halt.side.haltDigest, haltRecordDigest(record));
      assert.equal(verified.halt.side.haltEpochDigest, haltEpochsDigest(epochs));
    }
    audit.stop();
    halt.stop();
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H3 and H4: hold resolution defers receipt until file rewrites succeed, resumes idempotently, and advances witness without false alarm", async () => {
  const sim = new AuditSimHarness(4002);
  try {
    await sim.boot();
    sim.anchor.available = false;
    const snap = await sim.takeSnapshot();
    await sim.engage("project", "demo", "ahead-on-disk");
    await sim.restoreSnapshot(snap, "sqlite-only");
    const heldGate = sim.audit.gate.state();
    assert.equal(heldGate.state, "held");
    if (heldGate.state === "held") assert.ok(heldGate.reasons.includes("halt-ahead-unverified"));

    const witness = sim.witnesses[0]!;
    const pinned = await sim.refreshWitness(witness);
    assert.equal(pinned.alarmed, false);

    const resolveReqId = randomUUID();
    sim.failNextRecordWrite = true;
    assert.throws(
      () => sim.audit.resolveHolds({ requestId: resolveReqId, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId }),
      (err: unknown) => err instanceof TeamError && err.code === "write-failed",
    );
    assert.ok(readResolvePhase(sim.chain), "resolve_phase remains persisted after failed file write");
    const afterFailGate = sim.audit.gate.state();
    assert.equal(afterFailGate.state, "held");
    if (afterFailGate.state === "held") assert.ok(afterFailGate.reasons.includes("chain-lag"));

    const resolved = sim.audit.resolveHolds({ requestId: resolveReqId, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId });
    assert.equal(resolved.gate.state, "consistent");
    assert.equal(readResolvePhase(sim.chain), undefined);

    const replayed = sim.audit.resolveHolds({ requestId: resolveReqId, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId });
    assert.equal(replayed.gate.state, "consistent");

    const afterWitness = await sim.refreshWitness(witness);
    assert.equal(afterWitness.alarmed, false, "H4: witness advances cleanly across halt.observed + chain.resolved");
    assert.equal(witness.record?.alarm, undefined);
    assert.equal(witness.record?.signed.checkpoint.haltRevision, sim.halt.snapshot().haltRevision);
  } finally {
    sim.cleanup();
  }
});

test("H6: repairAuditChain clears stale awaiting-ack restore_phase so startup declares repair restore", async () => {
  const sim = new AuditSimHarness(4003);
  try {
    await sim.boot();
    sim.store.write(tx => setRestorePhaseInTx(tx, sim.chain, {
      restoreId: randomUUID(),
      stage: "awaiting-ack",
      path: "B",
    }));
    const snap = sim.halt.snapshot();
    const dbPath = evidenceDatabasePath(sim.stateDir);
    sim.shutdown();
    repairAuditChain({
      databasePath: dbPath,
      vaultKey: sim.key,
      baseline: {
        haltRevision: snap.haltRevision,
        haltDigest: snap.haltDigest,
        haltEpochRevision: snap.haltEpochRevision,
        haltEpochDigest: snap.haltEpochDigest,
      },
      halts: snap.recordState.state === "readable" ? snap.recordState.record.halts : [],
      epochs: snap.epochsState.state === "readable" ? snap.epochsState.epochs : undefined,
    });
    await sim.boot();
    const current = sim.audit.restoreCurrent();
    assert.ok(current, "startup must declare a new repair restore even when prior restore_phase existed");
    assert.equal(current.reason, "Chain repaired");
    assert.equal(current.acknowledged, undefined);
    sim.audit.ackRestore({
      requestId: randomUUID(),
      restoreId: current.restoreId,
      confirm: "restored-from-backup",
    }, { deviceId: OWNER_ACTOR.deviceId });
    assert.equal(sim.audit.gate.state().state, "consistent");
  } finally {
    sim.cleanup();
  }
});

test("H7: RelayDelivery distinguishes confirmed remote + local save failure and uncertain remote outcomes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-h7-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    store = new EvidenceStore({ databasePath: evidenceDatabasePath(stateDir), vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    const auditOpt = { store, chain, gate: { state: () => ({ state: "consistent" as const }), allows: () => true } };

    const makeRelay = (mode: "uncertain" | "save-fail") => {
      let saves = 0;
      const host = {
        records: new Map(),
        config: { ...simConfig(stateDir), teams: { github: { proxyUrl: "http://127.0.0.1:1" } } },
        options: { audit: auditOpt },
        relayPermissions: () => undefined,
        save: () => {
          saves += 1;
          if (mode === "save-fail" && saves >= 2) throw new Error("disk full on finish save");
        },
        assertBudget: () => {},
        manager: { projectContexts: () => [] },
      };
      const relay = new RelayDelivery(host as never, async () => {
        if (mode === "uncertain") {
          throw new TeamError(409, "relay-publisher-uncertain", "uncertain remote");
        }
        return {
          state: "open" as const,
          baseHeadCommit: "a".repeat(40),
          headCommit: "b".repeat(40),
          pullRequestUrl: "https://github.com/org/repo/pull/1",
          checks: "passing" as const,
        };
      });
      relay.open();
      return { relay, host };
    };

    const target: RelayTarget = {
      runId: "run-h7",
      memberId: "m-1",
      revision: 1,
      round: 1,
      scope: {
        projectId: "demo",
        sessionId: "s-1",
        delivery: { mode: "pr", repository: "org/repo", baseBranch: "main" },
        branch: "team/run-h7",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
      },
    };
    const absentState = finishPublication(target, initialPublication(target), "inspect", {
      state: "absent",
      baseHeadCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
    });
    const run = {
      id: "run-h7",
      projectId: "demo",
      status: "running",
      branch: "team/run-h7",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      revision: 1,
      round: 1,
      relayApplied: true,
      relayAuthority: "auth-1",
      delivery: { mode: "pr" as const, repository: "org/repo", baseBranch: "main" },
      members: [{
        memberId: "m-1",
        runId: "run-h7",
        role: "delivery" as const,
        status: "running" as const,
        sessionId: "s-1",
        revision: 1,
        baseCommit: "b".repeat(40),
        workspace: stateDir,
      }],
    };
    const stored = { run, deliveryAttempt: { memberId: "m-1", revision: 1, headCommit: "b".repeat(40), relay: absentState } };
    const session = { id: "s-1", projectId: "demo", team: { runId: "run-h7", memberId: "m-1", role: "delivery", revision: 1 }, runtime: { transport: "sprite" } };

    for (const mode of ["save-fail", "uncertain"] as const) {
      const { relay, host } = makeRelay(mode);
      const clone = structuredClone(stored);
      host.records.set("run-h7", clone);
      (relay as unknown as { current: () => boolean }).current = () => true;
      (relay as unknown as { target: () => RelayTarget }).target = () => target;
      await assert.rejects(() => relay.request(session as never, "create"));
    }

    const results = store.read(db => db.all<{ seq: number; encrypted_detail: string }>(
      "SELECT seq, encrypted_detail FROM audit_chain WHERE action = 'delivery.publish.result' ORDER BY seq ASC",
    ).map(row => db.open<{ detail: Record<string, unknown> }>("audit_chain", String(row.seq), row.encrypted_detail).detail));
    assert.equal(results.length, 2);
    assert.equal(results[0]!.remoteOutcome, "confirmed");
    assert.equal(results[0]!.published, true);
    assert.equal(results[0]!.localPersisted, false);
    assert.equal(results[1]!.remoteOutcome, "uncertain");
    assert.equal(results[1]!.published, false);
    assert.equal(results[1]!.localPersisted, false);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1: EvidenceStore retries transient module migration failures on an already-open DB without retrying permanent incompatibility", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-m1-"));
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    const dbPath = evidenceDatabasePath(dir);
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    let transientAttempts = 0;
    const transientMod: EvidenceModule = {
      name: "transient-mod",
      version: 1,
      readVersion: 1,
      migrate(tx) {
        transientAttempts += 1;
        if (transientAttempts === 1) throw new EvidenceError("unavailable", "busy");
        tx.exec("CREATE TABLE IF NOT EXISTS transient_t (id INTEGER PRIMARY KEY)");
      },
      counts: () => ({}),
    };
    let futureAttempts = 0;
    const futureMod: EvidenceModule = {
      name: "future-mod",
      version: 1,
      readVersion: 1,
      migrate() { futureAttempts += 1; },
      counts: () => ({}),
    };
    store.write(tx => {
      tx.run("INSERT INTO schema_modules (name, version, read_version) VALUES ('future-mod', 99, 99)");
    });
    store.register(transientMod);
    store.register(futureMod);
    assert.equal(store.status().modules["transient-mod"], "unavailable");
    assert.equal(store.status().modules["future-mod"], "unavailable");

    assert.equal(store.tryReopen(key), true);
    assert.equal(store.status().modules["transient-mod"], "ready");
    assert.equal(store.status().modules["future-mod"], "unavailable");
    assert.equal(transientAttempts, 2);
    assert.equal(futureAttempts, 0);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M2: receipt cap evicts only settled receipts and preserves all unsettled release receipts across reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-m2-"));
  const key = randomBytes(32);
  try {
    const unsettledRelease: HaltReceiptV2 = {
      requestId: randomUUID(),
      action: "release",
      fingerprint: "a".repeat(64),
      haltId: randomUUID(),
      changed: true,
      at: 1000,
      by: OWNER_ACTOR,
      settled: false,
      outcomes: [],
      revision: 1,
      audit: "recorded",
    };
    const settledList: HaltReceiptV2[] = Array.from({ length: MAX_RECEIPTS + 15 }, (_, i) => ({
      requestId: randomUUID(),
      action: "engage",
      fingerprint: "b".repeat(64),
      haltId: randomUUID(),
      changed: false,
      at: 2000 + i,
      by: OWNER_ACTOR,
      settled: true,
      outcomes: [],
    }));
    const trimmed = trimHaltReceipts([unsettledRelease, ...settledList]);
    assert.equal(trimmed.length, MAX_RECEIPTS + 1);
    assert.equal(trimmed[0]!.requestId, unsettledRelease.requestId);
    assert.equal(trimmed.filter(r => r.settled).length, MAX_RECEIPTS);

    const file = join(dir, HALT_FILE);
    assert.equal(writeHaltRecord(file, key, { version: 2, revision: 1, halts: [], receipts: trimmed }), true);
    const loaded = readHaltRecord(file, key);
    assert.equal(loaded.state, "readable");
    if (loaded.state === "readable") {
      assert.equal(loaded.record.receipts.length, MAX_RECEIPTS + 1);
      assert.equal(loaded.record.receipts[0]!.requestId, unsettledRelease.requestId);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-1: E4 applied failure followed by deferred engage preserves both halts across recovery and halt.sealed deletion", async () => {
  const sim = new AuditSimHarness(4101);
  try {
    await sim.boot();
    const dbPath = evidenceDatabasePath(sim.stateDir);
    installSqliteAbortTrigger(dbPath, "fail_r3_applied", "NEW.action = 'halt.engage.applied'");
    try {
      await sim.halt.engage({ scope: "project", projectId: "demo" }, { requestId: randomUUID(), reason: "first-e4" }, OWNER_ACTOR);
      await sim.halt.engage({ scope: "project", projectId: "other" }, { requestId: randomUUID(), reason: "second-deferred" }, OWNER_ACTOR);
    } finally {
      dropSqliteTrigger(dbPath, "fail_r3_applied");
    }

    await sim.audit.reconcile();
    assert.equal(sim.audit.gate.state().state, "consistent");
    const verified = sim.chain.verifyFromGenesis();
    assert.equal(verified.ok, true);
    if (verified.ok && !verified.empty) {
      const ids = verified.halt.halts.map(h => (h.scope === "project" ? h.projectId : "host")).sort();
      assert.deepEqual(ids, ["demo", "other"]);
    }

    rmSync(join(sim.stateDir, HALT_FILE), { force: true });
    sim.shutdown();
    await sim.boot();
    assert.equal(sim.halt.check({ projectId: "demo" }).state, "halted");
    assert.equal(sim.halt.check({ projectId: "other" }).state, "halted");
  } finally {
    sim.cleanup();
  }
});

test("R3-2: failed restore startup blocks launches via startup guard until retry reconciles durable host halt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-r3-2-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  let audit: AuditService | undefined;
  let halt: HaltService | undefined;
  try {
    const config = simConfig(stateDir);
    const dbPath = evidenceDatabasePath(stateDir);
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    halt = new HaltService({ config, key, deferEpochMint: true });
    audit = new AuditService({ stateDir, vaultKey: key, store, chain, halt, retryMs: 30 });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();
    audit.stop();
    halt.stop();
    store.close();

    writeRestoreMarker(stateDir, key, {
      version: 1,
      restoreId: randomUUID(),
      declaredAt: new Date().toISOString(),
      reason: "Backup restore startup fault",
    });
    installSqliteAbortTrigger(dbPath, "fail_r3_restore_declared", "NEW.action = 'restore.declared'");

    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain2 = new AuditChain({ store, vaultKey: key });
    halt = new HaltService({ config, key, deferEpochMint: true });
    audit = new AuditService({ stateDir, vaultKey: key, store, chain: chain2, halt, retryMs: 30 });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();

    assert.equal(halt.check({}).state, "halted", "launches must stay blocked while restore startup failed");
    assert.equal(audit.checkpoint(), undefined);
    const gate = audit.gate.state();
    assert.equal(gate.state, "held");
    if (gate.state === "held") assert.ok(gate.reasons.includes("chain-reconciling"));

    audit.start();
    dropSqliteTrigger(dbPath, "fail_r3_restore_declared");
    const deadline = Date.now() + 3000;
    while (!audit.restoreCurrent() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(audit.restoreCurrent(), "retry timer must finish restore startup reconciliation");
    assert.equal(halt.check({}).state, "halted");
    const disk = readHaltRecord(join(stateDir, HALT_FILE), key);
    assert.equal(disk.state, "readable");
    if (disk.state === "readable") {
      assert.ok(disk.record.halts.some(h => h.scope === "host"));
    }
  } finally {
    audit?.stop();
    halt?.stop();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-3: ackRestore rejects during chain-lag and resolveHolds omits checkpoint while chain-lag holds", async () => {
  const sim = new AuditSimHarness(4103);
  try {
    await sim.boot();
    sim.shutdown();
    writeRestoreMarker(sim.stateDir, sim.key, {
      version: 1,
      restoreId: randomUUID(),
      declaredAt: new Date().toISOString(),
      reason: "Lagging restore ack test",
    });
    await sim.boot();
    const restore = sim.audit.restoreCurrent()!;
    assert.ok(restore);

    sim.audit.noteChainLag("test-lag");
    assert.equal(sim.audit.checkpoint(), undefined);
    assert.throws(
      () => sim.audit.ackRestore({
        requestId: randomUUID(),
        restoreId: restore.restoreId,
        confirm: "restored-from-backup",
      }, { deviceId: OWNER_ACTOR.deviceId }),
      (err: unknown) => err instanceof TeamError && err.status === 503 && err.code === "audit-unavailable",
    );

    const resolved = sim.audit.resolveHolds({
      requestId: randomUUID(),
      reasons: ["witness-regression"],
    }, { deviceId: OWNER_ACTOR.deviceId });
    assert.equal(resolved.gate.state, "held");
    assert.equal(resolved.checkpoint, undefined);

    sim.audit.clearChainLag("test-lag");
    const acked = sim.audit.ackRestore({
      requestId: randomUUID(),
      restoreId: restore.restoreId,
      confirm: "restored-from-backup",
    }, { deviceId: OWNER_ACTOR.deviceId });
    assert.ok(acked.checkpoint);
  } finally {
    sim.cleanup();
  }
});

test("R3-4: restore remint with 2500 project epochs and large deferred engages chunk cleanly above 64 KiB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-r3-4-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  let audit: AuditService | undefined;
  let halt: HaltService | undefined;
  try {
    const config = simConfig(stateDir);
    const projects: Record<string, string> = {};
    const projectGens: Record<string, number> = {};
    for (let i = 0; i < 2500; i++) {
      const pid = `project-wide-${String(i).padStart(4, "0")}`;
      projects[pid] = randomUUID();
      projectGens[pid] = 1;
    }
    writeHaltEpochs(join(stateDir, HALT_EPOCHS_FILE), key, {
      version: 2,
      revision: 0,
      host: randomUUID(),
      hostGen: 1,
      projects,
      projectGens,
    });
    writeHaltRecord(join(stateDir, HALT_FILE), key, { version: 2, revision: 0, halts: [], receipts: [] });

    const dbPath = evidenceDatabasePath(stateDir);
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    halt = new HaltService({ config, key, deferEpochMint: true });
    audit = new AuditService({ stateDir, vaultKey: key, store, chain, halt });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();
    audit.stop();
    halt.stop();
    store.close();

    writeRestoreMarker(stateDir, key, {
      version: 1,
      restoreId: randomUUID(),
      declaredAt: new Date().toISOString(),
      reason: "Wide projectGens remint",
    });
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain2 = new AuditChain({ store, vaultKey: key });
    halt = new HaltService({ config, key, deferEpochMint: true });
    audit = new AuditService({ stateDir, vaultKey: key, store, chain: chain2, halt });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();

    const verifiedRestore = chain2.verifyFromGenesis();
    assert.equal(verifiedRestore.ok, true);
    if (verifiedRestore.ok && !verifiedRestore.empty) {
      assert.ok((verifiedRestore.halt.maxProjectGens["project-wide-2499"] ?? 0) >= 2);
      assert.ok(verifiedRestore.halt.maxHostGen >= 2);
    }

    const curDisk = readHaltRecord(join(stateDir, HALT_FILE), key);
    assert.equal(curDisk.state, "readable");
    if (curDisk.state === "readable") {
      const longReason = "d".repeat(480);
      const extraHalts: HaltEntry[] = Array.from({ length: 180 }, (_, i) => ({
        haltId: randomUUID(),
        scope: "project",
        projectId: `deferred-proj-${String(i).padStart(3, "0")}`,
        at: 1_700_000_000_000 + i,
        reason: longReason,
        requestId: randomUUID(),
        by: OWNER_ACTOR,
        settled: true,
      }));
      const nextRev = curDisk.record.revision + 1;
      const deferredReceipt: HaltReceiptV2 = {
        requestId: extraHalts[0]!.requestId,
        action: "engage",
        fingerprint: "c".repeat(64),
        haltId: extraHalts[0]!.haltId,
        changed: true,
        at: 1_700_000_000_500,
        by: OWNER_ACTOR,
        settled: true,
        outcomes: [],
        revision: nextRev,
        audit: "deferred",
      };
      writeHaltRecord(join(stateDir, HALT_FILE), key, {
        ...curDisk.record,
        revision: nextRev,
        halts: [...curDisk.record.halts, ...extraHalts],
        receipts: [...curDisk.record.receipts, deferredReceipt],
      });
    }
    await audit.reconcile();
    const verifiedDeferred = chain2.verifyFromGenesis();
    assert.equal(verifiedDeferred.ok, true);
    if (verifiedDeferred.ok && !verifiedDeferred.empty) {
      assert.ok(verifiedDeferred.halt.halts.length >= 181);
    }
  } finally {
    audit?.stop();
    halt?.stop();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3-5: competing resolveHolds returns 409 during resolve_phase and restart finalizes original receipt atomically", async () => {
  const sim = new AuditSimHarness(4105);
  try {
    await sim.boot();
    sim.anchor.available = false;
    const snap = await sim.takeSnapshot();
    await sim.engage("project", "demo", "ahead-r3-5");
    await sim.restoreSnapshot(snap, "sqlite-only");

    const req1 = randomUUID();
    const req2 = randomUUID();
    sim.failNextRecordWrite = true;
    assert.throws(
      () => sim.audit.resolveHolds({ requestId: req1, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId }),
      (err: unknown) => err instanceof TeamError && err.code === "write-failed",
    );
    assert.throws(
      () => sim.audit.resolveHolds({ requestId: req2, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId }),
      (err: unknown) => err instanceof TeamError && err.status === 409 && err.code === "resolve-in-progress",
    );

    sim.shutdown();
    await sim.boot();
    assert.equal(readResolvePhase(sim.chain), undefined);
    assert.equal(sim.audit.gate.state().state, "consistent");
    const countBefore = sim.store.read(db => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_chain WHERE action = 'chain.resolved'")!.n);
    assert.equal(countBefore, 1);

    const replayed = sim.audit.resolveHolds({ requestId: req1, reasons: ["halt-ahead-unverified"] }, { deviceId: OWNER_ACTOR.deviceId });
    assert.equal(replayed.gate.state, "consistent");
    const countAfter = sim.store.read(db => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM audit_chain WHERE action = 'chain.resolved'")!.n);
    assert.equal(countAfter, 1);
  } finally {
    sim.cleanup();
  }
});

test("R3-6, R3-7, R3-8: uncertain push classification, queued publish results with chain-lag, and paired delivery-launch audit rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-r3-678-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  let audit: AuditService | undefined;
  let halt: HaltService | undefined;
  try {
    const { execFileSync } = await import("node:child_process");
    const { writeFileSync } = await import("node:fs");
    const bare = join(dir, "remote.git");
    const work = join(dir, "work");
    const other = join(dir, "other");
    const initRepo = (repo: string, file: string, body: string, msg: string) => {
      execFileSync("git", ["init", repo], { stdio: "ignore" });
      execFileSync("git", ["-C", repo, "config", "user.name", "Test"], { stdio: "ignore" });
      execFileSync("git", ["-C", repo, "config", "user.email", "test@example.invalid"], { stdio: "ignore" });
      writeFileSync(join(repo, file), body);
      execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
      execFileSync("git", ["-C", repo, "commit", "-m", msg], { stdio: "ignore" });
      return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    };
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
    const c1 = initRepo(work, "a.txt", "one\n", "c1");
    assert.equal((await publishTeamHeadDetailed(work, bare, c1, "main")).published, true);
    assert.deepEqual(await observeRemoteBranchCommit(work, bare, "main"), { ok: true, commit: c1 });
    const c2 = initRepo(other, "b.txt", "two\n", "c2");
    const rejected = await publishTeamHeadDetailed(other, bare, c2, "main");
    assert.equal(rejected.published, false);
    if (!rejected.published) { assert.equal(rejected.category, "rejected"); assert.equal(rejected.remoteOutcome, "refused"); }
    const aborted = new AbortController();
    aborted.abort();
    const interrupted = await publishTeamHeadDetailed(work, bare, c1, "aborted-branch", undefined, aborted.signal);
    assert.equal(interrupted.published, false);
    if (!interrupted.published) assert.equal(interrupted.remoteOutcome, "uncertain");

    const config = simConfig(stateDir);
    const dbPath = evidenceDatabasePath(stateDir);
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    halt = new HaltService({ config, key, deferEpochMint: true });
    audit = new AuditService({ stateDir, vaultKey: key, store, chain, halt });
    halt.useAudit(audit.haltAudit());
    await audit.reconcileStartup();

    const auditOpt = {
      store,
      chain,
      gate: audit.gate,
      noteChainLag: (source?: string) => audit!.noteChainLag(source),
      clearChainLag: (source: string) => audit!.clearChainLag(source),
    };
    let remoteCalls = 0;
    const host = {
      records: new Map(),
      config: { ...config, teams: { github: { proxyUrl: "http://127.0.0.1:1" } } },
      options: { audit: auditOpt },
      relayPermissions: () => undefined,
      save: () => {},
      assertBudget: () => {},
      manager: { projectContexts: () => [] },
    };
    const relay = new RelayDelivery(host as never, async () => {
      remoteCalls += 1;
      return {
        state: "open" as const,
        baseHeadCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
        pullRequestUrl: "https://github.com/org/repo/pull/2",
        checks: "passing" as const,
      };
    });
    const target: RelayTarget = {
      runId: "run-r3-7", memberId: "m-1", revision: 1, round: 1,
      scope: { projectId: "demo", sessionId: "s-1", delivery: { mode: "pr", repository: "org/repo", baseBranch: "main" }, branch: "team/run-r3-7", baseCommit: "a".repeat(40), headCommit: "b".repeat(40) },
    };
    const absentState = finishPublication(target, initialPublication(target), "inspect", { state: "absent", baseHeadCommit: "a".repeat(40), headCommit: "b".repeat(40) });
    const stored = {
      run: {
        id: "run-r3-7", projectId: "demo", status: "running", branch: "team/run-r3-7", baseBranch: "main", baseCommit: "a".repeat(40), headCommit: "b".repeat(40), revision: 1, round: 1, relayApplied: true,
        delivery: { mode: "pr" as const, repository: "org/repo", baseBranch: "main" },
        members: [{ memberId: "m-1", runId: "run-r3-7", role: "delivery" as const, status: "running" as const, sessionId: "s-1", revision: 1, baseCommit: "b".repeat(40), workspace: stateDir }],
      },
      deliveryAttempt: { memberId: "m-1", revision: 1, headCommit: "b".repeat(40), relay: absentState },
    };
    host.records.set("run-r3-7", stored);
    (relay as unknown as { current: () => boolean }).current = () => true;
    (relay as unknown as { target: () => RelayTarget }).target = () => target;
    const session = { id: "s-1", projectId: "demo", team: { runId: "run-r3-7", memberId: "m-1", role: "delivery", revision: 1 }, runtime: { transport: "sprite" } };

    installSqliteAbortTrigger(dbPath, "fail_r3_7_result", "NEW.action = 'delivery.publish.result'");
    try {
      await relay.request(session as never, "create");
      assert.equal(remoteCalls, 1);
      assert.equal(audit.gate.allows("autonomous-release"), false);
      assert.equal(audit.checkpoint(), undefined);
      await assert.rejects(() => relay.request(session as never, "create"));
      assert.equal(remoteCalls, 1, "lagging pending result must not repeat remote op");
    } finally {
      dropSqliteTrigger(dbPath, "fail_r3_7_result");
    }

    assert.equal(relay.flushPendingAuditResults(), true);
    assert.equal(remoteCalls, 1);
    assert.equal(audit.gate.state().state, "consistent");
    assert.ok(audit.checkpoint());
    relay.close();

    const publisher = new TeamPublisher({
      records: new Map(),
      config,
      save: () => {},
      event: () => {},
      enqueue: async (_id, fn) => fn(),
      options: { audit: auditOpt },
      retentionNow: () => new Date().toISOString(),
    });
    const nonRelayStored = {
      run: {
        id: "run-r3-8",
        projectId: "demo",
        status: "running",
        branch: "team/run-r3-8",
        baseCommit: "a".repeat(40),
        headCommit: "a".repeat(40),
        revision: 1,
        workspace: stateDir,
        events: [],
        members: [],
      },
    };
    const readRunRows = (runId: string) => store!.read(db => db.all<{ seq: number; action: string; encrypted_detail: string }>(
      "SELECT seq, action, encrypted_detail FROM audit_chain WHERE action IN ('delivery.publish.intent', 'delivery.publish.result') ORDER BY seq ASC",
    ).map(r => ({ action: r.action, detail: db.open<{ detail: Record<string, unknown> }>("audit_chain", String(r.seq), r.encrypted_detail).detail }))
      .filter(r => r.detail.runId === runId));
    assert.equal(publisher.publicationGate(nonRelayStored as never, "delivery"), false);
    assert.equal(readRunRows("run-r3-8").length, 0, "publicationGate must not emit unmatched delivery-launch intents");

    const member = { memberId: "del-1", sessionId: "sess-1", role: "delivery" as const };
    const launched = await publisher.recordDeliveryLaunch(nonRelayStored as never, member as never, async () => ({ status: "running" }));
    assert.deepEqual(launched, { status: "running" });
    await assert.rejects(() => publisher.recordDeliveryLaunch(nonRelayStored as never, member as never, async () => { throw new Error("spawn failed"); }));
    publisher.close();

    const rows = readRunRows("run-r3-8");
    assert.equal(rows.length, 4);
    assert.equal(rows[0]!.action, "delivery.publish.intent");
    assert.equal(rows[1]!.action, "delivery.publish.result");
    assert.equal(rows[0]!.detail.attemptId, rows[1]!.detail.attemptId);
    assert.equal(rows[1]!.detail.remoteOutcome, "confirmed");
    assert.equal(rows[2]!.action, "delivery.publish.intent");
    assert.equal(rows[3]!.action, "delivery.publish.result");
    assert.equal(rows[2]!.detail.attemptId, rows[3]!.detail.attemptId);
    assert.equal(rows[3]!.detail.remoteOutcome, "uncertain");
  } finally {
    audit?.stop();
    halt?.stop();
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
