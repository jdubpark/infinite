import type { ConnectorSource } from "./mcp-types.js";
import { z } from "zod";
import { capabilityTrackSchema, featureMapSchema, TASK_KINDS, type CapabilityTrack } from "./task-features.js";
import { familyOf, sameModel } from "./permission-families.js";
import { MAX_TASK_LIMITATION_CHARS, MAX_TASK_LIMITATIONS } from "./team-task-limitations.js";
import { evalProjectSchema, CANDIDATE_PROFILES_MAX } from "./eval-config.js";
import type { TrialEnding } from "./eval-types.js";
import { POINTS_ALGORITHM_VERSION, teamRoutingSchema } from "./routing-policy.js";
import { intentCheckReportSchema } from "./intent-report.js";
import { judgementReportSchema, type Judgement, type JudgeEnding } from "./judge-types.js";
import { verdictReportSchema, type RunAssessment } from "./verdict-types.js";
import {
  CRITERIA_LABEL_BYTES,
  CRITERIA_ROWS_MAX,
  ID_RE,
  SHARED_INPUT_LIMITS,
  criteriaRowsSchema,
  idSchema,
  ownedPathSchema,
} from "./schema-primitives.js";
import { questionRecommendationSchema, refineQuestion, requiredQuestionRecommendationSchema } from "./question-recommendation.js";
import { questionInterruptSchema } from "./autonomous-questions.js";
import type { RoutingKnobs, RoutingPoint, TeamRunRouting } from "./routing-types.js";
import type { Prompt, AnswerResult } from "@infinite/attention";
import type { Receipt, Provider } from "./types.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";
import type { LinearTrackingView } from "./linear-types.js";
import type { UsageTotals } from "./usage.js";
import type { UsageRollup } from "./team-usage.js";
import type { ProviderLimit } from "./provider-limits.js";
import type { AutonomyMode } from "./autonomy.js";
import { teamSearchSchema, type SearchState } from "./search-engine.js";
import { teamEvidenceSchema } from "./team-mcp-results.js";
import { readRequestSchema, readResultSchema, type ReadOutput } from "./read-request.js";
import type { ReadsState } from "./read-phases.js";
import {
  commitHashSchema,
  deliveryReconciliationReportSchema,
  gitBranchSchema,
  githubRepositorySchema,
  permissionDecisionReportSchema,
  teamCommandSchema,
  type DeliveryReconciliationReport,
  type PermissionDecisionReport,
  type TeamCheck,
  type TeamCommand,
  type TeamDecision,
  type TeamLeftoverProcesses,
  type TeamMemberSavedWork,
  type TeamPendingOperation,
  type TeamPermissionAgentDecision,
  type TeamPublication,
  type TeamRole,
} from "./team-state-schemas.js";

export * from "./team-state-schemas.js";
export { CAPABILITY_TRACKS, capabilityTrackSchema, type CapabilityTrack } from "./task-features.js";

export const teamRetentionSchema = z.object({
  finishedMinutes: z.number().int().min(0).max(10080).default(60),
  cancelledMinutes: z.number().int().min(0).max(10080).default(60),
  reviewHours: z.number().int().min(1).max(720).default(24),
  blockedHours: z.number().int().min(1).max(720).default(72),
  memberMinutes: z.number().int().min(0).max(10080).default(60),
}).strict();
export type TeamRetention = z.infer<typeof teamRetentionSchema>;
export const DEFAULT_TEAM_RETENTION: TeamRetention = teamRetentionSchema.parse({});
export function hostClosedBlockedReason(hours: number, lastBlocker?: string) {
  const blocker = lastBlocker?.trim();
  return `Closed by the host after ${hours} ${hours === 1 ? "hour" : "hours"} blocked without owner action.${blocker ? ` Last blocker: ${blocker.length > 500 ? `${blocker.slice(0, 500)}…` : blocker}` : ""}`;
}

