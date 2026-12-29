import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { EvidenceModule, EvidenceTx } from "../packages/host/src/evidence/types.js";
import { PermissionJournal, permissionJournalModule, type PermissionTier } from "../packages/host/src/evidence/permission-journal.js";
import { PermissionDelegationService } from "../packages/host/src/permission-delegation.js";
import { HostPermissionPipeline, openPermissionPipelineState } from "../packages/host/src/permission-pipeline.js";
import {
  EvidenceDeliveryStore,
  InteractivePermissionDelivery,
  permissionDeliveryModule,
  type AuditChainPort,
  type CommitIntentResult,
  type PermissionDeliveryStore,
} from "../packages/host/src/permission-delivery.js";
import type {
  PermissionAgentCore,
  PermissionClassMatch,
  PermissionHandled,
  PermissionInteractiveTarget,
  PermissionOutcome,
  PermissionPipeline,
  PermissionRequest,
  PermissionReview,
} from "../packages/host/src/permission-agent-types.js";
import { INTERRUPT_CLASSES } from "../packages/host/src/permission-policy.js";
import type { ProjectGroup } from "../packages/host/src/project-group-types.js";
import type { Config } from "../packages/host/src/types.js";
import { checkPermissionDeliveryTrace, MemoryTraceSink, type TraceViolation } from "./helpers/permission-delivery-trace.js";

export const MUTANTS = [
  "M1-split-commit2-journal-drop",
  "M2-audit-outside-tx",
  "M3-replay-unresolved-intent",
  "M4-send-before-commit1",
  "M5-clear-unknown-on-failed-commit2",
  "M6-claim-receipt-when-commit2-fails",
  "M7-skip-live-applicable-recheck",
  "M8-allow-destructive-on-light-tier",
] as const;
export type MutantId = typeof MUTANTS[number];
export type Violation = { invariant: string; step: number; detail: string };
export type SeedResult = { seed: number; violations: Violation[]; trace: TraceViolation[]; stats: Record<string, number> };

type Rand = { next(): number; chance(p: number): boolean; int(lo: number, hi: number): number; pick<T>(items: readonly T[]): T };
type Kind = "routine" | "raised" | "destructive-strong" | "destructive-light" | "effect-reject" | "evidence-reject"
  | "repeat-reject" | "persistent-only" | "trust" | "class" | "unserved";
type Cause = "busy" | "full" | "io";
type Fault = { at: "before" | "during" | "after"; cause: Cause };
type Cut = "C0a" | "C0b" | "C2" | "C3a" | "C3b" | "C4" | "C6";
type Plan = {
  cut?: Cut; commit1?: Fault; fallbackOutage?: boolean; commit2?: Fault; answer: "deliver" | "refuse" | "drop";
  retire?: "revoke" | "halt" | "audit"; closeOn?: number; humanOn?: number; noAccept?: boolean; noReject?: boolean;
};
type Sim = {
  request: PermissionRequest; kind: Kind; forbidden: "all" | "accept" | null; open: boolean;
  dispatches: number; acceptDispatches: number; batches: number; keys: number; dispatchKeys: number; fenced: boolean;
};
type Answered = "delivered" | "refused" | "uncertain";

const MACHINE = "permission-delivery";
const ALPHA = "alpha-app";
const BETA = "beta-app";
const TASKS = ["task-1", "task-2", "task-3"];
const SESSIONS = ["session-1", "session-2", "session-3"];
const ACTOR = { deviceId: "owner-device" };
const STARTED = "2026-11-14T12:00:00.000Z";
const ENDED = "2026-11-14T12:00:01.000Z";
const LIGHT: PermissionTier = { tier: "light", profileId: "light-profile", family: "alpha", startedAt: STARTED, endedAt: ENDED };
const STRONG: PermissionTier = { tier: "strong", profileId: "strong-gamma", family: "gamma", startedAt: STARTED, endedAt: ENDED };
const CUTS: readonly Cut[] = ["C0a", "C0b", "C2", "C3a", "C3b", "C4", "C6"];
const CAUSES: readonly Cause[] = ["busy", "full", "io"];
const KINDS: ReadonlyArray<readonly [number, Kind]> = [
  [25, "routine"], [10, "raised"], [7, "destructive-strong"], [8, "destructive-light"], [8, "effect-reject"], [5, "evidence-reject"],
  [5, "repeat-reject"], [4, "persistent-only"], [4, "trust"], [10, "class"], [5, "unserved"],
];
const frozen = <T>() => new Promise<T>(() => {});
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function rand(seed: number): Rand {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { next, chance: p => next() < p, int, pick: items => items[int(0, items.length - 1)]! };
}

function weighted<T>(r: Rand, table: ReadonlyArray<readonly [number, T]>): T {
  let roll = r.next() * table.reduce((sum, [weight]) => sum + weight, 0);
  for (const [weight, value] of table) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return table.at(-1)![1];
}

