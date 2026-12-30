import { randomUUID } from "node:crypto";
import type { EvidenceStore } from "./store.js";
import type { EvidenceModule, EvidenceTx } from "./types.js";
import {
  activeEffectCount,
  canonicalDbKey,
  EFFECT_MAX_DUE_SCAN_ROWS,
  EFFECT_MAX_SKIPPED_SCOPES,
  EFFECT_OUTBOX_MODULE,
  EFFECT_OUTBOX_SCHEMA,
  EFFECT_SCANS_PER_TICK,
  EFFECT_SCOPES_PER_TICK,
  EffectTelemetryCollector,
  emptyEffectTickReport,
  getActiveEffect,
  getPendingSettlement,
  isEffectFenced,
  MIN_EFFECT_DEFER_MS,
  NOOP_EFFECT_TRACER,
  pendingSettlementCount,
  registerActiveEffect,
  registerPendingSettlement,
  effectLeaseMarginMs,
  retryDelayMs,
  validateEffectItem,
  validateEffectPolicy,
  type ClaimedDurableEffect,
  type DurableEffectOutbox,
  type EffectAuthorityStamp,
  type EffectConformanceTracer,
  type EffectGateCheck,
  type EffectGatePermit,
  type EffectHandler,
  type EffectHandlerOutcome,
  type EffectPolicy,
  type EffectTelemetrySnapshot,
  type EffectTerminalCounterOutcome,
  type EffectTickReport,
  type EffectWorkerHandle,
  type EffectWorkerOptions,
  type NewDurableEffect,
  type SealedIntentStatus,
  type SyncedSealedIntent,
} from "./effect-outbox-types.js";

export * from "./effect-outbox-types.js";

type SealedEffectPayload<TPayload extends Record<string, unknown> = Record<string, unknown>> = {
  readonly dedupKey: string;
  readonly payload: TPayload;
  readonly authority?: EffectAuthorityStamp;
  readonly lastError?: string;
};

type DueRow = {
  effect_id: string;
  scope_key: string;
  state: "due" | "claimed";
  attempt: number;
  max_attempts: number;
  created_at_ms: number;
  due_at_ms: number;
  lease_until_ms: number | null;
  authority_gen: number;
  encrypted_payload: string;
};

class EffectWorker<TPayload extends Record<string, unknown>> implements EffectWorkerHandle {
  private readonly store: EvidenceStore;
  private readonly dbKey: string;
  private readonly policy: EffectPolicy;
  private readonly handler: EffectHandler<TPayload>;
  private readonly telemetry: EffectTelemetryCollector;
  private readonly tracer: EffectConformanceTracer;
  private readonly gate?: EffectGateCheck;
  private readonly now: () => number;
  private readonly skippedScopes = new Map<string, number>();
  private readonly activeAbort = new Set<AbortController>();
  private readonly activeExecutions = new Set<Promise<void>>();
  private readonly pendingFinishes: Array<{
    readonly item: ClaimedDurableEffect<TPayload>;
    readonly action: EffectHandlerOutcome | { readonly kind: "release" };
    readonly releasePending: () => void;
  }> = [];
  private readonly closeAbort = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<EffectTickReport>;
  private wakePending = false;
  private closed = false;
  private lastPruneAt = 0;
  private dbBackoffMs = 0;

  constructor(
    store: EvidenceStore,
    policy: EffectPolicy,
    handler: EffectHandler<TPayload>,
    telemetry: EffectTelemetryCollector,
    options: EffectWorkerOptions = {},
  ) {
    validateEffectPolicy(policy);
    this.store = store;
    this.dbKey = canonicalDbKey(store.path);
    this.policy = policy;
    this.handler = handler;
    this.telemetry = telemetry;
    this.tracer = options.tracer ?? NOOP_EFFECT_TRACER;
    this.gate = options.gate;
    this.now = options.now ?? (() => Date.now());
    if (options.autoStart !== false) this.schedule(this.policy.pollIntervalMs);
  }

  wake(): void {
    if (this.closed) return;
    if (this.inFlight) {
      this.wakePending = true;
      return;
    }
    this.schedule(0);
  }

