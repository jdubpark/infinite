import type { EvidenceStore } from "../evidence/store.js";
import type { EvidenceDb, EvidenceModule, EvidenceTx } from "../evidence/types.js";
import type { AppliedScan } from "../outcome-scan.js";
import { OUTCOMES_MODULE, readProjectLandings, readScanState, type ScanRow } from "../outcome-store.js";
import type { CiCheck } from "./ci-config.js";
import { unavailable, type AttemptDecision, type CiReport, type CiResponse } from "./ci-report.js";
import { SIGNAL_RETENTION_DAYS, SIGNALS_MODULE } from "./service.js";
import { signalRunIds } from "./types.js";

const moduleName = "ci-signals";
const baseCommitLimit = 2000;
const schema = `
CREATE TABLE ci_base_commits (
  project_ref TEXT NOT NULL,
  commit_ref TEXT NOT NULL,
  position INTEGER NOT NULL,
  sealed TEXT NOT NULL,
  PRIMARY KEY (project_ref, commit_ref)
) WITHOUT ROWID;
CREATE INDEX ci_base_commits_by_position ON ci_base_commits (project_ref, position);
CREATE TABLE ci_heads (
  project_ref TEXT PRIMARY KEY,
  commit_ref TEXT NOT NULL,
  at TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE ci_checks (
  check_ref TEXT PRIMARY KEY,
  project_ref TEXT NOT NULL,
  streak INTEGER NOT NULL DEFAULT 0 CHECK (streak >= 0),
  held_at TEXT,
  last_recorded_at TEXT,
  sealed TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE ci_revisions (
  revision_ref TEXT PRIMARY KEY,
  check_ref TEXT NOT NULL,
  signal_id TEXT,
  max_attempt INTEGER NOT NULL CHECK (max_attempt >= 1),
  at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX ci_revisions_by_at ON ci_revisions (at);
CREATE INDEX ci_revisions_by_check ON ci_revisions (check_ref);
CREATE TABLE ci_reports (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_ref TEXT NOT NULL,
  check_ref TEXT NOT NULL,
  at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  sealed TEXT NOT NULL
);
CREATE INDEX ci_reports_by_project ON ci_reports (project_ref, seq);
CREATE TABLE ci_resets (
  request_id TEXT PRIMARY KEY,
  check_ref TEXT NOT NULL,
  at TEXT NOT NULL
) WITHOUT ROWID;
`;

const attemptsSchema = `
CREATE TABLE ci_attempts (
  attempt_ref TEXT PRIMARY KEY,
  check_ref TEXT NOT NULL,
  at TEXT NOT NULL,
  sealed TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX ci_attempts_by_at ON ci_attempts (at);
CREATE INDEX ci_attempts_by_check ON ci_attempts (check_ref);
`;

const ciModule: EvidenceModule = {
  name: moduleName, version: 2, readVersion: 2,
  migrate(tx, from) {
    if (from < 1) tx.exec(schema);
    if (from < 2) tx.exec(attemptsSchema);
  },
};

export type CiBase = { projectId: string; repository: string; ref: string };
export type CheckTuple = CiBase & CiCheck;
type CheckRow = { streak: number; held_at: string | null; last_recorded_at: string | null; sealed: string };
type Landing = { projectId: string; commit: string; scanSeq?: number; runId?: string; runIds?: string[]; incomplete?: boolean };
type ReportEntry = Pick<CiReport, "projectId" | "headSha" | "workflow" | "checkName" | "executionAttempt" | "conclusion"> &
  { producer: string; reason?: string };

function checkParts(check: CheckTuple) {
  return [check.projectId, check.repository, check.ref, check.workflow, check.checkName];
}

function ciIndex(db: EvidenceDb, domain: "ci-check" | "ci-revision" | "ci-attempt" | "commit", ...parts: string[]) {
  return db.index("signal", ["", domain, ...parts].join("\0"));
}

function checkRef(db: EvidenceDb, check: CheckTuple) {
  return ciIndex(db, "ci-check", ...checkParts(check));
}

function revisionRef(db: EvidenceDb, report: CiReport) {
  return ciIndex(db, "ci-revision", ...checkParts(report), report.headSha);
}

function attemptRef(db: EvidenceDb, report: CiReport, key: string) {
  return ciIndex(db, "ci-attempt", report.projectId, report.conclusion, key);
}

function commitRef(db: EvidenceDb, projectId: string, commit: string) {
  return ciIndex(db, "commit", projectId, commit);
}

function headRef(db: EvidenceDb, projectRef: string) {
  return db.get<{ commit_ref: string }>("SELECT commit_ref FROM ci_heads WHERE project_ref=?", projectRef)?.commit_ref;
}

