import { randomUUID } from "node:crypto";
import type { TeamMember, TeamRun } from "../team-types.js";
import { canonicalJson } from "./crypto.js";
import { ADDRESSED_KIND_SQL, MEMBER_ENTRY_KINDS, type EntryAuthorRole, type HostEntry } from "./entry-types.js";
import { buildEntryVisibility } from "./entry-visibility.js";
import { memberEntryId, postAllowed, type MemberEntryEnvelope, type MemberEntryPost } from "./member-entry.js";
import type { EvidenceTx } from "./types.js";

export const MAX_MEMBER_ENTRIES = 400;
export const MAX_DROPPED_TARGET_RECORDS = 512;

export const MEMBER_KIND_SQL = MEMBER_ENTRY_KINDS.map(kind => `'${kind}'`).join(", ");
export const MEMBER_COUNT_SQL = `SELECT count(*) AS n FROM entries WHERE run_id=? AND kind IN (${MEMBER_KIND_SQL})`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MemberPostRecord = { seq: number; at: string; envelope: Extract<MemberEntryEnvelope, { op: "post" }> };
export type MemberReadRecord = { seq: number; op: "list" | "get"; servedBytes: number };
export type PendingHostEntry = { id: string; entry: HostEntry; json: string };
type SealedHead = { taskId?: string; authorRole?: EntryAuthorRole | "mission-coordinator"; headCommit?: string; paths: string[]; summary: string };
type SupersedeRow = { entry_id: string; mission_id: string | null };

export const SCHEMA = [
  "CREATE TABLE entries ("
  + "seq INTEGER PRIMARY KEY AUTOINCREMENT, "
  + "entry_id TEXT NOT NULL UNIQUE, "
  + "scope TEXT NOT NULL, "
  + "run_id TEXT NOT NULL, "
  + "mission_id TEXT, "
  + "revision INTEGER NOT NULL, "
  + "at TEXT NOT NULL, "
  + "kind TEXT NOT NULL, "
  + "author TEXT NOT NULL, "
  + "authority TEXT NOT NULL, "
  + "author_member_id TEXT, "
  + "task_key TEXT, "
  + "state TEXT NOT NULL DEFAULT 'active', "
  + "body_bytes INTEGER NOT NULL, "
  + "encrypted_head TEXT NOT NULL, "
  + "encrypted_body TEXT)",
  "CREATE INDEX entries_by_run ON entries (run_id, seq)",
  "CREATE INDEX entries_by_task ON entries (run_id, task_key, seq)",
  "CREATE INDEX entries_by_mission ON entries (mission_id, seq) WHERE mission_id IS NOT NULL",
  "CREATE TABLE member_scopes ("
  + "member_id TEXT PRIMARY KEY, "
  + "run_id TEXT NOT NULL, "
  + "mission_id TEXT, "
  + "role TEXT NOT NULL, "
  + "launch_seq INTEGER NOT NULL, "
  + "prompt_bytes INTEGER NOT NULL, "
  + "context_bytes INTEGER NOT NULL, "
  + "digest_bytes INTEGER NOT NULL, "
  + "served_bytes INTEGER NOT NULL DEFAULT 0, "
  + "list_calls INTEGER NOT NULL DEFAULT 0, "
  + "get_calls INTEGER NOT NULL DEFAULT 0, "
  + "encrypted_scope TEXT NOT NULL)",
  "CREATE INDEX member_scopes_by_run ON member_scopes (run_id)",
];

export const SCHEMA_V2 = [
  "ALTER TABLE entries ADD COLUMN supersedes TEXT",
  "CREATE INDEX entries_by_supersedes ON entries (supersedes) WHERE supersedes IS NOT NULL",
  "ALTER TABLE member_scopes ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0",
  `CREATE INDEX entries_member_kinds ON entries (run_id) WHERE kind IN (${MEMBER_KIND_SQL})`,
  `CREATE INDEX entries_active_by_run ON entries (run_id, seq) WHERE scope='run' AND state='active' AND kind IN (${ADDRESSED_KIND_SQL})`,
];

