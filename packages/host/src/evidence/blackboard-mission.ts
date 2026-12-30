import { z } from "zod";
import { slackAudienceIdentity } from "../intake-audience.js";
import type { Mission } from "../mission-types.js";
import type { ProjectContexts } from "../project-context.js";
import type { RepoEnrollmentService } from "../repo-enrollment.js";
import type { TeamRun } from "../team-types.js";
import type { Config } from "../types.js";
import {
  CHECKPOINT_TTL_MS,
  CURRENT_MAX_IDS,
  CURSOR_TTL_MS,
  HEAD_COLUMNS,
  SYNC_DEFAULT_LIMIT,
  SYNC_MAX_LIMIT,
  SYNC_RESPONSE_BYTES,
  SYNC_RESPONSE_HEADROOM_BYTES,
  SYNC_SCAN_ROWS,
  SYNC_TOKEN_DOMAIN,
  SyncLimitError,
  headOf,
  readSyncMeta,
  sha256Hex,
  visibilityRowOf,
  type EntryRow,
  type EntryStateValue,
  type SyncExecutionOptions,
  type SyncResyncReason,
} from "./blackboard-sync.js";
import { ENTRY_KINDS, type EntryHead, type EntryKind } from "./entry-types.js";
import { buildEntryVisibility, type EntryVisibilityPolicy } from "./entry-visibility.js";
import type { EvidenceStore } from "./store.js";
import type { EvidenceDb } from "./types.js";

const PROJECT_ID_RE = /^[a-z0-9-]{1,80}$/;
const SUBTASK_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TASK_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_MISSION_SUBTASKS = 12;

export type WithheldSubtaskReason =
  | "not-created"
  | "run-missing"
  | "run-mismatched"
  | "enrollment-unverified"
  | "audience-excluded"
  | "binding-review-required"
  | "no-project-context-link";

export type WithheldSubtask = {
  subtaskId: string;
  repoProjectId: string;
  reason: WithheldSubtaskReason;
};

export type MissionEntryHead = EntryHead & {
  missionId: string;
  subtaskId: string;
  repoProjectId: string;
  enrollmentRevision: number;
  contextRelationship?: string;
  contextLinksVersion?: number;
};

export type MissionEntrySyncFilter = {
  kinds?: EntryKind[];
  taskId?: string;
  states?: EntryStateValue[];
  subtaskId?: string;
  repoProjectId?: string;
  targetProjectId?: string;
};

export type MissionEntrySyncChange =
  | { type: "upsert"; entryId: string; runId: string; changeSeq: number; head: MissionEntryHead }
  | { type: "remove"; entryId: string; runId: string; changeSeq: number };

export type MissionEntrySyncResponse = {
  version: 1;
  missionId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  withheldSubtasks: WithheldSubtask[];
  resync: { required: false } | { required: true; reason: SyncResyncReason };
  changes: MissionEntrySyncChange[];
  more: boolean;
  nextCursor: string | null;
  checkpoint: string | null;
};

export type MissionEntryCurrentItem =
  | { type: "upsert"; entryId: string; head: MissionEntryHead }
  | { type: "remove"; entryId: string };

export type MissionEntryCurrentResponse = {
  version: 1;
  missionId: string;
  headChangeSeq: number;
  visibilityGeneration: string;
  withheldSubtasks: WithheldSubtask[];
  results: MissionEntryCurrentItem[];
};

export type MissionEntryListResponse = {
  missionId: string;
  entries: MissionEntryHead[];
  withheldSubtasks: WithheldSubtask[];
  cursor: number;
  more: boolean;
};

export type MissionSyncTokenPayload = {
  v: 1;
  scope: "mission";
  kind: "cursor" | "checkpoint";
  phase: "initial" | "delta";
  missionId: string;
  journalEpoch: string;
  viewerDeviceId: string;
  viewerRole: "owner" | "controller" | "viewer";
  filterDigest: string;
  policyDigest: string;
  visibilityGeneration: string;
  snapshotHeadChangeSeq: number;
  snapshotHeadEntrySeq: number;
  scannedChangeSeq: number;
  scannedEntrySeq: number;
  issuedAtMs: number;
};

export class MissionProjectionError extends Error {
  readonly status: 403 | 409;
  readonly code: "project-enrollment-unverified" | "context-binding-review-required";