  async tick(): Promise<EffectTickReport> {
    if (this.closed) return emptyEffectTickReport();
    if (this.inFlight) return this.inFlight;
    const run = this.runTick().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
      if (!this.closed && this.wakePending) {
        this.wakePending = false;
        this.schedule(0);
      }
    });
    this.inFlight = run;
    return run;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeAbort.abort();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.activeAbort) controller.abort();
    this.activeAbort.clear();
    if (this.inFlight) await this.inFlight.catch(() => {});
    if (this.activeExecutions.size > 0) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...this.activeExecutions]),
          new Promise<void>(resolve => { grace = setTimeout(resolve, 150); }),
        ]);
      } finally {
        if (grace) clearTimeout(grace);
      }
    }
    if (this.pendingFinishes.length > 0) {
      try { this.drainPendingFinishes(); } catch {}
      while (this.pendingFinishes.length > 0) {
        this.pendingFinishes.shift()!.releasePending();
      }
    }
  }

  private schedule(delayMs: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.closed) return;
      void this.tick().then(report => {
        if (this.closed) return;
        const nextDelay = report.more ? 0 : Math.max(this.policy.pollIntervalMs, this.dbBackoffMs);
        this.schedule(nextDelay);
      }).catch(() => {
        if (!this.closed) this.schedule(Math.max(this.policy.pollIntervalMs, this.dbBackoffMs));
      });
    }, Math.max(0, delayMs));
    this.timer.unref();
  }

  private pruneSkipped(nowMs: number): void {
    for (const [scope, until] of this.skippedScopes) {
      if (until <= nowMs) this.skippedScopes.delete(scope);
    }
  }

  private skipScope(scopeKey: string, nowMs: number): void {
    const duration = Math.max(this.policy.refusedSkipMs, this.policy.pollIntervalMs * 2);
    if (!this.skippedScopes.has(scopeKey) && this.skippedScopes.size >= EFFECT_MAX_SKIPPED_SCOPES) {
      const oldest = this.skippedScopes.keys().next().value;
      if (oldest !== undefined) this.skippedScopes.delete(oldest);
    }
    this.skippedScopes.set(scopeKey, nowMs + duration);
  }

  private dueScopes(nowMs: number): { scopes: string[]; hasMoreRows: boolean } {
    this.pruneSkipped(nowMs);
    const skipped = [...this.skippedScopes.keys()];
    const exclusionSql = skipped.length > 0
      ? ` AND scope_key NOT IN (${skipped.map(() => "?").join(", ")})`
      : "";
    const rows = this.store.read(db => db.all<{ scope_key: string; ready_at: number; scanned: number }>(
      "SELECT scope_key, MIN(ready_at) AS ready_at, COUNT(*) AS scanned FROM ("
      + "SELECT scope_key, ready_at FROM ("
      + "SELECT scope_key, due_at_ms AS ready_at FROM durable_effects "
      + "WHERE kind=? AND state='due' AND due_at_ms<=?"
      + exclusionSql
      + " ORDER BY due_at_ms ASC LIMIT ?"
      + ") UNION ALL "
      + "SELECT scope_key, ready_at FROM ("
      + "SELECT scope_key, lease_until_ms AS ready_at FROM durable_effects "
      + "WHERE kind=? AND state='claimed' AND lease_until_ms<=?"
      + exclusionSql
      + " ORDER BY lease_until_ms ASC LIMIT ?"
      + ") ORDER BY ready_at ASC LIMIT ?"
      + ") GROUP BY scope_key ORDER BY ready_at ASC LIMIT ?",
      this.policy.kind,
      nowMs,
      ...skipped,
      EFFECT_MAX_DUE_SCAN_ROWS,
      this.policy.kind,
      nowMs,
      ...skipped,
      EFFECT_MAX_DUE_SCAN_ROWS,
      EFFECT_MAX_DUE_SCAN_ROWS,
      EFFECT_SCOPES_PER_TICK + 1,
    ));
    const totalScanned = rows.reduce((sum, row) => sum + row.scanned, 0);
    return {
      scopes: rows.slice(0, EFFECT_SCOPES_PER_TICK).map(row => row.scope_key),
      hasMoreRows: rows.length > EFFECT_SCOPES_PER_TICK || totalScanned >= EFFECT_MAX_DUE_SCAN_ROWS,
    };
  }

  private claimForScopes(
    scopes: readonly string[],
    budget: number,
    nowMs: number,
  ): {
    claimed: ClaimedDurableEffect<TPayload>[];
    expiredCount: number;
    exhaustedCount: number;
    hasMoreInScopes: boolean;
  } {
    const claimed: ClaimedDurableEffect<TPayload>[] = [];
    let expiredCount = 0;
    let exhaustedCount = 0;
    let hasMoreInScopes = false;
    if (scopes.length === 0 || budget <= 0) return { claimed, expiredCount, exhaustedCount, hasMoreInScopes };

    const marginMs = effectLeaseMarginMs(this.policy.leaseMs);
    const fencedCount = activeEffectCount(this.dbKey) + pendingSettlementCount(this.dbKey);
    this.store.write(tx => {
      let remaining = budget;
      for (let i = 0; i < scopes.length && remaining > 0; i++) {
        const scopeKey = scopes[i]!;
        const leftScopes = scopes.length - i;
        const share = Math.max(1, Math.floor(remaining / leftScopes));
        const rows = tx.all<DueRow>(
          "SELECT effect_id, scope_key, state, attempt, max_attempts, created_at_ms, due_at_ms, lease_until_ms, authority_gen, encrypted_payload "
          + "FROM durable_effects "
          + "WHERE kind=? AND scope_key=? AND ((state='due' AND due_at_ms<=?) OR (state='claimed' AND lease_until_ms<=?)) "
          + "ORDER BY CASE WHEN state='due' THEN due_at_ms ELSE lease_until_ms END ASC LIMIT ?",
          this.policy.kind,
          scopeKey,
          nowMs,
          nowMs,
          share + fencedCount + 1,
        );
        let takenInScope = 0;
        for (const row of rows) {
          const pendingFence = getPendingSettlement(this.dbKey, row.effect_id);
          if (pendingFence) {
            pendingFence.waiters.add(() => this.wake());
            continue;
          }
          const activeFence = getActiveEffect(this.dbKey, row.effect_id);
          if (activeFence) {
            activeFence.controller.abort();
            activeFence.waiters.add(() => this.wake());
            if (row.state === "claimed") {
              expiredCount += 1;
              const nextAttempt = row.attempt + 1;
              if (this.tracer.enabled) {
                this.tracer.record("durable-effects", row.effect_id, "lease-expired", {
                  kind: this.policy.kind,
                  scopeKey: row.scope_key,
                  attempt: nextAttempt,
                });
              }
              if (nextAttempt >= row.max_attempts) {
                tx.run(
                  "UPDATE durable_effects SET state='exhausted', attempt=?, lease_token=NULL, lease_until_ms=NULL, finished_at_ms=? "
                  + "WHERE effect_id=? AND state='claimed'",
                  nextAttempt,
                  nowMs,
                  row.effect_id,
                );
                exhaustedCount += 1;
                takenInScope += 1;
                remaining -= 1;
                if (this.tracer.enabled) {
                  this.tracer.record("durable-effects", row.effect_id, "exhausted-on-expiry", {
                    kind: this.policy.kind,
                    attempt: nextAttempt,
                  });
                }
              } else {
                tx.run(
                  "UPDATE durable_effects SET state='due', attempt=?, due_at_ms=?, lease_token=NULL, lease_until_ms=NULL "
                  + "WHERE effect_id=? AND state='claimed'",
                  nextAttempt,
                  nowMs,
                  row.effect_id,
                );
              }
            }
            continue;
          }
          if (takenInScope >= share || remaining <= 0) {
            hasMoreInScopes = true;
            break;
          }
          let attempt = row.attempt;
          if (row.state === "claimed") {
            expiredCount += 1;
            attempt += 1;
            if (this.tracer.enabled) {
              this.tracer.record("durable-effects", row.effect_id, "lease-expired", {
                kind: this.policy.kind,
                scopeKey: row.scope_key,
                attempt,
              });
            }
            if (attempt >= row.max_attempts) {
              tx.run(
                "UPDATE durable_effects SET state='exhausted', attempt=?, lease_token=NULL, lease_until_ms=NULL, finished_at_ms=? "
                + "WHERE effect_id=? AND state='claimed'",
                attempt,
                nowMs,
                row.effect_id,
              );
              exhaustedCount += 1;
              takenInScope += 1;
              remaining -= 1;
              if (this.tracer.enabled) {
                this.tracer.record("durable-effects", row.effect_id, "exhausted-on-expiry", {
                  kind: this.policy.kind,
                  attempt,
                });
              }
              continue;
            }
          }
          const leaseToken = randomUUID();
          const leaseUntilMs = nowMs + this.policy.leaseMs;
          const deadlineMs = leaseUntilMs - marginMs;
          const updated = tx.run(
            "UPDATE durable_effects SET state='claimed', attempt=?, lease_token=?, lease_until_ms=? "
            + "WHERE effect_id=? AND state=?",
            attempt,
            leaseToken,
            leaseUntilMs,
            row.effect_id,
            row.state,
          );
          if (updated.changes !== 1) continue;
          const sealed = tx.open<SealedEffectPayload<TPayload>>("durable_effects", row.effect_id, row.encrypted_payload);
          claimed.push({
            effectId: row.effect_id,
            kind: this.policy.kind,
            scopeKey: row.scope_key,
            attempt,
            maxAttempts: row.max_attempts,
            createdAtMs: row.created_at_ms,
            claimedAtMs: nowMs,
            leaseToken,
            leaseUntilMs,
            deadlineMs,
            ...(sealed.authority === undefined ? {} : { authority: sealed.authority }),
            payload: sealed.payload,
          });
          takenInScope += 1;
          remaining -= 1;
          if (this.tracer.enabled) {
            this.tracer.record("durable-effects", row.effect_id, "claimed", {
              kind: this.policy.kind,
              scopeKey: row.scope_key,
              attempt,
              leaseToken,
            });
          }
        }
      }
    });
    return { claimed, expiredCount, exhaustedCount, hasMoreInScopes };
  }

  private finishItem(
    item: ClaimedDurableEffect<TPayload>,
    action: EffectHandlerOutcome | { readonly kind: "release" },
    nowMs: number,
  ): EffectTerminalCounterOutcome | "lost" {
    return this.store.write(tx => {
      const existing = tx.get<{ encrypted_payload: string; attempt: number; max_attempts: number; sealed_bridge: number }>(
        "SELECT encrypted_payload, attempt, max_attempts, sealed_bridge FROM durable_effects WHERE effect_id=? AND state='claimed' AND lease_token=?",
        item.effectId,
        item.leaseToken,
      );
      if (!existing) return "lost";

      if (action.kind === "done") {
        const keepRow = this.policy.keepDone || existing.sealed_bridge === 1;
        const res = keepRow
          ? tx.run(
              "UPDATE durable_effects SET state='done', lease_token=NULL, lease_until_ms=NULL, finished_at_ms=? "
              + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
              nowMs,
              item.effectId,
              item.leaseToken,
            )
          : tx.run(
              "DELETE FROM durable_effects WHERE effect_id=? AND state='claimed' AND lease_token=?",
              item.effectId,
              item.leaseToken,
            );
        return res.changes === 1 ? "done" : "lost";
      }

      if (action.kind === "release") {
        const res = tx.run(
          "UPDATE durable_effects SET state='due', due_at_ms=?, lease_token=NULL, lease_until_ms=NULL "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nowMs,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "released" : "lost";
      }

      if (action.kind === "defer") {
        const waitMs = Math.max(action.afterMs, this.policy.pollIntervalMs, MIN_EFFECT_DEFER_MS);
        const res = tx.run(
          "UPDATE durable_effects SET state='due', due_at_ms=?, lease_token=NULL, lease_until_ms=NULL "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nowMs + waitMs,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "deferred" : "lost";
      }

      const sealed = tx.open<SealedEffectPayload<TPayload>>("durable_effects", item.effectId, existing.encrypted_payload);
      const updatedSealed = tx.seal("durable_effects", item.effectId, { ...sealed, lastError: action.error });

      if (action.kind === "fail") {
        const res = tx.run(
          "UPDATE durable_effects SET state='failed', lease_token=NULL, lease_until_ms=NULL, finished_at_ms=?, encrypted_payload=? "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nowMs,
          updatedSealed,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "failed" : "lost";
      }

      const nextAttempt = existing.attempt + 1;
      if (nextAttempt >= existing.max_attempts) {
        const res = tx.run(
          "UPDATE durable_effects SET state='exhausted', attempt=?, lease_token=NULL, lease_until_ms=NULL, finished_at_ms=?, encrypted_payload=? "
          + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
          nextAttempt,
          nowMs,
          updatedSealed,
          item.effectId,
          item.leaseToken,
        );
        return res.changes === 1 ? "exhausted" : "lost";
      }
      const delayMs = action.afterMs ?? retryDelayMs(item.effectId, nextAttempt, this.policy.backoffBaseMs, this.policy.backoffMaxMs);
      const res = tx.run(
        "UPDATE durable_effects SET state='due', attempt=?, due_at_ms=?, lease_token=NULL, lease_until_ms=NULL, encrypted_payload=? "
        + "WHERE effect_id=? AND state='claimed' AND lease_token=?",
        nextAttempt,
        nowMs + Math.max(0, delayMs),
        updatedSealed,
        item.effectId,
        item.leaseToken,
      );
      return res.changes === 1 ? "retry" : "lost";
    });
  }

  private async executeItem(
    item: ClaimedDurableEffect<TPayload>,
  ): Promise<{ readonly outcome: EffectHandlerOutcome | { readonly kind: "release" }; readonly releasePending?: () => void }> {
    const startNow = this.now();
    if (this.closed || startNow >= item.deadlineMs || isEffectFenced(this.dbKey, item.effectId)) {
      return { outcome: { kind: "release" } };
    }
    let permit: EffectGatePermit | undefined;
    if (this.gate) {
      const check = this.gate.acquire(item.scopeKey, item.authority);
      if (check.state === "draining") {
        return { outcome: { kind: "defer", afterMs: Math.max(check.afterMs ?? MIN_EFFECT_DEFER_MS, MIN_EFFECT_DEFER_MS) } };
      }
      if (check.state === "superseded") {
        return { outcome: { kind: "fail", error: check.error ?? "authority-superseded" } };
      }
      permit = check.permit;
    }

    const controller = new AbortController();
    this.activeAbort.add(controller);
    const releaseFence = registerActiveEffect(this.dbKey, item.effectId, controller);
    const remainingMs = Math.max(1, item.deadlineMs - this.now());
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    let timedOutOrClosed = false;
    let releasePending: (() => void) | undefined;
    const releaseOwnership = () => {
      if (released) return;
      released = true;
      this.activeAbort.delete(controller);
      releaseFence();
      try { permit?.release(); } catch {}
    };

    const handlerPromise: Promise<EffectHandlerOutcome | { readonly kind: "release" }> = Promise.resolve()
      .then<EffectHandlerOutcome | { readonly kind: "release" }>(() => {
        if (this.closed || controller.signal.aborted || this.now() >= item.deadlineMs) {
          return { kind: "release" } as const;
        }
        if (this.handler.admitScope && !this.handler.admitScope(item.scopeKey)) {
          this.skipScope(item.scopeKey, this.now());
          return { kind: "release" } as const;
        }
        return this.handler.handle(item, controller.signal);
      })
      .catch((error: unknown): EffectHandlerOutcome => ({
        kind: "retry",
        error: error instanceof Error ? error.message.slice(0, 500) : "handler-error",
      }));

    const tracked = handlerPromise.then(() => {}, () => {}).finally(() => {
      this.activeExecutions.delete(tracked);
      if (!timedOutOrClosed && !releasePending) {
        releasePending = registerPendingSettlement(this.dbKey, item.effectId);
      }
      releaseOwnership();
    });
    this.activeExecutions.add(tracked);

    let closeGrace: ReturnType<typeof setTimeout> | undefined;
    let raceCleanup = () => {};
    const racePromise = new Promise<{ readonly outcome: EffectHandlerOutcome | { readonly kind: "release" }; readonly releasePending?: () => void }>(resolve => {
      const finishRace = (result: { readonly outcome: EffectHandlerOutcome | { readonly kind: "release" }; readonly releasePending?: () => void }) => {
        raceCleanup();
        resolve(result);
      };
      timeoutTimer = setTimeout(() => {
        timedOutOrClosed = true;
        controller.abort();
        finishRace({ outcome: { kind: "retry", error: "handler-lease-timeout" } });
      }, remainingMs);
      const onClose = () => {
        controller.abort();
        if (closeGrace) return;
        closeGrace = setTimeout(() => {
          timedOutOrClosed = true;
          finishRace({ outcome: { kind: "retry", error: "handler-lease-timeout" } });
        }, 50);
        closeGrace.unref();
      };
      this.closeAbort.signal.addEventListener("abort", onClose, { once: true });
      raceCleanup = () => {
        if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
        if (closeGrace) { clearTimeout(closeGrace); closeGrace = undefined; }
        this.closeAbort.signal.removeEventListener("abort", onClose);
      };
      void handlerPromise.then(outcome => {
        if (!timedOutOrClosed && !releasePending) releasePending = registerPendingSettlement(this.dbKey, item.effectId);
        releaseOwnership();
        finishRace({ outcome, ...(releasePending ? { releasePending } : {}) });
      });
    });

    try {
      return await racePromise;
    } finally {
      raceCleanup();
    }
  }

  private applyFinishedOutcome(
    counts: {
      done: number;
      retried: number;
      deferred: number;
      released: number;
      failed: number;
      exhausted: number;
      lost: number;
    },
    item: ClaimedDurableEffect<TPayload>,
    finished: EffectTerminalCounterOutcome | "lost",
  ): boolean {
    this.telemetry.recordOutcome(this.policy.kind, finished);
    if (this.tracer.enabled) {
      this.tracer.record("durable-effects", item.effectId, `finished:${finished}`, {
        kind: this.policy.kind,
        scopeKey: item.scopeKey,
        attempt: item.attempt,
      });
    }
    if (finished === "done") { counts.done += 1; return true; }
    if (finished === "retry") { counts.retried += 1; return true; }
    if (finished === "deferred") { counts.deferred += 1; return false; }
    if (finished === "released") { counts.released += 1; return false; }
    if (finished === "failed") { counts.failed += 1; return true; }
    if (finished === "exhausted") { counts.exhausted += 1; return true; }
    counts.lost += 1;
    return false;
  }

  private drainPendingFinishes(
    counts?: {
      done: number;
      retried: number;
      deferred: number;
      released: number;
      failed: number;
      exhausted: number;
      lost: number;
      recovered: number;
    },
  ): { ok: boolean; nonDeferred: number } {
    let nonDeferred = 0;
    while (this.pendingFinishes.length > 0) {
      const head = this.pendingFinishes[0]!;
      let finished: EffectTerminalCounterOutcome | "lost";
      try {
        finished = this.finishItem(head.item, head.action, this.now());
      } catch {
        return { ok: false, nonDeferred };
      }
      this.pendingFinishes.shift();
      head.releasePending();
      if (counts) {
        counts.recovered += 1;
        if (this.applyFinishedOutcome(counts, head.item, finished)) nonDeferred += 1;
      } else {
        this.telemetry.recordOutcome(this.policy.kind, finished);
      }
    }
    return { ok: true, nonDeferred };
  }

  private maybePrune(nowMs: number): void {
    if (nowMs - this.lastPruneAt < this.policy.pruneIntervalMs) return;
    this.lastPruneAt = nowMs;
    this.store.tryWrite(tx => {
      tx.run(
        "DELETE FROM durable_effects WHERE kind=? AND state='done' AND sealed_bridge!=1 AND finished_at_ms<=?",
        this.policy.kind,
        nowMs - this.policy.doneRetentionMs,
      );
      tx.run(
        "DELETE FROM durable_effects WHERE kind=? AND state IN ('failed', 'exhausted') AND sealed_bridge!=1 AND finished_at_ms<=?",
        this.policy.kind,
        nowMs - this.policy.failedRetentionMs,
      );
    });
  }

  private bumpDbBackoff(): void {
    this.dbBackoffMs = this.dbBackoffMs === 0
      ? Math.min(this.policy.dbBackoffMaxMs, this.policy.pollIntervalMs * 2)
      : Math.min(this.policy.dbBackoffMaxMs, this.dbBackoffMs * 2);
  }

  private runTickCounts() {
    return { claimed: 0, done: 0, retried: 0, deferred: 0, released: 0, failed: 0, exhausted: 0, expired: 0, lost: 0, pending: 0, recovered: 0 };
  }

  private async runTick(): Promise<EffectTickReport> {
    const counts = this.runTickCounts();
    let more = false;
    let dbError = false;
    const toRun: ClaimedDurableEffect<TPayload>[] = [];
    let processedIndex = 0;
    try {
      const drained = this.drainPendingFinishes(counts);
      if (!drained.ok) {
        this.bumpDbBackoff();
        return { ...counts, more: false };
      }

      const nowMs = this.now();
      let budget = this.policy.batch;

      for (let scan = 0; scan < EFFECT_SCANS_PER_TICK && budget > 0; scan++) {
        if (this.closed) break;
        const due = this.dueScopes(nowMs);
        if (due.scopes.length === 0) break;
        const admitted: string[] = [];
        let refusedAny = false;
        for (const scope of due.scopes) {
          if (this.handler.admitScope && !this.handler.admitScope(scope)) {
            this.skipScope(scope, nowMs);
            refusedAny = true;
          } else {
            admitted.push(scope);
          }
        }
        if (admitted.length === 0) {
          if (!refusedAny) break;
          continue;
        }
        const batch = this.claimForScopes(admitted, budget, nowMs);
        counts.expired += batch.expiredCount;
        counts.exhausted += batch.exhaustedCount;
        counts.claimed += batch.claimed.length + batch.exhaustedCount;
        if (batch.expiredCount > 0) this.telemetry.recordOutcome(this.policy.kind, "expired", batch.expiredCount);
        if (batch.exhaustedCount > 0) this.telemetry.recordOutcome(this.policy.kind, "exhausted", batch.exhaustedCount);
        for (const item of batch.claimed) {
          this.telemetry.recordAgeSeconds(this.policy.kind, Math.max(0, (item.claimedAtMs - item.createdAtMs) / 1000));
          toRun.push(item);
        }
        budget -= batch.claimed.length + batch.exhaustedCount;
        if (due.hasMoreRows || batch.hasMoreInScopes) more = true;
        if (!refusedAny) break;
      }

      let nonDeferredProcessed = counts.exhausted + drained.nonDeferred;
      for (let idx = 0; idx < toRun.length; idx++) {
        processedIndex = idx;
        const item = toRun[idx]!;
        let outcome: EffectHandlerOutcome | { readonly kind: "release" };
        let releasePending: (() => void) | undefined;
        if (this.closed || isEffectFenced(this.dbKey, item.effectId)) {
          outcome = { kind: "release" };
        } else if (this.handler.admitScope && !this.handler.admitScope(item.scopeKey)) {
          this.skipScope(item.scopeKey, this.now());
          outcome = { kind: "release" };
        } else {
          const executed = await this.executeItem(item);
          outcome = executed.outcome;
          releasePending = executed.releasePending;
        }

        let finished: EffectTerminalCounterOutcome | "lost";
        try {
          finished = this.finishItem(item, outcome, this.now());
        } catch {
          dbError = true;
          this.pendingFinishes.push({
            item,
            action: outcome,
            releasePending: releasePending ?? registerPendingSettlement(this.dbKey, item.effectId),
          });
          for (let rest = idx + 1; rest < toRun.length; rest++) {
            const unstarted = toRun[rest]!;
            this.pendingFinishes.push({
              item: unstarted,
              action: { kind: "release" },
              releasePending: registerPendingSettlement(this.dbKey, unstarted.effectId),
            });
          }
          counts.pending += toRun.length - idx;
          processedIndex = toRun.length;
          break;
        }
        releasePending?.();
        processedIndex = idx + 1;
        if (this.applyFinishedOutcome(counts, item, finished)) nonDeferredProcessed += 1;
      }

      if (dbError) {
        this.bumpDbBackoff();
        more = false;
      } else {
        if (counts.claimed > 0 && nonDeferredProcessed === 0 && counts.deferred === counts.claimed) {
          more = false;
        }
        this.dbBackoffMs = 0;
        this.maybePrune(this.now());
      }
    } catch {
      for (let rest = processedIndex; rest < toRun.length; rest++) {
        const unstarted = toRun[rest]!;
        this.pendingFinishes.push({
          item: unstarted,
          action: { kind: "release" },
          releasePending: registerPendingSettlement(this.dbKey, unstarted.effectId),
        });
        counts.pending += 1;
      }
      this.bumpDbBackoff();
      more = false;
    }
    return { ...counts, more };
  }
}

export class DurableEffectQueue implements DurableEffectOutbox {
  private readonly store: EvidenceStore;
  private readonly now: () => number;
  private readonly collector = new EffectTelemetryCollector();
  private readonly policies = new Map<string, EffectPolicy>();
  private readonly workers = new Map<string, EffectWorker<Record<string, unknown>>>();
  private readonly unregisterTelemetry: () => void;

  constructor(store: EvidenceStore, options: { readonly now?: () => number } = {}) {
    if (Object.hasOwn(store.status().modules, EFFECT_OUTBOX_MODULE)) {
      throw new TypeError("An evidence store has one effect outbox.");
    }
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.store.register(this.storageModule());
    this.unregisterTelemetry = this.store.registerTelemetry(() => this.telemetry());
  }

  registerPolicy(policy: EffectPolicy): void {
    validateEffectPolicy(policy);
    this.policies.set(policy.kind, policy);
  }

  enqueueInTx<TPayload extends Record<string, unknown>>(
    tx: EvidenceTx,
    item: NewDurableEffect<TPayload>,
    options: { readonly sealedBridge?: boolean } = {},
  ): { readonly effectId: string; readonly inserted: boolean } {
    const nowMs = this.now();
    const defaultMaxAttempts = this.policies.get(item.kind)?.maxAttemptsDefault ?? 3;
    const validated = validateEffectItem(item, defaultMaxAttempts, nowMs);
    const dedupHmac = tx.index("effect-dedup", `${item.kind}\u0000${item.dedupKey}`);
    const safePayload = JSON.parse(JSON.stringify(item.payload ?? {})) as TPayload;
    const sealed: SealedEffectPayload<TPayload> = {
      dedupKey: item.dedupKey,
      payload: safePayload,
      ...(item.authority === undefined ? {} : { authority: item.authority }),
    };
    const sealedBridgeFlag = options.sealedBridge ? 1 : 0;
    const insert = tx.run(
      "INSERT INTO durable_effects (effect_id, kind, scope_key, dedup_key_hmac, state, attempt, max_attempts, "
      + "created_at_ms, due_at_ms, authority_gen, sealed_bridge, encrypted_payload) "
      + "VALUES (?, ?, ?, ?, 'due', 0, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind, dedup_key_hmac) DO NOTHING",
      validated.effectId,
      item.kind,
      item.scopeKey,
      dedupHmac,
      validated.maxAttempts,
      nowMs,
      validated.dueAtMs,
      item.authority?.generation ?? 0,
      sealedBridgeFlag,
      tx.seal("durable_effects", validated.effectId, sealed),
    );
    if (insert.changes === 1) {
      return { effectId: validated.effectId, inserted: true };
    }
    const existing = tx.get<{ effect_id: string; sealed_bridge: number }>(
      "SELECT effect_id, sealed_bridge FROM durable_effects WHERE kind=? AND dedup_key_hmac=?",
      item.kind,
      dedupHmac,
    );
    if (!existing) throw new Error("Existing durable effect row could not be read back");
    if (options.sealedBridge && existing.sealed_bridge === 0) {
      tx.run("UPDATE durable_effects SET sealed_bridge=1 WHERE effect_id=?", existing.effect_id);
    }
    return { effectId: existing.effect_id, inserted: false };
  }

  syncSealedIntents<TPayload extends Record<string, unknown>>(
    intents: readonly NewDurableEffect<TPayload>[],
  ): readonly SyncedSealedIntent[] {
    if (intents.length === 0) return [];
    const results: SyncedSealedIntent[] = [];
    this.store.write(tx => {
      for (const intent of intents) {
        const res = this.enqueueInTx(tx, intent, { sealedBridge: true });
        const row = tx.get<{ state: "due" | "claimed" | "done" | "failed" | "exhausted" }>(
          "SELECT state FROM durable_effects WHERE effect_id=?",
          res.effectId,
        );
        const status: SealedIntentStatus = row?.state === "done"
          ? "done"
          : row?.state === "failed"
            ? "failed"
            : row?.state === "exhausted"
              ? "exhausted"
              : "pending";
        results.push({ dedupKey: intent.dedupKey, effectId: res.effectId, inserted: res.inserted, status });
      }
    });
    const kinds = new Set(intents.map(item => item.kind));
    for (const kind of kinds) this.workers.get(kind)?.wake();
    return results;
  }

  acknowledgeSealedIntents(kind: string, dedupKeys: readonly string[]): number {
    if (dedupKeys.length === 0) return 0;
    const policy = this.policies.get(kind);
    let updated = 0;
    this.store.write(tx => {
      for (const dedupKey of dedupKeys) {
        const dedupHmac = tx.index("effect-dedup", `${kind}\u0000${dedupKey}`);
        if (policy && !policy.keepDone) {
          const del = tx.run(
            "DELETE FROM durable_effects WHERE kind=? AND dedup_key_hmac=? AND state='done' AND sealed_bridge=1",
            kind,
            dedupHmac,
          );
          if (del.changes > 0) {
            updated += del.changes;
            continue;
          }
        }
        const res = tx.run(
          "UPDATE durable_effects SET sealed_bridge=2 WHERE kind=? AND dedup_key_hmac=? AND sealed_bridge=1",
          kind,
          dedupHmac,
        );
        updated += res.changes;
      }
    });
    return updated;
  }

  registerWorker<TPayload extends Record<string, unknown>>(
    policy: EffectPolicy,
    handler: EffectHandler<TPayload>,
    options?: EffectWorkerOptions,
  ): EffectWorkerHandle {
    if (this.workers.has(policy.kind)) {
      throw new TypeError(`An effect worker is already registered for kind ${policy.kind}`);
    }
    this.policies.set(policy.kind, policy);
    const worker = new EffectWorker(
      this.store,
      policy,
      handler,
      this.collector,
      { now: this.now, ...options },
    );
    this.workers.set(policy.kind, worker as unknown as EffectWorker<Record<string, unknown>>);
    return worker;
  }

  wake(kind: string): void {
    this.workers.get(kind)?.wake();
  }

  telemetry(): EffectTelemetrySnapshot {
    return this.collector.snapshot();
  }

  async close(): Promise<void> {
    this.unregisterTelemetry();
    const all = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(all.map(worker => worker.close()));
  }

  private storageModule(): EvidenceModule {
    return {
      name: EFFECT_OUTBOX_MODULE,
      version: 1,
      readVersion: 1,
      migrate(tx) {
        tx.exec(EFFECT_OUTBOX_SCHEMA);
      },
      counts(db) {
        const due = db.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE state='due'")?.n ?? 0;
        const claimed = db.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE state='claimed'")?.n ?? 0;
        const done = db.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE state='done'")?.n ?? 0;
        const failed = db.get<{ n: number }>("SELECT count(*) AS n FROM durable_effects WHERE state IN ('failed', 'exhausted')")?.n ?? 0;
        return { due, claimed, done, failed };
      },
    };
  }
}
