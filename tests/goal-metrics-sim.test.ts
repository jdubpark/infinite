import test from "node:test";
import assert from "node:assert/strict";
import { recordObservations, reviewedObservationsOf, type CheckObservation, type ObservationHolder } from "../packages/host/src/check-observations.js";
import { fillBounds, goalMetricsRead, GOAL_METRICS, pruneMetrics, settleMetrics, type GoalMetrics, type GoalMetricsView } from "../packages/host/src/goal-metrics.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { TeamCheck } from "../packages/host/src/team-types.js";
import type { Counts } from "./outcome-sim-script.js";
import { simulate, type Variant, Violation } from "./fixtures/goal-metrics-sim.js";
import { settleBest } from "../packages/host/src/goal-parent.js";
import { latestReviewed } from "../packages/host/src/goal-standing.js";
import { simulateBase } from "./fixtures/goal-base-sim.js";
import { LATE_DIRECTION, simulateDelivery, simulateLimitedDelivery, simulateStoppedDelivery } from "./fixtures/goal-delivery-sim.js";
import { TeamError } from "../packages/host/src/teams.js";
import { type Internals, simulateSurvival, type Mutation as SurvivalMutation } from "./fixtures/goal-survival-sim.js";

const DEFAULT_SEEDS = 200;
const ONLY = process.env.GOAL_METRICS_SIM_SEED;
const COUNT = Number(process.env.GOAL_METRICS_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.GOAL_METRICS_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "GOAL_METRICS_SIM_SEED, GOAL_METRICS_SIM_SEEDS and GOAL_METRICS_SIM_BASE take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

const sortedCounts = (counts: Counts) => Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1));

function sweep(seeds: readonly number[], counts: Counts, variant: Variant = {}): Violation | undefined {
  for (const seed of seeds) {
    try { simulate(seed, counts, variant); }
    catch (error) {
      if (error instanceof Violation) return error;
      throw error;
    }
  }
  return undefined;
}

const FLOORS: Readonly<Record<string, number>> = {
  "seed:long": 11, "seed:fold": 64, "fold:at-launch": 164, "fold:with-settlement": 85, "prune:orphan": 61, "prune:cap": 20,
  "stop:in-check": 524, "stop:between-run-and-goal": 363, "stop:after-goal-write": 88, "restart": 1076,
  "settle:repeated": 465, "settle:values": 1458, "settle:unreviewed": 1635, "settle:no-values": 80, "settle:removed": 188,
  "revision:fewer-values": 142, "entry:over-16": 80,
  "observe:duplicate-command": 709, "observe:first-failed": 49, "observe:setup-same-command": 710, "observe:ambiguous": 3954,
  "observe:invalid": 4443, "observe:whole-invalid": 374, "observe:unslotted": 761, "observe:interrupted-by-stop": 524,
  "review:approved": 1807, "review:changes": 171, "review:older-revision": 68, "review:none": 297,
  "head:moved": 194, "head:repeated": 459, "round:same": 480, "round:reset": 308, "config:changed": 159,
  "read:over-8-series": 1181, "read:boundary-tie": 897, "read:unconfigured": 106, "read:long-label": 553,
};