  constructor(
    status: 403 | 409,
    code: "project-enrollment-unverified" | "context-binding-review-required",
    message: string,
  ) {
    super(message);
    this.name = "MissionProjectionError";
    this.status = status;
    this.code = code;
  }
}

export const missionEntrySyncFilterSchema = z.object({
  kinds: z.array(z.enum(ENTRY_KINDS)).min(1).max(8)
    .refine(kinds => new Set(kinds).size === kinds.length, "Use each kind once").optional(),
  taskId: z.string().regex(TASK_ID_RE).optional(),
  states: z.array(z.enum(["active", "superseded", "withdrawn"])).min(1).max(3)
    .refine(states => new Set(states).size === states.length, "Use each state once").optional(),
  subtaskId: z.string().regex(SUBTASK_ID_RE).optional(),
  repoProjectId: z.string().regex(PROJECT_ID_RE).optional(),
  targetProjectId: z.string().regex(PROJECT_ID_RE).optional(),
}).strict();

export const missionEntrySyncRequestSchema = z.object({
  filter: missionEntrySyncFilterSchema.optional(),
  checkpoint: z.string().min(1).max(16_384).optional(),
  cursor: z.string().min(1).max(16_384).optional(),
  limit: z.number().int().min(1).max(SYNC_MAX_LIMIT).optional(),
}).strict().refine(req => !(req.checkpoint !== undefined && req.cursor !== undefined), {
  message: "Supply either checkpoint or cursor, not both.",
});

export type MissionEntrySyncRequest = z.infer<typeof missionEntrySyncRequestSchema>;

export const missionEntryCurrentRequestSchema = z.object({
  filter: missionEntrySyncFilterSchema.optional(),
  entryIds: z.array(z.uuid()).min(1).max(CURRENT_MAX_IDS)
    .refine(ids => new Set(ids).size === ids.length, "Use each entryId once"),
}).strict();

export type MissionEntryCurrentRequest = z.infer<typeof missionEntryCurrentRequestSchema>;

export const missionEntryListQuerySchema = z.object({
  kind: z.union([z.enum(ENTRY_KINDS), z.array(z.enum(ENTRY_KINDS)).min(1).max(8)]).optional(),
  subtask: z.string().regex(SUBTASK_ID_RE).optional(),
  projectId: z.string().regex(PROJECT_ID_RE).optional(),
  targetProjectId: z.string().regex(PROJECT_ID_RE).optional(),
  since: z.string().regex(/^\d{1,15}$/).transform(Number).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(SYNC_MAX_LIMIT)).optional(),
}).strict();

export type MissionEntryListQuery = {
  kinds?: EntryKind[];
  subtaskId?: string;
  repoProjectId?: string;
  since?: number;
  limit?: number;
};

export type AdmittedMissionSubteam = {
  subtaskId: string;
  runId: string;
  repoProjectId: string;
  enrollmentRevision: number;
  bindingDigest: string;
  contextRelationship?: string;
  contextLinksVersion?: number;
  policy: EntryVisibilityPolicy;
};

export type MissionProjectionContext = {
  readonly missionId: string;
  readonly targetProjectId?: string;
  readonly admittedSubteams: readonly AdmittedMissionSubteam[];
  readonly admittedByRun: ReadonlyMap<string, AdmittedMissionSubteam>;
  readonly withheldSubtasks: readonly WithheldSubtask[];
  readonly slackAudience: string | null;
  readonly visibilityGeneration: string;
  policyDigestFor(viewerRole: "owner" | "controller" | "viewer"): string;
};

export type MissionProjectionSources = {
  config: Pick<Config, "intake" | "projects">;
  readRunForEntries(runId: string): TeamRun | undefined;
  enrollment: Pick<RepoEnrollmentService, "verifyBinding">;
  projectContexts: Pick<ProjectContexts, "bindingSnapshot" | "links">;
};

export type MissionProjectionOptions = {
  targetProjectId?: string;
  requireContextLinks?: boolean;
};

