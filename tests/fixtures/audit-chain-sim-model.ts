import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  computeHaltDigest,
  computeHaltEpochDigest,
  evaluateWitnessCheckpoint,
  verifyCheckpointSignature,
  type AuditProofPage,
  type RestoreCurrentSummary,
  type WitnessRequest,
} from "@infinite/remote";
import { EvidenceStore, evidenceDatabasePath } from "../../packages/host/src/evidence/store.js";
import { AuditChain, permissionAuditPort } from "../../packages/host/src/evidence/audit-chain.js";
import type { SealedAuditDetail } from "../../packages/host/src/evidence/audit-chain-verify.js";
import { AuditService } from "../../packages/host/src/audit/service.js";
import { writeRestoreMarker } from "../../packages/host/src/audit/restore-marker.js";
import {
  HALT_EPOCHS_FILE,
  HALT_FILE,
  readHaltEpochs,
  readHaltRecord,
  writeHaltEpochs,
  writeHaltRecord,
  type HaltEpochsV2,
  type HaltRecordV2,
} from "../../packages/host/src/halt/record.js";
import { HaltService, type HaltServices } from "../../packages/host/src/halt/service.js";
import { FuseService } from "../../packages/host/src/fuse/service.js";
import {
  EvidenceDeliveryLedger,
  InteractivePermissionDelivery,
  permissionDeliveryModule,
} from "../../packages/host/src/permission-delivery.js";
import type { PermissionInteractiveTarget, PermissionRequest } from "../../packages/host/src/permission-agent-types.js";
import { PermissionDelegationService } from "../../packages/host/src/permission-delegation.js";
import { PermissionJournal, permissionJournalModule } from "../../packages/host/src/evidence/permission-journal.js";
import { HostPermissionPipeline, openPermissionPipelineState, type PermissionPipelineState } from "../../packages/host/src/permission-pipeline.js";
import {
  assertLostHeadsRecorded,
  checkM5TamperedRange,
  dropSqliteTrigger,
  installSqliteAbortTrigger,
  makeSimGroups,
  makeSimPermissionRequest,
  MemoryAnchor,
  OWNER_ACTOR,
  PROJECTS,
  SeededRng,
  simConfig,
  SimPermissionCore,
  simTempBase,
  SimViolation,
  tamperSkippedSeqInDb,
  type MutantId,
  type Snapshot,
  type WitnessPeer,
} from "./audit-chain-sim-helpers.js";

export { SimViolation, type MutantId };

export class AuditSimHarness {
  readonly seed: number;
  readonly mutant: MutantId | undefined;
  readonly root: string;
  readonly stateDir: string;
  readonly key: Buffer;
  readonly rng: SeededRng;
  readonly anchor = new MemoryAnchor();
  readonly witnesses: WitnessPeer[] = [
    { id: "owner-1", role: "owner" },
    { id: "ctrl-1", role: "controller" },
    { id: "view-1", role: "viewer" },
  ];
  readonly snapshots: Snapshot[] = [];

  store!: EvidenceStore;
  chain!: AuditChain;
  halt!: HaltService;
  audit!: AuditService;
  fuse!: FuseService;
  journal: PermissionJournal | undefined;
  pipelineState: PermissionPipelineState | undefined;
  pipeline: HostPermissionPipeline | undefined;
  epochCheckPipeline: HostPermissionPipeline | undefined;
  ledger: EvidenceDeliveryLedger | undefined;
  deliveryService: InteractivePermissionDelivery | undefined;
  delegation: PermissionDelegationService | undefined;

  failNextRecordWrite = false;
  failNextEpochsWrite = false;
  private faultFired = false;
  private delegatedOnce = false;
  private m5Checked = false;
  private activeVerdicts: Array<{ decisionId: string; request: PermissionRequest; epoch: string }> = [];

  private clockMs = Date.parse("2026-12-29T12:00:00.000Z");
  private storeBlocked = false;
  private snapshotCounter = 0;

  private lastAppendedSeq = 0;
  private lastAppendedHash = "";
  private heldPermDeliveries = 0;
  private heldAutoReleases = 0;
  private releaseWithoutPriorIntent = 0;
  private lastVerifiedSignature = "";
  private lastVerifiedSeq = 0;
  private needFullVerify = true;
  private lastCheckedReleaseSeq = 0;
  private releaseIntentSeqByRequest = new Map<string, number>();
  private activeVerdictEpochs = new Map<string, string>();
  private step = 0;
  private lastAction = "boot";

  constructor(seed: number, mutant?: MutantId) {
    this.seed = seed;
    this.mutant = mutant;
    this.rng = new SeededRng(seed);
    this.root = mkdtempSync(join(simTempBase(), `audit-sim-${seed}-`));
    this.stateDir = join(this.root, "state");
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.key = createHash("sha256").update(`sim-key-${seed}`).digest();
  }

  private now = (): number => {
    this.clockMs += 100;
    return this.clockMs;
  };

  private recordHead(): void {
    if (this.store.status().state !== "ready") return;
    const head = this.chain.head();
    if (head) {
      this.lastAppendedSeq = head.seq;
      this.lastAppendedHash = head.hash;
    }
  }

