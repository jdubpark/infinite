import { randomUUID } from "node:crypto";
import { privateSearchAuthors } from "../team-search-visibility.js";
import type { TeamMember, TeamRole, TeamRun } from "../team-types.js";
import { compareBeforeSink, type PersistedProvenanceState, type ProvenanceAuthorityView, type SinkCheckResult } from "../authority/provenance.js";
import { accumulateProvenance } from "../authority/egress-provenance.js";
import type { EffectGate } from "../authority/effect-gate.js";
import type { AuthorityLedger } from "../authority/ledger.js";
import { sha256Canonical } from "../authority/types.js";
import type { WorkChangeBus } from "../work-change-bus.js";
import { canonicalJson } from "./crypto.js";
import { ENTRY_KINDS, type EntryHead, type EntryKind, type HostEntry, type HostEntryKind } from "./entry-types.js";
import { ENTRY_NOTICE, addressedHeads, entryDigest, type EntryDigest } from "./entry-reads.js";
import { buildEntryVisibility, buildEntryVisibilityFromAuthors, type EntryVisibilityPolicy, type EntryVisibilityViewer } from "./entry-visibility.js";
import {
  HEAD_COLUMNS,
  currentRunEntriesInStore,
  headOf,
  syncRunInStore,
  verifyRunSyncToken,
  visibilityRowOf,
  type EntryCurrentRequest,
  type EntryCurrentResponse,
  type EntryRow,
  type EntrySyncRequest,
  type EntrySyncResponse,
  type RunSyncTokenPayload,
  type RunSyncViewer,
  type SyncExecutionOptions,
} from "./blackboard-sync.js";
import {
  currentMissionEntriesInStore,
  listMissionInStore,
  syncMissionInStore,
  verifyMissionSyncToken,
  type MissionEntryCurrentRequest,
  type MissionEntryCurrentResponse,
  type MissionEntryListQuery,
  type MissionEntryListResponse,
  type MissionEntrySyncRequest,
  type MissionEntrySyncResponse,
  type MissionProjectionContext,
  type MissionSyncTokenPayload,
} from "./blackboard-mission.js";
import {
  MEMBER_KIND_SQL,
  deleteBlackboardRunInTx,
  ingestMemberBatchInTx,
  insertHostEntryInTx,
  migrateBlackboardSchema,
  recordEntryChange,
  type MemberPostRecord,
  type MemberReadRecord,
  type PendingHostEntry,
} from "./blackboard-writes.js";
import { hostEntry, hostEntryId, hostEntrySources } from "./host-entries.js";
import { memberScopeOf } from "./member-entry.js";
import type { EvidenceStore } from "./store.js";
import { EvidenceError, type EvidenceModule, type EvidenceTx } from "./types.js";

export { MAX_DROPPED_TARGET_RECORDS, MAX_MEMBER_ENTRIES, MEMBER_COUNT_SQL, type MemberPostRecord, type MemberReadRecord } from "./blackboard-writes.js";

export const BLACKBOARD_MODULE = "blackboard";
export const BLACKBOARD_VERSION = 4;
export const BLACKBOARD_READ_VERSION = 2;
export const MAX_HOST_BODY_BYTES = 1024 * 1024;
export const MIRROR_BATCH = 64;
export const MIRROR_RETRY_MS = 60_000;
export const DEFAULT_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_QUERY_KINDS = 8;

export type BlackboardLiveWatermark = {
  readonly runId: string;
  readonly journalEpoch: string;
  readonly headChangeSeq: number;
  readonly visibilityGeneration: number;
  readonly deleted?: true;
};

export type EntryQuery = { kinds?: EntryKind[]; taskId?: string; since?: number; limit?: number };
export type EntryPage = { entries: EntryHead[]; cursor: number; more: boolean };
export type IngestOutcome = {
  result: "stored" | "unready" | "held" | "failed";
  stored: number;
  dropped: number;
  invalid: number;
  unresolvedSupersedes: number;
  kept?: ReadonlySet<number>;
};
export type LaunchSizes = { launchSeq: number | undefined; promptBytes: number; contextBytes: number; digestBytes?: number };
export type MemberContextUsage = {
  memberId: string;
  role: TeamRole;
  launchSeq: number;
  promptBytes: number;
  contextBytes: number;
  digestBytes: number;
  servedBytes: number;
  listCalls: number;
  getCalls: number;
};
export type BlackboardOptions = {
  now?: () => number;
  syncScanRows?: number;
  syncResponseBytes?: number;
  changeBus?: WorkChangeBus;
};

