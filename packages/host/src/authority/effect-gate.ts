import { randomUUID } from "node:crypto";
import { TeamError } from "../team-workspace.js";
import {
  AUTHORITY_TRACER_MACHINE,
  AuthorityFenceError,
  NOOP_TRACER,
  compareScopeLockOrder,
  scopeKeyString,
  type AuthorityStamp,
  type ConformanceTracer,
  type ScopeKey,
  type StampCheckResult,
  type VerifyStampOptions,
} from "./types.js";

export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

interface GateWaiter {
  kind: "read" | "write";
  resolve: (granted: boolean) => void;
  cancelled: boolean;
}

interface ActivePermitEntry {
  id: string;
  controller: AbortController;
}

interface GateSlot {
  readonly key: string;
  activeReaders: number;
  writerActive: boolean;
  drainingCount: number;
  waiters: GateWaiter[];
  activePermits: Set<ActivePermitEntry>;
}

export interface EffectPermit {
  readonly id: string;
  readonly stamp: AuthorityStamp;
  readonly signal: AbortSignal;
  readonly deadlineMs?: number;
  assertLive(): void;
  release(): void;
}

export type AcquireEffectResult =
  | { ok: true; permit: EffectPermit }
  | {
      ok: false;
      code:
        | "authority-draining"
        | "effect-expired"
        | "authority-retired"
        | "authority-unavailable"
        | "halt-active"
        | "authority-rollback-detected";
      retryable: boolean;
      reason: string;
    };

export interface AcquireEffectOptions extends VerifyStampOptions {
  deadlineMs?: number;
  effectId?: string;
}

export interface DrainOptions {
  drainTimeoutMs?: number;
  onDrainStart?: () => void | Promise<void>;
  teardown?: (info: {
    timedOut: boolean;
    remainingEffectIds: string[];
    quiescedScopes: ScopeKey[];
    unquiescedScopes: ScopeKey[];
  }) => void | Promise<void>;
}

export type FenceDrainResult =
  | { fenced: true }
  | { fenced: false; authorityFence: "uncertain"; remainingEffectIds: string[] };

export interface ExclusiveBarrierOptions<T> {
  drainTimeoutMs?: number;
  mutate: () => T | Promise<T>;
  teardown?: () => void | Promise<void>;
}

export interface EffectGateOptions {
  clock?: () => number;
  tracer?: ConformanceTracer;
  scheduleTimeout?: (fn: () => void, ms: number) => () => void;
}

