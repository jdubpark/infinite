import type { EvidenceStore } from "../evidence/store.js";
import type { EvidenceModule, EvidenceTx } from "../evidence/types.js";
import { computeProvenanceStateDigest, type ContextProvenanceEntry, type PersistedProvenanceState } from "./provenance.js";
import {
  scopeKeyString,
  type AuthorityAuditHook,
  type AuthorityRollbackHold,
  type AuthorityScopeKind,
  type AuthorityTransitionAction,
  type ScopeKey,
  type ScopeRecord,
} from "./types.js";

export const AUTHORITY_LEDGER_MODULE = "authority-ledger";
export type ProvenanceEntityKind = "session" | "team-run" | "mission" | "goal" | "intake";

const SCHEMA_STATEMENTS = [
  "CREATE TABLE IF NOT EXISTS authority_scopes ("
  + "scope_key_hmac  TEXT PRIMARY KEY, "
  + "scope_kind      TEXT NOT NULL CHECK (scope_kind IN ("
  + "'host-halt','project-halt','enrollment','context-self',"
  + "'context-link','context-graph','delegation',"
  + "'audience-slack','connector','device-auth'"
  + ")), "
  + "generation      INTEGER NOT NULL CHECK (generation >= 1), "
  + "retired_through INTEGER NOT NULL DEFAULT 0 CHECK (retired_through >= 0), "
  + "active          INTEGER NOT NULL CHECK (active IN (0, 1)), "
  + "binding_digest  TEXT NOT NULL, "
  + "updated_at      TEXT NOT NULL, "
  + "encrypted_meta  TEXT NOT NULL"
  + ")",
  "CREATE INDEX IF NOT EXISTS authority_scopes_by_kind ON authority_scopes (scope_kind, updated_at)",
  "CREATE TABLE IF NOT EXISTS authority_transitions ("
  + "seq             INTEGER PRIMARY KEY AUTOINCREMENT, "
  + "scope_key_hmac  TEXT NOT NULL, "
  + "scope_kind      TEXT NOT NULL, "
  + "from_generation INTEGER NOT NULL CHECK (from_generation >= 0), "
  + "to_generation   INTEGER NOT NULL CHECK (to_generation > from_generation), "
  + "action          TEXT NOT NULL CHECK (action IN ("
  + "'init','grant','update','revoke','retire','halt-engage',"
  + "'halt-release','config-drift','rollback-alarm'"
  + ")), "
  + "at              TEXT NOT NULL, "
  + "encrypted_detail TEXT NOT NULL"
  + ")",
  "CREATE INDEX IF NOT EXISTS authority_transitions_by_scope ON authority_transitions (scope_key_hmac, seq)",
  "CREATE TABLE IF NOT EXISTS context_provenance ("
  + "entity_key_hmac TEXT NOT NULL, "
  + "entity_kind     TEXT NOT NULL CHECK (entity_kind IN ('session','team-run','mission','goal','intake')), "
  + "entry_seq       INTEGER NOT NULL CHECK (entry_seq >= 1), "
  + "source_kind     TEXT NOT NULL CHECK (source_kind IN ("
  + "'project-context','project-context-link','memory-lesson',"
  + "'blackboard-entry','intake-thread','session-continuation','unknown'"
  + ")), "
  + "project_key     TEXT NOT NULL, "
  + "enrollment_gen  INTEGER NOT NULL CHECK (enrollment_gen >= 0), "
  + "context_gen     INTEGER NOT NULL CHECK (context_gen >= 0), "
  + "link_gen        INTEGER, "
  + "content_digest  TEXT NOT NULL, "
  + "unresolved      INTEGER NOT NULL DEFAULT 0 CHECK (unresolved IN (0, 1)), "
  + "captured_at     TEXT NOT NULL, "
  + "encrypted_detail TEXT NOT NULL, "
  + "PRIMARY KEY (entity_key_hmac, entry_seq)"
  + ")",
  "CREATE INDEX IF NOT EXISTS context_provenance_by_project ON context_provenance (project_key, enrollment_gen)",
  "CREATE TABLE IF NOT EXISTS authority_rollback_holds ("
  + "scope_key_hmac    TEXT PRIMARY KEY, "
  + "scope_kind        TEXT NOT NULL CHECK (scope_kind IN ("
  + "'host-halt','project-halt','enrollment','context-self',"
  + "'context-link','context-graph','delegation',"
  + "'audience-slack','connector','device-auth'"
  + ")), "
  + "sealed_generation INTEGER NOT NULL CHECK (sealed_generation >= 0), "
  + "ledger_generation INTEGER NOT NULL CHECK (ledger_generation >= 1), "
  + "detected_at       TEXT NOT NULL, "
  + "encrypted_meta    TEXT NOT NULL"
  + ")",
];

