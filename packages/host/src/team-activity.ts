import { appendRunEvent } from "./run-events.js";
import { digest } from "./team-kernel.js";
import type { TeamMember, TeamRun } from "./team-types.js";
import type { Stored } from "./teams.js";

export interface TeamSaveSnapshot {
  status: TeamRun["status"];
  persisted?: string;
  runState: string;
  activity: string;
}

function latestIso(candidates: readonly (string | undefined)[], fallback: string): string {
  let best: string | undefined;
  let bestMs = -Infinity;
  for (const value of candidates) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) continue;
    if (ms > bestMs) {
      bestMs = ms;
      best = value;
    }
  }
  return best ?? fallback;
}

function runActivityTimestamps(run: TeamRun): (string | undefined)[] {
  const times: (string | undefined)[] = [
    run.createdAt,
    run.discovery?.completedAt,
    run.deliveryReceipt?.reportedAt,
    run.pullRequest?.reportedAt,
    run.publication && "publishedAt" in run.publication ? run.publication.publishedAt : undefined,
    run.publication?.failure?.at,
    run.changes?.recordedAt,
    run.assessment?.at,
    run.permissionsRevokedAt,
    run.routingRevokedAt,
    run.recovery?.source.at,
    run.workspaceRemovedAt,
  ];
  for (const member of run.members) {
    times.push(member.startedAt, member.lastActivityAt, member.reportedAt, member.exitConfirmedAt, member.stalledAt);
  }
  for (const event of run.events) times.push(event.at);
  for (const decision of run.decisions) times.push(decision.createdAt, decision.answeredAt);
  for (const check of run.checks) times.push(check.startedAt, check.finishedAt);
  for (const item of run.steering) times.push(item.at);
  for (const entry of run.reviewFeedback ?? []) times.push(entry.receivedAt);
  for (const item of run.continuations ?? []) times.push(item.at);
  for (const task of run.tasks) {
    times.push(task.ownerRating?.at, task.escalation?.at);
    for (const sw of task.limitSwitches ?? []) times.push(sw.at);
  }
  return times;
}

export function deriveTeamLastActivityAt(run: TeamRun): string {
  return latestIso(runActivityTimestamps(run), run.createdAt || run.updatedAt);
}

export function teamLastActivityAt(run: TeamRun): string {
  return run.lastActivityAt ?? deriveTeamLastActivityAt(run);
}

function normalizeMember(member: TeamMember, includeSpinner: boolean, raw?: RawFields[]) {
  const { cursor: _cursor, entryCursor: _entryCursor, pendingLimit, pendingCapacity, spinnerOnlySince, ...rest } = member;
  raw?.push(remainingFields(member, rest));
  const normalized: Partial<TeamMember> = rest;
  if (includeSpinner && spinnerOnlySince) normalized.spinnerOnlySince = spinnerOnlySince;
  if (pendingLimit) normalized.pendingLimit = true;
  if (pendingCapacity) normalized.pendingCapacity = true;
  return normalized;
}

function normalizeLinear(linear: TeamRun["linear"], status: TeamRun["status"]) {
  if (!linear) return undefined;
  if (status !== "blocked" && (linear.status === "synced" || (linear.status === "pending" && linear.issue))) {
    return { status: "synced" as const, issue: linear.issue };
  }
  const { checkedAt: _checkedAt, retryAt: _retryAt, ...rest } = linear;
  return rest;
}

function normalizeCensus(census: Stored["census"]) {
  if (!census) return undefined;
  const { at: _at, ...rest } = census;
  return rest;
}

export function persistedDigest(stored: Stored): string {
  const { updatedAt: _updatedAt, lastActivityAt: _lastActivityAt, ...runWithoutTimes } = stored.run;
  return digest({ ...stored, run: runWithoutTimes });
}

function saveSections(stored: Stored) {
  const { updatedAt: _updatedAt, lastActivityAt: _lastActivityAt, linear, members, ...runRest } = stored.run;
  const {
    run: _run,
    census,
    receipts: _receipts,
    retention: _retention,
    outbox: _outbox,
    ledgerStatus: _ledgerStatus,
    ledgerBlockSource: _ledgerBlockSource,
    ledgerGap: _ledgerGap,
    ledgerReplaces: _ledgerReplaces,
    permissionTaskEnded: _permissionTaskEnded,
    answersMarked: _answersMarked,
    unfencedAnswers: _unfencedAnswers,
    checkObservations: _checkObservations,
    ...storedRest
  } = stored;
  return { runRest, storedRest, members, linear, census };
}

