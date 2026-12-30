import type { ConnectorSource } from "./mcp-types.js";
import type { CheckScan } from "./team-check-output.js";
import type { UsageTotals } from "./usage.js";
import type { StoredRollup } from "./team-usage.js";
import { z } from "zod";
import type { QuestionInterruptKind } from "./autonomous-questions.js";
import type { DecisionRecommendation } from "./question-recommendation.js";
import type { InterruptClass, RejectCode } from "./permission-policy.js";
import type { TeamRole } from "./team-role.js";
import type { OwnerStatement } from "./team-command-fence.js";
import type { ProcessWitness } from "./process-census.js";
import type { SearchOperation } from "./team-search-host.js";
import { teamCommandSchema, type TeamCommand } from "./schema-primitives.js";

export type { TeamRole } from "./team-role.js";
export { teamCommandSchema, type TeamCommand };

export type LegacyUsageTotals = Omit<UsageTotals, "pricing"> & {
  pricing: Omit<UsageTotals["pricing"], "catalog"> & { catalog?: number };
  incomplete?: boolean;
};
export type GoalCycleUsage =
  | (UsageTotals & StoredRollup)
  | (LegacyUsageTotals & {
      total?: never;
      byProfile?: never;
      byProvider?: never;
      unmeasuredMembers?: never;
      partialMembers?: never;
      unavailable?: never;
    });

export const commitHashSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i);
const teamPublicationCategorySchema = z.enum(["auth", "network", "not-found", "rejected", "nested-repository", "other"]);
export type TeamPublicationCategory = z.infer<typeof teamPublicationCategorySchema>;

export const githubRepositorySchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
export const gitBranchSchema = z.string().min(1).max(255).refine(value =>
  value !== "@" && !value.startsWith("-") && !value.startsWith("/") && !value.endsWith("/") && !value.endsWith(".") && !value.includes("..") && !value.includes("@{") &&
  !value.includes("//") && !value.includes("\\") && !/[~^:?*\s\x00-\x1f\x7f]/.test(value) &&
  !value.includes("[") && !value.includes("]") &&
  value.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock")),
"Use a safe Git branch name");

export interface TeamPublicationFailure {
  commit: string;
  category: TeamPublicationCategory;
  attempts: number;
  at: string;
  retryAt: string;
}
export interface TeamPublicationIntent {
  operationId: string;
  repository: string;
  branch: string;
  commit: string;
  expectedRemoteCommit?: string | null;
  startedAt: string;
}
export type TeamPublication =
  | { repository: string; branch: string; commit: string; publishedAt: string; failure?: TeamPublicationFailure }
  | { repository: string; branch: string; commit?: never; publishedAt?: never; failure: TeamPublicationFailure };

interface TeamPermissionAgentDecisionBase {
  requestId: string;
  memberId: string;
  sessionId: string;
  role: TeamRole;
  taskId?: string;
  promptId: number;
  at: string;
}
export type TeamPermissionAgentDecision =
  | (TeamPermissionAgentDecisionBase & { result: "allowed"; decisionId: string; delivery: "receipt"; code?: never; interruptClass?: never })
  | (TeamPermissionAgentDecisionBase & { result: "rejected"; decisionId: string; code: RejectCode; delivery: "receipt"; interruptClass?: never })
  | (TeamPermissionAgentDecisionBase & { result: "owner"; decisionId: string; interruptClass: InterruptClass; code?: never; delivery?: never })
  | (TeamPermissionAgentDecisionBase & { result: "undeliverable" | "stale"; decisionId?: string; code?: RejectCode; delivery?: "refusal" | "uncertain"; interruptClass?: never });

interface PermissionDecisionReportBase {
  kind: "permission-decision";
  decisionId: string;
  summary: string;
}
export type PermissionDecisionReport =
  | (PermissionDecisionReportBase & { verdict: "approve-once" | "escalate"; requestedPaths?: never })
  | (PermissionDecisionReportBase & { verdict: "request-evidence"; requestedPaths: string[] });
const permissionDecisionBaseShape = {
  kind: z.literal("permission-decision"),
  decisionId: z.uuid(),
  summary: z.string().trim().min(1).max(2000),
};
export const permissionDecisionReportSchema = z.discriminatedUnion("verdict", [
  z.object({ ...permissionDecisionBaseShape, verdict: z.literal("approve-once") }).strict(),
  z.object({ ...permissionDecisionBaseShape, verdict: z.literal("escalate") }).strict(),
  z.object({ ...permissionDecisionBaseShape, verdict: z.literal("request-evidence"), requestedPaths: z.array(z.string().trim().min(1).max(512)).min(1).max(8) }).strict(),
]) satisfies z.ZodType<PermissionDecisionReport>;

interface DeliveryReconciliationReportBase {
  kind: "delivery-reconciliation";
  headCommit: string;
  repository: string;
  branch: string;
  baseHeadCommit: string;
  summary: string;
}
export type DeliveryReconciliationReport =
  | (DeliveryReconciliationReportBase & { disposition: "no-publication"; remoteHeadCommit?: never; pullRequestUrl?: never })
  | (DeliveryReconciliationReportBase & { disposition: "owned-branch"; remoteHeadCommit: string; pullRequestUrl?: never })
  | (DeliveryReconciliationReportBase & { disposition: "pull-request"; remoteHeadCommit: string; pullRequestUrl: string });