type Known = "stored" | "refused";
type MirrorResult = "done" | "more" | "held" | "failed" | "invalid" | "unready";
type ScopeRow = {
  member_id: string;
  role: string;
  launch_seq: number;
  prompt_bytes: number;
  context_bytes: number;
  digest_bytes: number;
  served_bytes: number;
  list_calls: number;
  get_calls: number;
};

const DEFAULT_PAIRED_VIEWER: EntryVisibilityViewer = { kind: "paired-client", role: "viewer" };

function resolveRunPolicy(
  runOrId: TeamRun | string,
  viewer: EntryVisibilityViewer,
): { runId: string; policy: EntryVisibilityPolicy } {
  if (typeof runOrId === "string") {
    return { runId: runOrId, policy: buildEntryVisibilityFromAuthors([], viewer) };
  }
  return { runId: runOrId.id, policy: buildEntryVisibility(runOrId, viewer) };
}

export class Blackboard {
  private readonly store: EvidenceStore;
  private readonly now: () => number;
  private readonly syncOptions: SyncExecutionOptions;
  private readonly journalEpoch = randomUUID();
  private readonly deletedRuns = new Set<string>();
  private readonly lastVisibilityKeys = new Map<string, string>();
  private changeBus?: WorkChangeBus;
  private readonly known = new Map<string, Map<string, Known>>();
  private readonly failedAt = new Map<string, number>();
  private readonly unreadAt = new Map<string, number>();
  private retryFailedAt: number | undefined;
  private readonly warned = new Set<HostEntryKind>();
  private refused = 0;
  private dropped = 0;
  private invalid = 0;

  constructor(store: EvidenceStore, options: BlackboardOptions = {}) {
    if (Object.hasOwn(store.status().modules, BLACKBOARD_MODULE)) {
      throw new TypeError("An evidence store has one blackboard.");
    }
    this.store = store;
    this.now = options.now ?? (() => Date.now());
    this.syncOptions = {
      ...(options.syncScanRows === undefined ? {} : { scanRows: options.syncScanRows }),
      ...(options.syncResponseBytes === undefined ? {} : { responseBytes: options.syncResponseBytes }),
    };
    this.changeBus = options.changeBus;
    store.register(this.storageModule());
  }

  useChangeBus(bus: WorkChangeBus): void {
    this.changeBus = bus;
  }

  liveWatermark(runId: string, visibilityGeneration = 0): BlackboardLiveWatermark {
    if (this.deletedRuns.has(runId)) {
      return { runId, journalEpoch: this.journalEpoch, headChangeSeq: 0, visibilityGeneration, deleted: true };
    }
    if (!this.ready()) {
      return { runId, journalEpoch: this.journalEpoch, headChangeSeq: 0, visibilityGeneration };
    }
    try {
      const state = this.store.read(db => {
        const entrySeq = db.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM entries WHERE run_id=?", runId)?.seq ?? 0;
        const mark = db.get<{ change_seq: number; reset_seq: number }>(
          "SELECT change_seq, reset_seq FROM blackboard_watermarks WHERE run_id=?",
          runId,
        );
        return {
          headChangeSeq: Math.max(entrySeq, mark?.change_seq ?? 0),
          resetSeq: mark?.reset_seq ?? 0,
        };
      });
      return {
        runId,
        journalEpoch: this.journalEpoch,
        headChangeSeq: state.headChangeSeq,
        visibilityGeneration: visibilityGeneration + state.resetSeq,
      };
    } catch {
      return { runId, journalEpoch: this.journalEpoch, headChangeSeq: 0, visibilityGeneration };
    }
  }

  noteVisibilityChange(runId: string, missionId?: string): void {
    if (!this.ready()) return;
    let changeSeq: number | undefined;
    const written = this.store.tryWrite(tx => {
      changeSeq = advanceWatermark(tx, runId, true);
    });
    if (written) {
      this.changeBus?.publish({
        kind: "blackboard",
        runId,
        ...(missionId ? { missionId } : {}),
        ...(changeSeq === undefined ? {} : { changeSeq }),
      });
    }
  }

  mirror(run: TeamRun): boolean {
    try {
      this.unreadAt.delete(run.id);
      return this.mirrorRun(run) === "done";
    } catch {
      return false;
    }
  }

  retry(run: TeamRun): "done" | "more" | "failed" {
    try {
      const result = this.mirrorRun(run);
      if (result === "done" || result === "invalid") return "done";
      if (result !== "failed") return "more";
    } catch {
    }
    this.retryFailedAt = this.now();
    return "failed";
  }

  retryable(): boolean {
    try {
      return this.ready() && !this.recent(this.retryFailedAt, this.now());
    } catch {
      return false;
    }
  }

  held(runId: string): boolean {
    try {
      return this.recent(this.failedAt.get(runId), this.now());
    } catch {
      return false;
    }
  }

