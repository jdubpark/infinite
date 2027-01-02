import { ACTIVE_MEMBER_STATUSES, decisionAnswerLabel, memberLimit, type TeamDecision, type TeamAssignment, type TeamMember, type TeamPermissionDecision, type TeamReport, type TeamRun } from "./team-types.js";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Config } from "./types.js";
import type { Manager } from "./manager.js";
import { ownerOnlyPrompt, type Prompt } from "@infinite/attention";
import { isCollapsedPermissionPrompt, oneShotPermissionOption } from "./team-permissions.js";
import type { Stored } from "./teams.js";
import { activeStageForRole } from "./stall-recovery.js";
import { privateSearchAuthors, searchAuthorVisible } from "./team-search-visibility.js";

export function canReuseMemberPrompt(run: TeamRun, member: TeamMember) {
  return member.role !== "implementer" || searchAuthorVisible(privateSearchAuthors(run), member.memberId, member.revision);
}

export function answerFeedback(run: TeamRun, member: TeamMember, decision: TeamDecision) {
  const previous = canReuseMemberPrompt(run, member) ? member.contextFeedback ?? member.prompt : undefined;
  return [previous, `${decisionAnswerLabel(decision)} answered: ${decision.answer}`].filter(Boolean).join("\n\n");
}

export const damagedReadStateReason = "The saved record of this team's read requests is damaged, so their results cannot be matched to its agents. The host kept a copy with the team.";

export function hasQueuedAnswer(stored: Stored) {
  const { run } = stored;
  return run.members.some(member => {
    if (member.revision !== run.revision || member.status !== "queued" || activeStageForRole(member.role) !== run.status) return false;
    const link = stored.ledgerReplaces?.[member.memberId];
    if (link) return link.cause === "answer";
    return run.decisions.some(decision => {
      if (decision.revision !== run.revision || !decision.answer) return false;
      const prior = run.members.find(candidate => candidate.memberId === decision.memberId);
      return prior?.status === "stopped" && prior.role === member.role && prior.taskId === member.taskId &&
        prior.cwd === member.cwd && prior.baseCommit === member.baseCommit && member.contextFeedback === answerFeedback(run, prior, decision);
    });
  });
}

export const nextDeliveryReason = "The host starts the next delivery agent by itself when its audit gate is open and the reviewed head is published. See `infinite audit status`.";
export const heldReports = new WeakSet<TeamReport>();
export function waitingDelivery({ run, halt, deliveryAttempt }: Stored) {
  const member = halt ? undefined : run.members.find(item => item.memberId === deliveryAttempt?.memberId);
  const unused = member?.status === "reported" ? deliveryAttempt?.waiting
    : member?.report?.kind === "blocked" && run.recovery?.status === "stopping";
  return unused ? member : undefined;
}

export function heldStage(stored: Stored, unlaunched?: (member: TeamMember) => boolean) {
  if (stored.run.status !== "paused") return undefined;
  const delivery = waitingDelivery(stored);
  if (delivery) return delivery.status === "reported" ? "delivering" : "planning";
  if (!stored.ownerHalt?.waiting) return undefined;
  if (stored.ownerHalt.resumeStage) return stored.ownerHalt.resumeStage;
  if (!unlaunched) return "needs-input";
  const { run } = stored, decisions = run.decisions.filter(item => item.revision === run.revision);
  if (decisions.some(item => !item.answer) || run.members.some(member => member.revision === run.revision && member.status === "waiting" && member.role !== "permission-coordinator")) return "needs-input";
  const queued = run.members.filter(member => member.revision === run.revision && ACTIVE_MEMBER_STATUSES.includes(member.status) && member.role !== "permission-coordinator");
  return decisions.length && queued.length && queued.every(member => unlaunched(member))
    ? activeStageForRole(queued[0]!.role) : "needs-input";
}

