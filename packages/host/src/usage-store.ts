import type { SQLInputValue } from "node:sqlite";
import type { EvidenceDb, EvidenceModule, EvidenceTx } from "./evidence/types.js";
import type { TeamAssignment } from "./team-types.js";
import { SESSION_PURPOSES, type Provider, type SessionPurpose } from "./types.js";
import type { UsageCoverage, UsageCoverageReason } from "./transcript-usage.js";
import { usageRecordKey } from "./transcript-usage.js";
import { USAGE_RECORD_PROVIDERS, type UsageRecord, type UsageTokens } from "./usage.js";

export { SESSION_PURPOSES };
export type LedgerCoverageReason = UsageCoverageReason | "running" | "recording-error";
export interface LedgerCoverage { coverage: UsageCoverage; reason?: LedgerCoverageReason }

export function combineCoverage(parts: readonly { coverage: UsageCoverage; coverageReason?: LedgerCoverageReason }[]): LedgerCoverage {
  const live = parts.filter(part => part.coverage !== "none");
  if (live.length === 0) return { coverage: "none" };
  if (live.every(part => part.coverage === "complete")) return { coverage: "complete" };
  const gap = live.find(part => part.coverage === "partial" && part.coverageReason !== "running");
  if (!gap) return { coverage: "partial", reason: "running" };
  return gap.coverageReason === undefined ? { coverage: "partial" } : { coverage: "partial", reason: gap.coverageReason };
}
export interface LedgerHeader {
  sessionId: string;
  provider: Provider;
  projectId: string;
  createdAt: string;
  lastActiveAt?: string;
  team?: TeamAssignment;
  profileId?: string;
  purpose?: SessionPurpose;
  configId?: string;
  accountId?: string;
  quotaPoolId?: string;
}
export interface LedgerState extends LedgerCoverage {
  cursor: number;
  seen: number;
  refused: number;
  exited: boolean;
  journaled?: LedgerCoverage & { finalDrain?: "complete" | "incomplete" | "skipped" };
}
export interface StoredSession extends LedgerState {
  sessionId: string;
  provider: Provider;
  projectId: string;
  createdAt: string;
  lastActiveAt?: string;
  latestRecordAt?: string;
  runId?: string;
  memberId?: string;
  revision?: number;
  role?: string;
  taskKey?: string;
  profileId?: string;
  purpose?: SessionPurpose;
  configId?: string;
  accountId?: string;
  quotaPoolId?: string;
}
export type SealedSession = { provider: Provider; projectId: string; createdAt: string; lastActiveAt?: string; measured: boolean; team?: TeamAssignment; profileId?: string; accountId?: string; quotaPoolId?: string; exited?: true };
export type SealedLedger = { cursors: Record<string, number>; sessions: Record<string, SealedSession>; rows: Record<string, UsageRecord>; briefings: Record<string, { projectId: string; at: string; record?: UsageRecord }> };

const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const REASON = /^[a-z][a-z0-9-]{0,39}$/;
const CONFIG_ID = /^[0-9a-f]{64}$/;
const ROLE = /^[a-z][a-z0-9-]{0,39}$/;
const PROVIDERS: readonly string[] = ["claude", "codex", "grok", "opencode", "antigravity", "demo"];
const RECORD_PROVIDERS: readonly string[] = USAGE_RECORD_PROVIDERS;
const SOURCES: readonly string[] = ["requested", "reported", "unknown"];
const COVERAGES: readonly string[] = ["none", "partial", "complete"];
const FINAL_DRAINS: readonly string[] = ["complete", "incomplete", "skipped"];
const SEALED_IMPORT = "sealed-import";
const TOKEN_CLASSES = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;

const SESSION_COLUMNS = ["session_id", "provider", "project_ref", "created_at", "last_active_at", "coverage", "coverage_reason",
  "journaled_coverage", "journaled_reason", "final_drain", "run_id", "member_id", "revision", "role", "task_key", "profile_id",
  "purpose", "config_id", "account_id", "quota_pool_id", "journal_cursor", "records_seen", "records_refused", "exited"] as const;
const RECORD_COLUMNS = ["record_key", "provider", "session_id", "completed_at", "model_ref", "model_source", "input", "output",
  "reasoning", "cache_read", "cache_write", "cache_write_1h", "reported_cost", "secondary"] as const;
const BRIEFING_COLUMNS = ["briefing_key", "project_ref", "at", "model_ref", "model_source", "input", "output", "reasoning",
  "cache_read", "cache_write", "reported_cost"] as const;