export const authorityLedgerModule: EvidenceModule = {
  name: AUTHORITY_LEDGER_MODULE,
  version: 1,
  readVersion: 1,
  migrate(tx: EvidenceTx) {
    for (const statement of SCHEMA_STATEMENTS) tx.exec(statement);
  },
  runIds: () => [],
  deleteRun(tx: EvidenceTx, runId: string) {
    const key = tx.index("provenance-entity", `team-run:${runId}`);
    tx.run("DELETE FROM context_provenance WHERE entity_kind='team-run' AND entity_key_hmac=?", key);
  },
  counts(db) {
    return {
      scopes: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM authority_scopes")?.n ?? 0,
      transitions: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM authority_transitions")?.n ?? 0,
      provenanceRows: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM context_provenance")?.n ?? 0,
      rollbackHolds: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM authority_rollback_holds")?.n ?? 0,
    };
  },
};

interface ScopeRow {
  scope_key_hmac: string;
  scope_kind: string;
  generation: number;
  retired_through: number;
  active: number;
  binding_digest: string;
  updated_at: string;
  encrypted_meta: string;
}

interface RollbackHoldRow {
  scope_key_hmac: string;
  scope_kind: string;
  sealed_generation: number;
  ledger_generation: number;
  detected_at: string;
  encrypted_meta: string;
}

interface SealedScopeMeta {
  kind: AuthorityScopeKind;
  scopeId: string;
}

interface ProvenanceRow {
  entity_key_hmac: string;
  entry_seq: number;
  source_kind: string;
  enrollment_gen: number;
  context_gen: number;
  link_gen: number | null;
  content_digest: string;
  unresolved: number;
  captured_at: string;
  encrypted_detail: string;
}

interface SealedProvenanceDetail {
  projectId: string;
  linkId?: string;
  audienceGen?: number;
  sourceRef?: string;
  carriedRetiredLink?: boolean;
}

export class AuthorityLedger {
  private readonly store: EvidenceStore;

  constructor(store: EvidenceStore) {
    this.store = store;
    if (store.status().modules[AUTHORITY_LEDGER_MODULE] !== "ready") {
      throw new TypeError("The authority-ledger evidence module must be registered and ready.");
    }
  }

  ready(): boolean {
    const status = this.store.status();
    return status.state === "ready" && status.modules[AUTHORITY_LEDGER_MODULE] === "ready";
  }

  getScope(scope: ScopeKey): ScopeRecord | undefined {
    if (!this.ready()) return undefined;
    return this.store.read(db => {
      const hmac = db.index("authority-scope", scopeKeyString(scope));
      const row = db.get<ScopeRow>(
        "SELECT scope_key_hmac, scope_kind, generation, retired_through, active, binding_digest, updated_at, encrypted_meta "
        + "FROM authority_scopes WHERE scope_key_hmac=?",
        hmac,
      );
      if (!row) return undefined;
      const meta = db.open<SealedScopeMeta>("authority_scopes", hmac, row.encrypted_meta);
      return {
        kind: meta.kind,
        scopeId: meta.scopeId,
        generation: row.generation,
        retiredThrough: row.retired_through,
        active: row.active === 1,
        bindingDigest: row.binding_digest,
        updatedAt: row.updated_at,
      };
    });
  }

