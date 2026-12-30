import { createHash } from "node:crypto";
import { PermissionReviewHeld } from "./permission-agent-types.js";
import type {
  PermissionAgentCore,
  PermissionClassMatch,
  PermissionDecideOptions,
  PermissionOutcome,
  PermissionPipeline,
  PermissionRejectRef,
  PermissionRequest,
  PermissionReview,
  PermissionReviewContext,
  PermissionServed,
} from "./permission-agent-types.js";
import type { PermissionDelegationService } from "./permission-delegation.js";
import type { DecisionMonitor } from "./permission-decision-monitor.js";
import type { CoverageResult } from "./permission-delegation-types.js";
import {
  PermissionJournal,
  type PermissionDecision,
  type PermissionDelivery,
  type PermissionTier,
} from "./evidence/permission-journal.js";
import type { EvidenceModule, EvidenceTx } from "./evidence/types.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { AuditGate } from "./audit/types.js";
import type { AuditChainPort } from "./permission-delivery-store.js";
import {
  HOST_REJECT_CODES,
  INTERRUPT_CLASSES,
  isEffectReject,
  isEvidenceReject,
  requesterNotice,
  type InterruptClass,
  type RejectCode,
} from "./permission-policy.js";
import { TeamError } from "./team-workspace.js";

const MODULE = "permission-pipeline";
const JOURNAL_MODULE = "permission-journal";
const DECISIONS = "permission_pipeline_decisions";
const RECEIPTS = "permission_pipeline_receipts";
const DELIVERY_MODULE = "permission-delivery";
const DELIVERY_REQUESTS = "permission_delivery_requests";
const MAX_TEXT = 2_000;

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (text: string) => text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
const sameFamily = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();
const isHostCode = (code: string | undefined) => (HOST_REJECT_CODES as readonly string[]).includes(code ?? "");

export const permissionPipelineModule: EvidenceModule = {
  name: MODULE,
  version: 1,
  readVersion: 1,
  migrate(tx: EvidenceTx) {
    tx.exec(
      `CREATE TABLE IF NOT EXISTS ${DECISIONS} (`
      + "seq INTEGER PRIMARY KEY AUTOINCREMENT, decision_id TEXT NOT NULL UNIQUE, at TEXT NOT NULL, "
      + "project_id TEXT NOT NULL, task_id TEXT NOT NULL, authority_hash TEXT NOT NULL, reuse_key TEXT, "
      + "replayable INTEGER NOT NULL)",
    );
    tx.exec(`CREATE INDEX IF NOT EXISTS permission_pipeline_replay ON ${DECISIONS}(task_id, reuse_key, replayable, seq DESC)`);
    tx.exec(
      `CREATE TABLE IF NOT EXISTS ${RECEIPTS} (`
      + "request_id TEXT PRIMARY KEY, at TEXT NOT NULL, fingerprint TEXT NOT NULL, result_json TEXT NOT NULL)",
    );
  },
};

type DecisionRow = { decision_id: string; project_id: string; task_id: string; authority_hash: string };

export class PermissionPipelineState {
  constructor(private readonly store: EvidenceStore) {
    if (store.status().modules[MODULE] !== "ready") {
      throw new TypeError("The permission-pipeline evidence module must be registered and ready.");
    }
  }

  ready(): boolean {
    const modules = this.store.status().modules;
    return modules[MODULE] === "ready" && modules[JOURNAL_MODULE] === "ready";
  }

  remember(row: {
    decisionId: string; at: string; projectId: string; taskId: string; authorityHash: string;
    reuseKey?: string; replayable: boolean;
  }): void {
    this.store.write(tx => {
      tx.run(
        `INSERT INTO ${DECISIONS} (decision_id,at,project_id,task_id,authority_hash,reuse_key,replayable) VALUES (?,?,?,?,?,?,?)`,
        row.decisionId, row.at, row.projectId, row.taskId, row.authorityHash, row.reuseKey ?? null, row.replayable ? 1 : 0,
      );
    });
  }