export const storageFloorSchema = z.object({
  inodes: z.number().int().min(0).default(300_000),
  bytes: z.number().int().min(0).default(2 * 1024 ** 3),
}).strict();
export type StorageFloor = z.infer<typeof storageFloorSchema>;
export const DEFAULT_STORAGE_FLOOR: StorageFloor = storageFloorSchema.parse({});
const githubRepository = githubRepositorySchema;
const gitBranch = gitBranchSchema;
export const projectSourceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("github"), repository: githubRepository, baseBranch: gitBranch }).strict(),
  z.object({ mode: z.literal("laptop") }).strict(),
]);
export type ProjectSource = z.infer<typeof projectSourceSchema>;
export const teamDeliverySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("merge"),
    repository: githubRepository,
    baseBranch: gitBranch,
    mergeMethod: z.enum(["squash", "merge", "rebase"]).default("squash"),
  }).strict(),
  z.object({ mode: z.literal("pr"), repository: githubRepository, baseBranch: gitBranch }).strict(),
]);
export type TeamDelivery = z.infer<typeof teamDeliverySchema>;
export const nativeContinuationSchema = z.object({
  nativeSessionId: z.string().uuid(),
  mode: z.enum(["start", "resume"]),
}).strict();
export type NativeContinuation = z.infer<typeof nativeContinuationSchema>;
export const DEFAULT_PERMISSION_SCOPE = "Approve one-time development operations that an engineer would routinely run for the accepted objective and assigned role inside the assigned workspace: repository inspection and fetch, scoped edits and staging, dependency installation from the repository's declared manifests and lockfiles, test planning, builds, tests, scripts, local listeners and local browser checks. These may run outside the provider sandbox and use network access, local sockets, IPC and task-owned temporary files while preserving the assigned repository and path scope. Delivery operations require the run's separate pinned delivery policy. Escalate only production or staging actions such as deploy, promote, roll out, release or publish, new or external credentials, other repositories, global or account settings, destructive operations outside the assigned workspace, persistent approvals, permission bypasses, and commands whose effect is unrelated to the task or appears malicious.";
export const DEFAULT_PERMISSION_LIMIT = 25;
export const MAX_PERMISSION_LIMIT = 50;
export const LEGACY_DEFAULT_PERMISSION_SCOPES: readonly string[] = [
  "Approve one-time repository read, edit, build and test operations required by the accepted task within its assigned workspace, including a one-time run of the task's tests or accepted checks outside the provider sandbox. Delivery operations require the run's separate pinned delivery policy. Escalate new credentials, other repositories, global settings, deployment, destructive operations, persistent approvals, other permission bypasses and unclear effects.",
  "Approve one-time development operations required by the accepted objective and assigned role, including repository inspection and fetch, scoped edits and staging, test planning, builds, tests and local browser checks. These may run outside the provider sandbox and use task-owned temporary files while preserving the assigned repository and path scope. Delivery operations require the run's separate pinned delivery policy. Escalate new credentials, other repositories, global settings, deployment, destructive operations, persistent approvals, permission bypasses and unclear effects.",
];
export const teamPermissionsSchema = z.object({
  mode: z.literal("coordinator"),
  scope: z.string().trim().min(1).max(4000),
  maxDecisions: z.number().int().min(1).max(MAX_PERMISSION_LIMIT).default(DEFAULT_PERMISSION_LIMIT),
}).strict();
export type TeamPermissions = z.infer<typeof teamPermissionsSchema>;
export function currentPermissions(saved: TeamPermissions): TeamPermissions {
  if (!LEGACY_DEFAULT_PERMISSION_SCOPES.includes(saved.scope)) return saved;
  return { ...saved, scope: DEFAULT_PERMISSION_SCOPE, maxDecisions: saved.maxDecisions === 10 ? DEFAULT_PERMISSION_LIMIT : saved.maxDecisions };
}
export interface TeamPermissionDecision {
  id: string;
  revision: number;
  policyHash: string;
  targetMemberId: string;
  targetSessionId: string;
  targetCwd: string;
  promptId: number;
  promptHash: string;
  evidenceHash: string;
  reuseKey?: string;
  reusedFromDecisionId?: string;
  verdict?: "approve-once" | "escalate";
  workspaceEvidenceHash?: string;
  authorityHash?: string;
  reviewerProfileId?: string;
  reviewerProfileHash?: string;
  prompt: Prompt;
  option: number;
  expiresAt: string;
  coordinatorMemberId?: string;
  coordinatorSessionId?: string;
  answerRequestId: string;
  purpose?: "answer" | "diagnose";
  recoveryRequestId?: string;
  requestedPaths?: string[];
  status: "pending" | "reviewing" | "approved" | "answering" | "answered" | "escalated" | "stale" | "uncertain";
  reason?: string;
  promptClosedAt?: string;
  receipt?: Receipt & { result?: AnswerResult };
}
export interface TeamPermissionRecoveryStep {
  id: string;
  requestId: string;
  decisionId?: string;
  at: string;
  cause: string;
  action: string;
  decision: string;
  consequence: string;
  execution: "unknown";
  receipt?: Receipt;
}
export interface TeamPermissionRecoveryOutcome {
  id: string;
  requestId: string;
  decisionId?: string;
  revision: number;
  promptId: number;
  status: "complete" | "exhausted" | "interrupted";
  cause: string;
  action: string;
  decision: string;
  consequence: string;
  execution: "unknown";
  at: string;
}
export interface TeamPermissionRecoveryRequest {
  id: string;
  revision: number;
  targetMemberId: string;
  targetSessionId: string;
  promptId: number;
  promptHash: string;
  evidenceHash: string;
  targetCwd: string;
  policyHash: string;
  expiresAt: string;
  status: "expanding" | "diagnosing" | "reviewing-evidence" | "complete" | "exhausted" | "interrupted";
  rounds: number;
  latestDecisionId?: string;
  requestedPaths?: string[];
  expansion?: { requestId: string; promptId: number; promptHash: string; status: "intent" | "expanded" | "uncertain" | "refused"; at: string;
    observedPromptId?: number; observedPromptHash?: string; rereads?: number; receipt?: Receipt };
}
export interface TeamPermissionRecoveryState {
  requests: TeamPermissionRecoveryRequest[];
  steps: TeamPermissionRecoveryStep[];
  outcomes: TeamPermissionRecoveryOutcome[];
}
export type TeamPermissionRecoveryView = Omit<TeamPermissionRecoveryOutcome, "requestId">;
export const teamProjectSchema = z.object({
  handoff: z.enum(["auto", "off"]).optional(),
  setup: teamCommandSchema.optional(),
  checks: z.array(teamCommandSchema).max(8),
  establishChecks: z.literal(true).optional(),
  delivery: teamDeliverySchema.optional(),
  permissions: teamPermissionsSchema.optional(),
  handoffMinutes: z.number().int().min(5).max(1440).optional(),
  handoffExtendMinutes: z.number().int().min(0).max(240).optional(),
  handoffMaxTotalMinutes: z.number().int().min(5).max(1440).optional(),
  features: featureMapSchema.optional(),
  eval: evalProjectSchema.extend({ candidateProfiles: z.lazy(() => z.array(teamModelProfileSchema).max(CANDIDATE_PROFILES_MAX)).optional() }).optional(),
  routing: teamRoutingSchema.optional(),
  objective: z.strictObject({ prompts: z.enum(["on", "off"]).optional(), intentCheck: z.enum(["on", "off"]).optional(), register: z.enum(["on", "off"]).optional(), evaluator: z.enum(["on", "off"]).optional() }).optional(),
  mainCheck: z.strictObject({ minutes: z.number().int().min(1).max(240).optional() }).optional(),
  warmRepair: z.boolean().optional(),
  search: teamSearchSchema.optional(),
}).strict().superRefine((project, context) => {
  if (project.establishChecks ? project.checks.length > 0 : project.checks.length === 0)
    context.addIssue({ code: "custom", path: ["checks"], message: "Configure required checks, or explicitly authorize the team to establish them with an empty checks array." });
  if (project.mainCheck && project.establishChecks)
    context.addIssue({ code: "custom", path: ["mainCheck"], message: "The main check runs the configured checks, and a project that lets the team establish its own checks has none to run." });
  if (project.handoffMaxTotalMinutes !== undefined && project.handoffMaxTotalMinutes < (project.handoffMinutes ?? 60))
    context.addIssue({ code: "custom", path: ["handoffMaxTotalMinutes"], message: "The handoff ceiling cannot be shorter than its time limit." });
});
export type TeamProject = z.infer<typeof teamProjectSchema>;
export type ConfiguredTeamProject = Omit<TeamProject, "checks" | "establishChecks" | "mainCheck"> & {
  checks: [TeamCommand, ...TeamCommand[]];
  establishChecks?: never;
  mainCheck?: { minutes?: number };
};
export type EstablishChecksTeamProject = Omit<TeamProject, "checks" | "establishChecks" | "mainCheck"> & {
  checks: [];
  establishChecks: true;
  mainCheck?: never;
};
export type TeamProjectState = ConfiguredTeamProject | EstablishChecksTeamProject;
export function isEstablishChecksProject(project: TeamProject): project is EstablishChecksTeamProject {
  return project.establishChecks === true && project.checks.length === 0 && project.mainCheck === undefined;
}
export function isConfiguredChecksProject(project: TeamProject): project is ConfiguredTeamProject {
  return project.establishChecks === undefined && project.checks.length > 0;
}
export function projectTeamProject(project: TeamProject): TeamProjectState {
  if (isEstablishChecksProject(project)) return project;
  if (isConfiguredChecksProject(project)) return project;
  throw new Error("Invalid team project state: configure checks or set establishChecks with empty checks and no mainCheck.");
}
export const teamVerificationSchema = z.object({
  setup: teamCommandSchema.optional(),
  checks: z.array(teamCommandSchema).min(1).max(8),
}).strict();
export type TeamVerification = z.infer<typeof teamVerificationSchema>;
const accountBindingId = z.string().regex(ACCOUNT_ID_REGEX);
const modelProfileFields = {
  id: z.string().regex(ID_RE),
  label: z.string().trim().min(1).max(100),
  model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/),
  tier: z.enum(["light", "strong"]).optional(),
  dataUse: z.enum(["standard", "contributor"]).optional(),
  limitFallback: z.string().regex(ID_RE).optional(),
  tracks: z.array(capabilityTrackSchema).min(1).max(9).optional(),
  accountId: accountBindingId.optional(),
  providerInstanceId: accountBindingId.optional(),
  quotaPoolId: accountBindingId.optional(),
};
const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export const claudeTeamModelProfileSchema = z.object({ id: modelProfileFields.id, label: modelProfileFields.label, provider: z.literal("claude"), model: modelProfileFields.model, effort, tier: modelProfileFields.tier, dataUse: modelProfileFields.dataUse, limitFallback: modelProfileFields.limitFallback, tracks: modelProfileFields.tracks, accountId: modelProfileFields.accountId, providerInstanceId: modelProfileFields.providerInstanceId, quotaPoolId: modelProfileFields.quotaPoolId }).strict();
export type ClaudeTeamModelProfile = z.infer<typeof claudeTeamModelProfileSchema>;
export const antigravityTeamModelProfileSchema = claudeTeamModelProfileSchema.extend({ provider: z.literal("antigravity") });
export const teamModelProfileSchema = z.discriminatedUnion("provider", [
  claudeTeamModelProfileSchema,
  antigravityTeamModelProfileSchema,
  z.object({ id: modelProfileFields.id, label: modelProfileFields.label, provider: z.literal("codex"), model: modelProfileFields.model, effort, tier: modelProfileFields.tier, dataUse: modelProfileFields.dataUse, limitFallback: modelProfileFields.limitFallback, tracks: modelProfileFields.tracks, accountId: modelProfileFields.accountId, providerInstanceId: modelProfileFields.providerInstanceId, quotaPoolId: modelProfileFields.quotaPoolId }).strict(),
  z.object({ id: modelProfileFields.id, label: modelProfileFields.label, provider: z.literal("opencode"), model: z.string().max(180).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/), variant: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/).optional(), tier: modelProfileFields.tier, dataUse: modelProfileFields.dataUse, limitFallback: modelProfileFields.limitFallback, tracks: modelProfileFields.tracks, accountId: modelProfileFields.accountId, providerInstanceId: modelProfileFields.providerInstanceId, quotaPoolId: modelProfileFields.quotaPoolId }).strict(),
]);
export type TeamModelProfile = z.infer<typeof teamModelProfileSchema>;
export function sameQuotaScope(
  a: Pick<TeamModelProfile, "provider" | "accountId" | "quotaPoolId">,
  b: Pick<TeamModelProfile, "provider" | "accountId" | "quotaPoolId">,
): boolean {
  if (a.provider !== b.provider) return false;
  if (a.quotaPoolId && b.quotaPoolId && a.quotaPoolId !== b.quotaPoolId) return false;
  if (a.accountId && b.accountId && a.accountId !== b.accountId) return false;
  const aScope = a.quotaPoolId ? `pool:${a.quotaPoolId}` : a.accountId ? `acct:${a.accountId}` : undefined;
  const bScope = b.quotaPoolId ? `pool:${b.quotaPoolId}` : b.accountId ? `acct:${b.accountId}` : undefined;
  if (aScope && bScope && aScope !== bScope) return false;
  return true;
}
export const teamLineupSchema = z.object({
  coordinator: teamModelProfileSchema,
  integrator: teamModelProfileSchema,
  reviewer: teamModelProfileSchema,
  implementers: z.array(teamModelProfileSchema).min(1).max(8),
  escalations: z.array(teamModelProfileSchema).min(1).max(8).optional(),
  fallbacks: z.array(teamModelProfileSchema).min(1).max(8).optional(),
  permissionReviewer: teamModelProfileSchema.optional(),
  evaluators: z.array(teamModelProfileSchema).min(1).max(4).optional(),
  coordinators: z.array(teamModelProfileSchema).min(1).max(8).optional(),
  reviewers: z.array(teamModelProfileSchema).min(1).max(8).optional(),
  judge: teamModelProfileSchema.optional(),
}).strict().superRefine((lineup, context) => {
  for (const [index, profile] of (lineup.evaluators ?? []).entries()) {
    if (profile.tier !== "strong") context.addIssue({ code: "custom", path: ["evaluators", index, "tier"], message: "An evaluator must be a strong profile" });
  }
  if (lineup.judge?.limitFallback !== undefined) context.addIssue({ code: "custom", path: ["judge", "limitFallback"], message: "A judge profile cannot have a limit fallback" });
  if (lineup.permissionReviewer && lineup.permissionReviewer.provider !== "claude")
    context.addIssue({ code: "custom", path: ["permissionReviewer", "provider"], message: "The permission reviewer profile must use Claude Code." });
  for (const pool of ["implementers", "escalations", "fallbacks", "evaluators", "coordinators", "reviewers"] as const) {
    const ids = new Set<string>();
    for (const [index, profile] of (lineup[pool] ?? []).entries()) {
      if (ids.has(profile.id)) context.addIssue({ code: "custom", path: [pool, index, "id"], message: "Profile IDs must be unique within a pool" });
      ids.add(profile.id);
    }
  }
  const identities = new Map<string, string>();
  const profiles = lineupProfiles(lineup);
  for (const profile of [...profiles, ...(lineup.judge ? [lineup.judge] : [])]) {
    const identity = JSON.stringify([profile.provider, profile.model, profile.provider === "opencode" ? profile.variant : profile.effort, profile.tier, profile.dataUse ?? "standard", profile.limitFallback ?? null, profile.tracks ?? null, profile.accountId ?? null, profile.providerInstanceId ?? null, profile.quotaPoolId ?? null]);
    if (identities.has(profile.id) && identities.get(profile.id) !== identity)
      context.addIssue({ code: "custom", message: "A profile ID must identify the same provider, model, and effort throughout a lineup" });
    identities.set(profile.id, identity);
  }
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  const permissionReviewerFallbacks = new Set<string>();
  let permissionFallback = lineup.permissionReviewer;
  for (let hop = 0; hop < 2 && permissionFallback?.limitFallback; hop++) {
    permissionReviewerFallbacks.add(permissionFallback.id);
    const target = byId.get(permissionFallback.limitFallback);
    if (!target) break;
    permissionFallback = target;
  }
  for (const profile of profiles) {
    if (!profile.limitFallback) continue;
    const seen = new Set([profile.id]);
    let current: TeamModelProfile = profile;
    const permissionReviewerChain = permissionReviewerFallbacks.has(profile.id);
    for (let hop = 1; current.limitFallback; hop++) {
      const target = byId.get(current.limitFallback);
      if (!target) { context.addIssue({ code: "custom", message: `Limit fallback "${current.limitFallback}" of "${current.id}" is not a profile in this lineup` }); break; }
      if (permissionReviewerChain && target.provider !== "claude")
        context.addIssue({ code: "custom", message: "A permission reviewer limit fallback must use Claude Code." });
      if (sameQuotaScope(target, current)) { context.addIssue({ code: "custom", message: `Limit fallback "${target.id}" of "${current.id}" must use a different provider` }); break; }
      if (current.tier === "strong" && target.tier !== "strong") { context.addIssue({ code: "custom", message: `Strong profile "${current.id}" must fall back to a strong profile` }); break; }
      if (seen.has(target.id)) { context.addIssue({ code: "custom", message: `Limit fallback chain from "${profile.id}" revisits "${target.id}"` }); break; }
      if (hop >= 2 && target.limitFallback) { context.addIssue({ code: "custom", message: `Limit fallback chain from "${profile.id}" is longer than two hops` }); break; }
      seen.add(target.id);
      current = target;
    }
  }
});
export type TeamLineup = z.infer<typeof teamLineupSchema>;
type LineupShape = Omit<TeamLineup, "judge">;
export function lineupProfiles(lineup: LineupShape): TeamModelProfile[] {
  return [lineup.coordinator, lineup.integrator, lineup.reviewer, ...lineup.implementers, ...(lineup.escalations ?? []), ...(lineup.fallbacks ?? []), ...(lineup.permissionReviewer ? [lineup.permissionReviewer] : []), ...(lineup.evaluators ?? []), ...(lineup.coordinators ?? []), ...(lineup.reviewers ?? [])];
}
export function profileSupportsTrack(profile: TeamModelProfile, track?: CapabilityTrack | null): boolean {
  return track == null || profile.tracks === undefined || profile.tracks.includes(track);
}
export function roleProfileEligible(profile: TeamModelProfile, track?: CapabilityTrack | null, excludeFamilies?: ReadonlySet<string>, requireStrong = false): boolean {
  if ((requireStrong && profile.tier !== "strong") || !profileSupportsTrack(profile, track)) return false;
  if (!excludeFamilies?.size) return true;
  const family = familyOf(profile);
  return family !== undefined && !excludeFamilies.has(family);
}
export function selectLineupRoleProfile(lineup: TeamLineup, role: "coordinator" | "reviewer", track?: CapabilityTrack, excludeFamilies?: ReadonlySet<string>, requireStrong = false, allowed?: (profile: TeamModelProfile) => boolean): TeamModelProfile | undefined {
  const pool = role === "coordinator" ? lineup.coordinators : lineup.reviewers;
  const configured = [...(pool ?? []), lineup[role]];
  const profiles = allowed ? configured.filter(allowed) : configured;
  const choose = (families?: ReadonlySet<string>) => {
    const eligible = profiles.filter(profile => roleProfileEligible(profile, track, families, requireStrong));
    return eligible.find(profile => track === undefined ? profile.tracks === undefined : profile.tracks?.includes(track)) ?? eligible[0];
  };
  return choose(excludeFamilies) ?? (role === "reviewer" && excludeFamilies?.size ? choose() : undefined);
}
export function fixedRuleFailure(lineup: Pick<TeamLineup, "reviewer">, knobs: Pick<RoutingKnobs, "allowContributor">, profile: TeamModelProfile): "contributor" | "reviewer-model" | undefined {
  if (profile.dataUse === "contributor" && !knobs.allowContributor) return "contributor";
  if (sameModel(profile, lineup.reviewer)) return "reviewer-model";
  return undefined;
}
export function autoPinned(run: Pick<TeamRun, "routing">): boolean {
  return run.routing?.mode === "auto";
}
export function autoRouted(run: Pick<TeamRun, "routing" | "routingRevokedAt">): boolean {
  return autoPinned(run) && run.routingRevokedAt === undefined;
}
export function eligibleImplementers(run: Pick<TeamRun, "routing" | "lineup">): TeamModelProfile[] {
  const { routing, lineup } = run;
  if (!lineup) return [];
  if (routing?.mode !== "auto") return lineup.implementers;
  return lineup.implementers.filter(profile => fixedRuleFailure(lineup, routing.knobs, profile) === undefined);
}
export function scoutPool(run: Pick<TeamRun, "routing" | "lineup">): TeamModelProfile[] {
  const { routing, lineup } = run;
  if (!lineup) return [];
  if (routing?.mode !== "auto") return lineup.implementers;
  return lineup.implementers.filter(profile => fixedRuleFailure(lineup, routing.knobs, profile) !== "contributor");
}
export function escalationPool(run: Pick<TeamRun, "routing" | "lineup">, track?: CapabilityTrack | null): TeamModelProfile[] {
  const { routing, lineup } = run;
  const pool = (lineup?.escalations ?? []).filter(profile => profileSupportsTrack(profile, track));
  if (!lineup || routing?.mode !== "auto") return pool;
  return pool.filter(profile => fixedRuleFailure(lineup, routing.knobs, profile) !== "contributor");
}
export function escalationCandidates(lineup: TeamLineup, knobs: Pick<RoutingKnobs, "allowContributor">, ownProfileId?: string, track?: CapabilityTrack | null): TeamModelProfile[] {
  return (lineup.escalations ?? []).filter(profile => profile.id !== ownProfileId && profileSupportsTrack(profile, track) && fixedRuleFailure(lineup, knobs, profile) === undefined);
}
export function scoutCandidates(lineup: TeamLineup, knobs: Pick<RoutingKnobs, "allowContributor">): TeamModelProfile[] {
  return lineup.implementers.filter(profile => profile.tier !== "strong" && fixedRuleFailure(lineup, knobs, profile) === undefined);
}
export function coversPoint(run: Pick<TeamRun, "routing" | "lineup">, point: RoutingPoint, ownProfileId?: string, track?: CapabilityTrack): boolean {
  const { routing, lineup } = run;
  if (!lineup || !routing || routing.mode !== "auto" || !routing.knobs.points.includes(point)) return false;
  if (point === "start") return lineup.implementers.some(profile => profileSupportsTrack(profile, track) && fixedRuleFailure(lineup, routing.knobs, profile) === undefined);
  if (routing.algorithmVersion < POINTS_ALGORITHM_VERSION) return false;
  return point === "scout" ? scoutCandidates(lineup, routing.knobs).length > 0 : escalationCandidates(lineup, routing.knobs, ownProfileId, track).length > 0;
}
export function hostSelects(run: Pick<TeamRun, "routing" | "routingRevokedAt" | "lineup">, point: "escalation" | "scout", ownProfileId?: string, track?: CapabilityTrack): boolean {
  return run.routingRevokedAt === undefined && coversPoint(run, point, ownProfileId, track);
}
export function hostProfilesFor(run: Pick<TeamRun, "routing" | "lineup">, role: TeamRole, ownProfileId?: string, track?: CapabilityTrack): boolean {
  if (role === "implementer") return coversPoint(run, "escalation", ownProfileId, track);
  if (role === "project-manager") return coversPoint(run, "scout");
  return false;
}
export const PLAN_VERIFICATION_REFUSAL = "Plan rejected: this run uses the project's configured checks. Remove verification and submit a corrected plan. If the checks seem insufficient, explain that in the summary and assign tasks to run additional commands themselves and report results.";
export const PROFILE_REQUIRED_REFUSAL = "Report rejected: name an approved agentProfileId for the escalation and for every scout, then submit the corrected report.";
export const READ_CORRECTIONS = 2;
export function plannerReadsClosed(run: Pick<TeamRun, "members" | "revision">) {
  return (run.members ?? []).filter(member => member.role === "project-manager" && member.revision === run.revision && member.readRefused).length >= READ_CORRECTIONS;
}
export function reportRefusal(team: TeamAssignment, report: TeamReport): string | undefined {
  if (team.role === "project-manager" && report.kind === "plan" && report.verification && team.verificationRefused) return PLAN_VERIFICATION_REFUSAL;
  if (report.kind === "read" && team.role !== "project-manager" && team.role !== "scout")
    return "not-granted: Only a project manager or an assigned scout lead can request readers.";
  if (report.kind === "read-result" && team.role !== "scout")
    return "not-granted: Only the scout assigned to a read step can return its result.";
  if (team.role === "scout" && !["read", "read-result", "findings", "blocked", "question"].includes(report.kind))
    return "Report rejected: A scout reports evidence for its assigned read-only step.";
  const missingProfile = (report.kind === "escalate" && report.agentProfileId === undefined)
    || (report.kind === "explore" && report.tasks.some(task => task.agentProfileId === undefined));
  if (team.hostProfiles !== true && missingProfile) return PROFILE_REQUIRED_REFUSAL;
  return undefined;
}
export function readMemberAttempts(run: Pick<TeamRun, "reads">): number {
  return run.reads?.requests.reduce((sum, req) =>
    sum + req.phases.reduce((count, phase) => count + phase.steps.reduce((n, step) => n + step.memberIds.length, 0), 0), 0) ?? 0;
}
export function memberLimit(run: Pick<TeamRun, "goal" | "handoff" | "reads">): number {
  return ((run.goal ?? run.handoff)?.maxMembers ?? 60) + readMemberAttempts(run);
}
export type LimitFallbackEligibility = (profile: TeamModelProfile) => boolean | "last-resort";
export type ProfileScopeResolver = (profile: TeamModelProfile) => Pick<TeamModelProfile, "accountId" | "providerInstanceId" | "quotaPoolId"> | undefined;
function withProfileScope(profile: TeamModelProfile, resolveScope?: ProfileScopeResolver): TeamModelProfile {
  const resolved = resolveScope?.(profile);
  if (!resolved) return profile;
  const accountId = profile.accountId ?? resolved.accountId;
  const quotaPoolId = profile.quotaPoolId ?? resolved.quotaPoolId;
  if (accountId === profile.accountId && quotaPoolId === profile.quotaPoolId) return profile;
  return {
    ...profile,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(quotaPoolId !== undefined ? { quotaPoolId } : {}),
  };
}
function isProfileLimited(profile: TeamModelProfile, limited: ReadonlySet<string>, resolveScope?: ProfileScopeResolver): boolean {
  const scoped = withProfileScope(profile, resolveScope);
  if (limited.has(scoped.provider)) return true;
  if (scoped.quotaPoolId && limited.has(`${scoped.provider}:${scoped.quotaPoolId}`)) return true;
  if (scoped.accountId && limited.has(`${scoped.provider}:acct:${scoped.accountId}`)) return true;
  return false;
}
export function limitMatchesMember(
  limit: { provider: Provider; quotaPoolId?: string; accountId?: string },
  memberProvider: Provider,
  profile?: Pick<TeamModelProfile, "quotaPoolId" | "accountId">,
): boolean {
  if (limit.provider !== memberProvider) return false;
  if (limit.quotaPoolId !== undefined) return profile?.quotaPoolId === limit.quotaPoolId;
  if (limit.accountId !== undefined) return profile?.accountId === limit.accountId;
  return true;
}
export function matchingMemberLimit<T extends { provider: Provider; quotaPoolId?: string; accountId?: string }>(
  limits: readonly T[],
  memberProvider: Provider,
  profile?: Pick<TeamModelProfile, "quotaPoolId" | "accountId">,
): T | undefined {
  return limits.find(limit => limit.provider === memberProvider && (
    (limit.quotaPoolId !== undefined && profile?.quotaPoolId === limit.quotaPoolId)
    || (limit.quotaPoolId === undefined && limit.accountId !== undefined && profile?.accountId === limit.accountId)
  )) ?? limits.find(limit => limit.provider === memberProvider && limit.quotaPoolId === undefined && limit.accountId === undefined);
}
function resolveFallbackWith(
  lineup: LineupShape,
  profileId: string,
  limited: ReadonlySet<string>,
  eligible?: LimitFallbackEligibility,
  blocked?: (profile: TeamModelProfile) => boolean,
  resolveScope?: ProfileScopeResolver,
): TeamModelProfile | undefined {
  const profiles = lineupProfiles(lineup);
  let current = profiles.find(profile => profile.id === profileId);
  let lastResort: TeamModelProfile | undefined;
  for (let hop = 0; hop < 2 && current?.limitFallback; hop++) {
    const next = profiles.find(profile => profile.id === current!.limitFallback);
    if (next && !isProfileLimited(next, limited, resolveScope) && !blocked?.(next)) {
      const match = eligible?.(next) ?? true;
      if (match === true) return next;
      if (match === "last-resort") lastResort ??= next;
    }
    current = next;
  }
  return lastResort;
}
export function resolveLimitFallback(
  lineup: LineupShape,
  profileId: string,
  limited: ReadonlySet<string>,
  eligible?: LimitFallbackEligibility,
  resolveScope?: ProfileScopeResolver,
): TeamModelProfile | undefined {
  return resolveFallbackWith(lineup, profileId, limited, eligible, undefined, resolveScope);
}
export function switchFallback(
  lineup: TeamLineup,
  profileId: string,
  provider: Provider,
  limited: ReadonlySet<string>,
  eligible?: LimitFallbackEligibility,
  originScope?: Pick<TeamModelProfile, "accountId" | "quotaPoolId">,
  resolveScope?: ProfileScopeResolver,
): TeamModelProfile | undefined {
  const origin = lineupProfiles(lineup).find(profile => profile.id === profileId);
  const originScoped = origin ? withProfileScope(origin, resolveScope) : undefined;
  const effectiveOrigin = originScoped
    ? {
        ...originScoped,
        ...(originScope?.accountId !== undefined ? { accountId: originScope.accountId } : {}),
        ...(originScope?.quotaPoolId !== undefined ? { quotaPoolId: originScope.quotaPoolId } : {}),
      }
    : undefined;
  return resolveFallbackWith(
    lineup,
    profileId,
    limited,
    eligible,
    candidate => effectiveOrigin ? sameQuotaScope(effectiveOrigin, withProfileScope(candidate, resolveScope)) : candidate.provider === provider,
    resolveScope,
  );
}
export const createTeamSchema = z.object({
  requestId: z.uuid(),
  projectId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]),
  useConfiguredLineup: z.boolean().optional(),
  title: z.string().trim().min(1).max(100),
  objective: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.runObjectiveChars),
  parallelism: z.number().int().min(1).max(4).default(2),
}).strict();
export type CreateTeam = z.infer<typeof createTeamSchema>;
export const teamMutationSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), text: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.steeringChars) }).strict();
export const teamDeliveryReconcileSchema = z.object({
  requestId: z.uuid(), revision: z.number().int().min(1), text: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.steeringChars),
  failedOperation: z.object({ pendingId: z.uuid(), headCommit: commitHashSchema,
    attestation: z.object({ boundary: z.literal("delivery-preparation"), processesStopped: z.literal(true), text: z.string().trim().min(1).max(4000) }).strict() }).strict().optional(),
}).strict();
export type TeamDeliveryReconcile = z.infer<typeof teamDeliveryReconcileSchema>;
export const teamVerificationReconcileSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), pendingId: z.uuid(),
  headCommit: commitHashSchema,
  attestation: z.object({ boundary: z.literal("check-only"), processesStopped: z.literal(true), text: z.string().trim().min(1).max(4000) }).strict() }).strict();
