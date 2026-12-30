import type { PermissionJournal } from "./evidence/permission-journal.js";
import type { EvidenceStore } from "./evidence/store.js";
import { EvidenceError, type EvidenceDb, type EvidenceModule, type EvidenceTx } from "./evidence/types.js";
import type { PermissionPipeline } from "./permission-agent-types.js";
import type { RejectCode } from "./permission-policy.js";

export type DeliveryLedgerState = "intent" | "receipt" | "refusal" | "uncertain" | "stale";

export type DeliveryLedgerEntry = {
  sessionId: string;
  decisionId: string;
  state: DeliveryLedgerState;
  choice?: "accept" | "reject";
  rejectCode?: RejectCode;
};

export interface PermissionDeliveryLedger {
  get(requestId: string): { decisionId: string; state: DeliveryLedgerState } | undefined;
  set(requestId: string, entry: DeliveryLedgerEntry): void;
  setInTx?(tx: EvidenceTx, requestId: string, entry: DeliveryLedgerEntry): void;
}

export type PermissionAuditAction =
  | "permission.delivery.intent"
  | "permission.delivery.receipt"
  | "permission.delivery.refusal"
  | "permission.delivery.uncertain"
  | "permission.delivery.stale";

export type PermissionAuditDetail = {
  decisionId: string;
  channel: "interactive" | "headless";
  kind: DeliveryLedgerState;
  requestId?: string;
  sessionId?: string;
  attempt?: number;
  choice?: "accept" | "reject";
  rejectCode?: RejectCode;
};

export interface PermissionAuditAppendInput {
  action: PermissionAuditAction;
  actor: "host:permission-delivery" | "host:permission-headless";
  objectId: string;
  detail: PermissionAuditDetail;
}

export interface PermissionAuditAppendReceipt {
  seq: number;
  hash: string;
  prevHash: string | null;
  createdAt: string;
}

export interface AuditChainPort {
  appendInTx(tx: EvidenceTx, entry: PermissionAuditAppendInput): PermissionAuditAppendReceipt;
}

export interface PermissionAuditGatePort {
  allows(capability: "permission-reuse"): boolean;
}

export interface DeliveryLedgerRecord {
  decisionId: string;
  state: DeliveryLedgerState;
  attempt: number;
}

export type CommitIntentResult =
  | { status: "committed"; attempt: number; journalSeq: number; audited: boolean }
  | { status: "fenced"; prior: DeliveryLedgerRecord };

type DeliveryChoice = { choice: "accept" | "reject"; rejectCode?: RejectCode };
export type DeliveryIntentInput = DeliveryChoice & { requestId: string; sessionId: string; decisionId: string };
export type DeliveryPreIntentInput = DeliveryIntentInput & { kind: "refusal" | "stale"; detail: string };
export type DeliveryTerminalInput = DeliveryIntentInput & { attempt: number; kind: "receipt" | "refusal" | "uncertain"; detail?: string };
export type DeliveryStaleInput = DeliveryChoice & { requestId: string; sessionId?: string; decisionId: string; attempt: number; detail: string };

export interface PermissionDeliveryStore {
  get(requestId: string): DeliveryLedgerRecord | undefined;
  recordPreIntent(input: DeliveryPreIntentInput): boolean;
  commitIntent(input: DeliveryIntentInput): CommitIntentResult;
  commitTerminal(input: DeliveryTerminalInput): { journalSeq: number; audited: boolean };
  markRefusalStale(input: DeliveryStaleInput): boolean;
}

const TABLE = "permission_delivery_requests";
const JOURNAL_MODULE = "permission-journal";
const STATES: readonly DeliveryLedgerState[] = ["intent", "receipt", "refusal", "uncertain", "stale"];
const FENCED: readonly DeliveryLedgerState[] = ["intent", "receipt", "uncertain"];
const MAX_DETAIL = 2_000;

export const fencedState = (state: DeliveryLedgerState | undefined) => state !== undefined && FENCED.includes(state);

export const permissionDeliveryModule: EvidenceModule = {
  name: "permission-delivery",
  version: 2,
  readVersion: 1,
  migrate(tx: EvidenceTx, from: number) {
    if (from < 1) {
      tx.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, `
        + "decision_id TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL, "
        + "updated_at TEXT NOT NULL DEFAULT '')");
    } else if (from < 2) {
      tx.exec(`ALTER TABLE ${TABLE} ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1`);
      tx.exec(`ALTER TABLE ${TABLE} ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`);
      tx.run(`UPDATE ${TABLE} SET updated_at = at WHERE updated_at = ''`);
    }
    tx.exec(`CREATE INDEX IF NOT EXISTS permission_delivery_requests_decision ON ${TABLE}(decision_id)`);
  },
  counts(db) {
    return { requests: db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${TABLE}`)?.n ?? 0 };
  },
};