function groupRuns(landings: { commit: string; runId: string }[]): Map<string, string[]> {
  const grouped = new Map<string, Set<string>>();
  for (const { commit, runId } of landings) {
    const runs = grouped.get(commit) ?? new Set<string>();
    runs.add(runId);
    grouped.set(commit, runs);
  }
  return new Map([...grouped].map(([commit, runs]) => [commit, [...runs].sort()]));
}

function runFields(ids: string[]): Pick<Landing, "runId" | "runIds"> {
  const runIds = [...new Set(ids)].sort();
  if (!runIds.length) return {};
  return runIds.length === 1 ? { runId: runIds[0] } : { runId: runIds[0], runIds };
}

function landingRuns(db: EvidenceDb, project: string) {
  const { signals, unreadable } = readProjectLandings(db, project, "");
  const runs = groupRuns(signals.flatMap(({ payload, runId }) => payload.kind === "landing" ? [{ commit: payload.commit, runId }] : []));
  return { runs, unreadable };
}

function readCommit(db: EvidenceDb, projectId: string, ref: string) {
  const row = db.get<{ sealed: string }>("SELECT sealed FROM ci_base_commits WHERE project_ref=? AND commit_ref=?", db.index("project", projectId), ref);
  if (!row) return;
  const landing = db.open<Landing>("ci_base_commits", ref, row.sealed);
  if (landing.projectId !== projectId || commitRef(db, projectId, landing.commit) !== ref) throw new Error("Invalid CI commit");
  return landing;
}

function openCommit(db: EvidenceDb, projectId: string, ref: string) {
  const landing = readCommit(db, projectId, ref);
  if (!landing) throw new Error("Missing CI commit");
  return landing;
}

function scanHistory(db: EvidenceDb, projectId: string, project: string, head: string, seq: number) {
  const heads: string[] = [];
  const ref = headRef(db, project);
  const prior = ref ? openCommit(db, projectId, ref) : undefined;
  const matches = (commit: string | undefined, i: number) =>
    prior !== undefined && commit === prior.commit && (prior.scanSeq === undefined || prior.scanSeq === i);
  const push = (commit: string | undefined) => {
    if (commit && heads.length < baseCommitLimit - 1) heads.push(commit);
  };
  let expected: string | undefined = head;
  for (let i = seq; i > 0 && heads.length < baseCommitLimit - 1; i--) {
    const row = db.get<{ gap: ScanRow["gap"]; payload: string }>("SELECT gap,payload FROM base_scans WHERE project_ref=? AND seq=?", project, i);
    if (!row) {
      if (i < seq) push(expected);
      break;
    }
    const { from, oldest, to } = db.open<ScanRow["payload"]>("base_scans", project + ":" + i, row.payload);
    if (expected !== undefined && to !== expected) break;
    if (i < seq && matches(to, i)) return { continuous: true, heads: heads.reverse() };
    if (i < seq) push(to);
    if (oldest && oldest !== to) push(oldest);
    if (row.gap !== null || (prior !== undefined && i === prior.scanSeq)) break;
    if (matches(from, i - 1)) return { continuous: true, heads: heads.reverse() };
    expected = from;
    if (i === 1) push(from);
  }
  return { continuous: false, heads: heads.reverse() };
}

function checkRow(db: EvidenceDb, ref: string) {
  return db.get<CheckRow>("SELECT streak, held_at, last_recorded_at, sealed FROM ci_checks WHERE check_ref=?", ref);
}

function clearCheck(tx: EvidenceTx, ref: string) {
  tx.run("UPDATE ci_checks SET streak=0, held_at=NULL WHERE check_ref=?", ref);
}

function appendReport(tx: EvidenceTx, report: CiReport, producer: string, at: string, result: CiResponse) {
  const { projectId, headSha, workflow, checkName, executionAttempt, conclusion } = report;
  const body = result.body;
  const entry: ReportEntry = { projectId, producer, headSha, workflow, checkName, executionAttempt, conclusion,
    ...("reason" in body ? { reason: body.reason } : "code" in body ? { reason: body.code } : {}) };
  const { lastInsertRowid } = tx.run("INSERT INTO ci_reports (project_ref,check_ref,at,outcome,sealed) VALUES (?,?,?,?,'')",
    tx.index("project", projectId), checkRef(tx, report), at, "outcome" in body ? body.outcome : "refused");
  tx.run("UPDATE ci_reports SET sealed=? WHERE seq=?", tx.seal("ci_reports", String(lastInsertRowid), entry), lastInsertRowid);
}

