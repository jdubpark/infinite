import { randomUUID } from "node:crypto";
import { autonomyOf, type AutonomyMode } from "./autonomy.js";
import { formatPreviousWork, type GoalDigestOrigin } from "./goal-cycle-digest.js";
import { ceilingOf } from "./goal-cycle-usage.js";
import type { RelayDecision } from "./goal-relay-launch.js";
import { parentCycle, type ParentRuns } from "./goal-parent.js";
import { wakeObjective } from "./goal-standing.js";
import { criteriaRowsFor } from "./goal-verdicts.js";
import { objectivePromptsOn, objectiveRegisterOn } from "./objective-digest.js";
import { digestEvent, goalRecordDigest, type GoalHolder } from "./objective-goals.js";
import type { PendingWake } from "./signals/types.js";
import type { CreateTeam, TeamGoalContext } from "./team-types.js";
import type { Config } from "./types.js";

export type PendingLaunch = { request: CreateTeam; context: TeamGoalContext; autonomy?: AutonomyMode; wake?: PendingWake; relay?: RelayDecision };

export function cycleLaunch(stored: GoalHolder & { digestOrigin?: GoalDigestOrigin }, config: Config, cycle: number,
  maxMembers: number, useWake: boolean, teams: ParentRuns, event: (text: string) => void): PendingLaunch {
  const goal = stored.goal;
  const project = config.projects.find(value => value.id === goal.projectId);
  const pinned = objectivePromptsOn(project) ? goalRecordDigest(stored, project?.team?.checks ?? [], objectiveRegisterOn(project)) : undefined;
  const note = digestEvent(goal.events, pinned);
  if (note) event(note);
  const { cycle: parent, lost } = parentCycle(stored, config, teams);
  if (lost) {
    delete stored.best;
    event(lost);
  }
  const sourceIssue = goal.linear?.issue;
  const context: TeamGoalContext = { id: goal.id, revision: goal.revision, cycle, successCriteria: goal.successCriteria, nonGoals: goal.nonGoals, allowedPaths: goal.allowedPaths, evidence: goal.evidence,
    ...(sourceIssue ? { sourceIssue: { id: sourceIssue.id, identifier: sourceIssue.identifier, url: sourceIssue.url, title: sourceIssue.title, description: sourceIssue.description } } : {}),
    previousWork: formatPreviousWork(goal, stored.digestOrigin, parent?.teamId),
    deadlineAt: goal.deadlineAt, maxMembers, ...(parent ? { parentRunId: parent.teamId } : {}),
    extendMinutes: goal.extendMinutes ?? 0, ceilingAt: ceilingOf(goal), ...(pinned && "digest" in pinned ? { record: pinned.digest } : {}), ...criteriaRowsFor(stored, project) };
  const wake = goal.standing && useWake ? goal.pendingWake : undefined;
  const objective = wakeObjective([goal.objective, ...goal.steering.map(value => `User direction: ${value.text}`)].join("\n\n"), wake);
  const autonomy = autonomyOf(goal);
  const launch = { context, autonomy, request: { requestId: randomUUID(), projectId: goal.projectId, provider: goal.lineup.coordinator.provider, useConfiguredLineup: true, title: `${goal.title} · ${cycle}`.slice(0, 100), objective, parallelism: goal.parallelism },
    ...(wake ? { wake } : {}) };
  if (wake) goal.pendingWake = undefined;
  return launch;
}