function upsert(table: string, columns: readonly string[], key: string): string {
  const update = columns.filter(column => column !== key).map(column => `${column}=excluded.${column}`).join(", ");
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT(${key}) DO UPDATE SET ${update}`;
}

function utcSortKey(column: string): string {
  return `printf('%07d%s', 1000000 + CAST(${column} AS INTEGER), substr(${column}, -20))`;
}

const SCHEMA = [
  "CREATE TABLE usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE usage_projects (project_ref TEXT PRIMARY KEY, encrypted_project TEXT NOT NULL)",
  "CREATE TABLE usage_models (model_ref INTEGER PRIMARY KEY, model_key TEXT NOT NULL UNIQUE, encrypted_model TEXT NOT NULL)",
  `CREATE TABLE usage_sessions (
    session_id TEXT PRIMARY KEY, provider TEXT NOT NULL,
    project_ref TEXT NOT NULL REFERENCES usage_projects(project_ref),
    created_at TEXT NOT NULL, last_active_at TEXT,
    coverage TEXT NOT NULL, coverage_reason TEXT, journaled_coverage TEXT, journaled_reason TEXT, final_drain TEXT,
    run_id TEXT, member_id TEXT, revision INTEGER, role TEXT, task_key TEXT,
    profile_id TEXT, purpose TEXT, config_id TEXT, account_id TEXT, quota_pool_id TEXT,
    journal_cursor INTEGER NOT NULL DEFAULT 0, records_seen INTEGER NOT NULL DEFAULT 0,
    records_refused INTEGER NOT NULL DEFAULT 0, exited INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE usage_records (
    record_key TEXT PRIMARY KEY, provider TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES usage_sessions(session_id),
    completed_at TEXT NOT NULL, model_ref INTEGER NOT NULL REFERENCES usage_models(model_ref), model_source TEXT NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
    cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL DEFAULT 0,
    reported_cost REAL NOT NULL DEFAULT 0, secondary INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE usage_briefings (
    briefing_key TEXT PRIMARY KEY, project_ref TEXT NOT NULL REFERENCES usage_projects(project_ref), at TEXT NOT NULL,
    model_ref INTEGER REFERENCES usage_models(model_ref), model_source TEXT,
    input INTEGER, output INTEGER, reasoning INTEGER, cache_read INTEGER, cache_write INTEGER, reported_cost REAL
  )`,
  "CREATE INDEX usage_sessions_by_member ON usage_sessions (run_id, member_id)",
  "CREATE INDEX usage_sessions_by_project ON usage_sessions (project_ref)",
];

export const usageModule: EvidenceModule = {
  name: "usage",
  version: 3,
  readVersion: 1,
  migrate(tx, from) {
    if (from === 0) for (const sql of SCHEMA) tx.exec(sql);
    if (from === 1) tx.exec("DROP INDEX usage_records_by_session; DROP INDEX usage_records_by_time");
    if (from > 0 && from < 3) {
      const sessionSql = tx.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_sessions'")?.sql ?? "";
      if (!/\baccount_id\b/.test(sessionSql)) tx.exec("ALTER TABLE usage_sessions ADD COLUMN account_id TEXT");
      if (!/\bquota_pool_id\b/.test(sessionSql)) tx.exec("ALTER TABLE usage_sessions ADD COLUMN quota_pool_id TEXT");
    }
    tx.exec(`CREATE INDEX IF NOT EXISTS usage_records_by_session_time ON usage_records (session_id, ${utcSortKey("completed_at")}, completed_at)`);
    tx.exec(`CREATE INDEX IF NOT EXISTS usage_records_by_time ON usage_records (${utcSortKey("completed_at")}, completed_at)`);
    tx.exec("CREATE INDEX IF NOT EXISTS usage_records_by_model ON usage_records (model_ref)");
    tx.exec("CREATE INDEX IF NOT EXISTS usage_briefings_by_model ON usage_briefings (model_ref)");
    tx.exec(`CREATE INDEX IF NOT EXISTS usage_briefings_by_time ON usage_briefings (${utcSortKey("at")}, at)`);
    tx.exec(`CREATE INDEX IF NOT EXISTS usage_briefings_by_project_time ON usage_briefings (project_ref, ${utcSortKey("at")}, at)`);
    tx.exec("CREATE INDEX IF NOT EXISTS usage_sessions_by_provider ON usage_sessions (provider)");
    tx.exec("CREATE INDEX IF NOT EXISTS usage_sessions_by_task ON usage_sessions (run_id, task_key, revision)");
    tx.exec("CREATE INDEX IF NOT EXISTS usage_sessions_by_account ON usage_sessions (account_id)");
    tx.exec("CREATE INDEX IF NOT EXISTS usage_sessions_by_quota_pool ON usage_sessions (quota_pool_id)");
  },
  counts(db) {
    const row = db.get<{ sessions: number; records: number; briefings: number }>(
      "SELECT (SELECT count(*) FROM usage_sessions) AS sessions, (SELECT count(*) FROM usage_records) AS records, "
      + "(SELECT count(*) FROM usage_briefings) AS briefings",
    );
    return { sessions: row?.sessions ?? 0, records: row?.records ?? 0, briefings: row?.briefings ?? 0 };
  },
};

const opaque = (value: unknown): value is string => typeof value === "string" && OPAQUE_ID.test(value);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function isoTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

export function ledgerRecord(value: unknown): UsageRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const text = (field: unknown, min: number, max: number): field is string => typeof field === "string" && field.length >= min && field.length <= max;
  const tokens = raw.tokens;
  if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) return undefined;
  const counts = tokens as Record<string, unknown>;
  if (!TOKEN_CLASSES.every(name => isCount(counts[name]))) return undefined;
  const completedAt = isoTime(raw.completedAt);
  if (!completedAt || typeof raw.provider !== "string" || !RECORD_PROVIDERS.includes(raw.provider)) return undefined;
  if (!text(raw.providerId, 1, 200) || !text(raw.modelId, 1, 200) || !text(raw.messageId, 1, 512) || !text(raw.partId, 0, 512)) return undefined;
  if (typeof raw.modelSource !== "string" || !SOURCES.includes(raw.modelSource)) return undefined;
  const { input, output, reasoning, cacheRead, cacheWrite } = counts as unknown as UsageTokens;
  if (raw.cacheWrite1h !== undefined && !(isCount(raw.cacheWrite1h) && raw.cacheWrite1h <= cacheWrite)) return undefined;
  if (typeof raw.reportedCost !== "number" || !Number.isFinite(raw.reportedCost) || raw.reportedCost < 0) return undefined;
  if (raw.secondary !== undefined && raw.secondary !== true) return undefined;
  return {
    provider: raw.provider as UsageRecord["provider"],
    providerId: raw.providerId as string,
    modelId: raw.modelId as string,
    messageId: raw.messageId as string,
    partId: raw.partId as string,
    modelSource: raw.modelSource as UsageRecord["modelSource"],
    completedAt,
    tokens: { input, output, reasoning, cacheRead, cacheWrite },
    reportedCost: raw.reportedCost,
    ...(raw.cacheWrite1h !== undefined ? { cacheWrite1h: raw.cacheWrite1h as number } : {}),
    ...(raw.secondary === true ? { secondary: true as const } : {}),
  };
}

export function legacyOpenCodeKey(record: UsageRecord, sessionId: string): string {
  return `opencode:${sessionId}/${record.messageId}/${record.partId}`;
}

export function ledgerKey(record: UsageRecord, sessionId: string): string {
  if (record.provider !== "opencode") return usageRecordKey(record);
  if (record.messageId.includes("/") || record.partId.includes("/")) {
    return `opencode-tuple:${JSON.stringify([sessionId, record.messageId, record.partId])}`;
  }
  return legacyOpenCodeKey(record, sessionId);
}

function ensureProject(tx: EvidenceTx, projectId: string): string {
  const ref = tx.index("project", projectId);
  if (!tx.get("SELECT 1 AS found FROM usage_projects WHERE project_ref=?", ref)) {
    tx.run("INSERT INTO usage_projects (project_ref, encrypted_project) VALUES (?, ?)", ref, tx.seal("usage_projects", ref, projectId));
  }
  return ref;
}

function ensureModel(tx: EvidenceTx, providerId: string, modelId: string): number {
  const key = tx.index("model", `${providerId}\u0000${modelId}`);
  const row = tx.get<{ model_ref: number }>("SELECT model_ref FROM usage_models WHERE model_key=?", key);
  if (row) return row.model_ref;
  const sealed = tx.seal("usage_models", key, { providerId, modelId });
  return tx.run("INSERT INTO usage_models (model_key, encrypted_model) VALUES (?, ?)", key, sealed).lastInsertRowid;
}

export function writeSession(tx: EvidenceTx, header: LedgerHeader, state: LedgerState): boolean {
  const createdAt = isoTime(header.createdAt);
  const lastActiveAt = header.lastActiveAt === undefined ? null : isoTime(header.lastActiveAt);
  const team = header.team;
  if (!opaque(header.sessionId) || typeof header.provider !== "string" || !PROVIDERS.includes(header.provider)) return false;
  if (typeof header.projectId !== "string" || !createdAt || lastActiveAt === undefined) return false;
  if (team && (!opaque(team.runId) || !opaque(team.memberId) || !isCount(team.revision))) return false;
  if (header.profileId !== undefined && !opaque(header.profileId)) return false;
  if (header.accountId !== undefined && !opaque(header.accountId)) return false;
  if (header.quotaPoolId !== undefined && !opaque(header.quotaPoolId)) return false;
  if (header.purpose !== undefined && !SESSION_PURPOSES.includes(header.purpose)) return false;
  if (!COVERAGES.includes(state.coverage) || !isCount(state.cursor) || !isCount(state.seen) || !isCount(state.refused)) return false;
  if (state.reason !== undefined && !REASON.test(state.reason) && state.reason !== "running") return false;
  const journaled = state.journaled;
  if (journaled && (!COVERAGES.includes(journaled.coverage) || (journaled.reason !== undefined && !REASON.test(journaled.reason))
    || (journaled.finalDrain !== undefined && !FINAL_DRAINS.includes(journaled.finalDrain)))) return false;
  const projectRef = ensureProject(tx, header.projectId);
  const priorScope = header.accountId !== undefined || header.quotaPoolId !== undefined
    ? tx.get<{ account_id: string | null; quota_pool_id: string | null }>("SELECT account_id, quota_pool_id FROM usage_sessions WHERE session_id=?", header.sessionId)
    : undefined;
  const values = [
    header.sessionId,
    header.provider,
    projectRef,
    createdAt,
    lastActiveAt,
    state.coverage,
    state.reason ?? null,
    journaled?.coverage ?? null,
    journaled?.reason ?? null,
    journaled?.finalDrain ?? null,
    team?.runId ?? null,
    team?.memberId ?? null,
    team?.revision ?? null,
    team && ROLE.test(team.role) ? team.role : null,
    team?.taskId === undefined ? null : tx.index("task", team.taskId),
    header.profileId ?? null,
    header.purpose ?? (team ? "work" : null),
    header.configId !== undefined && CONFIG_ID.test(header.configId) ? header.configId : null,
    header.accountId ?? null,
    header.quotaPoolId ?? null,
    state.cursor,
    state.seen,
    state.refused,
    state.exited ? 1 : 0,
  ];
  tx.run(upsert("usage_sessions", SESSION_COLUMNS, "session_id"), ...values);
  if (priorScope && header.quotaPoolId && priorScope.quota_pool_id !== header.quotaPoolId) {
    bumpUsageMeta(tx, `headroom_rev:pool:${header.quotaPoolId}`);
  }
  if (priorScope && header.accountId && priorScope.account_id !== header.accountId) {
    bumpUsageMeta(tx, `headroom_rev:acct:${header.accountId}`);
  }
  return true;
}

export function closeMissingSession(tx: EvidenceTx, sessionId: string, lastActiveAt: string, reason: LedgerCoverageReason): boolean {
  const at = isoTime(lastActiveAt);
  if (!at || !REASON.test(reason)) return false;
  return tx.run(
    "UPDATE usage_sessions SET last_active_at=?, coverage='partial', coverage_reason=?, exited=1 WHERE session_id=? AND exited=0",
    at, reason, sessionId,
  ).changes === 1;
}

type StoredTokens = { input: number; output: number; reasoning: number; cache_read: number; cache_write: number; cache_write_1h: number };
type StoredRecord = Record<(typeof RECORD_COLUMNS)[number], string | number> & StoredTokens & { session_id: string };
const total = (row: StoredTokens) => row.input + row.output + row.reasoning + row.cache_read + row.cache_write;

function recordFields(record: UsageRecord) {
  return {
    provider: record.provider, completed_at: record.completedAt, model_source: record.modelSource,
    input: record.tokens.input, output: record.tokens.output, reasoning: record.tokens.reasoning,
    cache_read: record.tokens.cacheRead, cache_write: record.tokens.cacheWrite, cache_write_1h: record.cacheWrite1h ?? 0,
    reported_cost: record.reportedCost, secondary: record.secondary ? 1 : 0,
  };
}

export class LegacyUsageIdentityError extends Error {}

function recoverLegacyKey(tx: EvidenceTx, legacy: string, stored: StoredRecord, sessionId: string, resolveLegacyOwner?: () => UsageRecord | undefined) {
  const historical = ledgerRecord(resolveLegacyOwner?.());
  if (historical?.provider === "opencode" && tx.index("usage-record", legacyOpenCodeKey(historical, sessionId)) === legacy) {
    const model = modelNames(tx, stored.model_ref as number, new Map());
    const expected: StoredRecord = { ...recordFields(historical), session_id: sessionId, record_key: legacy, model_ref: stored.model_ref };
    if (model.providerId === historical.providerId && model.modelId === historical.modelId
      && RECORD_COLUMNS.every(column => expected[column] === stored[column])) {
      const key = tx.index("usage-record", ledgerKey(historical, sessionId));
      tx.run("UPDATE usage_records SET record_key=? WHERE record_key=?", key, legacy);
      return key;
    }
  }
  throw new LegacyUsageIdentityError("The historical OpenCode usage record is required to identify the legacy row");
}

function bumpUsageMeta(tx: EvidenceTx, key: string): void {
  tx.run(
    "INSERT INTO usage_meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
    key,
  );
}

export function writeRecordWithOwner(tx: EvidenceTx, sessionId: string, record: UsageRecord, resolveLegacyOwner?: () => UsageRecord | undefined): { status: "inserted" | "replaced" | "kept"; ownerSessionId: string } {
  const checked = ledgerRecord(record);
  if (!checked) throw new TypeError("A usage record must pass ledgerRecord before it is stored.");
  const sessionRow = tx.get<{ account_id: string | null; quota_pool_id: string | null }>(
    "SELECT account_id, quota_pool_id FROM usage_sessions WHERE session_id=?",
    sessionId,
  );
  if (!sessionRow) throw new Error("The usage session row must exist before its records");
  const identity = ledgerKey(checked, sessionId);
  const key = tx.index("usage-record", identity);
  const selectPrior = `SELECT ${RECORD_COLUMNS.join(", ")} FROM usage_records WHERE record_key=?`;
  let prior = tx.get<StoredRecord>(selectPrior, key);
  if (!prior && identity.startsWith("opencode-tuple:")) {
    const legacy = tx.index("usage-record", legacyOpenCodeKey(checked, sessionId));
    const stored = tx.get<StoredRecord>(selectPrior, legacy);
    if (stored) {
      const recovered = recoverLegacyKey(tx, legacy, stored, sessionId, resolveLegacyOwner);
      if (recovered === key) prior = { ...stored, record_key: key };
    }
  }
  const fields = recordFields(checked);
  const owner = prior && checked.provider !== "opencode" ? prior.session_id : sessionId;
  if (prior && checked.provider !== "opencode") {
    const larger = total(fields) !== total(prior) ? total(fields) > total(prior)
      : fields.reasoning !== prior.reasoning ? fields.reasoning > prior.reasoning
        : fields.cache_write_1h > prior.cache_write_1h;
    if (!larger) return { status: "kept", ownerSessionId: owner };
  }
  const next: StoredRecord = {
    record_key: key,
    session_id: owner,
    model_ref: ensureModel(tx, checked.providerId, checked.modelId),
    ...fields,
  };
  if (prior && checked.provider === "opencode" && RECORD_COLUMNS.every(column => prior[column] === next[column])) {
    return { status: "kept", ownerSessionId: owner };
  }
  tx.run(upsert("usage_records", RECORD_COLUMNS, "record_key"), ...RECORD_COLUMNS.map(column => next[column]));
  bumpUsageMeta(tx, `headroom_rev:${checked.provider}`);
  const ownerScope = owner === sessionId
    ? sessionRow
    : tx.get<{ account_id: string | null; quota_pool_id: string | null }>("SELECT account_id, quota_pool_id FROM usage_sessions WHERE session_id=?", owner);
  if (ownerScope?.quota_pool_id) bumpUsageMeta(tx, `headroom_rev:pool:${ownerScope.quota_pool_id}`);
  if (ownerScope?.account_id) bumpUsageMeta(tx, `headroom_rev:acct:${ownerScope.account_id}`);
  return { status: prior ? "replaced" : "inserted", ownerSessionId: owner };
}

function hasUsageMeta(db: EvidenceDb): boolean {
  return db.get("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='usage_meta'") !== undefined;
}

export function providerUsageRevision(db: EvidenceDb, provider: Provider): string {
  if (!hasUsageMeta(db)) return "0";
  return db.get<{ value: string }>("SELECT value FROM usage_meta WHERE key=?", `headroom_rev:${provider}`)?.value ?? "0";
}

export function quotaPoolUsageRevision(db: EvidenceDb, quotaPoolId: string, accountIds: readonly string[] = []): string {
  const keys = [`headroom_rev:pool:${quotaPoolId}`, ...accountIds.map(id => `headroom_rev:acct:${id}`)];
  if (!hasUsageMeta(db)) return keys.map(() => "0").join(",");
  const rows = db.all<{ key: string; value: string }>(
    "SELECT key, value FROM usage_meta WHERE key IN (SELECT value FROM json_each(?))",
    JSON.stringify(keys),
  );
  const byKey = new Map(rows.map(row => [row.key, row.value]));
  return keys.map(key => byKey.get(key) ?? "0").join(",");
}

export function writeRecord(tx: EvidenceTx, sessionId: string, record: UsageRecord): "inserted" | "replaced" | "kept" {
  return writeRecordWithOwner(tx, sessionId, record).status;
}

export function writeBriefing(tx: EvidenceTx, key: string, projectId: string, at: string, record?: UsageRecord): void {
  const time = isoTime(at);
  if (!time || typeof projectId !== "string") throw new TypeError("A briefing needs a project and a valid time");
  const checked = record === undefined ? undefined : ledgerRecord(record);
  if (record !== undefined && !checked) throw new TypeError("A briefing record must pass ledgerRecord before it is stored.");
  const projectRef = ensureProject(tx, projectId);
  const modelRef = checked ? ensureModel(tx, checked.providerId, checked.modelId) : null;
  tx.run(upsert("usage_briefings", BRIEFING_COLUMNS, "briefing_key"), tx.index("usage-record", `briefing:${key}`), projectRef, time,
    modelRef, checked?.modelSource ?? null, checked?.tokens.input ?? null, checked?.tokens.output ?? null,
    checked?.tokens.reasoning ?? null, checked?.tokens.cacheRead ?? null, checked?.tokens.cacheWrite ?? null,
    checked?.reportedCost ?? null);
}

function modelNames(db: EvidenceDb, ref: number, cache: Map<number, { providerId: string; modelId: string }>) {
  const hit = cache.get(ref);
  if (hit) return hit;
  const row = db.get<{ model_key: string; encrypted_model: string }>("SELECT model_key, encrypted_model FROM usage_models WHERE model_ref=?", ref);
  if (!row) throw new Error("A usage record names a model that is not stored");
  const names = db.open<{ providerId: string; modelId: string }>("usage_models", row.model_key, row.encrypted_model);
  cache.set(ref, names);
  return names;
}

type StoredProject = { project_ref: string; encrypted_project: string };

function projectName(db: EvidenceDb, row: StoredProject, cache: Map<string, string>): string {
  const hit = cache.get(row.project_ref);
  if (hit !== undefined) return hit;
  const project = db.open<string>("usage_projects", row.project_ref, row.encrypted_project);
  cache.set(row.project_ref, project);
  return project;
}

export function validateUsageDimensions(db: EvidenceDb): void {
  const projects = db.all<StoredProject>(`SELECT project_ref, encrypted_project FROM usage_projects p
    WHERE EXISTS (SELECT 1 FROM usage_sessions s WHERE s.project_ref=p.project_ref)
       OR EXISTS (SELECT 1 FROM usage_briefings b WHERE b.project_ref=p.project_ref)`);
  for (const row of projects) db.open("usage_projects", row.project_ref, row.encrypted_project);
  const models = db.all<{ model_key: string; encrypted_model: string }>(`SELECT model_key, encrypted_model FROM usage_models m
    WHERE EXISTS (SELECT 1 FROM usage_records r WHERE r.model_ref=m.model_ref)
       OR EXISTS (SELECT 1 FROM usage_briefings b WHERE b.model_ref=m.model_ref)`);
  for (const row of models) db.open("usage_models", row.model_key, row.encrypted_model);
}

type Condition = [string, SQLInputValue | SQLInputValue[] | undefined];

function whereDefined(conditions: Condition[]) {
  const predicates: string[] = [], params: SQLInputValue[] = [];
  for (const [predicate, value] of conditions) {
    if (value === undefined) continue;
    predicates.push(predicate);
    if (Array.isArray(value)) params.push(...value);
    else params.push(value);
  }
  return { sql: predicates.length ? ` WHERE ${predicates.join(" AND ")}` : "", params };
}

type SessionFilter = {
  sessionIds?: readonly string[]; projectId?: string; runId?: string; memberId?: string; provider?: Provider;
  taskId?: string; revision?: number; accountId?: string; quotaPoolId?: string; latestRecordAt?: boolean;
};

export function readSessions(db: EvidenceDb, filter: SessionFilter = {}): StoredSession[] {
  const where = whereDefined([
    ["s.session_id IN (SELECT value FROM json_each(?))", JSON.stringify(filter.sessionIds)],
    ["s.project_ref=?", filter.projectId === undefined ? undefined : db.index("project", filter.projectId)],
    ["s.run_id=?", filter.runId], ["s.member_id=?", filter.memberId], ["s.provider=?", filter.provider],
    ["s.task_key=?", filter.taskId === undefined ? undefined : db.index("task", filter.taskId)],
    ["s.revision=?", filter.revision],
    ["s.account_id=?", filter.accountId],
    ["s.quota_pool_id=?", filter.quotaPoolId],
  ]);
  const latest = filter.latestRecordAt ? `, CASE WHEN s.coverage != 'none' THEN
    (SELECT r.completed_at FROM usage_records r WHERE r.session_id=s.session_id ORDER BY ${utcSortKey("r.completed_at")} DESC LIMIT 1)
    END AS latest_record_at` : "";
  const rows = db.all<Record<string, unknown> & StoredProject>(
    `SELECT s.*, p.encrypted_project${latest} FROM usage_sessions s JOIN usage_projects p ON p.project_ref=s.project_ref${where.sql} ORDER BY s.session_id`,
    ...where.params,
  );
  const projects = new Map<string, string>();
  return rows.map((row) => {
    const optional = <K extends string>(key: K, value: unknown) => value === null || value === undefined ? {} : { [key]: value };
    return {
      sessionId: row.session_id as string,
      provider: row.provider as Provider,
      projectId: projectName(db, row, projects),
      createdAt: row.created_at as string,
      ...optional("lastActiveAt", row.last_active_at),
      ...optional("latestRecordAt", row.latest_record_at),
      coverage: row.coverage as UsageCoverage,
      ...optional("reason", row.coverage_reason),
      cursor: row.journal_cursor as number,
      seen: row.records_seen as number,
      refused: row.records_refused as number,
      exited: row.exited === 1,
      ...(row.journaled_coverage === null ? {} : { journaled: {
        coverage: row.journaled_coverage as UsageCoverage,
        ...optional("reason", row.journaled_reason),
        ...optional("finalDrain", row.final_drain),
      } as NonNullable<LedgerState["journaled"]> }),
      ...optional("runId", row.run_id),
      ...optional("memberId", row.member_id),
      ...optional("revision", row.revision),
      ...optional("role", row.role),
      ...optional("taskKey", row.task_key),
      ...optional("profileId", row.profile_id),
      ...optional("purpose", row.purpose),
      ...optional("configId", row.config_id),
      ...optional("accountId", row.account_id),
      ...optional("quotaPoolId", row.quota_pool_id),
    };
  });
}

export function readRunTaskKeys(db: EvidenceDb, runIds: readonly string[]): { runId: string; taskKey: string }[] {
  if (!runIds.length) return [];
  return db.all(`SELECT DISTINCT run_id AS runId, task_key AS taskKey FROM usage_sessions
    WHERE run_id IN (SELECT value FROM json_each(?)) AND task_key IS NOT NULL`, JSON.stringify(runIds));
}

type TimeFilter = { from?: string; to?: string };

function timeCondition(column: string, operator: ">=" | "<", value?: string): Condition {
  const predicate = `${utcSortKey(column)} ${operator} ${utcSortKey("?")}`;
  if (value === undefined) return [predicate, undefined];
  const time = isoTime(value);
  if (!time) throw new TypeError("A usage time filter must be a valid time");
  return [predicate, [time, time]];
}

export function hasUsageBefore(db: EvidenceDb, iso: string): boolean {
  const before = (table: string, column: string) => {
    const where = whereDefined([timeCondition(column, "<", iso)]);
    return db.get(`SELECT 1 AS found FROM ${table}${where.sql} LIMIT 1`, ...where.params) !== undefined;
  };
  return before("usage_records", "completed_at") || before("usage_briefings", "at");
}

export function firstUsageAtOrAfter(db: EvidenceDb, iso: string): string | undefined {
  function first(table: string, column: string) {
    const where = whereDefined([timeCondition(column, ">=", iso)]);
    return db.get<{ at: string }>(`SELECT ${column} AS at FROM ${table}${where.sql} ORDER BY ${utcSortKey(column)} LIMIT 1`, ...where.params)?.at;
  }
  const record = first("usage_records", "completed_at"), briefing = first("usage_briefings", "at");
  if (record === undefined) return briefing;
  if (briefing === undefined) return record;
  return Date.parse(record) <= Date.parse(briefing) ? record : briefing;
}

export function readRecords(
  db: EvidenceDb,
  filter: TimeFilter & {
    sessionIds?: readonly string[];
    providers?: readonly Provider[];
    measuredOnly?: boolean;
    quotaPoolId?: string;
    accountId?: string;
    accountIds?: readonly string[];
  } = {},
): { sessionId: string; record: UsageRecord }[] {
  const accountList = filter.accountIds ?? (filter.accountId !== undefined ? [filter.accountId] : undefined);
  if (filter.sessionIds?.length === 0 || filter.providers?.length === 0) return [];
  if (filter.quotaPoolId === undefined && accountList?.length === 0) return [];
  const scopeCondition: Condition = filter.quotaPoolId !== undefined && accountList && accountList.length > 0
    ? ["EXISTS (SELECT 1 FROM usage_sessions s WHERE s.session_id=usage_records.session_id AND (s.quota_pool_id=? OR (s.quota_pool_id IS NULL AND s.account_id IN (SELECT value FROM json_each(?)))))", [filter.quotaPoolId, JSON.stringify(accountList)]]
    : filter.quotaPoolId !== undefined
      ? ["EXISTS (SELECT 1 FROM usage_sessions s WHERE s.session_id=usage_records.session_id AND s.quota_pool_id=?)", filter.quotaPoolId]
      : accountList && accountList.length > 0
        ? ["EXISTS (SELECT 1 FROM usage_sessions s WHERE s.session_id=usage_records.session_id AND s.account_id IN (SELECT value FROM json_each(?)))", JSON.stringify(accountList)]
        : ["", undefined];
  const where = whereDefined([
    ["session_id IN (SELECT value FROM json_each(?))", JSON.stringify(filter.sessionIds)],
    ["provider IN (SELECT value FROM json_each(?))", JSON.stringify(filter.providers)],
    ["EXISTS (SELECT 1 FROM usage_sessions s WHERE s.session_id=usage_records.session_id AND s.coverage != ?)", filter.measuredOnly ? "none" : undefined],
    scopeCondition,
    timeCondition("completed_at", ">=", filter.from), timeCondition("completed_at", "<", filter.to),
  ]);
  const rows = db.all<Record<string, unknown>>(
    `SELECT session_id, provider, completed_at, model_ref, model_source, input, output, reasoning, cache_read, cache_write,
      cache_write_1h, reported_cost, secondary FROM usage_records${where.sql}
      ORDER BY completed_at, record_key`,
    ...where.params,
  );
  const cache = new Map<number, { providerId: string; modelId: string }>();
  return rows.map((row) => {
    const names = modelNames(db, row.model_ref as number, cache);
    const cacheWrite1h = row.cache_write_1h as number;
    const record: UsageRecord = {
      provider: row.provider as UsageRecord["provider"],
      providerId: names.providerId,
      modelId: names.modelId,
      messageId: "",
      partId: "",
      modelSource: row.model_source as UsageRecord["modelSource"],
      completedAt: row.completed_at as string,
      tokens: {
        input: row.input as number,
        output: row.output as number,
        reasoning: row.reasoning as number,
        cacheRead: row.cache_read as number,
        cacheWrite: row.cache_write as number,
      },
      reportedCost: row.reported_cost as number,
      ...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
      ...(row.secondary === 1 ? { secondary: true as const } : {}),
    };
    return { sessionId: row.session_id as string, record };
  });
}

export function readBriefings(db: EvidenceDb, filter: TimeFilter & { projectId?: string } = {}): { projectId: string; at: string; record?: UsageRecord }[] {
  const where = whereDefined([
    ["b.project_ref=?", filter.projectId === undefined ? undefined : db.index("project", filter.projectId)],
    timeCondition("b.at", ">=", filter.from), timeCondition("b.at", "<", filter.to),
  ]);
  const rows = db.all<Record<string, unknown> & StoredProject>(
    `SELECT b.*, p.encrypted_project FROM usage_briefings b JOIN usage_projects p ON p.project_ref=b.project_ref${where.sql} ORDER BY b.at, b.briefing_key`,
    ...where.params,
  );
  const projects = new Map<string, string>();
  const cache = new Map<number, { providerId: string; modelId: string }>();
  return rows.map((row) => {
    const projectId = projectName(db, row, projects);
    const at = row.at as string;
    if (row.model_ref === null) return { projectId, at };
    const names = modelNames(db, row.model_ref as number, cache);
    return { projectId, at, record: {
      provider: "opencode",
      providerId: names.providerId,
      modelId: names.modelId,
      messageId: "",
      partId: "",
      modelSource: row.model_source as UsageRecord["modelSource"],
      completedAt: at,
      tokens: {
        input: row.input as number,
        output: row.output as number,
        reasoning: row.reasoning as number,
        cacheRead: row.cache_read as number,
        cacheWrite: row.cache_write as number,
      },
      reportedCost: row.reported_cost as number,
    } };
  });
}

export function importState(db: EvidenceDb): "pending" | "done" {
  return db.get("SELECT value FROM usage_meta WHERE key=?", SEALED_IMPORT) ? "done" : "pending";
}

export function importLedger(tx: EvidenceTx, ledger: SealedLedger | undefined, outcome: "imported" | "absent" | "unreadable"):
  { sessions: number; records: number; briefings: number; refused: number } {
  const counts = { sessions: 0, records: 0, briefings: 0, refused: 0 };
  if (tx.get("SELECT value FROM usage_meta WHERE key=?", SEALED_IMPORT)) return counts;
  if (outcome === "imported" && ledger) {
    const imported = new Set<string>();
    for (const [sessionId, session] of Object.entries(ledger.sessions)) {
      const state: LedgerState = session.measured
        ? { coverage: "complete", cursor: ledger.cursors[sessionId] ?? 0, seen: 0, refused: 0, exited: session.exited === true }
        : { coverage: "none", reason: "unsupported", cursor: 0, seen: 0, refused: 0, exited: false };
      const header: LedgerHeader = {
        sessionId,
        provider: session.provider,
        projectId: session.projectId,
        createdAt: session.createdAt,
        ...(session.lastActiveAt === undefined ? {} : { lastActiveAt: session.lastActiveAt }),
        ...(session.team === undefined ? {} : { team: session.team }),
        ...(session.profileId === undefined ? {} : { profileId: session.profileId }),
        ...(session.accountId === undefined ? {} : { accountId: session.accountId }),
        ...(session.quotaPoolId === undefined ? {} : { quotaPoolId: session.quotaPoolId }),
      };
      if (writeSession(tx, header, state)) {
        imported.add(sessionId);
        counts.sessions++;
      } else counts.refused++;
    }
    for (const [key, value] of Object.entries(ledger.rows)) {
      const slash = key.indexOf("/");
      const sessionId = slash > 0 ? key.slice(0, slash) : "";
      const record = ledgerRecord(value);
      if (!record || !imported.has(sessionId)) {
        counts.refused++;
        continue;
      }
      if (writeRecord(tx, sessionId, record) !== "kept") counts.records++;
    }
    for (const [key, briefing] of Object.entries(ledger.briefings)) {
      const record = briefing.record === undefined ? undefined : ledgerRecord(briefing.record);
      if ((briefing.record !== undefined && !record) || !isoTime(briefing.at) || typeof briefing.projectId !== "string") {
        counts.refused++;
        continue;
      }
      writeBriefing(tx, key, briefing.projectId, briefing.at, record);
      counts.briefings++;
    }
  }
  tx.run("INSERT INTO usage_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", SEALED_IMPORT, outcome);
  return counts;
}

export function readUsageModelNames(db: EvidenceDb, projectId?: string) {
  const project = projectId === undefined ? [] : [db.index("project", projectId)];
  const models = db.all<{ model_key: string; encrypted_model: string }>(
    `SELECT m.model_key, m.encrypted_model FROM usage_models m
     WHERE EXISTS (SELECT 1 FROM usage_records r JOIN usage_sessions s ON s.session_id=r.session_id
                   WHERE r.model_ref=m.model_ref AND s.coverage != 'none'${project.length ? " AND s.project_ref=?" : ""})
        OR EXISTS (SELECT 1 FROM usage_briefings b
                   WHERE b.model_ref=m.model_ref${project.length ? " AND b.project_ref=?" : ""})`,
    ...project, ...project,
  );
  return models.map(row => db.open<{ providerId: string; modelId: string }>("usage_models", row.model_key, row.encrypted_model));
}

