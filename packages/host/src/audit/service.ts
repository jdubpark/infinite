import {
  type AuditCapability,
  type AuditGateState,
  type AuditHoldReason,
  type AuditProofPage,
  type AuditStatusResponse,
  type HoldsResolveRequest,
  type MeAudit,
  type RestoreAckRequest,
  type RestoreCurrentSummary,
  type RestoreDeclareRequest,
  type SignedCheckpoint,
  type WitnessRequest,
} from "@infinite/remote";
import { TeamError } from "../team-workspace.js";
import type { EvidenceStore } from "../evidence/store.js";
import { AuditChain, AUDIT_CHAIN_MODULE, type AuditHead, type ChainHaltView } from "../evidence/audit-chain.js";
import type { ChainRef } from "../halt/record.js";
import type { HaltService } from "../halt/service.js";
import type { AuditAnchor } from "./anchor.js";
import { ChildProcessAuditAnchor } from "./anchor.js";
import {
  clearResolvePhaseInTx,
  clearRestorePhaseInTx,
  consumeStartupRestoreMarker,
  engageRestoreHaltAndRemint,
  evaluateAnchorLatest,
  fetchAnchorLatest,
  readResolvePhase,
  readRestorePhase,
  setRestorePhaseInTx,
  syncUnresolvedHoldsInTx,
  writeAuditReceiptInTx,
} from "./ceremony.js";
import { CheckpointSigner } from "./checkpoint.js";
import {
  runAckRestore,
  runDeclareRestore,
  runHandleWitness,
  runResolveHolds,
  type AuditOperationContext,
} from "./operations.js";
import { reconcileGenesisIfEmpty, reconcileLocalFiles, type ReconcileRulesOverrides } from "./reconcile.js";
import { deleteRestoreMarker, readRestoreMarker } from "./restore-marker.js";
import {
  TRANSIENT_HOLD_REASONS,
  type AuditConfig,
  type AuditGate,
  type AuditStateName,
  type HaltAudit,
  type HaltTransitionDetail,
} from "./types.js";

export type AuditServiceOptions = {
  stateDir: string;
  vaultKey: Buffer;
  store: EvidenceStore;
  chain: AuditChain;
  halt: HaltService;
  config?: AuditConfig;
  anchor?: AuditAnchor;
  delegationDigest?: () => string | undefined;
  now?: () => number;
  retryMs?: number;
  reconcileOverrides?: ReconcileRulesOverrides;
  omitEpochDigestInCheckpoint?: boolean;
};

const DEFAULT_RETRY_MS = 60_000;
const DEFAULT_MAX_UNWITNESSED_SECONDS = 3600;
const DEFAULT_ANCHOR_INTERVAL_SECONDS = 600;
const DEFAULT_ANCHOR_MAX_ENTRIES = 64;
const ZERO_HEX = "0".repeat(64);
const HOST_ACTOR = { kind: "host" as const, id: "host" };

export class AuditService {
  private readonly stateDir: string;
  private readonly vaultKey: Buffer;
  private readonly store: EvidenceStore;
  readonly chain: AuditChain;
  private readonly halt: HaltService;
  private readonly signer: CheckpointSigner;
  private readonly anchor: AuditAnchor | undefined;
  private readonly delegationDigest: (() => string | undefined) | undefined;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly maxUnwitnessedSeconds: number;
  private readonly enforceUnwitnessed: boolean;
  private readonly anchorIntervalSeconds: number;
  private readonly anchorMaxEntries: number;
  private readonly reconcileOverrides: ReconcileRulesOverrides | undefined;
  private readonly omitEpochDigestInCheckpoint: boolean;

  private stateName: AuditStateName = "opening";
  private holds = new Set<AuditHoldReason>(["chain-reconciling"]);
  private cachedHead: AuditHead | undefined;
  private cachedHaltView: ChainHaltView | undefined;
  private cachedCheckpointKey: string | undefined;
  private cachedCheckpoint: SignedCheckpoint | undefined;
  private anchorStatus: "unconfigured" | "healthy" | "unreachable" | "regression" = "unconfigured";
  private lastAnchorAttemptMs = 0;
  private retryTimer: ReturnType<typeof setInterval> | undefined;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private anchorTimer: ReturnType<typeof setInterval> | undefined;
  private anchorInFlight = false;
  private pendingForcedAnchor = false;
  private stopped = false;
  private unsubscribeCommit: (() => void) | undefined;
  private readonly externalLagSources = new Set<string>();
  private haltChainLag = false;

  readonly gate: AuditGate;