export type TeamVerificationReconcile = z.infer<typeof teamVerificationReconcileSchema>;
export const teamMemberRetireSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), sessionId: z.uuid(),
  identity: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().trim().min(1).max(4000) }).strict();
export type TeamMemberRetire = z.infer<typeof teamMemberRetireSchema>;
export const teamActionSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1) }).strict();
export const teamProcessesEndedSchema = z.object({ requestId: z.uuid() }).strict();
export type TeamProcessesEnded = z.infer<typeof teamProcessesEndedSchema>;
export const teamContinueSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), text: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.steeringChars).optional() }).strict();
export type TeamContinue = z.infer<typeof teamContinueSchema>;
export const teamTaskRatingSchema = z.object({ requestId: z.uuid(), score: z.number().int().min(1).max(5), note: z.string().trim().max(1000).optional() }).strict();
export const teamParallelismSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), parallelism: z.number().int().min(1).max(4) }).strict();
export type TeamParallelism = z.infer<typeof teamParallelismSchema>;
const taskId = idSchema;
export { idSchema as taskIdSchema, ownedPathSchema, teamEvidenceSchema };
export const RECORD_DIGEST_BYTES = 6 * 1024;
export const RECORD_REGISTER_BYTES = 6 * 1024;
export const registerDigestSchema = z.strictObject({
  assumptions: z.array(z.strictObject({
    id: z.string().regex(ID_RE),
    status: z.enum(["refuted", "unchecked", "assumed", "verified"]),
    criticality: z.enum(["outcome", "plan", "detail"]),
    statement: z.string(),
  })).max(32),
  questions: z.array(z.strictObject({ id: z.string().regex(ID_RE), text: z.string() })).max(8),
  omitted: z.number().int().min(1).max(40).optional(),
}).superRefine((register, context) => {
  register.assumptions.forEach((item, index) => {
    const bytes = Buffer.byteLength(item.statement);
    if (bytes < 1 || bytes > 500) context.addIssue({ code: "custom", path: ["assumptions", index, "statement"], message: "An assumption statement is 1 to 500 bytes." });
  });
  register.questions.forEach((item, index) => {
    const bytes = Buffer.byteLength(item.text);
    if (bytes < 1 || bytes > 1000) context.addIssue({ code: "custom", path: ["questions", index, "text"], message: "A question is 1 to 1,000 bytes." });
  });
  if (registerDigestBytes(register) > RECORD_REGISTER_BYTES) context.addIssue({ code: "custom", path: ["assumptions"], message: "The register digest is over 6 KiB." });
});
export type RegisterDigest = z.infer<typeof registerDigestSchema>;
export function registerDigestBytes(register: RegisterDigest): number { return Buffer.byteLength(JSON.stringify(register)); }
export const RECORD_LABEL_BYTES = CRITERIA_LABEL_BYTES;
export const recordDigestSchema = z.strictObject({
  version: z.number().int().min(1).max(1_000_000),
  criteria: z.array(z.strictObject({
    id: z.string().regex(ID_RE),
    statement: z.string(),
    check: z.string(),
    producer: z.enum(["host", "evaluator", "owner"]),
    derived: z.literal(true).optional(),
  })).min(1).max(CRITERIA_ROWS_MAX),
  register: registerDigestSchema.optional(),
}).superRefine((digest, context) => {
  const [first, ...rest] = digest.criteria;
  if (first?.id !== "c0" || rest.some(criterion => criterion.id === "c0")) context.addIssue({ code: "custom", path: ["criteria"], message: "The record digest must start with c0 and hold it once." });
  if (first && first.statement !== "") context.addIssue({ code: "custom", path: ["criteria", 0, "statement"], message: "c0 carries its text in the goal context, so its statement is empty." });
  rest.forEach((criterion, index) => {
    const bytes = Buffer.byteLength(criterion.statement);
    if (bytes < 1 || bytes > 1000) context.addIssue({ code: "custom", path: ["criteria", index + 1, "statement"], message: "A criterion statement is 1 to 1,000 bytes." });
  });
  digest.criteria.forEach((criterion, index) => {
    const bytes = Buffer.byteLength(criterion.check);
    if (bytes < 1 || bytes > RECORD_LABEL_BYTES) context.addIssue({ code: "custom", path: ["criteria", index, "check"], message: "A check label is 1 to 120 bytes." });
  });
  if (recordDigestBytes(digest) > RECORD_DIGEST_BYTES) context.addIssue({ code: "custom", path: ["criteria"], message: "The record digest is over 6 KiB." });
});
export type RecordDigest = z.infer<typeof recordDigestSchema>;
export function recordDigestBytes(digest: RecordDigest): number { return Buffer.byteLength(JSON.stringify({ version: digest.version, criteria: digest.criteria })); }
export const teamGoalContextSchema = z.object({
  id: z.uuid(), revision: z.number().int().min(1), cycle: z.number().int().min(1),
  successCriteria: z.string().trim().min(1).max(SHARED_INPUT_LIMITS.goalContextSuccessCriteriaChars),
  nonGoals: z.array(z.string().trim().min(1).max(SHARED_INPUT_LIMITS.nonGoalChars)).max(SHARED_INPUT_LIMITS.nonGoals),
  allowedPaths: z.array(z.union([z.literal("."), ownedPathSchema])).min(1).max(SHARED_INPUT_LIMITS.allowedPaths),
  evidence: z.array(z.string().trim().min(1).max(SHARED_INPUT_LIMITS.evidenceChars)).max(SHARED_INPUT_LIMITS.evidence),
  sourceIssue: z.object({ id: z.uuid(), identifier: z.string().max(100), url: z.url(), title: z.string().max(1000), description: z.string().max(24000).nullable() }).strict().optional(),
  previousWork: z.array(z.string().trim().min(1).max(2000)).max(16),
  deadlineAt: z.iso.datetime(), maxMembers: z.number().int().min(1).max(60), parentRunId: z.uuid().optional(),
  extendMinutes: z.number().int().min(0).max(240).optional(), ceilingAt: z.iso.datetime().optional(),
  ownerExtendedDeadlineAt: z.iso.datetime().optional(),
  record: recordDigestSchema.optional(),
  criteria: criteriaRowsSchema.optional(),
}).strict();
export type TeamGoalContext = z.infer<typeof teamGoalContextSchema>;
export function withoutCriteria(goal: TeamGoalContext): TeamGoalContext {
  if (!goal.criteria) return goal;
  const { criteria: _criteria, ...rest } = goal;
  return rest;
}
export type TeamEvidence = z.infer<typeof teamEvidenceSchema>;
export const teamBriefSchema = z.object({
  title: z.string().trim().min(1).max(100), problem: z.string().trim().min(1).max(3000),
  evidence: z.array(teamEvidenceSchema).min(1).max(12), dataShape: z.string().trim().min(1).max(3000),
  acceptance: z.array(z.string().trim().min(1).max(1000)).min(1).max(8),
  expectedOutcome: z.string().trim().min(1).max(2000), uiChanges: z.boolean(),
  track: capabilityTrackSchema.optional(),
}).strict();
export type TeamBrief = z.infer<typeof teamBriefSchema>;
export const teamAcceptanceEvidenceSchema = z.object({
  criterion: z.number().int().min(1).max(8), verdict: z.enum(["verified", "not-verified", "inconclusive"]),
  evidence: z.string().trim().min(1).max(600),
}).strict();
export type TeamAcceptanceEvidence = z.infer<typeof teamAcceptanceEvidenceSchema>;
export const teamScoutPlanSchema = z.object({ id: taskId, title: z.string().trim().min(1).max(100), instructions: z.string().trim().min(1).max(4000), agentProfileId: z.string().regex(ID_RE).optional() }).strict();
export type TeamScoutPlan = z.infer<typeof teamScoutPlanSchema>;
export const teamTaskCriterionRefsSchema = z.strictObject({
  objectiveVersion: z.number().int().min(1).max(1_000_000),
  criteria: z.array(z.string().regex(ID_RE)).min(1).max(CRITERIA_ROWS_MAX),
}).superRefine((refs, context) => {
  if (new Set(refs.criteria).size !== refs.criteria.length)
    context.addIssue({ code: "custom", path: ["criteria"], message: "A task may name each objective criterion only once." });
});
export type TeamTaskCriterionRefs = z.infer<typeof teamTaskCriterionRefsSchema>;
export type TeamGoalCriteriaPlanPin = { objectiveVersion: number };
export const FINDING_REF_RE = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,127}$/;
export const MAX_TASK_FINDING_USES = 4;
export const taskFindingUsesSchema = z.array(z.string().regex(FINDING_REF_RE)).max(MAX_TASK_FINDING_USES).superRefine((uses, context) => {
  if (new Set(uses).size !== uses.length)
    context.addIssue({ code: "custom", message: "A task may name each finding only once." });
});
export const teamTaskPlanSchema = z.object({
  id: taskId,
  title: z.string().trim().min(1).max(100),
  instructions: z.string().trim().min(1).max(8000),
  agentProfileId: z.string().regex(ID_RE).optional(),
  paths: z.array(ownedPathSchema).min(1).max(SHARED_INPUT_LIMITS.allowedPaths),
  dependsOn: z.array(taskId).max(12),
  criterionRefs: teamTaskCriterionRefsSchema.optional(),
  uses: taskFindingUsesSchema.optional(),
  kind: z.enum(TASK_KINDS).optional(),
  risk: z.literal("elevated").optional(),
  track: capabilityTrackSchema.optional(),
}).strict();
export type TeamTaskPlan = z.infer<typeof teamTaskPlanSchema>;
export const blockerEvidenceSchema = z.object({
  cause: z.object({ status: z.enum(["observed", "hypothesis", "unknown"]), detail: z.string().trim().min(1).max(1200) }).strict(),
  issueRefs: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
  sourceRefs: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
  attemptedFixes: z.array(z.object({ fix: z.string().trim().min(1).max(800), outcome: z.string().trim().min(1).max(800) }).strict()).max(8).optional(),
  proposedRecovery: z.string().trim().min(1).max(1200),
  prevention: z.string().trim().min(1).max(1200),
  validationEvidence: z.array(z.object({ sourceRef: z.string().trim().min(1).max(500), observation: z.string().trim().min(1).max(1000) }).strict()).min(1).max(8),
}).strict().superRefine((evidence, context) => {
  if (Buffer.byteLength(JSON.stringify(evidence), "utf8") > 12 * 1024)
    context.addIssue({ code: "custom", message: "Blocker evidence must fit within 12 KiB of UTF-8 JSON" });
});
export type BlockerEvidence = z.infer<typeof blockerEvidenceSchema>;
const questionReportShape = { kind: z.literal("question"), question: z.string().min(1).max(4000), options: z.array(z.string().min(1).max(500)).max(4).default([]), answerMode: z.enum(["approval", "single", "multiple"]).optional(), interrupt: questionInterruptSchema.optional() };
const recordedDeliveryReconciliationReportSchema = z.object({ kind: z.literal("delivery-reconciliation"), headCommit: commitHashSchema, repository: githubRepository, branch: gitBranch, baseHeadCommit: commitHashSchema, disposition: z.enum(["no-publication", "owned-branch", "pull-request"]), remoteHeadCommit: commitHashSchema.optional(), pullRequestUrl: z.string().trim().min(1).max(500).optional(), summary: z.string().trim().min(1).max(4000) }).strict();
export const strictDeliveryReconciliationReportSchema = deliveryReconciliationReportSchema;
export const taskLimitationsSchema = z.array(z.string().trim().min(1).max(MAX_TASK_LIMITATION_CHARS)).max(MAX_TASK_LIMITATIONS)
  .describe("Optional list of concrete limitations or unverified gaps.");
