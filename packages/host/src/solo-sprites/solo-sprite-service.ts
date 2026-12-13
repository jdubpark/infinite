import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineStateMachine } from "../state-machine.js";
import { unsealWith, writeSealed } from "../vault.js";
import {
  SOLO_SPRITE_HARD_MAX_CONCURRENT, SOLO_SPRITE_HARD_MONTHLY_CAP_USD, buildOrgPrivatePreviewUrl, buildSoloSpriteName,
  checkpointMapKey, computeProjectLockfileHash, computeToolchainReceipt, createSoloSpriteControlServer,
  isSoloSpriteActiveState, isSoloSpriteSleepingState, toExecutionState, utcMonthKey,
  type ExecutionState, type KeepAwakeLease, type Provider, type SoloSpriteBudgetStatus, type SoloSpriteCheckpointKey,
  type SoloSpriteControlEndpoint, type SoloSpriteControlServerHandle, type SoloSpriteLifecycleState,
  type SoloSpriteRecord, type SoloSpritesConfig, type SpriteBudgetGate, type SpriteBudgetGateDecision, type SpritesApiClient,
} from "./solo-sprite-types.js";

export {
  buildOrgPrivatePreviewUrl, buildSoloSpriteName, checkpointMapKey, computeProjectLockfileHash,
  computeToolchainReceipt, isSoloSpriteActiveState, isSoloSpriteSleepingState, toExecutionState, utcMonthKey,
};

const LEDGER_SCOPE = "solo-sprites:ledger";
const isWakingState = (state: SoloSpriteLifecycleState): boolean => (state as string) === "waking";

