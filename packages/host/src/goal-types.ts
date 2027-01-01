import { z } from "zod";
import type { GoalCycleUsage, TeamBrief, TeamLineup } from "./team-types.js";
import type { UsageRollup } from "./team-usage.js";
import type { LinearTrackingView } from "./linear-types.js";
import type { AutonomyMode } from "./autonomy.js";
import type { RunAssessment } from "./verdict-types.js";
import { SHARED_INPUT_LIMITS, isScopedPath } from "./schema-primitives.js";
import { signalKinds, type PendingWake } from "./signals/types.js";
import type { GoalDigest } from "./goal-digest.js";

export { isScopedPath };
const scopedPath = z.string().trim().min(1).max(SHARED_INPUT_LIMITS.pathChars).refine(isScopedPath, "Use a repository-relative file or folder, or . for the whole project");
const defaultMaxRuns = 3;
export const goalStandingSchema = z.object({
  shape: z.literal("objective"),
  cadenceMinutes: z.number().int().min(30).max(10080).default(1440),
  wakeOn: z.array(z.enum(signalKinds)).min(1).max(signalKinds.length).refine(kinds => new Set(kinds).size === kinds.length, "List each signal kind once").optional(),
  base: z.enum(["latest", "best"]).optional(),
}).strict();
export const createGoalSchema = z.object({
  requestId: z.uuid(),
  projectId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  linearIssueId: z.union([z.uuid(), z.string().trim().max(100).regex(/^[A-Z][A-Z0-9]*-\d+$/i)]).optional(),
  title: z.string().trim().min(1).max(100),
  objective: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.goalObjectiveChars),
  successCriteria: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.goalSuccessCriteriaChars),
  nonGoals: z.array(z.string().trim().min(1).max(SHARED_INPUT_LIMITS.nonGoalChars)).max(SHARED_INPUT_LIMITS.nonGoals).default([]),
  allowedPaths: z.array(scopedPath).min(1).max(SHARED_INPUT_LIMITS.allowedPaths).default(["."]),
  evidence: z.array(z.string().trim().min(1).max(SHARED_INPUT_LIMITS.evidenceChars)).max(SHARED_INPUT_LIMITS.evidence).default([]),
  maxRuns: z.number().int().min(1).max(10).optional(),
  maxMinutes: z.number().int().min(5).max(1440).default(60),
  extendMinutes: z.number().int().min(0).max(240).optional(),
  maxTotalMinutes: z.number().int().max(1440).optional(),
  maxMembers: z.number().int().min(4).max(200).default(24),
  parallelism: z.number().int().min(1).max(4).default(3),
  standing: goalStandingSchema.optional(),
}).strict().refine(value => value.maxTotalMinutes === undefined || value.maxTotalMinutes >= value.maxMinutes, { path: ["maxTotalMinutes"], message: "The total time ceiling cannot be shorter than the time limit." })
  .refine(value => value.standing === undefined || value.maxRuns === undefined, { path: ["maxRuns"], message: "A standing goal has no cycle limit. Omit maxRuns." });
export type CreateGoal = z.infer<typeof createGoalSchema>;
export function parseCreateGoal(input: unknown): CreateGoal {
  const parsed = createGoalSchema.parse(input);
  if (parsed.standing || parsed.maxRuns !== undefined) return parsed;
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(createGoalSchema.shape)) {
    if (key === "maxRuns") ordered.maxRuns = defaultMaxRuns;
    else if (Object.hasOwn(parsed, key)) ordered[key] = parsed[key as keyof CreateGoal];
  }
  return ordered as CreateGoal;
}
export type CycleClass = "reviewed" | "no-change" | "failed" | "excluded";
export type GoalReasonCode = "supervised-mode" | "repeated-failures" | "external-operation" | "time-limit";
export interface CycleWake { signalIds: string[]; dropped: number; owner?: true }
export const goalActionSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1) }).strict();
export const goalExtendSchema = goalActionSchema.extend({ minutes: z.number().int().min(5).max(1440) }).strict();
export const goalSteerSchema = goalActionSchema.extend({ text: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.steeringChars) }).strict();
export const goalResumeSchema = goalActionSchema.extend({ text: goalSteerSchema.shape.text.optional() }).strict();
interface GoalOutcomeInputBase {
  requestId: string;
  revision: number;
  summary: string;
  evidence: string;
}
export type GoalOutcomeInput =
  | (GoalOutcomeInputBase & {
      result: "achieved" | "not-achieved" | "inconclusive";
      verdictId?: string;
      continue?: never;
    })
  | (GoalOutcomeInputBase & {
      result: "not-achieved";
      verdictId: string;
      continue: true;
    });
const goalOutcomeDetailsShape = {
  summary: z.string().trim().min(1).max(4000),
  evidence: z.string().trim().min(1).max(8000),
};
export const goalOutcomeSchema: z.ZodType<GoalOutcomeInput> = z.union([
  z.object({
    ...goalActionSchema.shape,
    result: z.enum(["achieved", "not-achieved", "inconclusive"]),
    ...goalOutcomeDetailsShape,
    verdictId: z.uuid().optional(),
  }).strict(),
  z.object({
    ...goalActionSchema.shape,
    result: z.literal("not-achieved"),
    ...goalOutcomeDetailsShape,
    verdictId: z.uuid(),
    continue: z.literal(true),
  }).strict(),
]);
export type GoalAssessment = RunAssessment & { progress: number };
export type GoalStatus = "running" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "no-opportunity" | "limit-reached" | "cancelled" | "achieved";
export interface GoalCycle {
  autonomy?: AutonomyMode;
  teamId: string;
  cycle: number;
  startedFrom?: number;
  goalRevision: number;
  status: string;
  startedAt: string;
  finishedAt?: string;
  baseCommit?: string;
  headCommit?: string;
  branch?: string;
  workspace?: string;
  brief?: TeamBrief;
  reason?: string;
  memberCount: number;
  usage?: GoalCycleUsage;
  lineup?: TeamLineup;
  deadlineStop?: { at: string; fuseOpen?: true };
  class?: CycleClass;
  assessment?: GoalAssessment;
  supersededVerdictIds?: string[];
  settledAt?: string;
  wake?: CycleWake;
}
export interface ProductGoal extends Omit<CreateGoal, "requestId"> {
  linearTracking?: boolean;
  linear?: LinearTrackingView;
  id: string;
  revision: number;
  status: GoalStatus;
  stopReason?: "deadline" | "member-limit" | "provisional-met";
  blockedAt?: string;
  deadlineContinuation?: boolean;
  reason?: string;
  createdAt: string;
  updatedAt: string;
  deadlineAt: string;
  ceilingAt?: string;
  lineup: TeamLineup;
  autonomy?: AutonomyMode;
  activeTeamId?: string;
  cycles: GoalCycle[];
  memberCount: number;
  usage?: UsageRollup;
  cycleTotals?: Record<CycleClass, number>;
  foldedUsage?: UsageRollup;
  foldedMembers?: number;
  failedCycles?: number;
  reasonCode?: GoalReasonCode;
  signalCursor?: number;
  pendingWake?: PendingWake;
  nextCycleAt?: string;
  nextBase?: { cycle: number; reason: string };
  steering: { text: string; revision: number; at: string }[];
  events: { at: string; text: string }[];
  outcomes: { result: "achieved" | "not-achieved" | "inconclusive"; summary: string; evidence: string; at: string; revision: number; verdictId?: string }[];
  digest?: GoalDigest;
}