  noteUnread(runId: string): void {
    try {
      this.unreadAt.set(runId, this.now());
    } catch {
    }
  }

  unread(runId: string): boolean {
    try {
      const at = this.unreadAt.get(runId);
      if (at === undefined) return false;
      if (this.recent(at, this.now())) return true;
      this.unreadAt.delete(runId);
      return false;
    } catch {
      return false;
    }
  }

  launchMark(runId: string): number | undefined {
    try {
      if (!this.ready()) return undefined;
      return this.store.read(db => db.get<{ seq: number }>(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM entries WHERE run_id=?",
        runId,
      )?.seq ?? 0);
    } catch {
      return undefined;
    }
  }

  recordLaunch(run: TeamRun, member: TeamMember, sizes: LaunchSizes, scoutPaths?: string[]): boolean {
    try {
      const launchSeq = sizes.launchSeq;
      if (!this.ready() || !isRunShape(run) || launchSeq === undefined) return false;
      const digestBytes = sizes.digestBytes ?? 0;
      if (![launchSeq, sizes.promptBytes, sizes.contextBytes, digestBytes].every(value => Number.isSafeInteger(value) && value >= 0)) {
        return false;
      }
      const time = this.now();
      if (this.recent(this.failedAt.get(run.id), time)) return false;
      const planned = memberScopeOf(run, member, launchSeq, scoutPaths);
      const scope = {
        ...(planned.taskId === undefined ? {} : { taskId: planned.taskId }),
        paths: planned.paths,
        ...(planned.dependsOn.length > 0 ? { dependsOn: planned.dependsOn } : {}),
      };
      const written = this.store.tryWrite(tx => {
        tx.run(
          "INSERT INTO member_scopes (member_id, run_id, mission_id, role, launch_seq, prompt_bytes, context_bytes, "
          + "digest_bytes, encrypted_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
          + "ON CONFLICT(member_id) DO UPDATE SET launch_seq=excluded.launch_seq, prompt_bytes=excluded.prompt_bytes, "
          + "context_bytes=excluded.context_bytes, digest_bytes=excluded.digest_bytes, encrypted_scope=excluded.encrypted_scope",
          member.memberId,
          run.id,
          run.missionId ?? null,
          member.role,
          launchSeq,
          sizes.promptBytes,
          sizes.contextBytes,
          digestBytes,
          tx.seal("member_scopes", member.memberId, scope),
        );
      });
      if (!written) this.failedAt.set(run.id, time);
      return written;
    } catch {
      return false;
    }
  }

  available(): boolean {
    try {
      return this.ready();
    } catch {
      return false;
    }
  }

  ingest(
    run: TeamRun,
    member: TeamMember,
    posts: readonly MemberPostRecord[],
    reads: readonly MemberReadRecord[],
    refusedIds: readonly string[] = [],
  ): IngestOutcome {
    const failed: IngestOutcome = { result: "failed", stored: 0, dropped: 0, invalid: 0, unresolvedSupersedes: 0 };
    try {
      if (!this.ready() || !isRunShape(run)) return { ...failed, result: "unready" };
      const time = this.now();
      if (this.recent(this.failedAt.get(run.id), time)) return { ...failed, result: "held" };
      if (posts.length === 0 && reads.length === 0 && refusedIds.length === 0) {
        return { ...failed, result: "stored", kept: new Set<number>() };
      }
      const nowIso = new Date(time).toISOString();
      const orderedPosts = [...posts].sort((a, b) => a.seq - b.seq);
      const counts = { stored: 0, dropped: 0, invalid: 0, unresolvedSupersedes: 0 };
      const kept = new Set<number>();
      let changeSeq: number | undefined;
      const written = this.store.tryWrite(tx => {
        const res = ingestMemberBatchInTx(tx, run, member, orderedPosts, reads, refusedIds, nowIso, counts, kept);
        if (res.insertedNew > 0) changeSeq = advanceWatermark(tx, run.id, res.superseded);
      });
      if (!written) {
        this.failedAt.set(run.id, time);
        return failed;
      }
      this.failedAt.delete(run.id);
      this.dropped += counts.dropped;
      this.invalid += counts.invalid;
      if (counts.stored > 0) {
        this.changeBus?.publish({
          kind: "blackboard",
          runId: run.id,
          ...(run.missionId ? { missionId: run.missionId } : {}),
          ...(changeSeq === undefined ? {} : { changeSeq }),
        });
      }
      return { result: "stored", ...counts, kept };
    } catch {
      return failed;
    }
  }

