import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import { parseCreateGoal } from "./goal-types.js";
import type { CreateGoal } from "./goal-types.js";
import { METRIC_NAME_RE, OBJECTIVE_LIMITS, criterionThresholdSchema, thresholdSchema } from "./objective-types.js";
import type { Check, Criterion, CriterionThreshold, Threshold } from "./objective-types.js";
import { objectiveError } from "./objective-record.js";
import { idSchema, isScopedPath, teamCommandSchema } from "./schema-primitives.js";
import type { TeamCommand } from "./schema-primitives.js";

export const CORRECTION_LIMITS = {
  ops: 16,
  creationCriteria: OBJECTIVE_LIMITS.activeCriteria - 1,
  version: 1_000_000,
  criterionCanonicalBytes: OBJECTIVE_LIMITS.inlineValueBytes,
} as const;

export type PlainCheckInput = Exclude<Check, { kind: "command" } | { kind: "artifact" } | { kind: "metric" }>
  | { kind: "command"; run: TeamCommand }
  | { kind: "artifact"; path: string; count?: string };
export type CheckInput = PlainCheckInput | { kind: "metric"; run: TeamCommand; name: string };
export type CriterionInput = { statement: string; check: CheckInput; threshold: CriterionThreshold; producer?: Criterion["producer"]; pins?: string[] };
export type IntentCriterionInput = { statement: string; check: PlainCheckInput; threshold: Threshold; producer?: Criterion["producer"] };
export type CorrectionOp =
  | { op: "criterion.add"; criterion: CriterionInput }
  | { op: "criterion.edit"; id: string; statement?: string; check?: CheckInput; threshold?: CriterionThreshold; pins?: string[] }
  | { op: "criterion.retire"; id: string }
  | { op: "criterion.confirm"; id: string }
  | { op: "assumption.set"; id: string; status: "verified" | "refuted" }
  | { op: "rating.record"; subject: string; score: number }
  | { op: "schema.promote"; to: 2 };
export const RATING_SCALE = { min: 1, max: 5, step: 0.5 } as const;
export type Correction = { requestId: string; version: number; ops: CorrectionOp[] };

const L = OBJECTIVE_LIMITS;
const POINTER_RE = /^(?:\/[^/\x00-\x1f]{1,64}){1,8}$/;

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");
const pointer = z.string().regex(POINTER_RE);
const pathSchema = z.string().refine(value => value.length <= L.pathChars && isScopedPath(value), "Use a repository-relative file or folder, or . for the whole project");
const statementSchema = z.string().refine(value => byteLength(value) >= 1 && byteLength(value) <= L.criterionBytes, "A criterion statement is 1 to 1,000 bytes");

const pinPathSchema = pathSchema.refine(value => value !== ".", "A pin names one file");
const pinsSchema = (min: 0 | 1) => z.array(pinPathSchema).min(min).max(L.pinnedPaths)
  .refine(value => new Set(value).size === value.length, "A pin list names each file once");

const plainCheckInputSchema = z.union([
  z.strictObject({ kind: z.literal("command"), run: teamCommandSchema }),
  z.strictObject({ kind: z.literal("receipt"), receipt: z.enum(["checks-passed", "review-approved", "merged", "landed"]) }),
  z.strictObject({ kind: z.literal("artifact"), path: pathSchema, count: pointer.optional() }),
  z.strictObject({ kind: z.enum(["citations", "citation-form"]), path: pathSchema, entries: pointer, perEntry: z.number().int().min(1).max(8) }),
  z.strictObject({ kind: z.literal("judgement"), item: idSchema }),
  z.strictObject({ kind: z.literal("owner-rating"), subject: idSchema }),
]);

const checkInputSchema = z.union([
  plainCheckInputSchema,
  z.strictObject({ kind: z.literal("metric"), run: teamCommandSchema, name: z.string().regex(METRIC_NAME_RE) }),
]);

const producerSchema = z.enum(["host", "evaluator", "owner"]).optional();