  listScopes(): ScopeRecord[] {
    if (!this.ready()) return [];
    return this.store.read(db => db.all<ScopeRow>(
      "SELECT scope_key_hmac, scope_kind, generation, retired_through, active, binding_digest, updated_at, encrypted_meta "
      + "FROM authority_scopes ORDER BY scope_kind, scope_key_hmac",
    ).map(row => {
      const meta = db.open<SealedScopeMeta>("authority_scopes", row.scope_key_hmac, row.encrypted_meta);
      return {
        kind: meta.kind,
        scopeId: meta.scopeId,
        generation: row.generation,
        retiredThrough: row.retired_through,
        active: row.active === 1,
        bindingDigest: row.binding_digest,
        updatedAt: row.updated_at,
      };
    }));
  }

  recordScope(
    record: ScopeRecord,
    transition: { fromGeneration: number; action: AuthorityTransitionAction; detail?: Record<string, unknown> },
    audit?: AuthorityAuditHook,
  ): boolean {
    if (!this.ready()) return false;
    return this.store.tryWrite(tx => {
      const keyStr = scopeKeyString(record);
      const hmac = tx.index("authority-scope", keyStr);
      const existing = tx.get<{ generation: number; retired_through: number; active: number; binding_digest: string }>(
        "SELECT generation, retired_through, active, binding_digest FROM authority_scopes WHERE scope_key_hmac=?",
        hmac,
      );
      if (existing && existing.generation > record.generation) {
        throw new Error("Refused downward authority generation write.");
      }
      const retiredThrough = Math.max(existing?.retired_through ?? 0, record.retiredThrough);
      const meta = tx.seal("authority_scopes", hmac, { kind: record.kind, scopeId: record.scopeId });
      tx.run(
        "INSERT INTO authority_scopes (scope_key_hmac, scope_kind, generation, retired_through, active, binding_digest, updated_at, encrypted_meta) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
        + "ON CONFLICT(scope_key_hmac) DO UPDATE SET generation=excluded.generation, retired_through=excluded.retired_through, "
        + "active=excluded.active, binding_digest=excluded.binding_digest, updated_at=excluded.updated_at, encrypted_meta=excluded.encrypted_meta",
        hmac,
        record.kind,
        record.generation,
        retiredThrough,
        record.active ? 1 : 0,
        record.bindingDigest,
        record.updatedAt,
        meta,
      );
      const fromGen = existing ? existing.generation : transition.fromGeneration;
      if (record.generation > fromGen) {
        const detail = tx.seal("authority_transitions", `${hmac}:${fromGen}:${record.generation}:${record.updatedAt}`, {
          scopeId: record.scopeId,
          active: record.active,
          retiredThrough,
          ...(transition.detail ?? {}),
        });
        tx.run(
          "INSERT INTO authority_transitions (scope_key_hmac, scope_kind, from_generation, to_generation, action, at, encrypted_detail) "
          + "VALUES (?, ?, ?, ?, ?, ?, ?)",
          hmac,
          record.kind,
          fromGen,
          record.generation,
          transition.action,
          record.updatedAt,
          detail,
        );
      }
      if (audit) {
        audit(tx, {
          action: `authority.${transition.action}`,
          actor: "host",
          object: keyStr,
          detail: {
            kind: record.kind,
            fromGeneration: fromGen,
            toGeneration: record.generation,
            active: record.active,
          },
        });
      }
    });
  }

