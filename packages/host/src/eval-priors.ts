import { createHash } from "node:crypto";
import type { ProfileKey } from "./config-identity.js";
import type { EvidenceDb, EvidenceTx } from "./evidence/types.js";
import { configRef, trialProfileKey } from "./eval-trial-rules.js";
import { EVAL_TRIALS_MODULE, EVAL_TRIALS_VERSION, REPORT_KEEP_DAYS, type JobTrialRow } from "./eval-trial-store.js";
import { VOID_ENDINGS, type EvalSet, type PromptOrigin, type ReplayPrior, type TrialConfiguration } from "./eval-types.js";
import type { EvalPriorInput } from "./routing-types.js";
import type { CapabilityTrack } from "./task-features.js";

export const PRIOR_KEEP_DAYS = REPORT_KEEP_DAYS, PRIORS_MAX = 500;
const PROJECT_PRIORS = "SELECT * FROM eval_priors WHERE project_ref = ?";
const NEWEST_PRIORS = " ORDER BY generated_at DESC, prior_id LIMIT 500";
export const PRIORS_SQL = PROJECT_PRIORS + NEWEST_PRIORS;
const SET_PRIORS_SQL = PROJECT_PRIORS + " AND set_kind = ?" + NEWEST_PRIORS;
const HOLDOUT_PRIORS_SQL = "SELECT area_ref AS areaRef, kind, track, profile_epoch AS profileEpoch, prompt_version AS promptVersion, "
  + "trials, resolved, generated_at AS generatedAt "
  + "FROM eval_priors WHERE project_ref = ? AND provider = ? AND model IS ? AND effort IS ? AND set_kind = 'holdout' "
  + "AND expires_at >= ? ORDER BY generated_at DESC, prior_id";

const DAY_MS = 86_400_000;
const OTHER_AREA = "other";
const BUILT_IN_AREAS = ["mixed", "root"] as const;
type PriorProject = { id: string; team?: { features?: { areas?: readonly { id: string }[] } } };

export type PriorTask = { areaRef: string | null; kind: string | null; track?: CapabilityTrack; promptOrigin: PromptOrigin | null };
export type PriorCell = {
  configuration: number; profileId: string; provider: string; model: string | null; effort: string | null;
  areaRef: string | null; kind: string | null; track: CapabilityTrack | null; promptOrigin: PromptOrigin; profileEpoch: number; promptVersion: string;
  tasks: number; trials: number; resolved: number;
};

type PriorRow = {
  prior_id: string; job_id: string; project_ref: string; configuration: number; profile_id: string; provider: string;
  model: string | null; effort: string | null; profile_epoch: number; prompt_version: string; area_ref: string | null;
  kind: string | null; track: CapabilityTrack | null; prompt_origin: PromptOrigin; tasks: number; trials: number; resolved: number; generated_at: string; set_kind: EvalSet;
};

const keyOf = (cell: Pick<PriorCell, "configuration" | "areaRef" | "kind" | "track" | "promptOrigin" | "profileEpoch" | "promptVersion">) =>
  JSON.stringify([cell.configuration, cell.areaRef, cell.kind, cell.promptOrigin, cell.profileEpoch, cell.promptVersion, ...(cell.track ? [cell.track] : [])]);

export function priorCells(configurations: readonly TrialConfiguration[], rows: readonly JobTrialRow[], tasks: ReadonlyMap<string, PriorTask>): PriorCell[] {
  const indexOf = new Map(configurations.map((configuration, index) => [configRef(configuration), index]));
  const cells = new Map<string, PriorCell & { taskIds: Set<string> }>();
  for (const row of rows) {
    if (row.state !== "final" || row.ending === null || VOID_ENDINGS.includes(row.ending)) continue;
    if (row.isolation !== "isolated") continue;
    if (row.configId === null || row.profileEpoch === null || row.promptVersion === null) continue;
    const index = indexOf.get(row.configRef);
    const task = tasks.get(row.taskId);
    if (index === undefined || task === undefined || task.promptOrigin === null) continue;
    const base = { configuration: index, areaRef: task.areaRef, kind: task.kind, track: task.track ?? null, promptOrigin: task.promptOrigin,
      profileEpoch: row.profileEpoch, promptVersion: row.promptVersion };
    const key = keyOf(base);
    let cell = cells.get(key);
    if (cell === undefined) {
      const configuration = configurations[index]!;
      const profile = trialProfileKey(configuration.profile);
      cell = { ...base, profileId: configuration.profile.id, provider: profile.provider, model: profile.model, effort: profile.effort,
        tasks: 0, trials: 0, resolved: 0, taskIds: new Set() };
      cells.set(key, cell);
    }
    cell.taskIds.add(row.taskId);
    cell.trials += 1;
    if (row.resolved === true) cell.resolved += 1;
  }
  return [...cells.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, { taskIds, ...cell }]) => ({ ...cell, tasks: taskIds.size }));
}

