import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { HaltAudit, HaltSide, HaltTransitionDetail } from "../audit/types.js";
import type { EffectGate, FenceDrainResult } from "../authority/effect-gate.js";
import type { ScopeKey } from "../authority/types.js";
import type { FuseGate } from "../fuse/types.js";
import { TeamError } from "../team-workspace.js";
import type { Config } from "../types.js";
import {
  computeNextHaltEpochs,
  mergeLastKnownEpochs,
  type HaltEpochAdvanceEvent,
} from "./epochs-helpers.js";
import {
  emptyHaltRecord,
  HALT_EPOCHS_FILE,
  HALT_FILE,
  haltEpochsDigest,
  haltRecordDigest,
  readHaltEpochs,
  readHaltRecord,
  trimHaltReceipts,
  writeHaltEpochs,
  writeHaltRecord,
  type ChainRef,
  type HaltActor,
  type HaltEntry,
  type HaltEpochs,
  type HaltEpochsRecoveryHold,
  type HaltEpochsV2,
  type HaltReceiptV2,
  type HaltRecordV2,
} from "./record.js";
import {
  haltReason,
  STILL_HALTED,
  type HaltCheck,
  type HaltCovers,
  type HaltHeldBy,
  type HaltItemKind,
  type HaltOutcome,
  type HaltTarget,
  type HaltTargets,
  type LaunchHalted,
} from "./rules.js";

export type { HaltEpochAdvanceEvent };

export type HaltServiceOptions = {
  config: Config;
  key: Buffer;
  now?: () => number;
  retryMs?: number;
  audit?: HaltAudit;
  deferEpochMint?: boolean;
  writeRecord?: (file: string, key: Buffer, record: HaltRecordV2) => boolean;
  writeEpochs?: (file: string, key: Buffer, epochs: HaltEpochsV2) => boolean;
  refuseEngageOnAuditFailure?: boolean;
  writeReleaseBeforeIntent?: boolean;
  effectGate?: EffectGate;
  onEpochAdvanced?: (event: HaltEpochAdvanceEvent) => void;
  onDrainSettled?: (scopes: ScopeKey[], result: FenceDrainResult) => void;
  onQuiescedScopes?: (scopes: ScopeKey[]) => void;
  epochFloor?: () => { hostGen: number; projectGens: Record<string, number> };
  pendingRecoveryHolds?: () => HaltEpochsRecoveryHold[];
  onReloadedEpochs?: () => void;
};

export type HaltServices = { routines: HaltTargets; goals: HaltTargets; missions: HaltTargets; teams: HaltTargets };

export type HaltState = { haltId: string; at: string; reason?: string; by: string };
export type HaltView =
  | { readable: false; host?: undefined; projects: [] }
  | { readable: true; host?: HaltState; projects: (HaltState & { projectId: string })[] };
export type HaltItem = HaltOutcome;
export type HaltEngageResult = { halt: HaltView; engaged: boolean; paused: HaltItem[]; failed: HaltItem[] };
export type HaltReleaseResult = { halt: HaltView; released: boolean; resumed: HaltItem[]; notResumed: HaltItem[] };

export type HaltRecordState =
  | { state: "missing"; record: HaltRecordV2 }
  | { state: "readable"; record: HaltRecordV2; rawVersion: 1 | 2 }
  | { state: "unreadable" };
export type HaltEpochsState =
  | { state: "missing" }
  | { state: "readable"; epochs: HaltEpochsV2; rawVersion: 1 | 2 }
  | { state: "unreadable" };

export type HaltSnapshot = {
  recordState: HaltRecordState;
  epochsState: HaltEpochsState;
  haltRevision: number;
  haltDigest: string;
  haltEpochRevision: number;
  haltEpochDigest: string;
};

const RETRY_MS = 60_000;
const ZERO_HEX = "0".repeat(64);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clip = (outcome: HaltOutcome): HaltOutcome => ({
  ...outcome, id: outcome.id.slice(0, 200), title: outcome.title.slice(0, 500),
  ...(outcome.reason === undefined ? {} : { reason: outcome.reason.slice(0, 4000) }),
});
const sameTarget = (entry: HaltEntry, target: HaltTarget) =>
  entry.scope === target.scope && (target.scope === "host" || entry.projectId === target.projectId);
const unreadableError = () => new TeamError(409, "halt-unreadable", "The host cannot read its halt record, so every launch waits. Restore the record before changing the halt.");
const writeError = () => new TeamError(503, "write-failed", "The host could not record the halt change. Nothing changed.");
const auditUnavailableError = () => new TeamError(503, "audit-unavailable", "The host cannot record the halt release in the audit chain. Nothing changed.");
const auditReconcilingError = () => new TeamError(503, "audit-reconciling", "The host is reconciling its audit chain. Retry the halt release shortly.");

