import { Worker } from "node:worker_threads";
import { replyDeadline } from "./deadline.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { EvidenceDb, EvidenceTx } from "./evidence/types.js";
import { areaNames, priorCells, writePriors, type PriorTask } from "./eval-priors.js";
import { comparisonStats, type StatInput, type StatTask, type StatTrial } from "./eval-stats.js";
import { EVAL_TRIALS_MODULE, jobRows, REPORT_KEEP_DAYS, type JobTrialRow } from "./eval-trial-store.js";
import {
  EVAL_MODULE,
  type CapturedPayload, type ComparisonPin, type ComparisonReport, type ComparisonStats, type EvalJobReason, type EvalRefusal,
  type PromptOrigin, type TrialJobPayload,
} from "./eval-types.js";
import { capabilityTrackSchema, type CapabilityTrack } from "./task-features.js";
import type { Config } from "./types.js";

export const REPORT_SESSION_WAIT_MS = 86_400_000;
export const REPORT_DUE_SQL = "SELECT job_id, project_ref, kind, status, reason, finished_at, payload FROM eval_jobs WHERE reported_at IS NULL "
  + "AND kind != 'validate' AND finished_at IS NOT NULL ORDER BY finished_at, job_id LIMIT 20";
export const SESSIONS_HELD_SQL = "SELECT 1 AS held FROM eval_trials WHERE job_id = ? AND session_id IS NOT NULL LIMIT 1";
const TASK_GROUPS_SQL = " FROM eval_tasks t LEFT JOIN eval_groups g ON g.group_id = t.group_id "
  + "LEFT JOIN eval_groups r ON r.group_id = g.root_id WHERE t.task_id IN (…)";
export const REPORT_TASKS_SQL = "SELECT t.task_id, t.area_ref, t.prompt_origin, t.kind, t.payload, COALESCE(r.holdout, 0) AS holdout" + TASK_GROUPS_SQL;
const HOLDOUT_SQL = "SELECT t.task_id" + TASK_GROUPS_SQL + " AND r.holdout = 1";

const DAY_MS = 86_400_000;
const TASKS_MAX = 200;
const TRIALS_PER_TASK_DEFAULT = 3;
const WORKER_TIMEOUT_MS = 60_000;
const OTHER_AREA = "other";
const UNREADABLE_LOG = "Eval report unreadable.";

class WorkerTimeoutError extends Error {}

type Project = Config["projects"][number];
type DueRow = { job_id: string; project_ref: string; kind: "baseline" | "compare" | "confirm"; status: ComparisonReport["status"];
  reason: EvalJobReason | null; finished_at: string; payload: string };
type TaskSqlRow = { task_id: string; area_ref: string | null; prompt_origin: PromptOrigin | null; kind: string | null; payload: string; holdout: number };

let unreadableLogged = false;
let workerFailureLogged = false;

function logUnreadable(): void {
  if (unreadableLogged) return;
  unreadableLogged = true;
  console.warn(UNREADABLE_LOG);
}

const tasksSql = (sql: string, count: number): string => sql.replace("(…)", `(${Array.from({ length: count }, () => "?").join(", ")})`);

function taskRows(db: EvidenceDb, ids: readonly string[]): Map<string, TaskSqlRow> {
  const rows = new Map<string, TaskSqlRow>();
  if (ids.length === 0) return rows;
  for (const row of db.all<TaskSqlRow>(tasksSql(REPORT_TASKS_SQL, ids.length), ...ids)) rows.set(row.task_id, row);
  return rows;
}

function holdoutChanged(db: EvidenceDb, tasks: StatTask[]): boolean {
  if (!tasks.length) return false;
  const ids = tasks.map(task => task.key);
  const current = new Set(db.all<{ task_id: string }>(tasksSql(HOLDOUT_SQL, ids.length), ...ids).map(row => row.task_id));
  return tasks.some(task => current.has(task.key) !== !task.leftHoldout);
}

function minutesOf(row: JobTrialRow): number | null {
  if (row.startedAt === null || row.endedAt === null) return null;
  const minutes = (Date.parse(row.endedAt) - Date.parse(row.startedAt)) / 60_000;
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : null;
}