function sqlFault(cause: Cause): Error {
  const text = { busy: ["SQLITE_BUSY", "database is locked"], full: ["SQLITE_FULL", "database or disk is full"], io: ["SQLITE_IOERR", "disk I/O error"] }[cause];
  return Object.assign(new Error(text[1]), { code: text[0] });
}

const group = (id: string, projectId: string): ProjectGroup => ({
  id, name: id, kind: "owner", hidden: false, implicit: false, revision: 1,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  repos: [{ projectId, name: projectId, path: "project-root", checkouts: [{ projectId, name: projectId, path: "project-root", primary: true, teamReady: false }] }],
});
const GROUPS = [group("workspace-one", ALPHA), group("workspace-two", BETA)];
const containing = (projectId: string) => {
  const found = GROUPS.find(entry => entry.repos.some(repo => repo.projectId === projectId));
  return found ? { id: found.id, name: found.name } : undefined;
};
const groups = {
  list: () => ({ groups: GROUPS, suggestions: [] }),
  containing,
  ownerMoveMark: () => "moves:0",
  storedHolder: (projectId: string) => containing(projectId)?.id,
};

class Halts extends Set<string> {
  readonly epochs = new Map<string, string>();
  counter = 0;
  epoch(projectId: string) { return this.epochs.get(projectId) ?? "never"; }
  add(projectId: string) {
    if (!this.has(projectId)) this.epochs?.set(projectId, `halt-${++this.counter}`);
    return super.add(projectId);
  }
  delete(projectId: string) {
    if (this.has(projectId)) this.epochs.set(projectId, `release-${++this.counter}`);
    return super.delete(projectId);
  }
}

class SimCore implements PermissionAgentCore {
  readonly classes = new Map<string, PermissionClassMatch>();
  readonly outside = new Set<string>();
  readonly reviews = new Map<string, () => PermissionReview>();
  binding() { return "rules-sim"; }
  readiness() { return { ready: true, reasons: [] }; }
  familyOf(profile: { provider: string; model?: string }) { return profile.model === "model-alpha" ? "alpha" : undefined; }
  classify(request: PermissionRequest) { return this.classes.get(request.action); }
  qualify(request: PermissionRequest) {
    if (!request.shape.oneShotAccept) return { qualified: false as const, reason: "no-one-shot-accept" as const };
    if (!request.shape.oneShotReject) return { qualified: false as const, reason: "no-one-shot-reject" as const };
    return { qualified: true as const };
  }
  raise(request: PermissionRequest) {
    return [...(request.destructive ? ["destructive"] : []), ...(this.outside.has(request.action) ? ["outside-root"] : [])];
  }
  readRules(request: PermissionRequest) { return { match: this.classify(request), raised: this.raise(request) }; }
  async review(request: PermissionRequest): Promise<PermissionReview> {
    return (this.reviews.get(request.action) ?? (() => ({ verdict: "reject", code: "uncertain", tiers: [STRONG] }) as PermissionReview))();
  }
}

const testAuditModule: EvidenceModule = {
  name: "test-audit-chain",
  version: 1,
  readVersion: 1,
  migrate(tx: EvidenceTx) {
    tx.exec("CREATE TABLE IF NOT EXISTS test_audit_chain (seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, "
      + "object_id TEXT NOT NULL, request_id TEXT, attempt INTEGER, kind TEXT NOT NULL, hash TEXT NOT NULL, prev_hash TEXT, created_at TEXT NOT NULL)");
  },
};

class TestAuditChain implements AuditChainPort {
  appendInTx(tx: EvidenceTx, entry: Parameters<AuditChainPort["appendInTx"]>[1]) {
    const prev = tx.get<{ hash: string }>("SELECT hash FROM test_audit_chain ORDER BY seq DESC LIMIT 1");
    const createdAt = new Date().toISOString();
    const hash = sha([prev?.hash ?? null, entry.action, entry.objectId, entry.detail]);
    const { lastInsertRowid } = tx.run(
      "INSERT INTO test_audit_chain (action, object_id, request_id, attempt, kind, hash, prev_hash, created_at) VALUES (?,?,?,?,?,?,?,?)",
      entry.action, entry.objectId, entry.detail.requestId ?? null, entry.detail.attempt ?? null, entry.detail.kind, hash, prev?.hash ?? null, createdAt);
    return { seq: lastInsertRowid, hash, prevHash: prev?.hash ?? null, createdAt };
  }
}

