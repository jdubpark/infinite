import { profileIdentityKey, promptVersion, type ObjectivePrompt } from "./config-identity.js";
import type { UsageConfig } from "./config.js";
import { CONFIGURATIONS_MODULE, epochAt } from "./configuration-store.js";
import { readHoldoutPriorsForProfile, readPriors } from "./eval-priors.js";
import { trialPromptVersion } from "./eval-trial-rules.js";
import { EVAL_TRIALS_MODULE } from "./eval-trial-store.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { EvidenceDb } from "./evidence/types.js";
import { OUTCOMES_MODULE, selectRoutingEvidence } from "./outcome-store.js";
import type { ProviderLimitEvent } from "./provider-limits.js";
import { profileIdentity } from "./run-events.js";
import { choose, expectedCost, RESCUE_USD, screen, TIER_COSTS, tierCost, type Choice, type Screened, type Scored } from "./routing-choice.js";
import { guardExploration } from "./routing-guards.js";
import {
  overlayLimitedHeadrooms, overlayQuotaPoolHeadrooms, poolTargetsFor, quotaSnapshotHeadroom, readProviderHeadrooms, readQuotaPoolHeadrooms,
  type HeadroomLookupOptions, type ProviderHeadroomCache,
} from "./routing-headroom.js";
import { COST_HEADROOM_ALGORITHM_VERSION, EVAL_PRIOR_ALGORITHM_VERSION } from "./routing-policy.js";
import { CHOSEN_WEIGHT, MAX_AGE_DAYS, observedCost, posterior, type CurrentConfig, type RoutingTarget } from "./routing-posterior.js";
import { decisionSeed } from "./routing-sample.js";
import { fallbackProfile, spareAttempts } from "./routing-rules.js";
import {
  appliedOutcomeIds, computedPeriodEnd, decisionKey, insertDecision, markPeriodEnded, PAYLOAD_LIMIT_BYTES, readDecision,
  readProjectState, releaseStalePending, ROUTING_MODULE, shareWindow,
} from "./routing-store.js";
import { taskFeatures, type CapabilityTrack, type FeatureMap, type TaskFeatures } from "./task-features.js";
import type { Basis, CostsBasis, DecisionRow, ExploreGuards, ProviderHeadroom, RoutingKnobs, RoutingPayload } from "./routing-types.js";
import { profileSupportsTrack, type TeamModelProfile, type TeamRun, type TeamTask } from "./team-types.js";
import type { Provider } from "./types.js";
import type { QuotaSnapshot } from "./wave-p0-types.js";

export const DECISION_BUDGET_MS = 250;
const DAY_MS = 86_400_000;
export const REQUIRED_MODULES = [OUTCOMES_MODULE, CONFIGURATIONS_MODULE, ROUTING_MODULE] as const;

export type PoolHeadroomsInput = ReadonlyMap<string, ProviderHeadroom> | Readonly<Record<string, ProviderHeadroom>>;

export type RouterStart = {
  run: TeamRun;
  task: TeamTask;
  publishHeads: boolean;
  entryTools: boolean;
  objectiveDigest: ObjectivePrompt;
  codeMode: boolean;
  featureMap: FeatureMap | undefined;
  limited: ReadonlySet<Provider>;
  limitedScopes?: ReadonlySet<string>;
  limitHistory?: readonly ProviderLimitEvent[];
  prices?: UsageConfig["prices"];
  headrooms?: ReadonlyMap<Provider, ProviderHeadroom>;
  poolHeadrooms?: PoolHeadroomsInput;
  quotaSnapshots?: readonly QuotaSnapshot[];
  headroomCache?: ProviderHeadroomCache;
  evalPriorsReady?: boolean;
};

function toPoolHeadroomMap(input?: PoolHeadroomsInput): ReadonlyMap<string, ProviderHeadroom> | undefined {
  if (input === undefined) return undefined;
  return input instanceof Map ? input : new Map(Object.entries(input));
}