function matchesPin(row: JobTrialRow, pin: ComparisonPin | undefined): boolean {
  return pin !== undefined && row.profileEpoch === pin.profileEpoch && row.promptVersion === pin.promptVersion;
}

function statTrial(row: JobTrialRow, pin: ComparisonPin, configuration: number): StatTrial {
  return {
    configuration,
    slot: row.slot,
    ending: row.ending as NonNullable<JobTrialRow["ending"]>,
    resolved: row.resolved === true,
    matches: matchesPin(row, pin),
    tokens: row.tokens,
    spentUsd: row.spentUsd,
    cost: row.cost,
    minutes: minutesOf(row),
  };
}

type Step = "reported" | "waiting" | "idle";
type Stats = ComparisonStats | "unreadable";
type Draft = { input: StatInput; details: Omit<ComparisonReport, keyof ComparisonStats> };
type Priors = { jobId: string; projectId: string; cells: ReturnType<typeof priorCells> };
type Prepared = { report?: Draft | "unreadable"; unreadable: boolean; priors?: Priors };
type Pending = { jobId: string; input: StatInput; finish: (stats: Stats) => Step };

function runStats(input: StatInput): Stats {
  try { return comparisonStats(input); } catch { return "unreadable"; }
}

function buildReport(db: EvidenceDb, due: DueRow, payload: TrialJobPayload, project: Project | undefined, at: string): Draft | "unreadable" {
  const confirm = due.kind === "confirm";
  const ids = payload.tasks;
  const pins = payload.pins;
  const configurations = payload.request.configurations;
  if (ids === undefined || pins === undefined || ids.length > TASKS_MAX || pins.length !== configurations.length) return "unreadable";
  const rows = jobRows(db, due.job_id).filter(row => row.state === "final" && row.ending !== null);
  const known = taskRows(db, ids);
  const names = project === undefined ? new Map<string, string>() : areaNames(db, project);
  const byTask = new Map<string, StatTrial[]>();
  for (const row of rows) {
    const configuration = pins.findIndex(pin => pin.configRef === row.configRef);
    const pin = pins[configuration];
    if (pin === undefined) continue;
    const list = byTask.get(row.taskId) ?? [];
    list.push(statTrial(row, pin, configuration));
    byTask.set(row.taskId, list);
  }
  const tasks: StatTask[] = ids.map(id => {
    const row = known.get(id);
    return {
      key: id,
      area: (row?.area_ref == null ? undefined : names.get(row.area_ref)) ?? OTHER_AREA,
      promptOrigin: row?.prompt_origin ?? null,
      leftHoldout: confirm && (row === undefined || row.holdout !== 1),
      trials: byTask.get(id) ?? [],
    };
  });
  return {
    input: {
      seed: due.job_id,
      configurations: configurations.length,
      trialsPerTask: payload.request.trialsPerTask ?? TRIALS_PER_TASK_DEFAULT,
      plannedTasks: ids.length,
      tasks,
    },
    details: {
      jobId: due.job_id,
      projectId: payload.projectId,
      kind: confirm ? "confirm" : "compare",
      set: confirm ? "holdout" : "dev",
      source: "replay",
      metric: "resolved",
      status: due.status,
      reason: due.reason,
      generatedAt: at,
      configurations: configurations.map((configuration, index) => ({
        index,
        profileId: configuration.profile.id,
        provider: configuration.profile.provider,
        profileEpoch: (pins[index] as ComparisonPin).profileEpoch,
        promptVersion: (pins[index] as ComparisonPin).promptVersion,
      })),
    },
  };
}

function writeReport(tx: EvidenceTx, due: DueRow, report: ComparisonReport | undefined, at: string): void {
  const expires = new Date(Date.parse(at) + REPORT_KEEP_DAYS * DAY_MS).toISOString();
  tx.run("INSERT OR IGNORE INTO eval_reports (job_id, project_ref, kind, state, generated_at, expires_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
    due.job_id, due.project_ref, due.kind, report === undefined ? "unreadable" : "ready", at, expires,
    tx.seal("eval_reports", due.job_id, report ?? {}));
}

