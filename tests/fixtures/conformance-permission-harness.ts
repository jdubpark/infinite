import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTrace, type Scenario } from "../../packages/host/src/conformance/check.js";
import type { PermLedgerState } from "../../packages/host/src/conformance/permission-delivery-machine.js";
import { MemoryTraceSink, type TraceStep } from "../../packages/host/src/conformance/trace.js";
import { PermissionJournal, permissionJournalModule } from "../../packages/host/src/evidence/permission-journal.js";
import { EvidenceStore, evidenceDatabasePath } from "../../packages/host/src/evidence/store.js";
import type {
  PermissionInteractiveTarget,
  PermissionOutcome,
  PermissionPipeline,
  PermissionRequest,
} from "../../packages/host/src/permission-agent-types.js";
import {
  EvidenceDeliveryLedger,
  EvidenceDeliveryStore,
  InteractivePermissionDelivery,
  permissionDeliveryModule,
  type DeliveryLedgerState,
  type PermissionDeliveryLedger,
} from "../../packages/host/src/permission-delivery.js";
import type { InterruptClass } from "../../packages/host/src/permission-policy.js";

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export class SimulatedCrash extends Error {
  readonly point: string;
  constructor(point: string) {
    super(`crash:${point}`);
    this.point = point;
  }
}

export function makeRequest(id: string, overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id,
    requester: {
      kind: "team-member",
      sessionId: "sess-perm",
      projectId: "proj-perm",
      taskId: "run-perm",
      assignment: "run-perm:implementer:a",
      role: "implementer",
      provider: "codex",
      sessionRoot: "/home/dev/projects/infinite",
      scratchRoots: [],
      task: { title: "Task", text: "Text" },
    },
    tool: "dialog",
    action: "npm test",
    prompt: {
      id: 7,
      kind: "permission",
      title: "Approve command",
      detail: "$ npm test",
      options: [
        { index: 0, label: "Yes", role: "accept" },
        { index: 1, label: "No", role: "reject-with-feedback" },
      ],
      acceptsText: true,
      source: "screen",
      hash: "a".repeat(64),
      pinned: true,
    },
    shape: { completeEvidence: true, oneShotAccept: true, oneShotReject: true, persistentOnly: false, trustPrompt: false },
    evidenceHash: "e".repeat(64),
    ...overrides,
  };
}

export type LiveCheck = Awaited<ReturnType<PermissionInteractiveTarget["check"]>>;

export type HarnessHooks = {
  useAtomicStore?: boolean;
  served?: () => { served: true } | { served: false; reason: "not-covered" | "not-ready" };
  decide?: (req: PermissionRequest) => Promise<PermissionOutcome>;
  ignoreAuthority?: boolean;
  journalThrowOnIntent?: boolean;
  journalThrowOnKind?: DeliveryLedgerState;
  ledgerGetOverride?: (real: ReturnType<PermissionDeliveryLedger["get"]>, requestId: string) => ReturnType<PermissionDeliveryLedger["get"]>;
  ledgerSetOverride?: (
    real: (id: string, entry: { sessionId: string; decisionId: string; state: DeliveryLedgerState }) => void,
    id: string,
    entry: { sessionId: string; decisionId: string; state: DeliveryLedgerState },
  ) => void;
};

