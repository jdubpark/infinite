import type { AuthorityCoordinator } from "./authority/coordinator.js";
import type { EffectGate, EffectPermit } from "./authority/effect-gate.js";
import type { AuthorityStamp } from "./authority/types.js";
import { armSeam, NOOP_TRACER, type ConformanceTracer } from "./conformance/trace.js";
import type {
  PermissionDeliveryService,
  PermissionHandled,
  PermissionInteractiveTarget,
  PermissionOutcome,
  PermissionPipeline,
} from "./permission-agent-types.js";
import {
  fencedState,
  legacyLedgerStoreAdapter,
  type CommitIntentResult,
  type DeliveryLedgerRecord,
  type PermissionAuditGatePort,
  type PermissionDeliveryLedger,
  type PermissionDeliveryStore,
} from "./permission-delivery-store.js";
import type { InterruptClass, RejectCode } from "./permission-policy.js";

export { NOOP_TRACER, type ConformanceTracer } from "./conformance/trace.js";
export {
  EvidenceDeliveryLedger,
  EvidenceDeliveryStore,
  legacyLedgerStoreAdapter,
  permissionDeliveryModule,
} from "./permission-delivery-store.js";
export type {
  AuditChainPort,
  CommitIntentResult,
  DeliveryIntentInput,
  DeliveryLedgerEntry,
  DeliveryLedgerRecord,
  DeliveryLedgerState,
  DeliveryPreIntentInput,
  DeliveryStaleInput,
  DeliveryTerminalInput,
  EvidenceDeliveryStoreOptions,
  PermissionAuditAction,
  PermissionAuditAppendInput,
  PermissionAuditAppendReceipt,
  PermissionAuditDetail,
  PermissionAuditGatePort,
  PermissionDeliveryLedger,
  PermissionDeliveryStore,
} from "./permission-delivery-store.js";

export type RunEarlyExitReason =
  | "not-wired" | "not-ready" | "not-served" | "ledger-unreadable" | "before-stale" | "before-not-ok"
  | "decide-failed" | "owner" | "held" | "undeliverable";

export type DeliverPreIntentReason =
  | "live-stale" | "live-not-ok" | "audit-held" | "not-applicable" | "destructive-light-tier" | "missing-one-shot-option";

export type PreIntentRefusalReason = RunEarlyExitReason | DeliverPreIntentReason;

export type DeliverySqlFaultCause = "busy" | "full" | "io" | "other";

export interface PermissionEffectPermit {
  release(): void;
}

export type AcquirePermissionPermit = (projectId: string) => PermissionEffectPermit | undefined;
export type NotifyPermissionChanged = () => void;

export interface PermissionDeliverySource {
  claims(sessionId: string, promptId: number): boolean;
}

export type PermissionDeliveryAuthorityDeps = { coordinator: AuthorityCoordinator; effectGate: EffectGate };
type Options = {
  pipeline: () => PermissionPipeline | undefined;
  store?: PermissionDeliveryStore | undefined;
  ledger?: PermissionDeliveryLedger | undefined;
  authority?: PermissionDeliveryAuthorityDeps | undefined;
  tracer?: ConformanceTracer | undefined;
  auditGate?: PermissionAuditGatePort | undefined;
  acquirePermit?: AcquirePermissionPermit | undefined;
  notifyChanged?: NotifyPermissionChanged | undefined;
  now?: () => number;
};
type Holder = "agent" | "owner";
type Finished = { handled: PermissionHandled; at: number };
type Live = Awaited<ReturnType<PermissionInteractiveTarget["check"]>>;
type Action = { choice: "accept"; strongTier: boolean } | { choice: "reject"; code: RejectCode; notice: string };
type Base = { requestId: string; sessionId: string; decisionId: string; choice: "accept" | "reject"; rejectCode?: RejectCode };

const MACHINE = "permission-delivery" as const;
const RETRY_NOT_HANDLED_MS = 30_000;
const MEMORY_LIMIT = 2048;
const NOT_WIRED = "The permission agent is not active on this host.";
const NOT_APPLICABLE = "The decision no longer applies to this request.";
const AUDIT_HELD = "An audit hold withholds delegated permission delivery.";
const INTENT_UNRECORDED = "The delivery intent could not be recorded.";
const NO_AUTHORITY = { recorded: null, current: null };