export const SCHEMA_V3 = [
  "CREATE TABLE entry_changes ("
  + "change_seq INTEGER PRIMARY KEY AUTOINCREMENT, "
  + "run_id TEXT NOT NULL, "
  + "mission_id TEXT, "
  + "entry_id TEXT, "
  + "op TEXT NOT NULL CHECK (op IN ('insert', 'withdraw', 'supersede', 'run-deleted')), "
  + "at TEXT NOT NULL)",
  "CREATE INDEX entry_changes_by_run ON entry_changes (run_id, change_seq)",
  "CREATE INDEX entry_changes_by_mission ON entry_changes (mission_id, change_seq) WHERE mission_id IS NOT NULL",
  "CREATE INDEX entry_changes_by_entry ON entry_changes (run_id, entry_id, change_seq) WHERE entry_id IS NOT NULL",
  "CREATE TABLE blackboard_sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE entry_dropped_targets ("
  + "run_id TEXT NOT NULL, "
  + "entry_id TEXT NOT NULL, "
  + "reason TEXT NOT NULL CHECK (reason IN ('cap-400', 'host-refused')), "
  + "at TEXT NOT NULL, "
  + "PRIMARY KEY (run_id, entry_id))",
  "CREATE TABLE entry_unresolved_supersedes ("
  + "run_id TEXT NOT NULL, "
  + "entry_id TEXT NOT NULL, "
  + "target_entry_id TEXT NOT NULL, "
  + "reason TEXT NOT NULL CHECK (reason IN ('target-dropped-at-cap', 'target-host-refused')), "
  + "at TEXT NOT NULL, "
  + "PRIMARY KEY (run_id, entry_id, target_entry_id))",
];

export const SCHEMA_V4 = [
  "CREATE TABLE IF NOT EXISTS blackboard_watermarks ("
  + "run_id TEXT PRIMARY KEY, "
  + "change_seq INTEGER NOT NULL DEFAULT 0, "
  + "reset_seq INTEGER NOT NULL DEFAULT 0)",
];

export function migrateBlackboardSchema(tx: EvidenceTx, from: number): void {
  if (from < 1) for (const statement of SCHEMA) tx.exec(statement);
  if (from < 2) for (const statement of SCHEMA_V2) tx.exec(statement);
  if (from < 3) {
    for (const statement of SCHEMA_V3) tx.exec(statement);
    tx.run("INSERT INTO blackboard_sync_meta (key, value) VALUES ('journal_epoch', ?)", randomUUID());
    tx.run("INSERT INTO blackboard_sync_meta (key, value) VALUES ('journal_floor_seq', '0')");
    tx.run(
      "INSERT INTO entry_changes (run_id, mission_id, entry_id, op, at) "
      + "SELECT run_id, mission_id, entry_id, "
      + "CASE state WHEN 'withdrawn' THEN 'withdraw' WHEN 'superseded' THEN 'supersede' ELSE 'insert' END, "
      + "at FROM entries ORDER BY seq ASC",
    );
  }
  if (from < 4) for (const statement of SCHEMA_V4) tx.exec(statement);
}

export function recordEntryChange(
  tx: EvidenceTx,
  change: {
    runId: string;
    missionId: string | null;
    entryId: string | null;
    op: "insert" | "withdraw" | "supersede" | "run-deleted";
    at: string;
  },
): number {
  const result = tx.run(
    "INSERT INTO entry_changes (run_id, mission_id, entry_id, op, at) VALUES (?, ?, ?, ?, ?)",
    change.runId,
    change.missionId,
    change.entryId,
    change.op,
    change.at,
  );
  return result.lastInsertRowid;
}