function retain(tx: EvidenceTx, checks: CheckTuple[], version = ciModule.version) {
  const projects = new Set(checks.map(check => tx.index("project", check.projectId)));
  const active = new Set(checks.map(check => checkRef(tx, check)));
  for (const { project_ref } of tx.all<{ project_ref: string }>("SELECT project_ref FROM ci_heads")) {
    if (projects.has(project_ref)) continue;
    tx.run("DELETE FROM ci_base_commits WHERE project_ref=?", project_ref);
    tx.run("DELETE FROM ci_heads WHERE project_ref=?", project_ref);
  }
  const tables = ["ci_checks", "ci_revisions", "ci_resets", "ci_reports"];
  if (version >= 2) tables.push("ci_attempts");
  for (const table of tables) {
    for (const { check_ref } of tx.all<{ check_ref: string }>("SELECT DISTINCT check_ref FROM " + table)) {
      if (!active.has(check_ref)) tx.run("DELETE FROM " + table + " WHERE check_ref=?", check_ref);
    }
  }
}

export function clearDisabledCi(store: EvidenceStore) {
  try {
    const version = store.read(db => db.get<{ version: number }>("SELECT version FROM schema_modules WHERE name=?", moduleName)?.version);
    if (version === 1 || version === ciModule.version) store.tryWrite(tx => retain(tx, [], version));
  } catch { return; }
}

export class CiStore {
  readonly store: EvidenceStore;
  private readonly hasScanner: boolean;
  private readonly missed = new Set<string>();
  private readonly initialize: (tx: EvidenceTx) => void;
  private readonly now: () => number;
  private initialized = false;

  constructor(store: EvidenceStore, checks: CheckTuple[], maxConsecutive: number, now: () => number) {
    this.store = store;
    this.now = now;
    this.hasScanner = store.status().modules[OUTCOMES_MODULE] !== undefined;
    store.register(ciModule);
    this.initialize = tx => {
      retain(tx, checks);
      tx.run("UPDATE ci_checks SET held_at=last_recorded_at WHERE held_at IS NULL AND streak>=?", maxConsecutive);
    };
    if (this.ready() && this.hasScanner) {
      const bases = new Map(checks.map(check => [check.projectId, check]));
      for (const base of bases.values()) this.store.tryWrite(tx => this.restore(tx, base));
    }
  }

  ready() {
    const { modules } = this.store.status();
    if (modules[moduleName] !== "ready" || (this.hasScanner && modules[OUTCOMES_MODULE] !== "ready")) return false;
    if (!this.initialized) this.initialized = this.store.tryWrite(this.initialize);
    return this.initialized && modules[SIGNALS_MODULE] === "ready";
  }

  observe(scan: AppliedScan) {
    const { projectId, head } = scan;
    const followHistory = scan.continuous && (this.hasScanner || !this.missed.has(projectId));
    this.missed.add(projectId);
    if (!this.ready()) return;
    const written = this.store.tryWrite(tx => {
      const commits = scan.commits.map(commit => commit.id);
      if (commits.at(-1) !== head) commits.push(head);
      const runs = groupRuns([...scan.landings, ...scan.recorded.filter(item => item.kind === "landing")]);
      this.writeBase(tx, projectId, commits, runs, followHistory);
    });
    if (written) this.missed.delete(projectId);
  }

  private writeBase(tx: EvidenceTx, projectId: string, commits: string[], runs: Map<string, string[]>, followHistory: boolean) {
    const project = tx.index("project", projectId);
    const head = commits.at(-1)!;
    const state = this.hasScanner ? readScanState(tx, project) : undefined;
    const scanSeq = state?.payload.head === head ? state.seq : undefined;
    const history = followHistory && scanSeq !== undefined ? scanHistory(tx, projectId, project, head, scanSeq)
      : { continuous: followHistory && !this.hasScanner, heads: [] };
    const seen = new Set<string>();
    const listed = [...history.heads, ...commits]
      .filter(commit => commit !== head && !seen.has(commit) && (seen.add(commit), true))
      .slice(-(baseCommitLimit - 1));
    listed.push(head);
    const persisted = this.hasScanner ? landingRuns(tx, project) : undefined;
    const previous = tx.get<{ pos: number }>("SELECT coalesce(max(position),0) AS pos FROM ci_base_commits WHERE project_ref=?", project)!.pos;
    let position = previous;
    for (const commit of listed) {
      const ref = commitRef(tx, projectId, commit);
      const prior = readCommit(tx, projectId, ref);
      const attribution = runFields([...(prior ? signalRunIds(prior) : []), ...(runs.get(commit) ?? []), ...(persisted?.runs.get(commit) ?? [])]);
      const sealed = tx.seal("ci_base_commits", ref, { projectId, commit, ...attribution,
        ...(persisted?.unreadable ? { incomplete: true } : {}),
        ...(commit === head && scanSeq !== undefined ? { scanSeq } : {}) });
      tx.run("INSERT INTO ci_base_commits (project_ref,commit_ref,position,sealed) VALUES (?,?,?,?) "
        + "ON CONFLICT(project_ref,commit_ref) DO UPDATE SET position=excluded.position,sealed=excluded.sealed",
        project, ref, ++position, sealed);
    }
    if (!history.continuous) tx.run("DELETE FROM ci_base_commits WHERE project_ref=? AND position<=?", project, previous);
    tx.run("DELETE FROM ci_base_commits WHERE project_ref=? AND position <= "
      + "(SELECT position FROM ci_base_commits WHERE project_ref=? ORDER BY position DESC LIMIT 1 OFFSET ?)", project, project, baseCommitLimit);
    tx.run("INSERT OR REPLACE INTO ci_heads (project_ref,commit_ref,at) VALUES (?,?,?)",
      project, commitRef(tx, projectId, head), new Date(this.now()).toISOString());
  }