const deliveryReconciliationBaseShape = {
  kind: z.literal("delivery-reconciliation"),
  headCommit: commitHashSchema,
  repository: githubRepositorySchema,
  branch: gitBranchSchema,
  baseHeadCommit: commitHashSchema,
  summary: z.string().trim().min(1).max(4000),
};
export const deliveryReconciliationReportSchema = z.discriminatedUnion("disposition", [
  z.object({ ...deliveryReconciliationBaseShape, disposition: z.literal("no-publication") }).strict(),
  z.object({ ...deliveryReconciliationBaseShape, disposition: z.literal("owned-branch"), remoteHeadCommit: commitHashSchema }).strict(),
  z.object({ ...deliveryReconciliationBaseShape, disposition: z.literal("pull-request"), remoteHeadCommit: commitHashSchema, pullRequestUrl: z.string().trim().min(1).max(500) }).strict(),
]) satisfies z.ZodType<DeliveryReconciliationReport>;

export interface TeamSavedWorkFailure {
  category: TeamPublicationCategory;
  attempts: number;
  at: string;
  retryAt: string;
}
interface TeamMemberSavedWorkBase {
  revision: number;
  at: string;
}
export type TeamMemberSavedWork =
  | (TeamMemberSavedWorkBase & { state: "lost"; reason: "missing" | "discarded"; repository?: never; branch?: never; commit?: never; failure?: never })
  | (TeamMemberSavedWorkBase & { state: "published"; repository: string; branch: string; commit: string; failure?: never })
  | (TeamMemberSavedWorkBase & { state: "nothing-to-save"; repository?: never; branch?: never; commit?: never; failure?: never })
  | (TeamMemberSavedWorkBase & { state: "retrying" | "gave-up"; repository: string; branch: string; commit?: string; failure: TeamSavedWorkFailure });

export interface TeamDecision {
  id: string;
  memberId: string;
  revision: number;
  question: string;
  options: string[];
  answerMode?: "approval" | "single" | "multiple";
  interrupt?: QuestionInterruptKind;
  createdAt: string;
  answer?: string;
  answeredBy?: "owner" | "coordinator" | "connector";
  defaultContinued?: true;
  source?: ConnectorSource;
  answeredAt?: string;
  intentQuestions?: string[];
  recommendation?: DecisionRecommendation;
}

interface TeamCheckBase {
  command: TeamCommand;
  phase?: "setup";
  headCommit?: string;
  startedAt: string;
  output: string;
  revision: number;
  round?: number;
  receiptId?: string;
}
export type RunningTeamCheck = TeamCheckBase & { status: "running"; finishedAt?: never; exitCode?: never; scan?: never };
export type PassedTeamCheck = TeamCheckBase & { status: "passed"; finishedAt: string; exitCode?: 0; scan?: never };
export type FailedTeamCheck = TeamCheckBase & { status: "failed" | "interrupted"; finishedAt: string; exitCode?: number | null; scan?: CheckScan };
export type TeamCheck = RunningTeamCheck | PassedTeamCheck | FailedTeamCheck;

type TeamPendingOperationFailure =
  | { failed: false; failureCode?: never }
  | { failed: true; failureCode?: string };
type TeamPendingOperationSource =
  | { sourceMemberId?: never; sourceRole?: never }
  | { sourceMemberId: string; sourceRole: TeamRole };
type TeamPendingOperationCensus =
  | { processes?: never; processesCheckedAt?: never }
  | { processes: "running" | "in-use" | "ended" | "unknown"; processesCheckedAt: string };
export type PendingOperation = { id: string; kind: TeamPendingOperation["kind"]; revision: number; prefixed?: boolean;
  search?: SearchOperation;
  readClone?: { memberId: string; taskId: string; directory?: string };
  source?: { memberId: string; role: TeamRole; cwd: string; baseCommit: string; headCommit: string; workspace: "member" | "integration" };
  failure?: { code?: string; reason: string; at: string };
  witness?: ProcessWitness;
  recording?: true;
  processesEnded?: OwnerStatement;
};
export type OperationCensus = { pendingId: string; at: string; state: "running" | "in-use" | "ended" | "unknown"; recorded?: number; using?: number; detail?: string };
export type TeamPendingOperation = {
  id: string;
  kind: "prepare" | "member" | "result" | "check" | "gate";
  revision: number;
} & TeamPendingOperationFailure & TeamPendingOperationSource & TeamPendingOperationCensus;
export type TeamLeftoverProcesses =
  | { since: string; state: "unchecked"; checkedAt?: never }
  | { since: string; state: "running" | "in-use" | "unknown"; checkedAt: string };
export function buildTeamPendingOperation(input: {
  id: string;
  kind: TeamPendingOperation["kind"];
  revision: number;
  failure?: { code?: string };
  source?: { memberId: string; role: TeamRole };
  census?: { state: "running" | "in-use" | "ended" | "unknown"; at: string };
}): TeamPendingOperation {
  const failure: TeamPendingOperationFailure = input.failure
    ? { failed: true, ...(input.failure.code ? { failureCode: input.failure.code } : {}) }
    : { failed: false };
  const source: TeamPendingOperationSource = input.source
    ? { sourceMemberId: input.source.memberId, sourceRole: input.source.role }
    : {};
  const census: TeamPendingOperationCensus = input.census
    ? { processes: input.census.state, processesCheckedAt: input.census.at }
    : {};
  return { id: input.id, kind: input.kind, revision: input.revision, ...failure, ...source, ...census };
}