function toSnapshotMap(snapshots?: readonly QuotaSnapshot[]): ReadonlyMap<string, QuotaSnapshot> | undefined {
  if (!snapshots || snapshots.length === 0) return undefined;
  return new Map(snapshots.map(snapshot => [snapshot.quotaPoolId, snapshot]));
}

function activeScopeSet(input: Pick<RouterStart, "limited" | "limitedScopes">): ReadonlySet<string> {
  const scopes = new Set<string>();
  for (const item of input.limited) scopes.add(item);
  if (input.limitedScopes) {
    for (const item of input.limitedScopes) scopes.add(item);
  }
  return scopes;
}

function isProfileScopeLimited(
  profile: TeamModelProfile,
  scopes: ReadonlySet<string>,
  poolHeadrooms: ReadonlyMap<string, ProviderHeadroom> | undefined,
  snapshotMap: ReadonlyMap<string, QuotaSnapshot> | undefined,
  headroomCache: ProviderHeadroomCache | undefined,
  nowMs: number | undefined,
): boolean {
  if (scopes.has(profile.provider)) return true;
  if (profile.quotaPoolId !== undefined) {
    if (scopes.has(`${profile.provider}:${profile.quotaPoolId}`)) return true;
    if (poolHeadrooms?.get(profile.quotaPoolId)?.basis === "limited") return true;
    if (nowMs !== undefined) {
      if (quotaSnapshotHeadroom(snapshotMap?.get(profile.quotaPoolId), nowMs)?.basis === "limited") return true;
      if (headroomCache?.peekPoolHeadroom(profile.quotaPoolId, nowMs)?.basis === "limited") return true;
    }
  }
  if (profile.accountId !== undefined && scopes.has(`${profile.provider}:acct:${profile.accountId}`)) return true;
  return false;
}

export function applyPoolLimitScreening(
  screened: readonly Screened[],
  input: Pick<RouterStart, "limited" | "limitedScopes" | "poolHeadrooms" | "quotaSnapshots" | "headroomCache">,
  resolvedPoolHeadrooms?: ReadonlyMap<string, ProviderHeadroom>,
  nowMs?: number,
): Screened[] {
  const poolHeadrooms = resolvedPoolHeadrooms ?? toPoolHeadroomMap(input.poolHeadrooms);
  const scopes = activeScopeSet(input);
  const snapshotMap = toSnapshotMap(input.quotaSnapshots);
  return screened.map(item => {
    if (item.removed !== undefined) return item;
    return isProfileScopeLimited(item.profile, scopes, poolHeadrooms, snapshotMap, input.headroomCache, nowMs)
      ? { ...item, removed: "limited" as const }
      : item;
  });
}

export type AutoFailure = "unavailable" | "budget" | "tooLarge" | "write" | "failed";
export type AutoDecision = { profile: TeamModelProfile; by: "router" } | { profile: TeamModelProfile; by: "fallback"; reason: AutoFailure };

export const AUTO_LOG: Record<AutoFailure | "pin" | "uncovered", string> = {
  unavailable: "Routing auto decision fell back: the evidence store is unavailable.",
  budget: `Routing auto decision fell back: it took longer than ${DECISION_BUDGET_MS} ms.`,
  tooLarge: "Routing auto decision fell back: its details are over the size limit.",
  write: "Routing auto decision fell back: the decision could not be stored.",
  failed: "Routing auto decision failed; the task starts on its fallback profile.",
  pin: "Routing auto pin fell back to shadow: the evidence store is unavailable.",
  uncovered: "Routing auto pin stayed in shadow: no implementer profile passes the fixed rules.",
};

export function identityOf(profile: TeamModelProfile): { provider: string; model: string; effort: string | null } {
  const identity = profileIdentity(profile, profile.provider);
  return { provider: identity.provider, model: identity.model ?? profile.model, effort: identity.effort ?? null };
}

export type StartFrame = { features: TaskFeatures; screened: Screened[]; versions: Map<string, { profile: TeamModelProfile; version: string }> };