test("reported numbers keep their invariants across host stops, folds, reopened runs and duplicate commands", t => {
  const counts: Counts = {};
  const started = performance.now();
  const violation = sweep(SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`goal-metrics sim: ${SEEDS.length} seeds from ${SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return t.diagnostic("coverage floors are off: they describe the default corpus, and a GOAL_METRICS_SIM_* setting changed it");
  for (const [name, floor] of Object.entries(FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

type Limits = { -readonly [K in keyof typeof GOAL_METRICS]: number };
function withLimit<T>(key: keyof Limits, value: number, run: () => T): T {
  const limits = GOAL_METRICS as Limits, was = limits[key];
  limits[key] = value;
  try { return run(); } finally { limits[key] = was; }
}

function lastOccurrence(holder: ObservationHolder, check: TeamCheck, scan: Parameters<typeof recordObservations>[2]) {
  const command = commandDigest(check.command), round = check.round ?? 0;
  const sameTriple = (revision: number, itemRound: number, head: string | undefined) => revision === check.revision && itemRound === round && head === check.headCommit;
  if (check.status === "passed" && check.phase === undefined) {
    const left = observationsOf(holder)?.filter(item => !(item.command === command && sameTriple(item.revision, item.round, item.head)));
    if (left?.length) holder.checkObservations = left;
    else delete holder.checkObservations;
  }
  const view: ObservationHolder = { ...holder, run: { ...holder.run, checks: holder.run.checks.filter(row => row === check ||
    !(row.phase === undefined && commandDigest(row.command) === command && sameTriple(row.revision, row.round ?? 0, row.headCommit))) } };
  recordObservations(view, check, scan);
  if (view.checkObservations) holder.checkObservations = view.checkObservations;
  else delete holder.checkObservations;
}

function reversedTies(...args: Parameters<typeof goalMetricsRead>): GoalMetricsView {
  const all = withLimit("series", Number.MAX_SAFE_INTEGER, () => goalMetricsRead(...args));
  const newest = (series: GoalMetricsView["series"][number]) => series.points.reduce((max, point) => (point.at > max ? point.at : max), "");
  const ranked: GoalMetricsView["series"] = [];
  for (let start = 0; start < all.series.length;) {
    let end = start;
    while (end < all.series.length && newest(all.series[end]!) === newest(all.series[start]!)) end++;
    ranked.push(...all.series.slice(start, end).reverse());
    start = end;
  }
  const shown = ranked.slice(0, GOAL_METRICS.series);
  return { ...all, series: shown, omittedSeries: ranked.length - shown.length };
}

const metricsOf = (holder: { metrics?: unknown }) => holder.metrics as GoalMetrics | undefined;
const observationsOf = (holder: ObservationHolder) => holder.checkObservations as CheckObservation[] | undefined;

type Mutation = { name: string; invariant: string; variant: Variant };

const MUTATIONS: readonly Mutation[] = [
  { name: "retention puts back the entries of cycles the goal no longer holds", invariant: "I1",
    variant: { prune: holder => {
      const before = metricsOf(holder)?.entries ?? [];
      pruneMetrics(holder);
      const held = new Set(holder.goal.cycles.map(cycle => cycle.teamId)), orphans = before.filter(entry => !held.has(entry.run));
      if (orphans.length) holder.metrics = { entries: [...metricsOf(holder)?.entries ?? [], ...orphans], dropped: metricsOf(holder)?.dropped ?? 0 };
    } } },
  { name: "a settlement merges the earlier entry's values into the new one", invariant: "I2",
    variant: { settle: (holder, run, observations) => {
      const before = metricsOf(holder)?.entries.find(entry => entry.run === run);
      settleMetrics(holder, run, observations);
      const after = metricsOf(holder)?.entries.find(entry => entry.run === run);
      if (before && after) for (const value of before.values) {
        if (!after.values.some(item => item.command === value.command && item.name === value.name)) after.values.push(value);
      }
    } } },
  { name: "a later occurrence of a command at the same (revision, round, head) replaces the first one's numbers", invariant: "I2",
    variant: { record: lastOccurrence } },
  { name: "the goal's read takes the kept numbers of any round of the revision, not only its final round", invariant: "I2",
    variant: { reviewed: holder => {
      const answer = reviewedObservationsOf(holder);
      return answer && holder ? (observationsOf(holder) ?? []).filter(item => item.revision === holder.run.revision && item.head === holder.run.headCommit) : answer;
    } } },
  { name: "retention keeps 51 entries", invariant: "I3",
    variant: { prune: holder => withLimit("entries", 51, () => pruneMetrics(holder)) } },
  { name: "a settlement that removes an entry counts it as dropped", invariant: "I4",
    variant: { settle: (holder, run, observations) => {
      const had = metricsOf(holder)?.entries.some(entry => entry.run === run);
      settleMetrics(holder, run, observations);
      if (had && !metricsOf(holder)?.entries.some(entry => entry.run === run)) holder.metrics = { entries: metricsOf(holder)?.entries ?? [], dropped: (metricsOf(holder)?.dropped ?? 0) + 1 };
    } } },
  { name: "series that share their newest time rank by the larger identity digest", invariant: "I5",
    variant: { read: reversedTies } },
];

for (const mutation of MUTATIONS) {
  test(`the simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, t => {
    const violation = sweep(SEEDS, {}, mutation.variant);
    assert.ok(violation, `none of ${SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}

const SURVIVAL_SEEDS = { finite: SEEDS, standing: SEEDS.slice(0, 100) } as const;
const SURVIVAL_FLOORS: Readonly<Record<"finite" | "standing", Readonly<Record<string, number>>>> = {
  finite: { "finite:counted": 45, "finite:continued": 35, "finite:third-failure": 6, "finite:ended-after-counting": 8, "finite:held-by-the-fuse": 3,
    "drain:member-running": 10, "drain:publishing": 10, "drain:issue-pending": 10, "drain:issue-error": 10,
    "code:repair-limit": 20, "code:repeated-check-failure": 20, "code:missing-agent-report": 20, "code:member-stalled": 20, "code:none": 1, "code:agent-blocked": 1, "code:permission-recovery-exhausted": 1, "code:code-of-a-later-release": 1,
    "open:pending-operation": 2, "open:leftover-process": 2, "open:delivery-member": 2, "open:delivery-recovery": 2, "open:delivery-receipt": 2, "open:unpublished-head": 2, "open:issue-changed": 1, "open:permission-uncertain": 1, "open:permission-escalated": 1, "open:permission-agent-uncertain": 1,
    "open:at its end": 8, "open:after it drained": 8, "open:after its goal paused": 2, "lost:after it drained": 2,
    "outside:supervised-before-a-launch": 1, "outside:lost-before-a-launch": 1, "outside:fuse-before-a-launch": 1,
    "owner:paused-failed": 8, "owner:resumed-failed": 8, "owner:extended-failed": 1, "owner:extended-stopped": 6, "host:crashed-in-step": 150, "host:restarted": 400 },
  standing: { "gap:closer": 49, "gap:tie": 41, "gap:farther": 27, "gap:first": 99, "gap:dropped": 46, "gap:unproven": 143, "gap:no-receipt": 81, "gap:unmeasured": 104, "receipt:older-pass": 5, "receipt:older-fail": 5,
    "standing:paused": 97, "owner:resumed-standing": 94, "metric:redefined": 147, "host:crashed-in-step": 306, "host:restarted": 195 },
};

for (const kind of ["finite", "standing"] as const) {
  test(`a ${kind} goal goes on after a failed run, and counts a better number, only under its invariants, across host stops`, async t => {
    const counts: Counts = {}, started = performance.now();
    const seeds = SURVIVAL_SEEDS[kind], violation = await simulateSurvival(t, kind, seeds, counts);
    if (violation) throw violation;
    t.diagnostic(`goal survival sim (${kind}): ${seeds.length} seeds from ${seeds[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
    if (!DEFAULT_CORPUS) return;
    for (const [name, floor] of Object.entries(SURVIVAL_FLOORS[kind])) {
      assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
    }
  });
}

const SURVIVAL_MUTATIONS: readonly { name: string; kind: "finite" | "standing"; invariant: string; mutate: SurvivalMutation; reference?: false }[] = [
  { name: "the decision after a failed run does not see the operations the run left open", kind: "finite", invariant: "I7", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, pendingOperation: undefined, leftoverProcesses: undefined, deliveryRecovery: undefined, deliveryReceipt: undefined, publication: undefined });
  } },
  { name: "the decision after a failed run does not see that the run had a delivery agent", kind: "finite", invariant: "I7", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, members: team.members.filter(member => member.role !== "delivery") });
  } },
  { name: "the decision after a failed run does not see an uncertain permission answer", kind: "finite", invariant: "I7", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, permissionDecisions: undefined });
  } },
  { name: "the decision after a failed run does not see an uncertain answer of the permission agent", kind: "finite", invariant: "I7", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, permissionAgentDecisions: undefined });
  } },
  { name: "a goal goes on after any block code but a provider limit", kind: "finite", invariant: "I12", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, blockCode: team.blockCode === "provider-limit" ? team.blockCode : "repair-limit" });
  } },
  { name: "a launch recorded before a host stop starts its run without asking again", kind: "finite", invariant: "I13", reference: false, mutate: service => { service.runCreated = () => true; } },
  { name: "a waiting goal does not show why it waits", kind: "finite", invariant: "I14", mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => ({ next: decide(stored, team).next });
  } },
  { name: "the decision after a failed run does not see the run's Linear issue", kind: "finite", invariant: "I7", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide(stored, team && { ...team, linear: undefined });
  } },
  { name: "a failed run gives its place under maxRuns back", kind: "finite", invariant: "I8", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => {
      const after = decide(stored, team);
      if (after.next === "continue") stored.goal.maxRuns!++;
      return after;
    };
  } },
  { name: "the failure count forgets the failures before the last run", kind: "finite", invariant: "I9", reference: false, mutate: service => {
    const decide = service.afterFailure.bind(service);
    service.afterFailure = (stored, team) => decide({ ...stored, goal: { ...stored.goal, cycles: stored.goal.cycles.map((cycle, index, all) => index < all.length - 1 ? { ...cycle, class: undefined } : cycle) } }, team);
  } },
  { name: "a number equal to the best one counts as closer", kind: "standing", invariant: "I10", reference: false, mutate: service => {
    const settle = service.settleCycle.bind(service);
    service.settleCycle = (stored, cycle, team) => {
      if (cycle.class === undefined) for (const row of stored.bestGaps ?? []) row.gap += 0.5;
      settle(stored, cycle, team);
    };
  } },
  { name: "a number counts although its receipt is unknown", kind: "standing", invariant: "I10", reference: false, mutate: service => {
    const tests = service.teams.objectiveTests;
    const reviewedReceipts: typeof tests.reviewedReceipts = (run, head) => {
      const found = tests.reviewedReceipts(run, head);
      return typeof found === "object" ? found.map(item => ({ ...item, outcome: item.outcome === "unknown" ? "fail" as const : item.outcome })) : found;
    };
    service.teams = { ...service.teams, objectiveTests: { ...tests, reviewedReceipts } };
  } },
  { name: "a number counts although its receipt belongs to an older measurement", kind: "standing", invariant: "I10", reference: false, mutate: service => {
    const { objectiveTests: tests, reviewedObservations } = service.teams;
    const reviewedReceipts: typeof tests.reviewedReceipts = (run, head) => {
      const found = tests.reviewedReceipts(run, head);
      return typeof found === "object" ? found.map(item => {
        if (item.outcome === "unknown" || item.detail.kind !== "metric") return item;
        const { command, name, bound: { atMost = Infinity, atLeast = -Infinity } } = item.detail;
        const value = reviewedObservations(run)?.find(row => row.command === command && row.name === name)?.value;
        return { ...item, outcome: value !== undefined && value <= atMost && value >= atLeast ? "pass" as const : "fail" as const };
      }) : found;
    };
    service.teams = { ...service.teams, objectiveTests: { ...tests, reviewedReceipts } };
  } },
  { name: "a number counts although a pinned file changed", kind: "standing", invariant: "I10", reference: false, mutate: service => {
    const tests = service.teams.objectiveTests;
    const reviewedPins: typeof tests.reviewedPins = (run, head) => {
      const found = tests.reviewedPins(run, head);
      return typeof found === "object" ? { ...found, criteria: Object.fromEntries(Object.entries(found.criteria).map(([id, item]) => [id, { ...item, entries: item.entries.map(entry => ({ ...entry, state: "holds" as const })) }])) } : found;
    };
    service.teams = { ...service.teams, objectiveTests: { ...tests, reviewedPins } };
  } },
  { name: "the gap of a changed or removed criterion stays in the goal's record", kind: "standing", invariant: "I11", mutate: service => {
    const settle = service.settleCycle.bind(service);
    service.settleCycle = (stored, cycle, team) => {
      const before = stored.bestGaps ?? [];
      settle(stored, cycle, team);
      const dropped = before.filter(row => !stored.bestGaps?.some(kept => kept.criterion === row.criterion));
      if (dropped.length) stored.bestGaps = [...stored.bestGaps ?? [], ...dropped];
    };
  } },
];