  constructor(options: AuditServiceOptions) {
    this.stateDir = options.stateDir;
    this.vaultKey = Buffer.from(options.vaultKey);
    this.store = options.store;
    this.chain = options.chain;
    this.halt = options.halt;
    this.signer = new CheckpointSigner(options.vaultKey);
    this.delegationDigest = options.delegationDigest;
    this.now = options.now ?? Date.now;
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
    this.maxUnwitnessedSeconds = options.config?.witness?.maxUnwitnessedSeconds ?? DEFAULT_MAX_UNWITNESSED_SECONDS;
    this.enforceUnwitnessed = options.config?.witness?.enforce === true;
    this.anchorIntervalSeconds = options.config?.anchor?.intervalSeconds ?? DEFAULT_ANCHOR_INTERVAL_SECONDS;
    this.anchorMaxEntries = options.config?.anchor?.maxEntries ?? DEFAULT_ANCHOR_MAX_ENTRIES;
    this.reconcileOverrides = options.reconcileOverrides;
    this.omitEpochDigestInCheckpoint = options.omitEpochDigestInCheckpoint === true;
    this.anchor = options.anchor ?? (options.config?.anchor
      ? new ChildProcessAuditAnchor({
          command: options.config.anchor.command,
          timeoutMs: options.config.anchor.timeoutMs,
        })
      : undefined);
    this.anchorStatus = this.anchor ? "healthy" : "unconfigured";

    this.gate = {
      state: () => this.gateState(),
      allows: (capability: AuditCapability) => this.allows(capability),
    };

    if (this.anchor) {
      this.unsubscribeCommit = this.store.onCommit(() => {
        queueMicrotask(() => {
          if (!this.stopped && (this.stateName === "consistent" || this.stateName === "held")) {
            void this.pushAnchor(false).catch(() => {});
          }
        });
      });
    }
  }

  publicKey(): string {
    return this.signer.publicKey;
  }

  publicKeyHex(): string {
    return this.signer.publicKeyHex;
  }

  auditState(): AuditStateName {
    return this.stateName;
  }

  noteStartupFailure(): void {
    this.holds.add("chain-reconciling");
    if (this.stateName === "consistent") this.stateName = "held";
    this.cachedCheckpoint = undefined;
    this.cachedCheckpointKey = undefined;
    this.halt.holdStartupGuard("Audit startup reconciliation failed; every launch waits");
  }

  noteChainLag(source?: string): void {
    if (source) this.externalLagSources.add(source);
    else this.haltChainLag = true;
    this.holds.add("chain-lag");
    this.stateName = "held";
    this.cachedCheckpoint = undefined;
    this.cachedCheckpointKey = undefined;
    if (!source) this.scheduleRecoveryReconcile();
  }

  clearChainLag(source: string): void {
    if (!this.externalLagSources.delete(source)) return;
    if (this.externalLagSources.size > 0) return;
    if (!this.haltChainLag
      && !this.cachedHaltView?.pendingIntent
      && this.store.status().modules[AUDIT_CHAIN_MODULE] === "ready"
      && !readResolvePhase(this.chain)) {
      this.holds.delete("chain-lag");
      this.cachedCheckpoint = undefined;
      this.cachedCheckpointKey = undefined;
      this.refreshFinalState();
      return;
    }
    this.scheduleRecoveryReconcile();
  }

  gateState(): AuditGateState {
    this.refreshUnwitnessedHold();
    if (this.stateName === "consistent" && this.holds.size === 0) {
      return { state: "consistent" };
    }
    const reasons = [...this.holds].sort();
    if (reasons.length === 0) {
      if (this.stateName === "chainUnavailable") reasons.push("chain-unavailable");
      else if (this.stateName !== "consistent") reasons.push("chain-reconciling");
    }
    return { state: "held", reasons };
  }

  allows(_capability: AuditCapability): boolean {
    return this.gateState().state === "consistent";
  }

  meAudit(): MeAudit {
    const gate = this.gateState();
    const holdReasons = gate.state === "held" ? gate.reasons : [];
    if (this.stateName === "chainUnavailable") {
      return { version: 1, status: "unavailable", holdReasons };
    }
    if (this.stateName === "opening" || this.stateName === "verifying" || this.stateName === "reconciling") {
      return { version: 1, status: "reconciling", holdReasons };
    }
    const signed = this.checkpoint();
    return {
      version: 1,
      ...(signed ? { signed } : {}),
      status: gate.state === "consistent" ? "consistent" : "held",
      holdReasons,
    };
  }