function recordOf(db: EvidenceDb, requestId: string): DeliveryLedgerRecord | undefined {
  const row = db.get<{ decision_id: string; state: string; attempt: number }>(
    `SELECT decision_id, state, attempt FROM ${TABLE} WHERE request_id=?`, requestId);
  if (!row) return undefined;
  if (!STATES.includes(row.state as DeliveryLedgerState)) throw new TypeError("A stored delivery state is invalid.");
  if (!Number.isSafeInteger(row.attempt) || row.attempt < 1) throw new TypeError("A stored delivery attempt is invalid.");
  return { decisionId: row.decision_id, state: row.state as DeliveryLedgerState, attempt: row.attempt };
}

function assertReady(store: EvidenceStore, names: string[]): void {
  const modules = store.status().modules;
  for (const name of names) {
    if (modules[name] !== "ready") throw new TypeError(`The ${name} evidence module must be registered and ready.`);
  }
}

export class EvidenceDeliveryLedger implements PermissionDeliveryLedger {
  private readonly store: EvidenceStore;
  private readonly now: () => number;
  private readonly audit: AuditChainPort | undefined;

  constructor(store: EvidenceStore, now: () => number = Date.now, audit?: AuditChainPort) {
    assertReady(store, [permissionDeliveryModule.name]);
    this.store = store;
    this.now = now;
    this.audit = audit;
  }

  get(requestId: string) {
    const record = this.store.read(db => recordOf(db, requestId));
    return record ? { decisionId: record.decisionId, state: record.state } : undefined;
  }

  setInTx(tx: EvidenceTx, requestId: string, entry: DeliveryLedgerEntry) {
    if (!STATES.includes(entry.state)) throw new TypeError("A delivery state is invalid.");
    const at = new Date(this.now()).toISOString();
    tx.run(`INSERT INTO ${TABLE} (request_id, session_id, decision_id, state, at, updated_at) VALUES (?,?,?,?,?,?) `
      + "ON CONFLICT(request_id) DO UPDATE SET decision_id=excluded.decision_id, state=excluded.state, at=excluded.at, updated_at=excluded.updated_at",
    requestId, entry.sessionId, entry.decisionId, entry.state, at, at);
    if (this.audit) {
      this.audit.appendInTx(tx, {
        action: `permission.delivery.${entry.state}`,
        actor: "host:permission-delivery",
        objectId: entry.decisionId,
        detail: {
          decisionId: entry.decisionId,
          requestId,
          sessionId: entry.sessionId,
          channel: "interactive",
          kind: entry.state,
          ...(entry.choice !== undefined ? { choice: entry.choice } : {}),
          ...(entry.rejectCode !== undefined ? { rejectCode: entry.rejectCode } : {}),
        },
      });
    }
  }

  set(requestId: string, entry: DeliveryLedgerEntry) {
    if (!STATES.includes(entry.state)) throw new TypeError("A delivery state is invalid.");
    this.store.write(tx => this.setInTx(tx, requestId, entry));
  }
}

export type EvidenceDeliveryStoreOptions = {
  store: EvidenceStore;
  journal: PermissionJournal;
  audit?: AuditChainPort | undefined;
  now?: () => number;
};

type AppendSource = DeliveryChoice & { requestId: string; decisionId: string; sessionId?: string; detail?: string };

export class EvidenceDeliveryStore implements PermissionDeliveryStore {
  private readonly store: EvidenceStore;
  private readonly journal: PermissionJournal;
  private readonly audit: AuditChainPort | undefined;
  private readonly now: () => number;

  constructor(options: EvidenceDeliveryStoreOptions) {
    assertReady(options.store, [permissionDeliveryModule.name, JOURNAL_MODULE]);
    if (options.journal.evidenceStore !== options.store) {
      throw new TypeError("The permission journal must share the delivery ledger's evidence store.");
    }
    this.store = options.store;
    this.journal = options.journal;
    this.audit = options.audit;
    this.now = options.now ?? Date.now;
  }

  get(requestId: string): DeliveryLedgerRecord | undefined {
    return this.store.read(db => recordOf(db, requestId));
  }

  recordPreIntent(input: DeliveryPreIntentInput): boolean {
    try {
      return this.store.write(tx => {
        const existing = recordOf(tx, input.requestId);
        if (fencedState(existing?.state)) return false;
        this.advance(tx, input, input.kind, (existing?.attempt ?? 0) + 1);
        return true;
      });
    } catch {
      return false;
    }
  }

  commitIntent(input: DeliveryIntentInput): CommitIntentResult {
    return this.store.write((tx): CommitIntentResult => {
      const existing = recordOf(tx, input.requestId);
      if (existing && fencedState(existing.state)) return { status: "fenced", prior: existing };
      const attempt = (existing?.attempt ?? 0) + 1;
      const journalSeq = this.advance(tx, input, "intent", attempt);
      return { status: "committed", attempt, journalSeq, audited: this.audit !== undefined };
    });
  }

  commitTerminal(input: DeliveryTerminalInput): { journalSeq: number; audited: boolean } {
    return this.store.write(tx => {
      const at = this.stamp();
      const { changes } = tx.run(
        `UPDATE ${TABLE} SET state=?, updated_at=? WHERE request_id=? AND decision_id=? AND state='intent' AND attempt=?`,
        input.kind, at, input.requestId, input.decisionId, input.attempt);
      if (changes !== 1) throw new EvidenceError("invalid-statement", "The delivery intent to settle is not current.");
      return { journalSeq: this.append(tx, input, input.kind, input.attempt, at), audited: this.audit !== undefined };
    });
  }

