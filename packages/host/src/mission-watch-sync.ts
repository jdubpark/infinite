import { isDeepStrictEqual } from "node:util";
import type {
  MissionEntryCurrentResponse,
  MissionEntryHead,
  MissionEntrySyncChange,
  MissionEntrySyncFilter,
  MissionEntrySyncResponse,
  WithheldSubtask,
} from "./evidence/blackboard-mission.js";
import type { SyncResyncReason } from "./evidence/blackboard-sync.js";
import type { EntryHead } from "./evidence/entry-types.js";

export type MissionSyncApi = {
  json<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T>;
};

export type MissionInFlightSync = {
  cursor: string;
  isInitial: boolean;
  visibilityGeneration: string;
  withheldSubtasks: WithheldSubtask[];
  staged: MissionEntryHead[];
  resyncPreviousIds?: string[];
  invalidated?: boolean;
};

export type MissionBoardEntryCache = {
  entries: MissionEntryHead[];
  withheldSubtasks: WithheldSubtask[];
  checkpoint: string | null;
  visibilityGeneration?: string;
  deleted?: boolean;
  syncPending?: boolean;
  error?: string;
  inFlight?: MissionInFlightSync;
};

const MAX_RETAINED_ENTRIES = 200;
const MAX_MISSION_SYNC_PAGES = 100;
const MISSION_SYNC_PAGE_LIMIT = 100;
const MISSION_CURRENT_BATCH = 100;
const MAX_RECOVERY_ATTEMPTS = 2;

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const short = (value: unknown, max: number) => {
  const text = clean(value).trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
};
const authorityLabel = (authority: EntryHead["authority"]) =>
  authority === "receipt" ? "host receipt" : authority === "claim" ? "agent claim" : "owner direction";

export function createMissionBoardEntryCache(): MissionBoardEntryCache {
  return { entries: [], withheldSubtasks: [], checkpoint: null };
}

function isSyncLimitError(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status;
  const code = (error as { code?: unknown } | undefined)?.code;
  return status === 413 && code === "sync-limit";
}

function applyChanges(base: readonly MissionEntryHead[], changes: readonly MissionEntrySyncChange[]): Map<string, MissionEntryHead> {
  const map = new Map<string, MissionEntryHead>();
  for (const entry of base) map.set(entry.entryId, entry);
  for (const change of changes) {
    if (change.type === "upsert") map.set(change.entryId, change.head);
    else map.delete(change.entryId);
  }
  return map;
}

function validMissionSyncPage(page: unknown, missionId: string): page is MissionEntrySyncResponse {
  if (!page || typeof page !== "object") return false;
  const p = page as Partial<MissionEntrySyncResponse>;
  return p.version === 1
    && p.missionId === missionId
    && typeof p.visibilityGeneration === "string"
    && Array.isArray(p.changes)
    && Array.isArray(p.withheldSubtasks)
    && Boolean(p.resync);
}

type MissionPassResult =
  | {
      kind: "ok";
      entries: Map<string, MissionEntryHead>;
      withheldSubtasks: WithheldSubtask[];
      checkpoint: string;
      visibilityGeneration: string;
      isInitial: boolean;
    }
  | {
      kind: "incomplete";
      inFlight: MissionInFlightSync;
    }
  | { kind: "resync"; reason: SyncResyncReason; withheldSubtasks: WithheldSubtask[] }
  | { kind: "mismatch" };