  decision(decisionId: string): { projectId: string; taskId: string; authorityHash: string } | undefined {
    const row = this.store.read(db => db.get<DecisionRow>(
      `SELECT decision_id,project_id,task_id,authority_hash FROM ${DECISIONS} WHERE decision_id=?`, decisionId,
    ));
    return row && { projectId: row.project_id, taskId: row.task_id, authorityHash: row.authority_hash };
  }

  latestReplayable(taskId: string, reuseKey: string): string | undefined {
    return this.store.read(db => db.get<{ decision_id: string }>(
      `SELECT decision_id FROM ${DECISIONS} WHERE task_id=? AND reuse_key=? AND replayable=1 ORDER BY seq DESC LIMIT 1`,
      taskId, reuseKey,
    ))?.decision_id;
  }

  receipt(requestId: string): { fingerprint: string; result: unknown } | undefined {
    const row = this.store.read(db => db.get<{ fingerprint: string; result_json: string }>(
      `SELECT fingerprint,result_json FROM ${RECEIPTS} WHERE request_id=?`, requestId,
    ));
    return row && { fingerprint: row.fingerprint, result: JSON.parse(row.result_json) as unknown };
  }

  saveReceipt(requestId: string, at: string, fingerprint: string, result: unknown): void {
    this.store.write(tx => {
      tx.run(
        `INSERT INTO ${RECEIPTS} (request_id,at,fingerprint,result_json) VALUES (?,?,?,?)`,
        requestId, at, fingerprint, JSON.stringify(result),
      );
    });
  }
}

export function openPermissionPipelineState(store: EvidenceStore): PermissionPipelineState | undefined {
  try {
    store.register(permissionPipelineModule);
    return new PermissionPipelineState(store);
  } catch {
    return undefined;
  }
}

type Covered = Extract<CoverageResult, { covered: true }>;
type Reading = { match: PermissionClassMatch | undefined; raised: string[]; inputs: string };
type Coverage = Pick<PermissionDelegationService, "coverage">;
type Validated = {
  verdict: PermissionDecision["verdict"];
  code?: RejectCode;
  interruptClass?: InterruptClass;
  note?: string;
  repeats?: string;
  tiers: PermissionTier[];
  rules: string[];
};

export interface HostPermissionPipelineOptions {
  monitor?: DecisionMonitor;
  core: PermissionAgentCore;
  journal: PermissionJournal;
  delegation: Coverage;
  state: PermissionPipelineState;
  halted?: (projectId: string) => boolean;
  haltEpoch?: (projectId: string) => string | undefined;
  audit?: AuditChainPort | undefined;
  enrollmentEpoch?: (projectId: string) => string | undefined;
  auditGate?: AuditGate;
  now?: () => number;
}

export class HostPermissionPipeline implements PermissionPipeline {
  private readonly monitor?: DecisionMonitor;
  private readonly core: PermissionAgentCore;
  private readonly journal: PermissionJournal;
  private readonly delegation: Coverage;
  private readonly state: PermissionPipelineState;
  private readonly haltedOf: ((projectId: string) => boolean) | undefined;
  private readonly haltEpochOf: ((projectId: string) => string | undefined) | undefined;
  private enrollmentEpochOf: ((projectId: string) => string | undefined) | undefined;
  private readonly auditGate: AuditGate | undefined;
  private readonly clock: () => number;
  private readonly audit: AuditChainPort | undefined;
  private readonly inFlight = new Map<string, { taskId: string; work: Promise<PermissionOutcome> }>();

  constructor(options: HostPermissionPipelineOptions) {
    this.monitor = options.monitor;
    this.core = options.core;
    this.journal = options.journal;
    this.delegation = options.delegation;
    this.state = options.state;
    this.haltedOf = options.halted;
    this.haltEpochOf = options.haltEpoch;
    this.enrollmentEpochOf = options.enrollmentEpoch;
    this.auditGate = options.auditGate;
    this.clock = options.now ?? Date.now;
    this.audit = options.audit;
  }

