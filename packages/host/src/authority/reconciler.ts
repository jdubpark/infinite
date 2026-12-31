import type { IntakeStore } from "../intake-store.js";
import type { IntakeRecord } from "../intake-types.js";
import type { AuthorityCoordinator } from "./coordinator.js";
import {
  AUTHORITY_TRACER_MACHINE,
  NOOP_TRACER,
  scopeKeyString,
  type AuthorityHintBus,
  type AuthorityStamp,
  type ConformanceTracer,
  type ScopeKey,
  type StampCheckResult,
} from "./types.js";

export const RECONCILE_INTERVAL_MS = 15_000;

export interface ManagedAuthorityHandle {
  readonly id: string;
  readonly kind: "live-feed" | "sse" | "remote-events" | "intake-slack" | "headless-permission" | "custom";
  readonly stamp: AuthorityStamp;
  readonly allowHalted?: boolean;
  readonly ignoreHaltEpoch?: boolean;
  close(reason: string, check: Extract<StampCheckResult, { ok: false }>): void;
}

export type ReconcileTrigger = "startup" | "hint" | "timer" | "manual";

export interface ReconcileReport {
  trigger: ReconcileTrigger;
  handlesChecked: number;
  handlesClosed: string[];
  intakeRetired: string[];
  outboxRetired: number;
}

export interface AuthorityReconcilerOptions {
  coordinator: AuthorityCoordinator;
  hintBus?: AuthorityHintBus;
  tracer?: ConformanceTracer;
  intervalMs?: number;
}

export type OutboxSweeper = (verify: (stamp: AuthorityStamp) => StampCheckResult) => number;
export type LegacyIntakeMigrator = (store: IntakeStore, record: IntakeRecord) => "migrated" | "retired" | "deferred";

export class AuthorityReconciler {
  private readonly coordinator: AuthorityCoordinator;
  private readonly hintBus?: AuthorityHintBus;
  private readonly tracer: ConformanceTracer;
  private readonly intervalMs: number;
  private readonly handles = new Map<string, ManagedAuthorityHandle>();
  private readonly intakeStores = new Set<{
    store: IntakeStore;
    onRetired?: (issueId: string, reason: string) => void;
    migrateLegacy?: LegacyIntakeMigrator;
  }>();
  private readonly outboxSweepers = new Set<OutboxSweeper>();
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribeHint?: () => void;

  constructor(options: AuthorityReconcilerOptions) {
    this.coordinator = options.coordinator;
    this.hintBus = options.hintBus;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.intervalMs = options.intervalMs ?? RECONCILE_INTERVAL_MS;
  }

  registerHandle(handle: ManagedAuthorityHandle): () => void {
    this.handles.set(handle.id, handle);
    return () => {
      if (this.handles.get(handle.id) === handle) this.handles.delete(handle.id);
    };
  }

  handleCount(): number {
    return this.handles.size;
  }

  registerIntakeStore(
    store: IntakeStore,
    onRetired?: (issueId: string, reason: string) => void,
    migrateLegacy?: LegacyIntakeMigrator,
  ): () => void {
    const entry = { store, onRetired, migrateLegacy };
    this.intakeStores.add(entry);
    return () => { this.intakeStores.delete(entry); };
  }

  registerOutboxSweeper(sweeper: OutboxSweeper): () => void {
    this.outboxSweepers.add(sweeper);
    return () => { this.outboxSweepers.delete(sweeper); };
  }

  start(): void {
    if (!this.unsubscribeHint && this.hintBus) {
      this.unsubscribeHint = this.hintBus.subscribe("authority.changed", hint => {
        this.reconcileNow("hint", hint.scopes);
      });
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.reconcileNow("timer");
      }, this.intervalMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.unsubscribeHint?.();
    this.unsubscribeHint = undefined;
  }