async function runMissionSyncPass(
  api: MissionSyncApi,
  missionId: string,
  start: { checkpoint?: string | null; inFlight?: MissionInFlightSync },
  filter: MissionEntrySyncFilter | undefined,
  committedEntries: readonly MissionEntryHead[],
  signal: AbortSignal,
): Promise<MissionPassResult> {
  const path = `/missions/${encodeURIComponent(missionId)}/entries/sync`;
  const resuming = start.inFlight;
  const firstBody = resuming
    ? { ...(filter ? { filter } : {}), cursor: resuming.cursor, limit: MISSION_SYNC_PAGE_LIMIT }
    : { ...(filter ? { filter } : {}), ...(start.checkpoint ? { checkpoint: start.checkpoint } : {}), limit: MISSION_SYNC_PAGE_LIMIT };
  let page = await api.json<MissionEntrySyncResponse>(path, firstBody, signal);
  if (!validMissionSyncPage(page, missionId)) return { kind: "mismatch" };
  if (page.resync.required && page.resync.reason !== "initial") {
    return { kind: "resync", reason: page.resync.reason, withheldSubtasks: page.withheldSubtasks };
  }
  const isInitial = resuming
    ? resuming.isInitial
    : start.checkpoint === null || start.checkpoint === undefined || (page.resync.required && page.resync.reason === "initial");
  const expectedVisGen = resuming ? resuming.visibilityGeneration : page.visibilityGeneration;
  const expectedWithheld = resuming ? resuming.withheldSubtasks : page.withheldSubtasks;
  if (page.visibilityGeneration !== expectedVisGen || !isDeepStrictEqual(page.withheldSubtasks, expectedWithheld)) {
    return { kind: "mismatch" };
  }
  const stagedMap = applyChanges(resuming ? resuming.staged : isInitial ? [] : committedEntries, page.changes);
  let hops = 1;
  for (;;) {
    if (!page.more) {
      if (!page.checkpoint) return { kind: "mismatch" };
      return {
        kind: "ok",
        entries: stagedMap,
        withheldSubtasks: expectedWithheld,
        checkpoint: page.checkpoint,
        visibilityGeneration: expectedVisGen,
        isInitial,
      };
    }
    if (!page.nextCursor) return { kind: "mismatch" };
    if (hops >= MAX_MISSION_SYNC_PAGES || signal.aborted) {
      return {
        kind: "incomplete",
        inFlight: {
          cursor: page.nextCursor,
          isInitial,
          visibilityGeneration: expectedVisGen,
          withheldSubtasks: expectedWithheld,
          staged: [...stagedMap.values()],
          ...(resuming?.resyncPreviousIds ? { resyncPreviousIds: resuming.resyncPreviousIds } : {}),
          ...(resuming?.invalidated ? { invalidated: true } : {}),
        },
      };
    }
    page = await api.json<MissionEntrySyncResponse>(
      path,
      { ...(filter ? { filter } : {}), cursor: page.nextCursor, limit: MISSION_SYNC_PAGE_LIMIT },
      signal,
    );
    hops += 1;
    if (!validMissionSyncPage(page, missionId)) return { kind: "mismatch" };
    if (page.resync.required && page.resync.reason !== "initial") {
      return { kind: "resync", reason: page.resync.reason, withheldSubtasks: page.withheldSubtasks };
    }
    if (page.visibilityGeneration !== expectedVisGen || !isDeepStrictEqual(page.withheldSubtasks, expectedWithheld)) {
      return { kind: "mismatch" };
    }
    for (const change of page.changes) {
      if (change.type === "upsert") stagedMap.set(change.entryId, change.head);
      else stagedMap.delete(change.entryId);
    }
  }
}

async function revalidateMissionEntryIds(
  api: MissionSyncApi,
  missionId: string,
  ids: readonly string[],
  filter: MissionEntrySyncFilter | undefined,
  expectedVisGen: string,
  expectedWithheld: readonly WithheldSubtask[],
  signal: AbortSignal,
): Promise<{ kind: "ok"; results: MissionEntryCurrentResponse["results"] } | { kind: "mismatch" }> {
  if (ids.length === 0) return { kind: "ok", results: [] };
  const path = `/missions/${encodeURIComponent(missionId)}/entries/current`;
  const results: MissionEntryCurrentResponse["results"] = [];
  const queue: string[][] = [];
  for (let i = 0; i < ids.length; i += MISSION_CURRENT_BATCH) queue.push(ids.slice(i, i + MISSION_CURRENT_BATCH));
  while (queue.length > 0) {
    if (signal.aborted) return { kind: "mismatch" };
    const batch = queue.shift()!;
    try {
      const res = await api.json<MissionEntryCurrentResponse>(
        path,
        { ...(filter ? { filter } : {}), entryIds: batch },
        signal,
      );
      if (!res || res.version !== 1 || res.missionId !== missionId || !Array.isArray(res.results)) {
        return { kind: "mismatch" };
      }
      if (res.visibilityGeneration !== expectedVisGen || !isDeepStrictEqual(res.withheldSubtasks, expectedWithheld)) {
        return { kind: "mismatch" };
      }
      if (res.results.length !== batch.length) return { kind: "mismatch" };
      for (let i = 0; i < batch.length; i += 1) {
        if (res.results[i]?.entryId !== batch[i]) return { kind: "mismatch" };
      }
      results.push(...res.results);
    } catch (error) {
      if (isSyncLimitError(error) && batch.length > 1) {
        const mid = Math.ceil(batch.length / 2);
        queue.unshift(batch.slice(0, mid), batch.slice(mid));
        continue;
      }
      throw error;
    }
  }
  return { kind: "ok", results };
}