export class DeliveryWorld {
  readonly violations: Violation[] = [];
  readonly sink = new MemoryTraceSink();
  readonly stats: Record<string, number> = {};
  readonly r: Rand;
  private readonly mutant: MutantId | undefined;
  private readonly root: string;
  private readonly config: Config;
  private readonly key = randomBytes(32);
  private readonly core = new SimCore();
  private readonly halts = new Halts();
  private readonly sims = new Map<string, Sim>();
  private readonly recent: string[] = [];
  private readonly expectedUnknown = new Set<string>();
  private readonly stepReceipt = new Set<string>();
  private readonly stepCommit2Failed = new Set<string>();
  private readonly answered = new Map<string, Answered>();
  private readonly touched = new Set<string>();
  private delegated = false;
  private auditHold = false;
  private direction = 0;
  private serial = 0;
  private tick = Date.UTC(2026, 10, 14, 12);
  private time = Date.UTC(2026, 10, 14, 12);
  private stepIndex = 0;
  private armed: Fault | undefined;
  private plan: Plan | undefined;
  private active: Sim | undefined;
  private commit1Threw = false;
  private inCommit2 = false;
  private getFault: string | undefined;
  private alive = true;
  private crashed: (() => void) | undefined;
  private early: Promise<Answered> | undefined;
  private store!: EvidenceStore;
  private journal!: PermissionJournal;
  private delegation!: PermissionDelegationService;
  private pipeline!: HostPermissionPipeline;
  private service!: InteractivePermissionDelivery;
  private readonly clock = () => (this.tick += 1000);

  constructor(seed: number, mutant?: MutantId) {
    this.r = rand(seed);
    this.mutant = mutant;
    this.root = mkdtempSync(join(tmpdir(), "permission-delivery-sim-"));
    this.config = { stateDir: join(this.root, "state"), projects: [ALPHA, BETA].map(id => ({ id, name: id, path: join(this.root, id) })) } as Config;
    this.open();
    this.delegate();
  }

  close() {
    try { this.store.close(); } catch {}
    rmSync(this.root, { recursive: true, force: true });
  }

  async step(index: number) {
    this.stepIndex = index;
    this.touched.clear();
    const roll = this.r.next();
    if (roll < 0.45 || this.sims.size === 0) await this.handle(this.create());
    else if (roll < 0.75) {
      if (this.r.chance(0.7)) this.time += 31_000;
      await this.handle(this.pick());
    } else if (roll < 0.88) this.authority();
    else if (roll < 0.93) {
      this.crash("idle");
      this.restart();
    } else if (roll < 0.945) await this.evict();
    else {
      this.time += 31_000;
      await this.handle(this.pick());
    }
    this.observe();
    this.checkInvariants();
  }

  hasViolation(invariant: string) { return this.violations.some(entry => entry.invariant === invariant); }

  private fail(invariant: string, detail: string) {
    this.violations.push({ invariant, step: this.stepIndex, detail });
  }

  private count(name: string) { this.stats[name] = (this.stats[name] ?? 0) + 1; }

  private uuid(): string {
    const hex = (n: number) => Array.from({ length: n }, () => this.r.int(0, 15).toString(16)).join("");
    return `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`;
  }

  private unknown(): Set<string> {
    return (this.service as unknown as { unknown: Set<string> }).unknown;
  }

  private open() {
    this.sink.gen += 1;
    this.sink.alive = true;
    this.alive = true;
    const store = new EvidenceStore({ databasePath: evidenceDatabasePath(this.config.stateDir), vaultKey: this.key });
    store.register(permissionJournalModule);
    store.register(permissionDeliveryModule);
    store.register(testAuditModule);
    this.store = store;
    this.journal = new PermissionJournal(store);
    const state = openPermissionPipelineState(store);
    if (!state) throw new Error("The pipeline evidence module did not open.");
    this.delegation = new PermissionDelegationService(this.config, this.key, groups, { now: this.clock });
    this.pipeline = new HostPermissionPipeline({
      core: this.core, journal: this.journal, delegation: this.delegation, state, now: this.clock,
      halted: projectId => this.halts.has(projectId), haltEpoch: projectId => this.halts.epoch(projectId),
    });
    this.installFaults(store);
    const chain = new TestAuditChain();
    const audit: AuditChainPort = this.mutant === "M2-audit-outside-tx"
      ? { appendInTx: (tx, entry) => this.inCommit2 && entry.action === "permission.delivery.refusal" ? { seq: 0, hash: "", prevHash: null, createdAt: "" } : chain.appendInTx(tx, entry) }
      : chain;
    const real = new EvidenceDeliveryStore({ store, journal: this.journal, audit, now: this.clock });
    this.service = new InteractivePermissionDelivery({
      pipeline: () => this.view, store: this.wrap(real, store), tracer: this.sink.tracer(this.sink.gen),
      auditGate: { allows: () => !this.auditHold }, now: () => this.time,
    });
    this.expectedUnknown.clear();
  }

  private truth(request: PermissionRequest): PermissionRequest {
    return this.sims.get(request.id)?.request ?? request;
  }

  private readonly view: PermissionPipeline = {
    serves: projectId => this.pipeline.serves(projectId),
    relayHistoryClean: previous => this.pipeline.relayHistoryClean(previous),
    relayPublicationClear: (projectId, taskId) => this.pipeline.relayPublicationClear(projectId, taskId),
    relayAuthority: (projectId, previous) => this.pipeline.relayAuthority(projectId, previous),
    classOf: request => this.pipeline.classOf(this.truth(request)),
    decide: async (request, options) => {
      const outcome: PermissionOutcome = await this.pipeline.decide(this.truth(request), options);
      const light = this.sims.get(request.id)?.kind === "destructive-light" && outcome.kind === "reject";
      return light ? { kind: "allow", decisionId: outcome.decisionId, strongTier: false } : outcome;
    },
    applicable: (decisionId, request) => this.pipeline.applicable(decisionId, request && this.truth(request)),
    halted: projectId => this.pipeline.halted(projectId),
    authorityOf: decisionId => this.pipeline.authorityOf(decisionId),
    recordDelivery: (decisionId, kind, detail) => this.pipeline.recordDelivery(decisionId, kind, detail),
    taskEnded: taskId => this.pipeline.taskEnded(taskId),
  };