export class HaltService {
  private readonly config: Config;
  private readonly key: Buffer;
  private readonly file: string;
  private readonly epochsFile: string;
  private readonly now: () => number;
  private readonly retryMs: number;
  private readonly writeRecordFn: (file: string, key: Buffer, record: HaltRecordV2) => boolean;
  private readonly writeEpochsFn: (file: string, key: Buffer, epochs: HaltEpochsV2) => boolean;
  private readonly deferEpochMint: boolean;
  private readonly refuseEngageOnAuditFailure: boolean;
  private readonly writeReleaseBeforeIntent: boolean;
  private audit: HaltAudit | undefined;
  private recordState: HaltRecordState = { state: "missing", record: emptyHaltRecord() };
  private epochsState: HaltEpochsState = { state: "missing" };
  private lastKnownEpochs?: HaltEpochsV2;
  private upgradedEpochsFromV1 = false;
  private epochsFileEverLoaded = false;
  private pendingEpochsRecoveryCheck = false;
  private effectGate?: EffectGate;
  private onEpochAdvanced?: (event: HaltEpochAdvanceEvent) => void;
  private onDrainSettled?: (scopes: ScopeKey[], result: FenceDrainResult) => void;
  private onQuiescedScopes?: (scopes: ScopeKey[]) => void;
  private epochFloor?: () => { hostGen: number; projectGens: Record<string, number> };
  private pendingRecoveryHolds?: () => HaltEpochsRecoveryHold[];
  private onReloadedEpochs?: () => void;
  private services?: HaltServices;
  private ownedTeam: (teamId: string) => boolean = () => false;
  private serial: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private startupGuard: HaltEntry | undefined;

  constructor(options: HaltServiceOptions) {
    this.config = options.config;
    this.key = options.key;
    this.now = options.now ?? Date.now;
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.audit = options.audit;
    this.deferEpochMint = options.deferEpochMint === true;
    this.refuseEngageOnAuditFailure = options.refuseEngageOnAuditFailure === true;
    this.writeReleaseBeforeIntent = options.writeReleaseBeforeIntent === true;
    this.writeRecordFn = options.writeRecord ?? writeHaltRecord;
    this.writeEpochsFn = options.writeEpochs ?? writeHaltEpochs;
    this.effectGate = options.effectGate;
    this.onEpochAdvanced = options.onEpochAdvanced;
    this.onDrainSettled = options.onDrainSettled;
    this.onQuiescedScopes = options.onQuiescedScopes;
    this.epochFloor = options.epochFloor;
    this.pendingRecoveryHolds = options.pendingRecoveryHolds;
    this.onReloadedEpochs = options.onReloadedEpochs;
    this.file = join(options.config.stateDir, HALT_FILE);
    this.epochsFile = join(options.config.stateDir, HALT_EPOCHS_FILE);
    this.load(!this.deferEpochMint, true);
  }

  useAudit(audit: HaltAudit): void {
    this.audit = audit;
  }

  useAuthorityHooks(hooks: {
    effectGate?: EffectGate;
    onEpochAdvanced?: (event: HaltEpochAdvanceEvent) => void;
    onDrainSettled?: (scopes: ScopeKey[], result: FenceDrainResult) => void;
    onQuiescedScopes?: (scopes: ScopeKey[]) => void;
    epochFloor?: () => { hostGen: number; projectGens: Record<string, number> };
    pendingRecoveryHolds?: () => HaltEpochsRecoveryHold[];
    onReloadedEpochs?: () => void;
  }): void {
    if (hooks.effectGate !== undefined) this.effectGate = hooks.effectGate;
    if (hooks.onEpochAdvanced !== undefined) this.onEpochAdvanced = hooks.onEpochAdvanced;
    if (hooks.onDrainSettled !== undefined) this.onDrainSettled = hooks.onDrainSettled;
    if (hooks.onQuiescedScopes !== undefined) this.onQuiescedScopes = hooks.onQuiescedScopes;
    if (hooks.epochFloor !== undefined) this.epochFloor = hooks.epochFloor;
    if (hooks.pendingRecoveryHolds !== undefined) this.pendingRecoveryHolds = hooks.pendingRecoveryHolds;
    if (hooks.onReloadedEpochs !== undefined) this.onReloadedEpochs = hooks.onReloadedEpochs;
  }

  useServices(services: HaltServices, ownedTeam: (teamId: string) => boolean) {
    this.services = services;
    this.ownedTeam = ownedTeam;
  }

  enqueueTask<T>(task: () => T | Promise<T>): Promise<T> {
    return this.enqueue(task);
  }

  reloadFromDisk(autoMintEpochs = false): HaltSnapshot {
    this.load(autoMintEpochs, false);
    return this.snapshot();
  }

  snapshot(): HaltSnapshot {
    const record = this.currentRecord();
    const epochs = this.loadedEpochs();
    return {
      recordState: this.recordState,
      epochsState: this.epochsState,
      haltRevision: record ? record.revision : 0,
      haltDigest: record ? haltRecordDigest(record) : haltRecordDigest(emptyHaltRecord()),
      haltEpochRevision: epochs ? epochs.revision : 0,
      haltEpochDigest: epochs ? haltEpochsDigest(epochs) : ZERO_HEX,
    };
  }

