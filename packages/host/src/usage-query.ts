import type { EvidenceStore } from "./evidence/store.js";
import { EvidenceError, type EvidenceDb } from "./evidence/types.js";
import type { Provider } from "./types.js";
import type { UsageRecord } from "./usage.js";
import { firstUsageAtOrAfter, hasUsageBefore, readBriefings, readRecords, readRunTaskKeys, readSessions, readUsageModelNames, validateUsageDimensions, type StoredSession } from "./usage-store.js";

export const LEDGER_KEEP_MS = 2_000;

type Scope = {
  sessionIds?: string[];
  projectId?: string;
  provider?: Provider;
  accountId?: string;
  quotaPoolId?: string;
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
  const { projectId, provider, accountId, quotaPoolId, from, to, runTasks, includeModels, ...identity } = scope;
  const sessions = readSessions(db, { ...identity, projectId, provider, accountId, quotaPoolId, latestRecordAt: from !== undefined });
  const specificSessions = identity.sessionIds !== undefined || identity.runId !== undefined;
  const scoped = specificSessions || projectId !== undefined || provider !== undefined || accountId !== undefined || quotaPoolId !== undefined;
  const sessionIds = scoped ? sessions.filter(s => s.coverage !== "none").map(s => s.sessionId) : undefined;
  const records = readRecords(db, { sessionIds, measuredOnly: !scoped, from, to });
  const bySession = new Map<string, UsageRecord[]>();
  for (const { sessionId, record } of records) {
    const existing = bySession.get(sessionId);
    if (existing) existing.push(record);
    else bySession.set(sessionId, [record]);
  }
  const briefings = specificSessions || accountId !== undefined || quotaPoolId !== undefined || (provider !== undefined && provider !== "opencode")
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
type CachedSnapshot = {
  from?: string;
  to?: string;
  nextAt?: string;
  hasEarlier: boolean;
  latestRecordAt: boolean;
  includeModels: boolean;
  data: UsageSnapshot;
};
type Cache = {
  at: number;
  verified: boolean;
  sessions: Map<string, SessionEvidence>;
  snapshots: Map<string, CachedSnapshot>;
  unscoped: CachedSnapshot[];
};

function isUnscoped(scope: Scope): boolean {
  return scope.sessionIds === undefined && scope.projectId === undefined && scope.provider === undefined
    && scope.accountId === undefined && scope.quotaPoolId === undefined
    && scope.runId === undefined && scope.memberId === undefined && scope.taskId === undefined && scope.revision === undefined;
}

function hasIdentityScope(scope: Scope): boolean {
  return scope.sessionIds !== undefined || scope.runId !== undefined || scope.memberId !== undefined
    || scope.taskId !== undefined || scope.revision !== undefined;
}

function latestRecordIso(records: readonly UsageRecord[] | undefined): string | undefined {
  let bestMs = -Infinity;
  let best: string | undefined;
  for (const record of records ?? []) {
    const ms = Date.parse(record.completedAt);
    if (ms > bestMs) {
      bestMs = ms;
      best = record.completedAt;
    }
  }
  return best;
}

function effectiveBounds(entry: CachedSnapshot): [number, number] {
  return [
    entry.from === undefined || !entry.hasEarlier ? -Infinity : Date.parse(entry.from),
    entry.to === undefined || entry.nextAt === undefined ? Infinity : Date.parse(entry.nextAt),
  ];
}

function supersedesUnscoped(next: CachedSnapshot, old: CachedSnapshot): boolean {
  const [nextFrom, nextTo] = effectiveBounds(next);
  const [oldFrom, oldTo] = effectiveBounds(old);
  if (nextFrom > oldFrom || nextTo < oldTo) return false;
  const allHistory = nextFrom === -Infinity && nextTo === Infinity;
  if (old.includeModels && !next.includeModels && !allHistory) return false;
  if (old.latestRecordAt && !next.latestRecordAt && !allHistory) return false;
  return true;
}

function derivedNextAt(prior: CachedSnapshot, reqToMs: number): string | undefined {
  let bestMs = prior.nextAt === undefined ? Infinity : Date.parse(prior.nextAt);
  let best = prior.nextAt;
  const consider = (iso: string) => {
    const ms = Date.parse(iso);
    if (ms >= reqToMs && ms < bestMs) {
      bestMs = ms;
      best = iso;
    }
  };
  for (const records of prior.data.bySession.values()) {
    for (const record of records) consider(record.completedAt);
  }
  for (const briefing of prior.data.briefings) consider(briefing.at);
  return best;
}

function deriveFromUnscoped(prior: CachedSnapshot, scope: Scope): UsageSnapshot | undefined {
  if (hasIdentityScope(scope)) return undefined;
  const reqFromMs = scope.from === undefined ? -Infinity : Date.parse(scope.from);
  const reqToMs = scope.to === undefined ? Infinity : Date.parse(scope.to);
  if (Number.isNaN(reqFromMs) || Number.isNaN(reqToMs)) return undefined;
  const [effFromMs, effToMs] = effectiveBounds(prior);
  if (reqFromMs < effFromMs || reqToMs > effToMs) return undefined;
  const allHistory = effFromMs === -Infinity && effToMs === Infinity;
  const wantModels = Boolean(scope.includeModels);
  const wantLatest = scope.from !== undefined;
  if (wantModels && !allHistory && !(scope.projectId === undefined && scope.accountId === undefined && scope.quotaPoolId === undefined && prior.includeModels)) return undefined;
  if (wantLatest && !prior.latestRecordAt && !allHistory) return undefined;
  const loadedFromMs = prior.from === undefined ? -Infinity : Date.parse(prior.from);
  const loadedToMs = prior.to === undefined ? Infinity : Date.parse(prior.to);
  const needTimeFilter = !(reqFromMs <= loadedFromMs && reqToMs >= loadedToMs);
  if (!needTimeFilter && scope.projectId === undefined && scope.provider === undefined
    && scope.accountId === undefined && scope.quotaPoolId === undefined && !scope.runTasks
    && wantModels === prior.includeModels && wantLatest === prior.latestRecordAt) {
    return prior.data;
  }
  const baseSessions = wantLatest && !prior.latestRecordAt
    ? prior.data.sessions.map(session => {
        if (session.coverage === "none") return session;
        const latest = latestRecordIso(prior.data.bySession.get(session.sessionId));
        return latest === undefined ? session : { ...session, latestRecordAt: latest };
      })
    : !wantLatest && prior.latestRecordAt
      ? prior.data.sessions.map(session => {
          if (session.latestRecordAt === undefined) return session;
          const { latestRecordAt: _latest, ...rest } = session;
          return rest;
        })
      : prior.data.sessions;
  const hasSessionFilter = scope.projectId !== undefined || scope.provider !== undefined || scope.accountId !== undefined || scope.quotaPoolId !== undefined;
  const sessions = !hasSessionFilter
    ? baseSessions
    : baseSessions.filter(session => (scope.projectId === undefined || session.projectId === scope.projectId)
      && (scope.provider === undefined || session.provider === scope.provider)
      && (scope.accountId === undefined || session.accountId === scope.accountId)
      && (scope.quotaPoolId === undefined || session.quotaPoolId === scope.quotaPoolId));
  let bySession: Map<string, UsageRecord[]>;
  if (!needTimeFilter && !hasSessionFilter) {
    bySession = prior.data.bySession;
  } else {
    bySession = new Map();
    for (const session of sessions) {
      if (session.coverage === "none") continue;
      const records = prior.data.bySession.get(session.sessionId);
      if (!records?.length) continue;
      if (!needTimeFilter) {
        bySession.set(session.sessionId, records);
        continue;
      }
      const filtered = records.filter(record => {
        const at = Date.parse(record.completedAt);
        return at >= reqFromMs && at < reqToMs;
      });
      if (filtered.length) bySession.set(session.sessionId, filtered.length === records.length ? records : filtered);
    }
  }
  const briefings = scope.accountId !== undefined || scope.quotaPoolId !== undefined || (scope.provider !== undefined && scope.provider !== "opencode")
    ? []
    : !needTimeFilter && scope.projectId === undefined
      ? prior.data.briefings
      : prior.data.briefings.filter(row => (scope.projectId === undefined || row.projectId === scope.projectId)
        && (!needTimeFilter || (Date.parse(row.at) >= reqFromMs && Date.parse(row.at) < reqToMs)));
  let models: { providerId: string; modelId: string }[] = [];
  if (wantModels) {
    if (scope.projectId === undefined && scope.accountId === undefined && scope.quotaPoolId === undefined && prior.includeModels) {
      models = prior.data.models;
    } else {
      const seen = new Map<string, { providerId: string; modelId: string }>();
      for (const session of prior.data.sessions) {
        if (session.coverage === "none"
          || (scope.projectId !== undefined && session.projectId !== scope.projectId)
          || (scope.accountId !== undefined && session.accountId !== scope.accountId)
          || (scope.quotaPoolId !== undefined && session.quotaPoolId !== scope.quotaPoolId)) continue;
        for (const record of prior.data.bySession.get(session.sessionId) ?? []) {
          seen.set(`${record.providerId}\u0000${record.modelId}`, { providerId: record.providerId, modelId: record.modelId });
        }
      }
      if (scope.accountId === undefined && scope.quotaPoolId === undefined) {
        for (const briefing of prior.data.briefings) {
          if (!briefing.record || (scope.projectId !== undefined && briefing.projectId !== scope.projectId)) continue;
          seen.set(`${briefing.record.providerId}\u0000${briefing.record.modelId}`, {
            providerId: briefing.record.providerId,
            modelId: briefing.record.modelId,
          });
        }
      }
      models = [...seen.values()];
    }
  }
  let tasksByRun = new Map<string, { runId: string; taskKey: string }[]>();
  if (scope.runTasks) {
    const runIds = new Set(sessions.flatMap(session => session.runId !== undefined && session.coverage !== "none" ? [session.runId] : []));
    const seen = new Map<string, { runId: string; taskKey: string }>();
    for (const session of prior.data.sessions) {
      if (session.runId === undefined || !runIds.has(session.runId) || session.taskKey === undefined) continue;
      seen.set(`${session.runId}\u0000${session.taskKey}`, { runId: session.runId, taskKey: session.taskKey });
    }
    tasksByRun = grouped([...seen.values()], row => row.runId);
  }
  return {
    sessions,
    bySession,
    briefings,
    models,
    ordered: [],
    byProject: sessions === prior.data.sessions ? prior.data.byProject : grouped(sessions, session => session.projectId),
    briefingsByProject: briefings === prior.data.briefings ? prior.data.briefingsByProject : grouped(briefings, briefing => briefing.projectId),
    tasksByRun,
  };
}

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
      this.cache = { at: now, verified: false, sessions: new Map(), snapshots: new Map(), unscoped: [] };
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
    for (let index = cache.unscoped.length - 1; index >= 0; index--) {
      const candidate = cache.unscoped[index]!;
      const derived = deriveFromUnscoped(candidate, scope);
      if (derived) {
        cache.snapshots.set(key, {
          from,
          to,
          nextAt: to === undefined ? undefined : derivedNextAt(candidate, Date.parse(to)),
          hasEarlier: true,
          latestRecordAt: from !== undefined,
          includeModels: Boolean(scope.includeModels),
          data: derived,
        });
        return derived;
      }
    }
    const unscoped = isUnscoped(scope);
    const next = this.read(cache, db => ({
      from,
      to,
      data: loadSnapshot(db, scope),
      nextAt: to === undefined ? undefined : firstUsageAtOrAfter(db, to),
      hasEarlier: unscoped && from !== undefined ? hasUsageBefore(db, from) : false,
      latestRecordAt: from !== undefined,
      includeModels: Boolean(scope.includeModels),
    }));
    cache.snapshots.set(key, next);
    if (unscoped) {
      cache.unscoped = cache.unscoped.filter(entry => !supersedesUnscoped(next, entry));
      cache.unscoped.push(next);
    }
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