  private crash(cut: string) {
    if (!this.alive) return;
    this.count(`cut:${cut}`);
    this.sink.push("host", "host", "host.crash", { cut });
    this.alive = false;
    this.sink.alive = false;
    try { this.store.close(); } catch {}
    this.crashed?.();
  }

  private restart() {
    this.open();
    this.sink.push("host", "host", "host.restart", {});
  }

  private installFaults(store: EvidenceStore) {
    const write = store.write.bind(store);
    store.write = (<T>(fn: (tx: EvidenceTx) => T): T => {
      const fault = this.armed;
      if (!fault) return write(fn);
      this.armed = undefined;
      this.count(`fault:${fault.at}:${fault.cause}`);
      if (fault.at === "before") throw sqlFault(fault.cause);
      if (fault.at === "during") return write(tx => { fn(tx); throw sqlFault(fault.cause); });
      write(fn);
      throw sqlFault(fault.cause);
    }) as EvidenceStore["write"];
  }

  private settled(requestId: string, kind: string) {
    this.count(`commit2:${kind}`);
    this.expectedUnknown.delete(requestId);
    if (kind === "receipt") this.stepReceipt.add(requestId);
  }

  private wrap(real: EvidenceDeliveryStore, store: EvidenceStore): PermissionDeliveryStore {
    return {
      get: requestId => {
        if (this.getFault === requestId) {
          this.getFault = undefined;
          this.count("get:faulted");
          throw sqlFault("io");
        }
        const found = real.get(requestId);
        return this.mutant === "M3-replay-unresolved-intent" && found?.state === "intent" ? undefined : found;
      },
      recordPreIntent: input => {
        if (this.commit1Threw && this.plan?.fallbackOutage) this.armed = { at: "during", cause: "io" };
        const recorded = real.recordPreIntent(input);
        this.armed = undefined;
        if (recorded) this.count(`pre-intent:${input.kind}`);
        if (recorded && this.plan?.cut === "C0b") this.crash("C0b");
        return recorded;
      },
      commitIntent: input => {
        if (this.mutant === "M4-send-before-commit1" && this.active && this.plan) {
          this.early = this.answer(this.active, this.plan, input.choice === "accept" ? 0 : 1, input.decisionId, () => true);
        }
        this.armed = this.plan?.commit1;
        let result: CommitIntentResult;
        try { result = real.commitIntent(input); }
        catch (error) { this.commit1Threw = true; this.count("commit1:failed"); throw error; }
        finally { this.armed = undefined; }
        if (this.mutant === "M3-replay-unresolved-intent" && result.status === "fenced") {
          result = { status: "committed", attempt: result.prior.attempt, journalSeq: 0, audited: true };
        }
        if (result.status === "committed") this.count("commit1");
        if (this.plan?.cut === "C2") this.crash("C2");
        return result;
      },
      commitTerminal: input => {
        if (this.plan?.cut === "C4") {
          this.crash(`C4${input.kind === "receipt" ? "a" : input.kind === "refusal" ? "b" : "c"}`);
          throw new Error("The host stopped.");
        }
        if (this.mutant === "M1-split-commit2-journal-drop") {
          store.write(tx => {
            tx.run("UPDATE permission_delivery_requests SET state=? WHERE request_id=? AND attempt=?", input.kind, input.requestId, input.attempt);
          });
          this.settled(input.requestId, input.kind);
          return { journalSeq: 0, audited: true };
        }
        this.armed = this.plan?.commit2;
        this.inCommit2 = true;
        try {
          const result = real.commitTerminal(input);
          this.settled(input.requestId, input.kind);
          if (this.plan?.cut === "C6") this.crash("C6");
          return result;
        } catch (error) {
          if (this.alive) {
            this.count("commit2:failed");
            this.expectedUnknown.add(input.requestId);
            this.stepCommit2Failed.add(input.requestId);
          }
          throw error;
        } finally {
          this.armed = undefined;
          this.inCommit2 = false;
        }
      },
      markRefusalStale: input => real.markRefusalStale(input),
    };
  }

