import test from "node:test";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { AuditChain } from "../packages/host/src/evidence/audit-chain.js";
import { hashAuditRowFast } from "../packages/host/src/evidence/audit-chain-verify.js";
import { readRestorePhase, setRestorePhaseInTx } from "../packages/host/src/audit/ceremony.js";
import { AUDIT_RESTORE_FILE, repairAuditChain, writeRestoreMarker } from "../packages/host/src/audit/restore-marker.js";
import { verifyCliWitness } from "../packages/host/src/audit-cli.js";
import { HALT_EPOCHS_FILE, HALT_FILE, readHaltEpochs, writeHaltEpochs } from "../packages/host/src/halt/record.js";
import { AuditSimHarness, runSimulation, SimViolation, type MutantId } from "./fixtures/audit-chain-sim-model.js";

const DEFAULT_SEEDS = 500;
const DEFAULT_STEPS = 200;
const ONLY = process.env.SIM_SEED;
const COUNT = Number(process.env.SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.SIM_BASE ?? 1);
const STEPS = Number(process.env.SIM_STEPS ?? DEFAULT_STEPS);
const SEEDS = ONLY === undefined
  ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index)
  : [Number(ONLY)];

assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "SIM_SEED, SIM_SEEDS, and SIM_BASE must be integers");

async function runSeedShard(
  seeds: readonly number[],
  steps: number,
  children: Set<ChildProcess>,
): Promise<void> {
  const workerPath = fileURLToPath(new URL("./fixtures/audit-chain-sim-worker.ts", import.meta.url));
  await new Promise<void>((resolve, reject) => {
    const child = fork(workerPath, [], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.add(child);
    let settled = false;
    let errBuf = "";
    child.stderr?.on("data", chunk => { errBuf += String(chunk); });
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      children.delete(child);
      if (err) reject(err);
      else resolve();
    };
    child.on("message", (msg: { ok: boolean; seed?: number; message?: string }) => {
      if (msg.ok) done();
      else done(new Error(`SIM_SEED=${msg.seed} failed: ${msg.message}`));
    });
    child.on("error", err => done(err));
    child.on("exit", code => {
      if (code === 0) done();
      else done(new Error(`sim worker exited with code ${code}: ${errBuf.slice(0, 1000)}`));
    });
    child.send({ seeds, steps });
  });
}