  currentEpochs(): { readable: true; epochs: HaltEpochs; recovered?: boolean } | { readable: false } {
    const recordOnDisk = readHaltRecord(this.file, this.key);
    if (recordOnDisk.state === "unreadable") {
      this.recordState = { state: "unreadable" };
      return { readable: false };
    }
    const epochsOnDisk = readHaltEpochs(this.epochsFile, this.key);
    if (epochsOnDisk.state === "unreadable") {
      this.epochsState = { state: "unreadable" };
      return { readable: false };
    }
    let recovered = false;
    if (this.recordState.state === "unreadable") {
      this.recordState = recordOnDisk.state === "readable"
        ? { state: "readable", record: recordOnDisk.record, rawVersion: recordOnDisk.rawVersion }
        : { state: "missing", record: emptyHaltRecord() };
      recovered = true;
    }
    if (epochsOnDisk.state === "readable") {
      this.epochsFileEverLoaded = true;
      const prev = this.epochsState;
      const changed = prev.state !== "readable"
        || JSON.stringify(epochsOnDisk.epochs) !== JSON.stringify(prev.epochs);
      if (changed) {
        this.epochsState = { state: "readable", epochs: epochsOnDisk.epochs, rawVersion: epochsOnDisk.rawVersion };
        this.upgradedEpochsFromV1 = epochsOnDisk.upgradedFromV1 === true;
        this.rememberEpochs(epochsOnDisk.epochs);
        this.pendingEpochsRecoveryCheck = true;
        recovered = true;
      }
    } else if (this.epochsFileEverLoaded) {
      this.epochsState = { state: "unreadable" };
      return { readable: false };
    }
    if (this.epochsState.state !== "readable") return { readable: false };
    const needsCheck = recovered || this.pendingEpochsRecoveryCheck;
    return { readable: true, epochs: structuredClone(this.epochsState.epochs), ...(needsCheck ? { recovered: true } : {}) };
  }

  markEpochsRecoveryChecked(): void {
    this.pendingEpochsRecoveryCheck = false;
  }

  clearRecoveryRequired(scope: { kind: string; scopeId: string }): boolean {
    const current = this.currentEpochs();
    if (!current.readable) return false;
    const existing = current.epochs.recoveryRequired;
    if (!existing || !existing.some(entry => entry.kind === scope.kind && entry.scopeId === scope.scopeId)) {
      return true;
    }
    const remaining = existing.filter(entry => !(entry.kind === scope.kind && entry.scopeId === scope.scopeId));
    const next: HaltEpochsV2 = {
      version: 2,
      revision: current.epochs.revision,
      host: current.epochs.host,
      hostGen: current.epochs.hostGen,
      projects: { ...current.epochs.projects },
      projectGens: { ...current.epochs.projectGens },
      ...(current.epochs.chainRef !== undefined ? { chainRef: current.epochs.chainRef } : {}),
      ...(remaining.length > 0 ? { recoveryRequired: remaining } : {}),
    };
    if (!this.writeEpochsFn(this.epochsFile, this.key, next)) return false;
    this.epochsState = { state: "readable", epochs: next, rawVersion: 2 };
    this.rememberEpochs(next, true);
    return true;
  }

  persistUpgradedEpochsIfNeeded(): boolean {
    if (!this.upgradedEpochsFromV1 || this.epochsState.state !== "readable") return true;
    const written = this.writeEpochsFn(this.epochsFile, this.key, this.epochsState.epochs);
    if (written) this.upgradedEpochsFromV1 = false;
    return written;
  }

  haltFlags(projectIds: readonly string[]): { readable: false } | { readable: true; hostHalted: boolean; haltedProjectId?: string } {
    if (this.recordState.state === "unreadable") return { readable: false };
    const recordOnDisk = readHaltRecord(this.file, this.key);
    if (recordOnDisk.state === "unreadable") return { readable: false };
    const host = this.recordState.record.halts.find(entry => entry.scope === "host");
    if (host) return { readable: true, hostHalted: true };
    const project = this.recordState.record.halts.find(entry => entry.scope === "project" && projectIds.includes(entry.projectId));
    return { readable: true, hostHalted: false, ...(project && project.scope === "project" ? { haltedProjectId: project.projectId } : {}) };
  }

  applyReconciledFiles(input: { record?: HaltRecordV2; epochs?: HaltEpochsV2 }): { ok: boolean; recordOk: boolean; epochsOk: boolean } {
    if (this.stopped) return { ok: false, recordOk: false, epochsOk: false };
    let epochsOk = true;
    let recordOk = true;
    if (input.epochs) {
      epochsOk = this.writeEpochsFn(this.epochsFile, this.key, input.epochs);
      if (epochsOk) {
        this.epochsFileEverLoaded = true;
        this.epochsState = { state: "readable", epochs: input.epochs, rawVersion: 2 };
        this.rememberEpochs(input.epochs);
        this.upgradedEpochsFromV1 = false;
      }
    }
    if (input.record) {
      recordOk = this.writeRecordFn(this.file, this.key, input.record);
      if (recordOk) this.recordState = { state: "readable", record: input.record, rawVersion: 2 };
    }
    return { ok: epochsOk && recordOk, recordOk, epochsOk };
  }

  holdStartupGuard(reason: string): void {
    this.startupGuard = {
      haltId: "audit-startup-guard",
      scope: "host",
      at: this.now(),
      reason,
      requestId: "audit-startup-guard",
      by: { deviceId: "host", label: "Audit reconciliation" },
      settled: false,
    };
  }

  releaseStartupGuard(): void {
    this.startupGuard = undefined;
  }

  retainConservativeHalts(halts: readonly HaltEntry[]): void {
    const existing = this.recordState.state === "unreadable" ? emptyHaltRecord() : this.recordState.record;
    const merged: HaltEntry[] = existing.halts.map(h => structuredClone(h));
    for (const h of halts) {
      if (!merged.some(entry => sameTarget(entry, h.scope === "host" ? { scope: "host" } : { scope: "project", projectId: h.projectId }))) {
        merged.push(structuredClone(h));
      }
    }
    this.recordState = { state: "readable", record: { ...existing, halts: merged }, rawVersion: 2 };
  }