export function insertHostEntryInTx(tx: EvidenceTx, item: PendingHostEntry, nowIso: string): void {
  const { entry } = item;
  const head: SealedHead = {
    ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
    ...(entry.authorRole === undefined ? {} : { authorRole: entry.authorRole }),
    ...(entry.headCommit === undefined ? {} : { headCommit: entry.headCommit }),
    paths: [],
    summary: entry.summary,
  };
  const inserted = tx.run(
    "INSERT INTO entries (entry_id, scope, run_id, mission_id, revision, at, kind, author, authority, author_member_id, "
    + "task_key, state, body_bytes, encrypted_head, encrypted_body) "
    + "VALUES (?, 'run', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?) ON CONFLICT(entry_id) DO NOTHING",
    item.id,
    entry.runId,
    entry.missionId ?? null,
    entry.revision,
    entry.at,
    entry.kind,
    entry.author,
    entry.authority,
    entry.authorMemberId ?? null,
    entry.taskId === undefined ? null : tx.index("task", entry.taskId),
    Buffer.byteLength(item.json, "utf8"),
    tx.seal("entries", `${item.id}:head`, head),
    tx.seal("entries", `${item.id}:body`, entry.body),
  );
  if (inserted.changes === 1) {
    recordEntryChange(tx, {
      runId: entry.runId,
      missionId: entry.missionId ?? null,
      entryId: item.id,
      op: "insert",
      at: nowIso,
    });
  }
}

export function insertMemberEntryInTx(
  tx: EvidenceTx,
  run: TeamRun,
  member: TeamMember,
  record: MemberPostRecord,
  entry: MemberEntryPost,
  nowIso: string,
): boolean {
  const id = record.envelope.requestId;
  const head: SealedHead = {
    ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
    authorRole: member.role as EntryAuthorRole,
    paths: entry.paths,
    summary: entry.summary,
  };
  const supersedes = "supersedes" in entry ? entry.supersedes ?? null : null;
  const inserted = tx.run(
    "INSERT INTO entries (entry_id, scope, run_id, mission_id, revision, at, kind, author, authority, author_member_id, "
    + "task_key, state, body_bytes, supersedes, encrypted_head, encrypted_body) "
    + "VALUES (?, 'run', ?, ?, ?, ?, ?, 'member', 'claim', ?, ?, 'active', ?, ?, ?, ?) ON CONFLICT(entry_id) DO NOTHING",
    id,
    run.id,
    run.missionId ?? null,
    member.revision,
    record.at,
    entry.kind,
    member.memberId,
    entry.taskId === undefined ? null : tx.index("task", entry.taskId),
    Buffer.byteLength(canonicalJson(entry.body), "utf8"),
    supersedes,
    tx.seal("entries", `${id}:head`, head),
    tx.seal("entries", `${id}:body`, entry.body),
  );
  if (inserted.changes === 1) {
    recordEntryChange(tx, { runId: run.id, missionId: run.missionId ?? null, entryId: id, op: "insert", at: nowIso });
    return settleSupersedes(tx, run, member, id, nowIso);
  }
  return false;
}