const BASE_SEEDS = SEEDS.slice(0, 48);
const BASE_FLOORS: Readonly<Record<string, number>> = {
  "start:first": 48, "start:earlier": 200, "start:best-gone": 39, "start:withdrawn-after-a-loss": 16, "start:latest-best": 290, "start:latest-latest": 115, "start:latest-unset": 71,
  "winner:first": 46, "winner:closer": 11, "winner:tie": 8, "winner:kept": 63, "pass:late": 45, "pass:late-for-an-older-cycle": 15, "pass:late-after-a-newer-value": 38,
  "loss-seen:policy": 24, "loss-seen:delivered": 5, "loss-seen:older-host": 12, "loss-seen:folded": 2, "loss-seen:criterion": 7, "loss-seen:removed": 2, "loss-seen:directory": 2, "loss-seen:forgotten": 3, "loss-seen:moved": 1, "loss-seen:receipts": 3, "loss-seen:pins": 2,
  "policy:added": 49, "policy:removed": 46, "host:older": 32, "cycle:merged": 34, "metric:redefined": 149, "kept:cycle-beyond-50": 53, "host:crashed-in-step": 540, "host:restarted": 300,
  "absent:later": 2000, "absent:earlier": 260, "absent:unchanged": 250, "absent:not-known": 310,
};