  buildRemintedEpochs(options: {
    revision: number;
    minHostGen: number;
    minProjectGens: Record<string, number>;
    extraProjectIds?: readonly string[];
    chainRef?: ChainRef;
  }): HaltEpochsV2 {
    const floor = this.epochFloor?.();
    const projectIds = new Set<string>(this.config.projects.map(p => p.id));
    if (this.epochsState.state === "readable") {
      for (const id of Object.keys(this.epochsState.epochs.projects)) projectIds.add(id);
      for (const id of Object.keys(this.epochsState.epochs.projectGens)) projectIds.add(id);
    }
    for (const id of Object.keys(options.minProjectGens)) projectIds.add(id);
    for (const id of Object.keys(floor?.projectGens ?? {})) projectIds.add(id);
    for (const id of options.extraProjectIds ?? []) projectIds.add(id);

    const fileHostGen = this.epochsState.state === "readable" ? this.epochsState.epochs.hostGen : 0;
    const hostGen = Math.max(fileHostGen, options.minHostGen, floor?.hostGen ?? 0) + 1;
    const projects: Record<string, string> = {};
    const projectGens: Record<string, number> = {};
    for (const id of [...projectIds].sort()) {
      const fileGen = this.epochsState.state === "readable" ? (this.epochsState.epochs.projectGens[id] ?? 0) : 0;
      projects[id] = randomUUID();
      projectGens[id] = Math.max(fileGen, options.minProjectGens[id] ?? 0, floor?.projectGens[id] ?? 0) + 1;
    }
    const recoveryRequired = this.epochsState.state === "readable"
      ? this.epochsState.epochs.recoveryRequired
      : this.lastKnownEpochs?.recoveryRequired;
    return {
      version: 2,
      revision: options.revision,
      ...(options.chainRef ? { chainRef: options.chainRef } : {}),
      host: randomUUID(),
      hostGen,
      projects,
      projectGens,
      ...(recoveryRequired && recoveryRequired.length > 0 ? { recoveryRequired: recoveryRequired.map(entry => ({ ...entry })) } : {}),
    };
  }

  check(input: { projectId?: string }): HaltCheck {
    return this.hold(input.projectId === undefined ? [] : [input.projectId]) ?? { state: "clear" };
  }

  gate(fuse: FuseGate): FuseGate {
    return {
      check: input => this.hold([input.projectId]) ?? fuse.check(input),
      admit: launch => {
        const halted = this.hold([launch.projectId]);
        return halted ? { ok: false, launchId: launch.launchId, halted } : fuse.admit(launch);
      },
      release: launchId => fuse.release(launchId),
      started: launchId => fuse.started(launchId),
      held: projectIds => this.hold(projectIds),
      refund: launchId => fuse.refund?.(launchId),
    };
  }

  epoch(projectId: string): string | undefined {
    if (this.recordState.state === "unreadable" || this.epochsState.state !== "readable") return undefined;
    const epochs = this.epochsState.epochs;
    return `${epochs.hostGen}:${epochs.host}:${epochs.projectGens[projectId] ?? 0}:${epochs.projects[projectId] ?? ""}`;
  }

  view(): HaltView {
    if (this.recordState.state === "unreadable") return { readable: false, projects: [] };
    const state = (entry: HaltEntry): HaltState => ({
      haltId: entry.haltId, at: new Date(entry.at).toISOString(), ...(entry.reason === undefined ? {} : { reason: entry.reason }), by: entry.by.label,
    });
    const host = this.recordState.record.halts.find(entry => entry.scope === "host");
    return {
      readable: true,
      ...(host ? { host: state(host) } : {}),
      projects: this.recordState.record.halts.flatMap(entry => entry.scope === "project" ? [{ projectId: entry.projectId, ...state(entry) }] : []),
    };
  }

  engage(target: HaltTarget, body: { requestId: string; reason?: string }, by: HaltActor): Promise<HaltEngageResult> {
    return this.enqueue(() => this.engageInsideQueue(target, body, by));
  }