export function ingestMemberBatchInTx(
  tx: EvidenceTx,
  run: TeamRun,
  member: TeamMember,
  orderedPosts: readonly MemberPostRecord[],
  reads: readonly MemberReadRecord[],
  refusedIds: readonly string[],
  nowIso: string,
  counts: { stored: number; dropped: number; invalid: number; unresolvedSupersedes: number },
  kept: Set<number>,
): { insertedNew: number; superseded: boolean } {
  counts.stored = 0;
  counts.dropped = 0;
  counts.invalid = 0;
  counts.unresolvedSupersedes = 0;
  kept.clear();
  let insertedNew = 0;
  let superseded = false;
  let droppedTargetsCount = tx.get<{ n: number }>(
    "SELECT count(*) AS n FROM entry_dropped_targets WHERE run_id=?",
    run.id,
  )?.n ?? 0;
  const recordDroppedTarget = (entryId: string, reason: "cap-400" | "host-refused") => {
    if (!UUID_RE.test(entryId) || droppedTargetsCount >= MAX_DROPPED_TARGET_RECORDS) return;
    const inserted = tx.run(
      "INSERT INTO entry_dropped_targets (run_id, entry_id, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(run_id, entry_id) DO NOTHING",
      run.id,
      entryId,
      reason,
      nowIso,
    );
    if (inserted.changes === 1) droppedTargetsCount += 1;
  };
  const markWaitingDependents = (targetId: string, reason: "target-dropped-at-cap" | "target-host-refused") => {
    const dependents = tx.all<{ entry_id: string }>(
      "SELECT entry_id FROM entries WHERE run_id=? AND supersedes=?",
      run.id,
      targetId,
    );
    for (const dep of dependents) {
      const ins = tx.run(
        "INSERT INTO entry_unresolved_supersedes (run_id, entry_id, target_entry_id, reason, at) "
        + "VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, entry_id, target_entry_id) DO NOTHING",
        run.id,
        dep.entry_id,
        targetId,
        reason,
        nowIso,
      );
      if (ins.changes === 1) counts.unresolvedSupersedes += 1;
    }
  };

  for (const refusedId of refusedIds) {
    recordDroppedTarget(refusedId, "host-refused");
    if (UUID_RE.test(refusedId)) markWaitingDependents(refusedId, "target-host-refused");
  }

  let members = orderedPosts.length === 0 ? 0 : (tx.get<{ n: number }>(MEMBER_COUNT_SQL, run.id)?.n ?? 0);
  for (const record of orderedPosts) {
    const entry = checkedPost(run, member, record);
    if (entry === undefined) {
      counts.invalid += 1;
      const badId = record.envelope?.requestId;
      if (typeof badId === "string" && UUID_RE.test(badId)) {
        recordDroppedTarget(badId, "host-refused");
        markWaitingDependents(badId, "target-host-refused");
      }
      continue;
    }
    const id = record.envelope.requestId;
    const supersedes = "supersedes" in entry ? entry.supersedes : undefined;
    if (tx.get("SELECT 1 AS n FROM entries WHERE entry_id=?", id) !== undefined) {
      counts.stored += 1;
      kept.add(record.seq);
      continue;
    }
    if (members >= MAX_MEMBER_ENTRIES) {
      counts.dropped += 1;
      recordDroppedTarget(id, "cap-400");
      if (supersedes !== undefined) {
        const targetDropped = tx.get<{ reason: string }>(
          "SELECT reason FROM entry_dropped_targets WHERE run_id=? AND entry_id=?",
          run.id,
          supersedes,
        );
        if (targetDropped !== undefined) {
          const reason = targetDropped.reason === "cap-400" ? "target-dropped-at-cap" : "target-host-refused";
          const ins = tx.run(
            "INSERT INTO entry_unresolved_supersedes (run_id, entry_id, target_entry_id, reason, at) "
            + "VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, entry_id, target_entry_id) DO NOTHING",
            run.id,
            id,
            supersedes,
            reason,
            nowIso,
          );
          if (ins.changes === 1) counts.unresolvedSupersedes += 1;
        } else if (droppedTargetsCount >= MAX_DROPPED_TARGET_RECORDS
          && tx.get("SELECT 1 AS n FROM entries WHERE run_id=? AND entry_id=?", run.id, supersedes) === undefined) {
          const ins = tx.run(
            "INSERT INTO entry_unresolved_supersedes (run_id, entry_id, target_entry_id, reason, at) "
            + "VALUES (?, ?, ?, 'target-dropped-at-cap', ?) ON CONFLICT(run_id, entry_id, target_entry_id) DO NOTHING",
            run.id,
            id,
            supersedes,
            nowIso,
          );
          if (ins.changes === 1) counts.unresolvedSupersedes += 1;
        }
      }
      markWaitingDependents(id, "target-dropped-at-cap");
      continue;
    }
    if (insertMemberEntryInTx(tx, run, member, record, entry, nowIso)) superseded = true;
    insertedNew += 1;
    members += 1;
    counts.stored += 1;
    kept.add(record.seq);
    if (supersedes !== undefined) {
      const targetDropped = tx.get<{ reason: string }>(
        "SELECT reason FROM entry_dropped_targets WHERE run_id=? AND entry_id=?",
        run.id,
        supersedes,
      );
      if (targetDropped !== undefined) {
        const reason = targetDropped.reason === "cap-400" ? "target-dropped-at-cap" : "target-host-refused";
        const ins = tx.run(
          "INSERT INTO entry_unresolved_supersedes (run_id, entry_id, target_entry_id, reason, at) "
          + "VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, entry_id, target_entry_id) DO NOTHING",
          run.id,
          id,
          supersedes,
          reason,
          nowIso,
        );
        if (ins.changes === 1) counts.unresolvedSupersedes += 1;
      } else if (droppedTargetsCount >= MAX_DROPPED_TARGET_RECORDS
        && tx.get("SELECT 1 AS n FROM entries WHERE run_id=? AND entry_id=?", run.id, supersedes) === undefined) {
        const ins = tx.run(
          "INSERT INTO entry_unresolved_supersedes (run_id, entry_id, target_entry_id, reason, at) "
          + "VALUES (?, ?, ?, 'target-dropped-at-cap', ?) ON CONFLICT(run_id, entry_id, target_entry_id) DO NOTHING",
          run.id,
          id,
          supersedes,
          nowIso,
        );
        if (ins.changes === 1) counts.unresolvedSupersedes += 1;
      }
    }
  }
  recordReads(tx, run.id, member.memberId, reads);
  return { insertedNew, superseded };
}