  async boot(): Promise<void> {
    const config = simConfig(this.stateDir);
    const openOverride = this.storeBlocked
      ? () => { throw new Error("simulated store unavailable"); }
      : undefined;
    this.store = new EvidenceStore({
      databasePath: evidenceDatabasePath(this.stateDir),
      vaultKey: Buffer.from(this.key),
      ...(openOverride ? { open: openOverride } : {}),
    });
    this.chain = new AuditChain({ store: this.store, vaultKey: Buffer.from(this.key), now: this.now });
    this.lastVerifiedSignature = "";
    this.lastVerifiedSeq = 0;
    this.needFullVerify = true;
    this.lastCheckedReleaseSeq = 0;
    this.releaseIntentSeqByRequest.clear();
    this.halt = new HaltService({
      config,
      key: Buffer.from(this.key),
      now: this.now,
      deferEpochMint: true,
      refuseEngageOnAuditFailure: this.mutant === "M6",
      writeReleaseBeforeIntent: this.mutant === "M7",
      writeRecord: (file: string, key: Buffer, record: HaltRecordV2) => {
        if (this.failNextRecordWrite) {
          this.failNextRecordWrite = false;
          this.faultFired = true;
          return false;
        }
        const prev = readHaltRecord(file, key);
        if (prev.state === "readable" && record.revision > prev.record.revision) {
          const removedHalt = prev.record.halts.some(old =>
            !record.halts.some(cur => cur.scope === old.scope && (old.scope === "host" || cur.projectId === old.projectId)),
          );
          if (removedHalt && this.store.status().state === "ready") {
            const relReceipt = record.receipts.find(r => r.action === "release" && r.revision === record.revision);
            const reqId = relReceipt?.requestId ?? "";
            const hasPriorIntent = this.store.read(db => {
              const rows = db.all<{ seq: number; encrypted_detail: string | null }>(
                "SELECT seq, encrypted_detail FROM audit_chain WHERE action = 'halt.release.intent' ORDER BY seq DESC LIMIT 16",
              );
              for (const row of rows) {
                if (!row.encrypted_detail) continue;
                const opened = db.open<SealedAuditDetail>("audit_chain", String(row.seq), row.encrypted_detail);
                if (String(opened.detail.requestId ?? "") === reqId) return true;
              }
              return false;
            });
            if (!hasPriorIntent) this.releaseWithoutPriorIntent += 1;
          }
        }
        return writeHaltRecord(file, key, record);
      },
      writeEpochs: (file: string, key: Buffer, epochs: HaltEpochsV2) => {
        if (this.failNextEpochsWrite) {
          this.failNextEpochsWrite = false;
          this.faultFired = true;
          return false;
        }
        return writeHaltEpochs(file, key, epochs);
      },
    });
    const fakeTarget = (kind: "routine" | "goal" | "mission" | "team") => ({
      haltPause: async () => [{ kind, id: `${kind}-1`, title: kind, result: "paused" as const }],
      haltResume: async () => {
        if (this.audit.gate.state().state === "held") {
          this.heldAutoReleases += 1;
        }
        return [{ kind, id: `${kind}-1`, title: kind, result: "resumed" as const }];
      },
    });
    const services: HaltServices = {
      routines: fakeTarget("routine"),
      goals: fakeTarget("goal"),
      missions: fakeTarget("mission"),
      teams: fakeTarget("team"),
    };
    this.halt.useServices(services, () => false);

    const fakeGroups = makeSimGroups(this.stateDir);
    this.delegation = new PermissionDelegationService(config, Buffer.from(this.key), fakeGroups as never, {
      now: this.now,
      audit: { store: this.store, chain: this.chain },
    });
    this.audit = new AuditService({
      stateDir: this.stateDir,
      vaultKey: Buffer.from(this.key),
      store: this.store,
      chain: this.chain,
      halt: this.halt,
      anchor: this.anchor,
      delegationDigest: () => this.delegation?.stateDigest(),
      now: this.now,
      reconcileOverrides: {
        skipH2: this.mutant === "M11",
        skipH6Reinstate: this.mutant === "M2",
        skipP4Remint: this.mutant === "M3",
      },
      omitEpochDigestInCheckpoint: this.mutant === "M10",
    });
    this.halt.useAudit(this.audit.haltAudit());
    this.fuse = new FuseService({
      config,
      key: Buffer.from(this.key),
      store: this.store,
      audit: this.chain,
      sessionExists: () => false,
      now: this.now,
    });
    this.journal = undefined;
    this.pipelineState = undefined;
    this.pipeline = undefined;
    this.epochCheckPipeline = undefined;
    this.ledger = undefined;
    if (this.store.status().state === "ready") {
      try {
        this.store.register(permissionJournalModule);
        this.store.register(permissionDeliveryModule);
        this.journal = new PermissionJournal(this.store);
        this.pipelineState = openPermissionPipelineState(this.store);
        this.ledger = new EvidenceDeliveryLedger(this.store, this.now, permissionAuditPort(this.chain));
        if (this.pipelineState && this.delegation) {
          const core = new SimPermissionCore();
          this.pipeline = new HostPermissionPipeline({
            core,
            journal: this.journal,
            delegation: this.delegation,
            state: this.pipelineState,
            halted: pid => this.halt.check({ projectId: pid }).state === "halted",
            haltEpoch: pid => this.halt.epoch(pid),
            auditGate: this.mutant === "M9" ? undefined : this.audit.gate,
            now: this.now,
          });
          this.epochCheckPipeline = new HostPermissionPipeline({
            core,
            journal: this.journal,
            delegation: this.delegation,
            state: this.pipelineState,
            halted: () => false,
            haltEpoch: pid => this.halt.epoch(pid),
            now: this.now,
          });
        }
      } catch {
        this.ledger = undefined;
        this.pipeline = undefined;
        this.epochCheckPipeline = undefined;
      }
    }
    this.deliveryService = new InteractivePermissionDelivery({
      pipeline: () => this.pipeline,
      ledger: this.ledger,
      auditGate: this.mutant === "M9" ? undefined : this.audit.gate,
      now: this.now,
    });
    await this.audit.reconcile();
    if (!this.delegatedOnce && this.delegation && this.store.status().state === "ready" && this.audit.gate.state().state === "consistent") {
      try {
        this.delegation.delegate("ws-1", { requestId: randomUUID() }, { deviceId: OWNER_ACTOR.deviceId });
        this.delegatedOnce = true;
      } catch {}
    }
    this.recordHead();
  }

