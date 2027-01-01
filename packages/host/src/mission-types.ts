import type { ConnectorSource } from "./mcp-types.js";
import { z } from "zod";
import { antigravityTeamModelProfileSchema, blockerEvidenceSchema, claudeTeamModelProfileSchema, refusedPlanSchema, teamLineupSchema, type GithubReviewSource, type TeamLineup, type TeamModelProfile, type TeamStatus } from "./team-types.js";
import type { Provider } from "./types.js";
import type { StoredRollup, UsageRollup } from "./team-usage.js";
import { projectGroupIdSchema } from "./project-group-types.js";
import { questionRecommendationSchema, refineQuestion, requiredQuestionRecommendationSchema, type DecisionRecommendation } from "./question-recommendation.js";
import { questionInterruptSchema, type QuestionInterruptKind } from "./autonomous-questions.js";
import type { AutonomyMode } from "./autonomy.js";

const missionCoordinatorProviderSchema = z.enum(["claude", "antigravity"]);
export type MissionCoordinatorProvider = z.infer<typeof missionCoordinatorProviderSchema>;
export function parseMissionCoordinatorProvider(provider: Provider): MissionCoordinatorProvider {
  const parsed = missionCoordinatorProviderSchema.safeParse(provider);
  if (!parsed.success) throw new Error("Mission coordinators require Claude Code or Antigravity.");
  return parsed.data;
}
const missionCoordinatorProfileSchema = z.discriminatedUnion("provider", [
  claudeTeamModelProfileSchema.extend({ tier: z.literal("strong") }),
  antigravityTeamModelProfileSchema.extend({ tier: z.literal("strong") }),
]);
export type MissionCoordinatorProfile = z.infer<typeof missionCoordinatorProfileSchema>;
export type MissionLineup = Omit<TeamLineup, "coordinator" | "reviewer"> & {
  coordinator: MissionCoordinatorProfile;
  reviewer: TeamModelProfile & { tier: "strong" };
};
export const missionLineupSchema: z.ZodType<MissionLineup> = teamLineupSchema.superRefine((lineup, context) => {
  if (!missionCoordinatorProviderSchema.safeParse(lineup.coordinator.provider).success) {
    context.addIssue({
      code: "custom",
      path: ["coordinator", "provider"],
      message: lineup.coordinator.provider === "codex"
        ? "Mission coordinators require Claude Code or Antigravity. Codex merges inherited MCP server tables and cannot be restricted to reading and reporting."
        : "Mission coordinators require Claude Code or Antigravity.",
    });
  }
  if (lineup.coordinator.tier !== "strong")
    context.addIssue({ code: "custom", path: ["coordinator", "tier"], message: "A mission coordinator must be a strong profile." });
  if (lineup.reviewer.tier !== "strong")
    context.addIssue({ code: "custom", path: ["reviewer", "tier"], message: "A mission reviewer must be a strong profile." });
}) as unknown as z.ZodType<MissionLineup>;

const subtaskId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

export const createMissionSchema = z.object({
  requestId: z.uuid(),
  groupId: projectGroupIdSchema,
  title: z.string().trim().min(1).max(100).optional(),
  objective: z.string().trim().min(1).max(24000),
  maxSubtasks: z.number().int().min(1).max(12).default(8),
  maxMinutes: z.number().int().min(5).max(1440).default(240),
  checkouts: z.array(z.string().regex(/^[a-z0-9-]{1,80}$/)).max(64).optional(),
  mode: z.literal("answer").optional(),
}).strict();
export type CreateMission = z.infer<typeof createMissionSchema>;
export const missionActionSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1) }).strict();
export const missionTextSchema = missionActionSchema.extend({ text: z.string().trim().min(1).max(8000) }).strict();
export const missionExtendSchema = missionActionSchema.extend({ minutes: z.number().int().min(5).max(1440) }).strict();

const missionSubtaskPlanSchema = z.object({
  id: subtaskId,
  repoProjectId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  title: z.string().trim().min(1).max(100),
  objective: z.string().trim().min(1).max(12000),
  size: z.enum(["solo", "team"]),
  parallelism: z.number().int().min(1).max(4).default(1),
  dependsOn: z.array(subtaskId).max(12).default([]),
}).strict();
export type MissionSubtaskPlan = z.infer<typeof missionSubtaskPlanSchema>;

const missionQuestionShape = { kind: z.literal("question"), question: z.string().trim().min(1).max(4000), options: z.array(z.string().min(1).max(500)).max(4).default([]), answerMode: z.enum(["approval", "single", "multiple"]).optional(), interrupt: questionInterruptSchema.optional(), subtaskId: subtaskId.optional(), childDecisionId: z.uuid().optional() };
const missionReportVariants = [
  z.object({ kind: z.literal("dispatch"), summary: z.string().trim().min(1).max(4000), subtasks: z.array(missionSubtaskPlanSchema).min(1).max(12) }).strict(),
  z.object({ kind: z.literal("resize-subtask"), subtaskId, parallelism: z.number().int().min(1).max(4), summary: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("answer-child"), subtaskId, decisionId: z.uuid(), text: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ kind: z.literal("cancel-subtask"), subtaskId, reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal("steer-subtask"), subtaskId, text: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ kind: z.literal("result"), summary: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ kind: z.literal("blocked"), summary: z.string().trim().min(1).max(4000), blocker: blockerEvidenceSchema.optional() }).strict(),
  z.object({ kind: z.literal("wait"), summary: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ kind: z.literal("follow-up"), inMinutes: z.number().int().min(5).max(10080), reason: z.string().trim().min(1).max(500), check: z.string().trim().min(1).max(1000) }).strict(),
] as const;
export const missionReportSchema = z.discriminatedUnion("kind", [...missionReportVariants,
  z.object({ ...missionQuestionShape, recommendation: requiredQuestionRecommendationSchema }).strict().superRefine(refineQuestion)]);