test("a standing goal starts each cycle from the parent its setting names, only under its invariants, across host stops", async t => {
  const counts: Counts = {}, started = performance.now(), violation = await simulateBase(t, BASE_SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`goal base sim: ${BASE_SEEDS.length} seeds from ${BASE_SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(BASE_FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

type Stored = Parameters<Internals["launch"]>[0];
function aroundLaunch(service: Internals, after: (stored: Stored) => void, before: (stored: Stored) => void = () => {}) {
  const launch = service.launch.bind(service);
  service.launch = async stored => {
    before(stored);
    await launch(stored);
    after(stored);
  };
}
function aroundSettlement(service: Internals, after: (stored: Stored, best: Stored["best"], run: string, head?: string) => void) {
  const settle = service.settleCycle.bind(service);
  service.settleCycle = (stored, cycle, team) => {
    const { best } = stored;
    settle(stored, cycle, team);
    after(stored, best, cycle.teamId, team?.headCommit);
  };
}
function withoutPolicy(config: Internals["config"]): Internals["config"] {
  return { ...config, projects: config.projects.map(project => ({ ...project, team: { ...project.team!, delivery: undefined } })) };
}

const BASE_MUTATIONS: readonly { name: string; invariant: string; mutate: SurvivalMutation }[] = [
  { name: "a cycle starts from the newest cycle, reviewed or not", invariant: "I15", mutate: service =>
    aroundLaunch(service, () => {}, ({ launch, goal }) => { if (launch && !service.runCreated(launch.request.requestId)) launch.context.parentRunId = goal.cycles.at(-1)?.teamId; }) },
  { name: "a tie stays with the older cycle", invariant: "I16", mutate: service =>
    aroundSettlement(service, (stored, best) => { if (best && stored.best?.digest === best.digest && stored.best.gap === best.gap) stored.best = best; }) },
  { name: "a pass that ends after the settlement makes no winner", invariant: "I16", mutate: service => {
    service.teams = { ...service.teams, reviewedMetricBounds: () => undefined };
  } },
  { name: "a pass that ends after a newer cycle was reviewed counts for its own cycle", invariant: "I16", mutate: service => {
    const step = service.step.bind(service);
    service.step = async stored => {
      const filled = fillBounds(stored, service.teams.reviewedMetricBounds), { goal } = stored;
      if (filled) {
        const holder = { ...stored, goal: { ...goal, cycles: goal.cycles.slice(0, goal.cycles.findIndex(cycle => cycle.teamId === filled.run) + 1) } };
        settleBest(holder, service.teams, filled.run, filled.head);
        stored.best = holder.best;
      }
      await step(stored);
    };
  } },
  { name: "retention forgets the run of the best cycle", invariant: "I16", mutate: service => {
    service.retainsTeamRun = run => [...service.records.values()].some(({ goal }) => goal.activeTeamId === run || latestReviewed(goal.cycles)?.teamId === run);
  } },
  { name: "a lost winner stays in the goal's record", invariant: "I16", mutate: service => {
    const step = service.step.bind(service);
    service.step = async stored => {
      const { best } = stored;
      await step(stored);
      stored.best ??= best;
    };
  } },
  { name: "a best cycle that an older host folded stays in the goal's record", invariant: "I16", mutate: service => {
    const step = service.step.bind(service);
    service.step = async stored => {
      const { best } = stored;
      await step(stored);
      if (best && !stored.goal.cycles.some(cycle => cycle.teamId === best.run)) stored.best ??= best;
    };
  } },
  { name: "the fold takes the best cycle", invariant: "I16", mutate: service => aroundLaunch(service, ({ goal }) => {
    const newest = goal.cycles.length - 50;
    goal.cycles = goal.cycles.filter((cycle, index) => index >= newest || cycle === latestReviewed(goal.cycles));
  }) },
  { name: "a run starts from another parent than its relay decision names", invariant: "I17", mutate: service => {
    const { createForGoal } = service.teams;
    service.teams = { ...service.teams, createForGoal: (request, context, ...rest) =>
      createForGoal(request, { ...context, parentRunId: latestReviewed(service.records.get(context.id)!.goal.cycles)?.teamId }, ...rest) };
  } },
  { name: "a goal without the setting starts from its best cycle", invariant: "I18", mutate: service => aroundSettlement(service, (stored, _best, run, head) => {
    const { goal } = stored, holder = { ...stored, goal: { ...goal, standing: { ...goal.standing!, base: "best" as const } } };
    settleBest(holder, service.teams, run, head);
    stored.best = holder.best;
  }) },
  { name: "a goal does not see that its project has a delivery policy", invariant: "I19", mutate: service => {
    const { config } = service;
    Object.defineProperty(service, "config", { get: () => withoutPolicy(config) });
  } },
  { name: "a goal does not see that a newer cycle ran under a delivery policy or on an older host", invariant: "I19", mutate: service => aroundLaunch(service, ({ goal }) => {
    for (const [index, cycle] of goal.cycles.entries()) if (index) cycle.startedFrom ??= latestReviewed(goal.cycles.slice(0, index))?.cycle;
  }) },
  { name: "a cycle starts from a best cycle whose workspace is gone", invariant: "I20", mutate: service => {
    const { get } = service.teams;
    service.teams = { ...service.teams, get: run => ({ ...get(run), workspace: ".", workspaceRemovedAt: undefined }) };
  } },
  { name: "a goal trusts the proof that it saw when the best cycle settled", invariant: "I20", mutate: service => {
    const { reviewedObservations, objectiveTests } = service.teams, seen = new Map<string, unknown>();
    const once = <T>(name: string, read: (run: string, head: string) => T) => (run: string, head = ""): T => {
      const found = read(run, head), key = `${name} ${run}`;
      if (found && found !== "pending") seen.set(key, found);
      return ((service.runCreated(run) ? seen.get(key) : undefined) ?? found) as T;
    };
    service.teams = { ...service.teams, reviewedObservations: once("observations", reviewedObservations),
      objectiveTests: { reviewedReceipts: once("receipts", objectiveTests.reviewedReceipts), reviewedPins: once("pins", objectiveTests.reviewedPins) } };
  } },
  { name: "a goal loses its best cycle without an event", invariant: "I20", mutate: service =>
    aroundLaunch(service, ({ goal }) => { goal.events = goal.events.filter(event => !event.text.includes("is no longer a base")); }) },
  { name: "a goal forgets which cycle each of its cycles started from", invariant: "I21", mutate: service =>
    aroundLaunch(service, ({ goal }) => { for (const cycle of goal.cycles) delete cycle.startedFrom; }) },
  { name: "the note names a cycle without a commit of its own", invariant: "I21", mutate: service =>
    aroundLaunch(service, ({ goal }) => { for (const cycle of goal.cycles) delete cycle.baseCommit; }) },
];

for (const mutation of BASE_MUTATIONS) {
  test(`the base simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, async t => {
    const violation = await simulateBase(t, BASE_SEEDS, {}, { mutate: mutation.mutate, watch: mutation.invariant });
    assert.ok(violation, `none of ${BASE_SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}

for (const mutation of SURVIVAL_MUTATIONS) {
  test(`the survival simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, async t => {
    const seeds = SURVIVAL_SEEDS[mutation.kind], violation = await simulateSurvival(t, mutation.kind, seeds, {}, { mutate: mutation.mutate, ...(mutation.reference === false ? { reference: false } : {}) });
    assert.ok(violation, `none of ${seeds.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}

const DELIVERY_SEEDS = SEEDS.slice(0, 60);
const DELIVERY_FLOORS: Readonly<Record<string, number>> = {
  "direction:between-cycles": 35, "direction:in-time": 47, "direction:refused": 86, "direction:too-late-finite": 16, "direction:too-late-standing": 20,
  "host:crashed-in-step": 118, "host:restarted": 126, "run:reads-a-late-direction": 59,
};

test("a direction never ends a goal, and one that comes too late for a run reaches the next one, across host stops", async t => {
  const counts: Counts = {}, started = performance.now(), violation = await simulateDelivery(t, DELIVERY_SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`goal delivery sim: ${DELIVERY_SEEDS.length} seeds from ${DELIVERY_SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(DELIVERY_FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

const DELIVERY_MUTATIONS: readonly { name: string; invariant: string; mutate: SurvivalMutation }[] = [
  { name: "a goal does not know the refusal of a direction that came too late", invariant: "I22", mutate: service => {
    const { steer } = service.teams;
    service.teams = { ...service.teams, steer: (...args) => steer(...args).catch((error: Error) => { throw new TeamError(409, "code-of-a-later-release", error.message); }) };
  } },
  { name: "a goal does not ask whether its run delivers before it records a direction", invariant: "I24", mutate: service => {
    service.teams = { ...service.teams, hasDeliveryAttempt: () => false };
  } },
  { name: "a goal drops a direction that its run could still receive", invariant: "I25", mutate: service => {
    const step = service.step.bind(service);
    service.step = stored => {
      const held = stored as typeof stored & { control?: { action: string; teamId: string } };
      if (held.control?.action === "steer" && !service.teams.hasDeliveryAttempt(held.control.teamId)) held.control = undefined;
      return step(stored);
    };
  } },
  { name: "a direction that came too late leaves the goal", invariant: "I23", mutate: service => {
    const step = service.step.bind(service), late = (goal: { events: { text: string }[] }) => goal.events.filter(event => LATE_DIRECTION.test(event.text)).length;
    service.step = async stored => {
      const before = late(stored.goal);
      await step(stored);
      if (late(stored.goal) === before) return;
      stored.goal.steering.pop();
      service.save(stored);
    };
  } },
];

for (const mutation of DELIVERY_MUTATIONS) {
  test(`the delivery simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, async t => {
    const violation = await simulateDelivery(t, DELIVERY_SEEDS, {}, { mutate: mutation.mutate });
    assert.ok(violation, `none of ${DELIVERY_SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}

const STOPPED_FLOORS: Readonly<Record<string, number>> = {
  "halt:between-cycles": 10, "halt:confirmed": 6, "halt:delivering": 22, "halt:planning": 44, "pause:between-cycles": 8, "pause:confirmed": 13, "pause:delivering": 21, "pause:planning": 41,
  "release:held": 27, "release:resumed": 51, "resume:confirmed": 69, "resume:plain": 48, "resume:refused": 35,
  "confirm:host-stopped-before-save": 21, "confirm:save-failed": 14, "confirm:sent-again": 13, "confirm:run-refused": 13, "confirm:step-failed-before-the-run-had-it": 3, "confirm:step-failed-after-the-run-had-it": 7,
  "host:crashed-in-step": 152, "host:restarted": 177,
};

test("a goal stopped during a delivery goes on only with the owner's text, across host stops, failed saves and halts", async t => {
  const counts: Counts = {}, started = performance.now(), violation = await simulateStoppedDelivery(t, DELIVERY_SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`goal stopped delivery sim: ${DELIVERY_SEEDS.length} seeds from ${DELIVERY_SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(STOPPED_FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

type Waiting = Parameters<Parameters<SurvivalMutation>[0]["step"]>[0] & { control?: { text?: string } };
type Actions = { resume(id: string, body: { requestId: string; revision: number; text?: string }): unknown; setControl(stored: Waiting, action: string, options?: unknown): void };
const STOPPED_MUTATIONS: readonly { name: string; invariant: string; mutate: SurvivalMutation }[] = [
  { name: "a goal does not ask whether a stop interrupted its delivery", invariant: "I26", mutate: service => {
    service.teams = { ...service.teams, interruptedDelivery: () => undefined };
  } },
  { name: "a run starts its agent before the goal is saved, as it did before", invariant: "I29", mutate: service => {
    const actions = service as unknown as Actions, resume = actions.resume.bind(service), setControl = actions.setControl.bind(service);
    actions.resume = async (id, { text, ...body }) => {
      const run = service.records.get(id)!.goal.activeTeamId;
      if (text !== undefined && run !== undefined) await service.teams.reconcileDelivery(run, { ...body, text }, "send");
      return resume(id, body);
    };
    actions.setControl = (stored, action, options) => {
      const run = stored.goal.activeTeamId;
      if (action !== "resume" || run === undefined || service.teams.get(run).status === "paused") setControl(stored, action, options);
    };
  } },
  { name: "a goal accepts a confirmation that it did not save", invariant: "I29", mutate: service => {
    const save = service.save;
    service.save = stored => { if (!(stored as Waiting).control?.text) save(stored); };
  } },
  { name: "a pause leaves a confirmation that the run has not received", invariant: "I28", mutate: service => {
    const actions = service as unknown as Actions, setControl = actions.setControl.bind(service);
    let confirmed: Waiting["control"];
    actions.setControl = (stored, action, options) => {
      const run = stored.goal.activeTeamId;
      if (action === "pause" && confirmed && run !== undefined && service.teams.interruptedDelivery(run)) stored.control = confirmed;
      else setControl(stored, action, options);
      confirmed = action === "resume" ? stored.control : undefined;
    };
  } },
  { name: "a goal whose step failed still sends its confirmation", invariant: "I28", mutate: service => {
    const step = service.step.bind(service), save = service.save;
    let kept: Waiting["control"];
    service.step = stored => step(stored).catch((error: unknown) => { kept = (stored as Waiting).control; throw error; });
    service.save = stored => {
      if (kept) Object.assign(stored, { control: kept });
      kept = undefined;
      save(stored);
    };
  } },
  { name: "a resume without text starts another delivery agent", invariant: "I27", mutate: service => {
    const actions = service as unknown as Actions, resume = actions.resume.bind(service);
    actions.resume = (id, body) => {
      const run = service.records.get(id)!.goal.activeTeamId;
      return resume(id, run !== undefined && service.teams.interruptedDelivery(run) ? { text: "Nobody wrote this.", ...body } : body);
    };
  } },
];

for (const mutation of STOPPED_MUTATIONS) {
  test(`the stopped delivery simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, async t => {
    const violation = await simulateStoppedDelivery(t, DELIVERY_SEEDS, {}, { mutate: mutation.mutate });
    assert.ok(violation, `none of ${DELIVERY_SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}

const LIMITED_FLOORS: Readonly<Record<string, number>> = {
  "limit:running": 25, "limit:paused": 32, "limit:run-paused": 13, "limit:resume-refused": 19, "limit:report-recorded": 4, "limit:halt-released": 2, "limit:not-seen-by-the-run": 2,
  "limit:cancelled-while-paused": 9, "limit:cancelled-while-working": 4, "pause:at-the-limit": 1, "halt:at-the-limit": 1, "extend:paused": 34, "extend:ended": 2, "resume:confirmed": 18,
  "host:crashed-in-step": 91, "host:restarted": 121,
};

test("a goal whose limit passes during a delivery keeps its run, pauses, and goes on only after an extension and the owner's text", async t => {
  const counts: Counts = {}, started = performance.now(), violation = await simulateLimitedDelivery(t, DELIVERY_SEEDS, counts);
  if (violation) throw violation;
  t.diagnostic(`goal limited delivery sim: ${DELIVERY_SEEDS.length} seeds from ${DELIVERY_SEEDS[0]} in ${((performance.now() - started) / 1000).toFixed(1)} s, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(LIMITED_FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

const LIMITED_MUTATIONS: readonly { name: string; invariant: string; mutate: SurvivalMutation }[] = [
  { name: "the limit does not ask whether a delivery is open", invariant: "I30", mutate: service => {
    service.teams = { ...service.teams, hasDeliveryAttempt: () => false };
  } },
  { name: "a goal resumes after its limit without an extension", invariant: "I30", mutate: service => {
    const actions = service as unknown as Actions, resume = actions.resume.bind(service);
    actions.resume = (id, body) => {
      const { goal } = service.records.get(id)!, { deadlineAt } = goal;
      goal.deadlineAt = new Date(Date.now() + 60_000).toISOString();
      return Promise.resolve(resume(id, body)).finally(() => { service.records.get(id)!.goal.deadlineAt = deadlineAt; });
    };
  } },
  { name: "a run that pauses at its limit brings back a goal that the owner cancelled", invariant: "I31", mutate: service => {
    const step = service.step.bind(service);
    service.step = async stored => {
      const run = stored.goal.activeTeamId;
      if (stored.goal.status === "cancelled" && run !== undefined && service.teams.get(run).status === "paused") Object.assign(stored, { control: undefined, goal: { ...stored.goal, status: "paused" } });
      await step(stored);
    };
  } },
];

for (const mutation of LIMITED_MUTATIONS) {
  test(`the limited delivery simulator catches a mutant: ${mutation.name} (${mutation.invariant})`, { skip: ONLY !== undefined && "GOAL_METRICS_SIM_SEED reruns one corpus seed" }, async t => {
    const violation = await simulateLimitedDelivery(t, DELIVERY_SEEDS, {}, { mutate: mutation.mutate });
    assert.ok(violation, `none of ${DELIVERY_SEEDS.length} seeds caught it`);
    assert.match(violation.message, new RegExp(`: ${mutation.invariant}: `), `caught by another invariant first: ${violation.message}`);
    t.diagnostic(`caught at ${violation.message.split("; rerun")[0]}`);
  });
}
