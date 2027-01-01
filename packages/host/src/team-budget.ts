import type { HandoffPolicy, TeamHandoffContext } from "./handoff-types.js";
import { appendRunEvent as runEvent } from "./run-events.js";
import { assertTeamExecutionIdentity } from "./team-creator.js";
import { openGoalDelivery } from "./team-kernel.js";
import { clock } from "./team-launcher.js";
import { memberLimit, type TeamGoalContext, type TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Config } from "./types.js";

type BudgetHost = {
  readonly config: Config;
  readonly records: ReadonlyMap<string, Stored>;
  save(stored: Stored): void;
  stallWindow(): number;
  assertHandoffPolicy(policy: HandoffPolicy): void;
};

function extendDeadline(host: BudgetHost, run: TeamRun, budget: TeamGoalContext | TeamHandoffContext) {
  if (!budget.extendMinutes || !budget.ceilingAt) return false;
  const ceiling = Date.parse(budget.ceilingAt);
  if (Date.now() >= ceiling) return false;
  const windowMs = host.stallWindow();
  if (!run.members.some(member => member.revision === run.revision && member.status === "running" && !member.report && !member.pendingLimit && member.lastActivityAt && Date.now() - Date.parse(member.lastActivityAt) <= windowMs)) return false;
  const requested = Math.max(Date.now(), Date.parse(budget.deadlineAt)) + budget.extendMinutes * 60000;
  budget.deadlineAt = new Date(Math.min(requested, ceiling)).toISOString();
  runEvent(run, `The time limit was extended by ${budget.extendMinutes} minutes under the approved extension policy (ceiling ${clock(budget.ceilingAt)}) because an agent showed activity within the ${host.config.teams?.stallMinutes ?? 30}-minute stall window.`);
  const stored = host.records.get(run.id);
  if (stored) host.save(stored);
  return true;
}

export function assertRunBudget(host: BudgetHost, run: TeamRun, addingMember = false) {
  assertTeamExecutionIdentity(host.config, run);
  const stored = host.records.get(run.id);
  if (stored?.handoffPolicy) host.assertHandoffPolicy(stored.handoffPolicy);
  const budget = run.goal ?? run.handoff;
  if (budget && Date.now() >= Date.parse(budget.deadlineAt) && !extendDeadline(host, run, budget)) {
    if (!stored || !openGoalDelivery(stored)) run.stopReason = "deadline";
    throw new TeamError(409, "goal-deadline", "The goal reached its deadline. Active work is being stopped and retained for inspection.");
  }
  const limit = memberLimit(run);
  if (run.members.length + (addingMember ? 1 : 0) > limit) {
    if (run.goal || run.handoff) run.stopReason = "member-limit";
    throw new TeamError(409, "team-attempt-limit", `The team reached its limit of ${limit} agent attempts. Review its evidence before continuing.`);
  }
}