export function buildMissionProjectionContext(
  mission: Pick<Mission, "id" | "repoProjectIds" | "subtasks">,
  sources: MissionProjectionSources,
  options: MissionProjectionOptions = {},
): MissionProjectionContext {
  const { targetProjectId, requireContextLinks = false } = options;
  let targetLinksByProject: Map<string, string> | undefined;
  let targetLinksVersion: number | undefined;
  let targetPolicy: {
    projectId: string;
    enrollmentRevision: number;
    bindingDigest: string;
    linksVersion: number;
  } | null = null;
  if (targetProjectId !== undefined) {
    const targetEnrollment = sources.enrollment.verifyBinding(targetProjectId);
    if (!targetEnrollment.ok) {
      throw new MissionProjectionError(
        403,
        "project-enrollment-unverified",
        "The target project enrollment could not be verified.",
      );
    }
    const targetBinding = sources.projectContexts.bindingSnapshot(targetProjectId);
    if (targetBinding.status === "audience-excluded") {
      throw new MissionProjectionError(
        403,
        "project-enrollment-unverified",
        "The target project is outside the verified workspace audience.",
      );
    }
    if (targetBinding.status === "review-required") {
      throw new MissionProjectionError(
        409,
        "context-binding-review-required",
        "The target project context binding requires owner review.",
      );
    }
    const links = sources.projectContexts.links(targetProjectId);
    if (links.binding === "review-required") {
      throw new MissionProjectionError(
        409,
        "context-binding-review-required",
        "Context relationships for the target project require owner review.",
      );
    }
    targetLinksVersion = links.version;
    targetLinksByProject = new Map(links.links.map(link => [link.projectId, link.relationship]));
    targetPolicy = {
      projectId: targetProjectId,
      enrollmentRevision: targetEnrollment.revision,
      bindingDigest: targetBinding.bindingDigest,
      linksVersion: links.version,
    };
  }

  const admitted: AdmittedMissionSubteam[] = [];
  const withheld: WithheldSubtask[] = [];
  const distinctRepos = new Set(mission.repoProjectIds);
  const multiProjectWithoutTarget = requireContextLinks && targetProjectId === undefined && distinctRepos.size > 1;

  for (const subtask of mission.subtasks.slice(0, MAX_MISSION_SUBTASKS)) {
    const base = { subtaskId: subtask.id, repoProjectId: subtask.repoProjectId };
    if (!subtask.teamId) {
      withheld.push({ ...base, reason: "not-created" });
      continue;
    }
    const run = sources.readRunForEntries(subtask.teamId);
    if (!run) {
      withheld.push({ ...base, reason: "run-missing" });
      continue;
    }
    if (Boolean(run.replay)
      || run.id !== subtask.teamId
      || run.missionId !== mission.id
      || run.projectId !== subtask.repoProjectId
      || !mission.repoProjectIds.includes(subtask.repoProjectId)) {
      withheld.push({ ...base, reason: "run-mismatched" });
      continue;
    }
    const enrollment = sources.enrollment.verifyBinding(subtask.repoProjectId);
    if (!enrollment.ok) {
      withheld.push({ ...base, reason: "enrollment-unverified" });
      continue;
    }
    const binding = sources.projectContexts.bindingSnapshot(subtask.repoProjectId);
    if (binding.status === "audience-excluded") {
      withheld.push({ ...base, reason: "audience-excluded" });
      continue;
    }
    if (binding.status === "review-required") {
      withheld.push({ ...base, reason: "binding-review-required" });
      continue;
    }

    let contextRelationship: string | undefined;
    let contextLinksVersion: number | undefined;
    if (targetProjectId !== undefined) {
      contextLinksVersion = targetLinksVersion;
      if (subtask.repoProjectId !== targetProjectId) {
        const relationship = targetLinksByProject?.get(subtask.repoProjectId);
        if (relationship === undefined) {
          withheld.push({ ...base, reason: "no-project-context-link" });
          continue;
        }
        contextRelationship = relationship;
      }
    } else if (multiProjectWithoutTarget) {
      withheld.push({ ...base, reason: "no-project-context-link" });
      continue;
    }

    admitted.push({
      subtaskId: subtask.id,
      runId: run.id,
      repoProjectId: subtask.repoProjectId,
      enrollmentRevision: enrollment.revision,
      bindingDigest: binding.bindingDigest,
      ...(contextRelationship === undefined ? {} : { contextRelationship }),
      ...(contextLinksVersion === undefined ? {} : { contextLinksVersion }),
      policy: buildEntryVisibility(run, { kind: "mission-projection" }),
    });
  }

  admitted.sort((a, b) => (a.subtaskId < b.subtaskId ? -1 : a.subtaskId > b.subtaskId ? 1 : a.runId.localeCompare(b.runId)));
  withheld.sort((a, b) => (
    a.subtaskId < b.subtaskId ? -1 : a.subtaskId > b.subtaskId ? 1
      : a.repoProjectId < b.repoProjectId ? -1 : a.repoProjectId > b.repoProjectId ? 1
        : a.reason.localeCompare(b.reason)
  ));

  const admittedByRun = new Map<string, AdmittedMissionSubteam>();
  for (const item of admitted) admittedByRun.set(item.runId, item);
  const slackAudience = slackAudienceIdentity(sources.config) ?? null;
  const visibilityGeneration = `mvis1:${sha256Hex(admitted.map(item => ({
    runId: item.runId,
    vis: item.policy.visibilityGeneration,
  })))}`;

  const policyDigestFor = (viewerRole: "owner" | "controller" | "viewer") => sha256Hex({
    viewerRole,
    targetProjectId: targetProjectId ?? null,
    targetPolicy,
    accessVersion: 1,
    slackAudience,
    admittedSubteams: admitted.map(item => ({
      subtaskId: item.subtaskId,
      runId: item.runId,
      repoProjectId: item.repoProjectId,
      enrollmentRevision: item.enrollmentRevision,
      bindingDigest: item.bindingDigest,
      contextRelationship: item.contextRelationship ?? null,
      contextLinksVersion: item.contextLinksVersion ?? null,
    })),
    withheldSubtasks: withheld,
  });

  return {
    missionId: mission.id,
    ...(targetProjectId === undefined ? {} : { targetProjectId }),
    admittedSubteams: admitted,
    admittedByRun,
    withheldSubtasks: withheld,
    slackAudience,
    visibilityGeneration,
    policyDigestFor,
  };
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseMissionSyncTokenPayload(raw: unknown): MissionSyncTokenPayload | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  if (p.v !== 1 || p.scope !== "mission") return undefined;
  if (p.kind !== "cursor" && p.kind !== "checkpoint") return undefined;
  if (p.phase !== "initial" && p.phase !== "delta") return undefined;
  if (typeof p.missionId !== "string" || typeof p.journalEpoch !== "string" || typeof p.viewerDeviceId !== "string") return undefined;
  if (p.viewerRole !== "owner" && p.viewerRole !== "controller" && p.viewerRole !== "viewer") return undefined;
  if (typeof p.filterDigest !== "string" || typeof p.policyDigest !== "string" || typeof p.visibilityGeneration !== "string") return undefined;
  if (!isNonNegSafeInt(p.snapshotHeadChangeSeq) || !isNonNegSafeInt(p.snapshotHeadEntrySeq)
    || !isNonNegSafeInt(p.scannedChangeSeq) || !isNonNegSafeInt(p.scannedEntrySeq) || !isNonNegSafeInt(p.issuedAtMs)) {
    return undefined;
  }
  return p as unknown as MissionSyncTokenPayload;
}