  async engageInsideQueue(
    target: HaltTarget,
    body: { requestId: string; reason?: string },
    by: HaltActor,
    options?: { skipResolvePending?: boolean; skipNotify?: boolean },
  ): Promise<HaltEngageResult> {
    if (!options?.skipResolvePending) {
      try { this.audit?.resolvePending?.(); } catch {}
    }
    const record = await this.recover();
    if (!record) throw unreadableError();
    const fingerprint = digest({ action: "engage", ...target, reason: body.reason ?? null });
    const prior = this.receipt(record, body.requestId, fingerprint);
    if (prior) {
      if (!prior.settled) await this.finishEngage(prior);
      return this.engageResult(prior);
    }
    const existing = record.halts.find(entry => sameTarget(entry, target));
    const at = this.now();
    if (existing) {
      const receipt: HaltReceiptV2 = {
        requestId: body.requestId, action: "engage", fingerprint, haltId: existing.haltId, changed: false, at, by, settled: true, outcomes: [],
      };
      if (!this.persist({ ...record, receipts: this.withReceipt(record, receipt) })) throw writeError();
      return this.engageResult(receipt);
    }

    const from = this.currentSide();
    const baseEntry = {
      haltId: randomUUID(), at, ...(body.reason === undefined ? {} : { reason: body.reason }), requestId: body.requestId, by, settled: false,
    };
    const entry: HaltEntry = target.scope === "host"
      ? { ...baseEntry, scope: "host" }
      : { ...baseEntry, scope: "project", projectId: target.projectId };
    const next = this.nextEpochsFor(target, true);
    if (!next) throw writeError();
    const nextEpochs = next.epochs;
    const nextRevision = record.revision + 1;
    const nextHalts = [...record.halts, entry];
    const to: HaltSide = {
      haltRevision: nextRevision,
      haltDigest: haltRecordDigest({ revision: nextRevision, halts: nextHalts }),
      haltEpochRevision: nextEpochs.revision,
      haltEpochDigest: haltEpochsDigest(nextEpochs),
    };
    const compactEpochGens = target.scope === "host"
      ? { hostGen: nextEpochs.hostGen, projectGens: {} }
      : { hostGen: nextEpochs.hostGen, projectGens: { [target.projectId]: nextEpochs.projectGens[target.projectId]! } };
    const transition: HaltTransitionDetail = {
      v: 1,
      requestId: body.requestId,
      kind: "engage",
      target,
      entry,
      epochGens: compactEpochGens,
      from,
      to,
    };

    let intentSeq: number | undefined;
    let chainRef: ChainRef | undefined = record.chainRef ?? this.loadedEpochs()?.chainRef;
    try { chainRef = this.audit?.lastChainRef?.() ?? chainRef; } catch {}
    let auditMark: "recorded" | "deferred" | undefined;
    if (this.audit) {
      let intentResult: { recorded: true; seq: number; chainRef?: ChainRef } | { recorded: false };
      try { intentResult = this.audit.intent(transition); } catch { intentResult = { recorded: false }; }
      if (intentResult.recorded) {
        intentSeq = intentResult.seq;
        chainRef = intentResult.chainRef ?? chainRef;
        auditMark = "recorded";
      } else {
        if (this.refuseEngageOnAuditFailure) throw auditUnavailableError();
        auditMark = "deferred";
      }
    }

    const epochsToWrite: HaltEpochsV2 = chainRef ? { ...nextEpochs, chainRef } : nextEpochs;
    if (!this.persistEpochs(epochsToWrite)) {
      if (intentSeq !== undefined) this.audit?.noteChainLag?.();
      throw writeError();
    }
    const receipt: HaltReceiptV2 = {
      requestId: body.requestId,
      action: "engage",
      fingerprint,
      haltId: entry.haltId,
      changed: true,
      at,
      by,
      settled: false,
      outcomes: [],
      revision: nextRevision,
      ...(auditMark ? { audit: auditMark } : {}),
    };
    const recordToWrite: HaltRecordV2 = {
      version: 2,
      revision: nextRevision,
      ...(chainRef ? { chainRef } : {}),
      halts: nextHalts,
      receipts: this.withReceipt(record, receipt),
    };
    if (!this.persist(recordToWrite)) {
      this.audit?.noteChainLag?.();
      throw writeError();
    }

    if (this.audit) {
      if (intentSeq !== undefined) {
        let appliedOk = false;
        try { appliedOk = this.audit.applied({ ...transition, intentSeq }).recorded; } catch { appliedOk = false; }
        if (!appliedOk) this.audit.noteChainLag?.();
      } else if (auditMark === "deferred") {
        this.audit.noteChainLag?.();
      }
    }

    this.onEpochAdvanced?.({ target, action: "halt-engage", epochs: structuredClone(epochsToWrite), fromGeneration: next.fromGeneration });
    await this.fenceTarget(target);
    await this.finishEngage(receipt);
    if (!options?.skipNotify) this.audit?.onTransitionCommitted?.();
    const current = this.currentRecord();
    return this.engageResult(current?.receipts.find(value => value.requestId === receipt.requestId) ?? receipt);
  }

