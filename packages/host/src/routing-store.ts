import { createHash } from "node:crypto";
import type { EvidenceStore } from "./evidence/store.js";
import type { EvidenceDb, EvidenceModule, EvidenceTx } from "./evidence/types.js";
import type { EventOutbox, EventProjector } from "./evidence/outbox.js";
import type { DecisionRow, ProjectRoutingState, RoutingPayload, RoutingPoint } from "./routing-types.js";
import type { CapabilityTrack } from "./task-features.js";

export const ROUTING_MODULE = "routing";
export const ROUTING_RETENTION_DAYS = 180, TASK_DECISION_LIMIT = 20, PROJECT_DECISION_LIMIT = 500, PAYLOAD_LIMIT_BYTES = 32 * 1024;
const SHADOW_PROGRESS_LIMIT = 50, SWEEP_LIMIT = 100, DAY_MILLISECONDS = 86_400_000;
const TABLE = "routing_decisions";
export const PERIOD_DAYS = 14, PERIOD_DECISIONS = 50, STALE_PENDING_DAYS = 7;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS routing_decisions (key TEXT PRIMARY KEY, run_id TEXT NOT NULL, revision INTEGER NOT NULL, "
  + "task_key TEXT NOT NULL, point TEXT NOT NULL, ordinal INTEGER NOT NULL, project_ref TEXT NOT NULL, role TEXT NOT NULL, "
  + "area_ref TEXT, kind TEXT, risk TEXT NOT NULL, feature_version INTEGER NOT NULL, feature_map_ref TEXT NOT NULL, "
  + "mode TEXT NOT NULL, algorithm_version INTEGER NOT NULL, reward_version INTEGER NOT NULL, policy_digest TEXT NOT NULL, "
  + "seed TEXT NOT NULL, basis TEXT NOT NULL, chosen_profile_id TEXT NOT NULL, chosen_identity TEXT NOT NULL, "
  + "greedy_profile_id TEXT NOT NULL, coordinator_profile_id TEXT, explore INTEGER NOT NULL, state TEXT NOT NULL, "
  + "member_id TEXT, decided_at TEXT NOT NULL, encrypted_payload TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS routing_by_task ON routing_decisions (run_id, task_key, revision, point, ordinal)",
  "CREATE INDEX IF NOT EXISTS routing_by_project ON routing_decisions (project_ref, point, decided_at, key)",
  "CREATE INDEX IF NOT EXISTS routing_by_time ON routing_decisions (decided_at, key)",
];

const SCHEMA_V2 = [
  "CREATE TABLE IF NOT EXISTS routing_projects (project_ref TEXT PRIMARY KEY, period_ended_at TEXT, "
  + "explore_paused_at TEXT, updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS routing_by_state ON routing_decisions (project_ref, point, state, decided_at, key, explore)",
  "CREATE INDEX IF NOT EXISTS routing_by_identity ON routing_decisions (chosen_identity, point, state, decided_at, run_id, member_id)",
];

const COLUMNS = ["key", "run_id", "revision", "task_key", "point", "ordinal", "project_ref", "role", "area_ref", "kind", "risk",
  "feature_version", "feature_map_ref", "mode", "algorithm_version", "reward_version", "policy_digest", "seed", "basis",
  "chosen_profile_id", "chosen_identity", "greedy_profile_id", "coordinator_profile_id", "explore", "state", "member_id",
  "decided_at", "encrypted_payload", "track"] as const;
const INSERT = `INSERT INTO ${TABLE} (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")}) ON CONFLICT(key) DO NOTHING`;

const PLAIN = "key, run_id, revision, task_key, point, ordinal, project_ref, role, area_ref, kind, risk, feature_version, "
  + "feature_map_ref, mode, algorithm_version, reward_version, policy_digest, seed, basis, chosen_profile_id, chosen_identity, "
  + "greedy_profile_id, coordinator_profile_id, explore, state, member_id, decided_at";