async function finishMissionRecovery(
  api: MissionSyncApi,
  missionId: string,
  previousIds: readonly string[],
  fresh: Extract<MissionPassResult, { kind: "ok" }>,
  filter: MissionEntrySyncFilter | undefined,
  signal: AbortSignal,
): Promise<{ kind: "ok"; cache: MissionBoardEntryCache } | { kind: "mismatch" }> {
  const nextMap = new Map(fresh.entries);
  const unseenIds = previousIds.filter(entryId => !nextMap.has(entryId));
  if (unseenIds.length > 0) {
    const revalidated = await revalidateMissionEntryIds(
      api,
      missionId,
      unseenIds,
      filter,
      fresh.visibilityGeneration,
      fresh.withheldSubtasks,
      signal,
    );
    if (revalidated.kind !== "ok") return { kind: "mismatch" };
    for (const item of revalidated.results) {
      if (item.type === "upsert") nextMap.set(item.entryId, item.head);
      else nextMap.delete(item.entryId);
    }
    const verify = await api.json<MissionEntrySyncResponse>(
      `/missions/${encodeURIComponent(missionId)}/entries/sync`,
      { ...(filter ? { filter } : {}), checkpoint: fresh.checkpoint, limit: 1 },
      signal,
    );
    if (!validMissionSyncPage(verify, missionId)) return { kind: "mismatch" };
    if (verify.resync.required && verify.resync.reason !== "initial") return { kind: "mismatch" };
    if (verify.visibilityGeneration !== fresh.visibilityGeneration
      || !isDeepStrictEqual(verify.withheldSubtasks, fresh.withheldSubtasks)) {
      return { kind: "mismatch" };
    }
  }
  return {
    kind: "ok",
    cache: {
      entries: [...nextMap.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_ENTRIES),
      withheldSubtasks: fresh.withheldSubtasks,
      checkpoint: fresh.checkpoint,
      visibilityGeneration: fresh.visibilityGeneration,
    },
  };
}