export function frameOf(input: RouterStart, rawScreened: Screened[], nowMs?: number): StartFrame {
  const { task } = input;
  const screened = applyPoolLimitScreening(rawScreened, input, undefined, nowMs);
  const features = taskFeatures({ role: "implementer", paths: task.paths, kind: task.kind, risk: task.risk, track: task.track }, input.featureMap);
  const versions = new Map<string, { profile: TeamModelProfile; version: string }>();
  const removedByIdentity = new Map<string, Screened["removed"]>();
  for (const item of screened) {
    if (item.removed !== undefined && item.removed !== "limited") continue;
    const prev = removedByIdentity.get(item.identity);
    if (versions.has(item.identity) && (prev === undefined || item.removed !== undefined)) continue;
    const version = promptVersion("implementer", item.profile.provider, item.profile, input.publishHeads, input.entryTools, input.objectiveDigest, input.codeMode);
    versions.set(item.identity, { profile: item.profile, version });
    removedByIdentity.set(item.identity, item.removed);
  }
  return { features, screened, versions };
}

export function startFrame(input: RouterStart, nowMs?: number): StartFrame {
  const { run } = input;
  const { routing, lineup } = run;
  if (routing === undefined || lineup === undefined) throw new Error("A routed start needs a routing pin and a lineup.");
  return frameOf(input, screen(lineup, routing.knobs, input.limited, input.task.track), nowMs);
}

export type Evaluated = { row: DecisionRow; payload: RoutingPayload };

function guardsAt(db: EvidenceDb, run: TeamRun, knobs: RoutingKnobs, now: string): ExploreGuards {
  const state = readProjectState(db, run.projectId);
  return {
    pausedAt: state.explorePausedAt,
    spareAttempts: spareAttempts(run),
    share: shareWindow(db, run.projectId, knobs.exploreWindow, now),
  };
}

function hasEvalPriorsTable(db: EvidenceDb): boolean {
  return db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='eval_priors'") !== undefined;
}