type DecisionSql = {
  key: string; run_id: string; revision: number; task_key: string; point: RoutingPoint; ordinal: number; project_ref: string;
  role: "implementer" | "scout"; area_ref: string | null; kind: string | null; risk: "normal" | "elevated"; feature_version: number;
  feature_map_ref: string; mode: "shadow" | "auto"; algorithm_version: number; reward_version: number; policy_digest: string;
  seed: string; basis: string; chosen_profile_id: string; chosen_identity: string; greedy_profile_id: string;
  coordinator_profile_id: string | null; explore: number; state: DecisionRow["state"]; member_id: string | null; decided_at: string;
};
type SealedSql = DecisionSql & { encrypted_payload: string };
type ProjectDecisionSql = SealedSql & { track: CapabilityTrack | null };

function toDecision(row: DecisionSql): DecisionRow {
  return {
    key: row.key, runId: row.run_id, revision: row.revision, taskKey: row.task_key, point: row.point, ordinal: row.ordinal,
    projectRef: row.project_ref, role: row.role, areaRef: row.area_ref, kind: row.kind, risk: row.risk,
    featureVersion: row.feature_version, featureMapRef: row.feature_map_ref, mode: row.mode,
    algorithmVersion: row.algorithm_version, rewardVersion: row.reward_version, policyDigest: row.policy_digest, seed: row.seed,
    basis: row.basis, chosenProfileId: row.chosen_profile_id, chosenIdentity: row.chosen_identity,
    greedyProfileId: row.greedy_profile_id, coordinatorProfileId: row.coordinator_profile_id, explore: row.explore === 1,
    state: row.state, memberId: row.member_id, decidedAt: row.decided_at,
  };
}

function openPayload(db: EvidenceDb, row: Pick<SealedSql, "key" | "encrypted_payload">): RoutingPayload | null {
  try {
    return db.open<RoutingPayload>(TABLE, row.key, row.encrypted_payload);
  } catch {
    return null;
  }
}

export function startCandidateIds(db: EvidenceDb, runId: string, revision: number, taskId: string): string[] {
  const key = decisionKey(runId, revision, db.index("task", taskId), "start", 1);
  const row = db.get<Pick<SealedSql, "key" | "encrypted_payload">>(`SELECT key, encrypted_payload FROM ${TABLE} WHERE key=? AND mode='auto' AND explore=0`, key);
  if (!row) return [];
  return openPayload(db, row)?.candidates.filter(candidate => candidate.removed === undefined)
    .sort((a, b) => (b.greedyUtility ?? 0) - (a.greedyUtility ?? 0)).map(candidate => candidate.profileId) ?? [];
}

export function routingModule(): EvidenceModule {
  return {
    name: ROUTING_MODULE,
    version: 3,
    readVersion: 1,
    migrate(tx, from) {
      if (from === 0) for (const statement of SCHEMA) tx.exec(statement);
      if (from < 2) for (const statement of SCHEMA_V2) tx.exec(statement);
      if (from < 3) tx.exec("ALTER TABLE routing_decisions ADD COLUMN track TEXT");
    },
    counts(db) {
      return {
        decisions: db.get<{ n: number }>(`SELECT count(*) AS n FROM ${TABLE}`)?.n ?? 0,
        projects: db.get<{ n: number }>("SELECT count(*) AS n FROM routing_projects")?.n ?? 0,
      };
    },
  };
}

export function decisionKey(runId: string, revision: number, taskKey: string, point: RoutingPoint, ordinal: number): string {
  return createHash("sha256").update(`${runId}|${revision}|${taskKey}|${point}|${ordinal}`, "utf8").digest("hex");
}

export function readDecision(db: EvidenceDb, key: string): DecisionRow | undefined {
  const row = db.get<DecisionSql>(`SELECT ${PLAIN} FROM ${TABLE} WHERE key=?`, key);
  return row === undefined ? undefined : toDecision(row);
}

