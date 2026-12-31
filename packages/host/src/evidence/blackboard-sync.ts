import { createHash } from "node:crypto";
import { z } from "zod";
import type { TeamRun } from "../team-types.js";
import { canonicalJson } from "./crypto.js";
import { ENTRY_KINDS, type EntryAuthorRole, type EntryHead, type EntryKind } from "./entry-types.js";
import { buildEntryVisibility, type EntryVisibilityRow, type EntryVisibilityViewer } from "./entry-visibility.js";
import type { EvidenceStore } from "./store.js";
import type { EvidenceDb } from "./types.js";

export const SYNC_TOKEN_DOMAIN = "infinite:blackboard:sync:v1";
export const CHECKPOINT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CURSOR_TTL_MS = 10 * 60 * 1000;
export const SYNC_DEFAULT_LIMIT = 50;
export const SYNC_MAX_LIMIT = 100;
export const SYNC_SCAN_ROWS = 256;
export const SYNC_RESPONSE_BYTES = 512 * 1024;
export const SYNC_RESPONSE_HEADROOM_BYTES = 32 * 1024;
export const CURRENT_MAX_IDS = 100;

export const HEAD_COLUMNS = "seq, entry_id, scope, run_id, revision, at, kind, author, authority, author_member_id, task_key, state, body_bytes, supersedes, encrypted_head";

export type EntryRow = {
  seq: number;
  entry_id: string;
  scope: string;
  run_id: string;
  revision: number;
  at: string;
  kind: string;
  author: string;
  authority: string;
  author_member_id: string | null;
  task_key: string | null;
  state: string;
  body_bytes: number;
  supersedes: string | null;
  encrypted_head: string;
};

type SealedHead = {
  taskId?: string;
  authorRole?: EntryAuthorRole | "mission-coordinator";
  headCommit?: string;
  paths: string[];
  summary: string;
};

type EntryChangeRow = {
  change_seq: number;
  run_id: string;
  entry_id: string | null;
  op: string;
};

export type SyncResyncReason =
  | "initial"
  | "policy-changed"
  | "visibility-changed"
  | "retention-gap"
  | "run-deleted"
  | "invalid-cursor";

export type EntryStateValue = "active" | "superseded" | "withdrawn";

export type EntrySyncFilter = {
  kinds?: EntryKind[];
  taskId?: string;
  states?: EntryStateValue[];
  includePrivateSearch?: boolean;
};

export type RunSyncTokenPayload = {
  v: 1;
  scope: "run";
  kind: "cursor" | "checkpoint";
  phase: "initial" | "delta";
  runId: string;
  journalEpoch: string;
  viewerDeviceId: string;
  viewerRole: "owner" | "controller" | "viewer" | "feed-projector";
  filterDigest: string;
  policyDigest: string;
  visibilityGeneration: string;
  snapshotHeadChangeSeq: number;
  snapshotHeadEntrySeq: number;
  scannedChangeSeq: number;
  scannedEntrySeq: number;
  issuedAtMs: number;
};

export type EntrySyncChange =
  | { type: "upsert"; entryId: string; changeSeq: number; head: EntryHead }
  | { type: "remove"; entryId: string; changeSeq: number };

export type EntrySyncResponse = {
  version: 1;
  runId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  resync: { required: false } | { required: true; reason: SyncResyncReason };
  changes: EntrySyncChange[];
  more: boolean;
  nextCursor: string | null;
  checkpoint: string | null;
};

export type EntryCurrentItem =
  | { type: "upsert"; entryId: string; head: EntryHead }
  | { type: "remove"; entryId: string };

export type EntryCurrentResponse = {
  version: 1;
  runId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  results: EntryCurrentItem[];
};

export type RunSyncViewer =
  | { kind: "paired-client"; deviceId: string; role: "owner" | "controller" | "viewer" }
  | { kind: "feed-projector" };

export class SyncLimitError extends Error {
  readonly status = 413;
  readonly code = "sync-limit";

  constructor(message = "The sync response exceeds the byte limit.") {
    super(message);
    this.name = "SyncLimitError";
  }
}