const sharedTeamReportVariants = [
  permissionDecisionReportSchema,
  z.object({ kind: z.literal("plan"), summary: z.string().min(1).max(4000), parallelism: z.number().int().min(1).max(4).optional(), brief: teamBriefSchema.optional(), tasks: z.array(teamTaskPlanSchema).min(1).max(12), verification: teamVerificationSchema.optional() }).strict(),
  z.object({ kind: z.literal("explore"), summary: z.string().min(1).max(4000), parallelism: z.number().int().min(1).max(4).optional(), tasks: z.array(teamScoutPlanSchema).min(1).max(3) }).strict(),
  z.object({ kind: z.literal("findings"), summary: z.string().min(1).max(4000), evidence: z.array(teamEvidenceSchema).min(1).max(12) }).strict(),
  z.object({ kind: z.literal("no-change"), summary: z.string().min(1).max(4000), evidence: z.array(teamEvidenceSchema).min(1).max(12) }).strict(),
  z.object({ kind: z.literal("escalate"), agentProfileId: z.string().regex(ID_RE).optional(), reason: z.string().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("result"), summary: z.string().min(1).max(8000), limitations: taskLimitationsSchema.optional() }).strict(),
  z.object({ kind: z.literal("review"), verdict: z.enum(["approved", "changes-requested"]), summary: z.string().min(1).max(8000), uiEvidence: z.string().trim().min(1).max(4000).optional(), acceptance: z.array(teamAcceptanceEvidenceSchema).max(8).optional(), rubric: z.array(z.object({ taskId, correctness: z.object({ score: z.number().int().min(1).max(5), why: z.string().trim().min(1).max(300) }).strict(), cleanliness: z.object({ score: z.number().int().min(1).max(5), why: z.string().trim().min(1).max(300) }).strict(), extensibility: z.object({ score: z.number().int().min(1).max(5), why: z.string().trim().min(1).max(300) }).strict(), docs: z.object({ score: z.number().int().min(1).max(5), why: z.string().trim().min(1).max(300) }).strict() }).strict()).max(12).optional() }).strict(),
  z.object({ kind: z.literal("delivery"), headCommit: commitHashSchema, pullRequestUrl: z.string().trim().min(1).max(500), mergeCommit: commitHashSchema, summary: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("delivery-repair"), headCommit: commitHashSchema, summary: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("pull-request"), headCommit: commitHashSchema, pullRequestUrl: z.string().trim().min(1).max(500), summary: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("blocked"), summary: z.string().min(1).max(4000), blocker: blockerEvidenceSchema.optional() }).strict(),
  intentCheckReportSchema,
  verdictReportSchema,
  judgementReportSchema,
] as const;
const liveTeamReportSchema = z.lazy(() => z.discriminatedUnion("kind", [...sharedTeamReportVariants, readRequestSchema, readResultSchema,
  strictDeliveryReconciliationReportSchema,
  z.object({ ...questionReportShape, recommendation: questionRecommendationSchema.optional() }).strict().superRefine(refineQuestion)]));
