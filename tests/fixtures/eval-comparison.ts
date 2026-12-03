import type { EvidenceStore } from "../../packages/host/src/evidence/store.js";
import { finishTrial, insertTrial, openTrialCounts, startTrial } from "../../packages/host/src/eval-trial-store.js";
import { configRef, TRIAL_HARNESS_VERSION, trialPromptVersion } from "../../packages/host/src/eval-trial-rules.js";
import type { ComparisonPin, TrialConfiguration, TrialGrade, TrialJobPayload } from "../../packages/host/src/eval-types.js";
import type { TeamModelProfile } from "../../packages/host/src/team-types.js";

export const NOW = "2026-11-14T12:00:00.000Z";
export const PROJECT = "project-report-1";

const profile = (id: string, model: string) => ({ id, label: id, provider: "claude", model, effort: "high", tier: "strong" }) as TeamModelProfile;
export const PROFILE_A = profile("profile-a", "model-a");
export const PROFILE_B = profile("profile-b", "model-b");
const configuration = (item: TeamModelProfile): TrialConfiguration => ({ profile: item, guidance: "as-of-base", knowledge: "none" });
export const CONFIG_A = configuration(PROFILE_A);
export const CONFIG_B = configuration(PROFILE_B);

const taskId = (n: number) => `captured:t${String(n).padStart(3, "0")}`;
export const groupId = (n: number) => `group-alpha-${String(n).padStart(2, "0")}`;

export function seedTasks(f: { store: EvidenceStore }, count: number, holdout: boolean): string[] {
  const ids: string[] = [];
  f.store.write(tx => {
    const ref = tx.index("project", PROJECT);
    for (let i = 0; i < count; i += 1) {
      tx.run(
        "INSERT INTO eval_groups (group_id, kind, project_ref, root_id, created_at, holdout, set_at) VALUES (?, 'run', ?, ?, ?, ?, ?)",
        groupId(i), ref, groupId(i), NOW, holdout ? 1 : 0, holdout ? NOW : null,
      );
      tx.run(
        "INSERT INTO eval_tasks (task_id, origin, run_id, member_id, project_ref, state, material, base, captured_at, checked_at, payload, "
        + "group_id, prompt_origin, area_ref, kind) VALUES (?, 'captured', 'run', 'member', ?, 'valid', 'stored', 'proven', ?, ?, '{}', ?, "
        + "'assignment', ?, 'bugfix')",
        taskId(i), ref, NOW, NOW, groupId(i), tx.index("area", "core"),
      );
      ids.push(taskId(i));
    }
  });
  return ids;
}

const pinsFor = (configs: TrialConfiguration[]): ComparisonPin[] =>
  configs.map(item => ({ configRef: configRef(item), profileEpoch: 1, promptVersion: trialPromptVersion(item.profile) }));

type JobSeed = { jobId: string; kind: "baseline" | "compare" | "confirm"; tasks: string[]; configs?: TrialConfiguration[];
  finishedAt?: string | null; status?: string; rawPayload?: string; sealedPayload?: unknown };

export function seedJob(f: { store: EvidenceStore }, seed: JobSeed): void {
  const configs = seed.configs ?? [CONFIG_A, CONFIG_B];
  const comparison = seed.kind !== "baseline";
  const finishedAt = seed.finishedAt === undefined ? NOW : seed.finishedAt;
  f.store.write(tx => {
    const payload: TrialJobPayload = {
      projectId: PROJECT,
      request: comparison
        ? { kind: seed.kind as "compare" | "confirm", configurations: configs, trialsPerTask: 3, limits: { maxTrials: 1000, maxWallMinutes: 600 } }
        : { kind: "baseline", configurations: configs, trialsPerTask: 3, limits: { maxTrials: 1000, maxWallMinutes: 600 } },
      requestDigest: "digest",
      jobDigest: "digest",
      ...(comparison ? { tasks: seed.tasks, pins: pinsFor(configs) } : {}),
    };
    tx.run(
      "INSERT INTO eval_jobs (job_id, project_ref, kind, status, reason, request_id, created_at, expires_at, finished_at, updated_at, payload) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      seed.jobId, tx.index("project", PROJECT), seed.kind, seed.status ?? "completed", finishedAt === null ? null : "done", seed.jobId,
      NOW, NOW, finishedAt, NOW, seed.rawPayload ?? tx.seal("eval_jobs", seed.jobId, seed.sealedPayload ?? payload),
    );
    openTrialCounts(tx, seed.jobId, { tasks: seed.tasks.length, trials: 0 });
  });
}

export function seedTrials(f: { store: EvidenceStore }, jobId: string, tasks: string[], rows: number[][], options: { configs?: TrialConfiguration[]; session?: string } = {}): string[] {
  const configs = options.configs ?? [CONFIG_A, CONFIG_B];
  const trialIds: string[] = [];
  f.store.write(tx => {
    tasks.forEach((task, i) => {
      configs.forEach((item, c) => {
        for (let slot = 0; slot < 3; slot += 1) {
          const trialId = `trial-${jobId}-${i}-${c}-${slot}`;
          trialIds.push(trialId);
          const grade: TrialGrade = { ending: "graded", expectedPassed: 1, expectedTotal: 1, guardPassed: true,
            resolved: slot < (rows[c]?.[i] ?? 0), overwritten: 0, diff: null, isolation: "isolated" };
          insertTrial(tx, { trialId, jobId, taskId: task, configRef: configRef(item), harness: TRIAL_HARNESS_VERSION, slot, attempt: 0,
            projectId: PROJECT, configuration: item, keepDays: 365 }, NOW);
          startTrial(tx, trialId, NOW);
          finishTrial(tx, trialId, { grade, configId: "config-id", profileEpoch: 1, sessionId: options.session ?? null, patchKeepDays: 90 }, NOW);
        }
      });
    });
  });
  return trialIds;
}
