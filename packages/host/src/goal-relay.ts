import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { OBSERVATIONS_MAX, storedObservations } from "./check-observations.js";
import { pathsOverlap } from "./evidence/entry-reads.js";
import { isReviewed } from "./goal-standing.js";
import { boundSchema, METRIC_NAME_RE, OBJECTIVE_LIMITS } from "./objective-types.js";
import { idSchema, isScopedPath, ownedPathSchema } from "./schema-primitives.js";
import type { TaskRisk } from "./task-features.js";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const positive = z.int().positive();
const name = z.string().regex(METRIC_NAME_RE);
const risk: z.ZodType<TaskRisk | "unknown"> = z.enum(["normal", "elevated", "unknown"]);
const versions = z.strictObject({
  profileDigest: digest, evaluator: id, inputs: id, runnerClass: id, toolchain: id, pinDigest: digest,
});
const profileSchema = z.strictObject({
  approved: z.boolean(), command: digest, name, unit: z.string().min(1).max(16),
  versions: versions.partial(), pinPaths: z.array(ownedPathSchema).max(OBJECTIVE_LIMITS.pinnedPaths),
  calibration: z.strictObject({
    id, repeatedUnchangedBaseline: z.boolean(), frozenBeforeWork: z.boolean(),
    tolerance: z.number(), deterministic: z.boolean(),
  }).partial(),
}).partial();
const metric = z.strictObject({
  id: idSchema, origin: z.enum(["owner", "derived"]), digest, command: digest, name, bound: boundSchema,
});
const context = {
  goalRevision: positive, parentRunId: id.optional(), baseCommit: commit.optional(),
  objectiveVersion: positive.optional(), versions: versions.partial().optional(),
  allowedPaths: z.array(z.string().max(OBJECTIVE_LIMITS.pathChars).refine(isScopedPath)).max(OBJECTIVE_LIMITS.allowedPaths).optional(),
  activeMetrics: z.array(metric.partial()).max(OBJECTIVE_LIMITS.activeCriteria).optional(),
};
const cycleSchema = z.strictObject({
  ...context, cycle: positive, teamId: id, status: id.optional(), headCommit: commit.optional(),
  revision: positive.optional(), finalRound: z.int().nonnegative().optional(),
  review: z.strictObject({ revision: positive, head: commit, approved: z.boolean(), checksPassed: z.boolean() }).partial().optional(),
  pins: z.strictObject({
    head: commit, criterion: idSchema, pinDigest: digest,
    entries: z.array(z.strictObject({ path: ownedPathSchema, state: id }).partial()).max(OBJECTIVE_LIMITS.pinnedPaths),
  }).partial().optional(),
  observations: z.unknown().optional(),
});
const requestSchema = z.strictObject({
  ...context, cycle: positive, requestId: id,
  schedule: z.enum(["allowed", "owner-paused", "repeated-failures", "wait", "stop"]).optional(),
  creation: z.enum(["confirmed", "failed", "cancelled", "pending"]).optional(),
  risk: risk.optional(),
  experiment: z.boolean().optional(), pendingPermission: z.boolean().optional(), repair: z.boolean().optional(),
  isolatedCheckout: z.boolean().optional(), isolatedProvider: z.boolean().optional(),
  completeHistory: z.boolean().optional(), independentReview: z.boolean().optional(),
  authorityIntact: z.boolean().optional(), separableContext: z.boolean().optional(),
});
const traceSchema = z.strictObject({
  goalId: id, profile: profileSchema.optional(),
  cycles: z.array(cycleSchema).max(256), requests: z.array(requestSchema).min(1).max(256),
});

type Profile = z.infer<typeof profileSchema>;
export type RelayCycle = z.infer<typeof cycleSchema>;
type Request = z.infer<typeof requestSchema>;
export type RelayMetric = z.infer<typeof metric>;

function reviewedValue(cycle: RelayCycle, request: Request, target: RelayMetric, pinPaths: string[]) {
  const { review, headCommit, revision, finalRound, pins } = cycle;
  if (!isReviewed({ status: cycle.status ?? "" }) || !headCommit || !review?.approved || review.head !== headCommit ||
    !revision || review.revision !== revision) return "unreviewed";
  if (!review.checksPassed || finalRound === undefined) return "checks-unproven";
  if (cycle.objectiveVersion !== request.objectiveVersion || !isDeepStrictEqual(cycle.activeMetrics, request.activeMetrics)) return "objective-changed";
  if (!isDeepStrictEqual(cycle.versions, request.versions)) return "measurement-changed";
  if (pins?.head !== headCommit || pins.criterion !== target.id || pins.pinDigest !== request.versions?.pinDigest ||
    pins.entries?.length !== pinPaths.length || !pinPaths.every(path =>
      pins.entries?.some(entry => entry.path === path && entry.state === "holds"))) return "pins-unproven";
  const observation = relayObservation(cycle, target);
  return typeof observation === "string" ? observation : observation.value;
}

export function relayObservation(cycle: Pick<RelayCycle, "headCommit" | "revision" | "finalRound" | "observations">,
  target: Pick<RelayMetric, "command" | "name">) {
  const { headCommit, revision, finalRound } = cycle;
  const rows = storedObservations(cycle.observations);
  if (!rows || rows.length > OBSERVATIONS_MAX) return "invalid-observation";
  const matching = rows.filter(row => row.command === target.command && row.name === target.name);
  if (!matching.length) return "missing-observation";
  const [row] = matching;
  if (matching.length !== 1 || row.state === "ambiguous") return "ambiguous-observation";
  if (row.head !== headCommit || row.revision !== revision || row.round !== finalRound) return "stale-observation";
  if (row.state !== "value" || row.value === undefined || !Number.isFinite(row.value)) return "invalid-observation";
  return { ...row, value: row.value };
}

