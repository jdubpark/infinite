import { automaticMergeReviewReason } from "./delivery-review.js";
import { verdictPin } from "./evaluator-profiles.js";
import { keptCycles } from "./goal-standing.js";
import { familyOf } from "./permission-families.js";
import type { ProjectContexts } from "./project-context.js";
import { spriteChecksEnabled } from "./sprites/check-run.js";
import { assertGuestPaths, checkCredentials } from "./sprites/guest-input.js";
import { spritePlacement, spriteProfile } from "./sprites/member-spec.js";
import { SPRITE_MEMBER_ROLES } from "./sprites/member-types.js";
import type { SpritesService } from "./sprites/service.js";
import { lineupProfiles, type TeamLineup, type TeamMember, type TeamModelProfile, type TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Config } from "./types.js";

type History = Pick<Stored, "run" | "deliveryReviewLineage" | "deliveryReviewApproval" | "checkHead">;
type Sprites = Pick<SpritesService, "config"> & { agy?: { ready(): boolean } };
type Input = {
  config: Config;
  sprites?: Sprites;
  projectContexts: Pick<ProjectContexts, "snapshot">;
  history: readonly History[];
  projectId: string;
  lineup: TeamLineup;
};

function providersIsolated({ config, sprites, projectId, lineup }: Input) {
  const team = config.projects.find(project => project.id === projectId)?.team;
  if (!sprites?.config.golden || !team || team.permissions || team.delivery || team.objective?.intentCheck !== "off" ||
      verdictPin({ ...team.objective, mission: false, handoff: false })) return false;
  if (team.setup || team.establishChecks || sprites.config.members?.setup?.[projectId]) return false;
  try {
    checkCredentials(team.checks);
    for (const command of team.checks) for (const field of [command.command, ...command.args]) assertGuestPaths(field);
    const ready = sprites.agy?.ready() === true;
    for (const profile of lineupProfiles(lineup)) {
      const { provider } = spriteProfile(config, profile.provider, profile);
      if (provider === "antigravity" && !sprites.config.golden.agy) return false;
      if (!SPRITE_MEMBER_ROLES.every(role => spritePlacement(sprites.config, ready, { projectId, provider }, { role, provider })))
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

function knownContributors({ history, projectId }: Input): Set<string> | undefined {
  if (history.length < 2 || history.length > keptCycles) return;
  const contributors = new Set<string>(), ids = new Set<string>();
  const goalId = history[0].run.goal?.id;
  for (const [index, { run, deliveryReviewLineage: lineage }] of history.entries()) {
    const parent = history[index - 1]?.run;
    if (!goalId || run.goal?.id !== goalId || run.projectId !== projectId || run.goal.cycle !== index + 1 ||
        run.goal.parentRunId !== parent?.id || parent && run.baseCommit !== parent.headCommit ||
        !run.id || ids.has(run.id) || run.status !== "ready-for-review" || !run.headCommit ||
        !lineage || lineage.headCommit !== run.headCommit || lineage.unknown !== false || !Array.isArray(lineage.families)) return;
    ids.add(run.id);
    const writers = run.members.filter(member => member.role === "implementer" || member.role === "integrator");
    if (!writers.length || !run.tasks.length || run.tasks.some(task => task.status !== "integrated" ||
        !writers.some(member => member.memberId === task.memberId && member.revision === task.revision &&
          member.taskId === task.id && member.role === "implementer" && member.report?.kind === "result"))) return;
    for (const member of writers) {
      const family = member.modelProfile && familyOf(member.modelProfile);
      if (!family || member.runId !== run.id || member.modelProfile?.provider !== (member.provider ?? run.provider)) return;
      contributors.add(family);
    }
    if (contributors.size !== lineage.families.length || ![...contributors].every(family => lineage.families.includes(family))) return;
  }
  return contributors;
}

function independentlyReviewed({ run, deliveryReviewApproval: approval, deliveryReviewLineage: lineage, checkHead }: History) {
  const reviewer = run.members.find(member => member.memberId === approval?.reviewerMemberId);
  return reviewer?.runId === run.id && reviewer.modelProfile?.tier === "strong" &&
    reviewer.modelProfile.provider === (reviewer.provider ?? run.provider) &&
    !automaticMergeReviewReason({ run: { ...run, checkHead }, approval, lineage, members: run.members });
}

function independentLineup(lineup: TeamLineup, contributors: ReadonlySet<string>) {
  const profiles = new Map(lineupProfiles(lineup).map(profile => [profile.id, profile]));
  function withFallbacks(selected: TeamModelProfile[]) {
    const pool = new Set(selected);
    for (const profile of pool) {
      const next = profile.limitFallback && profiles.get(profile.limitFallback);
      if (next) pool.add(next);
    }
    return [...pool];
  }
  const writers = withFallbacks([...lineup.implementers, ...(lineup.escalations ?? []), lineup.integrator]);
  const authors = new Set([...contributors, ...writers.map(familyOf)]);
  const reviewers = withFallbacks([lineup.reviewer, ...(lineup.reviewers ?? [])]);
  return !authors.has(undefined) && !lineup.reviewer.tracks && reviewers.every(profile => {
    const family = familyOf(profile);
    return profile.tier === "strong" && family !== undefined && !authors.has(family);
  });
}

function intact(run: TeamRun) {
  return run.revision === 1 && run.steering?.length === 0 && run.decisions?.length === 0 &&
    !run.permissionsRevokedAt && !run.permissionRecovery && !run.permissionDecisions?.length && !run.permissionAgentDecisions?.length &&
    !run.recovery && !run.continuations?.length && !run.deliveryRecovery && !run.blackboard && !run.blockCode && !run.establishChecks &&
    !run.goal?.record?.register?.omitted && !run.tasks.some(task => task.limitations?.length) &&
    !run.members.some(member => member.permissionBlocked || member.report?.kind === "blocked" || member.report?.kind === "question");
}

export function separableProjectContext(snapshot: ReturnType<ProjectContexts["snapshot"]>, projectId: string) {
  return snapshot.text === "" && snapshot.sources.length === 1 && snapshot.sources[0].projectId === projectId;
}

export function goalRelayIsolation(input: Input) {
  const { config, projectId, projectContexts, history, lineup, sprites } = input;
  const project = config.projects.find(item => item.id === projectId);
  const isolatedCheckout = spriteChecksEnabled(sprites?.config, { projectId });
  const isolatedProvider = isolatedCheckout && providersIsolated(input);
  const contributors = knownContributors(input);
  const independentReview = Boolean(contributors && history.every(independentlyReviewed) && independentLineup(lineup, contributors));
  const authorityIntact = Boolean(project?.team?.checks.length && history.every(item => intact(item.run)));
  let separableContext = false;
  try {
    separableContext = !project?.linear && history.every(({ run }) => !run.linear && !run.goal?.sourceIssue) &&
      separableProjectContext(projectContexts.snapshot(projectId), projectId);
  } catch {}
  return { isolatedCheckout, isolatedProvider, completeHistory: Boolean(contributors), independentReview, authorityIntact, separableContext };
}

export function assertRelayLaunch({ run, deliveryReviewLineage: lineage, checkHead }: History, member: TeamMember, sprites?: Sprites) {
  if (!run.relayApplied) return;
  const profile = member.modelProfile;
  if (!run.goal?.parentRunId || run.replay || run.blackboard || run.linear || run.goal.sourceIssue || run.goal.record?.register?.omitted ||
      member.runId !== run.id || member.entryTools || member.continuation ||
      !sprites?.config.golden || !profile || profile.provider !== (member.provider ?? run.provider) ||
      profile.provider === "antigravity" && !sprites.config.golden.agy ||
      !spritePlacement(sprites.config, sprites.agy?.ready() === true, run, member))
    throw new TeamError(409, "relay-isolation-required", "The assigned worker requires an isolated Sprite.");
  const family = familyOf(profile);
  if (!family || !lineage || lineage.unknown !== false || !lineage.families?.length || lineage.headCommit !== run.headCommit ||
      member.role === "reviewer" && (profile.tier !== "strong" || lineage.families.includes(family) ||
        member.baseCommit !== checkHead || checkHead !== run.headCommit))
    throw new TeamError(409, "relay-review-required", "An independent review requires known contributors and a verified head.");
}