export function teamSaveSnapshot(stored: Stored): TeamSaveSnapshot {
  const persisted = persistedDigest(stored);
  const { runRest, storedRest, members, linear, census } = saveSections(stored);
  const runState = digest({
    ...storedRest,
    ...(census ? { census: normalizeCensus(census) } : {}),
    run: {
      ...runRest,
      members: members.map(member => normalizeMember(member, true)),
      ...(linear ? { linear: normalizeLinear(linear, stored.run.status) } : {}),
    },
  });
  const activity = digest({ ...runRest, members: members.map(member => normalizeMember(member, false)) });
  return { status: stored.run.status, persisted, runState, activity };
}

type RawFields = [position: number, key: string, value: unknown][];

function remainingFields<T extends object>(source: T, shared: Partial<T>, replacements?: Partial<Record<keyof T, unknown>>) {
  const fields: RawFields = [];
  let position = 0;
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    const common = Object.hasOwn(shared, key);
    const replaced = replacements && Object.hasOwn(replacements, key);
    const value = common ? shared[key] : replaced ? replacements[key] : source[key];
    if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
    if (!common) fields.push([position, key, value]);
    position++;
  }
  return fields;
}

function trackerSnapshot(stored: Stored) {
  const { runRest, storedRest, members, linear, census } = saveSections(stored);
  const status = stored.run.status;
  const rawMembers: RawFields[] = [];
  const spinners: (string | null)[] = [];
  const activityMembers = members.map(member => {
    spinners.push(member.spinnerOnlySince || null);
    return normalizeMember(member, false, rawMembers);
  });
  const activity = digest({ ...runRest, members: activityMembers });
  const censusState = normalizeCensus(census);
  const runState = digest({
    ...storedRest,
    census: censusState,
    run: { activity, spinners, linear: normalizeLinear(linear, status) },
  });
  const run = remainingFields(stored.run, runRest, {
    updatedAt: undefined,
    lastActivityAt: undefined,
    members: rawMembers,
    linear: linear && { ...linear, issue: linear.issue && true },
  });
  const remainder = remainingFields(stored, storedRest, {
    run,
    census: census && censusState ? remainingFields(census, censusState) : census,
  });
  return { status, persisted: digest([runState, remainder]), runState, activity };
}

export class TeamSaveTracker {
  private readonly snapshots = new Map<string, TeamSaveSnapshot & { version: number }>();

  constructor(private readonly checkpoint?: (stored: Stored) => string) {}

  seed(stored: Stored): void {
    const id = stored.run.id;
    this.snapshots.set(id, { ...trackerSnapshot(stored), version: this.version(id) });
  }

  version(runId: string): number {
    return this.snapshots.get(runId)?.version ?? 0;
  }

  commit(stored: Stored, write: () => void, now: () => string, records?: ReadonlyMap<string, Stored>, countsAsActivity = true): boolean {
    const id = stored.run.id;
    const prior = this.snapshots.get(id);
    const { run } = stored;
    const previousEvents = run.events;
    if (prior && prior.status !== run.status && !run.replay && !run.workspaceRemovedAt && this.checkpoint &&
        ["paused", "blocked", "cancelled", "ready-for-review", "merged", "no-change"].includes(run.status)) {
      const text = this.checkpoint(stored);
      run.events = previousEvents.slice();
      appendRunEvent(run, text);
    }
    const { persisted, runState, activity } = trackerSnapshot(stored);
    if (prior?.persisted !== undefined && persisted === prior.persisted) return false;
    const runStateChanged = prior === undefined || runState !== prior.runState;
    const activityChanged = prior === undefined || activity !== prior.activity;
    const previousUpdatedAt = stored.run.updatedAt;
    const previousLastActivityAt = stored.run.lastActivityAt;
    if (runStateChanged || activityChanged) {
      const at = now();
      if (activityChanged && countsAsActivity) {
        stored.run.lastActivityAt = latestIso([stored.run.lastActivityAt, ...runActivityTimestamps(stored.run), at], at);
      }
      if (runStateChanged) {
        stored.run.updatedAt = latestIso([previousUpdatedAt, stored.run.lastActivityAt, at], at);
      }
    }
    try {
      write();
    } catch (error) {
      run.events = previousEvents;
      stored.run.updatedAt = previousUpdatedAt;
      stored.run.lastActivityAt = previousLastActivityAt;
      if (prior !== undefined) {
        this.snapshots.set(id, { ...prior, persisted: undefined });
      }
      throw error;
    }
    this.snapshots.set(id, { status: run.status, persisted, runState, activity, version: this.version(id) + 1 });
    if (records && this.snapshots.size > records.size + 64) {
      for (const key of this.snapshots.keys()) if (key !== id && !records.has(key)) this.snapshots.delete(key);
    }
    return true;
  }
}
