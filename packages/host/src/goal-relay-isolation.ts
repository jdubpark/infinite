import { isDeepStrictEqual } from "node:util";
import type { AutonomyMode } from "./autonomy.js";
import { assertReviewedDelivery, automaticMergeReviewReason } from "./delivery-review.js";
import { permissionHistory, type RelayPermissions } from "./goal-relay-authority.js";
import { followsRelayParent, reviewedStart, writerFamilies, type RelayHistory } from "./goal-relay-calibration.js";
import { assertRelayPlacement, relayContextReady, relayPlacement, type RelaySprites } from "./goal-relay-placement.js";
import { keptCycles } from "./goal-standing.js";
import { familyOf } from "./permission-families.js";
import type { ProjectContexts } from "./project-context.js";
import { SpriteConnectorHeld, SpriteSetupError, type BeforeStart } from "./sprites/launch-guest.js";
import { assertTeamExecutionIdentity } from "./team-creator.js";
import { limitFallbackEligibility } from "./team-diagnostics.js";
import type { LauncherHost } from "./team-launcher.js";
import type { TeamLineup, TeamMember, TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Config } from "./types.js";

type Input = {
  config: Config;
  sprites?: RelaySprites;
  relayPermissions: RelayPermissions;
  projectContexts: Pick<ProjectContexts, "snapshot">;
  history: readonly RelayHistory[];
  projectId: string;
  lineup: TeamLineup;
  autonomy?: AutonomyMode;
};

function knownContributors({ history, projectId, config }: Pick<Input, "history" | "projectId" | "config">): Set<string> | undefined {
  if (history.length < 2 || history.length > keptCycles) return;
  const delivery = config.projects.find(item => item.id === projectId)?.team?.delivery;
  const contributors = new Set<string>(), ids = new Set<string>();
  const goalId = history[0].run.goal?.id;
  for (const [index, item] of history.entries()) {
    const { run, deliveryReviewLineage: lineage } = item, parent = history[index - 1]?.run;
    if (!goalId || run.goal?.id !== goalId || run.projectId !== projectId || run.goal.cycle !== index + 1 ||
        run.goal.parentRunId !== parent?.id || parent && !(delivery ? followsRelayParent(parent, item) : run.baseCommit === parent.headCommit) ||
        !run.id || ids.has(run.id) || !reviewedStart(item, delivery) || !run.headCommit ||
        !lineage || lineage.headCommit !== run.headCommit || lineage.unknown !== false || !Array.isArray(lineage.families)) return;
    ids.add(run.id);
    const writers = writerFamilies(run);
    if (!writers) return;
    for (const family of writers) contributors.add(family);
    const recorded = parent?.status === "merged" && !run.relayApplied ? writers : contributors;
    if (recorded.size !== lineage.families.length || ![...recorded].every(family => lineage.families.includes(family))) return;
  }
  return contributors;
}

export function relayedMergeLineage(stored: Stored, config: Config, records: ReadonlyMap<string, Stored>) {
  const { run } = stored, history: Stored[] = [];
  let id = run.goal?.parentRunId;
  while (id && history.length < keptCycles) {
    const item = records.get(id);
    if (!item) break;
    history.unshift(item);
    id = item.run.goal?.parentRunId;
  }
  const contributors = knownContributors({ history, projectId: run.projectId, config });
  if (id || !contributors?.size || history[0].run.goal?.id !== run.goal?.id || !followsRelayParent(history.at(-1)!.run, stored))
    throw new TeamError(409, "relay-review-required", "The host lost the reviewed contributor history for this merge.");
  return { headCommit: run.baseCommit, families: [...contributors].sort(), unknown: false };
}

function independentlyReviewed({ run, deliveryReviewApproval: approval, deliveryReviewLineage: lineage, checkHead }: RelayHistory) {
  const reviewer = run.members.find(member => member.memberId === approval?.reviewerMemberId);
  return reviewer?.runId === run.id && reviewer.modelProfile?.tier === "strong" &&
    reviewer.modelProfile.provider === (reviewer.provider ?? run.provider) &&
    !automaticMergeReviewReason({ run: { ...run, checkHead }, approval, lineage, members: run.members });
}

function intact(run: TeamRun) {
  return run.revision === 1 && run.steering?.length === 0 && run.decisions?.length === 0 &&
    !run.recovery && !run.continuations?.length && !run.deliveryRecovery && !run.blackboard && !run.blockCode && !run.establishChecks &&
    !run.goal?.record?.register?.omitted && !run.tasks.some(task => task.limitations?.length) &&
    !run.members.some(member => member.report?.kind === "blocked" || member.report?.kind === "question");
}

export function goalRelayIsolation(input: Input, placement = relayPlacement(input)) {
  const { history } = input;
  const { isolatedCheckout, reasons, conflict, reviewerFamilies } = placement;
  const isolatedProvider = !reasons.some(reason => reason !== "author-conflict");
  const contributors = knownContributors(input);
  const independentReview = Boolean(contributors && history.every(independentlyReviewed) &&
    !conflict && ![...contributors].some(family => reviewerFamilies.has(family)));
  const team = input.config.projects.find(project => project.id === input.projectId)?.team;
  const authorityIntact = Boolean(team?.checks.length && (!team.delivery || contributors) &&
    permissionHistory(input.config, input.projectId, input.relayPermissions, history) && history.every(item => isDeepStrictEqual(item.run.delivery, team.delivery) && intact(item.run)));
  const separableContext = history.every(({ run }) => !run.linear && !run.goal?.sourceIssue) && relayContextReady(input);
  const isolatedDelivery = team?.delivery?.mode === "merge" && Boolean(placement.isolationDigest && placement.roles.get("delivery")?.length);
  return { isolatedCheckout, isolatedProvider, ...(team?.delivery && { isolatedDelivery }), completeHistory: Boolean(contributors), independentReview, authorityIntact, separableContext };
}