function defaultScheduleTimeout(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

function canonicalScopes(scopes: readonly ScopeKey[]): ScopeKey[] {
  const unique = new Map<string, ScopeKey>();
  for (const scope of scopes) {
    const key = scopeKeyString(scope);
    if (!unique.has(key)) unique.set(key, scope);
  }
  return [...unique.values()].sort(compareScopeLockOrder);
}

function stampScopes(stamp: AuthorityStamp): ScopeKey[] {
  const scopes: ScopeKey[] = [{ kind: "host-halt", scopeId: "host" }];
  for (const ref of stamp.scopes) {
    scopes.push({ kind: ref.kind, scopeId: ref.scopeId });
  }
  return canonicalScopes(scopes);
}

export class EffectGate {
  private readonly slots = new Map<string, GateSlot>();
  private readonly clock: () => number;
  private readonly tracer: ConformanceTracer;
  private readonly scheduleTimeout: (fn: () => void, ms: number) => () => void;

  constructor(options: EffectGateOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout;
  }

  private slotFor(scope: ScopeKey): GateSlot {
    const key = scopeKeyString(scope);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = {
        key,
        activeReaders: 0,
        writerActive: false,
        drainingCount: 0,
        waiters: [],
        activePermits: new Set(),
      };
      this.slots.set(key, slot);
    }
    return slot;
  }

  private cleanupSlot(slot: GateSlot): void {
    if (
      slot.activeReaders === 0
      && !slot.writerActive
      && slot.drainingCount === 0
      && slot.waiters.length === 0
      && slot.activePermits.size === 0
    ) {
      this.slots.delete(slot.key);
    }
  }

  private dropCancelledHead(slot: GateSlot): void {
    while (slot.waiters.length > 0 && slot.waiters[0]!.cancelled) {
      slot.waiters.shift();
    }
  }

  private wakeNext(slot: GateSlot): void {
    for (;;) {
      this.dropCancelledHead(slot);
      const head = slot.waiters[0];
      if (!head) {
        this.cleanupSlot(slot);
        return;
      }
      if (head.kind === "read") {
        if (slot.drainingCount > 0) {
          slot.waiters.shift();
          head.resolve(false);
          continue;
        }
        if (slot.writerActive) return;
        slot.waiters.shift();
        slot.activeReaders += 1;
        head.resolve(true);
        continue;
      }
      if (slot.writerActive || slot.activeReaders > 0) return;
      slot.waiters.shift();
      slot.writerActive = true;
      head.resolve(true);
      return;
    }
  }

  private wakeQueuedReadersForDrain(slot: GateSlot): void {
    const remaining: GateWaiter[] = [];
    for (const waiter of slot.waiters) {
      if (waiter.cancelled) continue;
      if (waiter.kind === "read") {
        waiter.resolve(false);
      } else {
        remaining.push(waiter);
      }
    }
    slot.waiters = remaining;
  }

  private acquireReadSlot(slot: GateSlot): Promise<boolean> {
    if (slot.drainingCount > 0) return Promise.resolve(false);
    this.dropCancelledHead(slot);
    if (!slot.writerActive && slot.waiters.length === 0) {
      slot.activeReaders += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      const waiter: GateWaiter = {
        kind: "read",
        cancelled: false,
        resolve: granted => resolve(granted),
      };
      slot.waiters.push(waiter);
    });
  }

  private releaseReadSlot(slot: GateSlot): void {
    slot.activeReaders = Math.max(0, slot.activeReaders - 1);
    this.wakeNext(slot);
  }

  private acquireWriteSlot(slot: GateSlot, abortSignal: AbortSignal): Promise<boolean> {
    if (abortSignal.aborted) return Promise.resolve(false);
    this.dropCancelledHead(slot);
    if (!slot.writerActive && slot.activeReaders === 0 && slot.waiters.length === 0) {
      slot.writerActive = true;
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      const waiter: GateWaiter = {
        kind: "write",
        cancelled: false,
        resolve: granted => {
          abortSignal.removeEventListener("abort", onAbort);
          if (!granted || waiter.cancelled) {
            if (granted) {
              slot.writerActive = false;
              this.wakeNext(slot);
            }
            resolve(false);
            return;
          }
          resolve(true);
        },
      };
      const onAbort = () => {
        if (waiter.cancelled) return;
        waiter.cancelled = true;
        this.wakeNext(slot);
        resolve(false);
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      slot.waiters.push(waiter);
    });
  }

  private releaseWriteSlot(slot: GateSlot): void {
    slot.writerActive = false;
    this.wakeNext(slot);
  }

  activeEffectCount(scope?: ScopeKey): number {
    if (scope) {
      const slot = this.slots.get(scopeKeyString(scope));
      return slot ? slot.activeReaders : 0;
    }
    let total = 0;
    for (const slot of this.slots.values()) total += slot.activeReaders;
    return total;
  }

  isDraining(scope: ScopeKey): boolean {
    const slot = this.slots.get(scopeKeyString(scope));
    return slot ? slot.drainingCount > 0 : false;
  }

  hasActivePermits(scope: ScopeKey): boolean {
    const slot = this.slots.get(scopeKeyString(scope));
    return slot ? slot.activePermits.size > 0 || slot.activeReaders > 0 : false;
  }

  hasActivePermitsForScopes(scopes: readonly ScopeKey[]): boolean {
    for (const scope of scopes) {
      if (this.hasActivePermits(scope)) return true;
    }
    return false;
  }

  hasActivePermitsForStamp(stamp: AuthorityStamp): boolean {
    return this.hasActivePermitsForScopes(stampScopes(stamp));
  }

  private rejectDraining(
    effectId: string,
    slotKey: string,
    reason: string,
    stamp: AuthorityStamp,
    verify: (stamp: AuthorityStamp, options?: VerifyStampOptions) => StampCheckResult,
    options: AcquireEffectOptions,
  ): AcquireEffectResult {
    const verdict = verify(stamp, { allowHalted: options.allowHalted });
    if (!verdict.ok) {
      if (this.tracer.enabled) {
        this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.rejected", {
          code: verdict.code,
          ...(verdict.scope ? { scope: scopeKeyString(verdict.scope) } : {}),
        });
      }
      return {
        ok: false,
        code: verdict.code,
        retryable: verdict.retryable,
        reason: verdict.reason,
      };
    }
    if (this.tracer.enabled) {
      this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.rejected", {
        code: "authority-draining",
        scope: slotKey,
      });
    }
    return {
      ok: false,
      code: "authority-draining",
      retryable: true,
      reason,
    };
  }

  tryAcquireEffectSync(
    stamp: AuthorityStamp,
    verify: (stamp: AuthorityStamp, options?: VerifyStampOptions) => StampCheckResult,
    options: AcquireEffectOptions = {},
  ): AcquireEffectResult {
    const effectId = options.effectId ?? randomUUID();
    const scopes = stampScopes(stamp);
    const deadlineMs = options.deadlineMs;

    if (deadlineMs !== undefined && this.clock() >= deadlineMs) {
      return { ok: false, code: "effect-expired", retryable: false, reason: "The effect deadline expired before admission." };
    }

    const acquired: GateSlot[] = [];
    const releaseAll = () => {
      for (let i = acquired.length - 1; i >= 0; i -= 1) this.releaseReadSlot(acquired[i]!);
      acquired.length = 0;
    };

    let transferred = false;
    try {
      for (const scope of scopes) {
        const slot = this.slotFor(scope);
        if (slot.drainingCount > 0 || slot.writerActive || slot.waiters.length > 0) {
          releaseAll();
          return this.rejectDraining(
            effectId,
            slot.key,
            `Authority scope ${slot.key} is draining or contended.`,
            stamp,
            verify,
            options,
          );
        }
        slot.activeReaders += 1;
        acquired.push(slot);
      }

      const verdict = verify(stamp, { allowHalted: options.allowHalted });
      if (!verdict.ok) {
        return { ok: false, code: verdict.code, retryable: verdict.retryable, reason: verdict.reason };
      }

      const controller = new AbortController();
      const permitEntry: ActivePermitEntry = { id: effectId, controller };
      for (const slot of acquired) slot.activePermits.add(permitEntry);
      let released = false;
      const heldSlots = [...acquired];
      const clock = this.clock;
      const permit: EffectPermit = {
        id: effectId,
        stamp,
        signal: controller.signal,
        ...(deadlineMs !== undefined ? { deadlineMs } : {}),
        assertLive: () => {
          if (released || controller.signal.aborted) {
            throw new AuthorityFenceError("authority-retired", "The authority permit was revoked before effect completion.");
          }
          if (deadlineMs !== undefined && clock() >= deadlineMs) {
            throw new AuthorityFenceError("effect-expired", "The authority permit deadline expired.");
          }
        },
        release: () => {
          if (released) return;
          released = true;
          for (let i = heldSlots.length - 1; i >= 0; i -= 1) {
            const slot = heldSlots[i]!;
            slot.activePermits.delete(permitEntry);
            this.releaseReadSlot(slot);
          }
        },
      };
      transferred = true;
      return { ok: true, permit };
    } finally {
      if (!transferred) releaseAll();
    }
  }

  async acquireEffect(
    stamp: AuthorityStamp,
    verify: (stamp: AuthorityStamp, options?: VerifyStampOptions) => StampCheckResult,
    options: AcquireEffectOptions = {},
  ): Promise<AcquireEffectResult> {
    const effectId = options.effectId ?? randomUUID();
    const scopes = stampScopes(stamp);
    const deadlineMs = options.deadlineMs;

    if (deadlineMs !== undefined && this.clock() >= deadlineMs) {
      if (this.tracer.enabled) {
        this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.rejected", { code: "effect-expired" });
      }
      return {
        ok: false,
        code: "effect-expired",
        retryable: false,
        reason: "The effect deadline expired before admission.",
      };
    }

    for (const scope of scopes) {
      const existing = this.slots.get(scopeKeyString(scope));
      if (existing && existing.drainingCount > 0) {
        return this.rejectDraining(
          effectId,
          existing.key,
          `Authority scope ${existing.key} is actively draining.`,
          stamp,
          verify,
          options,
        );
      }
    }

    const acquired: GateSlot[] = [];
    const releaseAll = () => {
      for (let i = acquired.length - 1; i >= 0; i -= 1) {
        this.releaseReadSlot(acquired[i]!);
      }
      acquired.length = 0;
    };

    let transferred = false;
    try {
      for (const scope of scopes) {
        const slot = this.slotFor(scope);
        const entered = await this.acquireReadSlot(slot);
        if (!entered) {
          releaseAll();
          return this.rejectDraining(
            effectId,
            slot.key,
            `Authority scope ${slot.key} entered drain before effect admission.`,
            stamp,
            verify,
            options,
          );
        }
        acquired.push(slot);
      }

      for (const slot of acquired) {
        if (slot.drainingCount > 0) {
          releaseAll();
          return this.rejectDraining(
            effectId,
            slot.key,
            `Authority scope ${slot.key} is actively draining.`,
            stamp,
            verify,
            options,
          );
        }
      }

      if (deadlineMs !== undefined && this.clock() >= deadlineMs) {
        if (this.tracer.enabled) {
          this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.rejected", { code: "effect-expired" });
        }
        return {
          ok: false,
          code: "effect-expired",
          retryable: false,
          reason: "The effect deadline expired while acquiring read permits.",
        };
      }

      const verdict = verify(stamp, { allowHalted: options.allowHalted });
      if (!verdict.ok) {
        if (this.tracer.enabled) {
          this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.rejected", {
            code: verdict.code,
            ...(verdict.scope ? { scope: scopeKeyString(verdict.scope) } : {}),
          });
        }
        return {
          ok: false,
          code: verdict.code,
          retryable: verdict.retryable,
          reason: verdict.reason,
        };
      }

      const controller = new AbortController();
      const permitEntry: ActivePermitEntry = { id: effectId, controller };
      for (const slot of acquired) {
        slot.activePermits.add(permitEntry);
      }

      let released = false;
      const heldSlots = [...acquired];
      const clock = this.clock;
      const permit: EffectPermit = {
        id: effectId,
        stamp,
        signal: controller.signal,
        ...(deadlineMs !== undefined ? { deadlineMs } : {}),
        assertLive: () => {
          if (released || controller.signal.aborted) {
            throw new AuthorityFenceError("authority-retired", "The authority permit was revoked before effect completion.");
          }
          if (deadlineMs !== undefined && clock() >= deadlineMs) {
            throw new AuthorityFenceError("effect-expired", "The authority permit deadline expired.");
          }
        },
        release: () => {
          if (released) return;
          released = true;
          for (let i = heldSlots.length - 1; i >= 0; i -= 1) {
            const slot = heldSlots[i]!;
            slot.activePermits.delete(permitEntry);
            this.releaseReadSlot(slot);
          }
        },
      };

      transferred = true;
      if (this.tracer.enabled) {
        this.tracer.record(AUTHORITY_TRACER_MACHINE, effectId, "effect.admitted", {
          scopeCount: heldSlots.length,
        });
      }
      return { ok: true, permit };
    } finally {
      if (!transferred) releaseAll();
    }
  }

  fenceAfterDurableCommit(scopes: readonly ScopeKey[], options: DrainOptions = {}): Promise<FenceDrainResult> {
    const ordered = canonicalScopes(scopes);
    if (ordered.length === 0) {
      return Promise.resolve({ fenced: true });
    }
    const targetSlots = ordered.map(scope => this.slotFor(scope));
    for (const slot of targetSlots) {
      slot.drainingCount += 1;
      for (const entry of slot.activePermits) {
        entry.controller.abort("authority-draining");
      }
      this.wakeQueuedReadersForDrain(slot);
    }
    if (this.tracer.enabled) {
      this.tracer.record(AUTHORITY_TRACER_MACHINE, targetSlots[0]!.key, "gate.drain_started", {
        scopes: targetSlots.map(slot => slot.key),
      });
    }

    const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    return this.finishDrain(ordered, targetSlots, drainTimeoutMs, options);
  }

  private async runBoundedCallback(fn: (() => void | Promise<void>) | undefined, timeoutMs: number): Promise<boolean> {
    if (!fn) return true;
    let cancelTimer: (() => void) | undefined;
    try {
      const work = Promise.resolve().then(() => fn()).then(() => true, () => false);
      const timer = new Promise<boolean>(resolve => {
        cancelTimer = this.scheduleTimeout(() => resolve(false), Math.max(1, timeoutMs));
      });
      return await Promise.race([work, timer]);
    } finally {
      cancelTimer?.();
    }
  }

  private async finishDrain(
    ordered: readonly ScopeKey[],
    targetSlots: GateSlot[],
    drainTimeoutMs: number,
    options: DrainOptions,
  ): Promise<FenceDrainResult> {
    const startMs = this.clock();
    const externalStart = options.onDrainStart
      ? this.runBoundedCallback(options.onDrainStart, drainTimeoutMs)
      : Promise.resolve(true);
    const timeoutController = new AbortController();
    const cancelTimer = this.scheduleTimeout(() => timeoutController.abort("drain-timeout"), drainTimeoutMs);
    const acquiredWrites: GateSlot[] = [];
    let timedOut = false;

    try {
      for (const slot of targetSlots) {
        const got = await this.acquireWriteSlot(slot, timeoutController.signal);
        if (!got) {
          timedOut = true;
          break;
        }
        acquiredWrites.push(slot);
      }
    } finally {
      cancelTimer();
    }

    const startOk = await externalStart;
    if (!startOk) timedOut = true;
    const elapsedMs = Math.max(0, this.clock() - startMs);
    const remainingBudget = Math.max(50, drainTimeoutMs - elapsedMs);

    if (!timedOut) {
      let teardownOk = true;
      try {
        teardownOk = await this.runBoundedCallback(
          options.teardown
            ? () => options.teardown!({
                timedOut: false,
                remainingEffectIds: [],
                quiescedScopes: [...ordered],
                unquiescedScopes: [],
              })
            : undefined,
          remainingBudget,
        );
      } finally {
        for (let i = targetSlots.length - 1; i >= 0; i -= 1) {
          targetSlots[i]!.drainingCount = Math.max(0, targetSlots[i]!.drainingCount - 1);
        }
        for (let i = acquiredWrites.length - 1; i >= 0; i -= 1) {
          this.releaseWriteSlot(acquiredWrites[i]!);
        }
        for (const slot of targetSlots) this.wakeNext(slot);
      }
      if (!teardownOk) {
        return { fenced: false, authorityFence: "uncertain", remainingEffectIds: [] };
      }
      if (this.tracer.enabled) {
        this.tracer.record(AUTHORITY_TRACER_MACHINE, targetSlots[0]!.key, "gate.drain_settled", {
          scopes: targetSlots.map(slot => slot.key),
        });
      }
      return { fenced: true };
    }

    const remainingIds = new Set<string>();
    const quiescedScopes: ScopeKey[] = [];
    const unquiescedScopes: ScopeKey[] = [];
    for (let i = 0; i < targetSlots.length; i += 1) {
      const slot = targetSlots[i]!;
      const scope = ordered[i]!;
      if (slot.activePermits.size === 0 && slot.activeReaders === 0) {
        quiescedScopes.push(scope);
      } else {
        unquiescedScopes.push(scope);
        for (const entry of slot.activePermits) remainingIds.add(entry.id);
      }
    }
    const remainingEffectIds = [...remainingIds].sort();

    for (let i = targetSlots.length - 1; i >= 0; i -= 1) {
      targetSlots[i]!.drainingCount = Math.max(0, targetSlots[i]!.drainingCount - 1);
    }
    for (let i = acquiredWrites.length - 1; i >= 0; i -= 1) {
      this.releaseWriteSlot(acquiredWrites[i]!);
    }
    for (const slot of targetSlots) this.wakeNext(slot);

    if (options.teardown) {
      await this.runBoundedCallback(
        () => options.teardown!({
          timedOut: true,
          remainingEffectIds,
          quiescedScopes,
          unquiescedScopes,
        }),
        remainingBudget,
      );
    }
    if (this.tracer.enabled) {
      this.tracer.record(AUTHORITY_TRACER_MACHINE, targetSlots[0]!.key, "gate.drain_timeout", {
        scopes: targetSlots.map(slot => slot.key),
        remainingEffectIds,
      });
    }
    return { fenced: false, authorityFence: "uncertain", remainingEffectIds };
  }

  async withExclusiveBarrier<T>(scopes: readonly ScopeKey[], options: ExclusiveBarrierOptions<T>): Promise<T> {
    const ordered = canonicalScopes(scopes);
    if (ordered.length === 0) return await options.mutate();

    const targetSlots = ordered.map(scope => this.slotFor(scope));
    for (const slot of targetSlots) {
      slot.drainingCount += 1;
      for (const entry of slot.activePermits) {
        entry.controller.abort("authority-draining");
      }
      this.wakeQueuedReadersForDrain(slot);
    }

    const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const cancelTimer = this.scheduleTimeout(() => timeoutController.abort("drain-timeout"), drainTimeoutMs);
    const acquiredWrites: GateSlot[] = [];
    let timedOut = false;

    try {
      for (const slot of targetSlots) {
        const got = await this.acquireWriteSlot(slot, timeoutController.signal);
        if (!got) {
          timedOut = true;
          break;
        }
        acquiredWrites.push(slot);
      }
    } finally {
      cancelTimer();
    }

    if (timedOut) {
      for (let i = acquiredWrites.length - 1; i >= 0; i -= 1) {
        this.releaseWriteSlot(acquiredWrites[i]!);
      }
      for (let i = targetSlots.length - 1; i >= 0; i -= 1) {
        targetSlots[i]!.drainingCount = Math.max(0, targetSlots[i]!.drainingCount - 1);
      }
      for (const slot of targetSlots) this.wakeNext(slot);
      throw new TeamError(409, "project-busy", "An operation for this project is still settling. Retry after it finishes.");
    }

    try {
      const value = await options.mutate();
      if (options.teardown) await options.teardown();
      return value;
    } finally {
      for (let i = targetSlots.length - 1; i >= 0; i -= 1) {
        targetSlots[i]!.drainingCount = Math.max(0, targetSlots[i]!.drainingCount - 1);
      }
      for (let i = acquiredWrites.length - 1; i >= 0; i -= 1) {
        this.releaseWriteSlot(acquiredWrites[i]!);
      }
      for (const slot of targetSlots) this.wakeNext(slot);
    }
  }
}