  private currentHead(): AuditHead | undefined {
    if (this.stateName === "chainUnavailable" || this.holds.has("chain-corrupt")) return undefined;
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] === "ready") {
      try {
        const live = this.chain.head();
        if (live) this.cachedHead = live;
      } catch {
      }
    }
    return this.cachedHead;
  }

  private eligibleForCheckpoint(holds: ReadonlySet<AuditHoldReason>): boolean {
    return !holds.has("chain-corrupt")
      && !holds.has("chain-unavailable")
      && !holds.has("chain-lag")
      && !holds.has("chain-reconciling")
      && this.externalLagSources.size === 0
      && this.cachedHaltView?.pendingIntent === undefined;
  }

  private signCheckpointIfEligible(head: AuditHead, holds: ReadonlySet<AuditHoldReason>): SignedCheckpoint | undefined {
    if (!this.cachedHaltView || !this.eligibleForCheckpoint(holds)) return undefined;
    const state: "consistent" | "held" = holds.size === 0 ? "consistent" : "held";
    return this.signCheckpointFor(head, state);
  }

  checkpoint(): SignedCheckpoint | undefined {
    if (this.stateName !== "consistent" && this.stateName !== "held") return undefined;
    const head = this.currentHead();
    if (!head || !this.cachedHaltView) return undefined;
    if (!this.eligibleForCheckpoint(this.holds)) return undefined;
    const gate = this.gateState();
    const state = gate.state === "consistent" ? "consistent" : "held";
    const side = this.cachedHaltView.side;
    const epochDigest = this.omitEpochDigestInCheckpoint ? ZERO_HEX : side.haltEpochDigest;
    const cacheKey = `${head.instanceId}:${head.restoreEpoch}:${head.seq}:${head.hash}:${side.haltRevision}:${side.haltDigest}:${side.haltEpochRevision}:${epochDigest}:${state}`;
    if (this.cachedCheckpoint && this.cachedCheckpointKey === cacheKey) {
      return this.cachedCheckpoint;
    }
    const signed = this.signCheckpointFor(head, state);
    this.cachedCheckpointKey = cacheKey;
    this.cachedCheckpoint = signed;
    return signed;
  }

  private signCheckpointFor(head: AuditHead, state: "consistent" | "held"): SignedCheckpoint {
    const side = this.cachedHaltView!.side;
    const epochDigest = this.omitEpochDigestInCheckpoint ? ZERO_HEX : side.haltEpochDigest;
    return this.signer.sign({
      version: 1,
      instanceId: head.instanceId,
      restoreEpoch: head.restoreEpoch,
      seq: head.seq,
      headHash: head.hash,
      haltRevision: side.haltRevision,
      haltDigest: side.haltDigest,
      haltEpochRevision: side.haltEpochRevision,
      haltEpochDigest: epochDigest,
      state,
      recordedAt: this.chain.nowTimestamp(),
    });
  }

  proof(afterSeq: number, limit: number): AuditProofPage {
    if (this.stateName === "chainUnavailable" || this.holds.has("chain-corrupt")) {
      throw new TeamError(503, "audit-unavailable", "The audit chain is unavailable.");
    }
    return this.chain.proof(afterSeq, limit);
  }

  restoreCurrent(): RestoreCurrentSummary | undefined {
    const restore = this.cachedHaltView?.restore;
    const head = this.currentHead();
    if (!restore || !head) return undefined;
    return {
      instanceId: head.instanceId,
      restoreId: restore.restoreId,
      reason: restore.reason,
      declaredAt: restore.declaredAt,
      declaredBy: restore.declaredBy,
      declaredSeq: restore.declaredSeq,
      priorRestoreEpoch: restore.priorRestoreEpoch,
      restoreEpoch: restore.restoreEpoch,
      base: restore.base,
      ...(restore.backupCheckpoint ? { backupCheckpoint: restore.backupCheckpoint } : {}),
      ...(restore.acknowledged
        ? {
            acknowledged: {
              seq: restore.acknowledged.seq,
              at: restore.acknowledged.at,
              lostRows: restore.acknowledged.lostRows,
              ...(restore.acknowledged.lostHead ? { lostHead: restore.acknowledged.lostHead } : {}),
            },
          }
        : {}),
    };
  }

  status(): AuditStatusResponse {
    const gate = this.gateState();
    const head = this.currentHead();
    const checkpoint = this.checkpoint();
    const restore = this.restoreCurrent();
    const stats = this.chain.unwitnessedStats(this.now());
    const latestAnchor = this.chain.latestAnchorReceipt();
    return {
      state: this.stateName,
      gate,
      ...(head ? { head } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      unwitnessed: {
        rows: stats.rows,
        seconds: stats.seconds,
        maxSeconds: this.maxUnwitnessedSeconds,
        enforce: this.enforceUnwitnessed,
        exceeded: stats.rows > 0 && stats.seconds > this.maxUnwitnessedSeconds,
      },
      anchor: {
        configured: this.anchor !== undefined,
        status: this.anchorStatus,
        ...(latestAnchor
          ? {
              lastAnchoredSeq: latestAnchor.seq,
              lastAnchoredAt: latestAnchor.anchoredAt,
              ...(latestAnchor.receipt ? { lastReceipt: latestAnchor.receipt } : {}),
            }
          : {}),
      },
      witnesses: this.chain.witnessAcks(),
      ...(restore ? { restore } : {}),
    };
  }

  haltAudit(): HaltAudit {
    return {
      gate: this.gate,
      reconciling: () => this.stateName === "opening" || this.stateName === "verifying" || this.stateName === "reconciling",
      chainUnavailable: () => this.stateName === "chainUnavailable" || this.holds.has("chain-corrupt")
        || this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready",
      lastChainRef: () => this.cachedHead
        ? { instanceId: this.cachedHead.instanceId, restoreEpoch: this.cachedHead.restoreEpoch, seq: this.cachedHead.seq }
        : undefined,
      releaseApplied: (requestId: string) =>
        Boolean(this.cachedHaltView?.appliedReleaseRequestIds.has(requestId)) && !this.holds.has("chain-lag"),
      resolvePending: () => this.resolvePendingInsideQueue(),
      intent: (transition: HaltTransitionDetail) => {
        if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return { recorded: false };
        if (this.holds.has("chain-corrupt") || this.holds.has("chain-lag") || this.cachedHaltView?.pendingIntent !== undefined) {
          return { recorded: false };
        }
        try {
          const action = transition.kind === "release" ? "halt.release.intent" : "halt.engage.intent";
          const targetId = transition.target?.scope === "project" ? transition.target.projectId : "host";
          const app = this.store.write(tx => this.chain.appendInTx(tx, {
            action,
            actor: HOST_ACTOR,
            object: { kind: "halt-scope", id: targetId },
            detail: transition,
          }));
          const head = this.chain.head();
          if (head) this.cachedHead = head;
          if (this.cachedHaltView) {
            this.cachedHaltView.pendingIntent = { seq: app.seq, action, detail: structuredClone(transition) };
          }
          const chainRef: ChainRef | undefined = head
            ? { instanceId: head.instanceId, restoreEpoch: head.restoreEpoch, seq: app.seq }
            : undefined;
          return { recorded: true, seq: app.seq, ...(chainRef ? { chainRef } : {}) };
        } catch {
          return { recorded: false };
        }
      },
      applied: (transition: HaltTransitionDetail) => {
        if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return { recorded: false };
        try {
          const action = transition.kind === "release" ? "halt.release.applied" : "halt.engage.applied";
          const targetId = transition.target?.scope === "project" ? transition.target.projectId : "host";
          const app = this.store.write(tx => this.chain.appendInTx(tx, {
            action,
            actor: HOST_ACTOR,
            object: { kind: "halt-scope", id: targetId },
            detail: transition,
          }));
          const head = this.chain.head();
          if (head) this.cachedHead = head;
          if (this.cachedHaltView) {
            this.cachedHaltView.pendingIntent = undefined;
            this.cachedHaltView.side = { ...transition.to };
            if (action === "halt.engage.applied" && transition.entry) {
              const filtered = this.cachedHaltView.halts.filter(h => !(
                h.scope === transition.entry!.scope
                && (transition.entry!.scope === "host" || h.projectId === transition.entry!.projectId)
              ));
              this.cachedHaltView.halts = [...filtered, structuredClone(transition.entry)];
            } else if (action === "halt.release.applied" && transition.target) {
              const target = transition.target;
              this.cachedHaltView.halts = this.cachedHaltView.halts.filter(h => !(
                h.scope === target.scope && (target.scope === "host" || h.projectId === target.projectId)
              ));
              this.cachedHaltView.appliedReleaseRequestIds.add(transition.requestId);
            }
            const gens = transition.epochs ?? transition.epochGens;
            if (transition.epochs) this.cachedHaltView.epochs = structuredClone(transition.epochs);
            if (gens) {
              this.cachedHaltView.maxHostGen = Math.max(this.cachedHaltView.maxHostGen, gens.hostGen);
              for (const [pid, g] of Object.entries(gens.projectGens)) {
                this.cachedHaltView.maxProjectGens[pid] = Math.max(this.cachedHaltView.maxProjectGens[pid] ?? 0, g);
              }
            }
          }
          return { recorded: true, seq: app.seq };
        } catch {
          return { recorded: false };
        }
      },
      noteChainLag: () => {
        this.noteChainLag();
      },
      onTransitionCommitted: () => {
        void this.pushAnchor(true);
      },
    };
  }

  private maybeReleaseStartupGuard(markerUnreadable: boolean, restoreFailed: boolean): void {
    if (markerUnreadable || restoreFailed) return;
    if (readRestoreMarker(this.stateDir, this.vaultKey).state !== "missing") return;
    if (this.holds.has("chain-reconciling")) return;
    if (this.stateName === "opening" || this.stateName === "verifying" || this.stateName === "reconciling") return;
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] === "ready") {
      const phase = readRestorePhase(this.chain);
      if (phase?.stage === "pending-halt") return;
    }
    this.halt.releaseStartupGuard();
  }

  async reconcileStartup(): Promise<void> {
    this.halt.holdStartupGuard("Audit startup reconciliation is in progress; every launch waits");
    try {
      const markerState = readRestoreMarker(this.stateDir, this.vaultKey).state;
      if (!this.anchor && markerState === "missing") {
        if (!this.openAndVerifyInsideQueue()) {
          this.maybeReleaseStartupGuard(false, false);
          return;
        }
        if (!this.cachedHaltView?.repairedFrom && !readRestorePhase(this.chain)) {
          this.reconcileFilesAfterVerifyInsideQueue(false);
          this.maybeReleaseStartupGuard(false, false);
          return;
        }
      }
      await this.reconcile();
    } catch {
      this.noteStartupFailure();
    }
  }

  async reconcile(): Promise<void> {
    const checkAnchor = Boolean(this.anchor);
    const localResult = await this.halt.enqueueTask(async () => {
      if (readRestoreMarker(this.stateDir, this.vaultKey).state !== "missing") {
        this.halt.holdStartupGuard("Audit restore reconciliation is in progress; every launch waits");
      }
      if (!this.openAndVerifyInsideQueue()) {
        this.maybeReleaseStartupGuard(false, false);
        return { needAnchor: false, markerUnreadable: false, restoreFailed: false };
      }
      let pendingRestore: "A" | "B" | "repair" | undefined;
      let markerUnreadable = false;
      let restoreFailed = false;
      if (this.cachedHaltView && this.cachedHead) {
        const consumed = consumeStartupRestoreMarker({
          stateDir: this.stateDir,
          vaultKey: this.vaultKey,
          store: this.store,
          chain: this.chain,
          head: this.cachedHead,
          haltView: this.cachedHaltView,
          holds: this.holds,
          delegationDigest: this.delegationDigest,
        });
        this.cachedHead = consumed.head;
        pendingRestore = consumed.pending;
        markerUnreadable = consumed.markerUnreadable;
      }
      const localOk = this.reconcileFilesAfterVerifyInsideQueue(checkAnchor);
      if (markerUnreadable) {
        this.holds.add("halt-unreadable");
        this.halt.retainConservativeHalts([{
          haltId: "restore-marker-unreadable",
          scope: "host",
          at: this.now(),
          reason: "Restore marker is unreadable; every launch waits",
          requestId: "restore-marker-unreadable",
          by: { deviceId: "host", label: "Audit reconciliation" },
          settled: false,
        }]);
      }
      if (!localOk) {
        if (pendingRestore) {
          restoreFailed = true;
          this.holds.add("halt-unreadable");
          this.holds.add("chain-lag");
          this.halt.retainConservativeHalts([{
            haltId: "restore-startup-incomplete",
            scope: "host",
            at: this.now(),
            reason: "Restore reconciliation did not finish; every launch waits",
            requestId: "restore-startup-incomplete",
            by: { deviceId: "host", label: "Audit reconciliation" },
            settled: false,
          }]);
        }
        this.maybeReleaseStartupGuard(markerUnreadable, restoreFailed);
        return { needAnchor: false, markerUnreadable, restoreFailed };
      }
      if (pendingRestore && this.cachedHead && this.cachedHaltView) {
        try {
          this.cachedHead = await engageRestoreHaltAndRemint({
            store: this.store,
            chain: this.chain,
            halt: this.halt,
            head: this.cachedHead,
            haltView: this.cachedHaltView,
            reason: "restore",
            delegationDigest: this.delegationDigest,
          });
          const phase = readRestorePhase(this.chain);
          if (pendingRestore === "B" && phase) {
            this.store.write(tx => setRestorePhaseInTx(tx, this.chain, { ...phase, stage: "awaiting-ack" }));
          } else {
            this.store.write(tx => clearRestorePhaseInTx(tx, this.chain));
          }
          if (pendingRestore === "A") deleteRestoreMarker(this.stateDir);
        } catch {
          restoreFailed = true;
          this.holds.add("halt-unreadable");
          this.holds.add("chain-lag");
          this.halt.retainConservativeHalts([{
            haltId: "restore-startup-incomplete",
            scope: "host",
            at: this.now(),
            reason: "Restore halt did not finish committing; every launch waits",
            requestId: "restore-startup-incomplete",
            by: { deviceId: "host", label: "Audit reconciliation" },
            settled: false,
          }]);
        }
      }
      if (!checkAnchor) {
        this.refreshFinalState();
        this.maybeReleaseStartupGuard(markerUnreadable, restoreFailed);
        if (this.allows("autonomous-release")) {
          await this.halt.flushUnsettledReleasesInsideQueue().catch(() => {});
        }
        return { needAnchor: false, markerUnreadable, restoreFailed };
      }
      return { needAnchor: true, markerUnreadable, restoreFailed };
    });

    if (!localResult.needAnchor || !this.anchor) return;
    const latest = await fetchAnchorLatest(this.anchor);
    await this.halt.enqueueTask(async () => {
      const head = this.currentHead();
      if (head && this.cachedHaltView && this.stateName !== "chainUnavailable" && !this.holds.has("chain-corrupt")) {
        this.anchorStatus = evaluateAnchorLatest({
          latest,
          signer: this.signer,
          chain: this.chain,
          head,
          haltView: this.cachedHaltView,
        });
        if (this.anchorStatus === "regression") {
          this.holds.add("anchor-regression");
          this.cachedHaltView.unresolvedHolds.add("anchor-regression");
          this.store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, this.chain, this.cachedHaltView!.unresolvedHolds));
        }
      }
      this.refreshFinalState();
      this.maybeReleaseStartupGuard(localResult.markerUnreadable, localResult.restoreFailed);
      if (this.allows("autonomous-release")) {
        await this.halt.flushUnsettledReleasesInsideQueue().catch(() => {});
      }
    });
  }

  reconcileLocalSync(): void {
    this.reconcileLocalInsideQueue();
  }

  private operationContext(): AuditOperationContext {
    return {
      store: this.store,
      chain: this.chain,
      halt: this.halt,
      signer: this.signer,
      delegationDigest: this.delegationDigest,
      stateName: () => this.stateName,
      setStateName: next => { this.stateName = next; },
      holds: () => this.holds,
      setHolds: next => { this.holds = next; },
      currentHead: () => this.currentHead(),
      setHead: next => { this.cachedHead = next; },
      haltView: () => this.cachedHaltView,
      gateState: () => this.gateState(),
      allowsAutonomousRelease: () => this.allows("autonomous-release"),
      hasExternalChainLag: () => this.externalLagSources.size > 0 || this.haltChainLag,
      signCheckpointIfEligible: (head, holds) => this.signCheckpointIfEligible(head, holds),
      invalidateCheckpoint: () => { this.cachedCheckpoint = undefined; this.cachedCheckpointKey = undefined; },
      refreshUnwitnessedHold: () => this.refreshUnwitnessedHold(),
      refreshFinalState: () => this.refreshFinalState(),
      clearAnchorRegression: () => { if (this.anchorStatus === "regression") this.anchorStatus = "healthy"; },
      pushAnchorForced: () => { void this.pushAnchor(true); },
    };
  }

  handleWitness(request: WitnessRequest, actor: { deviceId: string }): { recorded: boolean; held: boolean } {
    return runHandleWitness(this.operationContext(), request, actor);
  }

  declareRestore(
    request: RestoreDeclareRequest,
    actor: { deviceId: string; label?: string },
  ): Promise<{ restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint }> {
    return this.halt.enqueueTask(() => runDeclareRestore(this.operationContext(), request, actor));
  }

  ackRestore(
    request: RestoreAckRequest,
    actor: { deviceId: string },
  ): { restore: RestoreCurrentSummary; checkpoint: SignedCheckpoint } {
    return runAckRestore(this.operationContext(), request, actor);
  }

  resolveHolds(
    request: HoldsResolveRequest,
    actor: { deviceId: string },
  ): { gate: AuditGateState; checkpoint?: SignedCheckpoint } {
    return runResolveHolds(this.operationContext(), request, actor);
  }

  noteAuthorityRollback(): void {
    this.holds.add("authority-rollback");
    this.cachedHaltView?.unresolvedHolds.add("authority-rollback");
    if (this.cachedHaltView) {
      this.store.tryWrite(tx => syncUnresolvedHoldsInTx(tx, this.chain, this.cachedHaltView!.unresolvedHolds));
    }
    if (this.stateName === "consistent") this.stateName = "held";
    this.cachedCheckpoint = undefined;
  }

  async pushAnchor(force = false): Promise<boolean> {
    if (!this.anchor || this.stopped) return false;
    if (this.anchorInFlight) {
      if (force) this.pendingForcedAnchor = true;
      return false;
    }
    const signed = this.checkpoint();
    if (!signed) return false;
    const nowMs = this.now();
    const latest = this.chain.latestAnchorReceipt();
    const entriesSince = latest && latest.restoreEpoch === signed.checkpoint.restoreEpoch
      ? signed.checkpoint.seq - latest.seq
      : signed.checkpoint.seq;
    const elapsedSec = (nowMs - this.lastAnchorAttemptMs) / 1000;
    if (!force && entriesSince < this.anchorMaxEntries && elapsedSec < this.anchorIntervalSeconds) {
      return false;
    }
    if (entriesSince <= 0 && latest?.restoreEpoch === signed.checkpoint.restoreEpoch) return false;
    this.anchorInFlight = true;
    this.lastAnchorAttemptMs = nowMs;
    try {
      const result = await this.anchor.put(signed);
      if (this.stopped) return false;
      if (!result.ok) {
        if (this.anchorStatus !== "regression") this.anchorStatus = "unreachable";
        return false;
      }
      if (this.anchorStatus === "unreachable") this.anchorStatus = "healthy";
      const wasHeld = this.gateState().state === "held";
      this.store.tryWrite(tx => {
        this.chain.recordAnchorReceipt(tx, {
          restoreEpoch: signed.checkpoint.restoreEpoch,
          seq: signed.checkpoint.seq,
          headHash: signed.checkpoint.headHash,
          anchoredAt: this.chain.nowTimestamp(),
          ...(result.receipt ? { receipt: result.receipt } : {}),
        });
      });
      this.refreshUnwitnessedHold();
      if (wasHeld && this.gateState().state === "consistent") {
        void this.halt.flushUnsettledReleases().catch(() => {});
      }
      return true;
    } finally {
      this.anchorInFlight = false;
      if (this.pendingForcedAnchor && !this.stopped) {
        this.pendingForcedAnchor = false;
        void this.pushAnchor(true).catch(() => {});
      } else {
        this.pendingForcedAnchor = false;
      }
    }
  }

  private scheduleRecoveryReconcile(): void {
    if (this.stopped || this.recoveryTimer) return;
    const delayMs = Math.min(50, this.retryMs);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      if (this.stopped) return;
      if (this.holds.has("chain-lag") || Boolean(this.cachedHaltView?.pendingIntent)) {
        void this.reconcile().catch(() => {});
      }
    }, delayMs);
    this.recoveryTimer.unref();
  }

  start(): void {
    if (!this.retryTimer) {
      this.retryTimer = setInterval(() => {
        if (this.stateName === "chainUnavailable" || this.stateName === "reconciling"
          || this.holds.has("chain-lag") || this.holds.has("chain-reconciling")
          || Boolean(this.cachedHaltView?.pendingIntent)
          || this.holds.has("halt-unreadable") || this.holds.has("epoch-unreadable")) {
          void this.reconcile().catch(() => {});
        } else {
          this.refreshUnwitnessedHold();
        }
      }, this.retryMs);
      this.retryTimer.unref();
    }
    if (this.anchor && !this.anchorTimer) {
      const cadenceMs = Math.max(1000, Math.min(this.anchorIntervalSeconds * 1000, 60_000));
      this.anchorTimer = setInterval(() => {
        void this.pushAnchor(false).catch(() => {});
      }, cadenceMs);
      this.anchorTimer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.anchorTimer) clearInterval(this.anchorTimer);
    this.retryTimer = undefined;
    this.recoveryTimer = undefined;
    this.anchorTimer = undefined;
    this.unsubscribeCommit?.();
    this.unsubscribeCommit = undefined;
  }

  private resolvePendingInsideQueue(): boolean {
    if (this.stateName === "chainUnavailable" || this.holds.has("chain-corrupt")) return false;
    if (this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") return false;
    if (!this.cachedHaltView?.pendingIntent && !this.holds.has("chain-lag")) return true;
    try {
      const ok = this.reconcileLocalInsideQueue();
      return ok && !this.cachedHaltView?.pendingIntent && !this.holds.has("chain-lag") && !this.holds.has("chain-corrupt");
    } catch {
      return false;
    }
  }

  private openAndVerifyInsideQueue(): boolean {
    this.stateName = "opening";
    if (this.store.status().state !== "ready" || this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      this.store.tryReopen(this.vaultKey);
    }
    if (this.store.status().state !== "ready" || this.store.status().modules[AUDIT_CHAIN_MODULE] !== "ready") {
      this.stateName = "chainUnavailable";
      this.holds = new Set(["chain-unavailable"]);
      this.cachedCheckpoint = undefined;
      return false;
    }

    this.stateName = "verifying";
    const verified = this.chain.verifyFromGenesis();
    if (!verified.ok) {
      this.stateName = "held";
      this.holds = new Set(["chain-corrupt"]);
      this.cachedHead = undefined;
      this.cachedHaltView = undefined;
      this.cachedCheckpoint = undefined;
      return false;
    }

    this.stateName = "reconciling";
    if (verified.empty) {
      const snap = this.halt.reloadFromDisk(false);
      const genesis = reconcileGenesisIfEmpty(this.store, this.chain, this.halt, snap, this.delegationDigest);
      const recheck = this.chain.verifyFromGenesis();
      if (!recheck.ok || recheck.empty) {
        this.stateName = "held";
        this.holds = new Set(["chain-corrupt"]);
        this.cachedCheckpoint = undefined;
        return false;
      }
      this.cachedHead = genesis.head;
      this.cachedHaltView = recheck.halt;
      this.holds = new Set(genesis.holds);
      for (const h of genesis.holds) {
        if (!TRANSIENT_HOLD_REASONS.has(h)) this.cachedHaltView.unresolvedHolds.add(h);
      }
      return true;
    }

    this.cachedHead = {
      instanceId: verified.instanceId,
      restoreEpoch: verified.restoreEpoch,
      seq: verified.head.seq,
      hash: verified.head.hash,
    };
    this.cachedHaltView = verified.halt;
    return true;
  }

  private reconcileFilesAfterVerifyInsideQueue(keepReconciling: boolean): boolean {
    if (!this.cachedHead || !this.cachedHaltView) return false;
    const preserveAnchorHold = this.holds.has("anchor-regression");
    const snap = this.halt.reloadFromDisk(false);
    const reconciled = reconcileLocalFiles({
      store: this.store,
      chain: this.chain,
      halt: this.halt,
      head: this.cachedHead,
      haltView: this.cachedHaltView,
      snap,
      delegationDigest: this.delegationDigest,
      overrides: this.reconcileOverrides,
    });
    this.cachedHead = reconciled.head;
    this.cachedHaltView = reconciled.haltView;
    const nextHolds = new Set<AuditHoldReason>(reconciled.holds);
    if (preserveAnchorHold) nextHolds.add("anchor-regression");
    if (reconciled.clean) {
      const pendingResolve = readResolvePhase(this.chain);
      if (pendingResolve?.adopted) {
        const ref: ChainRef = {
          instanceId: this.cachedHead.instanceId,
          restoreEpoch: this.cachedHead.restoreEpoch,
          seq: pendingResolve.targetSeq,
        };
        const curSnap = this.halt.snapshot();
        const wrote = this.halt.applyReconciledFiles({
          ...(curSnap.recordState.state === "readable" ? { record: { ...curSnap.recordState.record, chainRef: ref } } : {}),
          ...(curSnap.epochsState.state === "readable" ? { epochs: { ...curSnap.epochsState.epochs, chainRef: ref } } : {}),
        });
        if (!wrote.ok) {
          nextHolds.add("chain-lag");
          if (!wrote.recordOk) nextHolds.add("halt-unreadable");
          if (!wrote.epochsOk) nextHolds.add("epoch-unreadable");
        } else {
          if (this.externalLagSources.size === 0) nextHolds.delete("chain-lag");
          else nextHolds.add("chain-lag");
          nextHolds.delete("halt-unreadable");
          nextHolds.delete("epoch-unreadable");
          const finalHolds = new Set(nextHolds);
          finalHolds.delete("chain-reconciling");
          finalHolds.delete("chain-unavailable");
          const finalGate: AuditGateState = finalHolds.size === 0
            ? { state: "consistent" }
            : { state: "held", reasons: [...finalHolds].sort() };
          const ckpt = this.signCheckpointIfEligible(this.cachedHead, finalHolds);
          const built = ckpt ? { gate: finalGate, checkpoint: ckpt } : { gate: finalGate };
          const finalized = this.store.tryWrite(tx => {
            clearResolvePhaseInTx(tx, this.chain);
            writeAuditReceiptInTx(tx, this.chain, pendingResolve.requestId, pendingResolve.fingerprint, built);
          });
          if (!finalized) nextHolds.add("chain-lag");
          else this.haltChainLag = false;
        }
      } else {
        this.haltChainLag = false;
        if (this.externalLagSources.size === 0) nextHolds.delete("chain-lag");
        else nextHolds.add("chain-lag");
      }
    }
    if (keepReconciling) {
      nextHolds.add("chain-reconciling");
      this.holds = nextHolds;
      this.stateName = "reconciling";
      this.cachedCheckpoint = undefined;
      return true;
    }
    this.holds = nextHolds;
    this.cachedCheckpoint = undefined;
    this.refreshFinalState();
    return reconciled.clean;
  }

  private reconcileLocalInsideQueue(): boolean {
    if (!this.openAndVerifyInsideQueue()) return false;
    return this.reconcileFilesAfterVerifyInsideQueue(false);
  }

  private refreshUnwitnessedHold(): void {
    if (this.stateName !== "consistent" && this.stateName !== "held") return;
    if (!this.enforceUnwitnessed) {
      this.holds.delete("unwitnessed-interval");
      return;
    }
    const stats = this.chain.unwitnessedStats(this.now());
    if (stats.rows > 0 && stats.seconds > this.maxUnwitnessedSeconds) {
      this.holds.add("unwitnessed-interval");
      this.stateName = "held";
      this.cachedCheckpoint = undefined;
    } else {
      this.holds.delete("unwitnessed-interval");
      if (this.holds.size === 0 && this.stateName === "held") {
        this.stateName = "consistent";
        this.cachedCheckpoint = undefined;
      }
    }
  }

  private refreshFinalState(): void {
    this.holds.delete("chain-reconciling");
    this.holds.delete("chain-unavailable");
    this.refreshUnwitnessedHold();
    this.stateName = this.holds.size === 0 ? "consistent" : "held";
  }
}