  recordRollbackAlarm(
    scope: ScopeKey,
    sealedGeneration: number,
    ledgerGeneration: number,
    at: string,
    audit?: AuthorityAuditHook,
  ): boolean {
    if (!this.ready()) return false;
    return this.store.tryWrite(tx => {
      const keyStr = scopeKeyString(scope);
      const hmac = tx.index("authority-scope", keyStr);
      const fromGen = Math.max(0, Math.min(sealedGeneration, ledgerGeneration - 1));
      const holdMeta = tx.seal("authority_rollback_holds", hmac, { kind: scope.kind, scopeId: scope.scopeId });
      tx.run(
        "INSERT INTO authority_rollback_holds (scope_key_hmac, scope_kind, sealed_generation, ledger_generation, detected_at, encrypted_meta) "
        + "VALUES (?, ?, ?, ?, ?, ?) "
        + "ON CONFLICT(scope_key_hmac) DO UPDATE SET "
        + "sealed_generation=MIN(authority_rollback_holds.sealed_generation, excluded.sealed_generation), "
        + "ledger_generation=MAX(authority_rollback_holds.ledger_generation, excluded.ledger_generation), "
        + "encrypted_meta=excluded.encrypted_meta",
        hmac,
        scope.kind,
        Math.max(0, sealedGeneration),
        Math.max(1, ledgerGeneration),
        at,
        holdMeta,
      );
      const detail = tx.seal("authority_transitions", `${hmac}:rollback:${at}`, {
        scopeId: scope.scopeId,
        sealedGeneration,
        ledgerGeneration,
      });
      tx.run(
        "INSERT INTO authority_transitions (scope_key_hmac, scope_kind, from_generation, to_generation, action, at, encrypted_detail) "
        + "VALUES (?, ?, ?, ?, 'rollback-alarm', ?, ?)",
        hmac,
        scope.kind,
        fromGen,
        ledgerGeneration,
        at,
        detail,
      );
      if (audit) {
        audit(tx, {
          action: "authority.rollback-detected",
          actor: "host",
          object: keyStr,
          detail: {
            kind: scope.kind,
            sealedGeneration,
            ledgerGeneration,
          },
        });
      }
    });
  }

  listRollbackHolds(): AuthorityRollbackHold[] {
    if (!this.ready()) return [];
    return this.store.read(db => db.all<RollbackHoldRow>(
      "SELECT scope_key_hmac, scope_kind, sealed_generation, ledger_generation, detected_at, encrypted_meta "
      + "FROM authority_rollback_holds ORDER BY detected_at, scope_key_hmac",
    ).map(row => {
      const meta = db.open<SealedScopeMeta>("authority_rollback_holds", row.scope_key_hmac, row.encrypted_meta);
      return {
        scope: { kind: meta.kind, scopeId: meta.scopeId },
        sealedGeneration: row.sealed_generation,
        ledgerGeneration: row.ledger_generation,
        detectedAt: row.detected_at,
      };
    }));
  }

  clearRollbackHold(
    scope: ScopeKey,
    actor: string,
    at: string,
    recoveredGeneration: number,
    audit?: AuthorityAuditHook,
  ): boolean {
    if (!this.ready()) return false;
    return this.store.tryWrite(tx => {
      const keyStr = scopeKeyString(scope);
      const hmac = tx.index("authority-scope", keyStr);
      const hold = tx.get<{ ledger_generation: number }>(
        "SELECT ledger_generation FROM authority_rollback_holds WHERE scope_key_hmac=?",
        hmac,
      );
      if (hold) {
        if (recoveredGeneration < hold.ledger_generation) {
          throw new Error("Recovered generation must meet or exceed the recorded ledger floor.");
        }
        tx.run("DELETE FROM authority_rollback_holds WHERE scope_key_hmac=?", hmac);
      }
      if (audit) {
        audit(tx, {
          action: "authority.rollback-recovered",
          actor,
          object: keyStr,
          detail: {
            kind: scope.kind,
            ledgerGeneration: hold?.ledger_generation ?? recoveredGeneration,
            recoveredGeneration,
            recoveredAt: at,
          },
        });
      }
    });
  }