  private head(db: EvidenceDb, base: CiBase): { currentRef?: string; missingHead?: string } {
    const project = db.index("project", base.projectId);
    const ref = headRef(db, project);
    const missed = this.missed.has(base.projectId);
    if (!this.hasScanner) return missed ? {} : { currentRef: ref };
    const state = readScanState(db, project);
    if (!state || state.payload.repository !== base.repository || "refs/heads/" + state.payload.baseBranch !== base.ref) return {};
    const { head } = state.payload;
    if (missed || ref !== commitRef(db, base.projectId, head)) return { missingHead: head };
    const { scanSeq } = openCommit(db, base.projectId, ref);
    if (scanSeq !== undefined && scanSeq !== state.seq) return { missingHead: head };
    return { currentRef: ref };
  }

  private restore(tx: EvidenceTx, base: CiBase) {
    const { missingHead } = this.head(tx, base);
    if (missingHead) this.writeBase(tx, base.projectId, [missingHead], new Map(), true);
  }

  recover(base: CiBase) {
    if (!this.hasScanner || !this.store.read(db => this.head(db, base).missingHead)) return;
    if (!this.store.tryWrite(tx => this.restore(tx, base))) throw new Error("CI head recovery failed");
    this.missed.delete(base.projectId);
  }

  currency(db: EvidenceDb, report: CiReport): "unknown" | "current" | "superseded" {
    const head = this.head(db, report).currentRef;
    if (!head) return "unknown";
    const ref = commitRef(db, report.projectId, report.headSha);
    if (ref === head) return "current";
    return db.get("SELECT 1 FROM ci_base_commits WHERE project_ref=? AND commit_ref=?", db.index("project", report.projectId), ref)
      ? "superseded" : "unknown";
  }

  attribution(db: EvidenceDb, report: CiReport) {
    const { projectId, headSha } = report;
    const cached = openCommit(db, projectId, commitRef(db, projectId, headSha));
    const ids = signalRunIds(cached);
    if (!this.hasScanner || (ids.length && cached.scanSeq !== undefined && !cached.incomplete)) return runFields(ids);
    const { runs, unreadable } = landingRuns(db, db.index("project", projectId));
    if (unreadable) throw new Error("Unreadable landing evidence");
    return runFields([...ids, ...(runs.get(headSha) ?? [])]);
  }

  check(db: EvidenceDb, tuple: CheckTuple) {
    return checkRow(db, checkRef(db, tuple));
  }

  revision(db: EvidenceDb, report: CiReport) {
    return db.get("SELECT 1 FROM ci_revisions WHERE revision_ref=?", revisionRef(db, report));
  }

  attempt(db: EvidenceDb, report: CiReport, key: string) {
    const ref = attemptRef(db, report, key);
    const row = db.get<{ sealed: string }>("SELECT sealed FROM ci_attempts WHERE attempt_ref=?", ref);
    return row && db.open<AttemptDecision>("ci_attempts", ref, row.sealed);
  }

