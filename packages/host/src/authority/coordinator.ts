import type { HaltEpochs, HaltEpochsRecoveryHold } from "../halt/record.js";
import type { HaltService } from "../halt/service.js";
import type { MirroredProjects } from "../mirrored-projects.js";
import type { PermissionDelegationService } from "../permission-delegation.js";
import type { ProjectContexts } from "../project-context.js";
import type { ProjectGroupService } from "../project-groups.js";
import type { RepoEnrollmentService } from "../repo-enrollment.js";
import type { Config } from "../types.js";
import { EffectGate, type DrainOptions, type FenceDrainResult } from "./effect-gate.js";
import { AuthorityEpochsStore, type ConfigScopeTransition } from "./epochs-store.js";
import type { AuthorityLedger } from "./ledger.js";
import type { ProvenanceAuthorityView } from "./provenance.js";
import {
  collectAuthoritativeSealedScopes,
  collectFailedScopesForStamp,
  computeDesiredConfigScopes,
  isScopeSourceReadable,
  resolveLiveScope,
  type AuthorityDeviceAuthSource,
  type ScopeResolverDeps,
} from "./scope-resolver.js";
import {
  AUTHORITY_TRACER_MACHINE,
  AuthorityFenceError,
  NOOP_TRACER,
  buildAuthorityStamp,
  isValidAuthorityStamp,
  projectIdsOfScope,
  scopeKeyString,
  type AuthorityAuditHook,
  type AuthorityHintBus,
  type AuthorityRollbackHold,
  type AuthorityScopeKind,
  type AuthorityStamp,
  type AuthorityTransitionAction,
  type ConformanceTracer,
  type ScopeGenerationRef,
  type ScopeKey,
  type ScopeRecord,
  type StampCheckResult,
  type VerifyStampOptions,
} from "./types.js";

export interface RollbackLatch extends AuthorityRollbackHold {
  persisted?: boolean;
}

export interface StartupReconcileReport {
  fastForwarded: ScopeKey[];
  rollbacks: RollbackLatch[];
  configTransitions: ConfigScopeTransition[];
  holdPersistenceFailed: boolean;
}

export type RecoverRollbackResult =
  | { recovered: false; scope: ScopeKey }
  | { recovered: true; scope: ScopeKey; generation: number };

export interface AuthorityCoordinatorOptions {
  config: Pick<Config, "stateDir" | "projects" | "tokens" | "devices" | "intake" | "mcp">;
  key: Buffer;
  halt: HaltService;
  deviceAuth?: AuthorityDeviceAuthSource;
  enrollment?: RepoEnrollmentService;
  mirroredProjects?: MirroredProjects;
  delegation?: PermissionDelegationService;
  projectContexts?: ProjectContexts;
  groups?: Pick<ProjectGroupService, "get" | "list" | "ownerMoveMark">;
  audienceGuard?: {
    workspacesAllowed(): boolean;
    workspaceBindings?(): Map<string, unknown>;
  };
  ledger?: AuthorityLedger;
  effectGate?: EffectGate;
  epochsStore?: AuthorityEpochsStore;
  tracer?: ConformanceTracer;
  hintBus?: AuthorityHintBus;
  audit?: AuthorityAuditHook;
  now?: () => number;
}

export type ResolveScopeResult =
  | { ok: true; record: ScopeRecord }
  | { ok: false; code: "authority-unavailable" | "authority-rollback-detected"; reason: string };

export class AuthorityCoordinator implements ProvenanceAuthorityView {
  private readonly config: AuthorityCoordinatorOptions["config"];
  private readonly halt: HaltService;
  private readonly deviceAuth?: AuthorityDeviceAuthSource;
  private readonly enrollment?: RepoEnrollmentService;
  private readonly mirroredProjects?: MirroredProjects;
  private readonly delegation?: PermissionDelegationService;
  private readonly projectContexts?: ProjectContexts;
  private readonly groups?: AuthorityCoordinatorOptions["groups"];
  private readonly audienceGuard?: AuthorityCoordinatorOptions["audienceGuard"];
  readonly ledger?: AuthorityLedger;
  readonly effectGate: EffectGate;
  readonly epochsStore: AuthorityEpochsStore;
  private readonly tracer: ConformanceTracer;
  private readonly hintBus?: AuthorityHintBus;
  private readonly audit?: AuthorityAuditHook;
  private readonly clock: () => number;
  private readonly rollbackLatched = new Map<string, RollbackLatch>();
  private rollbackHoldWriteFailed = false;
  private readonly pendingDrains = new Set<Promise<FenceDrainResult>>();
  private readonly moveMarkEpoch = new Map<string, { mark: string; count: number }>();

  constructor(options: AuthorityCoordinatorOptions) {
    this.config = options.config;
    this.halt = options.halt;
    this.deviceAuth = options.deviceAuth;
    this.enrollment = options.enrollment;
    this.mirroredProjects = options.mirroredProjects;
    this.delegation = options.delegation;
    this.projectContexts = options.projectContexts;
    this.groups = options.groups;
    this.audienceGuard = options.audienceGuard;
    this.ledger = options.ledger;
    this.clock = options.now ?? Date.now;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.hintBus = options.hintBus;
    this.audit = options.audit;
    this.effectGate = options.effectGate ?? new EffectGate({ clock: this.clock, tracer: this.tracer });
    this.epochsStore = options.epochsStore ?? new AuthorityEpochsStore(options.config.stateDir, options.key);
  }