export function evaluateImplementer(db: EvidenceDb, input: RouterStart, frame: StartFrame, keys: { taskKey: string; key: string },
  now: string, auto: boolean, at: { point: "start" | "escalation"; named: string | null }): Evaluated | undefined {
  const { run, task } = input;
  const { routing, lineup } = run;
  if (routing === undefined || lineup === undefined) throw new Error("A routed start needs a routing pin and a lineup.");
  const knobs = routing.knobs;
  const { features } = frame;
  const target: RoutingTarget = {
    projectRef: db.index("project", run.projectId),
    areaRef: db.index("area", features.area),
    kind: features.kind,
    ...(features.track === undefined ? {} : { track: features.track }),
    featureVersion: features.featureVersion,
    featureMapRef: db.index("feature-map", features.featureMap),
    point: at.point,
    projectId: run.projectId,
    area: features.area,
  };
  const nowMs = Date.parse(now);
  const since = new Date(nowMs - MAX_AGE_DAYS * DAY_MS).toISOString();
  const useCostHeadroom = routing.algorithmVersion >= COST_HEADROOM_ALGORITHM_VERSION;
  const providers = [...new Set(frame.screened.map(item => item.profile.provider))];
  const snapshotMap = toSnapshotMap(input.quotaSnapshots);
  const activeScopes = activeScopeSet(input);
  const headroomOpts: HeadroomLookupOptions | undefined = snapshotMap || activeScopes.size > 0
    ? {
        ...(snapshotMap ? { quotaSnapshots: snapshotMap } : {}),
        ...(activeScopes.size > 0 ? { activePoolLimits: activeScopes } : {}),
      }
    : undefined;
  const headrooms = !useCostHeadroom ? undefined
    : input.headrooms ? overlayLimitedHeadrooms(providers, input.headrooms, input.limited, headroomOpts ? { ...headroomOpts, now } : { now })
    : input.headroomCache ? input.headroomCache.read(db, providers, input.limited, input.limitHistory ?? [], input.prices, now, headroomOpts)
    : readProviderHeadrooms(db, providers, input.limited, input.limitHistory ?? [], input.prices, now, headroomOpts);
  const poolTargets = useCostHeadroom
    ? poolTargetsFor(frame.screened.map(item => item.profile), input.quotaSnapshots)
    : [];
  const providedPoolHeadrooms = toPoolHeadroomMap(input.poolHeadrooms);
  const poolHeadrooms = !useCostHeadroom || poolTargets.length === 0 ? providedPoolHeadrooms
    : providedPoolHeadrooms ? overlayQuotaPoolHeadrooms(poolTargets, providedPoolHeadrooms, input.limited, headroomOpts ? { ...headroomOpts, now } : { now })
    : input.headroomCache ? input.headroomCache.readQuotaPools(db, poolTargets, input.limited, input.limitHistory ?? [], input.prices, now, headroomOpts)
    : readQuotaPoolHeadrooms(db, poolTargets, input.limited, input.limitHistory ?? [], input.prices, now, headroomOpts);
  const screened = applyPoolLimitScreening(frame.screened, input, poolHeadrooms, Number.isFinite(nowMs) ? nowMs : undefined);
  const poolForProfile = (profile: Pick<TeamModelProfile, "provider" | "quotaPoolId" | "accountId">) =>
    profile.quotaPoolId
    ?? (profile.accountId
      ? input.quotaSnapshots?.find(snapshot => snapshot.provider === profile.provider && snapshot.accountIds.includes(profile.accountId!))?.quotaPoolId
      : undefined);
  const candidateHeadroomOf = (profile: Pick<TeamModelProfile, "provider" | "quotaPoolId" | "accountId">) => {
    const poolId = poolForProfile(profile);
    return (poolId ? poolHeadrooms?.get(poolId) : undefined) ?? headrooms?.get(profile.provider);
  };
  const candidates: Screened[] = useCostHeadroom
    ? screened.map(item => ({ ...item, headroom: candidateHeadroomOf(item.profile) }))
    : screened;
  const useHoldoutPriors = routing.algorithmVersion >= EVAL_PRIOR_ALGORITHM_VERSION;
  const readStartPriors = at.point === "start" && input.evalPriorsReady !== false;
  const projectPriors = readStartPriors && !useHoldoutPriors && hasEvalPriorsTable(db)
    ? readPriors(db, { id: run.projectId, team: input.featureMap ? { features: input.featureMap } : undefined }, "dev")
    : undefined;
  const scored = new Map<string, Scored>();
  const current: { identity: string; epoch: number; promptVersion: string }[] = [];
  let observedCount = 0;
  let defaultCount = 0;
  for (const [identity, { profile, version }] of frame.versions) {
    const effectiveProfile = (screened.find(item => item.identity === identity && item.removed === undefined)
      ?? screened.find(item => item.identity === identity))?.profile ?? profile;
    const found: CurrentConfig = { epoch: epochAt(db, identity, now), promptVersion: version };
    const profileKey = identityOf(effectiveProfile);
    const rows = selectRoutingEvidence(db, profileKey, at.point, since);
    const holdout = readStartPriors && useHoldoutPriors
      ? readHoldoutPriorsForProfile(db, target.projectRef, profileKey, now) : [];
    const applied = appliedOutcomeIds(db, identity, since, at.point);
    const profilePriors = holdout.length
      ? { rows: holdout, expectedPromptVersion: trialPromptVersion(effectiveProfile) }
      : projectPriors?.filter(prior => profileIdentityKey(prior.profile) === identity);
    const cost = useCostHeadroom
      ? expectedCost(effectiveProfile, observedCost(rows, target, found.epoch, now).listUsd)
      : { costUsd: tierCost(effectiveProfile), basis: "tier-default" as const };
    if (cost.basis === "observed") observedCount++;
    else defaultCount++;
    const resolvedHeadroom = (effectiveProfile.quotaPoolId ? poolHeadrooms?.get(effectiveProfile.quotaPoolId) : undefined)
      ?? headrooms?.get(effectiveProfile.provider);
    scored.set(identity, {
      profile: effectiveProfile, identity, posterior: posterior(rows, target, found, now, CHOSEN_WEIGHT, applied, profilePriors),
      costUsd: cost.costUsd,
      ...(useCostHeadroom ? { costBasis: cost.basis, headroom: resolvedHeadroom } : {}),
    });
    current.push({ identity, ...found });
  }
  const costsBasis: CostsBasis = !useCostHeadroom || observedCount === 0 ? "tier-default" : defaultCount === 0 ? "observed" : "mixed";
  const seed = decisionSeed(routing.digest, run.id, run.revision, keys.taskKey, at.point, 1);
  const raw = choose(candidates, scored, knobs, features.risk, seed, at.point);
  if (raw === undefined) return undefined;
  const chosenCandidate = candidates.find(item => item.profile.id === raw.chosen);
  const chosenHeadroom = chosenCandidate?.headroom ?? (chosenCandidate ? candidateHeadroomOf(chosenCandidate.profile) : undefined);
  const nearLimit = useCostHeadroom && raw.explore && Boolean(chosenHeadroom?.near);
  const guards = auto && at.point === "start"
    ? { ...guardsAt(db, run, knobs, now), ...(nearLimit ? { nearLimit: true } : {}) }
    : undefined;
  const choice: Choice = guards === undefined ? raw : guardExploration(raw, guards, knobs);
  const chosen = choice.candidates.find(candidate => candidate.profileId === choice.chosen)!;
  const row: DecisionRow = {
    key: keys.key,
    runId: run.id,
    revision: run.revision,
    taskKey: keys.taskKey,
    point: at.point,
    ordinal: 1,
    projectRef: target.projectRef,
    role: "implementer",
    areaRef: target.areaRef,
    kind: features.kind,
    risk: features.risk,
    featureVersion: features.featureVersion,
    featureMapRef: target.featureMapRef,
    mode: auto ? "auto" : "shadow",
    algorithmVersion: routing.algorithmVersion,
    rewardVersion: routing.rewardVersion,
    policyDigest: routing.digest,
    seed,
    basis: choice.basis,
    chosenProfileId: choice.chosen,
    chosenIdentity: chosen.identity,
    greedyProfileId: choice.greedy,
    coordinatorProfileId: at.named,
    explore: choice.explore,
    state: auto ? "pending" : "recorded",
    memberId: null,
    decidedAt: now,
  };
  const payload: RoutingPayload = {
    projectId: run.projectId,
    taskId: task.id,
    area: features.area,
    featureMap: features.featureMap,
    ...(features.track === undefined ? {} : { track: features.track }),
    coordinatorProfileId: row.coordinatorProfileId,
    knobs,
    costs: { lightUsd: TIER_COSTS.light, strongUsd: TIER_COSTS.strong, rescueUsd: RESCUE_USD, basis: costsBasis },
    headroom: useCostHeadroom ? "modelled" : "not-modelled",
    chosenWeight: CHOSEN_WEIGHT,
    current,
    candidates: choice.candidates,
    elapsedMs: 0,
    ...(guards === undefined ? {} : { guards }),
  };
  return { row, payload };
}

