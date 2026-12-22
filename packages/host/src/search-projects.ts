import type { EvidenceStore } from "./evidence/store.js";
import { EvidenceError, type EvidenceDb, type EvidenceModule } from "./evidence/types.js";
import { decisionKey, readDecision, ROUTING_MODULE } from "./routing-store.js";
import { admit, appliedStartsNeeded, brakeEngaged, isOpen, shareFits, type Admission, type AdmissionFacts, type SearchClass, type SearchState } from "./search-engine.js";
import type { TeamRun, TeamTask } from "./team-types.js";

const MODULE = "search";
type Run = Pick<TeamRun, "id" | "revision" | "projectId">;
type Control = { paused: string | null; watermark: number };
type Count = { n: number };

export function searchModule(): EvidenceModule {
  return {
    name: MODULE, version: 1, readVersion: 1,
    migrate(tx) {
      tx.exec("CREATE TABLE IF NOT EXISTS search_starts (decision_key TEXT PRIMARY KEY, search_id TEXT UNIQUE NOT NULL, "
        + "project_ref TEXT NOT NULL, mode TEXT NOT NULL, state TEXT, base TEXT, primary_result TEXT, gate_ms INTEGER)");
      tx.exec("CREATE INDEX IF NOT EXISTS search_project ON search_starts(project_ref, mode, state)");
      tx.exec("CREATE TABLE IF NOT EXISTS search_widened (seq INTEGER PRIMARY KEY, project_ref TEXT NOT NULL, search_id TEXT UNIQUE NOT NULL, class TEXT NOT NULL)");
      tx.exec("CREATE INDEX IF NOT EXISTS widened_window ON search_widened(project_ref, seq)");
      tx.exec("CREATE TABLE IF NOT EXISTS search_controls (project_ref TEXT PRIMARY KEY, paused TEXT, watermark INTEGER NOT NULL)");
    },
  };
}

function controlOf(db: EvidenceDb, ref: string) {
  return db.get<Control>("SELECT paused, watermark FROM search_controls WHERE project_ref=?", ref) ?? { paused: null, watermark: 0 };
}

function widened(db: EvidenceDb, ref: string, watermark: number) {
  return db.all<{ class: SearchClass }>("SELECT class FROM search_widened WHERE project_ref=? AND seq>? ORDER BY seq DESC LIMIT 10",
    ref, watermark).reverse().map(row => row.class);
}

function starts(db: EvidenceDb, ref: string, except = "") {
  const applied = db.all<{ searched: number }>(
    "SELECT s.mode='live' AS searched FROM routing_decisions d LEFT JOIN search_starts s ON s.decision_key=d.key "
    + "WHERE d.project_ref=? AND d.point='start' AND d.state='applied' AND d.key<>? ORDER BY d.decided_at DESC,d.key DESC LIMIT 100",
    ref, except).reverse().map(row => row.searched === 1);
  const pending = db.get<Count>("SELECT count(*) AS n FROM routing_decisions d JOIN search_starts s ON d.key=s.decision_key "
    + "WHERE d.project_ref=? AND d.point='start' AND d.state='pending' AND s.mode='live' AND d.key<>?", ref, except)!.n;
  return { applied, pending };
}

export class SearchProjects {
  private readonly unsaved = new Map<string, Map<string, SearchState>>();

  constructor(private readonly store: EvidenceStore) {}

  private ready() {
    const { modules } = this.store.status();
    if (modules[MODULE] !== "ready" || modules[ROUTING_MODULE] !== "ready")
      throw new EvidenceError("unavailable", "The search records are unavailable.");
  }

  exploratory(run: TeamRun, task: TeamTask) {
    try {
      this.ready();
      return this.store.read(db => {
        const row = readDecision(db, decisionKey(run.id, task.revision, db.index("task", task.id), "start", 1));
        if (row?.state === "applied" && row.projectRef === db.index("project", run.projectId) && row.memberId === task.memberId)
          return row.explore;
      });
    } catch { return undefined; }
  }

