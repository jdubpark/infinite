import { heldRecordState } from "./objective-holder.js";
import type { GoalRecordPort } from "./objective-intent.js";
import { rebuildVersion } from "./objective-record.js";
import type { ConsumerHost } from "./team-consumer.js";
import { digest } from "./team-kernel.js";
import { decisionAnswerLabel, type TeamBrief, type TeamMember, type TeamProject, type TeamReport, type TeamRun, type TeamTask } from "./team-types.js";
import { assertMemberReadOnly, TeamError, teamPathAllowed, type MemberWriteScope } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Config } from "./types.js";

export const capacityCeiling = (run: Pick<TeamRun, "parallelismCeiling" | "handoff">) => run.parallelismCeiling ?? (run.handoff ? 2 : 4);

export function assertPlannerCapacity(run: TeamRun, parallelism: number | undefined) {
  const ceiling = capacityCeiling(run);
  if (parallelism !== undefined && parallelism > ceiling)
    throw new TeamError(409, "team-parallelism-limit", `The project manager selected ${parallelism} workers, above this run's capacity ceiling of ${ceiling}.`);
}

export function applyTeamBriefTitle(run: TeamRun, brief: TeamBrief | undefined, revision = run.revision) {
  run.brief = brief;
  if (brief && run.status !== "cancelled" && revision === run.revision && (run.titleSource === "request" || run.titleSource === "model" || run.titleSource === "brief")) {
    run.title = brief.title;
    run.titleSource = "brief";
  }
}

function plannerCorrectionFeedback(run: TeamRun, message: string): string {
  const planners = new Set(run.members.filter(member => member.role === "project-manager").map(member => member.memberId));
  const answers = run.decisions.filter(decision => decision.answer && decision.revision === run.revision && planners.has(decision.memberId))
    .map(decision => `Earlier planning question: ${decision.question}\n${decisionAnswerLabel(decision)} answered: ${decision.answer}`);
  return [message, ...answers].join("\n\n");
}

export function returnPlan(host: Pick<ConsumerHost, "event" | "operation" | "prefixFor" | "prepareMember">, stored: Stored, member: TeamMember, event: string, message: string, spend: () => void) {
  const { run } = stored;
  host.operation(stored, "result", signal => assertMemberReadOnly(member.cwd, member.baseCommit, host.prefixFor(run), signal), () => {
    if (stored.halt || ["paused", "cancelled", "blocked"].includes(run.status) || member.revision !== run.revision) return;
    spend();
    host.event(stored, event);
    host.prepareMember(stored, "project-manager", undefined, plannerCorrectionFeedback(run, message));
  }, member);
}

export const correctablePlanCodes: ReadonlySet<string> = new Set(["goal-task-criteria-invalid", "goal-scope-violation", "invalid-plan"]);

export function plannedTasks(run: TeamRun, report: Extract<TeamReport, { kind: "plan" }>, revision: number): TeamTask[] {
  if (run.establishChecks && !run.verification && !report.verification)
    throw new TeamError(409, "verification-required", "The first plan must establish project verification commands before implementation.");
  if (run.verification && report.verification && digest(run.verification) !== digest(report.verification))
    throw new TeamError(409, "verification-changed", "The accepted verification commands cannot change during this run or its goal continuation.");
  const goal = run.goal;
  if (goal && !report.brief) throw new TeamError(409, "goal-brief-required", "A goal plan must include an evidence-backed brief with acceptance criteria.");
  const outside = goal && report.tasks.flatMap(task => task.paths).filter(path => !teamPathAllowed(path, goal.allowedPaths));
  if (outside?.length)
    throw new TeamError(409, "goal-scope-violation", `The plan proposes paths outside the approved goal scope: ${outside.join(", ")}. The goal allows only: ${goal!.allowedPaths.join(", ")}.`);

  const remaining = [...report.tasks];
  const ordered: TeamTask[] = [];
  const ready = new Set<string>();
  while (remaining.length) {
    const index = remaining.findIndex(task => task.dependsOn.every(id => ready.has(id)));
    if (index === -1) throw new TeamError(409, "invalid-plan", "A task has an unsatisfied dependency.");
    const [task] = remaining.splice(index, 1);
    ordered.push({ ...task, revision, reviewRounds: 0, status: "pending" });
    ready.add(task.id);
  }
  return ordered;
}

type ScopeHost = { readonly config: Pick<Config, "projects">; readonly searchRuntime: { readonly goals?: GoalRecordPort } };

const configuredTeam = (run: TeamRun, host: ScopeHost) => host.config.projects.find(project => project.id === run.projectId)?.team;

function frozenPaths(run: TeamRun, host: ScopeHost): string[] | undefined {
  const frozen = (run.handoff?.project ?? configuredTeam(run, host))?.frozen;
  if (!frozen || !run.goal) return frozen;
  return [...new Set([...frozen, ...pinnedPaths(run, host.searchRuntime.goals)])];
}

function pinnedPaths(run: TeamRun, goals: GoalRecordPort | undefined): string[] {
  const state = heldRecordState({ run }, goals), cycle = run.goal?.record?.version;
  if (state.kind === "absent" && cycle === undefined) return [];
  try {
    if (state.kind === "ready") {
      const records = cycle === undefined || cycle === state.record.version ? [state.record] : [state.record, rebuildVersion(state.record, cycle)];
      return records.flatMap(record => record.criteria).filter(item => item.origin === "owner" && item.state === "active").flatMap(item => item.pinned ?? []).map(pin => pin.path);
    }
  } catch {}
  throw new TeamError(409, "goal-criteria-pin-unavailable", "The goal's objective record cannot be read, so the host cannot tell which pinned files are frozen.");
}

export function memberScope(run: TeamRun, task: Pick<TeamTask, "paths"> | undefined, host: ScopeHost): MemberWriteScope {
  return { allowed: task ? task.paths : run.goal?.allowedPaths, frozen: frozenPaths(run, host) };
}

export function promptProject(run: TeamRun, host: ScopeHost): TeamProject | undefined {
  const team = configuredTeam(run, host);
  return team && { ...team, frozen: frozenPaths(run, host) };
}