function priorTrack(db: EvidenceDb, row: TaskSqlRow): CapabilityTrack | undefined {
  try {
    const payload = db.open<Pick<CapturedPayload, "features">>("eval_tasks", row.task_id, row.payload);
    return capabilityTrackSchema.safeParse(payload.features?.track).data;
  } catch {
    return undefined;
  }
}

function priorTasks(db: EvidenceDb, known: ReadonlyMap<string, TaskSqlRow>, holdout: boolean): Map<string, PriorTask> {
  const tasks = new Map<string, PriorTask>();
  for (const [id, row] of known) {
    if (holdout && row.holdout !== 1) continue;
    tasks.set(id, { areaRef: row.area_ref, kind: row.kind, track: priorTrack(db, row), promptOrigin: row.prompt_origin });
  }
  return tasks;
}

export class ComparisonPass {
  private readonly store: EvidenceStore;
  private readonly config: Pick<Config, "projects">;
  private readonly now: () => string;
  private readonly failedOnce = new Map<string, "timeout" | "unavailable">();
  private worker?: Worker;
  private closed = false;

  constructor(options: { store: EvidenceStore; config: Pick<Config, "projects">; now?: () => string }) {
    this.store = options.store;
    this.config = options.config;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    void this.worker?.terminate();
    this.failedOnce.clear();
  }