  admit(run: Run, facts: AdmissionFacts): Admission {
    this.ready();
    if (this.unsaved.has(run.projectId)) return { admitted: false, condition: 6 };
    return this.store.write((tx): Admission => {
      const ref = tx.index("project", run.projectId);
      const key = decisionKey(run.id, run.revision, tx.index("task", facts.task.decisionKey), "start", 1);
      const row = readDecision(tx, key);
      if (!row || row.mode !== "auto" || row.projectRef !== ref || row.chosenProfileId !== facts.champion.profileId ||
          (row.state !== "pending" && !(row.state === "applied" && row.memberId === facts.champion.memberId)))
        return { admitted: false, condition: 1 };
      if (row.risk !== "normal") return { admitted: false, condition: 2 };
      if (row.explore) return { admitted: false, condition: 5 };
      const { applied, pending } = starts(tx, ref, key);
      const paused = controlOf(tx, ref).paused !== null;
      const result = admit({ ...facts, project: { starts: applied, paused } });
      if (!result.admitted) return result;
      if (facts.policy.mode === "live" && !shareFits(applied, facts.policy.share, pending))
        return { admitted: false, condition: 7 };
      const write = tx.run("INSERT INTO search_starts(decision_key, search_id, project_ref, mode) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
        key, facts.id, ref, result.search.mode);
      return write.changes === 1 ? result : { admitted: false, condition: 6 };
    });
  }

  record(projectId: string, search: SearchState) {
    if (isOpen(search)) return;
    const pending = this.unsaved.get(projectId) ?? new Map<string, SearchState>();
    pending.set(search.id, search);
    this.unsaved.set(projectId, pending);
    this.flush(projectId);
  }

  private flush(projectId: string) {
    const pending = this.unsaved.get(projectId);
    if (!pending) return;
    this.ready();
    for (const [id, search] of pending) {
      this.persist(projectId, search);
      pending.delete(id);
    }
    this.unsaved.delete(projectId);
  }

  private persist(projectId: string, search: SearchState) {
    this.store.write(tx => {
      const ref = tx.index("project", projectId);
      const primary = search.contestants[0]?.gate;
      tx.run("UPDATE search_starts SET state=?, base=?, primary_result=?, gate_ms=? WHERE project_ref=? AND search_id=? AND state IS NULL",
        search.state, search.base?.result ?? null, primary?.result ?? null, primary?.ms ?? null, ref, search.id);
      if (!search.widened || search.mode !== "live") return;
      const added = tx.run("INSERT INTO search_widened(project_ref, search_id, class) "
        + "SELECT project_ref, search_id, ? FROM search_starts WHERE project_ref=? AND search_id=? AND mode='live' ON CONFLICT DO NOTHING",
        search.class ?? "none", ref, search.id);
      if (!added.changes) return;
      const state = controlOf(tx, ref);
      if (state.paused === null && brakeEngaged(widened(tx, ref, state.watermark)))
        tx.run("INSERT INTO search_controls(project_ref, paused, watermark) VALUES(?, 'rescue-rate', ?) "
          + "ON CONFLICT(project_ref) DO UPDATE SET paused=excluded.paused", ref, state.watermark);
    });
  }

  control(projectId: string, pause: boolean) {
    this.ready();
    if (!pause) this.flush(projectId);
    this.store.write(tx => {
      const ref = tx.index("project", projectId), { paused, watermark } = controlOf(tx, ref);
      if ((paused !== null) === pause) return;
      const next = pause ? watermark : tx.get<Count>("SELECT coalesce(max(seq),0) AS n FROM search_widened WHERE project_ref=?", ref)!.n;
      tx.run("INSERT INTO search_controls(project_ref, paused, watermark) VALUES(?, ?, ?) "
        + "ON CONFLICT(project_ref) DO UPDATE SET paused=excluded.paused, watermark=excluded.watermark", ref, pause ? "owner" : null, next);
    });
  }

  window(projectId: string) {
    this.ready();
    return this.store.read(db => {
      const ref = db.index("project", projectId);
      const { paused, watermark } = controlOf(db, ref);
      const reason = this.unsaved.has(projectId) ? "records-unavailable" : paused;
      return { paused: reason !== null, reason, widened: widened(db, ref, watermark) };
    });
  }

  status(projectId: string, share?: number) {
    const window = this.window(projectId);
    return this.store.read(db => {
      const ref = db.index("project", projectId);
      const { applied, pending } = starts(db, ref);
      const results = db.all<{ mode: string; state: string | null; base: string | null; firstResult: string | null; count: number; gateMs: number | null }>(
        "SELECT mode, state, base, primary_result AS firstResult, count(*) AS count, sum(gate_ms) AS gateMs "
        + "FROM search_starts WHERE project_ref=? GROUP BY mode, state, base, primary_result ORDER BY mode, state, base, primary_result", ref);
      const needed = share === undefined ? undefined : appliedStartsNeeded(applied, share, pending);
      return { ...window, of: applied.length, live: applied.filter(Boolean).length, pending, results,
        ...(needed !== undefined && { shareAvailable: needed === 0, appliedStartsNeeded: needed }) };
    });
  }
}