  useEnrollmentEpoch(fn: (projectId: string) => string | undefined): void {
    this.enrollmentEpochOf = fn;
  }

  private inForce(coverage: Covered): Covered | undefined {
    const epoch = this.haltEpochOf ? this.haltEpochOf(coverage.projectId) : null;
    if (epoch === undefined) return undefined;
    const enrollmentEpoch = this.enrollmentEpochOf ? this.enrollmentEpochOf(coverage.projectId) : null;
    if (enrollmentEpoch === undefined) return undefined;
    const parts: unknown[] = ["permission-authority", coverage.authorityHash, this.core.binding(), epoch];
    if (enrollmentEpoch !== null) parts.push(enrollmentEpoch);
    return { ...coverage, authorityHash: sha256(parts) };
  }

  private read(request: PermissionRequest, coverage: Covered): Reading {
    const rules = this.core.readRules(request, coverage.interruptClasses);
    const match = rules.match, raised = [...new Set(rules.raised)];
    const { title, text } = request.requester.task;
    const inputs = sha256(["permission-review-inputs", title, text, match ? [match.interruptClass, match.rule] : null, [...raised].sort()]);
    return { match, raised, inputs };
  }

  private familyOf(request: PermissionRequest): string | undefined {
    const { provider, model } = request.requester;
    const family = this.core.familyOf({ provider, ...(model ? { model } : {}) });
    return family ? family : undefined;
  }

  halted(projectId: string): boolean {
    try { return this.haltedOf?.(projectId) ?? false; }
    catch { return true; }
  }

  private timestamp() { return new Date(this.clock()).toISOString(); }

  private ready(): boolean {
    try { return this.state.ready() && this.core.readiness().ready; }
    catch { return false; }
  }

  private coverage(projectId: string): { served: true; coverage: Covered } | { served: false; reason: "not-covered" | "not-ready" } {
    let coverage: CoverageResult;
    try { coverage = this.delegation.coverage(projectId); }
    catch { return { served: false, reason: "not-ready" }; }
    if (!coverage.covered) return { served: false, reason: "not-covered" };
    if (!this.ready()) return { served: false, reason: "not-ready" };
    let current: Covered | undefined;
    try { current = this.inForce(coverage); } catch { current = undefined; }
    return current ? { served: true, coverage: current } : { served: false, reason: "not-ready" };
  }

  serves(projectId: string): PermissionServed {
    const result = this.coverage(projectId);
    return result.served ? { served: true } : { served: false, reason: result.reason };
  }

  relayHistoryClean(previous: readonly string[]): boolean {
    try {
      if (!previous.length) return true;
      if (!this.state.ready()) return false;
      for (const { taskId } of this.inFlight.values()) if (previous.includes(taskId)) return false;
      return previous.every(taskId => this.journal.decisions({ taskId, limit: 1 }).length === 0);
    } catch { return false; }
  }

  relayPublicationClear(projectId: string, taskId: string): boolean {
    try {
      if (!this.haltEpochOf || this.haltedOf?.(projectId) !== false) return false;
      const current = this.coverage(projectId);
      if (!current.served) return false;
      for (const request of this.inFlight.values()) if (request.taskId === taskId) return false;
      return this.journal.taskVerdicts(taskId).every(decision => {
        if (decision.projectId !== projectId || decision.verdict !== "allow") return false;
        const recorded = this.state.decision(decision.id);
        if (recorded?.authorityHash !== current.coverage.authorityHash || recorded.projectId !== projectId ||
            recorded.taskId !== taskId) return false;
        const deliveries = this.journal.deliveries(decision.id);
        return deliveries.at(-1)?.kind === "receipt" && deliveries.every(d => d.kind === "intent" || d.kind === "receipt")
          && this.interactiveReceipts(decision.id, deliveries);
      });
    } catch { return false; }
  }

