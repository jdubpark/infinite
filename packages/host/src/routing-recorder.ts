import type { AutonomyMode } from "./autonomy.js";
import type { UsageConfig } from "./config.js";
import { EVAL_TRIALS_MODULE } from "./eval-trial-store.js";
import type { EvidenceDb } from "./evidence/types.js";
import type { ProviderLimitEvent } from "./provider-limits.js";
import { appendRunEvent } from "./run-events.js";
import { screen, screenEscalations } from "./routing-choice.js";
import { poolTargetsFor, ProviderHeadroomCache, quotaSnapshotHeadroom } from "./routing-headroom.js";
import {
  AUTO_LOG, DECISION_BUDGET_MS, decideAutoStart, evaluateImplementer, evaluateStart, frameOf, periodEnd, REQUIRED_MODULES,
  startFrame, type AutoFailure, type Evaluated, type RouterStart,
} from "./routing-auto.js";
import { effectiveRouting, pinRouting, POINTS_ALGORITHM_VERSION, type TeamRouting } from "./routing-policy.js";
import { decideAutoEscalation, decideAutoScout, evaluateScout, type RouterEscalation, type RouterScout } from "./routing-points.js";
import { escalationFallback, fallbackProfile, PROFILE_MESSAGES, scoutFallback } from "./routing-rules.js";
import { decisionKey, insertDecision, PAYLOAD_LIMIT_BYTES, readDecision, startCandidateIds } from "./routing-store.js";
import type { ProviderHeadroom, RoutingPoint, TeamRunRouting } from "./routing-types.js";
import { coversPoint, fixedRuleFailure, profileSupportsTrack, scoutCandidates, type TeamLineup, type TeamModelProfile, type TeamRun, type TeamScout, type TeamTask } from "./team-types.js";
import type { EvidenceStore } from "./evidence/store.js";
import { TeamError } from "./team-workspace.js";
import type { QuotaSnapshot } from "./wave-p0-types.js";

export { DECISION_BUDGET_MS } from "./routing-auto.js";
export type { RouterStart } from "./routing-auto.js";
export type { RouterEscalation, RouterScout } from "./routing-points.js";

const LOG = {
  unavailable: "Routing shadow decision skipped: the evidence store is unavailable.",
  budget: `Routing shadow decision skipped: it took longer than ${DECISION_BUDGET_MS} ms.`,
  failed: "Routing shadow decision failed.",
  tooLarge: "Routing shadow decision skipped: its details are over the size limit.",
} as const;

type Reason = keyof typeof LOG;

function shadowsAt(routing: TeamRunRouting, point: RoutingPoint): boolean {
  return routing.mode === "shadow" && routing.algorithmVersion >= POINTS_ALGORITHM_VERSION && routing.knobs.points.includes(point);
}

function fallbackScout(run: TeamRun, scout: TeamScout): TeamModelProfile | undefined {
  const profile = scoutFallback(run, scout);
  if (profile !== undefined) scout.routing = { profileId: profile.id, by: "fallback" };
  return profile;
}

export class RoutingRecorder {
  readonly headroomCache = new ProviderHeadroomCache();
  quotaPools: Record<string, ProviderHeadroom> = {};
  private cachedSnapshots: QuotaSnapshot[] = [];
  private readonly store: EvidenceStore;
  private readonly now: () => string;
  private readonly clock: () => number;
  private readonly log: (line: string) => void;
  private readonly logged = new Set<Reason>();
  private readonly autoLogged = new Set<keyof typeof AUTO_LOG>();