  activeEntryIds(run: TeamRun | string, revision?: number, viewer: EntryVisibilityViewer = { kind: "feed-projector" }): string[] {
    this.requireReady();
    const { runId, policy } = resolveRunPolicy(run, viewer);
    const filter = policy.sqlFilter();
    const revSql = revision === undefined ? "" : " AND revision=?";
    const revParams = revision === undefined ? [] : [revision];
    return this.store.read(db => db.all<{
      entry_id: string;
      scope: string;
      state: string;
      kind: string;
      revision: number;
      author_member_id: string | null;
    }>(
      `SELECT entry_id, scope, state, kind, revision, author_member_id FROM entries WHERE run_id=?${revSql} AND state='active' AND scope='run'${filter.sql}`,
      runId,
      ...revParams,
      ...filter.params,
    ).filter(row => policy.rowVisible(visibilityRowOf(row))).map(row => row.entry_id));
  }

  allEntryIds(run: TeamRun | string): string[] {
    this.requireReady();
    const runId = typeof run === "string" ? run : run.id;
    return this.store.read(db =>
      db.all<{ entry_id: string }>("SELECT entry_id FROM entries WHERE run_id=? AND scope='run'", runId)
        .map(row => row.entry_id),
    );
  }

  hasUnresolvedSupersedes(runId: string): boolean {
    try {
      if (!this.ready()) return false;
      return this.store.read(db => db.get<{ present: number }>(
        "SELECT 1 AS present FROM entry_unresolved_supersedes WHERE run_id=? LIMIT 1",
        runId,
      ) !== undefined);
    } catch {
      return false;
    }
  }

  withdraw(runId: string, entryId: string, onTx?: (tx: EvidenceTx, state: "withdrawn" | "unchanged" | undefined) => void): "withdrawn" | "unchanged" | undefined {
    this.requireReady();
    const nowIso = new Date(this.now()).toISOString();
    const outcome: { value: "withdrawn" | "unchanged" | undefined; changeSeq?: number } = { value: undefined };
    const written = this.store.tryWrite(tx => {
      const row = tx.get<{ state: string; mission_id: string | null }>(
        "SELECT state, mission_id FROM entries WHERE run_id=? AND entry_id=?",
        runId,
        entryId,
      );
      if (row === undefined) {
        onTx?.(tx, undefined);
        return;
      }
      if (row.state === "withdrawn") {
        outcome.value = "unchanged";
        onTx?.(tx, "unchanged");
        return;
      }
      const updated = tx.run(
        "UPDATE entries SET state='withdrawn' WHERE run_id=? AND entry_id=? AND state!='withdrawn'",
        runId,
        entryId,
      );
      if (updated.changes === 1) {
        recordEntryChange(tx, { runId, missionId: row.mission_id, entryId, op: "withdraw", at: nowIso });
        outcome.changeSeq = advanceWatermark(tx, runId, true);
        outcome.value = "withdrawn";
        onTx?.(tx, "withdrawn");
      } else {
        outcome.value = "unchanged";
        onTx?.(tx, "unchanged");
      }
    });
    if (!written) throw new EvidenceError("unavailable", "The blackboard is unavailable.");
    if (outcome.value === "withdrawn") {
      this.changeBus?.publish({
        kind: "blackboard",
        runId,
        ...(outcome.changeSeq === undefined ? {} : { changeSeq: outcome.changeSeq }),
      });
    }
    return outcome.value;
  }

  pruneTombstones(maxAgeMs: number = DEFAULT_TOMBSTONE_RETENTION_MS): number {
    try {
      if (!this.ready()) return 0;
      const cutoffIso = new Date(this.now() - maxAgeMs).toISOString();
      let pruned = 0;
      const written = this.store.tryWrite(tx => {
        pruned = 0;
        const maxSeq = tx.get<{ max_seq: number | null }>(
          "SELECT MAX(change_seq) AS max_seq FROM entry_changes WHERE op='run-deleted' AND at < ?",
          cutoffIso,
        )?.max_seq ?? null;
        if (maxSeq === null) return;
        const deleted = tx.run(
          "DELETE FROM entry_changes WHERE op='run-deleted' AND change_seq <= ? AND at < ?",
          maxSeq,
          cutoffIso,
        );
        pruned = deleted.changes;
        tx.run(
          "UPDATE blackboard_sync_meta SET value = CAST(MAX(CAST(value AS INTEGER), ?) AS TEXT) WHERE key = 'journal_floor_seq'",
          maxSeq,
        );
      });
      return written ? pruned : 0;
    } catch {
      return 0;
    }
  }

