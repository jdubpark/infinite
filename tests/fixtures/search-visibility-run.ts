import type { TeamMember, TeamRun, TeamTask } from "../../packages/host/src/team-types.js";
import { hostEntryIds } from "./host-entry-run.js";

export const SEARCH_MARKERS = { primary: "primary-result-secret", challenger: "challenger-result-secret", search: "search-identity-private" };

export function addLiveSearch(run: TeamRun): { primary: TeamMember; challenger: TeamMember; task: TeamTask } {
  const primary = run.members.find(member => member.memberId === hostEntryIds.implA)!;
  const task = run.tasks.find(item => item.id === primary.taskId)!;
  primary.report = { kind: "result", summary: SEARCH_MARKERS.primary };
  const challenger: TeamMember = { ...primary, memberId: "00000000-0000-4000-8000-000000000aa1", report: { kind: "result", summary: SEARCH_MARKERS.challenger } };
  run.members.push(challenger);
  Object.assign(task, { status: "waiting", memberId: primary.memberId, summary: SEARCH_MARKERS.primary });
  delete task.commit;
  run.searches = [{
    id: SEARCH_MARKERS.search, mode: "live", start: "together", state: "wide", decisionKey: task.id,
    criterionId: "task-criterion", command: "check-digest", baseCommit: primary.baseCommit, armedAt: run.createdAt,
    contestants: [
      { memberId: primary.memberId, profileId: "primary-profile", gate: { result: "fail-check", ms: 10, at: run.createdAt } },
      { memberId: challenger.memberId, profileId: "challenger-profile", gate: { result: "pass", ms: 10, at: run.createdAt } },
    ],
  }];
  return { primary, challenger, task };
}