export type TeamKernel = {
  readonly records: Map<string, Stored>;
  readonly commands: Map<string, AbortController>;
  readonly manager: Manager;
  readonly config: Config;
  readonly closed: boolean;
  save(stored: Stored): void;
  event(stored: Stored, text: string): void;
  record(id: string): Stored;
  enqueue<T>(runId: string, task: () => T | Promise<T>): Promise<T>;
  operation<T>(stored: Stored, kind: NonNullable<Stored["pending"]>["kind"], perform: (signal: AbortSignal) => Promise<T>, complete: (value: T) => void | (() => void),
    sourceMember?: TeamMember, sourceWorkspace?: "member" | "integration"): void;
  assertRunPath(stored: Stored, path: string, create?: boolean): void;
  assertBudget(run: TeamRun, addingMember?: boolean): void;
  block(stored: Stored, error: unknown, sourceMember?: TeamMember): void;
};

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const timestamp = () => new Date().toISOString();
export const activeMember = (member: TeamMember) => ACTIVE_MEMBER_STATUSES.includes(member.status);
export function permissionCoordinatorDecision(run: TeamRun, member: TeamMember) {
  const decisions = run.permissionDecisions ?? [];
  const matches = (decision: TeamPermissionDecision) =>
    decision.coordinatorMemberId === member.memberId && decision.revision === member.revision;
  return decisions.find(decision => matches(decision) && decision.coordinatorSessionId === member.sessionId)
    ?? decisions.find(decision => matches(decision) && decision.coordinatorSessionId === undefined);
}
const inactiveTeamStatuses = new Set(["cancelled", "ready-for-review", "merged", "no-change"]);
export const activeTeamRun = (status: string) => !inactiveTeamStatuses.has(status);
export const automaticRecoveryLimit = 2;
export const deliveredAtRevision = (run: Pick<TeamRun, "pullRequest" | "revision">) => run.pullRequest?.revision === run.revision;
export const ownerDeliveryRoute = (run: TeamRun, lead: string) => run.goal && (run.status !== "paused" || run.relayApplied) || run.missionId || run.handoff || run.workspaceRemovedAt || run.stopReason || run.members.length >= Math.min(60, memberLimit(run)) || run.pullRequest && !run.pullRequest.branch ? ""
  : `${lead} \`infinite ${run.goal ? `goal resume ${run.goal.id}` : `team reconcile-delivery ${run.id}`} "TEXT"\` starts another delivery agent, which inspects the branch and the pull request first.${run.goal ? ` After the goal's time limit, \`infinite goal extend ${run.goal.id} MINUTES\` comes before it.` : ""}`;
export const openGoalDelivery = ({ run, deliveryAttempt }: Stored) => Boolean(run.goal && deliveryAttempt);
export function recordsGoalDelivery({ run, pending, deliveryAttempt: attempt }: Stored) {
  if (!run.goal || !attempt) return false;
  return pending ? pending.kind === "result" && pending.source?.memberId === attempt.memberId
    : !attempt.waiting && run.members.some(member => member.memberId === attempt.memberId && activeMember(member) && Boolean(member.report));
}
export const recoveriesUsed = (run: Pick<TeamRun, "deliveryRecovery" | "recovery" | "deliveryRecoveryAttempts">) =>
  Math.max(run.deliveryRecovery?.attempts ?? 0, run.recovery?.attempts ?? 0, run.deliveryRecoveryAttempts ?? 0);
export const livePermissionRecoveryStatuses = new Set(["expanding", "diagnosing", "reviewing-evidence"]);
export const permissionUncertain = (run: { permissionDecisions?: readonly Pick<TeamPermissionDecision, "status">[] }) =>
  (run.permissionDecisions ?? []).some(decision => ["pending", "reviewing", "approved", "answering", "escalated", "uncertain"].includes(decision.status));
export const screenPermissionPrompt = (prompt: Prompt) => prompt.source === "screen" && prompt.kind === "permission" && prompt.pinned === true && Boolean(prompt.hash);
export const coordinatorPermissionPrompt = (prompt: Prompt) => !ownerOnlyPrompt(prompt) &&
  (oneShotPermissionOption(prompt) !== undefined || isCollapsedPermissionPrompt(prompt) || screenPermissionPrompt(prompt));
export const permissionPromptKey = (targetSessionId: string, promptId: number, promptHash: string) => `${targetSessionId}:${promptId}:${promptHash}`;
export const boundedRecoveryText = (value: string, max = 400) => [...value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("");
export function permissionRequestCount(run: TeamRun) {
  return new Set((run.permissionDecisions ?? [])
    .map(item => item.recoveryRequestId ?? run.permissionRecovery?.requests.find(request => request.revision === item.revision &&
      request.targetSessionId === item.targetSessionId && request.promptId === item.promptId)?.id ?? permissionPromptKey(item.targetSessionId, item.promptId, item.promptHash))).size;
}
export const assignment = (member: TeamMember, agentText = false): TeamAssignment => ({ runId: member.runId, memberId: member.memberId, revision: member.revision, role: member.role, ...(member.taskId ? { taskId: member.taskId } : {}),
  ...(member.verificationRefused ? { verificationRefused: true } : {}), ...(member.entryTools ? { entryTools: true as const } : {}), ...(member.hostProfiles && !agentText ? { hostProfiles: true as const } : {}) });
export function teamRunDirectory(workspace: string) {
  const parent = dirname(workspace);
  return ["recovery", "verification"].includes(basename(parent)) ? dirname(parent) : parent;
}
export function filesystemEntryExists(path: string) {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export function terminalPermissionCoordinator(run: TeamRun, member: TeamMember) {
  if (member.role !== "permission-coordinator") return false;
  const decision = permissionCoordinatorDecision(run, member);
  return Boolean(decision && (["stale", "escalated"].includes(decision.status) ||
    decision.status === "answered" && decision.receipt?.state === "delivered" && decision.receipt.result === "closed"));
}