  list(run: TeamRun | string, query: EntryQuery = {}, viewer: EntryVisibilityViewer = DEFAULT_PAIRED_VIEWER): EntryPage {
    this.requireReady();
    const limit = clampLimit(query.limit);
    const since = query.since ?? 0;
    if (!Number.isSafeInteger(since) || since < 0) throw new TypeError("An entry cursor must be a non-negative integer.");
    const kinds = query.kinds ?? [];
    if (!Array.isArray(kinds) || kinds.length > MAX_QUERY_KINDS || !kinds.every(isEntryKind)) {
      throw new TypeError(`An entry query takes at most ${MAX_QUERY_KINDS} known kinds.`);
    }
    const { runId, policy } = resolveRunPolicy(run, viewer);
    const filter = policy.sqlFilter();
    return this.store.read(db => {
      const where = ["run_id=?", "seq > ?"];
      const params: (string | number)[] = [runId, since];
      if (kinds.length > 0) {
        where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
        params.push(...kinds);
      }
      if (query.taskId !== undefined) {
        where.push("task_key=?");
        params.push(db.index("task", query.taskId));
      }
      const rows = db.all<EntryRow>(
        `SELECT ${HEAD_COLUMNS} FROM entries WHERE ${where.join(" AND ")}${filter.sql} ORDER BY seq LIMIT ?`,
        ...params,
        ...filter.params,
        limit + 1,
      ).filter(row => policy.rowVisible(visibilityRowOf(row)));
      const page = rows.slice(0, limit);
      return {
        entries: page.map(row => headOf(db, row)),
        cursor: page.length > 0 ? page[page.length - 1]!.seq : since,
        more: rows.length > limit,
      };
    });
  }

  listForCrossProjectSink(
    runId: string,
    sourceProjectId: string,
    targetProjectId: string,
    authority: ProvenanceAuthorityView & { ledger?: AuthorityLedger; effectGate?: EffectGate },
    query: EntryQuery = {},
    options: { upstreamStates?: ReadonlyArray<PersistedProvenanceState | undefined>; requireRecordedProvenance?: boolean } = {},
  ): { ok: true; page: EntryPage } | { ok: false; resync: true; reason: "visibility-changed"; check: Extract<SinkCheckResult, { ok: false }> } {
    const requireRecorded = options.requireRecordedProvenance !== false;
    const ledgerState = authority.ledger?.ready()
      ? authority.ledger.readProvenanceState("team-run", runId)
      : undefined;
    const upstreamList: Array<PersistedProvenanceState | undefined> = [...(options.upstreamStates ?? [])];
    if (ledgerState) upstreamList.push(ledgerState);
    else if (requireRecorded && upstreamList.length === 0) upstreamList.push(undefined);
    const flow = accumulateProvenance(upstreamList, {
      treatMissingAsUnknown: requireRecorded,
    });
    const page = this.list(runId, query);
    const enrollment = authority.resolveScope({ kind: "enrollment", scopeId: sourceProjectId });
    const enrollmentGen = enrollment.ok && enrollment.record.active ? enrollment.record.generation : 0;
    const capturedAt = authority.nowIso();
    for (const entry of page.entries) {
      flow.observe({
        sourceKind: "blackboard-entry",
        projectId: sourceProjectId,
        enrollmentGen,
        contextGen: 0,
        contentDigest: sha256Canonical({ entryId: entry.entryId, seq: entry.seq, summary: entry.summary }),
        sourceRef: entry.entryId,
        capturedAt,
      });
    }
    const extraScopes = sourceProjectId === targetProjectId
      ? [{ kind: "enrollment" as const, scopeId: sourceProjectId }]
      : [
          { kind: "enrollment" as const, scopeId: sourceProjectId },
          { kind: "enrollment" as const, scopeId: targetProjectId },
          { kind: "context-link" as const, scopeId: `${sourceProjectId}->${targetProjectId}` },
        ];
    let snap;
    try {
      snap = flow.snapshot(authority, extraScopes);
    } catch {
      return {
        ok: false,
        resync: true,
        reason: "visibility-changed",
        check: {
          ok: false,
          code: "destination-widens-audience",
          retryable: false,
          reason: `Cross-project Blackboard read from ${sourceProjectId} to ${targetProjectId} is not authorized.`,
        },
      };
    }
    let permit;
    if (authority.effectGate) {
      const acquired = authority.effectGate.tryAcquireEffectSync(
        snap.capturedStamp,
        (stamp, opts) => authority.verifyStamp(stamp, opts),
      );
      if (!acquired.ok) {
        return {
          ok: false,
          resync: true,
          reason: "visibility-changed",
          check: {
            ok: false,
            code: acquired.code === "authority-unavailable" || acquired.code === "authority-draining"
              ? "authority-unavailable"
              : acquired.code === "halt-active" ? "halt-active" : "enrollment-retired",
            retryable: acquired.retryable,
            reason: acquired.reason,
          },
        };
      }
      permit = acquired.permit;
    }
    try {
      const verdict = compareBeforeSink(
        flow,
        snap,
        { kind: "blackboard-cross-project", targetProjectId, automatic: true },
        authority,
      );
      if (!verdict.ok) {
        return { ok: false, resync: true, reason: "visibility-changed", check: verdict };
      }
      return { ok: true, page };
    } finally {
      permit?.release();
    }
  }

