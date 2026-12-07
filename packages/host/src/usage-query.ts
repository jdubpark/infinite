import type { EvidenceStore } from "./evidence/store.js";
import { EvidenceError, type EvidenceDb } from "./evidence/types.js";
import type { Provider } from "./types.js";
import type { UsageRecord } from "./usage.js";
import { firstUsageAtOrAfter, readBriefings, readRecords, readRunTaskKeys, readSessions, readUsageModelNames, validateUsageDimensions, type StoredSession } from "./usage-store.js";

export const LEDGER_KEEP_MS = 2_000;

type Scope = {
  sessionIds?: string[];
  projectId?: string;
  provider?: Provider;
  runId?: string;
  memberId?: string;
  taskId?: string;
  revision?: number;
  from?: string;
  to?: string;
  runTasks?: boolean;
  includeModels?: boolean;
};

function grouped<T>(rows: T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row), existing = groups.get(id);
    if (existing) existing.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function loadSnapshot(db: EvidenceDb, scope: Scope) {
  const { projectId, provider, from, to, runTasks, includeModels, ...identity } = scope;
  const sessions = readSessions(db, { ...identity, projectId, provider, latestRecordAt: from !== undefined });
  const specificSessions = identity.sessionIds !== undefined || identity.runId !== undefined;
  const scoped = specificSessions || projectId !== undefined || provider !== undefined;
  const sessionIds = scoped ? sessions.filter(s => s.coverage !== "none").map(s => s.sessionId) : undefined;
  const records = readRecords(db, { sessionIds, measuredOnly: !scoped, from, to });
  const bySession = new Map<string, UsageRecord[]>();
  for (const { sessionId, record } of records) {
    const existing = bySession.get(sessionId);
    if (existing) existing.push(record);
    else bySession.set(sessionId, [record]);
  }
  const briefings = specificSessions || (provider !== undefined && provider !== "opencode")
    ? [] : readBriefings(db, { projectId, from, to });
  const runIds = runTasks ? [...new Set(sessions.flatMap(s => s.runId !== undefined && s.coverage !== "none" ? [s.runId] : []))] : [];
  return {
    sessions, bySession, briefings,
    models: includeModels ? readUsageModelNames(db, projectId) : [],
    ordered: identity.memberId === undefined ? [] : records.map(r => r.record),
    byProject: grouped(sessions, s => s.projectId),
    briefingsByProject: grouped(briefings, b => b.projectId),
    tasksByRun: grouped(readRunTaskKeys(db, runIds), t => t.runId),
  };
}

export type UsageSnapshot = ReturnType<typeof loadSnapshot>;
type SessionEvidence = { session?: StoredSession; records: UsageRecord[] };
type CachedSnapshot = { from?: string; to?: string; nextAt?: string; data: UsageSnapshot };
type Cache = {
  at: number;
  verified: boolean;
  sessions: Map<string, SessionEvidence>;
  snapshots: Map<string, CachedSnapshot>;
};

export class UsageQueries {
  private cache?: Cache;
  private failedAt?: number;

  constructor(private readonly store: EvidenceStore, private readonly available: () => boolean) {}

  invalidate() {
    this.cache = undefined;
    this.failedAt = undefined;
  }

  private current(): Cache {
    const now = Date.now();
    const fresh = (at: number) => now >= at && now - at < LEDGER_KEEP_MS;
    if (!this.available() || (this.failedAt !== undefined && fresh(this.failedAt))) {
      throw new EvidenceError("unavailable", "The usage ledger is unavailable.");
    }
    if (!this.cache || !fresh(this.cache.at)) {
      this.cache = { at: now, verified: false, sessions: new Map(), snapshots: new Map() };
    }
    return this.cache;
  }

  private read<T>(cache: Cache, fn: (db: EvidenceDb) => T): T {
    try {
      return this.store.read(db => {
        if (!cache.verified) {
          validateUsageDimensions(db);
          cache.verified = true;
        }
        return fn(db);
      });
    } catch {
      this.cache = undefined;
      this.failedAt = Date.now();
      throw new EvidenceError("unavailable", "The usage ledger is unavailable.");
    }
  }

  snapshot(scope: Scope = {}): UsageSnapshot {
    const cache = this.current();
    const { from, to, ...dimensions } = scope;
    const key = JSON.stringify([dimensions, from !== undefined || to !== undefined]);
    const prior = cache.snapshots.get(key);
    if (prior && prior.from === from) {
      if (prior.to === to) return prior.data;
      if (prior.to !== undefined && to !== undefined) {
        const end = Date.parse(to);
        if (end > Date.parse(prior.to) && (prior.nextAt === undefined || end <= Date.parse(prior.nextAt))) return prior.data;
      }
    }
    const next = this.read(cache, db => ({
      from, to, data: loadSnapshot(db, scope), nextAt: to === undefined ? undefined : firstUsageAtOrAfter(db, to),
    }));
    cache.snapshots.set(key, next);
    return next.data;
  }

  sessions(ids: string[]): SessionEvidence[] {
    const cache = this.current();
    const missing = [...new Set(ids.filter(id => !cache.sessions.has(id)))];
    if (missing.length || !cache.verified) {
      const data = this.read(cache, db => loadSnapshot(db, { sessionIds: missing }));
      const byId = new Map(data.sessions.map(session => [session.sessionId, session]));
      for (const id of missing) cache.sessions.set(id, { session: byId.get(id), records: data.bySession.get(id) ?? [] });
    }
    return ids.map(id => cache.sessions.get(id)!);
  }
}