export function deleteBlackboardRunInTx(tx: EvidenceTx, runId: string, nowIso: string): void {
  tx.run("DELETE FROM blackboard_watermarks WHERE run_id=?", runId);
  const existingTombstone = tx.get<{ change_seq: number }>(
    "SELECT change_seq FROM entry_changes WHERE run_id=? AND op='run-deleted' LIMIT 1",
    runId,
  );
  const hasLiveRows = tx.get<{ present: number }>(
    "SELECT 1 AS present FROM entries WHERE run_id=? LIMIT 1",
    runId,
  ) !== undefined || tx.get<{ present: number }>(
    "SELECT 1 AS present FROM member_scopes WHERE run_id=? LIMIT 1",
    runId,
  ) !== undefined;
  if (existingTombstone !== undefined && !hasLiveRows) {
    tx.run("DELETE FROM entry_dropped_targets WHERE run_id=?", runId);
    tx.run("DELETE FROM entry_unresolved_supersedes WHERE run_id=?", runId);
    tx.run("DELETE FROM entry_changes WHERE run_id=? AND op!='run-deleted'", runId);
    return;
  }
  const missionId = tx.get<{ mission_id: string | null }>(
    "SELECT mission_id FROM entries WHERE run_id=? AND mission_id IS NOT NULL LIMIT 1",
    runId,
  )?.mission_id ?? tx.get<{ mission_id: string | null }>(
    "SELECT mission_id FROM member_scopes WHERE run_id=? AND mission_id IS NOT NULL LIMIT 1",
    runId,
  )?.mission_id ?? null;
  tx.run("DELETE FROM entries WHERE run_id=?", runId);
  tx.run("DELETE FROM member_scopes WHERE run_id=?", runId);
  tx.run("DELETE FROM entry_dropped_targets WHERE run_id=?", runId);
  tx.run("DELETE FROM entry_unresolved_supersedes WHERE run_id=?", runId);
  tx.run("DELETE FROM entry_changes WHERE run_id=?", runId);
  recordEntryChange(tx, { runId, missionId, entryId: null, op: "run-deleted", at: nowIso });
}

function checkedPost(run: TeamRun, member: TeamMember, record: MemberPostRecord): MemberEntryPost | undefined {
  try {
    const { envelope } = record;
    const binding = { runId: member.runId, memberId: member.memberId, revision: member.revision };
    if (member.runId !== run.id || member.entryTools !== true) return undefined;
    if (envelope.runId !== binding.runId || envelope.memberId !== binding.memberId || envelope.revision !== binding.revision) {
      return undefined;
    }
    if (envelope.requestId !== memberEntryId(binding, envelope.entry)) return undefined;
    if (postAllowed(member, envelope.entry) !== "ok") return undefined;
    return envelope.entry;
  } catch {
    return undefined;
  }
}

function markSuperseded(tx: EvidenceTx, runId: string, rows: readonly SupersedeRow[], nowIso: string): number {
  let changed = 0;
  for (const target of rows) {
    const updated = tx.run(
      "UPDATE entries SET state='superseded' WHERE run_id=? AND entry_id=? AND state='active'",
      runId,
      target.entry_id,
    );
    if (updated.changes === 1) {
      changed += 1;
      recordEntryChange(tx, {
        runId,
        missionId: target.mission_id,
        entryId: target.entry_id,
        op: "supersede",
        at: nowIso,
      });
    }
  }
  return changed;
}