export const entrySyncFilterSchema = z.object({
  kinds: z.array(z.enum(ENTRY_KINDS)).min(1).max(8)
    .refine(kinds => new Set(kinds).size === kinds.length, "Use each kind once").optional(),
  taskId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
  states: z.array(z.enum(["active", "superseded", "withdrawn"])).min(1).max(3)
    .refine(states => new Set(states).size === states.length, "Use each state once").optional(),
  includePrivateSearch: z.boolean().optional(),
}).strict();

export const entrySyncRequestSchema = z.object({
  filter: entrySyncFilterSchema.optional(),
  checkpoint: z.string().min(1).max(16_384).optional(),
  cursor: z.string().min(1).max(16_384).optional(),
  limit: z.number().int().min(1).max(SYNC_MAX_LIMIT).optional(),
}).strict().refine(req => !(req.checkpoint !== undefined && req.cursor !== undefined), {
  message: "Supply either checkpoint or cursor, not both.",
});

export type EntrySyncRequest = z.infer<typeof entrySyncRequestSchema>;

export const entryCurrentRequestSchema = z.object({
  filter: entrySyncFilterSchema.optional(),
  entryIds: z.array(z.uuid()).min(1).max(CURRENT_MAX_IDS)
    .refine(ids => new Set(ids).size === ids.length, "Use each entryId once"),
}).strict();

export type EntryCurrentRequest = z.infer<typeof entryCurrentRequestSchema>;

export type SyncExecutionOptions = {
  scanRows?: number;
  responseBytes?: number;
};