  decide(report: CiReport, key: string, at: string, decision: AttemptDecision): CiResponse {
    const written = this.store.tryWrite(tx => {
      const expected = decision.outcome === "ignored" ? "superseded" : "current";
      if (this.currency(tx, report) !== expected) throw new Error("CI head changed before decision");
      const check = checkRef(tx, report);
      const ref = attemptRef(tx, report, key);
      if (decision.outcome === "cleared") clearCheck(tx, check);
      else if (decision.reason === "revision-recorded") {
        tx.run("UPDATE ci_revisions SET max_attempt=max(max_attempt,?) WHERE revision_ref=?", report.executionAttempt, revisionRef(tx, report));
      }
      tx.run("INSERT INTO ci_attempts (attempt_ref,check_ref,at,sealed) VALUES (?,?,?,?)",
        ref, check, at, tx.seal("ci_attempts", ref, decision));
    });
    return written ? { status: 200, body: decision } : unavailable;
  }

  reset(check: CheckTuple, at: string, requestId: string): CiResponse {
    let conflict = false;
    const written = this.store.tryWrite(tx => {
      const ref = checkRef(tx, check);
      const prior = tx.get<{ check_ref: string }>("SELECT check_ref FROM ci_resets WHERE request_id=?", requestId);
      if (prior) {
        conflict = prior.check_ref !== ref;
        return;
      }
      tx.run("INSERT INTO ci_resets (request_id,check_ref,at) VALUES (?,?,?)", requestId, ref, at);
      clearCheck(tx, ref);
    });
    if (!written) return unavailable;
    if (conflict) return { status: 409, body: { code: "request-conflict" } };
    return { status: 200, body: { outcome: "cleared" } };
  }

  record(tx: EvidenceTx, report: CiReport, producer: string, signalId: string, at: string, max: number) {
    const ref = checkRef(tx, report);
    const { projectId, repository, workflow, checkName } = report;
    const streak = (checkRow(tx, ref)?.streak ?? 0) + 1;
    const sealed = tx.seal("ci_checks", ref, { projectId, repository, ref: report.ref, workflow, checkName, lastSignalId: signalId });
    tx.run("INSERT OR REPLACE INTO ci_checks (check_ref, project_ref, streak, held_at, last_recorded_at, sealed) VALUES (?,?,?,?,?,?)",
      ref, tx.index("project", projectId), streak, streak >= max ? at : null, at, sealed);
    tx.run("INSERT INTO ci_revisions (revision_ref,check_ref,signal_id,max_attempt,at) VALUES (?,?,?,?,?)",
      revisionRef(tx, report), ref, signalId, report.executionAttempt, at);
    appendReport(tx, report, producer, at, { status: 200, body: { outcome: "recorded", signalId } });
  }

  audit(report: CiReport, producer: string, at: string, result: CiResponse) {
    this.store.tryWrite(tx => appendReport(tx, report, producer, at, result));
  }

  view(base: CiBase, configured: CiCheck[]) {
    this.recover(base);
    return this.store.read(db => {
      const project = db.index("project", base.projectId);
      const ref = this.head(db, base).currentRef;
      const checks = configured.map(check => {
        const key = checkRef(db, { ...base, ...check });
        const row = checkRow(db, key);
        const last = row && db.open<{ lastSignalId?: string }>("ci_checks", key, row.sealed);
        return { ...check, streak: row?.streak ?? 0, held: !!row?.held_at,
          ...(row?.last_recorded_at ? { lastRecordedAt: row.last_recorded_at } : {}),
          ...(last?.lastSignalId ? { lastSignalId: last.lastSignalId } : {}) };
      });
      const recent = db.all<{ seq: number; at: string; outcome: string; sealed: string }>(
        "SELECT seq,at,outcome,sealed FROM ci_reports WHERE project_ref=? ORDER BY seq DESC LIMIT 50", project,
      ).map(row => {
        const { projectId, ...entry } = db.open<ReportEntry>("ci_reports", String(row.seq), row.sealed);
        if (projectId !== base.projectId) throw new Error("Invalid CI report");
        return { at: row.at, outcome: row.outcome, ...entry };
      });
      return { ...(ref ? { head: openCommit(db, base.projectId, ref).commit } : {}), checks, recent };
    });
  }

  sweep(now: number) {
    if (!this.ready()) return;
    const cutoff = new Date(now - SIGNAL_RETENTION_DAYS * 86_400_000).toISOString();
    this.store.tryWrite(tx => {
      tx.run("DELETE FROM ci_revisions WHERE at < ?", cutoff);
      tx.run("DELETE FROM ci_attempts WHERE at < ?", cutoff);
      tx.run("DELETE FROM ci_reports WHERE at < ?", cutoff);
      tx.run("DELETE FROM ci_resets WHERE at < ?", cutoff);
      tx.run("DELETE FROM ci_reports WHERE seq <= (SELECT seq FROM ci_reports ORDER BY seq DESC LIMIT 1 OFFSET 2000)");
    });
  }
}