  release(target: HaltTarget, body: { requestId: string; keepPaused?: boolean }, by: HaltActor): Promise<HaltReleaseResult> {
    return this.enqueue(async () => {
      if (this.audit) {
        if (this.audit.reconciling?.()) throw auditReconcilingError();
        if (this.audit.chainUnavailable?.()) throw auditUnavailableError();
        if (this.audit.resolvePending && !this.audit.resolvePending()) throw auditUnavailableError();
      }
      const record = await this.recover();
      if (!record) throw unreadableError();
      const keepPaused = body.keepPaused === true;
      const fingerprint = digest({ action: "release", ...target, keepPaused });
      const prior = this.receipt(record, body.requestId, fingerprint);
      if (prior) {
        if (!prior.settled && this.allowsAutonomousRelease()) await this.finishRelease(prior);
        return this.releaseResult(prior);
      }
      const existing = record.halts.find(entry => sameTarget(entry, target));
      const at = this.now();
      if (!existing) {
        const receipt: HaltReceiptV2 = {
          requestId: body.requestId, action: "release", fingerprint, changed: false, keepPaused, at, by, settled: true, outcomes: [],
        };
        if (!this.persist({ ...record, receipts: this.withReceipt(record, receipt) })) throw writeError();
        return this.releaseResult(receipt);
      }

      const from = this.currentSide();
      const next = this.nextEpochsFor(target, false);
      if (!next) throw unreadableError();
      const nextEpochs = next.epochs;
      const nextRevision = record.revision + 1;
      const nextHalts = record.halts.filter(entry => entry !== existing);
      const to: HaltSide = {
        haltRevision: nextRevision,
        haltDigest: haltRecordDigest({ revision: nextRevision, halts: nextHalts }),
        haltEpochRevision: nextEpochs.revision,
        haltEpochDigest: haltEpochsDigest(nextEpochs),
      };
      const compactEpochGens = target.scope === "host"
        ? { hostGen: nextEpochs.hostGen, projectGens: {} }
        : { hostGen: nextEpochs.hostGen, projectGens: { [target.projectId]: nextEpochs.projectGens[target.projectId]! } };
      const transition: HaltTransitionDetail = {
        v: 1,
        requestId: body.requestId,
        kind: "release",
        target,
        epochGens: compactEpochGens,
        from,
        to,
      };

      let intentSeq: number | undefined;
      let chainRef: ChainRef | undefined = record.chainRef ?? this.loadedEpochs()?.chainRef;
      if (this.audit && !this.writeReleaseBeforeIntent) {
        const intentResult = this.audit.intent(transition);
        if (!intentResult.recorded) throw auditUnavailableError();
        intentSeq = intentResult.seq;
        chainRef = intentResult.chainRef ?? chainRef;
      }

      const epochsToWrite: HaltEpochsV2 = chainRef ? { ...nextEpochs, chainRef } : nextEpochs;
      if (!this.persistEpochs(epochsToWrite)) {
        if (intentSeq !== undefined) this.audit?.noteChainLag?.();
        throw writeError();
      }
      const receipt: HaltReceiptV2 = {
        requestId: body.requestId,
        action: "release",
        fingerprint,
        haltId: existing.haltId,
        changed: true,
        keepPaused,
        at,
        by,
        settled: false,
        outcomes: [],
        revision: nextRevision,
        ...(this.audit ? { audit: "recorded" as const } : {}),
      };
      const recordToWrite: HaltRecordV2 = {
        version: 2,
        revision: nextRevision,
        ...(chainRef ? { chainRef } : {}),
        halts: nextHalts,
        receipts: this.withReceipt(record, receipt),
      };
      if (!this.persist(recordToWrite)) {
        this.audit?.noteChainLag?.();
        throw writeError();
      }

      if (this.audit && this.writeReleaseBeforeIntent) {
        const intentResult = this.audit.intent(transition);
        if (intentResult.recorded) {
          this.audit.applied({ ...transition, intentSeq: intentResult.seq });
        }
        this.onEpochAdvanced?.({ target, action: "halt-release", epochs: structuredClone(epochsToWrite), fromGeneration: next.fromGeneration });
        await this.fenceTarget(target);
        if (this.allowsAutonomousRelease()) await this.finishRelease(receipt);
        const current = this.currentRecord();
        return this.releaseResult(current?.receipts.find(value => value.requestId === receipt.requestId) ?? receipt);
      }

      let appliedOk = true;
      if (this.audit && intentSeq !== undefined) {
        const applied = this.audit.applied({ ...transition, intentSeq });
        if (!applied.recorded) {
          appliedOk = false;
          this.audit.noteChainLag?.();
        }
      }

      this.onEpochAdvanced?.({ target, action: "halt-release", epochs: structuredClone(epochsToWrite), fromGeneration: next.fromGeneration });
      await this.fenceTarget(target);
      if (appliedOk && this.allowsAutonomousRelease()) {
        await this.finishRelease(receipt);
      }
      this.audit?.onTransitionCommitted?.();
      const current = this.currentRecord();
      return this.releaseResult(current?.receipts.find(value => value.requestId === receipt.requestId) ?? receipt);
    });
  }

  flushUnsettledReleases(): Promise<void> {
    return this.enqueue(() => this.flushUnsettledReleasesInsideQueue());
  }

  async flushUnsettledReleasesInsideQueue(): Promise<void> {
    if (this.recordState.state !== "unreadable") await this.finishUnsettled();
  }

