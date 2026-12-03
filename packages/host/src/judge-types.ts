import { z } from "zod";
import { ownedPathSchema, SHARED_INPUT_LIMITS } from "./schema-primitives.js";

export const JUDGE_PACKAGE_DIR = "infinite-judge";
export const JUDGE_PNG_MAX_BYTES = 512 * 1024;
export const duelKindSchema = z.enum(["patch", "visual", "plan", "review"]);
export type DuelKind = z.infer<typeof duelKindSchema>;

const evidenceId = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const dimension = z.number().int().min(1).max(32768);
export const visualDuelArtifactSchema = z.strictObject({
  screenshots: z.array(z.strictObject({
    reference: z.string().length(71).regex(/^sha256:[0-9a-f]{64}$/),
    viewport: z.enum(["desktop", "mobile"]),
    width: dimension,
    height: dimension,
    pngBase64: z.string().min(1).max(Math.ceil(JUDGE_PNG_MAX_BYTES / 3) * 4).optional(),
  })).max(16),
  assertions: z.array(z.strictObject({
    id: evidenceId,
    kind: z.enum(["dom", "layout", "console"]),
    passed: z.boolean(),
  })).max(256),
});
export type VisualDuelArtifact = z.infer<typeof visualDuelArtifactSchema>;

export const planDuelArtifactSchema = z.strictObject({
  tasks: z.array(z.strictObject({
    title: z.string().min(1).max(100),
    instructions: z.string().min(1).max(8000),
    paths: z.array(ownedPathSchema).min(1).max(SHARED_INPUT_LIMITS.allowedPaths),
  })).min(1).max(12),
});
export type PlanDuelArtifact = z.infer<typeof planDuelArtifactSchema>;

export const planDuelResultSchema = z.strictObject({
  passed: z.boolean(),
  reworkRounds: z.number().int().nonnegative(),
  disjointPaths: z.boolean(),
}).refine(result => !result.passed || result.disjointPaths);
export type PlanDuelResult = z.infer<typeof planDuelResultSchema>;

export const reviewDuelArtifactSchema = z.strictObject({
  findings: z.array(z.strictObject({
    id: evidenceId,
    path: ownedPathSchema,
    line: z.number().int().positive(),
    endLine: z.number().int().positive().optional(),
    summary: z.string().min(1).max(2000),
  }).refine(finding => finding.endLine === undefined || finding.endLine >= finding.line)).max(256),
});
export type ReviewDuelArtifact = z.infer<typeof reviewDuelArtifactSchema>;

export const RUBRIC_V1_DIMENSIONS = ["correctness", "cleanliness", "extensibility", "docs"] as const;
const score = z.number().int().min(1).max(5);
export const judgeScoresSchema = z.object({ correctness: score, cleanliness: score, extensibility: score, docs: score }).strict();
export const judgementReportSchema = z.object({
  kind: z.literal("judgement"),
  duelId: z.uuid(),
  preferred: z.enum(["A", "B", "tie"]),
  rubric: z.object({ a: judgeScoresSchema, b: judgeScoresSchema }).strict(),
  summary: z.string().trim().min(1).max(2000),
}).strict();
export type JudgeScores = z.infer<typeof judgeScoresSchema>;
export type JudgementReport = z.infer<typeof judgementReportSchema>;
export type Judgement = { preferred: "A" | "B" | "tie"; rubric: { a: JudgeScores; b: JudgeScores } };
export const JUDGE_ENDINGS = ["judged", "no-result", "question", "blocked", "permission", "stalled", "changed", "mismatch", "timeout", "void-limit", "void-host", "void-owner"] as const;
export type JudgeEnding = typeof JUDGE_ENDINGS[number];
export const JUDGE_VOID_ENDINGS: readonly JudgeEnding[] = ["void-limit", "void-host", "void-owner"];