export function goalRelayDecision(profile: Profile | undefined, request: Request, older: RelayCycle | undefined, current: RelayCycle | undefined,
  used: boolean, verifiedBases?: { olderStart: string; currentStart: string }) {
  if (request.schedule !== "allowed") return request.schedule ?? "schedule-unknown";
  if (!profile?.approved || !versions.safeParse(profile.versions).success ||
    !isDeepStrictEqual(profile.versions, request.versions)) return "profile-unavailable";
  const calibration = profile.calibration, tolerance = calibration?.tolerance;
  if (!calibration?.id || !calibration.repeatedUnchangedBaseline || !calibration.frozenBeforeWork ||
    tolerance === undefined || !Number.isFinite(tolerance) || tolerance < 0 || (tolerance === 0 && !calibration.deterministic)) return "uncalibrated";
  const selected = metric.safeParse(request.activeMetrics?.[0]);
  if (!request.objectiveVersion || !selected.success || request.activeMetrics?.length !== 1) return "objective-unsupported";
  const target = selected.data;
  if (target.origin !== "owner" || target.command !== profile.command || target.name !== profile.name ||
    !profile.unit || target.bound.unit !== profile.unit ||
    (target.bound.atMost === undefined) === (target.bound.atLeast === undefined)) return "objective-unsupported";
  const paths = profile.pinPaths;
  if (!paths?.length || new Set(paths).size !== paths.length) return "pins-unproven";
  if (!request.allowedPaths?.length || request.allowedPaths.includes(".") || pathsOverlap(paths, request.allowedPaths)) return "evaluator-in-scope";
  if (request.risk !== "normal") return "risk";
  if ([older, current].some(cycle => cycle && !isDeepStrictEqual(cycle.allowedPaths, request.allowedPaths))) return "scope-changed";
  if (request.experiment !== false) return "experiment";
  if (request.pendingPermission !== false) return "permission";
  if (request.repair !== false) return "repair";
  if (!older || !current || older.cycle + 1 !== current.cycle || current.cycle + 1 !== request.cycle) return "cycle-gap";
  if (older.goalRevision !== request.goalRevision || current.goalRevision !== request.goalRevision) return "revision-changed";
  if (older.teamId === current.teamId || current.parentRunId !== older.teamId || !older.headCommit || current.baseCommit !== (verifiedBases?.olderStart ?? older.headCommit) ||
    request.parentRunId !== current.teamId || !current.headCommit || request.baseCommit !== (verifiedBases?.currentStart ?? current.headCommit)) return "parent-changed";
  const previous = reviewedValue(older, request, target, paths);
  if (typeof previous !== "number") return previous;
  const latest = reviewedValue(current, request, target, paths);
  if (typeof latest !== "number") return latest;
  const { atMost, atLeast } = target.bound;
  const miss = (value: number) => atMost !== undefined ? value - atMost : atLeast! - value;
  const before = miss(previous), now = miss(latest);
  if (now <= 0) return "target-met";
  if (before <= tolerance || now <= tolerance) return "within-tolerance";
  if (before - now > tolerance) return "progress";
  if (!request.isolatedCheckout || !request.isolatedProvider) return "isolation";
  if (!request.completeHistory) return "history";
  if (!request.independentReview) return "review";
  if (!request.authorityIntact) return "authority";
  if (!request.separableContext) return "context";
  return used ? "already-used" : "eligible";
}

export function replayGoalRelay(input: unknown) {
  const { profile, cycles, requests } = traceSchema.parse(input);
  const history = new Map(cycles.map(cycle => [cycle.cycle, cycle]));
  const teams = new Map(cycles.map(cycle => [cycle.teamId, cycle.cycle]));
  if (history.size !== cycles.length || teams.size !== cycles.length ||
    new Set(requests.map(request => request.requestId)).size !== requests.length) throw new Error("Duplicate identity");
  const proposed = new Set<number>(), used = new Set<number>();
  const declaredCreates = { confirmed: 0, failed: 0, cancelled: 0, pending: 0 };
  const skips: Record<string, number> = {};
  let eligibleBoundaries = 0;
  const decisions = requests.map((request, index) => {
    const { cycle, goalRevision, creation } = request;
    const prior = requests[index - 1], started = history.get(cycle), claimed = teams.get(request.requestId);
    if ((prior && (cycle < prior.cycle || (cycle === prior.cycle && prior.creation === "confirmed"))) ||
      (creation && request.schedule !== "allowed") ||
      (claimed !== undefined && (creation !== "confirmed" || claimed !== cycle)) ||
      (creation === "pending" && (index + 1 < requests.length || cycles.some(row => row.cycle >= cycle))) ||
      (creation === "confirmed" && started && (started.teamId !== request.requestId || started.goalRevision !== goalRevision ||
        started.parentRunId !== request.parentRunId || started.baseCommit !== request.baseCommit))) {
      throw new Error("Inconsistent launch history");
    }
    if (creation) declaredCreates[creation]++;
    const reason = goalRelayDecision(profile, request, history.get(cycle - 2), history.get(cycle - 1), used.has(goalRevision));
    if (reason === "eligible" || reason === "already-used") eligibleBoundaries++;
    if (reason === "eligible") {
      proposed.add(goalRevision);
      if (creation === "confirmed") used.add(goalRevision);
    } else skips[reason] = (skips[reason] ?? 0) + 1;
    return reason;
  });
  return { basis: "offline-declarations", decisions, eligibleBoundaries, firstProposals: proposed.size,
    simulatedUses: used.size, declaredCreates, skips };
}