export function insertDecision(tx: EvidenceTx, row: DecisionRow, payload: RoutingPayload): boolean {
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > PAYLOAD_LIMIT_BYTES) {
    throw new RangeError("A routing decision payload is over its limit.");
  }
  const sealed = tx.seal(TABLE, row.key, payload);
  const result = tx.run(
    INSERT,
    row.key, row.runId, row.revision, row.taskKey, row.point, row.ordinal, row.projectRef, row.role, row.areaRef, row.kind,
    row.risk, row.featureVersion, row.featureMapRef, row.mode, row.algorithmVersion, row.rewardVersion, row.policyDigest,
    row.seed, row.basis, row.chosenProfileId, row.chosenIdentity, row.greedyProfileId, row.coordinatorProfileId,
    row.explore ? 1 : 0, row.state, row.memberId, row.decidedAt, sealed, payload.track ?? null,
  );
  return result.changes === 1;
}

export function taskDecisions(db: EvidenceDb, runId: string, taskId: string): { rows: (DecisionRow & { payload: RoutingPayload | null })[]; capped: boolean } {
  const taskKey = db.index("task", taskId);
  const found = db.all<SealedSql>(
    `SELECT ${PLAIN}, encrypted_payload FROM ${TABLE} WHERE run_id=? AND task_key=? ORDER BY revision, point, ordinal LIMIT ?`,
    runId, taskKey, TASK_DECISION_LIMIT + 1,
  );
  const kept = found.slice(0, TASK_DECISION_LIMIT);
  return {
    rows: kept.map(row => ({ ...toDecision(row), payload: openPayload(db, row) })),
    capped: found.length > TASK_DECISION_LIMIT,
  };
}

function projectRows(db: EvidenceDb, projectId: string, since: string): { rows: ProjectDecisionSql[]; capped: boolean } {
  const projectRef = db.index("project", projectId);
  const found = db.all<ProjectDecisionSql>(
    `SELECT ${PLAIN}, encrypted_payload, track FROM ${TABLE} WHERE project_ref=? AND point='start' AND decided_at>=? `
    + "ORDER BY decided_at DESC, key DESC LIMIT ?",
    projectRef, since, PROJECT_DECISION_LIMIT + 1,
  );
  return { rows: found.slice(0, PROJECT_DECISION_LIMIT), capped: found.length > PROJECT_DECISION_LIMIT };
}

export function projectDecisions(db: EvidenceDb, projectId: string, since: string): { rows: DecisionRow[]; capped: boolean } {
  const { rows, capped } = projectRows(db, projectId, since);
  return { rows: rows.map(toDecision), capped };
}

export function projectCells(db: EvidenceDb, projectId: string, since: string, limit: number): {
  cells: { areaRef: string | null; kind: string | null; featureVersion: number; featureMapRef: string; payload: RoutingPayload | null }[];
  capped: boolean;
} {
  const { rows, capped: rowsCapped } = projectRows(db, projectId, since);
  const seen = new Set<string>();
  const cells: { areaRef: string | null; kind: string | null; featureVersion: number; featureMapRef: string; payload: RoutingPayload | null }[] = [];
  let capped = rowsCapped;
  for (const row of rows) {
    const cell = JSON.stringify([row.area_ref, row.kind, row.feature_version, row.feature_map_ref, row.track]);
    if (seen.has(cell)) continue;
    if (cells.length === limit) {
      capped = true;
      break;
    }
    seen.add(cell);
    cells.push({
      areaRef: row.area_ref, kind: row.kind, featureVersion: row.feature_version, featureMapRef: row.feature_map_ref,
      payload: openPayload(db, row),
    });
  }
  return { cells, capped };
}

export function shadowProgress(db: EvidenceDb, projectId: string): { decisions: number; capped: boolean; firstAt: string | null } {
  const projectRef = db.index("project", projectId);
  const counted = db.get<{ n: number }>(
    "SELECT count(*) AS n FROM (SELECT 1 FROM routing_decisions WHERE project_ref=? AND point='start' AND state='recorded' LIMIT ?)",
    projectRef, SHADOW_PROGRESS_LIMIT,
  )?.n ?? 0;
  const first = db.get<{ decided_at: string }>(
    "SELECT decided_at FROM routing_decisions WHERE project_ref=? AND point='start' AND state='recorded' ORDER BY decided_at ASC LIMIT 1",
    projectRef,
  );
  return { decisions: counted, capped: counted >= SHADOW_PROGRESS_LIMIT, firstAt: first?.decided_at ?? null };
}