  private resolverDeps(): ScopeResolverDeps {
    return {
      config: this.config,
      halt: this.halt,
      deviceAuth: this.deviceAuth,
      enrollment: this.enrollment,
      delegation: this.delegation,
      projectContexts: this.projectContexts,
      groups: this.groups,
      audienceGuard: this.audienceGuard,
      epochsStore: this.epochsStore,
      nowIso: () => this.nowIso(),
      isRollbackLatched: scope => this.rollbackLatched.has(scopeKeyString(scope)),
      latchedScopeKeys: () => new Set(this.rollbackLatched.keys()),
      onDomainRecovered: (domain, scopeId) => this.reconcileDomainRecovery(domain, scopeId),
      onConfigTransition: (record, fromGeneration, action) => {
        this.syncScopeToLedger(record, fromGeneration, action, undefined, { deferHint: true });
        void this.fenceAfterCommit([{ kind: record.kind, scopeId: record.scopeId }]);
      },
    };
  }

  haltEpochFloor(): { hostGen: number; projectGens: Record<string, number> } {
    let hostGen = 1;
    const projectGens: Record<string, number> = {};
    const apply = (kind: AuthorityScopeKind, scopeId: string, gen: number) => {
      if (kind === "host-halt") hostGen = Math.max(hostGen, gen);
      else if (kind === "project-halt") projectGens[scopeId] = Math.max(projectGens[scopeId] ?? 1, gen);
    };
    for (const latch of this.rollbackLatched.values()) {
      apply(latch.scope.kind, latch.scope.scopeId, latch.ledgerGeneration);
    }
    if (this.ledger?.ready()) {
      for (const row of this.ledger.listScopes()) apply(row.kind, row.scopeId, row.generation);
      for (const hold of this.ledger.listRollbackHolds()) apply(hold.scope.kind, hold.scope.scopeId, hold.ledgerGeneration);
    }
    return { hostGen, projectGens };
  }

  pendingHaltRecoveryHolds(): HaltEpochsRecoveryHold[] {
    return [...this.rollbackLatched.values()].map(latch => ({
      kind: latch.scope.kind,
      scopeId: latch.scope.scopeId,
      sealedGeneration: latch.sealedGeneration,
      ledgerGeneration: latch.ledgerGeneration,
      detectedAt: latch.detectedAt,
    }));
  }

  checkPendingHaltRecovery(): void {
    const state = this.halt.currentEpochs();
    if (state.readable) {
      this.ingestHaltRecoveryMarkers(state.epochs);
      if (state.recovered) this.reconcileDomainRecovery("halt");
    }
  }

  private ingestHaltRecoveryMarkers(epochs: HaltEpochs): RollbackLatch[] {
    const added: RollbackLatch[] = [];
    for (const marker of epochs.recoveryRequired ?? []) {
      const scope: ScopeKey = { kind: marker.kind, scopeId: marker.scopeId };
      const key = scopeKeyString(scope);
      const existing = this.rollbackLatched.get(key);
      if (existing) {
        if (marker.ledgerGeneration > existing.ledgerGeneration) {
          this.rollbackLatched.set(key, { ...existing, ledgerGeneration: marker.ledgerGeneration });
        }
        continue;
      }
      let persisted = false;
      if (this.ledger?.ready()) {
        persisted = this.ledger.recordRollbackAlarm(scope, marker.sealedGeneration, marker.ledgerGeneration, marker.detectedAt, this.audit);
        if (!persisted) this.rollbackHoldWriteFailed = true;
      } else if (this.ledger) {
        this.rollbackHoldWriteFailed = true;
      }
      const latch: RollbackLatch = {
        scope,
        sealedGeneration: marker.sealedGeneration,
        ledgerGeneration: marker.ledgerGeneration,
        detectedAt: marker.detectedAt,
        persisted,
      };
      this.rollbackLatched.set(key, latch);
      added.push(latch);
    }
    return added;
  }

  private retryUnpersistedRollbackHolds(): boolean {
    if (!this.rollbackHoldWriteFailed) return true;
    if (!this.ledger?.ready()) return false;
    let allPersisted = true;
    for (const [key, latch] of this.rollbackLatched) {
      if (latch.persisted !== false) continue;
      const ok = this.ledger.recordRollbackAlarm(
        latch.scope,
        latch.sealedGeneration,
        latch.ledgerGeneration,
        latch.detectedAt,
        this.audit,
      );
      if (ok) {
        this.rollbackLatched.set(key, { ...latch, persisted: true });
      } else {
        allPersisted = false;
      }
    }
    this.rollbackHoldWriteFailed = !allPersisted;
    return allPersisted;
  }