  count(
    run: TeamRun | string,
    query: Omit<EntryQuery, "since" | "limit"> = {},
    viewer: EntryVisibilityViewer = DEFAULT_PAIRED_VIEWER,
  ): number {
    this.requireReady();
    const kinds = query.kinds ?? [];
    if (!Array.isArray(kinds) || kinds.length > MAX_QUERY_KINDS || !kinds.every(isEntryKind)) {
      throw new TypeError(`An entry query takes at most ${MAX_QUERY_KINDS} known kinds.`);
    }
    const { runId, policy } = resolveRunPolicy(run, viewer);
    const filter = policy.sqlFilter();
    return this.store.read(db => {
      const where = ["run_id=?"];
      const params: (string | number)[] = [runId];
      if (kinds.length > 0) {
        where.push(`kind IN (${kinds.map(() => "?").join(", ")})`);
        params.push(...kinds);
      }
      if (query.taskId !== undefined) {
        where.push("task_key=?");
        params.push(db.index("task", query.taskId));
      }
      return db.get<{ n: number }>(
        `SELECT count(*) AS n FROM entries WHERE ${where.join(" AND ")}${filter.sql}`,
        ...params,
        ...filter.params,
      )?.n ?? 0;
    });
  }

  get(
    run: TeamRun | string,
    entryId: string,
    viewer: EntryVisibilityViewer = DEFAULT_PAIRED_VIEWER,
  ): { head: EntryHead; body: unknown } | undefined {
    this.requireReady();
    const { runId, policy } = resolveRunPolicy(run, viewer);
    const filter = policy.sqlFilter();
    return this.store.read(db => {
      const row = db.get<EntryRow & { encrypted_body: string | null }>(
        `SELECT ${HEAD_COLUMNS}, encrypted_body FROM entries WHERE run_id=? AND entry_id=?${filter.sql}`,
        runId,
        entryId,
        ...filter.params,
      );
      if (row === undefined || row.encrypted_body === null) return undefined;
      if (!policy.rowVisible(visibilityRowOf(row))) return undefined;
      return { head: headOf(db, row), body: db.open("entries", `${entryId}:body`, row.encrypted_body) };
    });
  }

  verifyRunToken(
    runId: string,
    viewerDeviceId: string,
    token: string,
    expectedKind: "cursor" | "checkpoint",
  ): RunSyncTokenPayload | undefined {
    this.requireReady();
    return verifyRunSyncToken(this.store, runId, viewerDeviceId, token, expectedKind);
  }

  syncRun(
    run: TeamRun,
    request: EntrySyncRequest,
    viewer: RunSyncViewer,
    options?: SyncExecutionOptions,
  ): EntrySyncResponse {
    this.requireReady();
    return syncRunInStore(this.store, run, request, viewer, this.now(), { ...this.syncOptions, ...options });
  }

  currentRunEntries(
    run: TeamRun,
    request: EntryCurrentRequest,
    viewer: RunSyncViewer,
    options?: Pick<SyncExecutionOptions, "responseBytes">,
  ): EntryCurrentResponse {
    this.requireReady();
    return currentRunEntriesInStore(this.store, run, request, viewer, { ...this.syncOptions, ...options });
  }

  verifyMissionToken(
    missionId: string,
    viewerDeviceId: string,
    token: string,
    expectedKind: "cursor" | "checkpoint",
  ): MissionSyncTokenPayload | undefined {
    this.requireReady();
    return verifyMissionSyncToken(this.store, missionId, viewerDeviceId, token, expectedKind);
  }

  listMission(context: MissionProjectionContext, query: MissionEntryListQuery = {}): MissionEntryListResponse {
    this.requireReady();
    return listMissionInStore(this.store, context, query);
  }

  syncMission(
    context: MissionProjectionContext,
    request: MissionEntrySyncRequest,
    viewer: { deviceId: string; role: "owner" | "controller" | "viewer" },
    options?: SyncExecutionOptions,
  ): MissionEntrySyncResponse {
    this.requireReady();
    return syncMissionInStore(this.store, context, request, viewer, this.now(), { ...this.syncOptions, ...options });
  }

