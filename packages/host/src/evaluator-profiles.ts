import { autonomyOf, type AutonomyMode } from "./autonomy.js";
import { familyOf, sameModel } from "./permission-families.js";
import type { TeamLineup, TeamModelProfile } from "./team-types.js";
import type { Provider } from "./types.js";

export function evaluatorProfiles(lineup: TeamLineup): TeamModelProfile[] {
  if (lineup.evaluators) return [...lineup.evaluators];
  const seen = new Set<string>();
  const derived: TeamModelProfile[] = [];
  for (const profile of [lineup.reviewer, ...(lineup.escalations ?? [])]) {
    if (profile.tier !== "strong" || seen.has(profile.id)) continue;
    seen.add(profile.id);
    derived.push(profile);
    if (derived.length === 4) break;
  }
  return derived;
}

function independentCheckers(lineup: TeamLineup | undefined, author: TeamModelProfile | undefined): TeamModelProfile[] {
  if (!lineup || !author) return [];
  const coordinatorFamily = familyOf(lineup.coordinator);
  const authorFamily = familyOf(author);
  if (!coordinatorFamily || !authorFamily) return [];
  return evaluatorProfiles(lineup).filter(profile => {
    const family = familyOf(profile);
    return family !== undefined && family !== coordinatorFamily && family !== authorFamily;
  });
}

export function hasIndependentEvaluator(lineup: TeamLineup, author: TeamModelProfile): boolean {
  return independentCheckers(lineup, author).length > 0;
}

export type NotReady = "no-lineup" | "no-eligible-evaluator";
export type AutonomyReadiness = { ready: true } | { ready: false; reason: NotReady };

export function autonomyReady(lineup: TeamLineup | undefined): AutonomyReadiness {
  if (!lineup) return { ready: false, reason: "no-lineup" };
  return hasIndependentEvaluator(lineup, lineup.coordinator) ? { ready: true } : { ready: false, reason: "no-eligible-evaluator" };
}

export function startMode(project: { autonomy?: unknown } | undefined, lineup: TeamLineup | undefined): { mode: AutonomyMode; reason?: NotReady } {
  if (autonomyOf(project) !== "autonomous") return { mode: "supervised" };
  const readiness = autonomyReady(lineup);
  return readiness.ready ? { mode: "autonomous" } : { mode: "supervised", reason: readiness.reason };
}

export function autonomyStartEvent(kind: "run" | "goal", reason: NotReady): string {
  const subject = kind === "run" ? "This run starts supervised:" : "This goal starts supervised:";
  const cause = reason === "no-lineup"
    ? "it has no lineup, so no evaluator of another model family can check it."
    : "no lineup profile of a model family other than the coordinator's can evaluate it.";
  return `${subject} ${cause}`;
}

export function intentCheckPin(input: { autonomy: AutonomyMode; setting?: "on" | "off"; mission: boolean; handoff: boolean }): "on" | "off" {
  if (input.mission || input.handoff || input.setting === "off") return "off";
  if (input.autonomy === "autonomous") return "on";
  return input.setting === "on" ? "on" : "off";
}

export type CheckerChoice = { profile: TeamModelProfile } | { skipped: "no-eligible-profile" };

export function chooseIntentChecker(lineup: TeamLineup | undefined, planAuthor: TeamModelProfile | undefined, limited: ReadonlySet<Provider>, waitForLimited = false): CheckerChoice {
  const eligible = independentCheckers(lineup, planAuthor);
  const profile = eligible.find(candidate => !limited.has(candidate.provider)) ?? (waitForLimited ? eligible[0] : undefined);
  return profile ? { profile } : { skipped: "no-eligible-profile" };
}

export type EvaluatorChoice =
  | { profile: TeamModelProfile; family: string; sharedFamily: boolean; alsoReviewed: boolean }
  | { skipped: "no-independent-evaluator" | "evaluator-unavailable" };

export function chooseEvaluator(
  lineup: TeamLineup | undefined,
  cycle: { authors: readonly TeamModelProfile[]; reviewers: readonly TeamModelProfile[]; managers: readonly TeamModelProfile[] },
  limited: ReadonlySet<Provider>,
  excluded?: ReadonlySet<string>,
): EvaluatorChoice {
  if (!lineup) return { skipped: "no-independent-evaluator" };
  const coordinatorFamily = familyOf(lineup.coordinator);
  if (coordinatorFamily === undefined) return { skipped: "no-independent-evaluator" };
  const managerFamilies = cycle.managers.map(manager => familyOf(manager));
  if (managerFamilies.some(family => family === undefined)) return { skipped: "no-independent-evaluator" };
  const eligible: Array<{ profile: TeamModelProfile; family: string }> = [];
  for (const profile of evaluatorProfiles(lineup)) {
    const family = familyOf(profile);
    if (family === undefined || family === coordinatorFamily || managerFamilies.includes(family)) continue;
    if (cycle.authors.some(author => sameModel(author, profile))) continue;
    eligible.push({ profile, family });
  }
  if (eligible.length === 0) return { skipped: "no-independent-evaluator" };
  const available = eligible.filter(entry => !limited.has(entry.profile.provider) && !excluded?.has(entry.profile.id));
  if (available.length === 0) return { skipped: "evaluator-unavailable" };
  const authorFamilies = new Set<string | undefined>(cycle.authors.map(author => familyOf(author)));
  const reviewerFamilies = new Set<string | undefined>(cycle.reviewers.map(reviewer => familyOf(reviewer)));
  const chosen = available.find(entry => !authorFamilies.has(entry.family) && !reviewerFamilies.has(entry.family))
    ?? available.find(entry => !authorFamilies.has(entry.family))
    ?? available[0]!;
  return {
    profile: chosen.profile,
    family: chosen.family,
    sharedFamily: authorFamilies.has(chosen.family),
    alsoReviewed: cycle.reviewers.some(reviewer => sameModel(reviewer, chosen.profile)),
  };
}

export function verdictPin(input: { evaluator?: "on" | "off"; register?: "on" | "off"; mission: boolean; handoff: boolean }): boolean {
  if (input.mission || input.handoff) return false;
  return input.evaluator === "on" && input.register === "on";
}

export function evaluatorOverlaps(lineup: TeamLineup): string[] {
  const others = [...lineup.implementers, ...(lineup.escalations ?? [])];
  return evaluatorProfiles(lineup)
    .filter(profile => others.some(other => sameModel(other, profile)))
    .map(profile => profile.id);
}