const holderOf = (handled: PermissionHandled): Holder =>
  handled.handled && ["allowed", "rejected", "stale"].includes(handled.result) ? "agent" : "owner";
const settled = (ok: boolean) => ok ? "undeliverable" as const : "stale" as const;

export function deliveryFaultCause(error: unknown): DeliverySqlFaultCause {
  const text = error instanceof Error ? `${(error as { code?: unknown }).code ?? ""} ${error.message}` : String(error);
  if (/BUSY|LOCKED|busy|locked/.test(text)) return "busy";
  if (/FULL|ENOSPC|full/.test(text)) return "full";
  if (/IOERR|EIO|disk I\/O/.test(text)) return "io";
  return "other";
}

function classifyStoreError(error: unknown): "busy" | "full" | "io" {
  const cause = deliveryFaultCause(error);
  return cause === "other" ? "io" : cause;
}

function authorityOf(pipeline: PermissionPipeline, decisionId: string): { recorded: string | null; current: string | null } {
  try { return pipeline.authorityOf?.(decisionId) ?? NO_AUTHORITY; }
  catch { return NO_AUTHORITY; }
}

export class InteractivePermissionDelivery implements PermissionDeliveryService {
  private readonly inFlight = new Map<string, Promise<PermissionHandled>>();
  private readonly finished = new Map<string, Finished>();
  private readonly prompts = new Map<string, { holder: Holder; interruptClass?: InterruptClass }>();
  private readonly unknown = new Set<string>();
  private readonly delivering = new Map<string, { decisionId: string; target: PermissionInteractiveTarget }>();
  private readonly sources = new Set<PermissionDeliverySource>();
  private readonly options: Options;
  private readonly store: PermissionDeliveryStore | undefined;
  private readonly tracer: ConformanceTracer;
  private readonly now: () => number;
  private authority?: PermissionDeliveryAuthorityDeps;