  rollbackStatus(): { holds: RollbackLatch[]; holdPersistenceFailed: boolean } {
    const haltState = this.halt.currentEpochs();
    if (haltState.readable) this.ingestHaltRecoveryMarkers(haltState.epochs);
    if (this.ledger?.ready()) {
      for (const hold of this.ledger.listRollbackHolds()) {
        const key = scopeKeyString(hold.scope);
        if (!this.rollbackLatched.has(key)) {
          this.rollbackLatched.set(key, { ...hold, persisted: true });
        }
      }
    }
    this.retryUnpersistedRollbackHolds();
    return {
      holds: [...this.rollbackLatched.values()].map(item => ({ ...item, scope: { ...item.scope } })),
      holdPersistenceFailed: this.rollbackHoldWriteFailed,
    };
  }

  recoverRollbackHold(scope: ScopeKey, actor: string): RecoverRollbackResult {
    const key = scopeKeyString(scope);
    const haltState = this.halt.currentEpochs();
    if (haltState.readable) this.ingestHaltRecoveryMarkers(haltState.epochs);
    if (this.ledger) {
      if (!this.ledger.ready()) {
        throw new AuthorityFenceError("authority-unavailable", "Authority ledger is unavailable for rollback recovery.", true);
      }
      for (const hold of this.ledger.listRollbackHolds()) {
        const holdKey = scopeKeyString(hold.scope);
        if (!this.rollbackLatched.has(holdKey)) {
          this.rollbackLatched.set(holdKey, { ...hold, persisted: true });
        }
      }
    }
    const latch = this.rollbackLatched.get(key);
    if (!latch) return { recovered: false, scope };
    const live = resolveLiveScope({ ...this.resolverDeps(), isRollbackLatched: () => false, onDomainRecovered: undefined }, scope);
    if (!live.ok) {
      throw new AuthorityFenceError(live.code, live.reason, live.code === "authority-unavailable");
    }
    if (live.record.generation < latch.ledgerGeneration) {
      throw new AuthorityFenceError(
        "authority-rollback-detected",
        `Scope ${key} is still at generation ${live.record.generation} below required floor ${latch.ledgerGeneration}.`,
      );
    }
    const at = this.nowIso();
    if (this.ledger) {
      const cleared = this.ledger.clearRollbackHold(scope, actor, at, live.record.generation, this.audit);
      if (!cleared) {
        throw new AuthorityFenceError("authority-unavailable", "Rollback hold could not be cleared in the ledger.", true);
      }
    }
    if (!this.halt.clearRecoveryRequired(scope)) {
      throw new AuthorityFenceError("authority-unavailable", "Rollback recovery marker could not be cleared in halt epochs.", true);
    }
    this.rollbackLatched.delete(key);
    this.rollbackHoldWriteFailed = [...this.rollbackLatched.values()].some(entry => entry.persisted === false);
    this.syncScopeToLedger(live.record, Math.max(0, live.record.generation - 1), "update", { recoveredBy: actor }, { deferHint: true });
    return { recovered: true, scope, generation: live.record.generation };
  }

  nowIso(): string {
    return new Date(this.clock()).toISOString();
  }

  isRollbackLatched(scope: ScopeKey): boolean {
    return this.rollbackLatched.has(scopeKeyString(scope));
  }

  rollbackLatches(): ReadonlyMap<string, RollbackLatch> {
    return this.rollbackLatched;
  }