export function evaluateStart(db: EvidenceDb, input: RouterStart, frame: StartFrame, keys: { taskKey: string; key: string },
  now: string, auto: boolean): Evaluated | undefined {
  return evaluateImplementer(db, input, frame, keys, now, auto, { point: "start", named: input.task.agentProfileId ?? null });
}

function profileNamed(run: TeamRun, profileId: string, track?: CapabilityTrack | null): TeamModelProfile {
  const profile = run.lineup?.implementers.find(item => item.id === profileId && profileSupportsTrack(item, track));
  if (profile === undefined) throw new Error("A routing decision names an ineligible implementer profile.");
  return profile;
}

export function decideAutoStart(store: EvidenceStore, input: RouterStart, now: () => string, clock: () => number): AutoDecision {
  const { run, task } = input;
  const fallback = (reason: AutoFailure): AutoDecision => ({ profile: fallbackProfile(run, task), by: "fallback", reason });
  try {
    const modules = store.status().modules;
    if (REQUIRED_MODULES.some(name => modules[name] !== "ready")) return fallback("unavailable");
    const evalPriorsReady = modules[EVAL_TRIALS_MODULE] === "ready";
    const at = now();
    const frame = startFrame(input, Date.parse(at));
    const started = clock();
    const decided = store.read(db => {
      const taskKey = db.index("task", task.id);
      const key = decisionKey(run.id, run.revision, taskKey, "start", 1);
      const existing = readDecision(db, key);
      if (existing !== undefined) return { existing };
      return evaluateStart(db, { ...input, evalPriorsReady }, frame, { taskKey, key }, at, true);
    });
    if (decided === undefined) return fallback("failed");
    if ("existing" in decided) return { profile: profileNamed(run, decided.existing.chosenProfileId, task.track), by: "router" };

    const elapsed = clock() - started;
    if (elapsed > DECISION_BUDGET_MS) return fallback("budget");
    const { row, payload } = decided;
    payload.elapsedMs = Math.round(elapsed);
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > PAYLOAD_LIMIT_BYTES) return fallback("tooLarge");

    const holder: { stored?: DecisionRow; tooLarge?: boolean } = {};
    let finalRow = row;
    const written = store.tryWrite(tx => {
      releaseStalePending(tx, run.projectId, at);
      let nextRow = row;
      let nextPayload = payload;
      if (row.explore && run.routing !== undefined) {
        const currentGuards: ExploreGuards = {
          ...(payload.guards ?? guardsAt(tx, run, run.routing.knobs, at)),
          pausedAt: readProjectState(tx, run.projectId).explorePausedAt,
          share: shareWindow(tx, run.projectId, run.routing.knobs.exploreWindow, at),
        };
        const guarded = guardExploration(
          { basis: row.basis as Basis, chosen: row.chosenProfileId, greedy: row.greedyProfileId, explore: true, candidates: payload.candidates },
          currentGuards,
          run.routing.knobs,
        );
        nextPayload = { ...payload, guards: currentGuards };
        if (!guarded.explore) {
          const greedyCandidate = payload.candidates.find(candidate => candidate.profileId === guarded.chosen)!;
          nextRow = {
            ...row,
            basis: guarded.basis,
            chosenProfileId: guarded.chosen,
            chosenIdentity: greedyCandidate.identity,
            explore: false,
          };
        }
      }
      if (Buffer.byteLength(JSON.stringify(nextPayload), "utf8") > PAYLOAD_LIMIT_BYTES) {
        holder.tooLarge = true;
        return;
      }
      if (insertDecision(tx, nextRow, nextPayload)) finalRow = nextRow;
      else holder.stored = readDecision(tx, row.key);
    });
    if (holder.tooLarge) return fallback("tooLarge");
    if (!written) return fallback("write");
    return { profile: profileNamed(run, (holder.stored ?? finalRow).chosenProfileId, task.track), by: "router" };
  } catch {
    return fallback("failed");
  }
}

export function periodEnd(store: EvidenceStore, projectId: string, now: string): string | undefined {
  if (store.status().modules[ROUTING_MODULE] !== "ready") throw new Error("The routing module is unavailable.");
  const found = store.read((db): { stored: string } | { computed: string } | undefined => {
    const state = readProjectState(db, projectId);
    if (state.periodEndedAt !== null) return { stored: state.periodEndedAt };
    const computed = computedPeriodEnd(db, projectId);
    if (computed === undefined || Date.parse(computed.endsAt) > Date.parse(now)) return undefined;
    return { computed: computed.endsAt };
  });
  if (found === undefined) return undefined;
  if ("stored" in found) return found.stored;
  const holder: { stored?: string } = {};
  const written = store.tryWrite(tx => {
    holder.stored = markPeriodEnded(tx, projectId, found.computed, now);
  });
  if (!written || holder.stored === undefined) throw new Error("The period end could not be stored.");
  return holder.stored;
}