  constructor(options: Options) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.tracer = options.tracer ?? NOOP_TRACER;
    this.store = options.store ?? (options.ledger ? legacyLedgerStoreAdapter(options.ledger, () => options.pipeline()) : undefined);
    this.authority = options.authority;
  }

  useAuthority(authority: PermissionDeliveryAuthorityDeps): void {
    this.authority = authority;
  }

  active(): boolean { return Boolean(this.options.pipeline() && this.store); }

  addSource(source: PermissionDeliverySource): () => void {
    this.sources.add(source);
    return () => { this.sources.delete(source); };
  }

  handle(target: PermissionInteractiveTarget): Promise<PermissionHandled> {
    const id = target.request.id;
    const running = this.inFlight.get(id);
    if (running) return running;
    const done = this.finished.get(id);
    if (done && ((done.handled.handled && !this.unknown.has(id)) || this.now() - done.at < RETRY_NOT_HANDLED_MS)) return Promise.resolve(structuredClone(done.handled));
    const operation = this.run(target).catch((): PermissionHandled => ({ handled: false, reason: "The permission request could not be handled." }))
      .then(handled => this.remember(target, handled));
    this.inFlight.set(id, operation);
    void operation.finally(() => this.inFlight.delete(id));
    return operation;
  }

  holder(sessionId: string, promptId: number): "agent" | "owner" | "undecided" {
    if (!this.active()) return "owner";
    const known = this.prompts.get(`${sessionId}:${promptId}`);
    if (known) return known.holder;
    for (const source of this.sources) {
      try { if (source.claims(sessionId, promptId)) return "undecided"; }
      catch {}
    }
    return "owner";
  }

  async fenceRetired(): Promise<boolean> {
    const pipeline = this.options.pipeline();
    let fenced = true;
    await Promise.all([...this.delivering.values()].map(async ({ decisionId, target }) => {
      let applicable = false;
      try { applicable = pipeline?.applicable(decisionId, target.request) === true; } catch { applicable = false; }
      if (applicable) return;
      try { if (!target.fence || !await target.fence()) fenced = false; } catch { fenced = false; }
    }));
    return fenced;
  }

  ownerClass(sessionId: string, promptId: number): InterruptClass | undefined {
    if (!this.active()) return undefined;
    const known = this.prompts.get(`${sessionId}:${promptId}`);
    return known?.holder === "owner" ? known.interruptClass : undefined;
  }

  private promptKey(target: PermissionInteractiveTarget) {
    return target.request.prompt ? `${target.request.requester.sessionId}:${target.request.prompt.id}` : undefined;
  }

  private setHolder(target: PermissionInteractiveTarget, holder: Holder, interruptClass?: InterruptClass) {
    const key = this.promptKey(target);
    if (!key) return;
    this.prompts.delete(key);
    this.prompts.set(key, interruptClass ? { holder, interruptClass } : { holder });
    while (this.prompts.size > MEMORY_LIMIT) this.prompts.delete(this.prompts.keys().next().value!);
  }

  private remember(target: PermissionInteractiveTarget, handled: PermissionHandled): PermissionHandled {
    this.setHolder(target, holderOf(handled), handled.handled && handled.result === "owner" ? handled.interruptClass : undefined);
    this.finished.delete(target.request.id);
    this.finished.set(target.request.id, { handled: structuredClone(handled), at: this.now() });
    while (this.finished.size > MEMORY_LIMIT) this.finished.delete(this.finished.keys().next().value!);
    return handled;
  }

  private gateAllows(): boolean {
    try { return this.options.auditGate?.allows("permission-reuse") !== false; }
    catch { return false; }
  }

  private changed(): void {
    try { this.options.notifyChanged?.(); } catch {}
  }

  private async check(tracer: ConformanceTracer, target: PermissionInteractiveTarget, phase: "before" | "live" | "after"): Promise<Live> {
    let live: Live;
    try { live = await target.check(); }
    catch { live = { ok: false as const, stale: false, reason: "The pending request could not be verified." }; }
    if (tracer.enabled) tracer.record(MACHINE, target.request.id, "perm.check", { phase, ok: live.ok, stale: !live.ok && live.stale });
    return live;
  }

  private early(tracer: ConformanceTracer, id: string, reason: RunEarlyExitReason, handled: PermissionHandled, decisionId?: string): PermissionHandled {
    if (tracer.enabled) tracer.record(MACHINE, id, "perm.refused-before-intent", { decisionId: decisionId ?? null, kind: "none", reason });
    return handled;
  }

  private async run(target: PermissionInteractiveTarget): Promise<PermissionHandled> {
    const { request } = target, id = request.id;
    const seam = armSeam(this.tracer, MACHINE, id, "permission.handle");
    const tracer = seam.tracer;
    try {
      const pipeline = this.options.pipeline(), store = this.store;
      if (!pipeline || !store) return this.early(tracer, id, "not-wired", { handled: false, reason: NOT_WIRED });
      const served = pipeline.serves(request.requester.projectId);
      if (!served.served) {
        return served.reason === "not-ready"
          ? this.early(tracer, id, "not-ready", { handled: false, reason: "The host is not ready to serve permission requests." })
          : this.early(tracer, id, "not-served", { handled: false, reason: "No owner delegation covers this project." });
      }

      const wasUnknown = this.unknown.has(id);
      let prior: DeliveryLedgerRecord | undefined;
      try { prior = store.get(id); }
      catch {
        if (!wasUnknown) return this.early(tracer, id, "ledger-unreadable", { handled: false, reason: "The delivery record cannot be read." });
        prior = undefined;
      }
      if (tracer.enabled) tracer.record(MACHINE, id, "perm.prior", { state: prior?.state ?? "none", unknown: wasUnknown });
      if (wasUnknown || fencedState(prior?.state)) return await this.recoverWith(tracer, target, prior);

      const before = await this.check(tracer, target, "before");
      if (!before.ok) {
        return before.stale
          ? this.early(tracer, id, "before-stale", { handled: true, result: "stale" })
          : this.early(tracer, id, "before-not-ok", { handled: false, reason: before.reason });
      }

      let capturedStamp: AuthorityStamp | undefined;
      if (this.authority) {
        const projectId = request.requester.projectId;
        try {
          capturedStamp = this.authority.coordinator.captureStamp([
            { kind: "project-halt", scopeId: projectId },
            { kind: "delegation", scopeId: projectId },
            { kind: "enrollment", scopeId: projectId },
          ]);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === "halt-active") {
            return this.early(tracer, id, "held", { handled: false, reason: "An owner halt holds permission decisions for this project.", held: true });
          }
          return this.early(tracer, id, "not-served", { handled: false, reason: "Authority could not be established for this project." });
        }
      }

      this.setHolder(target, "agent");
      let outcome: PermissionOutcome;
      try { outcome = await pipeline.decide(request, { ...(target.signal ? { signal: target.signal } : {}), ...(target.collect ? { collect: target.collect } : {}) }); }
      catch { return this.early(tracer, id, "decide-failed", { handled: false, reason: "The permission agent could not decide the request." }); }
      if (tracer.enabled) {
        tracer.record(MACHINE, id, "perm.decision", {
          decisionId: "decisionId" in outcome ? outcome.decisionId : "none",
          outcome: outcome.kind,
          authorityHash: "decisionId" in outcome ? (authorityOf(pipeline, outcome.decisionId).recorded ?? "none") : "none",
          strongTier: outcome.kind === "allow" ? outcome.strongTier : false,
          interruptClass: outcome.kind === "owner" ? outcome.interruptClass : null,
        });
      }
      switch (outcome.kind) {
        case "not-served": return this.early(tracer, id, "not-served", { handled: false, reason: "No owner delegation covers this project." });
        case "held": return this.early(tracer, id, "held", { handled: false, reason: "An owner halt holds permission decisions for this project.", held: true });
        case "owner": return this.early(tracer, id, "owner", { handled: true, result: "owner", decisionId: outcome.decisionId, interruptClass: outcome.interruptClass }, outcome.decisionId);
        case "undeliverable": return this.early(tracer, id, "undeliverable", { handled: true, result: "undeliverable" });
        case "allow": return await this.deliver(tracer, target, pipeline, store, outcome.decisionId, { choice: "accept", strongTier: outcome.strongTier }, capturedStamp);
        case "reject": return await this.deliver(tracer, target, pipeline, store, outcome.decisionId, { choice: "reject", code: outcome.code, notice: outcome.notice }, capturedStamp);
      }
    } finally {
      seam.close();
    }
  }

  private async recoverWith(tracer: ConformanceTracer, target: PermissionInteractiveTarget, prior: DeliveryLedgerRecord | undefined, rejectCode: { code?: RejectCode } = {}): Promise<PermissionHandled> {
    const live = await this.check(tracer, target, "live");
    const result = settled(live.ok);
    if (tracer.enabled) {
      tracer.record(MACHINE, target.request.id, "perm.recovered", {
        prior: prior && fencedState(prior.state) ? prior.state : "unknown",
        live: live.ok ? "open" : "gone",
        result,
      });
    }
    return { handled: true, result, ...(prior?.decisionId ? { decisionId: prior.decisionId } : {}), delivery: "uncertain", ...rejectCode };
  }

  private async deliver(tracer: ConformanceTracer, target: PermissionInteractiveTarget, pipeline: PermissionPipeline, store: PermissionDeliveryStore,
    decisionId: string, action: Action, capturedStamp?: AuthorityStamp): Promise<PermissionHandled> {
    const { request } = target, id = request.id;
    const rejectCode = action.choice === "reject" ? { code: action.code } : {};
    const base: Base = {
      requestId: id, sessionId: request.requester.sessionId, decisionId, choice: action.choice,
      ...(action.choice === "reject" ? { rejectCode: action.code } : {}),
    };
    const refuse = (kind: "refusal" | "stale", detail: string, reason: DeliverPreIntentReason): boolean => {
      const recorded = store.recordPreIntent({ ...base, kind, detail });
      if (tracer.enabled) tracer.record(MACHINE, id, "perm.refused-before-intent", { decisionId, kind: recorded ? kind : "none", reason });
      return recorded;
    };
    const inapplicable = () => {
      if (tracer.enabled) {
        tracer.record(MACHINE, id, "perm.applicable", {
          decisionId,
          authorityHash: authorityOf(pipeline, decisionId).recorded ?? "none",
          applicable: false,
          site: "gate",
        });
      }
    };

    const live = await this.check(tracer, target, "live");
    if (!live.ok) {
      if (live.stale) {
        refuse("stale", live.reason, "live-stale");
        return { handled: true, result: "stale", decisionId, ...rejectCode };
      }
      refuse("refusal", live.reason, "live-not-ok");
      return { handled: false, reason: live.reason };
    }
    if (this.options.auditGate && !this.gateAllows()) {
      inapplicable();
      refuse("refusal", AUDIT_HELD, "audit-held");
      return { handled: false, reason: AUDIT_HELD };
    }
    let permit: { release(): void } | undefined;
    if (this.options.acquirePermit) {
      try { permit = this.options.acquirePermit(request.requester.projectId); } catch { permit = undefined; }
      if (!permit) {
        inapplicable();
        refuse("refusal", NOT_APPLICABLE, "not-applicable");
        return { handled: false, reason: NOT_APPLICABLE };
      }
    }
    try { return await this.send(tracer, target, pipeline, store, action, base, live, refuse, capturedStamp); }
    finally { permit?.release(); }
  }

  private async send(tracer: ConformanceTracer, target: PermissionInteractiveTarget, pipeline: PermissionPipeline, store: PermissionDeliveryStore, action: Action,
    base: Base, live: Extract<Live, { ok: true }>, refuse: (kind: "refusal" | "stale", detail: string, reason: DeliverPreIntentReason) => boolean,
    capturedStamp?: AuthorityStamp): Promise<PermissionHandled> {
    const { request } = target, id = request.id, { decisionId } = base;
    const rejectCode = action.choice === "reject" ? { code: action.code } : {};
    const refused = (recorded: boolean) => recorded ? { delivery: "refusal" as const } : {};
    let applicable = false;
    try { applicable = pipeline.applicable(decisionId, request); } catch { applicable = false; }
    if (tracer.enabled) {
      tracer.record(MACHINE, id, "perm.applicable", {
        decisionId,
        authorityHash: authorityOf(pipeline, decisionId).recorded ?? "none",
        applicable,
        site: "gate",
      });
    }
    if (!applicable) {
      refuse("refusal", NOT_APPLICABLE, "not-applicable");
      return { handled: false, reason: NOT_APPLICABLE };
    }
    if (action.choice === "accept" && request.destructive && !action.strongTier) {
      const recorded = refuse("refusal", "A request with the destructive flag is delivered only on a strong verdict.", "destructive-light-tier");
      return { handled: true, result: "undeliverable", decisionId, ...refused(recorded) };
    }
    const option = action.choice === "accept" ? live.accept : live.reject;
    if (option === undefined) {
      const recorded = refuse("refusal", action.choice === "accept" ? "The dialog offers no recognised one-shot accept." : "The dialog offers no recognised one-shot reject.", "missing-one-shot-option");
      return { handled: true, result: "undeliverable", decisionId, ...refused(recorded), ...rejectCode };
    }

    let authorityPermit: EffectPermit | undefined;
    if (this.authority) {
      if (!capturedStamp) {
        refuse("refusal", "Authority stamp was not captured before review.", "not-applicable");
        return { handled: false, reason: NOT_APPLICABLE };
      }
      const acquired = await this.authority.effectGate.acquireEffect(
        capturedStamp,
        (candidate, opts) => this.authority!.coordinator.verifyStamp(candidate, opts),
      );
      if (!acquired.ok) {
        refuse("refusal", acquired.reason, "not-applicable");
        return { handled: false, reason: acquired.reason };
      }
      authorityPermit = acquired.permit;
    }
    try {
      if (this.options.auditGate && !this.gateAllows()) {
        refuse("refusal", AUDIT_HELD, "audit-held");
        return { handled: false, reason: AUDIT_HELD };
      }
      let intent: CommitIntentResult;
      try { intent = store.commitIntent(base); }
      catch {
        if (tracer.enabled) tracer.record(MACHINE, id, "perm.commit1-failed", { decisionId });
        let recorded = false;
        try { recorded = store.recordPreIntent({ ...base, kind: "refusal", detail: INTENT_UNRECORDED }); } catch { recorded = false; }
        return { handled: true, result: "undeliverable", decisionId, ...refused(recorded), ...rejectCode };
      }
      if (intent.status === "fenced") return await this.recoverWith(tracer, target, intent.prior, rejectCode);
      const { attempt } = intent;
      if (tracer.enabled) {
        tracer.record(MACHINE, id, "perm.commit1", {
          decisionId,
          authorityHash: authorityOf(pipeline, decisionId).recorded ?? "none",
          ledger: "intent",
          journal: "intent",
          audit: intent.audited,
        });
      }
      this.unknown.add(id);
      const current = () => {
        if (authorityPermit?.signal.aborted) return false;
        let ok = false;
        try { ok = pipeline.applicable(decisionId, request) && this.gateAllows(); } catch { ok = false; }
        if (tracer.enabled) {
          tracer.record(MACHINE, id, "perm.applicable", {
            decisionId,
            authorityHash: authorityOf(pipeline, decisionId).recorded ?? "none",
            applicable: ok,
            site: "answer",
          });
        }
        return ok;
      };
      this.delivering.set(id, { decisionId, target });
      this.changed();
      if (tracer.enabled) {
        tracer.record(MACHINE, id, "perm.send", {
          decisionId,
          authorityHash: authorityOf(pipeline, decisionId).recorded ?? "none",
          choice: action.choice,
        });
      }

      let answered: "delivered" | "refused" | "uncertain";
      try { answered = await target.answer(option, decisionId, action.choice === "reject" ? action.notice : undefined, current); }
      catch { answered = "uncertain"; }
      finally { this.delivering.delete(id); }
      if (tracer.enabled) tracer.record(MACHINE, id, "perm.answer", { decisionId, answered, refusedBeforeSend: false });

      const kind = answered === "delivered" ? "receipt" as const : answered === "refused" ? "refusal" as const : "uncertain" as const;
      let audited: boolean;
      try { audited = store.commitTerminal({ ...base, attempt, kind }).audited; }
      catch (error) {
        if (tracer.enabled) tracer.record(MACHINE, id, "perm.commit2-failed", { decisionId, cause: classifyStoreError(error) });
        const after = await this.check(tracer, target, "after");
        return { handled: true, result: settled(after.ok), decisionId, delivery: "uncertain", ...rejectCode };
      }
      if (tracer.enabled) tracer.record(MACHINE, id, "perm.commit2", { decisionId, ledger: kind, journal: kind, audit: audited });
      this.unknown.delete(id);
      if (tracer.enabled) tracer.record(MACHINE, id, "perm.unknown-cleared", { decisionId });
      this.changed();

      if (answered === "delivered") {
        return action.choice === "accept"
          ? { handled: true, result: "allowed", decisionId, delivery: "receipt" }
          : { handled: true, result: "rejected", decisionId, code: action.code, delivery: "receipt" };
      }
      const after = await this.check(tracer, target, "after");
      if (answered === "refused") {
        if (after.ok) return { handled: true, result: "undeliverable", decisionId, delivery: "refusal", ...rejectCode };
        if (after.stale) {
          const marked = store.markRefusalStale({ ...base, attempt, detail: after.reason });
          if (marked) {
            if (tracer.enabled) tracer.record(MACHINE, id, "perm.stale-recorded", { decisionId });
          }
          return { handled: true, result: "stale", decisionId, delivery: "refusal", ...rejectCode };
        }
        return { handled: false, reason: after.reason };
      }
      return { handled: true, result: settled(after.ok), decisionId, delivery: "uncertain", ...rejectCode };
    } finally {
      authorityPermit?.release();
    }
  }
}