  constructor(options: { store: EvidenceStore; now?: () => string; clock?: () => number; log?: (line: string) => void }) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date().toISOString());
    this.clock = options.clock ?? (() => performance.now());
    this.log = options.log ?? (line => console.warn(line));
  }

  refreshHeadrooms(
    lineup: TeamLineup | undefined,
    limitHistory: readonly ProviderLimitEvent[],
    prices: UsageConfig["prices"] | undefined,
    quotaSnapshots?: readonly QuotaSnapshot[],
  ): void {
    this.cachedSnapshots = quotaSnapshots ? [...quotaSnapshots] : [];
    const profiles = lineup ? [...lineup.implementers, ...(lineup.escalations ?? [])] : [];
    const providers = [...new Set([...profiles.map(profile => profile.provider), ...(quotaSnapshots ?? []).map(snapshot => snapshot.provider)])];
    const now = this.now();
    const nowMs = Date.parse(now);
    const nextPools: Record<string, ProviderHeadroom> = {};
    if (quotaSnapshots) {
      for (const snapshot of quotaSnapshots) {
        const headroom = quotaSnapshotHeadroom(snapshot, nowMs);
        if (headroom !== undefined) nextPools[snapshot.quotaPoolId] = headroom;
      }
    }
    const targets = poolTargetsFor(profiles, quotaSnapshots);
    if (providers.length === 0 && targets.length === 0) {
      this.quotaPools = nextPools;
      return;
    }
    try {
      const snapshotMap = quotaSnapshots && quotaSnapshots.length > 0
        ? new Map(quotaSnapshots.map(snapshot => [snapshot.quotaPoolId, snapshot]))
        : undefined;
      this.store.read(db => {
        if (providers.length > 0) this.headroomCache.refresh(db, providers, limitHistory, prices, now);
        if (targets.length > 0) {
          const map = this.headroomCache.readQuotaPools(
            db,
            targets,
            new Set(),
            limitHistory,
            prices,
            now,
            snapshotMap ? { quotaSnapshots: snapshotMap } : undefined,
          );
          for (const [poolId, headroom] of map) nextPools[poolId] = headroom;
        }
      });
    } catch {}
    this.quotaPools = nextPools;
  }

  private withCache<T extends RouterStart>(input: T): T {
    return {
      ...input,
      ...(!input.headrooms && !input.headroomCache ? { headroomCache: this.headroomCache } : {}),
      ...(!input.quotaSnapshots && this.cachedSnapshots.length > 0 ? { quotaSnapshots: this.cachedSnapshots } : {}),
    };
  }

  pin(saved: TeamRouting | undefined, autonomy: AutonomyMode, lineup: TeamLineup | undefined, projectId: string): TeamRunRouting | undefined {
    const evalPriorsReady = this.store.status().modules[EVAL_TRIALS_MODULE] === "ready";
    const shadowPin = () => pinRouting(saved, autonomy, lineup, undefined, evalPriorsReady);
    const effective = effectiveRouting(saved, autonomy);
    const auto = saved?.mode === "auto" || (saved?.mode === undefined && autonomy === "autonomous");
    if (effective.mode !== "shadow" || !effective.knobs.points.includes("start") || lineup === undefined || !auto) return shadowPin();

    let end: string | undefined;
    try {
      end = periodEnd(this.store, projectId, this.now());
    } catch {
      this.autoOnce("pin");
      return shadowPin();
    }
    if (end === undefined) return shadowPin();

    const pin = pinRouting(saved, autonomy, lineup, end, evalPriorsReady);
    if (pin?.mode === "auto" && !screen(lineup, pin.knobs, new Set()).some(item => item.removed === undefined)) {
      if (saved?.mode === "auto") throw new TeamError(409, "routing-no-eligible-profile", PROFILE_MESSAGES.noEligible);
      this.autoOnce("uncovered");
      return shadowPin();
    }
    return pin;
  }

  isExploratoryStart(run: TeamRun, task: TeamTask): boolean {
    if (run.routing?.mode !== "auto" || task.routing?.by !== "router") return false;
    try {
      return this.store.read(db => readDecision(db, decisionKey(run.id, run.revision, db.index("task", task.id), "start", 1))?.explore === true);
    } catch {
      return false;
    }
  }

  startCandidateIds(run: TeamRun, task: TeamTask): string[] {
    if (task.routing?.by !== "router") return [];
    try {
      return this.store.read(db => startCandidateIds(db, run.id, run.revision, task.id));
    } catch {
      return [];
    }
  }

  recordStart(input: RouterStart): void {
    try {
      this.record(input);
    } catch {
      this.once("failed");
    }
  }

  applyStart(input: RouterStart): TeamModelProfile | undefined {
    const { run, task } = input;
    const routing = run.routing;
    const lineup = run.lineup;
    if (routing?.mode !== "auto" || lineup === undefined) return undefined;
    if (run.routingRevokedAt !== undefined) {
      const profile = fallbackProfile(run, task);
      task.routing = { profileId: profile.id, by: "fallback" };
      return profile;
    }
    const kept = task.routing === undefined ? undefined : lineup.implementers.find(profile => profile.id === task.routing?.profileId);
    if (kept !== undefined && fixedRuleFailure(lineup, routing.knobs, kept) === undefined && profileSupportsTrack(kept, task.track)) return kept;

    const decision = decideAutoStart(this.store, this.withCache(input), this.now, this.clock);
    task.routing = { profileId: decision.profile.id, by: decision.by };
    if (decision.by === "fallback") {
      appendRunEvent(run, `Host routing could not choose a profile for task ${task.id}; it is assigned ${decision.profile.label}.`);
      this.autoOnce(decision.reason);
    }
    return decision.profile;
  }

  routeEscalation(input: RouterEscalation): TeamModelProfile | undefined {
    const cached = this.withCache(input);
    const { run, task, ownProfileId, namedProfileId } = cached;
    const { routing, lineup } = run;
    if (routing !== undefined && lineup !== undefined && shadowsAt(routing, "escalation")) {
      this.recordShadow(() => {
        const at = this.now();
        const frame = frameOf(cached, screenEscalations(lineup, routing.knobs, cached.limited, ownProfileId, task.track), Date.parse(at));
        const evalPriorsReady = this.store.status().modules[EVAL_TRIALS_MODULE] === "ready";
        this.shadowAt(run, task.id, "escalation", (db, keys) =>
          evaluateImplementer(db, { ...cached, evalPriorsReady }, frame, keys, at, false, { point: "escalation", named: namedProfileId ?? null }));
      });
      return undefined;
    }
    try {
      if (routing === undefined || lineup === undefined || !coversPoint(run, "escalation", ownProfileId, task.track)) return undefined;
      if (run.routingRevokedAt !== undefined) {
        return namedProfileId === undefined ? escalationFallback(run, ownProfileId, undefined, task.track) : undefined;
      }
      const decision = decideAutoEscalation(this.store, cached, this.now, this.clock);
      if (decision === undefined) return undefined;
      if (decision.by === "fallback") {
        appendRunEvent(run, `Host routing could not choose an escalation profile for task ${task.id}; it is assigned ${decision.profile.label}.`);
        this.autoOnce(decision.reason);
      }
      return decision.profile;
    } catch {
      this.autoOnce("failed");
      return escalationFallback(run, ownProfileId, namedProfileId, task.track);
    }
  }

  routeScout(input: RouterScout): TeamModelProfile | undefined {
    const { run, scout } = input;
    const { routing, lineup } = run;
    if (routing !== undefined && lineup !== undefined && shadowsAt(routing, "scout")) {
      this.recordShadow(() => this.shadowAt(run, scout.id, "scout", (db, keys) => evaluateScout(db, input, keys, this.now(), false)));
      return undefined;
    }
    try {
      if (routing === undefined || lineup === undefined || !coversPoint(run, "scout")) return undefined;
      if (run.routingRevokedAt !== undefined) return scout.agentProfileId === undefined ? fallbackScout(run, scout) : undefined;
      const kept = scout.routing === undefined ? undefined
        : scoutCandidates(lineup, routing.knobs).find(profile => profile.id === scout.routing?.profileId);
      if (kept !== undefined) return kept;
      const decision = decideAutoScout(this.store, input, this.now, this.clock);
      if (decision === undefined) return undefined;
      scout.routing = { profileId: decision.profile.id, by: decision.by };
      if (decision.by === "fallback") {
        appendRunEvent(run, `Host routing could not choose a profile for scout ${scout.id}; it is assigned ${decision.profile.label}.`);
        this.autoOnce(decision.reason);
      }
      return decision.profile;
    } catch {
      this.autoOnce("failed");
      return fallbackScout(run, scout);
    }
  }

  private once(reason: Reason): void {
    if (this.logged.has(reason)) return;
    this.logged.add(reason);
    this.log(LOG[reason]);
  }

  private autoOnce(reason: AutoFailure | "pin" | "uncovered"): void {
    if (this.autoLogged.has(reason)) return;
    this.autoLogged.add(reason);
    this.log(AUTO_LOG[reason]);
  }

  private recordShadow(write: () => void): void {
    try {
      write();
    } catch {
      this.once("failed");
    }
  }

  private record(input: RouterStart): void {
    const cached = this.withCache(input);
    const { run, task } = cached;
    const routing = run.routing;
    if (routing === undefined || routing.mode === "auto" || run.lineup === undefined || !routing.knobs.points.includes("start")) return;
    const at = this.now();
    const frame = startFrame(cached, Date.parse(at));
    const evalPriorsReady = this.store.status().modules[EVAL_TRIALS_MODULE] === "ready";
    this.shadowAt(run, task.id, "start", (db, keys) => evaluateStart(db, { ...cached, evalPriorsReady }, frame, keys, at, false));
  }

  private shadowAt(run: TeamRun, id: string, point: RoutingPoint, evaluate: (db: EvidenceDb, keys: { taskKey: string; key: string }) => Evaluated | undefined): void {
    const modules = this.store.status().modules;
    if (REQUIRED_MODULES.some(name => modules[name] !== "ready")) {
      this.once("unavailable");
      return;
    }

    const started = this.clock();
    const decided = this.store.read(db => {
      const taskKey = db.index("task", id);
      const key = decisionKey(run.id, run.revision, taskKey, point, 1);
      if (readDecision(db, key) !== undefined) return undefined;
      return evaluate(db, { taskKey, key });
    });
    if (decided === undefined) return;

    const elapsed = this.clock() - started;
    if (elapsed > DECISION_BUDGET_MS) {
      this.once("budget");
      return;
    }
    const { row, payload } = decided;
    payload.elapsedMs = Math.round(elapsed);
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > PAYLOAD_LIMIT_BYTES) {
      this.once("tooLarge");
      return;
    }
    this.store.tryWrite(tx => {
      insertDecision(tx, row, payload);
    });
  }
}