export function verifyMissionSyncToken(
  store: EvidenceStore,
  missionId: string,
  viewerDeviceId: string,
  token: string,
  expectedKind: "cursor" | "checkpoint",
): MissionSyncTokenPayload | undefined {
  const decoded = parseMissionSyncTokenPayload(store.verifyToken<unknown>(SYNC_TOKEN_DOMAIN, token));
  if (!decoded) return undefined;
  if (decoded.missionId !== missionId || decoded.viewerDeviceId !== viewerDeviceId || decoded.kind !== expectedKind) return undefined;
  return decoded;
}

export function missionSyncResyncResponse(
  missionId: string,
  reason: SyncResyncReason,
  withheldSubtasks: readonly WithheldSubtask[] = [],
  headChangeSeq = 0,
  visibilityGeneration = "",
): MissionEntrySyncResponse {
  return {
    version: 1,
    missionId,
    headChangeSeq,
    visibilityGeneration,
    withheldSubtasks: [...withheldSubtasks],
    resync: { required: true, reason },
    changes: [],
    more: false,
    nextCursor: null,
    checkpoint: null,
  };
}

function missionHeadOf(db: EvidenceDb, row: EntryRow, missionId: string, admitted: AdmittedMissionSubteam): MissionEntryHead {
  return {
    ...headOf(db, row),
    missionId,
    subtaskId: admitted.subtaskId,
    repoProjectId: admitted.repoProjectId,
    enrollmentRevision: admitted.enrollmentRevision,
    ...(admitted.contextRelationship === undefined ? {} : { contextRelationship: admitted.contextRelationship }),
    ...(admitted.contextLinksVersion === undefined ? {} : { contextLinksVersion: admitted.contextLinksVersion }),
  };
}

