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

function normalizeMember(member: TeamMember, includeSpinner = true) {
  const { cursor: _cursor, entryCursor: _entryCursor, pendingLimit, pendingCapacity, spinnerOnlySince, ...rest } = member;
  return {
    ...rest,
    ...(includeSpinner && spinnerOnlySince ? { spinnerOnlySince } : {}),
    ...(pendingLimit ? { pendingLimit: true } : {}),
    ...(pendingCapacity ? { pendingCapacity: true } : {}),
  };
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

function stateDigests(stored: Stored): { runState: string; activity: string } {
  const { updatedAt: _updatedAt, lastActivityAt: _lastActivityAt, linear, members, ...runRest } = stored.run;
  const normalizedMembers = members.map(member => normalizeMember(member, true));
  const activityMembers = members.map(member => normalizeMember(member, false));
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
  const runState = digest({
    ...storedRest,
    ...(census ? { census: normalizeCensus(census) } : {}),
    run: {
      ...runRest,
      members: normalizedMembers,
      ...(linear ? { linear: normalizeLinear(linear, stored.run.status) } : {}),
    },
  });
  const activity = digest({ ...runRest, members: activityMembers });
  return { runState, activity };
}

export function teamSaveSnapshot(stored: Stored): TeamSaveSnapshot {
  return { status: stored.run.status, persisted: persistedDigest(stored), ...stateDigests(stored) };
}

export class TeamSaveTracker {
  private readonly snapshots = new Map<string, TeamSaveSnapshot>();

  constructor(private readonly checkpoint?: (stored: Stored) => string) {}

  seed(stored: Stored): void {
    this.snapshots.set(stored.run.id, teamSaveSnapshot(stored));
  }

  commit(stored: Stored, write: () => void, now: () => string, records?: ReadonlyMap<string, Stored>): boolean {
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
    const persisted = persistedDigest(stored);
    if (prior?.persisted !== undefined && persisted === prior.persisted) return false;
    const { runState, activity } = stateDigests(stored);
    const runStateChanged = prior === undefined || runState !== prior.runState;
    const activityChanged = prior === undefined || activity !== prior.activity;
    const previousUpdatedAt = stored.run.updatedAt;
    const previousLastActivityAt = stored.run.lastActivityAt;
    if (runStateChanged || activityChanged) {
      const at = now();
      if (activityChanged) {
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
    this.snapshots.set(id, { status: run.status, persisted, runState, activity });
    if (records && this.snapshots.size > records.size + 64) {
      for (const key of this.snapshots.keys()) if (!records.has(key)) this.snapshots.delete(key);
    }
    return true;
  }
}