export function sha256Hex(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function visibilityRowOf(row: Pick<EntryRow, "scope" | "state" | "kind" | "revision" | "author_member_id">): EntryVisibilityRow {
  return {
    scope: row.scope,
    state: row.state,
    kind: row.kind,
    revision: row.revision,
    authorMemberId: row.author_member_id,
  };
}

export function headOf(db: EvidenceDb, row: EntryRow): EntryHead {
  const sealed = db.open<SealedHead>("entries", `${row.entry_id}:head`, row.encrypted_head);
  return {
    entryId: row.entry_id,
    seq: row.seq,
    scope: row.scope as EntryHead["scope"],
    runId: row.run_id,
    revision: row.revision,
    at: row.at,
    kind: row.kind as EntryKind,
    author: row.author as EntryHead["author"],
    authority: row.authority as EntryHead["authority"],
    ...(row.author_member_id === null ? {} : { authorMemberId: row.author_member_id }),
    ...(sealed.authorRole === undefined ? {} : { authorRole: sealed.authorRole }),
    ...(sealed.taskId === undefined ? {} : { taskId: sealed.taskId }),
    ...(sealed.headCommit === undefined ? {} : { headCommit: sealed.headCommit }),
    paths: sealed.paths,
    summary: sealed.summary,
    bodyBytes: row.body_bytes,
    ...(row.supersedes === null ? {} : { supersedes: row.supersedes }),
    state: row.state as EntryHead["state"],
  };
}

export function readSyncMeta(db: EvidenceDb): { journalEpoch: string; journalFloorSeq: number } {
  const epoch = db.get<{ value: string }>("SELECT value FROM blackboard_sync_meta WHERE key='journal_epoch'")?.value ?? "";
  const floorRaw = db.get<{ value: string }>("SELECT value FROM blackboard_sync_meta WHERE key='journal_floor_seq'")?.value ?? "0";
  const floor = Number(floorRaw);
  return {
    journalEpoch: epoch,
    journalFloorSeq: Number.isSafeInteger(floor) && floor >= 0 ? floor : 0,
  };
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseRunSyncTokenPayload(raw: unknown): RunSyncTokenPayload | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  if (p.v !== 1 || p.scope !== "run") return undefined;
  if (p.kind !== "cursor" && p.kind !== "checkpoint") return undefined;
  if (p.phase !== "initial" && p.phase !== "delta") return undefined;
  if (typeof p.runId !== "string" || typeof p.journalEpoch !== "string" || typeof p.viewerDeviceId !== "string") return undefined;
  if (p.viewerRole !== "owner" && p.viewerRole !== "controller" && p.viewerRole !== "viewer" && p.viewerRole !== "feed-projector") {
    return undefined;
  }
  if (typeof p.filterDigest !== "string" || typeof p.policyDigest !== "string" || typeof p.visibilityGeneration !== "string") {
    return undefined;
  }
  if (!isNonNegSafeInt(p.snapshotHeadChangeSeq) || !isNonNegSafeInt(p.snapshotHeadEntrySeq)
    || !isNonNegSafeInt(p.scannedChangeSeq) || !isNonNegSafeInt(p.scannedEntrySeq) || !isNonNegSafeInt(p.issuedAtMs)) {
    return undefined;
  }
  return p as unknown as RunSyncTokenPayload;
}

export function verifyRunSyncToken(
  store: EvidenceStore,
  runId: string,
  viewerDeviceId: string,
  token: string,
  expectedKind: "cursor" | "checkpoint",
): RunSyncTokenPayload | undefined {
  const decoded = parseRunSyncTokenPayload(store.verifyToken<unknown>(SYNC_TOKEN_DOMAIN, token));
  if (!decoded) return undefined;
  if (decoded.runId !== runId || decoded.viewerDeviceId !== viewerDeviceId || decoded.kind !== expectedKind) return undefined;
  return decoded;
}

export function runSyncResyncResponse(
  runId: string,
  reason: SyncResyncReason,
  headChangeSeq = 0,
  visibilityGeneration = "",
): EntrySyncResponse {
  return {
    version: 1,
    runId,
    headChangeSeq,
    visibilityGeneration,
    resync: { required: true, reason },
    changes: [],
    more: false,
    nextCursor: null,
    checkpoint: null,
  };
}

function normalizeRunFilter(filter?: EntrySyncFilter) {
  return {
    kinds: filter?.kinds ? [...filter.kinds].sort() : null,
    taskId: filter?.taskId ?? null,
    states: filter?.states ? [...filter.states].sort() : null,
    includePrivateSearch: filter?.includePrivateSearch === true,
  };
}

function resolveViewer(viewer: RunSyncViewer, includePrivateSearch: boolean): {
  deviceId: string;
  role: RunSyncTokenPayload["viewerRole"];
  visibilityViewer: EntryVisibilityViewer;
  policyDigest: string;
} {
  if (viewer.kind === "feed-projector") {
    return {
      deviceId: "host:feed-projector",
      role: "feed-projector",
      visibilityViewer: { kind: "feed-projector" },
      policyDigest: sha256Hex({ viewerRole: "feed-projector", includePrivateSearch: false, accessVersion: 1 }),
    };
  }
  const allowPrivate = viewer.role === "owner" && includePrivateSearch;
  return {
    deviceId: viewer.deviceId,
    role: viewer.role,
    visibilityViewer: { kind: "paired-client", role: viewer.role, includePrivateSearch: allowPrivate },
    policyDigest: sha256Hex({ viewerRole: viewer.role, includePrivateSearch: allowPrivate, accessVersion: 1 }),
  };
}

function matchesStaticFilter(row: EntryRow, kinds: ReadonlySet<string> | null, taskKey: string | null): boolean {
  if (kinds !== null && !kinds.has(row.kind)) return false;
  if (taskKey !== null && row.task_key !== taskKey) return false;
  return true;
}

function matchesStatesFilter(row: EntryRow, states: ReadonlySet<string> | null): boolean {
  return states === null || states.has(row.state);
}

export function syncRunInStore(
  store: EvidenceStore,
  run: TeamRun,
  request: EntrySyncRequest,
  viewer: RunSyncViewer,
  nowMs: number,
  options: SyncExecutionOptions = {},
): EntrySyncResponse {
  const normalized = normalizeRunFilter(request.filter);
  const resolved = resolveViewer(viewer, normalized.includePrivateSearch);
  const visibility = buildEntryVisibility(run, resolved.visibilityViewer);
  const visibilityGeneration = visibility.visibilityGeneration;
  const filterDigest = sha256Hex(normalized);
  const policyDigest = resolved.policyDigest;
  const limit = Math.min(SYNC_MAX_LIMIT, Math.max(1, request.limit ?? SYNC_DEFAULT_LIMIT));
  const scanRows = Math.max(1, options.scanRows ?? SYNC_SCAN_ROWS);
  const maxBytes = options.responseBytes ?? SYNC_RESPONSE_BYTES;
  const changeBudget = Math.max(1, maxBytes - SYNC_RESPONSE_HEADROOM_BYTES);

  const suppliedKind: "cursor" | "checkpoint" | undefined =
    request.cursor !== undefined ? "cursor" : request.checkpoint !== undefined ? "checkpoint" : undefined;
  const suppliedRaw = request.cursor ?? request.checkpoint;
  let token: RunSyncTokenPayload | undefined;
  if (suppliedKind !== undefined && suppliedRaw !== undefined) {
    token = verifyRunSyncToken(store, run.id, resolved.deviceId, suppliedRaw, suppliedKind);
    if (!token) {
      return runSyncResyncResponse(run.id, "invalid-cursor", 0, visibilityGeneration);
    }
  }

  return store.read(db => {
    const { journalEpoch, journalFloorSeq } = readSyncMeta(db);
    const rawHeadChangeSeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE run_id=?",
      run.id,
    )?.seq ?? 0;
    const runHeadChangeSeq = Math.max(rawHeadChangeSeq, journalFloorSeq);
    const runHeadEntrySeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM entries WHERE run_id=?",
      run.id,
    )?.seq ?? 0;

    if (token !== undefined) {
      if (token.filterDigest !== filterDigest) {
        return runSyncResyncResponse(run.id, "invalid-cursor", runHeadChangeSeq, visibilityGeneration);
      }
      if (token.policyDigest !== policyDigest || token.viewerRole !== resolved.role) {
        return runSyncResyncResponse(run.id, "policy-changed", runHeadChangeSeq, visibilityGeneration);
      }
      if (token.visibilityGeneration !== visibilityGeneration) {
        return runSyncResyncResponse(run.id, "visibility-changed", runHeadChangeSeq, visibilityGeneration);
      }
      if (token.journalEpoch !== journalEpoch) {
        return runSyncResyncResponse(run.id, "retention-gap", runHeadChangeSeq, visibilityGeneration);
      }
      const ttl = token.kind === "cursor" ? CURSOR_TTL_MS : CHECKPOINT_TTL_MS;
      if (nowMs - token.issuedAtMs > ttl) {
        return runSyncResyncResponse(run.id, "retention-gap", runHeadChangeSeq, visibilityGeneration);
      }
      const floorCheckSeq = token.phase === "delta" ? token.scannedChangeSeq : token.snapshotHeadChangeSeq;
      if (floorCheckSeq < journalFloorSeq) {
        return runSyncResyncResponse(run.id, "retention-gap", runHeadChangeSeq, visibilityGeneration);
      }
      if (token.snapshotHeadChangeSeq > runHeadChangeSeq
        || token.scannedChangeSeq > runHeadChangeSeq
        || token.snapshotHeadEntrySeq > runHeadEntrySeq
        || token.scannedEntrySeq > runHeadEntrySeq) {
        return runSyncResyncResponse(run.id, "invalid-cursor", runHeadChangeSeq, visibilityGeneration);
      }
      const deletedAfterSeq = token.phase === "delta" ? token.scannedChangeSeq : token.snapshotHeadChangeSeq;
      const deletedRow = db.get<{ present: number }>(
        "SELECT 1 AS present FROM entry_changes WHERE run_id=? AND op='run-deleted' AND change_seq > ? LIMIT 1",
        run.id,
        deletedAfterSeq,
      );
      if (deletedRow !== undefined) {
        return runSyncResyncResponse(run.id, "run-deleted", runHeadChangeSeq, visibilityGeneration);
      }
    }

    const kindsSet = normalized.kinds ? new Set<string>(normalized.kinds) : null;
    const statesSet = normalized.states ? new Set<string>(normalized.states) : null;
    const taskKey = normalized.taskId !== null ? db.index("task", normalized.taskId) : null;

    const sign = (payload: Omit<RunSyncTokenPayload, "v" | "scope" | "runId" | "journalEpoch" | "viewerDeviceId" | "viewerRole" | "filterDigest" | "policyDigest" | "visibilityGeneration" | "issuedAtMs">) =>
      store.signToken(SYNC_TOKEN_DOMAIN, {
        v: 1,
        scope: "run",
        runId: run.id,
        journalEpoch,
        viewerDeviceId: resolved.deviceId,
        viewerRole: resolved.role,
        filterDigest,
        policyDigest,
        visibilityGeneration,
        issuedAtMs: nowMs,
        ...payload,
      } satisfies RunSyncTokenPayload);

    if (token === undefined || token.phase === "initial") {
      const snapshotHeadChangeSeq = token === undefined ? runHeadChangeSeq : token.snapshotHeadChangeSeq;
      const snapshotHeadEntrySeq = token === undefined ? runHeadEntrySeq : token.snapshotHeadEntrySeq;
      const startEntrySeq = token === undefined ? 0 : token.scannedEntrySeq;
      const rows = db.all<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE run_id=? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?`,
        run.id,
        startEntrySeq,
        snapshotHeadEntrySeq,
        scanRows,
      );
      const changes: EntrySyncChange[] = [];
      let usedBytes = 0;
      let lastScanned = startEntrySeq;
      let stoppedEarly = false;
      for (const row of rows) {
        if (!visibility.rowVisible(visibilityRowOf(row))
          || !matchesStaticFilter(row, kindsSet, taskKey)
          || !matchesStatesFilter(row, statesSet)) {
          lastScanned = row.seq;
          continue;
        }
        const change: EntrySyncChange = {
          type: "upsert",
          entryId: row.entry_id,
          changeSeq: snapshotHeadChangeSeq,
          head: headOf(db, row),
        };
        const itemBytes = Buffer.byteLength(JSON.stringify(change), "utf8") + 1;
        if (changes.length >= limit || usedBytes + itemBytes > changeBudget) {
          if (changes.length === 0) throw new SyncLimitError();
          stoppedEarly = true;
          break;
        }
        changes.push(change);
        usedBytes += itemBytes;
        lastScanned = row.seq;
      }
      if (!stoppedEarly && rows.length < scanRows) {
        lastScanned = snapshotHeadEntrySeq;
      }
      const more = lastScanned < snapshotHeadEntrySeq;
      const resync: EntrySyncResponse["resync"] = token === undefined
        ? { required: true, reason: "initial" }
        : { required: false };
      return {
        version: 1,
        runId: run.id,
        headChangeSeq: snapshotHeadChangeSeq,
        visibilityGeneration,
        resync,
        changes,
        more,
        nextCursor: more
          ? sign({
              kind: "cursor",
              phase: "initial",
              snapshotHeadChangeSeq,
              snapshotHeadEntrySeq,
              scannedChangeSeq: 0,
              scannedEntrySeq: lastScanned,
            })
          : null,
        checkpoint: more
          ? null
          : sign({
              kind: "checkpoint",
              phase: "delta",
              snapshotHeadChangeSeq,
              snapshotHeadEntrySeq: 0,
              scannedChangeSeq: snapshotHeadChangeSeq,
              scannedEntrySeq: 0,
            }),
      };
    }

    const snapshotHeadChangeSeq = token.kind === "checkpoint" ? runHeadChangeSeq : token.snapshotHeadChangeSeq;
    const startChangeSeq = token.scannedChangeSeq;
    if (startChangeSeq >= snapshotHeadChangeSeq) {
      return {
        version: 1,
        runId: run.id,
        headChangeSeq: snapshotHeadChangeSeq,
        visibilityGeneration,
        resync: { required: false },
        changes: [],
        more: false,
        nextCursor: null,
        checkpoint: sign({
          kind: "checkpoint",
          phase: "delta",
          snapshotHeadChangeSeq,
          snapshotHeadEntrySeq: 0,
          scannedChangeSeq: snapshotHeadChangeSeq,
          scannedEntrySeq: 0,
        }),
      };
    }

    const rows = db.all<EntryChangeRow>(
      "SELECT change_seq, run_id, entry_id, op FROM entry_changes WHERE run_id=? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq ASC LIMIT ?",
      run.id,
      startChangeSeq,
      snapshotHeadChangeSeq,
      scanRows,
    );
    const changes: EntrySyncChange[] = [];
    const emitted = new Set<string>();
    let usedBytes = 0;
    let lastScanned = startChangeSeq;
    let stoppedEarly = false;
    for (const row of rows) {
      if (row.op === "run-deleted") {
        return runSyncResyncResponse(run.id, "run-deleted", snapshotHeadChangeSeq, visibilityGeneration);
      }
      if (row.entry_id === null || emitted.has(row.entry_id)) {
        lastScanned = row.change_seq;
        continue;
      }
      const entryRow = db.get<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE run_id=? AND entry_id=?`,
        run.id,
        row.entry_id,
      );
      if (entryRow === undefined || !visibility.rowVisible(visibilityRowOf(entryRow))) {
        lastScanned = row.change_seq;
        continue;
      }
      if (!matchesStaticFilter(entryRow, kindsSet, taskKey)) {
        lastScanned = row.change_seq;
        continue;
      }
      const change: EntrySyncChange = matchesStatesFilter(entryRow, statesSet)
        ? { type: "upsert", entryId: row.entry_id, changeSeq: row.change_seq, head: headOf(db, entryRow) }
        : { type: "remove", entryId: row.entry_id, changeSeq: row.change_seq };
      const itemBytes = Buffer.byteLength(JSON.stringify(change), "utf8") + 1;
      if (changes.length >= limit || usedBytes + itemBytes > changeBudget) {
        if (changes.length === 0) throw new SyncLimitError();
        stoppedEarly = true;
        break;
      }
      changes.push(change);
      emitted.add(row.entry_id);
      usedBytes += itemBytes;
      lastScanned = row.change_seq;
    }
    if (!stoppedEarly && rows.length < scanRows) {
      lastScanned = snapshotHeadChangeSeq;
    }
    const more = lastScanned < snapshotHeadChangeSeq;
    return {
      version: 1,
      runId: run.id,
      headChangeSeq: snapshotHeadChangeSeq,
      visibilityGeneration,
      resync: { required: false },
      changes,
      more,
      nextCursor: more
        ? sign({
            kind: "cursor",
            phase: "delta",
            snapshotHeadChangeSeq,
            snapshotHeadEntrySeq: 0,
            scannedChangeSeq: lastScanned,
            scannedEntrySeq: 0,
          })
        : null,
      checkpoint: more
        ? null
        : sign({
            kind: "checkpoint",
            phase: "delta",
            snapshotHeadChangeSeq,
            snapshotHeadEntrySeq: 0,
            scannedChangeSeq: snapshotHeadChangeSeq,
            scannedEntrySeq: 0,
          }),
    };
  });
}