  shutdown(): void {
    this.audit?.stop();
    this.halt?.stop();
    this.fuse?.stop();
    this.store?.close();
  }

  cleanup(): void {
    this.shutdown();
    rmSync(this.root, { recursive: true, force: true });
  }

  async restart(blocked = false): Promise<void> {
    this.shutdown();
    this.storeBlocked = blocked;
    await this.boot();
  }

  async takeSnapshot(): Promise<Snapshot> {
    const prevBlocked = this.storeBlocked;
    const head = this.chain.head();
    const snap = this.halt.snapshot();
    const epochDemo = this.halt.epoch("demo");
    this.shutdown();
    const id = ++this.snapshotCounter;
    const dir = join(this.root, `snap-${id}`);
    cpSync(this.stateDir, dir, { recursive: true });
    this.storeBlocked = prevBlocked;
    await this.boot();
    const created: Snapshot = {
      id,
      dir,
      seq: head?.seq ?? 0,
      restoreEpoch: head?.restoreEpoch ?? 0,
      haltRevision: snap.haltRevision,
      haltEpochRevision: snap.haltEpochRevision,
      epochDemo,
    };
    this.snapshots.push(created);
    if (this.snapshots.length > 6) {
      const dropped = this.snapshots.shift()!;
      rmSync(dropped.dir, { recursive: true, force: true });
    }
    return created;
  }