export async function syncMissionEntryCache(
  api: MissionSyncApi,
  missionId: string,
  cache: MissionBoardEntryCache,
  signal: AbortSignal,
  filter?: MissionEntrySyncFilter,
): Promise<MissionBoardEntryCache> {
  const invalidatedErrorCache = (withheld: WithheldSubtask[] = [], detail?: string): MissionBoardEntryCache => ({
    entries: [],
    withheldSubtasks: withheld,
    checkpoint: null,
    error: detail
      ? `Mission blackboard policy or visibility changed and resync failed (${clean(detail)}); entries withheld until sync recovers.`
      : "Mission blackboard policy or visibility changed and resync could not complete; entries withheld until sync recovers.",
  });
  let pass: MissionPassResult;
  try {
    pass = await runMissionSyncPass(
      api,
      missionId,
      cache.inFlight ? { inFlight: cache.inFlight } : { checkpoint: cache.checkpoint },
      filter,
      cache.entries,
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    if (cache.inFlight?.invalidated) return invalidatedErrorCache([], (error as Error).message);
    throw error;
  }
  if (pass.kind === "incomplete") {
    return cache.inFlight?.invalidated
      ? {
          entries: [],
          withheldSubtasks: pass.inFlight.withheldSubtasks,
          checkpoint: null,
          syncPending: true,
          inFlight: { ...pass.inFlight, invalidated: true },
        }
      : { ...cache, inFlight: pass.inFlight };
  }
  if (pass.kind === "ok") {
    if (cache.inFlight?.resyncPreviousIds) {
      try {
        const recovered = await finishMissionRecovery(api, missionId, cache.inFlight.resyncPreviousIds, pass, filter, signal);
        if (recovered.kind === "ok") return recovered.cache;
      } catch (error) {
        if (signal.aborted) throw error;
        if (cache.inFlight.invalidated) return invalidatedErrorCache([], (error as Error).message);
        throw error;
      }
    } else {
      return {
        entries: [...pass.entries.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_RETAINED_ENTRIES),
        withheldSubtasks: pass.withheldSubtasks,
        checkpoint: pass.checkpoint,
        visibilityGeneration: pass.visibilityGeneration,
      };
    }
  }
  if (pass.kind === "resync" && pass.reason === "run-deleted") {
    return { entries: [], withheldSubtasks: [], checkpoint: null, deleted: true };
  }

  const invalidated = Boolean(cache.inFlight?.invalidated)
    || pass.kind === "mismatch"
    || (pass.kind === "resync" && (pass.reason === "visibility-changed" || pass.reason === "policy-changed"));
  const fallbackWithheld = pass.kind === "resync" ? pass.withheldSubtasks : [];
  const previousIds = cache.inFlight?.resyncPreviousIds ?? cache.entries.map(entry => entry.entryId);
  for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS && !signal.aborted; attempt += 1) {
    try {
      const fresh = await runMissionSyncPass(api, missionId, { checkpoint: null }, filter, [], signal);
      if (fresh.kind === "resync" && fresh.reason === "run-deleted") {
        return { entries: [], withheldSubtasks: [], checkpoint: null, deleted: true };
      }
      if (fresh.kind === "incomplete") {
        const inFlight = { ...fresh.inFlight, resyncPreviousIds: previousIds, ...(invalidated ? { invalidated: true } : {}) };
        return invalidated
          ? {
              entries: [],
              withheldSubtasks: fresh.inFlight.withheldSubtasks,
              checkpoint: null,
              syncPending: true,
              inFlight,
            }
          : { ...cache, inFlight };
      }
      if (fresh.kind !== "ok") continue;
      const recovered = await finishMissionRecovery(api, missionId, previousIds, fresh, filter, signal);
      if (recovered.kind === "ok") return recovered.cache;
    } catch (error) {
      if (signal.aborted) throw error;
      if (invalidated) return invalidatedErrorCache(fallbackWithheld, (error as Error).message);
      throw error;
    }
  }
  if (invalidated) return invalidatedErrorCache(fallbackWithheld);
  const { inFlight: _dropped, ...cleanCache } = cache;
  return { ...cleanCache, error: "Mission blackboard resync could not complete; retrying." };
}

export function missionBoardLines(cache: MissionBoardEntryCache | undefined): string[] {
  const lines: string[] = ["", "MISSION BLACKBOARD"];
  if (!cache) {
    lines.push("  Loading mission blackboard entries...");
    return lines;
  }
  if (cache.error) {
    lines.push(`  Error: ${short(cache.error, 200)}`);
    return lines;
  }
  if (cache.deleted) {
    lines.push("  Mission blackboard is no longer available on the host.");
    return lines;
  }
  if (cache.syncPending) {
    lines.push("  Resyncing mission blackboard after policy or visibility change...");
  } else if (!cache.entries.length) {
    lines.push("  No mission blackboard entries recorded.");
  } else {
    for (const entry of cache.entries.slice(-15)) {
      const stateTag = entry.state !== "active" ? `  [${clean(entry.state)}]` : "";
      const rel = entry.contextRelationship ? `  link:${short(entry.contextRelationship, 40)}` : "";
      lines.push(
        `  mission #${entry.seq}  ${clean(entry.kind)}  ${authorityLabel(entry.authority)}${stateTag}`
        + `  subtask:${clean(entry.subtaskId)}  repo:${clean(entry.repoProjectId)}  enroll:r${entry.enrollmentRevision}${rel}`
        + `  ${short(entry.summary, 100)}`,
      );
    }
  }
  if (cache.withheldSubtasks.length) {
    lines.push(`  Withheld subtasks (${cache.withheldSubtasks.length})`);
    for (const item of cache.withheldSubtasks) {
      lines.push(`    ${clean(item.subtaskId)}  repo:${clean(item.repoProjectId)}  reason:${clean(item.reason)}`);
    }
  }
  return lines;
}