export function sweepExpiredDecisions(store: EvidenceStore, now: string, limit: number = SWEEP_LIMIT): number {
  const cutoff = new Date(Date.parse(now) - ROUTING_RETENTION_DAYS * DAY_MILLISECONDS).toISOString();
  try {
    return store.write(tx => tx.run(
      "DELETE FROM routing_decisions WHERE key IN (SELECT key FROM routing_decisions WHERE decided_at < ? ORDER BY decided_at, key LIMIT ?)",
      cutoff, limit,
    ).changes);
  } catch {
    return 0;
  }
}

export function readProjectState(db: EvidenceDb, projectId: string): ProjectRoutingState {
  const row = db.get<{ period_ended_at: string | null; explore_paused_at: string | null }>(
    "SELECT period_ended_at, explore_paused_at FROM routing_projects WHERE project_ref=?",
    db.index("project", projectId),
  );
  return { periodEndedAt: row?.period_ended_at ?? null, explorePausedAt: row?.explore_paused_at ?? null };
}

export function computedPeriodEnd(db: EvidenceDb, projectId: string): { firstAt: string; fiftiethAt: string; endsAt: string } | undefined {
  const projectRef = db.index("project", projectId);
  const select = "SELECT decided_at FROM routing_decisions WHERE project_ref=? AND point='start' AND state='recorded' "
    + "ORDER BY decided_at, key LIMIT 1 OFFSET ?";
  const first = db.get<{ decided_at: string }>(select, projectRef, 0);
  const fiftieth = db.get<{ decided_at: string }>(select, projectRef, PERIOD_DECISIONS - 1);
  if (first === undefined || fiftieth === undefined) return undefined;
  const endsMs = Math.max(Date.parse(first.decided_at) + PERIOD_DAYS * DAY_MILLISECONDS, Date.parse(fiftieth.decided_at));
  return { firstAt: first.decided_at, fiftiethAt: fiftieth.decided_at, endsAt: new Date(endsMs).toISOString() };
}

export function markPeriodEnded(tx: EvidenceTx, projectId: string, endedAt: string, now: string): string {
  const projectRef = tx.index("project", projectId);
  tx.run(
    "INSERT INTO routing_projects (project_ref, period_ended_at, explore_paused_at, updated_at) VALUES (?, ?, NULL, ?) "
    + "ON CONFLICT(project_ref) DO UPDATE SET period_ended_at = COALESCE(routing_projects.period_ended_at, excluded.period_ended_at), "
    + "updated_at = excluded.updated_at",
    projectRef, endedAt, now,
  );
  return tx.get<{ period_ended_at: string }>("SELECT period_ended_at FROM routing_projects WHERE project_ref=?", projectRef)?.period_ended_at ?? endedAt;
}

export function setExplorePause(tx: EvidenceTx, projectId: string, pausedAt: string | null, now: string): string | null {
  const projectRef = tx.index("project", projectId);
  tx.run(
    "INSERT INTO routing_projects (project_ref, period_ended_at, explore_paused_at, updated_at) VALUES (?, NULL, ?, ?) "
    + "ON CONFLICT(project_ref) DO UPDATE SET explore_paused_at = CASE WHEN excluded.explore_paused_at IS NULL THEN NULL "
    + "ELSE COALESCE(routing_projects.explore_paused_at, excluded.explore_paused_at) END, updated_at = excluded.updated_at",
    projectRef, pausedAt, now,
  );
  return tx.get<{ explore_paused_at: string | null }>("SELECT explore_paused_at FROM routing_projects WHERE project_ref=?", projectRef)?.explore_paused_at ?? null;
}