export const recordedMissionReportSchema = z.discriminatedUnion("kind", [...missionReportVariants,
  z.object({ ...missionQuestionShape, recommendation: questionRecommendationSchema.optional() }).strict().superRefine(refineQuestion)]);
export type MissionReport = z.infer<typeof recordedMissionReportSchema>;
const missionNoteSchema = z.string().trim().min(1).max(2000)
  .describe("Optional. What the mission state does not show: decisions and their reasons, what you are waiting for, and what to check next.");
export const missionReportArgumentsSchema = z.object({ report: missionReportSchema, note: missionNoteSchema.optional() }).strict();
export const missionReportEnvelopeSchema = z.object({ requestId: z.uuid(), missionId: z.uuid(), memberId: z.uuid(), revision: z.number().int().min(1), report: recordedMissionReportSchema, note: missionNoteSchema.optional() }).strict();
export const recordedMissionReportEnvelopeSchema = missionReportEnvelopeSchema.extend({ report: z.union([recordedMissionReportSchema, refusedPlanSchema]) });
export type RecordedMissionReportEnvelope = z.infer<typeof recordedMissionReportEnvelopeSchema>;
export type RecordedMissionReport = RecordedMissionReportEnvelope["report"];

export type MissionStatus = "planning" | "working" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "cancelled";
export interface MissionSubtaskFinalEvidence {
  reason?: string;
  headCommit?: string;
  usage?: StoredRollup;
}
export interface MissionSubtask extends MissionSubtaskPlan {
  status: "queued" | "running" | "done" | "cancelled" | "blocked";
  teamId?: string;
  teamStatus?: TeamStatus;
  finalEvidence?: MissionSubtaskFinalEvidence;
}
export interface MissionDecision {
  id: string;
  question: string;
  options: string[];
  answerMode?: "approval" | "single" | "multiple";
  interrupt?: QuestionInterruptKind;
  createdAt: string;
  subtaskId?: string;
  childDecisionId?: string;
  answer?: string;
  answeredAt?: string;
  answeredBy?: "owner" | "coordinator" | "connector";
  defaultContinued?: true;
  source?: ConnectorSource;
  recommendation?: DecisionRecommendation;
}
interface MissionFollowUpBase {
  id: string;
  dueAt: string;
  reason: string;
  check: string;
  createdAt: string;
}
export type MissionFollowUp =
  | (MissionFollowUpBase & { state: "open"; settledAt?: never })
  | (MissionFollowUpBase & { state: "fired" | "cancelled"; settledAt: string });
export type RecordedMissionFollowUp =
  | (MissionFollowUpBase & { state: "open"; settledAt?: never })
  | (MissionFollowUpBase & { state: "fired" | "cancelled"; settledAt?: string });
export type MissionOrigin = { kind: "intake"; issueId: string; identifier: string; url: string; rule: string; source?: ConnectorSource };
export type MissionInputSource = "slack" | ConnectorSource;
export interface Mission {
  id: string;
  groupId: string;
  autonomy?: AutonomyMode;
  origin?: MissionOrigin;
  mode?: "answer";
  groupName: string;
  repoProjectIds: string[];
  title: string;
  objective: string;
  maxSubtasks: number;
  maxMinutes: number;
  deadlineAt: string;
  revision: number;
  status: MissionStatus;
  reason?: string;
  stopReason?: "deadline";
  clockStoppedAt?: string;
  canAnswerPaused?: true;
  createdAt: string;
  updatedAt: string;
  lineup: MissionLineup;
  coordinator?: { memberId: string; sessionId: string; status: "running" | "waiting" | "stopped" };
  dispatchSummary?: string;
  subtasks: MissionSubtask[];
  decisions: MissionDecision[];
  steering: { text: string; revision: number; at: string; source?: MissionInputSource | GithubReviewSource }[];
  events: { at: string; text: string }[];
  result?: { summary: string; revision: number; at: string };
  earlierResults?: { summary: string; revision: number; at: string }[];
  followUps?: RecordedMissionFollowUp[];
  usage?: UsageRollup;
}

export type BoardColumn = "needs-input" | "working" | "review" | "ended";
export interface BoardAttempt {
  workId: string;
  number: number;
  of: number;
  superseded: boolean;
}
interface BoardItemBase {
  id: string;
  title: string;
  groupId: string;
  projectName: string;
  column: BoardColumn;
  status: string;
  detail: string;
  createdAt: string;
  updatedAt: string;
  attempt?: BoardAttempt;
  decision?: { id: string; revision: number } | null;
}
export type BoardItem =
  | (BoardItemBase & {
      kind: "mission";
      stopReason?: "deadline";
      subtasks?: { total: number; running: number; done: number };
    })
  | (BoardItemBase & {
      kind: "team" | "goal";
      stopReason?: never;
      subtasks?: never;
    });
export interface Board {
  items: BoardItem[];
}