function normalizeMissionFilter(filter?: MissionEntrySyncFilter) {
  return {
    kinds: filter?.kinds ? [...filter.kinds].sort() : null,
    taskId: filter?.taskId ?? null,
    states: filter?.states ? [...filter.states].sort() : null,
    subtaskId: filter?.subtaskId ?? null,
    repoProjectId: filter?.repoProjectId ?? null,
    targetProjectId: filter?.targetProjectId ?? null,
  };
}

function matchingSubteams(
  context: MissionProjectionContext,
  subtaskId: string | null,
  repoProjectId: string | null,
): AdmittedMissionSubteam[] {
  return context.admittedSubteams.filter(item =>
    (subtaskId === null || item.subtaskId === subtaskId)
    && (repoProjectId === null || item.repoProjectId === repoProjectId));
}

function buildMissionVisibilityUnion(subteams: readonly AdmittedMissionSubteam[]): { sql: string; params: (string | number)[] } {
  const branches: string[] = [];
  const params: (string | number)[] = [];
  for (const item of subteams) {
    const filter = item.policy.sqlFilter();
    branches.push(`(run_id=?${filter.sql})`);
    params.push(item.runId, ...filter.params);
  }
  return { sql: branches.join(" OR "), params };
}

function matchesMissionStatic(
  row: EntryRow,
  admitted: AdmittedMissionSubteam,
  filter: ReturnType<typeof normalizeMissionFilter>,
  kindsSet: ReadonlySet<string> | null,
  taskKey: string | null,
): boolean {
  if (filter.subtaskId !== null && admitted.subtaskId !== filter.subtaskId) return false;
  if (filter.repoProjectId !== null && admitted.repoProjectId !== filter.repoProjectId) return false;
  if (kindsSet !== null && !kindsSet.has(row.kind)) return false;
  if (taskKey !== null && row.task_key !== taskKey) return false;
  return true;
}