function nextUtcMonthStartMs(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

function splitActiveSpendByMonth(
  fromMs: number,
  toMs: number,
  rateUsdPerHour: number,
): { totalUsd: number; currentMonthUsd: number; currentMonthKey: string } {
  const currentMonthKey = utcMonthKey(toMs);
  if (rateUsdPerHour <= 0 || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) {
    return { totalUsd: 0, currentMonthUsd: 0, currentMonthKey };
  }
  let cursor = fromMs;
  let totalMs = 0;
  let currentMonthMs = 0;
  while (cursor < toMs) {
    const end = Math.min(toMs, nextUtcMonthStartMs(cursor));
    const span = end - cursor;
    totalMs += span;
    if (utcMonthKey(cursor) === currentMonthKey) currentMonthMs += span;
    cursor = end;
  }
  return {
    totalUsd: (totalMs / 3_600_000) * rateUsdPerHour,
    currentMonthUsd: (currentMonthMs / 3_600_000) * rateUsdPerHour,
    currentMonthKey,
  };
}

export const soloSpriteLifecycle = defineStateMachine<SoloSpriteLifecycleState>({
  name: "SoloSpriteLifecycle",
  transitions: {
    forking: ["online", "held", "destroyed"],
    online: ["warm", "cold", "paused", "held", "destroyed"],
    warm: ["online", "cold", "paused", "held", "destroyed"],
    cold: ["online", "paused", "held", "destroyed"],
    paused: ["online", "cold", "held", "destroyed"],
    held: ["forking", "online", "warm", "cold", "destroyed"],
    destroyed: [],
  },
});

export interface DefaultSpriteBudgetGateOptions {
  monthlyBudgetCapUsd?: number; maxConcurrentSprites?: number; activeHourlyRateUsd?: number;
  now?: () => number; autoAccrue?: boolean; initialMonthKey?: string; initialMonthlySpendUsd?: number;
  initialHeldRequests?: number; initialActiveSprites?: Iterable<string>; initialSleepingSprites?: number;
  onStateChange?: (snapshot: { monthKey: string; monthlySpendUsd: number; heldRequests: number }) => void;
}

export class DefaultSpriteBudgetGate implements SpriteBudgetGate {
  readonly monthlyCapUsd: number;
  readonly maxConcurrentActive: number;
  readonly activeHourlyRateUsd: number;
  private readonly now: () => number;
  private readonly autoAccrue: boolean;
  private readonly onStateChange?: DefaultSpriteBudgetGateOptions["onStateChange"];
  private monthKey: string;
  private monthlySpendUsd: number;
  private heldRequests: number;
  private sleepingSprites: number;
  private readonly activeSinceMs = new Map<string, number>();

  constructor(options: DefaultSpriteBudgetGateOptions = {}) {
    const requestedCap = options.monthlyBudgetCapUsd ?? SOLO_SPRITE_HARD_MONTHLY_CAP_USD;
    const requestedConcurrent = options.maxConcurrentSprites ?? SOLO_SPRITE_HARD_MAX_CONCURRENT;
    this.monthlyCapUsd = Math.min(SOLO_SPRITE_HARD_MONTHLY_CAP_USD, Math.max(0, Number.isFinite(requestedCap) ? requestedCap : SOLO_SPRITE_HARD_MONTHLY_CAP_USD));
    this.maxConcurrentActive = Math.min(SOLO_SPRITE_HARD_MAX_CONCURRENT, Math.max(1, Number.isFinite(requestedConcurrent) ? Math.floor(requestedConcurrent) : SOLO_SPRITE_HARD_MAX_CONCURRENT));
    this.activeHourlyRateUsd = Math.max(0, options.activeHourlyRateUsd ?? 0.12);
    this.now = options.now ?? Date.now;
    this.autoAccrue = options.autoAccrue ?? true;
    this.onStateChange = options.onStateChange;
    const nowMs = this.now();
    this.monthKey = options.initialMonthKey ?? utcMonthKey(nowMs);
    this.monthlySpendUsd = Math.max(0, options.initialMonthlySpendUsd ?? 0);
    this.heldRequests = Math.max(0, Math.floor(options.initialHeldRequests ?? 0));
    this.sleepingSprites = Math.max(0, Math.floor(options.initialSleepingSprites ?? 0));
    if (options.initialActiveSprites) {
      for (const name of options.initialActiveSprites) this.activeSinceMs.set(name, nowMs);
    }
  }

  private reconcile(nowMs = this.now()): void {
    const currentMonth = utcMonthKey(nowMs);
    let changed = false;
    if (currentMonth !== this.monthKey) {
      this.monthKey = currentMonth;
      this.monthlySpendUsd = 0;
      changed = true;
    }
    if (this.autoAccrue && this.activeSinceMs.size > 0 && this.activeHourlyRateUsd > 0) {
      let added = 0;
      for (const [name, sinceMs] of this.activeSinceMs) {
        const split = splitActiveSpendByMonth(sinceMs, nowMs, this.activeHourlyRateUsd);
        if (split.currentMonthUsd > 0) added += split.currentMonthUsd;
        this.activeSinceMs.set(name, nowMs);
      }
      if (added > 0) {
        this.monthlySpendUsd += added;
        changed = true;
      }
    } else if (changed) {
      for (const name of this.activeSinceMs.keys()) this.activeSinceMs.set(name, nowMs);
    }
    if (changed) this.emitStateChange();
  }

  private emitStateChange(): void { this.onStateChange?.({ monthKey: this.monthKey, monthlySpendUsd: this.monthlySpendUsd, heldRequests: this.heldRequests }); }

  private requiredAdmissionHeadroomUsd(): number {
    return this.activeHourlyRateUsd > 0 ? (this.activeSinceMs.size + 1) * (this.activeHourlyRateUsd / 60) : 0;
  }

  private buildStatus(holdReason?: string): SoloSpriteBudgetStatus {
    const activeSprites = this.activeSinceMs.size;
    const headroomUsd = this.requiredAdmissionHeadroomUsd();
    const hasBudget = this.monthlySpendUsd < this.monthlyCapUsd && this.monthlySpendUsd + headroomUsd <= this.monthlyCapUsd;
    return {
      monthKey: this.monthKey,
      monthlyCapUsd: this.monthlyCapUsd,
      currentMonthSpendUsd: Number(this.monthlySpendUsd.toFixed(6)),
      remainingBudgetUsd: Number(Math.max(0, this.monthlyCapUsd - this.monthlySpendUsd).toFixed(6)),
      maxConcurrentActive: this.maxConcurrentActive,
      activeSprites, sleepingSprites: this.sleepingSprites, heldRequests: this.heldRequests,
      admissionAllowed: hasBudget && activeSprites < this.maxConcurrentActive,
      ...(holdReason ? { holdReason } : {}),
    };
  }

  checkAdmission(request: { projectId: string; sessionId: string; estimatedInitialUsd?: number }): SpriteBudgetGateDecision {
    this.reconcile();
    const headroomUsd = this.requiredAdmissionHeadroomUsd();
    const initialUsd = request.estimatedInitialUsd !== undefined && Number.isFinite(request.estimatedInitialUsd) && request.estimatedInitialUsd > 0
      ? request.estimatedInitialUsd
      : 0;
    const requiredUsd = Math.max(headroomUsd, initialUsd);
    let reason: string | undefined;
    if (this.monthlySpendUsd >= this.monthlyCapUsd) {
      reason = `Solo Sprites monthly budget cap ($${this.monthlyCapUsd.toFixed(2)}) reached`;
    } else if (requiredUsd > 0 && this.monthlySpendUsd + requiredUsd > this.monthlyCapUsd) {
      reason = initialUsd > headroomUsd
        ? `Estimated initial spend exceeds remaining Solo Sprites monthly budget ($${this.monthlyCapUsd.toFixed(2)})`
        : `Insufficient Solo Sprites monthly budget headroom for active runtime ($${this.monthlyCapUsd.toFixed(2)} cap)`;
    } else if (this.activeSinceMs.size >= this.maxConcurrentActive) {
      reason = `Maximum concurrent active Solo Sprites (${this.maxConcurrentActive}) reached`;
    }
    if (reason) { this.heldRequests += 1; this.emitStateChange(); return { allowed: false, reason, status: this.buildStatus(reason) }; }
    return { allowed: true, status: this.buildStatus() };
  }

  recordActiveState(spriteName: string, active: boolean, accruedUsdDelta?: number): void {
    const nowMs = this.now();
    this.reconcile(nowMs);
    if (typeof accruedUsdDelta === "number" && Number.isFinite(accruedUsdDelta) && accruedUsdDelta > 0) this.monthlySpendUsd += accruedUsdDelta;
    if (active) this.activeSinceMs.set(spriteName, nowMs);
    else this.activeSinceMs.delete(spriteName);
    this.emitStateChange();
  }

  setSleepingCount(count: number): void { this.sleepingSprites = Math.max(0, Math.floor(count)); }
  status(): SoloSpriteBudgetStatus { this.reconcile(); return this.buildStatus(); }
}

interface PendingSpriteFork {
  kind?: "fork" | "wake"; spriteName: string; sessionId: string; threadId: string;
  projectId: string; provider: Provider; startedAt: string;
}

interface SoloSpriteLedger {
  version: 1; monthKey: string; monthlySpendUsd: number; heldRequests: number;
  checkpoints: Record<string, SoloSpriteCheckpointKey>; sprites: Record<string, SoloSpriteRecord>;
  sessionToSprite: Record<string, string>; pendingForks: Record<string, PendingSpriteFork>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parseLedger(raw: unknown): SoloSpriteLedger {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.monthKey !== "string" || !/^\d{4}-\d{2}$/.test(raw.monthKey) ||
    typeof raw.monthlySpendUsd !== "number" || !Number.isFinite(raw.monthlySpendUsd) || raw.monthlySpendUsd < 0 ||
    typeof raw.heldRequests !== "number" || !Number.isSafeInteger(raw.heldRequests) || raw.heldRequests < 0 ||
    !isRecord(raw.checkpoints) || !isRecord(raw.sprites) || !isRecord(raw.sessionToSprite) || !isRecord(raw.pendingForks)) {
    throw new Error("Corrupted solo sprites ledger structure");
  }
  return raw as unknown as SoloSpriteLedger;
}

export interface SoloSpriteServiceOptions {
  stateDir: string; key: Buffer; config: SoloSpritesConfig; api: SpritesApiClient;
  budgetGate?: SpriteBudgetGate; now?: () => number; warmToColdAfterMs?: number; controlSocketDir?: string;
  onBudgetHold?: (event: { sessionId: string; projectId: string; reason: string; status: SoloSpriteBudgetStatus }) => void;
}

export interface ProvisionSoloSpriteInput {
  sessionId: string; threadId: string; projectId: string; projectDir: string; provider: Provider;
  toolchainReceipt?: string; previewPort?: number; estimatedInitialUsd?: number;
}

export interface ReconcileOrphansOptions { activeSessionIds?: ReadonlySet<string>; adopt?: boolean; orphanPolicy?: "reap" | "sleep"; }
export interface ReconcileOrphansResult { reaped: string[]; adopted: string[]; slept: string[]; errors: { spriteName: string; error: string }[]; }

export class SoloSpriteService {
  readonly ledgerFile: string;
  readonly budgetGate: SpriteBudgetGate;
  private readonly defaultGate?: DefaultSpriteBudgetGate;
  private readonly stateDir: string;
  private readonly key: Buffer;
  private readonly config: SoloSpritesConfig;
  private readonly api: SpritesApiClient;
  private readonly now: () => number;
  private readonly warmToColdAfterMs?: number;
  private readonly onBudgetHold?: SoloSpriteServiceOptions["onBudgetHold"];
  private readonly ledger: SoloSpriteLedger;
  private readonly keepAwakeLeases = new Map<string, KeepAwakeLease>();
  private readonly warmToColdTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly sessionQueues = new Map<string, Promise<unknown>>();
  private readonly sessionListeners = new Map<string, Set<(record: SoloSpriteRecord) => void>>();
  private readonly inFlightCheckpoints = new Map<string, Promise<SoloSpriteCheckpointKey>>();
  private readonly activeOperations = new Set<string>();
  private admissionChain: Promise<unknown> = Promise.resolve();
  private startupPendingReconciled = false;
  private closed = false;
  private spendReconcileTimer?: ReturnType<typeof setInterval>;
  private controlHandle?: SoloSpriteControlServerHandle;
  private controlStartPromise?: Promise<SoloSpriteControlEndpoint>;

  constructor(options: SoloSpriteServiceOptions) {
    this.stateDir = options.stateDir; this.key = options.key; this.config = options.config; this.api = options.api;
    this.now = options.now ?? Date.now; this.warmToColdAfterMs = options.warmToColdAfterMs; this.onBudgetHold = options.onBudgetHold;
    this.ledgerFile = join(options.stateDir, "solo-sprites", "ledger.sealed");
    mkdirSync(dirname(this.ledgerFile), { recursive: true, mode: 0o700 });
    if (existsSync(this.ledgerFile)) {
      this.ledger = unsealWith(this.key, LEDGER_SCOPE, readFileSync(this.ledgerFile, "utf8"), parseLedger);
    } else {
      this.ledger = { version: 1, monthKey: utcMonthKey(this.now()), monthlySpendUsd: 0, heldRequests: 0, checkpoints: {}, sprites: {}, sessionToSprite: {}, pendingForks: {} };
      this.persistLedger();
    }
    const activeNames = new Set<string>([
      ...Object.values(this.ledger.sprites).filter(r => isSoloSpriteActiveState(r.state) || isWakingState(r.state)).map(r => r.spriteName),
      ...Object.keys(this.ledger.pendingForks),
    ]);
    const sleepingCount = Object.values(this.ledger.sprites).filter(r => isSoloSpriteSleepingState(r.state)).length;
    if (options.budgetGate) {
      this.budgetGate = options.budgetGate;
    } else {
      this.defaultGate = new DefaultSpriteBudgetGate({
        monthlyBudgetCapUsd: options.config.monthlyBudgetCapUsd, maxConcurrentSprites: options.config.maxConcurrentSprites,
        activeHourlyRateUsd: options.config.activeHourlyRateUsd, now: this.now, autoAccrue: false,
        initialMonthKey: this.ledger.monthKey, initialMonthlySpendUsd: this.ledger.monthlySpendUsd,
        initialHeldRequests: this.ledger.heldRequests, initialActiveSprites: activeNames, initialSleepingSprites: sleepingCount,
      });
      this.budgetGate = this.defaultGate;
    }
    this.spendReconcileTimer = setInterval(() => {
      if (this.closed) return;
      const hasActive = Object.values(this.ledger.sprites).some(r => isSoloSpriteActiveState(r.state) || isWakingState(r.state))
        || Object.values(this.ledger.pendingForks).some(p => p.kind === "wake");
      if (hasActive) void this.reconcileSpend().catch(() => {});
    }, 60_000);
    this.spendReconcileTimer.unref();
    if (options.controlSocketDir) void this.startControlServer(options.controlSocketDir).catch(() => {});
  }

  async startControlServer(socketDirOrRunDir: string): Promise<SoloSpriteControlEndpoint> {
    if (this.closed) throw new Error("SoloSpriteService is closed");
    if (this.controlHandle) return this.controlHandle.endpoint;
    if (this.controlStartPromise) return await this.controlStartPromise;
    const promise = createSoloSpriteControlServer(socketDirOrRunDir, this, () => this.closed, { stateDir: this.stateDir, key: this.key }).then(handle => {
      if (this.closed) { handle.destroySync(); throw new Error("SoloSpriteService is closed"); }
      const base = handle.endpoint;
      const wrappedEndpoint: SoloSpriteControlEndpoint = {
        socketPath: base.socketPath, token: base.token,
        close: async () => {
          if (this.controlHandle === wrappedHandle) { this.controlHandle = undefined; this.controlStartPromise = undefined; }
          await base.close();
        },
      };
      const wrappedHandle: SoloSpriteControlServerHandle = { endpoint: wrappedEndpoint, destroySync: handle.destroySync };
      this.controlHandle = wrappedHandle;
      return wrappedEndpoint;
    });
    this.controlStartPromise = promise;
    try { return await promise; }
    catch (error) { if (this.controlStartPromise === promise) this.controlStartPromise = undefined; throw error; }
  }

  controlEndpoint(): SoloSpriteControlEndpoint | undefined { return this.controlHandle?.endpoint; }

  close(): void {
    this.closed = true;
    if (this.spendReconcileTimer) { clearInterval(this.spendReconcileTimer); this.spendReconcileTimer = undefined; }
    for (const timer of this.warmToColdTimers.values()) clearTimeout(timer);
    this.warmToColdTimers.clear();
    this.controlHandle?.destroySync(); this.controlHandle = undefined; this.controlStartPromise = undefined;
  }

  private persistLedger(): void {
    if (this.defaultGate) this.defaultGate.setSleepingCount(Object.values(this.ledger.sprites).filter(r => isSoloSpriteSleepingState(r.state)).length);
    writeSealed(this.ledgerFile, this.key, LEDGER_SCOPE, this.ledger);
  }

  private notifyRecord(record: SoloSpriteRecord): void {
    const listeners = this.sessionListeners.get(record.sessionId.toLowerCase());
    if (!listeners) return;
    const copy = { ...record };
    for (const listener of listeners) try { listener(copy); } catch {}
  }

  subscribe(sessionId: string, listener: (record: SoloSpriteRecord) => void): () => void {
    const key = sessionId.toLowerCase();
    let set = this.sessionListeners.get(key);
    if (!set) { set = new Set(); this.sessionListeners.set(key, set); }
    set.add(listener);
    return () => {
      const current = this.sessionListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.sessionListeners.delete(key);
    };
  }

  isTransitioning(sessionId: string): boolean { return this.sessionQueues.has(sessionId.toLowerCase()); }

  hasActiveReservationInMemory(sessionId: string): boolean {
    const spriteName = this.ledger.sessionToSprite[sessionId];
    if (!spriteName) return false;
    const record = this.ledger.sprites[spriteName];
    if (!record) return Object.hasOwn(this.ledger.pendingForks, spriteName);
    return isSoloSpriteActiveState(record.state) || isWakingState(record.state) || record.keepAwakeActive || Object.hasOwn(this.ledger.pendingForks, spriteName);
  }

  private serializeAdmission<T>(task: () => Promise<T>): Promise<T> {
    const run = this.admissionChain.then(task);
    this.admissionChain = run.catch(() => {});
    return run;
  }

  private serializeSession<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const key = sessionId.toLowerCase();
    const prev = this.sessionQueues.get(key) ?? Promise.resolve();
    const run = prev.then(task);
    const settled = run.catch(() => {}).finally(() => { if (this.sessionQueues.get(key) === settled) this.sessionQueues.delete(key); });
    this.sessionQueues.set(key, settled);
    return run;
  }

  private clearWarmTimer(sessionId: string): void {
    const key = sessionId.toLowerCase();
    const timer = this.warmToColdTimers.get(key);
    if (timer) { clearTimeout(timer); this.warmToColdTimers.delete(key); }
  }

  private bumpEpoch(sessionId: string): number {
    const key = sessionId.toLowerCase();
    const next = (this.sessionEpochs.get(key) ?? 0) + 1;
    this.sessionEpochs.set(key, next);
    this.clearWarmTimer(sessionId);
    return next;
  }

  private currentEpoch(sessionId: string): number { return this.sessionEpochs.get(sessionId.toLowerCase()) ?? 0; }

  private rolloverLedgerMonth(nowMs: number): boolean {
    const month = utcMonthKey(nowMs);
    if (this.ledger.monthKey === month) return false;
    this.ledger.monthKey = month;
    this.ledger.monthlySpendUsd = 0;
    return true;
  }

  private async enforceBudgetCapOnActiveSprites(nowIso: string): Promise<boolean> {
    const capUsd = this.defaultGate?.monthlyCapUsd ?? Math.min(SOLO_SPRITE_HARD_MONTHLY_CAP_USD, this.config.monthlyBudgetCapUsd);
    if (this.ledger.monthlySpendUsd < capUsd) return false;
    let changed = false;
    const holdReason = `Solo Sprites monthly budget cap ($${capUsd.toFixed(2)}) reached`;
    for (const record of Object.values(this.ledger.sprites)) {
      if (record.state !== "online" || this.activeOperations.has(record.spriteName)) continue;
      this.clearWarmTimer(record.sessionId);
      const lease = this.keepAwakeLeases.get(record.spriteName);
      try { await this.api.releaseKeepAwake(record.spriteName, lease?.leaseId); } catch {}
      this.keepAwakeLeases.delete(record.spriteName);
      let sleptRemotely = false;
      try { await this.api.sleepSprite(record.spriteName); sleptRemotely = true; }
      catch {
        try {
          const remote = await this.api.getSprite(record.spriteName);
          sleptRemotely = !remote || remote.state === "cold" || remote.state === "warm" || remote.state === "paused" || remote.state === "destroyed";
        } catch {}
      }
      if (sleptRemotely && record.state === "online") {
        record.state = soloSpriteLifecycle.transition(record.state, "held");
        record.keepAwakeActive = false; record.idleCostPerHourUsd = 0; record.sleptAt = nowIso;
        record.holdReason = holdReason; record.updatedAt = nowIso;
        await this.budgetGate.recordActiveState(record.spriteName, false, 0);
        this.notifyRecord(record);
        changed = true;
      }
    }
    return changed;
  }

  private async reconcileAllActiveSpend(nowMs = this.now()): Promise<boolean> {
    let changed = this.rolloverLedgerMonth(nowMs);
    const rate = Math.max(0, this.config.activeHourlyRateUsd);
    const nowIso = new Date(nowMs).toISOString();
    for (const record of Object.values(this.ledger.sprites)) {
      if (!isSoloSpriteActiveState(record.state) && !isWakingState(record.state)) continue;
      const lastMs = Date.parse(record.lastActiveAt);
      const startMs = Number.isFinite(lastMs) ? lastMs : (isWakingState(record.state) ? Date.parse(record.updatedAt) : NaN);
      const split = splitActiveSpendByMonth(startMs, nowMs, rate);
      if (split.totalUsd > 0) {
        record.estimatedActiveSpendUsd += split.totalUsd; record.lastActiveAt = nowIso; record.updatedAt = nowIso;
        this.ledger.monthlySpendUsd += split.currentMonthUsd;
        await this.budgetGate.recordActiveState(record.spriteName, true, split.currentMonthUsd);
        changed = true;
      } else if (!Number.isFinite(startMs)) { record.lastActiveAt = nowIso; changed = true; }
    }
    for (const pending of Object.values(this.ledger.pendingForks)) {
      if (pending.kind !== "wake") continue;
      const record = this.ledger.sprites[pending.spriteName];
      if (record && (isSoloSpriteActiveState(record.state) || isWakingState(record.state))) { pending.startedAt = nowIso; continue; }
      const startMs = Date.parse(pending.startedAt);
      const split = splitActiveSpendByMonth(startMs, nowMs, rate);
      if (split.totalUsd > 0) {
        if (record) { record.estimatedActiveSpendUsd += split.totalUsd; record.lastActiveAt = nowIso; record.updatedAt = nowIso; }
        this.ledger.monthlySpendUsd += split.currentMonthUsd; pending.startedAt = nowIso;
        await this.budgetGate.recordActiveState(pending.spriteName, true, split.currentMonthUsd);
        changed = true;
      } else if (!Number.isFinite(startMs)) { pending.startedAt = nowIso; changed = true; }
    }
    if (await this.enforceBudgetCapOnActiveSprites(nowIso)) changed = true;
    if (changed) this.persistLedger();
    return changed;
  }

  private async settleSpriteElapsed(record: SoloSpriteRecord | undefined, spriteName: string, nowMs: number, active: boolean, sinceIso?: string): Promise<void> {
    this.rolloverLedgerMonth(nowMs);
    const nowIso = new Date(nowMs).toISOString();
    let currentMonthUsd = 0;
    if (!record || isSoloSpriteActiveState(record.state) || isWakingState(record.state) || sinceIso !== undefined) {
      const rawMs = sinceIso !== undefined ? Date.parse(sinceIso) : (record ? Date.parse(record.lastActiveAt) : NaN);
      const startMs = Number.isFinite(rawMs) ? rawMs : (record && isWakingState(record.state) ? Date.parse(record.updatedAt) : NaN);
      const split = splitActiveSpendByMonth(startMs, nowMs, Math.max(0, this.config.activeHourlyRateUsd));
      if (split.totalUsd > 0) {
        if (record) record.estimatedActiveSpendUsd += split.totalUsd;
        this.ledger.monthlySpendUsd += split.currentMonthUsd;
        currentMonthUsd = split.currentMonthUsd;
      }
      if (record) record.lastActiveAt = nowIso;
    }
    await this.budgetGate.recordActiveState(spriteName, active, currentMonthUsd);
  }

  private settleSpriteInactive(record: SoloSpriteRecord, nowMs = this.now(), sinceIso?: string): Promise<void> {
    return this.settleSpriteElapsed(record, record.spriteName, nowMs, false, sinceIso);
  }

  private markDestroyed(record: SoloSpriteRecord, reason?: string): void {
    const nowIso = new Date(this.now()).toISOString();
    if (isWakingState(record.state)) record.state = "destroyed";
    else if (record.state !== "destroyed") record.state = soloSpriteLifecycle.transition(record.state, "destroyed");
    record.keepAwakeActive = false;
    record.destroyedAt = nowIso;
    record.updatedAt = nowIso;
    if (reason) record.holdReason = reason;
    delete this.ledger.pendingForks[record.spriteName];
  }

  private markSlept(record: SoloSpriteRecord, target: "warm" | "cold" | "paused", nowIso: string, clearHoldReason = false): void {
    if (isWakingState(record.state)) record.state = target;
    else if (record.state !== target && soloSpriteLifecycle.may(record.state, target)) {
      record.state = soloSpriteLifecycle.transition(record.state, target);
    }
    record.keepAwakeActive = false;
    record.idleCostPerHourUsd = 0;
    if (target === "warm" || target === "cold") record.sleptAt = nowIso;
    record.updatedAt = nowIso;
    if (clearHoldReason) delete record.holdReason;
  }

  private emitBudgetHold(sessionId: string, projectId: string, reason: string, status: SoloSpriteBudgetStatus): void {
    try { this.onBudgetHold?.({ sessionId, projectId, reason, status }); } catch {}
  }

  private hasLingeringPendingForks(): boolean {
    return Object.keys(this.ledger.pendingForks).some(name => !this.activeOperations.has(name));
  }

  private async confirmRemoteAbsentOrDestroyed(spriteName: string): Promise<boolean> {
    try { await this.api.destroySprite(spriteName); return true; }
    catch {
      try { const remote = await this.api.getSprite(spriteName); return !remote || remote.state === "destroyed"; }
      catch { return false; }
    }
  }

  private async confirmRemoteInactiveAfterWakeFailure(record: SoloSpriteRecord, wokeRemotely: boolean): Promise<boolean> {
    const nowIso = () => new Date(this.now()).toISOString();
    if (wokeRemotely) {
      try { await this.api.releaseKeepAwake(record.spriteName); } catch {}
      try {
        const slept = await this.api.sleepSprite(record.spriteName);
        if (slept.state === "cold" || slept.state === "warm" || slept.state === "paused") { this.markSlept(record, slept.state, nowIso()); return true; }
      } catch {}
    }
    try {
      const remote = await this.api.getSprite(record.spriteName);
      if (!remote || remote.state === "destroyed") { this.markDestroyed(record, "Remote Sprite missing during wake"); return true; }
      if (remote.state === "cold" || remote.state === "warm" || remote.state === "paused") { this.markSlept(record, remote.state, nowIso()); return true; }
      try { await this.api.releaseKeepAwake(record.spriteName); } catch {}
      try { await this.api.sleepSprite(record.spriteName); this.markSlept(record, "cold", nowIso()); return true; } catch { return false; }
    } catch { return false; }
  }

  private async reconcilePendingEntry(spriteName: string, pending: PendingSpriteFork, options: ReconcileOrphansOptions = {}): Promise<"reaped" | "adopted" | "slept" | "skipped"> {
    if (this.activeOperations.has(spriteName)) return "skipped";
    const record = this.ledger.sprites[spriteName];
    const remote = await this.api.getSprite(spriteName);
    if (remote && remote.state !== "destroyed" && options.adopt && options.activeSessionIds?.has(pending.sessionId) && record) {
      const decision = await this.budgetGate.checkAdmission({ projectId: record.projectId, sessionId: record.sessionId });
      if (decision.allowed) {
        if (pending.kind === "wake") {
          if (remote.state !== "running" && remote.state !== "online") await this.api.wakeSprite(spriteName);
          this.keepAwakeLeases.set(spriteName, await this.api.acquireKeepAwake(spriteName, { sessionId: record.sessionId }));
        } else {
          const preview = await this.api.configurePreview(spriteName, { port: record.previewPort, auth: "org-private" });
          this.keepAwakeLeases.set(spriteName, await this.api.acquireKeepAwake(spriteName, { sessionId: record.sessionId }));
          record.previewUrl = buildOrgPrivatePreviewUrl(spriteName, remote.orgSlug ?? this.config.orgSlug, preview.previewUrl, this.config.apiBaseUrl);
        }
        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();
        await this.settleSpriteElapsed(record, spriteName, nowMs, true, pending.kind === "wake" ? pending.startedAt : undefined);
        if (isWakingState(record.state)) record.state = "online";
        else if (record.state !== "online") record.state = soloSpriteLifecycle.transition(record.state, "online");
        record.keepAwakeActive = true; record.lastActiveAt = nowIso; record.updatedAt = nowIso;
        delete record.holdReason;
        delete this.ledger.pendingForks[spriteName];
        return "adopted";
      }
    }
    if (pending.kind === "wake" && options.orphanPolicy !== "reap") {
      const nowMs = this.now();
      if (!remote || remote.state === "destroyed") {
        await this.settleSpriteElapsed(record, spriteName, nowMs, false, pending.startedAt);
        if (record) this.markDestroyed(record, "Remote Sprite missing during wake recovery");
        delete this.ledger.pendingForks[spriteName];
        return "reaped";
      }
      await this.settleSpriteElapsed(record, spriteName, nowMs, true, pending.startedAt);
      pending.startedAt = new Date(nowMs).toISOString();
      if (remote.state !== "cold" && remote.state !== "warm" && remote.state !== "paused") {
        try { await this.api.releaseKeepAwake(spriteName); } catch {}
        await this.api.sleepSprite(spriteName);
      }
      const target = remote.state === "warm" ? "warm" : remote.state === "paused" ? "paused" : "cold";
      await this.budgetGate.recordActiveState(spriteName, false, 0);
      if (record) this.markSlept(record, target, new Date(this.now()).toISOString(), true);
      delete this.ledger.pendingForks[spriteName];
      return "slept";
    }
    if (remote && remote.state !== "destroyed") await this.api.destroySprite(spriteName);
    if (record) { await this.settleSpriteInactive(record, this.now(), pending.startedAt); this.markDestroyed(record, "Orphaned during fork; reaped on recovery"); }
    else await this.budgetGate.recordActiveState(spriteName, false, 0);
    delete this.ledger.pendingForks[spriteName];
    return "reaped";
  }

  private async reconcileLingeringPendingForks(): Promise<void> {
    let changed = false;
    for (const [spriteName, pending] of Object.entries({ ...this.ledger.pendingForks })) {
      try {
        const outcome = await this.reconcilePendingEntry(spriteName, pending);
        if (outcome !== "skipped") changed = true;
      } catch {}
    }
    if (changed) this.persistLedger();
  }

  private async prepareAdmission(nowMs: number, estimatedInitialUsd?: number, targetSpriteName?: string): Promise<void> {
    await this.reconcileAllActiveSpend(nowMs);
    const lingering = this.hasLingeringPendingForks();
    if (!lingering) { this.startupPendingReconciled = true; return; }
    const preStatus = await this.budgetGate.status();
    const budgetTight = estimatedInitialUsd !== undefined && Number.isFinite(estimatedInitialUsd) && estimatedInitialUsd > 0 && preStatus.remainingBudgetUsd < estimatedInitialUsd;
    const needsReconcile = !this.startupPendingReconciled || !preStatus.admissionAllowed || budgetTight || (targetSpriteName !== undefined && Object.hasOwn(this.ledger.pendingForks, targetSpriteName));
    this.startupPendingReconciled = true;
    if (needsReconcile) await this.reconcileLingeringPendingForks();
  }

  async getOrCreateCheckpoint(input: { projectId: string; projectDir: string; toolchainReceipt?: string }): Promise<SoloSpriteCheckpointKey> {
    const lockfileHash = computeProjectLockfileHash(input.projectDir);
    const toolchainReceipt = computeToolchainReceipt(input.projectDir, input.toolchainReceipt);
    const mapKey = checkpointMapKey(input.projectId, lockfileHash, toolchainReceipt);
    const existing = this.ledger.checkpoints[mapKey];
    if (existing) return { ...existing };
    const pending = this.inFlightCheckpoints.get(mapKey);
    if (pending) return { ...(await pending) };

    const task = (async (): Promise<SoloSpriteCheckpointKey> => {
      const remoteExisting = await this.api.findCheckpoint?.({ projectId: input.projectId, lockfileHash, toolchainReceipt });
      const created = remoteExisting ?? (await this.api.createCheckpoint({ projectId: input.projectId, lockfileHash, toolchainReceipt, cwd: input.projectDir }));
      const entry: SoloSpriteCheckpointKey = { projectId: input.projectId, lockfileHash, toolchainReceipt, checkpointId: created.id, createdAt: created.createdAt };
      this.ledger.checkpoints[mapKey] = entry;
      this.persistLedger();
      return entry;
    })();
    this.inFlightCheckpoints.set(mapKey, task);
    try { return { ...(await task) }; } finally { this.inFlightCheckpoints.delete(mapKey); }
  }

  async provisionSoloSprite(input: ProvisionSoloSpriteInput): Promise<SoloSpriteRecord> {
    this.bumpEpoch(input.sessionId);
    if (this.controlStartPromise) await this.controlStartPromise;
    return await this.serializeSession(input.sessionId, async () => {
      const existingName = this.ledger.sessionToSprite[input.sessionId];
      const existing = existingName ? this.ledger.sprites[existingName] : undefined;
      if (existing) {
        if (existing.state === "online") return { ...existing };
        if (existing.state === "warm" || existing.state === "cold" || existing.state === "paused" || (existing.state === "held" && existing.checkpoint)) {
          return await this.wakeSpriteUnlocked(existing);
        }
        if (existing.state === "destroyed") throw new Error(`Solo Sprite "${existing.spriteName}" has been destroyed`);
      }

      const spriteName = existing?.spriteName ?? buildSoloSpriteName(input.sessionId);
      const previewPort = input.previewPort ?? this.config.previewPort;
      const admission = await this.serializeAdmission(async () => {
        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();
        await this.prepareAdmission(nowMs, input.estimatedInitialUsd, existing?.state === "forking" ? spriteName : undefined);
        const currentExisting = this.ledger.sprites[spriteName];
        if (currentExisting?.state === "forking") throw new Error(`Solo Sprite "${spriteName}" has unconfirmed cleanup; retry after reconcileOrphans`);
        if (currentExisting?.state === "destroyed") throw new Error(`Solo Sprite "${spriteName}" has been destroyed`);
        const makeRecord = (state: "held" | "forking", holdReason?: string): SoloSpriteRecord => ({
          id: currentExisting?.id ?? input.sessionId, spriteName, sessionId: input.sessionId, threadId: input.threadId,
          projectId: input.projectId, provider: input.provider,
          state: currentExisting ? soloSpriteLifecycle.transition(currentExisting.state, state) : state,
          previewPort, keepAwakeActive: false, idleCostPerHourUsd: 0,
          estimatedActiveSpendUsd: currentExisting?.estimatedActiveSpendUsd ?? 0,
          createdAt: currentExisting?.createdAt ?? nowIso, updatedAt: nowIso, lastActiveAt: currentExisting?.lastActiveAt ?? nowIso,
          ...(holdReason ? { holdReason } : {}),
        });
        const decision = await this.budgetGate.checkAdmission({ projectId: input.projectId, sessionId: input.sessionId, estimatedInitialUsd: input.estimatedInitialUsd });
        if (!decision.allowed) {
          const reason = decision.reason ?? "Solo Sprites admission held by budget gate";
          this.ledger.heldRequests += 1;
          const heldRecord = makeRecord("held", reason);
          this.ledger.sprites[spriteName] = heldRecord;
          this.ledger.sessionToSprite[input.sessionId] = spriteName;
          this.persistLedger();
          return { allowed: false as const, record: heldRecord, reason, status: decision.status };
        }
        const forkingRecord = makeRecord("forking");
        this.ledger.sprites[spriteName] = forkingRecord;
        this.ledger.sessionToSprite[input.sessionId] = spriteName;
        this.ledger.pendingForks[spriteName] = { kind: "fork", spriteName, sessionId: input.sessionId, threadId: input.threadId, projectId: input.projectId, provider: input.provider, startedAt: nowIso };
        this.persistLedger();
        await this.budgetGate.recordActiveState(spriteName, true, 0);
        return { allowed: true as const, record: forkingRecord };
      });

      if (!admission.allowed) {
        this.emitBudgetHold(input.sessionId, input.projectId, admission.reason, admission.status);
        return { ...admission.record };
      }

      const record = admission.record;
      this.activeOperations.add(spriteName);
      let remoteMayExist = false;
      try {
        const checkpoint = await this.getOrCreateCheckpoint({ projectId: input.projectId, projectDir: input.projectDir, toolchainReceipt: input.toolchainReceipt });
        remoteMayExist = true;
        const remote = await this.api.createSprite({
          name: spriteName,
          checkpointId: checkpoint.checkpointId,
          preview: { port: previewPort, auth: "org-private" },
          metadata: { sessionId: input.sessionId, threadId: input.threadId, projectId: input.projectId },
        });
        if (remote.previewAuth && remote.previewAuth !== "org-private") throw new Error(`Refusing non-org-private preview auth "${remote.previewAuth}"`);
        const preview = await this.api.configurePreview(spriteName, { port: previewPort, auth: "org-private" });
        if (preview.auth !== "org-private") throw new Error(`Refusing non-org-private preview auth "${preview.auth}"`);
        const lease = await this.api.acquireKeepAwake(spriteName, { sessionId: input.sessionId });
        this.keepAwakeLeases.set(spriteName, lease);

        const doneIso = new Date(this.now()).toISOString();
        record.state = soloSpriteLifecycle.transition(record.state, "online");
        record.checkpoint = checkpoint;
        record.previewUrl = buildOrgPrivatePreviewUrl(spriteName, remote.orgSlug ?? this.config.orgSlug, preview.previewUrl || remote.previewUrl, this.config.apiBaseUrl);
        record.keepAwakeActive = true; record.updatedAt = doneIso; record.lastActiveAt = doneIso;
        delete record.holdReason; delete this.ledger.pendingForks[spriteName];
        this.persistLedger(); this.notifyRecord(record);
        return { ...record };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const confirmedAbsent = remoteMayExist ? await this.confirmRemoteAbsentOrDestroyed(spriteName) : true;
        if (confirmedAbsent) { await this.settleSpriteInactive(record); this.markDestroyed(record, message); }
        else { record.holdReason = `Remote Sprite cleanup uncertain: ${message}`; record.updatedAt = new Date(this.now()).toISOString(); }
        this.persistLedger();
        throw error;
      } finally { this.activeOperations.delete(spriteName); }
    });
  }

  async acquireKeepAwake(sessionId: string): Promise<SoloSpriteRecord> {
    this.bumpEpoch(sessionId);
    return await this.serializeSession(sessionId, async () => {
      const record = this.requireRecord(sessionId);
      if (record.state === "destroyed") throw new Error(`Solo Sprite "${record.spriteName}" has been destroyed`);
      if (record.state === "online" && record.keepAwakeActive) return { ...record };
      if (record.state === "online") {
        this.keepAwakeLeases.set(record.spriteName, await this.api.acquireKeepAwake(record.spriteName, { sessionId }));
        record.keepAwakeActive = true; record.updatedAt = new Date(this.now()).toISOString();
        this.persistLedger();
        return { ...record };
      }
      return await this.wakeSpriteUnlocked(record);
    });
  }

  async releaseKeepAwake(sessionId: string): Promise<SoloSpriteRecord> {
    const epoch = this.currentEpoch(sessionId);
    return await this.serializeSession(sessionId, async () => {
      if (epoch !== this.currentEpoch(sessionId)) return { ...this.requireRecord(sessionId) };
      const record = this.requireRecord(sessionId);
      if (record.state === "destroyed" || record.state === "warm" || record.state === "cold") return { ...record };
      const nowMs = this.now(), nowIso = new Date(nowMs).toISOString();
      const lease = this.keepAwakeLeases.get(record.spriteName);
      await this.api.releaseKeepAwake(record.spriteName, lease?.leaseId);
      this.keepAwakeLeases.delete(record.spriteName);
      await this.settleSpriteInactive(record, nowMs);
      this.markSlept(record, "warm", nowIso); this.persistLedger(); this.notifyRecord(record);
      if (this.warmToColdAfterMs !== undefined && this.warmToColdAfterMs >= 0) {
        const scheduledEpoch = this.currentEpoch(sessionId);
        const timer = setTimeout(() => {
          this.warmToColdTimers.delete(sessionId.toLowerCase());
          if (!this.closed && scheduledEpoch === this.currentEpoch(sessionId)) void this.sleepSprite(sessionId).catch(() => {});
        }, this.warmToColdAfterMs);
        timer.unref(); this.warmToColdTimers.set(sessionId.toLowerCase(), timer);
      }
      return { ...record };
    });
  }

  async sleepSprite(sessionId: string): Promise<SoloSpriteRecord> {
    const epoch = this.currentEpoch(sessionId);
    return await this.serializeSession(sessionId, async () => {
      if (epoch !== this.currentEpoch(sessionId)) return { ...this.requireRecord(sessionId) };
      const record = this.requireRecord(sessionId);
      if (record.state === "destroyed") throw new Error(`Solo Sprite "${record.spriteName}" has been destroyed`);
      if (record.state === "cold") return { ...record };
      this.clearWarmTimer(sessionId);
      const nowMs = this.now(), nowIso = new Date(nowMs).toISOString();
      if (isSoloSpriteActiveState(record.state) || record.keepAwakeActive) {
        const lease = this.keepAwakeLeases.get(record.spriteName);
        await this.api.releaseKeepAwake(record.spriteName, lease?.leaseId);
        this.keepAwakeLeases.delete(record.spriteName);
      }
      await this.api.sleepSprite(record.spriteName);
      await this.settleSpriteInactive(record, nowMs);
      this.markSlept(record, "cold", nowIso); this.persistLedger(); this.notifyRecord(record);
      return { ...record };
    });
  }

  async wakeSprite(sessionId: string): Promise<SoloSpriteRecord> {
    this.bumpEpoch(sessionId);
    return await this.serializeSession(sessionId, async () => await this.wakeSpriteUnlocked(this.requireRecord(sessionId)));
  }

  private async wakeSpriteUnlocked(record: SoloSpriteRecord): Promise<SoloSpriteRecord> {
    if (record.state === "destroyed") throw new Error(`Solo Sprite "${record.spriteName}" has been destroyed`);
    if (record.state === "online" && record.keepAwakeActive) return { ...record };
    const admission = await this.serializeAdmission(async () => {
      const nowMs = this.now(), nowIso = new Date(nowMs).toISOString();
      await this.prepareAdmission(nowMs, undefined, record.spriteName);
      if (record.state === "destroyed") throw new Error(`Solo Sprite "${record.spriteName}" has been destroyed`);
      if (Object.hasOwn(this.ledger.pendingForks, record.spriteName)) {
        throw new Error(`Solo Sprite "${record.spriteName}" has unconfirmed cleanup; retry after reconcileOrphans`);
      }
      const decision = await this.budgetGate.checkAdmission({ projectId: record.projectId, sessionId: record.sessionId });
      if (!decision.allowed) {
        const reason = decision.reason ?? "Solo Sprites wake held by budget gate";
        this.ledger.heldRequests += 1;
        record.state = soloSpriteLifecycle.transition(record.state, "held");
        record.keepAwakeActive = false; record.holdReason = reason; record.updatedAt = nowIso;
        this.persistLedger();
        return { allowed: false as const, reason, status: decision.status };
      }
      this.ledger.pendingForks[record.spriteName] = { kind: "wake", spriteName: record.spriteName, sessionId: record.sessionId, threadId: record.threadId, projectId: record.projectId, provider: record.provider, startedAt: nowIso };
      this.persistLedger();
      await this.budgetGate.recordActiveState(record.spriteName, true, 0);
      return { allowed: true as const };
    });
    if (!admission.allowed) { this.emitBudgetHold(record.sessionId, record.projectId, admission.reason, admission.status); return { ...record }; }
    this.activeOperations.add(record.spriteName);
    let wakeAttempted = false, wokeRemotely = false;
    try {
      wakeAttempted = true;
      await this.api.wakeSprite(record.spriteName);
      wokeRemotely = true;
      this.keepAwakeLeases.set(record.spriteName, await this.api.acquireKeepAwake(record.spriteName, { sessionId: record.sessionId }));
      const nowIso = new Date(this.now()).toISOString();
      record.state = soloSpriteLifecycle.transition(record.state, "online");
      record.keepAwakeActive = true; record.lastActiveAt = nowIso; record.updatedAt = nowIso;
      delete record.holdReason; delete this.ledger.pendingForks[record.spriteName];
      this.persistLedger(); this.notifyRecord(record);
      return { ...record };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const confirmedInactive = wakeAttempted ? await this.confirmRemoteInactiveAfterWakeFailure(record, wokeRemotely) : true;
      if (confirmedInactive) {
        const pendingWake = this.ledger.pendingForks[record.spriteName];
        delete this.ledger.pendingForks[record.spriteName];
        await this.settleSpriteInactive(record, this.now(), wokeRemotely ? pendingWake?.startedAt : undefined);
      } else {
        record.holdReason = `Remote Sprite wake cleanup uncertain: ${message}`;
        record.updatedAt = new Date(this.now()).toISOString();
      }
      this.persistLedger();
      throw error;
    } finally { this.activeOperations.delete(record.spriteName); }
  }

  async destroySprite(sessionId: string): Promise<SoloSpriteRecord> {
    this.bumpEpoch(sessionId);
    return await this.serializeSession(sessionId, async () => {
      const record = this.requireRecord(sessionId);
      if (record.state === "destroyed") return { ...record };
      const lease = this.keepAwakeLeases.get(record.spriteName);
      if (lease || record.keepAwakeActive) {
        try { await this.api.releaseKeepAwake(record.spriteName, lease?.leaseId); } catch {}
        this.keepAwakeLeases.delete(record.spriteName);
      }
      await this.api.destroySprite(record.spriteName);
      await this.settleSpriteInactive(record, this.now());
      this.markDestroyed(record); this.persistLedger(); this.notifyRecord(record);
      return { ...record };
    });
  }

  async updateExecSessionId(sessionId: string, execSessionId: string): Promise<SoloSpriteRecord> {
    return await this.serializeSession(sessionId, async () => {
      const record = this.requireRecord(sessionId);
      record.execSessionId = execSessionId; record.updatedAt = new Date(this.now()).toISOString();
      this.persistLedger();
      return { ...record };
    });
  }

  async reconcileOrphans(options: ReconcileOrphansOptions = {}): Promise<ReconcileOrphansResult> {
    return await this.serializeAdmission(async () => {
      this.startupPendingReconciled = true;
      const result: ReconcileOrphansResult = { reaped: [], adopted: [], slept: [], errors: [] };
      const handledSprites = new Set<string>();

      for (const [spriteName, pending] of Object.entries({ ...this.ledger.pendingForks })) {
        handledSprites.add(spriteName);
        try {
          const outcome = await this.reconcilePendingEntry(spriteName, pending, options);
          if (outcome === "adopted") result.adopted.push(spriteName);
          else if (outcome === "slept") result.slept.push(spriteName);
          else if (outcome === "reaped") result.reaped.push(spriteName);
        } catch (error) {
          result.errors.push({ spriteName, error: error instanceof Error ? error.message : String(error) });
        }
      }

      for (const record of Object.values(this.ledger.sprites)) {
        if (handledSprites.has(record.spriteName) || this.activeOperations.has(record.spriteName)) continue;
        if (record.state !== "forking" && record.state !== "online" && !isWakingState(record.state)) continue;
        if (options.activeSessionIds?.has(record.sessionId)) continue;
        try {
          const remote = await this.api.getSprite(record.spriteName);
          if (!remote || remote.state === "destroyed" || record.state === "forking" || options.orphanPolicy === "reap") {
            if (remote && remote.state !== "destroyed") await this.api.destroySprite(record.spriteName);
            await this.settleSpriteInactive(record);
            this.markDestroyed(record);
            result.reaped.push(record.spriteName);
          } else {
            await this.settleSpriteElapsed(record, record.spriteName, this.now(), true);
            try { await this.api.releaseKeepAwake(record.spriteName); } catch {}
            await this.api.sleepSprite(record.spriteName);
            await this.budgetGate.recordActiveState(record.spriteName, false, 0);
            this.markSlept(record, "cold", new Date(this.now()).toISOString());
            result.slept.push(record.spriteName);
          }
        } catch (error) {
          result.errors.push({ spriteName: record.spriteName, error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (this.api.listSprites) {
        try {
          for (const remote of await this.api.listSprites({ prefix: "solo-" })) {
            if (handledSprites.has(remote.name) || this.activeOperations.has(remote.name) || remote.state === "destroyed") continue;
            const tracked = this.ledger.sprites[remote.name];
            if (tracked && tracked.state !== "destroyed") continue;
            try {
              await this.api.destroySprite(remote.name);
              result.reaped.push(remote.name);
            } catch (error) {
              result.errors.push({ spriteName: remote.name, error: error instanceof Error ? error.message : String(error) });
            }
          }
        } catch {}
      }

      this.persistLedger();
      return result;
    });
  }

  async reconcileSpend(): Promise<SoloSpriteBudgetStatus> {
    return await this.serializeAdmission(async () => { await this.reconcileAllActiveSpend(); return await this.budgetGate.status(); });
  }
  async getBudgetStatus(): Promise<SoloSpriteBudgetStatus> { return await this.reconcileSpend(); }
  getRecord(sessionId: string): SoloSpriteRecord | undefined {
    const spriteName = this.ledger.sessionToSprite[sessionId];
    const record = spriteName ? this.ledger.sprites[spriteName] : undefined;
    return record ? { ...record } : undefined;
  }
  getRecordBySpriteName(spriteName: string): SoloSpriteRecord | undefined {
    const record = this.ledger.sprites[spriteName];
    return record ? { ...record } : undefined;
  }
  listRecords(): SoloSpriteRecord[] { return Object.values(this.ledger.sprites).map(record => ({ ...record })); }
  toExecutionState(record: SoloSpriteRecord): ExecutionState { return toExecutionState(record); }
  private requireRecord(sessionId: string): SoloSpriteRecord {
    const record = this.ledger.sprites[this.ledger.sessionToSprite[sessionId] ?? ""];
    if (!record) throw new Error(`No Solo Sprite record found for session "${sessionId}"`);
    return record;
  }
}