  trackDrain(promise: Promise<FenceDrainResult>): Promise<FenceDrainResult> {
    this.pendingDrains.add(promise);
    const cleanup = () => { this.pendingDrains.delete(promise); };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  async settlePendingDrains(): Promise<FenceDrainResult> {
    if (this.pendingDrains.size === 0) return { fenced: true };
    const snapshot = [...this.pendingDrains];
    const results = await Promise.all(snapshot.map(item =>
      item.catch((): FenceDrainResult => ({ fenced: false, authorityFence: "uncertain", remainingEffectIds: [] })),
    ));
    const remaining: string[] = [];
    let uncertain = false;
    for (const result of results) {
      if (!result.fenced) {
        uncertain = true;
        remaining.push(...result.remainingEffectIds);
      }
    }
    return uncertain
      ? { fenced: false, authorityFence: "uncertain", remainingEffectIds: [...new Set(remaining)].sort() }
      : { fenced: true };
  }

  fenceAfterCommit(scopes: readonly ScopeKey[], options: DrainOptions = {}): Promise<FenceDrainResult> {
    const userTeardown = options.teardown;
    return this.trackDrain(this.effectGate.fenceAfterDurableCommit(scopes, {
      ...options,
      teardown: async info => {
        if (userTeardown) await userTeardown(info);
        if (info.quiescedScopes.length > 0) {
          this.publishChangedHint(info.quiescedScopes);
        }
      },
    }));
  }

  publishChangedHint(scopes: readonly ScopeKey[]): void {
    if (scopes.length === 0) return;
    this.hintBus?.publish("authority.changed", { scopes: [...scopes], at: this.nowIso() });
  }

  syncScopeToLedger(
    record: ScopeRecord,
    fromGeneration: number,
    action: AuthorityTransitionAction,
    detail?: Record<string, unknown>,
    options: { deferHint?: boolean } = {},
  ): void {
    const key = scopeKeyString(record);
    if (!this.rollbackLatched.has(key)) {
      this.ledger?.recordScope(record, { fromGeneration, action, detail }, this.audit);
    }
    if (this.tracer.enabled) {
      this.tracer.record(AUTHORITY_TRACER_MACHINE, key, "authority.advanced", {
        fromGeneration,
        toGeneration: record.generation,
        active: record.active,
        action,
      });
    }
    if (!options.deferHint) {
      this.publishChangedHint([{ kind: record.kind, scopeId: record.scopeId }]);
    }
  }

  reconcileConfigOnStartup(): ConfigScopeTransition[] {
    const live = computeDesiredConfigScopes({ config: this.config, audienceGuard: this.audienceGuard });
    if (!live.ok) return [];
    const filteredDesired = live.desired.filter(item => !this.rollbackLatched.has(scopeKeyString(item)));
    const allowedKinds: Array<"audience-slack" | "connector" | "device-auth"> = [];
    for (const kind of ["audience-slack", "connector", "device-auth"] as const) {
      const hasRollback = [...this.rollbackLatched.values()].some(entry => entry.scope.kind === kind);
      if (!hasRollback) allowedKinds.push(kind);
    }
    if (allowedKinds.length === 0) return [];
    const reconciled = this.epochsStore.reconcile(filteredDesired, this.nowIso(), allowedKinds, new Set(this.rollbackLatched.keys()));
    if (!reconciled.ok) return [];
    for (const transition of reconciled.transitions) {
      this.syncScopeToLedger(transition.record, transition.fromGeneration, transition.action, undefined, { deferHint: true });
    }
    return reconciled.transitions;
  }

  reconcileLiveConfig(
    kinds: readonly ("audience-slack" | "connector" | "device-auth")[] = ["audience-slack", "connector", "device-auth"],
  ): ConfigScopeTransition[] {
    const scopes: ScopeKey[] = [];
    if (this.enrollment) {
      const disk = this.enrollment.checkDisk();
      if (disk.ok && disk.recovered && !this.reconcileDomainRecovery("enrollment")) {
        return [];
      }
      const latchedEnrollment = new Set<string>(
        [...this.rollbackLatched.values()].filter(e => e.scope.kind === "enrollment").map(e => e.scope.scopeId),
      );
      for (const event of this.enrollment.reconcileBindings(latchedEnrollment)) {
        scopes.push({ kind: "enrollment", scopeId: event.projectId });
      }
    }
    const epochsDisk = this.epochsStore.checkDisk();
    if (epochsDisk.ok && epochsDisk.recovered && !this.reconcileDomainRecovery("epochs")) {
      return [];
    }
    const live = computeDesiredConfigScopes({ config: this.config, audienceGuard: this.audienceGuard });
    let transitions: ConfigScopeTransition[] = [];
    if (live.ok) {
      const filtered = live.desired.filter(item => !this.rollbackLatched.has(scopeKeyString(item)));
      const allowedKinds = kinds.filter(kind => ![...this.rollbackLatched.values()].some(entry => entry.scope.kind === kind));
      if (allowedKinds.length > 0) {
        const reconciled = this.epochsStore.reconcile(filtered, this.nowIso(), allowedKinds, new Set(this.rollbackLatched.keys()));
        if (reconciled.ok) {
          transitions = reconciled.transitions;
          for (const transition of transitions) {
            this.syncScopeToLedger(transition.record, transition.fromGeneration, transition.action, undefined, { deferHint: true });
            scopes.push({ kind: transition.record.kind, scopeId: transition.record.scopeId });
          }
        }
      }
    }
    if (scopes.length > 0) {
      void this.fenceAfterCommit(scopes);
    }
    return transitions;
  }

  private reconcileDomainRecovery(
    domain: "halt" | "enrollment" | "delegation" | "epochs" | "context-self" | "context-links",
    scopeId?: string,
  ): boolean {
    if (this.ledger && !this.ledger.ready()) return false;
    if (domain === "epochs") {
      if (this.ledger?.ready()) {
        const stored = new Map(this.epochsStore.all().map(item => [scopeKeyString(item), item.generation]));
        for (const row of this.ledger.listScopes()) {
          if (row.kind === "audience-slack" || row.kind === "connector" || row.kind === "device-auth") {
            const scope: ScopeKey = { kind: row.kind, scopeId: row.scopeId };
            this.detectRecoveredRollback(scope, stored.get(scopeKeyString(scope)) ?? 0);
          }
        }
      }
      this.epochsStore.markRecoveryChecked();
      return !this.rollbackHoldWriteFailed;
    }
    if (domain === "enrollment" && this.enrollment) {
      if (this.ledger?.ready()) {
        const rawStates = this.enrollment.rawSealedScopeStates();
        if (!rawStates) return false;
        const states = new Map(rawStates.map(item => [item.projectId, item.generation]));
        for (const row of this.ledger.listScopes()) {
          if (row.kind === "enrollment") {
            this.detectRecoveredRollback({ kind: "enrollment", scopeId: row.scopeId }, states.get(row.scopeId) ?? 0);
          }
        }
      }
      this.enrollment.markRecoveryChecked();
      return !this.rollbackHoldWriteFailed;
    }
    if (domain === "delegation" && this.delegation) {
      if (this.ledger?.ready()) {
        const rawStates = this.delegation.allScopeStates();
        if (!rawStates) return false;
        const states = new Map(rawStates.map(item => [item.projectId, item.generation]));
        for (const row of this.ledger.listScopes()) {
          if (row.kind === "delegation") {
            this.detectRecoveredRollback({ kind: "delegation", scopeId: row.scopeId }, states.get(row.scopeId) ?? 0);
          }
        }
      }
      this.delegation.markRecoveryChecked();
      return !this.rollbackHoldWriteFailed;
    }
    if (domain === "halt") {
      const state = this.halt.currentEpochs();
      if (!state.readable) return false;
      this.ingestHaltRecoveryMarkers(state.epochs);
      this.checkRecoveredHaltRollback(state.epochs);
      this.halt.markEpochsRecoveryChecked();
      return !this.rollbackHoldWriteFailed;
    }
    if (domain === "context-self" && this.projectContexts && scopeId) {
      const raw = this.projectContexts.readRawContextGeneration(scopeId);
      if (!raw.ok) return false;
      if (this.ledger?.ready()) {
        this.detectRecoveredRollback({ kind: "context-self", scopeId }, raw.generation);
      }
      this.projectContexts.markContextRecoveryChecked(scopeId);
      return !this.rollbackHoldWriteFailed;
    }
    if (domain === "context-links" && this.projectContexts && scopeId) {
      const snap = this.projectContexts.readRawLinksSnapshot(scopeId);
      if (!snap.ok) return false;
      if (this.ledger?.ready()) {
        this.detectRecoveredRollback({ kind: "context-graph", scopeId }, snap.graphGen);
        const prefix = `${scopeId}->`;
        const checkedTargets = new Set<string>();
        for (const [targetId, gen] of snap.linkGens) {
          checkedTargets.add(targetId);
          this.detectRecoveredRollback({ kind: "context-link", scopeId: `${prefix}${targetId}` }, gen);
        }
        for (const row of this.ledger.listScopes()) {
          if (row.kind === "context-link" && row.scopeId.startsWith(prefix)) {
            const targetId = row.scopeId.slice(prefix.length);
            if (!checkedTargets.has(targetId)) {
              this.detectRecoveredRollback({ kind: "context-link", scopeId: row.scopeId }, 0);
            }
          }
        }
      }
      this.projectContexts.markLinksRecoveryChecked(scopeId);
      return !this.rollbackHoldWriteFailed;
    }
    return true;
  }

  private detectRecoveredRollback(scope: ScopeKey, sealedGeneration: number): boolean {
    if (!this.ledger?.ready()) return false;
    const key = scopeKeyString(scope);
    for (const hold of this.ledger.listRollbackHolds()) {
      const holdKey = scopeKeyString(hold.scope);
      if (!this.rollbackLatched.has(holdKey)) {
        this.rollbackLatched.set(holdKey, { ...hold, persisted: true });
      }
    }
    if (this.rollbackLatched.has(key)) return true;
    const ledgerRow = this.ledger.getScope(scope);
    if (ledgerRow && ledgerRow.generation > sealedGeneration) {
      const at = this.nowIso();
      const persisted = this.ledger.recordRollbackAlarm(scope, sealedGeneration, ledgerRow.generation, at, this.audit);
      const latch: RollbackLatch = {
        scope,
        sealedGeneration,
        ledgerGeneration: ledgerRow.generation,
        detectedAt: at,
        persisted,
      };
      this.rollbackLatched.set(key, latch);
      if (!persisted) this.rollbackHoldWriteFailed = true;
      return true;
    }
    return false;
  }

  private checkRecoveredHaltRollback(epochs: { hostGen: number; projectGens: Record<string, number> }): boolean {
    const hostRolledBack = this.detectRecoveredRollback({ kind: "host-halt", scopeId: "host" }, epochs.hostGen);
    for (const [projectId, gen] of Object.entries(epochs.projectGens)) {
      this.detectRecoveredRollback({ kind: "project-halt", scopeId: projectId }, gen);
    }
    if (this.ledger?.ready()) {
      for (const row of this.ledger.listScopes()) {
        if (row.kind === "project-halt") {
          this.detectRecoveredRollback({ kind: "project-halt", scopeId: row.scopeId }, epochs.projectGens[row.scopeId] ?? 1);
        }
      }
    }
    return hostRolledBack;
  }

  private reconcileRecoveredScope(scope: ScopeKey, liveRecord: ScopeRecord): RollbackLatch | undefined {
    if (!this.detectRecoveredRollback(scope, liveRecord.generation)) return undefined;
    return this.rollbackLatched.get(scopeKeyString(scope));
  }

  reconcileStartup(): StartupReconcileReport {
    const fastForwarded: ScopeKey[] = [];
    const rollbacks: RollbackLatch[] = [];
    const at = this.nowIso();
    const deps = this.resolverDeps();

    if (this.ledger?.ready()) {
      for (const hold of this.ledger.listRollbackHolds()) {
        const key = scopeKeyString(hold.scope);
        this.rollbackLatched.set(key, { ...hold, persisted: true });
        rollbacks.push({ ...hold, persisted: true });
      }
    }

    const haltState = this.halt.currentEpochs();
    if (haltState.readable) {
      for (const latch of this.ingestHaltRecoveryMarkers(haltState.epochs)) {
        rollbacks.push(latch);
      }
    }

    const sealedScopes = collectAuthoritativeSealedScopes(deps);
    if (this.ledger?.ready()) {
      const ledgerScopes = new Map<string, ScopeRecord>();
      for (const row of this.ledger.listScopes()) {
        ledgerScopes.set(scopeKeyString(row), row);
      }

      for (const [key, ledgerRow] of ledgerScopes) {
        const scope: ScopeKey = { kind: ledgerRow.kind, scopeId: ledgerRow.scopeId };
        if (!isScopeSourceReadable(deps, scope)) continue;
        const sealed = sealedScopes.get(key);
        let sealedGen = sealed?.generation;
        if (sealedGen === undefined && ledgerRow.kind === "context-link") {
          const arrow = ledgerRow.scopeId.indexOf("->");
          if (arrow > 0 && this.projectContexts) {
            const snap = this.projectContexts.readRawLinksSnapshot(ledgerRow.scopeId.slice(0, arrow));
            if (snap.ok) sealedGen = snap.linkGens.get(ledgerRow.scopeId.slice(arrow + 2)) ?? 0;
          }
        }
        if (sealedGen === undefined) {
          if (ledgerRow.generation > 1) sealedGen = 0;
          else continue;
        }
        if (ledgerRow.generation > sealedGen) {
          const persisted = this.ledger.recordRollbackAlarm(scope, sealedGen, ledgerRow.generation, at, this.audit);
          const latch: RollbackLatch = {
            scope,
            sealedGeneration: sealedGen,
            ledgerGeneration: ledgerRow.generation,
            detectedAt: at,
            persisted,
          };
          const alreadyLatched = this.rollbackLatched.has(key);
          this.rollbackLatched.set(key, latch);
          if (!persisted) this.rollbackHoldWriteFailed = true;
          if (!alreadyLatched) rollbacks.push(latch);
        }
      }

      for (const [key, sealed] of sealedScopes) {
        if (this.rollbackLatched.has(key)) continue;
        const ledgerRow = ledgerScopes.get(key);
        if (!ledgerRow || sealed.generation > ledgerRow.generation) {
          const recorded = this.ledger.recordScope(
            sealed,
            { fromGeneration: ledgerRow?.generation ?? 0, action: ledgerRow ? "update" : "init" },
            this.audit,
          );
          if (recorded) fastForwarded.push({ kind: sealed.kind, scopeId: sealed.scopeId });
        }
      }

      if (haltState.readable) this.halt.markEpochsRecoveryChecked();
      if (this.enrollment?.verifyReadableOnDisk()) this.enrollment.markRecoveryChecked();
      if (this.delegation?.verifyReadableOnDisk()) this.delegation.markRecoveryChecked();
      if (this.epochsStore.verifyReadableOnDisk()) this.epochsStore.markRecoveryChecked();
      this.projectContexts?.markAllRecoveryChecked();
    }

    if (this.enrollment && this.mirroredProjects) {
      for (const pending of this.enrollment.listPendingRetirements()) {
        if (this.rollbackLatched.has(scopeKeyString({ kind: "enrollment", scopeId: pending.projectId }))) continue;
        try {
          this.mirroredProjects.ensureForgotten(pending.projectId);
          this.enrollment.completeRetire(pending.projectId);
        } catch {}
      }
    }
    if (!this.rollbackLatched.has("host-halt:host")) {
      this.halt.persistUpgradedEpochsIfNeeded();
    }
    if (this.enrollment) {
      const latchedEnrollment = new Set<string>(
        [...this.rollbackLatched.values()].filter(e => e.scope.kind === "enrollment").map(e => e.scope.scopeId),
      );
      this.enrollment.reconcileBindings(latchedEnrollment);
    }
    const configTransitions = this.reconcileConfigOnStartup();
    this.retryUnpersistedRollbackHolds();
    return { fastForwarded, rollbacks, configTransitions, holdPersistenceFailed: this.rollbackHoldWriteFailed };
  }

  resolveScope(scope: ScopeKey): ResolveScopeResult {
    this.retryUnpersistedRollbackHolds();
    const key = scopeKeyString(scope);
    const rollback = this.rollbackLatched.get(key);
    if (rollback) {
      return {
        ok: false,
        code: "authority-rollback-detected",
        reason: `Scope ${key} rolled back from generation ${rollback.ledgerGeneration} to ${rollback.sealedGeneration}.`,
      };
    }
    if (this.rollbackHoldWriteFailed) {
      return {
        ok: false,
        code: "authority-unavailable",
        reason: "Authority rollback hold could not be durably persisted.",
      };
    }
    const resolved = resolveLiveScope(this.resolverDeps(), scope);
    if (!resolved.ok) return resolved;
    if (resolved.recovered) {
      const recoveredRollback = this.reconcileRecoveredScope(scope, resolved.record);
      if (recoveredRollback) {
        return {
          ok: false,
          code: "authority-rollback-detected",
          reason: `Scope ${key} rolled back from generation ${recoveredRollback.ledgerGeneration} to ${recoveredRollback.sealedGeneration}.`,
        };
      }
    }
    return { ok: true, record: resolved.record };
  }

  captureStamp(requestedScopes: readonly ScopeKey[], options: VerifyStampOptions = {}): AuthorityStamp {
    if (!this.retryUnpersistedRollbackHolds()) {
      throw new AuthorityFenceError("authority-unavailable", "Authority rollback hold could not be durably persisted.", true);
    }
    const hostState = this.halt.currentEpochs();
    if (!hostState.readable) {
      throw new AuthorityFenceError("authority-unavailable", "Halt epochs could not be read.", true);
    }
    if (hostState.recovered) {
      if (!this.reconcileDomainRecovery("halt")) {
        throw new AuthorityFenceError("authority-unavailable", "Authority ledger unavailable to verify recovered halt epochs.", true);
      }
    }
    if (!options.ignoreHaltEpoch && this.rollbackLatched.has("host-halt:host")) {
      throw new AuthorityFenceError("authority-rollback-detected", "Host halt scope rolled back; restore ceremony required.");
    }

    const scopeMap = new Map<string, ScopeKey>();
    const projectIds = new Set<string>();
    for (const scope of requestedScopes) {
      if (scope.kind === "host-halt") continue;
      scopeMap.set(scopeKeyString(scope), scope);
      for (const projectId of projectIdsOfScope(scope)) {
        projectIds.add(projectId);
        scopeMap.set(scopeKeyString({ kind: "project-halt", scopeId: projectId }), { kind: "project-halt", scopeId: projectId });
      }
    }

    const flags = this.halt.haltFlags([...projectIds]);
    if (!flags.readable) {
      throw new AuthorityFenceError("authority-unavailable", "Halt record could not be read.", true);
    }
    if (!options.allowHalted && (flags.hostHalted || flags.haltedProjectId !== undefined)) {
      throw new AuthorityFenceError("halt-active", "An owner halt blocks authority admission.", true);
    }

    const refs: ScopeGenerationRef[] = [];
    for (const scope of scopeMap.values()) {
      const resolved = this.resolveScope(scope);
      if (!resolved.ok) {
        throw new AuthorityFenceError(resolved.code, resolved.reason, resolved.code === "authority-unavailable");
      }
      if (!resolved.record.active) {
        throw new AuthorityFenceError("authority-retired", `Authority scope ${scopeKeyString(scope)} is inactive.`);
      }
      refs.push({
        kind: resolved.record.kind,
        scopeId: resolved.record.scopeId,
        generation: resolved.record.generation,
        bindingDigest: resolved.record.bindingDigest,
      });
    }

    return buildAuthorityStamp({
      capturedAt: this.nowIso(),
      hostHaltGen: hostState.epochs.hostGen,
      hostHaltUuid: hostState.epochs.host,
      scopes: refs,
    });
  }

  verifyStamp(stamp: AuthorityStamp, options: VerifyStampOptions = {}): StampCheckResult {
    if (!this.retryUnpersistedRollbackHolds()) {
      return {
        ok: false,
        code: "authority-unavailable",
        retryable: true,
        reason: "Authority rollback hold could not be durably persisted.",
      };
    }
    if (!isValidAuthorityStamp(stamp)) {
      return {
        ok: false,
        code: "authority-retired",
        retryable: false,
        reason: "The authority stamp is malformed or failed digest verification.",
      };
    }

    const hostState = this.halt.currentEpochs();
    if (!hostState.readable) {
      return {
        ok: false,
        code: "authority-unavailable",
        scope: { kind: "host-halt", scopeId: "host" },
        retryable: true,
        reason: "Halt epochs could not be read.",
      };
    }
    if (hostState.recovered && !this.reconcileDomainRecovery("halt")) {
      return {
        ok: false,
        code: "authority-unavailable",
        scope: { kind: "host-halt", scopeId: "host" },
        retryable: true,
        reason: "Authority ledger unavailable to verify recovered halt epochs.",
      };
    }
    if (!options.ignoreHaltEpoch && this.rollbackLatched.has("host-halt:host")) {
      return {
        ok: false,
        code: "authority-rollback-detected",
        scope: { kind: "host-halt", scopeId: "host" },
        retryable: false,
        reason: "Host halt generation rollback was detected.",
      };
    }

    const stampedProjectHalts = new Set<string>();
    const requiredProjectHalts = new Set<string>();
    for (const ref of stamp.scopes) {
      if (ref.kind === "project-halt") {
        stampedProjectHalts.add(ref.scopeId);
      } else {
        for (const projectId of projectIdsOfScope(ref)) {
          requiredProjectHalts.add(projectId);
        }
      }
    }

    for (const projectId of requiredProjectHalts) {
      if (!stampedProjectHalts.has(projectId)) {
        return {
          ok: false,
          code: "authority-retired",
          scope: { kind: "project-halt", scopeId: projectId },
          retryable: false,
          reason: `Authority stamp is missing project-halt generation for ${projectId}.`,
        };
      }
    }

    const allProjects = [...new Set([...stampedProjectHalts, ...requiredProjectHalts])];
    const flags = this.halt.haltFlags(allProjects);
    if (!flags.readable) {
      return {
        ok: false,
        code: "authority-unavailable",
        scope: { kind: "host-halt", scopeId: "host" },
        retryable: true,
        reason: "Halt record could not be read.",
      };
    }

    if (!options.allowHalted) {
      if (flags.hostHalted) {
        return {
          ok: false,
          code: "halt-active",
          scope: { kind: "host-halt", scopeId: "host" },
          retryable: hostState.epochs.hostGen === stamp.hostHaltGen && hostState.epochs.host === stamp.hostHaltUuid,
          reason: "Host halt is active.",
        };
      }
      if (flags.haltedProjectId !== undefined) {
        const projectRef = stamp.scopes.find(
          ref => ref.kind === "project-halt" && ref.scopeId === flags.haltedProjectId,
        );
        const currentProjectGen = hostState.epochs.projectGens[flags.haltedProjectId] ?? 1;
        return {
          ok: false,
          code: "halt-active",
          scope: { kind: "project-halt", scopeId: flags.haltedProjectId },
          retryable: projectRef !== undefined && projectRef.generation === currentProjectGen,
          reason: `Project halt is active for ${flags.haltedProjectId}.`,
        };
      }
    }

    if (!options.ignoreHaltEpoch && (hostState.epochs.hostGen !== stamp.hostHaltGen || hostState.epochs.host !== stamp.hostHaltUuid)) {
      return {
        ok: false,
        code: "authority-retired",
        scope: { kind: "host-halt", scopeId: "host" },
        capturedGeneration: stamp.hostHaltGen,
        currentGeneration: hostState.epochs.hostGen,
        active: true,
        retryable: false,
        reason: "Host halt epoch advanced after authority stamp capture.",
      };
    }

    for (const ref of stamp.scopes) {
      if (options.ignoreHaltEpoch && ref.kind === "project-halt") continue;
      const resolved = this.resolveScope({ kind: ref.kind, scopeId: ref.scopeId });
      if (!resolved.ok) {
        return {
          ok: false,
          code: resolved.code,
          scope: { kind: ref.kind, scopeId: ref.scopeId },
          capturedGeneration: ref.generation,
          retryable: resolved.code === "authority-unavailable",
          reason: resolved.reason,
        };
      }
      const current = resolved.record;
      if (!current.active || current.generation !== ref.generation || current.bindingDigest !== ref.bindingDigest) {
        return {
          ok: false,
          code: "authority-retired",
          scope: { kind: ref.kind, scopeId: ref.scopeId },
          capturedGeneration: ref.generation,
          currentGeneration: current.generation,
          active: current.active,
          retryable: false,
          reason: `Scope ${scopeKeyString(ref)} no longer matches its captured generation or binding.`,
        };
      }
    }

    return { ok: true, verifiedAt: this.nowIso() };
  }

  failedScopesForStamp(
    stamp: AuthorityStamp,
    options: VerifyStampOptions = {},
  ): { ok: true } | { ok: false; verdict: Extract<StampCheckResult, { ok: false }>; failedScopes: ScopeKey[] } {
    const verdict = this.verifyStamp(stamp, options);
    if (verdict.ok) return { ok: true };
    return {
      ok: false,
      verdict,
      failedScopes: collectFailedScopesForStamp(stamp, verdict, options, {
        halt: this.halt,
        isRollbackLatched: scope => this.rollbackLatched.has(scopeKeyString(scope)),
        resolveScope: scope => this.resolveScope(scope),
      }),
    };
  }

  slackAllowedProjectIds(): { ok: true; projectIds: ReadonlySet<string> } | { ok: false } {
    const slack = this.config.intake?.slack;
    if (!slack) return { ok: false };
    if (this.audienceGuard) {
      try {
        if (!this.audienceGuard.workspacesAllowed()) return { ok: false };
      } catch {
        return { ok: false };
      }
    }
    const ids = new Set<string>(slack.organizationScope.workspaces.map(pin => pin.projectId));
    return { ok: true, projectIds: ids };
  }

  connectorProjectIds(connectorId: string): { ok: true; projectIds: ReadonlySet<string> } | { ok: false } {
    const connector = this.config.mcp?.connectors.find(item => item.id === connectorId);
    if (!connector) return { ok: false };
    return { ok: true, projectIds: new Set<string>(connector.projectIds) };
  }

  workspaceBindingEpoch(workspaceId: string): number {
    let projectIds: string[] = [];
    if (this.groups) {
      try {
        const group = this.groups.get(workspaceId);
        projectIds = [...new Set(group.repos.flatMap(repo => repo.checkouts.map(checkout => checkout.projectId)))].sort();
      } catch {
        projectIds = [];
      }
    }
    if (projectIds.length === 0) {
      projectIds = this.config.projects.map(project => project.id).sort();
    }
    let epoch = 1;
    for (const projectId of projectIds) {
      const resolved = this.resolveScope({ kind: "enrollment", scopeId: projectId });
      if (resolved.ok) epoch += resolved.record.generation;
      const mark = this.groups?.ownerMoveMark(projectId) ?? "";
      const prev = this.moveMarkEpoch.get(projectId);
      if (!prev) {
        this.moveMarkEpoch.set(projectId, { mark, count: 0 });
      } else if (prev.mark !== mark) {
        prev.mark = mark;
        prev.count += 1;
      }
      epoch += this.moveMarkEpoch.get(projectId)?.count ?? 0;
    }
    return Math.max(1, epoch);
  }
}

export function isPermissionScope(kind: AuthorityScopeKind): boolean {
  return kind === "delegation" || kind === "host-halt" || kind === "project-halt";
}