export function listMissionInStore(
  store: EvidenceStore,
  context: MissionProjectionContext,
  query: MissionEntryListQuery = {},
): MissionEntryListResponse {
  const limit = Math.min(SYNC_MAX_LIMIT, Math.max(1, Math.floor(query.limit ?? SYNC_DEFAULT_LIMIT)));
  const since = query.since ?? 0;
  if (!Number.isSafeInteger(since) || since < 0) throw new TypeError("An entry cursor must be a non-negative integer.");
  const kinds = query.kinds ?? [];
  const subteams = matchingSubteams(context, query.subtaskId ?? null, query.repoProjectId ?? null);
  if (subteams.length === 0) {
    return {
      missionId: context.missionId,
      entries: [],
      withheldSubtasks: [...context.withheldSubtasks],
      cursor: since,
      more: false,
    };
  }
  return store.read(db => {
    const union = buildMissionVisibilityUnion(subteams);
    const where = ["mission_id=?", "seq > ?", `(${union.sql})`];
    const params: (string | number)[] = [context.missionId, since, ...union.params];
    if (kinds.length > 0) {
      where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
      params.push(...kinds);
    }
    const rows = db.all<EntryRow>(
      `SELECT ${HEAD_COLUMNS} FROM entries WHERE ${where.join(" AND ")} ORDER BY seq ASC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const visible: { seq: number; head: MissionEntryHead }[] = [];
    for (const row of rows) {
      const admitted = context.admittedByRun.get(row.run_id);
      if (!admitted || !admitted.policy.rowVisible(visibilityRowOf(row))) continue;
      visible.push({ seq: row.seq, head: missionHeadOf(db, row, context.missionId, admitted) });
    }
    const page = visible.slice(0, limit);
    return {
      missionId: context.missionId,
      entries: page.map(item => item.head),
      withheldSubtasks: [...context.withheldSubtasks],
      cursor: page.length > 0 ? page[page.length - 1]!.seq : since,
      more: visible.length > limit,
    };
  });
}

type MissionChangeRow = {
  change_seq: number;
  run_id: string;
  entry_id: string | null;
  op: string;
};

export function syncMissionInStore(
  store: EvidenceStore,
  context: MissionProjectionContext,
  request: MissionEntrySyncRequest,
  viewer: { deviceId: string; role: "owner" | "controller" | "viewer" },
  nowMs: number,
  options: SyncExecutionOptions = {},
): MissionEntrySyncResponse {
  const normalized = normalizeMissionFilter(request.filter);
  const filterDigest = sha256Hex(normalized);
  const policyDigest = context.policyDigestFor(viewer.role);
  const visibilityGeneration = context.visibilityGeneration;
  const limit = Math.min(SYNC_MAX_LIMIT, Math.max(1, request.limit ?? SYNC_DEFAULT_LIMIT));
  const scanRows = Math.max(1, options.scanRows ?? SYNC_SCAN_ROWS);
  const maxBytes = options.responseBytes ?? SYNC_RESPONSE_BYTES;
  const changeBudget = Math.max(1, maxBytes - SYNC_RESPONSE_HEADROOM_BYTES);

  const suppliedKind: "cursor" | "checkpoint" | undefined =
    request.cursor !== undefined ? "cursor" : request.checkpoint !== undefined ? "checkpoint" : undefined;
  const suppliedRaw = request.cursor ?? request.checkpoint;
  let token: MissionSyncTokenPayload | undefined;
  if (suppliedKind !== undefined && suppliedRaw !== undefined) {
    token = verifyMissionSyncToken(store, context.missionId, viewer.deviceId, suppliedRaw, suppliedKind);
    if (!token) {
      return missionSyncResyncResponse(context.missionId, "invalid-cursor", context.withheldSubtasks, 0, visibilityGeneration);
    }
  }

  return store.read(db => {
    const { journalEpoch, journalFloorSeq } = readSyncMeta(db);
    const rawHeadChangeSeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE mission_id=?",
      context.missionId,
    )?.seq ?? 0;
    const missionHeadChangeSeq = Math.max(rawHeadChangeSeq, journalFloorSeq);
    const missionHeadEntrySeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(seq), 0) AS seq FROM entries WHERE mission_id=?",
      context.missionId,
    )?.seq ?? 0;

    if (token !== undefined) {
      if (token.filterDigest !== filterDigest) {
        return missionSyncResyncResponse(context.missionId, "invalid-cursor", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      if (token.policyDigest !== policyDigest || token.viewerRole !== viewer.role) {
        return missionSyncResyncResponse(context.missionId, "policy-changed", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      if (token.visibilityGeneration !== visibilityGeneration) {
        return missionSyncResyncResponse(context.missionId, "visibility-changed", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      if (token.journalEpoch !== journalEpoch) {
        return missionSyncResyncResponse(context.missionId, "retention-gap", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      const ttl = token.kind === "cursor" ? CURSOR_TTL_MS : CHECKPOINT_TTL_MS;
      if (nowMs - token.issuedAtMs > ttl) {
        return missionSyncResyncResponse(context.missionId, "retention-gap", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      const floorCheckSeq = token.phase === "delta" ? token.scannedChangeSeq : token.snapshotHeadChangeSeq;
      if (floorCheckSeq < journalFloorSeq) {
        return missionSyncResyncResponse(context.missionId, "retention-gap", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      if (token.snapshotHeadChangeSeq > missionHeadChangeSeq
        || token.scannedChangeSeq > missionHeadChangeSeq
        || token.snapshotHeadEntrySeq > missionHeadEntrySeq
        || token.scannedEntrySeq > missionHeadEntrySeq) {
        return missionSyncResyncResponse(context.missionId, "invalid-cursor", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
      const deletedAfterSeq = token.phase === "delta" ? token.scannedChangeSeq : token.snapshotHeadChangeSeq;
      const deletedSubteam = db.all<{ run_id: string }>(
        "SELECT run_id FROM entry_changes WHERE mission_id=? AND op='run-deleted' AND change_seq > ?",
        context.missionId,
        deletedAfterSeq,
      ).some(row => context.admittedByRun.has(row.run_id));
      if (deletedSubteam) {
        return missionSyncResyncResponse(context.missionId, "policy-changed", context.withheldSubtasks, missionHeadChangeSeq, visibilityGeneration);
      }
    }

    const kindsSet = normalized.kinds ? new Set<string>(normalized.kinds) : null;
    const statesSet = normalized.states ? new Set<string>(normalized.states) : null;
    const taskKey = normalized.taskId !== null ? db.index("task", normalized.taskId) : null;
    const subteams = matchingSubteams(context, normalized.subtaskId, normalized.repoProjectId);

    const sign = (payload: Omit<MissionSyncTokenPayload, "v" | "scope" | "missionId" | "journalEpoch" | "viewerDeviceId" | "viewerRole" | "filterDigest" | "policyDigest" | "visibilityGeneration" | "issuedAtMs">) =>
      store.signToken(SYNC_TOKEN_DOMAIN, {
        v: 1,
        scope: "mission",
        missionId: context.missionId,
        journalEpoch,
        viewerDeviceId: viewer.deviceId,
        viewerRole: viewer.role,
        filterDigest,
        policyDigest,
        visibilityGeneration,
        issuedAtMs: nowMs,
        ...payload,
      } satisfies MissionSyncTokenPayload);

    if (token === undefined || token.phase === "initial") {
      const snapshotHeadChangeSeq = token === undefined ? missionHeadChangeSeq : token.snapshotHeadChangeSeq;
      const snapshotHeadEntrySeq = token === undefined ? missionHeadEntrySeq : token.snapshotHeadEntrySeq;
      const startEntrySeq = token === undefined ? 0 : token.scannedEntrySeq;
      const resync: MissionEntrySyncResponse["resync"] = token === undefined
        ? { required: true, reason: "initial" }
        : { required: false };

      if (subteams.length === 0) {
        return {
          version: 1,
          missionId: context.missionId,
          headChangeSeq: snapshotHeadChangeSeq,
          visibilityGeneration,
          withheldSubtasks: [...context.withheldSubtasks],
          resync,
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

      const union = buildMissionVisibilityUnion(subteams);
      const rows = db.all<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE mission_id=? AND seq > ? AND seq <= ? AND (${union.sql}) ORDER BY seq ASC LIMIT ?`,
        context.missionId,
        startEntrySeq,
        snapshotHeadEntrySeq,
        ...union.params,
        scanRows,
      );
      const changes: MissionEntrySyncChange[] = [];
      let usedBytes = 0;
      let lastScanned = startEntrySeq;
      let stoppedEarly = false;
      for (const row of rows) {
        const admitted = context.admittedByRun.get(row.run_id);
        if (!admitted
          || !admitted.policy.rowVisible(visibilityRowOf(row))
          || !matchesMissionStatic(row, admitted, normalized, kindsSet, taskKey)
          || (statesSet !== null && !statesSet.has(row.state))) {
          lastScanned = row.seq;
          continue;
        }
        const change: MissionEntrySyncChange = {
          type: "upsert",
          entryId: row.entry_id,
          runId: row.run_id,
          changeSeq: snapshotHeadChangeSeq,
          head: missionHeadOf(db, row, context.missionId, admitted),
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
      return {
        version: 1,
        missionId: context.missionId,
        headChangeSeq: snapshotHeadChangeSeq,
        visibilityGeneration,
        withheldSubtasks: [...context.withheldSubtasks],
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

    const snapshotHeadChangeSeq = token.kind === "checkpoint" ? missionHeadChangeSeq : token.snapshotHeadChangeSeq;
    const startChangeSeq = token.scannedChangeSeq;
    if (startChangeSeq >= snapshotHeadChangeSeq) {
      return {
        version: 1,
        missionId: context.missionId,
        headChangeSeq: snapshotHeadChangeSeq,
        visibilityGeneration,
        withheldSubtasks: [...context.withheldSubtasks],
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

    const rows = db.all<MissionChangeRow>(
      "SELECT change_seq, run_id, entry_id, op FROM entry_changes WHERE mission_id=? AND change_seq > ? AND change_seq <= ? ORDER BY change_seq ASC LIMIT ?",
      context.missionId,
      startChangeSeq,
      snapshotHeadChangeSeq,
      scanRows,
    );
    const changes: MissionEntrySyncChange[] = [];
    const emitted = new Set<string>();
    let usedBytes = 0;
    let lastScanned = startChangeSeq;
    let stoppedEarly = false;
    for (const row of rows) {
      const admitted = context.admittedByRun.get(row.run_id);
      if (!admitted) {
        lastScanned = row.change_seq;
        continue;
      }
      if (row.op === "run-deleted") {
        return missionSyncResyncResponse(context.missionId, "policy-changed", context.withheldSubtasks, snapshotHeadChangeSeq, visibilityGeneration);
      }
      if (row.entry_id === null || emitted.has(row.entry_id)) {
        lastScanned = row.change_seq;
        continue;
      }
      const entryRow = db.get<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE mission_id=? AND run_id=? AND entry_id=?`,
        context.missionId,
        row.run_id,
        row.entry_id,
      );
      if (entryRow === undefined || !admitted.policy.rowVisible(visibilityRowOf(entryRow))) {
        lastScanned = row.change_seq;
        continue;
      }
      if (!matchesMissionStatic(entryRow, admitted, normalized, kindsSet, taskKey)) {
        lastScanned = row.change_seq;
        continue;
      }
      const change: MissionEntrySyncChange = statesSet === null || statesSet.has(entryRow.state)
        ? { type: "upsert", entryId: row.entry_id, runId: row.run_id, changeSeq: row.change_seq, head: missionHeadOf(db, entryRow, context.missionId, admitted) }
        : { type: "remove", entryId: row.entry_id, runId: row.run_id, changeSeq: row.change_seq };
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
      missionId: context.missionId,
      headChangeSeq: snapshotHeadChangeSeq,
      visibilityGeneration,
      withheldSubtasks: [...context.withheldSubtasks],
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

export function currentMissionEntriesInStore(
  store: EvidenceStore,
  context: MissionProjectionContext,
  request: MissionEntryCurrentRequest,
  options: Pick<SyncExecutionOptions, "responseBytes"> = {},
): MissionEntryCurrentResponse {
  const normalized = normalizeMissionFilter(request.filter);
  const maxBytes = options.responseBytes ?? SYNC_RESPONSE_BYTES;
  return store.read(db => {
    const { journalFloorSeq } = readSyncMeta(db);
    const rawHeadChangeSeq = db.get<{ seq: number }>(
      "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE mission_id=?",
      context.missionId,
    )?.seq ?? 0;
    const headChangeSeq = Math.max(rawHeadChangeSeq, journalFloorSeq);
    const kindsSet = normalized.kinds ? new Set<string>(normalized.kinds) : null;
    const statesSet = normalized.states ? new Set<string>(normalized.states) : null;
    const taskKey = normalized.taskId !== null ? db.index("task", normalized.taskId) : null;

    const results: MissionEntryCurrentItem[] = [];
    for (const entryId of request.entryIds) {
      const row = db.get<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE mission_id=? AND entry_id=?`,
        context.missionId,
        entryId,
      );
      const admitted = row ? context.admittedByRun.get(row.run_id) : undefined;
      if (row !== undefined
        && admitted !== undefined
        && admitted.policy.rowVisible(visibilityRowOf(row))
        && matchesMissionStatic(row, admitted, normalized, kindsSet, taskKey)
        && (statesSet === null || statesSet.has(row.state))) {
        results.push({ type: "upsert", entryId, head: missionHeadOf(db, row, context.missionId, admitted) });
      } else {
        results.push({ type: "remove", entryId });
      }
    }
    const response: MissionEntryCurrentResponse = {
      version: 1,
      missionId: context.missionId,
      headChangeSeq,
      visibilityGeneration: context.visibilityGeneration,
      withheldSubtasks: [...context.withheldSubtasks],
      results,
    };
    if (Buffer.byteLength(JSON.stringify(response), "utf8") > maxBytes) {
      throw new SyncLimitError();
    }
    return response;
  });
}
