import { z } from "zod";
import { createGoalSchema, type CreateGoal } from "./goal-types.js";
import { signalKinds, type PendingWake, type SignalKind } from "./signals/types.js";
import { routineGateScriptSchema, type RoutineGateScriptConfig, type RoutineGateSkipReceipt } from "./wave-p2-types.js";

const explicitAllowedPaths = createGoalSchema.shape.allowedPaths.unwrap();
const explicitBudget = z.number().int();
const { requestId: _requestId, standing: _standing, ...goalFields } = createGoalSchema.shape;
const routineGoalSchema = z.object(goalFields).extend({
  allowedPaths: explicitAllowedPaths,
  maxRuns: explicitBudget.min(1).max(10),
  maxMinutes: explicitBudget.min(5).max(1440),
  maxMembers: explicitBudget.min(4).max(200),
}).strict().refine(value => value.maxTotalMinutes === undefined || value.maxTotalMinutes >= value.maxMinutes, {
  path: ["maxTotalMinutes"], message: "The total time ceiling cannot be shorter than the time limit.",
});

const wakeOnSchema = z.array(z.enum(signalKinds)).min(1).max(signalKinds.length)
  .refine(kinds => new Set(kinds).size === kinds.length, "Each signal kind may appear once.");

export const createRoutineSchema = z.object({
  requestId: z.uuid(),
  goal: routineGoalSchema,
  intervalMinutes: z.number().int().min(5).max(10080),
  maxOccurrences: z.number().int().min(1).max(100),
  startsAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  wakeOn: wakeOnSchema.optional(),
  gateScript: routineGateScriptSchema.optional(),
}).strict();
export type CreateRoutine = Omit<z.infer<typeof createRoutineSchema>, "goal"> & { goal: Omit<CreateGoal, "requestId"> };

export const routineActionSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1) }).strict();
export type RoutineAction = z.infer<typeof routineActionSchema>;

export interface RoutineWake { signalIds: string[]; dropped: number }
export interface RoutineOccurrence {
  goalId: string;
  startedAt: string;
  endedAt?: string;
  wake?: RoutineWake;
}
export type RoutineStatus = "scheduled" | "running" | "paused" | "blocked" | "completed" | "cancelled" | "expired";
export interface Routine {
  id: string;
  revision: number;
  status: RoutineStatus;
  goal: Omit<CreateGoal, "requestId">;
  intervalMinutes: number;
  maxOccurrences: number;
  startsAt: string;
  expiresAt: string;
  nextRunAt: string;
  occurrences: RoutineOccurrence[];
  activeGoalId?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
  wakeOn?: SignalKind[];
  signalCursor?: number;
  pendingWake?: PendingWake;
  wakeDeferred?: boolean;
  gateScript?: RoutineGateScriptConfig;
  gateSkips?: RoutineGateSkipReceipt[];
}