export function assertRelayReview(stored: Stored, config: Config) {
  const { run, deliveryReviewApproval: approval } = stored;
  const member = run.members.find(candidate => candidate.memberId === approval?.reviewerMemberId);
  assertReviewedDelivery(run, stored.checkHead, config.projects.find(project => project.id === run.projectId)?.team?.delivery);
  if (!member?.sprite?.name || member.runId !== run.id || !independentlyReviewed(stored))
    throw new TeamError(409, "relay-review-required", "Publishing requires the independent Sprite review of the current checked commit.");
  return member;
}

export function assertRelayLaunch(stored: Stored, member: TeamMember, config: Config, sprites: RelaySprites | undefined, relayPermissions: RelayPermissions) {
  const { run, deliveryReviewLineage: lineage, checkHead } = stored;
  if (!run.relayApplied) return;
  assertTeamExecutionIdentity(config, run, member.provider);
  const placement = assertRelayPlacement(stored, config, sprites, relayPermissions);
  const profile = member.modelProfile;
  if (!run.goal?.parentRunId || run.replay || run.blackboard || run.linear || run.goal.sourceIssue || run.goal.record?.register?.omitted ||
      member.runId !== run.id || member.revision !== run.revision || member.entryTools || member.continuation || !profile ||
      profile.provider !== (member.provider ?? run.provider))
    throw new TeamError(409, "relay-isolation-required", "The assigned worker requires an isolated Sprite.");
  const family = familyOf(profile);
  if (!family || !lineage || lineage.unknown !== false || !lineage.families?.length || lineage.headCommit !== run.headCommit ||
      member.role === "reviewer" && (profile.tier !== "strong" || lineage.families.includes(family) ||
        member.baseCommit !== checkHead || checkHead !== run.headCommit))
    throw new TeamError(409, "relay-review-required", "An independent review requires known contributors and a verified head.");
  if (member.role === "delivery") {
    assertRelayReview(stored, config);
    if (profile.tier !== "strong" || member.baseCommit !== run.headCommit || run.deliveryRecovery)
      throw new TeamError(409, "relay-review-required", "Delivery requires the approved coordinator and reviewed commit.");
  }
  if (member.role === "intent-checker") {
    const check = stored.intentCheck;
    const plan = run.members.find(candidate => candidate.memberId === check?.planMemberId);
    if (check?.status !== "checking" || check.revision !== run.revision || check.checkerMemberId !== member.memberId ||
        plan?.role !== "project-manager" || plan.report?.kind !== "plan" || plan.runId !== run.id || plan.revision !== run.revision ||
        !plan.modelProfile || plan.modelProfile.provider !== (plan.provider ?? run.provider) ||
        limitFallbackEligibility(run, member.role, check.planMemberId)?.(profile) !== true)
      throw new TeamError(409, "relay-review-required", "The intent checker must be independent of the coordinator and plan author.");
  }
  if (!placement?.roles.get(member.role)?.some(candidate => isDeepStrictEqual(profile, candidate)))
    throw new TeamError(409, "relay-isolation-required", "The selected profile is outside the isolated role assignment.");
}

export function requireSpriteConnector(sprites: RelaySprites | undefined, provider: TeamMember["provider"]) {
  if (provider === "antigravity" && !sprites?.agy?.ready()) throw new SpriteConnectorHeld();
  if (provider === "codex" && !sprites?.codex?.ready()) throw new SpriteConnectorHeld("Codex");
}

export function relayStartGuard(host: Pick<LauncherHost, "records" | "config" | "options" | "manager" | "relayPermissions">): BeforeStart {
  return (owner, name, provider) => {
    const stored = host.records.get(owner.runId);
    if (!stored) throw new SpriteSetupError("Missing team assignment before provider start.");
    const member = stored.run.members.find(candidate => candidate.memberId === owner.memberId);
    if (
      !member
      || member.sprite?.name !== name
      || member.revision !== stored.run.revision
      || member.status !== "queued"
      || stored.halt
      || ["paused", "cancelled", "blocked", "ready-for-review", "merged", "no-change"].includes(stored.run.status)
      || provider !== (member.provider ?? stored.run.provider)
    ) {
      throw new SpriteSetupError("The team assignment changed or halted before provider start.");
    }
    if (!stored.run.relayApplied) {
      if (provider === "codex" || member.role === "delivery") throw new SpriteSetupError("Missing isolated assignment.");
      return;
    }
    if (!relayContextReady({ config: host.config, projectId: stored.run.projectId, projectContexts: host.manager.projectContexts }))
      throw new SpriteSetupError("The isolated assignment changed before provider start.");
    try { assertRelayLaunch(stored, member, host.config, host.options?.sprites, host.relayPermissions); }
    catch { throw new SpriteSetupError("The isolated assignment changed before provider start."); }
    requireSpriteConnector(host.options?.sprites, provider);
  };
}