  private planFor(): Plan {
    const r = this.r;
    const plan: Plan = { answer: weighted(r, [[65, "deliver"], [20, "refuse"], [15, "drop"]] as const) };
    if (r.chance(0.25)) plan.cut = r.pick(CUTS);
    else if (r.chance(0.09)) {
      plan.commit1 = { at: r.chance(0.35) ? "after" : r.pick(["before", "during"] as const), cause: r.pick(CAUSES) };
      plan.fallbackOutage = r.chance(0.3);
    } else if (r.chance(0.12)) plan.commit2 = { at: r.pick(["before", "during"] as const), cause: r.pick(CAUSES) };
    if (r.chance(0.08)) plan.retire = r.pick(["revoke", "halt", "audit"] as const);
    if (r.chance(0.12)) plan.closeOn = r.int(1, 3);
    if (r.chance(0.08)) plan.humanOn = r.int(1, 3);
    if (r.chance(0.04)) plan.noAccept = true;
    if (r.chance(0.04)) plan.noReject = true;
    return plan;
  }

  private create(): Sim {
    const r = this.r, n = ++this.serial;
    const kind = weighted(r, KINDS);
    const taskId = r.pick(TASKS), sessionId = r.pick(SESSIONS), action = `cmd-${n}`;
    const destructive = kind === "destructive-light" || kind === "destructive-strong";
    const request: PermissionRequest = {
      id: `${sessionId}:${n}:${sha([this.r.next(), n]).slice(0, 8)}`,
      requester: {
        kind: "team-member", sessionId, projectId: kind === "unserved" ? BETA : ALPHA, taskId, assignment: `${taskId}:builder`,
        role: "builder", provider: "provider-a", model: "model-alpha", sessionRoot: "/workspace/session-root", scratchRoots: [],
        task: { title: "Build the feature", text: "Build the feature and run its checks." },
      },
      tool: "Bash",
      input: { command: action },
      action,
      prompt: {
        id: n, kind: "permission", title: "Would you like to run the following command?", detail: `$ ${action}`, options: [
          { index: 0, label: "Yes, proceed", role: "accept" }, { index: 1, label: "No, and tell the agent what to do differently", role: "reject-with-feedback" },
        ], acceptsText: true, source: "screen", hash: sha(["prompt", n]), pinned: true,
      },
      ...(destructive ? { destructive: { pattern: "rm -rf" } } : {}),
      shape: {
        completeEvidence: true, oneShotAccept: kind !== "persistent-only", oneShotReject: true,
        persistentOnly: kind === "persistent-only", trustPrompt: kind === "trust",
      },
      evidenceHash: sha(["evidence", action]),
      reuseKey: `reuse:${action}`,
    };
    const allow = (tiers: PermissionTier[]) => () => ({ verdict: "allow", tiers }) as PermissionReview;
    if (kind === "routine" || kind === "destructive-light" || kind === "unserved") this.core.reviews.set(action, allow([LIGHT]));
    if (kind === "raised" || kind === "destructive-strong") this.core.reviews.set(action, allow([LIGHT, STRONG]));
    if (kind === "raised") this.core.outside.add(action);
    if (kind === "effect-reject") this.core.reviews.set(action, () => ({ verdict: "reject", code: "unsafe", tiers: [STRONG] }));
    if (kind === "evidence-reject") this.core.reviews.set(action, () => ({ verdict: "reject", code: "incomplete", tiers: [STRONG] }));
    if (kind === "repeat-reject") {
      this.core.reviews.set(action, () => {
        const repeats = this.journal.openRejects(taskId)[0]?.id;
        return { verdict: "reject", code: "unsafe", tiers: [STRONG], ...(repeats ? { repeats } : {}) };
      });
    }
    if (kind === "persistent-only" || kind === "trust") this.core.classes.set(action, { interruptClass: "global-or-account-settings", rule: "settings-prompt" });
    if (kind === "class") {
      const interruptClass = r.pick(INTERRUPT_CLASSES);
      this.core.classes.set(action, { interruptClass, rule: `rule-${interruptClass}` });
    }
    const forbidden = ["destructive-light", "persistent-only", "trust", "class", "unserved"].includes(kind) ? "all" : null;
    const sim: Sim = { request, kind, forbidden, open: true, dispatches: 0, acceptDispatches: 0, batches: 0, keys: 0, dispatchKeys: 0, fenced: false };
    this.sims.set(request.id, sim);
    this.count(`kind:${kind}`);
    if (forbidden) this.sink.push("harness", request.id, "request.forbidden", { scope: forbidden });
    return sim;
  }

  private pick(): Sim {
    const id = this.recent.length && this.r.chance(0.6) ? this.r.pick(this.recent) : this.r.pick([...this.sims.keys()]);
    return this.sims.get(id)!;
  }

  private delegate(direction?: string) {
    this.delegation.delegate("workspace-one", { requestId: this.uuid(), ...(direction ? { direction } : {}) }, ACTOR);
    this.delegated = true;
  }

  private retire(kind: "revoke" | "halt" | "audit") {
    this.count(`retire:${kind}`);
    if (kind === "revoke") {
      if (this.delegated) this.delegation.revoke("workspace-one", { requestId: this.uuid() }, ACTOR);
      this.delegated = false;
    } else if (kind === "halt") this.halts.add(ALPHA);
    else this.auditHold = true;
  }