  private interactiveReceipts(decisionId: string, deliveries: PermissionDelivery[]): boolean {
    const store = this.journal.evidenceStore;
    const interactive = deliveries.filter(delivery => delivery.requestId !== undefined);
    if (store.status().modules[DELIVERY_MODULE] !== "ready") return interactive.length === 0;
    const rows = store.read(db => db.all<{ request_id: string; state: string; attempt: number }>(
      `SELECT request_id, state, attempt FROM ${DELIVERY_REQUESTS} WHERE decision_id=?`, decisionId));
    return rows.every(row => row.state === "receipt")
      && interactive.every(delivery => rows.some(row => row.request_id === delivery.requestId && row.attempt === delivery.attempt));
  }

  relayAuthority(projectId: string, previous: readonly string[] = []): string | undefined {
    try {
      if (!this.haltEpochOf || this.haltedOf?.(projectId) !== false) return;
      const current = this.coverage(projectId);
      if (!current.served || !this.relayHistoryClean(previous)) return;
      return sha256(["relay-authority", current.coverage.workspaceId, current.coverage.authorityHash]);
    } catch { return undefined; }
  }

  classOf(request: PermissionRequest): PermissionClassMatch | undefined {
    let classes: readonly string[] = INTERRUPT_CLASSES;
    try {
      const coverage = this.delegation.coverage(request.requester.projectId);
      if (!coverage.covered) return undefined;
      classes = coverage.interruptClasses;
    } catch {}
    return this.core.classify(request, classes);
  }

  async decide(request: PermissionRequest, options: PermissionDecideOptions = {}): Promise<PermissionOutcome> {
    const served = this.coverage(request.requester.projectId);
    if (!served.served) return { kind: "not-served", reason: served.reason };
    if (this.halted(request.requester.projectId)) return { kind: "held" };
    let reading: Reading;
    try { reading = this.read(request, served.coverage); }
    catch { return { kind: "undeliverable", reason: "The permission agent could not read this request." }; }
    const decisionId = decisionIdFor(request, served.coverage.authorityHash, reading.inputs);
    const running = this.inFlight.get(decisionId);
    if (running) return running.work;
    const work = (async (): Promise<PermissionOutcome> => {
      try {
        return this.recordedOutcome(decisionId, request) ?? await this.decideFresh(request, served.coverage, decisionId, reading, options);
      } catch (error) {
        console.warn(`[Infinite] The permission pipeline could not decide a request (${error instanceof Error ? error.name : "error"}).`);
        return { kind: "undeliverable", reason: "The permission agent could not record a decision for this request." };
      }
    })().finally(() => this.inFlight.delete(decisionId));
    this.inFlight.set(decisionId, { taskId: request.requester.taskId, work });
    return work;
  }

  applicable(decisionId: string, request?: PermissionRequest): boolean {
    try {
      if (this.auditGate && !this.auditGate.allows("permission-reuse")) return false;
      const row = this.state.decision(decisionId);
      if (!row || this.halted(row.projectId)) return false;
      const current = this.coverage(row.projectId);
      if (!current.served || current.coverage.authorityHash !== row.authorityHash) return false;
      return request === undefined || decisionIdFor(request, row.authorityHash, this.read(request, current.coverage).inputs) === decisionId;
    } catch {
      return false;
    }
  }

  authorityOf(decisionId: string): { recorded: string | null; current: string | null } {
    try {
      const row = this.state.decision(decisionId);
      if (!row) return { recorded: null, current: null };
      const current = this.coverage(row.projectId);
      return { recorded: row.authorityHash, current: current.served ? current.coverage.authorityHash : null };
    } catch {
      return { recorded: null, current: null };
    }
  }

  recordDelivery(decisionId: string, kind: PermissionDelivery["kind"], detail?: string, onTx?: (tx: EvidenceTx) => void): void {
    const input = { decisionId, at: this.timestamp(), kind, ...(detail === undefined ? {} : { detail: bounded(detail) }) };
    const audit = this.audit;
    if (!audit) return this.journal.appendDelivery(input, onTx);
    this.journal.evidenceStore.write(tx => {
      this.journal.appendDeliveryInTx(tx, input);
      if (onTx) {
        onTx(tx);
      } else {
        audit.appendInTx(tx, {
          action: `permission.delivery.${kind}`, actor: "host:permission-headless", objectId: decisionId,
          detail: { decisionId, channel: "headless", kind },
        });
      }
    });
  }