export function writePriors(tx: EvidenceTx, input: { jobId: string; projectId: string; cells: readonly PriorCell[]; at: string }, setKind: EvalSet = "dev"): number {
  const project = tx.index("project", input.projectId);
  const expires = new Date(Date.parse(input.at) + PRIOR_KEEP_DAYS * DAY_MS).toISOString();
  let written = 0;
  for (const cell of input.cells) {
    const priorId = createHash("sha256").update(`${input.jobId}\n${keyOf(cell)}`, "utf8").digest("hex");
    const result = tx.run(
      "INSERT OR IGNORE INTO eval_priors (prior_id, job_id, project_ref, configuration, profile_id, provider, model, effort, profile_epoch, "
      + "prompt_version, area_ref, kind, track, prompt_origin, tasks, trials, resolved, generated_at, expires_at, set_kind) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      priorId, input.jobId, project, cell.configuration, cell.profileId, cell.provider, cell.model, cell.effort, cell.profileEpoch,
      cell.promptVersion, cell.areaRef, cell.kind, cell.track, cell.promptOrigin, cell.tasks, cell.trials, cell.resolved, input.at, expires, setKind);
    written += result.changes;
  }
  return written;
}

export function readPriors(db: EvidenceDb, project: PriorProject, set?: EvalSet): ReplayPrior[] {
  const names = areaNames(db, project);
  const projectRef = db.index("project", project.id);
  const rows = set === undefined ? db.all<PriorRow>(PRIORS_SQL, projectRef) : db.all<PriorRow>(SET_PRIORS_SQL, projectRef, set);
  return rows.map(row => ({
    projectId: project.id,
    profileId: row.profile_id,
    profile: { provider: row.provider, model: row.model, effort: row.effort },
    profileEpoch: row.profile_epoch,
    promptVersion: row.prompt_version,
    role: "implementer",
    area: (row.area_ref === null ? undefined : names.get(row.area_ref)) ?? OTHER_AREA,
    kind: row.kind,
    ...(row.track ? { track: row.track } : {}),
    tasks: row.tasks,
    trials: row.trials,
    resolved: row.resolved,
    source: "replay",
    set: row.set_kind,
    promptOrigin: row.prompt_origin,
    generatedAt: row.generated_at,
    jobId: row.job_id,
  }));
}

export function readHoldoutPriorsForProfile(db: EvidenceDb, projectRef: string, identity: ProfileKey, nowIso: string): EvalPriorInput[] {
  if (!db.get("SELECT 1 FROM pragma_table_info('eval_priors') WHERE name = 'track'")) return [];
  if (db.get("SELECT 1 FROM schema_modules WHERE name = ? AND version > ?", EVAL_TRIALS_MODULE, EVAL_TRIALS_VERSION)) return [];
  return db.all<EvalPriorInput>(HOLDOUT_PRIORS_SQL, projectRef, identity.provider, identity.model, identity.effort, nowIso);
}

export function areaNames(db: EvidenceDb, project: PriorProject): Map<string, string> {
  const names = new Map<string, string>();
  for (const area of project.team?.features?.areas ?? []) names.set(db.index("area", area.id), area.id);
  for (const builtIn of BUILT_IN_AREAS) names.set(db.index("area", builtIn), builtIn);
  return names;
}