  private authority() {
    if (!this.delegated) { this.count("authority:delegate"); return this.delegate(); }
    if (this.halts.has(ALPHA)) { this.count("authority:release"); this.halts.delete(ALPHA); return; }
    if (this.auditHold) { this.count("authority:unhold"); this.auditHold = false; return; }
    const kind = this.r.pick(["revoke", "direction", "halt", "audit"] as const);
    if (kind === "direction") { this.count("authority:direction"); return this.delegate(`Direction ${++this.direction}`); }
    this.retire(kind);
  }

  private async evict() {
    this.count("evict");
    const n = ++this.serial;
    const first = [...this.sims.values()][0]!.request;
    for (let index = 0; index < 2049; index++) {
      const { prompt: _prompt, ...base } = first;
      const request: PermissionRequest = { ...base, id: `evict:${n}:${index}`, requester: { ...first.requester, projectId: BETA } };
      await this.service.handle({ request, check: async () => ({ ok: true, accept: 0, reject: 1 }), answer: async () => "refused" });
    }
  }

  private async answer(sim: Sim, plan: Plan, option: number, decisionId: string, current: () => boolean): Promise<Answered> {
    const gen = this.sink.gen, id = sim.request.id;
    sim.dispatches += 1;
    if (option === 0) sim.acceptDispatches += 1;
    sim.fenced = false;
    sim.dispatchKeys = 0;
    this.count("dispatch");
    this.sink.push("worker", id, "worker.dispatch", { decisionId, option });
    this.probe(id, decisionId);
    if (!sim.open || plan.answer === "refuse") return "refused";
    if (plan.cut === "C3a") { this.crash("C3a"); return frozen(); }
    let retired = false, fenceConfirmed = false;
    if (plan.retire) {
      this.retire(plan.retire);
      retired = true;
      fenceConfirmed = this.mutant === "M7-skip-live-applicable-recheck" ? true : await this.service.fenceRetired();
      if (!this.alive || gen !== this.sink.gen) return frozen();
    }
    let allowed = false;
    try { allowed = current(); } catch { allowed = false; }
    if (!allowed || sim.fenced) return "refused";
    const write = (keys: number) => {
      sim.keys += keys;
      sim.dispatchKeys += keys;
      sim.batches += 1;
      this.sink.push("worker", id, "worker.keys", { keys, retired, fenceConfirmed });
      if (retired && fenceConfirmed) this.fail("I7", `${id} wrote ${keys} keys under retired authority while the fence reported success`);
    };
    if (plan.cut === "C3b") { write(1); this.crash("C3b"); return frozen(); }
    if (plan.answer === "drop") { write(1); return "uncertain"; }
    write(2);
    sim.open = false;
    return "delivered";
  }

  private probe(id: string, decisionId: string) {
    const row = this.store.read(db => db.get<{ state: string; attempt: number; decision_id: string }>(
      "SELECT state, attempt, decision_id FROM permission_delivery_requests WHERE request_id=?", id));
    const tail = row && this.store.read(db => db.get<{ kind: string; decision_id: string }>(
      "SELECT kind, decision_id FROM permission_deliveries WHERE request_id=? AND attempt=? ORDER BY seq DESC LIMIT 1", id, row.attempt));
    if (row?.state !== "intent" || tail?.kind !== "intent" || row.decision_id !== decisionId || tail.decision_id !== decisionId) {
      this.fail("I4", `${id} dispatched ${decisionId} with ledger ${row?.state ?? "none"} journal ${tail?.kind ?? "none"}`);
    }
    if (!this.unknown().has(id)) this.fail("I5", `${id} dispatched without the unknown latch`);
  }

  private target(sim: Sim, plan: Plan): PermissionInteractiveTarget {
    const gen = this.sink.gen;
    let checks = 0;
    const request = this.mutant === "M8-allow-destructive-on-light-tier" && sim.kind === "destructive-light"
      ? (({ destructive: _destructive, ...rest }) => rest)(sim.request) as PermissionRequest
      : sim.request;
    const dead = () => !this.alive || gen !== this.sink.gen;
    return {
      request,
      check: async () => {
        if (dead()) return frozen();
        checks += 1;
        if (plan.cut === "C0a" && checks === 2) { this.crash("C0a"); return frozen(); }
        if (plan.closeOn !== undefined && checks >= plan.closeOn) sim.open = false;
        if (!sim.open) return { ok: false, stale: true, reason: "The permission dialog changed or closed." };
        if (plan.humanOn === checks) return { ok: false, stale: false, reason: "A person holds input control of the session." };
        return { ok: true, ...(plan.noAccept ? {} : { accept: 0 }), ...(plan.noReject ? {} : { reject: 1 }) };
      },
      answer: async (option, decisionId, _notice, current) => {
        if (dead()) return frozen();
        const early = this.early;
        this.early = undefined;
        const live = this.mutant === "M7-skip-live-applicable-recheck" ? () => true : current ?? (() => true);
        const answered = await (early ?? this.answer(sim, plan, option, decisionId, live));
        this.answered.set(sim.request.id, answered);
        return answered;
      },
      fence: async () => {
        if (sim.dispatchKeys > 0) return false;
        sim.fenced = true;
        return true;
      },
    };
  }