export function shareWindow(db: EvidenceDb, projectId: string, window: number, now: string): { exploratory: number; of: number } {
  const projectRef = db.index("project", projectId);
  const bound = new Date(Date.parse(now) - STALE_PENDING_DAYS * DAY_MILLISECONDS).toISOString();
  const limit = Math.max(0, window - 1);
  const select = "SELECT decided_at, key, explore FROM routing_decisions WHERE project_ref=? AND point='start' AND state=? "
    + "AND decided_at >= ? ORDER BY decided_at DESC, key DESC LIMIT ?";
  const rows = [
    ...db.all<{ decided_at: string; key: string; explore: number }>(select, projectRef, "applied", "", limit),
    ...db.all<{ decided_at: string; key: string; explore: number }>(select, projectRef, "pending", bound, limit),
  ].sort((a, b) => (a.decided_at === b.decided_at ? (a.key < b.key ? 1 : a.key > b.key ? -1 : 0) : a.decided_at < b.decided_at ? 1 : -1))
    .slice(0, limit);
  return { exploratory: rows.filter(row => row.explore === 1).length, of: rows.length };
}

export function releaseStalePending(tx: EvidenceTx, projectId: string, now: string): number {
  const bound = new Date(Date.parse(now) - STALE_PENDING_DAYS * DAY_MILLISECONDS).toISOString();
  return tx.run(
    "UPDATE routing_decisions SET state='released' WHERE key IN (SELECT key FROM routing_decisions "
    + "WHERE project_ref=? AND point='start' AND state='pending' AND decided_at < ? ORDER BY decided_at, key LIMIT 100)",
    tx.index("project", projectId), bound,
  ).changes;
}

export function appliedOutcomeIds(db: EvidenceDb, identity: string, since: string, point: "start" | "escalation" = "start"): Set<string> {
  const rows = db.all<{ run_id: string; member_id: string | null }>(
    "SELECT run_id, member_id FROM routing_decisions WHERE chosen_identity=? AND point=? AND state='applied' "
    + "AND decided_at>=? ORDER BY decided_at DESC LIMIT 2000",
    identity, point, since,
  );
  return new Set(rows.map(row => `${row.run_id}:${row.member_id}`));
}

export function settleStart(tx: EvidenceTx, key: string, memberId: string, profileId: string): void {
  tx.run(
    "UPDATE routing_decisions SET state = CASE WHEN chosen_profile_id = ? THEN 'applied' ELSE 'released' END, "
    + "member_id = CASE WHEN chosen_profile_id = ? THEN ? ELSE NULL END WHERE key=? AND state='pending'",
    profileId, profileId, memberId, key,
  );
}

export function releaseRun(tx: EvidenceTx, runId: string, beforeRevision: number = Number.MAX_SAFE_INTEGER): number {
  return tx.run(
    "UPDATE routing_decisions SET state='released' WHERE key IN (SELECT key FROM routing_decisions "
    + "WHERE run_id=? AND state='pending' AND revision < ? LIMIT 200)",
    runId, beforeRevision,
  ).changes;
}

export function routingProjector(): EventProjector {
  return {
    name: "routing",
    module: ROUTING_MODULE,
    kinds: ["member.started", "run.deleted", "run.revision-advanced", "run.settled"],
    project(tx, event) {
      if (event.kind === "run.revision-advanced") {
        releaseRun(tx, event.runId, event.revision);
        return;
      }
      if (event.kind === "run.settled" || event.kind === "run.deleted") {
        releaseRun(tx, event.runId);
        return;
      }
      const data = event.data, replaces = data.replaces as { cause?: unknown } | undefined;
      if (event.taskId === undefined || event.memberId === undefined || typeof data.profileId !== "string") return;
      const point = data.role === "implementer" ? (replaces === undefined ? "start" : replaces.cause === "escalation" ? "escalation" : undefined)
        : data.role === "scout" && replaces === undefined ? "scout" : undefined;
      if (point !== undefined) settleStart(tx, decisionKey(event.runId, event.revision, tx.index("task", event.taskId), point, 1), event.memberId, data.profileId);
    },
  };
}

export function registerRouting(store: EvidenceStore, outbox: EventOutbox): void {
  store.register(routingModule());
  outbox.registerProjector(routingProjector());
}