const publishedReports = () => z.discriminatedUnion("kind", [...sharedTeamReportVariants, readRequestSchema, readResultSchema,
  strictDeliveryReconciliationReportSchema,
  z.object({ ...questionReportShape, recommendation: requiredQuestionRecommendationSchema }).strict().superRefine(refineQuestion)]);
const publishedReportSchema = z.lazy(publishedReports);
export const teamReportSchema = Object.defineProperty(publishedReportSchema, "options", { get: () => publishedReportSchema.unwrap().options }) as
  typeof publishedReportSchema & Pick<ReturnType<typeof publishedReports>, "options">;
export const recordedTeamReportSchema = z.lazy(() => z.discriminatedUnion("kind", [...sharedTeamReportVariants, readRequestSchema, readResultSchema,
  recordedDeliveryReconciliationReportSchema,
  z.object({ ...questionReportShape, recommendation: questionRecommendationSchema.optional() }).strict().superRefine(refineQuestion)]));
export type LiveTeamReport =
  | Exclude<z.infer<typeof liveTeamReportSchema>, { kind: "delivery-reconciliation" | "permission-decision" }>
  | DeliveryReconciliationReport
  | PermissionDecisionReport;
export type TeamReport = z.infer<typeof recordedTeamReportSchema>;
export const teamReportEnvelopeSchema = z.object({ requestId: z.uuid(), runId: z.uuid(), memberId: z.uuid(), revision: z.number().int().min(1), report: liveTeamReportSchema }).strict();
export const recordedTeamReportEnvelopeSchema = z.object({ requestId: z.uuid(), runId: z.uuid(), memberId: z.uuid(), revision: z.number().int().min(1), report: recordedTeamReportSchema }).strict();
export interface TeamReportEnvelope {
  requestId: string;
  runId: string;
  memberId: string;
  revision: number;
  report: LiveTeamReport;
}
export type RecordedTeamReportEnvelope = z.infer<typeof recordedTeamReportEnvelopeSchema>;
export type TeamAssignment = { runId: string; memberId: string; revision: number; role: TeamRole | "mission-coordinator"; taskId?: string; verificationRefused?: true; entryTools?: true; hostProfiles?: true };
export type TeamStatus = "planning" | "discovering" | "implementing" | "integrating" | "verifying" | "reviewing" | "delivering" | "merged" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "no-change" | "cancelled";
export interface TeamMember extends TeamAssignment {
  readProgress?: { turns: number; evidence: TeamEvidence[]; entryId?: string };
  readRefused?: true;
  goalCriteriaPlan?: TeamGoalCriteriaPlanPin;
  role: TeamRole;
  provider?: Provider;
  modelProfile?: TeamModelProfile;
  sessionId: string;
  nativeSessionId?: string;
  continuation?: NativeContinuation;
  turns?: { sessionId: string; decisionId: string; startedAt: string; mode: "start" | "resume" }[];
  pendingFeedback?: string;
  title: string;
  status: "queued" | "running" | "waiting" | "reported" | "stopped" | "unavailable";
  cwd: string;
  scratchDirectory?: string;
  baseCommit: string;
  prompt: string;
  contextFeedback?: string;
  startedAt?: string;
  reportedAt?: string;
  lastActivityAt?: string;
  spinnerOnlySince?: string;
  pendingLimit?: boolean;
  pendingCapacity?: boolean;
  stalledAt?: string;
  stalledSourceMemberId?: string;
  report?: TeamReport;
  cursor: number;
  entryCursor?: number;
  stopRequestId: string;
  stoppedReason?: string;
  permissionBlocked?: { code: "locked"; at: string };
  workspaceRemovedAt?: string;
  savedWork?: TeamMemberSavedWork;
  retirement?: { requestId: string; at: string; identity: string; seq: number; processes: number; unsignalable: number };
  exitConfirmedAt?: string;
  usage?: UsageTotals;
}
export const ACTIVE_MEMBER_STATUSES: readonly TeamMember["status"][] = ["queued", "running", "reported", "unavailable"];
export type TaskRouting = { profileId: string; by: "router" | "fallback" };
export interface TeamTask extends TeamTaskPlan {
  revision: number;
  status: "pending" | "running" | "waiting" | "integrated" | "blocked";
  memberId?: string;
  commit?: string;
  summary?: string;
  limitations?: string[];
  rubric?: { version: 1; correctness: { score: number; why: string }; cleanliness: { score: number; why: string }; extensibility: { score: number; why: string }; docs: { score: number; why: string }; reviewerProfileId: string };
  ownerRating?: { score: 1 | 2 | 3 | 4 | 5; note?: string; at: string };
  diffStat?: { added: number; removed: number; files: number; docs: boolean; tests: boolean };
  changedPaths?: { paths: string[]; truncated: boolean };
  reviewRounds?: number;
  escalation?: { fromProfileId?: string; toProfileId: string; reason: string; memberId: string; at: string };
  limitSwitches?: { fromProfileId?: string; toProfileId: string; reason: string; resetsAt?: string; memberId: string; at: string }[];
  routing?: TaskRouting;
}
export interface TeamContinuation {
  revision: number;
  requestId: string;
  at: string;
  reason: string;
  baseCommit?: string;
  headCommit: string;
  tasks: TeamTask[];
  review?: { verdict: "approved" | "changes-requested"; summary: string; revision: number; uiEvidence?: string; acceptance?: TeamAcceptanceEvidence[] };
  brief?: TeamBrief;
}
export interface TeamScout extends TeamScoutPlan {
  readOutput?: ReadOutput;
  readLead?: boolean;
  status: "pending" | "running" | "waiting" | "complete";
  routing?: TaskRouting;
  memberId?: string;
  summary?: string;
  evidence?: TeamEvidence[];
}
export type ReplayLink = { jobId: string; trialId: string; purpose: "replay" | "gate" | "duel"; ending?: TrialEnding | JudgeEnding; resultCommit?: string; resetsAt?: string; judgement?: Judgement; judgeMinutes?: number; pairedProviders?: Provider[]; launchWait?: string };
export interface TeamRun {
  blackboard?: { tools: true };
  routing?: TeamRunRouting;
  routingRevokedAt?: string;
  autonomy?: AutonomyMode;
  intentCheck?: "on" | "off";
  register?: "on";
  verdicts?: "on";
  searches?: SearchState[];
  reads?: ReadsState;
  assessment?: RunAssessment;
  permissions?: TeamPermissions;
  permissionsRevokedAt?: string;
  permissionDecisions?: TeamPermissionDecision[];
  permissionRecovery?: TeamPermissionRecoveryState;
  permissionAgentDecisions?: TeamPermissionAgentDecision[];
  establishChecks?: true;
  verification?: TeamVerification;
  verificationCorrections?: number[];
  reviewCorrections?: number[];
  verificationReconciliations?: { requestId: string; pendingId: string; revision: number; round: number; headCommit: string; interruptedChecks: number; attestation: string; at: string }[];
  changes?: { headCommit: string; recordedAt: string; files: { path: string; status: "added" | "modified" | "removed" | "renamed"; added: number | null; removed: number | null }[]; truncated: boolean };
  delivery?: TeamDelivery;
  publication?: TeamPublication;
  deliveryReceipt?: { revision: number; headCommit: string; pullRequestUrl: string; mergeCommit: string; summary: string; reportedAt: string };
  pullRequest?: { revision: number; headCommit: string; pullRequestUrl: string; summary: string; reportedAt: string; branch?: string };
  deliveryRecoveryAttempts?: number;
  reviewFeedback?: ReviewFeedbackEntry[];
  recovery?: {
    attempts: number;
    status: "stopping" | "planning" | "complete" | "exhausted";
    source: { code: string; memberId: string; revision: number; reportKind?: TeamReport["kind"]; reason: string; at: string };
  };
  deliveryRecovery?: {
    attempts: number;
    status: "stopping" | "planning" | "replanning" | "complete" | "exhausted";
    revision: number;
    headCommit: string;
    policyHash: string;
    sourceMemberId: string;
    lastFailureHash?: string;
    lastEvidenceHash?: string;
    baseHeadCommit?: string;
    integratedHeadCommit?: string;
    disposition?: "no-publication" | "owned-branch" | "pull-request";
  };
  deliveryOperationReconciliations?: { requestId: string; pendingId: string; pendingKind: "result"; revision: number; headCommit: string;
    source: { memberId: string; role: "delivery" }; failure: { code: string; reason: string; at: string };
    report: Extract<TeamReport, { kind: "delivery-reconciliation" }> & { disposition: "no-publication" }; recoveryAttempts: number;
    attestation: { boundary: "delivery-preparation"; processesStopped: true; text: string }; at: string }[];
  baseStale?: { fetchedAt?: string; reason: "fetch-failed"; category: "auth" | "network" | "not-found" | "other" };
  baseBehind?: { mirrorHead: string };
  titleSource?: "request" | "model" | "brief";
  linearTracking?: boolean;
  linear?: LinearTrackingView;
  id: string;
  projectId: string;
  provider: Provider;
  lineup?: TeamLineup;
  goal?: TeamGoalContext;
  missionId?: string;
  replay?: ReplayLink;
  requestSource?: ConnectorSource;
  workspaceRemovedAt?: string;
  handoff?: import("./handoff-types.js").TeamHandoffContext;
  brief?: TeamBrief;
  discovery?: { revision: number; summary: string; tasks: TeamScout[]; completedAt?: string };
  noChange?: { summary: string; evidence: TeamEvidence[] };
  stopReason?: "deadline" | "member-limit";
  title: string;
  objective: string;
  parallelismCeiling?: number;
  parallelism: number;
  revision: number;
  status: TeamStatus;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  workspace: string;
  branch: string;
  baseCommit: string;
  headCommit?: string;
  tasks: TeamTask[];
  continuations?: TeamContinuation[];
  members: TeamMember[];
  decisions: TeamDecision[];
  checks: TeamCheck[];
  steering: { text: string; revision: number; at: string; source?: SteeringSource }[];
  events: { at: string; text: string }[];
  reason?: string;
  blockCode?: string;
  review?: { verdict: "approved" | "changes-requested"; summary: string; revision: number; uiEvidence?: string; acceptance?: TeamAcceptanceEvidence[] };
  round: number;
}
export type TeamWaitReasonKind =
  | "worker-slot"
  | "dependency"
  | "owner-decision"
  | "provider-prompt"
  | "provider-limit"
  | "integration-order"
  | "linear-sync"
  | "spinner-only"
  | "stalled";