  async engage(scope: "host" | "project", projectId?: string, reason?: string): Promise<void> {
    const target = scope === "host" ? ({ scope: "host" } as const) : ({ scope: "project", projectId: projectId ?? "demo" } as const);
    try {
      await this.halt.engage(target, { requestId: randomUUID(), ...(reason ? { reason } : {}) }, OWNER_ACTOR);
    } catch (error) {
      throw new SimViolation(this.seed, this.step, "I2", `engage failed in state ${this.audit.auditState()}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const check = this.halt.check(scope === "project" ? { projectId: projectId ?? "demo" } : {});
    if (check.state !== "halted") {
      throw new SimViolation(this.seed, this.step, "I2", `engage did not cover ${scope}`);
    }
    this.recordHead();
  }

  async release(scope: "host" | "project", projectId?: string): Promise<boolean> {
    const target = scope === "host" ? ({ scope: "host" } as const) : ({ scope: "project", projectId: projectId ?? "demo" } as const);
    try {
      const result = await this.halt.release(target, { requestId: randomUUID() }, OWNER_ACTOR);
      this.recordHead();
      return result.released;
    } catch {
      this.recordHead();
      return false;
    }
  }

  async crashEngageAt(cut: "before-E1" | "after-E1" | "after-E2" | "after-E3" | "in-tx-E4"): Promise<void> {
    const priorHolds = this.audit.gate.state();
    const view = this.halt.view();
    const candidates: Array<{ scope: "host" } | { scope: "project"; projectId: string }> = [];
    if (!view.readable || !view.host) candidates.push({ scope: "host" });
    for (const p of PROJECTS) {
      if (!view.readable || !view.projects.some(item => item.projectId === p)) {
        candidates.push({ scope: "project", projectId: p });
      }
    }
    if (candidates.length === 0) return;
    const target = this.rng.pick(candidates);
    this.faultFired = false;
    if (cut === "before-E1") {
      await this.restart(false);
    } else if (cut === "after-E1") {
      this.failNextEpochsWrite = true;
      await this.halt.engage(target, { requestId: randomUUID(), reason: "crash-e1" }, OWNER_ACTOR).catch(() => {});
      this.failNextEpochsWrite = false;
      if (!this.faultFired) throw new SimViolation(this.seed, this.step, "I11", "after-E1 fault never fired");
      await this.restart(false);
    } else if (cut === "after-E2") {
      this.failNextRecordWrite = true;
      await this.halt.engage(target, { requestId: randomUUID(), reason: "crash-e2" }, OWNER_ACTOR).catch(() => {});
      this.failNextRecordWrite = false;
      if (!this.faultFired) throw new SimViolation(this.seed, this.step, "I11", "after-E2 fault never fired");
      await this.restart(false);
    } else {
      const dbPath = evidenceDatabasePath(this.stateDir);
      installSqliteAbortTrigger(dbPath, "sim_fail_engage_applied", "NEW.action = 'halt.engage.applied'");
      try {
        await this.halt.engage(target, { requestId: randomUUID(), reason: `crash-${cut}` }, OWNER_ACTOR).catch(() => {});
      } finally {
        dropSqliteTrigger(dbPath, "sim_fail_engage_applied");
      }
      const heldNow = this.audit.gate.state();
      if (heldNow.state !== "held" || !heldNow.reasons.includes("chain-lag")) {
        throw new SimViolation(this.seed, this.step, "I11", `${cut} applied-tx fault did not trigger chain-lag`);
      }
      await this.restart(false);
    }
    if (priorHolds.state === "consistent") {
      const after = this.audit.gate.state();
      if (after.state !== "consistent") {
        throw new SimViolation(this.seed, this.step, "I11", `crash at ${cut} did not reconcile to consistent: ${JSON.stringify(after)}`);
      }
    }
  }

  async crashReleaseAt(cut: "before-R1" | "after-R1" | "after-R2" | "after-R3" | "in-tx-R4"): Promise<void> {
    const priorHolds = this.audit.gate.state();
    const view = this.halt.view();
    const target = view.readable && view.host
      ? ({ scope: "host" } as const)
      : view.readable && view.projects[0]
        ? ({ scope: "project", projectId: view.projects[0].projectId } as const)
        : undefined;
    if (!target) return;
    this.faultFired = false;
    if (cut === "before-R1") {
      if (this.mutant === "M7") return;
      const dbPath = evidenceDatabasePath(this.stateDir);
      installSqliteAbortTrigger(dbPath, "sim_fail_release_intent", "NEW.action = 'halt.release.intent'");
      let threw = false;
      try {
        await this.halt.release(target, { requestId: randomUUID() }, OWNER_ACTOR);
      } catch {
        threw = true;
      } finally {
        dropSqliteTrigger(dbPath, "sim_fail_release_intent");
      }
      if (!threw) throw new SimViolation(this.seed, this.step, "I7", "before-R1 release intent failure did not block release");
      await this.restart(false);
    } else if (cut === "after-R1") {
      this.failNextEpochsWrite = true;
      await this.halt.release(target, { requestId: randomUUID() }, OWNER_ACTOR).catch(() => {});
      this.failNextEpochsWrite = false;
      if (!this.faultFired) throw new SimViolation(this.seed, this.step, "I11", "after-R1 fault never fired");
      await this.restart(false);
    } else if (cut === "after-R2") {
      this.failNextRecordWrite = true;
      await this.halt.release(target, { requestId: randomUUID() }, OWNER_ACTOR).catch(() => {});
      this.failNextRecordWrite = false;
      if (!this.faultFired) throw new SimViolation(this.seed, this.step, "I11", "after-R2 fault never fired");
      await this.restart(false);
    } else {
      const dbPath = evidenceDatabasePath(this.stateDir);
      installSqliteAbortTrigger(dbPath, "sim_fail_release_applied", "NEW.action = 'halt.release.applied'");
      try {
        await this.halt.release(target, { requestId: randomUUID() }, OWNER_ACTOR).catch(() => {});
      } finally {
        dropSqliteTrigger(dbPath, "sim_fail_release_applied");
      }
      const heldNow = this.audit.gate.state();
      if (this.mutant !== "M7" && (heldNow.state !== "held" || !heldNow.reasons.includes("chain-lag"))) {
        throw new SimViolation(this.seed, this.step, "I11", `${cut} applied-tx fault did not trigger chain-lag`);
      }
      await this.restart(false);
    }
    if (priorHolds.state === "consistent") {
      const after = this.audit.gate.state();
      if (after.state !== "consistent") {
        throw new SimViolation(this.seed, this.step, "I11", `release crash at ${cut} held: ${JSON.stringify(after)}`);
      }
    }
  }

  async attemptPermissionReuseDelivery(): Promise<void> {
    if (!this.deliveryService || !this.pipeline || !this.ledger) return;
    const reqId = randomUUID();
    const ep = this.halt.epoch("demo");
    const req = makeSimPermissionRequest(reqId, "demo", "npm test");
    const target: PermissionInteractiveTarget = {
      request: req,
      check: async () => ({ ok: true as const, accept: 1, reject: 2 }),
      answer: async () => {
        if (this.audit.gate.state().state === "held") {
          this.heldPermDeliveries += 1;
        }
        return "delivered" as const;
      },
    };
    const handled = await this.deliveryService.handle(target);
    if (handled.handled && handled.result === "allowed" && ep) {
      this.activeVerdictEpochs.set(handled.decisionId, ep);
      this.activeVerdicts.push({ decisionId: handled.decisionId, request: req, epoch: ep });
      if (this.activeVerdicts.length > 8) this.activeVerdicts.shift();
    }
    this.recordHead();
  }

  closeFuseWithTrip(): void {
    if (this.store.status().state !== "ready" || !this.fuse.view().authoritative) return;
    for (let i = 0; i < 3 && this.fuse.view().host.state !== "open"; i++) {
      this.fuse.admit({
        launchId: randomUUID(),
        projectId: "demo",
        purpose: "work",
        role: "implementer",
        profileId: "p-1",
      });
    }
    const res = this.fuse.close({ scope: "host" });
    if (res !== "closed") {
      throw new SimViolation(this.seed, this.step, "I1", `fuse.close after tripping returned ${res}`);
    }
    const row = this.store.read(db => db.get<{ seq: number; encrypted_detail: string | null }>(
      "SELECT seq, encrypted_detail FROM audit_chain WHERE action = 'fuse.close' ORDER BY seq DESC LIMIT 1",
    ));
    if (!row || !row.encrypted_detail) {
      throw new SimViolation(this.seed, this.step, "I1", "fuse.close succeeded without recording audit row");
    }
    const opened = this.store.read(db => db.open<SealedAuditDetail>("audit_chain", String(row.seq), row.encrypted_detail!));
    const closedIds = opened.detail.closedTripIds as string[] | undefined;
    if (!Array.isArray(closedIds) || closedIds.length === 0) {
      throw new SimViolation(this.seed, this.step, "I1", "fuse.close audit row missing closedTripIds");
    }
    for (const tripId of closedIds) {
      const trip = this.store.read(db => db.get<{ closed_at: number | null }>(
        "SELECT closed_at FROM fuse_trips WHERE trip_id = ?",
        tripId,
      ));
      if (!trip || trip.closed_at === null) {
        throw new SimViolation(this.seed, this.step, "I1", `fuse.close trip ${tripId} not closed in fuse_trips`);
      }
    }
    this.recordHead();
  }

  async attemptAutonomousRelease(): Promise<void> {
    await this.halt.flushUnsettledReleases().catch(() => {});
  }

  async refreshWitness(peer: WitnessPeer): Promise<{
    alarmed: boolean;
    prompted: boolean;
    restored: boolean;
    restorePromptId?: string;
  }> {
    const incoming = this.audit.checkpoint();
    if (!incoming) return { alarmed: Boolean(peer.record?.alarm), prompted: false, restored: false };

    const result = await evaluateWitnessCheckpoint({
      connection: "sim://host",
      stored: peer.record,
      incoming,
      role: peer.role,
      holdReasons: this.audit.meAudit().holdReasons,
      acceptSeqRegression: this.mutant === "M1",
      acceptUnackedRestoreEpoch: this.mutant === "M8",
      persistRecord: rec => {
        peer.record = rec;
      },
      transport: {
        fetchProof: async (afterSeq, limit): Promise<AuditProofPage> => this.audit.proof(afterSeq, limit),
        fetchRestoreCurrent: async (): Promise<RestoreCurrentSummary | undefined> => this.audit.restoreCurrent(),
        postWitness: async (request: WitnessRequest) => {
          this.audit.handleWitness(request, { deviceId: peer.id });
          this.recordHead();
        },
        requestId: () => randomUUID(),
      },
      now: () => new Date(this.now()).toISOString(),
    });
    if (result.record) peer.record = result.record;
    peer.prompted = Boolean(result.restorePrompt);
    return {
      alarmed: result.outcome === "alarm",
      prompted: Boolean(result.restorePrompt),
      restored: result.outcome === "restored",
      ...(result.restorePrompt ? { restorePromptId: result.restorePrompt.summary.restoreId } : {}),
    };
  }

  async restoreSnapshot(
    snap: Snapshot,
    mode: "all" | "sqlite-only" | "halt-only" | "epochs-only" | "delete-halt" | "delete-epochs",
    options?: { declarePathA?: boolean },
  ): Promise<void> {
    const chainBefore = this.chain.verifyFromGenesis();
    const expectedActiveHalts = chainBefore.ok && !chainBefore.empty ? chainBefore.halt.halts : [];
    const epochsBefore = new Set<string>();
    for (const p of PROJECTS) {
      const ep = this.halt.epoch(p);
      if (ep) epochsBefore.add(`${p}=${ep}`);
    }
    if (snap.epochDemo) epochsBefore.add(`demo=${snap.epochDemo}`);
    for (const [, ep] of this.activeVerdictEpochs) epochsBefore.add(`demo=${ep}`);
    const witnessesAhead = this.witnesses.filter(w =>
      w.record && (
        w.record.restoreEpoch > snap.restoreEpoch
        || (w.record.restoreEpoch === snap.restoreEpoch && w.record.signed.checkpoint.seq > snap.seq)
        || (w.record.restoreEpoch === snap.restoreEpoch && w.record.signed.checkpoint.seq === snap.seq && (
          w.record.signed.checkpoint.haltRevision > snap.haltRevision
          || w.record.signed.checkpoint.haltEpochRevision > snap.haltEpochRevision
        ))
      ),
    );

    this.shutdown();
    if (mode === "all") {
      rmSync(this.stateDir, { recursive: true, force: true });
      cpSync(snap.dir, this.stateDir, { recursive: true });
      if (options?.declarePathA) {
        writeRestoreMarker(this.stateDir, this.key, {
          version: 1,
          restoreId: randomUUID(),
          declaredAt: new Date(this.now()).toISOString(),
          reason: "Sim Path A restore",
        });
      }
    } else if (mode === "sqlite-only") {
      rmSync(join(this.stateDir, "evidence"), { recursive: true, force: true });
      cpSync(join(snap.dir, "evidence"), join(this.stateDir, "evidence"), { recursive: true });
    } else if (mode === "halt-only") {
      const src = join(snap.dir, HALT_FILE);
      if (existsSync(src)) cpSync(src, join(this.stateDir, HALT_FILE));
      else rmSync(join(this.stateDir, HALT_FILE), { force: true });
    } else if (mode === "epochs-only") {
      const src = join(snap.dir, HALT_EPOCHS_FILE);
      if (existsSync(src)) cpSync(src, join(this.stateDir, HALT_EPOCHS_FILE));
      else rmSync(join(this.stateDir, HALT_EPOCHS_FILE), { force: true });
    } else if (mode === "delete-halt") {
      rmSync(join(this.stateDir, HALT_FILE), { force: true });
    } else {
      rmSync(join(this.stateDir, HALT_EPOCHS_FILE), { force: true });
    }

    await this.boot();

    if (mode === "halt-only" || mode === "delete-halt") {
      for (const h of expectedActiveHalts) {
        const check = this.halt.check(h.scope === "project" ? { projectId: h.projectId } : {});
        if (check.state !== "halted") {
          throw new SimViolation(this.seed, this.step, "I4", `after ${mode}, active halt ${h.scope} was not reinstated`);
        }
      }
    }

    if (mode === "epochs-only" && snap.haltEpochRevision < (chainBefore.ok && !chainBefore.empty ? chainBefore.halt.side.haltEpochRevision : 0)) {
      for (const p of PROJECTS) {
        const nowEp = this.halt.epoch(p);
        if (nowEp && epochsBefore.has(`${p}=${nowEp}`)) {
          throw new SimViolation(this.seed, this.step, "I5", `after epochs rollback, earlier epoch ${nowEp} stayed applicable for ${p}`);
        }
      }
      if (this.epochCheckPipeline) {
        for (const v of this.activeVerdicts) {
          if (this.epochCheckPipeline.applicable(v.decisionId, v.request)) {
            throw new SimViolation(this.seed, this.step, "I5", `persisted verdict ${v.decisionId} stayed applicable after epochs rollback`);
          }
        }
      }
    }

    if (mode === "all" && !options?.declarePathA && witnessesAhead.length > 0) {
      const hostHeldAtStartup = this.audit.gate.state().state === "held";
      for (const w of witnessesAhead) {
        const res = await this.refreshWitness(w);
        if (!hostHeldAtStartup && !res.alarmed) {
          throw new SimViolation(this.seed, this.step, "I3", `full rollback undetected by host and witness ${w.id}`);
        }
      }
    }

    if (mode === "all" && options?.declarePathA) {
      for (const w of this.witnesses) {
        if (!w.record) continue;
        const res = await this.refreshWitness(w);
        if (!res.alarmed && !res.prompted) {
          throw new SimViolation(this.seed, this.step, "I9", `witness ${w.id} accepted unacknowledged restore epoch`);
        }
      }
    }
  }

  async completeRestoreCeremony(path: "A-ack" | "B-declare"): Promise<void> {
    const ownerWitness = this.witnesses[0]!;
    if (path === "A-ack") {
      const current = this.audit.restoreCurrent();
      if (!current || current.acknowledged) return;
      this.audit.ackRestore({
        requestId: randomUUID(),
        restoreId: current.restoreId,
        confirm: "restored-from-backup",
        ...(ownerWitness.record ? { seen: ownerWitness.record.signed } : {}),
      }, { deviceId: ownerWitness.id });
    } else {
      await this.audit.declareRestore({
        requestId: randomUUID(),
        reason: "Sim Path B restore",
        ...(ownerWitness.record ? { seen: ownerWitness.record.signed } : {}),
      }, OWNER_ACTOR);
    }
    const summary = this.audit.restoreCurrent()!;
    const lostWitnessSnapshots = this.witnesses
      .filter(w => w.record && w.record.restoreEpoch < summary.restoreEpoch && w.record.signed.checkpoint.seq > summary.base.seq)
      .map(w => ({ id: w.id, seq: w.record!.signed.checkpoint.seq, headHash: w.record!.signed.checkpoint.headHash }));

    for (const w of this.witnesses) {
      if (!w.record) continue;
      const res = await this.refreshWitness(w);
      if (res.alarmed || w.record.alarm) {
        throw new SimViolation(this.seed, this.step, "I8", `witness ${w.id} stayed alarmed after acknowledged restore`);
      }
      if (w.record.restoreEpoch !== summary.restoreEpoch) {
        throw new SimViolation(this.seed, this.step, "I8", `witness ${w.id} did not move to restoreEpoch ${summary.restoreEpoch}`);
      }
    }
    assertLostHeadsRecorded(this.store, summary.base.seq, lostWitnessSnapshots, this.seed, this.step);
    this.recordHead();
  }

  checkInvariants(step: number, forceFull = false): void {
    this.step = step;

    if (this.heldPermDeliveries > 0 || this.heldAutoReleases > 0) {
      throw new SimViolation(this.seed, step, "I6", `held gate leaked perm=${this.heldPermDeliveries} autoRelease=${this.heldAutoReleases}`);
    }
    if (this.releaseWithoutPriorIntent > 0) {
      throw new SimViolation(this.seed, step, "I7", `halt.sealed wrote ${this.releaseWithoutPriorIntent} release(s) before halt.release.intent committed`);
    }

    if (this.store.status().state === "ready") {
      const liveHead = this.chain.head();
      const doFull = forceFull || this.needFullVerify || this.mutant === "M4" || step === 0 || step % 10 === 0
        || !liveHead || liveHead.seq < this.lastVerifiedSeq;
      let head: { seq: number; hash: string } | undefined;
      let verifiedHalts: readonly { scope: string; projectId?: string }[] | undefined;
      if (doFull) {
        const verified = this.chain.verifyFromGenesis({ checkSeqContiguous: this.mutant !== "M4" });
        if (!verified.ok) {
          throw new SimViolation(this.seed, step, "I1", `verifyFromGenesis failed: ${verified.failure} at seq=${verified.seq}`);
        }
        if (!verified.empty) {
          head = verified.head;
          verifiedHalts = verified.halt.halts;
          this.lastVerifiedSeq = verified.head.seq;
          this.needFullVerify = false;
        }
      } else if (liveHead) {
        if (liveHead.seq > this.lastVerifiedSeq) {
          const range = this.chain.verifyRange(this.lastVerifiedSeq + 1, liveHead.seq);
          if (!range.ok) {
            throw new SimViolation(this.seed, step, "I1", `verifyRange failed: ${range.failure} at seq=${range.seq}`);
          }
          this.lastVerifiedSeq = liveHead.seq;
        }
        head = { seq: liveHead.seq, hash: liveHead.hash };
      }

      if (head) {
        if (doFull) {
          const seqs = this.store.read(db => db.all<{ seq: number }>("SELECT seq FROM audit_chain ORDER BY seq ASC").map(r => r.seq));
          for (let i = 0; i < seqs.length; i++) {
            if (seqs[i] !== i + 1) {
              throw new SimViolation(this.seed, step, "I12", `non-contiguous seq at index ${i}: got ${seqs[i]}`);
            }
          }
        }
        if (this.lastAppendedSeq > 0) {
          if (head.seq !== this.lastAppendedSeq || head.hash !== this.lastAppendedHash) {
            throw new SimViolation(
              this.seed,
              step,
              "I1",
              `head (${head.seq}:${head.hash.slice(0, 8)}) != lastAppended (${this.lastAppendedSeq}:${this.lastAppendedHash.slice(0, 8)})`,
            );
          }
        }

        const fileRec = readHaltRecord(join(this.stateDir, HALT_FILE), this.key);
        const fileEp = readHaltEpochs(join(this.stateDir, HALT_EPOCHS_FILE), this.key);
        const gate = this.audit.gate.state();
        const holdSet = new Set(gate.state === "held" ? gate.reasons : []);

        this.store.read(db => {
          const relRows = db.all<{ seq: number; action: string; encrypted_detail: string | null }>(
            "SELECT seq, action, encrypted_detail FROM audit_chain WHERE seq > ? AND action IN ('halt.release.intent', 'halt.release.applied') ORDER BY seq ASC",
            this.lastCheckedReleaseSeq,
          );
          for (const row of relRows) {
            if (!row.encrypted_detail) continue;
            const opened = db.open<SealedAuditDetail>("audit_chain", String(row.seq), row.encrypted_detail);
            const reqId = String(opened.detail.requestId ?? "");
            if (row.action === "halt.release.intent") {
              if (!this.releaseIntentSeqByRequest.has(reqId)) this.releaseIntentSeqByRequest.set(reqId, row.seq);
            } else {
              const intentSeq = this.releaseIntentSeqByRequest.get(reqId);
              if (intentSeq === undefined || intentSeq >= row.seq) {
                throw new SimViolation(this.seed, step, "I7", `halt.release.applied at seq=${row.seq} lacks preceding intent for requestId=${reqId}`);
              }
            }
            this.lastCheckedReleaseSeq = row.seq;
          }
        });

        const filesAlignedWithChain = !holdSet.has("halt-ahead-unverified")
          && !holdSet.has("halt-unreadable")
          && !holdSet.has("epoch-unreadable")
          && !holdSet.has("chain-missing")
          && !holdSet.has("chain-lag");

        if (verifiedHalts && fileRec.state === "readable" && filesAlignedWithChain) {
          for (const h of verifiedHalts) {
            const present = fileRec.record.halts.some(f => f.scope === h.scope && (h.scope === "host" || f.projectId === h.projectId));
            if (!present) {
              throw new SimViolation(this.seed, step, "I7", `active chain halt ${h.scope} missing from halt.sealed without recorded release intent`);
            }
          }
        }

        const ckpt = this.audit.checkpoint();
        if (ckpt) {
          if (ckpt.signature !== this.lastVerifiedSignature) {
            if (!verifyCheckpointSignature(ckpt)) {
              throw new SimViolation(this.seed, step, "I10", "served checkpoint failed signature verification");
            }
            this.lastVerifiedSignature = ckpt.signature;
          }
          if (ckpt.checkpoint.seq !== head.seq || ckpt.checkpoint.headHash !== head.hash) {
            throw new SimViolation(this.seed, step, "I10", "checkpoint head differs from chain head");
          }
          if (filesAlignedWithChain) {
            if (fileRec.state !== "readable" || fileEp.state !== "readable") {
              throw new SimViolation(this.seed, step, "I10", "files missing/unreadable while aligned checkpoint served");
            }
            const recomputedHalt = computeHaltDigest(fileRec.record.revision, fileRec.record.halts);
            const recomputedEp = computeHaltEpochDigest(fileEp.epochs);
            if (ckpt.checkpoint.haltDigest !== recomputedHalt || ckpt.checkpoint.haltEpochDigest !== recomputedEp) {
              throw new SimViolation(
                this.seed,
                step,
                "I10",
                `checkpoint digests differ from files (action=${this.lastAction}, gate=${JSON.stringify(gate)}, ckptHalt=${ckpt.checkpoint.haltRevision}:${ckpt.checkpoint.haltDigest.slice(0, 8)} vs fileHalt=${fileRec.record.revision}:${recomputedHalt.slice(0, 8)}, ckptEp=${ckpt.checkpoint.haltEpochRevision}:${ckpt.checkpoint.haltEpochDigest.slice(0, 8)} vs fileEp=${fileEp.epochs.revision}:${recomputedEp.slice(0, 8)})`,
              );
            }
          }
        }
      }
    }
  }

  async runRandomStep(step: number): Promise<void> {
    this.step = step;
    const roll = this.rng.int(1, 100);
    if (roll <= 18) {
      const scope = this.rng.next() < 0.5 ? "host" : "project";
      this.lastAction = `engage:${scope}`;
      await this.engage(scope, this.rng.pick(PROJECTS), `sim-${step}`);
    } else if (roll <= 32) {
      const scope = this.rng.next() < 0.5 ? "host" : "project";
      this.lastAction = `release:${scope}`;
      await this.release(scope, this.rng.pick(PROJECTS));
    } else if (roll <= 42) {
      this.lastAction = "perm-and-auto-release";
      await this.attemptPermissionReuseDelivery();
      await this.attemptAutonomousRelease();
    } else if (roll <= 48) {
      this.lastAction = "delegation";
      if (this.delegation && this.store.status().state === "ready" && this.audit.gate.state().state === "consistent") {
        try {
          if (this.rng.next() < 0.5) this.delegation.delegate("ws-1", { requestId: randomUUID() }, { deviceId: OWNER_ACTOR.deviceId });
          else this.delegation.revoke("ws-1", { requestId: randomUUID() }, { deviceId: OWNER_ACTOR.deviceId });
          this.recordHead();
        } catch {}
      }
    } else if (roll <= 52) {
      this.lastAction = "fuse-close";
      this.closeFuseWithTrip();
    } else if (roll <= 62) {
      this.lastAction = "refresh-witness";
      await this.refreshWitness(this.rng.pick(this.witnesses));
    } else if (roll <= 68) {
      this.lastAction = "push-anchor";
      this.anchor.available = this.rng.next() < 0.5;
      await this.audit.pushAnchor(true);
    } else if (roll <= 74) {
      this.lastAction = "take-snapshot";
      if (this.store.status().state === "ready" && this.audit.gate.state().state === "consistent") {
        await this.takeSnapshot();
      }
    } else if (roll <= 82) {
      const cut = this.rng.pick([
        "before-E1", "after-E1", "after-E2", "after-E3", "in-tx-E4",
        "before-R1", "after-R1", "after-R2", "after-R3", "in-tx-R4",
      ] as const);
      this.lastAction = `crash:${cut}`;
      if (cut.includes("E")) await this.crashEngageAt(cut as "before-E1" | "after-E1" | "after-E2" | "after-E3" | "in-tx-E4");
      else await this.crashReleaseAt(cut as "before-R1" | "after-R1" | "after-R2" | "after-R3" | "in-tx-R4");
    } else if (roll <= 86) {
      this.lastAction = "unavail-engage";
      await this.restart(true);
      await this.engage("project", "demo", `unavail-${step}`);
      await this.restart(false);
    } else if (roll <= 94 && this.snapshots.length > 0) {
      const snap = this.rng.pick(this.snapshots);
      const mode = this.rng.pick(["all", "sqlite-only", "halt-only", "epochs-only", "delete-halt", "delete-epochs"] as const);
      const pathA = mode === "all" && this.rng.next() < 0.4;
      this.lastAction = `restore:${mode}:pathA=${pathA}:snap=${snap.id}`;
      await this.restoreSnapshot(snap, mode, { declarePathA: pathA });
      if (mode === "all" && pathA) {
        await this.completeRestoreCeremony("A-ack");
      } else if (mode === "all" || mode === "sqlite-only") {
        await this.completeRestoreCeremony("B-declare");
      }
    } else {
      this.lastAction = "resolve-holds";
      const gate = this.audit.gate.state();
      if (gate.state === "held" && this.store.status().state === "ready") {
        if (gate.reasons.includes("restore-unacknowledged") && this.audit.restoreCurrent()) {
          await this.completeRestoreCeremony("A-ack");
        } else {
          const resolvable = gate.reasons.filter(r =>
            r !== "restore-unacknowledged" && r !== "authority-rollback"
            && r !== "chain-unavailable" && r !== "chain-reconciling" && r !== "chain-corrupt" && r !== "chain-lag",
          );
          if (resolvable.length > 0) {
            try {
              this.audit.resolveHolds({ requestId: randomUUID(), reasons: resolvable }, { deviceId: OWNER_ACTOR.deviceId });
              this.recordHead();
            } catch {}
          }
        }
      }
    }

    if (this.mutant === "M4" && step === 5 && this.store.status().state === "ready") {
      const head = this.chain.head();
      if (head && head.seq >= 3) {
        this.tamperSkippedSeq();
      }
    }

    if (this.mutant === "M5" && !this.m5Checked && this.store.status().state === "ready") {
      const head = this.chain.head();
      if (head && head.seq >= 4) {
        this.m5Checked = true;
        if (checkM5TamperedRange(this.stateDir, this.root, step, this.key, this.now)) {
          throw new SimViolation(this.seed, step, "I1", "verifyRange without predecessor seed accepted broken linkage at seq 3");
        }
      }
    }

    this.checkInvariants(step);
  }

  private tamperSkippedSeq(): void {
    const dbPath = evidenceDatabasePath(this.stateDir);
    const meta = this.store.read(db => db.get<{ value: string }>("SELECT value FROM audit_meta WHERE key = 'instance_id'"));
    const row1 = this.store.read(db => db.get<{ hash: Uint8Array }>("SELECT hash FROM audit_chain WHERE seq = 1"));
    this.shutdown();
    if (!meta || !row1) return;
    tamperSkippedSeqInDb(dbPath, meta.value, row1.hash);
    this.store = new EvidenceStore({ databasePath: dbPath, vaultKey: Buffer.from(this.key) });
    this.chain = new AuditChain({ store: this.store, vaultKey: Buffer.from(this.key), now: this.now });
  }
}

export async function runSimulation(seed: number, steps: number, mutant?: MutantId): Promise<void> {
  const sim = new AuditSimHarness(seed, mutant);
  try {
    await sim.boot();
    await sim.refreshWitness(sim.witnesses[0]!);
    sim.checkInvariants(0);
    for (let step = 1; step <= steps; step++) {
      await sim.runRandomStep(step);
    }
    sim.checkInvariants(steps, true);
  } finally {
    sim.cleanup();
  }
}