  markRefusalStale(input: DeliveryStaleInput): boolean {
    try {
      return this.store.write(tx => {
        const at = this.stamp();
        const { changes } = tx.run(
          `UPDATE ${TABLE} SET state='stale', updated_at=? WHERE request_id=? AND decision_id=? AND state='refusal' AND attempt=?`,
          at, input.requestId, input.decisionId, input.attempt);
        if (changes !== 1) return false;
        this.append(tx, input, "stale", input.attempt, at);
        return true;
      });
    } catch {
      return false;
    }
  }

  private stamp(): string { return new Date(this.now()).toISOString(); }

  private advance(tx: EvidenceTx, input: AppendSource & { sessionId: string }, state: DeliveryLedgerState, attempt: number): number {
    const at = this.stamp();
    tx.run(`INSERT INTO ${TABLE} (request_id, session_id, decision_id, state, attempt, at, updated_at) VALUES (?,?,?,?,?,?,?) `
      + "ON CONFLICT(request_id) DO UPDATE SET session_id=excluded.session_id, decision_id=excluded.decision_id, "
      + "state=excluded.state, attempt=excluded.attempt, at=excluded.at, updated_at=excluded.updated_at",
    input.requestId, input.sessionId, input.decisionId, state, attempt, at, at);
    return this.append(tx, input, state, attempt, at);
  }

  private append(tx: EvidenceTx, input: AppendSource, kind: DeliveryLedgerState, attempt: number, at: string): number {
    const detail = input.detail === undefined ? {} : { detail: input.detail.slice(0, MAX_DETAIL) };
    const seq = this.journal.appendDeliveryInTx(tx, { decisionId: input.decisionId, requestId: input.requestId, attempt, at, kind, ...detail });
    this.audit?.appendInTx(tx, {
      action: `permission.delivery.${kind}`,
      actor: "host:permission-delivery",
      objectId: input.decisionId,
      detail: {
        decisionId: input.decisionId, channel: "interactive", kind, requestId: input.requestId, attempt, choice: input.choice,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.rejectCode === undefined ? {} : { rejectCode: input.rejectCode }),
      },
    });
    return seq;
  }
}

export function legacyLedgerStoreAdapter(ledger: PermissionDeliveryLedger, pipeline: () => PermissionPipeline | undefined): PermissionDeliveryStore {
  const commit = (
    requestId: string,
    entry: DeliveryLedgerEntry,
    detail?: string,
  ) => {
    const wired = pipeline();
    if (!wired) throw new TypeError("The permission agent is not active on this host.");
    if (ledger.setInTx) {
      let wroteInTx = false;
      wired.recordDelivery(entry.decisionId, entry.state, detail, tx => {
        ledger.setInTx!(tx, requestId, entry);
        wroteInTx = true;
      });
      if (!wroteInTx) ledger.set(requestId, entry);
      return;
    }
    ledger.set(requestId, entry);
    wired.recordDelivery(entry.decisionId, entry.state, detail);
  };
  const read = (requestId: string): DeliveryLedgerRecord | undefined => {
    const prior = ledger.get(requestId);
    return prior ? { decisionId: prior.decisionId, state: prior.state, attempt: 1 } : undefined;
  };
  return {
    get: read,
    recordPreIntent(input) {
      try {
        if (fencedState(read(input.requestId)?.state)) return false;
        commit(
          input.requestId,
          { sessionId: input.sessionId, decisionId: input.decisionId, state: input.kind, choice: input.choice, ...(input.rejectCode ? { rejectCode: input.rejectCode } : {}) },
          input.detail,
        );
        return true;
      } catch {
        return false;
      }
    },
    commitIntent(input) {
      const prior = read(input.requestId);
      if (prior && fencedState(prior.state)) return { status: "fenced", prior };
      commit(
        input.requestId,
        { sessionId: input.sessionId, decisionId: input.decisionId, state: "intent", choice: input.choice, ...(input.rejectCode ? { rejectCode: input.rejectCode } : {}) },
      );
      return { status: "committed", attempt: 1, journalSeq: 0, audited: false };
    },
    commitTerminal(input) {
      commit(
        input.requestId,
        { sessionId: input.sessionId, decisionId: input.decisionId, state: input.kind, choice: input.choice, ...(input.rejectCode ? { rejectCode: input.rejectCode } : {}) },
        input.detail,
      );
      return { journalSeq: 0, audited: false };
    },
    markRefusalStale(input) {
      try {
        const prior = read(input.requestId);
        if (prior?.state !== "refusal" || prior.decisionId !== input.decisionId) return false;
        commit(
          input.requestId,
          { sessionId: input.sessionId ?? "", decisionId: input.decisionId, state: "stale", choice: input.choice, ...(input.rejectCode ? { rejectCode: input.rejectCode } : {}) },
          input.detail,
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}