export interface TeamWaitReason {
  kind: TeamWaitReasonKind;
  summary: string;
  taskId?: string;
  memberId?: string;
  decisionId?: string;
  blockedByTaskIds?: string[];
  since?: string;
  resetsAt?: string;
}

export type TeamView = Omit<TeamRun, "members" | "permissionDecisions" | "permissionRecovery"> & {
  lastActivityAt: string;
  pendingOperation?: TeamPendingOperation;
  leftoverProcesses?: TeamLeftoverProcesses;
  publishing?: boolean;
  members: Omit<TeamMember, "prompt" | "contextFeedback" | "nativeSessionId" | "continuation" | "turns" | "pendingFeedback" | "goalCriteriaPlan">[];
  permissionDecisions?: Omit<TeamPermissionDecision, "prompt" | "coordinatorSessionId">[];
  permissionRecovery?: { outcomes: TeamPermissionRecoveryView[] };
  usage: UsageRollup;
  providerLimits: ProviderLimit[];
  workers: { limit: number; max: number; running: number; ready: number };
  waitReasons?: TeamWaitReason[];
  resumable: boolean;
  continuable: boolean;
};

export type GithubReviewSource = { kind: "github-review"; id: string; name: string };
export type SteeringSource = ConnectorSource | GithubReviewSource | "coordinator";
export const githubReviewSource = (reviewId: string): GithubReviewSource => ({ kind: "github-review", id: reviewId, name: "Your GitHub review" });
export type ReviewFeedbackOutcome = "accepted" | "applied" | "approved-seen" | "dismissed" | "stale-head" | "no-text" | "before-enable" | "limit" | "superseded" | "refused";
export type ReviewFeedbackEntry = { reviewId: string; state: "CHANGES_REQUESTED" | "APPROVED" | "DISMISSED"; submittedAt: string; receivedAt: string; outcome: ReviewFeedbackOutcome };
export const ownerSteering = (item: { source?: SteeringSource }) => !item.source || typeof item.source === "object" && item.source.kind === "github-review";
export const inputSourceLabel = (source?: SteeringSource | "slack") =>
  typeof source === "object" ? (source.kind === "github-review" ? "Owner (GitHub review)" : `Connector (${source.name})`) : source === "coordinator" ? "Mission coordinator" : "Owner";
export const decisionAnswerLabel = (decision: Pick<TeamDecision, "answeredBy" | "source" | "defaultContinued">) =>
  decision.defaultContinued ? "Autonomous default" : decision.answeredBy === "connector" ? (decision.source ? inputSourceLabel(decision.source) : "Connector") : decision.answeredBy === "coordinator" ? "Mission coordinator" : "User";
export const decisionAuthorityQuestion = (decision: Pick<TeamDecision, "question" | "intentQuestions">) =>
  decision.intentQuestions ? `The intent check's questions ${decision.intentQuestions.join(", ")}` : decision.question;
