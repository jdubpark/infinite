import { ownerOnlyPrompt } from "@infinite/attention";
import { publicAttention, type Manager } from "./manager.js";
import { isEvalSession } from "./types.js";
import type { CmuxSessions } from "./cmux/index.js";
import type { TeamService } from "./teams.js";
import type { GoalService } from "./goals.js";
import type { MissionService } from "./missions.js";
import type { PermissionDeliveryService } from "./permission-agent-types.js";
import type { InterruptClass } from "./permission-policy.js";
import { promptAssignment } from "./notifier.js";
import { buildDecisionQueue, type DecisionQueue } from "./decision-queue.js";

const ownerReasons: Record<InterruptClass, string> = {
  "production-or-staging": "Only the owner can approve production or staging changes.",
  credentials: "Only the owner can approve new or external credentials.",
  money: "Only the owner can approve actions involving money.",
  "destructive-outside-workspace": "Only the owner can approve destructive changes outside the workspace.",
  "global-or-account-settings": "Only the owner can approve changes to global or account settings.",
};

export async function readDecisionQueue(input: {
  manager: Pick<Manager, "list">;
  cmux: Pick<CmuxSessions, "list"> | undefined;
  permissions: Pick<PermissionDeliveryService, "holder" | "ownerClass">;
  teams: Pick<TeamService, "decisionQueueCandidates" | "decisionQueueSessionOrigin" | "promptOwner"> & Partial<Pick<TeamService, "promptAssignment">>;
  goals: Pick<GoalService, "decisionAnswerable">;
  missions: Pick<MissionService, "decisionQueueCandidates">;
}): Promise<DecisionQueue> {
  const native = (await input.manager.list({ includeFullMessage: true }))
    .filter(session => !isEvalSession(session));
  const known = new Set(native.filter(session => session.status === "running" && session.nativeSession && session.pid)
    .map(session => `${session.provider}:${session.nativeSession!.id}:${session.pid}`));
  const external = input.cmux ? (await input.cmux.list()).filter(session => session.status !== "running" || !session.nativeSession || !session.pid ||
    !known.has(`${session.provider}:${session.nativeSession.id}:${session.pid}`)) : [];
  const sessions = [...native, ...external].map(session => {
    const fullAttention = session.attention;
    const waiting = fullAttention.state === "needs-you" && Boolean(fullAttention.prompt);
    const assignment = waiting ? promptAssignment({ id: session.id, attention: fullAttention }, input.permissions, input.teams) : { owner: "undecided" as const };
    if (assignment.owner === "user" && fullAttention.prompt?.kind === "permission") {
      const reason = input.permissions.ownerClass?.(session.id, fullAttention.prompt.id);
      if (reason && Object.hasOwn(ownerReasons, reason)) assignment.reviewReason = ownerReasons[reason];
      else if (fullAttention.prompt.pinned === false && !ownerOnlyPrompt(fullAttention.prompt))
        assignment.reviewReason = "Infinite does not recognize the text below this dialog, so it leaves the answer to you.";
    }
    return { id: session.id, title: session.title, projectId: session.projectId, status: session.status, backend: session.backend, attention: publicAttention(fullAttention), ...assignment,
      team: assignment.owner === "user" && session.team ? input.teams.decisionQueueSessionOrigin(session.team.runId, session.team.role) : undefined };
  });
  const teams = input.teams.decisionQueueCandidates().map(candidate => ({ ...candidate,
    goalCanAnswer: !candidate.goal || input.goals.decisionAnswerable(candidate.id, candidate.held) }));
  return buildDecisionQueue({ sessions, teams, missions: input.missions.decisionQueueCandidates() });
}