function settleSupersedes(tx: EvidenceTx, run: TeamRun, member: TeamMember, id: string, nowIso: string): boolean {
  const runId = run.id;
  const policy = buildEntryVisibility(run, {
    kind: "settle-supersedes",
    posterMemberId: member.memberId,
    posterRevision: member.revision,
  });
  const filter = policy.sqlFilter();
  const reverseFilter = policy.sqlFilter("X.");
  const newerFilter = policy.sqlFilter("L.");
  const row = tx.get<{ kind: string; author_member_id: string | null; task_key: string | null; supersedes: string | null; at: string }>(
    "SELECT kind, author_member_id, task_key, supersedes, at FROM entries WHERE run_id=? AND entry_id=?",
    runId,
    id,
  );
  if (row === undefined) return false;
  let changed = 0;
  if (row.supersedes !== null) {
    const forward = tx.all<SupersedeRow>(
      "SELECT entry_id, mission_id FROM entries WHERE run_id=? AND entry_id=? AND state='active' AND author='member' AND kind=? "
      + "AND (author_member_id=? OR (task_key IS NOT NULL AND task_key=?))" + filter.sql + " ORDER BY seq ASC",
      runId,
      row.supersedes,
      row.kind,
      row.author_member_id,
      row.task_key,
      ...filter.params,
    );
    changed += markSuperseded(tx, runId, forward, nowIso);
  }
  const reverse = tx.all<SupersedeRow>(
    "SELECT entry_id, mission_id FROM entries WHERE run_id=? AND entry_id=? AND state='active' AND author='member' "
    + "AND EXISTS (SELECT 1 FROM entries AS X WHERE X.run_id=? AND X.supersedes=entries.entry_id AND X.kind=entries.kind "
    + "AND (X.author_member_id=entries.author_member_id OR (entries.task_key IS NOT NULL AND X.task_key=entries.task_key))"
    + reverseFilter.sql + ") ORDER BY seq ASC",
    runId,
    id,
    runId,
    ...reverseFilter.params,
  );
  changed += markSuperseded(tx, runId, reverse, nowIso);
  if (row.kind === "handoff" && row.task_key !== null) {
    const olderHandoffs = tx.all<SupersedeRow>(
      "SELECT entry_id, mission_id FROM entries WHERE run_id=? AND kind='handoff' AND task_key=? AND state='active' "
      + "AND (at < ? OR (at = ? AND entry_id < ?))" + filter.sql + " ORDER BY seq ASC",
      runId,
      row.task_key,
      row.at,
      row.at,
      id,
      ...filter.params,
    );
    changed += markSuperseded(tx, runId, olderHandoffs, nowIso);
    const newerHandoffs = tx.all<SupersedeRow>(
      "SELECT entry_id, mission_id FROM entries WHERE run_id=? AND entry_id=? AND state='active' "
      + "AND EXISTS (SELECT 1 FROM entries AS L WHERE L.run_id=? AND L.kind='handoff' AND L.task_key=entries.task_key "
      + "AND (L.at > entries.at OR (L.at = entries.at AND L.entry_id > entries.entry_id))" + newerFilter.sql + ") ORDER BY seq ASC",
      runId,
      id,
      runId,
      ...newerFilter.params,
    );
    changed += markSuperseded(tx, runId, newerHandoffs, nowIso);
  }
  return changed > 0;
}

function recordReads(tx: EvidenceTx, runId: string, memberId: string, reads: readonly MemberReadRecord[]): void {
  const scope = tx.get<{ read_seq: number }>("SELECT read_seq FROM member_scopes WHERE member_id=? AND run_id=?", memberId, runId);
  if (scope === undefined) return;
  let highest = scope.read_seq;
  let servedBytes = 0;
  let listCalls = 0;
  let getCalls = 0;
  for (const read of [...reads].sort((a, b) => a.seq - b.seq)) {
    if (read.seq <= highest) continue;
    highest = read.seq;
    servedBytes += read.servedBytes;
    if (read.op === "list") listCalls += 1;
    else getCalls += 1;
  }
  if (highest === scope.read_seq) return;
  tx.run(
    "UPDATE member_scopes SET served_bytes=served_bytes+?, list_calls=list_calls+?, get_calls=get_calls+?, read_seq=? "
    + "WHERE member_id=? AND run_id=?",
    servedBytes,
    listCalls,
    getCalls,
    highest,
    memberId,
    runId,
  );
}