  private failedScopesQuiesced(failedScopes: readonly ScopeKey[], quiescedHintSet?: ReadonlySet<string>): boolean {
    if (failedScopes.length === 0) return true;
    if (this.coordinator.effectGate.hasActivePermitsForScopes(failedScopes)) return false;
    if (!quiescedHintSet) return true;
    return failedScopes.some(scope => quiescedHintSet.has(scopeKeyString(scope)));
  }

  reconcileNow(trigger: ReconcileTrigger = "manual", hintScopes?: readonly ScopeKey[]): ReconcileReport {
    if (trigger === "timer" || trigger === "manual") {
      this.coordinator.reconcileLiveConfig();
    }
    const quiescedHintSet = trigger === "hint" && hintScopes && hintScopes.length > 0
      ? new Set(hintScopes.map(scopeKeyString))
      : undefined;

    const handlesClosed: string[] = [];
    const snapshot = [...this.handles.values()];
    for (const handle of snapshot) {
      const checked = this.coordinator.failedScopesForStamp(handle.stamp, {
        allowHalted: handle.allowHalted,
        ignoreHaltEpoch: handle.ignoreHaltEpoch,
      });
      if (checked.ok) continue;
      const { verdict, failedScopes } = checked;
      if (verdict.code === "authority-unavailable") continue;
      if (!this.failedScopesQuiesced(failedScopes, quiescedHintSet)) continue;
      this.handles.delete(handle.id);
      handlesClosed.push(handle.id);
      try { handle.close("authority-revoked", verdict); } catch {}
      if (this.tracer.enabled) {
        this.tracer.record(AUTHORITY_TRACER_MACHINE, handle.id, "reconcile.retired", {
          trigger,
          handleKind: handle.kind,
          code: verdict.code,
          ...(verdict.scope ? { scope: scopeKeyString(verdict.scope) } : {}),
        });
      }
    }

    const intakeRetired: string[] = [];
    for (const { store, onRetired, migrateLegacy } of this.intakeStores) {
      for (const record of store.list()) {
        if (record.retiredReason) continue;
        if (!record.authorityStamp) {
          if (migrateLegacy) {
            const migrated = migrateLegacy(store, record);
            if (migrated === "retired") {
              intakeRetired.push(record.issueId);
              onRetired?.(record.issueId, "authority-unverifiable");
            }
          }
          continue;
        }
        const checked = this.coordinator.failedScopesForStamp(record.authorityStamp);
        if (checked.ok) continue;
        const { verdict, failedScopes } = checked;
        if (verdict.retryable || verdict.code === "halt-active") continue;
        if (!this.failedScopesQuiesced(failedScopes, quiescedHintSet)) continue;
        try {
          store.update(record.issueId, draft => {
            if (draft.retiredReason) return;
            draft.retiredReason = verdict.code;
            if (draft.state === "queued") draft.holdReason = verdict.code;
            draft.messages = draft.messages.map(message =>
              message.status === "pending"
                ? {
                    key: message.key,
                    kind: message.kind,
                    text: message.text,
                    createdAt: message.createdAt,
                    attempts: message.attempts,
                    ...(message.blocks ? { blocks: message.blocks } : {}),
                    status: "failed" as const,
                    error: verdict.code,
                  }
                : message,
            );
          });
          intakeRetired.push(record.issueId);
          onRetired?.(record.issueId, verdict.code);
          if (this.tracer.enabled) {
            this.tracer.record(AUTHORITY_TRACER_MACHINE, record.issueId, "reconcile.retired", {
              trigger,
              handleKind: "intake-record",
              code: verdict.code,
            });
          }
        } catch {}
      }
    }

    let outboxRetired = 0;
    const verify = (stamp: AuthorityStamp) => this.coordinator.verifyStamp(stamp);
    for (const sweeper of this.outboxSweepers) {
      try { outboxRetired += sweeper(verify); } catch {}
    }

    return {
      trigger,
      handlesChecked: snapshot.length,
      handlesClosed,
      intakeRetired,
      outboxRetired,
    };
  }
}