  saveProvenance(
    entityKind: ProvenanceEntityKind,
    entityId: string,
    state: PersistedProvenanceState,
  ): boolean {
    if (!this.ready()) return false;
    return this.store.tryWrite(tx => {
      const entityKey = tx.index("provenance-entity", `${entityKind}:${entityId}`);
      tx.run("DELETE FROM context_provenance WHERE entity_key_hmac=?", entityKey);
      let seq = 0;
      for (const entry of state.entries) {
        seq += 1;
        const detail: SealedProvenanceDetail = {
          projectId: entry.projectId,
          ...(entry.linkId !== undefined ? { linkId: entry.linkId } : {}),
          ...(entry.audienceGen !== undefined ? { audienceGen: entry.audienceGen } : {}),
          ...(entry.sourceRef !== undefined ? { sourceRef: entry.sourceRef } : {}),
          ...(state.carriedRetiredLink ? { carriedRetiredLink: true } : {}),
        };
        tx.run(
          "INSERT INTO context_provenance (entity_key_hmac, entity_kind, entry_seq, source_kind, project_key, "
          + "enrollment_gen, context_gen, link_gen, content_digest, unresolved, captured_at, encrypted_detail) "
          + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          entityKey,
          entityKind,
          seq,
          entry.sourceKind,
          tx.index("project", entry.projectId),
          entry.enrollmentGen,
          entry.contextGen,
          entry.linkGen ?? null,
          entry.contentDigest,
          state.unresolvedInput ? 1 : 0,
          entry.capturedAt,
          tx.seal("context_provenance", `${entityKey}:${seq}`, detail),
        );
      }
      if (seq === 0) {
        const at = new Date().toISOString();
        const detail: SealedProvenanceDetail = {
          projectId: "",
          ...(state.carriedRetiredLink ? { carriedRetiredLink: true } : {}),
        };
        tx.run(
          "INSERT INTO context_provenance (entity_key_hmac, entity_kind, entry_seq, source_kind, project_key, "
          + "enrollment_gen, context_gen, link_gen, content_digest, unresolved, captured_at, encrypted_detail) "
          + "VALUES (?, ?, 1, 'unknown', ?, 0, 0, NULL, ?, ?, ?, ?)",
          entityKey,
          entityKind,
          tx.index("project", ""),
          state.stateDigest,
          state.unresolvedInput ? 1 : 0,
          at,
          tx.seal("context_provenance", `${entityKey}:1`, detail),
        );
      }
    });
  }

  readProvenance(entityKind: ProvenanceEntityKind, entityId: string): ContextProvenanceEntry[] {
    return this.readProvenanceState(entityKind, entityId)?.entries ?? [];
  }

  readProvenanceState(entityKind: ProvenanceEntityKind, entityId: string): PersistedProvenanceState | undefined {
    if (!this.ready()) return undefined;
    return this.store.read(db => {
      const entityKey = db.index("provenance-entity", `${entityKind}:${entityId}`);
      const rows = db.all<ProvenanceRow>(
        "SELECT entity_key_hmac, entry_seq, source_kind, enrollment_gen, context_gen, link_gen, content_digest, unresolved, captured_at, encrypted_detail "
        + "FROM context_provenance WHERE entity_key_hmac=? ORDER BY entry_seq",
        entityKey,
      );
      if (rows.length === 0) return undefined;
      let unresolvedInput = false;
      let carriedRetiredLink = false;
      const entries: ContextProvenanceEntry[] = [];
      for (const row of rows) {
        const detail = db.open<SealedProvenanceDetail>("context_provenance", `${row.entity_key_hmac}:${row.entry_seq}`, row.encrypted_detail);
        if (row.unresolved === 1) unresolvedInput = true;
        if (detail.carriedRetiredLink) carriedRetiredLink = true;
        if (row.source_kind === "unknown" && detail.projectId === "") continue;
        entries.push({
          sourceKind: row.source_kind as ContextProvenanceEntry["sourceKind"],
          projectId: detail.projectId,
          enrollmentGen: row.enrollment_gen,
          contextGen: row.context_gen,
          contentDigest: row.content_digest,
          ...(detail.linkId !== undefined ? { linkId: detail.linkId } : {}),
          ...(row.link_gen !== null ? { linkGen: row.link_gen } : {}),
          ...(detail.audienceGen !== undefined ? { audienceGen: detail.audienceGen } : {}),
          ...(detail.sourceRef !== undefined ? { sourceRef: detail.sourceRef } : {}),
          capturedAt: row.captured_at,
        });
      }
      return {
        version: 1,
        entries,
        unresolvedInput,
        carriedRetiredLink,
        stateDigest: computeProvenanceStateDigest(entries, unresolvedInput, carriedRetiredLink),
      };
    });
  }
}

export function openAuthorityLedger(store: EvidenceStore): AuthorityLedger | undefined {
  try {
    if (!Object.hasOwn(store.status().modules, AUTHORITY_LEDGER_MODULE)) {
      store.register(authorityLedgerModule);
    }
    if (store.status().modules[AUTHORITY_LEDGER_MODULE] !== "ready") return undefined;
    return new AuthorityLedger(store);
  } catch {
    return undefined;
  }
}