  private async workerStats(input: StatInput): Promise<Stats> {
    const source = import.meta.url.endsWith(".ts");
    const worker = new Worker(new URL(source ? "./eval-stats-worker.ts" : "./eval-stats-worker.js", import.meta.url), {
      workerData: input,
      execArgv: source ? ["--import", import.meta.resolve("tsx")] : [],
    });
    this.worker = worker;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Stats>((resolve, reject) => {
        timer = replyDeadline(WORKER_TIMEOUT_MS, () => reject(new WorkerTimeoutError("Eval statistics timed out")));
        let result: Stats | undefined;
        worker.once("message", (stats: Stats) => { result = stats; });
        worker.once("messageerror", reject);
        worker.once("error", reject);
        worker.once("exit", code => {
          if (code === 0 && result !== undefined) resolve(result);
          else reject(new Error("Eval worker exited without statistics"));
        });
      });
    } catch (error) {
      if (!this.closed) void worker.terminate();
      throw error;
    } finally {
      clearTimeout(timer);
      this.worker = undefined;
    }
  }

  step(): Step {
    try {
      const pending = this.next();
      return typeof pending === "string" ? pending : pending.finish(runStats(pending.input));
    } catch {
      return "waiting";
    }
  }

  async stepAsync(): Promise<Step> {
    if (this.closed) return "idle";
    if (this.worker) return "waiting";
    try {
      const pending = this.next();
      if (typeof pending === "string") return pending;
      let stats: Stats;
      try {
        stats = await this.workerStats(pending.input);
        this.failedOnce.delete(pending.jobId);
      } catch (error) {
        if (this.closed) return "idle";
        const prior = this.failedOnce.get(pending.jobId);
        const failure = error instanceof WorkerTimeoutError ? "timeout" : "unavailable";
        if (!prior || (failure === "timeout" && prior !== "timeout")) {
          this.failedOnce.set(pending.jobId, failure);
          return "waiting";
        }
        this.failedOnce.delete(pending.jobId);
        if (prior === "timeout") return pending.finish("unreadable");
        if (!workerFailureLogged) {
          workerFailureLogged = true;
          console.warn("The eval worker failed twice. The host will compute these statistics synchronously.");
        }
        stats = runStats(pending.input);
      }
      return pending.finish(stats);
    } catch {
      return "waiting";
    }
  }

  private next(): Pending | Step {
    if (this.closed) return "idle";
    const modules = this.store.status().modules;
    if (modules[EVAL_MODULE] !== "ready" || modules[EVAL_TRIALS_MODULE] !== "ready") return "idle";
    const at = this.now();
    const next = this.store.read(db => {
      const candidates = db.all<DueRow>(REPORT_DUE_SQL);
      for (const due of candidates) {
        const waited = Date.parse(at) - Date.parse(due.finished_at) >= REPORT_SESSION_WAIT_MS;
        if (!waited && db.get(SESSIONS_HELD_SQL, due.job_id) !== undefined) continue;
        return { due, prepared: this.prepare(db, due, at) };
      }
      return candidates.length === 0 ? "idle" as const : "waiting" as const;
    });
    if (typeof next === "string") return next;
    const { due, prepared } = next;
    const draft = prepared.report;
    if (!draft || draft === "unreadable") return this.report(due, at, prepared, draft);
    return {
      jobId: due.job_id,
      input: draft.input,
      finish: stats => stats === "unreadable"
        ? this.report(due, at, { unreadable: true }, "unreadable")
        : this.report(due, at, prepared, { ...stats, ...draft.details }),
    };
  }

  private report(due: DueRow, at: string, prepared: Prepared, report: ComparisonReport | "unreadable" | undefined): Step {
    if (this.closed) return "idle";
    return this.store.write(tx => {
      const draft = prepared.report;
      if (due.kind === "confirm" && draft && draft !== "unreadable" && holdoutChanged(tx, draft.input.tasks)) return "waiting";
      if (tx.run("UPDATE eval_jobs SET reported_at = ? WHERE job_id = ? AND reported_at IS NULL", at, due.job_id).changes === 0) return "idle";
      if (report !== undefined) writeReport(tx, due, report === "unreadable" ? undefined : report, at);
      if (prepared.unreadable) logUnreadable();
      if (prepared.priors !== undefined) writePriors(tx, { ...prepared.priors, at }, due.kind === "confirm" ? "holdout" : "dev");
      return "reported";
    });
  }

  private prepare(db: EvidenceDb, due: DueRow, at: string): Prepared {
    let payload: TrialJobPayload | undefined;
    try {
      payload = db.open<TrialJobPayload>("eval_jobs", due.job_id, due.payload);
    } catch {
      payload = undefined;
    }
    const comparison = due.kind !== "baseline";
    if (payload === undefined) return comparison ? { report: "unreadable", unreadable: true } : { unreadable: false };
    const project = this.config.projects.find(item => item.id === payload.projectId);
    let report: Draft | "unreadable" | undefined;
    if (comparison) {
      try {
        report = buildReport(db, due, payload, project, at);
      } catch {
        report = "unreadable";
      }
      if (report === "unreadable") return { report, unreadable: true };
    }
    const cells = this.priors(db, due, payload);
    if (cells === undefined) return { report, unreadable: true };
    return { report, unreadable: false, priors: { jobId: due.job_id, projectId: payload.projectId, cells } };
  }

  private priors(db: EvidenceDb, due: DueRow, payload: TrialJobPayload): ReturnType<typeof priorCells> | undefined {
    try {
      const confirm = due.kind === "confirm";
      const pins = confirm ? new Map(payload.pins?.map(pin => [pin.configRef, pin])) : null;
      const rows = jobRows(db, due.job_id).filter(row => !row.reused && (pins === null || matchesPin(row, pins.get(row.configRef))));
      const ids = payload.tasks ?? [...new Set(rows.map(row => row.taskId))].sort().slice(0, TASKS_MAX);
      const known = taskRows(db, ids);
      return priorCells(payload.request.configurations, rows, priorTasks(db, known, confirm));
    } catch {
      return undefined;
    }
  }
}

export function reportFor(db: EvidenceDb, jobId: string): ComparisonReport | EvalRefusal {
  const stored = db.get<{ state: "ready" | "unreadable"; payload: string }>("SELECT state, payload FROM eval_reports WHERE job_id = ?", jobId);
  if (stored !== undefined) {
    if (stored.state === "ready") {
      try {
        return db.open<ComparisonReport>("eval_reports", jobId, stored.payload);
      } catch {
        return { status: 409, code: "report-unreadable" };
      }
    }
    return { status: 409, code: "report-unreadable" };
  }
  const job = db.get<{ kind: string }>("SELECT kind FROM eval_jobs WHERE job_id = ?", jobId);
  if (job === undefined) return { status: 404, code: "unknown-job" };
  if (job.kind === "validate" || job.kind === "baseline") return { status: 409, code: "no-report" };
  return { status: 409, code: "report-not-ready" };
}