export function createPermHarness(hooks: HarnessHooks = {}) {
  const dir = mkdtempSync(join(tmpdir(), "infinite-conf-perm-"));
  const dbPath = evidenceDatabasePath(join(dir, "state"));
  const key = randomBytes(32);
  const sink = new MemoryTraceSink();
  let nowMs = 1_700_000_000_000;
  let currentAuthority = "auth-0001";
  let decCounter = 0;
  const recordedAuthority = new Map<string, string>();
  let store!: EvidenceStore;
  let journal!: PermissionJournal;
  let realLedger!: EvidenceDeliveryLedger;
  let service!: InteractivePermissionDelivery;

  function openDb() {
    store = new EvidenceStore({ databasePath: dbPath, vaultKey: key });
    store.register(permissionDeliveryModule);
    store.register(permissionJournalModule);
    journal = new PermissionJournal(store);
    realLedger = new EvidenceDeliveryLedger(store, () => nowMs);
  }

  function buildService() {
    const ledger: PermissionDeliveryLedger = {
      get(requestId) {
        if (hooks.ledgerGetOverride) return hooks.ledgerGetOverride(realLedger.get(requestId), requestId);
        return realLedger.get(requestId);
      },
      set(requestId, entry) {
        if (hooks.ledgerSetOverride) {
          hooks.ledgerSetOverride((id, e) => realLedger.set(id, e), requestId, entry);
          return;
        }
        realLedger.set(requestId, entry);
      },
    };
    const pipeline: PermissionPipeline = {
      serves: () => hooks.served ? hooks.served() : { served: true },
      classOf: () => undefined,
      async decide(request) {
        const outcome = hooks.decide
          ? await hooks.decide(request)
          : { kind: "allow" as const, decisionId: `dec-${++decCounter}`, strongTier: true };
        if ("decisionId" in outcome) {
          recordedAuthority.set(outcome.decisionId, currentAuthority);
          if (!journal.decision(outcome.decisionId)) {
            journal.appendDecision({
              id: outcome.decisionId,
              at: new Date(nowMs).toISOString(),
              workspaceId: "ws-1",
              projectId: request.requester.projectId,
              taskId: request.requester.taskId,
              assignment: request.requester.assignment,
              sessionId: request.requester.sessionId,
              provider: request.requester.provider,
              evidenceHash: request.evidenceHash,
              action: { tool: request.tool, summary: request.action },
              rules: [],
              tiers: outcome.kind === "allow" && outcome.strongTier
                ? [{ tier: "strong", profileId: "p-strong", family: "gpt", startedAt: new Date(nowMs).toISOString(), endedAt: new Date(nowMs).toISOString() }]
                : [],
              verdict: outcome.kind === "allow" ? "allow" : outcome.kind === "reject" ? "reject" : "owner",
              ...(outcome.kind === "reject" ? { code: outcome.code } : {}),
              ...(outcome.kind === "owner" ? { interruptClass: outcome.interruptClass } : {}),
            });
          }
        }
        return outcome;
      },
      applicable(decisionId) {
        if (hooks.ignoreAuthority) return true;
        return recordedAuthority.get(decisionId) === currentAuthority;
      },
      authorityOf(decisionId) {
        return {
          recorded: recordedAuthority.get(decisionId) ?? null,
          current: currentAuthority,
        };
      },
      recordDelivery(decisionId, kind, detail) {
        if ((hooks.journalThrowOnIntent && kind === "intent") || hooks.journalThrowOnKind === kind) {
          throw new Error(`simulated journal failure on ${kind}`);
        }
        journal.appendDelivery({ decisionId, at: new Date(nowMs).toISOString(), kind, ...(detail ? { detail } : {}) });
      },
      taskEnded() {},
    };
    if (hooks.useAtomicStore) {
      const atomicJournal = Object.create(journal) as PermissionJournal;
      atomicJournal.appendDeliveryInTx = (tx, input) => {
        if ((hooks.journalThrowOnIntent && input.kind === "intent") || hooks.journalThrowOnKind === input.kind) {
          throw new Error(`simulated journal failure on ${input.kind}`);
        }
        return journal.appendDeliveryInTx(tx, input);
      };
      const atomicStore = new EvidenceDeliveryStore({ store, journal: atomicJournal, now: () => nowMs });
      service = new InteractivePermissionDelivery({
        pipeline: () => pipeline,
        store: atomicStore,
        now: () => nowMs,
        tracer: sink,
      });
      return;
    }
    service = new InteractivePermissionDelivery({
      pipeline: () => pipeline,
      ledger,
      now: () => nowMs,
      tracer: sink,
    });
  }

  openDb();
  buildService();

  function readSqlState(requestId: string, decisionId?: string): { ledger: PermLedgerState; journal: PermLedgerState } {
    const row = store.read(db => db.get<{ decision_id: string; state: PermLedgerState }>(
      "SELECT decision_id, state FROM permission_delivery_requests WHERE request_id=?",
      requestId,
    ));
    const targetDec = row?.decision_id ?? decisionId;
    const deliveries = targetDec ? journal.deliveries(targetDec) : [];
    const latestJournal = (deliveries.at(-1)?.kind ?? "none") as PermLedgerState;
    return { ledger: row?.state ?? "none", journal: latestJournal };
  }

  return {
    sink,
    get service() { return service; },
    get store() { return store; },
    get journal() { return journal; },
    get realLedger() { return realLedger; },
    advance(ms: number) { nowMs += ms; },
    setAuthority(requestId: string, hash: string) {
      currentAuthority = hash;
      sink.harness("permission-delivery", requestId, "perm.authority", { authorityHash: hash });
    },
    emitRequest(requestId: string, requestClass: "none" | InterruptClass = "none", destructive = false) {
      sink.harness("permission-delivery", requestId, "perm.request", { requestClass, destructive });
    },
    readSqlState,
    observe(requestId: string, decisionId?: string) {
      const state = readSqlState(requestId, decisionId);
      sink.harness("permission-delivery", requestId, "perm.observed", state);
      return state;
    },
    crashAndRestart(point: string) {
      store.close();
      sink.harness("host", "host", "host.crash", { point });
      openDb();
      buildService();
      sink.harness("host", "host", "host.restart", {});
    },
    close() {
      try { store.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function assertPass(steps: readonly TraceStep[], scenario: Scenario, label: string) {
  const result = checkTrace(steps, scenario);
  assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
}

export function assertFail(steps: readonly TraceStep[], scenario: Scenario, expectedClass: string, expectedRule: string, label: string) {
  const result = checkTrace(steps, scenario);
  assert.equal(result.ok, false, `${label}: expected failure ${expectedClass} ${expectedRule}, got ok`);
  assert.equal(result.failure.class, expectedClass, `${label}: got ${JSON.stringify(result.failure)}`);
  assert.equal(result.failure.rule, expectedRule, `${label}: got ${JSON.stringify(result.failure)}`);
}