  start(): Promise<void> {
    if (this.timer === undefined) {
      this.timer = setInterval(() => {
        if (this.recordState.state === "unreadable") void this.enqueue(() => this.recover()).catch(() => {});
        else if (this.epochsState.state !== "readable") void this.enqueue(() => this.reloadEpochs(!this.deferEpochMint, false)).catch(() => {});
      }, this.retryMs);
      this.timer.unref();
    }
    return this.enqueue(async () => { if (this.recordState.state !== "unreadable") await this.finishUnsettled(); });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private rememberEpochs(epochs: HaltEpochsV2, replaceRecovery = false): void {
    this.lastKnownEpochs = mergeLastKnownEpochs(this.lastKnownEpochs, epochs, replaceRecovery);
  }

  private allowsAutonomousRelease(): boolean {
    if (this.stopped) return false;
    return !this.audit || this.audit.gate.allows("autonomous-release");
  }

  private currentRecord(): HaltRecordV2 | undefined {
    return this.recordState.state === "unreadable" ? undefined : this.recordState.record;
  }

  private loadedEpochs(): HaltEpochsV2 | undefined {
    return this.epochsState.state === "readable" ? this.epochsState.epochs : undefined;
  }

  private currentSide(): HaltSide {
    const snap = this.snapshot();
    return {
      haltRevision: snap.haltRevision,
      haltDigest: snap.haltDigest,
      haltEpochRevision: snap.haltEpochRevision,
      haltEpochDigest: snap.haltEpochDigest,
    };
  }

  private nextEpochsFor(target: HaltTarget, allowEmergencyFromUnreadable: boolean): { epochs: HaltEpochsV2; fromGeneration: number } | undefined {
    if (this.epochsState.state !== "readable") this.reloadEpochs(false, false);
    if (this.pendingEpochsRecoveryCheck) this.onReloadedEpochs?.();
    return computeNextHaltEpochs({
      readable: this.epochsState.state === "readable" ? this.epochsState.epochs : undefined,
      missingUnloaded: this.epochsState.state === "missing" && !this.epochsFileEverLoaded && !this.lastKnownEpochs,
      lastKnown: this.lastKnownEpochs,
      target,
      allowEmergencyFromUnreadable,
      floor: this.epochFloor?.(),
      pendingRecoveryHolds: this.pendingRecoveryHolds?.(),
    });
  }

  private async fenceTarget(target: HaltTarget): Promise<void> {
    const scopes: ScopeKey[] = target.scope === "host"
      ? [{ kind: "host-halt", scopeId: "host" }]
      : [{ kind: "project-halt", scopeId: target.projectId }];
    if (!this.effectGate) {
      this.onQuiescedScopes?.(scopes);
      return;
    }
    const result = await this.effectGate.fenceAfterDurableCommit(scopes, {
      teardown: ({ quiescedScopes }) => {
        if (quiescedScopes.length > 0) this.onQuiescedScopes?.(quiescedScopes);
      },
    });
    this.onDrainSettled?.(scopes, result);
  }

  private hold(projectIds: readonly string[]): LaunchHalted | undefined {
    if (this.recordState.state === "unreadable") return { state: "halted", scope: "host", haltId: "unreadable", at: this.now(), unreadable: true };
    if (this.startupGuard) {
      return {
        state: "halted",
        scope: "host",
        haltId: this.startupGuard.haltId,
        at: this.startupGuard.at,
        ...(this.startupGuard.reason === undefined ? {} : { reason: this.startupGuard.reason }),
      };
    }
    const entry = this.covering(projectIds, this.recordState.record.halts);
    if (!entry) return undefined;
    const base = {
      state: "halted" as const, haltId: entry.haltId, at: entry.at, ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    };
    return entry.scope === "host" ? { ...base, scope: "host" } : { ...base, scope: "project", projectId: entry.projectId };
  }

  private covering(projectIds: readonly string[], halts: readonly HaltEntry[]): HaltEntry | undefined {
    return halts.find(entry => entry.scope === "host") ?? halts.find(entry => entry.scope === "project" && projectIds.includes(entry.projectId));
  }

  private async finishEngage(receipt: HaltReceiptV2) {
    if (this.stopped) return;
    const record = this.currentRecord();
    const entry = record?.halts.find(value => value.haltId === receipt.haltId);
    const outcomes: HaltOutcome[] = [];
    if (entry && this.services) {
      const mark = { haltId: entry.haltId, reason: haltReason(entry) };
      const covers: HaltCovers = entry.scope === "host" ? () => true : ids => ids.includes(entry.projectId);
      const { routines, goals, missions, teams } = this.services;
      const passes: Array<[HaltItemKind, () => Promise<HaltOutcome[]>]> = [
        ["routine", () => routines.haltPause(mark, covers)],
        ["goal", () => goals.haltPause(mark, covers)],
        ["mission", () => missions.haltPause(mark, covers)],
        ["team", () => teams.haltPause(mark, (ids, id) => covers(ids, id) && !this.ownedTeam(id))],
      ];
      for (const [kind, run] of passes) {
        if (this.stopped) return;
        outcomes.push(...await this.pass(kind, run));
      }
    }
    if (this.stopped) return;
    this.settle(receipt, outcomes, true);
  }

  private releaseReadyToResume(receipt: HaltReceiptV2): boolean {
    if (!this.allowsAutonomousRelease()) return false;
    if (!this.audit || !receipt.audit || this.writeReleaseBeforeIntent) return true;
    return this.audit.releaseApplied ? this.audit.releaseApplied(receipt.requestId) : true;
  }

  private async finishRelease(receipt: HaltReceiptV2) {
    if (!this.releaseReadyToResume(receipt)) return;
    let outcomes: HaltOutcome[] = [];
    if (receipt.haltId && this.services) {
      const keep = receipt.keepPaused === true;
      const haltId = receipt.haltId;
      const heldBy: HaltHeldBy = ids => {
        const record = this.currentRecord();
        if (!record) return undefined;
        const other = this.covering(ids, record.halts);
        return other && { haltId: other.haltId, reason: haltReason(other) };
      };
      const { routines, goals, missions, teams } = this.services;
      const passes: Array<[HaltItemKind, () => Promise<HaltOutcome[]>]> = [
        ["team", () => teams.haltResume(haltId, heldBy, keep)],
        ["mission", () => missions.haltResume(haltId, heldBy, keep)],
        ["goal", () => goals.haltResume(haltId, heldBy, keep)],
        ["routine", () => routines.haltResume(haltId, heldBy, keep)],
      ];
      for (const [kind, run] of passes) {
        if (!this.releaseReadyToResume(receipt)) return;
        outcomes.push(...await this.pass(kind, run));
      }
    }
    if (!this.releaseReadyToResume(receipt)) return;
    this.settle(receipt, outcomes, false);
  }

  private async pass(kind: HaltItemKind, run: () => Promise<HaltOutcome[]>): Promise<HaltOutcome[]> {
    try { return (await run()).map(clip); }
    catch (error) {
      return [{ kind, id: "", title: `Every ${kind}`, result: "failed", reason: error instanceof Error ? error.message.slice(0, 4000) : "The service could not be reached." }];
    }
  }

  private settle(receipt: HaltReceiptV2, outcomes: HaltOutcome[], engage: boolean) {
    if (this.stopped) return;
    const record = this.currentRecord();
    if (!record) return;
    const settled: HaltReceiptV2 = { ...receipt, settled: true, outcomes: [...receipt.outcomes, ...outcomes].slice(0, 5000) };
    const halts = engage ? record.halts.map(entry => entry.haltId === receipt.haltId ? { ...entry, settled: true } : entry) : record.halts;
    const next: HaltRecordV2 = { ...record, halts, receipts: trimHaltReceipts(record.receipts.map(value => value.requestId === receipt.requestId ? settled : value)) };
    if (!this.persist(next)) this.recordState = { state: "readable", record: next, rawVersion: 2 };
  }

  private receipt(record: HaltRecordV2, requestId: string, fingerprint: string): HaltReceiptV2 | undefined {
    const prior = record.receipts.find(value => value.requestId === requestId);
    if (prior && prior.fingerprint !== fingerprint) throw new TeamError(409, "request-conflict", "This request ID belongs to a different halt action.");
    return prior;
  }

  private withReceipt(record: HaltRecordV2, receipt: HaltReceiptV2): HaltReceiptV2[] {
    return trimHaltReceipts([...record.receipts, receipt]);
  }

  private engageResult(receipt: HaltReceiptV2): HaltEngageResult {
    return {
      halt: this.view(), engaged: receipt.changed,
      paused: receipt.outcomes.filter(value => value.result === "paused"),
      failed: receipt.outcomes.filter(value => value.result === "failed"),
    };
  }

  private releaseResult(receipt: HaltReceiptV2): HaltReleaseResult {
    return {
      halt: this.view(), released: receipt.changed,
      resumed: receipt.outcomes.filter(value => value.result === "resumed"),
      notResumed: receipt.outcomes.filter(value => value.result !== "resumed").map(value => value.result === "held" ? { ...value, reason: value.reason ?? STILL_HALTED } : value),
    };
  }

  private async recover(): Promise<HaltRecordV2 | undefined> {
    if (this.recordState.state !== "unreadable") return this.recordState.record;
    const loaded = this.load(!this.deferEpochMint, false);
    if (loaded.state === "unreadable") return undefined;
    await this.finishUnsettled();
    return this.currentRecord();
  }

  private async finishUnsettled() {
    if (this.stopped) return;
    const record = this.currentRecord();
    if (!this.services || !record) return;
    for (const receipt of record.receipts.filter(value => !value.settled)) {
      if (this.stopped) return;
      if (receipt.action === "engage") await this.finishEngage(receipt);
      else if (this.releaseReadyToResume(receipt)) await this.finishRelease(receipt);
    }
  }

  private persist(next: HaltRecordV2): boolean {
    if (this.stopped) return false;
    if (!this.writeRecordFn(this.file, this.key, next)) return false;
    this.recordState = { state: "readable", record: next, rawVersion: 2 };
    return true;
  }

  private persistEpochs(next: HaltEpochsV2): boolean {
    if (this.stopped) return false;
    if (!this.writeEpochsFn(this.epochsFile, this.key, next)) return false;
    this.epochsFileEverLoaded = true;
    this.epochsState = { state: "readable", epochs: next, rawVersion: 2 };
    this.rememberEpochs(next);
    this.upgradedEpochsFromV1 = false;
    return true;
  }

  private reloadEpochs(autoMint: boolean, initial = false) {
    const read = readHaltEpochs(this.epochsFile, this.key);
    if (read.state === "readable") {
      const prev = this.epochsState;
      const wasLoaded = this.epochsFileEverLoaded;
      const changed = prev.state !== "readable"
        || JSON.stringify(read.epochs) !== JSON.stringify(prev.epochs);
      this.epochsFileEverLoaded = true;
      this.epochsState = { state: "readable", epochs: read.epochs, rawVersion: read.rawVersion };
      this.rememberEpochs(read.epochs);
      this.upgradedEpochsFromV1 = read.upgradedFromV1 === true;
      if (!initial && (prev.state !== "readable" || (wasLoaded && changed))) {
        this.pendingEpochsRecoveryCheck = true;
      }
      return;
    }
    this.upgradedEpochsFromV1 = false;
    if (read.state === "unreadable") {
      this.epochsState = { state: "unreadable" };
      return;
    }
    if (!autoMint || this.lastKnownEpochs || this.epochsFileEverLoaded) {
      this.epochsState = this.epochsFileEverLoaded ? { state: "unreadable" } : { state: "missing" };
      return;
    }
    const fresh: HaltEpochsV2 = { version: 2, revision: 0, host: randomUUID(), hostGen: 1, projects: {}, projectGens: {} };
    if (this.writeEpochsFn(this.epochsFile, this.key, fresh)) {
      this.epochsFileEverLoaded = true;
      this.epochsState = { state: "readable", epochs: fresh, rawVersion: 2 };
      this.rememberEpochs(fresh);
    } else {
      this.epochsState = { state: "unreadable" };
    }
  }

  private load(autoMintEpochs: boolean, initial = false): HaltRecordState {
    this.reloadEpochs(autoMintEpochs, initial);
    const read = readHaltRecord(this.file, this.key);
    if (read.state === "unreadable") {
      this.recordState = { state: "unreadable" };
      return this.recordState;
    }
    this.recordState = read.state === "readable"
      ? { state: "readable", record: read.record, rawVersion: read.rawVersion }
      : { state: "missing", record: emptyHaltRecord() };
    return this.recordState;
  }

  private enqueue<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.serial.then(task);
    this.serial = next.catch(() => {});
    return next;
  }
}