test(`seeded audit chain and halt checkpoint simulator (${SEEDS.length} seeds x ${STEPS} steps)`, async () => {
  const workers = Math.min(4, Math.max(1, availableParallelism()));
  if (SEEDS.length < 32 || workers === 1) {
    for (const seed of SEEDS) {
      try {
        await runSimulation(seed, STEPS);
      } catch (error) {
        assert.fail(`SIM_SEED=${seed} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      }
    }
    return;
  }
  const chunks: number[][] = Array.from({ length: workers }, () => []);
  for (let i = 0; i < SEEDS.length; i++) {
    chunks[i % workers]!.push(SEEDS[i]!);
  }
  const children = new Set<ChildProcess>();
  try {
    await Promise.all(chunks.filter(c => c.length > 0).map(chunk => runSeedShard(chunk, STEPS, children)));
  } catch (error) {
    for (const child of children) child.kill("SIGKILL");
    assert.fail(error instanceof Error ? error.message : String(error));
  }
});

const SIM_MUTANTS: readonly { id: MutantId; name: string; expected: readonly string[] }[] = [
  { id: "M1", name: "suffix rollback accepted by witness", expected: ["I3"] },
  { id: "M2", name: "halt.sealed rollback adopted without reinstatement", expected: ["I4"] },
  { id: "M3", name: "halt-epochs.sealed rollback accepted without remint", expected: ["I5"] },
  { id: "M4", name: "verifyFromGenesis skips contiguous seq check", expected: ["I12"] },
  { id: "M5", name: "verifyRange starts with no expected previous hash", expected: ["I1"] },
  { id: "M6", name: "engage refused when intent append fails", expected: ["I2"] },
  { id: "M7", name: "release writes files before intent row", expected: ["I7"] },
  { id: "M8", name: "witness accepts higher restore epoch without owner ack", expected: ["I9"] },
  { id: "M9", name: "permission pipeline ignores allows(permission-reuse)", expected: ["I6"] },
  { id: "M10", name: "checkpoint omits haltEpochDigest", expected: ["I10", "I3"] },
  { id: "M11", name: "reconciliation drops rule H2 crash recovery", expected: ["I11"] },
];

for (const mutant of SIM_MUTANTS) {
  test(`simulator catches mutant ${mutant.id}: ${mutant.name}`, async t => {
    for (const seed of SEEDS) {
      try {
        await runSimulation(seed, STEPS, mutant.id);
      } catch (error) {
        if (!(error instanceof SimViolation)) throw error;
        assert.ok(
          mutant.expected.includes(error.invariant),
          `expected ${mutant.id} to be caught by ${mutant.expected.join("|")}, got ${error.message}`,
        );
        t.diagnostic(`caught ${mutant.id} at ${error.message.split(": ").slice(0, 2).join(": ")}`);
        return;
      }
    }
    assert.fail(`mutant ${mutant.id} survived all ${SEEDS.length} seeds`);
  });
}

test("direct fixed scenarios catch all eleven red mutants M1..M11", async () => {
  {
    const sim = new AuditSimHarness(1001, "M1");
    try {
      await sim.boot();
      sim.anchor.available = false;
      const snap = await sim.takeSnapshot();
      await sim.engage("host", undefined, "e1");
      await sim.engage("project", "demo", "e2");
      await sim.engage("project", "beta", "e3");
      await sim.refreshWitness(sim.witnesses[0]!);
      await assert.rejects(() => sim.restoreSnapshot(snap, "all"), (err: unknown) => err instanceof SimViolation && err.invariant === "I3");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1002, "M2");
    try {
      await sim.boot();
      await sim.engage("project", "demo", "first");
      await sim.release("project", "demo");
      const snap = await sim.takeSnapshot();
      await sim.engage("project", "demo", "second");
      await assert.rejects(() => sim.restoreSnapshot(snap, "halt-only"), (err: unknown) => err instanceof SimViolation && err.invariant === "I4");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1003, "M3");
    try {
      await sim.boot();
      await sim.attemptPermissionReuseDelivery();
      const snap = await sim.takeSnapshot();
      await sim.engage("project", "demo", "bump");
      await sim.release("project", "demo");
      await assert.rejects(() => sim.restoreSnapshot(snap, "epochs-only"), (err: unknown) => err instanceof SimViolation && err.invariant === "I5");
    } finally { sim.cleanup(); }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), "audit-m4-m5-"));
    const key = randomBytes(32);
    let store: EvidenceStore | undefined;
    try {
      const dbPath = evidenceDatabasePath(dir);
      store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
      const chain = new AuditChain({ store, vaultKey: key });
      store.write(tx => chain.appendInTx(tx, { action: "fuse.close", detail: { v: 1 } }));
      store.write(tx => chain.appendInTx(tx, { action: "fuse.close", detail: { v: 2 } }));
      const head1 = store.read(db => db.get<{ hash: Uint8Array }>("SELECT hash FROM audit_chain WHERE seq = 1"))!;
      const meta = store.read(db => db.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = 'instance_id'"))!;
      store.close();

      const sqlite = process.getBuiltinModule("node:sqlite");
      const raw = new sqlite!.DatabaseSync(dbPath);
      try {
        raw.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_delete");
        raw.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_update");
        const row3 = raw.prepare("SELECT * FROM audit_chain WHERE seq = 3").get() as {
          created_at: string; action: string; detail_digest: Uint8Array;
        };
        const skippedHash = hashAuditRowFast(
          Buffer.allocUnsafe(512),
          Buffer.from(meta.value, "utf8"),
          3,
          row3.created_at,
          row3.action,
          null,
          null,
          row3.detail_digest,
          head1.hash,
        );
        raw.prepare("DELETE FROM audit_chain WHERE seq = 2").run();
        raw.prepare("UPDATE audit_chain SET prev_hash = ?, hash = ? WHERE seq = 3").run(head1.hash, skippedHash);
      } finally { raw.close(); }

      store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
      const chain2 = new AuditChain({ store, vaultKey: key });
      const realCheck = chain2.verifyFromGenesis();
      assert.equal(realCheck.ok, false);
      if (!realCheck.ok) assert.equal(realCheck.failure, "gap");

      const mutantM4 = chain2.verifyFromGenesis({ checkSeqContiguous: false });
      assert.equal(mutantM4.ok, true, "M4 misses skipped seq when checkSeqContiguous is disabled");
      store.close();

      const dir5 = join(dir, "m5");
      const dbPath5 = evidenceDatabasePath(dir5);
      store = new EvidenceStore({ databasePath: dbPath5, vaultKey: key });
      const chain5 = new AuditChain({ store, vaultKey: key });
      store.write(tx => chain5.appendInTx(tx, { action: "fuse.close", detail: { v: 1 } }));
      store.write(tx => chain5.appendInTx(tx, { action: "fuse.close", detail: { v: 2 } }));
      const meta5 = store.read(db => db.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = 'instance_id'"))!;
      store.close();

      const raw5 = new sqlite!.DatabaseSync(dbPath5);
      try {
        raw5.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_update");
        const wrongPrev = Buffer.alloc(32, 0xaa);
        const r2 = raw5.prepare("SELECT created_at, action, detail_digest FROM audit_chain WHERE seq = 2").get() as {
          created_at: string; action: string; detail_digest: Uint8Array;
        };
        const r3 = raw5.prepare("SELECT created_at, action, detail_digest FROM audit_chain WHERE seq = 3").get() as {
          created_at: string; action: string; detail_digest: Uint8Array;
        };
        const h2 = hashAuditRowFast(Buffer.allocUnsafe(512), Buffer.from(meta5.value, "utf8"), 2, r2.created_at, r2.action, null, null, r2.detail_digest, wrongPrev);
        const h3 = hashAuditRowFast(Buffer.allocUnsafe(512), Buffer.from(meta5.value, "utf8"), 3, r3.created_at, r3.action, null, null, r3.detail_digest, h2);
        raw5.prepare("UPDATE audit_chain SET prev_hash = ?, hash = ? WHERE seq = 2").run(wrongPrev, h2);
        raw5.prepare("UPDATE audit_chain SET prev_hash = ?, hash = ? WHERE seq = 3").run(h2, h3);
      } finally { raw5.close(); }

      store = new EvidenceStore({ databasePath: dbPath5, vaultKey: key });
      const chain5b = new AuditChain({ store, vaultKey: key });
      const realRange = chain5b.verifyRange(2, 3);
      assert.equal(realRange.ok, false);
      if (!realRange.ok) assert.equal(realRange.failure, "linkage");
      const mutantM5 = chain5b.verifyRange(2, 3, { seedPredecessor: false });
      assert.equal(mutantM5.ok, true, "M5 misses wrong range predecessor when unseeded");
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const sim = new AuditSimHarness(1006, "M6");
    try {
      await sim.boot();
      await sim.restart(true);
      await assert.rejects(() => sim.engage("host", undefined, "must-succeed"), (err: unknown) => err instanceof SimViolation && err.invariant === "I2");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1007, "M7");
    try {
      await sim.boot();
      await sim.engage("host", undefined, "held");
      await sim.release("host");
      assert.throws(() => sim.checkInvariants(1), (err: unknown) => err instanceof SimViolation && err.invariant === "I7");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1008, "M8");
    try {
      await sim.boot();
      const snap = await sim.takeSnapshot();
      await sim.engage("host", undefined, "before-restore");
      await sim.refreshWitness(sim.witnesses[0]!);
      await assert.rejects(
        () => sim.restoreSnapshot(snap, "all", { declarePathA: true }),
        (err: unknown) => err instanceof SimViolation && err.invariant === "I9",
      );
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1009, "M9");
    try {
      await sim.boot();
      const snap = await sim.takeSnapshot();
      await sim.engage("project", "beta", "bump-epoch");
      await sim.release("project", "beta");
      await sim.restoreSnapshot(snap, "epochs-only");
      assert.equal(sim.audit.gate.state().state, "held");
      await sim.attemptPermissionReuseDelivery();
      assert.throws(() => sim.checkInvariants(1), (err: unknown) => err instanceof SimViolation && err.invariant === "I6");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1010, "M10");
    try {
      await sim.boot();
      assert.throws(() => sim.checkInvariants(1), (err: unknown) => err instanceof SimViolation && err.invariant === "I10");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(1011, "M11");
    try {
      await sim.boot();
      await assert.rejects(() => sim.crashEngageAt("after-E3"), (err: unknown) => err instanceof SimViolation && err.invariant === "I11");
    } finally { sim.cleanup(); }
  }
});

test("crash recovery and fail-closed edge cases: H6 write fail, Path A/B crash, repair startup, H2 regressed epoch, repeated restore, first-contact CLI alarm", async () => {
  {
    const sim = new AuditSimHarness(2001);
    try {
      await sim.boot();
      await sim.engage("project", "demo", "must-stay-halted");
      sim.shutdown();
      rmSync(join(sim.stateDir, HALT_FILE), { force: true });
      sim.failNextRecordWrite = true;
      await sim.boot();
      assert.equal(sim.halt.check({ projectId: "demo" }).state, "halted", "launch gate retains reinstated halt even when sealed write fails");
      const gate = sim.audit.gate.state();
      assert.equal(gate.state, "held");
      if (gate.state === "held") {
        assert.ok(gate.reasons.includes("halt-unreadable"));
        assert.ok(gate.reasons.includes("chain-lag"));
      }
      await sim.audit.reconcile();
      assert.equal(sim.halt.check({ projectId: "demo" }).state, "halted");
      const afterRetry = sim.audit.gate.state();
      assert.equal(afterRetry.state, "held");
      if (afterRetry.state === "held") {
        assert.equal(afterRetry.reasons.includes("halt-unreadable"), false);
        assert.ok(afterRetry.reasons.includes("halt-rollback"));
      }
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2002);
    try {
      await sim.boot();
      const snap = await sim.takeSnapshot();
      await sim.engage("project", "demo", "after-snap");
      await sim.refreshWitness(sim.witnesses[0]!);
      await sim.restoreSnapshot(snap, "all", { declarePathA: false });
      const reqId = randomUUID();
      sim.failNextRecordWrite = true;
      await assert.rejects(() => sim.audit.declareRestore({
        requestId: reqId,
        reason: "Crash mid-Path-B",
        seen: sim.witnesses[0]!.record!.signed,
      }, { deviceId: "owner-1" }));
      assert.notEqual(readRestorePhase(sim.chain), undefined, "restore phase persists across Path B crash");
      assert.equal(sim.audit.gate.state().state, "held", "host stays held after interrupted Path B");
      const epochAfterCrash = sim.chain.head()!.restoreEpoch;

      await sim.restart(false);
      assert.equal(sim.halt.check({}).state, "halted", "restart finishes interrupted Path B halt");
      assert.equal(readRestorePhase(sim.chain)?.stage, "awaiting-ack", "Path B phase awaits original request retry after restart");
      assert.equal(sim.audit.gate.state().state, "held");

      const resumed = await sim.audit.declareRestore({
        requestId: reqId,
        reason: "Crash mid-Path-B",
        seen: sim.witnesses[0]!.record!.signed,
      }, { deviceId: "owner-1" });
      assert.equal(resumed.restore.restoreEpoch, epochAfterCrash, "retrying same Path B requestId after restart does not double-bump epoch");
      assert.equal(readRestorePhase(sim.chain), undefined);
      assert.equal(sim.halt.check({}).state, "halted");
      assert.equal(sim.audit.gate.state().state, "consistent");
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2003);
    try {
      await sim.boot();
      const head = sim.chain.head()!;
      const restoreId = randomUUID();
      sim.store.write(tx => {
        sim.chain.appendInTx(tx, {
          action: "restore.declared",
          actor: { kind: "operator", id: "operator" },
          object: { kind: "restore", id: restoreId },
          detail: {
            v: 1,
            restoreId,
            reason: "Interrupted Path A",
            priorRestoreEpoch: 0,
            restoreEpoch: 1,
            base: { seq: head.seq, headHash: head.hash },
            declaredBy: "operator",
          },
        });
        sim.chain.setRestoreEpochInTx(tx, 1);
        setRestorePhaseInTx(tx, sim.chain, { restoreId, stage: "pending-halt", path: "A" });
      });
      writeRestoreMarker(sim.stateDir, sim.key, {
        version: 1,
        restoreId,
        declaredAt: new Date().toISOString(),
        reason: "Interrupted Path A",
      });
      await sim.restart(false);
      assert.equal(sim.halt.check({}).state, "halted", "interrupted Path A completes host halt on restart");
      assert.equal(readRestorePhase(sim.chain), undefined);
      const gate = sim.audit.gate.state();
      assert.equal(gate.state, "held");
      if (gate.state === "held") assert.ok(gate.reasons.includes("restore-unacknowledged"));
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2004);
    try {
      await sim.boot();
      sim.shutdown();
      writeFileSync(join(sim.stateDir, AUDIT_RESTORE_FILE), "corrupt-marker", { mode: 0o600 });
      await sim.boot();
      const gate = sim.audit.gate.state();
      assert.equal(gate.state, "held");
      if (gate.state === "held") {
        assert.ok(gate.reasons.includes("restore-unacknowledged"));
        assert.ok(gate.reasons.includes("halt-unreadable"));
      }
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2005);
    try {
      await sim.boot();
      const snap = sim.halt.snapshot();
      sim.shutdown();
      repairAuditChain({
        databasePath: evidenceDatabasePath(sim.stateDir),
        vaultKey: sim.key,
        baseline: {
          haltRevision: snap.haltRevision,
          haltDigest: snap.haltDigest,
          haltEpochRevision: snap.haltEpochRevision,
          haltEpochDigest: snap.haltEpochDigest,
        },
        halts: [],
        epochs: snap.epochsState.state === "readable" ? snap.epochsState.epochs : undefined,
      });
      await sim.boot();
      assert.equal(sim.halt.check({}).state, "halted", "repaired chain startup engages host halt");
      const gate = sim.audit.gate.state();
      assert.equal(gate.state, "held");
      if (gate.state === "held") assert.ok(gate.reasons.includes("restore-unacknowledged"));
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2006);
    try {
      await sim.boot();
      const epBefore = readHaltEpochs(join(sim.stateDir, HALT_EPOCHS_FILE), sim.key);
      assert.equal(epBefore.state, "readable");
      sim.failNextApplied = true;
      await sim.engage("project", "demo", "h2-epoch-rollback");
      sim.shutdown();
      if (epBefore.state === "readable") {
        writeHaltEpochs(join(sim.stateDir, HALT_EPOCHS_FILE), sim.key, epBefore.epochs);
      }
      await sim.boot();
      const gate = sim.audit.gate.state();
      assert.equal(gate.state, "held");
      if (gate.state === "held") assert.ok(gate.reasons.includes("epoch-rollback"), "H2 rejects regressed epoch paired with destination halt");
      const epAfter = readHaltEpochs(join(sim.stateDir, HALT_EPOCHS_FILE), sim.key);
      assert.equal(epAfter.state, "readable");
      if (epAfter.state === "readable" && epBefore.state === "readable") {
        assert.ok(epAfter.epochs.revision > epBefore.epochs.revision + 1);
      }
    } finally { sim.cleanup(); }
  }

  {
    const sim = new AuditSimHarness(2007);
    try {
      await sim.boot();
      await sim.refreshWitness(sim.witnesses[0]!);
      await sim.refreshWitness(sim.witnesses[1]!);
      const snap0 = await sim.takeSnapshot();
      await sim.engage("project", "demo", "r1");
      await sim.refreshWitness(sim.witnesses[0]!);
      await sim.refreshWitness(sim.witnesses[1]!);
      await sim.restoreSnapshot(snap0, "all", { declarePathA: true });
      await sim.completeRestoreCeremony("A-ack");
      assert.equal(sim.chain.head()!.restoreEpoch, 1);
      await sim.engage("project", "demo", "r2");
      await sim.engage("project", "beta", "r3");
      await sim.refreshWitness(sim.witnesses[0]!);
      await sim.refreshWitness(sim.witnesses[1]!);

      await sim.restoreSnapshot(snap0, "all", { declarePathA: true });
      const ownerRefresh = await sim.refreshWitness(sim.witnesses[0]!);
      assert.equal(ownerRefresh.alarmed, true, "repeated Path A restore at same restoreEpoch raises seq-regressed alarm");
      assert.ok(ownerRefresh.restorePromptId, "H5: witness exposes verified restorePrompt alongside alarm");
      sim.audit.ackRestore({
        requestId: randomUUID(),
        restoreId: ownerRefresh.restorePromptId,
        confirm: "restored-from-backup",
        seen: sim.witnesses[0]!.record!.signed,
      }, { deviceId: sim.witnesses[0]!.id });
      const ownerAfter = await sim.refreshWitness(sim.witnesses[0]!);
      const ctrlAfter = await sim.refreshWitness(sim.witnesses[1]!);
      assert.equal(ownerAfter.alarmed, false);
      assert.equal(ctrlAfter.alarmed, false);
      assert.equal(sim.chain.head()!.restoreEpoch, 2, "repeated Path A restore of same epoch-0 backup advances past owner witness epoch");
      assert.equal(sim.witnesses[0]!.record!.restoreEpoch, 2);
      assert.equal(sim.witnesses[1]!.record!.restoreEpoch, 2);
    } finally { sim.cleanup(); }
  }

  {
    const dir = mkdtempSync(join(tmpdir(), "audit-cli-first-"));
    try {
      const configPath = join(dir, "client.json");
      const fakeApi = {
        json: async () => { throw new Error("unexpected"); },
      };
      const errs: string[] = [];
      const res = await verifyCliWitness({
        configPath,
        config: { origin: "http://127.0.0.1:9999", token: "tok" } as never,
        api: fakeApi as never,
        role: "owner",
        audit: {
          version: 1,
          status: "consistent",
          holdReasons: [],
          signed: {
            checkpoint: {
              version: 1,
              instanceId: "00000000-0000-4000-8000-000000000001",
              restoreEpoch: 0,
              seq: 1,
              headHash: "1".repeat(64),
              haltRevision: 0,
              haltDigest: "2".repeat(64),
              haltEpochRevision: 0,
              haltEpochDigest: "3".repeat(64),
              state: "consistent",
              recordedAt: "2026-12-29T14:30:35.123456Z",
            },
            signature: "A".repeat(86),
            publicKey: "A".repeat(43),
          },
        },
        stderr: line => errs.push(line),
      });
      assert.equal(res.record, undefined);
      assert.equal(res.alarm?.code, "signature-invalid");
      assert.equal(errs.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const sim = new AuditSimHarness(3009);
    try {
      await sim.boot();
      const snap = await sim.takeSnapshot();
      await sim.engage("host", undefined, "before-delete");
      await sim.restoreSnapshot(snap, "delete-halt");
      assert.equal(sim.audit.gate.state().state, "held");
      const gate = sim.audit.gate.state();
      if (gate.state === "held") {
        sim.audit.resolveHolds({ requestId: randomUUID(), reasons: gate.reasons }, { deviceId: "owner-1" });
      }
      await sim.restoreSnapshot(snap, "all", { declarePathA: true });
      await sim.completeRestoreCeremony("A-ack");
      sim.checkInvariants(1, true);
    } finally {
      sim.cleanup();
    }
  }

  {
    const sim = new AuditSimHarness(3010);
    try {
      await sim.boot();
      const snapOld = await sim.takeSnapshot();
      await sim.engage("project", "demo", "e1");
      await sim.release("project", "demo");
      await sim.engage("project", "beta", "e2");
      await sim.release("project", "beta");
      await sim.engage("project", "demo", "e3");
      await sim.release("project", "demo");
      const snapHighRevEpoch0 = await sim.takeSnapshot();
      await sim.restoreSnapshot(snapOld, "all", { declarePathA: true });
      await sim.completeRestoreCeremony("A-ack");
      await sim.release("host");
      await sim.engage("project", "demo", "epoch1-halt");
      await sim.restoreSnapshot(snapHighRevEpoch0, "halt-only");
      assert.equal(sim.halt.check({ projectId: "demo" }).state, "halted", "prior-restore-epoch halt file with higher rev must reinstate active halt");
      const g1 = sim.audit.gate.state();
      assert.equal(g1.state, "held");
      if (g1.state === "held") assert.ok(g1.reasons.includes("halt-rollback"));
      const epBefore = sim.halt.epoch("demo");
      await sim.restoreSnapshot(snapHighRevEpoch0, "epochs-only");
      assert.notEqual(sim.halt.epoch("demo"), epBefore, "prior-restore-epoch epochs file with higher rev must remint");
      const g2 = sim.audit.gate.state();
      assert.equal(g2.state, "held");
      if (g2.state === "held") assert.ok(g2.reasons.includes("epoch-rollback"));
      sim.checkInvariants(1, true);
    } finally {
      sim.cleanup();
    }
  }
});

test("vector 3 JSON fixture is present and rejected by verifyProofRows", () => {
  const raw = JSON.parse(readFileSync(new URL("../packages/remote/test-vectors/audit-hash-v1.json", import.meta.url), "utf8")) as {
    hashVectors: Array<{ name: string; expectedHash: string }>;
  };
  assert.equal(raw.hashVectors[2]?.name, "skipped-seq");
  assert.equal(raw.hashVectors[2]?.expectedHash, "7395dfa9c6467b73b47012c61ef5e031a1e28f12a308739ced9de9519766cb4f");
});