export function currentRunEntriesInStore(
  store: EvidenceStore,
  run: TeamRun,
  request: EntryCurrentRequest,
  viewer: RunSyncViewer,
  options: Pick<SyncExecutionOptions, "responseBytes"> = {},
): EntryCurrentResponse {
  const normalized = normalizeRunFilter(request.filter);
  const resolved = resolveViewer(viewer, normalized.includePrivateSearch);
  const visibility = buildEntryVisibility(run, resolved.visibilityViewer);
  const maxBytes = options.responseBytes ?? SYNC_RESPONSE_BYTES;

  return store.read(db => {
    const { journalFloorSeq } = readSyncMeta(db);
    const rawHeadChangeSeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE run_id=?",
      run.id,
    )?.seq ?? 0;
    const headChangeSeq = Math.max(rawHeadChangeSeq, journalFloorSeq);
    const kindsSet = normalized.kinds ? new Set<string>(normalized.kinds) : null;
    const statesSet = normalized.states ? new Set<string>(normalized.states) : null;
    const taskKey = normalized.taskId !== null ? db.index("task", normalized.taskId) : null;

    const results: EntryCurrentItem[] = [];
    for (const entryId of request.entryIds) {
      const row = db.get<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE run_id=? AND entry_id=?`,
        run.id,
        entryId,
      );
      if (row !== undefined
        && visibility.rowVisible(visibilityRowOf(row))
        && matchesStaticFilter(row, kindsSet, taskKey)
        && matchesStatesFilter(row, statesSet)) {
        results.push({ type: "upsert", entryId, head: headOf(db, row) });
      } else {
        results.push({ type: "remove", entryId });
      }
    }
    const response: EntryCurrentResponse = {
      version: 1,
      runId: run.id,
      headChangeSeq,
      visibilityGeneration: visibility.visibilityGeneration,
      results,
    };
    if (Buffer.byteLength(JSON.stringify(response), "utf8") > maxBytes) {
      throw new SyncLimitError();
    }
    return response;
  });
}