  currentMissionEntries(
    context: MissionProjectionContext,
    request: MissionEntryCurrentRequest,
    options?: Pick<SyncExecutionOptions, "responseBytes">,
  ): MissionEntryCurrentResponse {
    this.requireReady();
    return currentMissionEntriesInStore(this.store, context, request, { ...this.syncOptions, ...options });
  }

  contextUsage(runId: string): MemberContextUsage[] {
    this.requireReady();
    return this.store.read(db => db.all<ScopeRow>(
      "SELECT member_id, role, launch_seq, prompt_bytes, context_bytes, digest_bytes, served_bytes, list_calls, get_calls "
      + "FROM member_scopes WHERE run_id=? ORDER BY rowid",
      runId,
    ).map(row => ({
      memberId: row.member_id,
      role: row.role as TeamRole,
      launchSeq: row.launch_seq,
      promptBytes: row.prompt_bytes,
      contextBytes: row.context_bytes,
      digestBytes: row.digest_bytes,
      servedBytes: row.served_bytes,
      listCalls: row.list_calls,
      getCalls: row.get_calls,
    })));
  }

  memberDigest(run: TeamRun, member: TeamMember, launchSeq: number | undefined, scoutPaths?: string[]): EntryDigest | undefined {
    try {
      if (member.entryTools !== true) return undefined;
      if (launchSeq === undefined || !this.ready()) return { notice: ENTRY_NOTICE, state: "unavailable" };
      const scope = memberScopeOf(run, member, launchSeq, scoutPaths);
      const policy = buildEntryVisibility(run, { kind: "member", memberId: member.memberId });
      return this.store.read(db => entryDigest(addressedHeads(db, scope, policy), launchSeq));
    } catch {
      return { notice: ENTRY_NOTICE, state: "unavailable" };
    }
  }

  private mirrorRun(run: TeamRun): MirrorResult {
    if (!this.ready()) return "unready";
    if (!isRunShape(run)) return "invalid";
    const runId = run.id;
    const time = this.now();
    if (this.recent(this.failedAt.get(runId), time)) return "held";

    let known = this.known.get(runId);
    if (known === undefined) {
      known = new Map(this.storedEntryIds(runId).map(id => [id, "stored" as const]));
      this.known.set(runId, known);
    }

    const visKey = privateSearchAuthors(run).map(a => `${a.memberId}:${a.revision ?? "*"}`).sort().join(",");
    const prevVisKey = this.lastVisibilityKeys.get(runId);
    if (prevVisKey !== undefined && prevVisKey !== visKey) {
      this.noteVisibilityChange(runId, run.missionId);
    }
    this.lastVisibilityKeys.set(runId, visKey);

    const at = new Date(time).toISOString();
    const pending: PendingHostEntry[] = [];
    let builds = 0;
    for (const source of hostEntrySources(run)) {
      const kind = kindOf(source);
      const id = hostEntryId(runId, kind, source);
      if (known.get(id) !== undefined) continue;
      if (builds >= MIRROR_BATCH) continue;
      builds += 1;
      const built = this.build(run, source, at, kind);
      if (built === undefined) known.set(id, "refused");
      else pending.push({ id, ...built });
    }

    if (pending.length > 0) {
      let changeSeq: number | undefined;
      const written = this.store.tryWrite(tx => {
        for (const item of pending) insertHostEntryInTx(tx, item, at);
        changeSeq = advanceWatermark(tx, runId, false);
      });
      if (!written) {
        this.failedAt.set(runId, time);
        return "failed";
      }
      this.failedAt.delete(runId);
      for (const item of pending) known.set(item.id, "stored");
      this.changeBus?.publish({
        kind: "blackboard",
        runId,
        ...(run.missionId ? { missionId: run.missionId } : {}),
        ...(changeSeq === undefined ? {} : { changeSeq }),
      });
    }

    return hostEntrySources(run).every(source => known.get(hostEntryId(runId, kindOf(source), source)) !== undefined) ? "done" : "more";
  }

  private recent(failedAt: number | undefined, time: number): boolean {
    return failedAt !== undefined && time >= failedAt && time - failedAt < MIRROR_RETRY_MS;
  }

  private build(run: TeamRun, source: string, at: string, kind: HostEntryKind): { entry: HostEntry; json: string } | undefined {
    let entry: HostEntry | undefined;
    let json: string;
    try {
      entry = hostEntry(run, source, at);
      if (entry === undefined) {
        this.refuse(kind, "unserializable");
        return undefined;
      }
      json = canonicalJson(entry.body);
    } catch {
      this.refuse(kind, "unserializable");
      return undefined;
    }
    if (Buffer.byteLength(json, "utf8") > MAX_HOST_BODY_BYTES) {
      this.refuse(kind, "oversized");
      return undefined;
    }
    return { entry, json };
  }