  private async handle(sim: Sim) {
    const id = sim.request.id, plan = this.planFor();
    this.touched.add(id);
    this.recent.push(id);
    if (this.recent.length > 6) this.recent.shift();
    this.plan = plan;
    this.active = sim;
    this.commit1Threw = false;
    this.stepReceipt.clear();
    this.stepCommit2Failed.clear();
    const latched = this.expectedUnknown.has(id) && this.pipeline.serves(sim.request.requester.projectId).served && this.r.chance(0.5);
    if (latched) {
      this.getFault = id;
      (this.service as unknown as { finished: Map<string, unknown> }).finished.delete(id);
      this.count("evict:latched");
    }
    const dispatchesBefore = sim.dispatches, eventsBefore = this.sink.events.length;
    const seqBefore = this.store.read(db => db.get<{ n: number | null }>("SELECT MAX(seq) AS n FROM permission_deliveries"))?.n ?? 0;
    const crashed = new Promise<"crashed">(resolve => { this.crashed = () => resolve("crashed"); });
    const raced = await Promise.race([this.service.handle(this.target(sim, plan)), crashed]);
    this.plan = undefined;
    this.active = undefined;
    this.crashed = undefined;
    this.early = undefined;
    const faultMissed = this.getFault !== undefined;
    this.getFault = undefined;
    if (raced === "crashed" || !this.alive) { this.restart(); return; }
    const ran = this.sink.events.slice(eventsBefore).some(event => event.entity === id && event.kind.startsWith("perm."));
    const result = this.mutate(id, raced);
    if (latched && (faultMissed || !(result.handled && result.delivery === "uncertain") || sim.dispatches !== dispatchesBefore)) {
      this.fail("I5", `${id} held the unknown latch but its recovery with an unreadable ledger returned ${JSON.stringify(result)}`);
    }
    this.count(`result:${result.handled ? `${result.result}:${result.delivery ?? "none"}` : "not-handled"}`);
    this.sink.push(MACHINE, id, "perm.result", { delivery: result.handled ? result.delivery ?? null : null });
    if (result.handled && result.delivery === "receipt" && (this.ledger(id) !== "receipt" || this.journalTail(id) !== "receipt")) {
      this.fail("I6", `${id} reported a receipt while SQLite holds ledger ${this.ledger(id)} journal ${this.journalTail(id)}`);
    }
    if (this.stepReceipt.has(id) && !(result.handled && result.delivery === "receipt")) this.fail("I6", `${id} committed a receipt and reported ${JSON.stringify(result)}`);
    if (this.stepCommit2Failed.has(id) && !(result.handled && result.delivery === "uncertain")) {
      this.fail("I6", `${id} failed its terminal commit and reported ${JSON.stringify(result)}`);
    }
    if (ran && result.handled && result.delivery === "refusal") {
      const written = this.store.read(db => db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM permission_deliveries WHERE request_id=? AND decision_id=? AND seq>? AND kind IN ('refusal','stale')",
        id, result.decisionId ?? "", seqBefore))?.n ?? 0;
      const ledger = this.ledger(id);
      if (written === 0 || (ledger !== "refusal" && ledger !== "stale")) this.fail("I6", `${id} reported a refusal that this attempt did not commit (ledger ${ledger})`);
    }
  }

  private mutate(id: string, result: PermissionHandled): PermissionHandled {
    if (this.mutant === "M5-clear-unknown-on-failed-commit2" && this.stepCommit2Failed.has(id)) {
      this.unknown().delete(id);
      this.sink.push(MACHINE, id, "perm.unknown-cleared", { decisionId: result.handled ? result.decisionId ?? null : null });
    }
    if (this.mutant === "M6-claim-receipt-when-commit2-fails" && this.stepCommit2Failed.has(id) && this.answered.get(id) === "delivered"
      && result.handled && result.delivery === "uncertain" && result.decisionId) {
      return { handled: true, result: "allowed", decisionId: result.decisionId, delivery: "receipt" };
    }
    return result;
  }

  private ledger(id: string): string | null {
    return this.store.read(db => db.get<{ state: string }>("SELECT state FROM permission_delivery_requests WHERE request_id=?", id))?.state ?? null;
  }

  private journalTail(id: string): string | null {
    return this.store.read(db => db.get<{ kind: string }>("SELECT kind FROM permission_deliveries WHERE request_id=? ORDER BY seq DESC LIMIT 1", id))?.kind ?? null;
  }

  private observe() {
    for (const id of this.touched) {
      const audit = this.store.read(db => db.get<{ kind: string }>("SELECT kind FROM test_audit_chain WHERE request_id=? ORDER BY seq DESC LIMIT 1", id))?.kind ?? null;
      this.sink.push("harness", id, "perm.observed", { ledger: this.ledger(id), journal: this.journalTail(id), audit });
    }
  }

  private checkInvariants() {
    const db = <T>(sql: string, ...params: Array<string | number>) => this.store.read(view => view.all<T>(sql, ...params));
    const ledger = db<{ request_id: string; decision_id: string; state: string; attempt: number }>("SELECT request_id, decision_id, state, attempt FROM permission_delivery_requests");
    const journal = db<{ seq: number; request_id: string; decision_id: string; attempt: number; kind: string }>(
      "SELECT seq, request_id, decision_id, attempt, kind FROM permission_deliveries WHERE request_id IS NOT NULL ORDER BY seq");
    const byRequest = new Map(ledger.map(row => [row.request_id, row]));
    for (const row of ledger) {
      const tail = journal.filter(entry => entry.request_id === row.request_id).at(-1);
      if (!tail || tail.attempt !== row.attempt || tail.decision_id !== row.decision_id || tail.kind !== row.state) {
        this.fail("I1", `${row.request_id} ledger ${row.state}#${row.attempt} journal ${tail?.kind ?? "none"}#${tail?.attempt ?? "-"}`);
      }
    }
    for (const entry of journal) {
      const owner = byRequest.get(entry.request_id);
      if (!owner || owner.attempt < entry.attempt) this.fail("I1", `${entry.request_id} journal row ${entry.seq} has no ledger attempt`);
    }

    const audit = db<{ request_id: string; attempt: number; kind: string; object_id: string; hash: string; prev_hash: string | null }>(
      "SELECT request_id, attempt, kind, object_id, hash, prev_hash FROM test_audit_chain ORDER BY seq");
    if (audit.length !== journal.length) this.fail("I2", `journal ${journal.length} rows, audit ${audit.length} rows`);
    else journal.forEach((entry, index) => {
      const link = audit[index]!;
      if (link.request_id !== entry.request_id || link.attempt !== entry.attempt || link.kind !== entry.kind || link.object_id !== entry.decision_id
        || link.prev_hash !== (index === 0 ? null : audit[index - 1]!.hash)) this.fail("I2", `audit row ${index} differs from journal row ${entry.seq}`);
    });

    for (const sim of this.sims.values()) {
      const id = sim.request.id;
      const refusals = this.store.read(view => view.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM permission_deliveries r WHERE r.request_id=? AND r.kind='refusal' AND EXISTS "
        + "(SELECT 1 FROM permission_deliveries i WHERE i.request_id=r.request_id AND i.attempt=r.attempt AND i.kind='intent')", id))?.n ?? 0;
      if (sim.batches > 1 || sim.dispatches > 1 + refusals) this.fail("I3", `${id} dispatched ${sim.dispatches} times with ${sim.batches} key batches after ${refusals} refusals`);
      if (this.unknown().has(id) !== this.expectedUnknown.has(id)) this.fail("I5", `${id} unknown latch is ${this.unknown().has(id)}`);
      if (sim.forbidden === "all" || (sim.forbidden === "accept" && sim.acceptDispatches > 0)) {
        const intents = journal.filter(entry => entry.request_id === id && entry.kind === "intent").length;
        if (sim.forbidden === "accept" ? sim.acceptDispatches > 0 : sim.dispatches > 0 || sim.keys > 0 || intents > 0) {
          this.fail("I8", `${id} (${sim.kind}) reached delivery: ${sim.dispatches} dispatches, ${intents} intents`);
        }
      }
    }

    for (const taskId of TASKS) {
      const actual = this.pipeline.relayPublicationClear(ALPHA, taskId);
      if (actual !== this.relayExpected(taskId)) this.fail("I6", `relay publication for ${taskId} is ${actual}`);
    }
  }

  private relayExpected(taskId: string): boolean {
    if (this.halts.has(ALPHA) || !this.pipeline.serves(ALPHA).served) return false;
    const decisions = this.store.read(db => db.all<{ id: string; verdict: string; project_id: string }>(
      "SELECT id, verdict, project_id FROM permission_decisions WHERE task_id=?", taskId));
    return decisions.every(decision => {
      if (decision.project_id !== ALPHA || decision.verdict !== "allow") return false;
      const authority = this.pipeline.authorityOf(decision.id);
      if (authority.current === null || authority.recorded !== authority.current) return false;
      const kinds = this.store.read(db => db.all<{ kind: string }>("SELECT kind FROM permission_deliveries WHERE decision_id=? ORDER BY seq", decision.id)).map(row => row.kind);
      const states = this.store.read(db => db.all<{ state: string }>("SELECT state FROM permission_delivery_requests WHERE decision_id=?", decision.id)).map(row => row.state);
      return kinds.at(-1) === "receipt" && kinds.every(kind => kind === "intent" || kind === "receipt")
        && states.length > 0 && states.every(state => state === "receipt");
    });
  }
}

export async function runSeed(seed: number, mutant?: MutantId, target?: string): Promise<SeedResult> {
  const world = new DeliveryWorld(seed, mutant);
  try {
    const steps = world.r.int(60, 120);
    for (let index = 0; index < steps; index++) {
      await world.step(index);
      if (target && world.hasViolation(target)) break;
    }
    return { seed, violations: world.violations, trace: checkPermissionDeliveryTrace(world.sink.events), stats: world.stats };
  } finally {
    world.close();
  }
}