  taskEnded(taskId: string): void {
    try { this.journal.closeOpenRejects({ taskId, at: this.timestamp(), reason: "task-ended" }); }
    catch { console.warn("[Infinite] The permission journal could not close an ended task's rejects."); }
  }

  private recordedOutcome(decisionId: string, request: PermissionRequest): PermissionOutcome | undefined {
    const decision = this.journal.decision(decisionId);
    if (!decision) return undefined;
    if (!this.state.decision(decisionId)) {
      return { kind: "undeliverable", reason: "The permission agent could not record this decision's authority." };
    }
    if (decision.verdict !== "allow") return this.outcomeOf(decision);
    if (decision.rules.includes(READ_SOURCE)) {
      return { kind: "undeliverable", reason: "The source files that this allow depends on cannot be read again." };
    }
    const family = this.familyOf(request);
    const stillAnswers = !this.journal.isLocked(decision.assignment) && (decision.reuseKey === undefined
      ? this.journal.replayEligible(decisionId, { taskId: decision.taskId, requesterFamily: family })
      : sourceOf(this.replayCandidate(decision.taskId, decision.reuseKey, family)) === sourceOf(decision));
    return stillAnswers ? this.outcomeOf(decision) : { kind: "undeliverable", reason: "The recorded allow no longer answers this request." };
  }