  private refuse(kind: HostEntryKind, reason: "oversized" | "unserializable"): void {
    this.refused += 1;
    if (this.warned.has(kind)) return;
    this.warned.add(kind);
    console.warn(`Blackboard refused an ${reason} ${kind} entry.`);
  }

  private storedEntryIds(runId: string): string[] {
    return this.store.read(db => db.all<{ entry_id: string }>(
      "SELECT entry_id FROM entries WHERE run_id=?",
      runId,
    ).map(row => row.entry_id));
  }

  private ready(): boolean {
    const status = this.store.status();
    return status.state === "ready" && status.modules[BLACKBOARD_MODULE] === "ready";
  }

  private requireReady(): void {
    if (!this.ready()) throw new EvidenceError("unavailable", "The blackboard is unavailable.");
  }

  private storageModule(): EvidenceModule {
    return {
      name: BLACKBOARD_MODULE,
      version: BLACKBOARD_VERSION,
      readVersion: BLACKBOARD_READ_VERSION,
      migrate: (tx, from) => migrateBlackboardSchema(tx, from),
      deleteRun: (tx, runId) => {
        deleteBlackboardRunInTx(tx, runId, new Date(this.now()).toISOString());
        const finalize = () => {
          this.known.delete(runId);
          this.failedAt.delete(runId);
          this.unreadAt.delete(runId);
          this.lastVisibilityKeys.delete(runId);
          this.deletedRuns.add(runId);
          this.changeBus?.publish({ kind: "blackboard", runId });
        };
        if (tx.afterCommit) tx.afterCommit(finalize);
        else finalize();
      },
      runIds: db => db.all<{ run_id: string }>(
        "SELECT run_id FROM entries UNION SELECT run_id FROM member_scopes UNION SELECT run_id FROM blackboard_watermarks",
      ).map(row => row.run_id),
      counts: db => ({
        entries: db.get<{ n: number }>("SELECT count(*) AS n FROM entries")?.n ?? 0,
        scopes: db.get<{ n: number }>("SELECT count(*) AS n FROM member_scopes")?.n ?? 0,
        memberEntries: db.get<{ n: number }>(`SELECT count(*) AS n FROM entries WHERE kind IN (${MEMBER_KIND_SQL})`)?.n ?? 0,
        refused: this.refused,
        dropped: this.dropped,
        invalid: this.invalid,
        changes: db.get<{ n: number }>("SELECT count(*) AS n FROM entry_changes")?.n ?? 0,
        tombstones: db.get<{ n: number }>("SELECT count(*) AS n FROM entry_changes WHERE op='run-deleted'")?.n ?? 0,
        unresolvedSupersedes: db.get<{ n: number }>("SELECT count(*) AS n FROM entry_unresolved_supersedes")?.n ?? 0,
      }),
    };
  }
}

function kindOf(source: string): HostEntryKind {
  const prefix = source.slice(0, source.indexOf(":"));
  if (prefix === "steering" || prefix === "answer") return "direction";
  return prefix as HostEntryKind;
}

function advanceWatermark(tx: EvidenceTx, runId: string, reset: boolean): number {
  const entrySeq = tx.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM entries WHERE run_id=?", runId)?.seq ?? 0;
  const existing = tx.get<{ change_seq: number; reset_seq: number }>(
    "SELECT change_seq, reset_seq FROM blackboard_watermarks WHERE run_id=?",
    runId,
  );
  const nextChange = Math.max((existing?.change_seq ?? 0) + 1, entrySeq);
  const nextReset = (existing?.reset_seq ?? 0) + (reset ? 1 : 0);
  tx.run(
    "INSERT INTO blackboard_watermarks (run_id, change_seq, reset_seq) VALUES (?, ?, ?) "
    + "ON CONFLICT(run_id) DO UPDATE SET change_seq=excluded.change_seq, reset_seq=excluded.reset_seq",
    runId,
    nextChange,
    nextReset,
  );
  return nextChange;
}
function isRunShape(run: TeamRun): boolean {
  return typeof run === "object" && run !== null && typeof run.id === "string" && run.id.length > 0
    && Array.isArray(run.members) && Array.isArray(run.checks) && Array.isArray(run.steering)
    && Array.isArray(run.decisions) && Array.isArray(run.tasks);
}

function isEntryKind(value: unknown): value is EntryKind {
  return typeof value === "string" && (ENTRY_KINDS as readonly string[]).includes(value);
}

function clampLimit(limit: number | undefined): number {
  const value = limit ?? DEFAULT_LIMIT;
  if (typeof value !== "number" || Number.isNaN(value)) return 1;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(value)));
}
