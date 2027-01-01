import { canonicalOperationId, type OperationTarget, type OperationTargetKind } from "@infinite/remote";
import { UUID } from "@infinite/remote/protocol";
import { OperationConflictError, OperationLookupIncompleteError } from "../operation-context.js";
import { NOOP_EFFECT_TRACER, type EffectConformanceTracer } from "./effect-outbox.js";
import type { EvidenceStore } from "./store.js";
import type { EvidenceDb, EvidenceModule, EvidenceTx } from "./types.js";

export { OperationConflictError, OperationLookupIncompleteError } from "../operation-context.js";

export const OPERATION_RECEIPTS_MODULE = "operation-receipts";
export const OPERATION_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS operation_receipts (
  scope_hmac         TEXT NOT NULL,
  operation_id       TEXT NOT NULL,
  request_digest     TEXT NOT NULL,
  action             TEXT NOT NULL,
  created_at_ms      INTEGER NOT NULL,
  encrypted_response TEXT NOT NULL,
  PRIMARY KEY (scope_hmac, operation_id)
);
CREATE INDEX IF NOT EXISTS operation_receipts_created_at
  ON operation_receipts (created_at_ms);
`;

const SCHEMA_V2 = `
CREATE INDEX IF NOT EXISTS operation_receipts_by_op_id
  ON operation_receipts (operation_id);