  private async decideFresh(
    request: PermissionRequest,
    coverage: Covered,
    decisionId: string,
    reading: Reading,
    options: PermissionDecideOptions,
  ): Promise<PermissionOutcome> {
    const requester = request.requester;
    const family = this.familyOf(request);
    const reuseKey = request.reuseKey ? reuseKeyFor(request.reuseKey, coverage, reading.inputs) : undefined;
    const base = {
      id: decisionId,
      workspaceId: coverage.workspaceId,
      projectId: requester.projectId,
      taskId: requester.taskId,
      assignment: requester.assignment,
      sessionId: requester.sessionId,
      ...(requester.role ? { role: requester.role } : {}),
      provider: requester.provider,
      ...(family === undefined ? {} : { family }),
      evidenceHash: request.evidenceHash,
      action: { tool: request.tool, summary: bounded(request.action) },
      requestDigest: requestDigestFor(request),
    };

    const match = reading.match;
    if (match) {
      return this.record({ ...base, at: this.timestamp(), rules: [match.rule.startsWith("class:") ? match.rule : `class:${match.rule}`], tiers: [], verdict: "owner", interruptClass: match.interruptClass }, coverage, false);
    }

    if (this.auditGate && !this.auditGate.allows("permission-reuse")) {
      return { kind: "held" };
    }

    const qualification = this.core.qualify(request);
    const canAllow = qualification.qualified && request.shape.oneShotAccept;
    if (!request.shape.oneShotReject) {
      return {
        kind: "undeliverable",
        reason: request.shape.oneShotAccept
          ? "The request offers no one-shot reject, and it cannot be allowed."
          : "The request offers no one-shot accept or reject.",
      };
    }

    if (this.journal.isLocked(requester.assignment)) {
      return this.record({ ...base, at: this.timestamp(), ...(reuseKey ? { reuseKey } : {}), rules: ["host:locked"], tiers: [], verdict: "reject", code: "locked" }, coverage, false);
    }

    if (reuseKey) {
      const candidate = this.replayCandidate(requester.taskId, reuseKey, family);
      if (candidate && (candidate.verdict !== "allow" || canAllow)) {
        return this.record({
          ...base, at: this.timestamp(), reuseKey, rules: ["host:replay"], tiers: [], verdict: candidate.verdict,
          ...(candidate.code === undefined ? {} : { code: candidate.code }), replayOf: candidate.id,
        }, coverage, true);
      }
    }

    const raised = [...reading.raised];
    if (this.journal.hasRejectHistory(requester.assignment)) raised.push("raise:reject-history");
    if (!canAllow) raised.push("not-qualified");

    let readSource = false;
    const collect = options.collect;
    const monitor = this.monitor;
    const context: PermissionReviewContext = {
      requesterFamily: family,
      interruptClasses: coverage.interruptClasses,
      ...(coverage.coverage.direction === undefined ? {} : { direction: coverage.coverage.direction }),
      openRejects: this.journal.openRejects(requester.taskId).map(rejectRef),
      evidenceRejects: this.journal.evidenceRejects(requester.assignment)
        .filter(decision => decision.replayOf === undefined).map(rejectRef),
      raised,
      canAllow,
      ...(collect ? { collect: (paths: string[]) => { readSource = true; return collect(paths); } } : {}),
      held: () => this.halted(requester.projectId) || (!!monitor && !this.currentReview(request, coverage, reading)),
      ...(monitor ? { onDecisionComparison: pending => monitor.observe(decisionId, pending) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    let review: PermissionReview;
    try { review = await this.core.review(request, context); }
    catch (error) {
      if (error instanceof PermissionReviewHeld) return { kind: "held" };
      review = { verdict: "reject", code: "unavailable", tiers: [] };
    }

    const verdict = this.validate(review, { canAllow, raised, family, taskId: requester.taskId });
    const rules = [
      ...raised.map(rule => rule.startsWith("raise:") ? rule : `raise:${rule}`),
      ...(qualification.qualified ? [] : [`qualify:${qualification.reason}`]),
      ...verdict.rules,
      ...(readSource ? [READ_SOURCE] : []),
    ];
    const decision: PermissionDecision = {
      ...base,
      at: this.timestamp(),
      ...(reuseKey ? { reuseKey } : {}),
      rules,
      tiers: verdict.tiers,
      verdict: verdict.verdict,
      ...(verdict.code === undefined ? {} : { code: verdict.code }),
      ...(verdict.interruptClass === undefined ? {} : { interruptClass: verdict.interruptClass }),
      ...(verdict.note === undefined ? {} : { note: verdict.note }),
      ...(verdict.repeats === undefined ? {} : { repeats: verdict.repeats }),
    };
    try {
      return this.record(decision, coverage, !isHostCode(decision.code));
    } catch {
      const { note: _note, repeats: _repeats, code: _code, interruptClass: _class, ...rest } = decision;
      return this.record({
        ...rest, tiers: [], verdict: "reject", code: "unavailable", rules: [...rules, "host:invalid-review:unrecordable"],
      }, coverage, false);
    }
  }

  private currentReview(request: PermissionRequest, coverage: Covered, reading: Reading): boolean {
    try {
      const current = this.coverage(request.requester.projectId);
      return current.served && current.coverage.authorityHash === coverage.authorityHash
        && this.read(request, current.coverage).inputs === reading.inputs;
    } catch { return false; }
  }

  private replayCandidate(taskId: string, reuseKey: string, family: string | undefined): PermissionDecision | undefined {
    const candidateId = this.state.latestReplayable(taskId, reuseKey);
    if (!candidateId) return undefined;
    const candidate = this.journal.decision(candidateId);
    if (!candidate || candidate.verdict === "owner" || candidate.rules.includes(READ_SOURCE)) return undefined;
    return this.journal.replayEligible(candidateId, { taskId, requesterFamily: family }) ? candidate : undefined;
  }

  private validate(
    review: PermissionReview,
    context: { canAllow: boolean; raised: string[]; family: string | undefined; taskId: string },
  ): Validated {
    const tiers = Array.isArray(review?.tiers) ? review.tiers : [];
    const last = tiers.at(-1);
    const strong = last?.tier === "strong";
    const note = typeof review?.note === "string" && review.note.length > 0 ? bounded(review.note) : undefined;
    const invalid = (why: string): Validated => ({ verdict: "reject", code: "unavailable", tiers, rules: [`host:invalid-review:${why}`] });

    if (review?.verdict === "allow") {
      if (!context.canAllow) return invalid("allow-not-qualified");
      if (!last) return invalid("allow-without-turn");
      if (context.raised.length > 0 && !strong) return invalid("raised-light-allow");
      if (strong && (context.family === undefined || sameFamily(last.family, context.family))) return invalid("strong-family");
      return { verdict: "allow", tiers, rules: [], ...(note === undefined ? {} : { note }) };
    }
    if (review?.verdict === "reject") {
      if (review.code === "unavailable") return { verdict: "reject", code: "unavailable", tiers, rules: [], ...(note === undefined ? {} : { note }) };
      if (!isEffectReject(review.code) && !isEvidenceReject(review.code)) return invalid("reject-code");
      if (!strong) return invalid("light-reject");
      const repeats = isEffectReject(review.code) ? this.openRepeat(review.repeats, context.taskId) : undefined;
      return {
        verdict: "reject", code: review.code, tiers,
        rules: review.repeats !== undefined && repeats === undefined ? ["host:repeat-not-counted"] : [],
        ...(note === undefined ? {} : { note }),
        ...(repeats === undefined ? {} : { repeats }),
      };
    }
    if (review?.verdict === "owner") {
      if (!(INTERRUPT_CLASSES as readonly string[]).includes(review.interruptClass ?? "")) return invalid("owner-class");
      if (!strong) return invalid("light-owner");
      return { verdict: "owner", interruptClass: review.interruptClass, tiers, rules: [], ...(note === undefined ? {} : { note }) };
    }
    return invalid("verdict");
  }

  private openRepeat(cited: unknown, taskId: string): string | undefined {
    if (typeof cited !== "string" || cited.length === 0) return undefined;
    const decision = this.journal.decision(cited);
    if (!decision || decision.verdict !== "reject" || !isEffectReject(decision.code)) return undefined;
    const original = decision.repeats ?? decision.id;
    return this.journal.openRejects(taskId).some(open => open.id === original) ? cited : undefined;
  }

  private record(decision: PermissionDecision, coverage: Covered, replayable: boolean): PermissionOutcome {
    this.journal.appendDecision(decision);
    try {
      this.state.remember({
        decisionId: decision.id,
        at: decision.at,
        projectId: decision.projectId,
        taskId: decision.taskId,
        authorityHash: coverage.authorityHash,
        ...(decision.reuseKey === undefined ? {} : { reuseKey: decision.reuseKey }),
        replayable,
      });
    } catch {
      return { kind: "undeliverable", reason: "The permission agent could not record this decision's authority." };
    }
    return this.outcomeOf(this.journal.decision(decision.id) ?? decision);
  }

  private outcomeOf(decision: PermissionDecision): PermissionOutcome {
    if (decision.verdict === "owner") {
      return { kind: "owner", decisionId: decision.id, interruptClass: decision.interruptClass! };
    }
    if (decision.verdict === "reject") {
      return { kind: "reject", decisionId: decision.id, code: decision.code!, notice: requesterNotice(decision.code!) };
    }
    const source = decision.replayOf === undefined ? decision : this.journal.decision(decision.replayOf);
    return { kind: "allow", decisionId: decision.id, strongTier: source?.tiers.at(-1)?.tier === "strong" };
  }
}

const READ_SOURCE = "host:read-source";

function decisionIdFor(request: PermissionRequest, authorityHash: string, inputs: string): string {
  return `pd-${sha256(["permission-decision", request.requester.sessionId, request.id, request.evidenceHash, authorityHash, inputs]).slice(0, 32)}`;
}

function requestDigestFor(request: PermissionRequest): string {
  const raised = request.prompt ? ["prompt", request.prompt.id] : ["request", request.id, request.evidenceHash];
  return sha256(["permission-request", request.requester.sessionId, ...raised]);
}

function reuseKeyFor(requestKey: string, coverage: Covered, inputs: string): string {
  return sha256(["permission-reuse", coverage.projectId, coverage.authorityHash, requestKey, inputs]);
}

function sourceOf(decision: PermissionDecision | undefined): string | undefined {
  return decision && (decision.replayOf ?? decision.id);
}

function rejectRef(decision: PermissionDecision): PermissionRejectRef {
  return { id: decision.id, tool: decision.action.tool, action: decision.action.summary, code: decision.code! };
}

export type PermissionReopenResult = {
  decisionId: string;
  reject: string;
  code: RejectCode;
  assignment: string;
  locked: boolean;
};

export type PermissionUnlockResult = { assignment: string; wasLocked: boolean; locked: boolean };

export class PermissionOwnerControls {
  private readonly clock: () => number;

  constructor(
    private readonly journal: PermissionJournal,
    private readonly state: PermissionPipelineState,
    options: { now?: () => number } = {},
  ) {
    this.clock = options.now ?? Date.now;
  }

  private once<T>(requestId: string, fingerprint: string, act: (at: string) => T): T {
    const receipt = this.state.receipt(requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) {
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different permission action.");
      }
      return receipt.result as T;
    }
    const at = new Date(this.clock()).toISOString();
    const result = act(at);
    this.state.saveReceipt(requestId, at, fingerprint, result);
    return result;
  }

  reopen(decisionId: string, input: { requestId: string }, actor: { deviceId: string }): PermissionReopenResult {
    const fingerprint = sha256(["reopen", decisionId, actor.deviceId]);
    return this.once(input.requestId, fingerprint, at => {
      const decision = this.journal.decision(decisionId);
      if (!decision) throw new TeamError(404, "permission-decision-not-found", "No permission decision has this id.");
      if (decision.verdict !== "reject") {
        throw new TeamError(409, "permission-decision-not-reject", "Only a reject can be reopened.");
      }
      if (isHostCode(decision.code)) {
        throw new TeamError(409, "permission-decision-host-result",
          "This reject is a host result, not a reviewer's reject, so nothing is open to reopen. Release a locked assignment with infinite permissions unlock.");
      }
      this.journal.reopen({ decisionId, at, by: actor.deviceId });
      return {
        decisionId,
        reject: decision.repeats ?? decision.replayOf ?? decision.id,
        code: decision.code!,
        assignment: decision.assignment,
        locked: this.journal.isLocked(decision.assignment),
      };
    });
  }

  unlock(assignment: string, input: { requestId: string }, actor: { deviceId: string }): PermissionUnlockResult {
    const fingerprint = sha256(["unlock", assignment, actor.deviceId]);
    return this.once(input.requestId, fingerprint, at => {
      if (!this.journal.hasRejectHistory(assignment)) {
        throw new TeamError(404, "permission-assignment-not-found", "No permission reject is recorded for this assignment.");
      }
      const wasLocked = this.journal.isLocked(assignment);
      this.journal.unlock({ assignment, at, by: actor.deviceId });
      return { assignment, wasLocked, locked: this.journal.isLocked(assignment) };
    });
  }
}

function directionInForce(delegation: Coverage, projectId: string): string | null | undefined {
  try {
    const coverage = delegation.coverage(projectId);
    return coverage.covered ? coverage.coverage.direction ?? null : undefined;
  } catch {
    return undefined;
  }
}

export function closeRejectsOnDirectionChange<T>(
  delegation: Coverage,
  journal: Pick<PermissionJournal, "closeOpenRejects"> | undefined,
  projectIds: readonly string[],
  act: () => T,
  now: () => number = Date.now,
): T {
  const before = new Map(projectIds.map(projectId => [projectId, directionInForce(delegation, projectId)]));
  const result = act();
  if (!journal) return result;
  for (const projectId of projectIds) {
    const prior = before.get(projectId), next = directionInForce(delegation, projectId);
    if (prior === undefined || next === undefined || prior === next) continue;
    try { journal.closeOpenRejects({ projectId, at: new Date(now()).toISOString(), reason: "direction-changed" }); }
    catch { console.warn("[Infinite] The permission journal could not close open rejects after a direction change."); }
  }
  return result;
}
