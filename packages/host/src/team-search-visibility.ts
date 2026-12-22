import type { TeamAssignment, TeamDecision, TeamRun, TeamTask } from "./team-types.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unseal } from "./vault.js";

export function isSearchChallenger(run: Pick<TeamRun, "searches">, memberId: string): boolean {
  return run.searches?.some(search => search.mode === "live" &&
    search.contestants.some((contestant, index) => index > 0 && contestant.memberId === memberId)) ?? false;
}

export type SearchAuthor = { memberId: string; revision?: number };

export function privateSearchAuthors(run: TeamRun): SearchAuthor[] {
  const searches = (run.searches ?? []).filter(search => search.mode === "live");
  if (!searches.length) return [];
  const tasks = [...(run.tasks ?? []), ...(run.continuations ?? []).flatMap(item => item.tasks)];
  const authors: SearchAuthor[] = [];
  for (const search of searches) {
    for (const contestant of search.contestants) {
      const matches = (run.members ?? []).filter(item => item.runId === run.id && item.memberId === contestant.memberId);
      const member = matches.length === 1 && matches[0].taskId === search.decisionKey ? matches[0] : undefined;
      if (member && tasks.some(task => task.id === member.taskId && task.revision === member.revision && task.memberId === member.memberId && task.status === "integrated")) continue;
      authors.push({ memberId: contestant.memberId, revision: member?.revision });
    }
  }
  return authors;
}

export function searchAuthorVisible(authors: readonly SearchAuthor[], memberId: string | undefined, revision?: number): boolean {
  return !authors.some(author => author.memberId === memberId && (revision === undefined || author.revision === undefined || author.revision === revision));
}

export function visibleSearchTask(task: TeamTask, authors: readonly SearchAuthor[]): TeamTask {
  const { search: _search, ...copy } = task as TeamTask & { search?: unknown };
  if (!searchAuthorVisible(authors, task.memberId, task.revision)) {
    delete copy.memberId;
    delete copy.summary;
    delete copy.commit;
    delete copy.limitations;
    delete copy.changedPaths;
    delete copy.diffStat;
    delete copy.rubric;
    delete copy.ownerRating;
  }
  if (copy.escalation && !searchAuthorVisible(authors, copy.escalation.memberId, task.revision)) delete copy.escalation;
  if (copy.limitSwitches?.some(item => !searchAuthorVisible(authors, item.memberId, task.revision))) {
    copy.limitSwitches = copy.limitSwitches.filter(item => searchAuthorVisible(authors, item.memberId, task.revision));
    if (!copy.limitSwitches.length) delete copy.limitSwitches;
  }
  return copy;
}

export function visibleSearchDecisions(run: TeamRun, authors = privateSearchAuthors(run)): TeamDecision[] {
  return (run.decisions ?? []).flatMap(decision => {
    if (searchAuthorVisible(authors, decision.memberId, decision.revision)) return [decision];
    if (decision.answeredBy !== "owner") return [];
    return [{ id: decision.id, revision: decision.revision, memberId: "unattributed", question: "Owner direction", options: [],
      createdAt: decision.createdAt, answeredAt: decision.answeredAt, answer: decision.answer, answeredBy: "owner", answerMode: decision.answerMode }];
  });
}

export function readEntryRun(stateDir: string, key: Buffer, team: TeamAssignment, sessionId: string): TeamRun | undefined {
  if (!/^[a-f0-9-]{36}$/i.test(team.runId)) return undefined;
  try {
    const { run } = unseal<{ run: TeamRun }>(key, `team:${team.runId}`, readFileSync(join(stateDir, "teams", `${team.runId}.sealed`), "utf8"));
    const matches = run.members.filter(member => member.memberId === team.memberId);
    const member = matches.length === 1 ? matches[0] : undefined;
    if (run.id !== team.runId || run.revision !== team.revision || !member ||
      member.runId !== team.runId || member.revision !== team.revision || member.sessionId !== sessionId ||
      member.role !== team.role || member.taskId !== team.taskId) return undefined;
    return run;
  } catch { return undefined; }
}