`;

export interface OperationScopeKey {
  readonly kind: OperationTargetKind;
  readonly id: string;
  readonly subresourceId?: string;
}

export type OperationReceiptState = "applied" | "intent-pending" | "uncertain";

export interface StoredOperationReceipt<T = unknown> {
  readonly operationId: string;
  readonly requestDigest: string;
  readonly action: string;
  readonly target: OperationTarget;
  readonly entityRevision?: number;
  readonly state: OperationReceiptState;
  readonly subject?: string;
  readonly role?: string;
  readonly statusCode?: number;
  readonly createdAtMs: number;
  readonly response: T;
}

export type OperationReceiptLookup<T = unknown> =
  | {
      readonly found: true;
      readonly operationId: string;
      readonly requestDigest: string;
      readonly digestMatches: boolean;
      readonly action: string;
      readonly target: OperationTarget;
      readonly entityRevision?: number;
      readonly state: OperationReceiptState;
      readonly subject?: string;
      readonly role?: string;
      readonly statusCode?: number;
      readonly recordedAt: string;
      readonly response: T;
    }
  | { readonly found: false };

type ReceiptRow = {
  scope_hmac: string;
  operation_id: string;
  request_digest: string;
  action: string;
  created_at_ms: number;
  encrypted_response: string;
};

type SealedReceiptBody<T = unknown> = {
  readonly target: OperationTarget;
  readonly entityRevision?: number;
  readonly state?: OperationReceiptState;
  readonly subject?: string;
  readonly role?: string;
  readonly statusCode?: number;
  readonly response: T;
};

function canonicalScope(scope: OperationScopeKey): { target: OperationTarget; raw: string } {
  const id = canonicalOperationId(scope.id);
  const sub = scope.subresourceId === undefined ? undefined : canonicalOperationId(scope.subresourceId);
  const target: OperationTarget = sub === undefined
    ? { kind: scope.kind, id }
    : { kind: scope.kind, id, subresourceId: sub };
  const raw = `${scope.kind}:${id}`;
  return { target, raw };
}

function sameTarget(a: OperationTarget, b: OperationTarget): boolean {
  return a.kind === b.kind && a.id === b.id && a.subresourceId === b.subresourceId;
}

function canonicalOpId(operationId: string): string {
  if (typeof operationId !== "string" || !UUID.test(operationId)) {
    throw new TypeError("Operation ID must be a valid UUID");
  }
  return operationId.toLowerCase();
}

export class OperationReceiptStore {
  private readonly store: EvidenceStore;
  private readonly now: () => number;
  private readonly tracer: EffectConformanceTracer;

  constructor(
    store: EvidenceStore,
    options: { readonly now?: () => number; readonly tracer?: EffectConformanceTracer } = {},
  ) {
    if (Object.hasOwn(store.status().modules, OPERATION_RECEIPTS_MODULE)) {
      throw new TypeError("An evidence store has one operation receipt store.");
    }
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.tracer = options.tracer ?? NOOP_EFFECT_TRACER;
    this.store.register(this.storageModule());
  }

  available(): boolean {
    const status = this.store.status();
    return status.state === "ready" && status.modules[OPERATION_RECEIPTS_MODULE] === "ready";
  }

  recordInTx<T>(
    tx: EvidenceTx,
    input: {
      readonly scope: OperationScopeKey;
      readonly operationId: string;
      readonly requestDigest: string;
      readonly action: string;
      readonly entityRevision?: number;
      readonly state?: OperationReceiptState;
      readonly subject?: string;
      readonly role?: string;
      readonly statusCode?: number;
      readonly response: T;
    },
  ): { readonly replayed: boolean; readonly response: T; readonly state: OperationReceiptState; readonly statusCode?: number } {
    const opId = canonicalOpId(input.operationId);
    const { target, raw } = canonicalScope(input.scope);
    const scopeHmac = tx.index("operation-scope", raw);
    const rowId = `${scopeHmac}:${opId}`;
    const existing = tx.get<ReceiptRow>(
      "SELECT scope_hmac, operation_id, request_digest, action, created_at_ms, encrypted_response "
      + "FROM operation_receipts WHERE operation_id=? LIMIT 1",
      opId,
    );
    const desiredState: OperationReceiptState = input.state ?? "applied";
    if (existing) {
      const existingRowId = `${existing.scope_hmac}:${existing.operation_id}`;
      const opened = tx.open<SealedReceiptBody<T>>("operation_receipts", existingRowId, existing.encrypted_response);
      if (
        existing.scope_hmac !== scopeHmac
        || !sameTarget(opened.target, target)
        || existing.request_digest !== input.requestDigest
        || (opened.subject && input.subject && opened.subject !== input.subject)
        || (opened.role && input.role && opened.role !== input.role)
      ) {
        if (this.tracer.enabled) {
          this.tracer.record("operation-correlation", opId, "conflict", {
            action: input.action,
            targetKind: target.kind,
            targetId: target.id,
          });
        }
        throw new OperationConflictError(opId);
      }
      const existingState: OperationReceiptState = opened.state ?? "applied";
      if (existingState !== "applied" && desiredState === "applied") {
        const safeResponse = JSON.parse(JSON.stringify(input.response ?? null)) as T;
        const upgraded: SealedReceiptBody<T> = {
          target,
          ...(input.entityRevision === undefined ? (opened.entityRevision === undefined ? {} : { entityRevision: opened.entityRevision }) : { entityRevision: input.entityRevision }),
          state: "applied",
          ...(opened.subject ?? input.subject ? { subject: opened.subject ?? input.subject } : {}),
          ...(opened.role ?? input.role ? { role: opened.role ?? input.role } : {}),
          ...(input.statusCode ?? opened.statusCode ? { statusCode: input.statusCode ?? opened.statusCode } : {}),
          response: safeResponse,
        };
        tx.run(
          "UPDATE operation_receipts SET encrypted_response=? WHERE scope_hmac=? AND operation_id=?",
          tx.seal("operation_receipts", rowId, upgraded),
          scopeHmac,
          opId,
        );
        return { replayed: false, response: input.response, state: "applied", statusCode: upgraded.statusCode };
      }
      if (this.tracer.enabled) {
        this.tracer.record("operation-correlation", opId, "replayed", {
          action: existing.action,
          targetKind: target.kind,
          targetId: target.id,
        });
      }
      return { replayed: true, response: opened.response, state: existingState, statusCode: opened.statusCode };
    }
    const createdAtMs = this.now();
    const safeResponse = JSON.parse(JSON.stringify(input.response ?? null)) as T;
    const sealed: SealedReceiptBody<T> = {
      target,
      ...(input.entityRevision === undefined ? {} : { entityRevision: input.entityRevision }),
      state: desiredState,
      ...(input.subject === undefined ? {} : { subject: input.subject }),
      ...(input.role === undefined ? {} : { role: input.role }),
      ...(input.statusCode === undefined ? {} : { statusCode: input.statusCode }),
      response: safeResponse,
    };
    tx.run(
      "INSERT INTO operation_receipts (scope_hmac, operation_id, request_digest, action, created_at_ms, encrypted_response) "
      + "VALUES (?, ?, ?, ?, ?, ?)",
      scopeHmac,
      opId,
      input.requestDigest,
      input.action,
      createdAtMs,
      tx.seal("operation_receipts", rowId, sealed),
    );
    if (this.tracer.enabled) {
      this.tracer.record("operation-correlation", opId, "recorded", {
        action: input.action,
        targetKind: target.kind,
        targetId: target.id,
        state: desiredState,
      });
    }
    return { replayed: false, response: input.response, state: desiredState, statusCode: input.statusCode };
  }

  lookupByOperationId<T = unknown>(
    operationId: string,
    expectedDigest?: string,
  ): OperationReceiptLookup<T> {
    if (!UUID.test(operationId)) return { found: false };
    if (!this.available()) {
      throw new OperationLookupIncompleteError("Operation receipt storage is unavailable.");
    }
    const opId = operationId.toLowerCase();
    try {
      return this.store.read(db => {
        const row = db.get<ReceiptRow>(
          "SELECT scope_hmac, operation_id, request_digest, action, created_at_ms, encrypted_response "
          + "FROM operation_receipts WHERE operation_id=? LIMIT 1",
          opId,
        );
        return this.openLookupRow<T>(db, row, expectedDigest);
      });
    } catch (error) {
      if (error instanceof OperationLookupIncompleteError) throw error;
      throw new OperationLookupIncompleteError("Operation receipt storage could not be read.");
    }
  }

  lookup<T = unknown>(
    scope: OperationScopeKey,
    operationId: string,
    expectedDigest?: string,
  ): OperationReceiptLookup<T> {
    if (!UUID.test(operationId)) return { found: false };
    if (!this.available()) {
      throw new OperationLookupIncompleteError("Operation receipt storage is unavailable.");
    }
    const opId = operationId.toLowerCase();
    const { raw } = canonicalScope(scope);
    try {
      return this.store.read(db => this.lookupIn(db, raw, opId, expectedDigest));
    } catch (error) {
      if (error instanceof OperationLookupIncompleteError) throw error;
      throw new OperationLookupIncompleteError("Operation receipt storage could not be read.");
    }
  }

  private openLookupRow<T>(
    db: EvidenceDb,
    row: ReceiptRow | undefined,
    expectedDigest?: string,
  ): OperationReceiptLookup<T> {
    if (!row) return { found: false };
    const rowId = `${row.scope_hmac}:${row.operation_id}`;
    const opened = db.open<SealedReceiptBody<T>>("operation_receipts", rowId, row.encrypted_response);
    return {
      found: true,
      operationId: row.operation_id,
      requestDigest: row.request_digest,
      digestMatches: expectedDigest === undefined ? true : row.request_digest === expectedDigest,
      action: row.action,
      target: opened.target,
      ...(opened.entityRevision === undefined ? {} : { entityRevision: opened.entityRevision }),
      state: opened.state ?? "applied",
      ...(opened.subject === undefined ? {} : { subject: opened.subject }),
      ...(opened.role === undefined ? {} : { role: opened.role }),
      ...(opened.statusCode === undefined ? {} : { statusCode: opened.statusCode }),
      recordedAt: new Date(row.created_at_ms).toISOString(),
      response: opened.response,
    };
  }

  private lookupIn<T>(
    db: EvidenceDb,
    rawScope: string,
    opId: string,
    expectedDigest?: string,
  ): OperationReceiptLookup<T> {
    const scopeHmac = db.index("operation-scope", rawScope);
    const row = db.get<ReceiptRow>(
      "SELECT scope_hmac, operation_id, request_digest, action, created_at_ms, encrypted_response "
      + "FROM operation_receipts WHERE scope_hmac=? AND operation_id=?",
      scopeHmac,
      opId,
    );
    return this.openLookupRow<T>(db, row, expectedDigest);
  }

  withdrawPendingInTx(tx: EvidenceTx, operationId: string): void {
    if (!this.available()) return;
    const row = tx.get<ReceiptRow>(
      "SELECT scope_hmac, operation_id, request_digest, action, created_at_ms, encrypted_response "
      + "FROM operation_receipts WHERE operation_id=? LIMIT 1",
      canonicalOpId(operationId),
    );
    const receipt = this.openLookupRow(tx, row);
    if (!row || !receipt.found || receipt.state !== "intent-pending") return;
    tx.run("DELETE FROM operation_receipts WHERE scope_hmac=? AND operation_id=?", row.scope_hmac, row.operation_id);
  }

  sweep(maxAgeMs = OPERATION_RECEIPT_RETENTION_MS): number {
    if (!this.available()) return 0;
    const cutoff = this.now() - maxAgeMs;
    let deleted = 0;
    this.store.tryWrite(tx => {
      deleted = tx.run("DELETE FROM operation_receipts WHERE created_at_ms < ?", cutoff).changes;
    });
    return deleted;
  }

  private storageModule(): EvidenceModule {
    return {
      name: OPERATION_RECEIPTS_MODULE,
      version: 2,
      readVersion: 1,
      migrate(tx, from) {
        if (from < 1) tx.exec(SCHEMA_V1);
        if (from < 2) tx.exec(SCHEMA_V2);
      },
      counts(db) {
        return {
          receipts: db.get<{ n: number }>("SELECT count(*) AS n FROM operation_receipts")?.n ?? 0,
        };
      },
    };
  }
}