export const criterionInputSchema: z.ZodType<CriterionInput> = z.strictObject({
  statement: statementSchema,
  check: checkInputSchema,
  threshold: criterionThresholdSchema,
  producer: producerSchema,
  pins: pinsSchema(1).optional(),
}).refine(value => value.check.kind !== "metric" || value.pins !== undefined, "A metric criterion needs at least one pinned file");
export const intentCriterionSchema: z.ZodType<IntentCriterionInput> = z.strictObject({
  statement: statementSchema,
  check: plainCheckInputSchema,
  threshold: thresholdSchema,
  producer: producerSchema,
});

const correctionOpSchema: z.ZodType<CorrectionOp> = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("criterion.add"), criterion: criterionInputSchema }),
  z.strictObject({
    op: z.literal("criterion.edit"),
    id: idSchema,
    statement: statementSchema.optional(),
    check: checkInputSchema.optional(),
    threshold: criterionThresholdSchema.optional(),
    pins: pinsSchema(0).optional(),
  }).refine(value => value.statement !== undefined || value.check !== undefined || value.threshold !== undefined || value.pins !== undefined, "An edit names at least one field"),
  z.strictObject({ op: z.literal("criterion.retire"), id: idSchema }),
  z.strictObject({ op: z.literal("criterion.confirm"), id: idSchema }),
  z.strictObject({ op: z.literal("assumption.set"), id: idSchema, status: z.enum(["verified", "refuted"]) }),
  z.strictObject({ op: z.literal("schema.promote"), to: z.literal(2) }),
  z.strictObject({
    op: z.literal("rating.record"),
    subject: idSchema,
    score: z.number().min(RATING_SCALE.min).max(RATING_SCALE.max).refine(value => Number.isInteger(value / RATING_SCALE.step), "A rating is a whole number or a half"),
  }),
]);

export const correctionSchema: z.ZodType<Correction> = z.strictObject({
  requestId: z.uuid(),
  version: z.number().int().min(1).max(CORRECTION_LIMITS.version),
  ops: z.array(correctionOpSchema).min(1).max(CORRECTION_LIMITS.ops),
}).refine(value => {
  const named = value.ops.flatMap(op => (op.op.startsWith("criterion.") && "id" in op ? [op.id] : []));
  return new Set(named).size === named.length;
}, "Each criterion is named by at most one op").refine(value => {
  const assumptions = value.ops.flatMap(op => (op.op === "assumption.set" ? [op.id] : []));
  const subjects = value.ops.flatMap(op => (op.op === "rating.record" ? [op.subject] : []));
  return new Set(assumptions).size === assumptions.length && new Set(subjects).size === subjects.length;
}, "Each assumption and each rating subject is named by at most one op");

export function commandDigest(command: TeamCommand): string {
  return createHash("sha256").update(canonicalJson({ command: command.command, args: command.args })).digest("hex");
}

export function parseGoalCreateBody(input: unknown): { goal: CreateGoal; criteria?: CriterionInput[]; promote?: true } {
  if (typeof input !== "object" || input === null || !Object.hasOwn(input, "criteria")) return { goal: parseCreateGoal(input) };
  const { criteria, promote, ...rest } = input as Record<string, unknown>;
  const parsed = z.array(criterionInputSchema).min(1).max(CORRECTION_LIMITS.creationCriteria).safeParse(criteria);
  if (!parsed.success || (promote !== undefined && promote !== true)) throw objectiveError("objective-op-invalid");
  return { goal: parseCreateGoal(rest), criteria: parsed.data, ...(promote === true ? { promote } : {}) };
}

export function inputPinPaths(inputs: readonly { pins?: string[] }[]): string[] {
  return [...new Set(inputs.flatMap(input => input.pins ?? []))];
}

export function correctionPinPaths(ops: readonly CorrectionOp[]): string[] {
  return inputPinPaths(ops.flatMap((op): { pins?: string[] }[] => (op.op === "criterion.add" ? [op.criterion] : op.op === "criterion.edit" ? [op] : [])));
}

export function usesRegisterPins(inputs: readonly { check?: CheckInput; pins?: string[] }[]): boolean {
  return inputs.some(input => input.check?.kind === "metric" || (input.pins?.length ?? 0) > 0);
}
